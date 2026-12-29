import time
from django.contrib.auth import get_user_model, logout
from django.http import HttpResponse, HttpResponseForbidden
from .models import AuditEvent
from .security import authentication_limited
from django.conf import settings
from django.shortcuts import redirect
from django_otp import DEVICE_ID_SESSION_KEY
from .mfa import mfa_session_valid
from .models import AdminMFADevice
from .email_mfa import email_mfa_session_valid


class AccountSecurityMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        user = getattr(request, "support_actor", request.user)
        if not user.is_authenticated:
            return self.get_response(request)
        allowed = request.path.startswith(("/accounts/email/", "/accounts/password/reset/")) or request.path in (
            "/accounts/login/", "/accounts/logout/", "/admin/login/", "/admin/logout/", "/support/stop/",
        )
        if not user.email_verified and not allowed:
            return self.block(request, "email_pending")
        if user.email_verified and user.email_mfa_enabled and not user.is_staff and not user.is_superuser and not allowed and request.path not in ("/accounts/email-mfa/", "/accounts/email-mfa/send/"):
            if not email_mfa_session_valid(request, user):
                return self.block(request, "email_mfa_challenge")
        if (user.is_staff or user.is_superuser) and user.email_verified and not allowed and not request.path.startswith("/accounts/mfa/"):
            if not mfa_session_valid(request, user):
                request.session.pop(DEVICE_ID_SESSION_KEY, None)
                request.session.pop("mfa_verified_at", None)
                route = "mfa_challenge" if AdminMFADevice.objects.filter(user=user, confirmed=True).exists() else "mfa_setup"
                return self.block(request, route)
        return self.get_response(request)

    def block(self, request, route):
        if request.method not in ("GET", "HEAD", "OPTIONS"):
            return HttpResponseForbidden("Complete email verification and administrator MFA before performing this action.")
        request.session["security_next"] = request.get_full_path()[:2000]
        return redirect(route)


class SecurityHeadersMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; style-src 'self'; script-src 'self'; "
            "img-src 'self' data:; font-src 'self'; object-src 'none'; "
            "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
        )
        user = getattr(request, "user", None)
        if (user and user.is_authenticated) or getattr(request, "support_session_seen", False) or request.path.startswith(("/accounts/", "/admin/", "/support/")):
            response.headers["Cache-Control"] = "no-store"
        return response


class SupportMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        request.impersonating = False
        target_id = request.session.get("support_target")
        actor_id = request.session.get("_auth_user_id")
        expires = request.session.get("support_expires", 0)
        request.support_session_seen = bool(target_id)
        if request.user.is_authenticated and not request.user.is_active:
            logout(request)
        if request.path == "/admin/login/" and request.method == "POST" and authentication_limited(request):
            return HttpResponse("Too many login attempts. Try again in 15 minutes.", status=429)
        if target_id:
            actor = request.user
            target = get_user_model().objects.filter(pk=target_id, is_active=True, is_staff=False, is_superuser=False).first()
            valid = actor.is_authenticated and actor.is_active and actor.is_staff and actor.email_verified and mfa_session_valid(request, actor) and target
            expired = time.time() >= expires
            if not valid or expired:
                audit_actor = actor if actor.is_authenticated else get_user_model().objects.filter(pk=actor_id).first()
                AuditEvent.objects.create(
                    actor=audit_actor,
                    action="impersonation_expired" if expired else "impersonation_revoked",
                    target=f"user:{target_id}", reason="Support session ended automatically.",
                )
                for key in ["support_target", "support_expires"]:
                    request.session.pop(key, None)
                if request.path == "/support/stop/" and request.method == "POST" and actor.is_authenticated and actor.is_staff:
                    request.support_actor = actor
                    request.support_target_id = target_id
                elif request.method not in ("GET", "HEAD", "OPTIONS"):
                    return HttpResponseForbidden("Support session ended. Reload as yourself before performing an action.")
            else:
                request.support_actor = actor
                request.user = target
                request.impersonating = True
                request.support_target_id = target_id
                forbidden = request.path.startswith(("/admin/", "/moderation/", "/inbox/", "/connections/", "/notifications/", "/accounts/")) or request.path == "/profile/edit/"
                stopping = request.path == "/support/stop/" and request.method == "POST"
                if not stopping and (forbidden or request.method not in ("GET", "HEAD", "OPTIONS")):
                    return HttpResponseForbidden("Support impersonation is read-only; private messages and account operations are unavailable.")
        return self.get_response(request)
