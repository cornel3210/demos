from django.contrib.admin import AdminSite
from .mfa import mfa_session_valid


class LaunchpadAdminSite(AdminSite):
    def has_permission(self, request):
        return super().has_permission(request) and request.user.email_verified and mfa_session_valid(request)
