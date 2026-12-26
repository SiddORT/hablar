from __future__ import annotations

import asyncio
import html
import logging
import os
import re
import smtplib
import ssl
from dataclasses import dataclass
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formataddr, parseaddr
from functools import lru_cache
from pathlib import Path

from display_settings import DisplaySettings

logger = logging.getLogger("hablar.templates")

CONFIRMATION_SUBJECT = "You’re on the list — HABLAR is coming soon"
CONFIRMATION_COPY = (
    "Thank you for signing up for HABLAR’s launch update. This email "
    "confirms your signup; it isn’t the launch update itself. We’ll send that "
    "update when HABLAR is ready. We’re building a space for honest "
    "conversations and thoughtful listening."
)
LAUNCH_UPDATE_SUBJECT = "A HABLAR update"
LAUNCH_UPDATE_COPY = (
    "Here is the one launch update you requested. HABLAR is preparing a space "
    "for honest conversations and thoughtful listening. Thank you for being "
    "on the list. This message does not set a launch date or sign you up for "
    "ongoing marketing or SMS."
)
AGENT_REGISTRATION_SUBJECT = "New HABLAR agent registration"
AGENT_REGISTRATION_COPY = (
    "A new agent has registered and is Inactive until reviewed. Sign in to the "
    "HABLAR admin area and open Agents to review the registration."
)
SIGN_OFF = "HABLAR — Come as you are. Speak as you feel."
_EMAIL_PATTERN = re.compile(r"^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$")
EMAIL_PAGE_BG = "#f1f6fb"
EMAIL_TEXT = "#203448"
EMAIL_MUTED = "#4c5d6d"
EMAIL_SURFACE = "#ffffff"
EMAIL_SURFACE_SOFT = "#e2f2ed"
EMAIL_BORDER = "#c8d8e3"
EMAIL_BLUE = "#2359a4"
EMAIL_GREEN = "#126b55"
EMAIL_LOGO_CID = "hablar-email-logo"
EMAIL_LOGO_PATH = (
    Path(__file__).resolve().parent / "assets" / "hablar-email-logo.png"
)


@lru_cache(maxsize=1)
def _email_logo_bytes() -> bytes:
    return EMAIL_LOGO_PATH.read_bytes()


def _add_branded_html(message: EmailMessage, content: str) -> None:
    message.add_alternative(content, subtype="html")
    html_part = message.get_payload()[-1]
    html_part.add_related(
        _email_logo_bytes(),
        maintype="image",
        subtype="png",
        cid=f"<{EMAIL_LOGO_CID}>",
        disposition="inline",
    )


@dataclass(frozen=True)
class EmailSettings:
    host: str
    port: int
    username: str
    password: str
    sender: str
    admin_recipient: str | None
    admin_recipient_invalid: bool = False


def valid_email(value: str) -> bool:
    if any(character in value for character in "\r\n"):
        return False
    parsed_name, parsed_address = parseaddr(value)
    return not parsed_name and parsed_address == value and bool(_EMAIL_PATTERN.fullmatch(value))


def email_configuration() -> tuple[EmailSettings | None, list[str]]:
    """Read the environment SMTP settings without ever exposing their values in diagnostics."""
    required = {
        "SMTP_HOST": os.environ.get("SMTP_HOST", "").strip(),
        "SMTP_PORT": os.environ.get("SMTP_PORT", "").strip(),
        "SMTP_USERNAME": os.environ.get("SMTP_USERNAME", "").strip(),
        "SMTP_PASSWORD": os.environ.get("SMTP_PASSWORD", ""),
        "SMTP_FROM_EMAIL": os.environ.get("SMTP_FROM_EMAIL", "").strip(),
    }
    missing = [name for name, value in required.items() if not value]
    if required["SMTP_FROM_EMAIL"] and not valid_email(required["SMTP_FROM_EMAIL"]):
        missing.append("SMTP_FROM_EMAIL")
    try:
        port = int(required["SMTP_PORT"]) if required["SMTP_PORT"] else 0
        if not 1 <= port <= 65535:
            raise ValueError
    except ValueError:
        if "SMTP_PORT" not in missing:
            missing.append("SMTP_PORT")
        port = 0

    if missing:
        return None, sorted(set(missing))

    admin_raw = os.environ.get("ADMIN_NOTIFICATION_EMAIL", "").strip()
    admin_invalid = bool(admin_raw) and not valid_email(admin_raw)
    return (
        EmailSettings(
            host=required["SMTP_HOST"],
            port=port,
            username=required["SMTP_USERNAME"],
            password=required["SMTP_PASSWORD"],
            sender=required["SMTP_FROM_EMAIL"],
            admin_recipient=admin_raw if admin_raw and not admin_invalid else None,
            admin_recipient_invalid=admin_invalid,
        ),
        [],
    )


def configuration_warnings(settings: EmailSettings | None, missing: list[str]) -> list[str]:
    if missing:
        return [f"Waitlist SMTP delivery is missing or has invalid settings: {', '.join(missing)}."]
    if settings and settings.admin_recipient_invalid:
        return ["Waitlist administrator notifications are disabled because ADMIN_NOTIFICATION_EMAIL is invalid."]
    if settings and not settings.admin_recipient:
        return ["Waitlist administrator notifications are disabled because no administrator address is configured."]
    return []


# The events whose messages the superadmin can edit, with the only placeholders each allows.
EVENTS = {
    "waitlist_confirmation": {
        "name": "Waitlist confirmation",
        "audience": None,
        "recipient": "The person signing up",
        "placeholders": {"signup_time": "When the signup was saved"},
    },
    "admin_signup_notice": {
        "name": "Admin new-signup notice",
        "audience": "Admin",
        "recipient": "The administrator notification address",
        "placeholders": {"submission_time": "When the signup was saved"},
    },
    "agent_registration": {
        "name": "New agent registration notice",
        "audience": "Admin",
        "recipient": "The administrator notification address",
        "placeholders": {"registration_time": "When the agent registered"},
    },
}
CHANNELS = ("email", "sms")
_PLACEHOLDER = re.compile(r"\{\{\s*([A-Za-z0-9_]*)\s*\}\}")


@dataclass(frozen=True)
class Template:
    """One message as written. An SMS has only text; an email without HTML is plain."""

    text: str
    subject: str = ""
    html: str = ""


# Today's wording. A template the superadmin has not edited uses these exactly.
DEFAULT_TEMPLATES = {
    ("waitlist_confirmation", "email"): Template(
        subject=CONFIRMATION_SUBJECT,
        text=f"{CONFIRMATION_COPY}\n\n{SIGN_OFF}",
        html=f"""\
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>{CONFIRMATION_SUBJECT}</title>
  </head>
  <body style="margin:0;padding:0;background:{EMAIL_PAGE_BG};color:{EMAIL_TEXT};font-family:Arial,Helvetica,sans-serif;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;">Your HABLAR signup is confirmed.</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="{EMAIL_PAGE_BG}" style="background:{EMAIL_PAGE_BG};padding:32px 14px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:{EMAIL_SURFACE};border:1px solid {EMAIL_BORDER};border-radius:18px;overflow:hidden;">
          <tr><td align="center" bgcolor="{EMAIL_SURFACE_SOFT}" style="padding:22px 24px;background:{EMAIL_SURFACE_SOFT};border-bottom:4px solid {EMAIL_GREEN};">
            <img src="cid:{EMAIL_LOGO_CID}" width="104" alt="HABLAR" style="display:block;width:104px;max-width:100%;height:auto;border:0;">
          </td></tr>
          <tr><td height="4" bgcolor="{EMAIL_BLUE}" style="height:4px;background:{EMAIL_BLUE};font-size:0;line-height:4px;">&nbsp;</td></tr>
          <tr><td style="padding:24px 32px 8px;color:{EMAIL_TEXT};">
            <h1 style="margin:0 0 18px;font-size:25px;line-height:1.3;color:{EMAIL_TEXT};">You’re on the list</h1>
            <p style="margin:0;font-size:16px;line-height:1.7;">{CONFIRMATION_COPY}</p>
            <p style="margin:26px 0 0;font-size:15px;line-height:1.6;font-weight:bold;color:{EMAIL_GREEN};">{SIGN_OFF}</p>
          </td></tr>
          <tr><td bgcolor="{EMAIL_PAGE_BG}" style="padding:18px 32px 28px;background:{EMAIL_PAGE_BG};color:{EMAIL_MUTED};font-size:12px;line-height:1.6;">You received this message because an email address was used to sign up for HABLAR updates.</td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>
""",
    ),
    ("admin_signup_notice", "email"): Template(
        subject="New HABLAR waitlist signup",
        text="A new HABLAR waitlist signup was saved.\n\nSubmission time: {{submission_time}}\n",
        html=f"""\
<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:0;background:{EMAIL_PAGE_BG};color:{EMAIL_TEXT};font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="{EMAIL_PAGE_BG}" style="background:{EMAIL_PAGE_BG};padding:24px 14px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:{EMAIL_SURFACE};border:1px solid {EMAIL_BORDER};border-radius:18px;overflow:hidden;">
          <tr><td align="center" bgcolor="{EMAIL_SURFACE_SOFT}" style="padding:22px 24px;background:{EMAIL_SURFACE_SOFT};border-bottom:4px solid {EMAIL_GREEN};">
            <img src="cid:{EMAIL_LOGO_CID}" width="104" alt="HABLAR" style="display:block;width:104px;max-width:100%;height:auto;border:0;">
          </td></tr>
          <tr><td height="4" bgcolor="{EMAIL_BLUE}" style="height:4px;background:{EMAIL_BLUE};font-size:0;line-height:4px;">&nbsp;</td></tr>
          <tr><td style="padding:24px 28px 28px;color:{EMAIL_TEXT};">
            <h1 style="margin:0 0 12px;font-size:23px;line-height:1.3;color:{EMAIL_TEXT};">New waitlist signup</h1>
            <p style="margin:0 0 18px;line-height:1.6;">A new landing-page signup was saved.</p>
            <p style="margin:0;padding:14px 16px;background:{EMAIL_PAGE_BG};border-left:4px solid {EMAIL_BLUE};line-height:1.6;"><strong>Submission time:</strong><br>{{{{submission_time}}}}</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>
""",
    ),
    # Sent as plain text only, without applicant details.
    ("agent_registration", "email"): Template(
        subject=AGENT_REGISTRATION_SUBJECT,
        text=f"{AGENT_REGISTRATION_COPY}\n\n{SIGN_OFF}",
    ),
    ("waitlist_confirmation", "sms"): Template(
        text="HABLAR: thank you for signing up for our launch update. We will send it when HABLAR is ready.",
    ),
    ("admin_signup_notice", "sms"): Template(
        text="HABLAR: a new waitlist signup was saved at {{submission_time}}.",
    ),
    ("agent_registration", "sms"): Template(
        text="HABLAR: a new agent has registered and is Inactive until reviewed.",
    ),
}


def check_template(event: str, channel: str, template: Template) -> str | None:
    """Why this template cannot be used, or None. Never includes the message itself."""
    if not template.text.strip():
        return "Enter the plain text message."
    if channel == "email":
        if not template.subject.strip():
            return "Enter a subject."
        if any(ord(c) < 32 or c in "\x7f\x85\u2028\u2029" for c in template.subject):
            return "The subject must be a single line."
    elif template.subject or template.html:
        return "An SMS has no subject or HTML."
    allowed = EVENTS[event]["placeholders"]
    for part in (template.subject, template.html, template.text):
        unknown = next((n for n in _PLACEHOLDER.findall(part) if n not in allowed), None)
        if unknown is not None:
            names = ", ".join(f"{{{{{name}}}}}" for name in allowed)
            return f"{{{{{unknown[:40]}}}}} is not available here. Use only: {names}."
        if "{{" in _PLACEHOLDER.sub("", part):
            return "A placeholder is not closed properly. Write it like {{name}}."
    return None


def render_template(template: Template, values: dict[str, str]) -> Template:
    """Fill the placeholders once; values are escaped wherever they enter HTML."""
    def fill(content, escape=str):
        return _PLACEHOLDER.sub(lambda match: escape(values[match.group(1)]), content)

    return Template(
        subject=fill(template.subject), text=fill(template.text),
        html=fill(template.html, html.escape),
    )


def templated_message(recipient: str, template: Template, values: dict[str, str]) -> EmailMessage:
    rendered = render_template(template, values)
    message = EmailMessage()
    message["Subject"] = rendered.subject
    message["To"] = recipient
    message.set_content(rendered.text)
    if f"cid:{EMAIL_LOGO_CID}" in rendered.html:
        _add_branded_html(message, rendered.html)
    elif rendered.html.strip():
        message.add_alternative(rendered.html, subtype="html")
    return message


def event_message(
    event: str, recipient: str, template: Template | None, values: dict[str, str]
) -> EmailMessage:
    """The saved template's message, or today's wording if it cannot be built."""
    default = DEFAULT_TEMPLATES[event, "email"]
    if template is not None:
        try:
            return templated_message(recipient, template, values)
        except Exception:
            # Never log exception text: it can include the message or an address.
            logger.error("The saved %s template could not be used; sending the default.", event)
    return templated_message(recipient, default, values)


def _when(value: datetime | None, display: DisplaySettings) -> str:
    value = value or datetime.now(timezone.utc)
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return display.format(value)


def confirmation_message(
    recipient: str,
    *,
    template: Template | None = None,
    submitted_at: datetime | None = None,
    display: DisplaySettings = DisplaySettings(),
) -> EmailMessage:
    return event_message(
        "waitlist_confirmation", recipient, template,
        {"signup_time": _when(submitted_at, display)},
    )


def launch_update_message(recipient: str) -> EmailMessage:
    message = EmailMessage()
    message["Subject"] = LAUNCH_UPDATE_SUBJECT
    message["To"] = recipient
    message.set_content(f"{LAUNCH_UPDATE_COPY}\n\n{SIGN_OFF}")
    _add_branded_html(
        message,
        f"""\
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>{html.escape(LAUNCH_UPDATE_SUBJECT)}</title>
  </head>
  <body style="margin:0;padding:0;background:{EMAIL_PAGE_BG};color:{EMAIL_TEXT};font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="{EMAIL_PAGE_BG}" style="background:{EMAIL_PAGE_BG};padding:32px 14px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:{EMAIL_SURFACE};border:1px solid {EMAIL_BORDER};border-radius:18px;overflow:hidden;">
          <tr><td align="center" bgcolor="{EMAIL_SURFACE_SOFT}" style="padding:22px 24px;background:{EMAIL_SURFACE_SOFT};border-bottom:4px solid {EMAIL_GREEN};">
            <img src="cid:{EMAIL_LOGO_CID}" width="104" alt="HABLAR" style="display:block;width:104px;max-width:100%;height:auto;border:0;">
          </td></tr>
          <tr><td height="4" bgcolor="{EMAIL_BLUE}" style="height:4px;background:{EMAIL_BLUE};font-size:0;line-height:4px;">&nbsp;</td></tr>
          <tr><td style="padding:24px 32px 28px;color:{EMAIL_TEXT};">
            <h1 style="margin:0 0 18px;font-size:25px;line-height:1.3;color:{EMAIL_TEXT};">A HABLAR update</h1>
            <p style="margin:0;font-size:16px;line-height:1.7;">{html.escape(LAUNCH_UPDATE_COPY)}</p>
            <p style="margin:26px 0 0;font-size:15px;line-height:1.6;font-weight:bold;color:{EMAIL_GREEN};">{html.escape(SIGN_OFF)}</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>
""",
    )
    return message


def admin_notification_message(
    recipient: str,
    *,
    submitted_at: datetime,
    display: DisplaySettings = DisplaySettings(),
    template: Template | None = None,
) -> EmailMessage:
    return event_message(
        "admin_signup_notice", recipient, template,
        {"submission_time": _when(submitted_at, display)},
    )


def agent_registration_message(
    recipient: str,
    *,
    template: Template | None = None,
    registered_at: datetime | None = None,
    display: DisplaySettings = DisplaySettings(),
) -> EmailMessage:
    """Tell the superadmin to review a self-registration, without applicant details."""
    return event_message(
        "agent_registration", recipient, template,
        {"registration_time": _when(registered_at, display)},
    )


def _send_smtp(settings: EmailSettings, message: EmailMessage) -> None:
    message["From"] = formataddr(("HABLAR", settings.sender))
    context = ssl.create_default_context()
    if settings.port == 465:
        with smtplib.SMTP_SSL(
            settings.host, settings.port, timeout=10, context=context
        ) as server:
            server.login(settings.username, settings.password)
            refused = server.send_message(message)
            if refused:
                raise smtplib.SMTPRecipientsRefused(refused)
        return

    with smtplib.SMTP(settings.host, settings.port, timeout=10) as server:
        server.ehlo()
        server.starttls(context=context)
        server.ehlo()
        server.login(settings.username, settings.password)
        refused = server.send_message(message)
        if refused:
            raise smtplib.SMTPRecipientsRefused(refused)


async def send_email(settings: EmailSettings, message: EmailMessage) -> None:
    await asyncio.to_thread(_send_smtp, settings, message)
