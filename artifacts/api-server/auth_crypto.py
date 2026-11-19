"""Authentication-only protection. Never change the contact-data derivation."""
import base64
import hashlib
import hmac
import json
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


def encrypt(table: str, record_id, payload: dict) -> bytes:
    nonce = os.urandom(12)
    aad = f"{table}:{record_id}:payload:v{VERSION}".encode()
    return nonce + AESGCM(key("payload")).encrypt(
        nonce, json.dumps(payload, separators=(",", ":")).encode(), aad)


def decrypt(table: str, row, record_id=None) -> dict:
    version = row["key_version"]
    aad = f"{table}:{record_id or row['id']}:payload:v{version}".encode()
    value = bytes(row["payload"])
    return json.loads(AESGCM(key("payload", version)).decrypt(value[:12], value[12:], aad))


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
