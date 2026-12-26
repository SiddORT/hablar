"""SMTP and SMS settings in an isolated PostgreSQL schema. Test data only; no email is sent."""
import json
import os
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import asyncpg

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import admin_auth
import communication_settings
import fastapi_app
from auth_crypto import decrypt, lookup
from auth_store import insert_record, now, stamp
from migrate import CONVERSIONS

MIGRATIONS = Path(__file__).resolve().parents[3] / "lib/db/drizzle"
ORIGIN = "https://testserver"
TOKEN = "disposable-settings-token"
ENVIRONMENT = {
    "SMTP_HOST": "env.example.com", "SMTP_PORT": "587", "SMTP_USERNAME": "env-user",
    "SMTP_PASSWORD": "env-password", "SMTP_FROM_EMAIL": "env@example.com",
    "ADMIN_NOTIFICATION_EMAIL": "env-admin@example.com",
}
EMAIL = {"host": "smtp.saved.example.com", "port": 465, "username": "saved-user",
         "password": " saved password ", "fromAddress": "hello@saved.example.com",
         "adminAddress": "admin@saved.example.com"}
SMS = {"providerName": "Example SMS", "apiUrl": "https://sms.example.com/v1/send",
       "apiKey": "saved-api-key", "apiSecret": "saved-api-secret", "senderId": "HABLAR"}


async def call(method, path, body=None, *, token=TOKEN, intent=True, origin=ORIGIN):
    raw = json.dumps(body).encode() if body is not None else b""
    headers = [(b"host", b"testserver"), (b"content-type", b"application/json")]
    if token:
        headers.append((b"cookie", f"{admin_auth.COOKIE}={token}".encode()))
    if intent:
        headers.append((b"x-hablar-intent", b"admin"))
    if origin:
        headers.append((b"origin", origin.encode()))
    scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
             "method": method, "scheme": "https", "path": path, "raw_path": path.encode(),
             "query_string": b"", "root_path": "", "headers": headers,
             "client": ("127.0.0.1", 12345), "server": ("testserver", 443)}
    messages = []

    async def receive():
        return {"type": "http.request", "body": raw, "more_body": False}

    async def send(message):
        messages.append(message)

    try:
        await fastapi_app.app(scope, receive, send)
    except Exception:
        # A deliberately injected failure is re-raised after the 500 response.
        if not any(m.get("status") == 500 for m in messages):
            raise
    status = next(m["status"] for m in messages if m["type"] == "http.response.start")
    content = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    try:
        return status, json.loads(content)
    except ValueError:
        return status, None


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class CommunicationSettingsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "communication_check_" + uuid.uuid4().hex
        args = fastapi_app._database_connection_args(os.environ["DATABASE_URL"])
        self.admin = await asyncpg.connect(**args)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        # No "public" on the path: a missing table must never reach real records.
        args["server_settings"]["search_path"] = self.schema
        self.pool = await asyncpg.create_pool(**args, min_size=1, max_size=3)
        async with self.pool.acquire() as conn:
            for path in sorted(MIGRATIONS.glob("*.sql")):
                await conn.execute(path.read_text())
                if path.name in CONVERSIONS:
                    await CONVERSIONS[path.name](conn)
            await self.sign_in(conn)
        previous = getattr(fastapi_app.app.state, "db_pool", None)
        fastapi_app.app.state.db_pool = self.pool
        self.addCleanup(setattr, fastapi_app.app.state, "db_pool", previous)
        env = patch.dict(os.environ, {**ENVIRONMENT, "AUTH_COOKIE_SECURE": "true"})
        env.start()
        self.addCleanup(env.stop)
        limit = patch.object(fastapi_app.limiter, "enabled", False)
        limit.start()
        self.addCleanup(limit.stop)

    async def sign_in(self, conn):
        role, user, session = (uuid.uuid4() for _ in range(3))
        await insert_record(conn, "roles", role, {"label": "superadmin"},
                            id=role, lookup_hash=lookup("role", "superadmin"))
        await insert_record(conn, "users", user, {"enabled": True, "display_name": "Meera"},
                            id=user, role_id=role, email_lookup_hash=lookup("email", str(user)))
        later = stamp(now().replace(year=now().year + 1))
        await insert_record(conn, "auth_sessions", session, {
            "start_time": stamp(now()), "last_activity": stamp(now()), "idle_deadline": later,
            "absolute_deadline": later, "login_event_id": str(uuid.uuid4())},
            id=session, user_id=user, token_hash=lookup("session", TOKEN))

    async def asyncTearDown(self):
        await self.pool.close()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def events(self):
        rows = await self.pool.fetch("SELECT * FROM auth_audit")
        return [decrypt("auth_audit", row) for row in rows]

    async def configuration(self):
        return await communication_settings.load_email_configuration(self.pool)

    async def test_access_control(self):
        for path, body in (("/api/auth/settings/email", EMAIL), ("/api/auth/settings/sms", SMS)):
            self.assertEqual((await call("GET", path, token=None))[0], 401)
            self.assertEqual((await call("GET", path, token="wrong"))[0], 401)
            self.assertEqual((await call("PUT", path, body, token=None))[0], 401)
            self.assertEqual((await call("PUT", path, body, intent=False))[0], 403)
            self.assertEqual((await call("PUT", path, body, origin="https://elsewhere.example"))[0], 403)
        self.assertEqual(await self.events(), [])
        for table in ("smtp_settings", "sms_settings"):
            self.assertEqual(await self.pool.fetchval(f"SELECT count(*) FROM {table}"), 0)

    async def test_email_secrets_are_write_only_encrypted_and_retained(self):
        path = "/api/auth/settings/email"
        status, before = await call("GET", path)
        self.assertEqual((status, before["source"], before["passwordSet"]), (200, "environment", False))
        self.assertNotIn("env", json.dumps(before).replace("environment", ""))
        self.assertEqual((await call("PUT", path, {**EMAIL, "password": ""}))[0], 422)

        status, saved = await call("PUT", path, EMAIL)
        self.assertEqual((status, saved["source"], saved["passwordSet"]), (200, "saved", True))
        self.assertNotIn("password", saved)
        self.assertNotIn(EMAIL["password"], json.dumps(saved) + json.dumps((await call("GET", path))[1]))

        row = await self.pool.fetchrow("SELECT * FROM smtp_settings")
        stored = b" ".join(bytes(v) for v in row.values() if isinstance(v, bytes))
        for value in (b"saved-user", b"saved password", b"hello@", b"admin@"):
            self.assertNotIn(value, stored)

        status, _ = await call("PUT", path, {**EMAIL, "password": "", "port": 587,
                                             "host": EMAIL["host"].upper()})
        self.assertEqual(status, 200)
        self.assertEqual((await self.configuration())[0].password, EMAIL["password"])

        status, refused = await call("PUT", path, {**EMAIL, "password": "", "host": "other.example.com"})
        self.assertEqual((status, refused["detail"]), (422, "Enter the password again for the new SMTP host."))
        self.assertEqual((await self.configuration())[0].host, EMAIL["host"].upper())
        self.assertEqual((await call("PUT", path, {**EMAIL, "host": "other.example.com",
                                                   "password": "next"}))[0], 200)
        self.assertEqual((await self.configuration())[0].password, "next")

        events = await self.events()
        self.assertEqual([e["event"] for e in events], ["email_settings_updated"] * 3)
        for secret in (EMAIL["password"], "saved-user", "saved.example.com"):
            self.assertNotIn(secret, json.dumps(events))

    async def test_sms_secrets_are_write_only_encrypted_and_retained(self):
        path = "/api/auth/settings/sms"
        self.assertEqual((await call("GET", path))[1]["apiKeySet"], False)
        self.assertEqual((await call("PUT", path, {**SMS, "apiKey": ""}))[0], 422)
        status, saved = await call("PUT", path, {**SMS, "apiSecret": ""})
        self.assertEqual((status, saved["apiKeySet"], saved["apiSecretSet"]), (200, True, False))
        self.assertEqual((await call("PUT", path, SMS))[1]["apiSecretSet"], True)
        first = await self.pool.fetchrow("SELECT * FROM sms_settings")
        status, kept = await call("PUT", path, {**SMS, "apiKey": "", "apiSecret": "", "providerName": "Other"})
        self.assertEqual((status, kept["providerName"], kept["apiSecretSet"]), (200, "Other", True))
        row = await self.pool.fetchrow("SELECT * FROM sms_settings")
        self.assertEqual((row["api_key"], row["api_secret"]), (first["api_key"], first["api_secret"]))
        stored = b" ".join(bytes(v) for v in row.values() if isinstance(v, bytes))
        for value in (b"saved-api", b"HABLAR"):
            self.assertNotIn(value, stored)
        for response in (kept, (await call("GET", path))[1]):
            self.assertNotIn("saved-api", json.dumps(response))
        events = await self.events()
        self.assertEqual([e["event"] for e in events], ["sms_settings_updated"] * 3)
        self.assertNotIn("saved-api", json.dumps(events))

    async def test_validation_never_echoes_input(self):
        cases = [("email", EMAIL, change) for change in (
            {"host": "https://smtp.example.com"}, {"host": "two words"}, {"port": 0}, {"port": 65536},
            {"username": " "}, {"username": "a\nb"}, {"fromAddress": "nope"},
            {"adminAddress": "Name <a@example.com>"}, {"extra": "x"})]
        cases += [("sms", SMS, change) for change in (
            {"providerName": " "}, {"apiUrl": "http://sms.example.com"}, {"apiUrl": "not a url"},
            {"apiUrl": "https://user:pw@sms.example.com"}, {"apiUrl": "https://sms.example.com:99999"},
            {"senderId": ""}, {"apiKey": "x" * 1025})]
        for kind, base, change in cases:
            status, body = await call("PUT", f"/api/auth/settings/{kind}", {**base, **change})
            self.assertEqual(status, 422, change)
            self.assertEqual(list(body), ["detail"])
            self.assertNotIn("saved", json.dumps(body))
        self.assertEqual(await self.events(), [])

    async def test_audit_failure_saves_nothing(self):
        with patch.object(communication_settings, "audit", AsyncMock(side_effect=OSError)):
            self.assertEqual((await call("PUT", "/api/auth/settings/email", EMAIL))[0], 500)
            self.assertEqual((await call("PUT", "/api/auth/settings/sms", SMS))[0], 500)
        for table in ("smtp_settings", "sms_settings"):
            self.assertEqual(await self.pool.fetchval(f"SELECT count(*) FROM {table}"), 0)

    async def test_source_is_saved_or_environment_and_never_mixed(self):
        settings, _ = await self.configuration()
        self.assertEqual((settings.host, settings.admin_recipient), ("env.example.com", "env-admin@example.com"))
        await call("PUT", "/api/auth/settings/email", {**EMAIL, "adminAddress": ""})
        settings, missing = await self.configuration()
        self.assertEqual((settings.host, settings.sender, settings.admin_recipient, missing),
                         (EMAIL["host"], EMAIL["fromAddress"], None, []))

        # Unreadable saved values: no fallback to the environment.
        await self.pool.execute("UPDATE smtp_settings SET password=$1", b"x" * 40)
        with self.assertLogs("hablar.settings", level="ERROR"):
            self.assertEqual(await self.configuration(), (None, ["saved email settings"]))
        await self.pool.execute("DROP TABLE smtp_settings")
        with self.assertLogs("hablar.settings", level="ERROR"):
            self.assertIsNone((await self.configuration())[0])

    async def test_every_email_path_uses_saved_settings_and_failures_keep_records(self):
        await call("PUT", "/api/auth/settings/email", EMAIL)
        signup = {"email": "person@example.com", "consent": True, "termsAccepted": True}
        with patch.object(fastapi_app, "send_email", AsyncMock(side_effect=OSError)) as send:
            self.assertEqual((await call("POST", "/api/waitlist", signup))[0], 201)
        self.assertEqual([c.args[0].host for c in send.await_args_list], [EMAIL["host"]] * 2)
        self.assertEqual(send.await_args_list[1].args[1]["To"], EMAIL["adminAddress"])

        import agents
        agent = {"name": "Asha", "dateOfBirth": "1990-05-20", "pincode": "560001",
                 "addressLine1": "1 Main Road", "email": "asha@example.com", "mobileCountry": "in",
                 "mobile": "+919876543210", "about": "I enjoy listening.", "consent": True}
        place = {"city": "Bengaluru", "state": "Karnataka", "country": "India"}
        with patch.object(agents, "lookup_pincode", AsyncMock(return_value=place)), \
                patch.object(agents, "send_email", AsyncMock(side_effect=OSError)) as send, \
                patch.object(agents.limiter, "enabled", False):
            self.assertEqual((await call("POST", "/api/agents/register", agent))[0], 201)
        self.assertEqual(send.await_args.args[0].host, EMAIL["host"])

        token = "disposable-operator-token-32-bytes-long"
        with patch.dict(os.environ, {"LAUNCH_UPDATE_ADMIN_TOKEN": token}), \
                patch.object(fastapi_app, "send_email", AsyncMock()) as send, \
                patch.object(fastapi_app, "_require_launch_operator"):
            self.assertEqual((await call("POST", "/api/admin/launch-update/send",
                                         {"approval": fastapi_app.LAUNCH_UPDATE_APPROVAL}))[0], 200)
        self.assertEqual(send.await_args.args[0].host, EMAIL["host"])

        # Unreadable settings: signups are still saved and nothing is sent.
        await self.pool.execute("UPDATE smtp_settings SET password=$1", b"x" * 40)
        with patch.object(fastapi_app, "send_email", AsyncMock()) as send, \
                self.assertLogs("hablar.settings", level="ERROR"):
            self.assertEqual((await call("POST", "/api/waitlist",
                                         {**signup, "email": "second@example.com"}))[0], 201)
        send.assert_not_awaited()
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM waitlist_signups"), 2)


if __name__ == "__main__":
    unittest.main()
