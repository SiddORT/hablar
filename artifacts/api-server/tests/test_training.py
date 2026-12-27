"""Agent training against an isolated PostgreSQL schema. No email is sent."""
import base64
import io
import json
import os
import smtplib
import unittest
import uuid
import zipfile
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from urllib.parse import urlsplit

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import agent_auth
import agents
import fastapi_app
import training
import test_communication_settings as settings_tests
from auth_crypto import decrypt

ADMIN = "/api/auth/training"
MINE = "/api/agent/training"
PDF = b"%PDF-1.4\n% a very private training note\n%%EOF"
OLE = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 64
YOUTUBE = "https://www.youtube.com/watch?v=abcdefghijk"


def office(part):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("[Content_Types].xml", "<Types/>")
        archive.writestr(part, "<x/>")
    return buffer.getvalue()


def document(name="Guide.pdf", data=PDF, **changes):
    return {"title": "Listening guide", "fileName": name,
            "fileData": base64.b64encode(data).decode(), **changes}


async def call(method, url, body=None, *, admin=True, agent=None, intent=None, extra_headers=()):
    """One request through the whole application. Returns (status, JSON or bytes)."""
    parts = urlsplit(url)
    raw = json.dumps(body).encode() if body is not None else b""
    cookie = (f"{agent_auth.COOKIE}={agent}" if agent
              else f"hablar_admin={settings_tests.TOKEN}" if admin else "")
    intent = intent or ("agent" if parts.path.startswith(MINE) else "admin")
    headers = [(b"host", b"testserver"), (b"content-type", b"application/json"),
               (b"content-length", str(len(raw)).encode()), (b"cookie", cookie.encode()),
               (b"x-hablar-intent", intent.encode()), (b"origin", b"https://testserver"), *extra_headers]
    scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
             "method": method, "scheme": "https", "path": parts.path, "raw_path": parts.path.encode(),
             "query_string": parts.query.encode(), "root_path": "", "headers": headers,
             "client": ("127.0.0.1", 12345), "server": ("testserver", 443)}
    messages = []

    async def receive():
        return {"type": "http.request", "body": raw, "more_body": False}

    async def send(message):
        messages.append(message)

    await fastapi_app.app(scope, receive, send)
    status = next(m["status"] for m in messages if m["type"] == "http.response.start")
    content = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    try:
        return status, json.loads(content)
    except ValueError:
        return status, content


class LinkAndFileTests(unittest.TestCase):
    def test_video_links(self):
        for url in (YOUTUBE, "https://youtu.be/abcdefghijk?t=3", "https://m.youtube.com/shorts/abcdefghijk",
                    "https://www.youtube.com/embed/abcdefghijk"):
            self.assertEqual(training.video_source(url)[:2], ("youtube", "abcdefghijk"), url)
        self.assertEqual(training.video_source("https://vimeo.com/123456")[:2], ("vimeo", "123456"))
        self.assertEqual(training.video_source("https://vimeo.com/123456/ab12cd")[1], "123456:ab12cd")
        for url in ("https://youtube.com.example.org/watch?v=abcdefghijk",
                    "https://example.com/training.mp4"):
            self.assertEqual(training.video_source(url)[0], "other")
        for url in ("javascript:alert(1)", "http://youtu.be/abcdefghijk", "https://a b", "nope",
                    "https://user:pass@example.com/x"):
            with self.assertRaises(training.HTTPException, msg=url):
                training.video_source(url)

    def test_files_are_checked_by_name_and_content(self):
        good = {"a.pdf": PDF, "a.doc": OLE + "WordDocument".encode("utf-16-le"),
                "a.ppt": OLE + "PowerPoint Document".encode("utf-16-le"),
                "a.docx": office("word/document.xml"), "a.PPTX": office("ppt/presentation.xml")}
        for name, data in good.items():
            self.assertEqual(training.checked_file(training.DocumentInput(**document(name, data)))[2], data)
        for name, data in (("a.exe", PDF), ("a", PDF), ("a.pdf", b"MZ not a pdf"),
                           ("a.docx", office("ppt/presentation.xml")), ("a.docx", PDF),
                           ("a.doc", OLE), ("a.pptx", b"PK\x03\x04junk")):
            with self.assertRaises(training.HTTPException, msg=name) as refused:
                training.checked_file(training.DocumentInput(**document(name, data)))
            self.assertEqual(refused.exception.status_code, 422)
        # A path or header characters never survive into the stored name.
        name = training.checked_file(training.DocumentInput(**document('..\\x/é";\r\n.pdf')))[0]
        self.assertRegex(name, r"^[A-Za-z0-9 ._()-]+\.pdf$")

    def test_ranges_cannot_exceed_the_time_available(self):
        self.assertEqual(training.merged([[5, 8], [0, 2], [1, 3], [8, 9]]), [[0, 3], [5, 9]])
        self.assertEqual(training.capped_ranges([(0, 50), (60, 90)], 100, 10), ([[0, 10]], 10))
        self.assertEqual(training.capped_ranges([(90, 200)], 100, 60), ([[90, 100]], 10))


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class TrainingDatabaseTests(unittest.IsolatedAsyncioTestCase):
    sign_in = settings_tests.CommunicationSettingsTests.sign_in
    asyncTearDown = settings_tests.CommunicationSettingsTests.asyncTearDown

    async def asyncSetUp(self):
        await settings_tests.CommunicationSettingsTests.asyncSetUp(self)
        self.send = AsyncMock()
        env = patch.dict(os.environ, {"PUBLIC_APP_URL": "https://hablar.example",
                                      "AUTH_ALLOWED_ORIGINS": "https://testserver"})
        env.start()
        self.addCleanup(env.stop)
        sender = patch.object(training, "send_email", self.send)
        sender.start()
        self.addCleanup(sender.stop)

    async def agent(self, name="Asha", status="Active", number=0):
        """A stored agent and, for an Active one, a signed-in cookie."""
        data = {"name": name, "email": f"{name.lower()}@example.com", "mobile": f"+91987654321{number}",
                "mobileCountry": "in"}
        async with self.pool.acquire() as conn, conn.transaction():
            row = await agents.insert(conn, data, "admin", status)
            token, _, _ = await agent_auth.start_session(
                conn, SimpleNamespace(cookies={}), row["id"], False, {"ip": "127.0.0.1", "user_agent": "test"})
        return str(row["id"]), token

    async def video(self, url=YOUTUBE, duration=100, **changes):
        status, body = await call("POST", f"{ADMIN}/materials",
                                  {"title": "Video", "url": url, "durationSeconds": duration, **changes})
        self.assertEqual(status, 201, body)
        return body["id"]

    async def upload(self, **changes):
        status, body = await call("POST", f"{ADMIN}/documents", document(**changes))
        self.assertEqual(status, 201, body)
        return body["id"]

    async def assign(self, agents_, materials):
        return await call("POST", f"{ADMIN}/assignments",
                          {"agentIds": agents_, "materialIds": materials})

    async def items(self, token):
        status, body = await call("GET", MINE, agent=token)
        self.assertEqual(status, 200, body)
        return body

    async def pass_time(self, seconds):
        """As if this long had passed since everything recorded so far."""
        await self.pool.execute(
            "UPDATE training_views SET started_at=started_at-make_interval(secs=>$1)", float(seconds))
        await self.pool.execute(
            "UPDATE training_progress SET clock_at=clock_at-make_interval(secs=>$1)", float(seconds))

    async def report(self, token, assignment, view, **changes):
        status, body = await call("POST", f"{MINE}/{assignment}/progress",
                                  {"viewId": view, **changes}, agent=token)
        self.assertEqual(status, 200, body)
        return body

    async def seconds(self, agent_id):
        status, body = await call("GET", f"{ADMIN}/agent-detail?agentId={agent_id}")
        self.assertEqual(status, 200, body)
        return body

    async def test_upload_limits_and_encrypted_storage(self):
        too_large = PDF + b"0" * (training.MAX_FILE_BYTES - len(PDF) + 1)
        status, body = await call("POST", f"{ADMIN}/documents", document(data=too_large))
        self.assertEqual((status, body["detail"]), (413, training.TOO_LARGE))
        status, body = await call("POST", f"{ADMIN}/documents",
                                  document(data=b"0" * training.MAX_UPLOAD_BODY_BYTES))
        self.assertEqual((status, body["detail"]), (413, training.TOO_LARGE))
        # Without an admin sign-in cookie the large body is refused unread.
        status, body = await call("POST", f"{ADMIN}/documents", document(data=too_large[:-1]), admin=False)
        self.assertEqual(status, 401)
        # Only the upload route takes a large body.
        for url in (f"{ADMIN}/materials", f"{ADMIN}/assignments", "/api/auth/login"):
            self.assertEqual((await call("POST", url, {"x": "0" * 100_000}))[0], 413, url)
        exact = PDF + b"0" * (training.MAX_FILE_BYTES - len(PDF))
        material = await self.upload(data=exact)
        stored = await self.pool.fetchval(
            "SELECT content FROM training_material_files WHERE material_id=$1", uuid.UUID(material))
        self.assertNotIn(b"very private", bytes(stored))
        status, content = await call("POST", f"{ADMIN}/materials/{material}/file")
        self.assertEqual((status, content), (200, exact))
        log = decrypt("download_logs", await self.pool.fetchrow("SELECT * FROM download_logs"))
        self.assertEqual((log["source"], log["file_type"], log["file_name"]), ("Training", "pdf", "Guide.pdf"))

    async def test_only_the_superadmin_manages_training(self):
        _, token = await self.agent()
        material = await self.upload()
        for method, url, body in (
                ("GET", "materials", None), ("GET", "agents", None),
                ("GET", f"agent-detail?agentId={uuid.uuid4()}", None),
                ("GET", f"material-history?materialId={material}", None),
                ("POST", "materials", {"title": "x", "url": YOUTUBE}), ("POST", "documents", document()),
                ("PUT", f"materials/{material}", {"title": "x"}), ("PUT", f"documents/{material}", document()),
                ("PATCH", f"materials/{material}/status", {"status": "Inactive"}),
                ("POST", f"materials/{material}/file", None),
                ("POST", "assignments", {"agentIds": [material], "materialIds": [material]}),
                ("DELETE", f"assignments/{material}", None), ("POST", f"agents/{material}/email", None)):
            for attempt in ({"admin": False}, {"agent": token}):
                self.assertEqual((await call(method, f"{ADMIN}/{url}", body, **attempt))[0], 401, url)
        self.assertEqual((await call("POST", f"{ADMIN}/materials", {"title": "x", "url": YOUTUBE},
                                     intent="agent"))[0], 403)

    async def test_materials_history_and_locking(self):
        video = await self.video(title="Zed", displayOrder=2)
        paper = await self.upload(title="Alpha", displayOrder=1)
        status, listed = await call("GET", f"{ADMIN}/materials")
        self.assertEqual([item["id"] for item in listed["items"]], [paper, video])
        self.assertEqual((await call("GET", f"{ADMIN}/materials?search=zed"))[1]["total"], 1)
        status, changed = await call("PUT", f"{ADMIN}/materials/{video}",
                                     {"title": "Zee", "url": "https://vimeo.com/42", "durationSeconds": 30})
        self.assertEqual((status, changed["provider"], changed["durationSeconds"]), (200, "vimeo", 30))
        self.assertEqual((await call("PUT", f"{ADMIN}/documents/{paper}", document("New.pdf")))[0], 200)
        agent_id, _ = await self.agent()
        self.assertEqual((await self.assign([agent_id], [video, paper]))[0], 200)
        status, body = await call("PUT", f"{ADMIN}/materials/{video}", {"title": "Zee", "url": YOUTUBE})
        self.assertEqual((status, body["detail"]), (409, training.LOCKED))
        status, body = await call("PUT", f"{ADMIN}/documents/{paper}", document("Third.pdf"))
        self.assertEqual((status, body["detail"]), (409, training.LOCKED))
        # The wording can still change, and so can whether it is offered.
        self.assertEqual((await call("PUT", f"{ADMIN}/materials/{video}",
                                     {"title": "Renamed", "url": "https://vimeo.com/42"}))[0], 200)
        await call("PATCH", f"{ADMIN}/materials/{video}/status", {"status": "Inactive"})
        status, history = await call("GET", f"{ADMIN}/material-history?materialId={video}&pageSize=50")
        fields = [(item["field"], item["newValue"]) for item in history["items"]]
        self.assertEqual(fields[:2], [("Status", "Inactive"), ("Title", "Renamed")])
        self.assertIn(("Video link", "https://vimeo.com/42"), fields)
        self.assertEqual(history["items"][0]["changedBy"], "Meera")
        other, _ = await self.agent("Ravi", number=1)
        self.assertEqual((await self.assign([other], [video]))[0], 409)
        for table in ("training_events", "training_material_changes"):
            with self.assertRaises(Exception, msg=table):
                await self.pool.execute(f"DELETE FROM {table}")

    async def test_assigning_email_failure_and_resend(self):
        first, token = await self.agent()
        second, _ = await self.agent("Ravi", number=1)
        inactive, _ = await self.agent("Bea", "Inactive", number=2)
        one, two = await self.video(), await self.upload()
        status, body = await self.assign([first, inactive], [one])
        self.assertEqual((status, body["detail"]), (409, training.NOT_ACTIVE_AGENT))
        self.assertEqual(self.send.await_count, 0)

        async def refuse(_config, message):
            if message["To"] == "ravi@example.com":
                raise smtplib.SMTPRecipientsRefused({})

        self.send.side_effect = refuse
        status, body = await self.assign([first, second], [one, two])
        self.assertEqual([(r["assigned"], r["sent"]) for r in body["results"]], [(2, True), (2, False)])
        self.assertEqual(self.send.await_count, 2)
        message = self.send.await_args_list[0].args[1]
        text = message.get_body(("plain",)).get_content()
        self.assertIn("test will be conducted", text)
        self.assertIn("https://hablar.example/portals/agent-login?next=training", text)
        status, listed = await call("GET", f"{ADMIN}/agents")
        self.assertEqual({item["name"]: (item["emailStatus"], item["total"]) for item in listed["items"]},
                         {"Asha": ("sent", 2), "Ravi": ("failed", 2)})
        self.assertIn("refused", listed["items"][1]["emailMessage"])
        # Nothing new to assign: no duplicate and no email.
        status, body = await self.assign([first], [one, two])
        self.assertEqual((body["results"][0]["assigned"], body["results"][0]["sent"]), (0, None))
        self.assertEqual(self.send.await_count, 2)
        self.assertEqual((await self.items(token))["total"], 2)
        self.send.side_effect = None
        status, body = await call("POST", f"{ADMIN}/agents/{second}/email")
        self.assertEqual((status, body["sent"]), (200, True))
        self.assertEqual((await self.seconds(second))["agent"]["emailStatus"], "sent")
        events = [item["event"] for item in (await self.seconds(second))["history"]["items"]]
        self.assertEqual(events[:2], ["email_sent", "email_failed"])
        with patch.dict(os.environ, {"PUBLIC_APP_URL": ""}):
            status, body = await call("POST", f"{ADMIN}/agents/{second}/email")
        self.assertEqual((body["sent"], body["message"]), (False, training.CANNOT_SEND["address"]))
        status, templates = await call("GET", "/api/auth/templates")
        self.assertIn("training_assignment", [item["event"] for item in templates["items"]])

    async def test_agents_reach_only_their_own_current_assignments(self):
        first, token = await self.agent()
        second, other = await self.agent("Ravi", number=1)
        material = await self.upload()
        await self.assign([first], [material])
        item = (await self.items(token))["items"][0]
        mine = f"{MINE}/{item['assignmentId']}"
        self.assertEqual((await self.items(other))["items"], [])
        view = (await call("POST", f"{mine}/open", agent=token))[1]["viewId"]
        attempts = (("open", None), ("progress", {"viewId": view, "seconds": 5}), ("link", None),
                    ("complete", None), ("file", None))
        for action, body in attempts:
            self.assertEqual((await call("POST", f"{mine}/{action}", body, agent=other))[0], 404, action)
            self.assertEqual((await call("POST", f"{mine}/{action}", body, admin=False))[0], 401, action)
            self.assertEqual((await call("POST", f"{mine}/{action}", body, agent=token,
                                         intent="admin"))[0], 403, action)
        self.assertEqual((await call("GET", MINE))[0], 401)
        self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM download_logs"), 0)
        self.assertEqual((await call("DELETE", f"{ADMIN}/assignments/{item['assignmentId']}"))[0], 204)
        for action, body in attempts:
            self.assertEqual((await call("POST", f"{mine}/{action}", body, agent=token))[0], 404, action)
        detail = await self.seconds(first)
        self.assertEqual((detail["materials"], detail["agent"]["status"]), ([], "none"))
        self.assertEqual([e["event"] for e in detail["history"]["items"]][0], "removed")
        self.assertEqual((await call("GET", f"{ADMIN}/agents"))[1]["total"], 1)
        # Assigning again starts afresh; the earlier assignment stays in the history.
        await self.assign([first], [material])
        self.assertEqual((await self.items(token))["items"][0]["status"], "not_started")
        await self.pool.execute("UPDATE agents SET status='Inactive' WHERE id=$1", uuid.UUID(first))
        self.assertEqual((await call("GET", MINE, agent=token))[0], 401)

    async def test_watched_video_is_capped_by_real_time(self):
        agent_id, token = await self.agent()
        await self.assign([agent_id], [await self.video(duration=100)])
        assignment = (await self.items(token))["items"][0]["assignmentId"]
        view = (await call("POST", f"{MINE}/{assignment}/open", agent=token))[1]["viewId"]
        # Claiming the whole video at once earns only the moment that has passed.
        item = await self.report(token, assignment, view, seconds=100, ranges=[[0, 100]])
        self.assertLess(item["percentWatched"], 3)
        self.assertEqual((await call("POST", f"{MINE}/{assignment}/complete", agent=token))[0], 409)
        await self.pass_time(10)
        item = await self.report(token, assignment, view, seconds=10, ranges=[[0, 10]], position=10)
        self.assertEqual((item["percentWatched"], item["positionSeconds"]), (10, 10))
        # Sending it again straight away adds no time.
        for _ in range(3):
            item = await self.report(token, assignment, view, seconds=10, ranges=[[10, 20]])
        self.assertLessEqual(item["percentWatched"], 12)
        self.assertLessEqual((await self.seconds(agent_id))["materials"][0]["secondsSpent"], 12)
        # Skipping ahead: the last seconds count, the gap does not, nor does a shorter claimed length.
        await self.pass_time(10)
        item = await self.report(token, assignment, view, seconds=5, ranges=[[95, 100]], duration=5)
        self.assertLess(item["percentWatched"], 20)
        self.assertEqual(item["status"], "in_progress")
        # One report never adds more than a minute.
        await self.pass_time(3600)
        item = await self.report(token, assignment, view, seconds=3600, ranges=[[0, 100]])
        self.assertEqual((item["percentWatched"], item["status"]), (65, "in_progress"))
        await self.pass_time(60)
        item = await self.report(token, assignment, view, seconds=26, ranges=[[64, 90]])
        self.assertEqual((item["percentWatched"], item["status"]), (91, "completed"))
        detail = await self.seconds(agent_id)
        self.assertEqual(detail["agent"]["status"], "completed")
        row = detail["materials"][0]
        self.assertFalse(row["selfConfirmed"])
        self.assertLessEqual(row["secondsSpent"], 105)
        self.assertTrue(row["firstOpenedAt"] and row["lastViewedAt"] and row["completedAt"])
        self.assertEqual([e["event"] for e in detail["history"]["items"]][:2], ["completed", "opened"])

    async def test_two_materials_cannot_earn_the_same_time_twice(self):
        agent_id, token = await self.agent()
        await self.assign([agent_id], [await self.video(), await self.video(title="Second")])
        views = []
        for item in (await self.items(token))["items"]:
            opened = (await call("POST", f"{MINE}/{item['assignmentId']}/open", agent=token))[1]
            views.append((item["assignmentId"], opened["viewId"]))
        await self.pass_time(30)
        for assignment, view in views:
            await self.report(token, assignment, view, seconds=30, ranges=[[0, 30]])
        self.assertLessEqual((await self.seconds(agent_id))["agent"]["secondsSpent"], 36)

    async def test_self_confirmed_materials(self):
        agent_id, token = await self.agent()
        link = await self.video("https://example.com/talk", None)
        await self.assign([agent_id], [await self.upload(displayOrder=1), link])
        outside, paper = (await self.items(token))["items"]
        self.assertTrue(outside["selfConfirmed"] and paper["selfConfirmed"])
        for item, action in ((outside, "link"), (paper, "file")):
            url = f"{MINE}/{item['assignmentId']}"
            self.assertEqual((await call("POST", f"{url}/complete", agent=token))[0], 409)
            status, body = await call("POST", f"{url}/{action}", agent=token)
            self.assertEqual(status, 200)
            if action == "file":
                self.assertEqual(body, PDF)
            status, done = await call("POST", f"{url}/complete", agent=token)
            self.assertEqual((status, done["status"], done["percentWatched"]), (200, "completed", None))
        log = await self.pool.fetchrow("SELECT * FROM download_logs")
        self.assertEqual((str(log["agent_id"]), log["user_id"]), (agent_id, None))
        status, logs = await call("POST", "/api/auth/download-logs/view", {})
        self.assertEqual((logs["items"][0]["downloadedBy"], logs["items"][0]["fileType"]),
                         ("Asha (Agent)", "PDF"))
        listed = (await call("GET", f"{ADMIN}/agents?status=completed&search=ash"))[1]
        self.assertEqual((listed["total"], listed["items"][0]["completed"]), (1, 2))
        self.assertEqual((await call("GET", f"{ADMIN}/agents?status=not_started"))[1]["total"], 0)


if __name__ == "__main__":
    unittest.main()
