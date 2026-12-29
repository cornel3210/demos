from django.conf import settings
from django.core.checks import Error, Tags, register


@register(Tags.security, deploy=True)
def production_email_check(app_configs, **kwargs):
    if settings.DEBUG:
        return []
    if settings.EMAIL_BACKEND in (
        "django.core.mail.backends.console.EmailBackend",
        "django.core.mail.backends.locmem.EmailBackend",
        "django.core.mail.backends.dummy.EmailBackend",
        "django.core.mail.backends.filebased.EmailBackend",
    ):
        return [Error("Production password recovery requires a real email delivery backend.", id="hub.E001")]
    if settings.EMAIL_BACKEND == "django.core.mail.backends.smtp.EmailBackend" and not settings.EMAIL_HOST:
        return [Error("Configure EMAIL_HOST for production SMTP password recovery.", id="hub.E002")]
    return []
