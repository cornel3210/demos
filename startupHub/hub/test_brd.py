import time
from unittest.mock import patch
from django.contrib.auth.base_user import AbstractBaseUser
from django.contrib.auth.models import AnonymousUser
from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.test import Client, RequestFactory, TestCase, override_settings
from django.urls import reverse
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode
from django.views.debug import SafeExceptionReporterFilter
from .models import AuditEvent, Connection, Opportunity, Profile, Report, Startup
from . import views
from .test_helpers import force_authenticated, make_mfa_device

PASSWORD = "Long-safe-BRD-test-password-753!"
NEW_PASSWORD = "Different-safe-BRD-password-284!"
REASON = "Reviewed this item against our community requirements."


class BRDTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        User = get_user_model()
        cls.owner = User.objects.create_user("brdfounder", "brdfounder@example.com", PASSWORD)
        cls.member = User.objects.create_user("brdmember", "brdmember@example.com", PASSWORD)
        cls.admin = User.objects.create_superuser("brdadmin", "brdadmin@example.com", PASSWORD)
        cls.staff = User.objects.create_user("brdstaff", "brdstaff@example.com", PASSWORD, is_staff=True)
        for user in [cls.owner, cls.member, cls.admin, cls.staff]:
            user.email_verified = True
            user.save(update_fields=["email_verified"])
        make_mfa_device(cls.admin)
        make_mfa_device(cls.staff)
        cls.startup = Startup.objects.create(
            owner=cls.owner, name="BRD Startup", tagline="A useful product",
            description="A useful product for people building something meaningful.",
            sector="SaaS", stage="MVP", location="Remote", status="approved",
        )
        cls.opportunity = Opportunity.objects.create(
            startup=cls.startup, title="BRD mentoring request", kind="Mentoring",
            description="Seeking a mentor with experience in product strategy.",
        )

    def moderate(self, kind, pk, action):
        force_authenticated(self.client, self.admin)
        return self.client.post(reverse("moderate", args=[kind, pk]), {"action": action, "reason": REASON})

    def support(self):
        force_authenticated(self.client, self.admin)
        self.client.post(reverse("impersonate", args=[self.member.pk]), {"password": PASSWORD, "reason": REASON})

    def test_profile_get_never_creates_data(self):
        self.client.force_login(self.member)
        self.assertEqual(self.client.get("/profile/edit/").status_code, 200)
        self.assertFalse(Profile.objects.filter(user=self.member).exists())
        self.assertEqual(self.client.post("/profile/edit/", {"name": "New introduction"}).status_code, 302)
        self.assertEqual(Profile.objects.get(user=self.member).name, "New introduction")

    def test_support_cannot_open_profile_settings_or_create_profile(self):
        self.support()
        self.assertEqual(self.client.get("/profile/edit/").status_code, 403)
        self.assertFalse(Profile.objects.filter(user=self.member).exists())
        response = self.client.get("/dashboard/")
        self.assertContains(response, "READ-ONLY SUPPORT VIEW")
        self.assertNotContains(response, 'href="/accounts/password/change/"')
        self.assertNotContains(response, 'href="/profile/edit/"')
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    def test_expired_support_cannot_execute_post_as_original_admin(self):
        self.support()
        session = self.client.session
        session["support_expires"] = time.time() - 1
        session.save()
        response = self.client.post(reverse("moderate", args=["startup", self.startup.pk]),
                                    {"action": "hidden", "reason": REASON})
        self.assertEqual(response.status_code, 403)
        self.startup.refresh_from_db()
        self.assertEqual(self.startup.status, "approved")
        event = AuditEvent.objects.get(action="impersonation_expired")
        self.assertEqual(event.actor, self.admin)
        self.assertEqual(event.target, f"user:{self.member.pk}")
        self.assertNotIn("support_target", self.client.session)

    def test_revoked_support_cannot_execute_post_as_original_admin(self):
        self.support()
        self.member.is_active = False
        self.member.save()
        response = self.client.post(reverse("moderate", args=["startup", self.startup.pk]),
                                    {"action": "hidden", "reason": REASON})
        self.assertEqual(response.status_code, 403)
        self.assertFalse(AuditEvent.objects.filter(action="startup_hidden").exists())

    def test_stop_still_works_when_support_has_expired(self):
        self.support()
        session = self.client.session
        session["support_expires"] = time.time() - 1
        session.save()
        self.assertRedirects(self.client.post("/support/stop/"), "/moderation/")
        self.assertNotIn("support_target", self.client.session)

    def test_security_headers_cover_csrf_and_support_denials(self):
        browser = Client(enforce_csrf_checks=True)
        response = browser.post("/accounts/login/", {"username": "invalid", "password": "invalid"})
        self.assertEqual(response.status_code, 403)
        self.assertIn("frame-ancestors 'none'", response.headers["Content-Security-Policy"])
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.support()
        response = self.client.get("/inbox/")
        self.assertEqual(response.status_code, 403)
        self.assertIn("frame-ancestors 'none'", response.headers["Content-Security-Policy"])
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertEqual(Client().get("/accounts/password/reset/").headers["Cache-Control"], "no-store")

    def test_suspension_permanently_revokes_old_sessions(self):
        previous = Client()
        previous.force_login(self.owner)
        self.moderate("user", self.owner.pk, "suspend")
        self.moderate("user", self.owner.pk, "activate")
        self.assertEqual(previous.get("/dashboard/").status_code, 302)
        self.assertEqual(previous.post("/accounts/login/", {"username": self.owner.username, "password": PASSWORD}).status_code, 302)
        self.assertEqual(previous.get("/dashboard/").status_code, 200)

    def test_staff_inspection_without_model_permissions_is_readonly(self):
        force_authenticated(self.client, self.staff)
        for path in ["/admin/hub/startup/", "/admin/hub/report/", "/admin/hub/auditevent/",
                     f"/admin/hub/user/{self.owner.pk}/change/"]:
            self.assertEqual(self.client.get(path).status_code, 200)
        self.assertEqual(self.client.post(f"/admin/hub/user/{self.owner.pk}/change/", {"is_staff": "on"}).status_code, 403)
        self.assertEqual(self.client.post("/admin/hub/startup/add/", {"name": "Forbidden"}).status_code, 403)

    def test_admin_closed_opportunity_cannot_be_reopened_by_owner(self):
        self.moderate("opportunity", self.opportunity.pk, "close")
        self.client.force_login(self.owner)
        response = self.client.post(reverse("opportunity_edit", args=[self.opportunity.pk]), {
            "startup": self.startup.pk, "title": self.opportunity.title,
            "kind": "Mentoring", "description": self.opportunity.description, "is_open": "on",
        })
        self.assertContains(response, "closed by an administrator")
        self.opportunity.refresh_from_db()
        self.assertFalse(self.opportunity.is_open)
        self.moderate("opportunity", self.opportunity.pk, "reopen")
        self.opportunity.refresh_from_db()
        self.assertTrue(self.opportunity.is_open)
        self.assertTrue(AuditEvent.objects.filter(action="opportunity_reopen", actor=self.admin).exists())

    def test_owner_can_still_close_and_reopen_nonmoderated_opportunity(self):
        self.client.force_login(self.owner)
        data = {"startup": self.startup.pk, "title": self.opportunity.title, "kind": self.opportunity.kind,
                "description": self.opportunity.description}
        self.client.post(reverse("opportunity_edit", args=[self.opportunity.pk]), data)
        self.opportunity.refresh_from_db()
        self.assertFalse(self.opportunity.is_open)
        self.client.post(reverse("opportunity_edit", args=[self.opportunity.pk]), {**data, "is_open": "on"})
        self.opportunity.refresh_from_db()
        self.assertTrue(self.opportunity.is_open)

    def test_deleted_startup_report_keeps_evidence_and_can_be_resolved(self):
        report = Report.objects.create(reporter=self.member, startup=self.startup, reason="Reported inappropriate startup content.")
        pk = self.startup.pk
        self.client.force_login(self.owner)
        self.client.post(reverse("startup_delete", args=[pk]))
        self.assertTrue(Report.objects.filter(pk=report.pk).exists())
        report.refresh_from_db()
        self.assertIsNone(report.startup)
        self.assertEqual(report.target_ref, f"startup:{pk}")
        self.assertEqual(report.target_label, "BRD Startup")
        self.assertIn("A useful product", report.content_snapshot)
        force_authenticated(self.client, self.admin)
        self.assertContains(self.client.get("/moderation/"), "BRD Startup")
        self.moderate("report", report.pk, "resolved")
        report.refresh_from_db()
        self.assertTrue(report.resolved)

    def test_deleted_opportunity_report_keeps_original_evidence(self):
        report = Report.objects.create(reporter=self.member, opportunity=self.opportunity, reason="Reported inaccurate opportunity content.")
        original = self.opportunity.description
        self.opportunity.description = "Changed content after the report was submitted."
        self.opportunity.save()
        self.opportunity.delete()
        self.assertTrue(Report.objects.filter(pk=report.pk).exists())
        report.refresh_from_db()
        self.assertEqual(report.content_snapshot, original)

    def test_all_moderation_queues_are_paginated_without_clipping(self):
        Startup.objects.bulk_create([
            Startup(owner=self.owner, name=f"Reviewed {i:02}", tagline="Review queue",
                    description="An approved startup for the moderation queue.", sector="SaaS", stage="MVP",
                    location="Remote", status="approved") for i in range(60)
        ])
        Opportunity.objects.bulk_create([
            Opportunity(startup=self.startup, title=f"Admin request {i:02}", kind="Mentoring",
                        description="An opportunity in the moderation queue.") for i in range(13)
        ])
        AuditEvent.objects.bulk_create([
            AuditEvent(actor=self.admin, action="example_action", target=f"record:{i}",
                       reason=f"Historical audit event {i}.") for i in range(40)
        ])
        force_authenticated(self.client, self.admin)
        response = self.client.get("/moderation/")
        self.assertEqual(response.context["listings"].paginator.count, 61)
        self.assertEqual(response.context["opportunities"].paginator.count, 14)
        self.assertEqual(response.context["audit"].paginator.count, 40)
        self.assertEqual(self.client.get("/moderation/?listings_page=6").context["listings"].number, 6)
        self.assertEqual(self.client.get("/moderation/?audit_page=4").context["audit"].number, 4)
        self.assertContains(response, "listings_page=2")
        self.assertContains(response, "opportunities_page=2")
        self.assertContains(response, "audit_page=2")
        filtered = self.client.get("/moderation/?audit_q=record%3A0&listing_q=Reviewed+00")
        self.assertEqual(filtered.context["audit"].paginator.count, 1)
        self.assertEqual(filtered.context["listings"].paginator.count, 1)

    def test_account_login_limit_applies_across_client_addresses(self):
        for i in range(20):
            response = self.client.post("/accounts/login/", {"username": self.owner.username, "password": "incorrect"},
                                        REMOTE_ADDR=f"192.0.2.{i + 1}")
            self.assertEqual(response.status_code, 200)
        response = self.client.post("/accounts/login/", {"username": self.owner.username.upper(), "password": PASSWORD},
                                    REMOTE_ADDR="198.51.100.1")
        self.assertEqual(response.status_code, 429)

    def test_support_reauthentication_limit_applies_per_administrator(self):
        force_authenticated(self.client, self.admin)
        for i in range(5):
            self.assertEqual(self.client.post(reverse("impersonate", args=[self.member.pk]),
                                              {"password": "incorrect", "reason": REASON},
                                              REMOTE_ADDR=f"192.0.2.{i + 1}").status_code, 200)
        response = self.client.post(reverse("impersonate", args=[self.member.pk]),
                                    {"password": PASSWORD, "reason": REASON}, REMOTE_ADDR="198.51.100.1")
        self.assertEqual(response.status_code, 429)
        self.assertFalse(AuditEvent.objects.filter(action="impersonation_started").exists())

    def test_admin_password_changes_are_audited_on_both_routes(self):
        force_authenticated(self.client, self.admin)
        response = self.client.post("/admin/password_change/", {
            "old_password": PASSWORD, "new_password1": NEW_PASSWORD, "new_password2": NEW_PASSWORD,
        })
        self.assertEqual(response.status_code, 302)
        event = AuditEvent.objects.get(action="account_password_changed")
        self.assertEqual(event.actor, self.admin)
        self.assertEqual(event.target, f"user:{self.admin.pk}")
        self.assertNotIn(NEW_PASSWORD, event.reason)
        self.client.post("/accounts/password/change/", {
            "old_password": NEW_PASSWORD, "new_password1": PASSWORD, "new_password2": PASSWORD,
        })
        self.assertEqual(AuditEvent.objects.filter(action="account_password_changed").count(), 2)

    def test_password_reset_completes_and_invalidates_prior_sessions(self):
        previous = Client()
        previous.force_login(self.member)
        uid = urlsafe_base64_encode(force_bytes(self.member.pk))
        token = default_token_generator.make_token(self.member)
        path = reverse("password_reset_confirm", kwargs={"uidb64": uid, "token": token})
        response = self.client.get(path)
        self.assertEqual(response.status_code, 302)
        response = self.client.post(response.url, {"new_password1": NEW_PASSWORD, "new_password2": NEW_PASSWORD})
        self.assertEqual(response.status_code, 302)
        self.member.refresh_from_db()
        self.assertTrue(self.member.check_password(NEW_PASSWORD))
        self.assertEqual(previous.get("/dashboard/").status_code, 302)
        self.assertTrue(AuditEvent.objects.filter(action="account_password_reset", target=f"user:{self.member.pk}").exists())

    def test_support_start_and_stop_require_csrf_tokens(self):
        browser = Client(enforce_csrf_checks=True)
        force_authenticated(browser, self.admin)
        path = reverse("impersonate", args=[self.member.pk])
        data = {"password": PASSWORD, "reason": REASON}
        self.assertEqual(browser.post(path, data).status_code, 403)
        browser.get(path)
        token = browser.cookies["csrftoken"].value
        self.assertEqual(browser.post(path, {**data, "csrfmiddlewaretoken": token}).status_code, 302)
        self.assertEqual(browser.post("/support/stop/").status_code, 403)
        self.assertIn("support_target", browser.session)
        self.assertEqual(browser.post("/support/stop/", {"csrfmiddlewaretoken": token}).status_code, 302)
        self.assertNotIn("support_target", browser.session)

    def test_nonstaff_cannot_login_to_admin(self):
        response = self.client.post("/admin/login/", {"username": self.member.username.upper(), "password": PASSWORD})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("_auth_user_id", self.client.session)
        self.assertEqual(self.client.post("/accounts/login/", {"username": self.member.username.upper(), "password": PASSWORD}).status_code, 302)

    def test_unchanged_sessions_keep_hashes_and_secret_rotation_fallbacks(self):
        self.assertEqual(self.owner.get_session_auth_hash(), AbstractBaseUser._get_session_auth_hash(self.owner))
        self.owner.session_version = 1
        with override_settings(SECRET_KEY="previous-secret"):
            old_hash = self.owner.get_session_auth_hash()
        with override_settings(SECRET_KEY="new-secret", SECRET_KEY_FALLBACKS=["previous-secret"]):
            self.assertIn(old_hash, list(self.owner.get_session_auth_fallback_hash()))

    @override_settings(DEBUG=False)
    def test_registration_and_support_passwords_are_masked_in_error_reports(self):
        factory = RequestFactory()
        cases = [
            (views.register, [], "RegisterForm", {"password1": PASSWORD, "password2": PASSWORD}, ["password1", "password2"]),
            (views.impersonate, [self.member.pk], "ImpersonationForm", {"password": PASSWORD}, ["password"]),
        ]
        for view, args, form_name, data, fields in cases:
            request = factory.post("/", data)
            request.user = self.admin if args else AnonymousUser()
            if args:
                request.user.otp_device = make_mfa_device(self.admin)
                request.session = {"mfa_verified_at": time.time()}
            with patch(f"hub.views.{form_name}", side_effect=RuntimeError("Simulated form failure")):
                with self.assertRaises(RuntimeError):
                    view(request, *args)
            filtered = SafeExceptionReporterFilter().get_post_parameters(request)
            for field in fields:
                self.assertNotEqual(filtered[field], PASSWORD)

    def test_hidden_opportunities_are_not_exposed_in_connection_inbox(self):
        Connection.objects.create(sender=self.member, recipient=self.owner, opportunity=self.opportunity,
                                  note="I'd like to introduce myself.")
        self.startup.status = "hidden"
        self.startup.save()
        self.client.force_login(self.member)
        self.assertNotContains(self.client.get("/inbox/"), self.opportunity.title)
        self.client.force_login(self.owner)
        self.assertContains(self.client.get("/inbox/"), self.opportunity.title)

    def test_support_revocation_preserves_original_actor_after_auth_invalidation(self):
        self.support()
        self.admin.set_password(NEW_PASSWORD)
        self.admin.save()
        response = self.client.get("/dashboard/")
        self.assertEqual(response.status_code, 302)
        event = AuditEvent.objects.get(action="impersonation_revoked")
        self.assertEqual(event.actor, self.admin)
        self.assertEqual(event.target, f"user:{self.member.pk}")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
