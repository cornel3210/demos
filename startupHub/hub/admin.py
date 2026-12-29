from django.contrib import admin
from django.contrib.auth.models import Group
from .forms import AdminMemberAuthenticationForm
from .mfa import mfa_session_valid
from .models import AuditEvent, Opportunity, Profile, Report, Startup, User


class InspectAdmin(admin.ModelAdmin):
    def has_view_permission(self, request, obj=None):
        return request.user.is_active and request.user.is_staff and request.user.email_verified and mfa_session_valid(request)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(Startup)
class StartupAdmin(InspectAdmin):
    list_display = ["name", "owner", "sector", "stage", "status"]
    list_filter = ["status", "sector"]
    search_fields = ["name", "tagline"]


@admin.register(AuditEvent)
class AuditAdmin(InspectAdmin):
    list_display = ["created_at", "actor", "action", "target"]
    list_filter = ["action"]


for model in [Profile, Opportunity, Report]:
    admin.site.register(model, InspectAdmin)

@admin.register(User)
class UserAdmin(InspectAdmin):
    list_display = ["username", "is_active", "is_staff", "email_verified"]
    fields = ["username", "is_active", "is_staff", "email_verified", "date_joined"]
    search_fields = ["username"]


admin.site.unregister(Group)
admin.site.login_form = AdminMemberAuthenticationForm

# Private conversations are intentionally not exposed in the operational admin.
admin.site.site_header = "Launchpad administration"
