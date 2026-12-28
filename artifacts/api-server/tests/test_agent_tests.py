"""Agent tests, video calls and qualification against an isolated PostgreSQL schema."""
import json
import os
import unittest
import uuid

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import qualification
import test_training as training_tests

ADMIN = "/api/auth/training"
AGENTS = "/api/auth/agents"
MINE = "/api/agent/tests"
STATUS = "/api/agent/listener-status"
SECRET = "Reflect the feeling back"
HIDDEN = ("correct", "reference", "marks", "score", "awarded", SECRET.lower())


async def call(method, url, body=None, **options):
    """As test_training.call, with the agent portal's intent for the portal's own routes."""
    if url.startswith("/api/agent/"):
        options.setdefault("intent", "agent")
    return await training_tests.call(method, url, body, **options)


def objective(**changes):
    return {"kind": "objective", "prompt": "What comes first?", "marks": 2,
            "choices": ["Advise", "Listen"], "correctChoice": 1, **changes}


def subjective(**changes):
    return {"kind": "subjective", "prompt": "How would you comfort a caller?", "marks": 5,
            "referenceAnswer": SECRET, **changes}


class MeetingLinkTests(unittest.TestCase):
    def test_only_https_zoom_or_meet_links(self):
        for url in ("https://zoom.us/j/123456?pwd=abc", "https://us02web.zoom.us/j/1",
                    "https://meet.google.com/abc-defg-hij", " https://ZOOM.US/j/1 "):
            self.assertEqual(qualification.meeting_link(url), url.strip())
        for url in ("http://zoom.us/j/1", "javascript:alert(1)", "https://zoom.us", "https://meet.google.com/",
                    "https://zoom.us.example.org/j/1", "https://examplezoom.us/j/1",
                    "https://google.com/abc", "https://user@zoom.us/j/1", "https://zoom.us:8443/j/1",
                    "https://evil.example\\.zoom.us/j/1", "https://zoom.us/j/1 x", "https://[zoom.us/j"):
            with self.assertRaises(qualification.HTTPException, msg=url):
                qualification.meeting_link(url)


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class AgentTestDatabaseTests(unittest.IsolatedAsyncioTestCase):
    sign_in = training_tests.TrainingDatabaseTests.sign_in
    asyncSetUp = training_tests.TrainingDatabaseTests.asyncSetUp
    asyncTearDown = training_tests.TrainingDatabaseTests.asyncTearDown
    agent = training_tests.TrainingDatabaseTests.agent

    async def ok(self, method, url, body=None, status=200, **options):
        got, result = await call(method, url, body, **options)
        self.assertEqual(got, status, result)
        return result

    async def make_test(self, *questions, title="Listening basics"):
        return (await self.ok("POST", f"{ADMIN}/tests",
                              {"title": title, "questions": list(questions)}, 201))["id"]

    async def assign(self, test_id, *agent_ids, status=200):
        return await self.ok("POST", f"{ADMIN}/test-assignments",
                             {"testId": test_id, "agentIds": list(agent_ids)}, status)

    async def mine(self, token):
        return (await self.ok("GET", MINE, agent=token))["items"]

    def assertNothingHidden(self, body):
        text = json.dumps(body).lower()
        for word in HIDDEN:
            self.assertNotIn(word, text)

    async def test_access_control(self):
        agent_id, token = await self.agent()
        other_id, other = await self.agent("Ravi", number=1)
        test_id = await self.make_test(objective())
        await self.assign(test_id, agent_id)
        attempt = (await self.mine(token))[0]["attemptId"]
        ident = uuid.uuid4()
        admin_routes = (
            ("GET", f"{ADMIN}/tests", None), ("GET", f"{ADMIN}/tests/{test_id}", None),
            ("POST", f"{ADMIN}/tests", {"title": "x"}), ("PUT", f"{ADMIN}/tests/{test_id}", {"title": "x"}),
            ("POST", f"{ADMIN}/test-assignments", {"testId": test_id, "agentIds": [agent_id]}),
            ("GET", f"{ADMIN}/attempts", None), ("GET", f"{ADMIN}/attempts/{attempt}", None),
            ("POST", f"{ADMIN}/attempts/{attempt}/result", {"result": "Passed"}),
            ("GET", f"{AGENTS}/{agent_id}/review", None),
            ("POST", f"{AGENTS}/{agent_id}/qualification", {"qualified": True}),
            ("POST", f"{AGENTS}/{agent_id}/video-calls", {"url": "https://zoom.us/j/1"}),
            ("POST", f"{AGENTS}/{agent_id}/video-calls/{ident}/done", None))
        for method, url, body in admin_routes:
            for who in ({"admin": False}, {"agent": token}):
                self.assertEqual((await call(method, url, body, **who))[0], 401, url)
            if method != "GET":
                self.assertEqual((await call(method, url, body, intent="agent"))[0], 403, url)
        mine = (("GET", f"{MINE}/{attempt}", None), ("POST", f"{MINE}/{attempt}/active", None),
                ("POST", f"{MINE}/{attempt}/submit", {"answers": []}))
        for method, url, body in mine:
            self.assertEqual((await call(method, url, body, agent=other))[0], 404, url)
            self.assertEqual((await call(method, url, body))[0], 401, url)
            if method == "POST":
                self.assertEqual((await call(method, url, body, agent=token, intent="admin"))[0], 403, url)
        self.assertEqual(await self.mine(other), [])
        self.assertEqual((await call("GET", STATUS))[0], 401)

    async def test_editing_and_assigning(self):
        first, token = await self.agent()
        inactive, _ = await self.agent("Bea", "Inactive", number=2)
        for bad in (objective(correctChoice=2), objective(choices=["One"]), objective(correctChoice=None),
                    objective(marks=0), objective(marks=1.5), subjective(choices=["a", "b"]),
                    subjective(prompt=" ")):
            status, body = await call("POST", f"{ADMIN}/tests", {"title": "T", "questions": [bad]})
            self.assertEqual(status, 422, bad)
            self.assertTrue(body["detail"].startswith("Check the test"))
        empty = await self.make_test()
        await self.assign(empty, first, status=409)
        # Far more than other requests may carry.
        long = await self.make_test(*[subjective(referenceAnswer="x" * 4000)] * 30, title="Long")
        self.assertEqual((await self.ok("GET", f"{ADMIN}/tests/{long}"))["totalMarks"], 150)
        test_id = await self.make_test(objective(), subjective())
        await self.assign(test_id, first, inactive, status=409)
        self.assertEqual(await self.mine(token), [])
        self.assertTrue((await self.assign(test_id, first))["results"][0]["assigned"])
        again = (await self.assign(test_id, first))["results"][0]
        self.assertFalse(again["assigned"])
        # Editing the test leaves the assigned copy alone.
        await self.ok("PUT", f"{ADMIN}/tests/{test_id}",
                      {"title": "Changed", "questions": [objective(prompt="New question")]})
        attempt = (await self.mine(token))[0]
        self.assertEqual(attempt["title"], "Listening basics")
        detail = await self.ok("GET", f"{MINE}/{attempt['attemptId']}", agent=token)
        self.assertEqual([q["prompt"] for q in detail["questions"]],
                         ["What comes first?", "How would you comfort a caller?"])
        listed = await self.ok("GET", f"{ADMIN}/tests?search=changed")
        self.assertEqual((listed["total"], listed["items"][0]["questionCount"], listed["items"][0]["updatedBy"]),
                         (1, 1, "Meera"))

    async def test_submit_once_mark_and_reassign(self):
        agent_id, token = await self.agent()
        test_id = await self.make_test(objective(), objective(marks=3), subjective())
        await self.assign(test_id, agent_id)
        item = (await self.mine(token))[0]
        url = f"{MINE}/{item['attemptId']}"
        admin = f"{ADMIN}/attempts/{item['attemptId']}"
        detail = await self.ok("GET", url, agent=token)
        self.assertNothingHidden(detail)
        first, second, written = [q["id"] for q in detail["questions"]]
        await self.ok("POST", f"{admin}/result", {"result": "Passed", "marks": []}, 409)
        for answers in ([{"questionId": str(uuid.uuid4()), "choice": 0}], [{"questionId": first, "choice": 5}],
                        [{"questionId": first, "choice": 0}, {"questionId": first, "choice": 1}]):
            await self.ok("POST", f"{url}/submit", {"answers": answers}, 422, agent=token)
        answers = [{"questionId": first, "choice": 1}, {"questionId": second, "choice": 0},
                   {"questionId": written, "text": "I would listen. " * 200}]
        submitted = await self.ok("POST", f"{url}/submit", {"answers": answers}, agent=token)
        self.assertEqual(submitted["status"], "submitted")
        self.assertNothingHidden(submitted)
        await self.ok("POST", f"{url}/submit", {"answers": []}, 409, agent=token)
        closed = await self.ok("GET", url, agent=token)
        self.assertEqual(closed["questions"], [])
        self.assertNothingHidden(closed)

        review = await self.ok("GET", admin)
        self.assertEqual([q["awardedMarks"] for q in review["questions"]], [2, 0, None])
        self.assertEqual((review["questions"][2]["referenceAnswer"], review["score"], review["totalMarks"]),
                         (SECRET, None, 10))
        for marks in ([], [{"questionId": written, "marks": 6}], [{"questionId": first, "marks": 1}],
                      [{"questionId": written, "marks": 1}] * 2):
            await self.ok("POST", f"{admin}/result", {"result": "Failed", "marks": marks}, 422)
        done = await self.ok("POST", f"{admin}/result",
                             {"result": "Failed", "marks": [{"questionId": written, "marks": 4}]})
        self.assertEqual((done["status"], done["score"], done["reviewedBy"], done["canReassign"]),
                         ("failed", 6, "Meera", True))
        await self.ok("POST", f"{admin}/result",
                      {"result": "Passed", "marks": [{"questionId": written, "marks": 5}]}, 409)
        result = await self.mine(token)
        self.assertEqual(result[0]["status"], "failed")
        self.assertNothingHidden(result)

        # Again only because the admin reassigns it; the earlier attempt stays.
        self.assertTrue((await self.assign(test_id, agent_id))["results"][0]["assigned"])
        self.assertEqual([(a["number"], a["status"]) for a in await self.mine(token)],
                         [(2, "not_started"), (1, "failed")])
        retry = (await self.mine(token))[0]["attemptId"]
        await self.ok("POST", f"{MINE}/{retry}/submit", {"answers": []}, agent=token)
        written = (await self.ok("GET", f"{ADMIN}/attempts/{retry}"))["questions"][2]["id"]
        await self.ok("POST", f"{ADMIN}/attempts/{retry}/result",
                      {"result": "Passed", "marks": [{"questionId": written, "marks": 0}]})
        self.assertFalse((await self.assign(test_id, agent_id))["results"][0]["assigned"])
        listed = await self.ok("GET", f"{ADMIN}/attempts?search=asha")
        self.assertEqual([(a["number"], a["status"], a["score"]) for a in listed["items"]],
                         [(2, "passed", 0), (1, "failed", 6)])
        self.assertEqual([a["canReassign"] for a in listed["items"]], [False, False])
        self.assertEqual((await self.ok("GET", f"{ADMIN}/attempts?status=failed"))["total"], 1)
        for statement in ("UPDATE agent_test_attempts SET result='Passed'", "DELETE FROM agent_test_attempts"):
            with self.assertRaises(Exception):
                await self.pool.execute(statement)

    async def test_video_call(self):
        agent_id, token = await self.agent()
        url = f"{AGENTS}/{agent_id}"
        await self.ok("POST", f"{url}/video-calls", {"url": "https://example.com/j/1"}, 422)
        first = (await self.ok("POST", f"{url}/video-calls", {"url": "https://zoom.us/j/1"}))["videoCalls"][0]
        newer = await self.ok("POST", f"{url}/video-calls", {"url": "https://meet.google.com/abc-defg-hij"})
        self.assertEqual([c["status"] for c in newer["videoCalls"]], ["open", "replaced"])
        self.assertEqual((await self.ok("GET", STATUS, agent=token))["videoCallUrl"],
                         "https://meet.google.com/abc-defg-hij")
        await self.ok("POST", f"{url}/video-calls/{first['id']}/done", None, 409)
        done = await self.ok("POST", f"{url}/video-calls/{newer['videoCalls'][0]['id']}/done")
        self.assertEqual((done["videoCalls"][0]["status"], done["videoCalls"][0]["doneBy"]), ("done", "Meera"))
        self.assertEqual(len(done["videoCalls"]), 2)
        self.assertIsNone((await self.ok("GET", STATUS, agent=token))["videoCallUrl"])

    async def test_qualification_history_and_eligibility(self):
        agent_id, token = await self.agent()
        key = uuid.UUID(agent_id)
        url = f"{AGENTS}/{agent_id}"

        async def state():
            listed = (await self.ok("GET", AGENTS))["items"][0]["qualification"]
            async with self.pool.acquire() as conn:
                return listed, await qualification.eligible_to_listen(conn, key)

        self.assertEqual(await state(), (None, False))
        self.assertFalse((await self.ok("GET", STATUS, agent=token))["qualified"])
        await self.ok("POST", f"{url}/qualification", {"qualified": True})
        self.assertEqual(await state(), ("Qualified", True))
        self.assertTrue((await self.ok("GET", STATUS, agent=token))["qualified"])
        await self.ok("POST", f"{url}/qualification", {"qualified": True})
        changed = await self.ok("POST", f"{url}/qualification", {"qualified": False})
        self.assertEqual([(d["qualification"], d["decidedBy"]) for d in changed["decisions"]],
                         [("Not qualified", "Meera"), ("Qualified", "Meera")])
        self.assertTrue(all(d["decidedAt"] for d in changed["decisions"]))
        self.assertEqual(await state(), ("Not qualified", False))
        await self.ok("POST", f"{url}/qualification", {"qualified": True})
        status = await self.ok("PATCH", f"{url}/status", {"status": "Inactive"})
        self.assertEqual(status["qualification"], "Qualified")
        self.assertEqual(await state(), ("Qualified", False))
        await self.ok("POST", f"{AGENTS}/{uuid.uuid4()}/qualification", {"qualified": True}, 404)
        with self.assertRaises(Exception):
            await self.pool.execute("DELETE FROM agent_qualification_decisions")


if __name__ == "__main__":
    unittest.main()
