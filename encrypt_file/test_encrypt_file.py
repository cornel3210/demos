from io import BytesIO
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import encrypt_file


SCRIPT = Path(__file__).with_name("encrypt_file.py")


class EncryptionTests(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(SCRIPT), *map(str, args)],
            capture_output=True,
            text=True,
        )

    def test_round_trip_binary_empty_and_unicode_password(self):
        for data in (b"", bytes(range(256)) * 100):
            with self.subTest(length=len(data)):
                password = "p\u00e4ssword\U0001f512"
                encrypted = encrypt_file.encrypt(data, password)
                self.assertNotEqual(data, encrypted)
                self.assertEqual(encrypt_file.decrypt(encrypted, password), data)

    def test_encryption_is_randomized(self):
        self.assertNotEqual(
            encrypt_file.encrypt(b"hello", "password"),
            encrypt_file.encrypt(b"hello", "password"),
        )

    def test_streaming_is_bounded(self):
        class BoundedReader(BytesIO):
            def read(self, size=-1):
                if not 0 < size <= encrypt_file.CHUNK_SIZE + encrypt_file.TAG_SIZE:
                    raise AssertionError(f"Unbounded read: {size}")
                return super().read(size)

        data = bytes(range(256)) * 100
        password = "test password"
        with patch.object(encrypt_file, "CHUNK_SIZE", 64):
            encrypted = BytesIO()
            encrypt_file.encrypt_stream(BoundedReader(data), encrypted, password)
            payload = encrypted.getvalue()
            restored = BytesIO()
            encrypt_file.decrypt_stream(BoundedReader(payload), restored, password)
            self.assertEqual(restored.getvalue(), data)

    def test_streaming_chunk_limit_failure_removes_partial_output(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "original.bin"
            output = source.with_suffix(".enc")
            source.write_bytes(b"too long")
            with patch.object(encrypt_file, "MAX_CHUNKS", 0):
                with self.assertRaisesRegex(ValueError, "exceeds"):
                    encrypt_file.process_file(source, output, "password", "encrypt")
            self.assertFalse(output.exists())
            self.assertEqual(source.read_bytes(), b"too long")

    def test_chunk_reordering_removal_and_trailing_data_are_rejected(self):
        with patch.object(encrypt_file, "CHUNK_SIZE", 64):
            encrypted = encrypt_file.encrypt(b"a" * 64 + b"b" * 64, "password")
            header = encrypted[:encrypt_file.HEADER_SIZE]
            record_size = 4 + 64 + encrypt_file.TAG_SIZE
            first = encrypted[len(header):len(header) + record_size]
            second = encrypted[len(header) + record_size:len(header) + 2 * record_size]
            final = encrypted[len(header) + 2 * record_size:]
            for modified in (
                header + second + first + final,
                header + first + final,
                header + first + second,
                encrypted + b"extra",
                b"PWFILE\x01" + encrypted[len(encrypt_file.MAGIC):],
            ):
                with self.subTest(modified=modified):
                    with self.assertRaises(ValueError):
                        encrypt_file.decrypt(modified, "password")

    def test_wrong_password_tampering_and_truncation_are_rejected(self):
        encrypted = encrypt_file.encrypt(b"hello", "password")
        cases = [
            (encrypted, "wrong"),
            (encrypted[:-1] + bytes([encrypted[-1] ^ 1]), "password"),
            (encrypted[:len(encrypt_file.MAGIC)] + bytes([encrypted[len(encrypt_file.MAGIC)] ^ 1])
             + encrypted[len(encrypt_file.MAGIC) + 1:], "password"),
            (encrypted[:-1], "password"),
            (b"not an encrypted file", "password"),
        ]
        for data, password in cases:
            with self.subTest(data=data, password=password):
                with self.assertRaises(ValueError):
                    encrypt_file.decrypt(data, password)

    def test_cli_round_trip_and_failed_decryption_has_no_output(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "original.bin"
            source.write_bytes(bytes(range(256)))
            encrypted = Path(str(source) + ".enc")
            restored = Path(directory) / "restored.bin"
            result = self.run_cli("encrypt", source, "--password", "password")
            self.assertEqual(result.returncode, 0, result.stderr)
            result = self.run_cli("decrypt", encrypted, "--password", "wrong", "-o", restored)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Incorrect password", result.stderr)
            self.assertFalse(restored.exists())
            result = self.run_cli("decrypt", encrypted, "--password", "password", "-o", restored)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(restored.read_bytes(), source.read_bytes())

    def test_cli_refuses_overwrite_empty_password_and_missing_input(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "original.txt"
            source.write_bytes(b"keep me")
            for arguments in (
                ("encrypt", source, "--password", "password", "-o", source),
                ("encrypt", source, "--password", ""),
                ("encrypt", source.with_name("missing"), "--password", "password"),
            ):
                with self.subTest(arguments=arguments):
                    result = self.run_cli(*arguments)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Error:", result.stderr)
                    self.assertEqual(source.read_bytes(), b"keep me")
            self.assertFalse(Path(str(source) + ".enc").exists())


if __name__ == "__main__":
    unittest.main()
