import time
from django.contrib import messages
from django.contrib.auth import get_user_model, login
from django.contrib.auth.decorators import login_required
from django.contrib.auth.views import LoginView, PasswordChangeView, PasswordResetConfirmView, PasswordResetView
from django.core.exceptions import PermissionDenied
from django.core.paginator import Paginator
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.http import HttpResponse, HttpResponseBadRequest
from django.shortcuts import get_object_or_404, redirect, render
from django.urls import reverse
from django.views.decorators.http import require_POST
from django.views.decorators.debug import sensitive_post_parameters
from .forms import (ImpersonationForm, MemberAuthenticationForm, MessageForm, NoteForm, OpportunityForm,
                    ProfileForm, ReasonForm, RegisterForm, StartupForm)
from .models import (AuditEvent, Bookmark, Connection, KINDS, Message, Notification,
                     Opportunity, Profile, Report, SECTORS, STAGES, Startup)
from .security import authentication_limited, limited
from .email_verification import send_verification
from .mfa import mfa_session_valid
from .email_mfa import send_email_factor


def public_startups():
    return Startup.objects.filter(status="approved", owner__is_active=True, owner__email_verified=True).select_related("owner", "owner__profile")


def visible_startups(user):
    queryset = Startup.objects.select_related("owner", "owner__profile")
    if user.is_authenticated and user.is_staff:
        return queryset
    visibility = Q(status="approved", owner__is_active=True, owner__email_verified=True)
    if user.is_authenticated:
        visibility |= Q(owner=user)
    return queryset.filter(visibility)


def page(request, queryset, parameter="page"):
    return Paginator(queryset, 12).get_page(request.GET.get(parameter))


def home(request):
    startups = public_startups()
    opportunities = Opportunity.objects.filter(startup__in=startups, is_open=True).select_related("startup")[:4]
    return render(request, "hub/home.html", {
        "startups": startups[:6], "opportunities": opportunities,
        "startup_count": startups.count(),
        "member_count": Profile.objects.filter(user__is_active=True, user__email_verified=True, user__is_staff=False, user__is_superuser=False).count(),
        "opportunity_count": Opportunity.objects.filter(startup__in=startups, is_open=True).count(),
    })


def startup_list(request):
    queryset = public_startups()
    query = request.GET.get("q", "").strip()[:200]
    if query:
        queryset = queryset.filter(Q(name__icontains=query) | Q(tagline__icontains=query) | Q(needs__icontains=query))
    for field in ["sector", "stage"]:
        if request.GET.get(field):
            queryset = queryset.filter(**{field: request.GET[field]})
    if request.GET.get("location"):
        queryset = queryset.filter(location__icontains=request.GET["location"][:100])
    return render(request, "hub/startups.html", {"page_obj": page(request, queryset), "sectors": SECTORS, "stages": STAGES})


def startup_detail(request, pk):
    startup = get_object_or_404(visible_startups(request.user), pk=pk)
    saved = request.user.is_authenticated and Bookmark.objects.filter(user=request.user, startup=startup).exists()
    return render(request, "hub/startup_detail.html", {"startup": startup, "saved": saved})


@login_required
def startup_edit(request, pk=None):
    startup = get_object_or_404(Startup, pk=pk, owner=request.user) if pk else None
    form = StartupForm(request.POST or None, instance=startup)
    if request.method == "POST" and form.is_valid():
        item = form.save(commit=False)
        item.owner = request.user
        item.status = "pending"
        item.save()
        messages.success(request, "Startup submitted for review. Edits to published listings also require review.")
        return redirect("startup_detail", pk=item.pk)
    return render(request, "hub/form.html", {"form": form, "title": "Edit startup" if pk else "Launch your startup",
                                           "subtitle": "Tell the community what you're building. Your listing will be reviewed before publication."})


@login_required
def startup_delete(request, pk):
    startup = get_object_or_404(Startup, pk=pk, owner=request.user)
    if request.method == "POST":
        startup.delete()
        messages.success(request, "Startup deleted.")
        return redirect("dashboard")
    return render(request, "hub/confirm.html", {"title": f"Delete {startup.name}?", "description": "Its opportunities and bookmarks will also be removed."})


@login_required
@require_POST
def bookmark(request, pk):
    startup = get_object_or_404(public_startups(), pk=pk)
    item, created = Bookmark.objects.get_or_create(user=request.user, startup=startup)
    if not created:
        item.delete()
    return redirect("startup_detail", pk=pk)


def opportunity_list(request):
    queryset = Opportunity.objects.filter(startup__in=public_startups(), is_open=True).select_related("startup")
    if request.GET.get("kind"):
        queryset = queryset.filter(kind=request.GET["kind"])
    query = request.GET.get("q", "").strip()[:200]
    if query:
        queryset = queryset.filter(Q(title__icontains=query) | Q(description__icontains=query))
    return render(request, "hub/opportunities.html", {"page_obj": page(request, queryset), "kinds": KINDS})


def opportunity_detail(request, pk):
    opportunity = get_object_or_404(Opportunity.objects.select_related("startup", "startup__owner", "startup__owner__profile"),
                                   pk=pk, startup__in=visible_startups(request.user))
    return render(request, "hub/opportunity_detail.html", {"opportunity": opportunity})


@login_required
def opportunity_edit(request, pk=None):
    with transaction.atomic():
        queryset = Opportunity.objects.select_for_update() if request.method == "POST" else Opportunity.objects
        item = get_object_or_404(queryset, pk=pk, startup__owner=request.user) if pk else None
        form = OpportunityForm(request.POST or None, instance=item, user=request.user)
        if request.method == "POST" and form.is_valid():
            item = form.save()
            messages.success(request, "Opportunity saved.")
            return redirect("opportunity_detail", pk=item.pk)
    return render(request, "hub/form.html", {"form": form, "title": "Edit opportunity" if pk else "Find your next connection",
                                           "subtitle": "Be specific about what you need and what you can offer."})


@login_required
def opportunity_delete(request, pk):
    item = get_object_or_404(Opportunity, pk=pk, startup__owner=request.user)
    if request.method == "POST":
        item.delete()
        return redirect("dashboard")
    return render(request, "hub/confirm.html", {"title": f"Delete {item.title}?", "description": "This opportunity will be permanently removed."})


def members(request):
    queryset = Profile.objects.filter(user__is_active=True, user__email_verified=True, user__is_staff=False, user__is_superuser=False).select_related("user").order_by("name")
    query = request.GET.get("q", "").strip()[:200]
    if query:
        queryset = queryset.filter(Q(name__icontains=query) | Q(skills__icontains=query) | Q(interests__icontains=query))
    return render(request, "hub/members.html", {"page_obj": page(request, queryset)})


def profile(request, pk):
    member = get_object_or_404(Profile.objects.select_related("user"), user_id=pk, user__is_active=True, user__email_verified=True)
    return render(request, "hub/profile.html", {"member": member, "startups": public_startups().filter(owner=member.user)})


@login_required
def profile_edit(request):
    member = Profile.objects.filter(user=request.user).first() or Profile(user=request.user, name=request.user.username)
    form = ProfileForm(request.POST or None, instance=member)
    if request.method == "POST" and form.is_valid():
        form.save()
        messages.success(request, "Profile updated.")
        return redirect("profile", pk=request.user.pk)
    return render(request, "hub/form.html", {"form": form, "title": "Make your introduction", "subtitle": "Your email stays private. Share your expertise and what you're looking for."})


class ThrottledLoginView(LoginView):
    template_name = "registration/login.html"
    authentication_form = MemberAuthenticationForm

    def form_valid(self, form):
        response = super().form_valid(form)
        user = self.request.user
        if user.email_verified and user.email_mfa_enabled and not user.is_staff and not user.is_superuser:
            self.request.session["security_next"] = self.get_success_url()
            result = send_email_factor(self.request)
            if result == "sent":
                messages.success(self.request, "Sign-in code sent. Check your email.")
            elif result == "limited":
                messages.error(self.request, "Too many sign-in emails. Try again in 15 minutes.")
            else:
                messages.error(self.request, "Email delivery is temporarily unavailable. Try again later.")
            return redirect("email_mfa_challenge")
        return response

    def post(self, request, *args, **kwargs):
        if authentication_limited(request):
            return HttpResponse("Too many login attempts. Try again in 15 minutes.", status=429)
        return super().post(request, *args, **kwargs)


class ThrottledResetView(PasswordResetView):
    def post(self, request, *args, **kwargs):
        if authentication_limited(request, "reset", field="email", maximum=5, account_maximum=5):
            return HttpResponse("Too many reset requests. Try again in 15 minutes.", status=429)
        return super().post(request, *args, **kwargs)


class AuditedPasswordChangeView(PasswordChangeView):
    def post(self, request, *args, **kwargs):
        if limited(request, "password_change", 5, identity=str(request.user.pk)):
            return HttpResponse("Too many password change attempts. Try again in 15 minutes.", status=429)
        return super().post(request, *args, **kwargs)

    def form_valid(self, form):
        with transaction.atomic():
            response = super().form_valid(form)
            AuditEvent.objects.create(actor=self.request.user, action="account_password_changed",
                                      target=f"user:{self.request.user.pk}", reason="Account holder changed their password.")
        return response


class AuditedPasswordResetConfirmView(PasswordResetConfirmView):
    def form_valid(self, form):
        with transaction.atomic():
            response = super().form_valid(form)
            AuditEvent.objects.create(actor=form.user, action="account_password_reset",
                                      target=f"user:{form.user.pk}", reason="Password reset using an email recovery token.")
        return response


@sensitive_post_parameters("password1", "password2")
def register(request):
    if request.user.is_authenticated:
        return redirect("dashboard")
    if request.method == "POST" and limited(request, "register", 5):
        return HttpResponse("Too many registration attempts. Try again in 15 minutes.", status=429)
    form = RegisterForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        try:
            with transaction.atomic():
                user = form.save()
                Profile.objects.create(user=user, name=form.cleaned_data["name"])
        except IntegrityError:
            form.add_error(None, "This username or email is unavailable.")
        else:
            login(request, user)
            if send_verification(request, user):
                messages.success(request, "Welcome to Launchpad. Check your email to confirm your account.")
            else:
                messages.error(request, "Your account was created, but email delivery is temporarily unavailable. Use resend to try again.")
            return redirect("email_pending")
    return render(request, "hub/form.html", {"form": form, "title": "Great things start with a connection",
                                           "subtitle": "Join a community of founders, mentors, and people who build."})


@login_required
def dashboard(request):
    return render(request, "hub/dashboard.html", {
        "startups": Startup.objects.filter(owner=request.user),
        "opportunities": Opportunity.objects.filter(startup__owner=request.user).select_related("startup"),
        "saved": public_startups().filter(bookmarks__user=request.user),
        "pending_count": 0 if request.impersonating else Connection.objects.filter(recipient=request.user, status="pending").count(),
    })


@login_required
def connect(request, pk):
    recipient = get_object_or_404(get_user_model(), pk=pk, is_active=True, email_verified=True)
    if recipient == request.user:
        raise PermissionDenied
    opportunity = None
    if request.GET.get("opportunity"):
        try:
            opportunity_id = int(request.GET["opportunity"])
        except (ValueError, TypeError):
            return HttpResponseBadRequest("Invalid opportunity.")
        opportunity = get_object_or_404(Opportunity, pk=opportunity_id, is_open=True,
                                       startup__in=public_startups(), startup__owner=recipient)
    key = ":".join(str(x) for x in sorted([recipient.pk, request.user.pk]))
    existing = Connection.objects.filter(pair_key=key).first()
    if existing and existing.status != "declined":
        messages.info(request, "You already have a connection or pending request with this member.")
        return redirect("inbox")
    form = NoteForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        if limited(request, "connect", 20):
            return HttpResponse("Too many requests. Try again in 15 minutes.", status=429)
        try:
            with transaction.atomic():
                connection = Connection.objects.select_for_update().filter(pair_key=key).first()
                if connection and connection.status != "declined":
                    return redirect("inbox")
                if not connection:
                    connection = Connection(sender=request.user, recipient=recipient)
                connection.sender = request.user
                connection.recipient = recipient
                connection.note = form.cleaned_data["note"]
                connection.opportunity = opportunity
                connection.status = "pending"
                connection.save()
                Notification.objects.create(user=recipient, text=f"{request.user.username} wants to connect.", link=reverse("inbox"))
        except IntegrityError:
            messages.info(request, "A connection request already exists.")
            return redirect("inbox")
        messages.success(request, "Connection request sent.")
        return redirect("inbox")
    return render(request, "hub/form.html", {"form": form, "title": f"Connect with {recipient.profile.name if hasattr(recipient, 'profile') else recipient.username}",
                                           "subtitle": opportunity.title if opportunity else "A thoughtful introduction goes a long way."})


@login_required
def inbox(request):
    connections = Connection.objects.filter(Q(sender=request.user) | Q(recipient=request.user)).select_related(
        "sender", "recipient", "sender__profile", "recipient__profile", "opportunity",
    )
    visible_opportunity_ids = set(Opportunity.objects.filter(
        pk__in=connections.values("opportunity_id"), startup__in=visible_startups(request.user),
    ).values_list("pk", flat=True))
    return render(request, "hub/inbox.html", {"connections": connections, "visible_opportunity_ids": visible_opportunity_ids})


@login_required
@require_POST
def connection_decide(request, pk):
    action = request.POST.get("action")
    if action not in ["accepted", "declined"]:
        return HttpResponseBadRequest("Invalid decision.")
    with transaction.atomic():
        connection = get_object_or_404(Connection.objects.select_for_update(), pk=pk, recipient=request.user, status="pending", sender__is_active=True)
        connection.status = action
        connection.save()
        Notification.objects.create(user=connection.sender, text=f"{request.user.username} {action} your connection request.", link=reverse("inbox"))
    return redirect("inbox")


@login_required
def conversation(request, pk):
    connection = get_object_or_404(
        Connection.objects.filter(Q(sender=request.user) | Q(recipient=request.user)),
        pk=pk, status="accepted", sender__is_active=True, recipient__is_active=True,
    )
    other = connection.recipient if connection.sender == request.user else connection.sender
    form = MessageForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        if limited(request, "message", 60):
            return HttpResponse("Too many messages. Try again in 15 minutes.", status=429)
        with transaction.atomic():
            Message.objects.create(connection=connection, sender=request.user, body=form.cleaned_data["body"])
            Notification.objects.create(user=other, text=f"New message from {request.user.username}.", link=reverse("conversation", args=[pk]))
        return redirect("conversation", pk=pk)
    return render(request, "hub/conversation.html", {"connection": connection, "other": other,
                                                   "chat_messages": connection.messages.select_related("sender"), "form": form})


@login_required
def notifications(request):
    return render(request, "hub/notifications.html", {"page_obj": page(request, request.user.notifications.all())})


@login_required
@require_POST
def notifications_read(request):
    request.user.notifications.filter(is_read=False).update(is_read=True)
    return redirect("notifications")


@login_required
def report(request, kind, pk):
    if kind == "startup":
        target = get_object_or_404(public_startups(), pk=pk)
    elif kind == "opportunity":
        target = get_object_or_404(Opportunity, pk=pk, startup__in=public_startups())
    else:
        raise PermissionDenied
    form = ReasonForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        if limited(request, "report", 10):
            return HttpResponse("Too many reports. Try again in 15 minutes.", status=429)
        Report.objects.create(reporter=request.user, reason=form.cleaned_data["reason"], **{kind: target})
        messages.success(request, "Report sent to our moderation team.")
        return redirect("home")
    return render(request, "hub/form.html", {"form": form, "title": "Report content", "subtitle": "Describe the concern. Your report is shared only with administrators."})


def staff_required(request):
    if not request.user.is_authenticated or not request.user.is_active or not request.user.is_staff or not request.user.email_verified or not mfa_session_valid(request):
        raise PermissionDenied


def moderation(request):
    staff_required(request)
    users = get_user_model().objects.filter(is_staff=False, is_superuser=False).order_by("username")
    query = request.GET.get("q", "").strip()[:100]
    if query:
        users = users.filter(username__icontains=query)
    listings = Startup.objects.exclude(status="pending").select_related("owner")
    listing_query = request.GET.get("listing_q", "").strip()[:100]
    if listing_query:
        listings = listings.filter(Q(name__icontains=listing_query) | Q(owner__username__icontains=listing_query))
    opportunities = Opportunity.objects.select_related("startup")
    opportunity_query = request.GET.get("opportunity_q", "").strip()[:100]
    if opportunity_query:
        opportunities = opportunities.filter(Q(title__icontains=opportunity_query) | Q(startup__name__icontains=opportunity_query))
    audit = AuditEvent.objects.select_related("actor")
    audit_query = request.GET.get("audit_q", "").strip()[:100]
    if audit_query:
        audit = audit.filter(Q(action__icontains=audit_query) | Q(target__icontains=audit_query) | Q(actor__username__icontains=audit_query))
    return render(request, "hub/moderation.html", {
        "pending": page(request, Startup.objects.filter(status="pending").select_related("owner"), "pending_page"),
        "listings": page(request, listings, "listings_page"),
        "reports": page(request, Report.objects.filter(resolved=False).select_related("reporter", "startup", "opportunity"), "reports_page"),
        "opportunities": page(request, opportunities, "opportunities_page"),
        "users_page": page(request, users), "audit": page(request, audit, "audit_page"),
    })


@require_POST
def moderate(request, kind, pk):
    staff_required(request)
    form = ReasonForm(request.POST)
    action = request.POST.get("action")
    if not form.is_valid():
        messages.error(request, "Provide a moderation reason of at least 10 characters.")
        return redirect("moderation")
    with transaction.atomic():
        if kind == "startup" and action in ["approved", "hidden"]:
            target = get_object_or_404(Startup.objects.select_for_update(), pk=pk)
            target.status = action
            target.save()
            Notification.objects.create(user=target.owner, text=f"{target.name}: {target.get_status_display()}.", link=reverse("startup_detail", args=[pk]))
        elif kind == "report" and action == "resolved":
            target = get_object_or_404(Report.objects.select_for_update(), pk=pk, resolved=False)
            target.resolved = True
            target.save()
        elif kind == "user" and action in ["suspend", "activate"]:
            target = get_object_or_404(get_user_model().objects.select_for_update(), pk=pk, is_staff=False, is_superuser=False)
            target.is_active = action == "activate"
            if action == "suspend":
                target.session_version += 1
            target.save()
        elif kind == "opportunity" and action in ["close", "reopen"]:
            target = get_object_or_404(Opportunity.objects.select_for_update(), pk=pk)
            target.is_open = action == "reopen"
            target.moderation_closed = action == "close"
            target.save()
            status_text = "closed" if action == "close" else "reopened"
            Notification.objects.create(user=target.startup.owner, text=f"{target.title}: {status_text} by an administrator.",
                                        link=reverse("opportunity_detail", args=[pk]))
        else:
            return HttpResponseBadRequest("Invalid moderation action.")
        AuditEvent.objects.create(actor=request.user, action=f"{kind}_{action}", target=f"{kind}:{pk}", reason=form.cleaned_data["reason"])
    messages.success(request, "Moderation action recorded.")
    return redirect("moderation")


@sensitive_post_parameters("password")
def impersonate(request, pk):
    staff_required(request)
    target = get_object_or_404(get_user_model(), pk=pk, is_active=True, is_staff=False, is_superuser=False)
    form = ImpersonationForm(request.POST or None)
    if request.method == "POST":
        ip_limited = limited(request, "support", 5)
        actor_limited = limited(request, "support_actor", 5, identity=str(request.user.pk))
        if ip_limited or actor_limited:
            return HttpResponse("Too many support authentication attempts. Try again in 15 minutes.", status=429)
        if form.is_valid():
            if not request.user.check_password(form.cleaned_data["password"]):
                form.add_error("password", "Incorrect administrator password.")
            else:
                request.session.cycle_key()
                request.session["support_target"] = target.pk
                request.session["support_expires"] = time.time() + 900
                AuditEvent.objects.create(actor=request.user, action="impersonation_started", target=f"user:{pk}", reason=form.cleaned_data["reason"])
                return redirect("dashboard")
    return render(request, "hub/form.html", {"form": form, "title": f"Support view: {target.username}",
                                           "subtitle": "15-minute read-only access. Account changes and private conversations are unavailable. Enter your password and a support reason."})


@require_POST
def support_stop(request):
    actor = getattr(request, "support_actor", None)
    if not actor:
        return redirect("home")
    AuditEvent.objects.create(actor=actor, action="impersonation_stopped", target=f"user:{request.support_target_id}", reason="Administrator ended support session.")
    for key in ["support_target", "support_expires"]:
        request.session.pop(key, None)
    request.session.cycle_key()
    return redirect("moderation")
