import hashlib
import secrets
import time
from urllib.parse import quote, urlencode
import django_otp
from django.conf import settings
from django.db import transaction
from django.utils.http import url_has_allowed_host_and_scheme
from django.views.decorators.debug import sensitive_variables
from .models import AdminMFADevice, AuditEvent, MFARecoveryCode


def mfa_session_valid(request, user=None):
    user = user if user is not None else request.user
    device = getattr(user, "otp_device", None)
    verified_at = request.session.get("mfa_verified_at", 0)
    return (
        isinstance(device, AdminMFADevice) and device.confirmed and device.user_id == user.pk
        and 0 <= time.time() - verified_at < settings.ADMIN_MFA_SESSION_SECONDS
    )


def safe_destination(request, consume=True):
    destination = request.session.pop("security_next", "/dashboard/") if consume else request.session.get("security_next", "/dashboard/")
    if url_has_allowed_host_and_scheme(destination, {request.get_host()}, require_https=request.is_secure()):
        return destination
    return "/dashboard/"


def remember_mfa(request, device):
    request.session.cycle_key()
    django_otp.login(request, device)
    request.session["mfa_verified_at"] = time.time()


def recovery_digest(token):
    return hashlib.sha256(token.replace("-", "").replace(" ", "").strip().lower().encode()).hexdigest()


@sensitive_variables()
def generate_recovery_codes(device):
    codes = [secrets.token_hex(16) for _ in range(10)]
    device.recovery_codes.all().delete()
    MFARecoveryCode.objects.bulk_create([MFARecoveryCode(device=device, digest=recovery_digest(code)) for code in codes])
    return ["-".join(code[i:i + 4] for i in range(0, len(code), 4)) for code in codes]


@sensitive_variables()
def verify_factor(user, token):
    with transaction.atomic():
        device = AdminMFADevice.objects.select_for_update().filter(user=user, confirmed=True).first()
        if not device or not device.verify_is_allowed()[0]:
            return None
        recovery = device.recovery_codes.filter(digest=recovery_digest(token)).first()
        if recovery:
            recovery.delete()
            device.throttle_reset(commit=False)
            device.set_last_used_timestamp(commit=False)
            device.save()
            action = "admin_mfa_recovery_used"
        elif device.verify_token(token.strip()):
            action = "admin_mfa_verified"
        else:
            AuditEvent.objects.create(actor=user, action="admin_mfa_failed", target=f"user:{user.pk}", reason="Invalid administrator second factor.")
            return None
        AuditEvent.objects.create(actor=user, action=action, target=f"user:{user.pk}", reason="Administrator supplied a valid second factor.")
        return device


@sensitive_variables()
def provisioning_uri(device):
    label = quote(f"Launchpad:{device.user.username}", safe="")
    return f"otpauth://totp/{label}?" + urlencode({
        "secret": device.key, "issuer": "Launchpad", "algorithm": "SHA1", "digits": 6, "period": 30,
    })
