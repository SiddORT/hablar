"""Cookie authentication is separate from the existing launch-operator bearer API."""
import asyncio
import ipaddress
import os
import secrets
import uuid
from datetime import date
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from auth_crypto import VERSION, decrypt, decrypt_value, lookup, password_hash, password_matches
from auth_store import (audit, duration, expired, flush_logout, insert_record, instant, now,
                        save_session, stamp, stop)
from display_settings import DisplaySettings, load_display_settings

router = APIRouter(prefix="/api/auth", tags=["auth"])
COOKIE = "hablar_admin"
_password_slots = asyncio.Semaphore(2)
_dummy_verifier = None


class LoginInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=1, max_length=254)
    password: str = Field(min_length=1, max_length=1024)


def secure_cookie():
    return os.environ.get("AUTH_COOKIE_SECURE", "true").lower() != "false"


def trusted_peer(request):
    peer = request.client.host if request.client else ""
    try:
        return any(ipaddress.ip_address(peer) in ipaddress.ip_network(network.strip())
                   for network in os.environ.get("AUTH_TRUSTED_PROXY_CIDRS", "").split(",")
                   if network.strip())
    except ValueError:
        return False


def client_details(request):
    peer = request.client.host if request.client else None
    # Accept only a single address, and only from an explicitly trusted direct peer.
    forwarded = request.headers.get("x-forwarded-for", "")
    if trusted_peer(request) and forwarded and "," not in forwarded:
        try:
            peer = str(ipaddress.ip_address(forwarded))
        except ValueError:
            pass
    return {"ip": peer, "user_agent": request.headers.get("user-agent", "")[:512]}


def require_intent(request, intent="admin"):
    if request.headers.get("x-hablar-intent") != intent:
        raise HTTPException(403, "Same-origin admin request required.")
    if request.headers.get("sec-fetch-site") not in (None, "same-origin", "none"):
        raise HTTPException(403, "Same-origin admin request required.")
    origin = request.headers.get("origin", "")
    allowed = {value.strip().rstrip("/") for value in
               os.environ.get("AUTH_ALLOWED_ORIGINS", "").split(",") if value.strip()}
    # Host is supplied by the reverse proxy. Do not trust arbitrary forwarded hosts.
    scheme = "https" if secure_cookie() else request.url.scheme
    allowed.add(f"{scheme}://{request.headers.get('host', '')}")
    if origin not in allowed or urlsplit(origin).scheme not in {"https", "http"}:
        raise HTTPException(403, "Same-origin admin request required.")


def clear_cookie(response):
    response.delete_cookie(COOKIE, path="/api/auth", secure=secure_cookie(),
                           httponly=True, samesite="strict")


def unauthorized():
    response = JSONResponse({"detail": "Sign in to continue."}, status_code=401)
    clear_cookie(response)
    return response


def session_response(data):
    return {"authenticated": True, "role": "superadmin",
            "idleExpiresAt": data["idle_deadline"],
            "absoluteExpiresAt": data["absolute_deadline"]}


async def throttle(pool, email, ip, scope=""):
    """Count every attempt before KDF, across workers/restarts; no account lockout."""
    at = now()
    keys = sorted([(lookup(f"{scope}throttle-email", email), 10),
                   (lookup(f"{scope}throttle-ip", ip or "unknown"), 30)], key=lambda entry: entry[0])
    blocked = False
    async with pool.acquire() as conn, conn.transaction():
        for digest, limit in keys:
            # The row carries no data itself: it serializes attempts for this key.
            await conn.execute(
                "INSERT INTO auth_throttles(lookup_hash,key_version) VALUES($1,$2) "
                "ON CONFLICT DO NOTHING", digest, VERSION)
            await conn.fetchrow(
                "SELECT lookup_hash FROM auth_throttles WHERE lookup_hash=$1 FOR UPDATE", digest)
            recent, stale = 0, []
            for row in await conn.fetch(
                    "SELECT * FROM auth_throttle_attempts WHERE throttle_lookup_hash=$1", digest):
                if (at - instant(decrypt("auth_throttle_attempts", row)["attempted_at"])
                        ).total_seconds() < 900:
                    recent += 1
                else:
                    stale.append(row["id"])
            if stale:
                await conn.execute("DELETE FROM auth_throttle_attempts WHERE id = ANY($1::uuid[])", stale)
            blocked |= recent >= limit
            if recent < limit:
                attempt_id = uuid.uuid4()
                await insert_record(conn, "auth_throttle_attempts", attempt_id,
                                    {"attempted_at": stamp(at)},
                                    id=attempt_id, throttle_lookup_hash=digest)
    if blocked:
        raise HTTPException(429, "Too many sign-in attempts. Try again later.",
                            headers={"Retry-After": "900"})


async def check_password(password, verifier):
    """Costs the same whether or not there is an account: without one, a dummy is checked."""
    global _dummy_verifier
    async with _password_slots:
        if _dummy_verifier is None:
            _dummy_verifier = await asyncio.to_thread(password_hash, secrets.token_urlsafe(32))
        valid = await asyncio.to_thread(password_matches, password, verifier or _dummy_verifier)
    return bool(verifier) and valid


async def new_verifier(password):
    async with _password_slots:
        return await asyncio.to_thread(password_hash, password)


async def authorized(conn, row):
    user = await conn.fetchrow(
        "SELECT u.id,u.role_id,u.enabled,u.key_version,"
        "r.label AS role_label,r.key_version AS role_version "
        "FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1", row["user_id"])
    if not user:
        return False
    label = decrypt_value("roles", user["role_id"], "label", user["role_label"], user["role_version"])
    enabled = decrypt_value("users", user["id"], "enabled", user["enabled"], user["key_version"])
    return enabled is True and label == "superadmin"


async def locked_session(conn, request):
    token = request.cookies.get(COOKIE, "")
    if not token or len(token) > 128:
        return None, None
    row = await conn.fetchrow(
        "SELECT * FROM auth_sessions WHERE token_hash=$1 AND user_id IS NOT NULL FOR UPDATE",
        lookup("session", token))
    if not row:
        return None, None
    data = decrypt("auth_sessions", row)
    at = now()
    end = expired(data, at)
    if end:
        stop(data, *end, at)
        await save_session(conn, row, data, None)
        return None, None
    if data["stop_time"] is not None or not await authorized(conn, row):
        if data["stop_time"] is None:
            stop(data, at, "revocation", at)
        await save_session(conn, row, data, None)
        return None, None
    return row, data


@router.post("/login")
async def login(request: Request, payload: LoginInput):
    require_intent(request)
    pool = request.app.state.db_pool
    email = payload.email.strip().lower()
    details = client_details(request)
    await throttle(pool, email, details["ip"])
    async with pool.acquire() as conn:
        user = await conn.fetchrow("SELECT * FROM users WHERE email_lookup_hash=$1", lookup("email", email))
    data = decrypt("users", user) if user else None
    valid = await check_password(payload.password, data["verifier"] if data else None)
    if not valid or not data or not data.get("enabled"):
        raise HTTPException(401, "Email or password is incorrect.")
    token, sid, event_id = secrets.token_urlsafe(32), uuid.uuid4(), uuid.uuid4()
    async with pool.acquire() as conn, conn.transaction():
        # Serialize against account changes. A reset may have happened while the
        # password KDF ran; reject that stale verification before creating a session.
        locked_user = await conn.fetchrow("SELECT * FROM users WHERE id=$1 FOR UPDATE", user["id"])
        verifier_columns = ("password_algorithm", "password_salt", "password_digest", "key_version")
        if (not locked_user
                or any(locked_user[column] != user[column] for column in verifier_columns)):
            raise HTTPException(401, "Email or password is incorrect.")
        if not await authorized(conn, {"user_id": user["id"]}):
            raise HTTPException(401, "Email or password is incorrect.")
        previous, old_data = await locked_session(conn, request)
        if previous:
            at = now()
            stop(old_data, at, "revocation", at)
            await save_session(conn, previous, old_data, None)
        at = now()
        absolute = at + duration("AUTH_ABSOLUTE_SECONDS", 28800)
        content = {"start_time": stamp(at), "last_activity": stamp(at),
                   "idle_deadline": stamp(min(at + duration("AUTH_IDLE_SECONDS", 1800), absolute)),
                   "absolute_deadline": stamp(absolute), "stop_time": None,
                   "stop_reason": None, "processed_at": None,
                   "login_event_id": str(event_id), "logout_event_id": None}
        await insert_record(conn, "auth_sessions", sid, content,
                            id=sid, user_id=user["id"], token_hash=lookup("session", token))
        await audit(conn, event_id, user["id"], sid,
                    {"event": "login", "timestamp": stamp(at), **details})
    response = JSONResponse(session_response(content))
    response.set_cookie(COOKIE, token, path="/api/auth", httponly=True,
                        secure=secure_cookie(), samesite="strict",
                        max_age=int(duration("AUTH_ABSOLUTE_SECONDS", 28800).total_seconds()))
    return response


@router.get("/session")
async def current_session(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        row, data = await locked_session(conn, request)
    return session_response(data) if row else unauthorized()


# Same wording the Activity Logs table shows.
STOP_REASONS = {"logout": "Signed out", "idle_timeout": "Timed out",
                "absolute_expiry": "Session limit reached", "revocation": "Ended by system"}


# The columns needed to show a session's or actor's name.
NAME_COLUMNS = ("u.display_name AS user_display_name, u.name AS user_full_name, "
                "u.key_version AS user_version, u.role_id, r.label AS role_label, "
                "r.key_version AS role_version")


def session_user_name(row):
    if row.get("agent_id"):
        name = decrypt_value("agents", row["agent_id"], "name", row.get("agent_name"),
                             row.get("agent_version"))
        return f"{name or 'Unknown'} (Agent)"
    for column, alias in (("display_name", "user_display_name"), ("name", "user_full_name")):
        name = decrypt_value("users", row["user_id"], column, row.get(alias), row.get("user_version"))
        if name:
            return name
    label = decrypt_value("roles", row.get("role_id"), "label", row.get("role_label"),
                          row.get("role_version"))
    return (label or "").capitalize() or "Unknown user"


async def user_names(conn, ids):
    """Display names for stored user ids, worded as Activity Logs shows them."""
    ids = list({user_id for user_id in ids if user_id})
    if not ids:
        return {}
    rows = await conn.fetch(
        f"SELECT u.id AS user_id, {NAME_COLUMNS} "
        "FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.id = ANY($1::uuid[])", ids)
    return {row["user_id"]: session_user_name(row) for row in rows}


async def actor_names(conn, rows):
    """Names of everyone who created or last updated any of these records."""
    return await user_names(conn, [row[key] for row in rows for key in ("created_by", "updated_by")])


def searchable_text(row, data, display):
    """The visible table columns, one per line so a match cannot span two."""
    end = expired(data, now())
    stopped = stamp(end[0]) if end else data["stop_time"]
    reason = end[1] if end else data["stop_reason"]
    values = [session_user_name(row), "Ended" if stopped else "Open",
              STOP_REASONS.get(reason, (reason or "").replace("_", " "))]
    values += [display.format(instant(value), seconds=True)
               for value in (data["start_time"], data["last_activity"], stopped) if value]
    return "\n".join(values).lower()


@router.get("/logs")
async def activity_logs(
    request: Request,
    before: uuid.UUID | None = None,
    limit: int = Query(default=25, ge=1, le=100),
    startDate: date | None = None,
    endDate: date | None = None,
    search: str = Query(default="", max_length=200),
):
    """Allowlisted session/audit details only; never expose verifiers or tokens."""
    # Direct calls (tests) receive the Query default object rather than a string.
    term = search.strip().lower() if isinstance(search, str) else ""
    display = (await load_display_settings(request.app.state.db_pool)
               if startDate or endDate or term else DisplaySettings())
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        if startDate and endDate and startDate > endDate:
            raise HTTPException(422, "Start date must be on or before end date.")
        rows = []
        cursor = before
        filtered = startDate is not None or endDate is not None or bool(term)
        batch_size = 100 if filtered else limit + 1
        # Session details are encrypted: scan bounded batches and filter BEFORE
        # pagination, so matching records outside the first page are included.
        while len(rows) <= limit:
            batch = await conn.fetch(
                f"SELECT s.*, {NAME_COLUMNS}, a.name AS agent_name, a.key_version AS agent_version "
                "FROM auth_sessions s LEFT JOIN users u ON u.id=s.user_id "
                "LEFT JOIN roles r ON r.id=u.role_id "
                "LEFT JOIN agents a ON a.id=s.agent_id "
                "WHERE ($1::uuid IS NULL OR s.id < $1::uuid) "
                "ORDER BY s.id DESC LIMIT $2", cursor, batch_size,
            )
            for row in batch:
                if filtered:
                    data = decrypt("auth_sessions", row)
                    local_date = instant(data["start_time"]).astimezone(display.zone).date()
                    if startDate and local_date < startDate or endDate and local_date > endDate:
                        continue
                    if term and term not in searchable_text(row, data, display):
                        continue
                rows.append(row)
                if len(rows) > limit:
                    break
            if len(batch) < batch_size or not filtered:
                break
            cursor = batch[-1]["id"]
        page = rows[:limit]
        events = await conn.fetch(
            "SELECT * FROM auth_audit WHERE session_id = ANY($1::uuid[])",
            [row["id"] for row in page],
        ) if page else []

    grouped = {}
    for event in events:
        data = decrypt("auth_audit", event)
        item = {
            "id": str(event["id"]), "event": data["event"],
            "timestamp": data["timestamp"], "ip": data.get("ip"),
            "userAgent": data.get("user_agent") or "",
        }
        if (data["event"] in {"contacts_exported_csv", "contacts_exported_xlsx"}
                and data.get("date_range_recorded") is True):
            item["signupStartDate"] = data.get("start_date")
            item["signupEndDate"] = data.get("end_date")
        grouped.setdefault(event["session_id"], []).append(item)
    items = []
    for row in page:
        data = decrypt("auth_sessions", row)
        user_name = session_user_name(row)
        end = expired(data, now())
        items.append({
            "sessionId": str(row["id"]), "userId": str(row["user_id"] or row.get("agent_id")),
            "userName": user_name,
            "startTime": data["start_time"], "lastActivity": data["last_activity"],
            "idleDeadline": data["idle_deadline"],
            "absoluteDeadline": data["absolute_deadline"],
            "stopTime": stamp(end[0]) if end else data["stop_time"],
            "stopReason": end[1] if end else data["stop_reason"],
            "processedAt": data["processed_at"],
            "events": sorted(grouped.get(row["id"], []), key=lambda e: e["timestamp"]),
        })
    return JSONResponse(
        {"items": items, "nextCursor": str(page[-1]["id"]) if len(rows) > limit else None},
        headers={"Cache-Control": "no-store"},
    )


@router.post("/activity")
async def activity(request: Request):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        row, data = await locked_session(conn, request)
        if row:
            at = now()
            data["last_activity"] = stamp(at)
            data["idle_deadline"] = stamp(min(at + duration("AUTH_IDLE_SECONDS", 1800),
                                               instant(data["absolute_deadline"])))
            await save_session(conn, row, data, row["token_hash"])
    return session_response(data) if row else unauthorized()


@router.post("/logout")
async def logout(request: Request):
    require_intent(request)
    pool = request.app.state.db_pool
    # Commit invalidation BEFORE attempting the audit insert. Pending audit content
    # is encrypted with session history so a crash/write failure can be retried.
    async with pool.acquire() as conn, conn.transaction():
        row, data = await locked_session(conn, request)
        if row:
            at = now()
            event_id = uuid.uuid4()
            stop(data, at, "logout", at)
            data["logout_event_id"] = str(event_id)
            data["pending_logout"] = {"event": "logout", "timestamp": stamp(at),
                                      **client_details(request)}
            await save_session(conn, row, data, None)
    response = Response(status_code=204)
    if row:
        try:
            async with pool.acquire() as conn, conn.transaction():
                current = await conn.fetchrow(
                    "SELECT * FROM auth_sessions WHERE id=$1 FOR UPDATE", row["id"])
                await flush_logout(conn, current, decrypt("auth_sessions", current))
        except Exception:
            response = JSONResponse(
                {"detail": "Signed out. The logout audit is queued for recovery."}, status_code=503)
    clear_cookie(response)
    return response
