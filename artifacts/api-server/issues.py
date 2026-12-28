"""Superadmin issue catalog, protected by the existing admin session."""
from typing import Literal
from uuid import UUID

import asyncpg
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from admin_auth import actor_names, locked_session, require_intent, unauthorized

router = APIRouter(prefix="/api/auth/issues", tags=["auth"])
Status = Literal["Active", "Inactive"]
SELECTED = "This issue cannot be deactivated because an agent has selected it."


class IssueInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=2000)

    @field_validator("name", "description", mode="before")
    @classmethod
    def trimmed(cls, value):
        return value.strip() if isinstance(value, str) else value


class IssueStatusInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Status


def issue(row, names):
    return {"id": str(row["id"]), "name": row["name"], "description": row["description"],
            "status": row["status"], "createdAt": row["created_at"].isoformat(),
            "createdBy": names.get(row["created_by"]), "updatedBy": names.get(row["updated_by"]),
            "updatedAt": row["updated_at"].isoformat() if row["updated_at"] else None}


@router.get("")
async def list_issues(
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
        rows = await conn.fetch(
            """
            WITH filtered AS MATERIALIZED (
                SELECT * FROM issues WHERE ($1::varchar IS NULL OR status=$1)
                AND ($4::text = '' OR strpos(lower(name),lower($4)) > 0
                     OR strpos(lower(description),lower($4)) > 0)
            ), summary AS (
                SELECT count(*)::int AS total FROM filtered
            ), bounds AS (
                SELECT total, greatest(1, (total+$3-1)/$3) AS pages FROM summary
            )
            SELECT b.total,b.pages,least($2,b.pages) AS page,
                   i.id,i.name,i.description,i.status,i.created_at,
                   i.created_by,i.updated_by,i.updated_at
            FROM bounds b LEFT JOIN LATERAL (
                SELECT * FROM filtered ORDER BY created_at,id
                LIMIT $3 OFFSET (least($2,b.pages)-1)*$3
            ) i ON true ORDER BY i.created_at,i.id
            """, status, page, pageSize, search.strip())
        found = [row for row in rows if row["id"] is not None]
        names = await actor_names(conn, found)
    return {"items": [issue(row, names) for row in found],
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
        raise HTTPException(409, "An issue with that name already exists.") from None
    if row is None:
        raise HTTPException(404, "Issue not found. Refresh the list and try again.")
    return issue(row, names)


@router.post("", status_code=201)
async def create_issue(request: Request, payload: IssueInput):
    return await mutate(request, "INSERT INTO issues(name,description,created_by) VALUES($1,$2,$3) RETURNING *",
                        payload.name, payload.description)


@router.put("/{id}")
async def update_issue(id: UUID, request: Request, payload: IssueInput):
    return await mutate(request, "UPDATE issues SET name=$2,description=$3,updated_by=$4,updated_at=now() "
                              "WHERE id=$1 RETURNING *",
                        id, payload.name, payload.description)


async def refuse_if_selected(conn, id: UUID):
    """An Active issue that any agent has selected must stay Active."""
    # Lock first: an agent saving this issue holds a shared lock, so the check then sees that choice.
    status = await conn.fetchval("SELECT status FROM issues WHERE id=$1 FOR UPDATE", id)
    if status == "Active" and await conn.fetchval(
            "SELECT 1 FROM agent_issues WHERE issue_id=$1 LIMIT 1", id):
        raise HTTPException(409, SELECTED)


@router.patch("/{id}/status")
async def set_issue_status(id: UUID, request: Request, payload: IssueStatusInput):
    guard = (lambda conn: refuse_if_selected(conn, id)) if payload.status == "Inactive" else None
    return await mutate(request, "UPDATE issues SET status=$2,updated_by=$3,updated_at=now() WHERE id=$1 RETURNING *",
                        id, payload.status, guard=guard)


@router.delete("/{id}", status_code=204)
async def delete_issue(id: UUID, request: Request):
    result = await mutate(request, "DELETE FROM issues WHERE id=$1 RETURNING *", id,
                          record_actor=False)
    return result if isinstance(result, Response) else Response(status_code=204)
