from django.contrib.admin.apps import AdminConfig


class LaunchpadAdminConfig(AdminConfig):
    default_site = "hub.admin_site.LaunchpadAdminSite"
