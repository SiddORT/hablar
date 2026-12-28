"""Exercise issue catalog SQL against an isolated PostgreSQL schema."""
import asyncio
import os
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import asyncpg
from fastapi import HTTPException
from pydantic import ValidationError

import agents
import issues
from migrate import CONVERSIONS
from auth_crypto import lookup
from auth_store import insert_record
from fastapi_app import _database_connection_args


async def add_admin(conn, name):
    """A stored user for the mocked session, so creator ids resolve to a name."""
    role, user = uuid.uuid4(), uuid.uuid4()
    await insert_record(conn, "roles", role, {"label": "superadmin"},
                        id=role, lookup_hash=lookup("role", str(role)))
    await insert_record(conn, "users", user, {"enabled": True, "display_name": name},
                        id=user, role_id=role, email_lookup_hash=lookup("email", str(user)))
    return user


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
        # No "public" on the path: a missing table must never reach real records.
        args["server_settings"]["search_path"] = self.schema
        self.pool = await asyncpg.create_pool(**args, min_size=1, max_size=2)
        async with self.pool.acquire() as conn:
            for path in sorted((Path(__file__).resolve().parents[3] / "lib/db/drizzle").glob("*.sql")):
                await conn.execute(path.read_text())
                if path.name in CONVERSIONS:
                    await CONVERSIONS[path.name](conn)
            # Start empty, without the issues the migrations seed.
            await conn.execute("DELETE FROM issues")
            self.user = await add_admin(conn, "Meera")
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(db_pool=self.pool)))
        self.auth = patch.object(issues, "locked_session", AsyncMock(return_value=({"user_id": self.user}, {})))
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

    async def add_agent(self, status, number):
        async with self.pool.acquire() as conn, conn.transaction():
            row = await agents.insert(conn, {
                "name": "Asha", "email": f"agent{number}@example.com",
                "mobile": f"+91987654321{number}", "mobileCountry": "in"}, "admin", status)
        return row["id"]

    async def set_status(self, id, status):
        return await issues.set_issue_status(uuid.UUID(id), self.request,
                                             issues.IssueStatusInput(status=status))

    async def stored_status(self, id):
        return await self.pool.fetchval("SELECT status FROM issues WHERE id=$1", uuid.UUID(id))

    async def test_a_selected_issue_cannot_be_deactivated(self):
        unused = await issues.create_issue(self.request, issues.IssueInput(name="Unused"))
        for number, status in enumerate(("Active", "Inactive")):
            with self.subTest(agent=status):
                chosen = await issues.create_issue(self.request, issues.IssueInput(name=f"{status} agent's"))
                agent = await self.add_agent(status, number)
                await self.pool.execute("INSERT INTO agent_issues(agent_id,issue_id) VALUES($1,$2)",
                                        agent, uuid.UUID(chosen["id"]))
                with self.assertRaises(HTTPException) as refused:
                    await self.set_status(chosen["id"], "Inactive")
                self.assertEqual((refused.exception.status_code, refused.exception.detail),
                                 (409, issues.SELECTED))
                self.assertEqual(await self.stored_status(chosen["id"]), "Active")
                # Editing and activating work as before.
                renamed = await issues.update_issue(uuid.UUID(chosen["id"]), self.request,
                                                    issues.IssueInput(name=f"{status} renamed"))
                self.assertEqual(renamed["status"], "Active")
                self.assertEqual((await self.set_status(chosen["id"], "Active"))["status"], "Active")
        self.assertEqual((await self.set_status(unused["id"], "Inactive"))["status"], "Inactive")
        self.assertEqual((await self.set_status(unused["id"], "Active"))["status"], "Active")

    async def test_deactivation_waits_for_an_agent_saving_the_issue(self):
        chosen = await issues.create_issue(self.request, issues.IssueInput(name="Sleep"))
        agent = await self.add_agent("Active", 0)
        async with self.pool.acquire() as conn, conn.transaction():
            # As saving choices does: a shared lock, then the choice.
            await conn.fetch("SELECT id FROM issues WHERE id=$1 AND status='Active' FOR SHARE",
                             uuid.UUID(chosen["id"]))
            await conn.execute("INSERT INTO agent_issues(agent_id,issue_id) VALUES($1,$2)",
                               agent, uuid.UUID(chosen["id"]))
            deactivation = asyncio.create_task(self.set_status(chosen["id"], "Inactive"))
            done, _ = await asyncio.wait({deactivation}, timeout=1)
            self.assertFalse(done)
        with self.assertRaises(HTTPException) as refused:
            await deactivation
        self.assertEqual(refused.exception.status_code, 409)
        self.assertEqual(await self.stored_status(chosen["id"]), "Active")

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

    async def test_created_and_updated_details(self):
        with self.assertRaises(ValidationError):
            issues.IssueInput(name="Forged", createdBy="x")
        created = await issues.create_issue(self.request, issues.IssueInput(name="Sleep"))
        self.assertEqual((created["createdBy"], created["updatedBy"], created["updatedAt"]), ("Meera", None, None))
        async with self.pool.acquire() as conn:
            other = await add_admin(conn, "Ravi")
        id = uuid.UUID(created["id"])
        with patch.object(issues, "locked_session", AsyncMock(return_value=({"user_id": other}, {}))):
            edited = await issues.update_issue(id, self.request, issues.IssueInput(name="Rest"))
            self.assertEqual((edited["createdBy"], edited["updatedBy"]), ("Meera", "Ravi"))
            self.assertGreater(edited["updatedAt"], edited["createdAt"])
        toggled = await issues.set_issue_status(id, self.request, issues.IssueStatusInput(status="Inactive"))
        self.assertEqual((toggled["createdBy"], toggled["updatedBy"]), ("Meera", "Meera"))
        self.assertGreater(toggled["updatedAt"], edited["updatedAt"])
        self.assertEqual((await self.listing())["items"], [toggled])

    async def test_older_record_without_details(self):
        await self.pool.execute("INSERT INTO issues(name) VALUES('Older')")
        older = (await self.listing())["items"][0]
        self.assertTrue(older["createdAt"])
        self.assertEqual((older["createdBy"], older["updatedBy"], older["updatedAt"]), (None, None, None))
