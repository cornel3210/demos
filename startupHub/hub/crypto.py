from cryptography.fernet import Fernet, MultiFernet
from django.conf import settings
from django.views.decorators.debug import sensitive_variables


@sensitive_variables()
def cipher():
    return MultiFernet([Fernet(key.encode("ascii")) for key in settings.MFA_ENCRYPTION_KEYS])


@sensitive_variables()
def encrypt_secret(value):
    return cipher().encrypt(value.encode("ascii")).decode("ascii")


@sensitive_variables()
def decrypt_secret(value):
    return cipher().decrypt(value.encode("ascii")).decode("ascii")
