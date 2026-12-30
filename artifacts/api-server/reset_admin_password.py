"""Interactive, operator-only reset for the fixed HABLAR superadmin account."""
import asyncio
from getpass import getpass
import os
import sys

import asyncpg

from auth_store import ADMIN_EMAIL, reset_admin_password
from fastapi_app import _database_connection_args


def prompted_password():
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise RuntimeError("Run this command from an interactive terminal.")
    confirmation = input(
        f"This replaces the password for {ADMIN_EMAIL} and revokes its sessions.\n"
        f"Type {ADMIN_EMAIL} to continue: "
    )
    if confirmation != ADMIN_EMAIL:
        raise RuntimeError("Confirmation did not match; no changes were made.")
    password = getpass("New password (8–1024 characters): ")
    repeated = getpass("Repeat new password: ")
    if password != repeated:
        raise RuntimeError("The passwords did not match; no changes were made.")
    if not 8 <= len(password) <= 1024:
        raise RuntimeError("The new password must contain 8–1024 characters.")
    return password


async def main(password):
    database_url = os.environ.get("DATABASE_URL", "")
    if not database_url:
        raise RuntimeError("DATABASE_URL is not configured.")
    pool = await asyncpg.create_pool(
        **_database_connection_args(database_url),
        min_size=1,
        max_size=1,
        timeout=10,
        command_timeout=10,
    )
    try:
        return await reset_admin_password(pool, password)
    finally:
        await pool.close()


if __name__ == "__main__":
    try:
        revoked = asyncio.run(main(prompted_password()))
    except (LookupError, ValueError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1) from None
    except Exception:
        print("Reset failed; no changes were committed. Check database connectivity and migrations.",
              file=sys.stderr)
        raise SystemExit(1) from None
    print(f"Admin password reset completed. Session tokens revoked: {revoked}.")
