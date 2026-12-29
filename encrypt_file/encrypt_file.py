"""Password-protected file encryption using scrypt and AES-256-GCM."""

import argparse
from contextlib import contextmanager
from getpass import getpass
from io import BytesIO
import os
from pathlib import Path
import shutil
import sys
import tempfile
from typing import BinaryIO

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt


MAGIC = b"PWFILE\x02"
SALT_SIZE = 16
NONCE_SIZE = 12
HEADER_SIZE = len(MAGIC) + SALT_SIZE + NONCE_SIZE
TAG_SIZE = 16
CHUNK_SIZE = 1024 * 1024
MAX_CHUNKS = 2**32 - 1


def derive_key(password: str, salt: bytes) -> bytes:
    return Scrypt(salt=salt, length=32, n=2**17, r=8, p=1).derive(
        password.encode("utf-8")
    )


def encrypt(data: bytes, password: str) -> bytes:
    output = BytesIO()
    encrypt_stream(BytesIO(data), output, password)
    return output.getvalue()


def encrypt_stream(source: BinaryIO, output: BinaryIO, password: str) -> None:
    salt = os.urandom(SALT_SIZE)
    nonce = os.urandom(NONCE_SIZE)
    header = MAGIC + salt + nonce
    cipher = AESGCM(derive_key(password, salt))
    output.write(header)
    index = 0
    while chunk := source.read(CHUNK_SIZE):
        if index >= MAX_CHUNKS:
            raise ValueError("File exceeds this format's chunk limit.")
        write_record(output, cipher, header, nonce, index, chunk)
        index += 1
    # An authenticated empty record marks EOF so truncation cannot look like success.
    write_record(output, cipher, header, nonce, index, b"")


def record_nonce(nonce: bytes, index: int) -> bytes:
    return (int.from_bytes(nonce, "big") ^ index).to_bytes(NONCE_SIZE, "big")


def write_record(
    output: BinaryIO, cipher: AESGCM, header: bytes, nonce: bytes, index: int, data: bytes
) -> None:
    length = (len(data) + TAG_SIZE).to_bytes(4, "big")
    aad = header + index.to_bytes(4, "big") + length
    output.write(length)
    output.write(cipher.encrypt(record_nonce(nonce, index), data, aad))


def decrypt(data: bytes, password: str) -> bytes:
    output = BytesIO()
    decrypt_stream(BytesIO(data), output, password)
    return output.getvalue()


def decrypt_stream(source: BinaryIO, output: BinaryIO, password: str) -> None:
    """Write to private staging storage only; plaintext is untrusted until return."""
    header = source.read(HEADER_SIZE)
    if len(header) != HEADER_SIZE or not header.startswith(MAGIC):
        raise ValueError("Invalid or unsupported encrypted file.")
    salt = header[len(MAGIC) : len(MAGIC) + SALT_SIZE]
    nonce = header[-NONCE_SIZE:]
    cipher = AESGCM(derive_key(password, salt))
    index = 0
    try:
        while True:
            length = source.read(4)
            if len(length) != 4:
                raise ValueError("Invalid or truncated encrypted file.")
            size = int.from_bytes(length, "big")
            if not TAG_SIZE <= size <= CHUNK_SIZE + TAG_SIZE:
                raise ValueError("Invalid encrypted chunk length.")
            sealed = source.read(size)
            if len(sealed) != size:
                raise ValueError("Invalid or truncated encrypted file.")
            aad = header + index.to_bytes(4, "big") + length
            plaintext = cipher.decrypt(record_nonce(nonce, index), sealed, aad)
            if not plaintext:
                if source.read(1):
                    raise ValueError("Unexpected data after encrypted file.")
                return
            if index >= MAX_CHUNKS:
                raise ValueError("Encrypted file exceeds this format's chunk limit.")
            output.write(plaintext)
            index += 1
    except InvalidTag:
        raise ValueError("Incorrect password or encrypted file has been modified.") from None


@contextmanager
def exclusive_output(path: Path):
    # Exclusive creation prevents overwriting the input or another existing file.
    with path.open("xb") as output:
        try:
            yield output
            output.flush()
        except (OSError, ValueError, KeyboardInterrupt):
            output.close()
            path.unlink()
            raise


def write_output(path: Path, data: bytes) -> None:
    with exclusive_output(path) as output:
        output.write(data)


def process_file(source_path: Path, output_path: Path, password: str, mode: str) -> None:
    with source_path.open("rb") as source:
        if mode == "encrypt":
            with exclusive_output(output_path) as output:
                encrypt_stream(source, output, password)
        else:
            # Never publish plaintext until the authentication tag has been verified.
            with tempfile.TemporaryFile(dir=output_path.parent) as staged:
                decrypt_stream(source, staged, password)
                staged.seek(0)
                with exclusive_output(output_path) as output:
                    shutil.copyfileobj(staged, output, CHUNK_SIZE)


def main() -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Encrypt or decrypt a file with a password. The original is kept, "
            "and existing output files are never overwritten. Files are processed in chunks; "
            "decryption uses temporary disk space to verify the password before saving output."
        )
    )
    parser.add_argument("mode", choices=("encrypt", "decrypt"))
    parser.add_argument("file", type=Path, help="Input file")
    parser.add_argument(
        "--password",
        help="Password (omitting this prompts securely instead of exposing it in shell history)",
    )
    parser.add_argument(
        "-o", "--output", type=Path, help="Output file (default: input.enc or input.dec)"
    )
    args = parser.parse_args()
    try:
        password = args.password if args.password is not None else getpass("Password: ")
        if not password:
            raise ValueError("Password must not be empty.")
        if args.password is None and args.mode == "encrypt":
            if getpass("Confirm password: ") != password:
                raise ValueError("Passwords do not match.")

        output = args.output or Path(
            str(args.file) + (".enc" if args.mode == "encrypt" else ".dec")
        )
        if output.exists():
            raise FileExistsError(f"Output file already exists: {output}")
        process_file(args.file, output, password, args.mode)
    except (OSError, ValueError, EOFError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nCancelled.", file=sys.stderr)
        return 1
    print(f"{'Encrypted' if args.mode == 'encrypt' else 'Decrypted'} file: {output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
