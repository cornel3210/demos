import base64
import io
import secrets
import qrcode
import qrcode.image.svg
from cryptography.fernet import InvalidToken
from django.conf import settings
from django.contrib import messages
from django.contrib.auth import get_user_model, update_session_auth_hash
from django.contrib.auth.decorators import login_required
from django.core import signing
from django.core.exceptions import PermissionDenied
from django.db import transaction
from django.http import HttpResponse, HttpResponseBadRequest
from django.shortcuts import redirect, render
from django.utils import timezone
from django.utils.crypto import constant_time_compare
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from django.views.decorators.http import require_POST
from .crypto import encrypt_secret
from .email_verification import SALT, email_proof, send_verification
from .forms import EmailMFAForm, MemberSecurityForm, MFAChallengeForm, MFARecoveryForm, ReauthenticateForm
from .email_mfa import email_mfa_session_valid, send_email_factor, verify_email_factor
from .mfa import generate_recovery_codes, mfa_session_valid, provisioning_uri, remember_mfa, safe_destination, verify_factor
from .models import AdminMFADevice, AuditEvent, EmailMFAChallenge
from .security import limited


def admin_account(request):
    if not request.user.is_authenticated or not request.user.is_active or not request.user.email_verified or not (
        request.user.is_staff or request.user.is_superuser
    ):
        raise PermissionDenied


def security_limited(request, scope, maximum=5):
    ip_limit = limited(request, scope, maximum)
    user_limit = limited(request, scope + "_actor", maximum, identity=str(request.user.pk))
    return ip_limit or user_limit


@login_required
def email_pending(request):
    if request.user.email_verified:
        return redirect("dashboard")
    return render(request, "registration/email_pending.html")


@login_required
@require_POST
def email_resend(request):
    if request.user.email_verified:
        return redirect("dashboard")
    if security_limited(request, "email_verification", 3):
        return HttpResponse("Too many verification emails. Try again in 15 minutes.", status=429)
    if send_verification(request, request.user):
        messages.success(request, "Verification email sent. Check your inbox.")
    else:
        messages.error(request, "Email delivery is temporarily unavailable. Please try again later.")
    return redirect("email_pending")


def email_verify(request, token):
    try:
        payload = signing.loads(token, salt=SALT, max_age=settings.EMAIL_VERIFICATION_TIMEOUT)
        if not isinstance(payload.get("uid"), int) or not isinstance(payload.get("proof"), str):
            raise signing.BadSignature
    except (signing.BadSignature, AttributeError):
        return render(request, "registration/email_invalid.html", status=400)
    with transaction.atomic():
        user = get_user_model().objects.select_for_update().filter(pk=payload["uid"], is_active=True, email_verified=False).first()
        if not user or not constant_time_compare(payload["proof"], email_proof(user)):
            return render(request, "registration/email_invalid.html", status=400)
        if request.user.is_authenticated and request.user.pk != user.pk:
            raise PermissionDenied
        if request.method == "POST":
            user.email_verified = True
            user.session_version += 1
            user.save(update_fields=["email_verified", "session_version"])
            AuditEvent.objects.create(actor=user, action="email_verified", target=f"user:{user.pk}", reason="Account holder confirmed their email address.")
            if request.user.is_authenticated:
                request.user = user
                update_session_auth_hash(request, user)
                return redirect(safe_destination(request))
            messages.success(request, "Email verified. Log in to continue.")
            return redirect("login")
    return render(request, "registration/email_confirm.html")


@login_required
@sensitive_post_parameters("password", "token")
@sensitive_variables()
def mfa_setup(request):
    admin_account(request)
    device = AdminMFADevice.objects.filter(user=request.user).first()
    if device and device.confirmed:
        return redirect("mfa_manage")
    form = ReauthenticateForm(request.POST or None)
    if request.method == "POST":
        if security_limited(request, "mfa_enrollment"):
            return HttpResponse("Too many MFA enrollment attempts. Try again in 15 minutes.", status=429)
        if form.is_valid():
            if not request.user.check_password(form.cleaned_data["password"]):
                form.add_error("password", "Incorrect administrator password.")
            else:
                with transaction.atomic():
                    get_user_model().objects.select_for_update().get(pk=request.user.pk)
                    device = AdminMFADevice.objects.filter(user=request.user).first()
                    if device and device.confirmed:
                        return redirect("mfa_manage")
                    if device:
                        device.delete()
                    key = base64.b32encode(secrets.token_bytes(20)).decode("ascii")
                    AdminMFADevice.objects.create(user=request.user, name="Authenticator", confirmed=False, encrypted_key=encrypt_secret(key))
                    AuditEvent.objects.create(actor=request.user, action="admin_mfa_enrollment_started", target=f"user:{request.user.pk}",
                                              reason="Administrator reauthenticated to enroll an authenticator.")
                return redirect("mfa_setup")
    expired = device and (timezone.now() - device.created_at).total_seconds() >= settings.ADMIN_MFA_ENROLLMENT_SECONDS
    key = None
    if device and not expired:
        try:
            key = device.key
        except InvalidToken:
            return HttpResponse("Authenticator key is unavailable. Contact the deployment operator.", status=503)
    return render(request, "registration/mfa_setup.html", {"form": form, "key": key, "expired": expired, "confirmation_form": MFAChallengeForm()})


@login_required
@sensitive_variables()
def mfa_qr(request):
    admin_account(request)
    device = AdminMFADevice.objects.filter(user=request.user, confirmed=False).first()
    if not device or (timezone.now() - device.created_at).total_seconds() >= settings.ADMIN_MFA_ENROLLMENT_SECONDS:
        raise PermissionDenied
    try:
        image = qrcode.make(provisioning_uri(device), image_factory=qrcode.image.svg.SvgPathImage)
    except InvalidToken:
        return HttpResponse("Authenticator key is unavailable.", status=503)
    output = io.BytesIO()
    image.save(output)
    return HttpResponse(output.getvalue(), content_type="image/svg+xml")


@login_required
@require_POST
@sensitive_post_parameters("token")
@sensitive_variables()
def mfa_confirm(request):
    admin_account(request)
    if security_limited(request, "mfa_confirmation"):
        return HttpResponse("Too many MFA confirmation attempts. Try again in 15 minutes.", status=429)
    form = MFAChallengeForm(request.POST)
    if form.is_valid():
        with transaction.atomic():
            device = AdminMFADevice.objects.select_for_update().filter(user=request.user, confirmed=False).first()
            if not device or (timezone.now() - device.created_at).total_seconds() >= settings.ADMIN_MFA_ENROLLMENT_SECONDS:
                return HttpResponseBadRequest("Enrollment expired or already confirmed. Begin enrollment again.")
            if device.verify_token(form.cleaned_data["token"].strip()):
                device.confirmed = True
                device.save(update_fields=["confirmed"])
                codes = generate_recovery_codes(device)
                AuditEvent.objects.create(actor=request.user, action="admin_mfa_enrolled", target=f"user:{request.user.pk}",
                                          reason="Administrator confirmed an authenticator and received recovery codes.")
            else:
                messages.error(request, "Invalid or reused authenticator code. Wait for a new code and try again.")
                return redirect("mfa_setup")
        remember_mfa(request, device)
        return recovery_response(request, codes)
    messages.error(request, "Enter a valid authenticator code.")
    return redirect("mfa_setup")


@login_required
@sensitive_post_parameters("token")
def mfa_challenge(request):
    admin_account(request)
    if not AdminMFADevice.objects.filter(user=request.user, confirmed=True).exists():
        return redirect("mfa_setup")
    form = MFAChallengeForm(request.POST or None)
    if request.method == "POST":
        if security_limited(request, "mfa_challenge"):
            return HttpResponse("Too many second-factor attempts. Try again in 15 minutes.", status=429)
        if form.is_valid():
            device = verify_factor(request.user, form.cleaned_data["token"])
            if device:
                remember_mfa(request, device)
                return redirect(safe_destination(request))
            form.add_error("token", "Invalid, reused, or temporarily locked code. Wait for a new code or use a recovery code.")
    return render(request, "registration/mfa_challenge.html", {"form": form})


@login_required
def mfa_manage(request):
    admin_account(request)
    if not mfa_session_valid(request):
        return redirect("mfa_challenge")
    device = request.user.otp_device
    return render(request, "registration/mfa_manage.html", {"remaining": device.recovery_codes.count(), "form": MFARecoveryForm()})


@login_required
@require_POST
@sensitive_post_parameters("password", "token")
@sensitive_variables()
def mfa_recovery_regenerate(request):
    admin_account(request)
    if not mfa_session_valid(request):
        raise PermissionDenied
    if security_limited(request, "mfa_recovery_regeneration"):
        return HttpResponse("Too many recovery-code requests. Try again in 15 minutes.", status=429)
    form = MFARecoveryForm(request.POST)
    if form.is_valid() and request.user.check_password(form.cleaned_data["password"]):
        with transaction.atomic():
            device = verify_factor(request.user, form.cleaned_data["token"])
            if device:
                codes = generate_recovery_codes(device)
                AuditEvent.objects.create(actor=request.user, action="admin_mfa_recovery_regenerated", target=f"user:{request.user.pk}",
                                          reason="Administrator reauthenticated with password and a second factor to regenerate recovery codes.")
            else:
                device = None
        if device:
            remember_mfa(request, device)
            return recovery_response(request, codes)
    messages.error(request, "Recovery codes were not changed. Check your password and supply a fresh second factor.")
    return redirect("mfa_manage")


@sensitive_variables()
def recovery_response(request, codes):
    return render(request, "registration/mfa_recovery_codes.html", {"codes": codes, "continue_url": safe_destination(request)})


def member_account(request):
    if not request.user.is_active or not request.user.email_verified or request.user.is_staff or request.user.is_superuser:
        raise PermissionDenied


@login_required
@sensitive_post_parameters("code")
@sensitive_variables()
def email_mfa_challenge(request):
    member_account(request)
    enrolling = request.session.get("email_mfa_enrolling") and not request.user.email_mfa_enabled
    if not request.user.email_mfa_enabled and not enrolling:
        return redirect("email_mfa_manage")
    if email_mfa_session_valid(request, request.user) and not enrolling:
        return redirect(safe_destination(request))
    form = EmailMFAForm(request.POST or None)
    if request.method == "POST":
        if security_limited(request, "email_mfa_verify"):
            return HttpResponse("Too many sign-in code attempts. Try again in 15 minutes.", status=429)
        if form.is_valid():
            with transaction.atomic():
                user = get_user_model().objects.select_for_update().get(pk=request.user.pk)
                accepted = verify_email_factor(request, form.cleaned_data["code"])
                if accepted and enrolling:
                    user.email_mfa_enabled = True
                    user.session_version += 1
                    user.save(update_fields=["email_mfa_enabled", "session_version"])
                    request.user = user
                    update_session_auth_hash(request, user)
                    request.session["email_mfa_auth"] = user.get_session_auth_hash()
                    request.session.pop("email_mfa_enrolling", None)
                    AuditEvent.objects.create(actor=user, action="email_mfa_enabled", target=f"user:{user.pk}",
                                              reason="Account holder confirmed password and email factor to enable MFA.")
            if accepted:
                if enrolling:
                    messages.success(request, "Email MFA is now enabled.")
                    return redirect("email_mfa_manage")
                return redirect(safe_destination(request))
            form.add_error("code", "Invalid, expired, or already used code. Request a new code if needed.")
    return render(request, "registration/email_mfa.html", {"form": form, "debug_email_mfa": settings.DEBUG})


@login_required
@require_POST
def email_mfa_send(request):
    member_account(request)
    if not request.user.email_mfa_enabled and not request.session.get("email_mfa_enrolling"):
        return redirect("email_mfa_manage")
    if email_mfa_session_valid(request, request.user):
        return redirect(safe_destination(request))
    result = send_email_factor(request)
    if result == "limited":
        return HttpResponse("Too many sign-in emails. Try again in 15 minutes.", status=429)
    if result == "sent":
        messages.success(request, "Sign-in code sent. Check your email.")
    else:
        messages.error(request, "Email delivery is temporarily unavailable. Try again later.")
    return redirect("email_mfa_challenge")


@login_required
@sensitive_post_parameters("password")
@sensitive_variables()
def email_mfa_manage(request):
    member_account(request)
    if request.user.email_mfa_enabled and not email_mfa_session_valid(request, request.user):
        return redirect("email_mfa_challenge")
    form = MemberSecurityForm(request.POST or None)
    if request.method == "POST":
        if security_limited(request, "email_mfa_settings"):
            return HttpResponse("Too many security-setting attempts. Try again in 15 minutes.", status=429)
        action = request.POST.get("action")
        if action not in ("enable", "disable"):
            return HttpResponseBadRequest("Invalid security-setting action.")
        if form.is_valid():
            if not request.user.check_password(form.cleaned_data["password"]):
                form.add_error("password", "Incorrect password.")
            elif action == "enable" and not request.user.email_mfa_enabled:
                request.session["email_mfa_enrolling"] = True
                result = send_email_factor(request)
                if result == "sent":
                    messages.success(request, "Check your email to confirm enabling MFA.")
                    return redirect("email_mfa_challenge")
                request.session.pop("email_mfa_enrolling", None)
                if result == "limited":
                    return HttpResponse("Too many sign-in emails. Try again in 15 minutes.", status=429)
                form.add_error(None, "Email delivery is temporarily unavailable. MFA was not enabled.")
            elif action == "disable" and request.user.email_mfa_enabled:
                with transaction.atomic():
                    user = get_user_model().objects.select_for_update().get(pk=request.user.pk)
                    user.email_mfa_enabled = False
                    user.session_version += 1
                    user.save(update_fields=["email_mfa_enabled", "session_version"])
                    EmailMFAChallenge.objects.filter(user=user).delete()
                    AuditEvent.objects.create(actor=user, action="email_mfa_disabled", target=f"user:{user.pk}",
                                              reason="Account holder confirmed password in an MFA-verified session to disable email MFA.")
                request.user = user
                update_session_auth_hash(request, user)
                for key in ("email_mfa_verified_at", "email_mfa_auth", "email_mfa_enrolling", "email_mfa_challenge"):
                    request.session.pop(key, None)
                messages.success(request, "Email MFA is now disabled.")
                return redirect("email_mfa_manage")
    return render(request, "registration/email_mfa_manage.html", {"form": form})
