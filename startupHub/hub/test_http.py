import http.cookiejar
import urllib.parse
import urllib.request
import re
from django.contrib.auth import get_user_model
from django.test import LiveServerTestCase, override_settings
from django.core import mail
from .models import AuditEvent, Startup
from .test_helpers import make_mfa_device, token_for


@override_settings(EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend", MEDIA_URL="/media/")
class HttpJourneyTests(LiveServerTestCase):
    def browser(self):
        cookies = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookies))
        return opener, cookies

    def get(self, browser, path):
        with browser[0].open(self.live_server_url + path, timeout=10) as response:
            return response.read().decode()

    def post(self, browser, path, data):
        token = next(cookie.value for cookie in browser[1] if cookie.name == "csrftoken")
        body = urllib.parse.urlencode({**data, "csrfmiddlewaretoken": token}).encode()
        with browser[0].open(self.live_server_url + path, body, timeout=10) as response:
            return response.read().decode()

    def test_registration_publish_moderation_and_support_over_http(self):
        member = self.browser()
        admin = self.browser()
        password = "A-strong-http-test-password-753!"
        self.get(member, "/accounts/register/")
        result = self.post(member, "/accounts/register/", {
            "username": "httpfounder", "email": "httpfounder@example.com", "name": "HTTP Founder",
            "password1": password, "password2": password,
        })
        self.assertIn("Check your inbox", result)
        link = re.search(r"http://\S+", mail.outbox[-1].body).group()
        verification_path = link.removeprefix(self.live_server_url)
        self.get(member, verification_path)
        result = self.post(member, verification_path, {})
        self.assertIn("Hey, HTTP Founder", result)
        self.get(member, "/startups/new/")
        result = self.post(member, "/startups/new/", {
            "name": "HTTP Startup", "tagline": "Real connections over real HTTP",
            "description": "An end-to-end tested startup built with working authentication and publishing.",
            "sector": "SaaS", "stage": "MVP", "location": "Remote",
        })
        self.assertIn("pending review", result)
        item = Startup.objects.get(name="HTTP Startup")
        administrator = get_user_model().objects.create_superuser("httpadmin", "httpadmin@example.com", password, email_verified=True)
        device = make_mfa_device(administrator)
        self.get(admin, "/accounts/login/")
        self.post(admin, "/accounts/login/", {"username": administrator.username, "password": password})
        self.get(admin, "/accounts/mfa/challenge/")
        self.post(admin, "/accounts/mfa/challenge/", {"token": token_for(device)})
        self.get(admin, "/moderation/")
        self.post(admin, f"/moderation/startup/{item.pk}/", {"action": "approved", "reason": "Validated startup for HTTP smoke testing."})
        public = self.browser()
        self.assertIn("HTTP Startup", self.get(public, "/startups/"))
        self.get(admin, f"/moderation/support/{item.owner_id}/")
        result = self.post(admin, f"/moderation/support/{item.owner_id}/", {"password": password, "reason": "Checking a founder display issue over HTTP."})
        self.assertIn("READ-ONLY SUPPORT VIEW", result)
        self.post(admin, "/support/stop/", {})
        self.assertEqual(AuditEvent.objects.filter(actor=administrator).count(), 4)
        self.get(member, "/dashboard/")
        self.post(member, f"/startups/{item.pk}/delete/", {})
        self.assertFalse(Startup.objects.filter(pk=item.pk).exists())

    def test_admin_email_enrollment_and_recovery_over_http(self):
        browser = self.browser()
        password = "Strong-http-enrollment-password-762!"
        administrator = get_user_model().objects.create_superuser("httpenroll", "httpenroll@example.com", password)
        self.get(browser, "/accounts/login/")
        self.assertIn("Check your inbox", self.post(browser, "/accounts/login/", {
            "username": administrator.username, "password": password,
        }))
        self.post(browser, "/accounts/email/resend/", {})
        verification_path = urllib.parse.urlsplit(re.search(r"http://\S+", mail.outbox[-1].body).group()).path
        self.get(browser, verification_path)
        self.assertIn("Protect your administrator account", self.post(browser, verification_path, {}))
        self.assertFalse(administrator.adminmfadevice_set.exists())
        setup = self.post(browser, "/accounts/mfa/setup/", {"password": password})
        device = administrator.adminmfadevice_set.get()
        self.assertIn(device.key, setup)
        self.assertIn("<svg", self.get(browser, "/accounts/mfa/qr/"))
        result = self.post(browser, "/accounts/mfa/confirm/", {"token": token_for(device)})
        self.assertIn("Your one-time recovery codes", result)
        codes = re.findall(r"[a-f0-9]{4}(?:-[a-f0-9]{4}){7}", result)
        self.assertEqual(len(codes), 10)
        self.assertIn("Site administration", self.get(browser, "/admin/"))
        self.post(browser, "/accounts/logout/", {})
        self.get(browser, "/accounts/login/")
        self.assertIn("Verify your authenticator", self.post(browser, "/accounts/login/", {
            "username": administrator.username, "password": password,
        }))
        self.post(browser, "/accounts/mfa/challenge/", {"token": codes[0]})
        self.assertIn("Site administration", self.get(browser, "/admin/"))
        self.assertEqual(device.recovery_codes.count(), 9)

    def test_optional_member_email_mfa_over_http(self):
        browser = self.browser()
        password = "Strong-optional-email-MFA-password-682!"
        member = get_user_model().objects.create_user("httpemailmfa", "httpemailmfa@example.com", password, email_verified=True)
        self.get(browser, "/accounts/login/")
        self.assertIn("Dashboard", self.post(browser, "/accounts/login/", {"username": member.username, "password": password}))
        self.assertEqual(len(mail.outbox), 0)
        self.get(browser, "/accounts/security/")
        self.assertIn("finish signing in", self.post(browser, "/accounts/security/", {"action": "enable", "password": password}))
        code = re.search(r"sign-in code is: ([0-9]{8})", mail.outbox[-1].body).group(1)
        self.assertIn("Email MFA is enabled", self.post(browser, "/accounts/email-mfa/", {"code": code}))
        self.post(browser, "/accounts/logout/", {})
        self.get(browser, "/accounts/login/")
        self.assertIn("finish signing in", self.post(browser, "/accounts/login/", {"username": member.username, "password": password}))
        self.assertIn("finish signing in", self.get(browser, "/dashboard/"))
        code = re.search(r"sign-in code is: ([0-9]{8})", mail.outbox[-1].body).group(1)
        self.assertIn("Dashboard", self.post(browser, "/accounts/email-mfa/", {"code": code}))
        self.get(browser, "/accounts/security/")
        self.assertIn("Email MFA is disabled", self.post(browser, "/accounts/security/", {"action": "disable", "password": password}))
