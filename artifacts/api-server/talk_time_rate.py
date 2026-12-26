"""Talk time that 1 HABLAR coin is worth (a number of seconds or minutes), and its change history.

Nothing here times calls or spends coins. Future code must read the value with
load_talk_time_rate().
"""
from typing import Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt, model_validator

from admin_auth import locked_session, require_intent, unauthorized, user_names

router = APIRouter(prefix="/api/auth/settings/talk-time-rate", tags=["auth"])
MAX_VALUES = {"seconds": 86_400, "minutes": 1_440}  # 24 hours per coin
SECONDS_PER_UNIT = {"seconds": 1, "minutes": 60}


class TalkTimeRateInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Strict: text, decimals and booleans are refused rather than converted.
    value: StrictInt = Field(ge=1)
    unit: Literal["seconds", "minutes"]

    @model_validator(mode="after")
    def within_a_day(self):
        if self.value > MAX_VALUES[self.unit]:
            raise ValueError("More than 24 hours per coin.")
        return self


def refusal_message(body) -> str:
    """Names the chosen unit and its limit, without repeating anything that was sent."""
    unit = body.get("unit") if isinstance(body, dict) else None
    for name, limit in MAX_VALUES.items():
        if unit == name:
            return f"Enter a whole number of {name} from 1 to {limit:,}."
    return "Choose seconds or minutes and enter a whole number, up to 86,400 seconds or 1,440 minutes."


async def load_talk_time_rate(conn) -> int | None:
    """Seconds per HABLAR coin; None until the superadmin sets it. There is no default."""
    row = await conn.fetchrow("SELECT minutes, unit FROM talk_time_rate WHERE id=1")
    if not row or row["minutes"] is None:
        return None
    return row["minutes"] * SECONDS_PER_UNIT[row["unit"]]


@router.get("")
async def read_talk_time_rate(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        total = await conn.fetchval("SELECT count(*) FROM talk_time_rate_history")
        total_pages = max(1, (total + pageSize - 1) // pageSize)
        page = min(page, total_pages)
        # Ids are assigned while the value is locked, so they follow the order of changes.
        rows = await conn.fetch(
            "SELECT * FROM talk_time_rate_history ORDER BY id DESC LIMIT $1 OFFSET $2",
            pageSize, (page - 1) * pageSize)
        names = await user_names(conn, [row["changed_by"] for row in rows])
        saved = await conn.fetchrow("SELECT minutes, unit FROM talk_time_rate WHERE id=1")
    value = saved["minutes"] if saved else None
    return {"value": value, "unit": None if value is None else saved["unit"],
            "items": [{"id": row["id"], "previousValue": row["previous_value"],
                       "previousUnit": None if row["previous_value"] is None else row["previous_unit"],
                       "newValue": row["new_value"], "newUnit": row["new_unit"],
                       "changedBy": names.get(row["changed_by"]),
                       "changedAt": row["changed_at"].isoformat()} for row in rows],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": total_pages}


@router.put("")
async def update_talk_time_rate(request: Request, payload: TalkTimeRateInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        await conn.execute("INSERT INTO talk_time_rate(id) VALUES(1) ON CONFLICT (id) DO NOTHING")
        # The row lock makes a simultaneous save wait, then see this one as its previous value.
        row = await conn.fetchrow("SELECT minutes, unit FROM talk_time_rate WHERE id=1 FOR UPDATE")
        previous = (row["minutes"], None if row["minutes"] is None else row["unit"])
        # 1 minute and 60 seconds last as long, but saving the other is still a change.
        changed = previous != (payload.value, payload.unit)
        if changed:
            await conn.execute("UPDATE talk_time_rate SET minutes=$1,unit=$2,updated_at=now() WHERE id=1",
                               payload.value, payload.unit)
            await conn.execute(
                "INSERT INTO talk_time_rate_history(previous_value,previous_unit,new_value,new_unit,changed_by) "
                "VALUES($1,$2,$3,$4,$5)", *previous, payload.value, payload.unit, current["user_id"])
    return {"value": payload.value, "unit": payload.unit, "changed": changed}
