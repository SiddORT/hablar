"""The one record of every file the portals hand out, and the superadmin's view of it.

Every download must be returned through logged_download(), inside the transaction
that authorised it, so no file leaves without its record. Records never hold file
contents or contact values.
"""
import logging
import re
import uuid
from datetime import date
from typing import Literal

from fastapi import APIRouter, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from admin_auth import (NAME_COLUMNS, client_details, locked_session, require_intent,
                        session_user_name, unauthorized)
from auth_crypto import decrypt, decrypt_value
from auth_store import insert_record, instant, now
from display_settings import load_display_settings
from waitlist_export import MEDIA_TYPES as EXPORT_MEDIA_TYPES
from waitlist_export import async_csv_chunks, csv_text, signed_up, xlsx_file

logger = logging.getLogger("hablar.downloads")
router = APIRouter(prefix="/api/auth/download-logs", tags=["auth"])

FILE_TYPES = {"csv": "CSV", "xlsx": "Excel", "pdf": "PDF", "doc": "Word", "docx": "Word",
              "ppt": "PowerPoint", "pptx": "PowerPoint"}
_OFFICE = "application/vnd.openxmlformats-officedocument"
MEDIA_TYPES = {**EXPORT_MEDIA_TYPES, "pdf": "application/pdf", "doc": "application/msword",
               "docx": f"{_OFFICE}.wordprocessingml.document", "ppt": "application/vnd.ms-powerpoint",
               "pptx": f"{_OFFICE}.presentationml.presentation"}
WAITLIST_EXPORT_EVENTS = {"contacts_exported_csv": "csv", "contacts_exported_xlsx": "xlsx"}
NOT_RECORDED = "Not recorded"
HEADERS = ("Sr. No.", "Downloaded at", "Downloaded by", "File name", "File type", "Page",
           "Records", "Scope", "IP address", "Device")
WIDTHS = (8, 40, 24, 40, 12, 18, 10, 36, 20, 24)


class DateRange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Inclusive dates in the system timezone; omitted means unbounded.
    startDate: date | None = None
    endDate: date | None = None

    @field_validator("startDate", "endDate", mode="before")
    @classmethod
    def calendar_date_only(cls, value):
        # Pydantic would otherwise also accept timestamps and date-times.
        if value is not None and not (
            isinstance(value, str) and re.fullmatch(r"\d{4}-\d\d-\d\d", value)
        ):
            raise ValueError("Use a YYYY-MM-DD date.")
        return value

    @model_validator(mode="after")
    def ordered_range(self) -> "DateRange":
        if self.startDate and self.endDate and self.startDate > self.endDate:
            raise ValueError("Start date must be on or before end date.")
        return self


class SearchableDateRange(DateRange):
    search: str | None = Field(default=None, max_length=200)

    @field_validator("search", mode="before")
    @classmethod
    def normalize_search(cls, value):
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("Search must be text.")
        return value.strip() or None


class DownloadLogViewInput(SearchableDateRange):
    page: int = Field(default=1, ge=1, le=1_000_000)
    pageSize: int = Field(default=10, ge=1, le=100)


class DownloadLogExportInput(SearchableDateRange):
    format: Literal["csv", "xlsx"]


async def logged_download(conn, request, content, *, filename, file_format, source,
                          record_count, user_id=None, agent_id=None,
                          dates: DateRange | None = None, record_id=None, at=None) -> Response:
    """Record one download and return its attachment.

    Call inside the request's transaction: if the record cannot be saved, this
    raises and no file is returned. Give exactly one of user_id and agent_id, and
    dates when the file was limited to a date range (none means all entries).
    """
    record_id = record_id or uuid.uuid4()
    start, end = (dates.startDate, dates.endDate) if dates else (None, None)
    owner = {"agent_id": agent_id} if agent_id else {"user_id": user_id}
    await insert_record(
        conn, "download_logs", record_id,
        {"file_name": filename, "file_type": file_format, "source": source,
         "record_count": str(record_count),
         "start_date": start.isoformat() if start else None,
         "end_date": end.isoformat() if end else None,
         "date_range_recorded": True, **client_details(request)},
        id=record_id, downloaded_at=at or now(), **owner)
    headers = {"Content-Disposition": f'attachment; filename="{filename}"'}
    if isinstance(content, bytes):
        return Response(content, media_type=MEDIA_TYPES[file_format], headers=headers)
    return StreamingResponse(content, media_type=MEDIA_TYPES[file_format], headers=headers)


async def import_waitlist_exports(pool):
    """Copy waitlist exports that exist only in the audit history.

    Safe to repeat: a record keeps its audit event's id. Only what the audit
    event holds is copied; file name and record count were never recorded.
    """
    async with pool.acquire() as conn, conn.transaction():
        rows = await conn.fetch(
            "SELECT a.* FROM auth_audit a WHERE a.user_id IS NOT NULL "
            "AND NOT EXISTS (SELECT 1 FROM download_logs d WHERE d.id=a.id)")
        for row in rows:
            event = decrypt_value("auth_audit", row["id"], "event", row["event"],
                                  row["key_version"])
            if event not in WAITLIST_EXPORT_EVENTS:
                continue
            data = decrypt("auth_audit", row)
            recorded = data.get("date_range_recorded") is True
            await insert_record(
                conn, "download_logs", row["id"],
                {"file_type": WAITLIST_EXPORT_EVENTS[event], "source": "Waitlist",
                 "start_date": data.get("start_date") if recorded else None,
                 "end_date": data.get("end_date") if recorded else None,
                 "date_range_recorded": True if recorded else None,
                 "ip": data.get("ip"), "user_agent": data.get("user_agent")},
                "ON CONFLICT (id) DO NOTHING",
                id=row["id"], user_id=row["user_id"],
                downloaded_at=instant(data["timestamp"]))


def device(agent: str | None) -> str | None:
    """"Browser on system", worded as Activity Logs shows it."""
    if not agent:
        return None
    browser = next((name for pattern, name in (
        (r"Edg/", "Edge"), (r"OPR/", "Opera"), (r"Firefox/|FxiOS", "Firefox"),
        (r"Chrome/|CriOS", "Chrome"), (r"Safari/", "Safari"),
    ) if re.search(pattern, agent)), "Unknown browser")
    system = next((name for pattern, name in (
        (r"iPhone|iPad", "iOS"), (r"Android", "Android"), (r"Windows", "Windows"),
        (r"Mac OS X", "macOS"), (r"Linux", "Linux"),
    ) if re.search(pattern, agent)), "")
    return f"{browser} on {system}" if system else browser


def scope(data) -> str | None:
    if data.get("date_range_recorded") is not True:
        return None
    start, end = data.get("start_date"), data.get("end_date")
    if start and end:
        return f"{start} to {end} (inclusive)"
    if start:
        return f"From {start} onward"
    return f"Through {end}" if end else "All entries"


def _item(row) -> dict:
    data = decrypt("download_logs", row)
    count = data.get("record_count")
    return {
        "id": str(row["id"]),
        "downloadedAt": row["downloaded_at"].isoformat(),
        "downloadedBy": session_user_name(row),
        "fileName": data.get("file_name"),
        "fileType": FILE_TYPES.get(data.get("file_type"), data.get("file_type")),
        "source": data.get("source"),
        "recordCount": None if count is None else int(count),
        "scope": scope(data),
        "ipAddress": data.get("ip"),
        "device": device(data.get("user_agent")),
    }


def _matches_search(item: dict, search: str | None) -> bool:
    if not search:
        return True
    query = search.casefold()
    return any(
        isinstance(item[field], str) and query in item[field].casefold()
        for field in ("downloadedBy", "fileName", "source", "fileType")
    )


# The downloaded_at calendar date as shown in the system timezone.
IN_RANGE = ("WHERE ($1::date IS NULL OR (d.downloaded_at AT TIME ZONE $3)::date >= $1::date) "
            "AND ($2::date IS NULL OR (d.downloaded_at AT TIME ZONE $3)::date <= $2::date)")


async def _matching_records(conn, dates: DateRange, display, search: str | None = None):
    """Match decrypted details after the date range has narrowed the database query."""
    rows = await _records(conn, dates, display)
    matches = []
    for row in rows:
        item = _item(row)
        if _matches_search(item, search):
            matches.append((row, item))
    return matches


async def _records(conn, dates: DateRange, display, limit=None, offset=0) -> list:
    """Newest first, shared by viewing and export so both match the same records."""
    return await conn.fetch(
        f"SELECT d.*, {NAME_COLUMNS}, a.name AS agent_name, a.key_version AS agent_version "
        "FROM download_logs d LEFT JOIN users u ON u.id=d.user_id "
        f"LEFT JOIN roles r ON r.id=u.role_id LEFT JOIN agents a ON a.id=d.agent_id {IN_RANGE} "
        "ORDER BY d.downloaded_at DESC, d.id DESC LIMIT $4 OFFSET $5",
        dates.startDate, dates.endDate, display.timezone, limit, offset)


def _records_query():
    return (
        f"SELECT d.*, {NAME_COLUMNS}, a.name AS agent_name, a.key_version AS agent_version "
        "FROM download_logs d LEFT JOIN users u ON u.id=d.user_id "
        f"LEFT JOIN roles r ON r.id=u.role_id LEFT JOIN agents a ON a.id=d.agent_id {IN_RANGE} "
        "AND ($4::uuid IS NULL OR d.id <> $4::uuid) "
        "ORDER BY d.downloaded_at DESC, d.id DESC"
    )


async def _matching_record_cursor(conn, dates: DateRange, display, search: str | None = None,
                                  exclude_record_id=None):
    """Yield filtered records without retaining a full export-sized result list."""
    async for row in conn.cursor(
        _records_query(), dates.startDate, dates.endDate, display.timezone, exclude_record_id,
        prefetch=100,
    ):
        item = _item(row)
        if _matches_search(item, search):
            yield row, item


async def _count_matching_records(conn, dates: DateRange, display, search: str | None = None):
    count = 0
    async for _ in _matching_record_cursor(conn, dates, display, search):
        count += 1
    return count


async def _download_log_csv_rows(pool, dates: DateRange, display, search: str | None,
                                 exclude_record_id):
    async with pool.acquire() as conn, conn.transaction():
        number = 0
        async for row, item in _matching_record_cursor(
            conn, dates, display, search, exclude_record_id):
            number += 1
            values = (
                number, signed_up(row["downloaded_at"], display),
                *(NOT_RECORDED if item[key] is None else item[key] for key in (
                    "downloadedBy", "fileName", "fileType", "source", "recordCount",
                    "scope", "ipAddress", "device")),
            )
            yield tuple(csv_text(value) if isinstance(value, str) else value
                        for value in values)


@router.post("/view")
async def view_download_logs(request: Request, payload: DownloadLogViewInput):
    require_intent(request)
    display = await load_display_settings(request.app.state.db_pool)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        matches = await _matching_records(conn, payload, display, payload.search)
        total = len(matches)
        total_pages = max(1, (total + payload.pageSize - 1) // payload.pageSize)
        page = min(payload.page, total_pages)
        start = (page - 1) * payload.pageSize
        items = [item for _, item in matches[start:start + payload.pageSize]]
    return {"items": items, "total": total, "page": page, "pageSize": payload.pageSize,
            "totalPages": total_pages}


@router.post("/export/count")
async def count_download_log_export(request: Request, payload: SearchableDateRange):
    require_intent(request)
    display = await load_display_settings(request.app.state.db_pool)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        return {"count": len(await _matching_records(conn, payload, display, payload.search))}


@router.post("/export")
async def export_download_logs(request: Request, payload: DownloadLogExportInput):
    """The file lists the downloads before it; its own record is added as it is returned."""
    require_intent(request)
    display = await load_display_settings(request.app.state.db_pool)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        session, _ = await locked_session(conn, request)
        if not session:
            return unauthorized()
        download_id = uuid.uuid4()
        if payload.format == "csv":
            record_count = await _count_matching_records(
                conn, payload, display, payload.search)
            content = async_csv_chunks(
                HEADERS,
                _download_log_csv_rows(request.app.state.db_pool, payload, display,
                                       payload.search, download_id),
            )
        else:
            rows = []
            matches = await _matching_records(conn, payload, display, payload.search)
            for number, (row, item) in enumerate(matches, 1):
                rows.append((
                    number, signed_up(row["downloaded_at"], display),
                    *(NOT_RECORDED if item[key] is None else item[key] for key in (
                        "downloadedBy", "fileName", "fileType", "source", "recordCount",
                        "scope", "ipAddress", "device")),
                ))
            content = xlsx_file("Download Logs", HEADERS, WIDTHS, rows)
            record_count = len(rows)
        at = now()
        return await logged_download(
            conn, request, content,
            filename=f"hablar-download-logs-{at.astimezone(display.zone):%Y-%m-%d}.{payload.format}",
            file_format=payload.format, source="Download Logs", record_count=record_count,
            user_id=session["user_id"], dates=payload, record_id=download_id, at=at)
