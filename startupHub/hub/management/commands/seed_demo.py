import secrets
from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from hub.models import Opportunity, Profile, Startup


class Command(BaseCommand):
    help = "Create fictional showcase data with non-login demo members. Safe to rerun."

    def add_arguments(self, parser):
        parser.add_argument("--login-demo", action="store_true", help="Enable six fictional member logins in development only.")
        parser.add_argument("--admin-demo", action="store_true", help="Create a fictional development administrator requiring MFA enrollment.")

    @transaction.atomic
    def handle(self, *args, **options):
        if (options["login_demo"] or options["admin_demo"]) and not settings.DEBUG:
            raise CommandError("Demo logins are available only in development.")
        people = [
            ("alex_demo", "Alex Morgan", "Climate founder & systems thinker", "London, UK", "Climate tech, operations, circular economy", "Climate innovation, partnerships"),
            ("maya_demo", "Maya Chen", "Building useful AI for everyday teams", "San Francisco, US", "Machine learning, product, engineering", "AI mentorship, cofounders"),
            ("jordan_demo", "Jordan Rivera", "Making financial confidence accessible", "Austin, US", "Fintech, UX design, growth", "Funding introductions, product strategy"),
            ("sam_demo", "Sam Patel", "Healthcare should work for everyone", "Toronto, CA", "Digital health, research, partnerships", "Health, mentoring"),
            ("lea_demo", "Lea Fischer", "Learning without limits", "Berlin, DE", "Education, community building, design", "Education, collaborators"),
            ("noah_demo", "Noah Okafor", "Less busywork. More meaningful work.", "Remote", "SaaS, automation, engineering", "Cofounders, partnerships"),
        ]
        founders = []
        for username, name, headline, location, skills, interests in people:
            user, created = get_user_model().objects.get_or_create(username=username, defaults={"email": f"{username}@example.invalid"})
            if created:
                user.set_unusable_password()
                user.email_verified = True
                user.save()
            elif not user.has_usable_password() and user.email == f"{username}@example.invalid":
                user.email_verified = True
                user.save(update_fields=["email_verified"])
            Profile.objects.get_or_create(user=user, defaults={
                "name": name, "headline": headline, "location": location,
                "skills": skills, "interests": interests,
                "bio": "Fictional showcase profile. Passionate about turning ambitious ideas into practical solutions and meeting people who care about what they build.",
            })
            founders.append(user)
        entries = [
            ("Releaf", "Making a circular economy feel like second nature.", "Climate", "MVP", "Mentors in sustainability · Retail partners", "We help neighborhood businesses keep useful materials out of landfills. Our platform matches surplus resources with local makers and tracks the impact of every exchange."),
            ("Orbit AI", "A quieter inbox. A clearer head. A smarter workday.", "AI & ML", "Prototype", "Technical cofounder · Early-stage funding", "Orbit turns scattered team knowledge into clear, actionable answers. We are building an AI workspace that helps small teams find what matters without adding another layer of busywork."),
            ("Nestwise", "Financial confidence, one small step at a time.", "Fintech", "MVP", "Fintech mentors · Growth collaborators", "Nestwise makes financial learning approachable with practical, bite-sized lessons. We are designing tools that help young adults build healthy money habits and understand everyday decisions."),
            ("Kindred Health", "Connecting care to the people who need it.", "Health", "Growing", "Healthcare partners · Funding introductions", "Kindred Health helps community clinics coordinate patient follow-ups and local support resources. Our mission is to make accessible care simpler for both patients and their care teams."),
            ("Little Leap", "Big curiosity. Little lessons. Lifelong possibilities.", "Education", "Prototype", "Learning designers · Mentor", "Little Leap creates project-based learning experiences for curious young minds. We bring teachers and families together through hands-on activities that turn everyday questions into discoveries."),
            ("Flowstate", "Give your team more room to do their best work.", "SaaS", "MVP", "Co-builders · Agency partners", "Flowstate automates routine handoffs for independent creative teams. We replace scattered status updates with a simple workspace that keeps projects moving and gives people time to focus."),
        ]
        startups = []
        for owner, (name, tagline, sector, stage, needs, description) in zip(founders, entries):
            startup, _ = Startup.objects.get_or_create(owner=owner, name=name, defaults={
                "tagline": tagline, "sector": sector, "stage": stage, "needs": needs,
                "description": description, "location": owner.profile.location, "status": "approved",
            })
            startups.append(startup)
        requests = [
            (0, "Help us scale a greener future", "Mentoring", "We're looking for a sustainability mentor who has taken a circular-economy product from pilot to scale. Share your experience with retail adoption and help us prioritize our next steps.", "Flexible mentoring arrangement"),
            (1, "A technical cofounder for Orbit AI", "Cofounder", "Join us in building a thoughtful AI workspace. We're seeking a hands-on engineering partner with experience shipping reliable products and a shared interest in useful, responsible automation.", "Equity discussion"),
            (3, "Partners for community-first care", "Partnership", "We're seeking clinics and community organizations interested in piloting a simpler follow-up workflow. Let's design an accessible care experience with the people who will use it.", "Pilot partnership"),
            (2, "Our next chapter needs a believer", "Funding", "We're ready for conversations with early-stage investors who care about financial education. We'd value introductions, feedback on our pitch, and perspectives on sustainable growth.", "Seed-stage introductions"),
            (4, "Make learning come alive with us", "Collaboration", "Calling educators and learning designers: help us shape hands-on activities for our next pilot. Bring your classroom experience and curiosity to a small, ambitious team.", "Project terms to discuss"),
        ]
        for index, title, kind, description, budget in requests:
            Opportunity.objects.get_or_create(startup=startups[index], title=title, defaults={
                "kind": kind, "description": description, "budget": budget,
            })
        if options["login_demo"]:
            for user in founders:
                if user.email != f"{user.username}@example.invalid" or user.is_staff or user.is_superuser:
                    raise CommandError("Refusing to enable login for a non-demo or administrative account.")
                if user.has_usable_password():
                    self.stdout.write(f"{user.username}: existing password retained.")
                    continue
                password = secrets.token_urlsafe(18)
                user.set_password(password)
                user.save(update_fields=["password"])
                self.stdout.write(f"Demo member: {user.username} | Password: {password}")
            self.stdout.write(self.style.SUCCESS("Fictional demo data ready. Six development member logins enabled; no admin privileges."))
        else:
            self.stdout.write(self.style.SUCCESS("Fictional demo data ready. New demo users have no usable passwords."))
        if options["admin_demo"]:
            username = "launchpad_admin_demo"
            email = f"{username}@example.invalid"
            administrator, created = get_user_model().objects.get_or_create(username=username, defaults={
                "email": email, "email_verified": True, "is_staff": True,
            })
            if administrator.email != email or not administrator.is_staff or administrator.is_superuser:
                raise CommandError("Refusing to change an existing non-demo administrator account.")
            if created:
                password = secrets.token_urlsafe(18)
                administrator.set_password(password)
                administrator.save(update_fields=["password"])
                self.stdout.write(f"Demo administrator: {username} | Password: {password}")
            else:
                self.stdout.write(f"{username}: existing password and MFA enrollment retained.")
            Profile.objects.get_or_create(user=administrator, defaults={
                "name": "Launchpad Demo Moderator", "bio": "Fictional development moderator for testing administration.",
            })
            Startup.objects.get_or_create(owner=founders[0], name="Releaf Community Pilot", defaults={
                "tagline": "A fictional pilot awaiting moderator review.",
                "description": "A fictional community recycling pilot submitted for approval so moderators can try the review workflow.",
                "sector": "Climate", "stage": "Prototype", "location": "London, UK", "status": "pending",
            })
            self.stdout.write(self.style.SUCCESS("Demo administrator ready. MFA enrollment is mandatory before moderation or impersonation."))
