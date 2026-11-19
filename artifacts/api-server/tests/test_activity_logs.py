import json
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import admin_auth


class Context:
    def __init__(self, value):
        self.value = value

    async def __aenter__(self):
        return self.value

    async def __aexit__(self, *_):
        pass


class ActivityLogTests(unittest.IsolatedAsyncioTestCase):
    def request(self, rows=(), events=()):
        conn = SimpleNamespace(fetch=AsyncMock(side_effect=[rows, events]))
        conn.transaction = lambda: Context(None)
        pool = SimpleNamespace(acquire=lambda: Context(conn))
        return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(db_pool=pool))), conn

    async def test_unauthorized_cannot_read_logs(self):
        request, conn = self.request()
        with patch.object(admin_auth, "locked_session", AsyncMock(return_value=(None, None))):
            response = await admin_auth.activity_logs(request, None, 25)
        self.assertEqual(response.status_code, 401)
        conn.fetch.assert_not_awaited()

    async def test_pagination_allowlist_and_expired_session(self):
        sid, uid, eid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        rows = [{"id": sid, "user_id": uid}, {"id": uuid.uuid4(), "user_id": uid}]
        events = [{"id": eid, "session_id": sid}]
        request, conn = self.request(rows, events)
        at = datetime.now(timezone.utc)
        data = {
            "start_time": (at - timedelta(hours=2)).isoformat(),
            "last_activity": (at - timedelta(hours=1)).isoformat(),
            "idle_deadline": (at - timedelta(minutes=30)).isoformat(),
            "absolute_deadline": (at + timedelta(hours=1)).isoformat(),
            "stop_time": None, "stop_reason": None, "processed_at": None,
            "token_hash": "must-not-appear", "verifier": "must-not-appear",
        }
        event = {"event": "login", "timestamp": data["start_time"],
                 "ip": "127.0.0.1", "user_agent": "Test browser", "password": "must-not-appear"}
        with patch.object(admin_auth, "locked_session", AsyncMock(return_value=({"id": sid}, {}))), \
             patch.object(admin_auth, "decrypt", side_effect=lambda table, row: event if table == "auth_audit" else data):
            response = await admin_auth.activity_logs(request, sid, 1)
        payload = json.loads(response.body)
        self.assertEqual(payload["nextCursor"], str(sid))
        self.assertEqual(len(payload["items"]), 1)
        item = payload["items"][0]
        self.assertEqual(item["stopReason"], "idle_timeout")
        self.assertEqual(item["events"][0]["userAgent"], "Test browser")
        self.assertNotIn("must-not-appear", response.body.decode())
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(conn.fetch.call_args_list[0].args[1:], (sid, 2))

    async def test_empty_history(self):
        request, conn = self.request()
        with patch.object(admin_auth, "locked_session", AsyncMock(return_value=({"id": uuid.uuid4()}, {}))):
            response = await admin_auth.activity_logs(request, None, 25)
        self.assertEqual(json.loads(response.body), {"items": [], "nextCursor": None})
        self.assertEqual(conn.fetch.await_count, 1)
