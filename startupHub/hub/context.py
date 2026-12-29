def navigation(request):
    count = 0
    if request.user.is_authenticated and not getattr(request, "impersonating", False):
        count = request.user.notifications.filter(is_read=False).count()
    return {"unread_count": count}
