import hashlib
import unicodedata
from datetime import timedelta
from django.db.models import F
from django.utils import timezone
from .models import RateLimit


def limited(request, scope, maximum=10, identity=None):
    # REMOTE_ADDR is trusted; forwarded headers must not let clients evade limits.
    if identity is None:
        identity = request.META.get("REMOTE_ADDR", "")
    key = hashlib.sha256(f"{scope}:{identity}".encode()).hexdigest()
    now = timezone.now()
    RateLimit.objects.get_or_create(key=key, defaults={"window_start": now})
    # Conditional updates serialize resets and increments even without row locks.
    RateLimit.objects.filter(key=key, window_start__lte=now - timedelta(minutes=15)).update(
        count=0, window_start=now,
    )
    RateLimit.objects.filter(key=key, count__lte=maximum).update(count=F("count") + 1)
    return RateLimit.objects.values_list("count", flat=True).get(key=key) > maximum


def authentication_limited(request, scope="login", field="username", maximum=10, account_maximum=20):
    ip_limited = limited(request, scope, maximum)
    identity = unicodedata.normalize("NFKC", request.POST.get(field, "")).strip().casefold()
    account_limited = limited(request, f"{scope}_account", account_maximum, identity=identity)
    return ip_limited or account_limited
