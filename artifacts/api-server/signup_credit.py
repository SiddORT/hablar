"""The HABLAR coins a caller receives on registration, and its change history.

Caller registration (listeners.py) reads the value with load_signup_credit() and
credits it to the new wallet. Changing it never alters existing wallets.
"""
from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from admin_auth import locked_session, require_intent, unauthorized, user_names

router = APIRouter(prefix="/api/auth/settings/signup-credit", tags=["auth"])
MAX_COINS = 1_000_000


class SignupCreditInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Strict: text, decimals and booleans are refused rather than converted.
    coins: StrictInt = Field(ge=0, le=MAX_COINS)


async def load_signup_credit(conn) -> int:
    """The current initial signup credit; 0 until the superadmin sets one."""
    return await conn.fetchval("SELECT coins FROM signup_credit WHERE id=1") or 0


@router.get("")
async def read_signup_credit(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        total = await conn.fetchval("SELECT count(*) FROM signup_credit_history")
        total_pages = max(1, (total + pageSize - 1) // pageSize)
        page = min(page, total_pages)
        # Ids are assigned while the value is locked, so they follow the order of changes.
        rows = await conn.fetch(
            "SELECT * FROM signup_credit_history ORDER BY id DESC LIMIT $1 OFFSET $2",
            pageSize, (page - 1) * pageSize)
        names = await user_names(conn, [row["changed_by"] for row in rows])
        coins = await load_signup_credit(conn)
    return {"coins": coins,
            "items": [{"id": row["id"], "previousValue": row["previous_value"],
                       "newValue": row["new_value"], "changedBy": names.get(row["changed_by"]),
                       "changedAt": row["changed_at"].isoformat()} for row in rows],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": total_pages}


@router.put("")
async def update_signup_credit(request: Request, payload: SignupCreditInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        await conn.execute("INSERT INTO signup_credit(id,coins) VALUES(1,0) ON CONFLICT (id) DO NOTHING")
        # The row lock makes a simultaneous save wait, then see this one as its previous value.
        previous = await conn.fetchval("SELECT coins FROM signup_credit WHERE id=1 FOR UPDATE")
        changed = previous != payload.coins
        if changed:
            await conn.execute("UPDATE signup_credit SET coins=$1,updated_at=now() WHERE id=1",
                               payload.coins)
            await conn.execute(
                "INSERT INTO signup_credit_history(previous_value,new_value,changed_by) "
                "VALUES($1,$2,$3)", previous, payload.coins, current["user_id"])
    return {"coins": payload.coins, "changed": changed}
