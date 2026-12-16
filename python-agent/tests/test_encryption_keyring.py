"""At-rest encryption keyring (app.encryption), kept byte-compatible with the
backend's EncryptionService (backend/src/common/encryption/encryption.service.ts).

The two vectors below were produced by Node's crypto with the backend's exact
derivation (scrypt, same salt, AES-256-GCM, iv:tag:ciphertext), so these tests
prove python-agent reads what the backend writes, under the current key and
under the legacy JWT-derived key.

    python -m pytest tests/test_encryption_keyring.py
"""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cryptography.exceptions import InvalidTag  # noqa: E402

from app import encryption  # noqa: E402

JWT = "jwt-secret-jwt-secret-jwt-secret-0001"
KEY_A = "encryption-key-A-encryption-key-A-0001"
KEY_B = "encryption-key-B-encryption-key-B-0001"

NODE_UNDER_A = "ogCXTd4F6sOM4iWh:U5nLLuWxF21mKf5ssLVVLg==:ihqc1c4ox3le/nWZ"  # "node-token-A"
NODE_UNDER_JWT = "m37f8K+kHJ90ndJC:oKBFzmEB9zhwCz9jJQoqCg==:myVEoF4DQWcapcM6FY6egVI="  # "node-token-legacy"


def keys(encryption_key="", previous="", jwt_secret=JWT):
    return patch.multiple(
        encryption.settings, encryption_key=encryption_key, encryption_key_previous=previous, jwt_secret=jwt_secret
    )


class KeyringTests(unittest.TestCase):
    def test_reads_what_the_backend_writes(self):
        with keys(KEY_A):
            self.assertEqual(encryption.decrypt(NODE_UNDER_A), "node-token-A")
            # Written before ENCRYPTION_KEY was set: still readable.
            self.assertEqual(encryption.decrypt(NODE_UNDER_JWT), "node-token-legacy")

    def test_without_encryption_key_the_jwt_derived_key_is_primary(self):
        with keys(""):
            self.assertEqual(encryption.decrypt(NODE_UNDER_JWT), "node-token-legacy")
            with self.assertRaises(InvalidTag):
                encryption.decrypt(NODE_UNDER_A)

    def test_rotation_previous_key_reads_new_key_writes(self):
        with keys(KEY_B, previous=KEY_A):
            self.assertEqual(encryption.decrypt(NODE_UNDER_A), "node-token-A")
            sealed = encryption.encrypt("written-after-rotation")
        with keys(KEY_B):
            self.assertEqual(encryption.decrypt(sealed), "written-after-rotation")
            with self.assertRaises(InvalidTag):
                encryption.decrypt(NODE_UNDER_A)  # A was dropped from the ring

    def test_no_key_at_all_refuses(self):
        with keys("", jwt_secret=""):
            with self.assertRaises(RuntimeError):
                encryption.encrypt("x")

    def test_tampering_is_detected_and_decrypt_token_keeps_legacy_plaintext(self):
        with keys(KEY_A):
            iv, tag, data = encryption.encrypt("value").split(":")
            with self.assertRaises(InvalidTag):
                encryption.decrypt(f"{iv}:{tag[:-4]}AAA=:{data}")
            self.assertEqual(encryption.decrypt_token("plain-legacy-token"), "plain-legacy-token")


if __name__ == "__main__":
    unittest.main()
