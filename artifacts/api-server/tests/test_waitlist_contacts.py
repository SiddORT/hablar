"""Real-Postgres/ASGI checks in a disposable schema; no real contacts are read."""
import json
import os
from pathlib import Path
import secrets
import sys
import unittest
import uuid
from datetime import timedelta

import asyncpg

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fastapi_app import (app, _contact_lookup_hash, _database_connection_args,
                         _encrypt_contact)
from auth_crypto import VERSION, decrypt, encrypt, lookup
from auth_store import now, stamp

ROOT = Path(__file__).resolve().parents[3]
EMAIL, PHONE = "contact@example.com", "+919876543210"


@unittest.skipUnless(os.environ.get("WAITLIST_CONTACTS_POSTGRES_TESTS") == "1",
                     "Set WAITLIST_CONTACTS_POSTGRES_TESTS=1 for disposable database checks.")
class WaitlistContactTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "contacts_check_" + uuid.uuid4().hex
        args = _database_connection_args(os.environ["DATABASE_URL"])
        self.admin = await asyncpg.connect(**args)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        args["server_settings"]["search_path"] = f"{self.schema},public"
        self.pool = await asyncpg.create_pool(**args, min_size=1, max_size=2)
        self.previous_pool = getattr(app.state, "db_pool", None)
        app.state.db_pool = self.pool
        self.role, self.user, self.sid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        self.token = secrets.token_urlsafe(32)
        at = now()
        session = {"start_time": stamp(at), "last_activity": stamp(at),
                   "idle_deadline": stamp(at + timedelta(minutes=30)),
                   "absolute_deadline": stamp(at + timedelta(hours=8)),
                   "stop_time": None, "stop_reason": None, "processed_at": None,
                   "login_event_id": str(uuid.uuid4()), "logout_event_id": None}
        async with self.pool.acquire() as conn:
            # Every migration, so the waitlist and audit tables match the real ones.
            for path in sorted((ROOT / "lib/db/drizzle").glob("*.sql")):
                await conn.execute(path.read_text())
            # Guard against touching real data if a migration ever pins a schema.
            self.assertEqual(await conn.fetchval(
                "SELECT relnamespace::regnamespace::text FROM pg_class "
                "WHERE oid='waitlist_signups'::regclass"), self.schema)
            await conn.execute("INSERT INTO roles VALUES($1,$2,$3,$4)",
                               self.role, lookup("role", str(self.role)),
                               encrypt("roles", self.role, {"label": "superadmin"}), VERSION)
            await conn.execute("INSERT INTO users VALUES($1,$2,$3,$4,$5)",
                               self.user, self.role, lookup("email", str(self.user)),
                               encrypt("users", self.user, {"enabled": True}), VERSION)
            await conn.execute("INSERT INTO auth_sessions VALUES($1,$2,$3,$4,$5)",
                               self.sid, self.user, lookup("session", self.token),
                               encrypt("auth_sessions", self.sid, session), VERSION)
            for field, value, age in (("email", EMAIL, 2), ("phone", PHONE, 1)):
                await conn.execute(
                    f"INSERT INTO waitlist_signups ({field}_ciphertext, {field}_lookup_hash,"
                    " encryption_key_version, consent_version, privacy_notice_version,"
                    " terms_version, created_at) VALUES($1,$2,1,'v','v','v',$3)",
                    _encrypt_contact(value, field), _contact_lookup_hash(value, field),
                    at - timedelta(days=age))

    async def asyncTearDown(self):
        app.state.db_pool = self.previous_pool
        await self.pool.close()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def view(self, body=None, *, authenticated=True, intent=True,
                   origin="https://contacts.invalid"):
        path, raw = "/api/auth/waitlist/view", json.dumps(body or {}).encode()
        headers = [(b"host", b"contacts.invalid"), (b"origin", origin.encode()),
                   (b"content-type", b"application/json")]
        if authenticated:
            headers.append((b"cookie", f"hablar_admin={self.token}".encode()))
        if intent:
            headers.append((b"x-hablar-intent", b"admin"))
        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
                 "http_version": "1.1", "method": "POST", "scheme": "https", "path": path,
                 "raw_path": path.encode(), "query_string": b"", "root_path": "",
                 "headers": headers, "client": ("192.0.2.18", 5555),
                 "server": ("contacts.invalid", 443)}
        messages = []

        async def receive():
            return {"type": "http.request", "body": raw, "more_body": False}

        async def send(message):
            messages.append(message)

        await app(scope, receive, send)
        start = next(m for m in messages if m["type"] == "http.response.start")
        content = b"".join(m.get("body", b"") for m in messages
                           if m["type"] == "http.response.body")
        self.assertEqual(dict(start["headers"])[b"cache-control"], b"no-store")
        return start["status"], content.decode()

    async def audits(self):
        rows = await self.pool.fetch("SELECT * FROM auth_audit")
        return [(row, decrypt("auth_audit", row)) for row in rows]

    async def test_each_viewing_returns_contacts_and_is_logged_without_them(self):
        status, content = await self.view({"page": 1, "pageSize": 1})
        first = json.loads(content)
        self.assertEqual(status, 200)
        self.assertEqual((first["total"], first["totalPages"]), (2, 2))
        self.assertEqual((first["items"][0]["email"], first["items"][0]["phone"]), (None, PHONE))
        status, content = await self.view({"page": 9, "pageSize": 1})
        second = json.loads(content)
        self.assertEqual((status, second["page"], second["items"][0]["email"]), (200, 2, EMAIL))
        events = await self.audits()
        self.assertEqual(len(events), 2)
        for row, data in events:
            self.assertEqual((row["user_id"], row["session_id"]), (self.user, self.sid))
            self.assertEqual(set(data), {"event", "timestamp", "ip", "user_agent"})
            self.assertEqual(data["event"], "contacts_viewed")

    async def test_refused_requests_return_nothing_and_log_nothing(self):
        for expected, options in ((401, {"authenticated": False}), (403, {"intent": False}),
                                  (403, {"origin": "https://evil.invalid"})):
            status, content = await self.view(**options)
            self.assertEqual(status, expected)
            self.assertNotIn(EMAIL, content)
        self.assertEqual((await self.view({"pageSize": 101}))[0], 422)
        await self.pool.execute("UPDATE roles SET payload=$2 WHERE id=$1", self.role,
                                encrypt("roles", self.role, {"label": "listener"}))
        status, content = await self.view()
        self.assertEqual(status, 401)
        self.assertNotIn(EMAIL, content)
        self.assertEqual(await self.audits(), [])

    async def test_no_contacts_are_returned_when_the_log_cannot_be_saved(self):
        await self.pool.execute("ALTER TABLE auth_audit ADD CONSTRAINT refuse CHECK (false)")
        with self.assertRaises(asyncpg.CheckViolationError):
            await self.view()
        self.assertEqual(await self.audits(), [])
