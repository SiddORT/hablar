"""Agent invitations and sign-in in an isolated PostgreSQL schema. No email is sent."""
import json
import os
import re
import smtplib
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import agent_auth
import agents
import fastapi_app
import test_communication_settings as settings_tests
from auth_crypto import decrypt, lookup
from auth_store import insert_record, instant, now, reconcile, stamp, update_record
from email_delivery import DEFAULT_TEMPLATES, Template, check_template

admin = settings_tests.call
BASE = "https://hablar.example"
PASSWORD = "a long agent password"
EMAIL = "asha@example.com"


async def call(method, path, body=None, *, token=None, intent="agent", origin=settings_tests.ORIGIN,
               cookie=agent_auth.COOKIE, user_agent=None):
    """One request to the application. Returns status, JSON body and any session cookie set."""
    raw = json.dumps(body).encode() if body is not None else b""
    headers = [(b"host", b"testserver"), (b"content-type", b"application/json"),
               (b"origin", origin.encode()), (b"x-hablar-intent", intent.encode())]
    if token:
        headers.append((b"cookie", f"{cookie}={token}".encode()))
    if user_agent:
        headers.append((b"user-agent", user_agent.encode()))
    scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
             "method": method, "scheme": "https", "path": path, "raw_path": path.encode(),
             "query_string": b"", "root_path": "", "headers": headers,
             "client": ("127.0.0.1", 12345), "server": ("testserver", 443)}
    messages = []

    async def receive():
        return {"type": "http.request", "body": raw, "more_body": False}

    async def send(message):
        messages.append(message)

    await fastapi_app.app(scope, receive, send)
    start = next(m for m in messages if m["type"] == "http.response.start")
    content = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    session = None
    for name, value in start["headers"]:
        if name == b"set-cookie" and value.startswith(f"{agent_auth.COOKIE}=".encode()):
            session = value.decode().split(";")[0].split("=", 1)[1].strip('"') or None
    return start["status"], json.loads(content) if content else None, session


class InvitationTemplateTests(unittest.TestCase):
    def test_the_link_cannot_be_removed_from_an_email(self):
        default = DEFAULT_TEMPLATES["agent_invitation", "email"]
        for change in ({"text": "Hello", "html": default.html}, {"text": default.text, "html": "<p>Hi</p>"}):
            self.assertIsNotNone(check_template("agent_invitation", "email",
                                                Template(subject="Hi", **change)), change)
        self.assertIsNone(check_template("agent_invitation", "email",
                                         Template(subject="Hi", text="{{invitation_link}}")))


class InvitationExpiryDetailsTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_unused_invitation_tokens_expose_deadlines(self):
        at = datetime(2026, 1, 1, tzinfo=timezone.utc)
        rows = [
            {"id": "active", "token_hash": b"active", "credential_id": "credential",
             "content": {"linkType": "invitation", "expiresAt": "2026-01-03T00:00:00+00:00"}},
            {"id": "soon", "token_hash": b"soon", "credential_id": "credential",
             "content": {"linkType": "invitation", "expiresAt": "2026-01-01T12:00:00+00:00"}},
            {"id": "boundary", "token_hash": b"boundary", "credential_id": "credential",
             "content": {"linkType": "invitation", "expiresAt": "2026-01-02T00:00:00+00:00"}},
            {"id": "expired", "token_hash": b"expired", "credential_id": None,
             "content": {"linkType": "invitation", "expiresAt": "2025-12-31T00:00:00+00:00"}},
            {"id": "legacy", "token_hash": b"legacy", "credential_id": None,
             "content": {"expiresAt": "2026-01-03T00:00:00+00:00"}},
            {"id": "reset", "token_hash": b"reset", "credential_id": "credential",
             "content": {"linkType": "password_reset", "expiresAt": "2025-12-30T00:00:00+00:00"}},
            {"id": "consumed", "token_hash": None, "credential_id": None,
             "content": {"linkType": "invitation", "expiresAt": "2026-01-02T00:00:00+00:00"}},
            {"id": "legacy_reset", "token_hash": b"legacy-reset", "credential_id": "credential",
             "content": {"expiresAt": "2025-12-30T00:00:00+00:00"}},
        ]
        conn = type("Connection", (), {"fetch": AsyncMock(return_value=rows)})()
        with (patch.object(agent_auth, "decrypt", side_effect=lambda _table, row: row["content"]),
              patch.object(agent_auth, "now", return_value=at),
              patch.object(agent_auth, "instant", side_effect=datetime.fromisoformat)):
            expiries, expired_ids, expiring_soon_ids = await agent_auth.invitation_expiry_details(conn, ["agent"])

        self.assertEqual(set(expiries), {"active", "soon", "boundary", "expired", "legacy"})
        self.assertNotIn("reset", expiries, "password-reset deadlines are not invitation deadlines")
        self.assertNotIn("legacy_reset", expiries, "legacy password-reset deadlines are not invitation deadlines")
        self.assertEqual(expired_ids, {"expired"})
        self.assertEqual(expiring_soon_ids, {"soon", "boundary"})


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class AgentSignInTests(unittest.IsolatedAsyncioTestCase):
    sign_in = settings_tests.CommunicationSettingsTests.sign_in
    events = settings_tests.CommunicationSettingsTests.events
    asyncTearDown = settings_tests.CommunicationSettingsTests.asyncTearDown

    async def asyncSetUp(self):
        await settings_tests.CommunicationSettingsTests.asyncSetUp(self)
        env = patch.dict(os.environ, {"PUBLIC_APP_URL": BASE + "/"})
        env.start()
        self.addCleanup(env.stop)
        sender = patch.object(agents, "send_email", AsyncMock())
        self.send = sender.start()
        self.addCleanup(sender.stop)
        reset_sender = patch.object(agent_auth, "send_email", AsyncMock())
        self.reset_send = reset_sender.start()
        self.addCleanup(reset_sender.stop)
        self.id = await self.add_agent(EMAIL, "+919876543210")

    async def add_agent(self, email, mobile, status="Active"):
        data = {"name": "Asha", "email": email, "mobile": mobile, "mobileCountry": "in"}
        async with self.pool.acquire() as conn:
            return (await agents.insert(conn, data, "admin", status))["id"]

    async def invite(self, id=None):
        return await admin("POST", f"/api/auth/agents/{id or self.id}/invitation")

    async def link(self):
        """Invite and return the token from the email that would have been sent."""
        status, body = await self.invite()
        self.assertEqual((status, body["sent"]), (200, True), body)
        message = self.send.await_args.args[1]
        text = message.get_body(("plain",)).get_content()
        self.assertNotIn("{{", text + message.get_body(("html",)).get_content())
        return re.search(re.escape(BASE) + r"/portals/agent-set-password#token=([\w-]+)", text).group(1)

    async def set_password(self, token, password=PASSWORD):
        return (await call("POST", "/api/agent/set-password", {"token": token, "password": password}))[0]

    async def reset_password(self, token, password=PASSWORD):
        return (await call("POST", "/api/agent/reset-password",
                           {"token": token, "password": password}))[0]

    async def change_password(self, token, current=PASSWORD, new="a changed agent password", **options):
        return await call("POST", "/api/agent/change-password",
                          {"currentPassword": current, "newPassword": new}, token=token, **options)

    async def request_reset(self, email):
        return await call("POST", "/api/agent/password-reset-requests", {"email": email})

    async def reset_link(self):
        status, body, _ = await self.request_reset(EMAIL)
        self.assertEqual((status, body["message"]), (202, agent_auth.PASSWORD_RESET_REPLY), body)
        message = self.reset_send.await_args.args[1]
        text = message.get_body(("plain",)).get_content()
        self.assertIn("expires in one hour", text)
        return re.search(re.escape(BASE) + r"/portals/agent-reset-password#token=([\w-]+)", text).group(1)

    async def login(self, password=PASSWORD, email=EMAIL, **options):
        return await call("POST", "/api/agent/login", {"email": email, "password": password}, **options)

    async def session(self, token):
        return (await call("GET", "/api/agent/session", token=token))[0]

    async def signed_in(self):
        self.assertEqual(await self.set_password(await self.link()), 204)
        status, body, token = await self.login()
        self.assertEqual((status, body["role"], body["name"]), (200, "agent", "Asha"))
        return token

    async def set_status(self, status):
        self.assertEqual((await admin("PATCH", f"/api/auth/agents/{self.id}/status",
                                      {"status": status}))[0], 200)

    async def test_invitation_sign_in_sign_out_and_activity_log(self):
        listed = (await admin("GET", "/api/auth/agents"))[1]["items"][0]
        self.assertIsNone(listed["lastInvitedAt"])
        self.assertIsNone(listed["invitationExpiresAt"])
        token = await self.link()
        self.assertEqual(self.send.await_args.args[1]["To"], EMAIL)
        listed = (await admin("GET", "/api/auth/agents"))[1]["items"][0]
        self.assertIsNotNone(listed["lastInvitedAt"])
        self.assertIsNotNone(listed["invitationExpiresAt"])
        self.assertGreater(instant(listed["invitationExpiresAt"]), now())
        self.assertFalse(listed["invitationExpired"])
        row = await self.pool.fetchrow("SELECT * FROM agent_invitations")
        self.assertEqual(bytes(row["token_hash"]), lookup("agent-invite", token))
        self.assertNotIn(token.encode(), b"".join(v for v in row.values() if isinstance(v, bytes)))

        self.assertEqual(await self.set_password(token, "short"), 422)
        self.assertEqual(await self.set_password(token), 204)
        self.assertIsNone((await self.listed())["invitationExpiresAt"])
        self.assertEqual(await self.set_password(token, "another long password"), 400)
        status, _, session = await self.login()
        self.assertEqual(status, 200)
        self.assertEqual(await self.session(session), 200)
        self.assertEqual((await call("POST", "/api/agent/logout", token=session))[0], 204)
        self.assertEqual(await self.session(session), 401)

        status, logs, _ = await call("GET", "/api/auth/logs", token=settings_tests.TOKEN,
                                     cookie="hablar_admin")
        self.assertEqual(status, 200)
        mine = next(item for item in logs["items"] if item["userName"] == "Asha (Agent)")
        self.assertEqual([e["event"] for e in mine["events"]], ["login", "logout"])
        names = [e["event"] for item in logs["items"] for e in item["events"]]
        self.assertIn("agent_invitation_requested", names)
        self.assertIn("agent_invitation_sent", names)
        for secret in (PASSWORD, token, session, EMAIL, BASE):
            self.assertNotIn(secret, json.dumps(logs))

    async def test_agent_can_review_and_revoke_only_other_active_sessions(self):
        self.assertEqual(await self.set_password(await self.link()), 204)
        current_status, _, current_token = await self.login(user_agent="Current browser")
        other_status, _, other_token = await self.login(user_agent="Other browser")
        self.assertEqual((current_status, other_status), (200, 200))

        status, listing, _ = await call("GET", "/api/agent/sessions", token=other_token)
        self.assertEqual(status, 200)
        self.assertEqual(len(listing["items"]), 2)
        current = next(item for item in listing["items"] if item["current"])
        other = next(item for item in listing["items"] if not item["current"])
        self.assertEqual(current["userAgent"], "Other browser")
        self.assertEqual(other["userAgent"], "Current browser")
        self.assertEqual(current["ip"], "127.0.0.1")
        self.assertNotIn(current_token, json.dumps(listing))
        self.assertNotIn(other_token, json.dumps(listing))

        status, _, _ = await call(
            "DELETE", f"/api/agent/sessions/{current['sessionId']}", token=other_token)
        self.assertEqual(status, 409)
        self.assertEqual(await self.session(other_token), 200)
        status, _, _ = await call(
            "DELETE", f"/api/agent/sessions/{other['sessionId']}", token=other_token)
        self.assertEqual(status, 204)
        self.assertEqual(await self.session(current_token), 401)
        self.assertEqual(await self.session(other_token), 200)

        status, remaining, _ = await call("GET", "/api/agent/sessions", token=other_token)
        self.assertEqual(status, 200)
        self.assertEqual(len(remaining["items"]), 1)
        self.assertTrue(remaining["items"][0]["current"])

        outsider_id = await self.add_agent("other-agent@example.com", "+919876543211")
        outsider_link = await self.link(outsider_id)
        self.assertEqual(await self.set_password(outsider_link), 204)
        outsider_token = (await self.login(email="other-agent@example.com"))[2]
        status, _, _ = await call(
            "DELETE", f"/api/agent/sessions/{remaining['items'][0]['sessionId']}",
            token=outsider_token)
        self.assertEqual(status, 404)
        self.assertEqual(await self.session(other_token), 200)

    async def listed(self):
        status, body = await admin("GET", "/api/auth/agents")
        self.assertEqual(status, 200)
        return next(item for item in body["items"] if item["id"] == str(self.id))

    async def test_first_password_date_survives_resets_and_invitations(self):
        self.assertIsNone((await self.listed())["passwordSetAt"])
        token = await self.link()
        self.assertIsNone((await self.listed())["passwordSetAt"])
        self.assertEqual(await self.set_password(token), 204)
        first = (await self.listed())["passwordSetAt"]
        self.assertIsNotNone(first)
        stored = await self.pool.fetchval("SELECT first_set_at FROM agent_credentials")
        self.assertNotIn(first.encode(), stored)

        self.assertEqual(await self.reset_password(await self.reset_link(), "a reset password"), 204)
        self.assertEqual((await self.listed())["passwordSetAt"], first)
        token = await self.link()
        self.assertEqual((await self.listed())["passwordSetAt"], first)
        self.assertEqual(await self.set_password(token, "a replacement password"), 204)
        self.assertEqual((await self.listed())["passwordSetAt"], first)
        # Other admin changes answer with the same date.
        status, body = await admin("PATCH", f"/api/auth/agents/{self.id}/status", {"status": "Inactive"})
        self.assertEqual((status, body["passwordSetAt"]), (200, first))

    async def test_passwords_from_before_the_date_was_recorded_stay_undated(self):
        self.assertEqual(await self.set_password(await self.link()), 204)
        # As the migration leaves an existing credential.
        await self.pool.execute("UPDATE agent_credentials SET first_set_at=NULL")
        self.assertIsNone((await self.listed())["passwordSetAt"])
        self.assertEqual((await self.login())[0], 200)
        self.assertEqual(await self.reset_password(await self.reset_link(), "a reset password"), 204)
        self.assertIsNone((await self.listed())["passwordSetAt"])
        self.assertEqual(await self.set_password(await self.link(), "a replacement password"), 204)
        self.assertIsNone((await self.listed())["passwordSetAt"])
        self.assertEqual((await self.login("a replacement password"))[0], 200)

    async def test_expired_and_replaced_links(self):
        first = await self.link()
        second = await self.link()
        self.assertEqual(await self.set_password(first), 400)
        async with self.pool.acquire() as conn:
            row = await conn.fetchrow("SELECT * FROM agent_invitations")
            data = decrypt("agent_invitations", row)
            await update_record(conn, "agent_invitations", row["id"], {**data, "expiresAt": stamp(now())})
        self.assertEqual(await self.set_password(second), 400)
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM agent_credentials"), 0)

    async def test_admin_sees_only_current_unused_invitation_deadlines(self):
        self.assertFalse((await self.listed())["invitationExpired"])
        self.assertFalse((await self.listed())["invitationExpiringSoon"])

        await self.link()
        self.assertFalse((await self.listed())["invitationExpired"])
        self.assertFalse((await self.listed())["invitationExpiringSoon"])
        async with self.pool.acquire() as conn:
            row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1", self.id)
            data = decrypt("agent_invitations", row)
            await update_record(conn, "agent_invitations", self.id,
                                {**data, "expiresAt": stamp(now() + timedelta(hours=12))})
        self.assertTrue((await self.listed())["invitationExpiringSoon"])

        # Replacing the near-expiry link resets the warning window.
        await self.link()
        self.assertFalse((await self.listed())["invitationExpiringSoon"])
        async with self.pool.acquire() as conn:
            row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1", self.id)
            data = decrypt("agent_invitations", row)
            # Simulate an existing invitation row from before link purposes were stored.
            data.pop("linkType", None)
            await update_record(conn, "agent_invitations", self.id,
                                {**data, "expiresAt": stamp(now())})
        listed = await self.listed()
        self.assertTrue(listed["invitationExpired"])
        self.assertIsNotNone(listed["invitationExpiresAt"])

        invitation = await self.link()
        self.assertFalse((await self.listed())["invitationExpired"])
        self.assertFalse((await self.listed())["invitationExpiringSoon"])
        self.assertEqual(await self.set_password(invitation), 204)
        self.assertFalse((await self.listed())["invitationExpired"])
        self.assertFalse((await self.listed())["invitationExpiringSoon"])
        self.assertIsNone((await self.listed())["invitationExpiresAt"])

        await self.reset_link()
        self.assertIsNone((await self.listed())["invitationExpiresAt"])
        self.assertFalse((await self.listed())["invitationExpiringSoon"])
        async with self.pool.acquire() as conn:
            row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1", self.id)
            data = decrypt("agent_invitations", row)
            await update_record(conn, "agent_invitations", self.id,
                                {**data, "expiresAt": stamp(now())})
        self.assertFalse((await self.listed())["invitationExpired"])
        self.assertFalse((await self.listed())["invitationExpiringSoon"])

    async def test_resend_resets_password_and_ends_sessions(self):
        session = await self.signed_in()
        token = await self.link()
        # Until the new link is used, the current password still works.
        self.assertEqual(await self.session(session), 200)
        self.assertEqual(await self.set_password(token, "a replacement password"), 204)
        self.assertEqual(await self.session(session), 401)
        self.assertEqual((await self.login())[0], 401)
        self.assertEqual((await self.login("a replacement password"))[0], 200)

    async def test_password_reset_is_one_time_expires_and_ends_sessions(self):
        session = await self.signed_in()
        token = await self.reset_link()
        row = await self.pool.fetchrow("SELECT * FROM agent_invitations WHERE id=$1", self.id)
        self.assertEqual(bytes(row["token_hash"]), lookup("agent-reset", token))
        self.assertEqual(await self.reset_password(token, "a replacement password"), 204)
        self.assertEqual(await self.reset_password(token, "another replacement password"), 400)
        self.assertEqual(await self.session(session), 401)
        self.assertEqual((await self.login())[0], 401)
        self.assertEqual((await self.login("a replacement password"))[0], 200)

    async def test_signed_in_agent_can_change_password_and_all_sessions_end(self):
        first_session = await self.signed_in()
        second_session = (await self.login())[2]
        reset_token = await self.reset_link()

        status, body, cleared_cookie = await self.change_password(first_session)
        self.assertEqual((status, body, cleared_cookie), (204, None, None))
        self.assertEqual(await self.session(first_session), 401)
        self.assertEqual(await self.session(second_session), 401)
        self.assertEqual(await self.reset_password(reset_token), 400)
        self.assertEqual((await self.login())[0], 401)
        self.assertEqual((await self.login("a changed agent password"))[0], 200)

    async def test_password_change_requires_current_password_and_preserves_password_on_failure(self):
        session = await self.signed_in()
        status, body, _ = await self.change_password(session, current="wrong password")
        self.assertEqual((status, body["detail"]), (401, "The current password is incorrect."))
        self.assertEqual(await self.session(session), 200)
        self.assertEqual((await self.login())[0], 200)
        self.assertEqual((await self.login("a changed agent password"))[0], 401)

    async def test_password_change_applies_existing_password_rules(self):
        session = await self.signed_in()
        for password, detail in (
            ("short", agent_auth.BAD_PASSWORD),
            ("PASSWORD", agent_auth.COMMON_PASSWORD_ERROR),
        ):
            status, body, _ = await self.change_password(session, new=password)
            self.assertEqual((status, body["detail"]), (422, detail))
        self.assertEqual(await self.session(session), 200)
        self.assertEqual((await self.login())[0], 200)

    async def test_password_change_requires_an_active_agent_session(self):
        self.assertEqual((await call(
            "POST", "/api/agent/change-password",
            {"currentPassword": PASSWORD, "newPassword": "a changed agent password"}))[0], 401)
        session = await self.signed_in()
        self.assertEqual((await self.change_password(session, intent="admin"))[0], 403)
        self.assertEqual((await self.change_password(session, origin="https://elsewhere.example"))[0], 403)

    async def test_password_minimum_is_eight_characters_to_set_and_reset(self):
        for path, link in (("/api/agent/set-password", self.link),
                           ("/api/agent/reset-password", self.reset_link)):
            token = await link()
            status, body, _ = await call("POST", path, {"token": token, "password": "a" * 7})
            self.assertEqual((status, body["detail"]), (422, "Use a password of 8 to 1024 characters."), path)
            self.assertEqual((await call("POST", path, {"token": token, "password": "b" * 8}))[0], 204, path)
            self.assertEqual((await self.login("b" * 8))[0], 200, path)

    async def test_common_passwords_are_rejected_when_setting_and_resetting(self):
        for path, link in (("/api/agent/set-password", self.link),
                           ("/api/agent/reset-password", self.reset_link)):
            token = await link()
            status, body, _ = await call(
                "POST", path, {"token": token, "password": "12345678"})
            self.assertEqual(
                (status, body["detail"]),
                (422, agent_auth.COMMON_PASSWORD_ERROR),
                path,
            )
            status, body, _ = await call(
                "POST", path, {"token": token, "password": "PASSWORD"})
            self.assertEqual(
                (status, body["detail"]),
                (422, agent_auth.COMMON_PASSWORD_ERROR),
                path,
            )
            self.assertEqual((await call(
                "POST", path, {"token": token, "password": "a strong agent password"}))[0], 204, path)

    async def test_rejected_common_reset_password_does_not_change_existing_password(self):
        await self.signed_in()
        token = await self.reset_link()
        status, body, _ = await call(
            "POST", "/api/agent/reset-password",
            {"token": token, "password": "password"})
        self.assertEqual(
            (status, body["detail"]),
            (422, agent_auth.COMMON_PASSWORD_ERROR),
        )
        self.assertEqual((await self.login(PASSWORD))[0], 200)
        self.assertEqual((await self.reset_password(token, "a replacement password")), 204)

    async def test_expired_password_reset_link_is_rejected(self):
        await self.signed_in()
        token = await self.reset_link()
        async with self.pool.acquire() as conn:
            row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1", self.id)
            data = decrypt("agent_invitations", row)
            await update_record(conn, "agent_invitations", self.id,
                                {**data, "expiresAt": stamp(now())})
        self.assertEqual(await self.reset_password(token), 400)

    async def test_password_reset_reply_is_neutral_and_inactive_agents_get_no_link(self):
        await self.signed_in()
        active = await self.request_reset(EMAIL)
        missing = await self.request_reset("nobody@example.com")
        self.assertEqual(active[:2], missing[:2])
        self.assertEqual(active[0], 202)
        self.assertEqual(self.reset_send.await_count, 1)
        token = re.search(
            re.escape(BASE) + r"/portals/agent-reset-password#token=([\w-]+)",
            self.reset_send.await_args.args[1].get_body(("plain",)).get_content()).group(1)
        await self.set_status("Inactive")
        inactive = await self.request_reset(EMAIL)
        self.assertEqual(inactive[:2], active[:2])
        self.assertEqual(self.reset_send.await_count, 1)
        self.assertEqual(await self.reset_password(token), 400)

    async def test_password_reset_requests_are_rate_limited(self):
        statuses = [(await self.request_reset("nobody@example.com"))[0] for _ in range(11)]
        self.assertEqual(statuses, [202] * 10 + [429])

    async def test_inactive_agents(self):
        session = await self.signed_in()
        token = await self.link()
        await self.set_status("Inactive")
        self.assertIsNone(await self.pool.fetchval("SELECT token_hash FROM auth_sessions WHERE agent_id=$1", self.id))
        await self.set_status("Active")
        # Reactivating does not bring back the session or the link.
        self.assertEqual(await self.session(session), 401)
        self.assertEqual(await self.set_password(token), 400)
        self.assertEqual((await self.login())[0], 200)
        await self.set_status("Inactive")
        self.assertEqual((await self.login())[0], 401)
        status, body = await self.invite()
        self.assertEqual((status, body["detail"]), (409, agents.CANNOT_SEND["status"]))

    async def test_email_change_invalidates_the_link(self):
        token = await self.link()
        details = {"name": "Asha", "dateOfBirth": "1990-05-20", "pincode": "560001",
                   "addressLine1": "1 Main Road", "email": EMAIL, "mobileCountry": "in",
                   "mobile": "+919876543210"}
        place = {"city": "Bengaluru", "state": "Karnataka", "country": "India"}
        with patch.object(agents, "lookup_pincode", AsyncMock(return_value=place)):
            self.assertEqual((await admin("PUT", f"/api/auth/agents/{self.id}", details))[0], 200)
            self.assertIsNotNone(await self.pool.fetchval("SELECT token_hash FROM agent_invitations"))
            self.assertEqual((await admin("PUT", f"/api/auth/agents/{self.id}",
                                          {**details, "email": "new@example.com"}))[0], 200)
        self.assertEqual(await self.set_password(token), 400)

    async def test_reasons_nothing_can_be_sent(self):
        async def reason():
            status, body = await self.invite()
            self.assertEqual(status, 409)
            return body["detail"]

        template = "/api/auth/templates/agent_invitation/email"
        await admin("PUT", template + "/active", {"active": False})
        self.assertEqual(await reason(), agents.CANNOT_SEND["template_inactive"])
        await admin("PUT", template + "/active", {"active": True})
        with patch.dict(os.environ, {"SMTP_HOST": ""}):
            self.assertEqual(await reason(), agents.CANNOT_SEND["email"])
        for address in ("", "http://hablar.example", "https://hablar.example?x=1"):
            with patch.dict(os.environ, {"PUBLIC_APP_URL": address}):
                self.assertEqual(await reason(), agents.CANNOT_SEND["address"], address)
        self.send.assert_not_awaited()
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM agent_invitations"), 0)

        self.send.side_effect = smtplib.SMTPRecipientsRefused({EMAIL: (550, b"no")})
        with self.assertLogs("hablar.agents"):
            status, body = await self.invite()
        self.assertEqual((status, body["sent"]), (200, False))
        self.assertNotIn(EMAIL, body["message"])
        self.assertIsNone((await admin("GET", "/api/auth/agents"))[1]["items"][0]["lastInvitedAt"])

    async def test_test_send_uses_a_link_that_does_not_work(self):
        default = DEFAULT_TEMPLATES["agent_invitation", "email"]
        with patch("message_templates.send_email", AsyncMock()) as send:
            status, body = await admin("POST", "/api/auth/templates/agent_invitation/email/test",
                                       {"subject": default.subject, "text": default.text,
                                        "html": default.html, "recipient": "me@example.com"})
        self.assertEqual((status, body["sent"]), (200, True), body)
        self.assertIn(f"{BASE}/portals/agent-set-password#token=sample",
                      send.await_args.args[1].get_body(("plain",)).get_content())
        self.assertEqual(await self.set_password("sample"), 400)

    async def test_roles_are_separate(self):
        session = await self.signed_in()
        # An agent session is refused by every admin operation, under either cookie name.
        operations = (("GET", "/api/auth/session"), ("GET", "/api/auth/logs"), ("GET", "/api/auth/agents"),
                      ("POST", f"/api/auth/agents/{self.id}/invitation"), ("GET", "/api/auth/templates"),
                      ("GET", "/api/auth/settings/email"), ("POST", "/api/auth/activity"))
        for cookie in ("hablar_admin", agent_auth.COOKIE):
            for method, path in operations:
                status, _, _ = await call(method, path, token=session, intent="admin", cookie=cookie)
                self.assertEqual(status, 401, (cookie, path))
        self.assertEqual(await self.session(session), 200)
        # And the admin session is not an agent session, under either cookie name.
        for cookie in ("hablar_admin", agent_auth.COOKIE):
            status, _, _ = await call("GET", "/api/agent/session", token=settings_tests.TOKEN, cookie=cookie)
            self.assertEqual(status, 401, cookie)
        self.assertEqual((await admin("GET", "/api/auth/session"))[0], 200)
        # Writes need the matching intent and this site's origin.
        for options in ({"intent": "admin"}, {"origin": "https://elsewhere.example"}):
            self.assertEqual((await self.login(**options))[0], 403, options)
        self.assertEqual((await admin("POST", f"/api/auth/agents/{self.id}/invitation", intent=False))[0], 403)
        self.assertEqual((await admin("POST", f"/api/auth/agents/{self.id}/invitation", token=None))[0], 401)

    async def test_errors_do_not_reveal_accounts_and_attempts_are_throttled(self):
        await self.signed_in()
        await self.add_agent("never@example.com", "+919876543211")
        replies = [await self.login("wrong password"), await self.login(email="never@example.com"),
                   await self.login(email="nobody@example.com")]
        self.assertEqual({(status, body["detail"]) for status, body, _ in replies},
                         {(401, agent_auth.BAD_LOGIN)})
        statuses = [(await self.login("wrong password", email="guess@example.com"))[0] for _ in range(11)]
        self.assertEqual(statuses, [401] * 10 + [429])
        # The agent buckets leave the superadmin's sign-in untouched.
        with patch("admin_auth.check_password", AsyncMock(return_value=False)):
            status, _, _ = await call("POST", "/api/auth/login",
                                      {"email": "guess@example.com", "password": "x"}, intent="admin")
        self.assertEqual(status, 401)
        self.assertEqual([await self.set_password("guessed") for _ in range(11)], [400] * 10 + [429])

    async def request_code(self, identifier=EMAIL):
        return await call("POST", "/api/agent/sign-in-code-requests", {"identifier": identifier})

    async def code_login(self, code, identifier=EMAIL, **extra):
        return await call("POST", "/api/agent/code-login",
                          {"identifier": identifier, "code": code, **extra})

    async def new_code(self, identifier=EMAIL):
        """Skip the resend wait, ask for a code and return it from the email."""
        await self.pool.execute("UPDATE agent_sign_in_codes SET sent_at=NULL")
        status, body, _ = await self.request_code(identifier)
        self.assertEqual((status, body["message"]), (202, agent_auth.CODE_REPLY), body)
        message = self.reset_send.await_args.args[1]
        self.assertEqual(message["To"], EMAIL)
        return re.search(r"sign-in code is (\d{6})",
                         message.get_body(("plain",)).get_content()).group(1)

    async def ready(self):
        self.assertEqual(await self.set_password(await self.link()), 204)

    @staticmethod
    def wrong(code):
        return f"{(int(code) + 1) % 1_000_000:06d}"

    async def test_code_sign_in_works_once_and_is_stored_as_a_digest(self):
        await self.ready()
        code = await self.new_code()
        row = await self.pool.fetchrow("SELECT * FROM agent_sign_in_codes")
        self.assertEqual(bytes(row["code_digest"]), agent_auth.code_digest(self.id, code))
        status, body, token = await self.code_login(code)
        self.assertEqual((status, body["name"]), (200, "Asha"))
        self.assertEqual(await self.session(token), 200)
        self.assertEqual((await self.code_login(code))[:2], (401, {"detail": agent_auth.BAD_CODE}))
        status, logs, _ = await call("GET", "/api/auth/logs", token=settings_tests.TOKEN,
                                     cookie="hablar_admin")
        mine = next(item for item in logs["items"] if item["userName"] == "Asha (Agent)")
        self.assertEqual([e["event"] for e in mine["events"]], ["login"])
        for secret in (code, EMAIL):
            self.assertNotIn(f'"{secret}"', json.dumps(logs))

    async def test_mobile_lookup_emails_the_code(self):
        await self.ready()
        for number in ("+919876543210", "98765 43210", "09876543210", "91-9876543210", "0091 9876543210"):
            await self.pool.execute("DELETE FROM agent_sign_in_codes")
            await self.pool.execute("DELETE FROM auth_throttle_attempts")
            code = await self.new_code(number)
            self.assertEqual((await self.code_login(code, number))[0], 200, number)
        # A code asked for by mobile also works against the email, being the same account.
        self.assertEqual((await self.code_login(await self.new_code("9876543210")))[0], 200)
        self.assertEqual((await self.request_code("12345"))[:2],
                         (422, {"detail": agent_auth.BAD_IDENTIFIER}))

    async def test_expired_and_replaced_codes(self):
        await self.ready()
        first = await self.new_code()
        second = await self.new_code("9876543210")
        if first != second:
            self.assertEqual((await self.code_login(first))[0], 401)
        await self.pool.execute("UPDATE agent_sign_in_codes SET expires_at=now()-interval '1 second' "
                                "WHERE code_digest IS NOT NULL")
        self.assertEqual((await self.code_login(second))[0], 401)

    async def test_wrong_code_attempts_lock_the_code(self):
        await self.ready()
        code = await self.new_code()
        for _ in range(agent_auth.MAX_ATTEMPTS):
            self.assertEqual((await self.code_login(self.wrong(code)))[0], 401)
        self.assertEqual((await self.code_login(code))[0], 401)
        self.assertEqual((await self.code_login(await self.new_code()))[0], 200)

    async def test_code_resend_limits_are_the_same_for_unknown_accounts(self):
        await self.ready()
        for identifier in (EMAIL, "nobody@example.com"):
            self.assertEqual((await self.request_code(identifier))[0], 202)
            status, body, _ = await self.request_code(identifier)
            self.assertEqual(status, 429)
            self.assertIn("seconds", body["detail"])
            for _ in range(agent_auth.MAX_SENDS_PER_WINDOW - 1):
                await self.pool.execute("UPDATE agent_sign_in_codes SET sent_at=NULL")
                self.assertEqual((await self.request_code(identifier))[0], 202)
            await self.pool.execute("UPDATE agent_sign_in_codes SET sent_at=NULL")
            self.assertEqual((await self.request_code(identifier))[:2],
                             (429, {"detail": agent_auth.TOO_MANY_CODES}))
        self.assertEqual(self.reset_send.await_count, agent_auth.MAX_SENDS_PER_WINDOW)

    async def test_code_attempts_are_throttled(self):
        statuses = [(await self.code_login("000000", "nobody@example.com"))[0] for _ in range(11)]
        self.assertEqual(statuses, [401] * 10 + [429])

    async def test_unknown_inactive_and_passwordless_accounts_get_no_code(self):
        await self.add_agent("never@example.com", "+919876543211")
        await self.ready()
        code = await self.new_code()
        sent = self.reset_send.await_count
        await self.set_status("Inactive")
        replies = [await self.request_code(value) for value in
                   ("nobody@example.com", "never@example.com", "+919876543211", "9876543210")]
        self.assertEqual({(status, body["message"]) for status, body, _ in replies},
                         {(202, agent_auth.CODE_REPLY)})
        self.assertEqual(self.reset_send.await_count, sent)
        self.assertEqual((await self.code_login(code))[0], 401)
        await self.set_status("Active")
        # Reactivating does not bring the code back.
        self.assertEqual((await self.code_login(code))[0], 401)

    async def test_password_change_cancels_a_pending_code(self):
        await self.ready()
        code = await self.new_code()
        self.assertEqual(await self.reset_password(await self.reset_link(), "a replacement password"), 204)
        self.assertEqual((await self.code_login(code))[0], 401)

    async def test_no_code_when_the_template_is_off_or_email_is_not_set_up(self):
        await self.ready()
        template = "/api/auth/templates/agent_sign_in_code/email"
        await admin("PUT", template + "/active", {"active": False})
        for identifier in (EMAIL, "nobody@example.com"):
            self.assertEqual((await self.request_code(identifier))[0], 503)
        await admin("PUT", template + "/active", {"active": True})
        with patch.dict(os.environ, {"SMTP_HOST": ""}):
            self.assertEqual((await self.request_code())[0], 503)
        self.reset_send.assert_not_awaited()

    async def test_remembered_and_normal_session_lifetimes(self):
        await self.ready()
        for remember, lifetime, idle in ((False, 28800, 1800), (True, 30 * 86400, 30 * 86400)):
            for method in ("password", "code"):
                await self.pool.execute("UPDATE auth_sessions SET token_hash=NULL")
                if method == "password":
                    status, _, token = await call("POST", "/api/agent/login", {
                        "email": EMAIL, "password": PASSWORD, "remember": remember})
                else:
                    status, _, token = await self.code_login(await self.new_code(), remember=remember)
                self.assertEqual(status, 200)
                data = decrypt("auth_sessions", await self.pool.fetchrow(
                    "SELECT * FROM auth_sessions WHERE token_hash=$1", lookup("agent-session", token)))
                start = instant(data["start_time"])
                self.assertEqual(instant(data["absolute_deadline"]) - start, timedelta(seconds=lifetime))
                self.assertEqual(instant(data["idle_deadline"]) - start, timedelta(seconds=idle))
                with patch.object(agent_auth, "now", lambda: start + timedelta(seconds=1801)):
                    self.assertEqual(await self.session(token), 200 if remember else 401)

    async def test_remembered_sessions_end_like_any_other(self):
        await self.ready()

        async def remembered(password=PASSWORD):
            status, _, token = await call("POST", "/api/agent/login",
                                          {"email": EMAIL, "password": password, "remember": True})
            self.assertEqual(status, 200)
            return token

        token = await remembered()
        self.assertEqual((await call("POST", "/api/agent/logout", token=token))[0], 204)
        self.assertEqual(await self.session(token), 401)
        token = await remembered()
        await self.set_status("Inactive")
        await self.set_status("Active")
        self.assertEqual(await self.session(token), 401)
        token = await remembered()
        self.assertEqual(await self.set_password(await self.link(), "a second password"), 204)
        self.assertEqual(await self.session(token), 401)
        token = await remembered("a second password")
        self.assertEqual(await self.reset_password(await self.reset_link(), "a third password"), 204)
        self.assertEqual(await self.session(token), 401)

    async def test_reconciliation_keeps_live_agent_sessions(self):
        session = await self.signed_in()
        await reconcile(self.pool)
        self.assertEqual(await self.session(session), 200)


if __name__ == "__main__":
    unittest.main()
