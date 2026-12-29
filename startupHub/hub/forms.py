from django import forms
from django.contrib.admin.forms import AdminAuthenticationForm
from django.contrib.auth import get_user_model
from django.contrib.auth.forms import AuthenticationForm, UserCreationForm
from .models import Opportunity, Profile, Startup


class RegisterForm(UserCreationForm):
    email = forms.EmailField()
    name = forms.CharField(max_length=100, label="Your name")

    class Meta:
        model = get_user_model()
        fields = ["username", "name", "email", "password1", "password2"]

    def clean_email(self):
        email = self.cleaned_data["email"].strip().lower()
        if get_user_model().objects.filter(email__iexact=email).exists():
            raise forms.ValidationError("This email cannot be used. Try signing in or resetting your password.")
        return email

    def clean_username(self):
        username = self.cleaned_data["username"].lower()
        if get_user_model().objects.filter(username__iexact=username).exists():
            raise forms.ValidationError("This username is unavailable.")
        return username


class MemberAuthenticationForm(AuthenticationForm):
    def clean_username(self):
        username = self.cleaned_data["username"]
        return get_user_model().objects.filter(username__iexact=username).values_list("username", flat=True).first() or username


class AdminMemberAuthenticationForm(MemberAuthenticationForm, AdminAuthenticationForm):
    pass


class ProfileForm(forms.ModelForm):
    class Meta:
        model = Profile
        fields = ["name", "headline", "bio", "location", "skills", "interests", "website"]
        widgets = {"bio": forms.Textarea(attrs={"rows": 4})}


class StartupForm(forms.ModelForm):
    class Meta:
        model = Startup
        fields = ["name", "tagline", "description", "sector", "stage", "location", "website", "needs"]
        widgets = {"description": forms.Textarea(attrs={"rows": 6})}


class OpportunityForm(forms.ModelForm):
    class Meta:
        model = Opportunity
        fields = ["startup", "title", "kind", "description", "budget", "is_open"]
        widgets = {"description": forms.Textarea(attrs={"rows": 5})}

    def __init__(self, *args, user, **kwargs):
        super().__init__(*args, **kwargs)
        self.fields["startup"].queryset = Startup.objects.filter(owner=user)
        if self.instance.moderation_closed:
            self.fields["is_open"].help_text = "Closed by an administrator. Only an administrator can reopen this request."

    def clean_is_open(self):
        is_open = self.cleaned_data["is_open"]
        if is_open and self.instance.moderation_closed:
            raise forms.ValidationError("This request was closed by an administrator and cannot be reopened here.")
        return is_open


class NoteForm(forms.Form):
    note = forms.CharField(min_length=10, max_length=1000, widget=forms.Textarea(attrs={"rows": 4}),
                           label="Introduce yourself", help_text="Share what you can offer and why you would like to connect.")


class MessageForm(forms.Form):
    body = forms.CharField(max_length=4000, widget=forms.Textarea(attrs={"rows": 3}), label="Your message")


class ReasonForm(forms.Form):
    reason = forms.CharField(min_length=10, max_length=1000, widget=forms.Textarea(attrs={"rows": 3}))


class ImpersonationForm(ReasonForm):
    password = forms.CharField(widget=forms.PasswordInput(attrs={"autocomplete": "current-password"}), label="Your administrator password")


class ReauthenticateForm(forms.Form):
    password = forms.CharField(widget=forms.PasswordInput(attrs={"autocomplete": "current-password"}), label="Your administrator password")


class MFAChallengeForm(forms.Form):
    token = forms.CharField(max_length=64, label="Authenticator or recovery code",
                           widget=forms.TextInput(attrs={"autocomplete": "one-time-code", "autofocus": True}))


class MFARecoveryForm(ReauthenticateForm, MFAChallengeForm):
    pass


class EmailMFAForm(forms.Form):
    code = forms.RegexField(r"^[0-9]{8}$", max_length=8, label="Email sign-in code",
                            widget=forms.TextInput(attrs={"autocomplete": "one-time-code", "inputmode": "numeric"}))


class MemberSecurityForm(forms.Form):
    password = forms.CharField(label="Your password", widget=forms.PasswordInput(attrs={"autocomplete": "current-password"}))
