"""Verified agent registration, chosen passwords and caller sign-in, in an isolated
PostgreSQL schema. No email is sent."""
import asyncio
import json
import os
import re
import smtplib
import unittest
from datetime import timedelta
from unittest.mock import AsyncMock, patch

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import agent_auth
import agents
import caller_auth
import email_codes
import fastapi_app
import listeners
import test_communication_settings as settings_tests
from auth_crypto import decrypt, password_matches
from email_delivery import DEFAULT_TEMPLATES, check_template
from test_agent_sign_in import call

PASSWORD = "a long chosen password"
EMAIL = "asha@example.com"
AGENT = {"name": "Asha", "dateOfBirth": "1990-05-20", "country": "United Kingdom", "pincode": "",
         "addressLine1": "1 Example Street", "email": EMAIL, "mobileCountry": "in",
         "mobile": "+919876543210", "about": "I like to listen.", "consent": True}


class CodeTemplateTests(unittest.TestCase):
    def test_new_code_emails_name_their_own_page(self):
        for event, page in (("agent_verification", "agent registration page"),
                            ("caller_sign_in_code", "caller sign-in page")):
            template = DEFAULT_TEMPLATES[event, "email"]
            self.assertIsNone(check_template(event, "email", template))
            self.assertIn(page, template.text)
            self.assertIn(page, template.html)


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class RegistrationSignInTests(unittest.IsolatedAsyncioTestCase):
    sign_in = settings_tests.CommunicationSettingsTests.sign_in
    asyncTearDown = settings_tests.CommunicationSettingsTests.asyncTearDown

    async def asyncSetUp(self):
        await settings_tests.CommunicationSettingsTests.asyncSetUp(self)
        senders = []
        for module in (agents, listeners, caller_auth):
            sender = patch.object(module, "send_email", AsyncMock())
            senders.append(sender.start())
            self.addCleanup(sender.stop)
        self.agent_send, self.caller_send, self.code_send = senders
        for module in (agents, listeners):
            unlimited = patch.object(module.limiter, "enabled", False)
            unlimited.start()
            self.addCleanup(unlimited.stop)
        self.hindi = await self.pool.fetchval("INSERT INTO languages(name) VALUES('Hindi') RETURNING id")

    def code_from(self, sender):
        message = sender.await_args.args[1]
        return re.search(r"\b\d{6}\b", message.get_body(("plain",)).get_content()).group()

    def other(self, code):
        return "000000" if code != "000000" else "111111"

    async def count(self, table):
        return await self.pool.fetchval(f"SELECT count(*) FROM {table}")

    # Agents

    async def agent_code(self, **changes):
        status, body, _ = await call("POST", "/api/agents/verification", {**AGENT, **changes})
        self.assertEqual(status, 202, body)
        return self.code_from(self.agent_send)

    async def register_agent(self, code, password=PASSWORD, **changes):
        status, body, _ = await call("POST", "/api/agents/register",
                                     {**AGENT, "code": code, "password": password, **changes})
        return status, body.get("detail")

    async def test_agent_is_saved_only_after_the_code_with_a_hashed_password(self):
        code = await self.agent_code()
        self.assertEqual((await self.count("agents"), await self.count("agent_credentials")), (0, 0))
        self.assertEqual(await self.register_agent(self.other(code)), (422, email_codes.WRONG_CODE))
        for password, message in (("short", agent_auth.BAD_PASSWORD),
                                  ("password1", agent_auth.COMMON_PASSWORD_ERROR)):
            self.assertEqual(await self.register_agent(code, password), (422, message))
        self.assertEqual(await self.count("agents"), 0)
        self.assertEqual(await self.register_agent(code), (201, None))
        row = await self.pool.fetchrow("SELECT * FROM agent_credentials")
        self.assertNotIn(PASSWORD.encode(), b"".join(v for v in row.values() if isinstance(v, bytes)))
        self.assertTrue(password_matches(PASSWORD, decrypt("agent_credentials", row)["verifier"]))
        self.assertEqual(await self.register_agent(code), (422, email_codes.EXPIRED_CODE))
        # Inactive until an admin activates them, then the chosen password works.
        login = {"email": EMAIL, "password": PASSWORD}
        self.assertEqual((await call("POST", "/api/agent/login", login))[0], 401)
        agent_id = await self.pool.fetchval("SELECT id FROM agents")
        self.assertEqual((await settings_tests.call(
            "PATCH", f"/api/auth/agents/{agent_id}/status", {"status": "Active"}))[0], 200)
        self.assertEqual((await call("POST", "/api/agent/login", login))[0], 200)

    async def test_agent_attempt_limit_and_duplicates(self):
        code = await self.agent_code()
        for _ in range(email_codes.MAX_ATTEMPTS - 1):
            self.assertEqual(await self.register_agent(self.other(code)), (422, email_codes.WRONG_CODE))
        self.assertEqual(await self.register_agent(self.other(code)), (422, email_codes.LOCKED_CODE))
        self.assertEqual(await self.register_agent(code), (422, email_codes.LOCKED_CODE))
        status, body, _ = await call("POST", "/api/agents/verification", AGENT)
        self.assertEqual(status, 429, body)
        await self.pool.execute("UPDATE agent_verifications SET sent_at=NULL")
        self.assertEqual(await self.register_agent(await self.agent_code()), (201, None))
        # A registered address is answered like a new one; only the code reveals it.
        await self.pool.execute("UPDATE agent_verifications SET sent_at=NULL")
        code = await self.agent_code()
        self.assertEqual(await self.register_agent(code), (409, agents.DUPLICATE))
        self.assertEqual(await self.count("agents"), 1)

    async def test_no_agent_is_saved_when_the_code_cannot_be_emailed(self):
        self.agent_send.side_effect = smtplib.SMTPException(EMAIL)
        status, body, _ = await call("POST", "/api/agents/verification", AGENT)
        self.assertEqual((status, body["detail"]), (503, email_codes.NOT_SENT))
        self.assertEqual(await self.count("agents"), 0)

    # Callers

    async def register_caller(self):
        details = {"firstName": "Asha", "lastName": "Rao", "email": EMAIL, "gender": "Female",
                   "dateOfBirth": "1990-05-20", "languageId": str(self.hindi), "consent": True}
        self.assertEqual((await call("POST", "/api/listeners/verification", details))[0], 202)
        status, body, _ = await call("POST", "/api/listeners", {
            **details, "password": PASSWORD, "code": self.code_from(self.caller_send)})
        self.assertEqual(status, 201, body)

    async def caller(self, method, path, body=None, *, token=None, intent="caller",
                     include_headers=False, **options):
        """Like call(), for the caller cookie."""
        raw = json.dumps(body).encode() if body is not None else b""
        headers = [(b"host", b"testserver"), (b"content-type", b"application/json"),
                   (b"origin", options.get("origin", settings_tests.ORIGIN).encode()),
                   (b"x-hablar-intent", intent.encode())]
        if token:
            headers.append((b"cookie", f"{caller_auth.COOKIE}={token}".encode()))
        messages = []

        async def receive():
            return {"type": "http.request", "body": raw, "more_body": False}

        async def send(message):
            messages.append(message)

        await fastapi_app.app({
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
            "method": method, "scheme": "https", "path": path, "raw_path": path.encode(),
            "query_string": b"", "root_path": "", "headers": headers,
            "client": ("127.0.0.1", 12345), "server": ("testserver", 443)}, receive, send)
        start = next(m for m in messages if m["type"] == "http.response.start")
        content = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
        cookie = next((value.decode() for name, value in start["headers"] if name == b"set-cookie"), "")
        result = (start["status"], json.loads(content) if content else None, cookie)
        if include_headers:
            headers = {name.decode().lower(): value.decode() for name, value in start["headers"]}
            return (*result, headers)
        return result

    def token(self, cookie):
        return cookie.split(";")[0].split("=", 1)[1].strip('"')

    async def test_caller_password_is_hashed_and_signs_in_to_a_separate_session(self):
        await self.register_caller()
        row = await self.pool.fetchrow("SELECT * FROM caller_credentials")
        self.assertNotIn(PASSWORD.encode(), b"".join(v for v in row.values() if isinstance(v, bytes)))
        self.assertTrue(password_matches(PASSWORD, decrypt("caller_credentials", row)["verifier"]))

        login = {"email": " ASHA@example.com ", "password": PASSWORD}
        for body in ({**login, "password": "wrong password"}, {**login, "email": "no@example.com"}):
            status, reply, cookie = await self.caller("POST", "/api/caller/login", body)
            self.assertEqual((status, reply["detail"], cookie), (401, caller_auth.BAD_LOGIN, ""))
        for options in ({"intent": "agent"}, {"origin": "https://elsewhere.example"}):
            self.assertEqual((await self.caller("POST", "/api/caller/login", login, **options))[0], 403)
        status, body, cookie = await self.caller("POST", "/api/caller/login", login)
        self.assertEqual((status, body["role"], body["name"], body["coins"]), (200, "caller", "Asha Rao", 0))
        for attribute in ("HttpOnly", "Secure", "SameSite=strict", "Path=/api/caller"):
            self.assertIn(attribute, cookie)
        token = self.token(cookie)
        self.assertEqual((await self.caller("GET", "/api/caller/session", token=token))[0], 200)
        # A caller's token opens neither the agent portal nor the admin area.
        self.assertEqual((await call("GET", "/api/agent/session", token=token))[0], 401)
        self.assertEqual((await settings_tests.call("GET", "/api/auth/session", token=token))[0], 401)
        self.assertEqual((await self.caller("GET", "/api/caller/session",
                                            token=settings_tests.TOKEN))[0], 401)
        self.assertEqual((await self.caller("POST", "/api/caller/logout", token=token))[0], 204)
        self.assertEqual((await self.caller("GET", "/api/caller/session", token=token))[0], 401)

    async def test_caller_session_expires(self):
        await self.register_caller()
        _, _, cookie = await self.caller("POST", "/api/caller/login",
                                         {"email": EMAIL, "password": PASSWORD})
        await self.pool.execute("UPDATE caller_sessions SET idle_expires_at=now()-interval '1 second'")
        self.assertEqual((await self.caller("GET", "/api/caller/session", token=self.token(cookie)))[0], 401)
        self.assertEqual(await self.count("caller_sessions"), 0)

    async def request_sign_in(self, email=EMAIL):
        return await self.caller("POST", "/api/caller/sign-in-code-requests", {"email": email})

    async def code_login(self, code, email=EMAIL):
        return await self.caller("POST", "/api/caller/code-login", {"email": email, "code": code})

    async def test_caller_code_sign_in_without_a_password(self):
        await self.register_caller()
        await self.pool.execute("DELETE FROM caller_credentials")  # Registered before passwords.
        with patch.object(caller_auth, "deliver_code", wraps=caller_auth.deliver_code) as delivery:
            unknown = await self.request_sign_in("nobody@example.com")
            unknown_row = await self.pool.fetchrow(
                "SELECT * FROM caller_sign_in_codes WHERE email_lookup_hash=$1",
                caller_auth.code_address("nobody@example.com"))
            self.code_send.assert_not_awaited()
            known = await self.request_sign_in()
            known_row = await self.pool.fetchrow(
                "SELECT * FROM caller_sign_in_codes WHERE email_lookup_hash=$1",
                caller_auth.code_address(EMAIL))
        self.assertEqual(delivery.await_count, 2)
        self.assertIsNone(delivery.await_args_list[0].args[2])
        self.assertEqual(delivery.await_args_list[1].args[2], EMAIL)
        self.assertEqual((unknown_row["sends"], known_row["sends"]), (1, 1))
        self.assertIsNone(unknown_row["code_digest"])
        self.assertIsNone(unknown_row["expires_at"])
        self.assertIsNotNone(known_row["code_digest"])
        self.code_send.assert_awaited_once()
        self.assertEqual(unknown[:2], known[:2])
        code = self.code_from(self.code_send)
        self.assertEqual((await self.request_sign_in())[0], 429)
        self.assertEqual((await self.code_login(self.other(code)))[0], 401)
        self.assertEqual((await self.code_login(code, "nobody@example.com"))[0], 401)
        status, body, cookie = await self.code_login(code)
        self.assertEqual((status, body["name"]), (200, "Asha Rao"))
        self.assertTrue(self.token(cookie))
        self.assertEqual((await self.code_login(code))[0], 401)  # Works once.

    async def test_hourly_caller_code_limit_accepts_five_then_returns_retry_after(self):
        await self.register_caller()
        at = email_codes.now()
        clock = [at]

        def advance_clock():
            current = clock[0]
            clock[0] += timedelta(seconds=61)
            return current

        with patch.object(email_codes, "now", side_effect=advance_clock):
            accepted = [await self.request_sign_in()
                        for _ in range(email_codes.MAX_SENDS_PER_WINDOW)]
            status, body, _, headers = await self.caller(
                "POST", "/api/caller/sign-in-code-requests", {"email": EMAIL},
                include_headers=True)

        self.assertEqual([response[0] for response in accepted], [202] * 5)
        self.assertEqual((status, body["detail"]), (429, email_codes.TOO_MANY_CODES))
        self.assertEqual(headers["retry-after"], "2990")
        row = await self.pool.fetchrow("SELECT sends FROM caller_sign_in_codes")
        self.assertEqual(row["sends"], email_codes.MAX_SENDS_PER_WINDOW)
        self.assertEqual(self.code_send.await_count, email_codes.MAX_SENDS_PER_WINDOW)

    async def test_simultaneous_caller_code_sign_ins_only_create_one_session(self):
        await self.register_caller()
        await self.request_sign_in()
        code = self.code_from(self.code_send)
        original_check_code = caller_auth.check_code
        arrived = 0
        both_arrived = asyncio.Event()

        async def wait_for_both_before_checking(conn, table, address, digest):
            nonlocal arrived
            arrived += 1
            if arrived == 2:
                both_arrived.set()
            await both_arrived.wait()
            return await original_check_code(conn, table, address, digest)

        with patch.object(caller_auth, "check_code", new=wait_for_both_before_checking):
            results = await asyncio.gather(self.code_login(code), self.code_login(code))

        self.assertEqual(sorted(result[0] for result in results), [200, 401])
        successful = next(result for result in results if result[0] == 200)
        rejected = next(result for result in results if result[0] == 401)
        self.assertEqual(successful[1]["name"], "Asha Rao")
        self.assertTrue(self.token(successful[2]))
        self.assertEqual(rejected[1]["detail"], caller_auth.BAD_CODE)
        self.assertEqual(await self.count("caller_sessions"), 1)
        consumed = await self.pool.fetchrow(
            "SELECT code_digest,expires_at FROM caller_sign_in_codes WHERE email_lookup_hash=$1",
            caller_auth.code_address(EMAIL))
        self.assertIsNone(consumed["code_digest"])
        self.assertIsNone(consumed["expires_at"])

    async def test_simultaneous_caller_code_requests_only_send_one_valid_code(self):
        await self.register_caller()
        original_reserve_send = caller_auth.reserve_send
        arrived = 0
        both_arrived = asyncio.Event()

        async def wait_for_both_before_reserving(pool, table, address):
            nonlocal arrived
            arrived += 1
            if arrived == 2:
                both_arrived.set()
            await both_arrived.wait()
            return await original_reserve_send(pool, table, address)

        with (patch.object(caller_auth, "reserve_send", new=wait_for_both_before_reserving),
              patch.object(caller_auth, "new_code", side_effect=["123456", "654321"]) as make_code):
            results = await asyncio.gather(
                self.request_sign_in(),
                self.request_sign_in(),
            )

        self.assertEqual(sorted(result[0] for result in results), [202, 429])
        self.code_send.assert_awaited_once()
        make_code.assert_called_once_with()
        delivered_code = self.code_from(self.code_send)

        row = await self.pool.fetchrow(
            "SELECT code_digest,sends FROM caller_sign_in_codes WHERE email_lookup_hash=$1",
            caller_auth.code_address(EMAIL))
        self.assertEqual(row["sends"], 1)
        self.assertEqual(bytes(row["code_digest"]),
                         caller_auth.code_digest(caller_auth.code_address(EMAIL), delivered_code))
        self.assertEqual((await self.code_login(self.other(delivered_code)))[0], 401)
        self.assertEqual((await self.code_login(delivered_code))[0], 200)

    async def test_caller_code_hourly_limit_expires_at_saved_window_deadline(self):
        await self.register_caller()
        self.assertEqual((await self.request_sign_in())[0], 202)

        at = email_codes.now()
        window_started_at = at - email_codes.SEND_WINDOW + timedelta(seconds=1)
        await self.pool.execute(
            "UPDATE caller_sign_in_codes SET sends=$1, window_started_at=$2, sent_at=NULL",
            email_codes.MAX_SENDS_PER_WINDOW, window_started_at)

        deadline = at + timedelta(seconds=1)
        with patch.object(email_codes, "now", side_effect=(at, deadline, deadline)):
            status, body, _, headers = await self.caller(
                "POST", "/api/caller/sign-in-code-requests", {"email": EMAIL}, include_headers=True)
            self.assertEqual(
                (status, body["detail"], headers["retry-after"]),
                (429, email_codes.TOO_MANY_CODES, "1"))

            status, body, _ = await self.request_sign_in()
            self.assertEqual(status, 202, body)

    async def test_caller_code_locks_and_expires(self):
        await self.register_caller()
        await self.request_sign_in()
        code = self.code_from(self.code_send)
        for attempt in range(email_codes.MAX_ATTEMPTS):
            status, body, _ = await self.code_login(self.other(code))
            if attempt + 1 == email_codes.MAX_ATTEMPTS:
                self.assertEqual((status, body["detail"]), (429, email_codes.LOCKED_CODE))
            else:
                self.assertEqual((status, body["detail"]), (401, caller_auth.BAD_CODE))
        self.assertEqual((await self.code_login(code))[:2],
                         (429, {"detail": email_codes.LOCKED_CODE}))
        await self.pool.execute("UPDATE caller_sign_in_codes SET sent_at=NULL")
        await self.request_sign_in()
        await self.pool.execute("UPDATE caller_sign_in_codes SET expires_at=now()-interval '1 second'")
        status, body, _ = await self.code_login(self.code_from(self.code_send))
        self.assertEqual((status, body["detail"]), (401, caller_auth.BAD_CODE))

    async def test_simultaneous_wrong_caller_codes_still_enforce_attempt_limit(self):
        await self.register_caller()
        await self.request_sign_in()
        code = self.code_from(self.code_send)
        wrong_code = self.other(code)
        original_check_code = caller_auth.check_code
        arrived = 0
        all_arrived = asyncio.Event()

        async def wait_for_all_before_checking(conn, table, address, digest):
            nonlocal arrived
            arrived += 1
            if arrived == 3:
                all_arrived.set()
            await all_arrived.wait()
            return await original_check_code(conn, table, address, digest)

        # The disposable database pool has three connections, so synchronize
        # as many incorrect attempts as it can run simultaneously.
        with patch.object(caller_auth, "check_code", new=wait_for_all_before_checking):
            simultaneous = await asyncio.gather(
                *(self.code_login(wrong_code) for _ in range(3)))

        self.assertEqual([result[0] for result in simultaneous], [401] * 3)
        self.assertEqual((await self.code_login(wrong_code))[:2],
                         (401, {"detail": caller_auth.BAD_CODE}))
        self.assertEqual((await self.code_login(wrong_code))[:2],
                         (429, {"detail": email_codes.LOCKED_CODE}))
        self.assertEqual(
            await self.pool.fetchval(
                "SELECT attempts FROM caller_sign_in_codes WHERE email_lookup_hash=$1",
                caller_auth.code_address(EMAIL)),
            email_codes.MAX_ATTEMPTS)
        self.assertEqual((await self.code_login(code))[:2],
                         (429, {"detail": email_codes.LOCKED_CODE}))

    async def test_expired_caller_code_can_be_replaced(self):
        await self.register_caller()
        with patch.object(caller_auth, "new_code", side_effect=["123456", "654321"]):
            self.assertEqual((await self.request_sign_in())[0], 202)
            expired_code = self.code_from(self.code_send)
            await self.pool.execute(
                "UPDATE caller_sign_in_codes SET expires_at=now()-interval '1 second'")
            status, body, _ = await self.code_login(expired_code)
            self.assertEqual((status, body["detail"]), (401, caller_auth.BAD_CODE))

            # Expiry does not bypass the normal resend limit; remove only its short wait.
            await self.pool.execute("UPDATE caller_sign_in_codes SET sent_at=NULL")
            self.assertEqual((await self.request_sign_in())[0], 202)
            replacement_code = self.code_from(self.code_send)
            self.assertNotEqual(replacement_code, expired_code)
            self.assertEqual((await self.code_login(expired_code))[0], 401)

            status, body, cookie = await self.code_login(replacement_code)
            self.assertEqual((status, body["name"]), (200, "Asha Rao"))
            self.assertTrue(self.token(cookie))
            self.assertEqual((await self.code_login(expired_code))[0], 401)

    async def test_hourly_caller_code_replacement_invalidates_previous_code(self):
        await self.register_caller()
        with patch.object(caller_auth, "new_code", side_effect=["123456", "654321"]):
            self.assertEqual((await self.request_sign_in())[0], 202)
            earlier_code = self.code_from(self.code_send)
            at = email_codes.now()
            await self.pool.execute(
                "UPDATE caller_sign_in_codes SET sends=$1, window_started_at=$2, sent_at=$3 "
                "WHERE email_lookup_hash=$4",
                email_codes.MAX_SENDS_PER_WINDOW,
                at - email_codes.SEND_WINDOW,
                at - email_codes.RESEND_AFTER,
                caller_auth.code_address(EMAIL))

            # The original code remains within its ten-minute lifetime. Accepting
            # the replacement exactly at the hourly boundary must supersede it.
            with patch.object(email_codes, "now", return_value=at):
                self.assertEqual((await self.request_sign_in())[0], 202)
                replacement_code = self.code_from(self.code_send)
                self.assertNotEqual(replacement_code, earlier_code)

                status, body, _ = await self.code_login(earlier_code)
                self.assertEqual((status, body["detail"]), (401, caller_auth.BAD_CODE))
                status, body, cookie = await self.code_login(replacement_code)
                self.assertEqual((status, body["name"]), (200, "Asha Rao"))
                self.assertTrue(self.token(cookie))

    async def test_caller_password_sign_in_is_throttled(self):
        statuses = [(await self.caller("POST", "/api/caller/login",
                                       {"email": EMAIL, "password": "wrong password"}))[0]
                    for _ in range(11)]
        self.assertEqual(statuses, [401] * 10 + [429])
