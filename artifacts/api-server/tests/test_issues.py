"""Exercise issue catalog SQL against an isolated PostgreSQL schema."""
import os
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import asyncpg
from fastapi import HTTPException
from pydantic import ValidationError

import issues
from fastapi_app import _database_connection_args


class IssueValidationTests(unittest.TestCase):
    def test_trimmed_input(self):
        value = issues.IssueInput(name="  Work  ", description="  A difficult day  ")
        self.assertEqual((value.name, value.description), ("Work", "A difficult day"))
        self.assertEqual(issues.IssueInput(name="Name").description, "")
        self.assertEqual(issues.IssueInput(name="Name", description="  ").description, "")

    def test_invalid_values(self):
        for payload in (
            {"name": " ", "description": "Valid"},
            {"name": "x" * 101, "description": "Valid"},
            {"name": "Name", "description": "x" * 2001},
            {"name": "Name", "description": "Valid", "status": "Active"},
        ):
            with self.assertRaises(ValidationError):
                issues.IssueInput(**payload)
        with self.assertRaises(ValidationError):
            issues.IssueStatusInput(status="Other")


@unittest.skipUnless(os.environ.get("ISSUE_POSTGRES_TESTS") == "1",
                     "Set ISSUE_POSTGRES_TESTS=1 for isolated database checks.")
class IssueDatabaseTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "issue_check_" + uuid.uuid4().hex
        args = _database_connection_args(os.environ["DATABASE_URL"])
        self.admin = await asyncpg.connect(**args)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        args["server_settings"]["search_path"] = f"{self.schema},public"
        self.pool = await asyncpg.create_pool(**args, min_size=1, max_size=2)
        async with self.pool.acquire() as conn:
            await conn.execute((Path(__file__).resolve().parents[3] /
                                "lib/db/drizzle/0003_issues.sql").read_text())
            await conn.execute((Path(__file__).resolve().parents[3] /
                                "lib/db/drizzle/0004_optional_issue_description.sql").read_text())
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(db_pool=self.pool)))
        self.auth = patch.object(issues, "locked_session", AsyncMock(return_value=({"id": uuid.uuid4()}, {})))
        self.intent = patch.object(issues, "require_intent")
        self.auth.start()
        self.intent.start()

    async def asyncTearDown(self):
        self.auth.stop()
        self.intent.stop()
        await self.pool.close()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def listing(self, page=1, size=10, status=None, search=""):
        return await issues.list_issues(self.request, page, size, status, search)

    async def test_crud_search_filters_and_pagination(self):
        initial = await self.listing()
        self.assertEqual((initial["items"], initial["totalPages"]), ([], 1))
        first = await issues.create_issue(self.request, issues.IssueInput(
            name="Work", description="Career concern"))
        second = await issues.create_issue(self.request, issues.IssueInput(
            name="Family", description="Home concern"))
        self.assertEqual(first["status"], "Active")
        with self.assertRaises(HTTPException) as duplicate:
            await issues.create_issue(self.request, issues.IssueInput(name=" work ", description="Duplicate"))
        self.assertEqual(duplicate.exception.status_code, 409)
        results = await self.listing(size=1)
        self.assertEqual((results["total"], results["totalPages"], results["items"][0]["id"]), (2, 2, first["id"]))
        self.assertEqual((await self.listing(page=99, size=1))["page"], 2)
        self.assertEqual((await self.listing(search="CAREER"))["items"][0]["id"], first["id"])
        self.assertEqual((await self.listing(search="%"))["total"], 0)
        changed = await issues.update_issue(uuid.UUID(first["id"]), self.request,
                                           issues.IssueInput(name="Career", description="Updated description"))
        self.assertEqual((changed["name"], changed["description"]), ("Career", "Updated description"))
        with self.assertRaises(HTTPException) as duplicate_edit:
            await issues.update_issue(uuid.UUID(first["id"]), self.request,
                                      issues.IssueInput(name="Family", description="Duplicate edit"))
        self.assertEqual(duplicate_edit.exception.status_code, 409)
        await issues.set_issue_status(uuid.UUID(first["id"]), self.request, issues.IssueStatusInput(status="Inactive"))
        self.assertEqual((await self.listing(status="Inactive"))["total"], 1)
        self.assertEqual((await self.listing(status="Active"))["items"][0]["id"], second["id"])
        # Renaming must not reactivate an inactive issue.
        renamed = await issues.update_issue(uuid.UUID(first["id"]), self.request,
                                           issues.IssueInput(name="Work again", description="Still inactive"))
        self.assertEqual(renamed["status"], "Inactive")
        deleted = await issues.delete_issue(uuid.UUID(first["id"]), self.request)
        self.assertEqual(deleted.status_code, 204)
        self.assertEqual((await self.listing(search="Work again"))["total"], 0)
        with self.assertRaises(HTTPException) as missing:
            await issues.delete_issue(uuid.UUID(first["id"]), self.request)
        self.assertEqual(missing.exception.status_code, 404)

    async def test_unauthorized_and_write_intent(self):
        with patch.object(issues, "locked_session", AsyncMock(return_value=(None, None))):
            self.assertEqual((await self.listing()) .status_code, 401)
            response = await issues.create_issue(self.request, issues.IssueInput(name="Blocked", description="Blocked"))
            self.assertEqual(response.status_code, 401)
        with patch.object(issues, "require_intent", side_effect=HTTPException(403, "Blocked")):
            with self.assertRaises(HTTPException) as blocked:
                await issues.create_issue(self.request, issues.IssueInput(name="Blocked", description="Blocked"))
            self.assertEqual(blocked.exception.status_code, 403)
        self.assertEqual((await self.listing())["total"], 0)

    async def test_description_can_be_omitted_and_cleared(self):
        created = await issues.create_issue(self.request, issues.IssueInput(name="No description"))
        self.assertEqual(created["description"], "")
        updated = await issues.update_issue(uuid.UUID(created["id"]), self.request,
                                           issues.IssueInput(name="No description", description="Some details"))
        self.assertEqual(updated["description"], "Some details")
        cleared = await issues.update_issue(uuid.UUID(created["id"]), self.request,
                                           issues.IssueInput(name="No description", description=" "))
        self.assertEqual(cleared["description"], "")
        self.assertEqual((await self.listing())["items"][0]["description"], "")
