# Password-protected file encryption

Encrypt and decrypt files using a password. The script uses scrypt password
derivation and chunked AES-256-GCM authenticated encryption, including for files
larger than 2 GiB.

## Setup (Windows)

Install Python 3.10 or later, then run these commands from this directory:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

The examples below use the virtual environment directly; activation is not needed.

## Encrypt a file

```powershell
.\.venv\Scripts\python.exe encrypt_file.py encrypt "archive.zip"
```

Enter and confirm your password when prompted. Password input is hidden.
This creates `archive.zip.enc` and keeps the original `archive.zip`.

To specify the output path:

```powershell
.\.venv\Scripts\python.exe encrypt_file.py encrypt "archive.zip" -o "protected.enc"
```

## Decrypt a file

```powershell
.\.venv\Scripts\python.exe encrypt_file.py decrypt "archive.zip.enc" -o "restored.zip"
```

Enter the same password used for encryption. This creates `restored.zip` and
keeps the encrypted file.

Without `-o`, decryption appends `.dec` to the input filename:

```powershell
.\.venv\Scripts\python.exe encrypt_file.py decrypt "archive.zip.enc"
```

This creates `archive.zip.enc.dec`; it does not automatically restore the original
filename.

## Supply the password as an argument

Both modes accept `--password`:

```powershell
.\.venv\Scripts\python.exe encrypt_file.py encrypt "archive.zip" --password "example-password"
.\.venv\Scripts\python.exe encrypt_file.py decrypt "archive.zip.enc" --password "example-password" -o "restored.zip"
```

Prefer the interactive prompt: command-line passwords can appear in shell history
and process arguments. Empty passwords are rejected.

## Behavior and limitations

- Original files are never deleted or changed. Existing output files are never
  overwritten; choose a different output path if one already exists.
- Decryption fails with an incorrect password or modified, reordered, or truncated
  encrypted data. No destination file is created when authentication fails.
- Files are processed in 1 MiB chunks rather than loaded entirely into memory.
- Decryption stages plaintext in a temporary file in the output directory until
  authentication completes. Allow free disk space for both the temporary plaintext
  and the final decrypted file (approximately twice the original file size).
  Temporary storage is cleaned up when the operation finishes or fails normally.
- Keep your password: there is no password recovery feature.
- Only the current chunked format is supported. Files encrypted by the earlier
  version of this script are not compatible.
- Successful commands exit with code `0`; errors exit with a nonzero code.

## Help and tests

```powershell
.\.venv\Scripts\python.exe encrypt_file.py --help
.\.venv\Scripts\python.exe -m unittest -v
```
