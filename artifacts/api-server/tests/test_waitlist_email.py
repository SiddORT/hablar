from __future__ import annotations

import asyncio
import os
import sys
import smtplib
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

import fastapi_app
from email_delivery import (
    CONFIRMATION_COPY,
    CONFIRMATION_SUBJECT,
    EMAIL_BLUE,
    EMAIL_GREEN,
    EMAIL_LOGO_CID,
    EMAIL_PAGE_BG,
    SIGN_OFF,
    admin_notification_message,
    confirmation_message,
    email_configuration,
    launch_update_message,
    _send_smtp,
)


class FakeConnection:
    def __init__(self, inserted_signup):
        self.inserted_signup = inserted_signup
        self.query = None
        self.args = None
        self.email_logs = {}
        self.next_email_log_id = 1

    def transaction(self):
        return FakeTransaction()

    async def fetchrow(self, query, *args):
        if any(table in query for table in
               ("system_settings", "smtp_settings", "message_templates")):
            return None  # nothing saved: defaults and environment secrets apply
        self.query = query
        self.args = args
        return self.inserted_signup

    async def fetchval(self, query, *args):
        self.assert_email_log_query(query, "INSERT INTO waitlist_email_logs")
        signup_id, email_type, status, reason_code = args
        log_id = f"email-log-{self.next_email_log_id}"
        self.next_email_log_id += 1
        self.email_logs[log_id] = {
            "signup_id": signup_id,
            "email_type": email_type,
            "status": status,
            "reason_code": reason_code,
            "attempted_at": status == "pending",
            "completed_at": status == "skipped",
        }
        return log_id

    async def execute(self, query, *args):
        self.assert_email_log_query(query, "UPDATE waitlist_email_logs")
        log_id, status, reason_code = args
        self.email_logs[log_id].update(
            status=status,
            reason_code=reason_code,
            attempted_at=(
                True
                if status == "pending"
                else self.email_logs[log_id]["attempted_at"]
            ),
            completed_at=(
                True
                if status
                in {"accepted_by_smtp", "failed", "uncertain", "skipped"}
                else self.email_logs[log_id]["completed_at"]
            ),
        )
        return "UPDATE 1"

    def assert_email_log_query(self, query, expected):
        if expected not in query:
            raise AssertionError(f"Expected query to contain {expected!r}")


class FakeTransaction:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return None


class FakeAcquire:
    def __init__(self, connection):
        self.connection = connection

    async def __aenter__(self):
        return self.connection

    async def __aexit__(self, *_exc):
        return None


class FakePool:
    def __init__(self, inserted_signup):
        self.connection = FakeConnection(inserted_signup)

    def acquire(self):
        return FakeAcquire(self.connection)


class WaitlistEmailTests(unittest.IsolatedAsyncioTestCase):
    ACKNOWLEDGMENT = (
        "Thanks for signing up — we’ve recorded your contact for a HABLAR "
        "launch update."
    )

    def setUp(self):
        self.env = patch.dict(
            os.environ,
            {
                "SESSION_SECRET": "test-only-session-secret-not-for-real-data-12345",
                "SMTP_HOST": "smtp.example.com",
                "SMTP_PORT": "587",
                "SMTP_USERNAME": "smtp-test-user",
                "SMTP_PASSWORD": "smtp-test-password",
                "SMTP_FROM_EMAIL": "hello@example.com",
                "ADMIN_NOTIFICATION_EMAIL": "admin@example.com",
            },
            clear=True,
        )
        self.env.start()
        self.addCleanup(self.env.stop)
        self.submitted_at = datetime(2026, 10, 28, 12, 34, 56, tzinfo=timezone.utc)
        self.app_state_before = getattr(fastapi_app.app.state, "db_pool", None)
        self.addCleanup(self._restore_pool)

    def _restore_pool(self):
        if self.app_state_before is None:
            fastapi_app.app.state._state.pop("db_pool", None)
        else:
            fastapi_app.app.state.db_pool = self.app_state_before

    async def submit(self, *, email=None, phone=None, inserted=True, run_background=True):
        row = (
            {"id": "test-signup-id", "created_at": self.submitted_at}
            if inserted
            else None
        )
        pool = FakePool(row)
        fastapi_app.app.state.db_pool = pool
        request = SimpleNamespace(app=fastapi_app.app)
        payload = fastapi_app.WaitlistSignupInput(
            email=email,
            phone=phone,
            consent=True,
            termsAccepted=True,
        )
        # Call the original endpoint function so these unit tests do not need
        # an HTTP client or exercise rate limiting.
        background_tasks = fastapi_app.BackgroundTasks()
        response = await fastapi_app.create_waitlist_signup.__wrapped__(
            request, payload, background_tasks
        )
        if run_background:
            await background_tasks()
        return response, pool

    def assert_branded_email(self, message):
        html_part = message.get_body(preferencelist=("html",))
        self.assertIsNotNone(html_part)
        html_content = html_part.get_content()
        self.assertIn(f"cid:{EMAIL_LOGO_CID}", html_content)
        self.assertIn(EMAIL_PAGE_BG, html_content)
        self.assertIn(EMAIL_BLUE, html_content)
        self.assertIn(EMAIL_GREEN, html_content)
        logo_parts = [
            part for part in message.walk()
            if part.get_content_type() == "image/png"
        ]
        self.assertEqual(len(logo_parts), 1)
        self.assertEqual(logo_parts[0]["Content-ID"], f"<{EMAIL_LOGO_CID}>")

    def assert_no_contacts(self, message, *contacts):
        # Check headers and every decoded text part, not only the plain body.
        content = [f"{name}: {value}" for name, value in message.items()]
        content += [
            part.get_content()
            for part in message.walk()
            if part.get_content_maintype() == "text"
        ]
        self.assertEqual(
            {part.get_content_type() for part in message.walk()}
            & {"text/plain", "text/html"},
            {"text/plain", "text/html"},
        )
        for contact in contacts:
            self.assertNotIn(contact, "\n".join(content))
            self.assertNotIn(contact.encode(), message.as_bytes())

    async def test_signup_returns_with_persisted_logs_before_email_delivery(self):
        with patch.object(fastapi_app, "send_email", new_callable=AsyncMock) as send:
            response, pool = await self.submit(
                email="person@example.com", run_background=False
            )
        self.assertEqual(response.message, self.ACKNOWLEDGMENT)
        send.assert_not_awaited()
        self.assertEqual(len(pool.connection.email_logs), 2)
        self.assertTrue(all(
            log["status"] == "queued"
            for log in pool.connection.email_logs.values()
        ))

    async def test_new_email_signup_sends_confirmation_and_admin_notice(self):
        with patch.object(fastapi_app, "send_email", new_callable=AsyncMock) as send:
            response, pool = await self.submit(email="person@example.com")

        self.assertEqual(send.await_count, 2)
        confirmation, admin = [call.args[1] for call in send.await_args_list]
        self.assertEqual(confirmation["To"], "person@example.com")
        self.assertEqual(confirmation["Subject"], CONFIRMATION_SUBJECT)
        self.assertEqual(admin["To"], "admin@example.com")
        admin_text = admin.get_body(preferencelist=("plain",)).get_content()
        self.assertIn(
            "Submission time: 28 Oct 2026, 06:04 PM",
            admin_text,
        )
        self.assert_no_contacts(admin, "person@example.com")
        self.assertNotIn("consent", admin_text.lower())
        self.assertIn("RETURNING id, created_at", pool.connection.query)
        logs = list(pool.connection.email_logs.values())
        self.assertEqual(
            {record["email_type"] for record in logs},
            {"signup_confirmation", "admin_signup_notice"},
        )
        self.assertTrue(
            all(record["status"] == "accepted_by_smtp" for record in logs)
        )
        self.assertNotIn("person@example.com", repr(logs))
        self.assertEqual(response.message, self.ACKNOWLEDGMENT)

    async def test_phone_only_signup_sends_admin_notice_without_confirmation(self):
        with patch.object(fastapi_app, "send_email", new_callable=AsyncMock) as send:
            _, pool = await self.submit(phone="+14155550123")

        send.assert_awaited_once()
        admin = send.await_args.args[1]
        self.assertEqual(admin["To"], "admin@example.com")
        admin_text = admin.get_body(preferencelist=("plain",)).get_content()
        self.assertIn("Submission time: 28 Oct 2026, 06:04 PM", admin_text)
        self.assert_no_contacts(admin, "+14155550123", "4155550123")
        logs = {
            record["email_type"]: record
            for record in pool.connection.email_logs.values()
        }
        self.assertEqual(logs["signup_confirmation"]["status"], "skipped")
        self.assertEqual(
            logs["signup_confirmation"]["reason_code"], "no_email_address"
        )
        self.assertEqual(logs["admin_signup_notice"]["status"], "accepted_by_smtp")

    async def test_admin_notice_omits_both_contacts_when_both_are_supplied(self):
        with patch.object(fastapi_app, "send_email", new_callable=AsyncMock) as send:
            await self.submit(email="person@example.com", phone="+14155550123")

        self.assertEqual(send.await_count, 2)
        admin = send.await_args_list[1].args[1]
        self.assertEqual(admin["To"], "admin@example.com")
        for preference in ("plain", "html"):
            body = admin.get_body(preferencelist=(preference,)).get_content()
            self.assertIn("28 Oct 2026, 06:04 PM", body)
        self.assert_no_contacts(
            admin, "person@example.com", "+14155550123", "4155550123"
        )

    async def test_duplicate_signup_sends_no_messages_and_shows_registered_message(self):
        with patch.object(fastapi_app, "send_email", new_callable=AsyncMock) as send:
            new_response, new_pool = await self.submit(email="person@example.com")
            duplicate_response, duplicate_pool = await self.submit(
                email="person@example.com", inserted=False
            )

        self.assertEqual(send.await_count, 2)
        self.assertEqual(
            duplicate_response.message,
            "You’re already registered. No additional email will be sent.",
        )
        self.assertEqual(new_response.message, self.ACKNOWLEDGMENT)
        self.assertNotIn("sent successfully", new_response.message.lower())
        self.assertNotIn("every", new_response.message.lower())
        self.assertEqual(len(new_pool.connection.email_logs), 2)
        self.assertEqual(len(duplicate_pool.connection.email_logs), 0)

    async def test_duplicate_phone_signup_shows_registered_message_without_sending(self):
        with patch.object(fastapi_app, "send_email", new_callable=AsyncMock) as send:
            response, pool = await self.submit(phone="+919876543210", inserted=False)

        self.assertEqual(
            response.message,
            "You’re already registered. No additional email will be sent.",
        )
        send.assert_not_awaited()
        self.assertEqual(len(pool.connection.email_logs), 0)

    async def test_smtp_failures_do_not_fail_signup_or_log_contact_details(self):
        contact = "private.person@example.com"
        with patch.object(
            fastapi_app,
            "send_email",
            new_callable=AsyncMock,
            side_effect=RuntimeError(f"SMTP failed for {contact}"),
        ) as send:
            with self.assertLogs("hablar.waitlist", level="WARNING") as logs:
                response, pool = await self.submit(email=contact)

        self.assertEqual(send.await_count, 2)
        self.assertEqual(response.message, self.ACKNOWLEDGMENT)
        self.assertNotIn(contact, response.message)
        self.assertNotIn(contact, "\n".join(logs.output))
        self.assertTrue(
            all(
                record["status"] == "uncertain"
                for record in pool.connection.email_logs.values()
            )
        )
        self.assertNotIn(contact, repr(pool.connection.email_logs))

    async def test_smtp_rejection_is_recorded_as_failed(self):
        with patch.object(
            fastapi_app,
            "send_email",
            new_callable=AsyncMock,
            side_effect=smtplib.SMTPRecipientsRefused({}),
        ):
            _, pool = await self.submit(email="person@example.com")

        self.assertTrue(
            all(
                record["status"] == "failed"
                and record["reason_code"] == "smtp_rejected"
                for record in pool.connection.email_logs.values()
            )
        )

    async def test_cancelled_attempt_is_uncertain_and_later_email_stays_queued(self):
        with patch.object(
            fastapi_app,
            "send_email",
            new_callable=AsyncMock,
            side_effect=asyncio.CancelledError(),
        ):
            with self.assertRaises(asyncio.CancelledError):
                await self.submit(email="person@example.com")

        pool = fastapi_app.app.state.db_pool
        logs = {
            record["email_type"]: record
            for record in pool.connection.email_logs.values()
        }
        self.assertEqual(logs["signup_confirmation"]["status"], "uncertain")
        self.assertEqual(logs["admin_signup_notice"]["status"], "queued")

    async def test_email_templates_have_html_and_readable_text(self):
        confirmation = confirmation_message("person@example.com")
        text = confirmation.get_body(preferencelist=("plain",)).get_content()
        html = confirmation.get_body(preferencelist=("html",)).get_content()
        self.assertEqual(confirmation["Subject"], CONFIRMATION_SUBJECT)
        self.assertIn(CONFIRMATION_COPY, text)
        self.assertIn(SIGN_OFF, text)
        self.assertIn(CONFIRMATION_COPY, html)
        self.assertIn(SIGN_OFF, html)
        self.assertIn("name=\"viewport\"", html)

        admin = admin_notification_message(
            "admin@example.com",
            submitted_at=self.submitted_at,
        )
        admin_text = admin.get_body(preferencelist=("plain",)).get_content()
        self.assertIn("Submission time:", admin_text)
        launch_update = launch_update_message("person@example.com")

        for branded_email in (confirmation, launch_update, admin):
            self.assert_branded_email(branded_email)

    async def test_smtp_recipient_refusal_is_not_treated_as_a_success(self):
        settings, missing = email_configuration()
        self.assertFalse(missing)
        self.assertIsNotNone(settings)
        server = MagicMock()
        server.__enter__.return_value = server
        server.send_message.return_value = {
            "person@example.com": (550, b"Mailbox unavailable")
        }

        with patch("email_delivery.smtplib.SMTP", return_value=server):
            with self.assertRaises(smtplib.SMTPRecipientsRefused):
                _send_smtp(settings, confirmation_message("person@example.com"))

        self.assertEqual(
            server.send_message.call_args.args[0]["From"],
            "HABLAR <hello@example.com>",
        )

    async def test_missing_smtp_settings_are_reported_without_blocking_signup(self):
        os.environ.pop("SMTP_PASSWORD")
        config, missing = email_configuration()
        self.assertIsNone(config)
        self.assertIn("SMTP_PASSWORD", missing)

        with patch.object(fastapi_app, "send_email", new_callable=AsyncMock) as send:
            with self.assertLogs("hablar.waitlist", level="WARNING") as logs:
                response, _ = await self.submit(email="person@example.com")

        send.assert_not_awaited()
        self.assertEqual(response.message, self.ACKNOWLEDGMENT)
        self.assertNotIn("person@example.com", "\n".join(logs.output))


if __name__ == "__main__":
    unittest.main()
