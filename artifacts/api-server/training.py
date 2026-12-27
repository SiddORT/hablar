"""Agent training: the superadmin's materials and assignments, and each agent's progress.

The server keeps all time: reports can never add more time, or more watched video,
than has really passed since the last one.
"""
import asyncio
import base64
import binascii
import io
import json
import logging
import re
import smtplib
import uuid
import zipfile
from datetime import timedelta
from typing import Literal
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from admin_auth import actor_names, locked_session, require_intent, unauthorized, user_names
from agent_auth import locked_agent_session
from agent_auth import unauthorized as agent_unauthorized
from auth_crypto import VERSION, decrypt, decrypt_bytes, encrypt_bytes
from auth_store import duration, instant, now, save_session, stamp
from communication_settings import load_email_configuration
from download_log import logged_download
from email_delivery import event_message, public_app_url, send_email, training_link
from message_templates import load_delivery

logger = logging.getLogger("hablar.training")
router = APIRouter(prefix="/api/auth/training", tags=["auth"])
agent_router = APIRouter(prefix="/api/agent/training", tags=["agents"])

Status = Literal["Active", "Inactive"]
ProgressStatus = Literal["not_started", "in_progress", "completed"]

MAX_FILE_BYTES = 10 * 1024 * 1024
# Base64 grows a file by a third; the rest of the request is a few short fields.
MAX_UPLOAD_BODY_BYTES = (MAX_FILE_BYTES + 2) // 3 * 4 + 16 * 1024
UPLOAD_PATH = re.compile(r"^/api/auth/training/documents(/[0-9a-fA-F-]{36})?/?$")
# The share of a YouTube or Vimeo video that must really have been watched.
REQUIRED_SHARE = 0.9
# The most one report may add, and how much unused time may carry to the next.
MAX_REPORT_SECONDS = 60
CARRY_SECONDS = 5
MAX_VIDEO_SECONDS = 24 * 3600
SIMULTANEOUS_EMAILS = 5

TOO_LARGE = "The document is larger than 10 MB."
WRONG_TYPE = "Upload a PDF, Word or PowerPoint file."
MISMATCH = "The file’s contents do not match its name. Upload a real PDF, Word or PowerPoint file."
LOCKED = ("This material has been assigned, so its file or link cannot be replaced. "
          "Deactivate it and add a new one.")
NOT_ACTIVE_AGENT = "Only Active agents can be assigned, because Inactive agents cannot sign in."
NOT_ASSIGNED = "That training material is not assigned to you."
NO_MATERIAL = "Training material not found. Refresh the list and try again."
CANNOT_SEND = {
    "template_inactive": "The Training assigned email template is inactive. "
                         "Turn it on in Settings → Templates.",
    "template_unavailable": "The Training assigned email template could not be read.",
    "email": "Email is not set up. Check Settings → Communication → Email.",
    "address": "The public app address (PUBLIC_APP_URL) is not configured, so no sign-in link "
               "can be made.",
}


def _trimmed(value):
    return value.strip() if isinstance(value, str) else value


class MaterialDetails(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=150)
    description: str = Field(default="", max_length=1000)
    displayOrder: int = Field(default=0, ge=0, le=1_000_000)

    @field_validator("title", "description", mode="before")
    @classmethod
    def trimmed(cls, value):
        return _trimmed(value)


class VideoInput(MaterialDetails):
    url: str = Field(min_length=1, max_length=500)
    # Read from the player by the admin's browser.
    durationSeconds: float | None = Field(default=None, gt=0, le=MAX_VIDEO_SECONDS, allow_inf_nan=False)


class MaterialUpdateInput(MaterialDetails):
    url: str | None = Field(default=None, max_length=500)
    durationSeconds: float | None = Field(default=None, gt=0, le=MAX_VIDEO_SECONDS, allow_inf_nan=False)


class DocumentInput(MaterialDetails):
    fileName: str = Field(min_length=1, max_length=200)
    fileData: str = Field(min_length=1, max_length=MAX_UPLOAD_BODY_BYTES)


class MaterialStatusInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Status


class AssignInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agentIds: list[UUID] = Field(min_length=1, max_length=100)
    materialIds: list[UUID] = Field(min_length=1, max_length=100)

    @field_validator("agentIds", "materialIds")
    @classmethod
    def unique_ids(cls, value):
        return list(dict.fromkeys(value))


class ProgressInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    viewId: UUID
    seconds: float = Field(default=0, ge=0, le=3600, allow_inf_nan=False)
    ranges: list[tuple[float, float]] = Field(default_factory=list, max_length=20)
    position: float | None = Field(default=None, ge=0, le=MAX_VIDEO_SECONDS, allow_inf_nan=False)
    duration: float | None = Field(default=None, gt=0, le=MAX_VIDEO_SECONDS, allow_inf_nan=False)

    @field_validator("ranges")
    @classmethod
    def finite(cls, value):
        if any(not 0 <= edge <= MAX_VIDEO_SECONDS for pair in value for edge in pair):
            raise ValueError("Watched ranges must be seconds within the video.")
        return value


# Links and files

def video_source(url: str) -> tuple[str, str | None, str]:
    """("youtube" | "vimeo" | "other", player id, the address to keep)."""
    url = url.strip()
    try:
        parts = urlsplit(url)
        parts.port
    except ValueError:
        parts = None
    if (parts is None or parts.scheme != "https" or not parts.hostname or parts.username
            or any(c.isspace() or ord(c) < 32 for c in url)):
        raise HTTPException(422, "Enter a video link that starts with https://")
    host = parts.hostname.lower().removeprefix("www.").removeprefix("m.")
    path = [part for part in parts.path.split("/") if part]
    if host in ("youtube.com", "youtu.be", "youtube-nocookie.com"):
        if host == "youtu.be":
            candidate = path[0] if path else ""
        elif path[:1] == ["watch"]:
            candidate = parse_qs(parts.query).get("v", [""])[0]
        else:
            candidate = path[1] if len(path) > 1 and path[0] in ("embed", "shorts", "live") else ""
        if re.fullmatch(r"[A-Za-z0-9_-]{11}", candidate):
            return "youtube", candidate, url
    if host in ("vimeo.com", "player.vimeo.com"):
        rest = path[1:] if path[:1] == ["video"] else path
        if rest and re.fullmatch(r"[0-9]{1,20}", rest[0]):
            private = (rest[1] if len(rest) > 1 else parse_qs(parts.query).get("h", [""])[0])
            private = private if re.fullmatch(r"[A-Za-z0-9]{4,40}", private) else ""
            return "vimeo", f"{rest[0]}:{private}" if private else rest[0], url
    return "other", None, url


def _office_zip(data: bytes, part: str) -> bool:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            names = set(archive.namelist())
    except Exception:
        return False
    return "[Content_Types].xml" in names and part in names


def _old_office(data: bytes, stream: str) -> bool:
    # An OLE compound file that holds the application's main stream.
    return data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") and stream.encode("utf-16-le") in data


FILE_CHECKS = {
    "pdf": lambda data: data.startswith(b"%PDF-"),
    "doc": lambda data: _old_office(data, "WordDocument"),
    "docx": lambda data: _office_zip(data, "word/document.xml"),
    "ppt": lambda data: _old_office(data, "PowerPoint Document"),
    "pptx": lambda data: _office_zip(data, "ppt/presentation.xml"),
}


def checked_file(payload: DocumentInput) -> tuple[str, str, bytes]:
    """(safe file name, type, content), with the type proven by the content."""
    name = payload.fileName.replace("\\", "/").rsplit("/", 1)[-1].strip()
    stem, dot, extension = name.rpartition(".")
    extension = extension.lower()
    if not dot or extension not in FILE_CHECKS:
        raise HTTPException(422, WRONG_TYPE)
    try:
        data = base64.b64decode(payload.fileData, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(422, "The file could not be read. Choose it again.") from None
    if len(data) > MAX_FILE_BYTES:
        raise HTTPException(413, TOO_LARGE)
    if not FILE_CHECKS[extension](data):
        raise HTTPException(422, MISMATCH)
    # The name goes into a download header, so keep it to plain characters.
    stem = re.sub(r"[^A-Za-z0-9 ._()-]", "_", stem)[:150].strip(" .") or "document"
    return f"{stem}.{extension}", extension, data


# Watched ranges

def merged(ranges) -> list[list[float]]:
    result: list[list[float]] = []
    for start, end in sorted((float(a), float(b)) for a, b in ranges):
        if end <= start:
            continue
        if result and start <= result[-1][1]:
            result[-1][1] = max(result[-1][1], end)
        else:
            result.append([start, end])
    return result


def covered(ranges) -> float:
    return sum(end - start for start, end in ranges)


def capped_ranges(ranges, length: float, budget: float):
    """The reported ranges within the video, cut to no more than the time available."""
    kept, used = [], 0.0
    for start, end in ranges:
        start, end = max(0.0, start), min(length, end)
        end = min(end, start + budget - used)
        if end > start:
            kept.append([start, end])
            used += end - start
    return kept, used


def measured(row) -> bool:
    return row["provider"] in ("youtube", "vimeo")


def percent_watched(row) -> int | None:
    if not measured(row):
        return None
    length = row["duration_seconds"] or row["seen_duration"]
    if not length:
        return 0
    return min(100, int(covered(json.loads(row["watched"] or "[]")) / length * 100 + 1e-6))


def assignment_status(row) -> str:
    if row["completed_at"]:
        return "completed"
    return "in_progress" if row["first_opened_at"] else "not_started"


def _iso(value):
    return value.isoformat() if value else None


ASSIGNMENTS = """
    SELECT a.id AS assignment_id, a.agent_id, a.material_id, a.assigned_at, m.kind, m.title,
           m.description, m.display_order, m.status AS material_status, m.url, m.provider, m.video_id,
           m.duration_seconds, m.file_name, m.file_type, m.file_size, p.first_opened_at,
           p.last_viewed_at, p.content_opened_at, coalesce(p.seconds_spent, 0) AS seconds_spent,
           p.watched, p.duration_seconds AS seen_duration, coalesce(p.position_seconds, 0) AS position_seconds,
           p.completed_at
    FROM training_assignments a JOIN training_materials m ON m.id=a.material_id
    LEFT JOIN training_progress p ON p.assignment_id=a.id
    WHERE a.removed_at IS NULL
"""
MATERIAL_ORDER = " ORDER BY m.display_order, lower(m.title), a.assigned_at"


# Admin: materials

async def signed_in(conn, request):
    session, _ = await locked_session(conn, request)
    return session


def material(row, names, locked):
    return {"id": str(row["id"]), "kind": row["kind"], "title": row["title"],
            "description": row["description"], "displayOrder": row["display_order"],
            "status": row["status"], "url": row["url"], "provider": row["provider"],
            "videoId": row["video_id"], "durationSeconds": row["duration_seconds"],
            "fileName": row["file_name"], "fileType": row["file_type"], "fileSize": row["file_size"],
            "selfConfirmed": not measured(row), "assigned": locked,
            "createdAt": row["created_at"].isoformat(), "createdBy": names.get(row["created_by"]),
            "updatedBy": names.get(row["updated_by"]), "updatedAt": _iso(row["updated_at"])}


async def one_material(conn, row):
    names = await actor_names(conn, [row])
    locked = await conn.fetchval(
        "SELECT EXISTS(SELECT 1 FROM training_assignments WHERE material_id=$1)", row["id"])
    return material(row, names, locked)


async def record_change(conn, material_id, user_id, field, previous, new):
    await conn.execute(
        "INSERT INTO training_material_changes(material_id,field,previous_value,new_value,changed_by) "
        "VALUES($1,$2,$3,$4,$5)", material_id, field,
        None if previous is None else str(previous), None if new is None else str(new), user_id)


@router.get("/materials")
async def list_materials(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
    status: Status | None = None,
    search: str = Query(default="", max_length=200),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        if not await signed_in(conn, request):
            return unauthorized()
        rows = await conn.fetch(
            "SELECT m.*, EXISTS(SELECT 1 FROM training_assignments a WHERE a.material_id=m.id) AS assigned "
            "FROM training_materials m WHERE ($1::varchar IS NULL OR status=$1) AND ($2::text='' "
            "OR strpos(lower(title),lower($2))>0 OR strpos(lower(description),lower($2))>0 "
            "OR strpos(lower(coalesce(file_name,url,'')),lower($2))>0) "
            "ORDER BY display_order, created_at, id", status, search.strip())
        total = len(rows)
        pages = max(1, (total + pageSize - 1) // pageSize)
        page = min(page, pages)
        shown = rows[(page - 1) * pageSize:page * pageSize]
        names = await actor_names(conn, shown)
    return {"items": [material(row, names, row["assigned"]) for row in shown],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": pages}


@router.post("/materials", status_code=201)
async def create_video(request: Request, payload: VideoInput):
    require_intent(request)
    provider, video_id, url = video_source(payload.url)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        row = await conn.fetchrow(
            "INSERT INTO training_materials(id,kind,title,description,display_order,url,provider,video_id,"
            "duration_seconds,created_by) VALUES($1,'video',$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
            uuid.uuid4(), payload.title, payload.description, payload.displayOrder, url, provider,
            video_id, payload.durationSeconds if video_id else None, session["user_id"])
        await record_change(conn, row["id"], session["user_id"], "Material", None, payload.title)
        return await one_material(conn, row)


async def store_file(conn, material_id, data):
    sealed = await asyncio.to_thread(encrypt_bytes, "training_material_files", material_id, "content", data)
    await conn.execute(
        "INSERT INTO training_material_files(material_id,content,key_version) VALUES($1,$2,$3) "
        "ON CONFLICT (material_id) DO UPDATE SET content=$2,key_version=$3", material_id, sealed, VERSION)


@router.post("/documents", status_code=201)
async def upload_document(request: Request, payload: DocumentInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        name, extension, data = checked_file(payload)
        row = await conn.fetchrow(
            "INSERT INTO training_materials(id,kind,title,description,display_order,file_name,file_type,"
            "file_size,created_by) VALUES($1,'document',$2,$3,$4,$5,$6,$7,$8) RETURNING *",
            uuid.uuid4(), payload.title, payload.description, payload.displayOrder, name, extension,
            len(data), session["user_id"])
        await store_file(conn, row["id"], data)
        await record_change(conn, row["id"], session["user_id"], "Material", None, payload.title)
        return await one_material(conn, row)


async def locked_material(conn, material_id):
    row = await conn.fetchrow("SELECT * FROM training_materials WHERE id=$1 FOR UPDATE", material_id)
    if not row:
        raise HTTPException(404, NO_MATERIAL)
    return row


async def save_changes(conn, row, user_id, values: dict, labels: dict):
    """Write only what differs, with one history entry for each labelled field."""
    changed = {column: value for column, value in values.items() if row[column] != value}
    if not changed:
        return row
    for column, value in changed.items():
        if column in labels:
            await record_change(conn, row["id"], user_id, labels[column], row[column], value)
    sets = ",".join(f"{column}=${index}" for index, column in enumerate(changed, 3))
    return await conn.fetchrow(
        f"UPDATE training_materials SET updated_at=now(),updated_by=$2,{sets} WHERE id=$1 RETURNING *",
        row["id"], user_id, *changed.values())


DETAIL_LABELS = {"title": "Title", "description": "Description", "display_order": "Display order",
                 "url": "Video link", "file_name": "File", "status": "Status"}


async def is_assigned(conn, material_id):
    return await conn.fetchval(
        "SELECT EXISTS(SELECT 1 FROM training_assignments WHERE material_id=$1)", material_id)


@router.put("/materials/{id}")
async def update_material(id: UUID, request: Request, payload: MaterialUpdateInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        row = await locked_material(conn, id)
        values = {"title": payload.title, "description": payload.description,
                  "display_order": payload.displayOrder}
        if row["kind"] == "video" and payload.url and payload.url.strip() != row["url"]:
            if await is_assigned(conn, id):
                raise HTTPException(409, LOCKED)
            provider, video_id, url = video_source(payload.url)
            values.update(url=url, provider=provider, video_id=video_id,
                          duration_seconds=payload.durationSeconds if video_id else None)
        elif row["video_id"] and row["duration_seconds"] is None and payload.durationSeconds:
            values["duration_seconds"] = payload.durationSeconds
        return await one_material(conn, await save_changes(conn, row, session["user_id"], values, DETAIL_LABELS))


@router.put("/documents/{id}")
async def replace_document(id: UUID, request: Request, payload: DocumentInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        row = await locked_material(conn, id)
        if row["kind"] != "document":
            raise HTTPException(422, "A video link cannot be replaced with a file.")
        if await is_assigned(conn, id):
            raise HTTPException(409, LOCKED)
        name, extension, data = checked_file(payload)
        await store_file(conn, id, data)
        # A new file under the same name is still a change worth recording.
        await record_change(conn, id, session["user_id"], "File", row["file_name"], name)
        values = {"title": payload.title, "description": payload.description,
                  "display_order": payload.displayOrder, "file_name": name, "file_type": extension,
                  "file_size": len(data)}
        labels = {column: label for column, label in DETAIL_LABELS.items() if column != "file_name"}
        row = await save_changes(conn, row, session["user_id"], values, labels)
        row = await conn.fetchrow(
            "UPDATE training_materials SET updated_at=now(),updated_by=$2 WHERE id=$1 RETURNING *",
            id, session["user_id"])
        return await one_material(conn, row)


@router.patch("/materials/{id}/status")
async def set_material_status(id: UUID, request: Request, payload: MaterialStatusInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        row = await locked_material(conn, id)
        row = await save_changes(conn, row, session["user_id"], {"status": payload.status}, DETAIL_LABELS)
        return await one_material(conn, row)


@router.get("/material-history")
async def material_history(
    request: Request,
    materialId: UUID,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        if not await signed_in(conn, request):
            return unauthorized()
        total = await conn.fetchval(
            "SELECT count(*)::int FROM training_material_changes WHERE material_id=$1", materialId)
        pages = max(1, (total + pageSize - 1) // pageSize)
        page = min(page, pages)
        rows = await conn.fetch(
            "SELECT * FROM training_material_changes WHERE material_id=$1 ORDER BY id DESC LIMIT $2 OFFSET $3",
            materialId, pageSize, (page - 1) * pageSize)
        names = await user_names(conn, [row["changed_by"] for row in rows])
    return {"items": [{"id": row["id"], "field": row["field"], "previousValue": row["previous_value"],
                       "newValue": row["new_value"], "changedBy": names.get(row["changed_by"]),
                       "changedAt": row["changed_at"].isoformat()} for row in rows],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": pages}


async def file_download(conn, request, material_id, **owner):
    """The document, recorded in Download Logs in the caller's transaction."""
    row = await conn.fetchrow(
        "SELECT m.file_name,m.file_type,f.content,f.key_version FROM training_materials m "
        "JOIN training_material_files f ON f.material_id=m.id WHERE m.id=$1", material_id)
    if not row:
        raise HTTPException(404, "That document could not be found.")
    data = await asyncio.to_thread(decrypt_bytes, "training_material_files", material_id, "content",
                                   row["content"], row["key_version"])
    return await logged_download(conn, request, data, filename=row["file_name"],
                                 file_format=row["file_type"], source="Training", record_count=1, **owner)


@router.post("/materials/{id}/file")
async def preview_document(id: UUID, request: Request):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        return await file_download(conn, request, id, user_id=session["user_id"])


# Admin: assignments and emails

async def add_event(conn, agent_id, event, assignment_id=None, view_id=None, user_id=None):
    await conn.execute(
        "INSERT INTO training_events(agent_id,event,assignment_id,view_id,user_id) VALUES($1,$2,$3,$4,$5)",
        agent_id, event, assignment_id, view_id, user_id)


async def send_notices(request, user_id, notices):
    """Send each pending notice. A failure is stored against it; nothing is undone."""
    pool = request.app.state.db_pool
    template, blocked = await load_delivery(pool, "training_assignment")
    config, missing = await load_email_configuration(pool)
    base = public_app_url()
    reason = blocked or ("email" if config is None or missing else None) or (None if base else "address")
    slots = asyncio.Semaphore(SIMULTANEOUS_EMAILS)

    async def send(agent_id, notice_id):
        async with slots:
            failure = CANNOT_SEND[reason] if reason else None
            if not failure:
                try:
                    async with pool.acquire() as conn:
                        row = await conn.fetchrow("SELECT * FROM agents WHERE id=$1", agent_id)
                    if row["status"] != "Active":
                        failure = NOT_ACTIVE_AGENT
                    else:
                        data = decrypt("agents", row)
                        await send_email(config, event_message(
                            "training_assignment", data["email"], template, {
                                "agent_name": " ".join(data["name"].split()),
                                "training_link": training_link(base),
                            }))
                except smtplib.SMTPAuthenticationError:
                    failure = "The mail server refused the sign-in. Check the saved username and password."
                except smtplib.SMTPRecipientsRefused:
                    failure = "The mail server refused the agent's email address."
                except Exception:
                    # Exception text can include addresses, so it is neither logged nor returned.
                    failure = "The mail server did not accept the email. Check the email settings and resend."
            if failure:
                logger.warning("A training assignment email could not be sent.")
            async with pool.acquire() as conn, conn.transaction():
                await conn.execute(
                    "UPDATE training_notices SET status=$2,failure=$3,attempted_at=clock_timestamp() "
                    "WHERE id=$1", notice_id, "failed" if failure else "sent", failure)
                await add_event(conn, agent_id, "email_failed" if failure else "email_sent", user_id=user_id)
            return {"sent": not failure,
                    "message": failure or "Email accepted by the mail server."}

    results = await asyncio.gather(*(send(agent_id, notice_id) for agent_id, notice_id in notices))
    return {agent_id: result for (agent_id, _), result in zip(notices, results)}


async def new_notice(conn, agent_id):
    notice_id = uuid.uuid4()
    await conn.execute("INSERT INTO training_notices(id,agent_id) VALUES($1,$2)", notice_id, agent_id)
    return notice_id


@router.post("/assignments")
async def assign(request: Request, payload: AssignInput):
    require_intent(request)
    counts, notices = {}, []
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
        materials = await conn.fetch(
            "SELECT id,status FROM training_materials WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE",
            payload.materialIds)
        if len(materials) != len(payload.materialIds) or any(row["status"] != "Active" for row in materials):
            raise HTTPException(409, "Only Active materials can be assigned. Refresh and choose again.")
        for agent_id in payload.agentIds:
            held = {row["material_id"] for row in await conn.fetch(
                "SELECT material_id FROM training_assignments WHERE agent_id=$1 AND removed_at IS NULL",
                agent_id)}
            added = [item for item in payload.materialIds if item not in held]
            for material_id in added:
                assignment_id = uuid.uuid4()
                await conn.execute(
                    "INSERT INTO training_assignments(id,agent_id,material_id,assigned_by) VALUES($1,$2,$3,$4)",
                    assignment_id, agent_id, material_id, session["user_id"])
                await conn.execute("INSERT INTO training_progress(assignment_id) VALUES($1)", assignment_id)
                await add_event(conn, agent_id, "assigned", assignment_id, user_id=session["user_id"])
            counts[agent_id] = len(added)
            if added:
                notices.append((agent_id, await new_notice(conn, agent_id)))
    # Committed before sending: a mail problem never loses an assignment.
    sent = await send_notices(request, session["user_id"], notices)
    return {"results": [{
        "agentId": str(agent_id), "assigned": counts[agent_id],
        "alreadyAssigned": len(payload.materialIds) - counts[agent_id],
        "sent": sent[agent_id]["sent"] if agent_id in sent else None,
        "message": sent[agent_id]["message"] if agent_id in sent
        else "Already assigned, so no email was sent.",
    } for agent_id in payload.agentIds]}


@router.delete("/assignments/{id}", status_code=204)
async def remove_assignment(id: UUID, request: Request):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        row = await conn.fetchrow(
            "UPDATE training_assignments SET removed_at=clock_timestamp(),removed_by=$2 "
            "WHERE id=$1 AND removed_at IS NULL RETURNING *", id, session["user_id"])
        if not row:
            raise HTTPException(404, "That assignment has already been removed.")
        await add_event(conn, row["agent_id"], "removed", id, user_id=session["user_id"])
    return Response(status_code=204)


@router.post("/agents/{id}/email")
async def resend_email(id: UUID, request: Request):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session = await signed_in(conn, request)
        if not session:
            return unauthorized()
        row = await conn.fetchrow("SELECT status FROM agents WHERE id=$1 FOR UPDATE", id)
        if not row:
            raise HTTPException(404, "Agent not found. Refresh the list and try again.")
        if row["status"] != "Active":
            raise HTTPException(409, NOT_ACTIVE_AGENT)
        if not await conn.fetchval(
                "SELECT EXISTS(SELECT 1 FROM training_assignments WHERE agent_id=$1 AND removed_at IS NULL)", id):
            raise HTTPException(409, "This agent has no assigned training to email about.")
        notice_id = await new_notice(conn, id)
    return (await send_notices(request, session["user_id"], [(id, notice_id)]))[id]


# Admin: progress

async def progress_summaries(conn, agent_rows):
    """One summary for each agent row, in the order given."""
    ids = [row["id"] for row in agent_rows]
    current = {}
    for row in await conn.fetch(ASSIGNMENTS + " AND a.agent_id=ANY($1::uuid[])", ids):
        current.setdefault(row["agent_id"], []).append(row)
    notices = {row["agent_id"]: row for row in await conn.fetch(
        "SELECT DISTINCT ON (agent_id) * FROM training_notices WHERE agent_id=ANY($1::uuid[]) "
        "ORDER BY agent_id, created_at DESC", ids)}
    result = []
    for agent in agent_rows:
        rows = current.get(agent["id"], [])
        data = decrypt("agents", agent)
        completed = sum(1 for row in rows if row["completed_at"])
        if not rows:
            status = "none"
        elif completed == len(rows):
            status = "completed"
        elif completed or any(row["first_opened_at"] for row in rows):
            status = "in_progress"
        else:
            status = "not_started"
        activity = [value for row in rows for value in (row["last_viewed_at"], row["completed_at"]) if value]
        notice = notices.get(agent["id"])
        result.append({
            "agentId": str(agent["id"]), "name": data["name"], "email": data["email"],
            "agentStatus": agent["status"], "completed": completed, "total": len(rows), "status": status,
            "secondsSpent": int(sum(row["seconds_spent"] for row in rows)),
            "lastActivityAt": _iso(max(activity, default=None)),
            "emailStatus": notice["status"] if notice else None,
            "emailMessage": notice["failure"] if notice else None,
            "emailAt": _iso(notice["attempted_at"]) if notice else None,
        })
    return result


@router.get("/agents")
async def list_progress(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
    status: ProgressStatus | None = None,
    search: str = Query(default="", max_length=200),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        if not await signed_in(conn, request):
            return unauthorized()
        # Anyone ever assigned, so removed assignments keep a way to their history.
        rows = await conn.fetch(
            "SELECT g.* FROM agents g WHERE EXISTS(SELECT 1 FROM training_assignments a WHERE a.agent_id=g.id) "
            "ORDER BY g.created_at, g.id")
        items = await progress_summaries(conn, rows)
    term = search.strip().lower()
    items = [item for item in items
             if (not status or item["status"] == status)
             and (not term or term in item["name"].lower() or term in item["email"].lower())]
    total = len(items)
    pages = max(1, (total + pageSize - 1) // pageSize)
    page = min(page, pages)
    return {"items": items[(page - 1) * pageSize:page * pageSize],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": pages}


@router.get("/agent-detail")
async def agent_progress(
    request: Request,
    agentId: UUID,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
):
    """The agent's current materials, and one page of the history."""
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        if not await signed_in(conn, request):
            return unauthorized()
        agent = await conn.fetchrow("SELECT * FROM agents WHERE id=$1", agentId)
        if not agent:
            raise HTTPException(404, "Agent not found. Refresh the list and try again.")
        summary = (await progress_summaries(conn, [agent]))[0]
        rows = await conn.fetch(ASSIGNMENTS + " AND a.agent_id=$1" + MATERIAL_ORDER, agentId)
        total = await conn.fetchval("SELECT count(*)::int FROM training_events WHERE agent_id=$1", agentId)
        pages = max(1, (total + pageSize - 1) // pageSize)
        page = min(page, pages)
        events = await conn.fetch(
            "SELECT e.*, m.title, v.seconds FROM training_events e "
            "LEFT JOIN training_assignments a ON a.id=e.assignment_id "
            "LEFT JOIN training_materials m ON m.id=a.material_id "
            "LEFT JOIN training_views v ON v.id=e.view_id "
            "WHERE e.agent_id=$1 ORDER BY e.id DESC LIMIT $2 OFFSET $3",
            agentId, pageSize, (page - 1) * pageSize)
        names = await user_names(conn, [row["user_id"] for row in events])
    return {
        "agent": summary,
        "materials": [{
            "assignmentId": str(row["assignment_id"]), "materialId": str(row["material_id"]),
            "title": row["title"], "kind": row["kind"], "provider": row["provider"],
            "materialStatus": row["material_status"], "selfConfirmed": not measured(row),
            "status": assignment_status(row), "assignedAt": row["assigned_at"].isoformat(),
            "firstOpenedAt": _iso(row["first_opened_at"]), "lastViewedAt": _iso(row["last_viewed_at"]),
            "secondsSpent": int(row["seconds_spent"]), "percentWatched": percent_watched(row),
            "completedAt": _iso(row["completed_at"]),
        } for row in rows],
        "history": {
            "items": [{"id": row["id"], "event": row["event"], "title": row["title"],
                       "at": row["created_at"].isoformat(), "by": names.get(row["user_id"]),
                       "seconds": None if row["seconds"] is None else int(row["seconds"])}
                      for row in events],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": pages,
        },
    }


# Agent

def agent_item(row):
    return {
        "assignmentId": str(row["assignment_id"]), "title": row["title"], "description": row["description"],
        "kind": row["kind"], "provider": row["provider"], "videoId": row["video_id"], "url": row["url"],
        "fileName": row["file_name"], "fileType": row["file_type"], "fileSize": row["file_size"],
        "selfConfirmed": not measured(row), "status": assignment_status(row),
        "percentWatched": percent_watched(row), "positionSeconds": row["position_seconds"],
        "contentOpened": row["content_opened_at"] is not None,
        "completedAt": _iso(row["completed_at"]),
    }


async def own_assignment(conn, session, assignment_id):
    """The signed-in agent's current assignment, serialised against their other requests."""
    await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 726184205))",
                       str(session["agent_id"]))
    row = await conn.fetchrow(
        ASSIGNMENTS + " AND a.id=$1 AND a.agent_id=$2", assignment_id, session["agent_id"])
    if not row:
        # The same answer for another agent's assignment as for one that never existed.
        raise HTTPException(404, NOT_ASSIGNED)
    return row


async def reread(conn, assignment_id):
    return agent_item(await conn.fetchrow(ASSIGNMENTS + " AND a.id=$1", assignment_id))


async def keep_signed_in(conn, row, data):
    """Using training counts as activity, so a long video does not time the session out."""
    at = now()
    idle = max(instant(data["idle_deadline"]),
               min(at + duration("AUTH_IDLE_SECONDS", 1800), instant(data["absolute_deadline"])))
    data["last_activity"], data["idle_deadline"] = stamp(at), stamp(idle)
    await save_session(conn, row, data, row["token_hash"])


async def agent_write(request, assignment_id, write):
    require_intent(request, "agent")
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, data = await locked_agent_session(conn, request)
        if not session:
            return agent_unauthorized()
        row = await own_assignment(conn, session, assignment_id)
        result = await write(conn, session, row)
        await keep_signed_in(conn, session, data)
        return result


@agent_router.get("")
async def my_training(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_agent_session(conn, request)
        if not session:
            return agent_unauthorized()
        rows = await conn.fetch(ASSIGNMENTS + " AND a.agent_id=$1" + MATERIAL_ORDER, session["agent_id"])
    return {"items": [agent_item(row) for row in rows], "total": len(rows),
            "completed": sum(1 for row in rows if row["completed_at"])}


@agent_router.post("/{assignment_id}/open")
async def open_material(assignment_id: UUID, request: Request):
    async def write(conn, session, row):
        view_id = uuid.uuid4()
        await conn.execute(
            "INSERT INTO training_views(id,assignment_id,started_at) VALUES($1,$2,clock_timestamp())",
            view_id, assignment_id)
        await conn.execute(
            "UPDATE training_progress SET first_opened_at=coalesce(first_opened_at,clock_timestamp()),"
            "last_viewed_at=clock_timestamp() WHERE assignment_id=$1", assignment_id)
        await add_event(conn, session["agent_id"], "opened", assignment_id, view_id)
        return {"viewId": str(view_id), "item": await reread(conn, assignment_id)}

    return await agent_write(request, assignment_id, write)


async def complete(conn, agent_id, assignment_id):
    if await conn.fetchval(
            "UPDATE training_progress SET completed_at=clock_timestamp() "
            "WHERE assignment_id=$1 AND completed_at IS NULL RETURNING 1", assignment_id):
        await add_event(conn, agent_id, "completed", assignment_id)


@agent_router.post("/{assignment_id}/progress")
async def report_progress(assignment_id: UUID, request: Request, payload: ProgressInput):
    async def write(conn, session, row):
        view = await conn.fetchrow(
            "SELECT started_at FROM training_views WHERE id=$1 AND assignment_id=$2",
            payload.viewId, assignment_id)
        if not view:
            raise HTTPException(404, NOT_ASSIGNED)
        at = await conn.fetchval("SELECT clock_timestamp()")
        # The latest moment already credited for this agent, on any material or device.
        credited = await conn.fetchval(
            "SELECT max(p.clock_at) FROM training_progress p JOIN training_assignments a "
            "ON a.id=p.assignment_id WHERE a.agent_id=$1", session["agent_id"])
        since = max(filter(None, (view["started_at"], credited)))
        budget = max(0.0, min(MAX_REPORT_SECONDS, (at - since).total_seconds()))
        seconds = min(payload.seconds, budget)

        watched = json.loads(row["watched"] or "[]")
        length = row["duration_seconds"] or row["seen_duration"]
        seen_duration = row["seen_duration"]
        position, used = row["position_seconds"], 0.0
        if not measured(row) and payload.position is not None:
            position = payload.position  # The page reached in a document.
        if measured(row):
            if not length and payload.duration:
                # Fixed at the first report, so a later one cannot shorten the video.
                length = seen_duration = payload.duration
            if length:
                kept, used = capped_ranges(payload.ranges, length, budget)
                watched = merged(watched + kept)
                if payload.position is not None:
                    position = min(payload.position, length)
        clock = max(since + timedelta(seconds=max(seconds, used)), at - timedelta(seconds=CARRY_SECONDS))
        await conn.execute(
            "UPDATE training_progress SET seconds_spent=seconds_spent+$2,clock_at=$3,watched=$4::jsonb,"
            "duration_seconds=$5,position_seconds=$6,last_viewed_at=clock_timestamp() WHERE assignment_id=$1",
            assignment_id, seconds, clock, json.dumps(watched), seen_duration, position)
        await conn.execute("UPDATE training_views SET seconds=seconds+$2 WHERE id=$1", payload.viewId, seconds)
        if length and measured(row) and covered(watched) >= REQUIRED_SHARE * length - 1e-6:
            await complete(conn, session["agent_id"], assignment_id)
        return await reread(conn, assignment_id)

    return await agent_write(request, assignment_id, write)


@agent_router.post("/{assignment_id}/link")
async def followed_link(assignment_id: UUID, request: Request):
    """The agent opened an outside video link, which the portal cannot measure."""
    async def write(conn, session, row):
        if row["provider"] != "other":
            raise HTTPException(409, "This material does not open in a new tab.")
        await conn.execute(
            "UPDATE training_progress SET content_opened_at=coalesce(content_opened_at,clock_timestamp()) "
            "WHERE assignment_id=$1", assignment_id)
        return await reread(conn, assignment_id)

    return await agent_write(request, assignment_id, write)


@agent_router.post("/{assignment_id}/complete")
async def confirm_complete(assignment_id: UUID, request: Request):
    async def write(conn, session, row):
        if measured(row):
            raise HTTPException(409, "This video completes when you have watched at least 90% of it.")
        if not row["content_opened_at"]:
            raise HTTPException(409, "Open the material before confirming.")
        await complete(conn, session["agent_id"], assignment_id)
        return await reread(conn, assignment_id)

    return await agent_write(request, assignment_id, write)


@agent_router.post("/{assignment_id}/file")
async def my_document(assignment_id: UUID, request: Request):
    async def write(conn, session, row):
        if row["kind"] != "document":
            raise HTTPException(404, "That document could not be found.")
        response = await file_download(conn, request, row["material_id"], agent_id=session["agent_id"])
        await conn.execute(
            "UPDATE training_progress SET content_opened_at=coalesce(content_opened_at,clock_timestamp()) "
            "WHERE assignment_id=$1", assignment_id)
        return response

    return await agent_write(request, assignment_id, write)
