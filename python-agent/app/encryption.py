import base64
import functools
import hashlib
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.config import settings

# Mirrors backend/src/common/encryption/encryption.service.ts exactly:
# scrypt(N=16384, r=8, p=1, dklen=32) with the same fixed salt, AES-256-GCM,
# `iv:authTag:ciphertext` (all base64) as one string. Used for Outlook/Gmail
# access+refresh tokens (see app/memory/outlook_store.py, gmail_store.py) —
# the NestJS backend encrypts at connect time, this service decrypts to use
# them and re-encrypts after a refresh, so both sides must stay byte-for-byte
# compatible.
#
# The same keyring as the backend: encrypt with ENCRYPTION_KEY (or, while it
# is unset, the key derived from JWT_SECRET); decrypt with that key, then each
# ENCRYPTION_KEY_PREVIOUS key, then the JWT-derived key. Rotating or newly
# setting ENCRYPTION_KEY never makes stored credentials unreadable. GCM's tag
# makes a wrong key fail, never return garbage.
_SALT = b"haive-encryption-salt"
_IV_LENGTH = 12


@functools.lru_cache(maxsize=16)
def _derive(secret: str) -> bytes:
    # scrypt is deliberately slow: derive each key once per process, not per call.
    return hashlib.scrypt(secret.encode(), salt=_SALT, n=16384, r=8, p=1, dklen=32, maxmem=64 * 1024 * 1024)


def _derive_key() -> bytes:
    secret = (settings.encryption_key or "").strip() or (settings.jwt_secret or "").strip()
    if not secret:
        raise RuntimeError("Neither ENCRYPTION_KEY nor JWT_SECRET is set: refusing to encrypt with a built-in key.")
    return _derive(secret)


def _read_keys() -> list[bytes]:
    keys = [_derive_key()]
    previous = [k.strip() for k in (settings.encryption_key_previous or "").split(",") if k.strip()]
    keys.extend(_derive(k) for k in previous)
    if (settings.encryption_key or "").strip() and (settings.jwt_secret or "").strip():
        keys.append(_derive(settings.jwt_secret.strip()))
    unique: list[bytes] = []
    for key in keys:
        if key not in unique:
            unique.append(key)
    return unique


def encrypt(plaintext: str) -> str:
    iv = os.urandom(_IV_LENGTH)
    aesgcm = AESGCM(_derive_key())
    # cryptography's AESGCM.encrypt appends the tag to the ciphertext; split
    # it back apart here so the stored format matches Node's separate
    # ciphertext/authTag fields exactly.
    sealed = aesgcm.encrypt(iv, plaintext.encode(), None)
    ciphertext, tag = sealed[:-16], sealed[-16:]
    return f"{base64.b64encode(iv).decode()}:{base64.b64encode(tag).decode()}:{base64.b64encode(ciphertext).decode()}"


def decrypt(payload: str) -> str:
    iv_b64, tag_b64, ciphertext_b64 = payload.split(":")
    iv = base64.b64decode(iv_b64)
    tag = base64.b64decode(tag_b64)
    ciphertext = base64.b64decode(ciphertext_b64)
    # cryptography's AESGCM expects ciphertext with the tag appended, unlike
    # Node's separate getAuthTag() — this is the one format difference
    # between the two sides' APIs, reconciled here rather than in the format
    # itself (which stays identical either way).
    for key in _read_keys():
        try:
            return AESGCM(key).decrypt(iv, ciphertext + tag, None).decode()
        except InvalidTag:
            continue
    raise InvalidTag("Unable to decrypt: no configured key matches")


def decrypt_token(value: str) -> str:
    """Same as decrypt(), but tolerates tokens written before encryption
    existed: anything that doesn't parse/decrypt as our `iv:tag:ciphertext`
    format is assumed to be legacy plaintext and returned unchanged. Every
    OAuth access/refresh token read from outlook_connections/
    gmail_connections should go through this, never decrypt() directly,
    since both providers have pre-encryption rows still in the database.
    """
    try:
        return decrypt(value)
    except Exception:
        return value
