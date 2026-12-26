"""Named SMTP and SMS configurations saved by the superadmin. Secrets are write-only.

Each channel has any number of configurations and one default. All email uses the
default Email configuration.
"""
import logging
import re
import uuid
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Path, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from admin_auth import client_details, locked_session, require_intent, unauthorized
from auth_crypto import VERSION, decrypt_value, encrypt_value
from auth_store import audit, now, stamp
from email_delivery import (EmailSettings, default_security, email_configuration,
                            valid_email)

router = APIRouter(prefix="/api/auth/settings", tags=["auth"])
logger = logging.getLogger("hablar.settings")

_HOST = re.compile(r"^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9.])?$|^[0-9A-Fa-f]*:[0-9A-Fa-f:.]+$")


def _single_line(value: str) -> str:
    if any(character in value for character in "\r\n\x00"):
        raise ValueError("Use a single line.")
    return value


class EmailSettingsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=100)
    host: str = Field(min_length=1, max_length=253)
    port: int = Field(ge=1, le=65535)
    security: Literal["starttls", "tls"]
    username: str = Field(min_length=1, max_length=254)
    # Blank keeps the saved password. Never stripped: spaces can be part of it.
    password: str = Field(default="", max_length=1024)
    senderName: str = Field(min_length=1, max_length=100)
    fromAddress: str = Field(min_length=1, max_length=254)
    adminAddress: str = Field(default="", max_length=254)

    @field_validator("name", "host", "username", "senderName", "fromAddress", "adminAddress",
                     mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("name", "username", "password", "senderName")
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
    name: str = Field(min_length=1, max_length=100)
    providerName: str = Field(min_length=1, max_length=100)
    apiUrl: str = Field(min_length=1, max_length=500)
    apiKey: str = Field(default="", max_length=1024)
    apiSecret: str = Field(default="", max_length=1024)
    senderId: str = Field(min_length=1, max_length=64)

    @field_validator("name", "providerName", "apiUrl", "apiKey", "apiSecret", "senderId",
                     mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("name", "providerName", "apiKey", "apiSecret", "senderId")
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
    return decrypt_value(table, row["id"], column, row[column], row["key_version"])


def _seal(table, record_id, column, value):
    return encrypt_value(table, record_id, column, value or None)


def _security(row):
    return row["security"] or default_security(row["port"])


async def load_email_configuration(pool) -> tuple[EmailSettings | None, list[str]]:
    """The settings every email uses: the default configuration, or the environment
    when none has ever been saved.

    The two are never mixed, and another configuration never stands in for the
    default. If it cannot be established what the default is, no email is
    configured: falling back could send through a server that was replaced.
    Never raises, so a settings problem cannot lose a signup or registration.
    """
    try:
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT * FROM smtp_settings ORDER BY is_default DESC, id LIMIT 1")
        if row is None:
            return email_configuration()
        if not row["is_default"]:
            raise LookupError("no default email configuration")
        return EmailSettings(
            host=row["host"], port=row["port"],
            username=_open("smtp_settings", row, "username"),
            password=_open("smtp_settings", row, "password"),
            sender=_open("smtp_settings", row, "from_address"),
            admin_recipient=_open("smtp_settings", row, "admin_address"),
            sender_name=row["sender_name"],
            security=_security(row),
        ), []
    except Exception:
        # Never log exception text: it could include stored values.
        logger.error("Saved email settings could not be read; no email will be sent with them.")
        return None, ["saved email settings"]


def _email_item(row):
    return {"id": row["id"], "isDefault": row["is_default"], "name": row["name"],
            "host": row["host"], "port": row["port"], "security": _security(row),
            "username": _open("smtp_settings", row, "username"),
            "senderName": row["sender_name"],
            "fromAddress": _open("smtp_settings", row, "from_address"),
            "adminAddress": _open("smtp_settings", row, "admin_address") or "",
            "passwordSet": True}


def _email_response(rows):
    if rows:
        source = "saved"
    else:
        # Environment values are deliberately not shown, only whether they work.
        settings, _ = email_configuration()
        source = "environment" if settings else "none"
    return {"source": source, "items": [_email_item(row) for row in rows]}


def _sms_item(row):
    return {"id": row["id"], "isDefault": row["is_default"], "name": row["name"],
            "providerName": row["provider_name"], "apiUrl": row["api_url"],
            "senderId": _open("sms_settings", row, "sender_id"),
            "apiKeySet": True, "apiSecretSet": row["api_secret"] is not None}


def _sms_response(rows):
    return {"items": [_sms_item(row) for row in rows]}


_CHANNELS = {"email": ("smtp_settings", _email_response), "sms": ("sms_settings", _sms_response)}
ConfigurationId = Path(ge=1, le=32767)
NOT_FOUND = "That configuration no longer exists. Load the latest settings and try again."


async def _list(conn, channel):
    table, respond = _CHANNELS[channel]
    return respond(await conn.fetch(f"SELECT * FROM {table} ORDER BY id"))


async def _read(request: Request, channel: str):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        return await _list(conn, channel)


async def _write(request: Request, channel: str, change):
    """Run one change for a signed-in superadmin and audit it in the same transaction.

    `change` returns the audit event name, or None when nothing changed. If the
    audit entry fails, nothing is saved. It says who and when, never the values.
    """
    require_intent(request)
    table, _ = _CHANNELS[channel]
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        # One writer at a time, so ids and the single default stay consistent.
        await conn.execute(f"LOCK TABLE {table} IN SHARE ROW EXCLUSIVE MODE")
        event = await change(conn)
        if event:
            await audit(conn, uuid.uuid4(), session["user_id"], session["id"],
                        {"event": event, "timestamp": stamp(now()), **client_details(request)})
        return await _list(conn, channel)


async def _next_id(conn, table):
    """The id is part of what each value is encrypted to, so it is chosen first.
    The first configuration of a channel becomes its default."""
    row = await conn.fetchrow(
        f"SELECT nextval('{table}_id_seq') AS id, "
        f"NOT EXISTS (SELECT 1 FROM {table}) AS first")
    return row["id"], row["first"]


async def _saved(conn, table, record_id):
    row = await conn.fetchrow(f"SELECT * FROM {table} WHERE id=$1", record_id)
    if row is None:
        raise HTTPException(404, NOT_FOUND)
    return row


async def _save_email(conn, payload: EmailSettingsInput, record_id=None):
    table = "smtp_settings"
    saved = None if record_id is None else await _saved(conn, table, record_id)
    if not payload.password:
        if saved is None:
            raise HTTPException(422, "Enter the SMTP password.")
        if saved["host"].lower() != payload.host.lower():
            raise HTTPException(422, "Enter the password again for the new SMTP host.")
    is_default = False
    if saved is None:
        record_id, is_default = await _next_id(conn, table)
    password = (_seal(table, record_id, "password", payload.password)
                if payload.password else saved["password"])
    values = (
        record_id, payload.name, payload.host, payload.port, payload.security,
        _seal(table, record_id, "username", payload.username), password, payload.senderName,
        _seal(table, record_id, "from_address", payload.fromAddress),
        _seal(table, record_id, "admin_address", payload.adminAddress), VERSION)
    if saved is None:
        await conn.execute(
            """
            INSERT INTO smtp_settings
                (id,name,host,port,security,username,password,sender_name,from_address,
                 admin_address,key_version,is_default)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
            """, *values, is_default)
    else:
        await conn.execute(
            """
            UPDATE smtp_settings SET name=$2,host=$3,port=$4,security=$5,username=$6,password=$7,
                sender_name=$8,from_address=$9,admin_address=$10,key_version=$11,updated_at=now()
            WHERE id=$1
            """, *values)


async def _save_sms(conn, payload: SmsSettingsInput, record_id=None):
    table = "sms_settings"
    saved = None if record_id is None else await _saved(conn, table, record_id)
    if saved is None and not payload.apiKey:
        raise HTTPException(422, "Enter the API key.")
    # Saved secrets are never sent to an address they were not entered for.
    if saved is not None and saved["api_url"] != payload.apiUrl:
        if not payload.apiKey:
            raise HTTPException(422, "Enter the API key again for the new API address.")
        if saved["api_secret"] is not None and not payload.apiSecret:
            raise HTTPException(422, "Enter the API secret again for the new API address.")
    is_default = False
    if saved is None:
        record_id, is_default = await _next_id(conn, table)
    api_key = (_seal(table, record_id, "api_key", payload.apiKey)
               if payload.apiKey else saved["api_key"])
    api_secret = (_seal(table, record_id, "api_secret", payload.apiSecret)
                  if payload.apiSecret else saved and saved["api_secret"])
    values = (record_id, payload.name, payload.providerName, payload.apiUrl, api_key, api_secret,
              _seal(table, record_id, "sender_id", payload.senderId), VERSION)
    if saved is None:
        await conn.execute(
            """
            INSERT INTO sms_settings
                (id,name,provider_name,api_url,api_key,api_secret,sender_id,key_version,is_default)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            """, *values, is_default)
    else:
        await conn.execute(
            """
            UPDATE sms_settings SET name=$2,provider_name=$3,api_url=$4,api_key=$5,api_secret=$6,
                sender_id=$7,key_version=$8,updated_at=now()
            WHERE id=$1
            """, *values)


async def _make_default(request: Request, channel: str, record_id: int):
    table, _ = _CHANNELS[channel]

    async def change(conn):
        if (await _saved(conn, table, record_id))["is_default"]:
            return None
        # Cleared first: the unique index allows only one default at any moment.
        await conn.execute(f"UPDATE {table} SET is_default=false WHERE is_default")
        await conn.execute(f"UPDATE {table} SET is_default=true WHERE id=$1", record_id)
        return f"{channel}_default_changed"

    return await _write(request, channel, change)


async def _delete_configuration(request: Request, channel: str, record_id: int):
    table, _ = _CHANNELS[channel]

    async def change(conn):
        saved = await _saved(conn, table, record_id)
        if saved["is_default"]:
            raise HTTPException(422, "The default configuration cannot be deleted.")
        await conn.execute(f"DELETE FROM {table} WHERE id=$1", record_id)
        return f"{channel}_configuration_deleted"

    return await _write(request, channel, change)


@router.get("/email")
async def read_email_settings(request: Request):
    return await _read(request, "email")


@router.post("/email")
async def create_email_configuration(request: Request, payload: EmailSettingsInput):
    async def change(conn):
        await _save_email(conn, payload)
        return "email_configuration_created"

    return await _write(request, "email", change)


@router.put("/email/{id}")
async def update_email_configuration(request: Request, payload: EmailSettingsInput,
                                     id: int = ConfigurationId):
    async def change(conn):
        await _save_email(conn, payload, id)
        return "email_settings_updated"

    return await _write(request, "email", change)


@router.delete("/email/{id}")
async def delete_email_configuration(request: Request, id: int = ConfigurationId):
    return await _delete_configuration(request, "email", id)


@router.post("/email/{id}/default")
async def set_default_email_configuration(request: Request, id: int = ConfigurationId):
    return await _make_default(request, "email", id)


@router.get("/sms")
async def read_sms_settings(request: Request):
    return await _read(request, "sms")


@router.post("/sms")
async def create_sms_configuration(request: Request, payload: SmsSettingsInput):
    async def change(conn):
        await _save_sms(conn, payload)
        return "sms_configuration_created"

    return await _write(request, "sms", change)


@router.put("/sms/{id}")
async def update_sms_configuration(request: Request, payload: SmsSettingsInput,
                                   id: int = ConfigurationId):
    async def change(conn):
        await _save_sms(conn, payload, id)
        return "sms_settings_updated"

    return await _write(request, "sms", change)


@router.delete("/sms/{id}")
async def delete_sms_configuration(request: Request, id: int = ConfigurationId):
    return await _delete_configuration(request, "sms", id)


@router.post("/sms/{id}/default")
async def set_default_sms_configuration(request: Request, id: int = ConfigurationId):
    return await _make_default(request, "sms", id)
