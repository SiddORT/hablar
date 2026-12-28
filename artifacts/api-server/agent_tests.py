"""Agent tests: the superadmin's questions, assignments and review, and the agent's attempts.

Each attempt holds its own copy of the questions, so editing a test never changes what an agent
was asked, answered or scored. Nothing sent to an agent includes correct answers, reference
answers or marks.
"""
import json
import uuid
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator, model_validator

from admin_auth import actor_names, require_intent, unauthorized, user_names
from agent_auth import locked_agent_session
from agent_auth import unauthorized as agent_unauthorized
from auth_crypto import decrypt
from training import keep_signed_in, signed_in

router = APIRouter(prefix="/api/auth/training", tags=["auth"])
agent_router = APIRouter(prefix="/api/agent/tests", tags=["agents"])

AttemptStatus = Literal["not_started", "submitted", "passed", "failed"]
MAX_QUESTIONS = 200
# Questions and written answers are far longer than other requests.
MAX_TEST_BODY_BYTES = 8 * 1024 * 1024

NO_TEST = "Test not found. Refresh the list and try again."
NO_ATTEMPT = "That test is not assigned to you."
NO_REVIEW = "Attempt not found. Refresh the list and try again."
SUBMITTED = "This test has already been submitted and cannot be changed."
REVIEWED = "This attempt already has a final result, which cannot be changed."
NOT_SUBMITTED = "The agent has not submitted this test yet."
NO_QUESTIONS = "Add at least one question to this test before assigning it."
NOT_ACTIVE_AGENT = "Only Active agents can be assigned, because Inactive agents cannot sign in."


class QuestionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["objective", "subjective"]
    prompt: str = Field(min_length=1, max_length=2000)
    marks: StrictInt = Field(ge=1, le=1000)
    choices: list[str] = Field(default_factory=list, max_length=10)
    correctChoice: StrictInt | None = None
    referenceAnswer: str = Field(default="", max_length=4000)

    @field_validator("prompt", "referenceAnswer", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("choices")
    @classmethod
    def written_choices(cls, value):
        value = [choice.strip() for choice in value]
        if any(not choice or len(choice) > 500 for choice in value):
            raise ValueError("Every choice needs up to 500 characters.")
        return value

    @model_validator(mode="after")
    def fits_its_kind(self):
        if self.kind == "objective":
            if len(self.choices) < 2 or self.correctChoice is None or not 0 <= self.correctChoice < len(self.choices):
                raise ValueError("An objective question needs two or more choices and one marked correct.")
            if self.referenceAnswer:
                raise ValueError("Only subjective questions have a reference answer.")
        elif self.choices or self.correctChoice is not None:
            raise ValueError("A subjective question has no choices.")
        return self


class TestInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=150)
    questions: list[QuestionInput] = Field(default_factory=list, max_length=MAX_QUESTIONS)

    @field_validator("title", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value


class TestAssignInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    testId: UUID
    agentIds: list[UUID] = Field(min_length=1, max_length=100)

    @field_validator("agentIds")
    @classmethod
    def unique_ids(cls, value):
        return list(dict.fromkeys(value))


class MarkInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    questionId: UUID
    marks: StrictInt = Field(ge=0, le=1000)


class ResultInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    result: Literal["Passed", "Failed"]
    marks: list[MarkInput] = Field(default_factory=list, max_length=MAX_QUESTIONS)


class AnswerInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    questionId: UUID
    choice: StrictInt | None = None
    text: str | None = Field(default=None, max_length=5000)


class SubmitInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    answers: list[AnswerInput] = Field(default_factory=list, max_length=MAX_QUESTIONS)


def attempt_status(row) -> str:
    if row["result"]:
        return row["result"].lower()
    return "submitted" if row["submitted_at"] else "not_started"


def _iso(value):
    return value.isoformat() if value else None


def paged(items, page, page_size):
    total = len(items)
    pages = max(1, (total + page_size - 1) // page_size)
    page = min(page, pages)
    return {"items": items[(page - 1) * page_size:page * page_size],
            "total": total, "page": page, "pageSize": page_size, "totalPages": pages}


# Admin: tests

TESTS = """
    SELECT t.*, count(q.id)::int AS question_count, coalesce(sum(q.marks), 0)::int AS total_marks
    FROM agent_tests t LEFT JOIN agent_test_questions q ON q.test_id=t.id
"""


def test_summary(row, names):
    return {"id": str(row["id"]), "title": row["title"], "questionCount": row["question_count"],
            "totalMarks": row["total_marks"], "createdAt": row["created_at"].isoformat(),
            "createdBy": names.get(row["created_by"]), "updatedBy": names.get(row["updated_by"]),
            "updatedAt": _iso(row["updated_at"])}


async def whole_test(conn, test_id):
    row = await conn.fetchrow(TESTS + " WHERE t.id=$1 GROUP BY t.id", test_id)
    if not row:
        raise HTTPException(404, NO_TEST)
    questions = await conn.fetch(
        "SELECT * FROM agent_test_questions WHERE test_id=$1 ORDER BY position", test_id)
    return {**test_summary(row, await actor_names(conn, [row])), "questions": [{
        "kind": q["kind"], "prompt": q["prompt"], "marks": q["marks"], "choices": json.loads(q["choices"]),
        "correctChoice": q["correct_choice"], "referenceAnswer": q["reference_answer"],
    } for q in questions]}


async def save_questions(conn, test_id, questions):
    await conn.execute("DELETE FROM agent_test_questions WHERE test_id=$1", test_id)
    await conn.executemany(
        "INSERT INTO agent_test_questions(id,test_id,position,kind,prompt,choices,correct_choice,"
        "reference_answer,marks) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)",
        [(uuid.uuid4(), test_id, position, q.kind, q.prompt, json.dumps(q.choices), q.correctChoice,
          q.referenceAnswer, q.marks) for position, q in enumerate(questions)])


@router.get("/tests")
async def list_tests(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
    search: str = Query(default="", max_length=200),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        if not await signed_in(conn, request):
            return unauthorized()
        rows = await conn.fetch(
            TESTS + " WHERE $1::text='' OR strpos(lower(t.title),lower($1))>0 "
            "GROUP BY t.id ORDER BY t.created_at, t.id", search.strip())
        result = paged(rows, page, pageSize)
        names = await actor_names(conn, result["items"])
    return {**result, "items": [test_summary(row, names) for row in result["items"]]}


@router.get("/tests/{id}")
async def get_test(id: UUID, request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        if not await signed_in(conn, request):
            return unauthorized()
        return await whole_test(conn, id)


@router.post("/tests", status_code=201)
async def create_test(request: Request, payload: TestInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        test_id = uuid.uuid4()
        await conn.execute("INSERT INTO agent_tests(id,title,created_by) VALUES($1,$2,$3)",
                           test_id, payload.title, session["user_id"])
        await save_questions(conn, test_id, payload.questions)
        return await whole_test(conn, test_id)


@router.put("/tests/{id}")
async def update_test(id: UUID, request: Request, payload: TestInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        if not await conn.fetchval(
                "UPDATE agent_tests SET title=$2,updated_at=now(),updated_by=$3 WHERE id=$1 RETURNING 1",
                id, payload.title, session["user_id"]):
            raise HTTPException(404, NO_TEST)
        await save_questions(conn, id, payload.questions)
        return await whole_test(conn, id)


# Admin: assignment and review

@router.post("/test-assignments")
async def assign_test(request: Request, payload: TestAssignInput):
    require_intent(request)
    results = []
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        # Locked in one order, so two assignments cannot deadlock or duplicate.
        agents = await conn.fetch(
            "SELECT id,status FROM agents WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", payload.agentIds)
        if len(agents) != len(payload.agentIds):
            raise HTTPException(404, "An agent no longer exists. Refresh the list and try again.")
        if any(row["status"] != "Active" for row in agents):
            raise HTTPException(409, NOT_ACTIVE_AGENT)
        # Locked against an edit, so the copied questions all belong to one version.
        test = await conn.fetchrow("SELECT * FROM agent_tests WHERE id=$1 FOR SHARE", payload.testId)
        if not test:
            raise HTTPException(404, NO_TEST)
        questions = await conn.fetch(
            "SELECT * FROM agent_test_questions WHERE test_id=$1 ORDER BY position", payload.testId)
        if not questions:
            raise HTTPException(409, NO_QUESTIONS)
        for agent_id in payload.agentIds:
            latest = await conn.fetchrow(
                "SELECT number,result,submitted_at FROM agent_test_attempts WHERE agent_id=$1 AND test_id=$2 "
                "ORDER BY number DESC LIMIT 1", agent_id, payload.testId)
            if latest and latest["result"] != "Failed":
                results.append({"agentId": str(agent_id), "assigned": False, "message":
                                "Already passed this test." if latest["result"] else
                                "Already has this test and it is not finished."})
                continue
            attempt_id = uuid.uuid4()
            await conn.execute(
                "INSERT INTO agent_test_attempts(id,agent_id,test_id,number,title,assigned_by) "
                "VALUES($1,$2,$3,$4,$5,$6)", attempt_id, agent_id, payload.testId,
                latest["number"] + 1 if latest else 1, test["title"], session["user_id"])
            await conn.executemany(
                "INSERT INTO agent_test_attempt_questions(id,attempt_id,position,kind,prompt,choices,"
                "correct_choice,reference_answer,marks) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)",
                [(uuid.uuid4(), attempt_id, q["position"], q["kind"], q["prompt"], q["choices"],
                  q["correct_choice"], q["reference_answer"], q["marks"]) for q in questions])
            results.append({"agentId": str(agent_id), "assigned": True,
                            "message": "Assigned again." if latest else "Assigned."})
    return {"results": results}


ATTEMPTS = """
    SELECT t.*, count(q.id)::int AS question_count, sum(q.marks)::int AS total_marks,
           sum(q.awarded_marks)::int AS awarded_total,
           NOT EXISTS(SELECT 1 FROM agent_test_attempts n WHERE n.agent_id=t.agent_id AND n.test_id=t.test_id
                      AND n.number>t.number) AS latest
    FROM agent_test_attempts t JOIN agent_test_attempt_questions q ON q.attempt_id=t.id
"""


def attempt_summary(row, agent, data, names):
    return {
        "attemptId": str(row["id"]), "testId": str(row["test_id"]), "agentId": str(row["agent_id"]),
        "agentName": data["name"], "agentEmail": data["email"], "agentStatus": agent["status"],
        "title": row["title"], "number": row["number"], "status": attempt_status(row),
        "questionCount": row["question_count"], "totalMarks": row["total_marks"],
        # A total means something only once every written answer has its marks.
        "score": row["awarded_total"] if row["result"] else None,
        "canReassign": row["result"] == "Failed" and row["latest"] and agent["status"] == "Active",
        "assignedAt": row["assigned_at"].isoformat(), "assignedBy": names.get(row["assigned_by"]),
        "submittedAt": _iso(row["submitted_at"]), "reviewedAt": _iso(row["reviewed_at"]),
        "reviewedBy": names.get(row["reviewed_by"]),
    }


async def attempt_summaries(conn, rows):
    agents = {row["id"]: row for row in await conn.fetch(
        "SELECT * FROM agents WHERE id=ANY($1::uuid[])", [row["agent_id"] for row in rows])}
    data = {agent_id: decrypt("agents", row) for agent_id, row in agents.items()}
    names = await user_names(conn, [row[key] for row in rows for key in ("assigned_by", "reviewed_by")])
    return [attempt_summary(row, agents[row["agent_id"]], data[row["agent_id"]], names) for row in rows]


@router.get("/attempts")
async def list_attempts(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
    status: AttemptStatus | None = None,
    search: str = Query(default="", max_length=200),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        if not await signed_in(conn, request):
            return unauthorized()
        rows = await conn.fetch(ATTEMPTS + " GROUP BY t.id ORDER BY t.assigned_at DESC, t.id")
        if status:
            rows = [row for row in rows if attempt_status(row) == status]
        # Names are encrypted, so search after decrypting and before paging.
        items = await attempt_summaries(conn, rows)
    term = search.strip().lower()
    if term:
        items = [item for item in items if any(
            term in item[key].lower() for key in ("agentName", "agentEmail", "title"))]
    return paged(items, page, pageSize)


async def reviewed_detail(conn, attempt_id):
    row = await conn.fetchrow(ATTEMPTS + " WHERE t.id=$1 GROUP BY t.id", attempt_id)
    if not row:
        raise HTTPException(404, NO_REVIEW)
    questions = await conn.fetch(
        "SELECT * FROM agent_test_attempt_questions WHERE attempt_id=$1 ORDER BY position", attempt_id)
    return {**(await attempt_summaries(conn, [row]))[0], "questions": [{
        "id": str(q["id"]), "kind": q["kind"], "prompt": q["prompt"], "marks": q["marks"],
        "choices": json.loads(q["choices"]), "correctChoice": q["correct_choice"],
        "referenceAnswer": q["reference_answer"], "answerChoice": q["answer_choice"],
        "answerText": q["answer_text"], "awardedMarks": q["awarded_marks"],
    } for q in questions]}


@router.get("/attempts/{id}")
async def get_attempt(id: UUID, request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        if not await signed_in(conn, request):
            return unauthorized()
        return await reviewed_detail(conn, id)


@router.post("/attempts/{id}/result")
async def review_attempt(id: UUID, request: Request, payload: ResultInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        attempt = await conn.fetchrow("SELECT * FROM agent_test_attempts WHERE id=$1 FOR UPDATE", id)
        if not attempt:
            raise HTTPException(404, NO_REVIEW)
        if not attempt["submitted_at"]:
            raise HTTPException(409, NOT_SUBMITTED)
        if attempt["result"]:
            raise HTTPException(409, REVIEWED)
        written = {row["id"]: row["marks"] for row in await conn.fetch(
            "SELECT id,marks FROM agent_test_attempt_questions WHERE attempt_id=$1 AND kind='subjective'", id)}
        given = {mark.questionId: mark.marks for mark in payload.marks}
        if len(given) != len(payload.marks) or given.keys() != written.keys():
            raise HTTPException(422, "Give marks to every subjective answer, and only to those.")
        if any(marks > written[question] for question, marks in given.items()):
            raise HTTPException(422, "Marks cannot be more than the question carries.")
        if given:
            await conn.executemany(
                "UPDATE agent_test_attempt_questions SET awarded_marks=$2 WHERE id=$1", list(given.items()))
        await conn.execute(
            "UPDATE agent_test_attempts SET result=$2,reviewed_by=$3,reviewed_at=clock_timestamp() WHERE id=$1",
            id, payload.result, session["user_id"])
        return await reviewed_detail(conn, id)


# Agent

def my_item(row):
    """What an agent may know about an attempt. No answers, marks or scores."""
    return {"attemptId": str(row["id"]), "title": row["title"], "number": row["number"],
            "status": attempt_status(row), "questionCount": row["question_count"],
            "assignedAt": row["assigned_at"].isoformat(), "submittedAt": _iso(row["submitted_at"])}


@agent_router.get("")
async def my_tests(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_agent_session(conn, request)
        if not session:
            return agent_unauthorized()
        rows = await conn.fetch(
            ATTEMPTS + " WHERE t.agent_id=$1 GROUP BY t.id ORDER BY t.assigned_at DESC, t.id",
            session["agent_id"])
    return {"items": [my_item(row) for row in rows]}


async def own_attempt(conn, session, attempt_id):
    # Locked, so two submissions cannot both be accepted.
    await conn.execute("SELECT id FROM agent_test_attempts WHERE id=$1 AND agent_id=$2 FOR UPDATE",
                       attempt_id, session["agent_id"])
    row = await conn.fetchrow(ATTEMPTS + " WHERE t.id=$1 AND t.agent_id=$2 GROUP BY t.id",
                              attempt_id, session["agent_id"])
    if not row:
        # The same answer for another agent's test as for one that never existed.
        raise HTTPException(404, NO_ATTEMPT)
    return row


@agent_router.get("/{attempt_id}")
async def my_test(attempt_id: UUID, request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, data = await locked_agent_session(conn, request)
        if not session:
            return agent_unauthorized()
        row = await own_attempt(conn, session, attempt_id)
        # Questions are given out only while there is still something to answer.
        questions = [] if row["submitted_at"] else await conn.fetch(
            "SELECT id,kind,prompt,choices FROM agent_test_attempt_questions WHERE attempt_id=$1 "
            "ORDER BY position", attempt_id)
        await keep_signed_in(conn, session, data)
    return {**my_item(row), "questions": [{
        "id": str(q["id"]), "kind": q["kind"], "prompt": q["prompt"], "choices": json.loads(q["choices"]),
    } for q in questions]}


@agent_router.post("/{attempt_id}/active", status_code=204)
async def still_answering(attempt_id: UUID, request: Request):
    """Writing answers counts as activity, so a long test does not time the session out."""
    require_intent(request, "agent")
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, data = await locked_agent_session(conn, request)
        if not session:
            return agent_unauthorized()
        await own_attempt(conn, session, attempt_id)
        await keep_signed_in(conn, session, data)
    return Response(status_code=204)


@agent_router.post("/{attempt_id}/submit")
async def submit_test(attempt_id: UUID, request: Request, payload: SubmitInput):
    require_intent(request, "agent")
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, data = await locked_agent_session(conn, request)
        if not session:
            return agent_unauthorized()
        row = await own_attempt(conn, session, attempt_id)
        if row["submitted_at"]:
            raise HTTPException(409, SUBMITTED)
        questions = await conn.fetch(
            "SELECT * FROM agent_test_attempt_questions WHERE attempt_id=$1", attempt_id)
        answers = {answer.questionId: answer for answer in payload.answers}
        if len(answers) != len(payload.answers) or not answers.keys() <= {q["id"] for q in questions}:
            raise HTTPException(422, "Those answers do not match this test. Reload the page and try again.")
        stored = []
        for q in questions:
            answer = answers.get(q["id"])
            choice = text = awarded = None
            if q["kind"] == "objective":
                choice = answer.choice if answer else None
                if choice is not None and not 0 <= choice < len(json.loads(q["choices"])):
                    raise HTTPException(422, "Choose one of the listed answers.")
                awarded = q["marks"] if choice == q["correct_choice"] else 0
            else:
                text = (answer.text or "").strip() or None if answer else None
            stored.append((q["id"], choice, text, awarded))
        await conn.executemany(
            "UPDATE agent_test_attempt_questions SET answer_choice=$2,answer_text=$3,awarded_marks=$4 "
            "WHERE id=$1", stored)
        await conn.execute(
            "UPDATE agent_test_attempts SET submitted_at=clock_timestamp() WHERE id=$1", attempt_id)
        item = my_item(await own_attempt(conn, session, attempt_id))
        await keep_signed_in(conn, session, data)
    return item
