import io
from django.contrib.auth import authenticate, get_user_model
from django.core.management import call_command, CommandError
from django.test import TestCase, override_settings
from .models import AdminMFADevice, Opportunity, Startup
from .test_helpers import token_for


class DemoDataTests(TestCase):
    @override_settings(DEBUG=True)
    def test_optional_member_logins_work_and_reruns_preserve_passwords(self):
        output = io.StringIO()
        call_command("seed_demo", login_demo=True, stdout=output)
        self.assertEqual(output.getvalue().count("Demo member: "), 6)
        for line in output.getvalue().splitlines():
            if line.startswith("Demo member: "):
                username, password = line.removeprefix("Demo member: ").split(" | Password: ")
                user = authenticate(username=username, password=password)
                self.assertIsNotNone(user)
                self.assertTrue(user.email_verified)
                self.assertFalse(user.is_staff)
                self.assertFalse(user.is_superuser)
        passwords = list(get_user_model().objects.order_by("pk").values_list("password", flat=True))
        call_command("seed_demo", login_demo=True, stdout=io.StringIO())
        self.assertEqual(passwords, list(get_user_model().objects.order_by("pk").values_list("password", flat=True)))
        self.assertEqual(Startup.objects.count(), 6)
        self.assertEqual(Opportunity.objects.count(), 5)

    @override_settings(DEBUG=False)
    def test_demo_logins_are_rejected_in_production(self):
        for option in ["login_demo", "admin_demo"]:
            with self.assertRaises(CommandError):
                call_command("seed_demo", **{option: True}, stdout=io.StringIO())
        self.assertFalse(get_user_model().objects.exists())

    def test_default_seed_does_not_enable_logins(self):
        call_command("seed_demo", stdout=io.StringIO())
        self.assertTrue(all(not user.has_usable_password() for user in get_user_model().objects.all()))

    @override_settings(DEBUG=True)
    def test_admin_requires_mfa_then_can_moderate_and_impersonate(self):
        output = io.StringIO()
        call_command("seed_demo", admin_demo=True, stdout=output)
        line = next(line for line in output.getvalue().splitlines() if line.startswith("Demo administrator: "))
        username, password = line.removeprefix("Demo administrator: ").split(" | Password: ")
        administrator = authenticate(username=username, password=password)
        self.assertTrue(administrator.is_staff)
        self.assertFalse(administrator.is_superuser)
        self.assertTrue(administrator.email_verified)
        self.assertFalse(AdminMFADevice.objects.exists())
        self.client.post("/accounts/login/", {"username": username, "password": password})
        self.assertRedirects(self.client.get("/moderation/"), "/accounts/mfa/setup/")
        self.assertEqual(self.client.post("/moderation/startup/1/", {"action": "approved", "reason": "Testing moderation without MFA."}).status_code, 403)
        self.client.post("/accounts/mfa/setup/", {"password": password})
        device = AdminMFADevice.objects.get(user=administrator)
        self.assertEqual(self.client.post("/accounts/mfa/confirm/", {"token": token_for(device)}).status_code, 200)
        self.assertEqual(self.client.get("/moderation/").status_code, 200)
        pending = Startup.objects.get(name="Releaf Community Pilot")
        self.client.post(f"/moderation/startup/{pending.pk}/", {"action": "approved", "reason": "Testing approval of a fictional pilot."})
        pending.refresh_from_db()
        self.assertEqual(pending.status, "approved")
        result = self.client.post(f"/moderation/support/{pending.owner_id}/", {
            "password": password, "reason": "Testing read-only support for a fictional founder.",
        }, follow=True)
        self.assertContains(result, "READ-ONLY SUPPORT VIEW")
        self.client.post("/support/stop/", {})
        call_command("seed_demo", admin_demo=True, stdout=io.StringIO())
        administrator.refresh_from_db()
        self.assertTrue(administrator.check_password(password))
        device.refresh_from_db()
        self.assertTrue(device.confirmed)
        pending.refresh_from_db()
        self.assertEqual(pending.status, "approved")

    @override_settings(DEBUG=True)
    def test_admin_seed_does_not_promote_existing_account(self):
        existing = get_user_model().objects.create_user("launchpad_admin_demo", "real@example.com")
        with self.assertRaises(CommandError):
            call_command("seed_demo", admin_demo=True, stdout=io.StringIO())
        existing.refresh_from_db()
        self.assertFalse(existing.is_staff)
        self.assertFalse(existing.email_verified)
