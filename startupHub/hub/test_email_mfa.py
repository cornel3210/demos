import re
import time
from datetime import timedelta
from unittest.mock import patch
from django.contrib.auth import get_user_model
from django.core import mail
from django.test import Client, TestCase, override_settings
from django.utils import timezone
from .models import AuditEvent, EmailMFAChallenge
from .test_helpers import force_authenticated

PASSWORD = "Strong-email-mfa-test-password-753!"
SETTINGS = "/accounts/security/"
CHALLENGE = "/accounts/email-mfa/"
SEND = "/accounts/email-mfa/send/"


@override_settings(EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend")
class EmailMFATests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.user = get_user_model().objects.create_user("emailfactor", "emailfactor@example.com", PASSWORD, email_verified=True)
        cls.admin = get_user_model().objects.create_superuser("emailfactor_admin", "adminfactor@example.com", PASSWORD, email_verified=True)
        cls.unverified = get_user_model().objects.create_user("unverifiedfactor", "unverifiedfactor@example.com", PASSWORD)

    def code(self):
        return re.search(r"sign-in code is: ([0-9]{8})", mail.outbox[-1].body).group(1)

    def enable(self):
        self.client.force_login(self.user)
        self.assertRedirects(self.client.post(SETTINGS, {"action": "enable", "password": PASSWORD}), CHALLENGE)
        return self.code()

    def confirmed(self):
        code = self.enable()
        self.assertRedirects(self.client.post(CHALLENGE, {"code": code}), SETTINGS)
        self.user.refresh_from_db()

    def login(self, client=None):
        client = client or self.client
        return client.post("/accounts/login/", {"username": self.user.username, "password": PASSWORD})

    def test_default_is_off_and_login_does_not_send_code(self):
        self.assertFalse(self.user.email_mfa_enabled)
        self.assertRedirects(self.login(), "/dashboard/")
        self.assertEqual(len(mail.outbox), 0)
        self.assertContains(self.client.get(SETTINGS), "Email MFA is disabled")
        self.assertFalse(EmailMFAChallenge.objects.exists())

    def test_enable_requires_password_and_email_code_and_revokes_other_sessions(self):
        other = Client()
        other.force_login(self.user)
        self.client.force_login(self.user)
        self.assertEqual(self.client.get(SETTINGS).status_code, 200)
        self.assertFalse(EmailMFAChallenge.objects.exists())
        self.assertContains(self.client.post(SETTINGS, {"action": "enable", "password": "wrong"}), "Incorrect password")
        self.assertEqual(len(mail.outbox), 0)
        code = self.enable()
        self.user.refresh_from_db()
        self.assertFalse(self.user.email_mfa_enabled)
        row = EmailMFAChallenge.objects.get()
        self.assertNotIn(code, row.code_digest)
        self.assertNotIn(code, str(dict(self.client.session)))
        self.assertRedirects(self.client.post(CHALLENGE, {"code": code}), SETTINGS)
        self.user.refresh_from_db()
        self.assertTrue(self.user.email_mfa_enabled)
        self.assertEqual(self.client.get("/dashboard/").status_code, 200)
        self.assertRedirects(other.get("/dashboard/"), "/accounts/login/?next=/dashboard/")
        self.assertTrue(AuditEvent.objects.filter(action="email_mfa_enabled").exists())

    def test_enabled_login_sends_code_gates_mutations_and_preserves_destination(self):
        self.confirmed()
        self.client.logout()
        self.assertRedirects(self.client.post("/accounts/login/?next=/inbox/", {
            "username": self.user.username, "password": PASSWORD,
        }), CHALLENGE)
        code = self.code()
        self.assertEqual(self.client.post("/startups/new/", {}).status_code, 403)
        self.assertRedirects(self.client.post(CHALLENGE, {"code": code}), "/inbox/")
        self.assertEqual(self.client.get("/dashboard/").status_code, 200)

    def test_resend_invalidates_previous_code_without_enabling_mfa(self):
        with patch("hub.email_mfa.secrets.randbelow", side_effect=[12345678, 87654321]):
            first = self.enable()
            self.assertEqual(self.client.get(SEND).status_code, 405)
            self.assertRedirects(self.client.post(SEND), CHALLENGE)
            second = self.code()
        self.assertContains(self.client.post(CHALLENGE, {"code": first}), "Invalid, expired")
        self.assertRedirects(self.client.post(CHALLENGE, {"code": second}), SETTINGS)

    def test_expired_code_is_rejected(self):
        code = self.enable()
        EmailMFAChallenge.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
        self.assertContains(self.client.post(CHALLENGE, {"code": code}), "Invalid, expired")
        self.user.refresh_from_db()
        self.assertFalse(self.user.email_mfa_enabled)

    def test_code_cannot_be_reused_or_used_by_another_session(self):
        self.confirmed()
        self.client.logout()
        self.login()
        code = self.code()
        other = Client()
        other.force_login(self.user)
        self.assertContains(other.post(CHALLENGE, {"code": code}), "Invalid, expired")
        self.assertRedirects(self.client.post(CHALLENGE, {"code": code}), "/dashboard/")
        self.client.logout()
        self.login()
        self.assertContains(self.client.post(CHALLENGE, {"code": code}), "Invalid, expired")

    def test_verification_and_resend_have_shared_account_limits(self):
        self.enable()
        for index in range(5):
            self.assertEqual(self.client.post(CHALLENGE, {"code": "bad"}, REMOTE_ADDR=f"192.0.2.{index}").status_code, 200)
        self.assertEqual(self.client.post(CHALLENGE, {"code": self.code()}, REMOTE_ADDR="198.51.100.1").status_code, 429)
        for _ in range(2):
            self.assertEqual(self.client.post(SEND).status_code, 302)
        self.assertEqual(self.client.post(SEND, REMOTE_ADDR="198.51.100.2").status_code, 429)

    def test_device_attempt_limit_persists_across_request_throttle_windows(self):
        code = self.enable()
        EmailMFAChallenge.objects.update(attempts=5)
        self.assertContains(self.client.post(CHALLENGE, {"code": code}), "Invalid, expired")
        self.assertFalse(EmailMFAChallenge.objects.get().consumed)

    def test_expired_mfa_session_requires_a_new_email_factor(self):
        self.confirmed()
        session = self.client.session
        session["email_mfa_verified_at"] = time.time() - 43201
        session.save()
        self.assertRedirects(self.client.get("/dashboard/"), CHALLENGE)
        self.assertEqual(self.client.post(SETTINGS, {"action": "disable", "password": PASSWORD}).status_code, 403)

    def test_disable_requires_password_and_verified_session_and_revokes_others(self):
        self.confirmed()
        other = Client()
        other.force_login(self.user)
        self.assertContains(self.client.post(SETTINGS, {"action": "disable", "password": "wrong"}), "Incorrect password")
        self.assertRedirects(self.client.post(SETTINGS, {"action": "disable", "password": PASSWORD}), SETTINGS)
        self.user.refresh_from_db()
        self.assertFalse(self.user.email_mfa_enabled)
        self.assertFalse(EmailMFAChallenge.objects.exists())
        self.assertRedirects(other.get("/dashboard/"), "/accounts/login/?next=/dashboard/")
        self.client.logout()
        before = len(mail.outbox)
        self.assertRedirects(self.login(), "/dashboard/")
        self.assertEqual(len(mail.outbox), before)
        self.assertTrue(AuditEvent.objects.filter(action="email_mfa_disabled").exists())

    def test_email_failure_does_not_enable_mfa_or_leave_valid_challenge(self):
        self.client.force_login(self.user)
        with patch("hub.email_mfa.send_mail", side_effect=OSError("Email unavailable")):
            self.assertContains(self.client.post(SETTINGS, {"action": "enable", "password": PASSWORD}), "MFA was not enabled")
        self.user.refresh_from_db()
        self.assertFalse(self.user.email_mfa_enabled)
        self.assertFalse(EmailMFAChallenge.objects.exists())
        self.assertNotIn("email_mfa_enrolling", self.client.session)

    def test_enabled_login_fails_closed_when_email_delivery_fails(self):
        self.confirmed()
        self.client.logout()
        with patch("hub.email_mfa.send_mail", side_effect=OSError("Email unavailable")):
            self.assertRedirects(self.login(), CHALLENGE)
        self.assertRedirects(self.client.get("/dashboard/"), CHALLENGE)
        self.assertNotIn("email_mfa_challenge", self.client.session)

    def test_member_settings_cannot_disable_administrator_mfa(self):
        force_authenticated(self.client, self.admin)
        self.assertEqual(self.client.get(SETTINGS).status_code, 403)
        self.assertEqual(self.client.post(SETTINGS, {"action": "disable", "password": PASSWORD}).status_code, 403)

    def test_challenge_headers_and_untrusted_destination(self):
        self.confirmed()
        self.client.logout()
        self.login()
        response = self.client.get(CHALLENGE)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertIn("form-action 'self'", response.headers["Content-Security-Policy"])
        session = self.client.session
        session["security_next"] = "https://untrusted.example/"
        session.save()
        self.assertRedirects(self.client.post(CHALLENGE, {"code": self.code()}), "/dashboard/")

    def test_csrf_role_and_verification_boundaries(self):
        browser = Client(enforce_csrf_checks=True)
        browser.force_login(self.user)
        for path in [SETTINGS, CHALLENGE, SEND]:
            self.assertEqual(browser.post(path, {"password": PASSWORD, "action": "enable", "code": "12345678"}).status_code, 403)
        self.client.force_login(self.admin)
        for path in [CHALLENGE, SEND]:
            self.assertEqual(self.client.post(path, {"code": "12345678"}).status_code, 403)
        self.client.force_login(self.unverified)
        self.assertRedirects(self.client.get(SETTINGS), "/accounts/email/")
        self.assertEqual(self.client.post(SETTINGS, {"action": "enable", "password": PASSWORD}).status_code, 403)

    def test_email_or_password_change_invalidates_mfa_session(self):
        self.confirmed()
        self.user.set_password("Different-email-factor-password-273!")
        self.user.save(update_fields=["password"])
        self.assertEqual(self.client.get("/dashboard/").status_code, 302)
        self.client.force_login(self.user)
        self.assertRedirects(self.client.get("/dashboard/"), CHALLENGE)
        self.user.email = "changedfactor@example.com"
        self.user.save(update_fields=["email"])
        self.client.force_login(self.user)
        self.assertRedirects(self.client.get(CHALLENGE), "/accounts/email/")
