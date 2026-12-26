"""Convert old-format records with the real migration command in a disposable schema."""
import json
import os
import shutil
import tempfile
import unittest
import uuid
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import asyncpg
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import admin_auth
import agents
import migrate
from auth_crypto import decrypt, key, lookup, password_hash, password_matches
from auth_store import now, stamp
from encrypted_columns import CONVERTED_TABLES, present
from fastapi_app import _database_connection_args

CONVERSION = "0009_encrypted_columns.sql"
PASSWORD = "disposable-fixture-password"
TOKEN = "disposable-fixture-token"


def old_format(table, record_id, document):
    nonce = os.urandom(12)
    return nonce + AESGCM(key("payload")).encrypt(
        nonce, json.dumps(document).encode(), f"{table}:{record_id}:payload:v1".encode())


@unittest.skipUnless(os.environ.get("CONVERSION_POSTGRES_TESTS") == "1",
                     "Set CONVERSION_POSTGRES_TESTS=1 for disposable database checks.")
class ConversionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "conversion_check_" + uuid.uuid4().hex
        args = _database_connection_args(os.environ["DATABASE_URL"])
        self.admin = await asyncpg.connect(**args)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        args["server_settings"]["search_path"] = f"{self.schema},public"
        self.conn = await asyncpg.connect(**args)
        self.folder = tempfile.TemporaryDirectory()
        self.files = sorted(migrate.MIGRATIONS.glob("*.sql"))
        for path in self.files:
            if path.name < CONVERSION:
                shutil.copy(path, self.folder.name)
        self.patches = [patch.object(migrate, "MIGRATIONS", Path(self.folder.name)),
                        patch.object(migrate, "HISTORY", f"{self.schema}.hablar_schema_migrations")]
        for item in self.patches:
            item.start()
        await migrate.apply(self.conn)
        for path in self.files:
            shutil.copy(path, self.folder.name)
        await self.add_old_records()

    async def asyncTearDown(self):
        for item in self.patches:
            item.stop()
        key.cache_clear()
        self.folder.cleanup()
        await self.conn.close()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def add(self, table, record_id, document, **plain):
        values = {**plain, "payload": old_format(table, record_id, document), "key_version": 1}
        marks = ",".join(f"${index}" for index in range(1, len(values) + 1))
        await self.conn.execute(
            f"INSERT INTO {table}({','.join(values)}) VALUES({marks})", *values.values())
        self.documents[table, record_id] = document

    async def add_old_records(self):
        self.documents = {}
        at = now()
        role, user, sid, ended = (uuid.uuid4() for _ in range(4))
        self.sid = sid
        await self.add("roles", role, {"label": "superadmin", "created_at": stamp(at)},
                       id=role, lookup_hash=lookup("role", "superadmin"))
        await self.add("users", user, {"email": "admin@hablar.co.in", "enabled": True,
                                       "verifier": password_hash(PASSWORD), "created_at": stamp(at)},
                       id=user, role_id=role, email_lookup_hash=lookup("email", "admin@hablar.co.in"))
        session = {"start_time": stamp(at), "last_activity": stamp(at),
                   "idle_deadline": stamp(at + timedelta(minutes=30)),
                   "absolute_deadline": stamp(at + timedelta(hours=8)),
                   "stop_time": None, "stop_reason": None, "processed_at": None,
                   "login_event_id": str(uuid.uuid4()), "logout_event_id": None}
        await self.add("auth_sessions", sid, session,
                       id=sid, user_id=user, token_hash=lookup("session", TOKEN))
        # A sign-out whose audit event is still waiting to be written.
        await self.add("auth_sessions", ended, {
            **session, "stop_time": stamp(at), "stop_reason": "logout", "processed_at": stamp(at),
            "logout_event_id": str(uuid.uuid4()),
            "pending_logout": {"event": "logout", "timestamp": stamp(at), "ip": None, "user_agent": ""},
        }, id=ended, user_id=user)
        event = uuid.uuid4()
        await self.add("auth_audit", event, {"event": "login", "timestamp": stamp(at),
                                             "ip": "192.0.2.1", "user_agent": "fixture"},
                       id=event, user_id=user, session_id=sid)
        agent = uuid.uuid4()
        await self.add("agents", agent, {
            "name": "Asha Rao", "dateOfBirth": "1990-05-20", "pincode": "560001", "city": "Bengaluru",
            "state": "Karnataka", "country": "India", "addressLine1": "1 Main Road", "addressLine2": "",
            "email": "asha@example.com", "mobileCountry": "in", "mobile": "+919876543210"},
            id=agent, email_lookup_hash=lookup("agent-email", "asha@example.com"),
            mobile_lookup_hash=lookup("agent-mobile", "+919876543210"), source="self", status="Inactive")
        digest = lookup("throttle-ip", "192.0.2.1")
        await self.add("auth_throttles", digest.hex(), {"attempts": [stamp(at), stamp(at)]},
                       lookup_hash=digest)

    async def snapshot(self):
        return {table: sorted(tuple(row.items()) for row in
                              await self.conn.fetch(f"SELECT * FROM {table}"))
                for table in CONVERTED_TABLES}

    async def assert_audit_protected(self):
        with self.assertRaises(asyncpg.RaiseError):
            await self.conn.execute("DELETE FROM auth_audit")

    async def assert_untouched(self, before):
        self.assertEqual(await self.snapshot(), before)
        self.assertIsNone(await self.conn.fetchval(
            f"SELECT name FROM {migrate.HISTORY} WHERE name=$1", CONVERSION))
        self.assertIsNone(await self.conn.fetchval(
            f"SELECT to_regclass('{self.schema}.auth_throttle_attempts')"))
        await self.assert_audit_protected()

    async def test_converts_everything_once(self):
        with self.assertRaises(SystemExit):  # A schema push is refused until converted.
            await migrate.guard(self.conn)
        kept = await self.conn.fetchrow("SELECT created_at,updated_at FROM agents")
        await migrate.apply(self.conn)
        await migrate.apply(self.conn)
        await migrate.guard(self.conn)
        self.assertEqual(await self.conn.fetchval(
            "SELECT count(*) FROM information_schema.columns "
            "WHERE table_schema=$1 AND column_name='payload'", self.schema), 0)
        self.assertEqual(await self.conn.fetchrow("SELECT created_at,updated_at FROM agents"), kept)
        for (table, record_id), document in self.documents.items():
            if table == "auth_throttles":
                rows = await self.conn.fetch("SELECT * FROM auth_throttle_attempts")
                self.assertEqual(sorted(decrypt("auth_throttle_attempts", row)["attempted_at"]
                                        for row in rows), sorted(document["attempts"]))
                continue
            row = await self.conn.fetchrow(f"SELECT * FROM {table} WHERE id=$1", record_id)
            self.assertEqual(present(decrypt(table, row)), present(document), table)
        user = decrypt("users", await self.conn.fetchrow("SELECT * FROM users"))
        self.assertTrue(password_matches(PASSWORD, user["verifier"]))
        self.assertIsNone(await self.conn.fetchval("SELECT display_name FROM users"))
        item = agents.agent(await self.conn.fetchrow("SELECT * FROM agents"), {})
        old = next(value for (table, _), value in self.documents.items() if table == "agents")
        self.assertEqual({name: item[name] for name in old}, old)
        request = SimpleNamespace(cookies={admin_auth.COOKIE: TOKEN})
        async with self.conn.transaction():
            row, _ = await admin_auth.locked_session(self.conn, request)
        self.assertEqual(row["id"], self.sid)
        await self.assert_audit_protected()

    async def test_unreadable_record_changes_nothing(self):
        # Converted after other tables, so earlier work has to roll back too.
        await self.conn.execute("UPDATE auth_throttles SET payload=$1", os.urandom(64))
        before = await self.snapshot()
        with self.assertRaisesRegex(RuntimeError, "auth_throttles"):
            await migrate.apply(self.conn)
        await self.assert_untouched(before)

    async def test_field_without_a_column_changes_nothing(self):
        row = await self.conn.fetchrow("SELECT id FROM roles")
        await self.conn.execute("UPDATE roles SET payload=$1",
                                old_format("roles", row["id"], {"label": "superadmin", "extra": "x"}))
        before = await self.snapshot()
        with self.assertRaisesRegex(RuntimeError, "roles"):
            await migrate.apply(self.conn)
        await self.assert_untouched(before)

    async def test_missing_or_wrong_secret_changes_nothing(self):
        before = await self.snapshot()
        for secret in ("", "another-test-secret-that-is-32-bytes-long"):
            with patch.dict(os.environ, {"SESSION_SECRET": secret}):
                key.cache_clear()
                with self.assertRaises(RuntimeError):
                    await migrate.apply(self.conn)
            key.cache_clear()
            await self.assert_untouched(before)
