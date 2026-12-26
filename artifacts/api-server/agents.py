"""Agent (listener) records: superadmin management and public self-registration.

Each personal field is encrypted in its own column, bound to the record; email and mobile
additionally have keyed lookup hashes so duplicates can be rejected.
"""
import logging
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator
from slowapi import Limiter

from admin_auth import actor_names, client_details, locked_session, require_intent, unauthorized
from auth_crypto import FIELDS, decrypt, decrypt_value, lookup
from auth_store import insert_record, update_record
from communication_settings import load_email_configuration
from display_settings import DisplaySettings, load_display_settings
from email_delivery import agent_registration_message, send_email
from message_templates import load_delivery
from pincodes import PINCODE_PATTERN, LookupUnavailable, lookup_pincode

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
INDIA = timezone(timedelta(hours=5, minutes=30))


class AgentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=100)
    dateOfBirth: date
    pincode: str = Field(max_length=6)
    # Replaced by the pincode lookup; only kept as typed when the lookup is unavailable.
    city: str = Field(default="", max_length=100)
    state: str = Field(default="", max_length=100)
    addressLine1: str = Field(min_length=1, max_length=200)
    addressLine2: str = Field(default="", max_length=200)
    email: EmailStr = Field(max_length=254)
    mobileCountry: str = Field(pattern=r"^[a-z]{2}$")
    mobile: str = Field(max_length=16)
    # Public registration also requires it; the superadmin may leave it blank.
    about: str = Field(default="", max_length=1000)

    @field_validator("name", "pincode", "city", "state", "addressLine1", "addressLine2",
                     "about", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("email", mode="before")
    @classmethod
    def normalized_email(cls, value):
        return value.strip().lower() if isinstance(value, str) else value

    @field_validator("dateOfBirth")
    @classmethod
    def plausible_birth_date(cls, value):
        if value >= date.today() or value.year < 1900:
            raise ValueError("Enter a real date of birth.")
        return value

    @field_validator("pincode")
    @classmethod
    def indian_pincode(cls, value):
        if not PINCODE_PATTERN.fullmatch(value):
            raise ValueError("Enter a six-digit Indian pincode.")
        return value

    @field_validator("mobile")
    @classmethod
    def international_mobile(cls, value):
        if not MOBILE_PATTERN.fullmatch(value) or (value.startswith("+91") and len(value) != 13):
            raise ValueError("Enter a valid mobile number with its country code.")
        return value


class AgentStatusInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Status


def age_on(born: date, today: date) -> int:
    return today.year - born.year - ((today.month, today.day) < (born.month, born.day))


async def resolved(payload: AgentInput) -> dict:
    """The fields to store, with city, state and country taken from the pincode."""
    # Birthdays are counted by the date in India, whatever the server's time zone.
    if age_on(payload.dateOfBirth, datetime.now(INDIA).date()) < MINIMUM_AGE:
        raise HTTPException(422, UNDER_AGE)
    data = payload.model_dump(mode="json")
    try:
        place = await lookup_pincode(payload.pincode)
    except LookupUnavailable:
        if not payload.city or not payload.state:
            raise HTTPException(422, "Pincode lookup is unavailable. Enter your city and state.") from None
        place = {"country": "India"}
    else:
        if place is None:
            raise HTTPException(422, UNKNOWN_PINCODE)
    return {**data, **place}


def agent(row, names):
    # Admin-added agents from before creators were recorded keep showing "Admin".
    creator = "Self-registered" if row["source"] == "self" else names.get(row["created_by"]) or "Admin"
    changed = row["updated_at"] != row["created_at"]
    data = {field: value for field, value in decrypt("agents", row).items() if value is not None}
    # Agents added before the question existed have no answer.
    return {"id": str(row["id"]), "about": "", **data, "source": row["source"],
            "status": row["status"], "createdAt": row["created_at"].isoformat(),
            "createdBy": creator, "updatedBy": names.get(row["updated_by"]),
            "updatedAt": row["updated_at"].isoformat() if changed else None}


def lookups(data):
    return {"email_lookup_hash": lookup("agent-email", data["email"]),
            "mobile_lookup_hash": lookup("agent-mobile", data["mobile"])}


async def insert(conn, data, source, status, created_by=None):
    agent_id = uuid.uuid4()
    return await insert_record(conn, "agents", agent_id, data, id=agent_id, **lookups(data),
                               source=source, status=status, created_by=created_by)


SEARCHED = ("name", "email", "mobile", "pincode", "city", "state")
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
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        rows = await conn.fetch(
            "SELECT * FROM agents WHERE ($1::varchar IS NULL OR status=$1) ORDER BY created_at,id", status)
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
    return {"items": [agent(row, names) for row in shown],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": pages}


async def mutate(request, write):
    try:
        async with request.app.state.db_pool.acquire() as conn, conn.transaction():
            current, _ = await locked_session(conn, request)
            if not current:
                return unauthorized()
            row = await write(conn, current["user_id"])
            names = await actor_names(conn, [row]) if row else {}
    except asyncpg.UniqueViolationError:
        raise HTTPException(409, DUPLICATE) from None
    if row is None:
        raise HTTPException(404, "Agent not found. Refresh the list and try again.")
    return agent(row, names)


@router.post("", status_code=201)
async def create_agent(request: Request, payload: AgentInput):
    require_intent(request)
    data = await resolved(payload)
    return await mutate(request, lambda conn, actor: insert(conn, data, "admin", "Active", actor))


@router.put("/{id}")
async def update_agent(id: UUID, request: Request, payload: AgentInput):
    require_intent(request)
    data = await resolved(payload)
    # Editing never changes how the agent was added or whether they are active.
    return await mutate(request, lambda conn, actor: update_record(
        conn, "agents", id, data, ",updated_at=now()", **lookups(data), updated_by=actor))


@router.patch("/{id}/status")
async def set_agent_status(id: UUID, request: Request, payload: AgentStatusInput):
    require_intent(request)
    return await mutate(request, lambda conn, actor: conn.fetchrow(
        "UPDATE agents SET status=$2,updated_by=$3,updated_at=now() WHERE id=$1 RETURNING *",
        id, payload.status, actor))


async def notify_registration(mail_config, template=None, display=DisplaySettings()):
    try:
        await send_email(mail_config, agent_registration_message(
            mail_config.admin_recipient, template=template, display=display))
    except Exception:
        # SMTP errors can include addresses, so the exception text is not logged.
        logger.warning("Agent registration notice could not be sent.")


@public_router.post("/agents/register", status_code=201)
@limiter.limit("10/minute;60/hour")
async def register_agent(request: Request, payload: AgentInput, background_tasks: BackgroundTasks):
    if not payload.about:
        raise HTTPException(422, MISSING_ABOUT)
    data = await resolved(payload)
    try:
        async with request.app.state.db_pool.acquire() as conn:
            await insert(conn, data, "self", "Inactive")
    except asyncpg.UniqueViolationError:
        raise HTTPException(409, DUPLICATE) from None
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
