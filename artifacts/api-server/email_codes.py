"""One-time codes sent by email: caller and agent registration, and caller sign-in.

Each use has its own table of the same shape, one row per address, holding keyed
digests only. The limits are the same everywhere.
"""
import hmac
import logging
import math
import secrets
from datetime import timedelta

from fastapi import HTTPException

from auth_store import now
from communication_settings import load_email_configuration
from email_delivery import event_message
from message_templates import load_delivery

CODE_LIFETIME = timedelta(minutes=10)
RESEND_AFTER = timedelta(seconds=60)
SEND_WINDOW = timedelta(hours=1)
MAX_SENDS_PER_WINDOW = 5
MAX_ATTEMPTS = 5

CANNOT_SEND = ("We cannot email verification codes right now, so no code was sent. "
               "Please try again later.")
NOT_SENT = "We could not send the code. Check your email address and try again."
TOO_MANY_CODES = "Too many codes were requested for this email. Please try again in an hour."
WRONG_CODE = "That code is not correct. Check the email and try again."
EXPIRED_CODE = "That code has expired or was already used. Request a new one."
LOCKED_CODE = "Too many wrong attempts. Request a new code."

# Table names only ever come from this codebase.


def new_code() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


def expiry_minutes() -> int:
    return int(CODE_LIFETIME.total_seconds() // 60)


def sent_response(message: str) -> dict:
    return {"message": message, "resendAfterSeconds": int(RESEND_AFTER.total_seconds()),
            "expiresInMinutes": expiry_minutes()}


def code_message(event, recipient, template, code):
    return event_message(event, recipient, template, {
        "verification_code": code, "expiry_minutes": str(expiry_minutes())})


async def reserve_send(pool, table: str, address: bytes) -> None:
    """Count one code request for an address, whether or not it matches anything."""
    at = now()
    async with pool.acquire() as conn, conn.transaction():
        # Finished records of other addresses are not needed once their hour is over.
        await conn.execute(
            f"DELETE FROM {table} WHERE email_lookup_hash<>$1 AND window_started_at<$2 "
            "AND (expires_at IS NULL OR expires_at<$3)", address, at - SEND_WINDOW, at)
        await conn.execute(
            f"INSERT INTO {table}(email_lookup_hash,window_started_at,sends) "
            "VALUES($1,$2,0) ON CONFLICT DO NOTHING", address, at)
        row = await conn.fetchrow(
            f"SELECT * FROM {table} WHERE email_lookup_hash=$1 FOR UPDATE", address)
        if row["sent_at"] and at - row["sent_at"] < RESEND_AFTER:
            wait = max(1, int((row["sent_at"] + RESEND_AFTER - at).total_seconds()))
            raise HTTPException(429, f"Please wait {wait} seconds before asking for another code.",
                                headers={"Retry-After": str(wait)})
        started, sends = row["window_started_at"], row["sends"]
        if at - started >= SEND_WINDOW:
            started, sends = at, 0
        if sends >= MAX_SENDS_PER_WINDOW:
            wait = max(1, math.ceil((started + SEND_WINDOW - at).total_seconds()))
            raise HTTPException(429, TOO_MANY_CODES, headers={"Retry-After": str(wait)})
        await conn.execute(
            f"UPDATE {table} SET sent_at=$2,window_started_at=$3,sends=$4 "
            "WHERE email_lookup_hash=$1", address, at, started, sends + 1)


async def store_code(conn, table: str, address: bytes, digest: bytes | None) -> None:
    expires_at = now() + CODE_LIFETIME if digest is not None else None
    await conn.execute(
        f"UPDATE {table} SET code_digest=$2,expires_at=$3,attempts=0 WHERE email_lookup_hash=$1",
        address, digest, expires_at)


async def send_registration_code(pool, *, table, event, recipient, address, digest_of, send, who):
    """Email a registration code, claiming it was sent only if the mail server took it."""
    template, blocked = await load_delivery(pool, event)
    config, missing = await load_email_configuration(pool)
    logger = logging.getLogger(f"hablar.{who}s")
    if blocked or config is None or missing:
        logger.warning("A %s code could not be sent: %s.", who, blocked or "email is not set up")
        raise HTTPException(503, CANNOT_SEND)
    await reserve_send(pool, table, address)
    code = new_code()
    try:
        await send(config, code_message(event, recipient, template, code))
    except Exception:
        # Exception text can include addresses, so it is neither logged nor returned.
        logger.warning("A %s verification email could not be sent.", who)
        async with pool.acquire() as conn:
            # Nothing arrived, so a retry need not wait. It still counts towards the hourly limit.
            await conn.execute(f"UPDATE {table} SET sent_at=NULL WHERE email_lookup_hash=$1", address)
        raise HTTPException(503, NOT_SENT) from None
    # Only a code that was accepted for delivery replaces an earlier one.
    async with pool.acquire() as conn:
        await store_code(conn, table, address, digest_of(address, code))
    return sent_response("We have emailed you a six-digit code.")


async def check_code(conn, table: str, address: bytes, digest: bytes) -> str | None:
    """Why the code is refused, or None. Call in a transaction; it locks the row.

    A wrong attempt is counted here, so raise only after the transaction commits.
    """
    row = await conn.fetchrow(f"SELECT * FROM {table} WHERE email_lookup_hash=$1 FOR UPDATE", address)
    if row is None or row["code_digest"] is None or row["expires_at"] <= now():
        return EXPIRED_CODE
    if row["attempts"] >= MAX_ATTEMPTS:
        return LOCKED_CODE
    if not hmac.compare_digest(bytes(row["code_digest"]), digest):
        await conn.execute(f"UPDATE {table} SET attempts=attempts+1 WHERE email_lookup_hash=$1", address)
        return LOCKED_CODE if row["attempts"] + 1 >= MAX_ATTEMPTS else WRONG_CODE
    return None
