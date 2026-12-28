"""A throwaway API for the training browser test: its own schema, no real email.

Usage: training-api-server.py PORT. It stops, and drops the schema, when its input is closed.
"""
import asyncio
import os
import re
import sys
import uuid
from pathlib import Path

import asyncpg
import uvicorn

API = Path(__file__).resolve().parents[2] / "api-server"
sys.path[:0] = [str(API), str(API / "tests")]
os.environ["SESSION_SECRET"] = "test-only-session-secret-32-bytes-long"
os.environ.update(SMTP_HOST="smtp.invalid", SMTP_PORT="587", SMTP_USERNAME="test", SMTP_PASSWORD="test",
                  SMTP_FROM_EMAIL="test@example.com", PUBLIC_APP_URL="https://hablar.example")

import agent_auth
import agent_profile
import agents
import fastapi_app
import listeners
import training
import test_communication_settings as settings_tests
from auth_crypto import password_hash


async def send_email(_config, message):
    # The browser test reads what would have been emailed.
    link = next(word for word in message.get_body(("plain",)).get_content().split() if word.startswith("https://"))
    print(f"EMAIL {message['To']} {link}", flush=True)


async def send_code(_config, message):
    text = message.get_body(("plain",)).get_content()
    print(f"CODE {message['To']} {re.search(r'[0-9]{6}', text).group(0)}", flush=True)


async def main(port):
    schema = "training_browser_" + uuid.uuid4().hex
    args = fastapi_app._database_connection_args(os.environ["DATABASE_URL"])
    admin = await asyncpg.connect(**args)
    await admin.execute(f'CREATE SCHEMA "{schema}"')
    try:
        args["server_settings"]["search_path"] = schema
        pool = await asyncpg.create_pool(**args, min_size=1, max_size=5)
        async with pool.acquire() as conn:
            for path in sorted(settings_tests.MIGRATIONS.glob("*.sql")):
                await conn.execute(path.read_text())
                if path.name in settings_tests.CONVERSIONS:
                    await settings_tests.CONVERSIONS[path.name](conn)
            await settings_tests.CommunicationSettingsTests.sign_in(None, conn)
            verifier = password_hash("a long agent password")
            for number, (name, status) in enumerate((("Asha", "Active"), ("Ravi", "Active"), ("Bea", "Inactive"))):
                # Asha has a complete record, as registration would leave it.
                details = {"dateOfBirth": "1990-05-01", "country": "India", "pincode": "560001",
                           "city": "Bengaluru", "state": "Karnataka", "addressLine1": "1 MG Road",
                           "about": "I like listening."} if name == "Asha" else {}
                row = await agents.insert(conn, {"name": name, "email": f"{name.lower()}@example.com",
                                                 "mobile": f"+91987654321{number}", "mobileCountry": "in",
                                                 **details},
                                          "admin", status)
                await agent_auth.save_password(conn, row["id"], verifier)
        fastapi_app.app.state.db_pool = pool
        training.send_email = send_email
        agent_profile.send_email = send_code
        listeners.send_email = send_code
        print(f"TOKEN {settings_tests.TOKEN}", flush=True)
        server = uvicorn.Server(uvicorn.Config(fastapi_app.app, host="127.0.0.1", port=port, lifespan="off",
                                               log_level="warning", access_log=False))
        closed = asyncio.get_running_loop().run_in_executor(None, sys.stdin.read)
        closed.add_done_callback(lambda _: setattr(server, "should_exit", True))
        await server.serve()
        await pool.close()
    finally:
        await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
        await admin.close()


if __name__ == "__main__":
    asyncio.run(main(int(sys.argv[1])))
