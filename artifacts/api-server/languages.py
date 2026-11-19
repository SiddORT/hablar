"""Superadmin-only catalog management, within the existing cookie path."""
from typing import Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Query, Request, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from admin_auth import locked_session, require_intent, unauthorized

router = APIRouter(prefix="/api/auth/languages", tags=["auth"])
Status = Literal["Active", "Inactive"]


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


def language(row):
    return {"id": str(row["id"]), "name": row["name"], "status": row["status"],
            "createdAt": row["created_at"].isoformat()}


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
                   l.id,l.name,l.status,l.created_at
            FROM bounds b LEFT JOIN LATERAL (
                SELECT * FROM filtered ORDER BY created_at,id
                LIMIT $3 OFFSET (least($2,b.pages)-1)*$3
            ) l ON true ORDER BY l.created_at,l.id
            """, status, page, pageSize, search.strip())
    return {"items": [language(row) for row in rows if row["id"] is not None],
            "total": rows[0]["total"], "page": rows[0]["page"],
            "pageSize": pageSize, "totalPages": rows[0]["pages"]}


async def mutate(request, query, *args):
    require_intent(request)
    try:
        async with request.app.state.db_pool.acquire() as conn, conn.transaction():
            current, _ = await locked_session(conn, request)
            if not current:
                return unauthorized()
            row = await conn.fetchrow(query, *args)
    except asyncpg.UniqueViolationError:
        raise HTTPException(409, "A language with that name already exists.") from None
    if row is None:
        raise HTTPException(404, "Language not found. Refresh the list and try again.")
    return language(row)


@router.post("", status_code=201)
async def create_language(request: Request, payload: LanguageInput):
    return await mutate(request, "INSERT INTO languages(name) VALUES($1) RETURNING *", payload.name)


@router.put("/{id}")
async def update_language(id: UUID, request: Request, payload: LanguageInput):
    return await mutate(request, "UPDATE languages SET name=$2 WHERE id=$1 RETURNING *", id, payload.name)


@router.patch("/{id}/status")
async def set_language_status(id: UUID, request: Request, payload: LanguageStatusInput):
    return await mutate(request, "UPDATE languages SET status=$2 WHERE id=$1 RETURNING *", id, payload.status)


@router.delete("/{id}", status_code=204)
async def delete_language(id: UUID, request: Request):
    result = await mutate(request, "DELETE FROM languages WHERE id=$1 RETURNING *", id)
    return result if isinstance(result, Response) else Response(status_code=204)
