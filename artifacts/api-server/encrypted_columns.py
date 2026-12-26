"""One-time conversion of the old encrypted JSON documents into encrypted columns.

Run by migrate.py inside the transaction of 0009_encrypted_columns.sql, so any
failure leaves the database exactly as it was.
"""
import json
import uuid

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from auth_crypto import FIELDS, VERSION, decrypt, key, seal

# Table and the column that identifies a record in it.
CONVERTED_TABLES = {"agents": "id", "users": "id", "roles": "id", "auth_sessions": "id",
                    "auth_audit": "id", "auth_throttles": "lookup_hash"}


def read_document(table, record_id, row):
    """Decrypt the old whole-record format. JSON is only ever read here."""
    version = row["key_version"]
    value = bytes(row["payload"])
    aad = f"{table}:{record_id}:payload:v{version}".encode()
    return json.loads(AESGCM(key("payload", version)).decrypt(value[:12], value[12:], aad))


def present(data):
    """Drop explicit nulls: a null and a missing value are both an empty column."""
    return {name: present(value) if isinstance(value, dict) else value
            for name, value in data.items() if value is not None}


async def write(conn, table, plain):
    marks = ",".join(f"${index}" for index in range(1, len(plain) + 1))
    await conn.execute(f"INSERT INTO {table}({','.join(plain)}) VALUES({marks})", *plain.values())


async def convert_attempts(conn, digest, document):
    attempts = document["attempts"]
    if set(document) != {"attempts"} or not all(isinstance(item, str) for item in attempts):
        raise ValueError("Unexpected throttle record")
    for attempted_at in attempts:
        attempt_id = uuid.uuid4()
        await write(conn, "auth_throttle_attempts", {
            "id": attempt_id, "throttle_lookup_hash": digest, "key_version": VERSION,
            **seal("auth_throttle_attempts", attempt_id, {"attempted_at": attempted_at})})
    rows = await conn.fetch(
        "SELECT * FROM auth_throttle_attempts WHERE throttle_lookup_hash=$1", digest)
    stored = [decrypt("auth_throttle_attempts", row)["attempted_at"] for row in rows]
    if sorted(stored) != sorted(attempts):
        raise ValueError("Verification failed")


async def convert_record(conn, table, identity, row):
    value = row[identity]
    record_id = value.hex() if table == "auth_throttles" else value
    document = read_document(table, record_id, row)
    if table == "auth_throttles":
        await convert_attempts(conn, value, document)
        await conn.execute("UPDATE auth_throttles SET key_version=$2 WHERE lookup_hash=$1",
                           value, VERSION)
        return
    # seal() rejects any field without a column, so nothing can be left behind.
    # Empty columns are skipped: fields added by later migrations have no column yet.
    sealed = seal(table, record_id, document)
    values = {**{column: item for column, item in sealed.items() if item is not None},
              "key_version": VERSION}
    sets = ",".join(f"{column}=${index}" for index, column in enumerate(values, 2))
    await conn.execute(f"UPDATE {table} SET {sets} WHERE {identity}=$1", value, *values.values())
    stored = await conn.fetchrow(f"SELECT * FROM {table} WHERE {identity}=$1", value)
    stored = {**dict.fromkeys(FIELDS[table]), **dict(stored)}
    if present(decrypt(table, stored)) != present(document):
        raise ValueError("Verification failed")


async def convert_payloads(conn):
    # The audit history rejects updates. Lifted only here; a rollback restores it too.
    await conn.execute("ALTER TABLE auth_audit DISABLE TRIGGER auth_audit_no_changes")
    for table, identity in CONVERTED_TABLES.items():
        rows = await conn.fetch(f"SELECT {identity} FROM {table}")
        for entry in rows:
            row = await conn.fetchrow(
                f"SELECT {identity},payload,key_version FROM {table} WHERE {identity}=$1",
                entry[identity])
            try:
                await convert_record(conn, table, identity, row)
            except Exception as error:
                # Never include values: only where it stopped and the kind of failure.
                raise RuntimeError(
                    f"Cannot convert a {table} record ({type(error).__name__}). Nothing was "
                    "changed; check SESSION_SECRET is the original one.") from None
        if rows:
            print(f"Converted {len(rows)} {table} record(s).")
    await conn.execute("ALTER TABLE auth_audit ENABLE TRIGGER auth_audit_no_changes")
    for table in CONVERTED_TABLES:
        await conn.execute(f"ALTER TABLE {table} DROP COLUMN payload")
