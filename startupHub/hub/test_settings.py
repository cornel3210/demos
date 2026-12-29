import os
import subprocess
import sys
from django.conf import settings
from django.core.management.utils import get_random_secret_key
from django.test import SimpleTestCase, override_settings
from .checks import production_email_check
from cryptography.fernet import Fernet


class ProductionSettingsTests(SimpleTestCase):
    def load_settings(self, **overrides):
        environment = os.environ.copy()
        environment.update({
            "DJANGO_SETTINGS_MODULE": "config.settings", "DEBUG": "false",
            "SECRET_KEY": get_random_secret_key(), "ALLOWED_HOSTS": "launchpad.example.com",
            "MFA_ENCRYPTION_KEYS": Fernet.generate_key().decode("ascii"),
        })
        environment.update(overrides)
        return subprocess.run(
            [sys.executable, "-c", "from django.conf import settings; print(settings.DEBUG)"],
            env=environment, cwd=settings.BASE_DIR, capture_output=True, text=True, timeout=10,
        )

    def test_production_rejects_missing_weak_secrets_and_wildcard_hosts(self):
        for overrides in [
            {"SECRET_KEY": ""}, {"SECRET_KEY": "weak"}, {"SECRET_KEY": "x" * 60},
            {"ALLOWED_HOSTS": ""}, {"ALLOWED_HOSTS": "*"},
        ]:
            with self.subTest(overrides=tuple(overrides)):
                self.assertNotEqual(self.load_settings(**overrides).returncode, 0)
        result = self.load_settings()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "False")

    def test_production_recovery_requires_real_email_delivery(self):
        with override_settings(DEBUG=False, EMAIL_BACKEND="django.core.mail.backends.console.EmailBackend"):
            self.assertEqual(production_email_check(None)[0].id, "hub.E001")
        with override_settings(DEBUG=False, EMAIL_BACKEND="django.core.mail.backends.smtp.EmailBackend", EMAIL_HOST=""):
            self.assertEqual(production_email_check(None)[0].id, "hub.E002")
        with override_settings(DEBUG=False, EMAIL_BACKEND="django.core.mail.backends.smtp.EmailBackend", EMAIL_HOST="smtp.example.com"):
            self.assertEqual(production_email_check(None), [])

    def test_production_requires_valid_mfa_encryption_keys(self):
        for key in ["", "invalid-key"]:
            self.assertNotEqual(self.load_settings(MFA_ENCRYPTION_KEYS=key).returncode, 0)
