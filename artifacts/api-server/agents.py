"""Agent (listener) records: superadmin management and public self-registration.

Each personal field is encrypted in its own column, bound to the record; email and mobile
additionally have keyed lookup hashes so duplicates can be rejected.
"""
import logging
import re
import smtplib
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, EmailStr, Field, StrictBool, field_validator, model_validator
from slowapi import Limiter

from admin_auth import (actor_names, client_details, locked_session, new_verifier, require_intent,
                        unauthorized)
from agent_auth import (check_new_password, create_invitation, end_agent_sessions, first_password_set,
                        invitation_expiry_details, invalidate_invitation, last_invited, mark_sent,
                        save_password)
from auth_crypto import FIELDS, decrypt, decrypt_value, lookup
from auth_store import audit, insert_record, now, stamp, update_record
from communication_settings import load_email_configuration
from display_settings import DisplaySettings, load_display_settings
from email_codes import check_code, send_registration_code
from email_delivery import (agent_registration_message, event_message, invitation_link, public_app_url,
                            send_email)
from message_templates import load_delivery
from pincodes import PINCODE_PATTERN, LookupUnavailable, lookup_pincode
from qualification import qualification_states

logger = logging.getLogger("hablar.agents")
router = APIRouter(prefix="/api/auth/agents", tags=["auth"])
public_router = APIRouter(prefix="/api", tags=["agents"])
# Behind a trusted proxy, limit the real client rather than the proxy itself.
limiter = Limiter(key_func=lambda request: client_details(request)["ip"] or "unknown")
Status = Literal["Active", "Inactive"]
DUPLICATE = "An agent with this email or mobile number is already registered."
UNKNOWN_PINCODE = "We could not find that pincode. Check the six digits and try again."
MOBILE_PATTERN = re.compile(r"^\+[1-9][0-9]{7,14}$")
MINIMUM_AGE = 18
UNDER_AGE = f"Agents must be at least {MINIMUM_AGE} years old."
MISSING_ABOUT = "Tell us about yourself and why you want to be an agent."
MISSING_CONSENT = "Please consent to the processing of your personal details to register."
INDIA = timezone(timedelta(hours=5, minutes=30))


class AgentEmailInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: EmailStr = Field(max_length=254)

    @field_validator("email", mode="before")
    @classmethod
    def normalized_email(cls, value):
        return value.strip().lower() if isinstance(value, str) else value


class AgentMobileInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mobileCountry: str = Field(pattern=r"^[a-z]{2}$")
    mobile: str = Field(max_length=16)

    @field_validator("mobile")
    @classmethod
    def international_mobile(cls, value):
        if not MOBILE_PATTERN.fullmatch(value) or (value.startswith("+91") and len(value) != 13):
            raise ValueError("Enter a valid mobile number with its country code.")
        return value


class AgentDetailsInput(BaseModel):
    """Everything about an agent except how to reach them."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=100)
    dateOfBirth: date
    country: str = Field(default="India", min_length=1, max_length=100)
    # A six-digit pincode in India; an optional postal code anywhere else.
    pincode: str = Field(default="", max_length=20)
    # In India, a blank city or state is filled from the pincode.
    city: str = Field(default="", max_length=100)
    state: str = Field(default="", max_length=100)
    addressLine1: str = Field(min_length=1, max_length=200)
    addressLine2: str = Field(default="", max_length=200)
    # Public registration also requires it; the superadmin may leave it blank.
    about: str = Field(default="", max_length=1000)

    @field_validator("name", "country", "pincode", "city", "state", "addressLine1", "addressLine2",
                     "about", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("dateOfBirth")
    @classmethod
    def plausible_birth_date(cls, value):
        if value >= date.today() or value.year < 1900:
            raise ValueError("Enter a real date of birth.")
        return value

    @field_validator("country")
    @classmethod
    def one_spelling_of_india(cls, value):
        # Any capitalisation gets the pincode rules.
        return "India" if value.casefold() == "india" else value

    @model_validator(mode="after")
    def indian_pincode(self):
        if self.country == "India" and not PINCODE_PATTERN.fullmatch(self.pincode):
            raise ValueError("Enter a six-digit Indian pincode.")
        return self

class AgentInput(AgentDetailsInput, AgentEmailInput, AgentMobileInput):
    """A whole agent record, as registration and the superadmin give it."""


class AgentRegistrationInput(AgentInput):
    """Public registration. The admin's create and update do not take consent."""

    consent: StrictBool = False


class AgentVerifiedRegistrationInput(AgentRegistrationInput):
    """The same details again, with the emailed code and the chosen password."""

    code: str = Field(pattern=r"^[0-9]{6}$")
    password: str = Field(min_length=1, max_length=1024)


class AgentStatusInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Status


class BulkAgentInvitationInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[UUID] = Field(min_length=1, max_length=100)

    @field_validator("ids")
    @classmethod
    def unique_ids(cls, value):
        if len(value) != len(set(value)):
            raise ValueError("Choose each agent only once.")
        return value


def age_on(born: date, today: date) -> int:
    return today.year - born.year - ((today.month, today.day) < (born.month, born.day))


async def resolved(payload: AgentDetailsInput) -> dict:
    """The fields to store. An Indian pincode is checked and fills a blank city or state."""
    # Birthdays are counted by the date in India, whatever the server's time zone.
    if age_on(payload.dateOfBirth, datetime.now(INDIA).date()) < MINIMUM_AGE:
        raise HTTPException(422, UNDER_AGE)
    data = payload.model_dump(mode="json", exclude={"consent", "code", "password"})
    if payload.country != "India":
        return data
    try:
        place = await lookup_pincode(payload.pincode)
    except LookupUnavailable:
        if not payload.city or not payload.state:
            raise HTTPException(422, "Pincode lookup is unavailable. Enter your city and state.") from None
        return data
    if place is None:
        raise HTTPException(422, UNKNOWN_PINCODE)
    # What the applicant chose or typed wins over the lookup.
    return {**data, "city": payload.city or place["city"], "state": payload.state or place["state"]}


def agent(row, names, invited={}, password_set={}, invitation_expiries={}, expired_invitations=set(),
          expiring_soon_invitations=set(), qualifications={}):
    # Admin-added agents from before creators were recorded keep showing "Admin".
    creator = "Self-registered" if row["source"] == "self" else names.get(row["created_by"]) or "Admin"
    updater = "Agent" if row["updated_by_agent"] else names.get(row["updated_by"])
    changed = row["updated_at"] != row["created_at"]
    data = {field: value for field, value in decrypt("agents", row).items() if value is not None}
    # Agents added before the question existed have no answer.
    return {"id": str(row["id"]), "about": "", **data, "source": row["source"],
            "status": row["status"], "createdAt": row["created_at"].isoformat(),
            "createdBy": creator, "updatedBy": updater,
            "updatedAt": row["updated_at"].isoformat() if changed else None,
            "lastInvitedAt": invited.get(row["id"]),
            "passwordSetAt": password_set.get(row["id"]),
            "invitationExpiresAt": invitation_expiries.get(row["id"]),
            "invitationExpired": row["id"] in expired_invitations,
            "invitationExpiringSoon": row["id"] in expiring_soon_invitations,
            # None means no decision yet, which does not make the agent eligible.
            "qualification": qualifications.get(row["id"])}


def lookups(data):
    return {"email_lookup_hash": lookup("agent-email", data["email"]),
            "mobile_lookup_hash": lookup("agent-mobile", data["mobile"])}


async def insert(conn, data, source, status, created_by=None, **plain):
    agent_id = uuid.uuid4()
    return await insert_record(conn, "agents", agent_id, data, id=agent_id, **lookups(data),
                               source=source, status=status, created_by=created_by, **plain)


SEARCHED = ("name", "email", "mobile", "pincode", "city", "state", "country")
COLUMN_OF = {field: column for column, field in FIELDS["agents"].items()}


def matches(row, term):
    return any(term in (decrypt_value("agents", row["id"], COLUMN_OF[field], row[COLUMN_OF[field]],
                                      row["key_version"]) or "").lower() for field in SEARCHED)


@router.get("")
async def list_agents(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
    status: Status | None = None,
    search: str = Query(default="", max_length=200),
    invitationExpired: bool | None = None,
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        rows = await conn.fetch(
            "SELECT * FROM agents WHERE ($1::varchar IS NULL OR status=$1) ORDER BY created_at,id", status)
        expired_invitations = None
        if invitationExpired is not None:
            _, expired_invitations, _ = await invitation_expiry_details(
                conn, [row["id"] for row in rows])
            rows = [row for row in rows if (row["id"] in expired_invitations) == invitationExpired]
    # Searchable fields are encrypted, so match after decrypting and before paging.
    term = search.strip().lower()
    if term:
        rows = [row for row in rows if matches(row, term)]
    total = len(rows)
    pages = max(1, (total + pageSize - 1) // pageSize)
    page = min(page, pages)
    shown = rows[(page - 1) * pageSize:page * pageSize]
    async with request.app.state.db_pool.acquire() as conn:
        names = await actor_names(conn, shown)
        invited = await last_invited(conn, [row["id"] for row in shown])
        password_set = await first_password_set(conn, [row["id"] for row in shown])
        invitation_expiries, shown_expired, expiring_soon_invitations = await invitation_expiry_details(
            conn, [row["id"] for row in shown])
        if expired_invitations is None:
            expired_invitations = shown_expired
        qualifications = await qualification_states(conn, [row["id"] for row in shown])
    return {"items": [agent(row, names, invited, password_set, invitation_expiries, expired_invitations,
                            expiring_soon_invitations, qualifications)
                      for row in shown],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": pages}


async def mutate(request, write):
    try:
        async with request.app.state.db_pool.acquire() as conn, conn.transaction():
            current, _ = await locked_session(conn, request)
            if not current:
                return unauthorized()
            row = await write(conn, current["user_id"])
            names = await actor_names(conn, [row]) if row else {}
            invited = await last_invited(conn, [row["id"]]) if row else {}
            password_set = await first_password_set(conn, [row["id"]]) if row else {}
            invitation_expiries, expired_invitations, expiring_soon_invitations = (
                await invitation_expiry_details(conn, [row["id"]]) if row else ({}, set(), set()))
            qualifications = await qualification_states(conn, [row["id"]]) if row else {}
    except asyncpg.UniqueViolationError:
        raise HTTPException(409, DUPLICATE) from None
    if row is None:
        raise HTTPException(404, "Agent not found. Refresh the list and try again.")
    return agent(row, names, invited, password_set, invitation_expiries, expired_invitations,
                 expiring_soon_invitations, qualifications)


@router.post("", status_code=201)
async def create_agent(request: Request, payload: AgentInput):
    require_intent(request)
    data = await resolved(payload)
    return await mutate(request, lambda conn, actor: insert(conn, data, "admin", "Active", actor))


@router.put("/{id}")
async def update_agent(id: UUID, request: Request, payload: AgentInput):
    require_intent(request)
    data = await resolved(payload)
    async def write(conn, actor):
        previous = await conn.fetchval("SELECT email_lookup_hash FROM agents WHERE id=$1 FOR UPDATE", id)
        keys = lookups(data)
        # Editing never changes how the agent was added or whether they are active.
        row = await update_record(conn, "agents", id, data, ",updated_at=now()", **keys, updated_by=actor,
                                  updated_by_agent=False)
        # A link sent to the old address must stop working.
        if previous is not None and bytes(previous) != keys["email_lookup_hash"]:
            await invalidate_invitation(conn, id)
        return row

    return await mutate(request, write)


@router.patch("/{id}/status")
async def set_agent_status(id: UUID, request: Request, payload: AgentStatusInput):
    require_intent(request)
    async def write(conn, actor):
        row = await conn.fetchrow(
            "UPDATE agents SET status=$2,updated_by=$3,updated_by_agent=false,updated_at=now() "
            "WHERE id=$1 RETURNING *",
            id, payload.status, actor)
        if row and payload.status == "Inactive":
            await invalidate_invitation(conn, id)
            await end_agent_sessions(conn, id)
        return row

    return await mutate(request, write)


CANNOT_SEND = {
    "template_inactive": "The Agent invitation email template is inactive, so nothing was sent. "
                         "Turn it on in Settings → Templates.",
    "template_unavailable": "The Agent invitation email template could not be read, so nothing was sent.",
    "email": "Email is not set up, so nothing was sent. Check Settings → Communication → Email.",
    "address": "The public app address (PUBLIC_APP_URL) is not configured, so no invitation link "
               "can be made. Nothing was sent.",
    "status": "Only Active agents can be invited.",
}


async def deliver_invitation(id, request, template, blocked, config, missing, display, base,
                             session=None, require_expired=False):
    pool = request.app.state.db_pool
    async def record(conn, session, action):
        # Names the action only: never the address or the link.
        await audit(conn, uuid.uuid4(), session["user_id"], session["id"],
                    {"event": f"agent_invitation_{action}", "timestamp": stamp(now()),
                     **client_details(request)})

    async with pool.acquire() as conn, conn.transaction():
        if session is None:
            session, _ = await locked_session(conn, request)
            if not session:
                return unauthorized()
        row = await conn.fetchrow("SELECT * FROM agents WHERE id=$1 FOR UPDATE", id)
        if row is None:
            raise HTTPException(404, "Agent not found. Refresh the list and try again.")
        if require_expired and id not in await expired_unused_invitations(conn, [id]):
            raise HTTPException(409, "This agent no longer has an expired invitation.")
        reason = ("status" if row["status"] != "Active" else blocked
                  or ("email" if config is None or missing else None)
                  or (None if base else "address"))
        if reason:
            raise HTTPException(409, CANNOT_SEND[reason])
        data = decrypt("agents", row)
        token, expires_at = await create_invitation(conn, id)
        # Committed before sending: without an audit entry, no invitation leaves.
        await record(conn, session, "requested")
    message = event_message("agent_invitation", data["email"], template, {
        # One line, so a name can never break a subject.
        "agent_name": " ".join(data["name"].split()),
        "invitation_link": invitation_link(base, token),
        "link_expiry": display.format(expires_at),
    })
    try:
        await send_email(config, message)
    except smtplib.SMTPAuthenticationError:
        failure = "The mail server refused the sign-in. Check the saved username and password."
    except smtplib.SMTPRecipientsRefused:
        failure = "The mail server refused the agent's email address."
    except Exception:
        # Exception text can include addresses, so it is neither logged nor returned.
        failure = "The mail server did not accept the invitation. Check the email settings and try again."
    else:
        failure = None
    async with pool.acquire() as conn, conn.transaction():
        if not failure:
            await mark_sent(conn, id)
        await record(conn, session, "failed" if failure else "sent")
    if failure:
        logger.warning("An agent invitation could not be sent.")
        return {"sent": False, "message": failure}
    return {"sent": True, "message": "Invitation accepted by the mail server."}


@router.post("/{id}/invitation")
async def send_invitation(id: UUID, request: Request):
    require_intent(request)
    pool = request.app.state.db_pool
    template, blocked = await load_delivery(pool, "agent_invitation")
    config, missing = await load_email_configuration(pool)
    display = await load_display_settings(pool)
    base = public_app_url()
    return await deliver_invitation(id, request, template, blocked, config, missing, display, base)


@router.post("/invitations/resend")
async def resend_expired_invitations(request: Request, payload: BulkAgentInvitationInput):
    require_intent(request)
    pool = request.app.state.db_pool
    template, blocked = await load_delivery(pool, "agent_invitation")
    config, missing = await load_email_configuration(pool)
    display = await load_display_settings(pool)
    base = public_app_url()

    async with pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()

    results = []
    for agent_id in payload.ids:
        try:
            result = await deliver_invitation(
                agent_id, request, template, blocked, config, missing, display, base,
                session=session, require_expired=True)
        except HTTPException as exc:
            result = {"sent": False, "message": str(exc.detail)}
        except Exception:
            # A failure after sending can leave delivery uncertain; never expose provider details.
            logger.warning("A bulk agent invitation result could not be confirmed.")
            result = {"sent": False,
                      "message": "The invitation result could not be confirmed. Check Activity Logs before retrying."}
        results.append({"id": str(agent_id), **result})
    return {"results": results}


async def notify_registration(mail_config, template=None, display=DisplaySettings()):
    try:
        await send_email(mail_config, agent_registration_message(
            mail_config.admin_recipient, template=template, display=display))
    except Exception:
        # SMTP errors can include addresses, so the exception text is not logged.
        logger.warning("Agent registration notice could not be sent.")


def verification_address(email: str) -> bytes:
    return lookup("agent-verification-email", email)


def verification_digest(address: bytes, code: str) -> bytes:
    return lookup("agent-verification-code", f"{address.hex()}:{code}")


async def checked_registration(payload: AgentRegistrationInput) -> dict:
    """Refuse what may not register, and return the fields to store."""
    if not payload.consent:
        raise HTTPException(422, MISSING_CONSENT)
    if not payload.about:
        raise HTTPException(422, MISSING_ABOUT)
    return await resolved(payload)


@public_router.post("/agents/verification", status_code=202)
@limiter.limit("5/minute;30/hour")
async def send_agent_code(request: Request, payload: AgentRegistrationInput):
    """Email a code. The answer is the same whether or not the agent is registered."""
    await checked_registration(payload)
    return await send_registration_code(
        request.app.state.db_pool, table="agent_verifications", event="agent_verification",
        recipient=payload.email, address=verification_address(payload.email),
        digest_of=verification_digest, send=send_email, who="agent")


@public_router.post("/agents/register", status_code=201)
@limiter.limit("10/minute;60/hour")
async def register_agent(request: Request, payload: AgentVerifiedRegistrationInput,
                         background_tasks: BackgroundTasks):
    check_new_password(payload.password)
    data = await checked_registration(payload)
    pool = request.app.state.db_pool
    address = verification_address(payload.email)
    digest = verification_digest(address, payload.code)
    # The code is proven before paying for a password hash, and checked again when saving.
    async with pool.acquire() as conn, conn.transaction():
        refused = await check_code(conn, "agent_verifications", address, digest)
    if refused:
        raise HTTPException(422, refused)
    verifier = await new_verifier(payload.password)
    refusal = None
    async with pool.acquire() as conn, conn.transaction():
        refused = await check_code(conn, "agent_verifications", address, digest)
        if refused:
            refusal = 422, refused
        else:
            # A correct code works once, whatever happens next. A new one may be asked for at once.
            await conn.execute(
                "UPDATE agent_verifications SET code_digest=NULL,expires_at=NULL,sent_at=NULL "
                "WHERE email_lookup_hash=$1", address)
            try:
                async with conn.transaction():
                    row = await insert(conn, data, "self", "Inactive",
                                       consent_at=datetime.now(timezone.utc),
                                       privacy_notice_version=request.app.state.privacy_notice_version)
                    await save_password(conn, row["id"], verifier)
            except asyncpg.UniqueViolationError:
                refusal = 409, DUPLICATE
    # Raised after the transaction, so a counted attempt or a used code stays recorded.
    if refusal:
        raise HTTPException(*refusal)
    # Sent after the response: a mail problem must not fail a saved registration.
    template, blocked = await load_delivery(request.app.state.db_pool, "agent_registration")
    mail_config, _ = await load_email_configuration(request.app.state.db_pool)
    if blocked:
        logger.info("Agent registration notice skipped: %s.", blocked)
    elif mail_config and mail_config.admin_recipient:
        background_tasks.add_task(notify_registration, mail_config, template,
                                  await load_display_settings(request.app.state.db_pool))
    else:
        logger.warning("Agent registration notice skipped because email is not configured.")
    return {"message": "Thank you. Your registration has been received and will be reviewed."}


@public_router.get("/pincodes/{pincode}")
@limiter.limit("30/minute")
async def read_pincode(request: Request, pincode: str):
    if not PINCODE_PATTERN.fullmatch(pincode):
        raise HTTPException(422, "Enter a six-digit Indian pincode.")
    try:
        place = await lookup_pincode(pincode)
    except LookupUnavailable:
        raise HTTPException(503, "Pincode lookup is unavailable right now.") from None
    if place is None:
        raise HTTPException(404, UNKNOWN_PINCODE)
    return place
