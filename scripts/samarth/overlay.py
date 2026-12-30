"""Instant, friendly always-on-top status card for Samarth automation on Windows.

Uses native Win32 GDI via ctypes (zero PowerShell startup, zero tkinter needed):
- Appears in < 20 ms (vs ~2.8 s PowerShell cold start).
- Positioned at the bottom-right footer edge, below the Map Items grid and its OCR region.
- Uses WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST (never steals focus/Enter).
- Lives in a daemon thread inside the Python process, so it is IMPOSSIBLE to stay
  orphaned on the desktop after execution stops or finishes.
"""
import ctypes
from ctypes import wintypes
import sys
import threading
import time

_UNDO_SECONDS = 10.0


class AutomationCancelled(RuntimeError):
    """Raised when the user clicks Cancel and the Undo countdown expires."""


_LOCK = threading.Lock()
_RESUME_EVENT = threading.Event()
_RESUME_EVENT.set()

_STATE = {
    "thread": None,
    "hwnd": 0,
    "stop": False,
    "title": "Working on your bill…",
    "step": "Getting things ready…",
    "start_at": 0.0,
    "samarth_pid": 0,
    "cancel_deadline": 0.0,
    "cancelled": False,
    "btn_rect": None,
    "btn_mode": "cancel",
}


def request_cancel(undo_seconds=_UNDO_SECONDS):
    """Pause automation immediately and start the Undo countdown timer."""
    with _LOCK:
        _STATE["cancel_deadline"] = time.time() + max(0.0, float(undo_seconds))
        _STATE["cancelled"] = False
        _RESUME_EVENT.clear()


def undo_cancel():
    """Cancel the pending cancellation and resume automation immediately."""
    with _LOCK:
        _STATE["cancel_deadline"] = 0.0
        _STATE["cancelled"] = False
        _RESUME_EVENT.set()


def is_cancel_pending():
    with _LOCK:
        return bool(_STATE["cancel_deadline"] > 0.0 and not _STATE["cancelled"])


def wait_if_cancelled():
    """Block while paused for Undo; return normally if undone, raise AutomationCancelled on timeout."""
    while True:
        with _LOCK:
            if _STATE["cancelled"]:
                raise AutomationCancelled("Cancelled by user")
            deadline = _STATE["cancel_deadline"]
            if deadline <= 0.0:
                return
            remaining = deadline - time.time()
            if remaining <= 0.0:
                _STATE["cancelled"] = True
                _STATE["stop"] = True
                _RESUME_EVENT.set()
                raise AutomationCancelled("Cancelled by user")
        _RESUME_EVENT.wait(timeout=min(0.1, max(0.01, remaining)))

# Pure-Python safe no-ops on macOS / Linux
if sys.platform == "win32":
    import win32api
    import win32con
    import win32gui

    user32 = ctypes.windll.user32
    gdi32 = ctypes.windll.gdi32
    kernel32 = ctypes.windll.kernel32

    _W = 420
    _H = 78
    _CLASS_NAME = "SamarthFriendlyCard"
    _CLASS_REGISTERED = False

    def _rgb(r, g, b):
        return r | (g << 8) | (b << 16)

    _COL_BORDER = _rgb(186, 230, 253)    # soft sky-blue border
    _COL_BG = _rgb(255, 255, 255)        # clean white card
    _COL_ACCENT = _rgb(14, 165, 233)     # friendly sky blue
    _COL_TITLE = _rgb(3, 105, 161)       # calm deep blue
    _COL_STEP = _rgb(51, 65, 85)         # slate text
    _COL_HINT = _rgb(100, 116, 139)      # soft muted hint
    _COL_PILL = _rgb(240, 249, 255)      # pale sky pill
    _COL_TRACK = _rgb(224, 242, 254)     # progress track
    _COL_THUMB = _rgb(56, 189, 248)      # gentle moving bar
    _COL_WARN_BORDER = _rgb(252, 165, 165)
    _COL_WARN_ACCENT = _rgb(220, 38, 38)
    _COL_WARN_TITLE = _rgb(153, 27, 27)
    _COL_WARN_TRACK = _rgb(254, 226, 226)
    _COL_WARN_THUMB = _rgb(239, 68, 68)
    _COL_CANCEL_BG = _rgb(220, 38, 38)
    _COL_UNDO_BG = _rgb(22, 163, 74)
    _COL_WHITE = _rgb(255, 255, 255)

    def _make_font(height, weight=400):
        return gdi32.CreateFontW(
            -height, 0, 0, 0, weight, 0, 0, 0, 1, 0, 0, 5, 0, "Segoe UI"
        )

    def _fill_rect(hdc, left, top, right, bottom, color):
        brush = gdi32.CreateSolidBrush(color)
        rc = wintypes.RECT(left, top, right, bottom)
        user32.FillRect(hdc, ctypes.byref(rc), brush)
        gdi32.DeleteObject(brush)

    def _draw_text(hdc, text, left, top, right, bottom, color, font, fmt):
        old_font = gdi32.SelectObject(hdc, font)
        gdi32.SetTextColor(hdc, color)
        gdi32.SetBkMode(hdc, 1)  # TRANSPARENT
        rc = wintypes.RECT(left, top, right, bottom)
        user32.DrawTextW(hdc, str(text or ""), -1, ctypes.byref(rc), fmt)
        gdi32.SelectObject(hdc, old_font)

    def _samarth_alive():
        spid = int(_STATE.get("samarth_pid") or 0)
        if spid <= 0:
            return True
        handle = kernel32.OpenProcess(0x1000, False, spid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        code = wintypes.DWORD(0)
        ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
        kernel32.CloseHandle(handle)
        return bool(ok and code.value == 259)  # STILL_ACTIVE

    def _run_window():
        global _CLASS_REGISTERED
        hinst = win32api.GetModuleHandle(None)

        font_title = _make_font(15, 700)
        font_step = _make_font(13, 400)
        font_hint = _make_font(11, 400)
        font_pill = _make_font(12, 700)
        bar_state = {"pos": 0, "dir": 8, "ticks": 0}

        def wndproc(hwnd, msg, wparam, lparam):
            if msg == win32con.WM_PAINT:
                hdc, ps = win32gui.BeginPaint(hwnd)
                try:
                    with _LOCK:
                        deadline = _STATE["cancel_deadline"]
                    if deadline > 0.0:
                        rem = max(0.0, deadline - time.time())
                        rem_s = int(rem + 0.999) if rem > 0 else 0
                        # Paused state: amber/red accent + prominent Undo (Ns) button
                        _fill_rect(hdc, 0, 0, _W, _H, _COL_WARN_BORDER)
                        _fill_rect(hdc, 1, 1, _W - 1, _H - 1, _COL_BG)
                        _fill_rect(hdc, 1, 1, 5, _H - 1, _COL_WARN_ACCENT)

                        _draw_text(
                            hdc, f"Paused — cancelling in {rem_s}s", 16, 10, 282, 32, _COL_WARN_TITLE, font_title,
                            win32con.DT_LEFT | win32con.DT_SINGLELINE | win32con.DT_VCENTER | win32con.DT_END_ELLIPSIS,
                        )
                        undo_rect = (288, 10, 406, 32)
                        _STATE["btn_rect"] = undo_rect
                        _STATE["btn_mode"] = "undo"
                        _fill_rect(hdc, *undo_rect, _COL_UNDO_BG)
                        _draw_text(
                            hdc, f"Undo ({rem_s}s)", *undo_rect, _COL_WHITE, font_pill,
                            win32con.DT_CENTER | win32con.DT_SINGLELINE | win32con.DT_VCENTER,
                        )
                        _draw_text(
                            hdc, "Automation stopped. Click Undo to resume.", 16, 33, 406, 52, _COL_STEP, font_step,
                            win32con.DT_LEFT | win32con.DT_SINGLELINE | win32con.DT_VCENTER | win32con.DT_END_ELLIPSIS,
                        )
                        _draw_text(
                            hdc, "Will cancel automatically when the timer reaches 0s.", 16, 52, 406, 68, _COL_HINT, font_hint,
                            win32con.DT_LEFT | win32con.DT_SINGLELINE | win32con.DT_VCENTER,
                        )
                        track_l, track_r, track_t, track_b = 5, _W - 1, 72, _H - 1
                        _fill_rect(hdc, track_l, track_t, track_r, track_b, _COL_WARN_TRACK)
                        frac = min(1.0, max(0.0, rem / _UNDO_SECONDS))
                        fill_w = int((track_r - track_l) * frac)
                        if fill_w > 0:
                            _fill_rect(hdc, track_l, track_t, track_l + fill_w, track_b, _COL_WARN_THUMB)
                    else:
                        # Running state: clean white card + left sky accent + Cancel button
                        _fill_rect(hdc, 0, 0, _W, _H, _COL_BORDER)
                        _fill_rect(hdc, 1, 1, _W - 1, _H - 1, _COL_BG)
                        _fill_rect(hdc, 1, 1, 5, _H - 1, _COL_ACCENT)

                        # Title
                        _draw_text(
                            hdc, _STATE["title"], 16, 10, 286, 32, _COL_TITLE, font_title,
                            win32con.DT_LEFT | win32con.DT_SINGLELINE | win32con.DT_VCENTER | win32con.DT_END_ELLIPSIS,
                        )
                        # Cancel button
                        cancel_rect = (292, 11, 350, 31)
                        _STATE["btn_rect"] = cancel_rect
                        _STATE["btn_mode"] = "cancel"
                        _fill_rect(hdc, *cancel_rect, _COL_CANCEL_BG)
                        _draw_text(
                            hdc, "Cancel", *cancel_rect, _COL_WHITE, font_pill,
                            win32con.DT_CENTER | win32con.DT_SINGLELINE | win32con.DT_VCENTER,
                        )
                        # Elapsed pill
                        elapsed = max(0, int(time.time() - (_STATE["start_at"] or time.time())))
                        _fill_rect(hdc, 356, 11, 406, 31, _COL_PILL)
                        _draw_text(
                            hdc, f"{elapsed}s", 356, 11, 406, 31, _COL_TITLE, font_pill,
                            win32con.DT_CENTER | win32con.DT_SINGLELINE | win32con.DT_VCENTER,
                        )
                        # Live step text
                        _draw_text(
                            hdc, _STATE["step"], 16, 33, 406, 52, _COL_STEP, font_step,
                            win32con.DT_LEFT | win32con.DT_SINGLELINE | win32con.DT_VCENTER | win32con.DT_END_ELLIPSIS,
                        )
                        # Friendly hint
                        _draw_text(
                            hdc, "Sit back for a moment — this will close automatically.", 16, 52, 406, 68, _COL_HINT, font_hint,
                            win32con.DT_LEFT | win32con.DT_SINGLELINE | win32con.DT_VCENTER,
                        )
                        # Progress track + moving sky-blue thumb
                        track_l, track_r, track_t, track_b = 5, _W - 1, 72, _H - 1
                        _fill_rect(hdc, track_l, track_t, track_r, track_b, _COL_TRACK)
                        thumb_w = 96
                        pos = bar_state["pos"]
                        _fill_rect(hdc, track_l + pos, track_t, track_l + pos + thumb_w, track_b, _COL_THUMB)
                finally:
                    win32gui.EndPaint(hwnd, ps)
                return 0
            if msg == win32con.WM_LBUTTONDOWN:
                x = win32api.LOWORD(lparam)
                y = win32api.HIWORD(lparam)
                rect = _STATE.get("btn_rect")
                if rect:
                    l, t, r, b = rect
                    if l <= x <= r and t <= y <= b:
                        if _STATE.get("btn_mode") == "undo":
                            undo_cancel()
                        else:
                            request_cancel()
                        win32gui.InvalidateRect(hwnd, None, False)
                        return 0
                return 0
            if msg == win32con.WM_TIMER:
                bar_state["ticks"] += 1
                if _STATE["stop"]:
                    win32gui.DestroyWindow(hwnd)
                    return 0
                with _LOCK:
                    deadline = _STATE["cancel_deadline"]
                    if deadline > 0.0 and time.time() >= deadline:
                        _STATE["cancelled"] = True
                        _STATE["stop"] = True
                        _RESUME_EVENT.set()
                        should_destroy = True
                    else:
                        should_destroy = False
                if should_destroy:
                    win32gui.DestroyWindow(hwnd)
                    return 0
                if bar_state["ticks"] % 10 == 0 and not _samarth_alive():
                    win32gui.DestroyWindow(hwnd)
                    return 0
                if deadline <= 0.0:
                    max_pos = (_W - 6) - 96
                    bar_state["pos"] += bar_state["dir"]
                    if bar_state["pos"] >= max_pos:
                        bar_state["pos"] = max_pos
                        bar_state["dir"] = -8
                    elif bar_state["pos"] <= 0:
                        bar_state["pos"] = 0
                        bar_state["dir"] = 8
                win32gui.InvalidateRect(hwnd, None, False)
                return 0
            if msg == win32con.WM_DESTROY:
                try:
                    user32.KillTimer(hwnd, 1)
                except Exception:
                    pass
                for fnt in (font_title, font_step, font_hint, font_pill):
                    try:
                        gdi32.DeleteObject(fnt)
                    except Exception:
                        pass
                _STATE["hwnd"] = 0
                win32gui.PostQuitMessage(0)
                return 0
            return win32gui.DefWindowProc(hwnd, msg, wparam, lparam)

        wc = win32gui.WNDCLASS()
        wc.lpfnWndProc = wndproc
        wc.hInstance = hinst
        wc.lpszClassName = _CLASS_NAME
        wc.hCursor = win32gui.LoadCursor(0, win32con.IDC_ARROW)
        if not _CLASS_REGISTERED:
            try:
                win32gui.RegisterClass(wc)
            except Exception:
                pass
            _CLASS_REGISTERED = True

        # Bottom-right footer edge, below Map Items grid rows and toolbar controls.
        wa = win32api.GetMonitorInfo(win32api.MonitorFromPoint((0, 0))).get("Work", (0, 0, 1280, 720))
        x = int(wa[2] - _W - 10)
        y = int(wa[3] - _H - 10)
        ex_style = 0x08000000 | 0x00000080 | 0x00000008  # WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST
        hwnd = win32gui.CreateWindowEx(
            ex_style, _CLASS_NAME, "", win32con.WS_POPUP | win32con.WS_VISIBLE,
            x, y, _W, _H, 0, 0, hinst, None,
        )
        _STATE["hwnd"] = int(hwnd)
        user32.ShowWindow(hwnd, 4)  # SW_SHOWNOACTIVATE
        user32.SetTimer(hwnd, 1, 50, None)
        win32gui.UpdateWindow(hwnd)
        win32gui.PumpMessages()


def start_overlay(title="Working on your bill…", step="Getting things ready…", samarth_pid=0):
    """Start the instant native Win32 footer card (<20ms startup, auto-closes on exit)."""
    if sys.platform != "win32":
        return
    try:
        with _LOCK:
            _STATE["title"] = str(title or "Working on your bill…")
            _STATE["step"] = str(step or "Getting things ready…")
            _STATE["stop"] = False
            _STATE["cancel_deadline"] = 0.0
            _STATE["cancelled"] = False
            _RESUME_EVENT.set()
        if not _STATE["start_at"]:
            _STATE["start_at"] = time.time()
        if samarth_pid:
            _STATE["samarth_pid"] = int(samarth_pid)
        t = _STATE.get("thread")
        if t is not None and t.is_alive():
            hwnd = _STATE.get("hwnd") or 0
            if hwnd:
                win32gui.InvalidateRect(hwnd, None, False)
            return
        t = threading.Thread(target=_run_window, name="samarth-overlay", daemon=True)
        _STATE["thread"] = t
        t.start()
    except Exception:
        pass


def set_overlay_status(step, title=None):
    """Update the live step text on the floating card immediately.

    If the user clicked Cancel, pauses here for up to 10s so Undo can resume
    the automation cleanly; otherwise raises AutomationCancelled.
    """
    wait_if_cancelled()
    try:
        if title:
            _STATE["title"] = str(title)
        _STATE["step"] = str(step or "")[:64]
        hwnd = _STATE.get("hwnd") or 0
        if sys.platform == "win32" and hwnd:
            win32gui.InvalidateRect(hwnd, None, False)
    except Exception:
        pass


def stop_overlay():
    """Close the floating card cleanly."""
    with _LOCK:
        _STATE["stop"] = True
        _STATE["cancel_deadline"] = 0.0
        _STATE["cancelled"] = False
        _RESUME_EVENT.set()
    t = _STATE.get("thread")
    _STATE["thread"] = None
    _STATE["start_at"] = 0.0
    if sys.platform == "win32" and t is not None and t.is_alive():
        try:
            t.join(timeout=0.5)
        except Exception:
            pass
