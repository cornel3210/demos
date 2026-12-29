import base64
import secrets
import time
from django_otp import DEVICE_ID_SESSION_KEY
from django_otp.oath import TOTP
from .crypto import encrypt_secret
from .models import AdminMFADevice


def make_mfa_device(user):
    device, _ = AdminMFADevice.objects.get_or_create(user=user, defaults={
        "name": "Test authenticator", "confirmed": True,
        "encrypted_key": encrypt_secret(base64.b32encode(secrets.token_bytes(20)).decode("ascii")),
    })
    return device


def force_authenticated(client, user):
    client.force_login(user)
    if user.is_staff or user.is_superuser:
        device = make_mfa_device(user)
        session = client.session
        session[DEVICE_ID_SESSION_KEY] = device.persistent_id
        session["mfa_verified_at"] = time.time()
        session.save()


def token_for(device, offset=0):
    totp = TOTP(device.bin_key, drift=device.drift)
    totp.time = time.time() + 30 * offset
    return f"{totp.token():06d}"
