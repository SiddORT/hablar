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
from auth_crypto import VERSION, encrypt, lookup
from auth_store import now, stamp

ROOT = Path(__file__).resolve().parents[3]


@unittest.skipUnless(os.environ.get("LANGUAGE_POSTGRES_TESTS") == "1",
                     "Set LANGUAGE_POSTGRES_TESTS=1 for disposable database checks.")
class LanguageTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "language_check_" + uuid.uuid4().hex
        args = _database_connection_args(os.environ["DATABASE_URL"])
        self.admin = await asyncpg.connect(**args)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        args["server_settings"]["search_path"] = f"{self.schema},public"
        self.pool = await asyncpg.create_pool(**args, min_size=1, max_size=2)
        self.previous_pool = getattr(app.state, "db_pool", None)
        app.state.db_pool = self.pool
        async with self.pool.acquire() as conn:
            # 0008 alters all three tables; each must exist here, never fall through to public.
            for filename in ("0001_admin_auth.sql", "0002_languages.sql", "0003_issues.sql",
                            "0004_optional_issue_description.sql", "0007_agents.sql", "0008_audit_details.sql"):
                await conn.execute((ROOT / "lib/db/drizzle" / filename).read_text())
            self.role, self.user, self.sid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
            self.token = secrets.token_urlsafe(32)
            await conn.execute("INSERT INTO roles VALUES($1,$2,$3,$4)",
                               self.role, lookup("role", str(self.role)),
                               encrypt("roles", self.role, {"label": "superadmin"}), VERSION)
            await conn.execute("INSERT INTO users VALUES($1,$2,$3,$4,$5)",
                               self.user, self.role, lookup("email", str(self.user)),
                               encrypt("users", self.user, {"enabled": True}), VERSION)
            at = now()
            self.session = {
                "start_time": stamp(at), "last_activity": stamp(at),
                "idle_deadline": stamp(at + timedelta(minutes=30)),
                "absolute_deadline": stamp(at + timedelta(hours=8)),
                "stop_time": None, "stop_reason": None, "processed_at": None,
                "login_event_id": str(uuid.uuid4()), "logout_event_id": None,
            }
            await conn.execute("INSERT INTO auth_sessions VALUES($1,$2,$3,$4,$5)",
                               self.sid, self.user, lookup("session", self.token),
                               encrypt("auth_sessions", self.sid, self.session), VERSION)

    async def asyncTearDown(self):
        app.state.db_pool = self.previous_pool
        await self.pool.close()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def request(self, method="GET", suffix="", body=None, *, authenticated=True,
                      intent=True, origin="https://language.invalid", site="same-origin"):
        path, _, query = ("/api/auth/languages" + suffix).partition("?")
        raw = json.dumps(body).encode() if body is not None else b""
        headers = [(b"host", b"language.invalid"), (b"origin", origin.encode()),
                   (b"content-type", b"application/json"), (b"sec-fetch-site", site.encode())]
        if authenticated:
            headers.append((b"cookie", f"hablar_admin={self.token}".encode()))
        if intent:
            headers.append((b"x-hablar-intent", b"admin"))
        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
                 "http_version": "1.1", "method": method, "scheme": "https", "path": path,
                 "raw_path": path.encode(), "query_string": query.encode(), "root_path": "",
                 "headers": headers, "client": ("192.0.2.18", 5555),
                 "server": ("language.invalid", 443)}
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

    async def test_authorization_write_intent_and_expiry(self):
        for method, suffix, body in [
            ("GET", "", None), ("POST", "", {"name": "Denied"}),
            ("PUT", f"/{uuid.uuid4()}", {"name": "Denied"}),
            ("PATCH", f"/{uuid.uuid4()}/status", {"status": "Inactive"}),
            ("DELETE", f"/{uuid.uuid4()}", None),
        ]:
            self.assertEqual((await self.request(method, suffix, body, authenticated=False))[0], 401)
            if method != "GET":
                self.assertEqual((await self.request(method, suffix, body, intent=False))[0], 403)
                self.assertEqual((await self.request(method, suffix, body, origin="https://evil.invalid"))[0], 403)
                self.assertEqual((await self.request(method, suffix, body, site="cross-site"))[0], 403)
        await self.pool.execute("UPDATE roles SET payload=$2 WHERE id=$1", self.role,
                                encrypt("roles", self.role, {"label": "listener"}))
        self.assertEqual((await self.request())[0], 401)
        await self.pool.execute("UPDATE roles SET payload=$2 WHERE id=$1", self.role,
                                encrypt("roles", self.role, {"label": "superadmin"}))
        self.session["idle_deadline"] = stamp(now() - timedelta(seconds=1))
        await self.pool.execute("UPDATE auth_sessions SET token_hash=$2,payload=$3 WHERE id=$1",
                                self.sid, lookup("session", self.token),
                                encrypt("auth_sessions", self.sid, self.session))
        self.assertEqual((await self.request())[0], 401)
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM languages"), 0)

    async def test_validation_duplicates_and_mutations(self):
        for body in ({"name": ""}, {"name": " \t\n "}, {"name": "a"*101},
                     {"name": 12}, {"name": "A", "status": "Inactive"}):
            self.assertEqual((await self.request("POST", body=body))[0], 422)
        code, item = await self.request("POST", body={"name": "  English  "})
        self.assertEqual(code, 201)
        self.assertEqual((item["name"], item["status"]), ("English", "Active"))
        id = item["id"]
        self.assertEqual((await self.request("POST", body={"name": "eNgLiSh"}))[0], 409)
        self.assertEqual(await self.pool.fetchval("SELECT name FROM languages WHERE id=$1", uuid.UUID(id)), "English")
        self.assertEqual((await self.request("PUT", "/"+id, {"name": "  Hindi  "}))[1]["name"], "Hindi")
        await self.request("POST", body={"name": "French"})
        self.assertEqual((await self.request("PUT", "/"+id, {"name": " french "}))[0], 409)
        self.assertEqual((await self.request("PATCH", f"/{id}/status", {"status": "Inactive"}))[1]["status"], "Inactive")
        self.assertEqual((await self.request("PATCH", f"/{id}/status", {"status": "Inactive"}))[1]["status"], "Inactive")
        self.assertEqual((await self.request("PATCH", f"/{id}/status", {"status": "Active"}))[1]["status"], "Active")
        self.assertEqual((await self.request("PATCH", f"/{id}/status", {"status": "Other"}))[0], 422)
        self.assertEqual((await self.request("DELETE", "/"+id))[0], 204)
        for method, suffix, body in [("DELETE", "/"+id, None), ("PUT", "/"+id, {"name": "Hindi"}),
                                     ("PATCH", f"/{id}/status", {"status": "Active"})]:
            self.assertEqual((await self.request(method, suffix, body))[0], 404)

    async def test_pagination_filter_counts_and_page_correction(self):
        for i in range(13):
            await self.request("POST", body={"name": f"Language {i:02}"})
        _, page = await self.request(suffix="?page=2&pageSize=10")
        self.assertEqual((page["total"], page["page"], len(page["items"])), (13, 2, 3))
        self.assertEqual(page["items"][0]["name"], "Language 10")
        for row in page["items"]:
            await self.request("PATCH", f'/{row["id"]}/status', {"status": "Inactive"})
        _, filtered = await self.request(suffix="?status=Inactive&pageSize=2&page=2")
        self.assertEqual((filtered["total"], filtered["page"], filtered["items"][0]["name"]),
                         (3, 2, "Language 12"))
        await self.request("DELETE", "/"+filtered["items"][0]["id"])
        _, corrected = await self.request(suffix="?status=Inactive&pageSize=2&page=2")
        self.assertEqual((corrected["page"], corrected["total"], corrected["totalPages"]), (1, 2, 1))
        for row in corrected["items"]:
            await self.request("PATCH", f'/{row["id"]}/status', {"status": "Active"})
        _, empty = await self.request(suffix="?status=Inactive&page=99")
        self.assertEqual((empty["page"], empty["total"], empty["items"]), (1, 0, []))
        for query in ("?page=0", "?pageSize=101", "?pageSize=0", "?status=Other", "?page=1000001"):
            self.assertEqual((await self.request(suffix=query))[0], 422)

    async def test_database_unique_constraint_survives_competing_inserts(self):
        async def create(name):
            return (await self.request("POST", body={"name": name}))[0]
        self.assertEqual(sorted(await asyncio.gather(create("Spanish"), create(" spanish "))), [201, 409])
        with self.assertRaises(asyncpg.UniqueViolationError):
            await self.pool.execute("INSERT INTO languages(name) VALUES('SPANISH')")

    async def test_search_is_case_insensitive_and_filters_before_pagination(self):
        for name in ("English", "Hindi", "French"):
            await self.request("POST", body={"name": name})
        code, result = await self.request(suffix="?search=EN&pageSize=1&page=2")
        self.assertEqual((code, result["total"], result["totalPages"], result["items"][0]["name"]),
                         (200, 2, 2, "French"))
        _, literal = await self.request(suffix="?search=%25")
        self.assertEqual(literal["total"], 0)

    async def test_created_and_updated_details(self):
        code, item = await self.request("POST", body={"name": "Tamil"})
        self.assertEqual((code, item["createdBy"], item["updatedBy"], item["updatedAt"]),
                         (201, "Superadmin", None, None))
        for forged in ("createdBy", "updatedBy", "updatedAt"):
            self.assertEqual((await self.request("POST", body={"name": "Forged", forged: "x"}))[0], 422)
        await self.pool.execute("UPDATE users SET payload=$2 WHERE id=$1", self.user,
                                encrypt("users", self.user, {"enabled": True, "display_name": "Meera"}))
        _, edited = await self.request("PUT", "/" + item["id"], {"name": "Telugu"})
        self.assertEqual((edited["createdAt"], edited["updatedBy"]), (item["createdAt"], "Meera"))
        self.assertGreater(edited["updatedAt"], edited["createdAt"])
        _, toggled = await self.request("PATCH", f'/{item["id"]}/status', {"status": "Inactive"})
        self.assertEqual(toggled["updatedBy"], "Meera")
        self.assertGreater(toggled["updatedAt"], edited["updatedAt"])
        self.assertEqual((await self.request())[1]["items"], [toggled])

    async def test_older_record_without_details(self):
        await self.pool.execute("INSERT INTO languages(name) VALUES('Older')")
        older = (await self.request())[1]["items"][0]
        self.assertTrue(older["createdAt"])
        self.assertEqual((older["createdBy"], older["updatedBy"], older["updatedAt"]), (None, None, None))
