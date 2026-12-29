import secrets
import time
from datetime import timedelta
from smtplib import SMTPException
from django.conf import settings
from django.core.mail import send_mail
from django.db.models import F
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac
from django.views.decorators.debug import sensitive_variables
from .models import AuditEvent, EmailMFAChallenge
from .security import limited


def email_mfa_session_valid(request, user):
    verified_at = request.session.get("email_mfa_verified_at", 0)
    return (
        0 <= time.time() - verified_at < settings.EMAIL_MFA_SESSION_SECONDS
        and constant_time_compare(request.session.get("email_mfa_auth", ""), user.get_session_auth_hash())
    )


@sensitive_variables()
def code_digest(user, nonce, code):
    return salted_hmac("launchpad.email.mfa", f"{user.pk}:{user.get_session_auth_hash()}:{nonce}:{code}",
                       algorithm="sha256").hexdigest()


@sensitive_variables()
def send_email_factor(request):
    user = request.user
    if not user.is_active or not user.email_verified or user.is_staff or user.is_superuser or not (
        user.email_mfa_enabled or request.session.get("email_mfa_enrolling")
    ):
        return "failed"
    ip_limited = limited(request, "email_mfa_send", 3)
    account_limited = limited(request, "email_mfa_send_actor", 3, identity=str(user.pk))
    if ip_limited or account_limited:
        return "limited"
    previous = request.session.pop("email_mfa_challenge", None)
    if previous:
        EmailMFAChallenge.objects.filter(user=user, nonce=previous).delete()
    nonce = secrets.token_hex(32)
    code = f"{secrets.randbelow(100000000):08d}"
    challenge = EmailMFAChallenge.objects.create(
        user=user, nonce=nonce, code_digest=code_digest(user, nonce, code),
        expires_at=timezone.now() + timedelta(seconds=settings.EMAIL_MFA_CODE_SECONDS),
    )
    try:
        delivered = send_mail(
            "Your Launchpad sign-in code",
            f"Your sign-in code is: {code}\n\nIt expires in ten minutes and works once, only in the browser "
            "that requested it. Do not share it. If you did not attempt to sign in, change your password.",
            settings.DEFAULT_FROM_EMAIL, [user.email], fail_silently=False,
        )
    except (SMTPException, OSError):
        delivered = 0
    if not delivered:
        challenge.delete()
        return "failed"
    request.session["email_mfa_challenge"] = nonce
    AuditEvent.objects.create(actor=user, action="email_mfa_sent", target=f"user:{user.pk}",
                              reason="A session-bound sign-in code was sent to the verified email address.")
    return "sent"


@sensitive_variables()
def verify_email_factor(request, code):
    user = request.user
    nonce = request.session.get("email_mfa_challenge", "")
    challenge = EmailMFAChallenge.objects.filter(user=user, nonce=nonce, consumed=False,
                                                expires_at__gt=timezone.now(), attempts__lt=5)
    if challenge.update(attempts=F("attempts") + 1):
        accepted = EmailMFAChallenge.objects.filter(
            user=user, nonce=nonce, consumed=False, expires_at__gt=timezone.now(),
            attempts__lte=5, code_digest=code_digest(user, nonce, code),
        ).update(consumed=True)
        if accepted:
            request.session.pop("email_mfa_challenge", None)
            request.session.cycle_key()
            request.session["email_mfa_verified_at"] = time.time()
            request.session["email_mfa_auth"] = user.get_session_auth_hash()
            AuditEvent.objects.create(actor=user, action="email_mfa_verified", target=f"user:{user.pk}",
                                      reason="Account holder supplied a valid single-use email factor.")
            return True
    AuditEvent.objects.create(actor=user, action="email_mfa_failed", target=f"user:{user.pk}",
                              reason="Invalid, expired, exhausted, or reused email factor.")
    return False
