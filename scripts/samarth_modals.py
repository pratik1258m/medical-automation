#!/usr/bin/env python3
"""Dump every top-level window of the Samarth process (visible or not) with owner/enabled
state, so VB6 *modal* forms can be identified.

Why this matters: VB6 modal forms (vbModal) are ordinary ThunderRT6FormDC windows shown
as popups with their OWNER disabled. They are NOT class "#32770", so get_popups() in
samarth_automator.py cannot see them — yet they block every non-modal MDI screen with
VB6 Run-time error 401 ("Can't show non-modal form when modal form is displayed"),
which is why the Map Items screen never opened automatically after an import.

Prints one JSON object on stdout.
"""
import ctypes
import json
import sys
import traceback

user32 = ctypes.windll.user32

GW_OWNER = 4
GWL_STYLE = -16
GWL_EXSTYLE = -20
WS_POPUP = 0x80000000
WS_VISIBLE = 0x10000000
WS_DISABLED = 0x08000000
WS_EX_DLGMODALFRAME = 0x00000001
WS_EX_TOPMOST = 0x00000008

sys.path.insert(0, r"C:\medical-automation\scripts" if sys.platform == "win32" else "scripts")
try:
    import samarth_automator as sa
    import win32gui
    import win32con
    import win32process
except BaseException as exc:  # noqa: BLE001
    print(json.dumps({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc),
                      "traceback": traceback.format_exc()}))
    sys.exit(1)


def enum_all_top(pid):
    found = []

    def cb(hwnd, _):
        try:
            _, wpid = win32process.GetWindowThreadProcessId(hwnd)
            if wpid == pid:
                found.append(hwnd)
        except Exception:
            pass
        return True

    win32gui.EnumWindows(cb, None)
    return found


def describe(hwnd):
    try:
        cls = win32gui.GetClassName(hwnd)
    except Exception:
        cls = "?"
    try:
        title = win32gui.GetWindowText(hwnd) or ""
    except Exception:
        title = ""
    visible = bool(user32.IsWindowVisible(hwnd))
    enabled = bool(user32.IsWindowEnabled(hwnd))
    owner = user32.GetWindow(hwnd, GW_OWNER)
    owner_title = ""
    owner_enabled = None
    if owner:
        try:
            owner_title = win32gui.GetWindowText(owner) or ""
        except Exception:
            owner_title = ""
        owner_enabled = bool(user32.IsWindowEnabled(owner))
    try:
        rect = list(win32gui.GetWindowRect(hwnd))
    except Exception:
        rect = []
    style = win32gui.GetWindowLong(hwnd, GWL_STYLE)
    exstyle = win32gui.GetWindowLong(hwnd, GWL_EXSTYLE)
    modal = bool(owner) and not owner_enabled
    return {
        "hwnd": int(hwnd),
        "cls": cls,
        "title": title,
        "visible": visible,
        "enabled": enabled,
        "owner_hwnd": int(owner),
        "owner_title": owner_title,
        "owner_enabled": owner_enabled,
        "is_popup": bool(style & WS_POPUP),
        "disabled": bool(style & WS_DISABLED),
        "dlgmodalframe": bool(exstyle & WS_EX_DLGMODALFRAME),
        "likely_modal": modal,
        "rect": rect,
        "kid_count": len(enum_children_safe(hwnd)),
    }


def enum_children_safe(hwnd):
    kids = []

    def cb(h, _):
        kids.append(h)
        return True

    try:
        win32gui.EnumChildWindows(hwnd, cb, None)
    except Exception:
        pass
    return kids


def emit(out, out_path=""):
    text = json.dumps(out, default=str)
    if out_path:
        try:
            tmp = out_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(text)
            import os
            os.replace(tmp, out_path)
        except Exception:
            pass
    print(text)


def main():
    raw = sys.argv[1:]
    out_path = ""
    if "--out" in raw:
        i = raw.index("--out")
        if i + 1 < len(raw):
            out_path = raw[i + 1]
    pid = sa.find_samarth_pid()
    wins = [describe(w) for w in enum_all_top(pid)]
    wins.sort(key=lambda w: (not w["visible"], w["cls"]))
    mdi = sa.find_mdi(pid)
    # Ignore invisible/zero-size helper windows (IME, clipboard listeners): they pass
    # the "owner disabled" test but never block a VB6 form.
    modal_blockers = []
    for w in wins:
        if not w["visible"] or not (w["likely_modal"] or w["cls"] == "#32770"):
            continue
        r = w.get("rect") or [0, 0, 0, 0]
        if (r[2] - r[0]) <= 10 or (r[3] - r[1]) <= 10:
            continue
        modal_blockers.append(w)
    out = {
        "ok": True,
        "action": "modals",
        "pid": pid,
        "mdi_hwnd": int(mdi),
        "mdi_enabled": bool(user32.IsWindowEnabled(mdi)) if mdi else None,
        "modal_blockers": modal_blockers,
        "windows": wins,
    }
    emit(out, out_path)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise  # sys.exit(0) is success, not an error
    except BaseException as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc),
                          "traceback": traceback.format_exc()}))
        sys.exit(1)
