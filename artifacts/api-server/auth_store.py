"""Encrypted session history and idempotent provisioning/reconciliation."""
import asyncio
import logging
import os
import uuid
from datetime import datetime, timedelta, timezone

from auth_crypto import VERSION, decrypt, encrypt, lookup, password_hash

logger = logging.getLogger("hablar.auth")


def now():
    return datetime.now(timezone.utc)


def stamp(value):
    return value.isoformat()


def instant(value):
    return datetime.fromisoformat(value)


def duration(name, default):
    value = int(os.environ.get(name, str(default)))
    if value < 1 or value > 604800:
        raise RuntimeError(f"{name} must be between 1 and 604800 seconds")
    return timedelta(seconds=value)


async def provision(pool):
    """Concurrent bootstraps never replace an existing verifier."""
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT pg_advisory_xact_lock(726184204)")
        role = await conn.fetchrow("SELECT * FROM roles WHERE lookup_hash=$1",
                                   lookup("role", "superadmin"))
        if role is None:
            rid = uuid.uuid4()
            await conn.execute(
                "INSERT INTO roles VALUES ($1,$2,$3,$4)", rid,
                lookup("role", "superadmin"),
                encrypt("roles", rid, {"label": "superadmin", "created_at": stamp(now())}), VERSION)
        else:
            rid = role["id"]
        existing = await conn.fetchval("SELECT id FROM users WHERE email_lookup_hash=$1",
                                       lookup("email", "admin@hablar.co.in"))
        if existing:
            return
        password = os.environ.get("ADMIN_BOOTSTRAP_PASSWORD", "")
        if not password:
            logger.warning("Admin account not provisioned: ADMIN_BOOTSTRAP_PASSWORD is missing.")
            return
        if not 12 <= len(password) <= 1024:
            logger.warning("Admin account not provisioned: ADMIN_BOOTSTRAP_PASSWORD must contain 12–1024 characters.")
            return
        verifier = await asyncio.to_thread(password_hash, password)
        uid = uuid.uuid4()
        await conn.execute(
            "INSERT INTO users VALUES ($1,$2,$3,$4,$5)", uid, rid,
            lookup("email", "admin@hablar.co.in"),
            encrypt("users", uid, {"email": "admin@hablar.co.in", "verifier": verifier,
                                  "enabled": True, "created_at": stamp(now())}), VERSION)


async def save_session(conn, row, data, token_hash):
    await conn.execute(
        "UPDATE auth_sessions SET payload=$2,token_hash=$3,key_version=$4 WHERE id=$1",
        row["id"], encrypt("auth_sessions", row["id"], data), token_hash, VERSION)


async def audit(conn, event_id, user_id, session_id, data):
    await conn.execute(
        "INSERT INTO auth_audit VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING",
        event_id, user_id, session_id, encrypt("auth_audit", event_id, data), VERSION)


def expired(data, at):
    if data["stop_time"] is not None:
        return None
    idle, absolute = instant(data["idle_deadline"]), instant(data["absolute_deadline"])
    deadline = min(idle, absolute)
    if at < deadline:
        return None
    return deadline, "absolute_expiry" if absolute <= idle else "idle_timeout"


def stop(data, at, reason, processed_at):
    data.update(stop_time=stamp(at), stop_reason=reason, processed_at=stamp(processed_at))


async def flush_logout(conn, row, data):
    event = data.get("pending_logout")
    if not event:
        return
    await audit(conn, uuid.UUID(data["logout_event_id"]), row["user_id"], row["id"], event)
    data.pop("pending_logout")
    await save_session(conn, row, data, None)


async def reconcile(pool):
    """Scan in bounded batches: deadlines stay encrypted, so cannot be SQL predicates."""
    after = uuid.UUID(int=0)
    while True:
        async with pool.acquire() as conn:
            ids = await conn.fetch(
                "SELECT id FROM auth_sessions WHERE id>$1 ORDER BY id LIMIT 100", after)
        if not ids:
            return
        for entry in ids:
            async with pool.acquire() as conn, conn.transaction():
                row = await conn.fetchrow("SELECT * FROM auth_sessions WHERE id=$1 FOR UPDATE",
                                          entry["id"])
                data = decrypt("auth_sessions", row)
                at = now()
                end = expired(data, at)
                if end:
                    stop(data, *end, at)
                    await save_session(conn, row, data, None)
                elif row["token_hash"] is None and data["stop_time"] is None:
                    # Operational revocation must use revoke_session to retain its exact time.
                    stop(data, at, "revocation", at)
                    await save_session(conn, row, data, None)
                await flush_logout(conn, row, data)
        after = ids[-1]["id"]


async def revoke_session(pool, session_id):
    """Operator-side primitive, not a public management endpoint."""
    async with pool.acquire() as conn, conn.transaction():
        row = await conn.fetchrow("SELECT * FROM auth_sessions WHERE id=$1 FOR UPDATE", session_id)
        if not row:
            return
        data = decrypt("auth_sessions", row)
        at = now()
        end = expired(data, at)
        if end:
            stop(data, *end, at)
        elif data["stop_time"] is None:
            stop(data, at, "revocation", at)
        await save_session(conn, row, data, None)


async def reconciliation_loop(pool):
    while True:
        try:
            await reconcile(pool)
        except asyncio.CancelledError:
            raise
        except Exception:
            # Never log ciphertext, client data, cookies, or exception strings.
            logger.error("Authentication session reconciliation failed; will retry.")
        await asyncio.sleep(30)
