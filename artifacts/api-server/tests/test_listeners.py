"""Listener registration and list in an isolated PostgreSQL schema. No email is sent."""
import os
import re
import smtplib
import unittest
import uuid
from datetime import timedelta
from unittest.mock import AsyncMock, patch

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import listeners
import message_templates
import test_communication_settings as settings_tests
from email_delivery import DEFAULT_TEMPLATES, Template, check_template

call = settings_tests.call
SEND, REGISTER, ADMIN = "/api/listeners/verification", "/api/listeners", "/api/auth/listeners"
TEMPLATE = "/api/auth/templates/listener_verification/email"


def born(years, days=0):
    today = listeners.today()
    day = today.replace(year=today.year - years, day=min(today.day, 28) if today.month == 2 else today.day)
    return (day + timedelta(days=days)).isoformat()


class TemplateRuleTests(unittest.TestCase):
    def test_code_placeholder_is_mandatory(self):
        default = DEFAULT_TEMPLATES["listener_verification", "email"]
        self.assertIsNone(check_template("listener_verification", "email", default))
        for change in ({"text": "No code", "html": ""},
                       {"text": default.text, "html": "<p>No code</p>"}):
            self.assertIsNotNone(check_template(
                "listener_verification", "email", Template(subject="Code", **change)))


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class ListenerTests(unittest.IsolatedAsyncioTestCase):
    sign_in = settings_tests.CommunicationSettingsTests.sign_in
    asyncTearDown = settings_tests.CommunicationSettingsTests.asyncTearDown

    async def asyncSetUp(self):
        await settings_tests.CommunicationSettingsTests.asyncSetUp(self)
        unlimited = patch.object(listeners.limiter, "enabled", False)
        unlimited.start()
        self.addCleanup(unlimited.stop)
        sending = patch.object(listeners, "send_email", AsyncMock())
        self.send = sending.start()
        self.addCleanup(sending.stop)
        self.hindi = await self.pool.fetchval("INSERT INTO languages(name) VALUES('Hindi') RETURNING id")

    def details(self, **changes):
        return {"firstName": " Asha ", "lastName": "Rao", "email": " Asha@Example.com ",
                "mobileCountry": "in", "mobile": "+919876543210", "gender": "Female",
                "dateOfBirth": "1990-05-20", "languageId": str(self.hindi), "consent": True, **changes}

    def sent_code(self):
        message = self.send.await_args.args[1]
        return re.search(r"\b\d{6}\b", message.get_body(("plain",)).get_content()).group()

    async def request_code(self, **changes):
        status, body = await call("POST", SEND, self.details(**changes), token=None)
        self.assertEqual(status, 202, body)
        return self.sent_code()

    async def register(self, code, **changes):
        status, body = await call("POST", REGISTER, self.details(code=code, **changes), token=None)
        return status, body.get("detail")

    async def later(self):
        """As if the resend wait had passed."""
        await self.pool.execute("UPDATE listener_verifications SET sent_at=NULL")

    async def count(self, table="listeners"):
        return await self.pool.fetchval(f"SELECT count(*) FROM {table}")

    async def test_only_a_verified_registration_is_saved_and_encrypted(self):
        code = await self.request_code()
        self.assertEqual(await self.count(), 0)
        pending = await self.pool.fetchrow("SELECT * FROM listener_verifications")
        self.assertNotIn(code.encode(), bytes(pending["code_digest"]))
        self.assertEqual(await self.register(code), (201, None))
        row = await self.pool.fetchrow("SELECT * FROM listeners")
        for value in ("Asha", "Rao", "asha@example.com", "+919876543210", "1990-05-20", "Hindi"):
            self.assertFalse(any(value.encode() in bytes(v) for v in row.values() if isinstance(v, bytes)))
        self.assertIsNotNone(row["consent_at"])
        self.assertTrue(row["privacy_notice_version"])
        # The code works once.
        self.assertEqual(await self.register(code), (422, listeners.EXPIRED_CODE))

    async def test_wrong_expired_and_locked_codes(self):
        code = await self.request_code()
        wrong = "000000" if code != "000000" else "111111"
        for _ in range(listeners.MAX_ATTEMPTS - 1):
            self.assertEqual(await self.register(wrong), (422, listeners.WRONG_CODE))
        self.assertEqual(await self.register(wrong), (422, listeners.LOCKED_CODE))
        self.assertEqual(await self.register(code), (422, listeners.LOCKED_CODE))
        await self.later()
        code = await self.request_code()
        await self.pool.execute("UPDATE listener_verifications SET expires_at=now()-interval '1 second'")
        self.assertEqual(await self.register(code), (422, listeners.EXPIRED_CODE))
        # A code belongs to the address it was sent to.
        await self.later()
        code = await self.request_code()
        self.assertEqual(await self.register(code, email="other@example.com"), (422, listeners.EXPIRED_CODE))

    async def test_resend_wait_and_hourly_limit(self):
        first = await self.request_code()
        status, body = await call("POST", SEND, self.details(), token=None)
        self.assertEqual(status, 429)
        self.assertIn("seconds", body["detail"])
        for _ in range(listeners.MAX_SENDS_PER_WINDOW - 1):
            await self.later()
            latest = await self.request_code()
        if first != latest:
            self.assertEqual(await self.register(first), (422, listeners.WRONG_CODE))
        await self.later()
        status, body = await call("POST", SEND, self.details(), token=None)
        self.assertEqual((status, body["detail"]), (429, listeners.TOO_MANY_CODES))

    async def test_age_consent_language_and_input(self):
        cases = (({"dateOfBirth": born(18, 1)}, listeners.UNDER_AGE),
                 ({"consent": False}, listeners.MISSING_CONSENT),
                 ({"languageId": str(uuid.uuid4())}, listeners.UNKNOWN_LANGUAGE))
        for change, message in cases:
            status, body = await call("POST", SEND, self.details(**change), token=None)
            self.assertEqual((status, body["detail"]), (422, message))
            self.assertEqual(await self.register("123456", **change), (422, message))
        for change in ({"email": ""}, {"gender": "Other"}, {"mobile": "98765"}, {"firstName": " "}):
            self.assertEqual((await call("POST", SEND, self.details(**change), token=None))[0], 422, change)
        self.send.assert_not_awaited()
        code = await self.request_code(dateOfBirth=born(18), mobile="")
        self.assertEqual((await self.register(code, dateOfBirth=born(18), mobile=""))[0], 201)

    async def test_languages_list_has_only_active_ones(self):
        await self.pool.execute("INSERT INTO languages(name,status) VALUES('Tamil','Inactive')")
        status, body = await call("GET", "/api/listeners/languages", token=None)
        self.assertEqual((status, [i["name"] for i in body["items"]]), (200, ["Hindi"]))

    async def test_duplicates_are_revealed_only_after_the_code(self):
        await self.register(await self.request_code())
        await self.later()
        # Asking for a code answers a registered address exactly like a new one.
        known = await call("POST", SEND, self.details(), token=None)
        code = self.sent_code()
        new = await call("POST", SEND, self.details(email="new@example.com"), token=None)
        self.assertEqual(known, new)
        other = self.sent_code()
        wrong = "000000" if code != "000000" else "111111"
        self.assertEqual(await self.register(wrong), (422, listeners.WRONG_CODE))
        self.assertEqual(await self.register(code), (409, listeners.DUPLICATE_EMAIL))
        self.assertEqual(await self.register(other, email="new@example.com"),
                         (409, listeners.DUPLICATE_MOBILE))
        self.assertEqual(await self.count(), 1)
        # The used code is gone, and a new one can be asked for without waiting.
        code = await self.request_code(email="new@example.com", mobile="")
        self.assertEqual((await self.register(code, email="new@example.com", mobile=""))[0], 201)

    async def test_nothing_is_claimed_when_email_cannot_be_sent(self):
        self.send.side_effect = smtplib.SMTPException("asha@example.com")
        status, body = await call("POST", SEND, self.details(), token=None)
        self.assertEqual((status, body["detail"]), (503, listeners.NOT_SENT))
        self.send.side_effect = None
        await self.request_code()  # No resend wait after a failure.
        await self.later()
        self.assertEqual((await call("PUT", TEMPLATE + "/active", {"active": False}))[0], 200)
        self.send.reset_mock()
        status, body = await call("POST", SEND, self.details(), token=None)
        self.assertEqual((status, body["detail"]), (503, listeners.CANNOT_SEND))
        self.send.assert_not_awaited()

    async def test_template_is_email_only_and_previews(self):
        self.assertEqual((await call("GET", "/api/auth/templates/listener_verification/sms"))[0], 404)
        status, template = await call("GET", TEMPLATE)
        content = {k: template[k] for k in ("subject", "html", "text")}
        status, preview = await call("POST", TEMPLATE + "/preview", content)
        self.assertEqual(status, 200)
        self.assertIn("123456", preview["text"])
        with patch.object(message_templates, "send_email", AsyncMock()) as send:
            status, result = await call("POST", TEMPLATE + "/test", {**content, "recipient": "a@example.com"})
        self.assertEqual((status, result["sent"]), (200, True))
        send.assert_awaited_once()

    async def test_admin_list(self):
        for token in (None, "wrong"):
            self.assertEqual((await call("GET", ADMIN, token=token))[0], 401)
        for index, name in enumerate(("Asha", "Bina", "Chitra")):
            change = {"firstName": name, "email": f"{name}@example.com".lower(),
                      "mobile": f"+91987654321{index}" if index else ""}
            code = await self.request_code(**change)
            self.assertEqual((await self.register(code, **change))[0], 201)
        status, page = await self.list("?pageSize=2")
        self.assertEqual((status, page["total"], page["totalPages"]), (200, 3, 2))
        self.assertEqual([i["firstName"] for i in page["items"]], ["Chitra", "Bina"])
        self.assertEqual((await self.list("?page=9&pageSize=2"))[1]["items"][0]["mobile"], None)
        for term, total in (("bina rao", 1), ("9876543212", 1), ("HINDI", 3), ("nobody", 0)):
            self.assertEqual((await self.list(f"?search={term}"))[1]["total"], total, term)
        # Renamed, deactivated and deleted languages keep the preference.
        await self.pool.execute("UPDATE languages SET name='Hindustani',status='Inactive'")
        self.assertEqual((await self.list(""))[1]["items"][0]["language"], "Hindustani")
        await self.pool.execute("DELETE FROM languages")
        self.assertEqual((await self.list(""))[1]["items"][0]["language"], "Hindi")

    async def list(self, query):
        return await call_query("GET", ADMIN, query)


async def call_query(method, path, query):
    """The shared helper takes no query string; add one to the request scope."""
    app = settings_tests.fastapi_app.app

    async def with_query(scope, receive, send):
        await app({**scope, "query_string": query.lstrip("?").replace(" ", "%20").encode()}, receive, send)

    with patch.object(settings_tests.fastapi_app, "app", with_query):
        return await call(method, path)
