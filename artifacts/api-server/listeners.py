"""Caller registration (stored as "listeners") with an emailed one-time code and a password,
and the superadmin's list.

Nothing about a person is saved as a caller until they enter the code. Until
then only keyed digests of the address and the code are kept, and the browser
sends the details again with the code, where they are validated again.
"""
import uuid
from datetime import date, datetime, timezone
from typing import Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, EmailStr, Field, StrictBool, field_validator
from slowapi import Limiter

from admin_auth import client_details, locked_session, new_verifier, unauthorized
from agent_auth import check_new_password
from agents import INDIA, MOBILE_PATTERN, age_on
from auth_crypto import decrypt, decrypt_value, lookup
from auth_store import insert_record
from coin_wallet import grant_coins, settle_expired
# The limits and refusals are re-exported for the tests that describe caller registration.
from email_codes import (CANNOT_SEND, CODE_LIFETIME, EXPIRED_CODE, LOCKED_CODE, MAX_ATTEMPTS,
                         MAX_SENDS_PER_WINDOW, NOT_SENT, RESEND_AFTER, SEND_WINDOW, TOO_MANY_CODES,
                         WRONG_CODE, check_code, send_registration_code)
from email_delivery import send_email
from signup_credit import load_signup_credit, load_signup_validity

router = APIRouter(prefix="/api/auth/listeners", tags=["auth"])
public_router = APIRouter(prefix="/api/listeners", tags=["listeners"])
# Behind a trusted proxy, limit the real client rather than the proxy itself.
limiter = Limiter(key_func=lambda request: client_details(request)["ip"] or "unknown")

MINIMUM_AGE = 18

UNDER_AGE = f"Callers must be at least {MINIMUM_AGE} years old."
MISSING_CONSENT = "Please consent to the processing of your personal details to register."
UNKNOWN_LANGUAGE = "That language is not available. Choose another from the list."
# Shown only to someone who has just proved they own the email address they entered.
DUPLICATE_EMAIL = "This email address is already registered as a caller."
INVALID_EMAIL = "Enter a valid email address."
INVALID_MOBILE = "Enter a valid mobile number with its country code, or leave it blank."
INVALID_BIRTH_DATE = "Enter a valid date of birth on or after 1 January 1900 and before today."
DUPLICATE_MOBILE = ("This mobile number is already registered. Use another number or leave it blank, "
                    "then request a new code.")


def has_email_validation_error(errors) -> bool:
    """Identify caller email validation failures without exposing submitted values."""
    return any(tuple(error.get("loc", ()))[:2] == ("body", "email") for error in errors)


def has_birth_date_validation_error(errors) -> bool:
    """Identify caller birth-date validation failures without exposing submitted values."""
    return any(tuple(error.get("loc", ()))[:2] == ("body", "dateOfBirth") for error in errors)


def has_mobile_validation_error(errors) -> bool:
    """Identify caller mobile validation failures without exposing submitted values."""
    return any(tuple(error.get("loc", ()))[:2] in {
        ("body", "mobile"), ("body", "mobileCountry"),
    } for error in errors)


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
            raise ValueError(INVALID_BIRTH_DATE)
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
    password: str = Field(min_length=1, max_length=1024)


def today() -> date:
    # Birthdays are counted by the date in India, whatever the server's time zone.
    return datetime.now(INDIA).date()


async def checked_language(conn, payload: ListenerInput) -> str:
    """Refuse what may not register, and return the chosen Active language's name."""
    if not payload.consent:
        raise HTTPException(422, MISSING_CONSENT)
    if age_on(payload.dateOfBirth, today()) < MINIMUM_AGE:
        raise HTTPException(422, UNDER_AGE)
    # The shared lock stops the language being deactivated while a caller who chose it is saved.
    name = await conn.fetchval(
        "SELECT name FROM languages WHERE id=$1 AND status='Active' FOR SHARE", payload.languageId)
    if name is None:
        raise HTTPException(422, UNKNOWN_LANGUAGE)
    return name


async def language_chosen(conn, language_id: UUID) -> bool:
    """Whether any registered caller chose this language. The choice is encrypted, so each is read."""
    rows = await conn.fetch("SELECT id,language_id,key_version FROM listeners")
    return any(decrypt_value("listeners", row["id"], "language_id", row["language_id"],
                             row["key_version"]) == str(language_id) for row in rows)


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


@public_router.post("/verification", status_code=202)
@limiter.limit("5/minute;30/hour")
async def send_code(request: Request, payload: ListenerInput):
    """Email a code. The answer is the same whether or not the address is registered."""
    pool = request.app.state.db_pool
    async with pool.acquire() as conn:
        await checked_language(conn, payload)
    return await send_registration_code(
        pool, table="listener_verifications", event="listener_verification",
        recipient=payload.email, address=email_hash(payload.email), digest_of=code_digest,
        send=send_email, who="caller")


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
    await conn.execute("INSERT INTO caller_wallets(listener_id) VALUES($1)", listener_id)
    await grant_coins(conn, listener_id, "signup", coins, *await load_signup_validity(conn))
    return coins


async def save_password(conn, listener_id: UUID, verifier: dict) -> None:
    await insert_record(conn, "caller_credentials", listener_id, {"verifier": verifier}, id=listener_id)


@public_router.post("", status_code=201)
@limiter.limit("10/minute;60/hour")
async def register_listener(request: Request, payload: ListenerRegistrationInput):
    check_new_password(payload.password)
    pool = request.app.state.db_pool
    address = email_hash(payload.email)
    digest = code_digest(address, payload.code)
    # The code is proven before paying for a password hash, and checked again when saving.
    async with pool.acquire() as conn, conn.transaction():
        await checked_language(conn, payload)
        refused = await check_code(conn, "listener_verifications", address, digest)
    if refused:
        raise HTTPException(422, refused)
    verifier = await new_verifier(payload.password)
    refusal = None
    async with pool.acquire() as conn, conn.transaction():
        language = await checked_language(conn, payload)
        refused = await check_code(conn, "listener_verifications", address, digest)
        if refused:
            refusal = 422, refused
        else:
            # A correct code works once, whatever happens next. A new one may be asked for at once.
            await conn.execute(
                "UPDATE listener_verifications SET code_digest=NULL,expires_at=NULL,sent_at=NULL "
                "WHERE email_lookup_hash=$1", address)
            try:
                async with conn.transaction():
                    listener_id = await insert(conn, payload, language,
                                               request.app.state.privacy_notice_version)
                    await save_password(conn, listener_id, verifier)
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
        await settle_expired(conn)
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

        await settle_expired(conn, listener_id)
        rows = await conn.fetch(
            "SELECT kind,coins,created_at,expires_at FROM caller_wallet_credits "
            "WHERE listener_id=$1 ORDER BY created_at,id", listener_id)

    return {"items": [
        {"kind": row["kind"], "coins": row["coins"], "createdAt": row["created_at"].isoformat(),
         "expiresAt": row["expires_at"].isoformat() if row["expires_at"] else None}
        for row in rows
    ]}
