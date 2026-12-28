"""Caller sign-in, separate from agent and superadmin sign-in.

Callers (stored as "listeners") have their own cookie, path, intent header, token
hashes, session table and throttle buckets.
"""
import logging
import secrets
from datetime import timedelta

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from admin_auth import (check_password, client_details, require_intent, secure_cookie,
                        throttle)
from auth_crypto import decrypt, lookup
from auth_store import duration, now, stamp
from coin_wallet import wallet_summary
from communication_settings import load_email_configuration
from display_settings import load_display_settings
from email_codes import (LOCKED_CODE, check_code, code_message, new_code, reserve_send,
                         sent_response, store_code)
from email_delivery import send_email
from message_templates import load_delivery

router = APIRouter(prefix="/api/caller", tags=["callers"])
logger = logging.getLogger("hablar.callers")
COOKIE = "hablar_caller"
COOKIE_PATH = "/api/caller"
CODES = "caller_sign_in_codes"
BAD_LOGIN = "Email or password is incorrect."
# The same whether or not there is an account, and never names its address.
CODE_REPLY = "If a caller account matches, we have emailed a six-digit sign-in code to it."
BAD_CODE = ("That code may be incorrect or expired. Try entering it again, or request a new "
           "code if it has expired.")
CANNOT_SEND_CODE = ("We cannot email sign-in codes right now, so no code was sent. "
                    "Sign in with your password or try again later.")


class CallerLoginInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=1, max_length=254)
    password: str = Field(min_length=1, max_length=1024)


class CallerSignInCodeRequestInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=1, max_length=254)


class CallerCodeLoginInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=1, max_length=254)
    code: str = Field(pattern=r"^[0-9]{6}$")


def account_hash(email):
    return lookup("listener-email", email)


def code_address(email):
    return lookup("caller-sign-in-email", email)


def code_digest(address, code):
    return lookup("caller-sign-in-code", f"{address.hex()}:{code}")


def token_hash(token):
    return lookup("caller-session", token)


def session_lifetime():
    return duration("AUTH_ABSOLUTE_SECONDS", 28800)


async def current_caller_session(conn, request):
    """The live session row for this browser, or None. An expired one is removed."""
    token = request.cookies.get(COOKIE, "")
    if not token or len(token) > 128:
        return None
    row = await conn.fetchrow(
        "SELECT * FROM caller_sessions WHERE token_hash=$1 FOR UPDATE", token_hash(token))
    if row and now() >= min(row["idle_expires_at"], row["expires_at"]):
        await conn.execute("DELETE FROM caller_sessions WHERE token_hash=$1", row["token_hash"])
        return None
    return row


async def profile(conn, session, display):
    caller = await conn.fetchrow("SELECT * FROM listeners WHERE id=$1", session["listener_id"])
    data = decrypt("listeners", caller)
    wallet = await wallet_summary(conn, session["listener_id"], display)
    return {"authenticated": True, "role": "caller",
            "name": f"{data['firstName']} {data['lastName']}", **wallet,
            "idleExpiresAt": stamp(session["idle_expires_at"]),
            "absoluteExpiresAt": stamp(session["expires_at"])}


async def start_session(conn, request, listener_id, display):
    """Replace this browser's session. Returns the new token and the caller's profile."""
    previous = await current_caller_session(conn, request)
    at = now()
    await conn.execute(
        "DELETE FROM caller_sessions WHERE expires_at<=$1 OR token_hash=$2",
        at, previous["token_hash"] if previous else None)
    token = secrets.token_urlsafe(32)
    expires = at + session_lifetime()
    idle = min(at + duration("AUTH_IDLE_SECONDS", 1800), expires)
    session = await conn.fetchrow(
        "INSERT INTO caller_sessions(token_hash,listener_id,idle_expires_at,expires_at) "
        "VALUES($1,$2,$3,$4) RETURNING *", token_hash(token), listener_id, idle, expires)
    return token, await profile(conn, session, display)


def signed_in_response(token, content):
    response = JSONResponse(content)
    response.set_cookie(COOKIE, token, path=COOKIE_PATH, httponly=True,
                        secure=secure_cookie(), samesite="strict",
                        max_age=int(session_lifetime().total_seconds()))
    return response


def clear_cookie(response):
    response.delete_cookie(COOKIE, path=COOKIE_PATH, secure=secure_cookie(),
                           httponly=True, samesite="strict")


def unauthorized():
    response = JSONResponse({"detail": "Sign in to continue."}, status_code=401)
    clear_cookie(response)
    return response


@router.post("/login")
async def login(request: Request, payload: CallerLoginInput):
    require_intent(request, "caller")
    pool = request.app.state.db_pool
    email = payload.email.strip().lower()
    await throttle(pool, email, client_details(request)["ip"], scope="caller-")
    async with pool.acquire() as conn:
        found = await conn.fetchrow(
            "SELECT c.* FROM caller_credentials c JOIN listeners l ON l.id=c.id "
            "WHERE l.email_lookup_hash=$1", account_hash(email))
    verifier = decrypt("caller_credentials", found)["verifier"] if found else None
    if not await check_password(payload.password, verifier):
        raise HTTPException(401, BAD_LOGIN)
    display = await load_display_settings(pool)
    async with pool.acquire() as conn, conn.transaction():
        token, content = await start_session(conn, request, found["id"], display)
    return signed_in_response(token, content)


async def deliver_code(mail_config, template, recipient, code):
    if recipient is None or code is None:
        return
    try:
        await send_email(mail_config, code_message("caller_sign_in_code", recipient, template, code))
    except Exception:
        # SMTP exception text can contain the recipient or message.
        logger.warning("A caller sign-in code email could not be sent.")


@router.post("/sign-in-code-requests", status_code=202)
async def request_sign_in_code(request: Request, payload: CallerSignInCodeRequestInput,
                               background_tasks: BackgroundTasks):
    require_intent(request, "caller")
    pool = request.app.state.db_pool
    email = payload.email.strip().lower()
    await throttle(pool, email, client_details(request)["ip"], scope="caller-code-send-")
    # Checked before looking for an account, so this answer reveals nothing either.
    template, blocked = await load_delivery(pool, "caller_sign_in_code")
    config, missing = await load_email_configuration(pool)
    if blocked or config is None or missing:
        logger.warning("A caller sign-in code could not be sent: %s.", blocked or "email is not set up")
        raise HTTPException(503, CANNOT_SEND_CODE)
    address = code_address(email)
    await reserve_send(pool, CODES, address)
    async with pool.acquire() as conn, conn.transaction():
        exists = await conn.fetchval(
            "SELECT 1 FROM listeners WHERE email_lookup_hash=$1", account_hash(email))
        code = new_code()
        digest = code_digest(address, code)
        # Keep the code-state write and post-response task on both paths. Unknown
        # addresses retain a cleared code row and never receive a message.
        await store_code(conn, CODES, address, digest if exists else None)
        background_tasks.add_task(
            deliver_code, config, template, email if exists else None, code if exists else None)
    return JSONResponse(sent_response(CODE_REPLY), status_code=202, background=background_tasks)


@router.post("/code-login")
async def code_login(request: Request, payload: CallerCodeLoginInput):
    require_intent(request, "caller")
    pool = request.app.state.db_pool
    email = payload.email.strip().lower()
    await throttle(pool, email, client_details(request)["ip"], scope="caller-code-")
    address = code_address(email)
    session = None
    display = await load_display_settings(pool)
    async with pool.acquire() as conn, conn.transaction():
        code_error = await check_code(conn, CODES, address, code_digest(address, payload.code))
        if code_error is None:
            # check_code locks the row through this transaction. Clearing the
            # digest here makes a simultaneous request observe a consumed code.
            await conn.execute(
                f"UPDATE {CODES} SET code_digest=NULL,expires_at=NULL WHERE email_lookup_hash=$1",
                address)
            listener_id = await conn.fetchval(
                "SELECT id FROM listeners WHERE email_lookup_hash=$1", account_hash(email))
            if listener_id:
                session = await start_session(conn, request, listener_id, display)
    # Raised after the transaction, so a wrong attempt stays counted.
    if not session:
        if code_error == LOCKED_CODE:
            raise HTTPException(429, LOCKED_CODE)
        raise HTTPException(401, BAD_CODE)
    return signed_in_response(*session)


@router.get("/session")
async def current_session(request: Request):
    display = await load_display_settings(request.app.state.db_pool)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await current_caller_session(conn, request)
        content = await profile(conn, session, display) if session else None
    return content or unauthorized()


@router.post("/logout", status_code=204)
async def logout(request: Request):
    require_intent(request, "caller")
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await current_caller_session(conn, request)
        if session:
            await conn.execute(
                "DELETE FROM caller_sessions WHERE token_hash=$1", session["token_hash"])
    response = Response(status_code=204)
    clear_cookie(response)
    return response
