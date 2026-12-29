import time
from datetime import timedelta
from django.contrib.auth import get_user_model
from django.core import mail
from django.db import IntegrityError, transaction
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from .models import AuditEvent, Bookmark, Connection, Message, Notification, Opportunity, Profile, RateLimit, Report, Startup
from .test_helpers import force_authenticated

PASSWORD = "Long-safe-example-password-472!"


class HubTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        User = get_user_model()
        cls.owner = User.objects.create_user("founder", "founder@example.com", PASSWORD)
        cls.member = User.objects.create_user("member", "member@example.com", PASSWORD)
        cls.outsider = User.objects.create_user("outsider", "outsider@example.com", PASSWORD)
        cls.admin = User.objects.create_superuser("admin", "admin@example.com", PASSWORD)
        for user in [cls.owner, cls.member, cls.outsider, cls.admin]:
            user.email_verified = True
            user.save(update_fields=["email_verified"])
            Profile.objects.create(user=user, name=user.username.title(), headline="Building the future")
        cls.startup = Startup.objects.create(owner=cls.owner, name="Bright", tagline="A better future",
                                             description="A useful product that makes everyday work simpler.",
                                             sector="SaaS", stage="MVP", location="Remote", status="approved")
        cls.pending = Startup.objects.create(owner=cls.owner, name="Secret idea", tagline="Not public",
                                             description="A new startup that has not been reviewed yet.",
                                             sector="Climate", stage="Idea", location="London")
        cls.opportunity = Opportunity.objects.create(startup=cls.startup, title="Find a mentor", kind="Mentoring",
                                                     description="Seeking a mentor with experience in product strategy.")

    def sign_in(self, user=None):
        force_authenticated(self.client, user or self.member)

    def accepted(self):
        return Connection.objects.create(sender=self.member, recipient=self.owner, note="Let's build together.", status="accepted")

    def support(self):
        self.sign_in(self.admin)
        return self.client.post(reverse("impersonate", args=[self.member.pk]),
                                {"password": PASSWORD, "reason": "Investigating a reported display issue."})

    def test_public_pages_render(self):
        for url in ["/", "/startups/", "/opportunities/", "/members/", "/accounts/login/", "/accounts/register/",
                    "/accounts/password/reset/", reverse("startup_detail", args=[self.startup.pk]),
                    reverse("opportunity_detail", args=[self.opportunity.pk]), reverse("profile", args=[self.owner.pk])]:
            with self.subTest(url=url):
                self.assertEqual(self.client.get(url).status_code, 200)

    def test_private_pages_render(self):
        self.sign_in(self.owner)
        for url in ["/dashboard/", "/profile/edit/", "/startups/new/", "/opportunities/new/", "/inbox/", "/notifications/",
                    "/accounts/password/change/", reverse("startup_edit", args=[self.startup.pk]),
                    reverse("opportunity_edit", args=[self.opportunity.pk]),
                    reverse("startup_delete", args=[self.startup.pk]), reverse("opportunity_delete", args=[self.opportunity.pk])]:
            with self.subTest(url=url):
                self.assertEqual(self.client.get(url).status_code, 200)
        self.sign_in(self.admin)
        self.assertEqual(self.client.get("/moderation/").status_code, 200)
        self.assertEqual(self.client.get("/admin/").status_code, 200)
        self.assertEqual(self.client.get(reverse("impersonate", args=[self.member.pk])).status_code, 200)

    def test_pending_visibility(self):
        url = reverse("startup_detail", args=[self.pending.pk])
        self.assertEqual(self.client.get(url).status_code, 404)
        self.sign_in()
        self.assertEqual(self.client.get(url).status_code, 404)
        self.sign_in(self.owner)
        self.assertEqual(self.client.get(url).status_code, 200)
        self.sign_in(self.admin)
        self.assertEqual(self.client.get(url).status_code, 200)
        self.assertNotContains(self.client.get("/startups/"), "Secret idea")

    def test_hidden_opportunity_is_not_discoverable(self):
        hidden = Opportunity.objects.create(startup=self.pending, title="Hidden request", kind="Funding", description="A private opportunity description.")
        self.assertNotContains(self.client.get("/opportunities/"), "Hidden request")
        self.assertEqual(self.client.get(reverse("opportunity_detail", args=[hidden.pk])).status_code, 404)

    def test_search_and_filters(self):
        self.assertContains(self.client.get("/startups/?q=Bright&sector=SaaS&stage=MVP&location=Remote"), "Bright")
        self.assertNotContains(self.client.get("/startups/?sector=Climate"), "Bright")
        self.assertContains(self.client.get("/opportunities/?kind=Mentoring"), "Find a mentor")
        self.assertNotContains(self.client.get("/opportunities/?kind=Funding"), "Find a mentor")

    def test_startup_create_and_edit_require_review(self):
        self.sign_in(self.owner)
        payload = {"name": "New", "tagline": "A helpful idea", "description": "A useful new product built for people who need help.",
                   "sector": "SaaS", "stage": "Idea", "location": "Remote", "status": "approved"}
        self.assertEqual(self.client.post("/startups/new/", payload).status_code, 302)
        self.assertEqual(Startup.objects.get(name="New").status, "pending")
        self.client.post(reverse("startup_edit", args=[self.startup.pk]), payload)
        self.startup.refresh_from_db()
        self.assertEqual(self.startup.status, "pending")

    def test_cross_user_ownership_is_enforced(self):
        self.sign_in()
        for url in [reverse("startup_edit", args=[self.startup.pk]), reverse("startup_delete", args=[self.startup.pk]),
                    reverse("opportunity_edit", args=[self.opportunity.pk]), reverse("opportunity_delete", args=[self.opportunity.pk])]:
            self.assertEqual(self.client.get(url).status_code, 404)
            self.assertEqual(self.client.post(url, {}).status_code, 404)
        response = self.client.post("/opportunities/new/", {
            "startup": self.startup.pk, "title": "Unauthorized", "kind": "Funding",
            "description": "An unauthorized opportunity must never be created.", "is_open": "on",
        })
        self.assertEqual(response.status_code, 200)
        self.assertFalse(Opportunity.objects.filter(title="Unauthorized").exists())

    def test_owner_can_manage_opportunities_and_delete(self):
        self.sign_in(self.owner)
        data = {"startup": self.startup.pk, "title": "New request", "kind": "Collaboration",
                "description": "Seeking collaborators for our next product experiment.", "is_open": "on"}
        self.assertEqual(self.client.post("/opportunities/new/", data).status_code, 302)
        item = Opportunity.objects.get(title="New request")
        data.pop("is_open")
        self.client.post(reverse("opportunity_edit", args=[item.pk]), data)
        item.refresh_from_db()
        self.assertFalse(item.is_open)
        self.client.post(reverse("opportunity_delete", args=[item.pk]))
        self.assertFalse(Opportunity.objects.filter(pk=item.pk).exists())
        self.client.post(reverse("startup_delete", args=[self.pending.pk]))
        self.assertFalse(Startup.objects.filter(pk=self.pending.pk).exists())

    def test_unsafe_url_is_rejected(self):
        self.sign_in(self.owner)
        response = self.client.post("/profile/edit/", {"name": "Founder", "website": "javascript:alert(1)"})
        self.assertEqual(response.status_code, 200)
        self.owner.profile.refresh_from_db()
        self.assertEqual(self.owner.profile.website, "")

    def test_profile_update_and_email_privacy(self):
        self.sign_in()
        self.assertEqual(self.client.post("/profile/edit/", {"name": "New name", "skills": "Python"}).status_code, 302)
        self.assertContains(self.client.get(reverse("profile", args=[self.member.pk])), "New name")
        self.assertNotContains(self.client.get(reverse("profile", args=[self.member.pk])), self.member.email)

    def test_bookmark_toggle_and_get_not_allowed(self):
        self.sign_in()
        url = reverse("bookmark", args=[self.startup.pk])
        self.assertEqual(self.client.get(url).status_code, 405)
        self.client.post(url)
        self.assertTrue(Bookmark.objects.filter(user=self.member, startup=self.startup).exists())
        self.client.post(url)
        self.assertFalse(Bookmark.objects.exists())
        self.assertEqual(self.client.post(reverse("bookmark", args=[self.pending.pk])).status_code, 404)

    def test_connection_accept_message_flow(self):
        self.sign_in()
        url = reverse("connect", args=[self.owner.pk]) + f"?opportunity={self.opportunity.pk}"
        self.assertEqual(self.client.post(url, {"note": "I'd love to mentor your team."}).status_code, 302)
        connection = Connection.objects.get()
        self.assertEqual(connection.opportunity, self.opportunity)
        self.assertTrue(Notification.objects.filter(user=self.owner).exists())
        self.assertEqual(self.client.get(reverse("conversation", args=[connection.pk])).status_code, 404)
        self.sign_in(self.owner)
        self.client.post(reverse("connection_decide", args=[connection.pk]), {"action": "accepted"})
        self.assertEqual(self.client.post(reverse("conversation", args=[connection.pk]), {"body": "Hello, let's connect!"}).status_code, 302)
        self.sign_in()
        self.assertContains(self.client.get(reverse("conversation", args=[connection.pk])), "Hello, let&#x27;s connect!")

    def test_private_conversation_cannot_be_read_by_outsider_or_admin(self):
        connection = self.accepted()
        Message.objects.create(connection=connection, sender=self.owner, body="Private secret content")
        url = reverse("conversation", args=[connection.pk])
        for user in [self.outsider, self.admin]:
            self.sign_in(user)
            self.assertEqual(self.client.get(url).status_code, 404)
            self.assertEqual(self.client.post(url, {"body": "intrusion"}).status_code, 404)
        self.assertEqual(Message.objects.count(), 1)

    def test_only_recipient_can_decide_and_only_once(self):
        connection = Connection.objects.create(sender=self.member, recipient=self.owner, note="Please connect.")
        url = reverse("connection_decide", args=[connection.pk])
        self.sign_in()
        self.assertEqual(self.client.post(url, {"action": "accepted"}).status_code, 404)
        self.sign_in(self.owner)
        self.assertEqual(self.client.post(url, {"action": "invalid"}).status_code, 400)
        self.assertEqual(self.client.post(url, {"action": "accepted"}).status_code, 302)
        self.assertEqual(self.client.post(url, {"action": "declined"}).status_code, 404)

    def test_duplicate_reverse_connection_and_declined_retry(self):
        connection = Connection.objects.create(sender=self.owner, recipient=self.member, note="Please connect.")
        self.sign_in()
        self.client.post(reverse("connect", args=[self.owner.pk]), {"note": "A reverse connection request"})
        self.assertEqual(Connection.objects.count(), 1)
        connection.status = "declined"
        connection.save()
        self.client.post(reverse("connect", args=[self.owner.pk]), {"note": "Let's try a new introduction."})
        connection.refresh_from_db()
        self.assertEqual(connection.sender, self.member)
        self.assertEqual(connection.status, "pending")

    def test_self_and_closed_opportunity_connections_rejected(self):
        self.sign_in()
        self.assertEqual(self.client.get(reverse("connect", args=[self.member.pk])).status_code, 403)
        self.assertEqual(self.client.get(reverse("connect", args=[self.owner.pk]) + "?opportunity=invalid").status_code, 400)
        self.opportunity.is_open = False
        self.opportunity.save()
        self.assertEqual(self.client.post(reverse("connect", args=[self.owner.pk]) + f"?opportunity={self.opportunity.pk}",
                                         {"note": "Respond to closed request"}).status_code, 404)
        self.assertNotContains(self.client.get("/opportunities/"), "Find a mentor")

    def test_notifications_are_recipient_scoped(self):
        Notification.objects.create(user=self.owner, text="Private notification", link="/inbox/")
        mine = Notification.objects.create(user=self.member, text="Your notification", link="/inbox/")
        self.sign_in()
        response = self.client.get("/notifications/")
        self.assertContains(response, "Your notification")
        self.assertNotContains(response, "Private notification")
        self.client.post("/notifications/read/")
        mine.refresh_from_db()
        self.assertTrue(mine.is_read)
        self.assertFalse(Notification.objects.get(user=self.owner).is_read)

    def test_report_and_admin_resolution_are_audited(self):
        self.sign_in()
        self.client.post(reverse("report", args=["startup", self.startup.pk]), {"reason": "Misleading claims need investigation."})
        report = Report.objects.get()
        self.assertEqual(report.reporter, self.member)
        self.assertEqual(self.client.get("/moderation/").status_code, 403)
        url = reverse("moderate", args=["report", report.pk])
        self.assertEqual(self.client.post(url, {"action": "resolved", "reason": "Checked the reported claims."}).status_code, 403)
        self.sign_in(self.admin)
        self.client.post(url, {"action": "resolved", "reason": "Checked the reported claims."})
        report.refresh_from_db()
        self.assertTrue(report.resolved)
        self.assertEqual(AuditEvent.objects.get().actor, self.admin)

    def test_moderation_requires_reason_and_notifies_owner(self):
        self.sign_in(self.admin)
        url = reverse("moderate", args=["startup", self.pending.pk])
        self.client.post(url, {"action": "approved", "reason": "short"})
        self.pending.refresh_from_db()
        self.assertEqual(self.pending.status, "pending")
        self.client.post(url, {"action": "approved", "reason": "Reviewed and approved this listing."})
        self.pending.refresh_from_db()
        self.assertEqual(self.pending.status, "approved")
        self.assertTrue(Notification.objects.filter(user=self.owner).exists())
        self.client.post(reverse("moderate", args=["opportunity", self.opportunity.pk]),
                         {"action": "close", "reason": "Closed this inaccurate opportunity."})
        self.opportunity.refresh_from_db()
        self.assertFalse(self.opportunity.is_open)

    def test_suspension_revokes_session_and_public_content(self):
        owner_client = Client()
        owner_client.force_login(self.owner)
        self.sign_in(self.admin)
        self.client.post(reverse("moderate", args=["user", self.owner.pk]),
                         {"action": "suspend", "reason": "Account suspended after moderation review."})
        self.assertEqual(owner_client.get("/dashboard/").status_code, 302)
        self.assertNotContains(Client().get("/startups/"), "Bright")
        self.client.post(reverse("moderate", args=["user", self.owner.pk]),
                         {"action": "activate", "reason": "Resolved account moderation concern."})
        self.owner.refresh_from_db()
        self.assertTrue(self.owner.is_active)

    def test_admin_cannot_suspend_or_impersonate_admin(self):
        self.sign_in(self.admin)
        self.assertEqual(self.client.get(reverse("impersonate", args=[self.admin.pk])).status_code, 404)
        self.assertEqual(self.client.post(reverse("moderate", args=["user", self.admin.pk]),
                                         {"action": "suspend", "reason": "Attempt to suspend an administrator."}).status_code, 404)

    def test_impersonation_reauth_readonly_privacy_and_stop(self):
        self.assertEqual(self.support().status_code, 302)
        self.assertContains(self.client.get("/dashboard/"), "READ-ONLY SUPPORT VIEW")
        self.assertEqual(self.client.get("/members/").status_code, 200)
        for path in ["/inbox/", "/notifications/", "/accounts/password/change/", "/admin/", "/moderation/"]:
            self.assertEqual(self.client.get(path).status_code, 403)
        self.assertEqual(self.client.post("/profile/edit/", {"name": "Intrusion"}).status_code, 403)
        self.assertEqual(self.client.get("/support/stop/").status_code, 405)
        self.assertEqual(self.client.post("/support/stop/").status_code, 302)
        self.assertEqual(self.client.get("/moderation/").status_code, 200)
        self.assertNotIn("support_target", self.client.session)
        self.assertEqual(list(AuditEvent.objects.order_by("pk").values_list("action", flat=True)),
                         ["impersonation_started", "impersonation_stopped"])
        self.assertTrue(all(x.actor == self.admin for x in AuditEvent.objects.all()))

    def test_impersonation_invalid_password_or_nonstaff_rejected(self):
        self.sign_in()
        url = reverse("impersonate", args=[self.owner.pk])
        self.assertEqual(self.client.get(url).status_code, 403)
        self.sign_in(self.admin)
        self.assertContains(self.client.post(url, {"password": "wrong", "reason": "Investigating an issue with a page."}), "Incorrect administrator password.")
        self.assertNotIn("support_target", self.client.session)

    def test_impersonation_expires_and_revokes_if_target_suspended(self):
        self.support()
        session = self.client.session
        session["support_expires"] = time.time() - 1
        session.save()
        self.assertNotContains(self.client.get("/dashboard/"), "READ-ONLY SUPPORT VIEW")
        self.assertTrue(AuditEvent.objects.filter(action="impersonation_expired").exists())
        self.support()
        self.member.is_active = False
        self.member.save()
        self.assertEqual(self.client.get("/moderation/").status_code, 200)
        self.assertTrue(AuditEvent.objects.filter(action="impersonation_revoked").exists())

    def test_csrf_required_and_logout_post_only(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.member)
        self.assertEqual(client.post(reverse("bookmark", args=[self.startup.pk])).status_code, 403)
        self.assertEqual(client.get("/accounts/logout/").status_code, 405)
        self.assertEqual(client.post("/accounts/logout/").status_code, 403)
        response = client.get("/dashboard/")
        token = response.cookies["csrftoken"].value
        self.assertEqual(client.post(reverse("bookmark", args=[self.startup.pk]), {"csrfmiddlewaretoken": token}).status_code, 302)

    def test_output_is_escaped_and_security_headers_present(self):
        self.startup.tagline = "<script>alert('xss')</script>"
        self.startup.save()
        response = self.client.get(reverse("startup_detail", args=[self.startup.pk]))
        self.assertContains(response, "&lt;script&gt;")
        self.assertNotContains(response, "<script>alert")
        self.assertIn("frame-ancestors 'none'", response.headers["Content-Security-Policy"])
        self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")
        self.sign_in()
        self.assertEqual(self.client.get("/dashboard/").headers["Cache-Control"], "no-store")

    def test_register_hashing_and_case_insensitive_uniqueness(self):
        data = {"username": "NewBuilder", "name": "New Builder", "email": "New@Example.com",
                "password1": PASSWORD, "password2": PASSWORD}
        self.assertEqual(self.client.post("/accounts/register/", data).status_code, 302)
        user = get_user_model().objects.get(username="newbuilder")
        self.assertEqual(user.email, "new@example.com")
        self.assertTrue(user.check_password(PASSWORD))
        self.assertNotEqual(user.password, PASSWORD)
        self.assertEqual(user.profile.name, "New Builder")
        self.client.logout()
        data["username"] = "othername"
        data["email"] = "NEW@example.com"
        self.assertEqual(self.client.post("/accounts/register/", data).status_code, 200)
        self.assertFalse(get_user_model().objects.filter(username="othername").exists())
        with self.assertRaises(IntegrityError), transaction.atomic():
            get_user_model().objects.create_user("NEWBUILDER", "different@example.com", PASSWORD)

    def test_weak_password_and_open_redirect_rejected(self):
        data = {"username": "weakuser", "name": "Weak", "email": "weak@example.com",
                "password1": "123456", "password2": "123456"}
        self.assertEqual(self.client.post("/accounts/register/", data).status_code, 200)
        self.assertFalse(get_user_model().objects.filter(username="weakuser").exists())
        response = self.client.post("/accounts/login/", {"username": "member", "password": PASSWORD, "next": "https://evil.example"})
        self.assertRedirects(response, "/dashboard/")

    def test_login_rate_limit_and_reset_window(self):
        for _ in range(10):
            self.assertEqual(self.client.post("/accounts/login/", {"username": "member", "password": "wrong"}).status_code, 200)
        self.assertEqual(self.client.post("/accounts/login/", {"username": "member", "password": PASSWORD}).status_code, 429)
        RateLimit.objects.update(window_start=timezone.now() - timedelta(minutes=16))
        self.assertEqual(self.client.post("/accounts/login/", {"username": "member", "password": PASSWORD}).status_code, 302)

    def test_admin_login_shares_rate_limit(self):
        for _ in range(10):
            self.assertEqual(self.client.post("/admin/login/", {"username": "admin", "password": "wrong"}).status_code, 200)
        self.assertEqual(self.client.post("/admin/login/", {"username": "admin", "password": PASSWORD}).status_code, 429)
        self.assertEqual(self.client.post("/accounts/login/", {"username": "admin", "password": PASSWORD}).status_code, 429)

    @override_settings(EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend")
    def test_password_reset_no_enumeration(self):
        valid = self.client.post("/accounts/password/reset/", {"email": self.member.email})
        self.assertEqual(valid.status_code, 302)
        self.assertEqual(len(mail.outbox), 1)
        self.assertIn("/accounts/password/reset/", mail.outbox[0].body)
        unknown = self.client.post("/accounts/password/reset/", {"email": "nobody@example.com"})
        self.assertEqual(valid.url, unknown.url)
        self.assertEqual(len(mail.outbox), 1)

    def test_pagination_preserves_filters(self):
        for i in range(13):
            Startup.objects.create(owner=self.owner, name=f"Paged {i}", tagline="A paginated startup",
                                   description="A useful startup for testing pagination.", sector="SaaS",
                                   stage="MVP", location="Remote", status="approved")
        response = self.client.get("/startups/?sector=SaaS")
        self.assertContains(response, "sector=SaaS&amp;page=2")
        self.assertNotContains(response, 'href="??')
        self.assertEqual(self.client.get("/startups/?sector=SaaS&page=2").status_code, 200)

    def test_inspection_admin_cannot_modify_or_read_passwords(self):
        self.sign_in(self.admin)
        self.assertEqual(self.client.get(f"/admin/hub/user/{self.member.pk}/change/").status_code, 200)
        self.assertNotContains(self.client.get(f"/admin/hub/user/{self.member.pk}/change/"), self.member.password)
        self.assertEqual(self.client.post(f"/admin/hub/user/{self.member.pk}/change/", {"is_staff": "on"}).status_code, 403)
