"""Listener registration and list in an isolated PostgreSQL schema. No email is sent."""
import asyncio
import os
import re
import smtplib
import unittest
import uuid
from datetime import timedelta
from unittest.mock import AsyncMock, patch

import asyncpg

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import languages
import listeners
import message_templates
import test_communication_settings as settings_tests
from migrate import CONVERSIONS
from email_delivery import DEFAULT_TEMPLATES, Template, check_template

call = settings_tests.call
SEND, REGISTER, ADMIN = "/api/listeners/verification", "/api/listeners", "/api/auth/listeners"
TEMPLATE = "/api/auth/templates/listener_verification/email"
PASSWORD = "a long caller password"


class ListenerValidationTests(unittest.IsolatedAsyncioTestCase):
    async def test_invalid_email_is_specific_and_does_not_echo_contact_details(self):
        email = "private-marker@example..com"
        details = {
            "firstName": "PrivateFirstName", "lastName": "PrivateLastName", "email": email,
            "mobileCountry": "in", "mobile": "+919876543210", "gender": "Female",
            "dateOfBirth": "1990-05-20", "languageId": str(uuid.uuid4()), "consent": True,
        }
        requests = (
            (SEND, details),
            (REGISTER, {**details, "code": "123456", "password": PASSWORD}),
        )

        for path, body in requests:
            with self.subTest(path=path):
                status, response = await call("POST", path, body, token=None)
                self.assertEqual(status, 422)
                self.assertEqual(response, {"detail": listeners.INVALID_EMAIL})
                for private_value in (email, "PrivateFirstName", "PrivateLastName", "+919876543210"):
                    self.assertNotIn(private_value, str(response))

    async def test_invalid_birth_date_is_specific_and_does_not_echo_personal_details(self):
        details = {
            "firstName": "PrivateFirstName", "lastName": "PrivateLastName",
            "email": "private-marker@example.com", "mobileCountry": "in",
            "mobile": "+919876543210", "gender": "Female",
            "dateOfBirth": "1899-12-31", "languageId": str(uuid.uuid4()), "consent": True,
        }
        requests = (
            (SEND, details),
            (REGISTER, {**details, "code": "123456", "password": PASSWORD}),
        )

        for path, body in requests:
            with self.subTest(path=path):
                status, response = await call("POST", path, body, token=None)
                self.assertEqual(status, 422)
                self.assertEqual(response, {"detail": listeners.INVALID_BIRTH_DATE})
                for private_value in (
                    "PrivateFirstName", "PrivateLastName", "private-marker@example.com",
                    "+919876543210", "1899-12-31",
                ):
                    self.assertNotIn(private_value, str(response))

    async def test_invalid_mobile_is_specific_and_does_not_echo_contact_details(self):
        mobile = "+919876543210x"
        details = {
            "firstName": "PrivateFirstName", "lastName": "PrivateLastName",
            "email": "private-marker@example.com", "mobileCountry": "in", "mobile": mobile,
            "gender": "Female", "dateOfBirth": "1990-05-20",
            "languageId": str(uuid.uuid4()), "consent": True,
        }
        requests = (
            (SEND, details),
            (REGISTER, {**details, "code": "123456", "password": PASSWORD}),
        )

        for path, body in requests:
            with self.subTest(path=path):
                status, response = await call("POST", path, body, token=None)
                self.assertEqual(status, 422)
                self.assertEqual(response, {"detail": listeners.INVALID_MOBILE})
                for private_value in (
                    mobile, "private-marker@example.com", "PrivateFirstName", "PrivateLastName",
                ):
                    self.assertNotIn(private_value, str(response))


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
        status, body = await call("POST", REGISTER, self.details(code=code, password=PASSWORD, **changes), token=None)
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
        status, body, headers = await call(
            "POST", SEND, self.details(), token=None, include_headers=True)
        self.assertEqual((status, body["detail"]), (429, listeners.TOO_MANY_CODES))
        self.assertGreaterEqual(int(headers["retry-after"]), 3500)
        self.assertLessEqual(int(headers["retry-after"]), 3600)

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

    async def set_language_status(self, id, status):
        return await call("PATCH", f"/api/auth/languages/{id}/status", {"status": status})

    async def language_status(self):
        return await self.pool.fetchval("SELECT status FROM languages WHERE id=$1", self.hindi)

    async def test_a_chosen_language_cannot_be_deactivated(self):
        unused = await self.pool.fetchval("INSERT INTO languages(name) VALUES('Tamil') RETURNING id")
        # Asking for a code does not yet choose a language.
        code = await self.request_code()
        self.assertEqual((await self.set_language_status(self.hindi, "Inactive"))[0], 200)
        self.assertEqual((await self.set_language_status(self.hindi, "Active"))[0], 200)
        self.assertEqual(await self.register(code), (201, None))
        status, body = await self.set_language_status(self.hindi, "Inactive")
        self.assertEqual((status, body["detail"]), (409, languages.SELECTED))
        self.assertEqual(await self.language_status(), "Active")
        status, body = await call("PUT", f"/api/auth/languages/{self.hindi}", {"name": "Hindustani"})
        self.assertEqual((status, body["status"]), (200, "Active"))
        self.assertEqual((await self.set_language_status(self.hindi, "Active"))[0], 200)
        self.assertEqual((await self.set_language_status(unused, "Inactive"))[0], 200)

    async def test_deactivation_waits_for_a_registering_caller(self):
        code = await self.request_code()
        saving, release = asyncio.Event(), asyncio.Event()
        open_wallet = listeners.open_wallet

        async def paused(conn, listener_id):
            saving.set()
            await release.wait()
            return await open_wallet(conn, listener_id)

        with patch.object(listeners, "open_wallet", paused):
            registration = asyncio.create_task(self.register(code))
            await asyncio.wait_for(saving.wait(), 10)
            deactivation = asyncio.create_task(self.set_language_status(self.hindi, "Inactive"))
            done, _ = await asyncio.wait({deactivation}, timeout=1)
            release.set()
            self.assertFalse(done)
            self.assertEqual(await registration, (201, None))
        self.assertEqual((await deactivation)[0], 409)
        self.assertEqual(await self.language_status(), "Active")

    async def test_a_language_being_deactivated_cannot_be_newly_chosen(self):
        code = await self.request_code()
        async with self.pool.acquire() as conn, conn.transaction():
            await conn.execute("UPDATE languages SET status='Inactive' WHERE id=$1", self.hindi)
            registration = asyncio.create_task(self.register(code))
            done, _ = await asyncio.wait({registration}, timeout=1)
            self.assertFalse(done)
        self.assertEqual(await registration, (422, listeners.UNKNOWN_LANGUAGE))
        self.assertEqual(await self.count(), 0)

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

    async def test_admin_can_read_wallet_credit_history_and_legacy_empty_history(self):
        await self.set_credit(35)
        await self.register_person(0)
        caller_id = await self.pool.fetchval("SELECT id FROM listeners WHERE email_lookup_hash=$1",
                                             listeners.email_hash("caller0@example.com"))
        history_path = f"{ADMIN}/{caller_id}/wallet-credits"
        expected = await self.pool.fetchrow(
            "SELECT kind,coins,created_at FROM caller_wallet_credits WHERE listener_id=$1", caller_id)

        for token in (None, "wrong"):
            self.assertEqual((await call("GET", history_path, token=token))[0], 401)

        status, history = await call("GET", history_path)
        self.assertEqual(status, 200)
        self.assertEqual(history["items"], [{
            "kind": "signup", "coins": 35, "createdAt": expected["created_at"].isoformat(), "expiresAt": None
        }])

        legacy_id = await self.pool.fetchval(
            "INSERT INTO listeners(key_version,email_lookup_hash,consent_at,privacy_notice_version) "
            "VALUES(1,$1,now(),'v1') RETURNING id", listeners.email_hash("legacy@example.com"))
        status, empty = await call("GET", f"{ADMIN}/{legacy_id}/wallet-credits")
        self.assertEqual((status, empty), (200, {"items": []}))

        status, missing = await call("GET", f"{ADMIN}/{uuid.uuid4()}/wallet-credits")
        self.assertEqual((status, missing["detail"]), (404, "Caller not found."))

    async def set_credit(self, coins):
        status, _ = await call("PUT", "/api/auth/settings/signup-credit", {"coins": coins})
        self.assertEqual(status, 200)

    async def register_person(self, number):
        change = {"email": f"caller{number}@example.com", "mobile": f"+91987654320{number}"}
        code = await self.request_code(**change)
        status, response = await call("POST", REGISTER, self.details(code=code, password=PASSWORD, **change), token=None)
        self.assertEqual(status, 201)
        return response

    async def wallets(self):
        """Each wallet's balance and credit records, oldest caller first."""
        rows = await self.pool.fetch(
            "SELECT w.balance, COALESCE(array_agg(c.coins ORDER BY c.id) FILTER (WHERE c.id IS NOT NULL),'{}') "
            "AS credits, COALESCE(array_agg(c.kind ORDER BY c.id) FILTER (WHERE c.id IS NOT NULL),'{}') AS kinds "
            "FROM listeners l JOIN caller_wallets w ON w.listener_id=l.id "
            "LEFT JOIN caller_wallet_credits c ON c.listener_id=w.listener_id "
            "GROUP BY w.listener_id,l.created_at ORDER BY l.created_at")
        return [(row["balance"], row["credits"], row["kinds"]) for row in rows]

    async def test_registration_credits_the_current_signup_credit_once(self):
        responses = [await self.register_person(0)]  # Never set, so 0.
        await self.set_credit(50)
        responses.append(await self.register_person(1))
        await self.set_credit(0)
        responses.append(await self.register_person(2))
        await self.set_credit(75)
        responses.append(await self.register_person(3))
        self.assertEqual([response["signupCoins"] for response in responses], [0, 50, 0, 75])
        # Later changes leave earlier balances alone, and every balance matches its records.
        self.assertEqual(await self.wallets(),
                         [(coins, [coins], ["signup"]) for coins in (0, 50, 0, 75)])
        self.assertEqual(await self.count("caller_wallets"), await self.count())
        items = (await self.list(""))[1]["items"]
        self.assertEqual([i["walletBalance"] for i in items], [75, 0, 50, 0])
        self.assertEqual((await self.list("?search=caller1@"))[1]["items"][0]["walletBalance"], 50)

    async def test_failed_registrations_credit_nothing(self):
        await self.set_credit(50)
        code = await self.request_code()
        wrong = "000000" if code != "000000" else "111111"
        self.assertEqual(await self.register(wrong), (422, listeners.WRONG_CODE))
        await self.pool.execute("UPDATE listener_verifications SET expires_at=now()-interval '1 second'")
        self.assertEqual(await self.register(code), (422, listeners.EXPIRED_CODE))
        self.assertEqual((await self.count("caller_wallets"), await self.count("caller_wallet_credits")), (0, 0))
        await self.later()
        self.assertEqual(await self.register(await self.request_code()), (201, None))
        for change, message in (({}, listeners.DUPLICATE_EMAIL),
                                ({"email": "new@example.com"}, listeners.DUPLICATE_MOBILE)):
            await self.later()
            code = await self.request_code(**change)
            self.assertEqual(await self.register(code, **change), (409, message))
        self.assertEqual(await self.wallets(), [(50, [50], ["signup"])])
        self.assertEqual(await self.count("caller_wallets"), 1)

    async def test_no_caller_is_saved_without_its_wallet_and_credit(self):
        await self.set_credit(50)
        code = await self.request_code()
        load = patch.object(listeners, "load_signup_credit", AsyncMock(return_value=-1))
        with load, self.assertRaises(Exception):
            await self.register(code)
        for table in ("listeners", "caller_wallets", "caller_wallet_credits"):
            self.assertEqual(await self.count(table), 0, table)
        # The whole registration was undone, so the same code still works.
        self.assertEqual(await self.register(code), (201, None))

    async def test_wallet_rules_are_enforced_by_the_database(self):
        await self.set_credit(5)
        await self.register_person(0)
        for statement, error in (
                ("UPDATE caller_wallets SET balance=-1", asyncpg.CheckViolationError),
                ("INSERT INTO caller_wallets(listener_id) SELECT id FROM listeners", asyncpg.UniqueViolationError),
                ("INSERT INTO caller_wallet_credits(listener_id,kind,coins) SELECT id,'signup',5 FROM listeners",
                 asyncpg.UniqueViolationError),
                ("UPDATE caller_wallet_credits SET coins=6", asyncpg.RaiseError),
                ("DELETE FROM caller_wallet_credits", asyncpg.RaiseError),
                ("TRUNCATE caller_wallet_credits CASCADE", asyncpg.RaiseError)):
            with self.subTest(statement), self.assertRaises(error):
                await self.pool.execute(statement)
        self.assertEqual(await self.wallets(), [(5, [5], ["signup"])])

    async def test_earlier_callers_get_an_empty_wallet(self):
        migration = "0023_caller_wallets.sql"
        schema = self.schema + "_upgrade"
        await self.admin.execute(f'CREATE SCHEMA "{schema}"')
        try:
            async with self.pool.acquire() as conn:
                await conn.execute(f'SET search_path TO "{schema}"')
                for path in sorted(settings_tests.MIGRATIONS.glob("*.sql")):
                    if path.name == migration:
                        break
                    await conn.execute(path.read_text())
                    if path.name in CONVERSIONS:
                        await CONVERSIONS[path.name](conn)
                await conn.execute("INSERT INTO signup_credit(id,coins) VALUES(1,50)")
                await conn.execute(
                    "INSERT INTO listeners(key_version,email_lookup_hash,consent_at,privacy_notice_version) "
                    "VALUES(1,'earlier',now(),'v1')")
                await conn.execute((settings_tests.MIGRATIONS / migration).read_text())
                self.assertEqual(
                    [tuple(row) for row in await conn.fetch(
                        "SELECT w.balance FROM listeners l JOIN caller_wallets w ON w.listener_id=l.id")], [(0,)])
                self.assertEqual(await conn.fetchval("SELECT count(*) FROM caller_wallet_credits"), 0)
        finally:
            await self.admin.execute(f'DROP SCHEMA "{schema}" CASCADE')

    async def list(self, query):
        return await call_query("GET", ADMIN, query)


async def call_query(method, path, query):
    """The shared helper takes no query string; add one to the request scope."""
    app = settings_tests.fastapi_app.app

    async def with_query(scope, receive, send):
        await app({**scope, "query_string": query.lstrip("?").replace(" ", "%20").encode()}, receive, send)

    with patch.object(settings_tests.fastapi_app, "app", with_query):
        return await call(method, path)
