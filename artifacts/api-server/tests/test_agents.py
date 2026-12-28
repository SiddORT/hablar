"""Exercise agent validation, pincode parsing and SQL against an isolated PostgreSQL schema."""
import json
import os
import unittest
import uuid
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import asyncpg
from fastapi import BackgroundTasks, HTTPException
from pydantic import ValidationError

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import agents
from auth_crypto import decrypt, lookup
from auth_store import insert_record, now, stamp, update_record
import email_delivery
from migrate import CONVERSIONS
import pincodes
from fastapi_app import PRIVACY_NOTICE_VERSION, _database_connection_args, app

PLACE = {"city": "Bengaluru", "state": "Karnataka", "country": "India"}


def details(**changes):
    return {"name": "  Asha Rao ", "dateOfBirth": "1990-05-20", "pincode": "560001",
            "addressLine1": "1 Main Road", "email": " Asha@Example.com ",
            "mobileCountry": "in", "mobile": "+919876543210",
            "about": "I enjoy listening.", **changes}


async def add_admin(conn, name):
    """A stored user for the mocked session, so creator ids resolve to a name."""
    role, user = uuid.uuid4(), uuid.uuid4()
    await insert_record(conn, "roles", role, {"label": "superadmin"},
                        id=role, lookup_hash=lookup("role", str(role)))
    await insert_record(conn, "users", user, {"enabled": True, "display_name": name},
                        id=user, role_id=role, email_lookup_hash=lookup("email", str(user)))
    return user


class AgentValidationTests(unittest.TestCase):
    def test_normalized_input(self):
        value = agents.AgentInput(**details())
        self.assertEqual((value.name, value.email, value.addressLine2), ("Asha Rao", "asha@example.com", ""))

    def test_invalid_values(self):
        for change in ({"name": " "}, {"pincode": "012345"}, {"pincode": "56001"},
                       {"dateOfBirth": "2999-01-01"}, {"dateOfBirth": "1899-12-31"},
                       {"mobile": "9876543210"}, {"mobile": "+91987654321"}, {"email": "nope"},
                       {"addressLine1": ""}, {"about": "a" * 1001}, {"status": "Active"}, {"source": "admin"}):
            with self.assertRaises(ValidationError, msg=change):
                agents.AgentInput(**details(**change))

    def test_pincode_rules_apply_to_india_only(self):
        # Older clients send no country.
        self.assertEqual(agents.AgentInput(**details()).country, "India")
        for change in ({"country": "india", "pincode": ""}, {"country": "India", "pincode": "SW1A 1AA"},
                       {"country": " "}, {"country": "United Kingdom", "pincode": "1" * 21}):
            with self.assertRaises(ValidationError, msg=change):
                agents.AgentInput(**details(**change))
        for pincode in ("", "SW1A 1AA", "100-0001", "012345"):
            value = agents.AgentInput(**details(country="United Kingdom", pincode=pincode))
            self.assertEqual(value.pincode, pincode)

    def test_country_is_searchable(self):
        row = {agents.COLUMN_OF[field]: "encrypted" for field in agents.SEARCHED}
        row.update({"id": uuid.uuid4(), "key_version": 1})
        with patch.object(
            agents, "decrypt_value",
            side_effect=lambda _table, _record_id, column, _value, _version:
                "United Kingdom" if column == agents.COLUMN_OF["country"] else None,
        ):
            self.assertTrue(agents.matches(row, "united kingdom"))

    def test_consent_belongs_to_public_registration_only(self):
        self.assertFalse(agents.AgentRegistrationInput(**details()).consent)
        for value in ("true", 1, None):
            with self.assertRaises(ValidationError, msg=value):
                agents.AgentRegistrationInput(**details(consent=value))
        # The admin's create and update take exactly the fields they did before.
        with self.assertRaises(ValidationError):
            agents.AgentInput(**details(consent=True))

    def test_bulk_invitation_ids_must_be_unique_and_bounded(self):
        agent_id = uuid.uuid4()
        with self.assertRaises(ValidationError):
            agents.BulkAgentInvitationInput(ids=[agent_id, agent_id])
        with self.assertRaises(ValidationError):
            agents.BulkAgentInvitationInput(ids=[])
        with self.assertRaises(ValidationError):
            agents.BulkAgentInvitationInput(ids=[uuid.uuid4() for _ in range(101)])


class RequestSizeTests(unittest.IsolatedAsyncioTestCase):
    async def status(self, path, body):
        """Send one request straight to the application."""
        sent = []

        async def receive():
            return {"type": "http.request", "body": body, "more_body": False}

        async def send(message):
            sent.append(message)

        await app({"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST",
                   "scheme": "http", "path": path, "raw_path": path.encode(), "root_path": "",
                   "query_string": b"", "client": ("127.0.0.1", 1), "server": ("test", 80),
                   "headers": [(b"content-type", b"application/json"),
                               (b"content-length", str(len(body)).encode())]}, receive, send)
        return sent[0]["status"]

    async def test_longest_answer_fits_only_on_agent_routes(self):
        # Escaped non-Latin text is the largest form an answer can take on the wire.
        # The invalid pincode stops these before any database or lookup work.
        body = json.dumps(details(about="\U0001F642" * 1000, pincode="012345")).encode()
        self.assertGreater(len(body), 12000)
        for path in ("/api/agents/register", "/api/auth/agents"):
            self.assertEqual(await self.status(path, body), 422, path)
        self.assertEqual(await self.status("/api/auth/login", body), 413)


class MinimumAgeTests(unittest.IsolatedAsyncioTestCase):
    def test_age_changes_on_the_birthday(self):
        born = date(2008, 12, 26)
        self.assertEqual(agents.age_on(born, date(2026, 12, 25)), 17)
        self.assertEqual(agents.age_on(born, date(2026, 12, 26)), 18)
        leap = date(2008, 2, 29)
        self.assertEqual(agents.age_on(leap, date(2026, 2, 28)), 17)
        self.assertEqual(agents.age_on(leap, date(2026, 3, 1)), 18)

    async def test_under_age_is_rejected_before_saving(self):
        born = date.today().replace(month=1, day=1, year=date.today().year - 10)
        payload = agents.AgentInput(**details(dateOfBirth=born.isoformat()))
        with self.assertRaises(HTTPException) as rejected:
            await agents.resolved(payload)
        self.assertEqual((rejected.exception.status_code, rejected.exception.detail),
                         (422, agents.UNDER_AGE))


class RegistrationNoticeTests(unittest.IsolatedAsyncioTestCase):
    async def test_notice_goes_to_the_superadmin(self):
        with patch.object(agents, "send_email", AsyncMock()) as send:
            await agents.notify_registration(SimpleNamespace(admin_recipient="admin@example.com"))
        message = send.await_args.args[1]
        self.assertEqual((message["To"], message["Subject"]),
                         ("admin@example.com", email_delivery.AGENT_REGISTRATION_SUBJECT))
        self.assertIn(email_delivery.AGENT_REGISTRATION_COPY, message.get_content())

    async def test_send_failure_is_contained_and_not_detailed(self):
        failure = AsyncMock(side_effect=OSError("admin@example.com"))
        with patch.object(agents, "send_email", failure), self.assertLogs("hablar.agents") as logs:
            await agents.notify_registration(SimpleNamespace(admin_recipient="admin@example.com"))
        self.assertNotIn("admin@example.com", " ".join(logs.output))


class PincodeTests(unittest.TestCase):
    def test_parsing(self):
        office = {"Name": "Indiranagar ", "District": "Bangalore", "State": "Karnataka"}
        found = lambda offices: pincodes.parse([{"Status": "Success", "PostOffice": offices}])
        self.assertEqual(found([office])["city"], "Indiranagar")
        self.assertEqual(found([office, office])["city"], "Bangalore")
        self.assertIsNone(pincodes.parse([{"Status": "Error", "Message": "No records found", "PostOffice": None}]))
        for body in ([], {}, None, [{"Status": "Error", "Message": "Server busy"}]):
            with self.assertRaises(pincodes.LookupUnavailable):
                pincodes.parse(body)


@unittest.skipUnless(os.environ.get("AGENT_POSTGRES_TESTS") == "1",
                     "Set AGENT_POSTGRES_TESTS=1 for isolated database checks.")
class AgentDatabaseTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "agent_check_" + uuid.uuid4().hex
        args = _database_connection_args(os.environ["DATABASE_URL"])
        self.admin = await asyncpg.connect(**args)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        args["server_settings"]["search_path"] = f"{self.schema},public"
        self.pool = await asyncpg.create_pool(**args, min_size=1, max_size=2)
        async with self.pool.acquire() as conn:
            for filename in ("0001_admin_auth.sql", "0002_languages.sql", "0003_issues.sql",
                            "0004_optional_issue_description.sql", "0007_agents.sql", "0008_audit_details.sql",
                            "0009_encrypted_columns.sql", "0011_agent_about.sql", "0012_message_templates.sql",
                            "0013_agent_sign_in.sql", "0014_agent_consent.sql",
                            "0018_listeners.sql", "0021_agent_first_password_set.sql",
                            "0022_agent_invitation_link_type.sql",
                            "0024_registration_passwords_caller_sign_in.sql", "0027_agent_training.sql",
                            "0028_agent_profile.sql", "0029_agent_tests_qualification.sql"):
                await conn.execute((Path(__file__).resolve().parents[3] / "lib/db/drizzle" / filename).read_text())
                if filename in CONVERSIONS:
                    await CONVERSIONS[filename](conn)
            self.user = await add_admin(conn, "Meera")
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(
            db_pool=self.pool, privacy_notice_version=PRIVACY_NOTICE_VERSION)),
                                       client=SimpleNamespace(host="127.0.0.1"), headers={})
        self.patches = [patch.object(agents, "locked_session", AsyncMock(return_value=({"user_id": self.user}, {}))),
                        patch.object(agents, "require_intent"),
                        patch.object(agents, "lookup_pincode", AsyncMock(return_value=PLACE)),
                        patch.object(agents.limiter, "enabled", False),
                        patch.object(agents, "load_email_configuration", AsyncMock(return_value=(
                            SimpleNamespace(admin_recipient="admin@example.com"), [])))]
        self.tasks = BackgroundTasks()
        for item in self.patches:
            item.start()

    async def asyncTearDown(self):
        for item in self.patches:
            item.stop()
        await self.pool.close()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def listing(self, page=1, size=10, status=None, search="", invitationExpired=None):
        return await agents.list_agents(self.request, page, size, status, search, invitationExpired)

    def input(self, **changes):
        return agents.AgentInput(**details(**changes))

    async def emailed_code(self, email):
        """As if this code had just been emailed to the address."""
        address = agents.verification_address(email)
        await self.pool.execute(
            "INSERT INTO agent_verifications(email_lookup_hash,code_digest,expires_at,window_started_at,sends) "
            "VALUES($1,$2,now()+interval '5 minutes',now(),1) ON CONFLICT (email_lookup_hash) DO UPDATE "
            "SET code_digest=$2,expires_at=now()+interval '5 minutes',attempts=0",
            address, agents.verification_digest(address, "123456"))
        return "123456"

    async def register(self, **changes):
        data = details(**changes)
        payload = agents.AgentVerifiedRegistrationInput(
            **data, consent=True, password="a long agent password",
            code=await self.emailed_code(data["email"].strip().lower()))
        return await agents.register_agent(request=self.request, payload=payload,
                                           background_tasks=self.tasks)

    async def consent_records(self):
        return await self.pool.fetch(
            "SELECT source,consent_at,privacy_notice_version FROM agents ORDER BY created_at,id")

    async def test_registration_needs_consent(self):
        chosen = {"code": "123456", "password": "a long agent password"}
        for payload in (agents.AgentVerifiedRegistrationInput(**details(), **chosen),
                        agents.AgentVerifiedRegistrationInput(**details(), **chosen, consent=False)):
            with self.assertRaises(HTTPException) as refused:
                await agents.register_agent(request=self.request, payload=payload,
                                            background_tasks=self.tasks)
            self.assertEqual((refused.exception.status_code, refused.exception.detail),
                             (422, agents.MISSING_CONSENT))
        self.assertEqual(await self.consent_records(), [])
        self.assertEqual(self.tasks.tasks, [])

    async def test_consent_is_recorded_for_self_registration_only(self):
        before = await self.pool.fetchval("SELECT now() - interval '1 minute'")
        await self.register()
        added = await agents.create_agent(self.request, self.input(
            name="Ravi", email="ravi@example.com", mobile="+919876543211"))
        registered, by_admin = await self.consent_records()
        self.assertGreater(registered["consent_at"], before)
        self.assertEqual(registered["privacy_notice_version"], PRIVACY_NOTICE_VERSION)
        self.assertEqual((by_admin["consent_at"], by_admin["privacy_notice_version"]), (None, None))
        # Editing neither adds a consent record nor changes the applicant's.
        first = (await self.listing())["items"][0]
        await agents.update_agent(uuid.UUID(first["id"]), self.request, self.input(name="Asha R"))
        await agents.update_agent(uuid.UUID(added["id"]), self.request, self.input(
            name="Ravi K", email="ravi@example.com", mobile="+919876543211"))
        self.assertEqual(await self.consent_records(), [registered, by_admin])

    async def test_sources_duplicates_edit_status_search_and_pages(self):
        await self.register()
        second = await agents.create_agent(self.request, self.input(
            name="Ravi", email="ravi@example.com", mobile="+919876543211"))
        # Only the self-registration queues a notice; admin-added agents do not.
        self.assertEqual([task.func for task in self.tasks.tasks], [agents.notify_registration])
        everyone = await self.listing()
        first = everyone["items"][0]
        self.assertEqual((first["source"], first["status"], first["city"]), ("self", "Inactive", "Bengaluru"))
        self.assertEqual((second["source"], second["status"]), ("admin", "Active"))
        for change in ({"mobile": "+919876543299"}, {"email": "other@example.com"}):
            with self.assertRaises(HTTPException) as duplicate:
                await self.register(**change)
            self.assertEqual((duplicate.exception.status_code, duplicate.exception.detail),
                             (409, agents.DUPLICATE))
        self.assertEqual(len(self.tasks.tasks), 1)
        with self.assertRaises(HTTPException) as clash:
            await agents.update_agent(uuid.UUID(second["id"]), self.request, self.input())
        self.assertEqual(clash.exception.status_code, 409)
        edited = await agents.update_agent(uuid.UUID(first["id"]), self.request, self.input(name="Asha R"))
        self.assertEqual((edited["name"], edited["source"], edited["status"]), ("Asha R", "self", "Inactive"))
        await agents.set_agent_status(uuid.UUID(first["id"]), self.request,
                                      agents.AgentStatusInput(status="Active"))
        self.assertEqual((await self.listing(status="Active"))["total"], 2)
        self.assertEqual((await self.listing(search="RAVI@"))["items"][0]["id"], second["id"])
        self.assertEqual((await self.listing(search="%"))["total"], 0)
        paged = await self.listing(page=9, size=1)
        self.assertEqual((paged["page"], paged["totalPages"], len(paged["items"])), (2, 2, 1))
        with self.assertRaises(HTTPException) as missing:
            await agents.set_agent_status(uuid.uuid4(), self.request, agents.AgentStatusInput(status="Active"))
        self.assertEqual(missing.exception.status_code, 404)

    async def test_expired_invitation_filter_composes_with_status_search_and_paging(self):
        expired = await agents.create_agent(self.request, self.input(
            name="Asha Rao", email="asha@example.com", mobile="+919876543210"))
        current = await agents.create_agent(self.request, self.input(
            name="Ravi", email="ravi@example.com", mobile="+919876543211"))
        async with self.pool.acquire() as conn:
            await agents.create_invitation(conn, uuid.UUID(expired["id"]))
            row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1", uuid.UUID(expired["id"]))
            content = decrypt("agent_invitations", row)
            await update_record(conn, "agent_invitations", uuid.UUID(expired["id"]),
                                {**content, "expiresAt": stamp(now() - timedelta(seconds=1))})
            await agents.create_invitation(conn, uuid.UUID(current["id"]))

        found = await self.listing(invitationExpired=True)
        self.assertEqual((found["total"], found["items"][0]["id"],
                          found["items"][0]["invitationExpired"]), (1, expired["id"], True))
        combined = await self.listing(status="Active", search="ASHA", invitationExpired=True)
        self.assertEqual((combined["total"], combined["items"][0]["id"]), (1, expired["id"]))
        unmatched = await self.listing(status="Inactive", search="ASHA", invitationExpired=True)
        self.assertEqual(unmatched["total"], 0)
        fresh_only = await self.listing(invitationExpired=False)
        self.assertEqual((fresh_only["total"], fresh_only["items"][0]["id"],
                          fresh_only["items"][0]["invitationExpired"]), (1, current["id"], False))

    async def test_bulk_invitation_keeps_per_agent_success_and_failure(self):
        first = await agents.create_agent(self.request, self.input(
            name="Asha", email="asha@example.com", mobile="+919876543210"))
        second = await agents.create_agent(self.request, self.input(
            name="Ravi", email="ravi@example.com", mobile="+919876543211"))
        inactive = await agents.create_agent(self.request, self.input(
            name="Bea", email="bea@example.com", mobile="+919876543212"))
        current = await agents.create_agent(self.request, self.input(
            name="Dev", email="dev@example.com", mobile="+919876543213"))
        await agents.set_agent_status(
            uuid.UUID(inactive["id"]), self.request, agents.AgentStatusInput(status="Inactive"))

        async with self.pool.acquire() as conn:
            for agent_id in (first["id"], second["id"], inactive["id"], current["id"]):
                await agents.create_invitation(conn, uuid.UUID(agent_id))
                if agent_id != current["id"]:
                    row = await conn.fetchrow("SELECT * FROM agent_invitations WHERE id=$1", uuid.UUID(agent_id))
                    content = decrypt("agent_invitations", row)
                    await update_record(
                        conn, "agent_invitations", uuid.UUID(agent_id),
                        {**content, "expiresAt": stamp(now() - timedelta(seconds=1))})

        payload = agents.BulkAgentInvitationInput(ids=[
            uuid.UUID(first["id"]), uuid.UUID(second["id"]), uuid.UUID(inactive["id"]),
            uuid.UUID(current["id"]), uuid.uuid4(),
        ])
        with (patch.object(agents, "locked_session", AsyncMock(return_value=(
                  {"user_id": self.user, "id": uuid.uuid4()}, {}))),
              patch.object(agents, "audit", AsyncMock()),
              patch.object(agents, "load_delivery", AsyncMock(return_value=(None, None))),
              patch.object(agents, "load_display_settings", AsyncMock(return_value=agents.DisplaySettings())),
              patch.object(agents, "public_app_url", return_value="https://hablar.example"),
              patch.object(agents, "send_email", AsyncMock(side_effect=[None, OSError("private address")])) as send):
            result = await agents.resend_expired_invitations(self.request, payload)

        self.assertEqual([item["id"] for item in result["results"]],
                         [first["id"], second["id"], inactive["id"], current["id"], str(payload.ids[-1])])
        self.assertEqual([item["sent"] for item in result["results"]], [True, False, False, False, False])
        self.assertIn("mail server did not accept", result["results"][1]["message"])
        self.assertIn("Only Active agents", result["results"][2]["message"])
        self.assertIn("expired invitation", result["results"][3]["message"])
        self.assertIn("no longer exists", result["results"][4]["message"])
        self.assertEqual(send.await_count, 2, "only Active agents with an expired unused link are emailed")
        self.assertEqual((await agents.list_agents(self.request, invitationExpired=True))["total"], 0)

    async def test_created_and_updated_details(self):
        response = await self.register()
        self.assertEqual(list(response), ["message"])
        added = await agents.create_agent(self.request, self.input(
            name="Ravi", email="ravi@example.com", mobile="+919876543211"))
        self.assertEqual((added["createdBy"], added["updatedBy"], added["updatedAt"]), ("Meera", None, None))
        registered = (await self.listing(search="Asha"))["items"][0]
        self.assertEqual((registered["createdBy"], registered["updatedBy"], registered["updatedAt"]),
                         ("Self-registered", None, None))
        id = uuid.UUID(registered["id"])
        edited = await agents.update_agent(id, self.request, self.input(name="Asha R"))
        self.assertEqual((edited["createdBy"], edited["updatedBy"]), ("Self-registered", "Meera"))
        self.assertGreater(edited["updatedAt"], edited["createdAt"])
        async with self.pool.acquire() as conn:
            other = await add_admin(conn, "Kiran")
        with patch.object(agents, "locked_session", AsyncMock(return_value=({"user_id": other}, {}))):
            toggled = await agents.set_agent_status(id, self.request, agents.AgentStatusInput(status="Active"))
        self.assertEqual((toggled["createdBy"], toggled["updatedBy"]), ("Self-registered", "Kiran"))
        self.assertGreater(toggled["updatedAt"], edited["updatedAt"])

    async def test_older_records_without_details(self):
        await self.register()
        await agents.create_agent(self.request, self.input(
            name="Ravi", email="ravi@example.com", mobile="+919876543211"))
        await self.pool.execute("UPDATE agents SET created_by=NULL")
        registered, added = (await self.listing())["items"]
        self.assertEqual((registered["createdBy"], added["createdBy"]), ("Self-registered", "Admin"))
        self.assertEqual((added["updatedBy"], added["updatedAt"]), (None, None))
        # An earlier change kept only its time; who made it stays unknown.
        await self.pool.execute("UPDATE agents SET updated_at=created_at + interval '1 day'")
        changed = (await self.listing())["items"][0]
        self.assertEqual(changed["updatedBy"], None)
        self.assertGreater(changed["updatedAt"], changed["createdAt"])

    async def test_personal_fields_are_not_stored_in_plain_text(self):
        await self.register()
        async with self.pool.acquire() as conn:
            row = await conn.fetchrow("SELECT * FROM agents")
        self.assertNotIn("payload", row.keys())
        stored = b" ".join(bytes(value) for value in row.values() if isinstance(value, bytes)).lower()
        for secret in (b"asha", b"9876543210", b"560001", b"main road", b"1990-05-20"):
            self.assertNotIn(secret, stored)

    async def test_introduction(self):
        with self.assertRaises(HTTPException) as blank:
            await self.register(about="  \n ")
        self.assertEqual((blank.exception.status_code, blank.exception.detail), (422, agents.MISSING_ABOUT))
        self.assertEqual((await self.listing())["total"], 0)
        answer = "मैं सुनना चाहती हूँ।\nSecond line"
        await self.register(about=f"  {answer} ")
        item = (await self.listing())["items"][0]
        self.assertEqual(item["about"], answer)
        stored = await self.pool.fetchval("SELECT about FROM agents")
        self.assertNotIn(b"Second line", bytes(stored))
        edited = await agents.update_agent(uuid.UUID(item["id"]), self.request, self.input(about="Updated"))
        self.assertEqual(edited["about"], "Updated")
        # Older agents have no answer, and the superadmin can save them without one.
        await self.pool.execute("UPDATE agents SET about=NULL")
        self.assertEqual((await self.listing())["items"][0]["about"], "")
        saved = await agents.update_agent(uuid.UUID(item["id"]), self.request, self.input(about=""))
        self.assertEqual(saved["about"], "")
        added = await agents.create_agent(self.request, self.input(
            about="", email="ravi@example.com", mobile="+919876543211"))
        self.assertEqual(added["about"], "")

    async def test_pincode_unknown_and_unavailable(self):
        with patch.object(agents, "lookup_pincode", AsyncMock(return_value=None)):
            with self.assertRaises(HTTPException) as unknown:
                await self.register()
            self.assertEqual(unknown.exception.status_code, 422)
        with patch.object(agents, "lookup_pincode", AsyncMock(side_effect=pincodes.LookupUnavailable)):
            with self.assertRaises(HTTPException) as blank:
                await self.register()
            self.assertEqual(blank.exception.status_code, 422)
            await self.register(city="Typed City", state="Typed State")
        item = (await self.listing())["items"][0]
        self.assertEqual((item["city"], item["state"], item["country"]), ("Typed City", "Typed State", "India"))

    async def test_chosen_indian_state_and_typed_city_are_kept(self):
        await self.register(city="Typed Locality", state="Karnataka")
        item = (await self.listing())["items"][0]
        self.assertEqual((item["city"], item["state"], item["country"], item["pincode"]),
                         ("Typed Locality", "Karnataka", "India", "560001"))

    async def test_address_outside_india_and_editing(self):
        never = AsyncMock(side_effect=AssertionError("No pincode lookup outside India."))
        with patch.object(agents, "lookup_pincode", never):
            await self.register(country="United Kingdom", pincode="SW1A 1AA", state="England", city="Typed Village")
            item = (await self.listing(search="typed village"))["items"][0]
            self.assertEqual([item[field] for field in ("country", "state", "city", "pincode")],
                             ["United Kingdom", "England", "Typed Village", "SW1A 1AA"])
            self.assertEqual((await self.listing(search="UNITED KINGDOM"))["items"][0]["id"], item["id"])
            # A country with no states or cities, and no postal code.
            edited = await agents.update_agent(uuid.UUID(item["id"]), self.request, self.input(
                country="Vatican City State (Holy See)", pincode="", state="", city=""))
            self.assertEqual([edited[field] for field in ("country", "state", "city", "pincode")],
                             ["Vatican City State (Holy See)", "", "", ""])
            listed = (await self.listing())["items"][0]
            self.assertEqual((listed["city"], listed["pincode"]), ("", ""))
        # Moving an existing agent to India applies the pincode rules again.
        moved = await agents.update_agent(uuid.UUID(item["id"]), self.request, self.input())
        self.assertEqual((moved["country"], moved["state"], moved["city"]), ("India", "Karnataka", "Bengaluru"))

    async def test_unauthorized(self):
        with patch.object(agents, "locked_session", AsyncMock(return_value=(None, None))):
            self.assertEqual((await self.listing()).status_code, 401)
            self.assertEqual((await agents.create_agent(self.request, self.input())).status_code, 401)
        self.assertEqual((await self.listing())["total"], 0)
