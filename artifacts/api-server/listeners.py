"""Caller registration (stored as "listeners") with an emailed one-time code, and the superadmin's list.

Nothing about a person is saved as a caller until they enter the code. Until
then only keyed digests of the address and the code are kept, and the browser
sends the details again with the code, where they are validated again.
"""
import hmac
import logging
import secrets
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, EmailStr, Field, StrictBool, field_validator
from slowapi import Limiter

from admin_auth import client_details, locked_session, unauthorized
from agents import INDIA, MOBILE_PATTERN, age_on
from auth_crypto import decrypt, lookup
from auth_store import insert_record, now
from communication_settings import load_email_configuration
from email_delivery import event_message, send_email
from message_templates import load_delivery
from signup_credit import load_signup_credit

logger = logging.getLogger("hablar.listeners")
router = APIRouter(prefix="/api/auth/listeners", tags=["auth"])
public_router = APIRouter(prefix="/api/listeners", tags=["listeners"])
# Behind a trusted proxy, limit the real client rather than the proxy itself.
limiter = Limiter(key_func=lambda request: client_details(request)["ip"] or "unknown")

MINIMUM_AGE = 18
CODE_LIFETIME = timedelta(minutes=10)
RESEND_AFTER = timedelta(seconds=60)
SEND_WINDOW = timedelta(hours=1)
MAX_SENDS_PER_WINDOW = 5
MAX_ATTEMPTS = 5

UNDER_AGE = f"Callers must be at least {MINIMUM_AGE} years old."
MISSING_CONSENT = "Please consent to the processing of your personal details to register."
UNKNOWN_LANGUAGE = "That language is not available. Choose another from the list."
CANNOT_SEND = ("We cannot email verification codes right now, so no code was sent. "
               "Please try again later.")
NOT_SENT = "We could not send the code. Check your email address and try again."
TOO_MANY_CODES = "Too many codes were requested for this email. Please try again in an hour."
WRONG_CODE = "That code is not correct. Check the email and try again."
EXPIRED_CODE = "That code has expired or was already used. Request a new one."
LOCKED_CODE = "Too many wrong attempts. Request a new code."
# Shown only to someone who has just proved they own the email address they entered.
DUPLICATE_EMAIL = "This email address is already registered as a caller."
DUPLICATE_MOBILE = ("This mobile number is already registered. Use another number or leave it blank, "
                    "then request a new code.")


class ListenerInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    firstName: str = Field(min_length=1, max_length=100)
    lastName: str = Field(min_length=1, max_length=100)
    email: EmailStr = Field(max_length=254)
    mobileCountry: str = Field(default="in", pattern=r"^[a-z]{2}$")
    # Optional; blank when not given.
    mobile: str = Field(default="", max_length=16)
    gender: Literal["Female", "Male", "Non-binary", "Prefer not to say"]
    dateOfBirth: date
    languageId: UUID
    consent: StrictBool = False

    @field_validator("firstName", "lastName", mode="before")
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

    @field_validator("mobile")
    @classmethod
    def international_mobile(cls, value):
        if value and (not MOBILE_PATTERN.fullmatch(value)
                      or (value.startswith("+91") and len(value) != 13)):
            raise ValueError("Enter a valid mobile number with its country code.")
        return value


class ListenerRegistrationInput(ListenerInput):
    code: str = Field(pattern=r"^[0-9]{6}$")


def today() -> date:
    # Birthdays are counted by the date in India, whatever the server's time zone.
    return datetime.now(INDIA).date()


async def checked_language(conn, payload: ListenerInput) -> str:
    """Refuse what may not register, and return the chosen Active language's name."""
    if not payload.consent:
        raise HTTPException(422, MISSING_CONSENT)
    if age_on(payload.dateOfBirth, today()) < MINIMUM_AGE:
        raise HTTPException(422, UNDER_AGE)
    name = await conn.fetchval(
        "SELECT name FROM languages WHERE id=$1 AND status='Active'", payload.languageId)
    if name is None:
        raise HTTPException(422, UNKNOWN_LANGUAGE)
    return name


def email_hash(email: str) -> bytes:
    return lookup("listener-email", email)


def code_digest(address: bytes, code: str) -> bytes:
    return lookup("listener-code", f"{address.hex()}:{code}")


@public_router.get("/languages")
@limiter.limit("60/minute")
async def registration_languages(request: Request):
    async with request.app.state.db_pool.acquire() as conn:
        rows = await conn.fetch(
            "SELECT id,name FROM languages WHERE status='Active' ORDER BY lower(name),id")
    return {"items": [{"id": str(row["id"]), "name": row["name"]} for row in rows]}


async def reserve_send(pool, address: bytes) -> None:
    """Count one code request for an address, whether or not it is registered."""
    at = now()
    async with pool.acquire() as conn, conn.transaction():
        # Finished records of other addresses are not needed once their hour is over.
        await conn.execute(
            "DELETE FROM listener_verifications WHERE email_lookup_hash<>$1 AND window_started_at<$2 "
            "AND (expires_at IS NULL OR expires_at<$3)", address, at - SEND_WINDOW, at)
        await conn.execute(
            "INSERT INTO listener_verifications(email_lookup_hash,window_started_at,sends) "
            "VALUES($1,$2,0) ON CONFLICT DO NOTHING", address, at)
        row = await conn.fetchrow(
            "SELECT * FROM listener_verifications WHERE email_lookup_hash=$1 FOR UPDATE", address)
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
            "UPDATE listener_verifications SET sent_at=$2,window_started_at=$3,sends=$4 "
            "WHERE email_lookup_hash=$1", address, at, started, sends + 1)


@public_router.post("/verification", status_code=202)
@limiter.limit("5/minute;30/hour")
async def send_code(request: Request, payload: ListenerInput):
    """Email a code. The answer is the same whether or not the address is registered."""
    pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        await checked_language(conn, payload)
    template, blocked = await load_delivery(pool, "listener_verification")
    config, missing = await load_email_configuration(pool)
    if blocked or config is None or missing:
        logger.warning("A caller code could not be sent: %s.", blocked or "email is not set up")
        raise HTTPException(503, CANNOT_SEND)
    address = email_hash(payload.email)
    await reserve_send(pool, address)
    code = f"{secrets.randbelow(1_000_000):06d}"
    message = event_message("listener_verification", payload.email, template, {
        "verification_code": code,
        "expiry_minutes": str(int(CODE_LIFETIME.total_seconds() // 60)),
    })
    try:
        await send_email(config, message)
    except Exception:
        # Exception text can include addresses, so it is neither logged nor returned.
        logger.warning("A caller verification email could not be sent.")
        async with pool.acquire() as conn:
            # Nothing arrived, so a retry need not wait. It still counts towards the hourly limit.
            await conn.execute(
                "UPDATE listener_verifications SET sent_at=NULL WHERE email_lookup_hash=$1", address)
        raise HTTPException(503, NOT_SENT) from None
    # Only a code that was accepted for delivery replaces an earlier one.
    async with pool.acquire() as conn:
        await conn.execute(
            "UPDATE listener_verifications SET code_digest=$2,expires_at=$3,attempts=0 "
            "WHERE email_lookup_hash=$1", address, code_digest(address, code), now() + CODE_LIFETIME)
    return {"message": "We have emailed you a six-digit code.",
            "resendAfterSeconds": int(RESEND_AFTER.total_seconds()),
            "expiresInMinutes": int(CODE_LIFETIME.total_seconds() // 60)}


async def insert(conn, payload: ListenerInput, language: str, notice_version: str):
    listener_id = uuid.uuid4()
    data = {
        "firstName": payload.firstName, "lastName": payload.lastName, "email": payload.email,
        "mobileCountry": payload.mobileCountry if payload.mobile else None,
        "mobile": payload.mobile or None, "gender": payload.gender,
        "dateOfBirth": payload.dateOfBirth.isoformat(), "languageId": str(payload.languageId),
        "languageName": language,
    }
    await insert_record(
        conn, "listeners", listener_id, data, id=listener_id,
        email_lookup_hash=email_hash(payload.email),
        mobile_lookup_hash=lookup("listener-mobile", payload.mobile) if payload.mobile else None,
        consent_at=datetime.now(timezone.utc), privacy_notice_version=notice_version)
    return listener_id


async def open_wallet(conn, listener_id: UUID) -> int:
    """Give a new caller a wallet holding the current signup credit, recorded even when it is 0.

    Call inside the transaction that saves the caller, so neither is kept without the other.
    """
    coins = await load_signup_credit(conn)
    await conn.execute(
        "INSERT INTO caller_wallets(listener_id,balance) VALUES($1,$2)", listener_id, coins)
    await conn.execute(
        "INSERT INTO caller_wallet_credits(listener_id,kind,coins) VALUES($1,'signup',$2)",
        listener_id, coins)
    return coins


@public_router.post("", status_code=201)
@limiter.limit("10/minute;60/hour")
async def register_listener(request: Request, payload: ListenerRegistrationInput):
    address = email_hash(payload.email)
    refusal = None
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        language = await checked_language(conn, payload)
        row = await conn.fetchrow(
            "SELECT * FROM listener_verifications WHERE email_lookup_hash=$1 FOR UPDATE", address)
        if row is None or row["code_digest"] is None or row["expires_at"] <= now():
            refusal = 422, EXPIRED_CODE
        elif row["attempts"] >= MAX_ATTEMPTS:
            refusal = 422, LOCKED_CODE
        elif not hmac.compare_digest(bytes(row["code_digest"]), code_digest(address, payload.code)):
            await conn.execute(
                "UPDATE listener_verifications SET attempts=attempts+1 WHERE email_lookup_hash=$1",
                address)
            refusal = 422, LOCKED_CODE if row["attempts"] + 1 >= MAX_ATTEMPTS else WRONG_CODE
        else:
            # A correct code works once, whatever happens next. A new one may be asked for at once.
            await conn.execute(
                "UPDATE listener_verifications SET code_digest=NULL,expires_at=NULL,sent_at=NULL "
                "WHERE email_lookup_hash=$1", address)
            try:
                async with conn.transaction():
                    listener_id = await insert(conn, payload, language,
                                               request.app.state.privacy_notice_version)
                    signup_coins = await open_wallet(conn, listener_id)
            except asyncpg.UniqueViolationError as error:
                refusal = 409, (DUPLICATE_MOBILE if error.constraint_name
                                == "listeners_mobile_lookup_hash_unique" else DUPLICATE_EMAIL)
    # Raised after the transaction, so a counted attempt or a used code stays recorded.
    if refusal:
        raise HTTPException(*refusal)
    return {
        "message": "Thank you. Your email is verified and your caller registration is saved.",
        "signupCoins": signup_coins,
    }


def listener(row, data, languages):
    return {
        "id": str(row["id"]), "firstName": data["firstName"], "lastName": data["lastName"],
        "email": data["email"], "mobileCountry": data["mobileCountry"], "mobile": data["mobile"],
        "gender": data["gender"], "dateOfBirth": data["dateOfBirth"],
        "age": age_on(date.fromisoformat(data["dateOfBirth"]), today()),
        # A renamed language shows its new name; a deleted one the name that was chosen.
        "language": languages.get(data["languageId"], data["languageName"]),
        "createdAt": row["created_at"].isoformat(),
        "walletBalance": row["wallet_balance"],
    }


def matches(item, term):
    return any(term in (value or "").lower() for value in (
        f"{item['firstName']} {item['lastName']}", item["email"], item["mobile"], item["language"]))


@router.get("")
async def list_listeners(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
    search: str = Query(default="", max_length=200),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        rows = await conn.fetch(
            "SELECT l.*,COALESCE(w.balance,0) AS wallet_balance FROM listeners l "
            "LEFT JOIN caller_wallets w ON w.listener_id=l.id ORDER BY l.created_at DESC,l.id DESC")
        languages = {str(row["id"]): row["name"]
                     for row in await conn.fetch("SELECT id,name FROM languages")}

    def read(row):
        return listener(row, decrypt("listeners", row), languages)

    # Searchable fields are encrypted, so match after decrypting and before paging.
    term = search.strip().lower()
    found = [item for item in map(read, rows) if matches(item, term)] if term else rows
    total = len(found)
    pages = max(1, (total + pageSize - 1) // pageSize)
    page = min(page, pages)
    shown = found[(page - 1) * pageSize:page * pageSize]
    return {"items": shown if term else [read(row) for row in shown],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": pages}


@router.get("/{listener_id}/wallet-credits")
async def list_listener_wallet_credits(request: Request, listener_id: UUID):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()

        exists = await conn.fetchval("SELECT 1 FROM listeners WHERE id=$1", listener_id)
        if not exists:
            raise HTTPException(404, "Caller not found.")

        rows = await conn.fetch(
            "SELECT kind,coins,created_at FROM caller_wallet_credits "
            "WHERE listener_id=$1 ORDER BY created_at,id", listener_id)

    return {"items": [
        {"kind": row["kind"], "coins": row["coins"], "createdAt": row["created_at"].isoformat()}
        for row in rows
    ]}
