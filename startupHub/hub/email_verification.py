from smtplib import SMTPException
from django.conf import settings
from django.core import signing
from django.core.mail import send_mail
from django.urls import reverse
from django.utils.crypto import salted_hmac

SALT = "launchpad.email.verification"


def email_proof(user):
    return salted_hmac(SALT, f"{user.pk}:{user.email.strip().casefold()}:{user.password}:{user.session_version}:{user.email_verified}",
                       algorithm="sha256").hexdigest()


def verification_token(user):
    return signing.dumps({"uid": user.pk, "proof": email_proof(user)}, salt=SALT, compress=True)


def send_verification(request, user):
    link = request.build_absolute_uri(reverse("email_verify", args=[verification_token(user)]))
    try:
        send_mail("Verify your Launchpad email", f"Confirm your email to participate in Launchpad.\n\n{link}\n\n"
                  "This link expires in 24 hours and can be used once. If you did not create this account, ignore this email.",
                  settings.DEFAULT_FROM_EMAIL, [user.email], fail_silently=False)
    except (SMTPException, OSError):
        return False
    return True
