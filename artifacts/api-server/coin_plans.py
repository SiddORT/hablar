"""Superadmin prepaid coin plans and who changed what. Plans are deactivated, never deleted.

Nothing sells them yet. A future purchase must copy the plan's validity_days into
its own coin batch (coin_wallet.grant_coins), so later edits do not move expiry.
"""
import json
from typing import Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator

from admin_auth import actor_names, locked_session, require_intent, unauthorized, user_names

router = APIRouter(prefix="/api/auth/coin-plans", tags=["auth"])
Status = Literal["Active", "Inactive"]
DUPLICATE = "A plan with that name already exists."
NOT_FOUND = "Plan not found. Refresh the list and try again."
# API field name to column, in the order history lists them.
FIELDS = {"name": "name", "priceRupees": "price_rupees", "coins": "coins", "bonusCoins": "bonus_coins",
          "validityDays": "validity_days", "displayOrder": "display_order"}


class CoinPlanInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=100)
    priceRupees: StrictInt = Field(ge=1, le=1_000_000)
    coins: StrictInt = Field(ge=1, le=1_000_000)
    bonusCoins: StrictInt = Field(ge=0, le=1_000_000)
    validityDays: StrictInt = Field(ge=1, le=3650)
    displayOrder: StrictInt = Field(ge=0, le=10_000)

    @field_validator("name", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value


class CoinPlanStatusInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Status


def plan(row, names):
    return {"id": str(row["id"]), **{field: row[column] for field, column in FIELDS.items()},
            "status": row["status"], "createdAt": row["created_at"].isoformat(),
            "createdBy": names.get(row["created_by"]), "updatedBy": names.get(row["updated_by"]),
            "updatedAt": row["updated_at"].isoformat() if row["updated_at"] else None}


async def record(conn, plan_id, action, changes, user_id):
    await conn.execute(
        "INSERT INTO coin_plan_history(plan_id,action,changes,changed_by) VALUES($1,$2,$3::jsonb,$4)",
        plan_id, action, json.dumps(changes), user_id)


@router.get("")
async def list_plans(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
    status: Status | None = None,
    search: str = Query(default="", max_length=200),
):
    where = ("WHERE ($1::varchar IS NULL OR status=$1) "
             "AND ($2::text = '' OR strpos(lower(name),lower($2)) > 0)")
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        total = await conn.fetchval(f"SELECT count(*) FROM coin_plans {where}", status, search.strip())
        pages = max(1, (total + pageSize - 1) // pageSize)
        page = min(page, pages)
        rows = await conn.fetch(
            f"SELECT * FROM coin_plans {where} ORDER BY display_order,lower(name),id LIMIT $3 OFFSET $4",
            status, search.strip(), pageSize, (page - 1) * pageSize)
        names = await actor_names(conn, rows)
    return {"items": [plan(row, names) for row in rows],
            "total": total, "page": page, "pageSize": pageSize, "totalPages": pages}


@router.post("", status_code=201)
async def create_plan(request: Request, payload: CoinPlanInput):
    require_intent(request)
    values = payload.model_dump()
    try:
        async with request.app.state.db_pool.acquire() as conn, conn.transaction():
            current, _ = await locked_session(conn, request)
            if not current:
                return unauthorized()
            row = await conn.fetchrow(
                "INSERT INTO coin_plans(name,price_rupees,coins,bonus_coins,validity_days,display_order,created_by) "
                "VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
                *(values[field] for field in FIELDS), current["user_id"])
            changes = {field: {"from": None, "to": values[field]} for field in FIELDS}
            changes["status"] = {"from": None, "to": row["status"]}
            await record(conn, row["id"], "created", changes, current["user_id"])
            names = await actor_names(conn, [row])
    except asyncpg.UniqueViolationError:
        raise HTTPException(409, DUPLICATE) from None
    return plan(row, names)


async def change(request, plan_id, wanted, action):
    """Apply {column: value}; only real differences are saved and recorded."""
    require_intent(request)
    labels = {column: field for field, column in FIELDS.items()} | {"status": "status"}
    try:
        async with request.app.state.db_pool.acquire() as conn, conn.transaction():
            current, _ = await locked_session(conn, request)
            if not current:
                return unauthorized()
            # The row lock makes a simultaneous save wait, then compare with this one.
            row = await conn.fetchrow("SELECT * FROM coin_plans WHERE id=$1 FOR UPDATE", plan_id)
            if row is None:
                raise HTTPException(404, NOT_FOUND)
            differences = {column: value for column, value in wanted.items() if row[column] != value}
            if differences:
                changes = {labels[column]: {"from": row[column], "to": value}
                           for column, value in differences.items()}
                # Column names come only from FIELDS and "status".
                sets = ",".join(f"{column}=${index}" for index, column in enumerate(differences, start=3))
                row = await conn.fetchrow(
                    f"UPDATE coin_plans SET {sets},updated_by=$2,updated_at=now() WHERE id=$1 RETURNING *",
                    plan_id, current["user_id"], *differences.values())
                await record(conn, plan_id, action, changes, current["user_id"])
            names = await actor_names(conn, [row])
    except asyncpg.UniqueViolationError:
        raise HTTPException(409, DUPLICATE) from None
    return plan(row, names)


@router.put("/{id}")
async def update_plan(id: UUID, request: Request, payload: CoinPlanInput):
    values = payload.model_dump()
    return await change(request, id, {column: values[field] for field, column in FIELDS.items()}, "updated")


@router.patch("/{id}/status")
async def set_plan_status(id: UUID, request: Request, payload: CoinPlanStatusInput):
    action = "activated" if payload.status == "Active" else "deactivated"
    return await change(request, id, {"status": payload.status}, action)


@router.get("/history")
async def plan_history(
    request: Request,
    planId: UUID,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        if not await conn.fetchval("SELECT 1 FROM coin_plans WHERE id=$1", planId):
            raise HTTPException(404, NOT_FOUND)
        total = await conn.fetchval("SELECT count(*) FROM coin_plan_history WHERE plan_id=$1", planId)
        pages = max(1, (total + pageSize - 1) // pageSize)
        page = min(page, pages)
        rows = await conn.fetch(
            "SELECT * FROM coin_plan_history WHERE plan_id=$1 ORDER BY id DESC LIMIT $2 OFFSET $3",
            planId, pageSize, (page - 1) * pageSize)
        names = await user_names(conn, [row["changed_by"] for row in rows])
    items = []
    for row in rows:
        changes = json.loads(row["changes"])
        items.append({"id": row["id"], "action": row["action"],
                      "changes": [{"field": field,
                                   "from": None if changes[field]["from"] is None else str(changes[field]["from"]),
                                   "to": str(changes[field]["to"])}
                                  for field in (*FIELDS, "status") if field in changes],
                      "changedBy": names.get(row["changed_by"]),
                      "changedAt": row["changed_at"].isoformat()})
    return {"items": items, "total": total, "page": page, "pageSize": pageSize, "totalPages": pages}
