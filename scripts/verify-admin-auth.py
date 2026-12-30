"""Opt-in focused auth check with an isolated, disposable database schema.

Not a release/regression suite. Never prints passwords, cookies, or ciphertext.
Requires the development DATABASE_URL and existing SESSION_SECRET.
"""
import asyncio
import json
import os
from pathlib import Path
import secrets
import sys
import uuid
from datetime import timedelta
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "artifacts/api-server"))
import asyncpg
from fastapi_app import app, _database_connection_args
from auth_crypto import decrypt, lookup
import admin_auth
from auth_store import (provision, reconcile, reset_admin_password, revoke_session,
                        now, stamp, update_record)
from migrate import CONVERSIONS
from admin_auth import COOKIE


async def request(method, path, body=None, token=None, intent=True, origin="https://auth.invalid"):
    raw = json.dumps(body).encode() if body is not None else b""
    headers = [(b"host", b"auth.invalid"), (b"origin", origin.encode()),
               (b"content-type", b"application/json"), (b"user-agent", b"focused-auth-check"),
               (b"content-length", str(len(raw)).encode())]
    if intent:
        headers.append((b"x-hablar-intent", b"admin"))
    if token:
        headers.append((b"cookie", f"{COOKIE}={token}".encode()))
    scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
             "http_version": "1.1", "method": method, "scheme": "https", "path": path,
             "raw_path": path.encode(), "query_string": b"", "root_path": "",
             "headers": headers, "client": ("192.0.2.17", 5555), "server": ("auth.invalid", 443)}
    messages = []
    sent = False
    complete = asyncio.Event()

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": raw, "more_body": False}
        await complete.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)
        if message["type"] == "http.response.body" and not message.get("more_body"):
            complete.set()
    try:
        await app(scope, receive, send)
    except Exception:
        # ServerErrorMiddleware can re-raise a deliberate injected DB failure
        # after sending a 500 response. Never print exception contents.
        if not any(m.get("status") == 500 for m in messages):
            raise RuntimeError("Focused ASGI request failed") from None
    start = next(m for m in messages if m["type"] == "http.response.start")
    content = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    cookies = [v.decode() for k, v in start["headers"] if k == b"set-cookie"]
    try:
        parsed = json.loads(content) if content else None
    except ValueError:
        parsed = None
    return start["status"], parsed, cookies


async def run():
    schema = "auth_check_" + uuid.uuid4().hex
    args = _database_connection_args(os.environ["DATABASE_URL"])
    admin = await asyncpg.connect(**args)
    saved = {key: os.environ.get(key) for key in
             ["ADMIN_BOOTSTRAP_PASSWORD", "AUTH_IDLE_SECONDS", "AUTH_ABSOLUTE_SECONDS", "AUTH_COOKIE_SECURE"]}
    pool = None
    try:
        await admin.execute(f'CREATE SCHEMA "{schema}"')
        args["server_settings"] = {**args["server_settings"], "search_path": f"{schema},public"}
        pool = await asyncpg.create_pool(**args, min_size=1, max_size=3)
        app.state.db_pool = pool
        async with pool.acquire() as conn:
            for path in sorted((ROOT / "lib/db/drizzle").glob("*.sql")):
                await conn.execute(path.read_text())
                if path.name in CONVERSIONS:
                    await CONVERSIONS[path.name](conn)
        os.environ.pop("ADMIN_BOOTSTRAP_PASSWORD", None)
        await provision(pool)
        assert await pool.fetchval("SELECT count(*) FROM users") == 0
        password = secrets.token_urlsafe(24)
        os.environ["ADMIN_BOOTSTRAP_PASSWORD"] = password
        os.environ["AUTH_COOKIE_SECURE"] = "true"
        os.environ["AUTH_IDLE_SECONDS"] = "1800"
        os.environ["AUTH_ABSOLUTE_SECONDS"] = "28800"
        await asyncio.gather(provision(pool), provision(pool))
        original = await pool.fetchval("SELECT password_digest FROM users")
        os.environ["ADMIN_BOOTSTRAP_PASSWORD"] = secrets.token_urlsafe(24)
        await provision(pool)
        assert original == await pool.fetchval("SELECT password_digest FROM users")
        print("PASS: missing-secret fail-closed and concurrent idempotent provisioning")
        creds = {"email": "admin@hablar.co.in", "password": password}
        assert (await request("POST", "/api/auth/login", creds, intent=False))[0] == 403
        assert (await request("POST", "/api/auth/login", creds, origin="https://evil.invalid"))[0] == 403
        assert (await request("POST", "/api/auth/login", {"email": "nobody@fixture.invalid", "password": "invalid"}))[0] == 401
        assert (await request("POST", "/api/auth/login", {"email": "a" * 5000, "password": "invalid"}))[0] == 413

        async def sign_in():
            status, data, cookies = await request("POST", "/api/auth/login", creds)
            assert status == 200 and data["role"] == "superadmin"
            cookie = cookies[0]
            assert all(value in cookie for value in ["HttpOnly", "Secure", "SameSite=strict", "Path=/api/auth"])
            return cookie.split(";", 1)[0].split("=", 1)[1]

        token = await sign_in()
        async def session_row(value):
            return await pool.fetchrow("SELECT * FROM auth_sessions WHERE token_hash=$1", lookup("session", value))
        row = await session_row(token)
        before = decrypt("auth_sessions", row)
        assert (await request("GET", "/api/auth/session", token=token))[0] == 200
        after = decrypt("auth_sessions", await session_row(token))
        assert before == after
        assert (await request("POST", "/api/auth/activity", token=token))[0] == 200
        active = decrypt("auth_sessions", await session_row(token))
        assert active["absolute_deadline"] == before["absolute_deadline"]
        assert active["last_activity"] >= before["last_activity"]
        rotated = await sign_in_with_previous(creds, token)
        assert (await request("GET", "/api/auth/session", token=token))[0] == 401
        assert decrypt("auth_sessions", await pool.fetchrow("SELECT * FROM auth_sessions WHERE id=$1", row["id"]))["stop_reason"] == "revocation"
        token = rotated
        print("PASS: same-origin/CSRF, bounded input, login, refresh, deliberate activity and rotation")

        old_password = creds["password"]
        reset_password = secrets.token_urlsafe(24)
        original_check = admin_auth.check_password
        revoked_counts = []

        async def verified_before_reset(attempted, verifier):
            valid = await original_check(attempted, verifier)
            revoked_counts.append(await reset_admin_password(pool, reset_password))
            return valid

        # Simulate an old password verification finishing just as the operator
        # resets credentials. The login transaction must reject the stale verifier.
        with patch.object(admin_auth, "check_password", side_effect=verified_before_reset):
            stale_status, _, _ = await request("POST", "/api/auth/login", creds)
        assert stale_status == 401 and revoked_counts[0] >= 1
        assert (await request("GET", "/api/auth/session", token=token))[0] == 401
        assert (await request("POST", "/api/auth/login",
                              {"email": creds["email"], "password": old_password}))[0] == 401
        await provision(pool)
        creds["password"] = reset_password
        token = await sign_in()
        assert (await request("GET", "/api/auth/session", token=token))[0] == 200
        print("PASS: operator reset, session revocation, stale-login rejection and bootstrap idempotence")

        for reason in ["idle_timeout", "absolute_expiry"]:
            row = await session_row(token)
            data = decrypt("auth_sessions", row)
            deadline = now() - timedelta(seconds=10)
            data["idle_deadline"] = stamp(deadline if reason == "idle_timeout" else now() + timedelta(seconds=30))
            data["absolute_deadline"] = stamp(deadline if reason == "absolute_expiry" else now() + timedelta(seconds=60))
            await update_record(pool, "auth_sessions", row["id"], data)
            audit_count = await pool.fetchval("SELECT count(*) FROM auth_audit")
            if reason == "idle_timeout":
                assert (await request("GET", "/api/auth/session", token=token))[0] == 401
            else:
                # No browser request: emulate restart cleanup, then repeat.
                await reconcile(pool)
            await reconcile(pool)
            result = decrypt("auth_sessions", await pool.fetchrow("SELECT * FROM auth_sessions WHERE id=$1", row["id"]))
            assert result["stop_time"] == stamp(deadline) and result["stop_reason"] == reason
            assert result["processed_at"] > result["stop_time"]
            assert result["logout_event_id"] is None
            assert await pool.fetchval("SELECT count(*) FROM auth_audit") == audit_count
            assert (await request("GET", "/api/auth/session", token=token))[0] == 401
            token = await sign_in()
        print("PASS: idle/absolute rejection, effective expiry history and idempotent restart reconciliation")
        row = await session_row(token)
        await revoke_session(pool, row["id"])
        assert (await request("GET", "/api/auth/session", token=token))[0] == 401
        token = await sign_in()
        row = await session_row(token)
        assert (await request("POST", "/api/auth/logout", token=token))[0] == 204
        assert (await request("GET", "/api/auth/session", token=token))[0] == 401
        result = decrypt("auth_sessions", await pool.fetchrow("SELECT * FROM auth_sessions WHERE id=$1", row["id"]))
        assert result["stop_reason"] == "logout" and result["logout_event_id"]
        events = await pool.fetch("SELECT * FROM auth_audit WHERE session_id=$1", row["id"])
        assert {decrypt("auth_audit", event)["event"] for event in events} == {"login", "logout"}
        for event in events:
            value = decrypt("auth_audit", event)
            assert value["ip"] == "192.0.2.17" and value["user_agent"] == "focused-auth-check"
            assert value["timestamp"].endswith("+00:00")
        print("PASS: server-side revocation, durable explicit logout and encrypted audit associations")

        token = await sign_in()
        async with pool.acquire() as conn:
            await conn.execute("""
                CREATE FUNCTION reject_fixture_audit() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'injected audit failure'; END; $$;
                CREATE TRIGGER reject_fixture BEFORE INSERT ON auth_audit
                FOR EACH ROW EXECUTE FUNCTION reject_fixture_audit();
            """)
        count = await pool.fetchval("SELECT count(*) FROM auth_sessions")
        assert (await request("POST", "/api/auth/login", creds))[0] == 500
        assert count == await pool.fetchval("SELECT count(*) FROM auth_sessions")
        row = await session_row(token)
        assert (await request("POST", "/api/auth/logout", token=token))[0] == 503
        assert (await request("GET", "/api/auth/session", token=token))[0] == 401
        await pool.execute("DROP TRIGGER reject_fixture ON auth_audit")
        await reconcile(pool)
        await reconcile(pool)
        ended = decrypt("auth_sessions", await pool.fetchrow("SELECT * FROM auth_sessions WHERE id=$1", row["id"]))
        assert "pending_logout" not in ended
        assert await pool.fetchval("SELECT count(*) FROM auth_audit WHERE id=$1", uuid.UUID(ended["logout_event_id"])) == 1
        print("PASS: atomic login audit failure; logout audit recovery never restores revoked tokens")

        for _ in range(10):
            await request("POST", "/api/auth/login", {"email": "throttle@fixture.invalid", "password": "invalid"})
        assert (await request("POST", "/api/auth/login", {"email": "throttle@fixture.invalid", "password": "invalid"}))[0] == 429
        for table in ["roles", "users", "auth_sessions", "auth_audit", "auth_throttle_attempts"]:
            for record in await pool.fetch(f"SELECT * FROM {table}"):
                assert "payload" not in record.keys()
                ciphertext = b" ".join(v for v in record.values() if isinstance(v, bytes))
                assert b"superadmin" not in ciphertext and b"admin@hablar" not in ciphertext
                assert b"focused-auth-check" not in ciphertext and password.encode() not in ciphertext
        audit_row = await pool.fetchrow("SELECT * FROM auth_audit LIMIT 1")
        try:
            await pool.execute("DELETE FROM auth_audit WHERE id=$1", audit_row["id"])
        except asyncpg.RaiseError:
            pass
        else:
            raise AssertionError("Audit append-only trigger did not reject delete")
        print("PASS: throttling, encrypted stored content and append-only audit")
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        if pool:
            await pool.close()
        await admin.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        await admin.close()
        print("Disposable authentication schema removed.")


async def sign_in_with_previous(creds, token):
    status, _, cookies = await request("POST", "/api/auth/login", creds, token)
    assert status == 200
    return cookies[0].split(";", 1)[0].split("=", 1)[1]


asyncio.run(run())
