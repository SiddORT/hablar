"""The signed-in agent's own profile: their details, contact changes and chosen issues.

A new email address is proven by a code sent to it. A new mobile number is approved
by a code sent to the agent's current email: nothing is sent by SMS.
"""
import logging
from uuid import UUID

import asyncpg
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from admin_auth import require_intent
from agent_auth import (COOKIE, invalidate_invitation, locked_agent_session, profile_code_address,
                        unauthorized)
from agents import (DUPLICATE, MISSING_ABOUT, AgentDetailsInput, AgentEmailInput, AgentMobileInput,
                    resolved)
from auth_crypto import decrypt, lookup
from auth_store import update_record
from communication_settings import load_email_configuration
from email_codes import (CANNOT_SEND, check_code, expiry_minutes, new_code, reserve_send,
                         sent_response, store_code)
from email_delivery import agent_contact_code_message, send_email

logger = logging.getLogger("hablar.agents")
router = APIRouter(prefix="/api/agent/profile", tags=["agents"])
CODES = "agent_profile_codes"
NOT_SENT = "We could not send the code. Please try again."
SAME_EMAIL = "That is already your email address."
SAME_MOBILE = "That is already your mobile number."
UNAVAILABLE_ISSUE = "One of the chosen issues is no longer available. Check your choices and save again."


class EmailChangeInput(AgentEmailInput):
    code: str = Field(pattern=r"^[0-9]{6}$")


class MobileChangeInput(AgentMobileInput):
    code: str = Field(pattern=r"^[0-9]{6}$")


class IssueChoicesInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    issueIds: list[UUID] = Field(max_length=500)


async def signed_in_agent(conn, request):
    """The signed-in agent's row, or None. Locks the agent before the session, as elsewhere."""
    token = request.cookies.get(COOKIE, "")
    if not token or len(token) > 128:
        return None
    agent_id = await conn.fetchval(
        "SELECT agent_id FROM auth_sessions WHERE token_hash=$1 AND agent_id IS NOT NULL",
        lookup("agent-session", token))
    if not agent_id:
        return None
    row = await conn.fetchrow("SELECT * FROM agents WHERE id=$1 FOR UPDATE", agent_id)
    session, _ = await locked_agent_session(conn, request)
    return row if session and session["agent_id"] == agent_id else None


async def profile(conn, row):
    data = decrypt("agents", row)
    issues = await conn.fetch(
        "SELECT id,name,description FROM issues WHERE status='Active' ORDER BY lower(name),id")
    chosen = {entry["issue_id"] for entry in await conn.fetch(
        "SELECT issue_id FROM agent_issues WHERE agent_id=$1", row["id"])}
    active_ids = {issue["id"] for issue in issues}
    return {**{field: value or "" for field, value in data.items()},
            "issues": [{"id": str(issue["id"]), "name": issue["name"],
                        "description": issue["description"]} for issue in issues],
            # Only those still offered.
            "issueIds": [str(issue["id"]) for issue in issues if issue["id"] in chosen],
            "unavailableIssueCount": len(chosen - active_ids)}


async def save(conn, row, changes, **keys):
    """The agent's own change: never credited to an admin."""
    return await update_record(
        conn, "agents", row["id"], {**decrypt("agents", row), **changes}, ",updated_at=now()",
        **keys, updated_by=None, updated_by_agent=True)


@router.get("")
async def read_profile(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        row = await signed_in_agent(conn, request)
        return await profile(conn, row) if row else unauthorized()


@router.put("")
async def update_profile(request: Request, payload: AgentDetailsInput):
    """Name, date of birth, address and introduction, by the rules of registration."""
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    # Checked before the pincode lookup, so only a signed-in agent can cause one.
    async with pool.acquire() as conn, conn.transaction():
        if not await signed_in_agent(conn, request):
            return unauthorized()
    if not payload.about:
        raise HTTPException(422, MISSING_ABOUT)
    changes = await resolved(payload)
    async with pool.acquire() as conn, conn.transaction():
        row = await signed_in_agent(conn, request)
        if not row:
            return unauthorized()
        return await profile(conn, await save(conn, row, changes))


@router.put("/issues")
async def choose_issues(request: Request, payload: IssueChoicesInput):
    require_intent(request, "agent")
    chosen = list(set(payload.issueIds))
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        row = await signed_in_agent(conn, request)
        if not row:
            return unauthorized()
        # Shared locks stop an issue being deactivated or deleted while it is saved.
        active = await conn.fetch(
            "SELECT id FROM issues WHERE id=ANY($1::uuid[]) AND status='Active' FOR SHARE", chosen)
        if len(active) != len(chosen):
            raise HTTPException(422, UNAVAILABLE_ISSUE)
        await conn.execute("DELETE FROM agent_issues WHERE agent_id=$1", row["id"])
        await conn.executemany("INSERT INTO agent_issues(agent_id,issue_id) VALUES($1,$2)",
                               [(row["id"], issue_id) for issue_id in chosen])
        return await profile(conn, row)


# Email and mobile changes

def code_digest(address: bytes, value: str, code: str) -> bytes:
    """Binds the code to the new value, so it cannot approve any other."""
    return lookup("agent-profile-code", f"{address.hex()}:{value}:{code}")


async def send_change_code(request, kind, value):
    require_intent(request, "agent")
    pool = request.app.state.db_pool
    async with pool.acquire() as conn, conn.transaction():
        row = await signed_in_agent(conn, request)
        if not row:
            return unauthorized()
        data = decrypt("agents", row)
    if kind == "email":
        if value == data["email"]:
            raise HTTPException(422, SAME_EMAIL)
        recipient = value
    else:
        if value == f"{data['mobileCountry']}:{data['mobile']}":
            raise HTTPException(422, SAME_MOBILE)
        recipient = data["email"]
    config, missing = await load_email_configuration(pool)
    if config is None or missing:
        logger.warning("An agent profile code could not be sent: email is not set up.")
        raise HTTPException(503, CANNOT_SEND)
    address = profile_code_address(kind, row["id"])
    await reserve_send(pool, CODES, address)
    code = new_code()
    try:
        await send_email(config, agent_contact_code_message(recipient, kind, code, expiry_minutes()))
    except Exception:
        # Exception text can include addresses, so it is neither logged nor returned.
        logger.warning("An agent profile code email could not be sent.")
        async with pool.acquire() as conn:
            # Nothing arrived, so a retry need not wait. It still counts towards the hourly limit.
            await conn.execute(f"UPDATE {CODES} SET sent_at=NULL WHERE email_lookup_hash=$1", address)
        raise HTTPException(503, NOT_SENT) from None
    async with pool.acquire() as conn, conn.transaction():
        # An email changed while this one was being sent cancels it.
        current = await conn.fetchval(
            "SELECT email_lookup_hash FROM agents WHERE id=$1 FOR UPDATE", row["id"])
        if current == row["email_lookup_hash"]:
            await store_code(conn, CODES, address, code_digest(address, value, code))
    return JSONResponse(sent_response("We have emailed a six-digit code."), status_code=202)


async def confirm_change(request, kind, value, code, changes):
    require_intent(request, "agent")
    refusal = result = None
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        row = await signed_in_agent(conn, request)
        if not row:
            return unauthorized()
        address = profile_code_address(kind, row["id"])
        refused = await check_code(conn, CODES, address, code_digest(address, value, code))
        if refused:
            refusal = 422, refused
        else:
            # A correct code works once, whatever happens next. A new one may be asked for at once.
            await conn.execute(
                f"UPDATE {CODES} SET code_digest=NULL,expires_at=NULL,sent_at=NULL "
                "WHERE email_lookup_hash=$1", address)
            keys = {f"{kind}_lookup_hash": lookup(f"agent-{kind}", changes[kind])}
            try:
                async with conn.transaction():
                    updated = await save(conn, row, changes, **keys)
            except asyncpg.UniqueViolationError:
                refusal = 409, DUPLICATE
            else:
                if kind == "email":
                    # Links and codes sent to the old address must stop working.
                    await invalidate_invitation(conn, row["id"])
                result = await profile(conn, updated)
    # Raised after the transaction, so a counted attempt or a used code stays recorded.
    if refusal:
        raise HTTPException(*refusal)
    return result


@router.post("/email-code", status_code=202)
async def send_email_code(request: Request, payload: AgentEmailInput):
    return await send_change_code(request, "email", payload.email)


@router.put("/email")
async def change_email(request: Request, payload: EmailChangeInput):
    return await confirm_change(request, "email", payload.email, payload.code, {"email": payload.email})


@router.post("/mobile-code", status_code=202)
async def send_mobile_code(request: Request, payload: AgentMobileInput):
    return await send_change_code(request, "mobile", f"{payload.mobileCountry}:{payload.mobile}")


@router.put("/mobile")
async def change_mobile(request: Request, payload: MobileChangeInput):
    return await confirm_change(
        request, "mobile", f"{payload.mobileCountry}:{payload.mobile}", payload.code,
        {"mobile": payload.mobile, "mobileCountry": payload.mobileCountry})
