"""Email and SMS templates in an isolated PostgreSQL schema. No email is sent."""
import json
import os
import smtplib
import unittest
from datetime import datetime, timezone
from unittest.mock import AsyncMock, patch

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import agents
import email_delivery
import fastapi_app
import message_templates
import test_communication_settings as settings_tests
from email_delivery import DEFAULT_TEMPLATES, EVENTS, Template, check_template, render_template

call = settings_tests.call
BASE = "/api/auth/templates"
CONFIRMATION = f"{BASE}/waitlist_confirmation/email"
EDIT = {"subject": "Welcome at {{signup_time}}", "text": "Saved {{ signup_time }}",
        "html": "<p>Private wording {{signup_time}}</p>"}
SIGNUP = {"email": "person@example.com", "consent": True, "termsAccepted": True}
AGENT = {"name": "Asha", "dateOfBirth": "1990-05-20", "pincode": "560001",
         "addressLine1": "1 Main Road", "email": "asha@example.com", "mobileCountry": "in",
         "mobile": "+919876543210", "about": "I like listening.", "consent": True}


class RenderingTests(unittest.TestCase):
    def test_every_event_has_valid_defaults_on_both_channels(self):
        for event in EVENTS:
            for channel in email_delivery.event_channels(event):
                self.assertIsNone(check_template(event, channel, DEFAULT_TEMPLATES[event, channel]))

    def test_values_are_escaped_in_html_only_and_filled_once(self):
        value = "<script>\"x\" & {{signup_time}}</script>"
        out = render_template(Template(subject="{{signup_time}}", text="{{signup_time}}",
                                       html="<a title='{{signup_time}}'>"), {"signup_time": value})
        self.assertEqual((out.subject, out.text), (value, value))
        self.assertNotIn("<script>", out.html)
        self.assertIn("&lt;script&gt;&quot;x&quot; &amp;", out.html)

    def test_unapproved_placeholders_and_line_breaks_are_refused(self):
        good = {"subject": "Hi", "text": "Body", "html": ""}
        for change in ({"text": "{{submission_time}}"}, {"html": "{{email}}"}, {"subject": "{{}}"},
                       {"text": "{{signup_time"}, {"text": " "}, {"subject": " "},
                       {"subject": "a\nBcc: x@example.com"}, {"subject": "a\r"},
                       {"subject": "a\u2028b"}):
            self.assertIsNotNone(check_template("waitlist_confirmation", "email",
                                                Template(**{**good, **change})), change)


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class TemplateApiTests(unittest.IsolatedAsyncioTestCase):
    # The same disposable schema, signed-in superadmin and fake SMTP environment.
    sign_in = settings_tests.CommunicationSettingsTests.sign_in
    events = settings_tests.CommunicationSettingsTests.events
    asyncTearDown = settings_tests.CommunicationSettingsTests.asyncTearDown

    async def asyncSetUp(self):
        await settings_tests.CommunicationSettingsTests.asyncSetUp(self)
        message_templates._test_limiter.storage.reset()

    async def statuses(self):
        rows = await self.pool.fetch("SELECT email_type,status,reason_code FROM waitlist_email_logs")
        return {r["email_type"]: (r["status"], r["reason_code"]) for r in rows}

    async def register_agent(self):
        place = {"city": "Bengaluru", "state": "Karnataka", "country": "India"}
        with patch.object(agents, "lookup_pincode", AsyncMock(return_value=place)), \
                patch.object(agents, "send_email", AsyncMock()) as send, \
                patch.object(agents.limiter, "enabled", False):
            self.assertEqual((await call(
                "POST", "/api/agents/register", await settings_tests.verified(self.pool, AGENT)))[0], 201)
        return send

    async def test_access_control(self):
        operations = (("GET", BASE, None), ("GET", CONFIRMATION, None), ("PUT", CONFIRMATION, EDIT),
                      ("POST", CONFIRMATION + "/restore", None),
                      ("PUT", CONFIRMATION + "/active", {"active": False}),
                      ("POST", CONFIRMATION + "/preview", EDIT),
                      ("POST", CONFIRMATION + "/test", {**EDIT, "recipient": "a@example.com"}))
        with patch.object(message_templates, "send_email", AsyncMock()) as send:
            for method, path, body in operations:
                self.assertEqual((await call(method, path, body, token=None))[0], 401, path)
                self.assertEqual((await call(method, path, body, token="wrong"))[0], 401, path)
                if method != "GET":
                    self.assertEqual((await call(method, path, body, intent=False))[0], 403, path)
                    self.assertEqual((await call(method, path, body, origin="https://x.example"))[0], 403)
        send.assert_not_awaited()
        self.assertEqual(await self.events(), [])
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM message_templates"), 0)

    async def test_list_save_preview_restore_and_audit(self):
        status, listed = await call("GET", BASE)
        self.assertEqual((status, len(listed["items"])), (200, 12))
        self.assertTrue(all(i["active"] and not i["customized"] for i in listed["items"]))
        self.assertEqual({i["audience"] for i in listed["items"]}, {"Admin", "Agents", "Callers", None})
        self.assertEqual((await call("GET", f"{BASE}/nothing/email"))[0], 404)

        status, preview = await call("POST", CONFIRMATION + "/preview", EDIT)
        self.assertEqual(status, 200)
        self.assertNotIn("{{", json.dumps(preview))
        self.assertEqual(preview["characters"], len(preview["text"]))
        self.assertEqual((await call("GET", CONFIRMATION))[1]["customized"], False)

        status, saved = await call("PUT", CONFIRMATION, EDIT)
        self.assertEqual((status, saved["customized"], saved["html"]), (200, True, EDIT["html"]))
        await call("PUT", CONFIRMATION + "/active", {"active": False})
        status, restored = await call("POST", CONFIRMATION + "/restore")
        self.assertEqual((status, restored["customized"], restored["active"]), (200, False, False))
        self.assertEqual(restored["text"], DEFAULT_TEMPLATES["waitlist_confirmation", "email"].text)
        await call("PUT", CONFIRMATION + "/active", {"active": True})

        status, logo = await call("POST", CONFIRMATION + "/preview",
                                  {k: restored[k] for k in ("subject", "html", "text")})
        self.assertIn("data:image/png;base64,", logo["html"])

        sms = f"{BASE}/agent_registration/sms"
        self.assertEqual((await call("PUT", sms, {"text": "Hello"}))[0], 200)
        self.assertEqual((await call("POST", sms + "/preview", {"text": "Hello"}))[1]["characters"], 5)
        for bad in ({"text": "x" * 1001}, {"text": "Hi", "subject": "No"}, {"text": "{{name}}"}):
            self.assertEqual((await call("PUT", sms, bad))[0], 422, bad)

        events = await self.events()
        self.assertEqual(sorted(e["event"] for e in events), sorted(
            [f"template_{action}.waitlist_confirmation.email"
             for action in ("updated", "deactivated", "restored", "activated")]
            + ["template_updated.agent_registration.sms"]))
        self.assertNotIn("Private wording", json.dumps(events))

    async def test_large_templates_are_accepted_and_invalid_ones_do_not_echo(self):
        big = {**EDIT, "html": "<p>" + "é" * 40_000 + "</p>"}
        self.assertEqual((await call("PUT", CONFIRMATION, big))[0], 200)
        for change in ({"html": "x" * 50_001}, {"subject": "a\nb"}, {"text": "{{nope}}"},
                       {"text": "a\u0000"}, {"extra": "Private"}):
            status, body = await call("PUT", CONFIRMATION, {**EDIT, **change})
            self.assertEqual((status, list(body)), (422, ["detail"]), change)
            self.assertNotIn("Private", body["detail"])

    async def test_audit_failure_changes_and_sends_nothing(self):
        with patch.object(message_templates, "audit", AsyncMock(side_effect=OSError)), \
                patch.object(message_templates, "send_email", AsyncMock()) as send:
            self.assertEqual((await call("PUT", CONFIRMATION, EDIT))[0], 500)
            self.assertEqual((await call("PUT", CONFIRMATION + "/active", {"active": False}))[0], 500)
            self.assertEqual((await call("POST", CONFIRMATION + "/restore"))[0], 500)
            self.assertEqual((await call("POST", CONFIRMATION + "/test",
                                         {**EDIT, "recipient": "a@example.com"}))[0], 500)
        send.assert_not_awaited()
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM message_templates"), 0)

    async def test_test_send_uses_saved_settings_reports_failure_and_is_limited(self):
        await call("POST", "/api/auth/settings/email", settings_tests.EMAIL)
        path, body = CONFIRMATION + "/test", {**EDIT, "recipient": "tester@example.com"}
        self.assertEqual((await call("POST", path, {**body, "recipient": "a@b.co\nx"}))[0], 422)
        with patch.object(message_templates, "send_email", AsyncMock()) as send:
            status, result = await call("POST", path, body)
        self.assertEqual((status, result["sent"]), (200, True))
        config, message = send.await_args.args
        self.assertEqual((config.host, message["To"]),
                         (settings_tests.EMAIL["host"], "tester@example.com"))
        self.assertNotIn("{{", message["Subject"])
        for error in (OSError("tester@example.com"), smtplib.SMTPAuthenticationError(535, b"no"),
                      smtplib.SMTPRecipientsRefused({})):
            with patch.object(message_templates, "send_email", AsyncMock(side_effect=error)), \
                    self.assertLogs("hablar.templates", level="WARNING") as logs:
                status, result = await call("POST", path, body)
            self.assertEqual((status, result["sent"]), (200, False))
            self.assertNotIn("tester@", json.dumps(result) + "".join(logs.output))
        with patch.object(message_templates, "send_email", AsyncMock()) as send:
            self.assertEqual((await call("POST", path, body))[0], 200)
            self.assertEqual((await call("POST", path, body))[0], 429)
        self.assertEqual(send.await_count, 1)
        events = json.dumps(await self.events())
        self.assertEqual(events.count("template_test_requested"), 5)
        for private in ("tester@", "Private wording"):
            self.assertNotIn(private, events)

    async def test_saved_wording_and_toggles_apply_to_delivery(self):
        await call("PUT", CONFIRMATION, EDIT)
        with patch.object(fastapi_app, "send_email", AsyncMock()) as send:
            await call("POST", "/api/waitlist", SIGNUP)
        message = send.await_args_list[0].args[1]
        self.assertTrue(message["Subject"].startswith("Welcome at "))
        self.assertNotIn("{{", message.as_string())

        for event in EVENTS:
            await call("PUT", f"{BASE}/{event}/email/active", {"active": False})
        with patch.object(fastapi_app, "send_email", AsyncMock()) as send:
            status, _ = await call("POST", "/api/waitlist", {**SIGNUP, "email": "two@example.com"})
        self.assertEqual(status, 201)
        send.assert_not_awaited()
        rows = await self.pool.fetch(
            "SELECT reason_code FROM waitlist_email_logs WHERE status='skipped'")
        self.assertEqual([r["reason_code"] for r in rows], ["template_inactive"] * 2)
        (await self.register_agent()).assert_not_awaited()
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM agents"), 1)

    async def test_broken_or_unreadable_templates_never_lose_records(self):
        await self.pool.execute(
            "INSERT INTO message_templates (event,channel,subject,body) VALUES "
            "('waitlist_confirmation','email',E'a\\nb','{{nope}}'),"
            "('agent_registration','email','','')")
        with patch.object(fastapi_app, "send_email", AsyncMock()) as send, \
                self.assertLogs("hablar.templates", level="ERROR"):
            self.assertEqual((await call("POST", "/api/waitlist", SIGNUP))[0], 201)
        self.assertEqual(send.await_args_list[0].args[1]["Subject"], email_delivery.CONFIRMATION_SUBJECT)
        with self.assertLogs("hablar.templates", level="ERROR"):
            send = await self.register_agent()
        self.assertEqual(send.await_args.args[1]["Subject"], email_delivery.AGENT_REGISTRATION_SUBJECT)

        await self.pool.execute("DROP TABLE message_templates")
        await self.pool.execute("DELETE FROM agents")
        with patch.object(fastapi_app, "send_email", AsyncMock()) as send, \
                self.assertLogs("hablar.templates", level="ERROR"):
            status, _ = await call("POST", "/api/waitlist", {**SIGNUP, "email": "three@example.com"})
        self.assertEqual(status, 201)
        send.assert_not_awaited()
        self.assertEqual(await self.pool.fetchval(
            "SELECT count(*) FROM waitlist_email_logs WHERE reason_code='template_unavailable'"), 2)
        with self.assertLogs("hablar.templates", level="ERROR"):
            (await self.register_agent()).assert_not_awaited()
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM agents"), 1)


if __name__ == "__main__":
    unittest.main()
