"""An agent's own profile, in an isolated PostgreSQL schema. No email is sent."""
import asyncio
import os
import re
import unittest
import uuid
from datetime import timedelta
from unittest.mock import AsyncMock, patch

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import agent_auth
import agent_profile
import agents
import issues
import test_agent_sign_in as sign_in
import test_communication_settings as settings_tests
from auth_crypto import password_hash
from auth_store import now

admin = settings_tests.call
call = sign_in.call
NEW_EMAIL = "asha.new@example.com"
OTHER_EMAIL = "ravi@example.com"
VERIFIER = password_hash(sign_in.PASSWORD)
DETAILS = {"name": "Asha Rao", "dateOfBirth": "1990-05-01", "country": "Nepal", "pincode": "",
           "city": "Pokhara", "state": "Gandaki", "addressLine1": "1 Lake Road", "addressLine2": "",
           "about": "I like listening."}
MOBILE = {"mobileCountry": "in", "mobile": "+919812345678"}


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class AgentProfileTests(unittest.IsolatedAsyncioTestCase):
    sign_in = settings_tests.CommunicationSettingsTests.sign_in
    events = settings_tests.CommunicationSettingsTests.events
    asyncTearDown = settings_tests.CommunicationSettingsTests.asyncTearDown

    async def asyncSetUp(self):
        await settings_tests.CommunicationSettingsTests.asyncSetUp(self)
        sender = patch.object(agent_profile, "send_email", AsyncMock())
        self.send = sender.start()
        self.addCleanup(sender.stop)
        self.id = await self.add_agent("Asha", sign_in.EMAIL, "+919876543210")
        await self.add_agent("Ravi", OTHER_EMAIL, "+919876543211")
        status, _, self.token = await call(
            "POST", "/api/agent/login", {"email": sign_in.EMAIL, "password": sign_in.PASSWORD})
        self.assertEqual(status, 200)

    async def add_agent(self, name, email, mobile):
        data = {"name": name, "email": email, "mobile": mobile, "mobileCountry": "in"}
        async with self.pool.acquire() as conn, conn.transaction():
            row = await agents.insert(conn, data, "admin", "Active")
            await agent_auth.save_password(conn, row["id"], VERIFIER)
        return row["id"]

    async def agent(self, method, path="", body=None, **options):
        status, reply, _ = await call(method, f"/api/agent/profile{path}", body, token=self.token, **options)
        return status, reply

    async def code_for(self, path, body):
        status, reply = await self.agent("POST", path, body)
        self.assertEqual(status, 202, reply)
        message = self.send.await_args.args[1]
        text = message.get_body(("plain",)).get_content()
        self.assertNotIn("{{", text + message.get_body(("html",)).get_content())
        return re.search(r"\d{6}", text).group(0), message["To"]

    async def ready_to_resend(self):
        await self.pool.execute("UPDATE agent_profile_codes SET sent_at=sent_at - interval '61 seconds'")

    async def listed(self):
        items = (await admin("GET", "/api/auth/agents"))[1]["items"]
        return next(item for item in items if item["id"] == str(self.id))

    async def test_details_are_saved_and_credited_to_the_agent(self):
        status, body = await self.agent("GET")
        self.assertEqual((status, body["name"], body["email"], body["about"]), (200, "Asha", sign_in.EMAIL, ""))
        for change in ({"about": " "}, {"name": ""}, {"dateOfBirth": "2020-01-01"},
                       {"country": "India", "pincode": "12"}, {"email": NEW_EMAIL}):
            self.assertEqual((await self.agent("PUT", body={**DETAILS, **change}))[0], 422, change)
        status, body = await self.agent("PUT", body=DETAILS)
        self.assertEqual((status, body["name"], body["city"], body["email"], body["mobile"]),
                         (200, "Asha Rao", "Pokhara", sign_in.EMAIL, "+919876543210"), body)
        listed = await self.listed()
        self.assertEqual((listed["name"], listed["updatedBy"]), ("Asha Rao", "Agent"))
        self.assertIsNotNone(listed["updatedAt"])
        # A later admin change is credited to the admin again.
        await admin("PATCH", f"/api/auth/agents/{self.id}/status", {"status": "Active"})
        self.assertEqual((await self.listed())["updatedBy"], "Meera")

    async def test_signed_out_and_cross_origin_requests_are_refused(self):
        for method, path, body in (("GET", "", None), ("PUT", "", DETAILS), ("PUT", "/issues", {"issueIds": []}),
                                   ("POST", "/email-code", {"email": NEW_EMAIL}),
                                   ("PUT", "/email", {"email": NEW_EMAIL, "code": "123456"}),
                                   ("POST", "/mobile-code", MOBILE),
                                   ("PUT", "/mobile", {**MOBILE, "code": "123456"})):
            self.assertEqual((await call(method, f"/api/agent/profile{path}", body))[0], 401, path)
            if method != "GET":
                self.assertEqual((await self.agent(method, path, body, origin="https://evil.example"))[0],
                                 403, path)
        self.send.assert_not_awaited()

    async def test_a_new_email_needs_the_code_sent_to_it(self):
        self.assertEqual((await self.agent("POST", "/email-code", {"email": sign_in.EMAIL}))[0], 422)
        code, recipient = await self.code_for("/email-code", {"email": NEW_EMAIL})
        self.assertEqual(recipient, NEW_EMAIL)
        wrong = "000000" if code != "000000" else "111111"
        self.assertEqual((await self.agent("PUT", "/email", {"email": NEW_EMAIL, "code": wrong}))[0], 422)
        # The code cannot approve a different address.
        self.assertEqual((await self.agent("PUT", "/email", {"email": "x@example.com", "code": code}))[0], 422)
        async with self.pool.acquire() as conn, conn.transaction():
            link = await agent_auth.create_password_reset(conn, self.id)
        status, body = await self.agent("PUT", "/email", {"email": NEW_EMAIL, "code": code})
        self.assertEqual((status, body["email"]), (200, NEW_EMAIL), body)
        self.assertEqual((await call("POST", "/api/agent/reset-password",
                                     {"token": link, "password": "another long password"}))[0], 400)
        self.assertEqual((await self.agent("PUT", "/email", {"email": NEW_EMAIL, "code": code}))[0], 422)
        for email, expected in ((sign_in.EMAIL, 401), (NEW_EMAIL, 200)):
            self.assertEqual((await call("POST", "/api/agent/login",
                                         {"email": email, "password": sign_in.PASSWORD}))[0], expected)

    async def test_a_new_mobile_needs_the_code_sent_to_the_current_email(self):
        code, recipient = await self.code_for("/mobile-code", MOBILE)
        self.assertEqual(recipient, sign_in.EMAIL)
        self.assertEqual((await self.agent("PUT", "/mobile", {**MOBILE, "mobile": "+919800000000",
                                                              "code": code}))[0], 422)
        status, body = await self.agent("PUT", "/mobile", {**MOBILE, "code": code})
        self.assertEqual((status, body["mobile"]), (200, MOBILE["mobile"]), body)
        self.assertEqual((await self.agent("PUT", "/mobile", {**MOBILE, "code": code}))[0], 422)

    async def test_changing_email_cancels_a_pending_mobile_code(self):
        mobile_code, _ = await self.code_for("/mobile-code", MOBILE)
        email_code, _ = await self.code_for("/email-code", {"email": NEW_EMAIL})
        self.assertEqual((await self.agent("PUT", "/email", {"email": NEW_EMAIL, "code": email_code}))[0], 200)
        self.assertEqual((await self.agent("PUT", "/mobile", {**MOBILE, "code": mobile_code}))[0], 422)

    async def test_email_and_mobile_stay_unique(self):
        code, _ = await self.code_for("/email-code", {"email": OTHER_EMAIL})
        self.assertEqual((await self.agent("PUT", "/email", {"email": OTHER_EMAIL, "code": code}))[0], 409)
        self.assertEqual((await self.agent("PUT", "/email", {"email": OTHER_EMAIL, "code": code}))[0], 422)
        taken = {"mobileCountry": "in", "mobile": "+919876543211"}
        code, _ = await self.code_for("/mobile-code", taken)
        self.assertEqual((await self.agent("PUT", "/mobile", {**taken, "code": code}))[0], 409)
        self.assertEqual((await self.listed())["mobile"], "+919876543210")

    async def test_code_limits(self):
        code, _ = await self.code_for("/email-code", {"email": NEW_EMAIL})
        self.assertEqual((await self.agent("POST", "/email-code", {"email": NEW_EMAIL}))[0], 429)
        wrong = "000000" if code != "000000" else "111111"
        for _ in range(5):
            self.assertEqual((await self.agent("PUT", "/email", {"email": NEW_EMAIL, "code": wrong}))[0], 422)
        status, body = await self.agent("PUT", "/email", {"email": NEW_EMAIL, "code": code})
        self.assertEqual((status, body["detail"]), (422, "Too many wrong attempts. Request a new code."))
        for _ in range(4):
            await self.ready_to_resend()
            code, _ = await self.code_for("/email-code", {"email": NEW_EMAIL})
        await self.ready_to_resend()
        self.assertEqual((await self.agent("POST", "/email-code", {"email": NEW_EMAIL}))[0], 429)
        with patch("email_codes.now", return_value=now() + timedelta(minutes=11)):
            self.assertEqual((await self.agent("PUT", "/email", {"email": NEW_EMAIL, "code": code}))[0], 422)

    async def test_a_failed_send_leaves_nothing_to_enter(self):
        self.send.side_effect = OSError("down")
        self.assertEqual((await self.agent("POST", "/email-code", {"email": NEW_EMAIL}))[0], 503)
        self.assertIsNone(await self.pool.fetchval("SELECT code_digest FROM agent_profile_codes"))

    async def test_an_issue_being_deactivated_cannot_be_newly_selected(self):
        status, issue = await admin("POST", "/api/auth/issues", {"name": "Loneliness"})
        self.assertEqual(status, 201, issue)
        async with self.pool.acquire() as conn, conn.transaction():
            await conn.execute("UPDATE issues SET status='Inactive' WHERE id=$1", uuid.UUID(issue["id"]))
            saving = asyncio.create_task(self.agent("PUT", "/issues", {"issueIds": [issue["id"]]}))
            done, _ = await asyncio.wait({saving}, timeout=1)
            self.assertFalse(done)
        self.assertEqual((await saving)[0], 422)
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM agent_issues"), 0)

    async def test_only_active_issues_are_offered_and_saved(self):
        await self.pool.execute("DELETE FROM issues")
        ids = {}
        for name in ("Anxiety", "Grief", "Stress"):
            status, body = await admin("POST", "/api/auth/issues", {"name": name})
            self.assertEqual(status, 201, body)
            ids[name] = body["id"]
        await admin("PATCH", f"/api/auth/issues/{ids['Stress']}/status", {"status": "Inactive"})
        body = (await self.agent("GET"))[1]
        self.assertEqual([item["name"] for item in body["issues"]], ["Anxiety", "Grief"])
        self.assertEqual((await self.agent("PUT", "/issues", {"issueIds": [ids["Stress"]]}))[0], 422)
        status, body = await self.agent("PUT", "/issues", {"issueIds": [ids["Anxiety"], ids["Grief"]]})
        self.assertEqual((status, body["issueIds"]), (200, [ids["Anxiety"], ids["Grief"]]))
        status, refused = await admin("PATCH", f"/api/auth/issues/{ids['Anxiety']}/status", {"status": "Inactive"})
        self.assertEqual((status, refused["detail"]), (409, issues.SELECTED))
        # A choice made Inactive before that rule existed.
        await self.pool.execute("UPDATE issues SET status='Inactive' WHERE id=$1", uuid.UUID(ids["Anxiety"]))
        body = (await self.agent("GET"))[1]
        self.assertEqual(body["issueIds"], [ids["Grief"]])
        self.assertEqual(body["unavailableIssueCount"], 1)
        await admin("DELETE", f"/api/auth/issues/{ids['Grief']}")
        body = (await self.agent("GET"))[1]
        self.assertEqual((body["issues"], body["issueIds"], body["unavailableIssueCount"]), ([], [], 1))
        body = (await self.agent("PUT", "/issues", {"issueIds": []}))[1]
        self.assertEqual((body["issueIds"], body["unavailableIssueCount"]), ([], 0))


if __name__ == "__main__":
    unittest.main()
