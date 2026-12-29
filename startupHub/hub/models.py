from django.conf import settings
from django.contrib.auth.models import AbstractUser
from django.core.validators import MinLengthValidator, URLValidator
from django.db import models
from django.db.models import Q
from django.db.models.functions import Lower
from django.utils.crypto import salted_hmac
import base64
import re
from django_otp.models import Device, ThrottlingMixin, TimestampMixin
from django_otp.oath import TOTP
from .crypto import decrypt_secret
from cryptography.fernet import InvalidToken

USER = settings.AUTH_USER_MODEL
SECTORS = [(x, x) for x in ["AI & ML", "Climate", "Fintech", "Health", "Education", "SaaS", "Consumer", "Other"]]
STAGES = [(x, x) for x in ["Idea", "Prototype", "MVP", "Growing", "Scaling"]]
KINDS = [(x, x) for x in ["Mentoring", "Funding", "Cofounder", "Partnership", "Collaboration"]]


class User(AbstractUser):
    email = models.EmailField(unique=True)
    session_version = models.PositiveIntegerField(default=0)
    email_verified = models.BooleanField(default=False)
    email_mfa_enabled = models.BooleanField(default=False)

    def save(self, *args, **kwargs):
        update_fields = kwargs.get("update_fields")
        if self.pk and (update_fields is None or "email" in update_fields):
            previous = type(self).objects.filter(pk=self.pk).values("email", "session_version").first()
            if previous and previous["email"].strip().casefold() != self.email.strip().casefold():
                self.email_verified = False
                self.session_version = max(previous["session_version"], self.session_version) + 1
                if update_fields is not None:
                    kwargs["update_fields"] = set(update_fields) | {"email_verified", "session_version"}
        super().save(*args, **kwargs)

    def _get_session_auth_hash(self, secret=None):
        if not self.session_version:
            return super()._get_session_auth_hash(secret=secret)
        return salted_hmac(
            "django.contrib.auth.models.AbstractBaseUser.get_session_auth_hash",
            f"{self.password}:{self.session_version}", secret=secret, algorithm="sha256",
        ).hexdigest()

    class Meta:
        constraints = [
            models.UniqueConstraint(Lower("username"), name="username_case_insensitive"),
            models.UniqueConstraint(Lower("email"), name="email_case_insensitive"),
        ]


class Profile(models.Model):
    user = models.OneToOneField(USER, on_delete=models.CASCADE, related_name="profile")
    name = models.CharField(max_length=100)
    headline = models.CharField(max_length=160, blank=True)
    bio = models.TextField(max_length=2000, blank=True)
    location = models.CharField(max_length=100, blank=True)
    skills = models.CharField(max_length=250, blank=True)
    interests = models.CharField(max_length=250, blank=True)
    website = models.URLField(blank=True, validators=[URLValidator(schemes=["https", "http"])])

    def __str__(self):
        return self.name or self.user.username


class Startup(models.Model):
    owner = models.ForeignKey(USER, on_delete=models.CASCADE, related_name="startups")
    name = models.CharField(max_length=100)
    tagline = models.CharField(max_length=180)
    description = models.TextField(max_length=6000, validators=[MinLengthValidator(30)])
    sector = models.CharField(max_length=30, choices=SECTORS)
    stage = models.CharField(max_length=20, choices=STAGES)
    location = models.CharField(max_length=100)
    website = models.URLField(blank=True, validators=[URLValidator(schemes=["https", "http"])])
    needs = models.CharField(max_length=300, blank=True)
    status = models.CharField(max_length=10, choices=[
        ("pending", "Pending review"), ("approved", "Published"), ("hidden", "Hidden"),
    ], default="pending")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created_at"]

    def __str__(self):
        return self.name


class Opportunity(models.Model):
    startup = models.ForeignKey(Startup, on_delete=models.CASCADE, related_name="opportunities")
    title = models.CharField(max_length=150)
    kind = models.CharField(max_length=20, choices=KINDS)
    description = models.TextField(max_length=4000, validators=[MinLengthValidator(20)])
    budget = models.CharField(max_length=100, blank=True, help_text="Optional: range, equity discussion, or volunteer.")
    is_open = models.BooleanField(default=True)
    moderation_closed = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]

    def __str__(self):
        return self.title


class Bookmark(models.Model):
    user = models.ForeignKey(USER, on_delete=models.CASCADE)
    startup = models.ForeignKey(Startup, on_delete=models.CASCADE, related_name="bookmarks")

    class Meta:
        constraints = [models.UniqueConstraint(fields=["user", "startup"], name="unique_bookmark")]


class Connection(models.Model):
    sender = models.ForeignKey(USER, on_delete=models.CASCADE, related_name="sent_connections")
    recipient = models.ForeignKey(USER, on_delete=models.CASCADE, related_name="received_connections")
    pair_key = models.CharField(max_length=80, unique=True)
    note = models.TextField(max_length=1000)
    opportunity = models.ForeignKey(Opportunity, on_delete=models.SET_NULL, null=True, blank=True)
    status = models.CharField(max_length=10, choices=[
        ("pending", "Pending"), ("accepted", "Accepted"), ("declined", "Declined"),
    ], default="pending")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]
        constraints = [models.CheckConstraint(condition=~Q(sender=models.F("recipient")), name="no_self_connection")]

    def save(self, *args, **kwargs):
        self.pair_key = ":".join(str(x) for x in sorted([self.sender_id, self.recipient_id]))
        super().save(*args, **kwargs)


class Message(models.Model):
    connection = models.ForeignKey(Connection, on_delete=models.CASCADE, related_name="messages")
    sender = models.ForeignKey(USER, on_delete=models.CASCADE)
    body = models.TextField(max_length=4000)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["created_at"]


class Notification(models.Model):
    user = models.ForeignKey(USER, on_delete=models.CASCADE, related_name="notifications")
    text = models.CharField(max_length=250)
    link = models.CharField(max_length=200)
    is_read = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]


class Report(models.Model):
    reporter = models.ForeignKey(USER, on_delete=models.SET_NULL, null=True)
    startup = models.ForeignKey(Startup, on_delete=models.SET_NULL, null=True, blank=True)
    opportunity = models.ForeignKey(Opportunity, on_delete=models.SET_NULL, null=True, blank=True)
    target_ref = models.CharField(max_length=150, blank=True)
    target_label = models.CharField(max_length=150, blank=True)
    content_snapshot = models.TextField(max_length=6500, blank=True)
    reason = models.TextField(max_length=1000)
    resolved = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)

    def save(self, *args, **kwargs):
        if not self.target_ref:
            target = self.startup if self.startup_id else self.opportunity
            if target:
                kind = "startup" if self.startup_id else "opportunity"
                self.target_ref = f"{kind}:{target.pk}"
                self.target_label = target.name if self.startup_id else target.title
                self.content_snapshot = target.description
        super().save(*args, **kwargs)

    class Meta:
        ordering = ["-created_at", "-pk"]
        constraints = [models.CheckConstraint(
            condition=(Q(startup__isnull=False, opportunity__isnull=True) |
                       Q(startup__isnull=True, opportunity__isnull=False) |
                       (Q(startup__isnull=True, opportunity__isnull=True) & ~Q(target_ref=""))),
            name="one_report_target",
        )]


class AuditEvent(models.Model):
    actor = models.ForeignKey(USER, on_delete=models.SET_NULL, null=True, related_name="audit_actions")
    action = models.CharField(max_length=80)
    target = models.CharField(max_length=150)
    reason = models.TextField(max_length=1000)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at", "-pk"]


class RateLimit(models.Model):
    key = models.CharField(max_length=64, unique=True)
    count = models.PositiveIntegerField(default=0)
    window_start = models.DateTimeField()


class AdminMFADevice(ThrottlingMixin, TimestampMixin, Device):
    encrypted_key = models.TextField()
    last_t = models.BigIntegerField(default=-1)
    drift = models.SmallIntegerField(default=0)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["user"], name="one_admin_mfa_device")]

    @property
    def key(self):
        return decrypt_secret(self.encrypted_key)

    @property
    def bin_key(self):
        return base64.b32decode(self.key)

    def get_throttle_factor(self):
        return 1

    def verify_token(self, token):
        if not self.verify_is_allowed()[0]:
            return False
        valid = False
        if re.fullmatch(r"[0-9]{6}", str(token)):
            try:
                totp = TOTP(self.bin_key, step=30, digits=6, drift=self.drift)
                valid = totp.verify(int(token), tolerance=1, min_t=self.last_t + 1)
            except InvalidToken:
                valid = False
            if valid:
                self.last_t, self.drift = totp.t(), totp.drift
        if valid:
            self.throttle_reset(commit=False)
            self.set_last_used_timestamp(commit=False)
        else:
            self.throttle_increment(commit=False)
        self.save()
        return valid


class MFARecoveryCode(models.Model):
    device = models.ForeignKey(AdminMFADevice, on_delete=models.CASCADE, related_name="recovery_codes")
    digest = models.CharField(max_length=64, unique=True)


class EmailMFAChallenge(models.Model):
    user = models.ForeignKey(USER, on_delete=models.CASCADE)
    nonce = models.CharField(max_length=64, unique=True)
    code_digest = models.CharField(max_length=64)
    expires_at = models.DateTimeField()
    attempts = models.PositiveSmallIntegerField(default=0)
    consumed = models.BooleanField(default=False)
