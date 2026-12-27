"""The HABLAR coins a caller receives on registration and how long they last, with histories.

Caller registration (listeners.py) reads them with load_signup_credit() and
load_signup_validity() and credits the new wallet. Changing either never alters
existing wallets or the expiry of coins already granted.
"""
from typing import Annotated, Literal

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt, model_validator

from admin_auth import locked_session, require_intent, unauthorized, user_names

router = APIRouter(prefix="/api/auth/settings/signup-credit", tags=["auth"])
validity_router = APIRouter(prefix="/api/auth/settings/signup-validity", tags=["auth"])
MAX_COINS = 1_000_000
MAX_VALIDITY = {"days": 3650, "months": 120}


class SignupCreditInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Strict: text, decimals and booleans are refused rather than converted.
    coins: StrictInt = Field(ge=0, le=MAX_COINS)


async def load_signup_credit(conn) -> int:
    """The current initial signup credit; 0 until the superadmin sets one."""
    return await conn.fetchval("SELECT coins FROM signup_credit WHERE id=1") or 0


class SignupValidityInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Required, so only an explicit null removes the expiry.
    value: Annotated[StrictInt, Field(ge=1)] | None
    unit: Literal["days", "months"]

    @model_validator(mode="after")
    def within_limit(self):
        if self.value is not None and self.value > MAX_VALIDITY[self.unit]:
            raise ValueError("Above the limit for the unit.")
        return self


async def load_signup_validity(conn) -> tuple[int | None, str]:
    """How long new signup coins last, as (number, unit); a None number means no expiry."""
    # The `days` column holds the number in `unit`.
    row = await conn.fetchrow("SELECT days,unit FROM signup_coin_validity WHERE id=1")
    return (row["days"], row["unit"]) if row else (None, "days")


def duration(value: int | None, unit: str) -> tuple[int | None, str | None]:
    """No expiry has no unit."""
    return value, unit if value is not None else None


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


@validity_router.get("")
async def read_signup_validity(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        total = await conn.fetchval("SELECT count(*) FROM signup_coin_validity_history")
        total_pages = max(1, (total + pageSize - 1) // pageSize)
        page = min(page, total_pages)
        rows = await conn.fetch(
            "SELECT * FROM signup_coin_validity_history ORDER BY id DESC LIMIT $1 OFFSET $2",
            pageSize, (page - 1) * pageSize)
        names = await user_names(conn, [row["changed_by"] for row in rows])
        value, unit = duration(*await load_signup_validity(conn))
    items = []
    for row in rows:
        previous_value, previous_unit = duration(row["previous_value"], row["previous_unit"])
        new_value, new_unit = duration(row["new_value"], row["new_unit"])
        items.append({"id": row["id"], "previousValue": previous_value, "previousUnit": previous_unit,
                      "newValue": new_value, "newUnit": new_unit,
                      "changedBy": names.get(row["changed_by"]),
                      "changedAt": row["changed_at"].isoformat()})
    return {"value": value, "unit": unit, "items": items,
            "total": total, "page": page, "pageSize": pageSize, "totalPages": total_pages}


@validity_router.put("")
async def update_signup_validity(request: Request, payload: SignupValidityInput):
    require_intent(request)
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        await conn.execute("INSERT INTO signup_coin_validity(id) VALUES(1) ON CONFLICT (id) DO NOTHING")
        previous = await conn.fetchrow("SELECT days,unit FROM signup_coin_validity WHERE id=1 FOR UPDATE")
        value, unit = duration(payload.value, payload.unit)
        changed = duration(previous["days"], previous["unit"]) != (value, unit)
        if changed:
            await conn.execute("UPDATE signup_coin_validity SET days=$1,unit=$2,updated_at=now() WHERE id=1",
                               payload.value, payload.unit)
            await conn.execute(
                "INSERT INTO signup_coin_validity_history"
                "(previous_value,previous_unit,new_value,new_unit,changed_by) VALUES($1,$2,$3,$4,$5)",
                previous["days"], previous["unit"], payload.value, payload.unit, current["user_id"])
    return {"value": value, "unit": unit, "changed": changed}
