from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from hub.crypto import decrypt_secret, encrypt_secret
from hub.models import AdminMFADevice, AuditEvent


class Command(BaseCommand):
    help = "Re-encrypt authenticator secrets with the first MFA_ENCRYPTION_KEYS key while retaining old keys for decryption."

    def add_arguments(self, parser):
        parser.add_argument("--reason", required=True)

    @transaction.atomic
    def handle(self, *args, **options):
        reason = options["reason"].strip()
        if not 10 <= len(reason) <= 1000:
            raise CommandError("Provide a rotation reason of 10-1000 characters.")
        count = 0
        for device in AdminMFADevice.objects.select_for_update().iterator():
            device.encrypted_key = encrypt_secret(decrypt_secret(device.encrypted_key))
            device.save(update_fields=["encrypted_key"])
            AuditEvent.objects.create(actor=None, action="admin_mfa_key_rotated", target=f"user:{device.user_id}", reason=reason)
            count += 1
        self.stdout.write(self.style.SUCCESS(f"Re-encrypted {count} administrator authenticator secret(s)."))
