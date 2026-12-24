#!/usr/bin/env python3
"""
Fast Win32 automation bridge for Samarth GST Retail Chemist (SS_GST2.0 / ssretail_gst.exe).
Uses pure Win32 messages via pywin32/ctypes — zero mouse hijacking, zero SQL writes,
and safe dry-run defaults on mutating actions.
"""
import argparse
import ctypes
from ctypes import wintypes
import json
import random
import re
import subprocess
import sys
import time

try:
    import win32api
    import win32con
    import win32gui
    import win32process
except ImportError as exc:
    print(json.dumps({"ok": False, "error": f"pywin32/pywinauto not installed: {exc}"}))
    sys.exit(1)

user32 = ctypes.windll.user32
SMTO_ABORTIFHUNG = 0x0002

FORMAT_LABELS = {
    "Samarth": "Samarth Software (CSV)",
    "CGMktg": "C G Mktg (CSV)",
    "Medica": "Medica (CSV)",
    "Allied": "Allied (CSV)",
    "Marg": "Marg (CSV)",
    "Orion": "Orion (CSV)",
    "Prompt": "Prompt (CSV)",
    "CareSoft": "CareSoft (CSV)",
}

MENU_IDS = {
    "import": 91,
    "map-items": 92,
    "company-master": 5,
    "item-master": 10,
    "supplier-master": 4,
}


def find_samarth_pid():
    out = subprocess.check_output(
        ["tasklist", "/fi", "IMAGENAME eq ssretail_gst.exe", "/fo", "csv", "/nh"],
        text=True,
        stderr=subprocess.DEVNULL,
    ).strip()
    for line in out.splitlines():
        parts = [p.strip('"') for p in line.split('","')]
        if len(parts) >= 2 and parts[0].lower() == "ssretail_gst.exe":
            try:
                return int(parts[1])
            except ValueError:
                pass
    raise RuntimeError("ssretail_gst.exe is not running in this desktop session.")


def safe_get_text(hwnd, timeout_ms=80):
    try:
        length_res = wintypes.DWORD(0)
        ok = user32.SendMessageTimeoutW(
            hwnd, win32con.WM_GETTEXTLENGTH, 0, 0, SMTO_ABORTIFHUNG, timeout_ms, ctypes.byref(length_res)
        )
        if ok:
            length = int(length_res.value)
            if 0 < length < 8192:
                buf = ctypes.create_unicode_buffer(length + 2)
                copied = wintypes.DWORD(0)
                ok2 = user32.SendMessageTimeoutW(
                    hwnd,
                    win32con.WM_GETTEXT,
                    length + 1,
                    buf,
                    SMTO_ABORTIFHUNG,
                    timeout_ms,
                    ctypes.byref(copied),
                )
                if ok2:
                    return buf.value
            return ""
    except Exception:
        pass
    try:
        return win32gui.GetWindowText(hwnd) or ""
    except Exception:
        return ""


def safe_set_text(hwnd, text, timeout_ms=500):
    res = wintypes.DWORD(0)
    buf = ctypes.create_unicode_buffer(str(text))
    ok = user32.SendMessageTimeoutW(
        hwnd, win32con.WM_SETTEXT, 0, buf, SMTO_ABORTIFHUNG, timeout_ms, ctypes.byref(res)
    )
    return bool(ok)


def enum_top_windows(target_pid):
    wins = []

    def cb(hwnd, _):
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            if pid == target_pid:
                wins.append(hwnd)
        except Exception:
            pass
        return True

    win32gui.EnumWindows(cb, None)
    return wins


def enum_children(parent):
    kids = []

    def cb(hwnd, _):
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            cls = win32gui.GetClassName(hwnd)
            if cls in ("ThunderRT6Frame", "ThunderRT6PictureBoxDC", "ThunderRT6PictureBox"):
                return True
            l, t, r, b = win32gui.GetWindowRect(hwnd)
            kids.append({
                "hwnd": int(hwnd),
                "cls": cls,
                "text": safe_get_text(hwnd),
                "enabled": bool(win32gui.IsWindowEnabled(hwnd)),
                "left": l,
                "top": t,
                "width": r - l,
                "height": b - t,
            })
        except Exception:
            pass
        return True

    win32gui.EnumChildWindows(parent, cb, None)
    kids.sort(key=lambda c: (c["top"], c["left"]))
    return kids


def find_mdi(target_pid):
    for w in enum_top_windows(target_pid):
        if win32gui.GetClassName(w) == "ThunderRT6MDIForm":
            return w
    return 0


CB_GETCOUNT = 0x0146
CB_GETLBTEXT = 0x0148
CB_GETLBTEXTLEN = 0x0149
CB_SELECTSTRING = 0x014D


def get_combo_items(hwnd):
    items = []
    try:
        count = win32api.SendMessage(hwnd, CB_GETCOUNT, 0, 0)
        for i in range(min(count, 200)):
            length = win32api.SendMessage(hwnd, CB_GETLBTEXTLEN, i, 0)
            if length < 0:
                continue
            buf = ctypes.create_unicode_buffer(length + 2)
            user32.SendMessageW(hwnd, CB_GETLBTEXT, i, buf)
            items.append(buf.value)
    except Exception:
        pass
    return items


def select_combo_item(hwnd, target_text):
    t = str(target_text or "").strip().upper()
    if not t:
        return ""
    items = get_combo_items(hwnd)
    match = next((x for x in items if x.strip().upper() == t), None)
    if not match:
        match = next((x for x in items if t in x.strip().upper() or x.strip().upper().startswith(t)), None)
    if match:
        res = wintypes.DWORD(0)
        buf = ctypes.create_unicode_buffer(match)
        user32.SendMessageTimeoutW(hwnd, CB_SELECTSTRING, -1, buf, SMTO_ABORTIFHUNG, 500, ctypes.byref(res))
        return match
    return ""


def find_window_matching(target_pid, needle):
    needle_l = needle.lower()
    # Always prefer exact non-MDI dialogs / MDI child ThunderRT6FormDC forms
    for w in enum_top_windows(target_pid):
        cls = win32gui.GetClassName(w)
        if cls == "ThunderRT6MDIForm":
            continue
        if needle_l in safe_get_text(w).lower():
            return w
    mdi = find_mdi(target_pid)
    if mdi:
        for c in enum_children(mdi):
            if c["cls"] == "ThunderRT6FormDC" and needle_l in (c["text"] or "").lower():
                return c["hwnd"]
    return 0


def relative_controls(form_hwnd):
    fl, ft, fr, fb = win32gui.GetWindowRect(form_hwnd)
    kids = enum_children(form_hwnd)
    for k in kids:
        k["rx"] = k["left"] - fl
        k["ry"] = k["top"] - ft
    kids.sort(key=lambda c: (c["ry"], c["rx"]))
    return {"w": fr - fl, "h": fb - ft, "kids": kids}


def get_popups(target_pid):
    popups = []
    for w in enum_top_windows(target_pid):
        if win32gui.GetClassName(w) == "#32770":
            kids = enum_children(w)
            popups.append({
                "hwnd": int(w),
                "title": safe_get_text(w),
                "texts": [k["text"] for k in kids if k["cls"] == "Static" and k["text"]],
                "buttons": [{"hwnd": k["hwnd"], "text": k["text"]} for k in kids if k["cls"] == "Button"],
            })
    return popups


GW_OWNER = 4
WS_DISABLED = 0x08000000


def enum_all_top_windows(target_pid):
    """All top-level windows of the process (visible OR not) — needed to spot VB6 modal forms."""
    found = []

    def cb(hwnd, _):
        try:
            _, wpid = win32process.GetWindowThreadProcessId(hwnd)
            if wpid == target_pid:
                found.append(hwnd)
        except Exception:
            pass
        return True

    win32gui.EnumWindows(cb, None)
    return found


def find_modal_forms(target_pid):
    """Generic VB6 modal detector.

    A VB6 `vbModal` form is an ordinary ThunderRT6FormDC/#32770 window whose OWNER is
    disabled — get_popups() (class #32770 only) misses ThunderRT6 ones, and hard-coded
    title needles miss unknown ones. Either kind blocks every non-modal MDI screen with
    VB6 Run-time error 401 ("Can't show non-modal form when modal form is displayed").
    """
    out = []
    for w in enum_all_top_windows(target_pid):
        try:
            cls = win32gui.GetClassName(w)
            if cls not in ("ThunderRT6FormDC", "ThunderRT6Form", "#32770"):
                continue
            if not user32.IsWindowVisible(w):
                continue
            owner = user32.GetWindow(w, GW_OWNER)
            if not owner:
                continue
            if user32.IsWindowEnabled(owner):
                continue  # owner enabled => not modal
            style = win32gui.GetWindowLong(w, win32con.GWL_STYLE)
            out.append({
                "hwnd": int(w),
                "cls": cls,
                "title": safe_get_text(w),
                "enabled": bool(user32.IsWindowEnabled(w)),
                "owner_hwnd": int(owner),
                "owner_title": safe_get_text(owner),
                "disabled": bool(style & WS_DISABLED),
            })
        except Exception:
            continue
    return out


def close_all_modals(target_pid, timeout_sec=3.0):
    """Dismiss every modal form blocking the MDI frame.

    - #32770 dialogs: click OK/Yes (fatal VB6 runtime errors are left for the caller's guard).
    - ThunderRT6 modal forms: WM_CLOSE, then WM_SYSCOMMAND/SC_CLOSE fallback.
    Returns {"closed": int, "remaining": [...]}.
    """
    fatal_toks = ("type mismatch", "run-time error '9", "overflow", "subscript", "object variable", "division by zero")
    deadline = time.time() + timeout_sec
    closed = 0
    while time.time() < deadline:
        blockers = find_modal_forms(target_pid)
        # Also include plain #32770 popups whose owner is the (now disabled) main window
        if not blockers:
            break
        progressed = False
        for b in blockers:
            try:
                if b["cls"] == "#32770":
                    blob = (b["title"] or "").lower()
                    kids = enum_children(b["hwnd"])
                    texts = " ".join(k["text"] for k in kids if k["cls"] == "Static").lower()
                    blob = f"{blob} {texts}"
                    if any(tok in blob for tok in fatal_toks):
                        continue  # never auto-dismiss fatal VB6 runtime errors
                    aff = next(
                        (k for k in kids if k["cls"] in ("Button", "ThunderRT6CommandButton")
                         and k["text"].replace("&", "").strip().upper() in ("OK", "YES", "CLOSE")),
                        None,
                    )
                    if aff:
                        post_click(aff["hwnd"])
                        progressed = True
                        closed += 1
                else:
                    # VB6 modal form: graceful close, then hard close fallback
                    win32api.PostMessage(b["hwnd"], win32con.WM_CLOSE, 0, 0)
                    time.sleep(0.25)
                    if user32.IsWindow(b["hwnd"]) and user32.IsWindowVisible(b["hwnd"]):
                        win32api.PostMessage(b["hwnd"], win32con.WM_SYSCOMMAND, win32con.SC_CLOSE, 0)
                    progressed = True
                    closed += 1
            except Exception:
                continue
        if not progressed:
            break
        time.sleep(0.4)
    return {"closed": closed, "remaining": find_modal_forms(target_pid)}


def post_menu(mdi, menu_id):
    win32api.PostMessage(mdi, win32con.WM_COMMAND, menu_id, 0)


def post_click(hwnd):
    win32api.PostMessage(hwnd, win32con.BM_CLICK, 0, 0)


EM_GETLIMITTEXT = 0x00D5


def get_max_len(hwnd, default_len=40):
    try:
        lim = int(win32api.SendMessage(hwnd, EM_GETLIMITTEXT, 0, 0) or 0)
        if 1 <= lim <= 255:
            return lim
    except Exception:
        pass
    return default_len


def gen_company_code(name, max_len=4):
    chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    letters = "".join(ch for ch in str(name).upper() if "A" <= ch <= "Z")
    prefix = (letters[:2] or "CO").ljust(2, "X")
    tail_len = max(1, min(max_len, 4) - len(prefix))
    return (prefix + "".join(random.choice(chars) for _ in range(tail_len)))[:max_len]


def is_proper_company_name(name):
    s = str(name or "").strip()
    if len(s) < 2:
        return False
    # Reject cryptic abbreviations with dots and no spaces like "CLTD.L"
    if "." in s and " " not in s and len(s) <= 8:
        return False
    return True


def get_import_fields(dlg):
    kids = enum_children(dlg)
    boxes = [k for k in kids if k["cls"] == "ThunderRT6TextBox"]
    fields = {}
    if len(boxes) >= 6:
        fields = {
            "supplier_code": boxes[0],
            "supplier_name": boxes[1],
            "file_name": boxes[2],
            "bill_number": boxes[3],
            "bill_date": boxes[4],
            "recd_date": boxes[5],
        }
    return {
        "boxes": boxes,
        "fields": fields,
        "radios": [k for k in kids if k["cls"] == "ThunderRT6OptionButton"],
        "buttons": [k for k in kids if k["cls"] == "ThunderRT6CommandButton"],
    }


def bring_to_front(hwnd):
    try:
        if user32.IsIconic(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        else:
            win32gui.ShowWindow(hwnd, win32con.SW_SHOW)
        win32gui.SetForegroundWindow(hwnd)
    except Exception:
        pass


def close_modal_form(target_pid, title_needle, timeout_sec=3.0):
    form = find_window_matching(target_pid, title_needle)
    if not form:
        return True
    if win32gui.GetClassName(form) == "ThunderRT6MDIForm":
        return False
    kids = enum_children(form)
    quit_btn = next(
        (k for k in kids if k["cls"] == "ThunderRT6CommandButton" and any(w in k["text"].replace("&", "").lower() for w in ("quit", "exit", "close"))),
        None,
    )
    if quit_btn:
        post_click(quit_btn["hwnd"])
        deadline = time.time() + timeout_sec
    else:
        bring_to_front(form)
        time.sleep(0.1)
        win32api.keybd_event(win32con.VK_ESCAPE, 0, 0, 0)
        win32api.keybd_event(win32con.VK_ESCAPE, 0, win32con.KEYEVENTF_KEYUP, 0)
        deadline = time.time() + min(timeout_sec, 0.8)
    while time.time() < deadline:
        time.sleep(0.2)
        if get_popups(target_pid):
            return False
        if not find_window_matching(target_pid, title_needle):
            return True
    # Fallback: SC_CLOSE / WM_CLOSE if Esc didn't close the dialog
    still = find_window_matching(target_pid, title_needle)
    if still and win32gui.GetClassName(still) != "ThunderRT6MDIForm":
        win32api.PostMessage(still, win32con.WM_SYSCOMMAND, win32con.SC_CLOSE, 0)
        time.sleep(0.4)
        still = find_window_matching(target_pid, title_needle)
        if still:
            win32api.PostMessage(still, win32con.WM_CLOSE, 0, 0)
            time.sleep(0.4)
    return not bool(find_window_matching(target_pid, title_needle))


def ensure_no_modal_open(target_pid):
    """Close any Samarth modal dialogs before opening a non-modal MDI child (prevents VB6 Error 401).

    Uses the generic owner-disabled detector (find_modal_forms) in addition to the
    known help-dialog titles, so unknown VB6 vbModal forms are caught too.
    """
    # Generic pass first: any ThunderRT6/#32770 window whose owner is disabled.
    close_all_modals(target_pid, timeout_sec=2.0)
    for needle in ("Company Master - Help", "Supplier Master - Help", "Item Master - Help Selection", "Import purchase data", "Imported purchase data transaction - Help selection"):
        if find_window_matching(target_pid, needle):
            close_modal_form(target_pid, needle)
    if get_popups(target_pid) or find_modal_forms(target_pid):
        return False
    for needle in ("Company Master - Help", "Supplier Master - Help", "Item Master - Help Selection", "Import purchase data", "Imported purchase data transaction - Help selection"):
        if find_window_matching(target_pid, needle):
            return False
    return True


def open_screen(target_pid, screen):
    popups = get_popups(target_pid)
    if popups:
        msg = " ".join(popups[0].get("texts") or []).strip() or popups[0].get("title") or "Modal popup open"
        return {"ok": False, "error": f"Close the open Samarth dialog first: {msg}", "popups": popups}
    # VB6 Error 401 happens if a non-modal MDI screen is opened while any modal/help dialog is still open.
    close_all_modals(target_pid, timeout_sec=2.0)
    if screen != "import" and not ensure_no_modal_open(target_pid):
        return {"ok": False, "error": "Could not close open modal dialog before opening screen.", "popups": get_popups(target_pid)}
    mdi = find_mdi(target_pid)
    if not mdi:
        raise RuntimeError("Samarth main window (ThunderRT6MDIForm) not found.")
    bring_to_front(mdi)
    menu_id = MENU_IDS[screen]
    post_menu(mdi, menu_id)
    time.sleep(1.5)
    return inspect_all(target_pid)


def inspect_all(target_pid):
    wins = []
    for w in enum_top_windows(target_pid):
        wins.append({
            "hwnd": int(w),
            "cls": win32gui.GetClassName(w),
            "title": safe_get_text(w),
            "kids": enum_children(w)[:120],
        })
    return {"ok": True, "pid": target_pid, "windows": wins}


def select_supplier_via_f1(target_pid, sup_code_hwnd, name_hint):
    """Open Samarth's Supplier Master F1 help (either ListView or Find/Select layout) and select match."""
    words = [w for w in str(name_hint or "").upper().replace("&", " ").replace("-", " ").replace(".", " ").split() if w]
    if not words:
        return False
    queries = []
    if len(words) >= 2:
        queries.append(f"{words[0]}%{words[1]}")
        queries.append(f"{words[0]}%{words[1][:4]}")
        queries.append(" ".join(words[:2]))
    sig_words = [w for w in words if len(w) >= 3]
    if sig_words:
        queries.append(f"%{sig_words[0]}")
        queries.append(sig_words[0])
    queries.append(words[0])
    seen_q = set()
    queries = [q for q in queries if q and not (q in seen_q or seen_q.add(q))]

    popup = find_window_matching(target_pid, "Supplier Master - Help")
    if not popup:
        dlg_parent = win32gui.GetParent(sup_code_hwnd) or sup_code_hwnd
        bring_to_front(dlg_parent)
        time.sleep(0.15)
        l, t, r, b = win32gui.GetWindowRect(sup_code_hwnd)
        win32api.SetCursorPos(((l + r) // 2, (t + b) // 2))
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        time.sleep(0.2)
        win32api.keybd_event(win32con.VK_F1, 0, 0, 0)
        win32api.keybd_event(win32con.VK_F1, 0, win32con.KEYEVENTF_KEYUP, 0)
        for _ in range(10):
            time.sleep(0.25)
            popup = find_window_matching(target_pid, "Supplier Master - Help")
            if popup:
                break
    if not popup:
        return False

    kids = enum_children(popup)
    boxes = sorted([k for k in kids if k["cls"] == "ThunderRT6TextBox"], key=lambda k: k["left"])
    lv = next((k for k in kids if k["cls"] == "ListView20WndClass"), None)
    find_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
    quit_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and "quit" in k["text"].lower()), None)
    if not boxes:
        close_modal_form(target_pid, "Supplier Master - Help")
        return False

    search_box = boxes[0]
    if lv:
        for query in queries:
            bring_to_front(popup)
            sl, st, sr, sb = win32gui.GetWindowRect(search_box["hwnd"])
            win32api.SetCursorPos(((sl + sr) // 2, (st + sb) // 2))
            win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
            win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
            time.sleep(0.08)
            safe_set_text(search_box["hwnd"], query)
            win32api.PostMessage(search_box["hwnd"], win32con.WM_KEYDOWN, win32con.VK_RETURN, 0)
            win32api.PostMessage(search_box["hwnd"], win32con.WM_KEYUP, win32con.VK_RETURN, 0)
            time.sleep(0.6)
            cnt = win32api.SendMessage(lv["hwnd"], LVM_GETITEMCOUNT, 0, 0)
            if cnt <= 0:
                win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                time.sleep(0.5)
                cnt = win32api.SendMessage(lv["hwnd"], LVM_GETITEMCOUNT, 0, 0)
            if cnt > 0:
                ll, lt, lr, lb = win32gui.GetWindowRect(lv["hwnd"])
                bring_to_front(popup)
                win32api.SetCursorPos((ll + 80, lt + 30))
                win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
                win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
                time.sleep(0.1)
                win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
                win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
                time.sleep(0.25)
                if find_window_matching(target_pid, "Supplier Master - Help"):
                    win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                    win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                    time.sleep(0.4)
                if find_window_matching(target_pid, "Supplier Master - Help"):
                    close_modal_form(target_pid, "Supplier Master - Help")
                return True
        close_modal_form(target_pid, "Supplier Master - Help")
        return False

    if not find_btn:
        if quit_btn:
            post_click(quit_btn["hwnd"])
        return False

    for query in queries:
        safe_set_text(search_box["hwnd"], query)
        time.sleep(0.15)
        post_click(find_btn["hwnd"])
        time.sleep(0.75)

        kids_after = enum_children(popup)
        select_btn = next((k for k in kids_after if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "select"), None)
        if select_btn and select_btn["enabled"]:
            post_click(select_btn["hwnd"])
            time.sleep(0.5)
            return True

        pl, pt, pr, pb = win32gui.GetWindowRect(popup)
        win32api.SetCursorPos((pl + 180, pt + 220))
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        time.sleep(0.25)
        kids_after2 = enum_children(popup)
        select_btn2 = next((k for k in kids_after2 if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "select"), None)
        if select_btn2 and select_btn2["enabled"]:
            post_click(select_btn2["hwnd"])
            time.sleep(0.5)
            return True

    if quit_btn:
        post_click(quit_btn["hwnd"])
        time.sleep(0.3)
    return False


def dismiss_error_popups(target_pid):
    """Only auto-dismiss harmless info popups; leave fatal VB6 runtime errors alone so Samarth never exits.

    Exception: Run-time error 401 ("Can't show non-modal form when modal form is
    displayed") is dismissible — it is caused by *our* modal ordering, and clicking OK
    lets the caller close the blocking modal and retry once.
    """
    closed = 0
    for p in get_popups(target_pid):
        txt = " ".join(p.get("texts") or []).lower()
        title_txt = (p.get("title") or "").lower()
        is_401 = "error '401'" in txt or "error '401'" in title_txt or "non-modal form" in txt
        if not is_401 and any(tok in txt for tok in ("type mismatch", "run-time error", "runtime error", "modal", "overflow", "subscript", "object variable")):
            continue
        ok_btn = next((b for b in p["buttons"] if b["text"].replace("&", "").strip().upper() in ("OK", "CLOSE")), None)
        if ok_btn:
            post_click(ok_btn["hwnd"])
            closed += 1
            time.sleep(0.25)
    return closed


def ocr_window_words(hwnd):
    """Capture a window rect and return OCR words [{text, x, y, w, h}] using built-in Windows.Media.Ocr."""
    import subprocess, os
    l, t, r, b = win32gui.GetWindowRect(hwnd)
    w, h = max(10, r - l), max(10, b - t)
    ps = f"""
Add-Type -AssemblyName System.Drawing,System.Runtime.WindowsRuntime
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
$tmp = [System.IO.Path]::Combine($env:TEMP, "samarth_ocr_{os.getpid()}.png")
$bmp = New-Object System.Drawing.Bitmap({w}, {h})
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen({l}, {t}, 0, 0, $bmp.Size)
$bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }})[0]
function Await($op, $tp) {{ $m = $asTask.MakeGenericMethod($tp); $tk = $m.Invoke($null, @($op)); $tk.Wait(); $tk.Result }}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$sbmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new("en-US"))
$res = Await ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
$words = $res.Lines | ForEach-Object {{ $_.Words }} | ForEach-Object {{ @{{ text=$_.Text; x=[int]($_.BoundingRect.X)+{l}; y=[int]($_.BoundingRect.Y)+{t}; w=[int]$_.BoundingRect.Width; h=[int]$_.BoundingRect.Height }} }}
@{{ words=@($words) }} | ConvertTo-Json -Depth 3 -Compress
"""
    try:
        proc = subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], capture_output=True, text=True, timeout=15, creationflags=0x08000000)
        data = json.loads((proc.stdout or "").strip() or "{}")
        return data.get("words") or []
    except Exception:
        return []


def ocr_screen_rect(l, t, r, b, timeout=20):
    """OCR an arbitrary screen rectangle, clamped to the virtual screen.

    ocr_window_words() passes GetWindowRect() straight to CopyFromScreen(), but the
    Map Items MDI child starts at x = -6 on the real PC and CopyFromScreen() silently
    yields NO words for a negative source X (no exception, just []). Whole-form OCR
    must therefore go through this clamped helper.
    """
    import subprocess, os
    sw = win32api.GetSystemMetrics(0)
    sh = win32api.GetSystemMetrics(1)
    l2, t2 = max(0, int(l)), max(0, int(t))
    r2, b2 = min(sw, int(r)), min(sh, int(b))
    w, h = max(10, r2 - l2), max(10, b2 - t2)
    ps = f"""
Add-Type -AssemblyName System.Drawing,System.Runtime.WindowsRuntime
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
$tmp = [System.IO.Path]::Combine($env:TEMP, "samarth_ocr_rect_{os.getpid()}.png")
$bmp = New-Object System.Drawing.Bitmap({w}, {h})
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen({l2}, {t2}, 0, 0, $bmp.Size)
$bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }})[0]
function Await($op, $tp) {{ $m = $asTask.MakeGenericMethod($tp); $tk = $m.Invoke($null, @($op)); $tk.Wait(); $tk.Result }}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$sbmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new("en-US"))
$res = Await ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
$words = $res.Lines | ForEach-Object {{ $_.Words }} | ForEach-Object {{ @{{ text=$_.Text; x=[int]($_.BoundingRect.X)+{l2}; y=[int]($_.BoundingRect.Y)+{t2}; w=[int]$_.BoundingRect.Width; h=[int]$_.BoundingRect.Height }} }}
@{{ words=@($words) }} | ConvertTo-Json -Depth 3 -Compress
"""
    try:
        proc = subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], capture_output=True, text=True, timeout=timeout, creationflags=0x08000000)
        data = json.loads((proc.stdout or "").strip() or "{}")
        return data.get("words") or []
    except Exception:
        return []


def _parse_map_banner(blob):
    """Parse 'Mapped=4, Un-Mapped=1' style banners -> (mapped, unmapped)."""
    mapped_v = None
    unmapped_v = None
    text = str(blob or "")
    for m in re.finditer(r"mapped\s*[=:]\s*(\d+)", text, re.I):
        pre = re.sub(r"[^a-z]", "", text[max(0, m.start() - 6):m.start()].lower())
        if pre.endswith("un"):
            unmapped_v = int(m.group(1))
        elif mapped_v is None:
            mapped_v = int(m.group(1))
    return mapped_v, unmapped_v


def read_map_status(target_pid, map_win):
    """Read the red 'Mapped=x, Un-Mapped=y' banner on the Map Items screen.

    (a) scans ALL descendants of the Map Items form for a Static/Label exposing the
    banner text, (b) falls back to OCR of the banner band just right of the
    'Inward No' field (roughly absolute x 555..740, y 138..155).
    Returns {"mapped": int|None, "unmapped": int|None, "raw": str, "source": str}.
    """
    out = {"mapped": None, "unmapped": None, "raw": "", "source": ""}
    if not map_win:
        return out
    try:
        kids = enum_children(map_win)
    except Exception:
        kids = []
    for k in kids:
        txt = str(k.get("text") or "")
        if "mapped" in txt.lower() and "=" in txt:
            mv, uv = _parse_map_banner(txt)
            if mv is not None or uv is not None:
                out.update({"mapped": mv, "unmapped": uv, "raw": txt.strip(), "source": "control"})
                return out
    # OCR fallback — screen pixels only see whatever is on top, so raise Map Items first,
    # and use the CLAMPED helper (the form starts at x=-6, which breaks CopyFromScreen).
    raise_mdi_child(map_win)
    fl, ft, fr, fb = win32gui.GetWindowRect(map_win)
    # Banner strip: absolute y ~138..155 (map_top=14 -> t+85..t+190), full width.
    words = ocr_screen_rect(0, ft + 85, 1024, ft + 190)
    if not words:
        words = ocr_screen_rect(0, ft + 85, 1024, fb)
    if not words:
        return out
    blob = " ".join(w["text"] for w in sorted(words, key=lambda x: (x["y"], x["x"])))
    if "mapped" in blob.lower():
        mv, uv = _parse_map_banner(blob)
        if mv is not None or uv is not None:
            out.update({"mapped": mv, "unmapped": uv, "raw": blob.strip(), "source": "ocr"})
            return out
    return out


def _find_map_items(target_pid):
    """Locate the Map Items MDI child (never mistake a #32770 popup for it)."""
    w = find_window_matching(target_pid, "Map Items")
    if w and win32gui.GetClassName(w) == "#32770":
        return 0
    return w


def handle_map_prompt_popups(target_pid):
    """Click Yes/OK on the 'Map ? -> Proceed to Mapping of Item Codes ?' prompt.

    Broad wording detection (title/text containing map/mapping/item code/unmapped);
    never clicks No/Cancel/Abort — a prompt without an affirmative button is left
    alone and reported in `notes`.
    """
    tokens = ("map", "mapping", "item code", "unmapped", "un-mapped")
    handled = 0
    notes = []
    for _ in range(4):
        prompt = None
        for p in get_popups(target_pid):
            blob = (" ".join(p.get("texts") or []) + " " + str(p.get("title") or "")).lower()
            if any(t in blob for t in tokens):
                prompt = p
                break
        if not prompt:
            break
        aff = next(
            (b for b in (prompt.get("buttons") or [])
             if b["text"].replace("&", "").strip().upper() in ("YES", "OK")),
            None,
        )
        if aff:
            bring_to_front(prompt["hwnd"])
            time.sleep(0.1)
            try:
                bl, bt, br, bb = win32gui.GetWindowRect(aff["hwnd"])
                _click_at((bl + br) // 2, (bt + bb) // 2)
            except Exception:
                post_click(aff["hwnd"])
            handled += 1
            time.sleep(0.8)
            if user32.IsWindow(prompt["hwnd"]) and user32.IsWindowVisible(prompt["hwnd"]):
                post_click(aff["hwnd"])
                time.sleep(0.5)
        else:
            notes.append({
                "title": prompt.get("title"),
                "texts": prompt.get("texts"),
                "buttons": [b["text"] for b in (prompt.get("buttons") or [])],
                "note": "map prompt has no Yes/OK button; left untouched",
            })
            break
    # VB6 MsgBox forms can be plain ThunderRT6 windows instead of #32770 dialogs.
    for w in enum_top_windows(target_pid):
        try:
            cls = win32gui.GetClassName(w)
            if cls in ("#32770", "ThunderRT6MDIForm"):
                continue
            title = safe_get_text(w)
            tl = title.lower()
            if any(s in tl for s in ("map items", "import purchase", "master", "sales invoice")):
                continue  # never touch real screens
            kids = enum_children(w)
            btns = [k for k in kids if k["cls"] == "ThunderRT6CommandButton"]
            if not btns:
                continue
            texts = [k["text"] for k in kids if k["cls"] in ("Static", "ThunderRT6Label", "ThunderRT6Static")]
            blob = (" ".join(texts) + " " + title).lower()
            if not any(t in blob for t in tokens):
                continue
            aff = next((b for b in btns if b["text"].replace("&", "").strip().upper() in ("YES", "OK")), None)
            if aff:
                post_click(aff["hwnd"])
                handled += 1
                time.sleep(1.0)
        except Exception:
            continue
    return {"handled": handled, "notes": notes, "popups": get_popups(target_pid)}


def open_map_items_with_retry(target_pid, mdi=None, attempts=6, delay=0.55):
    """Open the Map Items MDI child reliably (this is what made mapOpen=false in prod).

    Closes a lingering modal first (VB6 Error 401 blocks non-modal forms while any
    modal is up), then posts MENU_IDS['map-items'] up to `attempts` times, verifying
    with find_window_matching after each post. Only posts while NO modal is open.
    Returns (hwnd, error_str).
    """
    map_win = _find_map_items(target_pid)
    if map_win:
        return map_win, ""
    if mdi is None:
        mdi = find_mdi(target_pid)
    if not mdi:
        return 0, "Samarth main window not found."
    last_err = ""
    for attempt in range(1, attempts + 1):
        blockers = find_modal_forms(target_pid)
        if blockers:
            close_all_modals(target_pid, timeout_sec=2.0)
            close_modal_form(target_pid, "Imported purchase data transaction - Help selection")
            close_modal_form(target_pid, "Import purchase data")
            time.sleep(0.3)
            blockers = find_modal_forms(target_pid)
            if blockers:
                last_err = "modal still open: " + json.dumps([b["title"] for b in blockers])
                continue
        if get_popups(target_pid):
            handle_map_prompt_popups(target_pid)
            dismiss_error_popups(target_pid)
            if get_popups(target_pid):
                last_err = "popup blocked menu post: " + json.dumps(get_popups(target_pid))
                continue
        bring_to_front(mdi)
        post_menu(mdi, MENU_IDS["map-items"])
        for _ in range(4):
            time.sleep(delay)
            map_win = _find_map_items(target_pid)
            if map_win:
                return map_win, ""
        last_err = f"Map Items window not found after menu attempt {attempt}"
    return 0, last_err or f"Map Items window not found after {attempts} attempts."


def raise_mdi_child(hwnd):
    """Bring an MDI child (e.g. Map Items) above its siblings.

    SetForegroundWindow is NOT enough: a sibling MDI child ('Sales Invoice') can stay
    on top and OCR would then read *its* pixels instead of the Map Items grid.
    """
    hwnd = int(hwnd)
    try:
        frame = win32gui.GetAncestor(hwnd, 2)  # GA_ROOT
        if frame:
            bring_to_front(frame)
            time.sleep(0.2)
        mc = win32gui.GetParent(hwnd)  # MDIClient for an MDI child
        if mc:
            win32gui.PostMessage(mc, 0x0222, hwnd, 0)  # WM_MDIACTIVATE, wParam = child
        win32gui.SetWindowPos(
            hwnd, 0, 0, 0, 0, 0,
            win32con.SWP_NOSIZE | win32con.SWP_NOMOVE | win32con.SWP_SHOWWINDOW,
        )
        time.sleep(0.35)
    except Exception:
        bring_to_front(hwnd)
        time.sleep(0.3)


class _LVITEMW(ctypes.Structure):
    _fields_ = [
        ("mask", wintypes.UINT),
        ("iItem", ctypes.c_int),
        ("iSubItem", ctypes.c_int),
        ("state", wintypes.UINT),
        ("stateMask", wintypes.UINT),
        ("pszText", wintypes.LPWSTR),
        ("cchTextMax", ctypes.c_int),
        ("iImage", ctypes.c_int),
        ("lParam", ctypes.c_ssize_t),
        ("iIndent", ctypes.c_int),
        ("iGroup", ctypes.c_int),
    ]


LVM_GETITEMTEXTW = 0x1073
LVIF_TEXT = 0x0001


def lv_item_text(lv_hwnd, index, subitem=0, max_len=512):
    """Read one cell of a ListView (LVM_GETITEMTEXTW) so candidates can be validated
    with item_matches_strictly() BEFORE confirming a mapping."""
    buf = ctypes.create_unicode_buffer(max_len)
    item = _LVITEMW()
    item.mask = LVIF_TEXT
    item.iItem = int(index)
    item.iSubItem = int(subitem)
    item.pszText = buf
    item.cchTextMax = max_len
    try:
        user32.SendMessageW(int(lv_hwnd), LVM_GETITEMTEXTW, int(index), ctypes.byref(item))
        return buf.value or ""
    except Exception:
        return ""


GRID_HEADER_MARKERS = ("supp", "our", "rate", "qty", "batch", "mrp", "desc")


def _map_grid_layout(map_win, retries=3):
    """OCR the Map Items DataGrid and derive column x-ranges from its header row.

    Header sanity check first: OCR reads raw screen pixels, so a modal or a sibling
    MDI child covering the grid returns *that* window's text. Only words containing
    the known Map Items header markers are trusted; otherwise the child is re-raised
    and OCR retried. Returns None (with err) when sanity never passes — never silently
    maps nothing.
    """
    try:
        kids = enum_children(map_win)
    except Exception:
        kids = []
    dg = next((k for k in kids if k["cls"] == "DataGridWndClass"), None)
    if not dg:
        return {"err": "DataGridWndClass not found on Map Items form"}
    err = "grid OCR returned no words"
    for _ in range(max(1, retries)):
        raise_mdi_child(map_win)
        dl, dt, dr, db = win32gui.GetWindowRect(dg["hwnd"])
        words = ocr_window_words(dg["hwnd"])
        if not words:
            err = "grid OCR returned no words"
            continue
        header_words = [w for w in words if w["y"] < dt + 27]  # two header lines: ~y181 & y194
        header_blob = " ".join(w["text"].lower() for w in header_words)
        hits = sum(1 for m in GRID_HEADER_MARKERS if m in header_blob)
        if hits < 4:
            err = f"grid header sanity failed ({hits}/7 markers): {header_blob[:160]}"
            continue  # raise_mdi_child runs at top of next iteration
        # group header words into cells by x gaps (header may wrap over 2 lines)
        cells = []
        for w in sorted(header_words, key=lambda x: x["x"]):
            if cells and w["x"] <= cells[-1]["right"] + 9:
                cells[-1]["right"] = max(cells[-1]["right"], w["x"] + w["w"])
                cells[-1]["text"] += " " + w["text"]
            else:
                cells.append({"left": w["x"], "right": w["x"] + w["w"], "text": w["text"]})

        def cell_span(*needles):
            for i, c in enumerate(cells):
                norm = re.sub(r"[^a-z0-9]+", "", c["text"].lower())
                if any(n in norm for n in needles):
                    right = cells[i + 1]["left"] - 1 if i + 1 < len(cells) else dr
                    return (c["left"], max(c["left"] + 30, right))
            return None

        cols = {
            "supp_desc": cell_span("suppitemdesc", "suppdesc"),
            "our_code": cell_span("ourcode"),
            "our_desc": cell_span("ouritemdesc", "ourdesc"),
            "our_pack": cell_span("ourpack"),
        }
        # Fallback bands measured on the real PC (grid left=7, top=177, 1024x768).
        # Old dl+65..dl+255 swallowed Supp Packl (220..260); dl+325..dl+435 missed
        # x300..332 of Our Item Description and included Our Packl.
        fallback = {
            "supp_desc": (dl + 88, dl + 213),
            "our_code": (dl + 253, dl + 293),
            "our_desc": (dl + 293, dl + 408),
            "our_pack": (dl + 408, dl + 473),
        }
        header_found = bool(cols["supp_desc"] and cols["our_desc"])
        for k, v in fallback.items():
            if not cols.get(k):
                cols[k] = v
        # group data rows (first data row ~y207, 16px spacing)
        rows = []
        for w in sorted([x for x in words if x["y"] >= dt + 27], key=lambda x: (x["y"], x["x"])):
            placed = False
            for r in rows:
                if abs(w["y"] - r["y"]) <= 7:
                    r["words"].append(w)
                    placed = True
                    break
            if not placed:
                rows.append({"y": w["y"], "words": [w]})

        def span_text(r, span):
            if not span:
                return ""
            return " ".join(
                w["text"] for w in sorted(r["words"], key=lambda x: x["x"])
                if span[0] <= w["x"] <= span[1]
            ).strip()

        out_rows = []
        for r in rows:
            supp = span_text(r, cols["supp_desc"])
            if not supp:
                continue  # skip banner/summary lines above the grid body
            our_code = span_text(r, cols["our_code"])
            our_desc = span_text(r, cols["our_desc"])
            our_pack = span_text(r, cols["our_pack"])
            unmapped = bool(supp) and our_code.strip() in ("", "0") and not our_desc
            out_rows.append({
                "y": r["y"],
                "click_y": r["y"] + 7,
                "supp_desc": supp,
                "our_code": our_code,
                "our_desc": our_desc,
                "our_pack": our_pack,
                "unmapped": unmapped,
            })
        return {
            "dg_hwnd": dg["hwnd"], "dl": dl, "dt": dt, "dr": dr, "db": db,
            "cols": cols, "header_found": header_found, "header_text": header_blob,
            "rows": out_rows, "err": "",
        }
    return {"err": err}


def find_manual_map_dialog(target_pid, map_win, before_wins, timeout=3.0):
    """Find the Manual Map dialog opened by &Manual Map (tolerant title needles).

    Titles seen: 'Map Item code', 'Map item', 'Select item', ... — note 'Map Items'
    (the screen itself) must never be returned.
    """
    needles = ("Map Item code", "Map item", "Map Item", "Select Item", "Select item", "Item Help", "Help Selection")
    deadline = time.time() + timeout
    while time.time() < deadline:
        for n in needles:
            w = find_window_matching(target_pid, n)
            if w and w != map_win and win32gui.GetClassName(w) != "#32770":
                return w
        new_wins = [
            w for w in enum_top_windows(target_pid)
            if w not in before_wins and w != map_win
            and win32gui.GetClassName(w) not in ("ThunderRT6MDIForm",)
        ]
        for w in new_wins:
            kids = enum_children(w)
            if any(k["cls"] in ("ThunderRT6CommandButton", "ListView20WndClass") for k in kids):
                return w
        time.sleep(0.25)
    return 0


def _map_dialog_queries(supp_desc):
    """Brand/strength search queries for the Manual Map dialog's search box."""
    parsed = _parse_med_strict(supp_desc, "")
    words_ord = [w.upper() for w in parsed["words_ordered"]]
    q = []
    if words_ord and parsed["strengths"]:
        q.append(f"{words_ord[0][:5]}%{parsed['strengths'][0]:g}")
    q.append(" ".join(w.upper() for w in parsed["words"][:2]).strip() or str(supp_desc or "").strip()[:20])
    if len(words_ord) >= 2:
        q.append(f"{words_ord[0][:4]}%{words_ord[1][:4]}")
        q.append(f"{words_ord[0][:3]}%{words_ord[-1][:4]}")
    if words_ord:
        q.append(words_ord[0])
    seen = set()
    return [x for x in q if x and not (x in seen or seen.add(x))]


def _confirm_manual_map_selection(target_pid, dlg, lv=None):
    """Confirm the highlighted candidate: Select/OK button, else Enter, else double-click row."""
    kids = enum_children(dlg)
    sel = next(
        (k for k in kids if k["cls"] == "ThunderRT6CommandButton"
         and k["text"].replace("&", "").strip().lower().rstrip() in ("select", "ok", "&select")),
        None,
    )
    if sel and sel["enabled"]:
        post_click(sel["hwnd"])
    else:
        win32api.PostMessage(dlg, win32con.WM_KEYDOWN, win32con.VK_RETURN, 0)
        win32api.PostMessage(dlg, win32con.WM_KEYUP, win32con.VK_RETURN, 0)
    time.sleep(0.6)
    # still open? press Enter once more, else double-click the LV row
    if _dialog_still_open(target_pid, dlg):
        win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
        win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.5)
    if _dialog_still_open(target_pid, dlg) and lv:
        ll, lt, lr, lb = win32gui.GetWindowRect(lv["hwnd"])
        for _ in range(2):
            win32api.SetCursorPos((ll + 80, lt + 30))
            win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
            win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
            time.sleep(0.15)
    time.sleep(0.4)
    return not _dialog_still_open(target_pid, dlg)


def _dialog_still_open(target_pid, dlg):
    try:
        return bool(dlg) and bool(user32.IsWindow(dlg)) and bool(user32.IsWindowVisible(dlg))
    except Exception:
        return False


PICKER_TITLE = "Imported purchase data transaction - Help selection"


def _click_at(x, y):
    """Real mouse click at absolute screen coords (post_click does NOT work on grid cells)."""
    win32api.SetCursorPos((int(x), int(y)))
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    time.sleep(0.15)


def load_map_bill(target_pid, map_win, bill_no="", timeout=8.0):
    """Click Map Items' &Find and drive the modal bill picker deterministically.

    Picker (verified live): title 'Imported purchase data transaction - Help selection',
    rect [91,136,932,632]. &Find [831,166,81,25]; 'Select ' [115,174,89,85] disabled
    until a grid row is clicked; option 'ALL' [596,216,130,20]; Bill No filter TextBox
    abs [191,273,111]; DataGrid abs [98,298,828,324] (header y~309, first data row
    y~333, 20px spacing). The list is sorted by serial ASCENDING, so without a bill
    filter the freshly imported bill is NOT at the top — always pass bill_no when known.
    Returns {find_clicked, grid_rows, loaded_bill, loaded_row, error, popups}.
    """
    out = {"find_clicked": False, "grid_rows": 0, "loaded_bill": "", "loaded_row": "", "error": "", "popups": []}
    kids = enum_children(map_win)
    find_btn = next(
        (k for k in kids if k["cls"] == "ThunderRT6CommandButton"
         and k["text"].replace("&", "").strip().lower() == "find"),
        None,
    )
    if not find_btn or not find_btn["enabled"]:
        out["error"] = "&Find button missing/disabled on Map Items"
        return out
    raise_mdi_child(map_win)
    post_click(find_btn["hwnd"])
    out["find_clicked"] = True

    picker = 0
    deadline = time.time() + 4.0
    while time.time() < deadline:
        time.sleep(0.3)
        picker = find_window_matching(target_pid, PICKER_TITLE)
        if picker:
            break
    if not picker:
        # No modal: the grid may already be populated (AUTO/Manual enabled) — not fatal.
        mk = enum_children(map_win)
        auto_on = any(k["enabled"] for k in mk if k["cls"] == "ThunderRT6CommandButton" and "auto" in k["text"].lower())
        if not auto_on:
            out["error"] = "bill picker modal did not open after &Find"
        return out

    pk = enum_children(picker)
    opt_all = next((k for k in pk if k["cls"] == "ThunderRT6OptionButton" and k["text"].strip().upper() == "ALL"), None)
    pfind = next(
        (k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"),
        None,
    )
    select_btn = next(
        (k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower().rstrip() == "select"),
        None,
    )
    quit_btn = next(
        (k for k in pk if k["cls"] == "ThunderRT6CommandButton" and "quit" in k["text"].lower()),
        None,
    )
    if not pfind or not pfind["enabled"]:
        if quit_btn:
            post_click(quit_btn["hwnd"])
        out["error"] = "picker &Find button missing/disabled"
        out["popups"] = get_popups(target_pid)
        return out

    # --- deterministic path: filter by bill number ---
    filtered = False
    bill_no = str(bill_no or "").strip()
    if bill_no:
        boxes = [k for k in pk if k["cls"] == "ThunderRT6TextBox" and 170 <= k["left"] <= 330]
        bill_box = boxes[0] if boxes else None
        if bill_box:
            bl, bt, br, bb = win32gui.GetWindowRect(bill_box["hwnd"])
            bring_to_front(picker)
            _click_at((bl + br) // 2, (bt + bb) // 2)
            safe_set_text(bill_box["hwnd"], bill_no)
            time.sleep(0.2)
            if (safe_get_text(bill_box["hwnd"]) or "").strip() != bill_no:
                # WM_SETTEXT didn't stick on the VB6 TextBox: type via WM_CHAR
                for ch in bill_no:
                    win32api.PostMessage(bill_box["hwnd"], win32con.WM_CHAR, ord(ch), 0)
                    time.sleep(0.03)
                time.sleep(0.2)
            if (safe_get_text(bill_box["hwnd"]) or "").strip() == bill_no:
                filtered = True
    if not filtered:
        # Fallback: ALL (may load an OLD bill — report it back so the gateway can log it)
        if opt_all and opt_all["enabled"]:
            ol, ot, orr, ob = win32gui.GetWindowRect(opt_all["hwnd"])
            _click_at((ol + orr) // 2, (ot + ob) // 2)
            time.sleep(0.5)
    post_click(pfind["hwnd"])
    time.sleep(1.8)

    # --- OCR the picker grid and click the target row ---
    pk = enum_children(picker)
    grid = next((k for k in pk if k["cls"] == "DataGridWndClass"), None)
    select_btn = next(
        (k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower().rstrip() == "select"),
        None,
    )
    if not grid:
        if quit_btn:
            post_click(quit_btn["hwnd"])
        out["error"] = "picker DataGrid not found"
        return out
    gl, gt, gr, gb = win32gui.GetWindowRect(grid["hwnd"])
    words = ocr_window_words(grid["hwnd"])
    header_blob = " ".join(w["text"].lower() for w in words if w["y"] < gt + 20)
    if not words or not any(m in header_blob for m in ("bill", "serial", "supplier", "amount")):
        if quit_btn:
            post_click(quit_btn["hwnd"])
        out["error"] = f"picker grid OCR sanity failed: {header_blob[:120]}"
        return out
    rows = []
    for w in sorted([x for x in words if x["y"] >= gt + 25], key=lambda x: (x["y"], x["x"])):
        placed = False
        for r in rows:
            if abs(w["y"] - r["y"]) <= 7:
                r["words"].append(w)
                placed = True
                break
        if not placed:
            rows.append({"y": w["y"], "words": [w]})
    row_texts = [" ".join(w["text"] for w in sorted(r["words"], key=lambda x: x["x"])) for r in rows]
    out["grid_rows"] = len(rows)
    if not rows:
        if quit_btn:
            post_click(quit_btn["hwnd"])
        out["error"] = "picker grid has no rows" + (" (bill filter found nothing)" if filtered else "")
        return out

    target_idx = 0
    if filtered:
        for i, t in enumerate(row_texts):
            if bill_no.lower() in t.lower().replace(" ", "") or bill_no.lower() in t.lower():
                target_idx = i
                break
    target = rows[target_idx]
    out["loaded_row"] = row_texts[target_idx]
    m = re.search(r"\b[A-Z]{2,4}\d{6,}\b", row_texts[target_idx])
    out["loaded_bill"] = m.group(0) if m else (bill_no if filtered else "")

    _click_at(gl + 45, target["y"] + 7)
    time.sleep(0.3)
    pk = enum_children(picker)
    select_btn = next(
        (k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower().rstrip() == "select"),
        None,
    )
    if not select_btn or not select_btn["enabled"]:
        # click a bit further right inside the row and retry once
        _click_at(gl + 160, target["y"] + 7)
        time.sleep(0.3)
        pk = enum_children(picker)
        select_btn = next(
            (k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower().rstrip() == "select"),
            None,
        )
    if not select_btn or not select_btn["enabled"]:
        if quit_btn:
            post_click(quit_btn["hwnd"])
            time.sleep(0.5)
        out["error"] = "Select button did not enable after clicking a picker row"
        out["popups"] = get_popups(target_pid)
        return out
    post_click(select_btn["hwnd"])
    deadline = time.time() + 4.0
    while time.time() < deadline:
        time.sleep(0.3)
        if not find_window_matching(target_pid, PICKER_TITLE):
            break
    if find_window_matching(target_pid, PICKER_TITLE):
        if quit_btn:
            post_click(quit_btn["hwnd"])
        out["error"] = "picker modal did not close after Select"
        out["popups"] = get_popups(target_pid)
        return out

    # --- verify the Map Items grid actually populated ---
    time.sleep(0.6)
    mk = enum_children(map_win)
    enabled_map_btns = [
        k["text"] for k in mk
        if k["cls"] == "ThunderRT6CommandButton" and k["enabled"]
        and any(t in k["text"].replace("&", "").lower() for t in ("auto map", "manual map"))
    ]
    if not enabled_map_btns:
        out["error"] = "Map Items grid did not populate (AUTO/Manual Map still disabled)"
    return out


def auto_manual_map_unmapped_rows(target_pid, map_win):
    """Find unmapped rows in Map Items using _map_grid_layout and link exact matches in Manual Map."""
    layout = _map_grid_layout(map_win)
    if layout.get("err"):
        return 0
    unmapped_rows = [r for r in (layout.get("rows") or []) if r.get("unmapped")]
    if not unmapped_rows:
        return 0

    mk = enum_children(map_win)
    manual_btn = next(
        (k for k in mk if k["cls"] == "ThunderRT6CommandButton"
         and "manual" in k["text"].replace("&", "").lower()
         and "map" in k["text"].replace("&", "").lower()),
        None,
    )
    if not manual_btn or not manual_btn["enabled"]:
        return 0

    dl = layout["dl"]
    mapped_count = 0
    for ur in unmapped_rows[:15]:
        bring_to_front(map_win)
        _click_at(dl + 120, ur["click_y"])
        time.sleep(0.15)
        before_wins = set(enum_all_top_windows(target_pid))
        post_click(manual_btn["hwnd"])
        dlg_map = find_manual_map_dialog(target_pid, map_win, before_wins, timeout=3.0)
        if not dlg_map:
            continue

        ml, mt, mr, mb = win32gui.GetWindowRect(dlg_map)
        cwords = ocr_window_words(dlg_map)
        crows = []
        for w in sorted([x for x in cwords if x["y"] >= mt + 95], key=lambda x: (x["y"], x["x"])):
            placed = False
            for cr in crows:
                if abs(w["y"] - cr["y"]) <= 7:
                    cr["words"].append(w)
                    placed = True
                    break
            if not placed:
                crows.append({"y": w["y"], "words": [w]})

        best_y = None
        for cr in crows:
            desc_toks = [w["text"] for w in sorted(cr["words"], key=lambda x: x["x"]) if ml + 95 <= w["x"] <= ml + 295]
            pack_toks = [w["text"] for w in sorted(cr["words"], key=lambda x: x["x"]) if ml + 296 <= w["x"] <= ml + 365]
            cand_desc = " ".join(desc_toks).strip()
            cand_pack = " ".join(pack_toks).strip()
            if cand_desc and item_matches_strictly(ur["supp_desc"], "", cand_desc, cand_pack):
                best_y = cr["y"] + 6
                break

        if best_y is not None:
            bring_to_front(dlg_map)
            _click_at(ml + 160, best_y)
            time.sleep(0.1)
            _click_at(ml + 160, best_y)
            time.sleep(0.35)
            if _dialog_still_open(target_pid, dlg_map):
                lv = next((k for k in enum_children(dlg_map) if k["cls"] == "ListView20WndClass"), None)
                _confirm_manual_map_selection(target_pid, dlg_map, lv=lv)
            if not _dialog_still_open(target_pid, dlg_map):
                mapped_count += 1
            else:
                close_modal_form(target_pid, "Map Item")
        else:
            close_modal_form(target_pid, "Map Item")
    return mapped_count


def handle_check_or_import(target_pid, csv_path, fmt, supplier_code, supplier_name_hint="", commit=False, plan=None):
    import os
    if not csv_path or not os.path.isfile(csv_path):
        raise RuntimeError(f"CSV file not found: {csv_path}")
    dismiss_error_popups(target_pid)
    # Dismiss any leftover non-fatal Yes/No prompt (e.g. stale "Map ?" from a previous run) before starting fresh.
    for p in get_popups(target_pid):
        txt = " ".join(p.get("texts") or []).lower()
        if any(tok in txt for tok in ("type mismatch", "run-time error", "runtime error", "modal", "overflow", "subscript", "object variable")):
            continue
        no_btn = next((b for b in p.get("buttons") or [] if b["text"].replace("&", "").strip().upper() in ("NO", "CANCEL")), None)
        if no_btn:
            post_click(no_btn["hwnd"])
            time.sleep(0.25)
    dismiss_error_popups(target_pid)
    # Close any leftover Help/modal dialogs before opening Import Purchase Data (prevents VB6 Error 401).
    for needle in ("Company Master - Help", "Supplier Master - Help", "Item Master - Help Selection"):
        if find_window_matching(target_pid, needle):
            close_modal_form(target_pid, needle)
    if get_popups(target_pid) or any(find_window_matching(target_pid, n) for n in ("Company Master - Help", "Supplier Master - Help", "Item Master - Help Selection")):
        raise RuntimeError("Close open Samarth modal/popup dialog before importing.")
    close_modal_form(target_pid, "Item Master")
    close_modal_form(target_pid, "Company Master")
    mdi = find_mdi(target_pid)
    if mdi:
        bring_to_front(mdi)
    dlg = find_window_matching(target_pid, "Import purchase data")
    if not dlg:
        if not mdi:
            raise RuntimeError("Samarth main window not found.")
        post_menu(mdi, MENU_IDS["import"])
        for attempt in range(24):
            time.sleep(0.5)
            dlg = find_window_matching(target_pid, "Import purchase data")
            if dlg:
                break
            if attempt == 8:
                bring_to_front(mdi)
                post_menu(mdi, MENU_IDS["import"])
    if not dlg:
        raise RuntimeError("Could not open Import purchase data dialog.")
    bring_to_front(dlg)

    ui = get_import_fields(dlg)
    if len(ui["boxes"]) < 6:
        raise RuntimeError(f"Unexpected Import purchase data layout: {len(ui['boxes'])} textboxes.")

    # 1. Select Supplier FIRST (so VB6 doesn't reset the radio button after F1)
    if supplier_code:
        sup_hwnd = ui["fields"]["supplier_code"]["hwnd"]
        sl, st, sr, sb = win32gui.GetWindowRect(sup_hwnd)
        win32api.SetCursorPos(((sl + sr) // 2, (st + sb) // 2))
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        time.sleep(0.1)
        safe_set_text(sup_hwnd, supplier_code)
        win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
        win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.25)
        win32api.keybd_event(win32con.VK_TAB, 0, 0, 0)
        win32api.keybd_event(win32con.VK_TAB, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.5)
        ui_check = get_import_fields(dlg)
        if not ui_check.get("fields", {}).get("supplier_name", {}).get("text", "").strip() and supplier_name_hint:
            select_supplier_via_f1(target_pid, sup_hwnd, supplier_name_hint)
            time.sleep(0.35)
    elif supplier_name_hint or "Samarth_Purchase_" in csv_path:
        inferred = supplier_name_hint
        if not inferred:
            import os, re
            base = os.path.splitext(os.path.basename(csv_path))[0]
            inferred = re.sub(r"^Samarth_Purchase_[^_]+_", "", base).replace("_", " ").strip()
        select_supplier_via_f1(target_pid, ui["fields"]["supplier_code"]["hwnd"], inferred)
        time.sleep(0.35)

    # 2. Re-read dialog & select format radio button with a real click + BM_GETCHECK verify
    bring_to_front(dlg)
    time.sleep(0.15)
    ui = get_import_fields(dlg)
    label = FORMAT_LABELS[fmt]
    radio = next((r for r in ui["radios"] if r["text"] == label), None)
    if not radio:
        raise RuntimeError(f"Format radio not found: {label}")
    BM_GETCHECK = 0x00F0
    BM_CLICK = 0x00F5
    for _ in range(3):
        rl, rt, rr, rb = win32gui.GetWindowRect(radio["hwnd"])
        win32api.SetCursorPos((rl + 15, (rt + rb) // 2))
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        time.sleep(0.2)
        if win32api.SendMessage(radio["hwnd"], BM_GETCHECK, 0, 0) == 1:
            break
        win32api.PostMessage(radio["hwnd"], BM_CLICK, 0, 0)
        time.sleep(0.2)
        if win32api.SendMessage(radio["hwnd"], BM_GETCHECK, 0, 0) == 1:
            break
    # 3. Clear any popup triggered by prior state before filling path & clicking Check file
    dismiss_error_popups(target_pid)
    safe_set_text(ui["fields"]["file_name"]["hwnd"], csv_path)
    time.sleep(0.2)

    check_btn = next((b for b in ui["buttons"] if "check file" in (b["text"] or "").lower()), None)
    if not check_btn:
        raise RuntimeError("Check file button not found.")
    post_click(check_btn["hwnd"])
    time.sleep(1.8)

    popups = get_popups(target_pid)
    after = get_import_fields(dlg)
    af = after.get("fields", {})
    import_btn = next((b for b in after["buttons"] if "import purchase" in (b["text"] or "").lower()), None)

    import_clicked = False
    map_screen_opened = False
    map_find_clicked = False
    auto_mapped = False
    masters_result = None
    if commit and not popups and import_btn and import_btn["enabled"]:
        post_click(import_btn["hwnd"])
        import_clicked = True
        popups = []
        for _ in range(12):
            time.sleep(0.5)
            popups = get_popups(target_pid)
            if popups or find_window_matching(target_pid, "Map Items"):
                break
        after = get_import_fields(dlg)
        af = after.get("fields", {})
        has_error_popup = any(
            any(tok in " ".join(p.get("texts") or []).lower() for tok in ("error", "not found", "invalid", "fail", "cannot", "already"))
            for p in popups
        )
        # Auto-click Yes/OK on "Map ? -> Proceed to Mapping of Item Codes ?" (handles both #32770 and VB6 MsgBox)
        handle_map_prompt_popups(target_pid)
        map_win = 0
        for _ in range(6):
            map_win = _find_map_items(target_pid)
            if map_win:
                break
            time.sleep(0.45)
        popups = get_popups(target_pid)
        # Auto-click harmless confirmation/info OK popups (e.g. "Imported successfully")
        if popups and not has_error_popup:
            dismiss_error_popups(target_pid)
            time.sleep(0.3)
            popups = get_popups(target_pid)
        _map_err = ""
        if (map_win or (not popups and not has_error_popup)) and mdi:
            if not map_win:
                map_win, _map_err = open_map_items_with_retry(target_pid, mdi)
            popups = get_popups(target_pid)
            map_screen_opened = bool(map_win)
            if map_win:
                mk = enum_children(map_win)
                auto_btn = next((k for k in mk if k["cls"] == "ThunderRT6CommandButton" and "auto" in k["text"].replace("&", "").lower() and "map" in k["text"].replace("&", "").lower()), None)
                find_btn = next((k for k in mk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
                if (not auto_btn or not auto_btn["enabled"]) and find_btn and find_btn["enabled"]:
                    post_click(find_btn["hwnd"])
                    map_find_clicked = True
                    time.sleep(1.0)
                    p_find = get_popups(target_pid)
                    if p_find and not any(any(tok in " ".join(p.get("texts") or []).lower() for tok in ("error", "runtime", "run-time", "mismatch")) for p in p_find):
                        dismiss_error_popups(target_pid)
                        time.sleep(0.3)
                mk2 = enum_children(map_win)
                auto_btn = next((k for k in mk2 if k["cls"] == "ThunderRT6CommandButton" and "auto" in k["text"].replace("&", "").lower() and "map" in k["text"].replace("&", "").lower()), None)
                if auto_btn and auto_btn["enabled"]:
                    post_click(auto_btn["hwnd"])
                    auto_mapped = True
                    time.sleep(0.8)
                    # Samarth asks "Continue to Map Item Codes automatically ?" (Yes/No) when AUTO Map is clicked!
                    handle_map_prompt_popups(target_pid)
                    time.sleep(1.5)
                    p_auto = get_popups(target_pid)
                    if p_auto and not any(any(tok in " ".join(p.get("texts") or []).lower() for tok in ("error", "runtime", "run-time", "mismatch")) for p in p_auto):
                        dismiss_error_popups(target_pid)
                        time.sleep(0.3)
                    if plan:
                        layout = _map_grid_layout(map_win)
                        unmapped_descs = [r.get("supp_desc", "") for r in (layout.get("rows") or []) if r.get("unmapped") and r.get("supp_desc")]
                        if unmapped_descs:
                            needed_items = []
                            for it in (plan.get("items") or []):
                                d = str(it.get("description") or "").strip()
                                pk = str(it.get("packing") or "").strip()
                                if any(item_matches_strictly(ud, "", d, pk) or (d and ud and d.split()[0].upper() == ud.split()[0].upper()) for ud in unmapped_descs):
                                    needed_items.append(it)
                            if needed_items:
                                needed_cos = {str(it.get("company_name") or "").strip().upper() for it in needed_items}
                                sub_plan = {
                                    **plan,
                                    "companies": [c for c in (plan.get("companies") or []) if str(c.get("name") or "").strip().upper() in needed_cos],
                                    "items": needed_items,
                                }
                                masters_result = handle_ensure_masters(target_pid, sub_plan, commit=True)
                                reopened_win, _ = open_map_items_with_retry(target_pid, mdi)
                                map_win = reopened_win or map_win
                        else:
                            masters_result = {"ok": True, "action": "ensure-masters", "companies_created": 0, "items_created": 0, "companies": [], "items": [], "warnings": [], "popups": []}
                    if map_win:
                        auto_manual_map_unmapped_rows(target_pid, map_win)
                popups = get_popups(target_pid)

    return {
        "ok": True,
        "action": "import-file" if commit else "check-file",
        "format": label,
        "csv_path": csv_path,
        "supplier_code": af.get("supplier_code", {}).get("text", ""),
        "supplier_name": af.get("supplier_name", {}).get("text", ""),
        "file_name": af.get("file_name", {}).get("text", ""),
        "bill_number": af.get("bill_number", {}).get("text", ""),
        "bill_date": af.get("bill_date", {}).get("text", ""),
        "recd_date": af.get("recd_date", {}).get("text", ""),
        "import_enabled": bool(import_btn and import_btn["enabled"]),
        "import_clicked": import_clicked,
        "map_screen_opened": map_screen_opened,
        "map_find_clicked": map_find_clicked,
        "auto_mapped": auto_mapped,
        "masters": masters_result,
        "popups": popups,
    }


def handle_create_company(target_pid, name, code="", commit=False):
    if not name:
        raise RuntimeError("Company name is required.")
    if not code:
        code = gen_company_code(name)
    form = find_window_matching(target_pid, "Company Master")
    if not form:
        mdi = find_mdi(target_pid)
        if not mdi:
            raise RuntimeError("Samarth main window not found.")
        post_menu(mdi, MENU_IDS["company-master"])
        time.sleep(1.2)
        form = find_window_matching(target_pid, "Company Master")
    if not form:
        raise RuntimeError("Could not locate Company Master form.")
    kids = enum_children(form)
    boxes = [k for k in kids if k["cls"] == "ThunderRT6TextBox"]
    if len(boxes) < 2:
        raise RuntimeError(f"Unexpected Company Master layout: {len(boxes)} textboxes.")
    saved = False
    max_code_len = min(get_max_len(boxes[0]["hwnd"], 4), 4)
    max_name_len = get_max_len(boxes[1]["hwnd"], 40)
    code = str(code or "").strip().upper()[:max_code_len]
    name = str(name or "").strip().upper()[:max_name_len]
    if commit:
        new_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "new"), None)
        if new_btn:
            post_click(new_btn["hwnd"])
            time.sleep(0.4)
        safe_set_text(boxes[0]["hwnd"], code)
        safe_set_text(boxes[1]["hwnd"], name)
        time.sleep(0.25)
        kids_after = enum_children(form)
        save_btn = next((k for k in kids_after if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() in ("save", "ok")), None)
        if save_btn and save_btn["enabled"]:
            post_click(save_btn["hwnd"])
            time.sleep(0.8)
            if not get_popups(target_pid):
                saved = True
            else:
                cancel_btn = next((k for k in enum_children(form) if k["cls"] == "ThunderRT6CommandButton" and "cancel" in k["text"].replace("&", "").lower()), None)
                if cancel_btn and cancel_btn["enabled"]:
                    post_click(cancel_btn["hwnd"])
                    time.sleep(0.3)
    return {
        "ok": True,
        "action": "create-company",
        "dry_run": not commit,
        "saved": saved,
        "code": code,
        "name": name,
        "code_hwnd": boxes[0]["hwnd"],
        "name_hwnd": boxes[1]["hwnd"],
        "popups": get_popups(target_pid),
    }


def set_vb6_lookup_box(form, hwnd, value):
    """Focus a VB6 lookup textbox, set its code, and send Enter+Tab so VB6 populates the adjacent name."""
    bring_to_front(form)
    l, t, r, b = win32gui.GetWindowRect(hwnd)
    win32api.SetCursorPos(((l + r) // 2, (t + b) // 2))
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    time.sleep(0.08)
    safe_set_text(hwnd, value)
    win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
    win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
    time.sleep(0.25)
    win32api.keybd_event(win32con.VK_TAB, 0, 0, 0)
    win32api.keybd_event(win32con.VK_TAB, 0, win32con.KEYEVENTF_KEYUP, 0)
    time.sleep(0.25)


def select_category_via_f1(target_pid, form, cat_hwnd):
    """Open F1 Help on Item Master Category Code and pick the first valid Category from Samarth."""
    bring_to_front(form)
    l, t, r, b = win32gui.GetWindowRect(cat_hwnd)
    win32api.SetCursorPos(((l + r) // 2, (t + b) // 2))
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    time.sleep(0.08)
    safe_set_text(cat_hwnd, "")
    before = set(enum_top_windows(target_pid))
    win32api.keybd_event(win32con.VK_F1, 0, 0, 0)
    win32api.keybd_event(win32con.VK_F1, 0, win32con.KEYEVENTF_KEYUP, 0)
    popup = 0
    for _ in range(10):
        time.sleep(0.2)
        new_wins = [w for w in enum_top_windows(target_pid) if w not in before]
        if new_wins:
            popup = new_wins[0]
            break
    if not popup:
        return False
    pk = enum_children(popup)
    sel_btn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "select"), None)
    if sel_btn and not sel_btn["enabled"]:
        find_btn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
        if find_btn:
            post_click(find_btn["hwnd"])
            time.sleep(0.5)
            pk = enum_children(popup)
            sel_btn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "select"), None)
    if sel_btn and sel_btn["enabled"]:
        post_click(sel_btn["hwnd"])
        time.sleep(0.35)
        win32api.keybd_event(win32con.VK_TAB, 0, 0, 0)
        win32api.keybd_event(win32con.VK_TAB, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.2)
        return True
    qbtn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and "quit" in k["text"].lower()), None)
    if qbtn:
        post_click(qbtn["hwnd"])
        time.sleep(0.2)
    return False


def handle_create_item(target_pid, desc, item_type, category, manufacturer, company_code, packing, commit=False, bill_rate=0, mrp=0, hsn_code="", igst_per=0, sgst_per=0, cgst_per=0):
    form = find_window_matching(target_pid, "Item Master")
    if not form:
        mdi = find_mdi(target_pid)
        if not mdi:
            raise RuntimeError("Samarth main window not found.")
        post_menu(mdi, MENU_IDS["item-master"])
        time.sleep(1.2)
        form = find_window_matching(target_pid, "Item Master")
    if not form:
        raise RuntimeError("Could not locate Item Master form.")
    rel = relative_controls(form)
    kids = rel["kids"]
    boxes = [k for k in kids if k["cls"] == "ThunderRT6TextBox"]
    combos = [k for k in kids if k["cls"] == "ThunderRT6ComboBox"]
    # Anchor dynamically to row-1 Code textbox so coordinates work on any DPI/window position
    r1 = sorted([b for b in boxes if boxes and abs(b["ry"] - boxes[0]["ry"]) <= 10], key=lambda b: b["rx"])
    if len(r1) < 3:
        raise RuntimeError(f"Unexpected Item Master row-1 layout: found {len(r1)} boxes.")
    ax, ay = r1[0]["rx"], r1[0]["ry"]

    def near(dx, dy, tol_x=20, tol_y=12):
        return next((b for b in boxes if abs((b["rx"] - ax) - dx) <= tol_x and abs((b["ry"] - ay) - dy) <= tol_y), None)

    fields = {
        "code": r1[0],
        "description": r1[1],
        "packing": r1[2],
        "category_code": near(0, 49),      # Category Code (left, row 3)
        "manufacturer": near(508, 49),     # Manufacturer (right, row 3)
        "company_code": near(0, 116),      # Company Code (left, row 6)
        "hsn_code": near(703, 64),         # HSN Code (right GST panel)
        "igst_paid": near(704, 113),       # IGST % Paid
        "igst_collect": near(761, 113),    # IGST % Collect
        "sgst_paid": near(704, 136),       # SGST % Paid
        "sgst_collect": near(761, 136),    # SGST % Collect
        "cgst_paid": near(704, 159),       # CGST % Paid
        "cgst_collect": near(761, 159),    # CGST % Collect
    }
    # Locate Location, Bill Rate, Sales Rate, M.R.P. by left-column order below Company (DPI-independent)
    comp_y = fields["company_code"]["ry"] if fields["company_code"] else (ay + 116)
    left_below = sorted([b for b in boxes if abs(b["rx"] - ax) <= 18 and b["ry"] > comp_y + 8], key=lambda b: b["ry"])
    if len(left_below) >= 4:
        fields["bill_rate"] = left_below[1]
        fields["sales_rate"] = left_below[2]
        fields["mrp"] = left_below[3]
    item_type_combo = combos[0] if combos else None
    item_type_options = get_combo_items(item_type_combo["hwnd"]) if item_type_combo else []
    selected_item_type = ""
    saved = False
    failure_popups = []

    if commit:
        dismiss_error_popups(target_pid)
        new_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "new"), None)
        if new_btn:
            post_click(new_btn["hwnd"])
            time.sleep(0.45)
        desc = str(desc or "").strip().upper()
        packing = str(packing or "").strip().upper()
        category = str(category or "").strip().upper()
        manufacturer = str(manufacturer or "").strip().upper()
        company_code = str(company_code or "").strip().upper()
        if fields["description"]:
            safe_set_text(fields["description"]["hwnd"], desc[:get_max_len(fields["description"]["hwnd"], 40)])
        if packing and fields["packing"]:
            safe_set_text(fields["packing"]["hwnd"], packing[:get_max_len(fields["packing"]["hwnd"], 12)])
        if item_type_combo and item_type:
            selected_item_type = select_combo_item(item_type_combo["hwnd"], item_type)
        if category and fields["category_code"]:
            set_vb6_lookup_box(form, fields["category_code"]["hwnd"], category[:get_max_len(fields["category_code"]["hwnd"], 15)])
            cat_popups = get_popups(target_pid)
            if cat_popups:
                dismiss_error_popups(target_pid)
                if not select_category_via_f1(target_pid, form, fields["category_code"]["hwnd"]):
                    safe_set_text(fields["category_code"]["hwnd"], "")
                    dismiss_error_popups(target_pid)
        if manufacturer and fields["manufacturer"]:
            safe_set_text(fields["manufacturer"]["hwnd"], manufacturer[:get_max_len(fields["manufacturer"]["hwnd"], 15)])
        if company_code and fields["company_code"]:
            set_vb6_lookup_box(form, fields["company_code"]["hwnd"], company_code[:get_max_len(fields["company_code"]["hwnd"], 6)])
        if float(bill_rate or 0) > 0 and fields.get("bill_rate"):
            safe_set_text(fields["bill_rate"]["hwnd"], f"{float(bill_rate):.2f}")
        if float(mrp or 0) > 0 and fields.get("mrp"):
            safe_set_text(fields["mrp"]["hwnd"], f"{float(mrp):.2f}")
        if str(hsn_code or "").strip() and fields.get("hsn_code"):
            safe_set_text(fields["hsn_code"]["hwnd"], str(hsn_code).strip()[:get_max_len(fields["hsn_code"]["hwnd"], 10)])
        for fkey, val in (("igst_paid", igst_per), ("igst_collect", igst_per), ("sgst_paid", sgst_per), ("sgst_collect", sgst_per), ("cgst_paid", cgst_per), ("cgst_collect", cgst_per)):
            if float(val or 0) > 0 and fields.get(fkey):
                safe_set_text(fields[fkey]["hwnd"], f"{float(val):.2f}")
        time.sleep(0.3)
        popups_now = get_popups(target_pid)
        if popups_now:
            failure_popups.extend(popups_now)
        kids_after = enum_children(form)
        save_btn = next((k for k in kids_after if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() in ("save", "ok")), None)
        if not popups_now and save_btn and save_btn["enabled"]:
            post_click(save_btn["hwnd"])
            time.sleep(0.8)
            popups_after = get_popups(target_pid)
            if not popups_after:
                saved = True
            else:
                failure_popups.extend(popups_after)
        if not saved:
            dismiss_error_popups(target_pid)
            cancel_btn = next((k for k in enum_children(form) if k["cls"] == "ThunderRT6CommandButton" and "cancel" in k["text"].replace("&", "").lower()), None)
            if cancel_btn and cancel_btn["enabled"]:
                post_click(cancel_btn["hwnd"])
                time.sleep(0.3)

    return {
        "ok": True,
        "action": "create-item",
        "dry_run": not commit,
        "saved": saved,
        "description": desc,
        "item_type": selected_item_type or item_type,
        "item_type_options": item_type_options,
        "category": category,
        "manufacturer": manufacturer,
        "company_code": company_code,
        "packing": packing,
        "mapped_fields": {k: ({"hwnd": v["hwnd"], "rx": v["rx"], "ry": v["ry"], "w": v["width"]} if v else None) for k, v in fields.items()},
        "item_type_combo_hwnd": item_type_combo["hwnd"] if item_type_combo else None,
        "popups": failure_popups or get_popups(target_pid),
    }


LVM_GETITEMCOUNT = 0x1004
NON_STRENGTH_MODIFIERS = {"cv", "pm", "ds", "sr", "xr", "er", "cr", "mr", "dt", "md", "od", "bd", "forte", "plus", "extra", "max", "ls", "am", "mf", "dp", "h", "a", "m", "d", "o"}
DOSAGE_WORDS = {"tab", "tabs", "tablet", "tablets", "cap", "caps", "capsule", "capsules", "syp", "syrup", "susp", "suspension", "gel", "cream", "oint", "ointment", "drop", "drops", "inj", "injection", "spray", "lotion", "powder", "sachet", "sol", "soln", "solution", "respule", "respules", "inhaler", "rotacap", "rotacaps", "mg", "mcg", "ug", "gm", "g", "ml", "iu", "l", "ip", "bp", "usp", "c", "s"}
NOISE_WORDS = {"big", "small", "no", "repl", "new", "pack", "mrp", "only"}


def _parse_med_strict(desc, packing=""):
    import re
    raw = f"{desc or ''} {packing or ''}".lower().replace("'", "")
    raw = re.sub(r"(\d)\.(\d)", r"\1DOT\2", raw).replace(".", " ").replace("DOT", ".")
    # Normalize "10 g" / "30 g" -> "10gm" / "30gm" so "30 G." matches "30GM"
    raw = re.sub(r"\b(\d+(?:\.\d+)?)\s*g\b", r"\1gm", raw)
    vols = sorted(set(f"{float(m.group(1)):g}{m.group(2).lower()}" for m in re.finditer(r"\b(\d+(?:\.\d+)?)\s*(ml|gm|l)\b", raw)))
    units = sorted(set(("mcg" if m.group(2).lower() in ("ug", "microgram") else ("gm" if m.group(2).lower() == "g" else m.group(2).lower())) for m in re.finditer(r"\b(\d+(?:\.\d+)?)\s*(mcg|ug|microgram|mg|gm|g|ml|iu|l)\b", raw)))
    cleaned = re.sub(r"\(\s*\d+\s*\)", " ", raw)
    cleaned = re.sub(r"\b\d+\s*[*x×]\s*\d+\b", " ", cleaned)
    cleaned = re.sub(r"\b\d+\s*'?\s*s\b", " ", cleaned)
    cleaned = re.sub(r"\b\d+(?:\.\d+)?\s*(?:ml|gm|l)\b", " ", cleaned)
    cleaned = re.sub(r"[^a-z0-9.]+", " ", cleaned).strip()
    strengths, words, mods = [], [], []
    for tok in cleaned.split():
        if tok in DOSAGE_WORDS or tok in NOISE_WORDS:
            continue
        if re.fullmatch(r"\d+(?:\.\d+)?", tok):
            strengths.append(float(tok))
        else:
            for p in re.findall(r"[a-z]+|\d+(?:\.\d+)?", tok):
                if p in DOSAGE_WORDS or p in NOISE_WORDS:
                    continue
                if re.fullmatch(r"\d+(?:\.\d+)?", p):
                    strengths.append(float(p))
                elif p in NON_STRENGTH_MODIFIERS:
                    mods.append(p)
                else:
                    words.append(p)
    return {
        "strengths": sorted(set(strengths)),
        "vols": vols,
        "units": units,
        "words": sorted(set(words)),
        "words_ordered": words,
        "mods": sorted(set(mods)),
    }


def _words_close(w1, w2):
    if w1 == w2:
        return True
    if len(w1) >= 5 and len(w2) >= 5 and (w1.startswith(w2) or w2.startswith(w1)):
        return True
    # Allow 1-character spelling difference on >=5-char brand names (e.g. ROGAN vs ROGHAN)
    if len(w1) >= 5 and len(w2) >= 5 and abs(len(w1) - len(w2)) <= 1:
        i = j = diffs = 0
        while i < len(w1) and j < len(w2):
            if w1[i] == w2[j]:
                i += 1; j += 1
            else:
                diffs += 1
                if diffs > 1:
                    return False
                if len(w1) > len(w2):
                    i += 1
                elif len(w2) > len(w1):
                    j += 1
                else:
                    i += 1; j += 1
        return True
    return False


def item_matches_strictly(csv_desc, csv_packing, samarth_desc, samarth_packing=""):
    if not str(samarth_desc or "").strip():
        return False
    a = _parse_med_strict(csv_desc, csv_packing)
    b = _parse_med_strict(samarth_desc, samarth_packing)
    if a["strengths"] != b["strengths"]:
        return False
    if a["mods"] != b["mods"]:
        return False
    if a["vols"] and b["vols"] and a["vols"] != b["vols"]:
        return False
    if a["units"] and b["units"] and a["units"] != b["units"]:
        return False
    if not a["words"] or not b["words"]:
        return False
    if a["words"] == b["words"]:
        return True
    # Smart brand match when strengths/mods/vols/units already match strictly
    a_lead = a["words_ordered"][0]
    b_lead = b["words_ordered"][0]
    if _words_close(a_lead, b_lead):
        # If both have >=2 words, ensure no conflicting second word unless one is a short form/abbreviated pack/brand suffix
        if len(a["words_ordered"]) >= 2 and len(b["words_ordered"]) >= 2:
            if any(_words_close(aw, bw) for aw in a["words_ordered"][1:] for bw in b["words_ordered"][1:]):
                return True
        if len(a["words_ordered"]) == 1 or len(b["words_ordered"]) == 1 or a["vols"] == b["vols"]:
            return True
    return False


_CORP_STOPWORDS = {
    "PVT", "LTD", "PRIVATE", "LIMITED", "INDIA", "PHARMA", "PHARMACEUTICAL",
    "PHARMACEUTICALS", "PHARMACEUTICS", "REMEDIES", "LABS", "LABORATORY",
    "LABORATORIES", "HEALTHCARE", "LIFESCIENCES", "LIFESCIENCE", "BIOTECH",
    "MEDITECH", "ENTERPRISE", "ENTERPRISES", "AGENCIES", "AGENCY", "CO", "INC",
    "LLP", "P", "LT", "S",
}


def _norm_company_tokens(name):
    import re
    raw_words = [w for w in re.split(r"[^A-Za-z0-9]+", str(name or "").upper()) if w]
    filtered = [w for w in raw_words if w not in _CORP_STOPWORDS]
    return filtered or raw_words


def _collapse_doubles(s):
    import re
    return re.sub(r"([A-Z0-9])\1+", r"\1", str(s or "").upper())


def _company_matches_smart(target_name, samarth_name):
    t_toks = _norm_company_tokens(target_name)
    s_toks = _norm_company_tokens(samarth_name)
    if not t_toks or not s_toks:
        return False
    t0, s0 = t_toks[0], s_toks[0]
    tc, sc = _collapse_doubles(t0), _collapse_doubles(s0)
    if t0 == s0 or tc == sc:
        return True
    if len(t0) >= 4 and len(s0) >= 4 and (t0.startswith(s0) or s0.startswith(t0)):
        return True
    if len(tc) >= 3 and len(sc) >= 3 and (tc.startswith(sc) or sc.startswith(tc)):
        return True
    # Also match joined tokens (e.g. "DR. JAIN'S" -> "DRJAIN" vs "DR JAIN")
    t_join = _collapse_doubles("".join(t_toks[:2]))
    s_join = _collapse_doubles("".join(s_toks[:2]))
    if len(t_join) >= 4 and len(s_join) >= 4 and (t_join.startswith(s_join[:4]) or s_join.startswith(t_join[:4])):
        return True
    return False


def find_company_in_samarth(target_pid, company_name):
    words = _norm_company_tokens(company_name)
    lead = words[0] if words else str(company_name or "").strip().upper()[:12]
    if not lead:
        return {"exists": False, "code": "", "name": ""}

    queries = [lead]
    if len(lead) >= 5:
        queries.append(lead[:5])
        queries.append(lead[:4])
    if len(lead) <= 5 and len(lead) >= 3:
        # e.g. ABOT -> ABB (finds ABBOTT), CIPHL -> CIP (finds CIPLA)
        if len(lead) >= 2:
            queries.append(lead[:2] + lead[1])
        queries.append(lead[:3])
    # Deduplicate while preserving order
    seen_q = set()
    queries = [q for q in queries if q and not (q in seen_q or seen_q.add(q))]

    if not ensure_no_modal_open(target_pid):
        return {"exists": False, "code": "", "name": ""}
    close_modal_form(target_pid, "Item Master")
    form = find_window_matching(target_pid, "Company Master")
    if not form:
        mdi = find_mdi(target_pid)
        if not mdi:
            return {"exists": False, "code": "", "name": ""}
        post_menu(mdi, MENU_IDS["company-master"])
        time.sleep(1.2)
        form = find_window_matching(target_pid, "Company Master")
    if not form:
        return {"exists": False, "code": "", "name": ""}

    for query in queries:
        kids = enum_children(form)
        find_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
        if not find_btn:
            return {"exists": False, "code": "", "name": ""}
        post_click(find_btn["hwnd"])
        time.sleep(0.75)
        popup = find_window_matching(target_pid, "Company Master - Help")
        if not popup:
            return {"exists": False, "code": "", "name": ""}

        pk = enum_children(popup)
        sbox = next((k for k in pk if k["cls"] == "ThunderRT6TextBox"), None)
        fbtn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
        qbtn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and "quit" in k["text"].lower()), None)
        if not sbox or not fbtn:
            if qbtn:
                post_click(qbtn["hwnd"])
            return {"exists": False, "code": "", "name": ""}

        safe_set_text(sbox["hwnd"], query)
        time.sleep(0.2)
        post_click(fbtn["hwnd"])
        time.sleep(0.65)

        pk2 = enum_children(popup)
        sel_btn = next((k for k in pk2 if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "select"), None)
        if sel_btn and sel_btn["enabled"]:
            post_click(sel_btn["hwnd"])
            time.sleep(0.45)
            boxes = [k for k in enum_children(form) if k["cls"] == "ThunderRT6TextBox"]
            ex_code = boxes[0]["text"].strip() if len(boxes) >= 1 else ""
            ex_name = boxes[1]["text"].strip() if len(boxes) >= 2 else ""
            if ex_code and _company_matches_smart(company_name, ex_name):
                return {"exists": True, "code": ex_code, "name": ex_name}
        else:
            if qbtn:
                post_click(qbtn["hwnd"])
                time.sleep(0.25)

    return {"exists": False, "code": "", "name": ""}


def find_item_in_samarth(target_pid, item_desc, packing=""):
    parsed = _parse_med_strict(item_desc, packing)
    # Search using brand words only (not pack numbers) so Samarth's prefix filter returns candidates,
    # then item_matches_strictly() enforces exact strength/volume/unit/combo matching.
    query = " ".join(w.upper() for w in parsed["words"][:2]).strip() or str(item_desc or "").strip()[:20]

    if not ensure_no_modal_open(target_pid):
        return {"exists": False, "matched_desc": "", "code": ""}
    close_modal_form(target_pid, "Company Master")
    form = find_window_matching(target_pid, "Item Master")
    if not form:
        mdi = find_mdi(target_pid)
        if not mdi:
            return {"exists": False, "matched_desc": "", "code": ""}
        post_menu(mdi, MENU_IDS["item-master"])
        time.sleep(1.3)
        form = find_window_matching(target_pid, "Item Master")
    if not form:
        return {"exists": False, "matched_desc": "", "code": ""}

    kids = enum_children(form)
    find_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
    if not find_btn:
        return {"exists": False, "matched_desc": "", "code": ""}
    post_click(find_btn["hwnd"])
    time.sleep(0.9)

    sel = find_window_matching(target_pid, "Item Master - Help Selection")
    if not sel:
        return {"exists": False, "matched_desc": "", "code": ""}
    sk = enum_children(sel)
    boxes = [k for k in sk if k["cls"] == "ThunderRT6TextBox"]
    lv = next((k for k in sk if k["cls"] == "ListView20WndClass"), None)
    if len(boxes) < 2 or not lv:
        win32api.PostMessage(sel, win32con.WM_CLOSE, 0, 0)
        return {"exists": False, "matched_desc": "", "code": ""}

    name_box = boxes[1]["hwnd"]
    words_ord = [w.upper() for w in parsed["words_ordered"]]
    candidates = []
    if words_ord and parsed["strengths"]:
        s_tok = f"{parsed['strengths'][0]:g}"
        candidates.append(f"{words_ord[0][:5]}%{s_tok}")
    candidates.append(query)
    if len(words_ord) >= 2:
        candidates.append(f"{words_ord[0][:4]}%{words_ord[1][:4]}")
        candidates.append(f"{words_ord[0][:3]}%{words_ord[-1][:4]}")
    if words_ord:
        lead = words_ord[0]
        candidates.append(lead)
        if len(lead) >= 6:
            candidates.append(f"{lead[:3]}%{lead[-3:]}")
    seen_c = set()
    candidates = [c for c in candidates if c and not (c in seen_c or seen_c.add(c))]

    cnt = 0
    for cand_q in candidates:
        safe_set_text(name_box, cand_q)
        win32api.PostMessage(name_box, win32con.WM_KEYDOWN, win32con.VK_RETURN, 0)
        win32api.PostMessage(name_box, win32con.WM_KEYUP, win32con.VK_RETURN, 0)
        time.sleep(0.55)
        cnt = win32api.SendMessage(lv["hwnd"], LVM_GETITEMCOUNT, 0, 0)
        if cnt > 0:
            query = cand_q
            break

    if cnt <= 0 and words_ord and len(words_ord[0]) >= 5:
        # Final fallback: toggle F9 (CONTAINING) and search root stem
        win32api.keybd_event(win32con.VK_F9, 0, 0, 0)
        win32api.keybd_event(win32con.VK_F9, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.2)
        stem = words_ord[0][:5] if len(words_ord[0]) >= 6 else words_ord[0][:4]
        safe_set_text(name_box, stem)
        win32api.PostMessage(name_box, win32con.WM_KEYDOWN, win32con.VK_RETURN, 0)
        win32api.PostMessage(name_box, win32con.WM_KEYUP, win32con.VK_RETURN, 0)
        time.sleep(0.6)
        cnt = win32api.SendMessage(lv["hwnd"], LVM_GETITEMCOUNT, 0, 0)
        query = stem

    if cnt <= 0:
        close_modal_form(target_pid, "Item Master - Help Selection")
        return {"exists": False, "matched_desc": "", "code": ""}

    # Check up to 10 candidate rows in ListView so a variant (e.g. GLYCO 6 / CETCIP D) doesn't hide an exact match.
    ll, lt, lr, lb = win32gui.GetWindowRect(lv["hwnd"])
    max_rows = min(cnt, 10)
    for row_idx in range(max_rows):
        if row_idx > 0:
            # Re-open Help Selection for the next row
            if get_popups(target_pid):
                break
            post_click(find_btn["hwnd"])
            time.sleep(0.7)
            sel = find_window_matching(target_pid, "Item Master - Help Selection")
            if not sel:
                break
            sk2 = enum_children(sel)
            boxes2 = [k for k in sk2 if k["cls"] == "ThunderRT6TextBox"]
            lv2 = next((k for k in sk2 if k["cls"] == "ListView20WndClass"), None)
            if len(boxes2) < 2 or not lv2:
                close_modal_form(target_pid, "Item Master - Help Selection")
                break
            safe_set_text(boxes2[1]["hwnd"], query)
            win32api.PostMessage(boxes2[1]["hwnd"], win32con.WM_KEYDOWN, win32con.VK_RETURN, 0)
            win32api.PostMessage(boxes2[1]["hwnd"], win32con.WM_KEYUP, win32con.VK_RETURN, 0)
            time.sleep(0.65)
            ll, lt, lr, lb = win32gui.GetWindowRect(lv2["hwnd"])
        bring_to_front(sel)
        win32api.SetCursorPos((ll + 80, lt + 26))
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        time.sleep(0.08)
        win32api.keybd_event(win32con.VK_HOME, 0, 0, 0)
        win32api.keybd_event(win32con.VK_HOME, 0, win32con.KEYEVENTF_KEYUP, 0)
        for _ in range(row_idx):
            time.sleep(0.04)
            win32api.keybd_event(win32con.VK_DOWN, 0, 0, 0)
            win32api.keybd_event(win32con.VK_DOWN, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.1)
        win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
        win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.55)
        if find_window_matching(target_pid, "Item Master - Help Selection"):
            close_modal_form(target_pid, "Item Master - Help Selection")
        form_boxes = [k for k in enum_children(form) if k["cls"] == "ThunderRT6TextBox"]
        loaded_code = form_boxes[0]["text"].strip() if len(form_boxes) >= 1 else ""
        loaded_desc = form_boxes[1]["text"].strip() if len(form_boxes) >= 2 else ""
        loaded_pack = form_boxes[2]["text"].strip() if len(form_boxes) >= 3 else ""
        if item_matches_strictly(item_desc, packing, loaded_desc, loaded_pack):
            return {"exists": True, "matched_desc": loaded_desc, "code": loaded_code}
    return {"exists": False, "matched_desc": "", "code": ""}


def handle_ensure_masters(target_pid, plan, commit=False):
    dismiss_error_popups(target_pid)
    company_by_key = {str(c.get("name") or "").strip().upper(): c for c in (plan.get("companies") or [])}
    company_code_map = {}
    companies_checked = []
    companies_created = 0
    items_checked = []
    items_created = 0
    warnings = []

    # 1. Check Item Master FIRST — never touch Company Master for items that already exist in Samarth!
    if not ensure_no_modal_open(target_pid):
        return {"ok": False, "error": "Close open Samarth modal dialog before checking masters.", "popups": get_popups(target_pid)}
    missing_items = []
    seen_missing = set()
    checked_cache = {}
    for it in (plan.get("items") or []):
        desc = str(it.get("description") or "").strip()
        packing = str(it.get("packing") or "").strip()
        cache_key = (desc.upper(), packing.upper())
        if cache_key in checked_cache:
            continue
        found = find_item_in_samarth(target_pid, desc, packing)
        checked_cache[cache_key] = found
        if found["exists"]:
            items_checked.append({"description": desc, "status": "exists", "samarth_code": found["code"], "samarth_desc": found["matched_desc"]})
        else:
            if cache_key not in seen_missing:
                seen_missing.add(cache_key)
                missing_items.append(it)
    close_modal_form(target_pid, "Item Master")
    if not ensure_no_modal_open(target_pid):
        return {"ok": False, "error": "Could not close Item Master Help dialog cleanly.", "popups": get_popups(target_pid)}

    # 2. Only for missing items, resolve or create their Company Master (respecting proper names & column lengths).
    for it in missing_items:
        cname = str(it.get("company_name") or "").strip()
        ckey = cname.upper()
        if not cname or ckey in company_code_map:
            continue
        found_co = find_company_in_samarth(target_pid, cname)
        if found_co["exists"]:
            company_code_map[ckey] = found_co["code"]
            companies_checked.append({"name": cname, "code": found_co["code"], "status": "exists"})
        elif not is_proper_company_name(cname):
            company_code_map[ckey] = ""
            companies_checked.append({"name": cname, "code": "", "status": "skipped_abbreviation"})
            warnings.append(f"Skipped creating Company Master for abbreviation '{cname}' — add proper company name in Samarth if needed.")
        elif commit:
            auto_code = not bool((company_by_key.get(ckey) or {}).get("code"))
            ccode = str((company_by_key.get(ckey) or {}).get("code") or "").strip() or gen_company_code(cname)
            res = handle_create_company(target_pid, cname, ccode, commit=True)
            if not res.get("saved") and auto_code:
                dismiss_error_popups(target_pid)
                ccode = gen_company_code(cname)
                res = handle_create_company(target_pid, cname, ccode, commit=True)
            if res.get("saved"):
                companies_created += 1
                company_code_map[ckey] = res["code"]
                companies_checked.append({"name": cname, "code": res["code"], "status": "created"})
            else:
                company_code_map[ckey] = ""
                companies_checked.append({"name": cname, "code": res["code"], "status": "failed", "popups": res.get("popups")})
        else:
            ccode = str((company_by_key.get(ckey) or {}).get("code") or "").strip() or gen_company_code(cname)
            company_code_map[ckey] = ccode
            companies_checked.append({"name": cname, "code": ccode, "status": "missing"})
    close_modal_form(target_pid, "Company Master")

    # 3. Create missing items in Item Master
    for it in missing_items:
        desc = str(it.get("description") or "").strip()
        packing = str(it.get("packing") or "").strip()
        cname = str(it.get("company_name") or "").strip()
        resolved_ccode = company_code_map.get(cname.upper(), "")
        if commit:
            res = handle_create_item(
                target_pid,
                desc,
                str(it.get("item_type") or "M - Medical"),
                str(it.get("category") or "ETHICAL"),
                str(it.get("manufacturer") or ""),
                resolved_ccode,
                packing,
                commit=True,
                bill_rate=it.get("bill_rate") or 0,
                mrp=it.get("mrp") or 0,
                hsn_code=it.get("hsn_code") or "",
                igst_per=it.get("igst_per") or 0,
                sgst_per=it.get("sgst_per") or 0,
                cgst_per=it.get("cgst_per") or 0,
            )
            if res.get("saved"):
                items_created += 1
            items_checked.append({"description": desc, "status": "created" if res.get("saved") else "failed", "company_code": resolved_ccode, "popups": res.get("popups")})
        else:
            items_checked.append({"description": desc, "status": "missing", "company_code": resolved_ccode})
    close_modal_form(target_pid, "Item Master")

    return {
        "ok": True,
        "action": "ensure-masters",
        "dry_run": not commit,
        "companies_created": companies_created,
        "items_created": items_created,
        "companies": companies_checked,
        "items": items_checked,
        "warnings": warnings,
        "popups": get_popups(target_pid),
    }


def handle_lookup_supplier(target_pid, name_hint=""):
    """Open Import Purchase Data, select supplier via F1 Help (Find -> Select), return exact Samarth code & name."""
    if not str(name_hint or "").strip():
        raise RuntimeError("--supplier-name is required.")
    dismiss_error_popups(target_pid)
    mdi = find_mdi(target_pid)
    if not mdi:
        raise RuntimeError("Samarth main window not found.")
    bring_to_front(mdi)
    dlg = find_window_matching(target_pid, "Import purchase data")
    if not dlg:
        post_menu(mdi, MENU_IDS["import"])
        for _ in range(10):
            time.sleep(0.4)
            dlg = find_window_matching(target_pid, "Import purchase data")
            if dlg:
                break
    if not dlg:
        raise RuntimeError("Could not open Import purchase data dialog.")
    bring_to_front(dlg)
    ui = get_import_fields(dlg)
    if len(ui["boxes"]) < 2:
        raise RuntimeError("Unexpected Import purchase data layout.")
    sup_code_hwnd = ui["fields"]["supplier_code"]["hwnd"]
    sup_name_hwnd = ui["fields"]["supplier_name"]["hwnd"]
    safe_set_text(sup_code_hwnd, "")
    safe_set_text(sup_name_hwnd, "")
    time.sleep(0.15)
    selected = select_supplier_via_f1(target_pid, sup_code_hwnd, name_hint)
    time.sleep(0.3)
    dismiss_error_popups(target_pid)
    ui_after = get_import_fields(dlg)
    af = ui_after.get("fields", {})
    return {
        "ok": True,
        "action": "lookup-supplier",
        "name_hint": name_hint,
        "selected": bool(selected),
        "supplier_code": af.get("supplier_code", {}).get("text", "").strip(),
        "supplier_name": af.get("supplier_name", {}).get("text", "").strip(),
    }


def inspect_find_dialog(target_pid, form_title, menu_key):
    """Read-only probe: open a master form, click Find, dump popup controls, then Quit popup (no saves)."""
    close_modal_form(target_pid, "Company Master")
    close_modal_form(target_pid, "Item Master")
    form = find_window_matching(target_pid, form_title)
    if not form:
        mdi = find_mdi(target_pid)
        if not mdi:
            raise RuntimeError("Samarth main window not found.")
        bring_to_front(mdi)
        post_menu(mdi, MENU_IDS[menu_key])
        time.sleep(1.5)
        form = find_window_matching(target_pid, form_title)
    if not form:
        raise RuntimeError(f"Could not locate {form_title} form.")
    form_kids = enum_children(form)
    form_buttons = [k["text"] for k in form_kids if k["cls"] == "ThunderRT6CommandButton"]
    find_btn = next((k for k in form_kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
    popup_info = None
    before_wins = set(enum_top_windows(target_pid))
    if find_btn:
        post_click(find_btn["hwnd"])
        time.sleep(1.0)
        new_wins = [w for w in enum_top_windows(target_pid) if w not in before_wins]
        cand = new_wins[0] if new_wins else next(
            (w for w in enum_top_windows(target_pid)
             if win32gui.GetClassName(w) not in ("ThunderRT6MDIForm", "ThunderRT6Main") and w != form),
            0,
        )
        if cand:
            pk = enum_children(cand)
            popup_info = {
                "hwnd": int(cand),
                "cls": win32gui.GetClassName(cand),
                "title": safe_get_text(cand),
                "controls": [{"cls": c["cls"], "text": c["text"], "enabled": c["enabled"], "w": c["width"], "h": c["height"]} for c in pk[:40]],
            }
            qbtn = next((c for c in pk if c["cls"] == "ThunderRT6CommandButton" and "quit" in c["text"].lower()), None)
            if qbtn:
                post_click(qbtn["hwnd"])
                time.sleep(0.3)
    return {"ok": True, "form": form_title, "form_buttons": form_buttons, "find_popup": popup_info, "popups": get_popups(target_pid)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["inspect", "open", "check-file", "import-file", "create-company", "create-item", "lookup-supplier", "inspect-find", "ensure-masters"])
    parser.add_argument("--screen", choices=list(MENU_IDS.keys()), default="import")
    parser.add_argument("--csv", default="")
    parser.add_argument("--format", choices=list(FORMAT_LABELS.keys()), default="Samarth")
    parser.add_argument("--supplier-code", default="")
    parser.add_argument("--supplier-name", default="")
    parser.add_argument("--company-name", default="")
    parser.add_argument("--company-code", default="")
    parser.add_argument("--item-desc", default="")
    parser.add_argument("--item-type", default="TAB")
    parser.add_argument("--category", default="ETHICAL")
    parser.add_argument("--manufacturer", default="")
    parser.add_argument("--packing", default="")
    parser.add_argument("--plan-file", default="")
    parser.add_argument("--commit", action="store_true")
    args = parser.parse_args()

    try:
        pid = find_samarth_pid()
        if args.action == "inspect":
            result = inspect_all(pid)
        elif args.action == "open":
            result = open_screen(pid, args.screen)
        elif args.action in ("check-file", "import-file"):
            plan_data = None
            if args.action == "import-file" and args.plan_file:
                with open(args.plan_file, "r", encoding="utf-8") as fh:
                    plan_data = json.load(fh)
            result = handle_check_or_import(pid, args.csv, args.format, args.supplier_code, args.supplier_name, commit=(args.action == "import-file" and args.commit), plan=plan_data)
        elif args.action == "lookup-supplier":
            result = handle_lookup_supplier(pid, args.supplier_name)
        elif args.action == "inspect-find":
            key = args.screen if args.screen in ("item-master", "company-master", "supplier-master") else "item-master"
            title_map = {"item-master": "Item Master", "company-master": "Company Master", "supplier-master": "Supplier Master"}
            result = inspect_find_dialog(pid, title_map[key], key)
        elif args.action == "create-company":
            result = handle_create_company(pid, args.company_name, args.company_code, commit=args.commit)
        elif args.action == "create-item":
            result = handle_create_item(pid, args.item_desc, args.item_type, args.category, args.manufacturer, args.company_code, args.packing, commit=args.commit)
        elif args.action == "ensure-masters":
            if not args.plan_file:
                raise RuntimeError("--plan-file is required.")
            with open(args.plan_file, "r", encoding="utf-8") as fh:
                plan_data = json.load(fh)
            result = handle_ensure_masters(pid, plan_data, commit=args.commit)
        else:
            raise RuntimeError(f"Unsupported action: {args.action}")
        print(json.dumps(result), flush=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
