from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import os
import re
import secrets
import smtplib
import uuid
from contextlib import suppress
from contextlib import asynccontextmanager
from datetime import date
from functools import lru_cache
from typing import Annotated, Literal
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit, urlunsplit

import asyncpg
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, EmailStr, Field, StrictBool, field_validator, model_validator
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address
from admin_auth import (COOKIE as ADMIN_COOKIE, client_details, locked_session, require_intent,
                        router as auth_router, unauthorized)
from agent_auth import COOKIE as AGENT_COOKIE, router as agent_auth_router
from agent_profile import router as agent_profile_router
from agents import public_router as agent_public_router, router as agents_router
from caller_auth import router as caller_auth_router
from languages import router as languages_router
from listeners import (INVALID_BIRTH_DATE, INVALID_EMAIL, INVALID_MOBILE,
                       has_birth_date_validation_error, has_email_validation_error,
                       has_mobile_validation_error,
                       public_router as listener_public_router, router as listeners_router)
from issues import router as issues_router
from system_settings import router as settings_router
from agent_tests import (MAX_TEST_BODY_BYTES, agent_router as agent_tests_router,
                         router as tests_router)
from qualification import agent_router as listener_status_router, router as qualification_router
from training import (MAX_UPLOAD_BODY_BYTES, TOO_LARGE, UPLOAD_PATH, agent_router as agent_training_router,
                      router as training_router)
from signup_credit import router as signup_credit_router, validity_router as signup_validity_router
from coin_design import public_router as coin_design_public_router
from coin_design import router as coin_design_router
from coin_plans import router as coin_plans_router
from talk_time_rate import refusal_message as talk_time_rate_refusal
from talk_time_rate import router as talk_time_rate_router
from communication_settings import load_email_configuration, router as communication_router
from message_templates import load_delivery, router as templates_router
from display_settings import load_display_settings
from waitlist_export import (HEADERS as WAITLIST_EXPORT_HEADERS, async_csv_chunks,
                             build_xlsx, csv_contact_row, signed_up)
from download_log import (DateRange, import_waitlist_exports, logged_download,
                          router as download_log_router)
from auth_store import audit, now, provision, reconcile, reconciliation_loop, stamp

from email_delivery import (
    admin_notification_message,
    configuration_warnings,
    confirmation_message,
    LAUNCH_UPDATE_COPY,
    LAUNCH_UPDATE_SUBJECT,
    launch_update_message,
    SIGN_OFF,
    send_email,
)


CONSENT_VERSION = "waitlist-launch-email-v2"
PRIVACY_NOTICE_VERSION = "draft-v6-2026-12-26"
TERMS_VERSION = "draft-2026-10-27"
ENCRYPTION_KEY_VERSION = 1
PHONE_PATTERN = re.compile(r"^\+[1-9][0-9]{7,14}$")
MAX_BODY_BYTES = 4096
# Agent records carry a 1,000-character introduction; non-Latin or escaped text takes several bytes each.
MAX_AGENT_BODY_BYTES = 16384
# Email templates carry a whole HTML document.
MAX_TEMPLATE_BODY_BYTES = 256 * 1024
LAUNCH_UPDATE_CAMPAIGN_ID = "hablar-launch-update-v1"
LAUNCH_UPDATE_APPROVAL = "SEND ONE HABLAR LAUNCH UPDATE"
logger = logging.getLogger("hablar.waitlist")


async def _insert_waitlist_email_log(
    connection,
    signup_id: str,
    email_type: str,
    status: str,
    reason_code: str | None,
):
    return await connection.fetchval(
        """
        INSERT INTO waitlist_email_logs (
            signup_id, email_type, status, reason_code,
            attempted_at, completed_at
        )
        VALUES (
            $1, $2, $3::varchar, $4,
            CASE WHEN $3::varchar = 'pending' THEN NOW() ELSE NULL END,
            CASE WHEN $3::varchar = 'skipped' THEN NOW() ELSE NULL END
        )
        RETURNING id
        """,
        signup_id,
        email_type,
        status,
        reason_code,
    )


async def _set_waitlist_email_log_status(
    pool,
    log_id,
    status: str,
    reason_code: str | None = None,
) -> bool:
    try:
        async with pool.acquire() as connection:
            await connection.execute(
                """
                UPDATE waitlist_email_logs
                SET status = $2::varchar,
                    reason_code = $3,
                    attempted_at = CASE
                        WHEN $2::varchar = 'pending' THEN NOW()
                        ELSE attempted_at
                    END,
                    completed_at = CASE
                        WHEN $2::varchar IN (
                            'accepted_by_smtp', 'failed', 'uncertain', 'skipped'
                        ) THEN NOW()
                        ELSE completed_at
                    END,
                    updated_at = NOW()
                WHERE id = $1
                """,
                log_id,
                status,
                reason_code,
            )
    except Exception:
        logger.error("Waitlist email delivery status could not be saved.")
        return False
    return True


async def _send_waitlist_email_with_log(
    pool,
    log_id,
    mail_config,
    message,
    log_label: str,
) -> None:
    if not await _set_waitlist_email_log_status(pool, log_id, "pending"):
        logger.error(
            "Waitlist email was not attempted because its status could not be saved."
        )
        return

    try:
        await send_email(mail_config, message)
    except asyncio.CancelledError:
        await _set_waitlist_email_log_status(
            pool, log_id, "uncertain", "send_cancelled"
        )
        raise
    except (smtplib.SMTPRecipientsRefused, smtplib.SMTPResponseException):
        await _set_waitlist_email_log_status(
            pool, log_id, "failed", "smtp_rejected"
        )
        logger.warning("%s was rejected by SMTP.", log_label)
    except Exception:
        # Avoid recording exception text because SMTP errors can include addresses.
        await _set_waitlist_email_log_status(
            pool, log_id, "uncertain", "delivery_outcome_unknown"
        )
        logger.warning("%s delivery outcome is uncertain.", log_label)
    else:
        await _set_waitlist_email_log_status(
            pool, log_id, "accepted_by_smtp"
        )


@lru_cache(maxsize=1)
def _protection_keys() -> tuple[bytes, bytes]:
    master_secret = os.environ.get("SESSION_SECRET", "")
    if len(master_secret.encode("utf-8")) < 32:
        raise RuntimeError(
            "SESSION_SECRET must contain at least 32 bytes to protect waitlist data."
        )

    def derive(info: bytes) -> bytes:
        return HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=b"hablar-contact-protection-v1",
            info=info,
        ).derive(master_secret.encode("utf-8"))

    return (
        derive(b"email-and-phone-aes-gcm"),
        derive(b"contact-lookup-hmac"),
    )


def _encrypt_contact(value: str, field_name: str) -> bytes:
    encryption_key, _ = _protection_keys()
    nonce = os.urandom(12)
    aad = f"hablar-waitlist-v1:{field_name}".encode("utf-8")
    return nonce + AESGCM(encryption_key).encrypt(nonce, value.encode("utf-8"), aad)


def _decrypt_contact(value: bytes, field_name: str) -> str:
    encryption_key, _ = _protection_keys()
    nonce = value[:12]
    aad = f"hablar-waitlist-v1:{field_name}".encode("utf-8")
    return AESGCM(encryption_key).decrypt(nonce, value[12:], aad).decode("utf-8")


def _contact_lookup_hash(value: str, field_name: str) -> bytes:
    _, lookup_key = _protection_keys()
    message = f"{field_name}:{value}".encode("utf-8")
    return hmac.new(lookup_key, message, hashlib.sha256).digest()


def _database_connection_args(database_url: str) -> dict[str, object]:
    parsed = urlsplit(database_url)
    if parsed.scheme not in {"postgres", "postgresql"} or not parsed.hostname:
        raise RuntimeError("DATABASE_URL must be a PostgreSQL connection URL.")

    query = dict(parse_qsl(parsed.query, keep_blank_values=True))
    sslmode = query.pop("sslmode", None)
    ssl: bool | str = False if sslmode == "disable" else "require"
    database = unquote(parsed.path.lstrip("/"))
    if not database:
        raise RuntimeError("DATABASE_URL must include a database name.")

    return {
        "host": parsed.hostname,
        "port": parsed.port or 5432,
        "user": unquote(parsed.username or ""),
        "password": unquote(parsed.password or ""),
        "database": database,
        "ssl": ssl,
        "server_settings": {"application_name": "hablar-fastapi"},
    }


class WaitlistSignupInput(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    email: EmailStr | None = Field(default=None, max_length=254)
    phone: str | None = Field(default=None, max_length=32)
    consent: StrictBool
    terms_accepted: StrictBool = Field(alias="termsAccepted")

    @field_validator("email", mode="before")
    @classmethod
    def normalize_email(cls, value: object) -> object:
        if isinstance(value, str):
            value = value.strip().lower()
            return value or None
        return value

    @field_validator("phone", mode="before")
    @classmethod
    def normalize_phone(cls, value: object) -> object:
        if isinstance(value, str):
            value = re.sub(r"[\s().-]", "", value.strip())
            return value or None
        return value

    @field_validator("phone")
    @classmethod
    def validate_phone(cls, value: str | None) -> str | None:
        if value is not None and not PHONE_PATTERN.fullmatch(value):
            raise ValueError("Use an international number with country code.")
        return value

    @model_validator(mode="after")
    def require_contact_and_consent(self) -> "WaitlistSignupInput":
        if not self.email and not self.phone:
            raise ValueError("Provide an email address or phone number.")
        if not self.consent:
            raise ValueError("Consent is required for a launch update.")
        if not self.terms_accepted:
            raise ValueError("Terms acceptance is required.")
        return self


class WaitlistSignupResponse(BaseModel):
    message: str


class HealthResponse(BaseModel):
    status: str


class LaunchUpdateApproval(BaseModel):
    model_config = ConfigDict(extra="forbid")

    approval: str = Field(max_length=80)


class WaitlistViewInput(DateRange):
    page: int = Field(default=1, ge=1, le=1_000_000)
    pageSize: int = Field(default=10, ge=1, le=100)


class WaitlistExportInput(DateRange):
    format: Literal["csv", "xlsx"]


class WaitlistExportCountInput(DateRange):
    pass


def _require_launch_operator(request: Request) -> None:
    expected_token = os.environ.get("LAUNCH_UPDATE_ADMIN_TOKEN", "")
    if len(expected_token.encode("utf-8")) < 32:
        raise HTTPException(
            status_code=503,
            detail="Launch update operator access is not configured.",
        )
    supplied = request.headers.get("authorization", "")
    scheme, _, token = supplied.partition(" ")
    if (
        scheme.lower() != "bearer"
        or not secrets.compare_digest(
            token.encode("utf-8"), expected_token.encode("utf-8")
        )
    ):
        raise HTTPException(
            status_code=401,
            detail="Launch update operator authorization is required.",
            headers={"WWW-Authenticate": "Bearer"},
        )


async def _launch_dispatch_status(request: Request):
    async with request.app.state.db_pool.acquire() as connection:
        return await connection.fetchrow(
            """
            SELECT started_at, completed_at, attempted_count,
                   accepted_count, failed_count
            FROM waitlist_launch_email_dispatches
            WHERE campaign_id = $1
            """,
            LAUNCH_UPDATE_CAMPAIGN_ID,
        )


@asynccontextmanager
async def lifespan(app: FastAPI):
    _protection_keys()
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is required for the HABLAR API.")

    app.state.db_pool = await asyncpg.create_pool(
        **_database_connection_args(database_url),
        min_size=1,
        max_size=5,
        timeout=10,
        command_timeout=10,
    )
    try:
        for warning in configuration_warnings(*await load_email_configuration(app.state.db_pool)):
            logger.warning("%s", warning)
        await provision(app.state.db_pool)
        await reconcile(app.state.db_pool)
        try:
            await import_waitlist_exports(app.state.db_pool)
        except Exception:
            # Past exports return on the next start; public signups must not depend on this.
            logger.error("Earlier waitlist exports could not be added to Download Logs.")
        auth_cleanup = asyncio.create_task(reconciliation_loop(app.state.db_pool))
        yield
    finally:
        if "auth_cleanup" in locals():
            auth_cleanup.cancel()
            with suppress(asyncio.CancelledError):
                await auth_cleanup
        await app.state.db_pool.close()


limiter = Limiter(key_func=get_remote_address, default_limits=["60/minute"])
app = FastAPI(
    title="HABLAR API",
    version="1.0.0",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)
app.state.limiter = limiter
app.state.privacy_notice_version = PRIVACY_NOTICE_VERSION
app.include_router(auth_router)
app.include_router(download_log_router)
app.include_router(languages_router)
app.include_router(issues_router)
app.include_router(settings_router)
app.include_router(signup_credit_router)
app.include_router(signup_validity_router)
app.include_router(coin_plans_router)
app.include_router(coin_design_router)
app.include_router(coin_design_public_router)
app.include_router(talk_time_rate_router)
app.include_router(communication_router)
app.include_router(templates_router)
app.include_router(agents_router)
app.include_router(agent_public_router)
app.include_router(agent_auth_router)
app.include_router(agent_profile_router)
app.include_router(training_router)
app.include_router(agent_training_router)
app.include_router(tests_router)
app.include_router(agent_tests_router)
app.include_router(qualification_router)
app.include_router(listener_status_router)
app.include_router(listeners_router)
app.include_router(caller_auth_router)
app.include_router(listener_public_router)
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)


@app.middleware("http")
async def reject_oversized_requests(request: Request, call_next):
    content_length = request.headers.get("content-length")
    path = request.url.path
    upload = bool(UPLOAD_PATH.fullmatch(path)) and request.method in ("POST", "PUT")
    # Saving a test or submitting its answers carries far more text than other requests.
    admin_test = path.startswith("/api/auth/training/tests") and request.method in ("POST", "PUT")
    agent_test = path.startswith("/api/agent/tests/") and path.endswith("/submit")
    limit = (MAX_UPLOAD_BODY_BYTES if upload
             else MAX_TEST_BODY_BYTES if admin_test or agent_test
             else MAX_AGENT_BODY_BYTES if path.startswith("/api/auth/training/")
             else MAX_TEMPLATE_BODY_BYTES if path.startswith("/api/auth/templates/")
             else MAX_AGENT_BODY_BYTES if path.startswith(("/api/auth/agents", "/api/agents/", "/api/agent/profile", "/api/listeners"))
             else MAX_BODY_BYTES)
    if content_length and content_length.isdigit() and int(content_length) > limit:
        return JSONResponse(status_code=413, content={"detail": TOO_LARGE if upload else "Request is too large."})
    # A large upload is not read into memory for someone who has not even signed in.
    if (upload or admin_test) and ADMIN_COOKIE not in request.cookies:
        return unauthorized()
    if agent_test and AGENT_COOKIE not in request.cookies:
        return unauthorized()
    if request.url.path.startswith(("/api/auth/", "/api/agents/", "/api/agent/", "/api/caller/", "/api/listeners")):
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > limit:
                return JSONResponse(status_code=413, content={"detail": TOO_LARGE if upload else "Request is too large."})
        request._body = bytes(body)
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


@app.exception_handler(RequestValidationError)
async def validation_error_handler(
    _request: Request, exception: RequestValidationError
) -> JSONResponse:
    # Do not echo Pydantic's `input` field: it can contain contact information.
    listener_email_error = (
        _request.url.path in {"/api/listeners", "/api/listeners/verification"}
        and has_email_validation_error(exception.errors())
    )
    listener_mobile_error = (
        _request.url.path in {"/api/listeners", "/api/listeners/verification"}
        and has_mobile_validation_error(exception.errors())
    )
    return JSONResponse(
        status_code=422,
        content={"detail": INVALID_EMAIL
                 if listener_email_error
                 else INVALID_MOBILE
                 if listener_mobile_error
                 else INVALID_BIRTH_DATE
                 if (_request.url.path in {"/api/listeners", "/api/listeners/verification"}
                     and has_birth_date_validation_error(exception.errors()))
                 else "Enter a whole number of HABLAR coins from 0 to 1,000,000."
                 if _request.url.path.startswith("/api/auth/settings/signup-credit")
                 else "Enter a whole number of days from 1 to 3,650 or months from 1 to 120, or leave the expiry empty."
                 if _request.url.path.startswith("/api/auth/settings/signup-validity")
                 else "Choose one of the listed coin designs."
                  if _request.url.path.startswith("/api/auth/settings/coin-design")
                  else "Check the plan: a name of 1–100 characters, whole numbers for price (1 to 1,000,000), coins (1 to 1,000,000), bonus coins (0 to 1,000,000), validity (1 to 3,650 days) and display order (0 to 10,000)."
                 if _request.url.path.startswith("/api/auth/coin-plans")
                 else talk_time_rate_refusal(exception.body)
                 if _request.url.path.startswith("/api/auth/settings/talk-time-rate")
                 else "Check your details and try again."
                 if _request.url.path.startswith("/api/listeners")
                 else "Choose a valid page and page size."
                 if _request.url.path.startswith("/api/auth/listeners")
                 else "Check the email settings: name, host, port (1–65535), security, username, password, sender name and email addresses."
                 if _request.url.path.startswith("/api/auth/settings/email")
                 else "Check the SMS settings: name, provider name, an https:// API URL, API key and sender ID."
                 if _request.url.path.startswith("/api/auth/settings/sms")
                 else "Check the template: a subject of up to 200 characters, HTML up to 50,000, plain text up to 10,000, and a valid email address."
                 if _request.url.path.startswith("/api/auth/templates")
                 else "Check the test: a title, and for each question its text, whole marks from 1 to 1,000 and, for objective questions, two to ten choices with one marked correct."
                 if _request.url.path.startswith("/api/auth/training/tests")
                 else "Check the marks and choose Pass or Fail."
                 if _request.url.path.startswith("/api/auth/training/attempts")
                 else "Check your details and try again."
                 if _request.url.path.startswith(("/api/agent/", "/api/caller/"))
                 else "Check the agent details: name, date of birth, pincode, address, email, mobile number and introduction."
                 if _request.url.path.startswith(("/api/auth/agents", "/api/agents/", "/api/pincodes/"))
                 else "Enter an issue name of 1–100 characters, an optional description of up to 2000 characters, and valid filters."
                 if _request.url.path.startswith("/api/auth/issues")
                 else "Enter a language name of 1–100 characters and a valid status, page, and page size."
                 if _request.url.path.startswith("/api/auth/languages")
                 else "Choose CSV or Excel and valid dates, with the start date on or before the end date."
                 if _request.url.path.startswith(("/api/auth/waitlist/export",
                                                  "/api/auth/download-logs/export"))
                 else "Choose a valid page, page size and dates, with the start date on or before the end date."
                 if _request.url.path.startswith(("/api/auth/waitlist", "/api/auth/download-logs"))
                 else "Check your email and password." if _request.url.path.startswith("/api/auth/")
                 else "Check your contact details and required consent."},
    )


@app.get("/api/healthz", response_model=HealthResponse)
async def health_check() -> HealthResponse:
    return HealthResponse(status="ok")


@app.get("/api/admin/launch-update")
async def preview_launch_update(request: Request) -> dict[str, object]:
    _require_launch_operator(request)
    dispatch = await _launch_dispatch_status(request)
    async with request.app.state.db_pool.acquire() as connection:
        eligible_count = await connection.fetchval(
            """
            SELECT COUNT(*)
            FROM waitlist_signups
            WHERE email_ciphertext IS NOT NULL
              AND consent_at IS NOT NULL
              AND consent_version = $1
            """,
            CONSENT_VERSION,
        )

    response: dict[str, object] = {
        "subject": LAUNCH_UPDATE_SUBJECT,
        "body": f"{LAUNCH_UPDATE_COPY}\n\n{SIGN_OFF}",
        "eligible_count": eligible_count,
        "approval_phrase": LAUNCH_UPDATE_APPROVAL,
        "state": "available" if dispatch is None else (
            "completed" if dispatch["completed_at"] is not None else "interrupted"
        ),
    }
    if dispatch is not None:
        response["delivery_summary"] = {
            "attempted": dispatch["attempted_count"],
            "accepted_by_smtp": dispatch["accepted_count"],
            "failed": dispatch["failed_count"],
            "uncertain": max(
                0,
                dispatch["attempted_count"]
                - dispatch["accepted_count"]
                - dispatch["failed_count"],
            ),
            "started_at": dispatch["started_at"],
            "completed_at": dispatch["completed_at"],
        }
    return response


@app.post("/api/admin/launch-update/send")
async def send_launch_update(
    request: Request,
    payload: LaunchUpdateApproval,
) -> dict[str, int | str]:
    _require_launch_operator(request)
    if not secrets.compare_digest(payload.approval, LAUNCH_UPDATE_APPROVAL):
        raise HTTPException(
            status_code=400,
            detail="Review the message and submit the exact approval phrase.",
        )

    mail_config, missing_settings = await load_email_configuration(request.app.state.db_pool)
    if missing_settings or mail_config is None:
        raise HTTPException(
            status_code=503,
            detail="Launch email delivery is not configured.",
        )

    async with request.app.state.db_pool.acquire() as connection:
        eligible_count = await connection.fetchval(
            """
            SELECT COUNT(*)
            FROM waitlist_signups
            WHERE email_ciphertext IS NOT NULL
              AND consent_at IS NOT NULL
              AND consent_version = $1
            """,
            CONSENT_VERSION,
        )
        if not eligible_count:
            raise HTTPException(
                status_code=409,
                detail="There are no eligible email signups to receive this update.",
            )

        claimed = await connection.fetchrow(
            """
            INSERT INTO waitlist_launch_email_dispatches (campaign_id)
            VALUES ($1)
            ON CONFLICT DO NOTHING
            RETURNING campaign_id
            """,
            LAUNCH_UPDATE_CAMPAIGN_ID,
        )
        if claimed is None:
            raise HTTPException(
                status_code=409,
                detail="The one-time launch update has already been claimed.",
            )

        recipients = await connection.fetch(
            """
            SELECT id, email_ciphertext
            FROM waitlist_signups
            WHERE email_ciphertext IS NOT NULL
              AND consent_at IS NOT NULL
              AND consent_version = $1
            ORDER BY created_at, id
            """,
            CONSENT_VERSION,
        )

    accepted = 0
    failed = 0
    attempted = 0
    for recipient in recipients:
        attempted += 1
        async with request.app.state.db_pool.acquire() as connection:
            await connection.execute(
                """
                UPDATE waitlist_launch_email_dispatches
                SET attempted_count = $2,
                    accepted_count = $3,
                    failed_count = $4
                WHERE campaign_id = $1
                """,
                LAUNCH_UPDATE_CAMPAIGN_ID,
                attempted,
                accepted,
                failed,
            )
        try:
            email = _decrypt_contact(bytes(recipient["email_ciphertext"]), "email")
            await send_email(mail_config, launch_update_message(email))
            accepted += 1
        except Exception:
            # SMTP exceptions can contain a recipient address or message data.
            failed += 1
            logger.warning("A launch update email could not be delivered.")
        async with request.app.state.db_pool.acquire() as connection:
            await connection.execute(
                """
                UPDATE waitlist_launch_email_dispatches
                SET attempted_count = $2,
                    accepted_count = $3,
                    failed_count = $4
                WHERE campaign_id = $1
                """,
                LAUNCH_UPDATE_CAMPAIGN_ID,
                attempted,
                accepted,
                failed,
            )

    async with request.app.state.db_pool.acquire() as connection:
        await connection.execute(
            """
            UPDATE waitlist_launch_email_dispatches
            SET completed_at = NOW(),
                attempted_count = $2,
                accepted_count = $3,
                failed_count = $4
            WHERE campaign_id = $1
            """,
            LAUNCH_UPDATE_CAMPAIGN_ID,
            attempted,
            accepted,
            failed,
        )
    logger.info(
        "One-time launch update finished: attempted=%d accepted=%d failed=%d",
        attempted,
        accepted,
        failed,
    )
    return {
        "state": "completed",
        "attempted": attempted,
        "accepted_by_smtp": accepted,
        "failed": failed,
        "uncertain": 0,
    }


async def _signups_in_range(connection, dates: DateRange, display) -> list:
    """Signups newest first, shared by viewing and export so both match the same contacts."""
    records = await connection.fetch(
        """
        SELECT id, email_ciphertext, phone_ciphertext, created_at
        FROM waitlist_signups
        ORDER BY created_at DESC, id DESC
        """
    )
    if not (dates.startDate or dates.endDate):
        return records
    start, end = dates.startDate or date.min, dates.endDate or date.max
    # The signup's calendar date as shown in the system timezone.
    return [
        record for record in records
        if start <= record["created_at"].astimezone(display.zone).date() <= end
    ]


async def _waitlist_csv_count(connection, dates: DateRange, display) -> int:
    return await connection.fetchval(
        """
        SELECT COUNT(*)
        FROM waitlist_signups
        WHERE ($1::date IS NULL OR (created_at AT TIME ZONE $3::text)::date >= $1::date)
          AND ($2::date IS NULL OR (created_at AT TIME ZONE $3::text)::date <= $2::date)
        """,
        dates.startDate, dates.endDate, display.timezone,
    )


async def _waitlist_csv_rows(pool, dates: DateRange, display):
    async with pool.acquire() as connection, connection.transaction():
        query = """
            SELECT id, email_ciphertext, phone_ciphertext, created_at
            FROM waitlist_signups
            WHERE ($1::date IS NULL OR (created_at AT TIME ZONE $3::text)::date >= $1::date)
              AND ($2::date IS NULL OR (created_at AT TIME ZONE $3::text)::date <= $2::date)
            ORDER BY created_at DESC, id DESC
        """
        number = 0
        async for record in connection.cursor(
            query, dates.startDate, dates.endDate, display.timezone, prefetch=100,
        ):
            number += 1
            email, phone = (
                _decrypt_contact(bytes(record[f"{field}_ciphertext"]), field)
                if record[f"{field}_ciphertext"] is not None else None
                for field in ("email", "phone")
            )
            yield csv_contact_row(
                number, email, phone, signed_up(record["created_at"], display), PHONE_PATTERN)


@app.post("/api/auth/waitlist/view")
async def view_waitlist_contacts(request: Request, payload: WaitlistViewInput):
    """Superadmin only. A POST with intent, because every viewing is audited."""
    require_intent(request)
    ranged = bool(payload.startDate or payload.endDate)
    display = await load_display_settings(request.app.state.db_pool) if ranged else None
    # One transaction: if the audit entry cannot be saved, no contacts are returned.
    async with request.app.state.db_pool.acquire() as connection, connection.transaction():
        session, _ = await locked_session(connection, request)
        if not session:
            return unauthorized()
        matches = await _signups_in_range(connection, payload, display) if ranged else None
        total = (len(matches) if ranged
                 else await connection.fetchval("SELECT COUNT(*) FROM waitlist_signups"))
        total_pages = max(1, (total + payload.pageSize - 1) // payload.pageSize)
        page = min(payload.page, total_pages)
        offset = (page - 1) * payload.pageSize
        rows = matches[offset:offset + payload.pageSize] if ranged else await connection.fetch(
            """
            SELECT id, email_ciphertext, phone_ciphertext, created_at
            FROM waitlist_signups
            ORDER BY created_at DESC, id DESC
            LIMIT $1 OFFSET $2
            """,
            payload.pageSize,
            offset,
        )
        items = [
            {
                "id": str(row["id"]),
                **{
                    field: _decrypt_contact(bytes(row[f"{field}_ciphertext"]), field)
                    if row[f"{field}_ciphertext"] is not None else None
                    for field in ("email", "phone")
                },
                "signedUpAt": row["created_at"].isoformat(),
            }
            for row in rows
        ]
        # The log records who and when, never the contact details themselves.
        await audit(
            connection,
            uuid.uuid4(),
            session["user_id"],
            session["id"],
            {"event": "contacts_viewed", "timestamp": stamp(now()), **client_details(request)},
        )
    return {
        "items": items,
        "total": total,
        "page": page,
        "pageSize": payload.pageSize,
        "totalPages": total_pages,
    }


@app.post("/api/auth/waitlist/export")
async def export_waitlist_contacts(request: Request, payload: WaitlistExportInput):
    """Superadmin only. All or a signup date range in one file; every export is audited."""
    require_intent(request)
    display = await load_display_settings(request.app.state.db_pool)
    # One transaction: if the audit entry cannot be saved, no contacts are returned.
    async with request.app.state.db_pool.acquire() as connection, connection.transaction():
        session, _ = await locked_session(connection, request)
        if not session:
            return unauthorized()
        if payload.format == "csv":
            record_count = await _waitlist_csv_count(connection, payload, display)
            content = async_csv_chunks(
                WAITLIST_EXPORT_HEADERS,
                _waitlist_csv_rows(request.app.state.db_pool, payload, display),
            )
        else:
            records = await _signups_in_range(connection, payload, display)
            rows = [
                (
                    *(
                        _decrypt_contact(bytes(record[f"{field}_ciphertext"]), field)
                        if record[f"{field}_ciphertext"] is not None else None
                        for field in ("email", "phone")
                    ),
                    signed_up(record["created_at"], display),
                )
                for record in records
            ]
            content = build_xlsx(rows)
            record_count = len(rows)
        # Both logs record who, when, format and requested signup-date bounds,
        # never contact details.
        event_id, at = uuid.uuid4(), now()
        await audit(
            connection,
            event_id,
            session["user_id"],
            session["id"],
            {"event": f"contacts_exported_{payload.format}", "timestamp": stamp(at),
             "start_date": payload.startDate.isoformat() if payload.startDate else None,
             "end_date": payload.endDate.isoformat() if payload.endDate else None,
             "date_range_recorded": True,
             **client_details(request)},
        )
        return await logged_download(
            connection, request, content,
            filename=f"hablar-waitlist-{at.astimezone(display.zone):%Y-%m-%d}.{payload.format}",
            file_format=payload.format, source="Waitlist", record_count=record_count,
            user_id=session["user_id"], dates=payload, record_id=event_id, at=at,
        )


@app.post("/api/auth/waitlist/export/count")
async def count_waitlist_export_contacts(
    request: Request, payload: WaitlistExportCountInput
):
    """Superadmin only. Return the export's matching count without contact data."""
    require_intent(request)
    display = await load_display_settings(request.app.state.db_pool)
    async with request.app.state.db_pool.acquire() as connection:
        session, _ = await locked_session(connection, request)
        if not session:
            return unauthorized()
        count = await connection.fetchval(
            """
            SELECT COUNT(*)
            FROM waitlist_signups
            WHERE ($1::date IS NULL OR (created_at AT TIME ZONE $3)::date >= $1::date)
              AND ($2::date IS NULL OR (created_at AT TIME ZONE $3)::date <= $2::date)
            """,
            payload.startDate,
            payload.endDate,
            display.timezone,
        )
    return {"count": count}


@app.get("/", response_model=HealthResponse, include_in_schema=False)
async def service_root() -> HealthResponse:
    return HealthResponse(status="ok")


@app.post(
    "/api/waitlist",
    response_model=WaitlistSignupResponse,
    status_code=201,
)
@limiter.limit("60/minute")
async def create_waitlist_signup(
    request: Request,
    payload: WaitlistSignupInput,
    background_tasks: BackgroundTasks,
) -> WaitlistSignupResponse:
    email = str(payload.email) if payload.email else None
    phone = payload.phone
    email_ciphertext = _encrypt_contact(email, "email") if email else None
    email_lookup_hash = _contact_lookup_hash(email, "email") if email else None
    phone_ciphertext = _encrypt_contact(phone, "phone") if phone else None
    phone_lookup_hash = _contact_lookup_hash(phone, "phone") if phone else None
    mail_config, missing_settings = await load_email_configuration(request.app.state.db_pool)
    smtp_ready = mail_config is not None and not missing_settings
    # Loading never raises: a template problem cannot lose a signup.
    confirmation_template, confirmation_blocked = await load_delivery(
        request.app.state.db_pool, "waitlist_confirmation"
    )
    admin_template, admin_blocked = await load_delivery(
        request.app.state.db_pool, "admin_signup_notice"
    )

    query = """
        INSERT INTO waitlist_signups (
            email_ciphertext,
            email_lookup_hash,
            phone_ciphertext,
            phone_lookup_hash,
            encryption_key_version,
            consent_version,
            privacy_notice_version,
            terms_version
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT DO NOTHING
        RETURNING id, created_at
    """
    confirmation_log_id = None
    admin_log_id = None
    async with request.app.state.db_pool.acquire() as connection:
        async with connection.transaction():
            inserted_signup = await connection.fetchrow(
                query,
                email_ciphertext,
                email_lookup_hash,
                phone_ciphertext,
                phone_lookup_hash,
                ENCRYPTION_KEY_VERSION,
                CONSENT_VERSION,
                PRIVACY_NOTICE_VERSION,
                TERMS_VERSION,
            )
            if inserted_signup:
                if missing_settings:
                    logger.warning(
                        "Waitlist email delivery skipped because required settings are "
                        "missing or invalid: %s",
                        ", ".join(missing_settings),
                    )

                if not email:
                    confirmation_status = "skipped"
                    confirmation_reason = "no_email_address"
                elif confirmation_blocked:
                    confirmation_status = "skipped"
                    confirmation_reason = confirmation_blocked
                elif smtp_ready:
                    confirmation_status = "queued"
                    confirmation_reason = None
                else:
                    confirmation_status = "skipped"
                    confirmation_reason = "smtp_configuration_unavailable"

                if admin_blocked:
                    admin_status = "skipped"
                    admin_reason = admin_blocked
                elif smtp_ready and mail_config.admin_recipient:
                    admin_status = "queued"
                    admin_reason = None
                elif not smtp_ready:
                    admin_status = "skipped"
                    admin_reason = "smtp_configuration_unavailable"
                elif mail_config.admin_recipient_invalid:
                    admin_status = "skipped"
                    admin_reason = "admin_address_invalid"
                else:
                    admin_status = "skipped"
                    admin_reason = "admin_recipient_not_configured"

                confirmation_log_id = await _insert_waitlist_email_log(
                    connection,
                    inserted_signup["id"],
                    "signup_confirmation",
                    confirmation_status,
                    confirmation_reason,
                )
                admin_log_id = await _insert_waitlist_email_log(
                    connection,
                    inserted_signup["id"],
                    "admin_signup_notice",
                    admin_status,
                    admin_reason,
                )

    if inserted_signup:
        if smtp_ready and mail_config:
            display = await load_display_settings(request.app.state.db_pool)
            if email and not confirmation_blocked:
                background_tasks.add_task(
                    _send_waitlist_email_with_log,
                    request.app.state.db_pool,
                    confirmation_log_id,
                    mail_config,
                    confirmation_message(
                        email,
                        template=confirmation_template,
                        submitted_at=inserted_signup["created_at"],
                        display=display,
                    ),
                    "Waitlist confirmation email",
                )
            if mail_config.admin_recipient and not admin_blocked:
                background_tasks.add_task(
                    _send_waitlist_email_with_log,
                    request.app.state.db_pool,
                    admin_log_id,
                    mail_config,
                    admin_notification_message(
                        mail_config.admin_recipient,
                        submitted_at=inserted_signup["created_at"],
                        display=display,
                        template=admin_template,
                    ),
                    "Waitlist administrator notification",
                )
            elif not admin_blocked:
                if mail_config.admin_recipient_invalid:
                    logger.warning(
                        "Waitlist administrator notification skipped because "
                        "ADMIN_NOTIFICATION_EMAIL is invalid."
                    )
                else:
                    logger.warning(
                        "Waitlist administrator notification skipped because "
                        "no administrator address is configured."
                    )

    if not inserted_signup:
        return WaitlistSignupResponse(
            message="You’re already registered. No additional email will be sent."
        )

    # A saved contact does not imply that email delivery succeeded.
    return WaitlistSignupResponse(
        message=(
            "Thanks for signing up — we’ve recorded your contact for a HABLAR "
            "launch update."
        )
    )
