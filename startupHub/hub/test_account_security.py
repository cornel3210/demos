import io
import time
from datetime import timedelta
from unittest.mock import patch
from cryptography.fernet import Fernet
from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.core import mail, signing
from django.core.management import call_command, CommandError
from django.test import Client, RequestFactory, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode
from django_otp import DEVICE_ID_SESSION_KEY
from django.views.debug import SafeExceptionReporterFilter
from . import security_views
from .crypto import decrypt_secret
from .email_verification import verification_token
from .mfa import generate_recovery_codes, recovery_digest, verify_factor
from .models import AdminMFADevice, AuditEvent, MFARecoveryCode, Profile, Startup
from .test_helpers import force_authenticated, make_mfa_device, token_for

PASSWORD = "Strong-account-security-test-password-628!"
REASON = "Operator verified the administrator identity for recovery."


@override_settings(EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend")
class EmailVerificationTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.user = get_user_model().objects.create_user("verify_member", "verify@example.com", PASSWORD)
        cls.other = get_user_model().objects.create_user("verify_other", "other@example.com", PASSWORD)

    def link(self):
        return reverse("email_verify", args=[verification_token(self.user)])

    def test_registration_sends_verification_without_granting_participation(self):
        response = self.client.post("/accounts/register/", {
            "username": "new_verified", "name": "New Member", "email": "new@example.com",
            "password1": PASSWORD, "password2": PASSWORD, "email_verified": "true", "is_staff": "true",
        })
        self.assertRedirects(response, "/accounts/email/")
        user = get_user_model().objects.get(username="new_verified")
        self.assertFalse(user.email_verified)
        self.assertFalse(user.is_staff)
        self.assertEqual(len(mail.outbox), 1)
        self.assertIn("/accounts/email/verify/", mail.outbox[0].body)
        self.assertRedirects(self.client.get("/dashboard/"), "/accounts/email/")
        self.assertEqual(self.client.post("/startups/new/", {}).status_code, 403)
        self.assertNotContains(Client().get("/members/"), "New Member")

    def test_verification_get_is_readonly_and_post_is_one_time(self):
        path = self.link()
        self.assertEqual(self.client.get(path).status_code, 200)
        self.user.refresh_from_db()
        self.assertFalse(self.user.email_verified)
        self.assertFalse(AuditEvent.objects.exists())
        self.assertRedirects(self.client.post(path), "/accounts/login/")
        self.user.refresh_from_db()
        self.assertTrue(self.user.email_verified)
        self.assertEqual(AuditEvent.objects.get(action="email_verified").actor, self.user)
        self.assertEqual(self.client.post(path).status_code, 400)

    def test_verification_requires_csrf_and_preserves_only_current_session(self):
        previous = Client()
        previous.force_login(self.user)
        browser = Client(enforce_csrf_checks=True)
        browser.force_login(self.user)
        path = self.link()
        self.assertEqual(browser.post(path).status_code, 403)
        response = browser.get(path)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        token = browser.cookies["csrftoken"].value
        self.assertRedirects(browser.post(path, {"csrfmiddlewaretoken": token}), "/dashboard/")
        self.assertEqual(browser.get("/dashboard/").status_code, 200)
        self.assertEqual(previous.get("/dashboard/").status_code, 302)

    def test_expired_tampered_wrong_account_and_wrong_purpose_links_fail(self):
        with patch("django.core.signing.time.time", return_value=time.time() - settings.EMAIL_VERIFICATION_TIMEOUT - 1):
            expired = self.link()
        self.assertEqual(self.client.get(expired).status_code, 400)
        self.assertEqual(self.client.get(self.link().rstrip("/") + "tampered/").status_code, 400)
        wrong_purpose = signing.dumps({"uid": self.user.pk, "proof": "wrong"}, salt="another-purpose")
        self.assertEqual(self.client.get(reverse("email_verify", args=[wrong_purpose])).status_code, 400)
        self.client.force_login(self.other)
        self.assertEqual(self.client.post(self.link()).status_code, 403)
        self.user.refresh_from_db()
        self.assertFalse(self.user.email_verified)

    def test_address_change_invalidates_verification_tokens_and_sessions(self):
        path = self.link()
        self.client.post(path)
        self.user.refresh_from_db()
        self.client.force_login(self.user)
        self.user.email = "changed@example.com"
        self.user.save(update_fields=["email"])
        self.user.refresh_from_db()
        self.assertFalse(self.user.email_verified)
        self.assertEqual(self.client.get("/dashboard/").status_code, 302)
        self.assertEqual(Client().post(path).status_code, 400)

    def test_resend_is_authenticated_post_only_and_rate_limited(self):
        self.assertEqual(self.client.post("/accounts/email/resend/").status_code, 302)
        self.client.force_login(self.user)
        self.assertEqual(self.client.get("/accounts/email/resend/").status_code, 405)
        for _ in range(3):
            self.assertEqual(self.client.post("/accounts/email/resend/").status_code, 302)
        self.assertEqual(self.client.post("/accounts/email/resend/").status_code, 429)
        self.assertEqual(len(mail.outbox), 3)

    def test_delivery_failure_leaves_account_unverified_and_recoverable(self):
        with patch("hub.email_verification.send_mail", side_effect=OSError("Email unavailable")):
            response = self.client.post("/accounts/register/", {
                "username": "delivery_failed", "name": "Delivery Member", "email": "delivery@example.com",
                "password1": PASSWORD, "password2": PASSWORD,
            }, follow=True)
        self.assertContains(response, "email delivery is temporarily unavailable")
        self.assertFalse(get_user_model().objects.get(username="delivery_failed").email_verified)

    def test_unverified_accounts_cannot_expose_public_listings(self):
        Profile.objects.create(user=self.user, name="Unverified Founder")
        startup = Startup.objects.create(owner=self.user, name="Unverified Startup", tagline="Not discoverable",
                                         description="A startup whose owner has not verified their email.",
                                         sector="SaaS", stage="MVP", location="Remote", status="approved")
        self.assertNotContains(self.client.get("/startups/"), startup.name)
        self.assertEqual(self.client.get(reverse("startup_detail", args=[startup.pk])).status_code, 404)
        self.assertNotContains(self.client.get("/members/"), "Unverified Founder")


class AdminMFATests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.admin = get_user_model().objects.create_superuser("mfa_admin", "mfa_admin@example.com", PASSWORD, email_verified=True)
        cls.member = get_user_model().objects.create_user("mfa_member", "mfa_member@example.com", PASSWORD, email_verified=True)
        cls.unverified = get_user_model().objects.create_superuser("unverified_admin", "unverified_admin@example.com", PASSWORD)

    def password_session(self):
        self.client.force_login(self.admin)

    def pending_device(self):
        self.password_session()
        self.assertEqual(self.client.post("/accounts/mfa/setup/", {"password": PASSWORD}).status_code, 302)
        return AdminMFADevice.objects.get(user=self.admin)

    def test_password_alone_cannot_access_any_admin_functionality(self):
        self.password_session()
        for path in ["/admin/", "/admin/hub/user/", "/moderation/", "/dashboard/", "/accounts/password/change/"]:
            self.assertRedirects(self.client.get(path), "/accounts/mfa/setup/")
        self.assertEqual(self.client.post("/moderation/user/1/", {"action": "activate", "reason": REASON}).status_code, 403)
        self.assertFalse(AuditEvent.objects.exists())

    def test_email_verification_precedes_admin_enrollment(self):
        self.client.force_login(self.unverified)
        self.assertRedirects(self.client.get("/accounts/mfa/setup/"), "/accounts/email/")
        self.assertEqual(self.client.post("/accounts/mfa/setup/", {"password": PASSWORD}).status_code, 403)
        self.assertFalse(AdminMFADevice.objects.exists())

    def test_nonadmins_cannot_enroll_or_access_admin_mfa_endpoints(self):
        self.client.force_login(self.member)
        for path in ["/accounts/mfa/", "/accounts/mfa/setup/", "/accounts/mfa/qr/", "/accounts/mfa/challenge/"]:
            self.assertEqual(self.client.get(path).status_code, 403)
        self.assertEqual(self.client.post("/accounts/mfa/confirm/", {"token": "123456"}).status_code, 403)

    def test_enrollment_get_is_readonly_and_requires_password_reauthentication(self):
        self.password_session()
        self.assertEqual(self.client.get("/accounts/mfa/setup/").status_code, 200)
        self.assertFalse(AdminMFADevice.objects.exists())
        self.assertContains(self.client.post("/accounts/mfa/setup/", {"password": "wrong"}), "Incorrect administrator password")
        self.assertFalse(AdminMFADevice.objects.exists())
        self.assertEqual(self.client.get("/accounts/mfa/qr/").status_code, 403)

    def test_enrollment_encrypts_secret_confirms_totp_and_displays_recovery_once(self):
        device = self.pending_device()
        self.assertFalse(device.confirmed)
        self.assertNotIn(device.key, device.encrypted_key)
        self.assertContains(self.client.get("/accounts/mfa/setup/"), device.key)
        qr = self.client.get("/accounts/mfa/qr/")
        self.assertEqual(qr.status_code, 200)
        self.assertEqual(qr.headers["Content-Type"], "image/svg+xml")
        self.assertEqual(qr.headers["Cache-Control"], "no-store")
        self.assertNotIn(device.key.encode(), qr.content)
        token = token_for(device)
        old_session = self.client.session.session_key
        response = self.client.post("/accounts/mfa/confirm/", {"token": token})
        self.assertEqual(response.status_code, 200)
        codes = response.context["codes"]
        self.assertEqual(len(codes), 10)
        self.assertNotEqual(old_session, self.client.session.session_key)
        device.refresh_from_db()
        self.assertTrue(device.confirmed)
        self.assertEqual(device.recovery_codes.count(), 10)
        for code in codes:
            self.assertNotIn(code, str(dict(self.client.session)))
            self.assertTrue(device.recovery_codes.filter(digest=recovery_digest(code)).exists())
        self.assertEqual(self.client.get("/moderation/").status_code, 200)
        self.assertEqual(self.client.get("/accounts/mfa/qr/").status_code, 403)
        self.assertNotContains(self.client.get("/accounts/mfa/", follow=True), device.key)
        replay = self.client.post("/accounts/mfa/confirm/", {"token": token})
        self.assertEqual(replay.status_code, 400)
        self.assertEqual(device.recovery_codes.count(), 10)

    def test_unconfirmed_and_foreign_device_session_ids_are_rejected(self):
        own = self.pending_device()
        other = make_mfa_device(self.unverified)
        for device in [own, other]:
            session = self.client.session
            session[DEVICE_ID_SESSION_KEY] = device.persistent_id
            session["mfa_verified_at"] = time.time()
            session.save()
            self.assertRedirects(self.client.get("/moderation/"), "/accounts/mfa/setup/")

    def test_expired_enrollment_cannot_confirm_or_disclose_seed(self):
        device = self.pending_device()
        AdminMFADevice.objects.filter(pk=device.pk).update(created_at=timezone.now() - timedelta(minutes=11))
        self.assertEqual(self.client.get("/accounts/mfa/qr/").status_code, 403)
        self.assertNotContains(self.client.get("/accounts/mfa/setup/"), device.key)
        self.assertEqual(self.client.post("/accounts/mfa/confirm/", {"token": token_for(device)}).status_code, 400)
        device.refresh_from_db()
        self.assertFalse(device.confirmed)

    def test_totp_challenge_is_single_use_and_restores_safe_destination(self):
        device = make_mfa_device(self.admin)
        self.password_session()
        self.assertRedirects(self.client.get("/moderation/"), "/accounts/mfa/challenge/")
        token = token_for(device)
        self.assertRedirects(self.client.post("/accounts/mfa/challenge/", {"token": token}), "/moderation/")
        self.client.logout()
        self.password_session()
        self.assertContains(self.client.post("/accounts/mfa/challenge/", {"token": token}), "Invalid, reused")
        self.assertRedirects(self.client.get("/moderation/"), "/accounts/mfa/challenge/")

    def test_invalid_factors_are_audited_and_limited_per_account_across_addresses(self):
        make_mfa_device(self.admin)
        self.password_session()
        for index in range(5):
            self.assertEqual(self.client.post("/accounts/mfa/challenge/", {"token": "not-a-code"},
                                              REMOTE_ADDR=f"192.0.2.{index + 1}").status_code, 200)
        response = self.client.post("/accounts/mfa/challenge/", {"token": "not-a-code"}, REMOTE_ADDR="198.51.100.1")
        self.assertEqual(response.status_code, 429)
        self.assertNotIn("mfa_verified_at", self.client.session)
        self.assertTrue(AuditEvent.objects.filter(action="admin_mfa_failed", actor=self.admin).exists())

    def test_mfa_session_expiry_requires_new_factor_not_only_password(self):
        force_authenticated(self.client, self.admin)
        session = self.client.session
        session["mfa_verified_at"] = time.time() - settings.ADMIN_MFA_SESSION_SECONDS - 1
        session.save()
        self.assertRedirects(self.client.get("/admin/"), "/accounts/mfa/challenge/")
        self.assertNotIn(DEVICE_ID_SESSION_KEY, self.client.session)

    def test_mfa_cannot_redirect_to_untrusted_destination(self):
        device = make_mfa_device(self.admin)
        self.password_session()
        session = self.client.session
        session["security_next"] = "https://untrusted.example/admin/"
        session.save()
        self.assertRedirects(self.client.post("/accounts/mfa/challenge/", {"token": token_for(device)}), "/dashboard/")

    def test_recovery_code_is_hashed_consumed_once_and_audited(self):
        device = make_mfa_device(self.admin)
        codes = generate_recovery_codes(device)
        self.password_session()
        self.assertRedirects(self.client.post("/accounts/mfa/challenge/", {"token": codes[0]}), "/dashboard/")
        self.assertEqual(device.recovery_codes.count(), 9)
        self.assertTrue(AuditEvent.objects.filter(action="admin_mfa_recovery_used", actor=self.admin).exists())
        self.client.logout()
        self.password_session()
        self.assertContains(self.client.post("/accounts/mfa/challenge/", {"token": codes[0]}), "Invalid, reused")
        self.assertEqual(device.recovery_codes.count(), 9)

    def test_recovery_regeneration_requires_password_and_fresh_factor(self):
        force_authenticated(self.client, self.admin)
        device = AdminMFADevice.objects.get(user=self.admin)
        previous = generate_recovery_codes(device)
        digests = set(device.recovery_codes.values_list("digest", flat=True))
        self.client.post("/accounts/mfa/recovery/", {"password": "wrong", "token": token_for(device)})
        self.assertEqual(set(device.recovery_codes.values_list("digest", flat=True)), digests)
        response = self.client.post("/accounts/mfa/recovery/", {"password": PASSWORD, "token": token_for(device)})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.context["codes"]), 10)
        self.assertTrue(digests.isdisjoint(set(device.recovery_codes.values_list("digest", flat=True))))
        self.assertTrue(AuditEvent.objects.filter(action="admin_mfa_recovery_regenerated").exists())
        fresh = Client()
        fresh.force_login(self.admin)
        self.assertContains(fresh.post("/accounts/mfa/challenge/", {"token": previous[0]}), "Invalid, reused")

    def test_enrollment_confirmation_and_challenge_require_csrf(self):
        device = make_mfa_device(self.admin)
        browser = Client(enforce_csrf_checks=True)
        browser.force_login(self.admin)
        for path, data in [
            ("/accounts/mfa/setup/", {"password": PASSWORD}),
            ("/accounts/mfa/confirm/", {"token": token_for(device)}),
            ("/accounts/mfa/challenge/", {"token": token_for(device)}),
        ]:
            self.assertEqual(browser.post(path, data).status_code, 403)
        browser.get("/accounts/mfa/challenge/")
        csrf = browser.cookies["csrftoken"].value
        self.assertEqual(browser.post("/accounts/mfa/challenge/", {"token": token_for(device), "csrfmiddlewaretoken": csrf}).status_code, 302)

    def test_password_reset_does_not_remove_or_bypass_mfa(self):
        device = make_mfa_device(self.admin)
        uid = urlsafe_base64_encode(force_bytes(self.admin.pk))
        path = reverse("password_reset_confirm", kwargs={"uidb64": uid, "token": default_token_generator.make_token(self.admin)})
        response = self.client.get(path)
        new_password = "New-strong-MFA-password-682!"
        self.client.post(response.url, {"new_password1": new_password, "new_password2": new_password})
        self.assertTrue(AdminMFADevice.objects.get(pk=device.pk).confirmed)
        self.client.post("/accounts/login/", {"username": self.admin.username, "password": new_password})
        self.assertRedirects(self.client.get("/moderation/"), "/accounts/mfa/challenge/")

    def test_operator_recovery_revokes_sessions_and_requires_reenrollment(self):
        force_authenticated(self.client, self.admin)
        device = AdminMFADevice.objects.get(user=self.admin)
        generate_recovery_codes(device)
        call_command("reset_admin_mfa", self.admin.username, reason=REASON, stdout=io.StringIO())
        self.assertFalse(AdminMFADevice.objects.filter(user=self.admin).exists())
        self.assertFalse(MFARecoveryCode.objects.exists())
        self.assertEqual(self.client.get("/dashboard/").status_code, 302)
        self.client.post("/accounts/login/", {"username": self.admin.username, "password": PASSWORD})
        self.assertRedirects(self.client.get("/moderation/"), "/accounts/mfa/setup/")
        event = AuditEvent.objects.get(action="admin_mfa_operator_reset")
        self.assertIsNone(event.actor)
        self.assertEqual(event.target, f"user:{self.admin.pk}")
        with self.assertRaises(CommandError):
            call_command("reset_admin_mfa", self.member.username, reason=REASON)

    def test_key_rotation_preserves_devices_and_missing_keys_fail_closed(self):
        device = make_mfa_device(self.admin)
        key = device.key
        token = token_for(device)
        new = Fernet.generate_key().decode("ascii")
        with override_settings(MFA_ENCRYPTION_KEYS=[new]):
            self.assertIsNone(verify_factor(self.admin, token))
        with override_settings(MFA_ENCRYPTION_KEYS=[new] + settings.MFA_ENCRYPTION_KEYS):
            call_command("rotate_mfa_keys", reason="Rotating administrator secret encryption keys safely.", stdout=io.StringIO())
        device.refresh_from_db()
        with override_settings(MFA_ENCRYPTION_KEYS=[new]):
            self.assertEqual(decrypt_secret(device.encrypted_key), key)
        self.assertTrue(AuditEvent.objects.filter(action="admin_mfa_key_rotated").exists())

    def test_encrypted_secrets_and_recovery_digests_are_not_in_admin_inspector(self):
        force_authenticated(self.client, self.admin)
        device = AdminMFADevice.objects.get(user=self.admin)
        codes = generate_recovery_codes(device)
        response = self.client.get(f"/admin/hub/user/{self.admin.pk}/change/")
        self.assertEqual(response.status_code, 200)
        self.assertNotContains(response, device.key)
        self.assertNotContains(response, device.encrypted_key)
        self.assertNotContains(response, recovery_digest(codes[0]))

    @override_settings(DEBUG=False)
    def test_enrollment_password_and_seed_are_masked_in_exception_reports(self):
        request = RequestFactory().post("/accounts/mfa/setup/", {"password": PASSWORD})
        request.user = self.admin
        request.session = {}
        with patch("hub.security_views.AdminMFADevice.objects.create", side_effect=RuntimeError("Simulated enrollment failure")):
            try:
                security_views.mfa_setup(request)
            except RuntimeError as error:
                traceback = error.__traceback__
            else:
                self.fail("The simulated enrollment failure was not raised.")
        reporter_filter = SafeExceptionReporterFilter()
        self.assertNotEqual(reporter_filter.get_post_parameters(request)["password"], PASSWORD)
        while traceback and traceback.tb_frame.f_code.co_name != "mfa_setup":
            traceback = traceback.tb_next
        self.assertIsNotNone(traceback)
        variables = dict(reporter_filter.get_traceback_frame_variables(request, traceback.tb_frame))
        self.assertNotEqual(variables["key"], traceback.tb_frame.f_locals["key"])
