"""Editable email and SMS templates, one per event and channel.

Only the superadmin's changes are stored: a missing row, or a row without text,
means the default wording in email_delivery. SMS is stored but never sent.
"""
import base64
import logging
import smtplib
import uuid
from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, HTTPException, Request
from limits import parse
from limits.storage import MemoryStorage
from limits.strategies import MovingWindowRateLimiter
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StrictBool

from admin_auth import client_details, locked_session, require_intent, unauthorized
from auth_store import audit, now, stamp
from communication_settings import load_email_configuration
from display_settings import load_display_settings
from email_delivery import (DEFAULT_TEMPLATES, EMAIL_LOGO_CID, EMAIL_LOGO_PATH, EVENTS,
                            Template, check_template, event_channels, invitation_link,
                            public_app_url, render_template, send_email, templated_message, training_link,
                            valid_email)

router = APIRouter(prefix="/api/auth/templates", tags=["auth"])
logger = logging.getLogger("hablar.templates")

MAX_SMS_CHARACTERS = 1000
# Test sends per superadmin. Held in memory, so a restart clears the count.
_TEST_LIMITS = (parse("5/minute"), parse("30/hour"))
_test_limiter = MovingWindowRateLimiter(MemoryStorage())


def _text(value: str) -> str:
    if "\x00" in value:
        raise ValueError("Remove the null character.")
    return value.replace("\r\n", "\n")


Content = Annotated[str, AfterValidator(_text)]


class TemplateContentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    subject: Content = Field(default="", max_length=200)
    html: Content = Field(default="", max_length=50_000)
    text: Content = Field(max_length=10_000)


class TemplateTestInput(TemplateContentInput):
    recipient: str = Field(max_length=254)


class TemplateActiveInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    active: StrictBool


async def load_delivery(pool, event: str) -> tuple[Template | None, str | None]:
    """The email template to send for an event, or why nothing may be sent.

    Never raises, so a template problem cannot lose a signup or registration. If
    the toggle cannot be read nothing is sent; unusable saved wording is replaced
    by the default.
    """
    default = DEFAULT_TEMPLATES[event, "email"]
    try:
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT subject,html,body,active FROM message_templates "
                "WHERE event=$1 AND channel='email'", event)
        if row is not None and not row["active"]:
            return None, "template_inactive"
        saved = _saved(row)
    except Exception:
        logger.error("The %s email template could not be read; the email was skipped.", event)
        return None, "template_unavailable"
    if saved is None:
        return default, None
    if check_template(event, "email", saved):
        logger.error("The saved %s template is not usable; sending the default.", event)
        return default, None
    return saved, None


def _saved(row) -> Template | None:
    if row is None or row["body"] is None:
        return None
    return Template(subject=row["subject"] or "", html=row["html"] or "", text=row["body"])


def _known(event: str, channel: str):
    if event not in EVENTS or channel not in event_channels(event):
        raise HTTPException(404, "Template not found.")


def _checked(event: str, channel: str, payload: TemplateContentInput) -> Template:
    template = Template(subject=payload.subject, html=payload.html, text=payload.text)
    problem = check_template(event, channel, template)
    if not problem and channel == "sms" and len(template.text) > MAX_SMS_CHARACTERS:
        problem = f"Keep the SMS within {MAX_SMS_CHARACTERS:,} characters."
    if problem:
        raise HTTPException(422, problem)
    return template


def _summary(event, channel, row):
    saved = _saved(row)
    info = EVENTS[event]
    return {"event": event, "channel": channel, "name": info["name"],
            "audience": info["audience"], "recipient": info["recipient"],
            "active": True if row is None else row["active"],
            "customized": saved is not None,
            "subject": (saved or DEFAULT_TEMPLATES[event, channel]).subject}


def _detail(event, channel, row):
    template = _saved(row) or DEFAULT_TEMPLATES[event, channel]
    return {**_summary(event, channel, row), "html": template.html, "text": template.text,
            "placeholders": [{"name": name, "description": description}
                             for name, description in EVENTS[event]["placeholders"].items()]}


async def _sample_values(pool, event):
    sample = (await load_display_settings(pool)).format(datetime.now(timezone.utc))
    # The sample invitation link never matches a real one.
    fixed = {"agent_name": "Asha", "verification_code": "123456", "expiry_minutes": "10",
             "invitation_link": invitation_link(public_app_url() or "https://example.com", "sample"),
             "training_link": training_link(public_app_url() or "https://example.com")}
    return {name: fixed.get(name, sample) for name in EVENTS[event]["placeholders"]}


async def _row(conn, event, channel):
    return await conn.fetchrow(
        "SELECT * FROM message_templates WHERE event=$1 AND channel=$2", event, channel)


async def _record(conn, request, session, action, event, channel):
    # In the same transaction as the change. Names the template, never its content.
    await audit(conn, uuid.uuid4(), session["user_id"], session["id"],
                {"event": f"template_{action}.{event}.{channel}", "timestamp": stamp(now()),
                 **client_details(request)})


@router.get("")
async def list_templates(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        rows = {(row["event"], row["channel"]): row
                for row in await conn.fetch("SELECT * FROM message_templates")}
    return {"items": [_summary(event, channel, rows.get((event, channel)))
                      for event in EVENTS for channel in event_channels(event)]}


@router.get("/{event}/{channel}")
async def read_template(event: str, channel: str, request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        _known(event, channel)
        return _detail(event, channel, await _row(conn, event, channel))


async def _change(request, event, channel, action, query, *args):
    """One audited write. If the audit entry fails, nothing changes."""
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        _known(event, channel)
        row = await conn.fetchrow(query, event, channel, *args)
        await _record(conn, request, session, action, event, channel)
        return _detail(event, channel, row)


@router.put("/{event}/{channel}")
async def save_template(event: str, channel: str, request: Request, payload: TemplateContentInput):
    require_intent(request)
    _known(event, channel)
    template = _checked(event, channel, payload)
    return await _change(request, event, channel, "updated", """
        INSERT INTO message_templates (event,channel,subject,html,body)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (event,channel) DO UPDATE SET subject=$3,html=$4,body=$5,updated_at=now()
        RETURNING *
        """, template.subject or None, template.html or None, template.text)


@router.post("/{event}/{channel}/restore")
async def restore_template(event: str, channel: str, request: Request):
    require_intent(request)
    # Restores the wording only; the active toggle is left as it is.
    return await _change(request, event, channel, "restored", """
        INSERT INTO message_templates (event,channel) VALUES ($1,$2)
        ON CONFLICT (event,channel) DO UPDATE SET subject=NULL,html=NULL,body=NULL,updated_at=now()
        RETURNING *
        """)


@router.put("/{event}/{channel}/active")
async def set_template_active(event: str, channel: str, request: Request, payload: TemplateActiveInput):
    require_intent(request)
    return await _change(request, event, channel, "activated" if payload.active else "deactivated", """
        INSERT INTO message_templates (event,channel,active) VALUES ($1,$2,$3)
        ON CONFLICT (event,channel) DO UPDATE SET active=$3,updated_at=now()
        RETURNING *
        """, payload.active)


@router.post("/{event}/{channel}/preview")
async def preview_template(event: str, channel: str, request: Request, payload: TemplateContentInput):
    """Render unsaved content with sample values. Nothing is stored or sent."""
    require_intent(request)
    pool = request.app.state.db_pool
    async with pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
    if not session:
        return unauthorized()
    _known(event, channel)
    rendered = render_template(_checked(event, channel, payload), await _sample_values(pool, event))
    content = rendered.html
    if f"cid:{EMAIL_LOGO_CID}" in content:
        logo = base64.b64encode(EMAIL_LOGO_PATH.read_bytes()).decode()
        content = content.replace(f"cid:{EMAIL_LOGO_CID}", f"data:image/png;base64,{logo}")
    return {"subject": rendered.subject, "html": content, "text": rendered.text,
            "characters": len(rendered.text)}


@router.post("/{event}/email/test")
async def send_test_email(event: str, request: Request, payload: TemplateTestInput):
    """Send the content on screen to one address, with the settings every email uses."""
    require_intent(request)
    pool = request.app.state.db_pool
    config, missing = await load_email_configuration(pool)
    values = await _sample_values(pool, event) if event in EVENTS else {}
    async with pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        _known(event, "email")
        template = _checked(event, "email", payload)
        recipient = payload.recipient.strip()
        if not valid_email(recipient):
            raise HTTPException(422, "Enter a valid email address.")
        if config is None or missing:
            return {"sent": False, "message": "Email is not set up, so nothing was sent. "
                    "Check Settings → Communication → Email."}
        user = str(session["user_id"])
        if not all(_test_limiter.test(limit, user) for limit in _TEST_LIMITS):
            raise HTTPException(429, "Too many test emails. Wait a few minutes and try again.")
        for limit in _TEST_LIMITS:
            _test_limiter.hit(limit, user)
        # Committed before sending: without an audit entry, no test leaves.
        await _record(conn, request, session, "test_requested", event, "email")
    try:
        await send_email(config, templated_message(recipient, template, values))
    except smtplib.SMTPAuthenticationError:
        failure = "The mail server refused the sign-in. Check the saved username and password."
    except smtplib.SMTPRecipientsRefused:
        failure = "The mail server refused that email address."
    except Exception:
        # Exception text can include addresses, so it is neither logged nor returned.
        failure = "The mail server did not accept the test email. Check the email settings and try again."
    else:
        return {"sent": True, "message": "Test email accepted by the mail server."}
    logger.warning("A template test email could not be sent.")
    return {"sent": False, "message": failure}
