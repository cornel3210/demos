from django.db import migrations


def preserve_existing_moderation(apps, schema_editor):
    alias = schema_editor.connection.alias
    Report = apps.get_model("hub", "Report")
    Opportunity = apps.get_model("hub", "Opportunity")
    AuditEvent = apps.get_model("hub", "AuditEvent")
    reports = Report.objects.using(alias).filter(target_ref="").select_related("startup", "opportunity")
    for report in reports.iterator():
        target = report.startup if report.startup_id else report.opportunity
        if target:
            kind = "startup" if report.startup_id else "opportunity"
            report.target_ref = f"{kind}:{target.pk}"
            report.target_label = target.name if report.startup_id else target.title
            report.content_snapshot = target.description
            report.save(using=alias, update_fields=["target_ref", "target_label", "content_snapshot"])
    targets = AuditEvent.objects.using(alias).filter(
        action="opportunity_close", target__startswith="opportunity:",
    ).values_list("target", flat=True)
    for target in targets.iterator():
        try:
            pk = int(target.split(":", 1)[1])
        except ValueError:
            continue
        Opportunity.objects.using(alias).filter(pk=pk).update(is_open=False, moderation_closed=True)


class Migration(migrations.Migration):
    dependencies = [("hub", "0002_alter_auditevent_options_alter_report_options_and_more")]
    operations = [migrations.RunPython(preserve_existing_moderation, migrations.RunPython.noop)]
