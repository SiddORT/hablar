"""Superadmin-only catalog management, within the existing cookie path."""
from typing import Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Query, Request, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from admin_auth import actor_names, locked_session, require_intent, unauthorized
from listeners import language_chosen

router = APIRouter(prefix="/api/auth/languages", tags=["auth"])
Status = Literal["Active", "Inactive"]
SELECTED = "This language cannot be deactivated because a caller has selected it."


class LanguageInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=100)

    @field_validator("name", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value


class LanguageStatusInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Status


def language(row, names):
    return {"id": str(row["id"]), "name": row["name"], "status": row["status"],
            "createdAt": row["created_at"].isoformat(),
            "createdBy": names.get(row["created_by"]), "updatedBy": names.get(row["updated_by"]),
            "updatedAt": row["updated_at"].isoformat() if row["updated_at"] else None}


@router.get("")
async def list_languages(
    request: Request,
    page: int = Query(default=1, ge=1, le=1_000_000),
    pageSize: int = Query(default=10, ge=1, le=100),
    status: Status | None = None,
    search: str = Query(default="", max_length=200),
):
    async with request.app.state.db_pool.acquire() as conn, conn.transaction():
        current, _ = await locked_session(conn, request)
        if not current:
            return unauthorized()
        # One statement gives count and page rows the same snapshot even while
        # another superadmin edits the catalog. Clamp after filtering.
        rows = await conn.fetch(
            """
            WITH filtered AS MATERIALIZED (
                SELECT * FROM languages WHERE ($1::varchar IS NULL OR status=$1)
                AND ($4::text = '' OR strpos(lower(name),lower($4)) > 0)
            ), summary AS (
                SELECT count(*)::int AS total FROM filtered
            ), bounds AS (
                SELECT total, greatest(1, (total+$3-1)/$3) AS pages FROM summary
            )
            SELECT b.total,b.pages,least($2,b.pages) AS page,
                   l.id,l.name,l.status,l.created_at,
                   l.created_by,l.updated_by,l.updated_at
            FROM bounds b LEFT JOIN LATERAL (
                SELECT * FROM filtered ORDER BY created_at,id
                LIMIT $3 OFFSET (least($2,b.pages)-1)*$3
            ) l ON true ORDER BY l.created_at,l.id
            """, status, page, pageSize, search.strip())
        found = [row for row in rows if row["id"] is not None]
        names = await actor_names(conn, found)
    return {"items": [language(row, names) for row in found],
            "total": rows[0]["total"], "page": rows[0]["page"],
            "pageSize": pageSize, "totalPages": rows[0]["pages"]}


async def mutate(request, query, *args, record_actor=True, guard=None):
    """Unless told otherwise, the signed-in admin's id is the query's last parameter.

    A guard may refuse the change, inside the transaction that would make it.
    """
    require_intent(request)
    try:
        async with request.app.state.db_pool.acquire() as conn, conn.transaction():
            current, _ = await locked_session(conn, request)
            if not current:
                return unauthorized()
            if guard:
                await guard(conn)
            if record_actor:
                args = (*args, current["user_id"])
            row = await conn.fetchrow(query, *args)
            names = await actor_names(conn, [row]) if row else {}
    except asyncpg.UniqueViolationError:
        raise HTTPException(409, "A language with that name already exists.") from None
    if row is None:
        raise HTTPException(404, "Language not found. Refresh the list and try again.")
    return language(row, names)


@router.post("", status_code=201)
async def create_language(request: Request, payload: LanguageInput):
    return await mutate(request, "INSERT INTO languages(name,created_by) VALUES($1,$2) RETURNING *", payload.name)


@router.put("/{id}")
async def update_language(id: UUID, request: Request, payload: LanguageInput):
    return await mutate(request, "UPDATE languages SET name=$2,updated_by=$3,updated_at=now() WHERE id=$1 RETURNING *", id, payload.name)


async def refuse_if_selected(conn, id: UUID):
    """An Active language that any caller has chosen must stay Active."""
    # Lock first: a registering caller holds a shared lock, so the check then sees that caller.
    status = await conn.fetchval("SELECT status FROM languages WHERE id=$1 FOR UPDATE", id)
    if status == "Active" and await language_chosen(conn, id):
        raise HTTPException(409, SELECTED)


@router.patch("/{id}/status")
async def set_language_status(id: UUID, request: Request, payload: LanguageStatusInput):
    guard = (lambda conn: refuse_if_selected(conn, id)) if payload.status == "Inactive" else None
    return await mutate(request, "UPDATE languages SET status=$2,updated_by=$3,updated_at=now() WHERE id=$1 RETURNING *",
                        id, payload.status, guard=guard)


@router.delete("/{id}", status_code=204)
async def delete_language(id: UUID, request: Request):
    result = await mutate(request, "DELETE FROM languages WHERE id=$1 RETURNING *", id,
                          record_actor=False)
    return result if isinstance(result, Response) else Response(status_code=204)
