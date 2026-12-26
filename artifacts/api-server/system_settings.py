"""System-wide timezone, date and time format, protected by the admin session."""
from functools import lru_cache
from typing import Literal
from zoneinfo import available_timezones

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from admin_auth import locked_session, require_intent, unauthorized
from display_settings import load_display_settings

router = APIRouter(prefix="/api/auth/settings", tags=["auth"])


class SystemSettingsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    timezone: str = Field(min_length=1, max_length=64)
    dateFormat: Literal["DD MMM YYYY", "DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD", "MMM DD, YYYY"]
    timeFormat: Literal["12h", "24h"]


@lru_cache(maxsize=1)
def timezones() -> tuple[str, ...]:
    # Region/City names only, which browsers also understand.
    return ("UTC", *sorted(name for name in available_timezones()
                           if "/" in name and not name.startswith(("Etc/", "posix/", "right/", "SystemV/"))))


def response(timezone, date_format, time_format):
    return {"timezone": timezone, "dateFormat": date_format, "timeFormat": time_format,
            "timezones": list(timezones())}


@router.get("")
async def read_settings(request: Request):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
    if not current:
        return unauthorized()
    return response(*await load_display_settings(request.app.state.db_pool))


@router.put("")
async def update_settings(request: Request, payload: SystemSettingsInput):
    require_intent(request)
    if payload.timezone not in timezones():
        raise HTTPException(422, "Choose a timezone from the list.")
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        await conn.execute(
            """
            INSERT INTO system_settings (id,timezone,date_format,time_format)
            VALUES (1,$1,$2,$3)
            ON CONFLICT (id) DO UPDATE SET timezone=$1,date_format=$2,time_format=$3,updated_at=now()
            """, payload.timezone, payload.dateFormat, payload.timeFormat)
    return response(payload.timezone, payload.dateFormat, payload.timeFormat)
