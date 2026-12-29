from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test import TransactionTestCase


class ModerationMigrationTests(TransactionTestCase):
    def test_existing_reports_closures_and_session_hashes_are_preserved(self):
        initial = [("hub", "0001_initial")]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes("hub")
        executor.migrate(initial)
        try:
            apps = executor.loader.project_state(initial).apps
            User = apps.get_model("hub", "User")
            Startup = apps.get_model("hub", "Startup")
            Opportunity = apps.get_model("hub", "Opportunity")
            Report = apps.get_model("hub", "Report")
            AuditEvent = apps.get_model("hub", "AuditEvent")
            owner = User.objects.create(username="migration_owner", email="migration@example.com")
            startup = Startup.objects.create(
                owner=owner, name="Existing startup", tagline="An existing listing",
                description="Existing reported content before this upgrade.", sector="SaaS",
                stage="MVP", location="Remote", status="approved",
            )
            opportunity = Opportunity.objects.create(
                startup=startup, title="Previously closed request", kind="Mentoring",
                description="A request an administrator previously closed.", is_open=True,
            )
            report = Report.objects.create(reporter=owner, startup=startup, reason="An existing report to retain.")
            AuditEvent.objects.create(actor=owner, action="opportunity_close",
                                      target=f"opportunity:{opportunity.pk}", reason="Previously closed by moderation.")
            executor = MigrationExecutor(connection)
            executor.migrate(latest)
            apps = executor.loader.project_state(latest).apps
            report = apps.get_model("hub", "Report").objects.get(pk=report.pk)
            self.assertEqual(report.target_label, "Existing startup")
            self.assertEqual(report.content_snapshot, startup.description)
            opportunity = apps.get_model("hub", "Opportunity").objects.get(pk=opportunity.pk)
            self.assertFalse(opportunity.is_open)
            self.assertTrue(opportunity.moderation_closed)
            self.assertEqual(apps.get_model("hub", "User").objects.get(pk=owner.pk).session_version, 0)
            self.assertFalse(apps.get_model("hub", "User").objects.get(pk=owner.pk).email_verified)
            self.assertFalse(apps.get_model("hub", "User").objects.get(pk=owner.pk).email_mfa_enabled)
            self.assertFalse(apps.get_model("hub", "AdminMFADevice").objects.exists())
            apps.get_model("hub", "Startup").objects.filter(pk=startup.pk).delete()
            report.refresh_from_db()
            self.assertIsNone(report.startup_id)
            self.assertEqual(report.target_ref, f"startup:{startup.pk}")
        finally:
            MigrationExecutor(connection).migrate(latest)
