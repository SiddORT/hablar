"""SMTP and SMS settings in an isolated PostgreSQL schema. Test data only; no email is sent."""
import json
import os
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import asyncpg

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import admin_auth
import communication_settings
import email_delivery
import fastapi_app
from auth_crypto import decrypt, encrypt_value, lookup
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
EMAIL = {"name": "Primary", "host": "smtp.saved.example.com", "port": 465, "security": "tls",
         "username": "saved-user", "senderName": "HABLAR Team",
         "password": " saved password ", "fromAddress": "hello@saved.example.com",
         "adminAddress": "admin@saved.example.com"}
SMS = {"name": "Primary SMS", "providerName": "Example SMS", "apiUrl": "https://sms.example.com/v1/send",
       "apiKey": "saved-api-key", "apiSecret": "saved-api-secret", "senderId": "HABLAR"}
EMAILS, TEXTS = "/api/auth/settings/email", "/api/auth/settings/sms"
CONFIGURATIONS = "0016_communication_configurations.sql"


async def call(method, path, body=None, *, token=TOKEN, intent=True, origin=ORIGIN,
               include_headers=False):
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
    response_start = next(m for m in messages if m["type"] == "http.response.start")
    status = response_start["status"]
    content = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    try:
        body = json.loads(content)
    except ValueError:
        body = None
    if include_headers:
        response_headers = {name.decode().lower(): value.decode()
                            for name, value in response_start["headers"]}
        return status, body, response_headers
    return status, body


async def verified(pool, registration):
    """An agent registration as if its code had just been emailed."""
    import agents
    address = agents.verification_address(registration["email"])
    await pool.execute(
        "INSERT INTO agent_verifications(email_lookup_hash,code_digest,expires_at,window_started_at,sends) "
        "VALUES($1,$2,now()+interval '5 minutes',now(),1) ON CONFLICT (email_lookup_hash) DO UPDATE "
        "SET code_digest=$2,expires_at=now()+interval '5 minutes',attempts=0",
        address, agents.verification_digest(address, "123456"))
    return {**registration, "code": "123456", "password": "a long agent password"}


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

    async def names(self, table):
        rows = await self.pool.fetch(f"SELECT name,is_default FROM {table} ORDER BY id")
        return [(row["name"], row["is_default"]) for row in rows]

    async def event_names(self):
        return sorted(e["event"] for e in await self.events())

    async def test_access_control(self):
        for base, body in ((EMAILS, EMAIL), (TEXTS, SMS)):
            writes = (("POST", base, body), ("PUT", f"{base}/1", body),
                      ("DELETE", f"{base}/1", None), ("POST", f"{base}/1/default", None))
            self.assertEqual((await call("GET", base, token=None))[0], 401)
            self.assertEqual((await call("GET", base, token="wrong"))[0], 401)
            for method, path, payload in writes:
                self.assertEqual((await call(method, path, payload, token=None))[0], 401)
                self.assertEqual((await call(method, path, payload, token="wrong"))[0], 401)
                self.assertEqual((await call(method, path, payload, intent=False))[0], 403)
                self.assertEqual((await call(method, path, payload,
                                             origin="https://elsewhere.example"))[0], 403)
        self.assertEqual(await self.events(), [])
        for table in ("smtp_settings", "sms_settings"):
            self.assertEqual(await self.pool.fetchval(f"SELECT count(*) FROM {table}"), 0)

    async def test_email_secrets_are_write_only_encrypted_and_retained(self):
        status, before = await call("GET", EMAILS)
        self.assertEqual((status, before), (200, {"source": "environment", "items": []}))
        self.assertEqual((await call("POST", EMAILS, {**EMAIL, "password": ""}))[0], 422)

        status, saved = await call("POST", EMAILS, EMAIL)
        item = saved["items"][0]
        self.assertEqual((status, saved["source"], item["passwordSet"], item["isDefault"]),
                         (200, "saved", True, True))
        self.assertNotIn("password", item)
        self.assertNotIn(EMAIL["password"], json.dumps(saved) + json.dumps((await call("GET", EMAILS))[1]))

        row = await self.pool.fetchrow("SELECT * FROM smtp_settings")
        stored = b" ".join(bytes(v) for v in row.values() if isinstance(v, bytes))
        for value in (b"saved-user", b"saved password", b"hello@", b"admin@"):
            self.assertNotIn(value, stored)

        path = f"{EMAILS}/{item['id']}"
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
        self.assertEqual((await call("PUT", f"{EMAILS}/99", EMAIL))[0], 404)

        events = await self.events()
        self.assertEqual(await self.event_names(),
                         ["email_configuration_created"] + ["email_settings_updated"] * 2)
        for secret in (EMAIL["password"], "saved-user", "saved.example.com"):
            self.assertNotIn(secret, json.dumps(events))

    async def test_sms_secrets_are_write_only_encrypted_and_retained(self):
        self.assertEqual((await call("GET", TEXTS))[1], {"items": []})
        self.assertEqual((await call("POST", TEXTS, {**SMS, "apiKey": ""}))[0], 422)
        status, saved = await call("POST", TEXTS, {**SMS, "apiSecret": ""})
        item = saved["items"][0]
        self.assertEqual((status, item["apiKeySet"], item["apiSecretSet"]), (200, True, False))
        path = f"{TEXTS}/{item['id']}"
        self.assertEqual((await call("PUT", path, SMS))[1]["items"][0]["apiSecretSet"], True)
        first = await self.pool.fetchrow("SELECT * FROM sms_settings")
        status, kept = await call("PUT", path, {**SMS, "apiKey": "", "apiSecret": "", "providerName": "Other"})
        self.assertEqual((status, kept["items"][0]["providerName"], kept["items"][0]["apiSecretSet"]),
                         (200, "Other", True))
        row = await self.pool.fetchrow("SELECT * FROM sms_settings")
        self.assertEqual((row["api_key"], row["api_secret"]), (first["api_key"], first["api_secret"]))

        # A new API address never receives a saved secret.
        moved = {**SMS, "apiUrl": "https://other.example.com/send"}
        for blank in ({"apiKey": ""}, {"apiSecret": ""}):
            self.assertEqual((await call("PUT", path, {**moved, **blank}))[0], 422, blank)
        self.assertEqual((await self.pool.fetchval("SELECT api_url FROM sms_settings")), SMS["apiUrl"])
        self.assertEqual((await call("PUT", path, moved))[0], 200)

        row = await self.pool.fetchrow("SELECT * FROM sms_settings")
        stored = b" ".join(bytes(v) for v in row.values() if isinstance(v, bytes))
        for value in (b"saved-api", b"HABLAR"):
            self.assertNotIn(value, stored)
        for response in (kept, (await call("GET", TEXTS))[1]):
            self.assertNotIn("saved-api", json.dumps(response))
        events = await self.events()
        self.assertEqual(await self.event_names(),
                         ["sms_configuration_created"] + ["sms_settings_updated"] * 3)
        self.assertNotIn("saved-api", json.dumps(events))

    async def test_each_channel_has_exactly_one_default(self):
        for base, table, body, channel in ((EMAILS, "smtp_settings", EMAIL, "email"),
                                           (TEXTS, "sms_settings", SMS, "sms")):
            await call("POST", base, {**body, "name": "First"})
            status, saved = await call("POST", base, {**body, "name": "Second"})
            self.assertEqual([(c["name"], c["isDefault"]) for c in saved["items"]],
                             [("First", True), ("Second", False)])
            second = saved["items"][1]["id"]
            self.assertEqual((await call("POST", f"{base}/99/default"))[0], 404)
            self.assertEqual(await self.names(table), [("First", True), ("Second", False)])
            for _ in range(2):  # repeating it changes and records nothing
                self.assertEqual((await call("POST", f"{base}/{second}/default"))[0], 200)
            self.assertEqual(await self.names(table), [("First", False), ("Second", True)])
            self.assertEqual((await self.event_names()).count(f"{channel}_default_changed"), 1)
            with self.assertRaises(asyncpg.UniqueViolationError):
                await self.pool.execute(f"UPDATE {table} SET is_default=true")

    async def test_delete_non_default_records_and_never_reuses_ids(self):
        for base, table, body, channel, secrets in (
            (EMAILS, "smtp_settings", EMAIL, "email",
             (EMAIL["password"], EMAIL["username"])),
            (TEXTS, "sms_settings", SMS, "sms",
             (SMS["apiKey"], SMS["apiSecret"])),
        ):
            first = (await call("POST", base, {**body, "name": "Default"}))[1]["items"][0]
            second = (await call("POST", base, {**body, "name": "Old setup"}))[1]["items"][1]
            third = (await call("POST", base, {**body, "name": "Spare"}))[1]["items"][2]

            status, rejected = await call("DELETE", f"{base}/{first['id']}")
            self.assertEqual((status, rejected["detail"]),
                             (422, "The default configuration cannot be deleted."))

            status, after_delete = await call("DELETE", f"{base}/{second['id']}")
            self.assertEqual(status, 200)
            self.assertEqual([item["id"] for item in after_delete["items"]],
                             [first["id"], third["id"]])
            self.assertEqual((await call("DELETE", f"{base}/{second['id']}"))[0], 404)
            status, after_highest_delete = await call("DELETE", f"{base}/{third['id']}")
            self.assertEqual(status, 200)
            self.assertEqual([item["id"] for item in after_highest_delete["items"]], [first["id"]])
            recreated = (await call("POST", base, {**body, "name": "New setup"}))[1]["items"][-1]
            self.assertGreater(recreated["id"], third["id"])
            self.assertEqual(await self.names(table), [("Default", True), ("New setup", False)])
            self.assertEqual(await self.pool.fetchval(
                f"SELECT count(*) FROM {table} WHERE id IN ($1,$2)", second["id"], third["id"]), 0)

            events = await self.events()
            delete_events = [event for event in events
                             if event["event"] == f"{channel}_configuration_deleted"]
            self.assertEqual(len(delete_events), 2)
            serialized = json.dumps(delete_events)
            for secret in secrets:
                self.assertNotIn(secret, serialized)
            for name in ("Old setup", "Spare"):
                self.assertNotIn(name, serialized)

    async def test_delivery_uses_only_the_default_configuration(self):
        await call("POST", EMAILS, EMAIL)
        other = {**EMAIL, "name": "Backup", "host": "backup.example.com", "port": 2525,
                 "security": "starttls", "senderName": "HABLAR Support", "password": "backup-password",
                 "fromAddress": "support@backup.example.com", "adminAddress": ""}
        second = (await call("POST", EMAILS, other))[1]["items"][1]["id"]
        self.assertEqual((await self.configuration())[0].host, EMAIL["host"])

        # The change applies to the next send, without a restart.
        await call("POST", f"{EMAILS}/{second}/default")
        settings, _ = await self.configuration()
        self.assertEqual((settings.host, settings.password, settings.sender_name, settings.security,
                          settings.admin_recipient),
                         ("backup.example.com", "backup-password", "HABLAR Support", "starttls", None))

        # An unreadable default never falls back to another configuration or the environment.
        await self.pool.execute("UPDATE smtp_settings SET password=$1 WHERE id=$2", b"x" * 40, second)
        with self.assertLogs("hablar.settings", level="ERROR"):
            self.assertEqual(await self.configuration(), (None, ["saved email settings"]))
        await self.pool.execute("UPDATE smtp_settings SET is_default=false")
        with self.assertLogs("hablar.settings", level="ERROR"):
            self.assertEqual(await self.configuration(), (None, ["saved email settings"]))

    def test_sending_follows_the_security_mode_and_sender_name(self):
        for security, port, used, unused in (("tls", 2465, "SMTP_SSL", "SMTP"),
                                             ("starttls", 465, "SMTP", "SMTP_SSL"),
                                             (None, 465, "SMTP_SSL", "SMTP"),
                                             (None, 587, "SMTP", "SMTP_SSL")):
            settings = email_delivery.EmailSettings(
                "smtp.example.com", port, "user", "password", "from@example.com", None,
                sender_name="HABLAR Support", security=security)
            message = email_delivery.launch_update_message("person@example.com")
            fake = {"SMTP": MagicMock(), "SMTP_SSL": MagicMock()}
            for server in fake.values():
                server.return_value.__enter__.return_value.send_message.return_value = {}
            with patch.multiple(email_delivery.smtplib, **fake):
                email_delivery._send_smtp(settings, message)
            fake[used].assert_called_once()
            fake[unused].assert_not_called()
            self.assertEqual(fake[used].return_value.__enter__.return_value.starttls.called,
                             used == "SMTP")
            self.assertEqual(message["From"], "HABLAR Support <from@example.com>")

    async def test_saving_never_connects_or_sends(self):
        with patch.object(email_delivery.smtplib, "SMTP") as plain, \
                patch.object(email_delivery.smtplib, "SMTP_SSL") as secure:
            saved = (await call("POST", EMAILS, EMAIL))[1]["items"][0]["id"]
            await call("PUT", f"{EMAILS}/{saved}", EMAIL)
            await call("POST", f"{EMAILS}/{saved}/default")
        plain.assert_not_called()
        secure.assert_not_called()

    async def test_validation_never_echoes_input(self):
        cases = [("email", EMAIL, change) for change in (
            {"host": "https://smtp.example.com"}, {"host": "two words"}, {"port": 0}, {"port": 65536},
            {"username": " "}, {"username": "a\nb"}, {"fromAddress": "nope"},
            {"adminAddress": "Name <a@example.com>"}, {"extra": "x"}, {"name": " "}, {"security": "none"},
            {"senderName": " "}, {"senderName": "a\r\nBcc: x@example.com"})]
        cases += [("sms", SMS, change) for change in (
            {"providerName": " "}, {"apiUrl": "http://sms.example.com"}, {"apiUrl": "not a url"},
            {"apiUrl": "https://user:pw@sms.example.com"}, {"apiUrl": "https://sms.example.com:99999"},
            {"senderId": ""}, {"apiKey": "x" * 1025}, {"name": ""})]
        for kind, base, change in cases:
            status, body = await call("POST", f"/api/auth/settings/{kind}", {**base, **change})
            self.assertEqual(status, 422, change)
            self.assertEqual(list(body), ["detail"])
            self.assertNotIn("saved-", json.dumps(body))
        self.assertEqual(await self.events(), [])

    async def test_audit_failure_saves_nothing(self):
        with patch.object(communication_settings, "audit", AsyncMock(side_effect=OSError)):
            self.assertEqual((await call("POST", EMAILS, EMAIL))[0], 500)
            self.assertEqual((await call("POST", TEXTS, SMS))[0], 500)
        for table in ("smtp_settings", "sms_settings"):
            self.assertEqual(await self.pool.fetchval(f"SELECT count(*) FROM {table}"), 0)
        await call("POST", EMAILS, EMAIL)
        second = (await call("POST", EMAILS, {**EMAIL, "name": "Second"}))[1]["items"][1]["id"]
        with patch.object(communication_settings, "audit", AsyncMock(side_effect=OSError)):
            self.assertEqual((await call("POST", f"{EMAILS}/{second}/default"))[0], 500)
            self.assertEqual((await call("DELETE", f"{EMAILS}/{second}"))[0], 500)
        self.assertEqual(await self.names("smtp_settings"), [("Primary", True), ("Second", False)])

    async def test_settings_saved_before_configurations_become_the_default(self):
        schema = self.schema + "_upgrade"
        await self.admin.execute(f'CREATE SCHEMA "{schema}"')
        args = fastapi_app._database_connection_args(os.environ["DATABASE_URL"])
        args["server_settings"]["search_path"] = schema
        pool = await asyncpg.create_pool(**args, min_size=1, max_size=2)

        async def drop():
            await pool.close()
            await self.admin.execute(f'DROP SCHEMA "{schema}" CASCADE')

        paths = sorted(MIGRATIONS.glob("*.sql"))
        sealed = lambda table, column, value: encrypt_value(table, 1, column, value)
        try:
            async with pool.acquire() as conn:
                for path in paths:
                    if path.name == CONFIGURATIONS:
                        break
                    await conn.execute(path.read_text())
                    if path.name in CONVERSIONS:
                        await CONVERSIONS[path.name](conn)
                # The single rows exactly as the earlier version stored them.
                await conn.execute(
                    "INSERT INTO smtp_settings (id,host,port,username,password,from_address,"
                    "admin_address,key_version) VALUES (1,'old.example.com',465,$1,$2,$3,$4,1)",
                    *(sealed("smtp_settings", column, value) for column, value in (
                        ("username", "old-user"), ("password", "old-password"),
                        ("from_address", "old@example.com"), ("admin_address", "boss@example.com"))))
                await conn.execute(
                    "INSERT INTO sms_settings (id,provider_name,api_url,api_key,api_secret,sender_id,"
                    "key_version) VALUES (1,'Old SMS','https://sms.example.com',$1,$2,$3,1)",
                    *(sealed("sms_settings", column, value) for column, value in (
                        ("api_key", "old-key"), ("api_secret", "old-secret"), ("sender_id", "OLD"))))
                await conn.execute((MIGRATIONS / CONFIGURATIONS).read_text())
                await conn.execute((MIGRATIONS / "0017_communication_configuration_id_sequences.sql").read_text())
                settings, missing = await communication_settings.load_email_configuration(pool)
                self.assertEqual(
                    (settings.host, settings.username, settings.password, settings.sender,
                     settings.admin_recipient, settings.sender_name, settings.security, missing),
                    ("old.example.com", "old-user", "old-password", "old@example.com",
                     "boss@example.com", "HABLAR", "tls", []))
                email = (await communication_settings._list(conn, "email"))["items"]
                sms = (await communication_settings._list(conn, "sms"))["items"]
                self.assertEqual([(c["name"], c["isDefault"]) for c in email], [("Email (SMTP)", True)])
                self.assertEqual([(c["name"], c["isDefault"], c["senderId"]) for c in sms], [("SMS", True, "OLD")])
                row = await conn.fetchrow("SELECT * FROM sms_settings")
                self.assertEqual(
                    [communication_settings._open("sms_settings", row, c) for c in ("api_key", "api_secret")],
                    ["old-key", "old-secret"])
                self.assertEqual(await communication_settings._next_id(conn, "smtp_settings"), (2, False))
                self.assertEqual(await communication_settings._next_id(conn, "sms_settings"), (2, False))
        finally:
            await drop()

    async def test_source_is_saved_or_environment_and_never_mixed(self):
        settings, _ = await self.configuration()
        self.assertEqual((settings.host, settings.admin_recipient), ("env.example.com", "env-admin@example.com"))
        await call("POST", EMAILS, {**EMAIL, "adminAddress": ""})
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
        await call("POST", EMAILS, EMAIL)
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
            self.assertEqual((await call("POST", "/api/agents/register", await verified(self.pool, agent)))[0], 201)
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
