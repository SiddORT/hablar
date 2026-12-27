"""Coin plans, signup coin validity and expiring batches in a disposable schema. No email is sent."""
import asyncio
import os
import unittest
import uuid
from datetime import datetime, timezone

import asyncpg

os.environ.setdefault("SESSION_SECRET", "test-only-session-secret-32-bytes-long")

import caller_auth
import listeners
import test_communication_settings as settings_tests
import test_listeners
from coin_wallet import expires_after, grant_coins, settle_expired, spend_coins, wallet_summary
from display_settings import DisplaySettings
from migrate import CONVERSIONS
import test_registration_sign_in

call = settings_tests.call
query = test_listeners.call_query
PLANS = "/api/auth/coin-plans"
VALIDITY = "/api/auth/settings/signup-validity"
PLAN = {"name": "Starter", "priceRupees": 99, "coins": 100, "bonusCoins": 0,
        "validityDays": 30, "displayOrder": 1}
PASSWORD = test_listeners.PASSWORD


@unittest.skipUnless(os.environ.get("COMMUNICATION_POSTGRES_TESTS") == "1",
                     "Set COMMUNICATION_POSTGRES_TESTS=1 for disposable database checks.")
class CoinPlanAndExpiryTests(unittest.IsolatedAsyncioTestCase):
    sign_in = settings_tests.CommunicationSettingsTests.sign_in
    asyncTearDown = settings_tests.CommunicationSettingsTests.asyncTearDown
    asyncSetUp = test_listeners.ListenerTests.asyncSetUp
    details = test_listeners.ListenerTests.details
    sent_code = test_listeners.ListenerTests.sent_code
    request_code = test_listeners.ListenerTests.request_code
    register_person = test_listeners.ListenerTests.register_person
    set_credit = test_listeners.ListenerTests.set_credit
    caller_request = test_registration_sign_in.RegistrationSignInTests.caller

    async def set_validity(self, value, unit="days"):
        status, body = await call("PUT", VALIDITY, {"value": value, "unit": unit})
        self.assertEqual(status, 200, body)
        return body

    async def caller(self, number=0):
        await self.register_person(number)
        return await self.pool.fetchval("SELECT id FROM listeners WHERE email_lookup_hash=$1",
                                        listeners.email_hash(f"caller{number}@example.com"))

    async def grant(self, listener_id, coins, days):
        """A later credit with its own validity, as a purchase will make."""
        async with self.pool.acquire() as conn, conn.transaction():
            # Purchases will add their own kind; reuse an allowed one with its one-per-caller index dropped.
            await conn.execute("DROP INDEX IF EXISTS caller_wallet_credits_one_signup_unique")
            await grant_coins(conn, listener_id, "signup", coins, days)

    async def expire(self, listener_id, coins):
        """Move one batch's expiry into the past, around the trigger that forbids it."""
        async with self.pool.acquire() as conn, conn.transaction():
            await conn.execute("ALTER TABLE caller_coin_batches DISABLE TRIGGER caller_coin_batches_fixed")
            await conn.execute(
                "UPDATE caller_coin_batches SET expires_at=clock_timestamp() "
                "WHERE listener_id=$1 AND remaining=$2", listener_id, coins)
            await conn.execute("ALTER TABLE caller_coin_batches ENABLE TRIGGER caller_coin_batches_fixed")

    async def balance(self, listener_id):
        return await self.pool.fetchval("SELECT balance FROM caller_wallets WHERE listener_id=$1", listener_id)

    async def expiries(self):
        return [row["coins"] for row in await self.pool.fetch(
            "SELECT coins FROM caller_wallet_credits WHERE kind='expiry' ORDER BY id")]

    async def test_only_the_superadmin_can_use_plans_and_validity(self):
        status, plan = await call("POST", PLANS, PLAN)
        self.assertEqual(status, 201, plan)
        one = f"{PLANS}/{plan['id']}"
        requests = (("GET", PLANS, None), ("POST", PLANS, PLAN), ("PUT", one, PLAN),
                    ("PATCH", f"{one}/status", {"status": "Inactive"}), ("GET", VALIDITY, None),
                    ("PUT", VALIDITY, {"value": 5, "unit": "days"}))
        for method, path, body in requests:
            for token in (None, "wrong"):
                self.assertEqual((await call(method, path, body, token=token))[0], 401, (method, path))
            if method != "GET":
                self.assertEqual((await call(method, path, body, intent=False))[0], 403, (method, path))
                self.assertEqual((await call(method, path, body, origin="https://evil.invalid"))[0], 403)
        history = f"planId={plan['id']}"
        status, page = await query("GET", f"{PLANS}/history", history)
        self.assertEqual((status, page["total"]), (200, 1))
        self.assertIsNone(await self.pool.fetchval("SELECT days FROM signup_coin_validity WHERE id=1"))

    async def test_plan_validation_history_and_no_deletion(self):
        for change in ({"name": "  "}, {"name": "x" * 101}, {"priceRupees": 0}, {"priceRupees": 9.5},
                       {"coins": 0}, {"coins": "10"}, {"bonusCoins": -1}, {"validityDays": 0},
                       {"validityDays": 3651}, {"displayOrder": -1}, {"status": "Active"}):
            status, body = await call("POST", PLANS, {**PLAN, **change})
            self.assertEqual(status, 422, change)
            self.assertIn("Check the plan", body["detail"])
        status, plan = await call("POST", PLANS, {**PLAN, "name": " Starter "})
        self.assertEqual((status, plan["name"], plan["status"], plan["createdBy"]),
                         (201, "Starter", "Active", "Meera"))
        self.assertEqual((await call("POST", PLANS, {**PLAN, "name": "STARTER"}))[0], 409)
        one = f"{PLANS}/{plan['id']}"
        # Saving the same values is not a change.
        self.assertIsNone((await call("PUT", one, PLAN))[1]["updatedAt"])
        status, saved = await call("PUT", one, {**PLAN, "priceRupees": 149, "bonusCoins": 10})
        self.assertEqual((status, saved["priceRupees"], saved["updatedBy"]), (200, 149, "Meera"))
        for wanted in ("Inactive", "Inactive", "Active"):
            self.assertEqual((await call("PATCH", f"{one}/status", {"status": wanted}))[1]["status"], wanted)
        _, history = await query("GET", f"{PLANS}/history", f"planId={plan['id']}")
        self.assertEqual([item["action"] for item in history["items"]],
                         ["activated", "deactivated", "updated", "created"])
        self.assertEqual(history["items"][2]["changes"],
                         [{"field": "priceRupees", "from": "99", "to": "149"},
                          {"field": "bonusCoins", "from": "0", "to": "10"}])
        self.assertEqual((await call("PUT", f"{PLANS}/{uuid.uuid4()}", PLAN))[0], 404)
        self.assertEqual((await call("DELETE", one))[0], 405)
        for statement in ("DELETE FROM coin_plans", "DELETE FROM coin_plan_history",
                          "UPDATE coin_plan_history SET action='created'"):
            with self.assertRaises(asyncpg.RaiseError):
                await self.pool.execute(statement)

    async def test_signup_validity_applies_only_to_new_coins(self):
        await self.set_credit(10)
        first = await self.caller(0)
        refused = [{"value": value, "unit": "days"} for value in (0, -1, 3651, 1.5, 5.0, "7", "", True)]
        refused += [{"value": value, "unit": "months"} for value in (0, 121, 1.5)]
        refused += [{}, {"value": 5}, {"unit": "days"}, {"value": 5, "unit": "years"}, {"days": 5}]
        for body in refused:
            status, error = await call("PUT", VALIDITY, body)
            self.assertEqual(status, 422, body)
            self.assertIn("whole number of days", error["detail"])
        self.assertTrue((await self.set_validity(30))["changed"])
        self.assertFalse((await self.set_validity(30))["changed"])
        second = await self.caller(1)
        await self.set_validity(60)
        lasts = "SELECT expires_at - (SELECT created_at FROM caller_wallet_credits c WHERE c.id=credit_id) " \
                "FROM caller_coin_batches WHERE listener_id=$1"
        self.assertIsNone(await self.pool.fetchval(lasts, first))
        self.assertAlmostEqual((await self.pool.fetchval(lasts, second)).total_seconds(), 30 * 86400, delta=5)
        _, page = await call("GET", VALIDITY)
        self.assertEqual((page["value"], page["unit"],
                          [(i["previousValue"], i["newValue"]) for i in page["items"]]),
                         (60, "days", [(30, 60), (None, 30)]))
        with self.assertRaises(asyncpg.RaiseError):
            await self.pool.execute("UPDATE caller_coin_batches SET expires_at=now()")

    async def test_months_no_expiry_and_history_of_units(self):
        await self.set_credit(10)
        # Nothing saved yet, so saving "no expiry" is not a change.
        self.assertEqual(await self.set_validity(None, "months"), {"value": None, "unit": None, "changed": False})
        self.assertTrue((await self.set_validity(2))["changed"])
        # The same number in another unit is a change.
        self.assertEqual(await self.set_validity(2, "months"), {"value": 2, "unit": "months", "changed": True})
        self.assertFalse((await self.set_validity(2, "months"))["changed"])
        first = await self.caller(0)
        await self.set_validity(None)
        self.assertFalse((await self.set_validity(None, "months"))["changed"])
        second = await self.caller(1)
        await self.set_validity(120, "months")
        calendar = ("SELECT abs(extract(epoch FROM b.expires_at - "
                    "(((c.created_at AT TIME ZONE 'Asia/Kolkata') + interval '2 months') "
                    "AT TIME ZONE 'Asia/Kolkata'))) < 5 FROM caller_coin_batches b "
                    "JOIN caller_wallet_credits c ON c.id=b.credit_id WHERE b.listener_id=$1")
        # Neither removing nor changing the setting moved coins already granted.
        self.assertTrue(await self.pool.fetchval(calendar, first))
        self.assertIsNone(await self.pool.fetchval(
            "SELECT expires_at FROM caller_coin_batches WHERE listener_id=$1", second))
        _, page = await call("GET", VALIDITY)
        self.assertEqual((page["value"], page["unit"]), (120, "months"))
        self.assertEqual([(i["previousValue"], i["previousUnit"], i["newValue"], i["newUnit"], i["changedBy"])
                          for i in page["items"]],
                         [(None, None, 120, "months", "Meera"), (2, "months", None, None, "Meera"),
                          (2, "days", 2, "months", "Meera"), (None, None, 2, "days", "Meera")])
        self.assertTrue(all(item["changedAt"] for item in page["items"]))
        for statement in ("UPDATE signup_coin_validity_history SET new_unit='days'",
                          "DELETE FROM signup_coin_validity_history"):
            with self.assertRaises(asyncpg.RaiseError):
                await self.pool.execute(statement)

    async def test_calendar_months_and_month_ends(self):
        def at(*parts):
            return datetime(*parts, tzinfo=timezone.utc)

        cases = (  # The system timezone is Asia/Kolkata (UTC+5:30) unless changed.
            (at(2027, 1, 15, 6), 1, "months", at(2027, 2, 15, 6)),
            (at(2027, 1, 31, 6), 1, "months", at(2027, 2, 28, 6)),
            (at(2028, 1, 31, 6), 1, "months", at(2028, 2, 29, 6)),
            (at(2027, 8, 31, 6), 1, "months", at(2027, 9, 30, 6)),
            (at(2027, 2, 28, 6), 1, "months", at(2027, 3, 28, 6)),
            (at(2027, 11, 30, 6), 3, "months", at(2028, 2, 29, 6)),
            (at(2028, 2, 29, 6), 12, "months", at(2029, 2, 28, 6)),
            # 01:30 on 1 March in India is still 28 February in UTC.
            (at(2027, 2, 28, 20), 1, "months", at(2027, 3, 31, 20)),
            (at(2027, 1, 31, 6), 30, "days", at(2027, 3, 2, 6)),
        )
        async with self.pool.acquire() as conn:
            for start, value, unit, expected in cases:
                self.assertEqual(await expires_after(conn, start, value, unit), expected, (start, value, unit))

    async def test_validity_saved_in_days_is_kept(self):
        migration = "0026_signup_coin_validity_unit.sql"
        schema = self.schema + "_unit"
        await self.admin.execute(f'CREATE SCHEMA "{schema}"')
        try:
            async with self.pool.acquire() as conn:
                await conn.execute(f'SET search_path TO "{schema}"')
                for path in sorted(settings_tests.MIGRATIONS.glob("*.sql")):
                    if path.name == migration:
                        break
                    await conn.execute(path.read_text())
                    if path.name in CONVERSIONS:
                        await CONVERSIONS[path.name](conn)
                user = await conn.fetchval("SELECT id FROM users LIMIT 1") or uuid.uuid4()
                # Only the history's author reference needs a user; skip building an encrypted one.
                await conn.execute("ALTER TABLE signup_coin_validity_history "
                                   "DROP CONSTRAINT signup_coin_validity_history_changed_by_fkey")
                await conn.execute("INSERT INTO signup_coin_validity(id,days) VALUES(1,45)")
                await conn.execute("INSERT INTO signup_coin_validity_history(new_value,changed_by) "
                                   "VALUES(45,$1)", user)
                await conn.execute((settings_tests.MIGRATIONS / migration).read_text())
                self.assertEqual(tuple(await conn.fetchrow("SELECT days,unit FROM signup_coin_validity")),
                                 (45, "days"))
                self.assertEqual(tuple(await conn.fetchrow(
                    "SELECT new_value,new_unit FROM signup_coin_validity_history")), (45, "days"))
                for values in ("(45,'days',45,'days')", "(NULL,'days',NULL,'months')",
                               "(NULL,'days',121,'months')", "(NULL,'days',3651,'days')"):
                    with self.assertRaises(asyncpg.CheckViolationError, msg=values):
                        await conn.execute(
                            "INSERT INTO signup_coin_validity_history"
                            "(previous_value,previous_unit,new_value,new_unit,changed_by) "
                            f"SELECT a::int,b,c::int,d,'{user}'::uuid FROM (VALUES {values}) v(a,b,c,d)")
        finally:
            await self.admin.execute(f'DROP SCHEMA "{schema}" CASCADE')

    async def test_batches_keep_their_own_expiry_and_are_spent_soonest_first(self):
        await self.set_credit(10)
        listener_id = await self.caller()
        await self.grant(listener_id, 20, 90)
        await self.grant(listener_id, 30, 3)
        async with self.pool.acquire() as conn, conn.transaction():
            summary = await wallet_summary(conn, listener_id, DisplaySettings())
        self.assertEqual(summary["coins"], 60)
        self.assertEqual([(b["coins"], b["expiresAt"] is None, b["expiringSoon"]) for b in summary["batches"]],
                         [(30, False, True), (20, False, False), (10, True, False)])
        async with self.pool.acquire() as conn, conn.transaction():
            with self.assertRaises(ValueError):
                await spend_coins(conn, listener_id, 61)
            self.assertEqual([amount for _, amount in await spend_coins(conn, listener_id, 45)], [30, 15])
        self.assertEqual(await self.balance(listener_id), 15)
        # Only what was left of a batch can expire, and spent batches record nothing.
        await self.expire(listener_id, 5)
        async with self.pool.acquire() as conn, conn.transaction():
            self.assertEqual([amount for _, amount in await spend_coins(conn, listener_id, 4)], [4])
        self.assertEqual((await self.expiries(), await self.balance(listener_id)), ([5], 6))

    async def test_expiry_is_excluded_everywhere_and_recorded_once(self):
        await self.set_validity(5)
        await self.set_credit(25)
        listener_id = await self.caller()
        login = {"email": "caller0@example.com", "password": PASSWORD}
        status, body, cookie = await self.caller_request("POST", "/api/caller/login", login)
        self.assertEqual((status, body["coins"], body["batches"][0]["expiringSoon"], body["expired"]),
                         (200, 25, True, []))
        token = cookie.split(";")[0].split("=", 1)[1].strip('"')
        await self.expire(listener_id, 25)
        _, body, _ = await self.caller_request("GET", "/api/caller/session", token=token)
        self.assertEqual((body["coins"], body["batches"], [e["coins"] for e in body["expired"]]), (0, [], [25]))
        for _ in range(2):
            _, page = await call("GET", "/api/auth/listeners")
            self.assertEqual(page["items"][0]["walletBalance"], 0)
            _, history = await call("GET", f"/api/auth/listeners/{listener_id}/wallet-credits")
            self.assertEqual([(i["kind"], i["coins"]) for i in history["items"]],
                             [("signup", 25), ("expiry", 25)])
            self.assertIsNotNone(history["items"][0]["expiresAt"])

    async def test_simultaneous_processing_records_each_expiry_once(self):
        await self.set_validity(5)
        await self.set_credit(7)
        ids = [await self.caller(0), await self.caller(1)]

        async def settle(listener_id):
            async with self.pool.acquire() as conn, conn.transaction():
                await settle_expired(conn, listener_id)

        for listener_id in ids:
            await self.expire(listener_id, 7)
        await asyncio.gather(*(settle(target) for target in [None, ids[0], ids[1], None] * 5))
        await settle(None)
        self.assertEqual(await self.expiries(), [7, 7])
        self.assertEqual([await self.balance(listener_id) for listener_id in ids], [0, 0])

    async def test_existing_wallets_keep_their_coins_without_expiry(self):
        migration = "0025_coin_plans_and_expiry.sql"
        schema = self.schema + "_upgrade"
        await self.admin.execute(f'CREATE SCHEMA "{schema}"')
        try:
            async with self.pool.acquire() as conn:
                await conn.execute(f'SET search_path TO "{schema}"')
                for path in sorted(settings_tests.MIGRATIONS.glob("*.sql")):
                    if path.name == migration:
                        break
                    await conn.execute(path.read_text())
                    if path.name in CONVERSIONS:
                        await CONVERSIONS[path.name](conn)
                listener_id = await conn.fetchval(
                    "INSERT INTO listeners(key_version,email_lookup_hash,consent_at,privacy_notice_version) "
                    "VALUES(1,'earlier',now(),'v1') RETURNING id")
                await conn.execute("INSERT INTO caller_wallets(listener_id,balance) VALUES($1,40)", listener_id)
                await conn.execute("INSERT INTO caller_wallet_credits(listener_id,kind,coins) "
                                   "VALUES($1,'signup',40)", listener_id)
                await conn.execute((settings_tests.MIGRATIONS / migration).read_text())
                async with conn.transaction():
                    await conn.execute("INSERT INTO signup_coin_validity(id,days) VALUES(1,1)")
                    summary = await wallet_summary(conn, listener_id, DisplaySettings())
                self.assertEqual((summary["coins"], summary["batches"], summary["expired"]),
                                 (40, [{"coins": 40, "expiresAt": None, "expiresOn": None,
                                        "expiringSoon": False}], []))
        finally:
            await self.admin.execute(f'DROP SCHEMA "{schema}" CASCADE')


if __name__ == "__main__":
    unittest.main()
