"""Coin design saving, permissions and fallback: real-Postgres/ASGI checks in a disposable schema; no user data touched."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import sys
import unittest
import uuid
from unittest.mock import patch
from datetime import timedelta

import asyncpg

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fastapi_app import app, _database_connection_args
from auth_crypto import lookup
from auth_store import insert_record, update_record
from migrate import CONVERSIONS
from auth_store import now, stamp
import coin_design

ROOT = Path(__file__).resolve().parents[3]


@unittest.skipUnless(os.environ.get("COIN_DESIGN_POSTGRES_TESTS") == "1",
                     "Set COIN_DESIGN_POSTGRES_TESTS=1 for disposable database checks.")
class CoinDesignTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "coin_design_check_" + uuid.uuid4().hex
        args = _database_connection_args(os.environ["DATABASE_URL"])
        self.admin = await asyncpg.connect(**args)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        args["server_settings"]["search_path"] = f"{self.schema},public"
        self.pool = await asyncpg.create_pool(**args, min_size=1, max_size=4)
        self.previous_pool = getattr(app.state, "db_pool", None)
        app.state.db_pool = self.pool
        async with self.pool.acquire() as conn:
            # 0008 alters all three tables; each must exist here, never fall through to public.
            for filename in ("0001_admin_auth.sql", "0002_languages.sql", "0003_issues.sql",
                            "0004_optional_issue_description.sql", "0007_agents.sql", "0008_audit_details.sql",
                            "0009_encrypted_columns.sql",
                            "0027_coin_design.sql", "0028_coin_design_rainbow_arrow.sql"):
                await conn.execute((ROOT / "lib/db/drizzle" / filename).read_text())
                if filename in CONVERSIONS:
                    await CONVERSIONS[filename](conn)
            self.role, self.user, self.sid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
            self.token = secrets.token_urlsafe(32)
            await insert_record(conn, "roles", self.role, {"label": "superadmin"},
                                id=self.role, lookup_hash=lookup("role", str(self.role)))
            await insert_record(conn, "users", self.user, {"enabled": True}, id=self.user,
                                role_id=self.role, email_lookup_hash=lookup("email", str(self.user)))
            at = now()
            self.session = {
                "start_time": stamp(at), "last_activity": stamp(at),
                "idle_deadline": stamp(at + timedelta(minutes=30)),
                "absolute_deadline": stamp(at + timedelta(hours=8)),
                "stop_time": None, "stop_reason": None, "processed_at": None,
                "login_event_id": str(uuid.uuid4()), "logout_event_id": None,
            }
            await insert_record(conn, "auth_sessions", self.sid, self.session,
                                id=self.sid, user_id=self.user, token_hash=lookup("session", self.token))

    async def asyncTearDown(self):
        app.state.db_pool = self.previous_pool
        await self.pool.close()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def request(self, method="GET", path="/api/auth/settings/coin-design", body=None, *, authenticated=True,
                      intent=True, origin="https://coin.invalid", site="same-origin"):
        raw = json.dumps(body).encode() if body is not None else b""
        headers = [(b"host", b"coin.invalid"), (b"origin", origin.encode()),
                   (b"content-type", b"application/json"), (b"sec-fetch-site", site.encode())]
        if authenticated:
            headers.append((b"cookie", f"hablar_admin={self.token}".encode()))
        if intent:
            headers.append((b"x-hablar-intent", b"admin"))
        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
                 "http_version": "1.1", "method": method, "scheme": "https", "path": path,
                 "raw_path": path.encode(), "query_string": b"", "root_path": "",
                 "headers": headers, "client": ("192.0.2.18", 5555),
                 "server": ("coin.invalid", 443)}
        messages, complete = [], asyncio.Event()
        sent = False

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": raw, "more_body": False}
            await complete.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            messages.append(message)
            if message["type"] == "http.response.body" and not message.get("more_body"):
                complete.set()

        await asyncio.wait_for(app(scope, receive, send), timeout=10)
        start = next(m for m in messages if m["type"] == "http.response.start")
        content = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
        self.assertEqual(dict(start["headers"])[b"cache-control"], b"no-store")
        return start["status"], json.loads(content) if content else None

    async def public(self):
        return await self.request(path="/api/coin-design", authenticated=False, intent=False)

    async def save(self, design):
        return await self.request("PUT", body={"design": design})

    async def test_gold_until_saved_then_everyone_reads_the_choice(self):
        self.assertEqual(await self.public(), (200, {"design": "gold", "available": True}))
        self.assertEqual(await self.request(), (200, {"design": "gold"}))
        self.assertEqual(await self.save("gold"), (200, {"design": "gold", "changed": False}))
        for design in ("rainbow-ring", "petals", "glass", "rainbow-arrow", "gold"):
            self.assertEqual(await self.save(design), (200, {"design": design, "changed": True}))
            self.assertEqual(await self.public(), (200, {"design": design, "available": True}))
            self.assertEqual(await self.request(), (200, {"design": design}))
        self.assertEqual((await self.save("gold"))[1]["changed"], False)

    async def test_only_the_superadmin_changes_it(self):
        body = {"design": "glass"}
        self.assertEqual((await self.request(authenticated=False))[0], 401)
        self.assertEqual((await self.request("PUT", body=body, authenticated=False))[0], 401)
        for denied in ({"intent": False}, {"origin": "https://evil.invalid"}, {"site": "cross-site"}):
            self.assertEqual((await self.request("PUT", body=body, **denied))[0], 403)
        # The public address is read-only.
        self.assertEqual((await self.request("PUT", path="/api/coin-design", body=body))[0], 405)
        await update_record(self.pool, "roles", self.role, {"label": "listener"})
        self.assertEqual((await self.request())[0], 401)
        self.assertEqual((await self.request("PUT", body=body))[0], 401)
        self.assertEqual(await self.public(), (200, {"design": "gold", "available": True}))

    async def test_refuses_unknown_designs(self):
        for body in ({}, {"design": None}, {"design": "sound-wave"}, {"design": "Gold"},
                     {"design": "glass", "extra": 1}):
            self.assertEqual(await self.request("PUT", body=body),
                             (422, {"detail": "Choose one of the listed coin designs."}), body)
        self.assertEqual(await self.public(), (200, {"design": "gold", "available": True}))

    async def test_public_read_falls_back_to_gold_when_it_cannot_be_read(self):
        await self.save("petals")
        with patch.object(coin_design, "load_coin_design", side_effect=asyncpg.PostgresError("down")):
            self.assertEqual(await self.public(), (200, {"design": "gold", "available": False}))
        self.assertEqual(await self.public(), (200, {"design": "petals", "available": True}))


if __name__ == "__main__":
    unittest.main()
