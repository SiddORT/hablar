"""Agent sign-in, separate from the superadmin's.

Agents have their own cookie, path, intent header, token hashes and throttle
buckets. Their sessions share the encrypted session history, so Activity Logs
shows them, but carry an agent id and no user id.
"""
import hmac
import logging
import re
import secrets
import uuid
from datetime import timedelta

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from admin_auth import (check_password, client_details, new_verifier, require_intent,
                        secure_cookie, throttle)
from auth_crypto import decrypt, decrypt_value, lookup
from auth_store import (audit, duration, expired, flush_logout, insert_record, instant, now,
                        save_session, stamp, stop, update_record)
from communication_settings import load_email_configuration
from email_delivery import (agent_password_reset_message, event_message, password_reset_link,
                            public_app_url, send_email)
from message_templates import load_delivery

router = APIRouter(prefix="/api/agent", tags=["agents"])
logger = logging.getLogger("hablar.agents")
COOKIE = "hablar_agent"
COOKIE_PATH = "/api/agent"
INVITE_SECONDS = 72 * 3600
INVITATION_WARNING_SECONDS = 24 * 3600
PASSWORD_RESET_SECONDS = 3600
MINIMUM_PASSWORD = 8
COMMON_PASSWORDS = frozenset({
    "12345678",
    "123456789",
    "password",
    "password1",
    "qwerty123",
    "abc12345",
    "iloveyou",
    "admin123",
})
# "Remember me": the whole period, with no idle expiry inside it.
REMEMBER_SECONDS = 30 * 24 * 3600
CODE_LIFETIME = timedelta(minutes=10)
RESEND_AFTER = timedelta(seconds=60)
SEND_WINDOW = timedelta(hours=1)
MAX_SENDS_PER_WINDOW = 5
MAX_ATTEMPTS = 5
BAD_LOGIN = "Email or password is incorrect."
BAD_LINK = "This link is not valid or has expired. Ask HABLAR to send you a new invitation."
BAD_RESET_LINK = "This password reset link is not valid or has expired. Request a new one."
BAD_PASSWORD = f"Use a password of {MINIMUM_PASSWORD} to 1024 characters."
COMMON_PASSWORD_ERROR = "Choose a less common password."
PASSWORD_RESET_REPLY = "If an active agent account matches that email, a password reset link will be sent shortly."
# The same whether or not there is an account, and never names its address.
CODE_REPLY = ("If an active agent account matches, we have emailed a six-digit sign-in code "
              "to its account email.")
BAD_CODE = "That code is not correct or has expired. Check your email or request a new code."
BAD_IDENTIFIER = "Enter your email address or your mobile number with its country code."
CANNOT_SEND_CODE = ("We cannot email sign-in codes right now, so no code was sent. "
                    "Sign in with your password or try again later.")
TOO_MANY_CODES = "Too many codes were requested. Please try again in an hour."


class SetPasswordInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=1024)


class AgentLoginInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=1, max_length=254)
    password: str = Field(min_length=1, max_length=1024)
    remember: StrictBool = False


class AgentSignInCodeRequestInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    identifier: str = Field(min_length=1, max_length=254)


class AgentCodeLoginInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    identifier: str = Field(min_length=1, max_length=254)
    code: str = Field(pattern=r"^[0-9]{6}$")
    remember: StrictBool = False


class AgentPasswordResetRequestInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=1, max_length=254)


class AgentPasswordResetInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=1024)


class AgentPasswordChangeInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    currentPassword: str = Field(min_length=1, max_length=1024)
    newPassword: str = Field(min_length=1, max_length=1024)


# Invitation links

async def create_invitation(conn, agent_id):
    """A new link for one agent, replacing any earlier one. The caller locks the agent."""
    token = secrets.token_urlsafe(32)
    row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1 FOR UPDATE", agent_id)
    sent_at = decrypt("agent_invitations", row)["sentAt"] if row else None
    expires_at = now() + duration("AGENT_INVITE_SECONDS", INVITE_SECONDS)
    content = {"sentAt": sent_at, "expiresAt": stamp(expires_at), "linkType": "invitation"}
    token_hash = lookup("agent-invite", token)
    if row:
        await update_record(conn, "agent_invitations", agent_id, content, token_hash=token_hash)
    else:
        await insert_record(conn, "agent_invitations", agent_id, content,
                            id=agent_id, token_hash=token_hash)
    return token, expires_at


async def mark_sent(conn, agent_id):
    row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1 FOR UPDATE", agent_id)
    content = decrypt("agent_invitations", row)
    await update_record(conn, "agent_invitations", agent_id, {**content, "sentAt": stamp(now())})


async def invalidate_invitation(conn, agent_id):
    """Cancel anything already emailed that could still be used: the link and every code."""
    await conn.execute("UPDATE agent_invitations SET token_hash=NULL WHERE id=$1", agent_id)
    await clear_sign_in_codes(conn, agent_id)
    # The rows stay, so cancelling a code does not reset the resend limits.
    await conn.execute(
        "UPDATE agent_profile_codes SET code_digest=NULL,expires_at=NULL "
        "WHERE email_lookup_hash=ANY($1::bytea[])",
        [profile_code_address(kind, agent_id) for kind in ("email", "mobile")])


def profile_code_address(kind, agent_id):
    """The row holding an agent's code and limits for changing their email or mobile."""
    return lookup("agent-profile-code-request", f"{kind}:{agent_id}")


async def clear_sign_in_codes(conn, agent_id):
    # The rows stay, so cancelling a code does not reset the resend limits.
    await conn.execute(
        "UPDATE agent_sign_in_codes SET code_digest=NULL,expires_at=NULL WHERE agent_id=$1", agent_id)


async def create_password_reset(conn, agent_id):
    """Store a separate, short-lived reset token in the agent's one-link slot."""
    token = secrets.token_urlsafe(32)
    row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1 FOR UPDATE", agent_id)
    sent_at = decrypt("agent_invitations", row)["sentAt"] if row else None
    expires_at = now() + timedelta(seconds=PASSWORD_RESET_SECONDS)
    content = {"sentAt": sent_at, "expiresAt": stamp(expires_at), "linkType": "password_reset"}
    token_hash = lookup("agent-reset", token)
    if row:
        await update_record(conn, "agent_invitations", agent_id, content, token_hash=token_hash)
    else:
        await insert_record(conn, "agent_invitations", agent_id, content,
                            id=agent_id, token_hash=token_hash)
    return token


async def last_invited(conn, agent_ids):
    rows = await conn.fetch("SELECT * FROM agent_invitations WHERE id = ANY($1::uuid[])", list(agent_ids))
    return {row["id"]: decrypt("agent_invitations", row)["sentAt"] for row in rows}


async def invitation_expiry_details(conn, agent_ids):
    """Return deadlines and expiry states for still-recorded invitation tokens only."""
    rows = await conn.fetch(
        "SELECT i.*, c.id AS credential_id FROM agent_invitations i "
        "LEFT JOIN agent_credentials c ON c.id=i.id WHERE i.id = ANY($1::uuid[])",
        list(agent_ids))
    expiries = {}
    expired_ids = set()
    expiring_soon_ids = set()
    at = now()
    for row in rows:
        content = decrypt("agent_invitations", row)
        link_type = content.get("linkType")
        # Before link purposes were recorded, only agents without credentials could
        # have a link in this slot: password resets require an existing credential.
        if link_type is None and row["credential_id"] is None:
            link_type = "invitation"
        if (link_type == "invitation" and row["token_hash"] is not None
                and content.get("expiresAt")):
            expires_at = instant(content["expiresAt"])
            expiries[row["id"]] = content["expiresAt"]
            if at >= expires_at:
                expired_ids.add(row["id"])
            elif expires_at <= at + timedelta(seconds=INVITATION_WARNING_SECONDS):
                expiring_soon_ids.add(row["id"])
    return expiries, expired_ids, expiring_soon_ids


async def expired_unused_invitations(conn, agent_ids):
    """Agents with a still-recorded invitation token whose deadline has passed."""
    _, expired_ids, _ = await invitation_expiry_details(conn, agent_ids)
    return expired_ids


async def usable_invitation(conn, token_hash):
    """The invitation and its Active agent, or None. Locks the agent, then the link."""
    agent_id = await conn.fetchval("SELECT id FROM agent_invitations WHERE token_hash=$1", token_hash)
    if not agent_id:
        return None
    agent = await conn.fetchrow("SELECT * FROM agents WHERE id=$1 FOR UPDATE", agent_id)
    row = await conn.fetchrow(
        "SELECT * FROM agent_invitations WHERE id=$1 AND token_hash=$2 FOR UPDATE", agent_id, token_hash)
    if (not row or agent["status"] != "Active"
            or now() >= instant(decrypt("agent_invitations", row)["expiresAt"])):
        return None
    return agent_id


async def usable_password_reset(conn, token_hash):
    """A reset link and its Active agent with existing credentials, with locks held."""
    agent_id = await conn.fetchval("SELECT id FROM agent_invitations WHERE token_hash=$1", token_hash)
    if not agent_id:
        return None
    agent = await conn.fetchrow("SELECT * FROM agents WHERE id=$1 FOR UPDATE", agent_id)
    row = await conn.fetchrow(
        "SELECT * FROM agent_invitations WHERE id=$1 AND token_hash=$2 FOR UPDATE", agent_id, token_hash)
    credential = await conn.fetchval("SELECT id FROM agent_credentials WHERE id=$1", agent_id)
    if (not row or not agent or agent["status"] != "Active" or not credential
            or now() >= instant(decrypt("agent_invitations", row)["expiresAt"])):
        return None
    return agent_id


# Passwords

def check_new_password(password):
    """The rules for any password chosen by an agent or a caller."""
    if len(password) < MINIMUM_PASSWORD:
        raise HTTPException(422, BAD_PASSWORD)
    if password.casefold() in COMMON_PASSWORDS:
        raise HTTPException(422, COMMON_PASSWORD_ERROR)


async def save_password(conn, agent_id, verifier):
    """Replace the agent's password, keeping when the first one was set. The caller locks the agent."""
    row = await conn.fetchrow("SELECT * FROM agent_credentials WHERE id=$1 FOR UPDATE", agent_id)
    # A password from before the date was recorded stays without one.
    first_set_at = decrypt("agent_credentials", row)["firstSetAt"] if row else stamp(now())
    await conn.execute("DELETE FROM agent_credentials WHERE id=$1", agent_id)
    await insert_record(conn, "agent_credentials", agent_id,
                        {"verifier": verifier, "firstSetAt": first_set_at}, id=agent_id)


async def first_password_set(conn, agent_ids):
    rows = await conn.fetch("SELECT id,first_set_at,key_version FROM agent_credentials "
                            "WHERE id = ANY($1::uuid[])", list(agent_ids))
    return {row["id"]: decrypt_value("agent_credentials", row["id"], "first_set_at",
                                     row["first_set_at"], row["key_version"]) for row in rows}


# Sessions

async def end_agent_sessions(conn, agent_id):
    for row in await conn.fetch(
            "SELECT * FROM auth_sessions WHERE agent_id=$1 AND token_hash IS NOT NULL FOR UPDATE", agent_id):
        data = decrypt("auth_sessions", row)
        at = now()
        end = expired(data, at)
        if end:
            stop(data, *end, at)
        elif data["stop_time"] is None:
            stop(data, at, "revocation", at)
        await save_session(conn, row, data, None)


async def locked_agent_session(conn, request):
    token = request.cookies.get(COOKIE, "")
    if not token or len(token) > 128:
        return None, None
    row = await conn.fetchrow(
        "SELECT * FROM auth_sessions WHERE token_hash=$1 AND agent_id IS NOT NULL FOR UPDATE",
        lookup("agent-session", token))
    if not row:
        return None, None
    data = decrypt("auth_sessions", row)
    at = now()
    end = expired(data, at)
    if end:
        stop(data, *end, at)
        await save_session(conn, row, data, None)
        return None, None
    active = await conn.fetchval("SELECT status='Active' FROM agents WHERE id=$1", row["agent_id"])
    if data["stop_time"] is not None or not active:
        if data["stop_time"] is None:
            stop(data, at, "revocation", at)
        await save_session(conn, row, data, None)
        return None, None
    return row, data


async def agent_name(conn, agent_id):
    row = await conn.fetchrow("SELECT id,name,key_version FROM agents WHERE id=$1", agent_id)
    return decrypt_value("agents", row["id"], "name", row["name"], row["key_version"]) or ""


def session_response(data, name):
    return {"authenticated": True, "role": "agent", "name": name,
            "idleExpiresAt": data["idle_deadline"],
            "absoluteExpiresAt": data["absolute_deadline"]}


def clear_cookie(response):
    response.delete_cookie(COOKIE, path=COOKIE_PATH, secure=secure_cookie(),
                           httponly=True, samesite="strict")


def unauthorized():
    response = JSONResponse({"detail": "Sign in to continue."}, status_code=401)
    clear_cookie(response)
    return response


# Operations

async def deliver_password_reset(mail_config, recipient, base, token):
    try:
        await send_email(mail_config, agent_password_reset_message(
            recipient, password_reset_link(base, token)))
    except Exception:
        # SMTP exception text can contain the recipient or message.
        logger.warning("An agent password reset email could not be sent.")


@router.post("/password-reset-requests", status_code=202)
async def request_password_reset(request: Request, payload: AgentPasswordResetRequestInput,
                                 background_tasks: BackgroundTasks):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    email = payload.email.strip().lower()
    details = client_details(request)
    await throttle(pool, email, details["ip"], scope="agent-reset-")
    config, missing = await load_email_configuration(pool)
    base = public_app_url()
    token = None
    if config is not None and not missing and base:
        async with pool.acquire() as conn, conn.transaction():
            agent = await conn.fetchrow(
                "SELECT a.* FROM agents a JOIN agent_credentials c ON c.id=a.id "
                "WHERE a.email_lookup_hash=$1 AND a.status='Active' FOR UPDATE OF a",
                lookup("agent-email", email))
            if agent:
                token = await create_password_reset(conn, agent["id"])
                recipient = decrypt("agents", agent)["email"]
    if token:
        background_tasks.add_task(deliver_password_reset, config, recipient, base, token)
    return JSONResponse({"message": PASSWORD_RESET_REPLY}, status_code=202, background=background_tasks)


@router.post("/set-password", status_code=204)
async def set_password(request: Request, payload: SetPasswordInput):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    await throttle(pool, payload.token, client_details(request)["ip"], scope="agent-link-")
    if len(payload.password) < MINIMUM_PASSWORD:
        raise HTTPException(422, BAD_PASSWORD)
    if payload.password.casefold() in COMMON_PASSWORDS:
        raise HTTPException(422, COMMON_PASSWORD_ERROR)
    token_hash = lookup("agent-invite", payload.token)
    # Refuse a bad link before paying for a password hash; checked again when saving.
    async with pool.acquire() as conn, conn.transaction():
        if not await usable_invitation(conn, token_hash):
            raise HTTPException(400, BAD_LINK)
    verifier = await new_verifier(payload.password)
    async with pool.acquire() as conn, conn.transaction():
        agent_id = await usable_invitation(conn, token_hash)
        if not agent_id:
            raise HTTPException(400, BAD_LINK)
        await save_password(conn, agent_id, verifier)
        await invalidate_invitation(conn, agent_id)
        await end_agent_sessions(conn, agent_id)
    return Response(status_code=204)


@router.post("/reset-password", status_code=204)
async def reset_password(request: Request, payload: AgentPasswordResetInput):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    await throttle(pool, payload.token, client_details(request)["ip"], scope="agent-link-")
    if len(payload.password) < MINIMUM_PASSWORD:
        raise HTTPException(422, BAD_PASSWORD)
    if payload.password.casefold() in COMMON_PASSWORDS:
        raise HTTPException(422, COMMON_PASSWORD_ERROR)
    token_hash = lookup("agent-reset", payload.token)
    async with pool.acquire() as conn, conn.transaction():
        if not await usable_password_reset(conn, token_hash):
            raise HTTPException(400, BAD_RESET_LINK)
    verifier = await new_verifier(payload.password)
    async with pool.acquire() as conn, conn.transaction():
        agent_id = await usable_password_reset(conn, token_hash)
        if not agent_id:
            raise HTTPException(400, BAD_RESET_LINK)
        await save_password(conn, agent_id, verifier)
        await invalidate_invitation(conn, agent_id)
        await end_agent_sessions(conn, agent_id)
    return Response(status_code=204)


@router.post("/change-password", status_code=204)
async def change_password(request: Request, payload: AgentPasswordChangeInput):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    token = request.cookies.get(COOKIE, "")
    if not token or len(token) > 128:
        return unauthorized()

    token_hash = lookup("agent-session", token)
    async with pool.acquire() as conn, conn.transaction():
        agent_id = await conn.fetchval(
            "SELECT agent_id FROM auth_sessions WHERE token_hash=$1 AND agent_id IS NOT NULL",
            token_hash)
        if not agent_id:
            return unauthorized()
        await conn.fetchrow("SELECT id FROM agents WHERE id=$1 FOR UPDATE", agent_id)
        session, _ = await locked_agent_session(conn, request)
        if not session or session["agent_id"] != agent_id:
            return unauthorized()
        credential = await conn.fetchrow("SELECT * FROM agent_credentials WHERE id=$1", agent_id)
        verifier = decrypt("agent_credentials", credential)["verifier"] if credential else None
        if not verifier:
            return unauthorized()

    await throttle(pool, str(agent_id), client_details(request)["ip"], scope="agent-password-change-")
    if not await check_password(payload.currentPassword, verifier):
        raise HTTPException(401, "The current password is incorrect.")
    if len(payload.newPassword) < MINIMUM_PASSWORD:
        raise HTTPException(422, BAD_PASSWORD)
    if payload.newPassword.casefold() in COMMON_PASSWORDS:
        raise HTTPException(422, COMMON_PASSWORD_ERROR)
    replacement_verifier = await new_verifier(payload.newPassword)

    async with pool.acquire() as conn, conn.transaction():
        await conn.fetchrow("SELECT id FROM agents WHERE id=$1 FOR UPDATE", agent_id)
        session, _ = await locked_agent_session(conn, request)
        credential = await conn.fetchrow("SELECT * FROM agent_credentials WHERE id=$1", agent_id)
        if (not session or session["agent_id"] != agent_id or not credential
                or decrypt("agent_credentials", credential)["verifier"] != verifier):
            return unauthorized()
        await save_password(conn, agent_id, replacement_verifier)
        await invalidate_invitation(conn, agent_id)
        await end_agent_sessions(conn, agent_id)

    response = Response(status_code=204)
    clear_cookie(response)
    return response


@router.post("/login")
async def login(request: Request, payload: AgentLoginInput):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    email = payload.email.strip().lower()
    details = client_details(request)
    await throttle(pool, email, details["ip"], scope="agent-")
    async with pool.acquire() as conn:
        found = await conn.fetchrow(
            "SELECT c.* FROM agent_credentials c JOIN agents a ON a.id=c.id "
            "WHERE a.email_lookup_hash=$1", lookup("agent-email", email))
    verifier = decrypt("agent_credentials", found)["verifier"] if found else None
    if not await check_password(payload.password, verifier):
        raise HTTPException(401, BAD_LOGIN)
    async with pool.acquire() as conn, conn.transaction():
        # Serialize against deactivation, an email change and a password reset.
        agent = await conn.fetchrow("SELECT * FROM agents WHERE id=$1 FOR UPDATE", found["id"])
        current = await conn.fetchrow("SELECT * FROM agent_credentials WHERE id=$1", found["id"])
        if (agent["status"] != "Active" or bytes(agent["email_lookup_hash"]) != lookup("agent-email", email)
                or not current or decrypt("agent_credentials", current)["verifier"] != verifier):
            raise HTTPException(401, BAD_LOGIN)
        token, content, name = await start_session(conn, request, agent["id"], payload.remember, details)
    return signed_in_response(token, content, name, payload.remember)


def session_lifetime(remember):
    if remember:
        return timedelta(seconds=REMEMBER_SECONDS)
    return duration("AUTH_ABSOLUTE_SECONDS", 28800)


async def start_session(conn, request, agent_id, remember, details):
    """Replace this browser's session and audit the sign-in. The caller locks the agent."""
    token, sid, event_id = secrets.token_urlsafe(32), uuid.uuid4(), uuid.uuid4()
    previous, old_data = await locked_agent_session(conn, request)
    if previous:
        at = now()
        stop(old_data, at, "revocation", at)
        await save_session(conn, previous, old_data, None)
    at = now()
    absolute = at + session_lifetime(remember)
    idle = absolute if remember else min(at + duration("AUTH_IDLE_SECONDS", 1800), absolute)
    content = {"start_time": stamp(at), "last_activity": stamp(at),
               "idle_deadline": stamp(idle),
               "absolute_deadline": stamp(absolute), "stop_time": None,
               "stop_reason": None, "processed_at": None,
               "login_event_id": str(event_id), "logout_event_id": None}
    await insert_record(conn, "auth_sessions", sid, content,
                        id=sid, agent_id=agent_id, token_hash=lookup("agent-session", token))
    await audit(conn, event_id, None, sid,
                {"event": "login", "timestamp": stamp(at), **details}, agent_id=agent_id)
    return token, content, await agent_name(conn, agent_id)


def signed_in_response(token, content, name, remember):
    response = JSONResponse(session_response(content, name))
    response.set_cookie(COOKIE, token, path=COOKIE_PATH, httponly=True,
                        secure=secure_cookie(), samesite="strict",
                        max_age=int(session_lifetime(remember).total_seconds()))
    return response


# One-time code sign-in. Only email delivery exists; SMS would be a second sender.

def sign_in_identifier(value):
    """("email" or "mobile", normalised value). A bare ten-digit number is Indian."""
    value = value.strip()
    if "@" in value:
        return "email", value.lower()
    number = re.sub(r"[\s().-]", "", value)
    if re.fullmatch(r"0?[0-9]{10}", number):
        number = "+91" + number[-10:]
    elif re.fullmatch(r"91[0-9]{10}", number):
        number = "+" + number
    elif number.startswith("00"):
        number = "+" + number[2:]
    if not re.fullmatch(r"\+[1-9][0-9]{6,14}", number):
        raise HTTPException(422, BAD_IDENTIFIER)
    return "mobile", number


async def locked_code_agent(conn, kind, value):
    """The Active agent with a password who has this email or mobile, locked, or None."""
    column = {"email": "email_lookup_hash", "mobile": "mobile_lookup_hash"}[kind]
    return await conn.fetchrow(
        "SELECT a.* FROM agents a JOIN agent_credentials c ON c.id=a.id "
        f"WHERE a.{column}=$1 AND a.status='Active' FOR UPDATE OF a", lookup(f"agent-{kind}", value))


def code_digest(agent_id, code):
    return lookup("agent-code", f"{agent_id}:{code}")


async def reserve_code_send(pool, address):
    """Count one request for what was typed, whether or not it matches an account."""
    at = now()
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute(
            "DELETE FROM agent_sign_in_codes WHERE lookup_hash<>$1 AND window_started_at<$2 "
            "AND (expires_at IS NULL OR expires_at<$3)", address, at - SEND_WINDOW, at)
        await conn.execute(
            "INSERT INTO agent_sign_in_codes(lookup_hash,window_started_at,sends) "
            "VALUES($1,$2,0) ON CONFLICT DO NOTHING", address, at)
        row = await conn.fetchrow(
            "SELECT * FROM agent_sign_in_codes WHERE lookup_hash=$1 FOR UPDATE", address)
        if row["sent_at"] and at - row["sent_at"] < RESEND_AFTER:
            wait = max(1, int((row["sent_at"] + RESEND_AFTER - at).total_seconds()))
            raise HTTPException(429, f"Please wait {wait} seconds before asking for another code.",
                                headers={"Retry-After": str(wait)})
        started, sends = row["window_started_at"], row["sends"]
        if at - started >= SEND_WINDOW:
            started, sends = at, 0
        if sends >= MAX_SENDS_PER_WINDOW:
            raise HTTPException(429, TOO_MANY_CODES)
        await conn.execute(
            "UPDATE agent_sign_in_codes SET sent_at=$2,window_started_at=$3,sends=$4 "
            "WHERE lookup_hash=$1", address, at, started, sends + 1)


async def deliver_code_by_email(mail_config, template, recipient, code):
    try:
        await send_email(mail_config, event_message("agent_sign_in_code", recipient, template, {
            "verification_code": code,
            "expiry_minutes": str(int(CODE_LIFETIME.total_seconds() // 60)),
        }))
    except Exception:
        # SMTP exception text can contain the recipient or message.
        logger.warning("An agent sign-in code email could not be sent.")


@router.post("/sign-in-code-requests", status_code=202)
async def request_sign_in_code(request: Request, payload: AgentSignInCodeRequestInput,
                               background_tasks: BackgroundTasks):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    kind, value = sign_in_identifier(payload.identifier)
    await throttle(pool, value, client_details(request)["ip"], scope="agent-code-send-")
    # Checked before looking for an account, so this answer reveals nothing either.
    template, blocked = await load_delivery(pool, "agent_sign_in_code")
    config, missing = await load_email_configuration(pool)
    if blocked or config is None or missing:
        logger.warning("An agent sign-in code could not be sent: %s.", blocked or "email is not set up")
        raise HTTPException(503, CANNOT_SEND_CODE)
    address = lookup("agent-code-request", value)
    await reserve_code_send(pool, address)
    async with pool.acquire() as conn, conn.transaction():
        agent = await locked_code_agent(conn, kind, value)
        if agent:
            code = f"{secrets.randbelow(1_000_000):06d}"
            # One live code per agent, however it was asked for.
            await clear_sign_in_codes(conn, agent["id"])
            await conn.execute(
                "UPDATE agent_sign_in_codes SET agent_id=$2,code_digest=$3,expires_at=$4,attempts=0 "
                "WHERE lookup_hash=$1", address, agent["id"], code_digest(agent["id"], code),
                now() + CODE_LIFETIME)
            background_tasks.add_task(deliver_code_by_email, config, template,
                                      decrypt("agents", agent)["email"], code)
    return JSONResponse({"message": CODE_REPLY,
                         "resendAfterSeconds": int(RESEND_AFTER.total_seconds()),
                         "expiresInMinutes": int(CODE_LIFETIME.total_seconds() // 60)},
                        status_code=202, background=background_tasks)


@router.post("/code-login")
async def code_login(request: Request, payload: AgentCodeLoginInput):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    kind, value = sign_in_identifier(payload.identifier)
    details = client_details(request)
    await throttle(pool, value, details["ip"], scope="agent-code-")
    session = None
    async with pool.acquire() as conn, conn.transaction():
        agent = await locked_code_agent(conn, kind, value)
        row = agent and await conn.fetchrow(
            "SELECT * FROM agent_sign_in_codes WHERE agent_id=$1 AND code_digest IS NOT NULL "
            "FOR UPDATE", agent["id"])
        if row and row["expires_at"] > now() and row["attempts"] < MAX_ATTEMPTS:
            if hmac.compare_digest(bytes(row["code_digest"]), code_digest(agent["id"], payload.code)):
                await clear_sign_in_codes(conn, agent["id"])
                session = await start_session(conn, request, agent["id"], payload.remember, details)
            else:
                await conn.execute(
                    "UPDATE agent_sign_in_codes SET attempts=attempts+1 WHERE lookup_hash=$1",
                    row["lookup_hash"])
    # Raised after the transaction, so a wrong attempt stays counted.
    if not session:
        raise HTTPException(401, BAD_CODE)
    return signed_in_response(*session, payload.remember)


@router.get("/session")
async def current_session(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        row, data = await locked_agent_session(conn, request)
        name = await agent_name(conn, row["agent_id"]) if row else ""
    return session_response(data, name) if row else unauthorized()


@router.get("/sessions")
async def list_agent_sessions(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_agent_session(conn, request)
        if not current:
            return unauthorized()
        rows = await conn.fetch(
            "SELECT * FROM auth_sessions WHERE agent_id=$1 AND token_hash IS NOT NULL "
            "ORDER BY id DESC FOR UPDATE", current["agent_id"])
        sessions = []
        login_event_ids = []
        for row in rows:
            data = decrypt("auth_sessions", row)
            at = now()
            if data["stop_time"] is not None:
                await save_session(conn, row, data, None)
                continue
            end = expired(data, at)
            if end:
                stop(data, *end, at)
                await save_session(conn, row, data, None)
                continue
            login_event_ids.append(uuid.UUID(data["login_event_id"]))
            sessions.append(({
                "sessionId": str(row["id"]),
                "current": row["id"] == current["id"],
                "startedAt": data["start_time"],
                "lastActivityAt": data["last_activity"],
                "idleExpiresAt": data["idle_deadline"],
                "absoluteExpiresAt": data["absolute_deadline"],
                "ip": None,
                "userAgent": "",
            }, str(data["login_event_id"])))
        events = await conn.fetch(
            "SELECT * FROM auth_audit WHERE id=ANY($1::uuid[]) AND agent_id=$2",
            login_event_ids, current["agent_id"],
        ) if login_event_ids else []
        event_details = {str(event["id"]): decrypt("auth_audit", event) for event in events}
        for session, event_id in sessions:
            details = event_details.get(event_id, {})
            session["ip"] = details.get("ip")
            session["userAgent"] = details.get("user_agent") or ""
        sessions.sort(key=lambda entry: entry[0]["startedAt"], reverse=True)
    return JSONResponse({"items": [item for item, _ in sessions]},
                        headers={"Cache-Control": "no-store"})


@router.delete("/sessions/{session_id}", status_code=204)
async def revoke_agent_session(session_id: uuid.UUID, request: Request):
    require_intent(request, "agent")
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_agent_session(conn, request)
        if not current:
            return unauthorized()
        target = await conn.fetchrow(
            "SELECT * FROM auth_sessions WHERE id=$1 AND agent_id=$2 FOR UPDATE",
            session_id, current["agent_id"])
        if not target or target["token_hash"] is None:
            raise HTTPException(404, "That active session could not be found.")
        if target["id"] == current["id"]:
            raise HTTPException(409, "You cannot end the session you are using.")
        data = decrypt("auth_sessions", target)
        at = now()
        end = expired(data, at)
        if end:
            stop(data, *end, at)
        elif data["stop_time"] is None:
            stop(data, at, "revocation", at)
        await save_session(conn, target, data, None)
    return Response(status_code=204)


@router.post("/logout")
async def logout(request: Request):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    # As for the superadmin: invalidate first, so a failed audit cannot keep a session open.
    async with pool.acquire() as conn, conn.transaction():
        row, data = await locked_agent_session(conn, request)
        if row:
            at = now()
            stop(data, at, "logout", at)
            data["logout_event_id"] = str(uuid.uuid4())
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
