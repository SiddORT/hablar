"""Agent sign-in, separate from the superadmin's.

Agents have their own cookie, path, intent header, token hashes and throttle
buckets. Their sessions share the encrypted session history, so Activity Logs
shows them, but carry an agent id and no user id.
"""
import logging
import secrets
import uuid
from datetime import timedelta

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from admin_auth import (check_password, client_details, new_verifier, require_intent,
                        secure_cookie, throttle)
from auth_crypto import decrypt, decrypt_value, lookup
from auth_store import (audit, duration, expired, flush_logout, insert_record, instant, now,
                        save_session, stamp, stop, update_record)
from communication_settings import load_email_configuration
from email_delivery import (agent_password_reset_message, password_reset_link, public_app_url,
                            send_email)

router = APIRouter(prefix="/api/agent", tags=["agents"])
logger = logging.getLogger("hablar.agents")
COOKIE = "hablar_agent"
COOKIE_PATH = "/api/agent"
INVITE_SECONDS = 72 * 3600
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
BAD_LOGIN = "Email or password is incorrect."
BAD_LINK = "This link is not valid or has expired. Ask HABLAR to send you a new invitation."
BAD_RESET_LINK = "This password reset link is not valid or has expired. Request a new one."
BAD_PASSWORD = f"Use a password of {MINIMUM_PASSWORD} to 1024 characters."
COMMON_PASSWORD_ERROR = "Choose a less common password."
PASSWORD_RESET_REPLY = "If an active agent account matches that email, a password reset link will be sent shortly."


class SetPasswordInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=1024)


class AgentLoginInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=1, max_length=254)
    password: str = Field(min_length=1, max_length=1024)


class AgentPasswordResetRequestInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=1, max_length=254)


class AgentPasswordResetInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=1024)


# Invitation links

async def create_invitation(conn, agent_id):
    """A new link for one agent, replacing any earlier one. The caller locks the agent."""
    token = secrets.token_urlsafe(32)
    row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1 FOR UPDATE", agent_id)
    sent_at = decrypt("agent_invitations", row)["sentAt"] if row else None
    expires_at = now() + duration("AGENT_INVITE_SECONDS", INVITE_SECONDS)
    content = {"sentAt": sent_at, "expiresAt": stamp(expires_at)}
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
    await conn.execute("UPDATE agent_invitations SET token_hash=NULL WHERE id=$1", agent_id)


async def create_password_reset(conn, agent_id):
    """Store a separate, short-lived reset token in the agent's one-link slot."""
    token = secrets.token_urlsafe(32)
    row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1 FOR UPDATE", agent_id)
    sent_at = decrypt("agent_invitations", row)["sentAt"] if row else None
    expires_at = now() + timedelta(seconds=PASSWORD_RESET_SECONDS)
    content = {"sentAt": sent_at, "expiresAt": stamp(expires_at)}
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
    token, sid, event_id = secrets.token_urlsafe(32), uuid.uuid4(), uuid.uuid4()
    async with pool.acquire() as conn, conn.transaction():
        # Serialize against deactivation, an email change and a password reset.
        agent = await conn.fetchrow("SELECT * FROM agents WHERE id=$1 FOR UPDATE", found["id"])
        current = await conn.fetchrow("SELECT * FROM agent_credentials WHERE id=$1", found["id"])
        if (agent["status"] != "Active" or bytes(agent["email_lookup_hash"]) != lookup("agent-email", email)
                or not current or decrypt("agent_credentials", current)["verifier"] != verifier):
            raise HTTPException(401, BAD_LOGIN)
        previous, old_data = await locked_agent_session(conn, request)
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
                            id=sid, agent_id=agent["id"], token_hash=lookup("agent-session", token))
        await audit(conn, event_id, None, sid,
                    {"event": "login", "timestamp": stamp(at), **details}, agent_id=agent["id"])
        name = await agent_name(conn, agent["id"])
    response = JSONResponse(session_response(content, name))
    response.set_cookie(COOKIE, token, path=COOKIE_PATH, httponly=True,
                        secure=secure_cookie(), samesite="strict",
                        max_age=int(duration("AUTH_ABSOLUTE_SECONDS", 28800).total_seconds()))
    return response


@router.get("/session")
async def current_session(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        row, data = await locked_agent_session(conn, request)
        name = await agent_name(conn, row["agent_id"]) if row else ""
    return session_response(data, name) if row else unauthorized()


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
