"""Minutes of talk time that 1 HABLAR coin is worth, and its change history.

Nothing here times calls or spends coins. Future code must read the value with
load_talk_time_rate().
"""
from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from admin_auth import locked_session, require_intent, unauthorized, user_names

router = APIRouter(prefix="/api/auth/settings/talk-time-rate", tags=["auth"])
MAX_MINUTES = 1440  # 24 hours per coin


class TalkTimeRateInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Strict: text, decimals and booleans are refused rather than converted.
    minutes: StrictInt = Field(ge=1, le=MAX_MINUTES)


async def load_talk_time_rate(conn) -> int | None:
    """Minutes per HABLAR coin; None until the superadmin sets it. There is no default."""
    return await conn.fetchval("SELECT minutes FROM talk_time_rate WHERE id=1")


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
        minutes = await load_talk_time_rate(conn)
    return {"minutes": minutes,
            "items": [{"id": row["id"], "previousValue": row["previous_value"],
                       "newValue": row["new_value"], "changedBy": names.get(row["changed_by"]),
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
        previous = await conn.fetchval("SELECT minutes FROM talk_time_rate WHERE id=1 FOR UPDATE")
        changed = previous != payload.minutes
        if changed:
            await conn.execute("UPDATE talk_time_rate SET minutes=$1,updated_at=now() WHERE id=1",
                               payload.minutes)
            await conn.execute(
                "INSERT INTO talk_time_rate_history(previous_value,new_value,changed_by) "
                "VALUES($1,$2,$3)", previous, payload.minutes, current["user_id"])
    return {"minutes": payload.minutes, "changed": changed}
