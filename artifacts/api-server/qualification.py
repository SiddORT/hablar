"""Listener qualification and the optional video call before it.

`eligible_to_listen` is the one rule for who may listen to calls: the agent is Active and the
latest qualification decision is Qualified. The listening-call feature must use it.
"""
import re
import uuid
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from admin_auth import require_intent, unauthorized, user_names
from agent_auth import locked_agent_session
from agent_auth import unauthorized as agent_unauthorized
from training import signed_in

router = APIRouter(prefix="/api/auth/agents", tags=["auth"])
agent_router = APIRouter(prefix="/api/agent/listener-status", tags=["agents"])

NO_AGENT = "Agent not found. Refresh the list and try again."
BAD_LINK = "Paste a Zoom or Google Meet link that starts with https://"
LABELS = {True: "Qualified", False: "Not qualified", None: None}

LATEST = ("SELECT DISTINCT ON (agent_id) agent_id,qualified FROM agent_qualification_decisions "
          "WHERE agent_id=ANY($1::uuid[]) ORDER BY agent_id, id DESC")


async def qualification_states(conn, agent_ids) -> dict:
    """"Qualified" or "Not qualified" for each decided agent; undecided agents are absent."""
    return {row["agent_id"]: LABELS[row["qualified"]] for row in await conn.fetch(LATEST, agent_ids)}


async def qualified(conn, agent_id) -> bool | None:
    """The decision in force, or None when none has been made."""
    return await conn.fetchval(
        "SELECT qualified FROM agent_qualification_decisions WHERE agent_id=$1 ORDER BY id DESC LIMIT 1",
        agent_id)


async def eligible_to_listen(conn, agent_id) -> bool:
    """Qualified and Active. An agent with no decision is not eligible."""
    status = await conn.fetchval("SELECT status FROM agents WHERE id=$1", agent_id)
    return status == "Active" and await qualified(conn, agent_id) is True


def meeting_link(url: str) -> str:
    url = url.strip()
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise HTTPException(422, BAD_LINK) from None
    host = (parts.hostname or "").lower()
    # A backslash or an unusual host can send a browser somewhere other than it appears to.
    if (parts.scheme != "https" or "\\" in url or any(c.isspace() or ord(c) < 32 for c in url)
            or parts.username is not None or parts.password is not None or port not in (None, 443)
            or not re.fullmatch(r"[a-z0-9.-]+", host)
            or not (host == "meet.google.com" or host == "zoom.us" or host.endswith(".zoom.us"))
            or not parts.path.strip("/")):
        raise HTTPException(422, BAD_LINK)
    return url


class QualificationInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    qualified: StrictBool


class VideoCallInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(min_length=1, max_length=500)


def _iso(value):
    return value.isoformat() if value else None


async def review(conn, agent_id):
    decisions = await conn.fetch(
        "SELECT * FROM agent_qualification_decisions WHERE agent_id=$1 ORDER BY id DESC", agent_id)
    calls = await conn.fetch(
        "SELECT * FROM agent_video_calls WHERE agent_id=$1 ORDER BY added_at DESC, id", agent_id)
    names = await user_names(conn, [row["decided_by"] for row in decisions]
                             + [row[key] for row in calls for key in ("added_by", "done_by")])
    return {
        "qualification": LABELS[decisions[0]["qualified"]] if decisions else None,
        "eligible": await eligible_to_listen(conn, agent_id),
        "decisions": [{"id": row["id"], "qualification": LABELS[row["qualified"]],
                       "decidedBy": names.get(row["decided_by"]), "decidedAt": row["decided_at"].isoformat()}
                      for row in decisions],
        "videoCalls": [{
            "id": str(row["id"]), "url": row["url"],
            "status": "done" if row["done_at"] else "replaced" if row["replaced_at"] else "open",
            "addedBy": names.get(row["added_by"]), "addedAt": row["added_at"].isoformat(),
            "doneBy": names.get(row["done_by"]), "doneAt": _iso(row["done_at"]),
        } for row in calls],
    }


async def admin_change(request, agent_id, change=None):
    """Read, or change and read, one agent's review with the agent locked."""
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        if not await conn.fetchrow("SELECT id FROM agents WHERE id=$1 FOR UPDATE", agent_id):
            raise HTTPException(404, NO_AGENT)
        if change:
            await change(conn, session["user_id"])
        return await review(conn, agent_id)


@router.get("/{id}/review")
async def agent_review(id: UUID, request: Request):
    return await admin_change(request, id)


@router.post("/{id}/qualification")
async def decide(id: UUID, request: Request, payload: QualificationInput):
    require_intent(request)

    async def change(conn, user_id):
        # Choosing what is already in force is not a change, so it adds no record.
        if await qualified(conn, id) is not payload.qualified:
            await conn.execute(
                "INSERT INTO agent_qualification_decisions(agent_id,qualified,decided_by) VALUES($1,$2,$3)",
                id, payload.qualified, user_id)

    return await admin_change(request, id, change)


@router.post("/{id}/video-calls")
async def add_video_call(id: UUID, request: Request, payload: VideoCallInput):
    require_intent(request)
    url = meeting_link(payload.url)

    async def change(conn, user_id):
        await conn.execute(
            "UPDATE agent_video_calls SET replaced_at=clock_timestamp() "
            "WHERE agent_id=$1 AND done_at IS NULL AND replaced_at IS NULL", id)
        await conn.execute(
            "INSERT INTO agent_video_calls(id,agent_id,url,added_by) VALUES($1,$2,$3,$4)",
            uuid.uuid4(), id, url, user_id)

    return await admin_change(request, id, change)


@router.post("/{id}/video-calls/{call_id}/done")
async def finish_video_call(id: UUID, call_id: UUID, request: Request):
    require_intent(request)

    async def change(conn, user_id):
        if not await conn.fetchval(
                "UPDATE agent_video_calls SET done_at=clock_timestamp(),done_by=$3 "
                "WHERE id=$1 AND agent_id=$2 AND done_at IS NULL AND replaced_at IS NULL RETURNING 1",
                call_id, id, user_id):
            raise HTTPException(409, "That call is already done or has a newer link. Refresh and try again.")

    return await admin_change(request, id, change)


@agent_router.get("")
async def my_listener_status(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_agent_session(conn, request)
        if not session:
            return agent_unauthorized()
        url = await conn.fetchval(
            "SELECT url FROM agent_video_calls WHERE agent_id=$1 AND done_at IS NULL AND replaced_at IS NULL",
            session["agent_id"])
        # The agent hears only that they are qualified, never a refusal or its history.
        return {"qualified": await qualified(conn, session["agent_id"]) is True, "videoCallUrl": url}
