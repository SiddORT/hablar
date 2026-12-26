import json
import unittest
import uuid
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import admin_auth
import auth_crypto


def stored(table, record_id, column, value, version):
    """Mock rows hold plain values in place of ciphertext."""
    return value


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
             patch.object(admin_auth, "decrypt", side_effect=lambda table, row: event if table == "auth_audit" else data), \
             patch.object(admin_auth, "decrypt_value", side_effect=stored):
            response = await admin_auth.activity_logs(request, sid, 1)
        payload = json.loads(response.body)
        self.assertEqual(payload["nextCursor"], str(sid))
        self.assertEqual(len(payload["items"]), 1)
        item = payload["items"][0]
        self.assertEqual(item["stopReason"], "idle_timeout")
        self.assertEqual(item["events"][0]["userAgent"], "Test browser")
        self.assertNotIn("signupStartDate", item["events"][0])
        self.assertNotIn("must-not-appear", response.body.decode())
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(conn.fetch.call_args_list[0].args[1:], (sid, 2))

    async def test_export_date_bounds_are_allowlisted_for_export_events_only(self):
        sid, uid, eid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        rows = [{"id": sid, "user_id": uid}]
        events = [{"id": eid, "session_id": sid}]
        request, _ = self.request(rows, events)
        at = datetime.now(timezone.utc).isoformat()
        session = {
            "start_time": at, "last_activity": at,
            "idle_deadline": (datetime.now(timezone.utc) + timedelta(minutes=30)).isoformat(),
            "absolute_deadline": (datetime.now(timezone.utc) + timedelta(hours=8)).isoformat(),
            "stop_time": None, "stop_reason": None, "processed_at": None,
        }
        export_event = {
            "event": "contacts_exported_csv", "timestamp": at, "ip": None,
            "user_agent": "Test browser", "start_date": "2026-03-10",
            "end_date": None, "date_range_recorded": True,
            "email": "must-not-appear", "phone": "must-not-appear",
        }
        with patch.object(admin_auth, "locked_session", AsyncMock(return_value=({"id": sid}, {}))), \
             patch.object(admin_auth, "decrypt", side_effect=lambda table, row: export_event if table == "auth_audit" else session), \
             patch.object(admin_auth, "decrypt_value", side_effect=stored):
            response = await admin_auth.activity_logs(request, sid, 25)
        payload = json.loads(response.body)
        item = payload["items"][0]["events"][0]
        self.assertEqual(item["signupStartDate"], "2026-03-10")
        self.assertIsNone(item["signupEndDate"])
        self.assertNotIn("must-not-appear", response.body.decode())

    async def test_export_date_bounds_round_trip_through_encrypted_audit_fields(self):
        event_id = uuid.uuid4()
        event = {
            "event": "contacts_exported_xlsx", "timestamp": "2026-03-10T12:00:00+00:00",
            "ip": None, "user_agent": "Test browser", "start_date": "2026-03-10",
            "end_date": None, "date_range_recorded": True,
        }
        with patch.object(auth_crypto, "key", return_value=b"\0" * 32):
            encrypted = auth_crypto.seal("auth_audit", event_id, event)
            decoded = auth_crypto.decrypt(
                "auth_audit", {"id": event_id, "key_version": auth_crypto.VERSION, **encrypted})
        self.assertEqual(decoded, event)

    async def test_empty_history(self):
        request, conn = self.request()
        with patch.object(admin_auth, "locked_session", AsyncMock(return_value=({"id": uuid.uuid4()}, {}))):
            response = await admin_auth.activity_logs(request, None, 25)
        self.assertEqual(json.loads(response.body), {"items": [], "nextCursor": None})
        self.assertEqual(conn.fetch.await_count, 1)

    async def test_date_filter_scans_past_first_batch_and_uses_inclusive_india_dates(self):
        uid = uuid.uuid4()
        def row(start):
            return {
                "id": uuid.uuid4(), "user_id": uid,
                "user_full_name": "Test Admin", "user_version": 1,
                "data": {
                    "start_time": start, "last_activity": start,
                    "idle_deadline": "2099-01-01T00:00:00+00:00",
                    "absolute_deadline": "2099-01-02T00:00:00+00:00",
                    "stop_time": None, "stop_reason": None, "processed_at": None,
                },
            }
        excluded = [row("2026-11-18T18:29:59+00:00") for _ in range(100)]
        included = row("2026-11-18T18:30:00+00:00")
        last_second = row("2026-11-19T18:29:59+00:00")
        tomorrow = row("2026-11-19T18:30:00+00:00")
        request, conn = self.request()
        conn.fetch.side_effect = [excluded, [included, last_second, tomorrow], []]
        def decode(table, entry):
            return entry["data"]
        with patch.object(admin_auth, "locked_session", AsyncMock(return_value=({"id": uid}, {}))), \
             patch.object(admin_auth, "decrypt", side_effect=decode), \
             patch.object(admin_auth, "decrypt_value", side_effect=stored):
            response = await admin_auth.activity_logs(
                request, None, 25, date(2026, 11, 19), date(2026, 11, 19))
        payload = json.loads(response.body)
        self.assertEqual([v["sessionId"] for v in payload["items"]],
                         [str(included["id"]), str(last_second["id"])])
        self.assertEqual(payload["items"][0]["userName"], "Test Admin")
        self.assertIsNone(payload["nextCursor"])
        self.assertEqual(conn.fetch.await_count, 3)

    async def test_search_matches_visible_columns_across_batches(self):
        uid = uuid.uuid4()
        def row(reason):
            return {
                "id": uuid.uuid4(), "user_id": uid, "user_full_name": "Test Admin", "user_version": 1,
                "data": {
                    "start_time": "2026-11-19T05:47:33+00:00", "last_activity": "2026-11-19T05:47:33+00:00",
                    "idle_deadline": "2099-01-01T00:00:00+00:00", "absolute_deadline": "2099-01-02T00:00:00+00:00",
                    "stop_time": "2026-11-19T06:00:00+00:00", "stop_reason": reason, "processed_at": None,
                },
            }
        def decode(table, entry):
            return entry["data"]
        for term in ("timed OUT", "19 Nov 2026, 11:17:33"):
            match = row("idle_timeout")
            request, conn = self.request()
            conn.fetchrow = AsyncMock(return_value=None)
            first = [row("logout") for _ in range(100)]
            if ":" in term:
                for entry in first:
                    entry["data"]["start_time"] = entry["data"]["last_activity"] = "2026-11-18T01:00:00+00:00"
            conn.fetch.side_effect = [first, [match], []]
            with patch.object(admin_auth, "locked_session", AsyncMock(return_value=({"id": uid}, {}))), \
                 patch.object(admin_auth, "decrypt", side_effect=decode), \
                 patch.object(admin_auth, "decrypt_value", side_effect=stored):
                response = await admin_auth.activity_logs(request, None, 25, None, None, term)
            self.assertEqual([v["sessionId"] for v in json.loads(response.body)["items"]], [str(match["id"])])

    async def test_inverted_dates_rejected(self):
        request, conn = self.request()
        with patch.object(admin_auth, "locked_session", AsyncMock(return_value=({"id": uuid.uuid4()}, {}))):
            with self.assertRaises(admin_auth.HTTPException) as error:
                await admin_auth.activity_logs(
                    request, None, 25, date(2026, 11, 20), date(2026, 11, 19))
        self.assertEqual(error.exception.status_code, 422)
        conn.fetch.assert_not_awaited()
