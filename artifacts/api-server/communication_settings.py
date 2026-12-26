"""SMTP and SMS settings saved by the superadmin. Secrets are write-only."""
import logging
import re
import uuid
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from admin_auth import client_details, locked_session, require_intent, unauthorized
from auth_crypto import VERSION, decrypt_value, encrypt_value
from auth_store import audit, now, stamp
from email_delivery import EmailSettings, email_configuration, valid_email

router = APIRouter(prefix="/api/auth/settings", tags=["auth"])
logger = logging.getLogger("hablar.settings")

_HOST = re.compile(r"^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9.])?$|^[0-9A-Fa-f]*:[0-9A-Fa-f:.]+$")


def _single_line(value: str) -> str:
    if any(character in value for character in "\r\n\x00"):
        raise ValueError("Use a single line.")
    return value


class EmailSettingsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    host: str = Field(min_length=1, max_length=253)
    port: int = Field(ge=1, le=65535)
    username: str = Field(min_length=1, max_length=254)
    # Blank keeps the saved password. Never stripped: spaces can be part of it.
    password: str = Field(default="", max_length=1024)
    fromAddress: str = Field(min_length=1, max_length=254)
    adminAddress: str = Field(default="", max_length=254)

    @field_validator("host", "username", "fromAddress", "adminAddress", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("username", "password")
    @classmethod
    def one_line(cls, value):
        return _single_line(value)

    @field_validator("host")
    @classmethod
    def host_name(cls, value):
        if not _HOST.fullmatch(value):
            raise ValueError("Enter a server name or IP address.")
        return value

    @field_validator("fromAddress", "adminAddress")
    @classmethod
    def address(cls, value):
        if value and not valid_email(value):
            raise ValueError("Enter an email address.")
        return value


class SmsSettingsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    providerName: str = Field(min_length=1, max_length=100)
    apiUrl: str = Field(min_length=1, max_length=500)
    apiKey: str = Field(default="", max_length=1024)
    apiSecret: str = Field(default="", max_length=1024)
    senderId: str = Field(min_length=1, max_length=64)

    @field_validator("providerName", "apiUrl", "apiKey", "apiSecret", "senderId", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("providerName", "apiKey", "apiSecret", "senderId")
    @classmethod
    def one_line(cls, value):
        return _single_line(value)

    @field_validator("apiUrl")
    @classmethod
    def https_url(cls, value):
        parts = urlsplit(value)
        parts.port  # raises ValueError for an impossible port
        if (parts.scheme != "https" or not parts.hostname or parts.username is not None
                or parts.password is not None or any(c.isspace() for c in value)):
            raise ValueError("Enter an https:// address without a user name or password.")
        return value


def _open(table, row, column):
    return decrypt_value(table, 1, column, row[column], row["key_version"])


def _seal(table, column, value):
    return encrypt_value(table, 1, column, value or None)


async def load_email_configuration(pool) -> tuple[EmailSettings | None, list[str]]:
    """The settings every email uses: saved ones if any, otherwise the environment.

    The two are never mixed. If it cannot be established what is saved, no email
    is configured: falling back could send through a server that was replaced.
    Never raises, so a settings problem cannot lose a signup or registration.
    """
    try:
        async with pool.acquire() as conn:
            row = await conn.fetchrow("SELECT * FROM smtp_settings WHERE id=1")
        if row is None:
            return email_configuration()
        admin = _open("smtp_settings", row, "admin_address")
        return EmailSettings(
            host=row["host"], port=row["port"],
            username=_open("smtp_settings", row, "username"),
            password=_open("smtp_settings", row, "password"),
            sender=_open("smtp_settings", row, "from_address"),
            admin_recipient=admin,
        ), []
    except Exception:
        # Never log exception text: it could include stored values.
        logger.error("Saved email settings could not be read; no email will be sent with them.")
        return None, ["saved email settings"]


def _email_response(row):
    if row is None:
        # Environment values are deliberately not shown, only whether they work.
        settings, _ = email_configuration()
        return {"source": "environment" if settings else "none", "host": "", "port": None,
                "username": "", "fromAddress": "", "adminAddress": "", "passwordSet": False}
    return {"source": "saved", "host": row["host"], "port": row["port"],
            "username": _open("smtp_settings", row, "username"),
            "fromAddress": _open("smtp_settings", row, "from_address"),
            "adminAddress": _open("smtp_settings", row, "admin_address") or "",
            "passwordSet": True}


def _sms_response(row):
    if row is None:
        return {"providerName": "", "apiUrl": "", "senderId": "",
                "apiKeySet": False, "apiSecretSet": False}
    return {"providerName": row["provider_name"], "apiUrl": row["api_url"],
            "senderId": _open("sms_settings", row, "sender_id"),
            "apiKeySet": True, "apiSecretSet": row["api_secret"] is not None}


async def _read(request: Request, table: str, respond):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        return respond(await conn.fetchrow(f"SELECT * FROM {table} WHERE id=1"))


async def _record_change(conn, request, session, event):
    # In the saving transaction: if the audit entry fails, nothing is saved.
    # The entry says who and when, never the values.
    await audit(conn, uuid.uuid4(), session["user_id"], session["id"],
                {"event": event, "timestamp": stamp(now()), **client_details(request)})


@router.get("/email")
async def read_email_settings(request: Request):
    return await _read(request, "smtp_settings", _email_response)


@router.put("/email")
async def update_email_settings(request: Request, payload: EmailSettingsInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        saved = await conn.fetchrow("SELECT host,password FROM smtp_settings WHERE id=1 FOR UPDATE")
        if not payload.password:
            if saved is None:
                raise HTTPException(422, "Enter the SMTP password.")
            if saved["host"].lower() != payload.host.lower():
                raise HTTPException(422, "Enter the password again for the new SMTP host.")
        password = (_seal("smtp_settings", "password", payload.password)
                    if payload.password else saved["password"])
        row = await conn.fetchrow(
            """
            INSERT INTO smtp_settings
                (id,host,port,username,password,from_address,admin_address,key_version)
            VALUES (1,$1,$2,$3,$4,$5,$6,$7)
            ON CONFLICT (id) DO UPDATE SET host=$1,port=$2,username=$3,password=$4,
                from_address=$5,admin_address=$6,key_version=$7,updated_at=now()
            RETURNING *
            """,
            payload.host, payload.port,
            _seal("smtp_settings", "username", payload.username), password,
            _seal("smtp_settings", "from_address", payload.fromAddress),
            _seal("smtp_settings", "admin_address", payload.adminAddress), VERSION)
        await _record_change(conn, request, session, "email_settings_updated")
        return _email_response(row)


@router.get("/sms")
async def read_sms_settings(request: Request):
    return await _read(request, "sms_settings", _sms_response)


@router.put("/sms")
async def update_sms_settings(request: Request, payload: SmsSettingsInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        saved = await conn.fetchrow(
            "SELECT api_key,api_secret FROM sms_settings WHERE id=1 FOR UPDATE")
        if not payload.apiKey and saved is None:
            raise HTTPException(422, "Enter the API key.")
        api_key = (_seal("sms_settings", "api_key", payload.apiKey)
                   if payload.apiKey else saved["api_key"])
        api_secret = (_seal("sms_settings", "api_secret", payload.apiSecret)
                      if payload.apiSecret else saved and saved["api_secret"])
        row = await conn.fetchrow(
            """
            INSERT INTO sms_settings
                (id,provider_name,api_url,api_key,api_secret,sender_id,key_version)
            VALUES (1,$1,$2,$3,$4,$5,$6)
            ON CONFLICT (id) DO UPDATE SET provider_name=$1,api_url=$2,api_key=$3,
                api_secret=$4,sender_id=$5,key_version=$6,updated_at=now()
            RETURNING *
            """,
            payload.providerName, payload.apiUrl, api_key, api_secret,
            _seal("sms_settings", "sender_id", payload.senderId), VERSION)
        await _record_change(conn, request, session, "sms_settings_updated")
        return _sms_response(row)
