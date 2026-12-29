from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.db.models import Q
from hub.models import AdminMFADevice, AuditEvent


class Command(BaseCommand):
    help = "Audited operator recovery for a lost administrator factor. Revokes all sessions and requires fresh MFA enrollment."

    def add_arguments(self, parser):
        parser.add_argument("username")
        parser.add_argument("--reason", required=True)

    @transaction.atomic
    def handle(self, *args, **options):
        reason = options["reason"].strip()
        if not 10 <= len(reason) <= 1000:
            raise CommandError("Provide a recovery reason of 10-1000 characters.")
        user = get_user_model().objects.select_for_update().filter(
            Q(is_staff=True) | Q(is_superuser=True), username=options["username"],
        ).first()
        if not user:
            raise CommandError("Administrator account not found.")
        AdminMFADevice.objects.filter(user=user).delete()
        user.session_version += 1
        user.save(update_fields=["session_version"])
        AuditEvent.objects.create(actor=None, action="admin_mfa_operator_reset", target=f"user:{user.pk}", reason=reason)
        self.stdout.write(self.style.SUCCESS("Administrator sessions revoked. Verified email and fresh MFA enrollment remain mandatory."))
