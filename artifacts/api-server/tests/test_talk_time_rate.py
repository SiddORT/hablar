"""Focused real-Postgres/ASGI checks in a disposable schema; no user data touched."""
import asyncio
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
from fastapi_app import app, _database_connection_args
from auth_crypto import lookup
from auth_store import insert_record, update_record
from migrate import CONVERSIONS
from talk_time_rate import load_talk_time_rate
from auth_store import now, stamp

ROOT = Path(__file__).resolve().parents[3]


@unittest.skipUnless(os.environ.get("TALK_TIME_RATE_POSTGRES_TESTS") == "1",
                     "Set TALK_TIME_RATE_POSTGRES_TESTS=1 for disposable database checks.")
class TalkTimeRateTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "talk_time_rate_check_" + uuid.uuid4().hex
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
                            "0019_talk_time_rate.sql", "0020_talk_time_rate_unit.sql"):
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

    async def request(self, method="GET", suffix="", body=None, *, authenticated=True,
                      intent=True, origin="https://rate.invalid", site="same-origin"):
        path, _, query = ("/api/auth/settings/talk-time-rate" + suffix).partition("?")
        raw = json.dumps(body).encode() if body is not None else b""
        headers = [(b"host", b"rate.invalid"), (b"origin", origin.encode()),
                   (b"content-type", b"application/json"), (b"sec-fetch-site", site.encode())]
        if authenticated:
            headers.append((b"cookie", f"hablar_admin={self.token}".encode()))
        if intent:
            headers.append((b"x-hablar-intent", b"admin"))
        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
                 "http_version": "1.1", "method": method, "scheme": "https", "path": path,
                 "raw_path": path.encode(), "query_string": query.encode(), "root_path": "",
                 "headers": headers, "client": ("192.0.2.18", 5555),
                 "server": ("rate.invalid", 443)}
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

    async def history_count(self):
        return await self.pool.fetchval("SELECT count(*) FROM talk_time_rate_history")

    async def save(self, value, unit="minutes"):
        return await self.request("PUT", body={"value": value, "unit": unit})

    async def test_authorization_and_write_intent(self):
        body = {"value": 5, "unit": "minutes"}
        self.assertEqual((await self.request(authenticated=False))[0], 401)
        self.assertEqual((await self.request("PUT", body=body, authenticated=False))[0], 401)
        for denied in ({"intent": False}, {"origin": "https://evil.invalid"}, {"site": "cross-site"}):
            self.assertEqual((await self.request("PUT", body=body, **denied))[0], 403)
        await update_record(self.pool, "roles", self.role, {"label": "listener"})
        self.assertEqual((await self.request())[0], 401)
        self.assertEqual((await self.request("PUT", body=body))[0], 401)
        self.assertEqual(await self.history_count(), 0)
        self.assertIsNone(await load_talk_time_rate(self.pool))

    async def test_starts_unset_and_refuses_invalid_values_per_unit(self):
        code, page = await self.request()
        self.assertEqual((code, page["value"], page["unit"], page["items"], page["total"]),
                         (200, None, None, [], 0))
        for unit, limit in (("seconds", 86400), ("minutes", 1440)):
            for value in (None, "", "5", "abc", 0, -1, 1.5, 5.0, True, limit + 1, 10**30):
                code, error = await self.save(value, unit)
                self.assertEqual(code, 422, (value, unit))
                self.assertEqual(error["detail"], f"Enter a whole number of {unit} from 1 to {limit:,}.")
        for body in ({}, {"value": 5}, {"minutes": 5}, {"value": 5, "unit": "hours"},
                     {"value": 5, "unit": None}, {"value": 5, "unit": ["seconds"]}, [5]):
            code, error = await self.request("PUT", body=body)
            self.assertEqual(code, 422, body)
            self.assertIn("Choose seconds or minutes", error["detail"])
        self.assertEqual((await self.request("PUT", body={"value": 5, "unit": "minutes", "changedBy": "x"}))[0], 422)
        self.assertEqual(await self.history_count(), 0)
        self.assertIsNone(await load_talk_time_rate(self.pool))
        for value, unit, seconds in ((86400, "seconds", 86400), (1, "seconds", 1),
                                     (1440, "minutes", 86400), (1, "minutes", 60)):
            self.assertEqual((await self.save(value, unit))[0], 200)
            self.assertEqual(await load_talk_time_rate(self.pool), seconds)

    async def test_history_records_only_changes_newest_first(self):
        self.assertEqual(await self.save(1), (200, {"value": 1, "unit": "minutes", "changed": True}))
        self.assertEqual(await self.save(1), (200, {"value": 1, "unit": "minutes", "changed": False}))
        # The same duration in another unit is a change.
        self.assertEqual(await self.save(60, "seconds"), (200, {"value": 60, "unit": "seconds", "changed": True}))
        self.assertEqual((await self.save(60, "seconds"))[1]["changed"], False)
        # So is the same number in another unit.
        self.assertEqual((await self.save(60, "minutes"))[1]["changed"], True)
        _, page = await self.request()
        self.assertEqual((page["value"], page["unit"], page["total"]), (60, "minutes", 3))
        self.assertEqual([(i["previousValue"], i["previousUnit"], i["newValue"], i["newUnit"], i["changedBy"])
                          for i in page["items"]],
                         [(60, "seconds", 60, "minutes", "Superadmin"),
                          (1, "minutes", 60, "seconds", "Superadmin"),
                          (None, None, 1, "minutes", "Superadmin")])
        self.assertTrue(page["items"][0]["changedAt"])
        self.assertEqual(await load_talk_time_rate(self.pool), 3600)
        _, second = await self.request(suffix="?pageSize=1&page=2")
        self.assertEqual((second["page"], second["totalPages"], second["items"][0]["newUnit"]), (2, 3, "seconds"))
        _, clamped = await self.request(suffix="?pageSize=1&page=99")
        self.assertEqual(clamped["page"], 3)
        for query in ("?page=0", "?pageSize=0", "?pageSize=101"):
            self.assertEqual((await self.request(suffix=query))[0], 422)

    async def test_rows_saved_before_units_remain_minutes(self):
        async with self.pool.acquire() as conn:
            await conn.execute("DROP TABLE talk_time_rate, talk_time_rate_history; "
                               "DROP FUNCTION talk_time_rate_history_immutable()")
            await conn.execute((ROOT / "lib/db/drizzle/0019_talk_time_rate.sql").read_text())
            await conn.execute("INSERT INTO talk_time_rate(id,minutes) VALUES(1,1440)")
            for previous, new in ((None, 5), (5, 1440)):
                await conn.execute("INSERT INTO talk_time_rate_history(previous_value,new_value,changed_by) "
                                   "VALUES($1,$2,$3)", previous, new, self.user)
            columns = "id,previous_value,new_value,changed_by,changed_at"
            before = await conn.fetch(f"SELECT {columns} FROM talk_time_rate_history ORDER BY id")
            await conn.execute((ROOT / "lib/db/drizzle/0020_talk_time_rate_unit.sql").read_text())
            self.assertEqual(await conn.fetch(f"SELECT {columns} FROM talk_time_rate_history ORDER BY id"), before)
        _, page = await self.request()
        self.assertEqual((page["value"], page["unit"]), (1440, "minutes"))
        self.assertEqual([(i["previousValue"], i["previousUnit"], i["newValue"], i["newUnit"])
                          for i in page["items"]], [(5, "minutes", 1440, "minutes"), (None, None, 5, "minutes")])
        self.assertEqual(await load_talk_time_rate(self.pool), 86400)
        self.assertEqual((await self.save(1440))[1]["changed"], False)
        self.assertEqual((await self.save(86400, "seconds"))[1]["changed"], True)
        self.assertEqual(await self.history_count(), 3)
        with self.assertRaises(asyncpg.RaiseError):
            await self.pool.execute("UPDATE talk_time_rate_history SET new_unit='seconds'")

    async def test_simultaneous_saves_record_the_true_previous_values(self):
        # A second session, so the saves are not already serialized by one session row.
        token, sid = secrets.token_urlsafe(32), uuid.uuid4()
        await insert_record(self.pool, "auth_sessions", sid, self.session,
                            id=sid, user_id=self.user, token_hash=lookup("session", token))
        first = self.token

        async def save_as(value, session_token):
            # request() reads the token before its first await.
            self.token = session_token
            return await self.save(value)

        for round_number in range(5):
            results = await asyncio.gather(save_as(10 + round_number, first), save_as(100 + round_number, token))
            self.assertEqual([code for code, _ in results], [200, 200])
        self.token = first
        rows = await self.pool.fetch("SELECT * FROM talk_time_rate_history ORDER BY id")
        self.assertEqual(len(rows), 10)
        self.assertEqual([row["previous_value"] for row in rows],
                         [None, *(row["new_value"] for row in rows[:-1])])
        self.assertEqual(await load_talk_time_rate(self.pool), rows[-1]["new_value"] * 60)

    async def test_history_cannot_be_edited_or_deleted(self):
        await self.save(7)
        for statement in ("UPDATE talk_time_rate_history SET new_value=8",
                          "DELETE FROM talk_time_rate_history",
                          "TRUNCATE talk_time_rate_history"):
            with self.assertRaises(asyncpg.RaiseError):
                await self.pool.execute(statement)
        self.assertEqual(await self.pool.fetchval("SELECT new_value FROM talk_time_rate_history"), 7)


if __name__ == "__main__":
    unittest.main()
