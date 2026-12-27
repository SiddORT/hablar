"""Authentication-only protection. Never change the contact-data derivation."""
import base64
import hashlib
import hmac
import os
from functools import lru_cache

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

VERSION = 1


@lru_cache
def key(purpose: str, version: int = VERSION) -> bytes:
    if version != VERSION:
        raise RuntimeError("Unsupported authentication encryption version")
    secret = os.environ.get("SESSION_SECRET", "").encode()
    if len(secret) < 32:
        raise RuntimeError("SESSION_SECRET must contain at least 32 bytes")
    return HKDF(algorithm=hashes.SHA256(), length=32,
                salt=b"hablar-auth-only-v1", info=purpose.encode()).derive(secret)


def lookup(kind: str, value: str) -> bytes:
    return hmac.new(key("lookup"), f"{kind}:{value}".encode(), hashlib.sha256).digest()


# Every encrypted column, mapped to the field it holds. A dot marks a nested field.
FIELDS = {
    "agents": {
        "name": "name", "date_of_birth": "dateOfBirth", "pincode": "pincode", "city": "city",
        "state": "state", "country": "country", "address_line1": "addressLine1",
        "address_line2": "addressLine2", "email": "email", "mobile_country": "mobileCountry",
        "mobile": "mobile", "about": "about",
    },
    "listeners": {
        "first_name": "firstName", "last_name": "lastName", "email": "email",
        "mobile_country": "mobileCountry", "mobile": "mobile", "gender": "gender",
        "date_of_birth": "dateOfBirth", "language_id": "languageId",
        "language_name": "languageName",
    },
    "agent_credentials": {
        "password_algorithm": "verifier.algorithm", "password_salt": "verifier.salt",
        "password_digest": "verifier.digest", "first_set_at": "firstSetAt",
    },
    "caller_credentials": {
        "password_algorithm": "verifier.algorithm", "password_salt": "verifier.salt",
        "password_digest": "verifier.digest",
    },
    "agent_invitations": {"sent_at": "sentAt", "expires_at": "expiresAt", "link_type": "linkType"},
    "users": {
        "email": "email", "name": "name", "display_name": "display_name", "enabled": "enabled",
        "created_at": "created_at", "password_algorithm": "verifier.algorithm",
        "password_salt": "verifier.salt", "password_digest": "verifier.digest",
    },
    "roles": {"label": "label", "created_at": "created_at"},
    "auth_sessions": {
        **{name: name for name in (
            "start_time", "last_activity", "idle_deadline", "absolute_deadline", "stop_time",
            "stop_reason", "processed_at", "login_event_id", "logout_event_id")},
        "pending_logout_event": "pending_logout.event",
        "pending_logout_timestamp": "pending_logout.timestamp",
        "pending_logout_ip": "pending_logout.ip",
        "pending_logout_user_agent": "pending_logout.user_agent",
    },
    "auth_audit": {"event": "event", "occurred_at": "timestamp", "ip": "ip",
                   "user_agent": "user_agent", "start_date": "start_date",
                   "end_date": "end_date", "date_range_recorded": "date_range_recorded"},
    "download_logs": {name: name for name in (
        "file_name", "file_type", "source", "record_count", "start_date", "end_date",
        "date_range_recorded", "ip", "user_agent")},
    "auth_throttle_attempts": {"attempted_at": "attempted_at"},
    "smtp_settings": {"username": "username", "password": "password",
                      "from_address": "fromAddress", "admin_address": "adminAddress"},
    "sms_settings": {"api_key": "apiKey", "api_secret": "apiSecret", "sender_id": "senderId"},
}
BOOLEAN_COLUMNS = {("users", "enabled"), ("auth_audit", "date_range_recorded"),
                   ("download_logs", "date_range_recorded")}


def encrypt_value(table: str, record_id, column: str, value) -> bytes | None:
    """One value, bound to its table, record, column and key version."""
    if value is None:
        return None
    boolean = (table, column) in BOOLEAN_COLUMNS
    if type(value) is not (bool if boolean else str):
        raise TypeError(f"Unexpected value type for {table}.{column}")
    text = ("true" if value else "false") if boolean else value
    nonce = os.urandom(12)
    aad = f"{table}:{record_id}:{column}:v{VERSION}".encode()
    return nonce + AESGCM(key("payload")).encrypt(nonce, text.encode(), aad)


def decrypt_value(table: str, record_id, column: str, value, version: int):
    if value is None:
        return None
    aad = f"{table}:{record_id}:{column}:v{version}".encode()
    value = bytes(value)
    text = AESGCM(key("payload", version)).decrypt(value[:12], value[12:], aad).decode()
    return text == "true" if (table, column) in BOOLEAN_COLUMNS else text


def encrypt_bytes(table: str, record_id, column: str, value: bytes) -> bytes:
    """A file's contents, bound like every other encrypted value."""
    nonce = os.urandom(12)
    aad = f"{table}:{record_id}:{column}:v{VERSION}".encode()
    return nonce + AESGCM(key("payload")).encrypt(nonce, value, aad)


def decrypt_bytes(table: str, record_id, column: str, value, version: int) -> bytes:
    aad = f"{table}:{record_id}:{column}:v{version}".encode()
    value = bytes(value)
    return AESGCM(key("payload", version)).decrypt(value[:12], value[12:], aad)


def seal(table: str, record_id, data: dict) -> dict:
    """Encrypted column values for a whole record; absent fields stay NULL."""
    flat = {}
    for name, value in data.items():
        if isinstance(value, dict):
            flat.update({f"{name}.{inner}": item for inner, item in value.items()})
        elif value is not None:
            flat[name] = value
    unknown = set(flat) - set(FIELDS[table].values())
    if unknown:
        # Never drop a value silently: it needs a column first.
        raise ValueError(f"No column for {table} fields: {sorted(unknown)}")
    return {column: encrypt_value(table, record_id, column, flat.get(field))
            for column, field in FIELDS[table].items()}


def decrypt(table: str, row, record_id=None) -> dict:
    """The record's fields. Empty columns read as None; an empty group is omitted."""
    record_id = record_id or row["id"]
    data, groups = {}, {}
    for column, field in FIELDS[table].items():
        value = decrypt_value(table, record_id, column, row[column], row["key_version"])
        group, _, inner = field.rpartition(".")
        if group:
            groups.setdefault(group, {})[inner] = value
        else:
            data[field] = value
    for group, values in groups.items():
        if any(value is not None for value in values.values()):
            data[group] = values
    return data


def password_hash(password: str) -> dict:
    # OWASP scrypt minimum: N=2^17, r=8, p=1; fresh 128-bit salt.
    salt = os.urandom(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=2**17, r=8, p=1,
                            maxmem=256 * 1024 * 1024, dklen=32)
    return {"algorithm": "scrypt-v1", "salt": base64.b64encode(salt).decode(),
            "digest": base64.b64encode(digest).decode()}


def password_matches(password: str, verifier: dict) -> bool:
    if verifier["algorithm"] != "scrypt-v1":
        raise RuntimeError("Unsupported password verifier")
    actual = hashlib.scrypt(password.encode(), salt=base64.b64decode(verifier["salt"]),
                            n=2**17, r=8, p=1, maxmem=256 * 1024 * 1024, dklen=32)
    return hmac.compare_digest(actual, base64.b64decode(verifier["digest"]))
