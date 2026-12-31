"""Pure helpers for distinguishing newly opened dialogs from stale windows."""


def is_fresh_dialog(hwnd, before_handles):
    """Return whether a nonzero dialog handle was absent from a pre-action snapshot."""
    return bool(hwnd) and hwnd not in before_handles
