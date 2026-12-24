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
            if c["cls"] in ("ThunderRT6FormDC", "ThunderRT6Form") and needle_l in (c["text"] or "").lower():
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
        # Windows can refuse SetForegroundWindow when another app has focus.
        # Brief topmost raise makes the window visible and clickable in all cases.
        try:
            win32gui.SetWindowPos(
                hwnd, win32con.HWND_TOPMOST, 0, 0, 0, 0,
                win32con.SWP_NOMOVE | win32con.SWP_NOSIZE | win32con.SWP_SHOWWINDOW,
            )
            win32gui.SetWindowPos(
                hwnd, win32con.HWND_NOTOPMOST, 0, 0, 0, 0,
                win32con.SWP_NOMOVE | win32con.SWP_NOSIZE,
            )
        except Exception:
            pass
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


FATAL_POPUP_TOKENS = (
    "type mismatch", "run-time error", "runtime error", "overflow",
    "subscript", "object variable", "error", "not found", "invalid",
    "fail", "cannot", "already", "blank",
)


def _is_fatal_popup(popup):
    txt = (" ".join(popup.get("texts") or []) + " " + str(popup.get("title") or "")).lower()
    is_401 = "error '401'" in txt or "non-modal form" in txt
    if is_401:
        return False
    if "no item" in txt or "0 item" in txt or "mapped" in txt or "imported" in txt:
        # Harmless Samarth status/completion dialogs ("Imported successfully", etc.)
        if not any(t in txt for t in ("run-time error", "runtime error", "type mismatch", "overflow", "subscript")):
            return False
    return any(tok in txt for tok in FATAL_POPUP_TOKENS)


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
            if _accept_dialog_button(p["hwnd"], ok_btn):
                closed += 1
            time.sleep(0.2)
    return closed


def ocr_window_words(hwnd):
    """Capture a window rect (brought to front & screen-clamped) and return OCR words."""
    try:
        bring_to_front(hwnd)
        time.sleep(0.08)
        l, t, r, b = win32gui.GetWindowRect(hwnd)
        return ocr_screen_rect(l, t, r, b)
    except Exception:
        return []


_LAST_OCR_ERR = ""
_OCR_SEQ = 0


def ocr_screen_rect(l, t, r, b, timeout=20):
    """OCR an arbitrary screen rectangle, clamped to the virtual screen.

    ocr_window_words() passes GetWindowRect() straight to CopyFromScreen(), but the
    Map Items MDI child starts at x = -6 on the real PC and CopyFromScreen() silently
    yields NO words for a negative source X (no exception, just []). Whole-form OCR
    must therefore go through this clamped helper.
    """
    import base64, subprocess, os, tempfile
    global _LAST_OCR_ERR, _OCR_SEQ
    _LAST_OCR_ERR = ""
    _OCR_SEQ += 1
    sw = win32api.GetSystemMetrics(0)
    sh = win32api.GetSystemMetrics(1)
    l2, t2 = max(0, int(l)), max(0, int(t))
    r2, b2 = min(sw, int(r)), min(sh, int(b))
    w, h = max(10, r2 - l2), max(10, b2 - t2)
    tag = f"{os.getpid()}_{_OCR_SEQ}"
    tmp_png = os.path.join(tempfile.gettempdir(), f"samarth_ocr_{tag}.png")
    out_json = os.path.join(tempfile.gettempdir(), f"samarth_ocr_{tag}.json")
    ps = f"""
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$tmp = '{tmp_png.replace("'", "''")}'
$out = '{out_json.replace("'", "''")}'
$stage = 'init'
try {{
  $stage = 'asm'
  Add-Type -AssemblyName System.Drawing,System.Runtime.WindowsRuntime
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  $stage = 'capture'
  $bmp = New-Object System.Drawing.Bitmap({w}, {h})
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen({l2}, {t2}, 0, 0, $bmp.Size)
  $bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }})[0]
  function Await($op, $tp) {{ $m = $asTask.MakeGenericMethod($tp); $tk = $m.Invoke($null, @($op)); $tk.Wait(); $tk.Result }}
  $stage = 'open'
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {{
    $stage = 'decode'
    $dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sbmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $stage = 'ocr'
    $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new("en-US"))
    $res = Await ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
    $words = @()
    if ($res -and $res.Lines) {{
      foreach ($ln in $res.Lines) {{
        foreach ($wd in $ln.Words) {{
          $words += @{{ text=$wd.Text; x=[int]($wd.BoundingRect.X)+{l2}; y=[int]($wd.BoundingRect.Y)+{t2}; w=[int]$wd.BoundingRect.Width; h=[int]$wd.BoundingRect.Height }}
        }}
      }}
    }}
    $stage = 'write'
    $json = (@{{ words=@($words) }} | ConvertTo-Json -Depth 3 -Compress)
    [System.IO.File]::WriteAllText($out, $json, [System.Text.Encoding]::UTF8)
  }} finally {{
    if ($stream) {{ $stream.Dispose() }}
  }}
}} catch {{
  $errJson = (@{{ err="${{stage}}: $($_.Exception.Message)" }} | ConvertTo-Json -Compress)
  [System.IO.File]::WriteAllText($out, $errJson, [System.Text.Encoding]::UTF8)
  exit 1
}} finally {{
  Remove-Item -Path $tmp -Force -ErrorAction SilentlyContinue
}}
"""
    enc = base64.b64encode(ps.encode("utf-16le")).decode("ascii")
    try:
        proc = subprocess.run(["powershell.exe", "-NoProfile", "-EncodedCommand", enc], capture_output=True, text=True, timeout=timeout, creationflags=0x08000000)
        raw_out = ""
        if os.path.isfile(out_json):
            with open(out_json, "r", encoding="utf-8-sig") as fh:
                raw_out = fh.read().strip()
        if not raw_out:
            raw_out = (proc.stdout or "").strip()
        if not raw_out:
            _LAST_OCR_ERR = f"rc={proc.returncode} no_file_no_stdout stderr={(proc.stderr or '').strip()[:250]}"
            return []
        data = json.loads(raw_out)
        if data.get("err"):
            _LAST_OCR_ERR = f"ps_err={data.get('err')}"
            return []
        words = data.get("words") or []
        if not words:
            _LAST_OCR_ERR = f"rc={proc.returncode} zero_words out={raw_out[:120]}"
        return words
    except Exception as exc:
        _LAST_OCR_ERR = f"exc={exc}"
        return []
    finally:
        try:
            if os.path.isfile(out_json):
                os.remove(out_json)
        except Exception:
            pass
        try:
            if os.path.isfile(tmp_png):
                os.remove(tmp_png)
        except Exception:
            pass


def _parse_map_banner(blob):
    """Parse 'Mapped=4, Un-Mapped=1' style banners -> (mapped, unmapped)."""
    mapped_v = None
    unmapped_v = None
    text = str(blob or "")
    # OCR often reads 'Mapped' as 'Mappecl'/'Mappea'; accept small variants.
    for m in re.finditer(r"mapp[a-z]{0,4}\s*[=:]\s*(\d+)", text, re.I):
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
        if "=" in txt and re.search(r"mapp[a-z]{0,4}\s*[=:]", txt, re.I):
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
    if re.search(r"mapp[a-z]{0,4}\s*[=:]", blob, re.I):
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


MAP_PROMPT_TOKENS = ("map", "mapping", "item code", "unmapped", "un-mapped")


def is_map_prompt(popup):
    blob = (" ".join(popup.get("texts") or []) + " " + str(popup.get("title") or "")).lower()
    return any(t in blob for t in MAP_PROMPT_TOKENS)


def _accept_dialog_button(prompt_hwnd, aff):
    """Dismiss a #32770 Map?/confirm dialog with several fallbacks.

    Screen clicks fail when another app has focus, and BM_CLICK alone can be
    ignored by VB6 dialogs. Try real click, BM_CLICK, WM_COMMAND IDYES/IDOK,
    then Enter, and stop as soon as the dialog is gone.
    """
    label = (aff.get("text") or "").replace("&", "").strip().upper()
    btn_hwnd = aff["hwnd"]
    try:
        ctrl_id = win32gui.GetDlgCtrlID(btn_hwnd)
    except Exception:
        ctrl_id = 0
    ok_id = ctrl_id or (6 if label == "YES" else 1)  # IDYES / IDOK

    def gone():
        try:
            return not (user32.IsWindow(prompt_hwnd) and user32.IsWindowVisible(prompt_hwnd))
        except Exception:
            return True

    for _ in range(3):
        if gone():
            return True
        bring_to_front(prompt_hwnd)
        time.sleep(0.12)
        try:
            bl, bt, br, bb = win32gui.GetWindowRect(btn_hwnd)
            _click_at((bl + br) // 2, (bt + bb) // 2)
        except Exception:
            pass
        time.sleep(0.35)
        if gone():
            return True

        post_click(btn_hwnd)
        time.sleep(0.35)
        if gone():
            return True

        try:
            win32api.PostMessage(prompt_hwnd, win32con.WM_COMMAND, ok_id, btn_hwnd)
        except Exception:
            pass
        time.sleep(0.35)
        if gone():
            return True

        # Last fallback: focus the dialog and press Enter (default Yes/OK).
        bring_to_front(prompt_hwnd)
        time.sleep(0.1)
        win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
        time.sleep(0.06)
        win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.4)
        if gone():
            return True
    return gone()


def handle_map_prompt_popups(target_pid):
    """Click Yes/OK on the 'Map ? -> Proceed to Mapping of Item Codes ?' prompt.

    Broad wording detection (title/text containing map/mapping/item code/unmapped);
    never clicks No/Cancel/Abort — a prompt without an affirmative button is left
    alone and reported in `notes`.
    """
    handled = 0
    notes = []
    for _ in range(4):
        prompt = None
        for p in get_popups(target_pid):
            if is_map_prompt(p):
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
            if _accept_dialog_button(prompt["hwnd"], aff):
                handled += 1
            else:
                notes.append({
                    "title": prompt.get("title"),
                    "texts": prompt.get("texts"),
                    "buttons": [b["text"] for b in (prompt.get("buttons") or [])],
                    "note": "could not dismiss map prompt",
                })
            time.sleep(0.3)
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
            if not any(t in blob for t in MAP_PROMPT_TOKENS):
                continue
            aff = next((b for b in btns if b["text"].replace("&", "").strip().upper() in ("YES", "OK")), None)
            if aff:
                if _accept_dialog_button(w, aff):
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
        # Group header words into columns. Wrapped words inside one column are <=8px
        # apart (e.g. "Supp"+"Item"+="Description"), while neighbouring columns have
        # a larger gap. This keeps "Our Code" and "Our Item Description" separate.
        cells = []
        for w in sorted(header_words, key=lambda x: x["x"]):
            wl, wr = w["x"], w["x"] + w["w"]
            if cells and wl <= cells[-1]["right"] + 8:
                cells[-1]["right"] = max(cells[-1]["right"], wr)
                cells[-1]["text"] += " " + w["text"]
            else:
                cells.append({"left": wl, "right": wr, "text": w["text"]})
        cells.sort(key=lambda c: c["left"])

        def cell_span(*needles):
            for i, c in enumerate(cells):
                norm = re.sub(r"[^a-z0-9]+", "", c["text"].lower())
                if any(n in norm for n in needles):
                    right = cells[i + 1]["left"] - 2 if i + 1 < len(cells) else dr
                    return (max(dl, c["left"] - 3), max(c["left"] + 30, right))
            return None

        cols = {
            "supp_code": cell_span("suppcode"),
            "supp_desc": cell_span("suppitemdesc", "suppdesc"),
            "supp_pack": cell_span("supppacking", "supppack"),
            "our_code": cell_span("ourcode"),
            "our_desc": cell_span("ouritemdesc", "ourdesc"),
            "our_pack": cell_span("ourpacking", "ourpack"),
        }
        # Fallback bands measured on the real 1024x768 DataGrid (dl=7, dr=1016).
        fallback = {
            "supp_code": (dl + 48, dl + 92),
            "supp_desc": (dl + 88, dl + 215),
            "supp_pack": (dl + 213, dl + 255),
            "our_code": (dl + 250, dl + 294),
            "our_desc": (dl + 291, dl + 416),
            "our_pack": (dl + 414, dl + 476),
        }
        header_found = bool(cols["supp_desc"] and cols["our_desc"] and cols["our_code"])
        for k, v in fallback.items():
            if not cols.get(k):
                cols[k] = v
        # "Our Packing" header is often not OCR'd; keep its band out of Our Description.
        if cols.get("our_desc") and cols.get("our_pack") and cols["our_desc"][1] >= cols["our_pack"][0]:
            cols["our_desc"] = (cols["our_desc"][0], max(cols["our_desc"][0] + 30, cols["our_pack"][0] - 2))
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
            supp_code = span_text(r, cols["supp_code"])
            supp_pack = span_text(r, cols.get("supp_pack"))
            if not supp:
                continue  # skip banner/summary lines above the grid body
            our_code = span_text(r, cols["our_code"])
            our_desc = span_text(r, cols["our_desc"])
            our_pack = span_text(r, cols["our_pack"])
            code_blank = bool(re.fullmatch(r"[0Oo]*", our_code.strip() or ""))
            # Unmapped row = Our Code is 0/blank, Our Description empty, Our Packing empty.
            unmapped = bool(supp) and code_blank and not our_desc.strip() and not our_pack.strip()
            out_rows.append({
                "y": r["y"],
                "click_y": r["y"] + 7,
                "supp_code": supp_code,
                "supp_desc": supp,
                "supp_pack": supp_pack,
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
        # Manual Map can also open as an MDI child form inside the main window.
        mdi = find_mdi(target_pid)
        if mdi:
            for c in enum_children(mdi):
                if c["hwnd"] == map_win or c["cls"] not in ("ThunderRT6FormDC", "ThunderRT6Form"):
                    continue
                t = (c["text"] or "").lower()
                if any(n in t for n in ("map item", "map ite", "select item", "item help")):
                    return c["hwnd"]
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
    time.sleep(0.12)
    win32api.mouse_event(win32con.MOUSEEVENTF_MOVE, 0, 0, 0, 0)
    time.sleep(0.06)
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    time.sleep(0.08)
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    time.sleep(0.15)


def _real_click(hwnd):
    """Real mouse click at the centre of a control (VB6 ignores BM_CLICK on some buttons)."""
    try:
        frame = win32gui.GetAncestor(hwnd, 2)
        if frame:
            bring_to_front(frame)
            time.sleep(0.12)
        l, t, r, b = win32gui.GetWindowRect(hwnd)
        _click_at((l + r) // 2, (t + b) // 2)
        return True
    except Exception:
        return False


def _find_bill_picker(target_pid):
    picker = find_window_matching(target_pid, PICKER_TITLE)
    if picker:
        return picker
    for mf in find_modal_forms(target_pid):
        if "imported purchase" in str(mf.get("title") or "").lower():
            return mf["hwnd"]
    return 0


def _picker_rows(target_pid, picker):
    """OCR the bill picker grid into grouped rows [{y, text}] plus the grid rect."""
    pk = enum_children(picker)
    grid = next((k for k in pk if k["cls"] == "DataGridWndClass"), None)
    if not grid:
        return [], 0, pk
    gl, gt, gr, gb = win32gui.GetWindowRect(grid["hwnd"])
    words = ocr_window_words(grid["hwnd"])
    header_blob = " ".join(w["text"].lower() for w in words if w["y"] < gt + 24)
    if not words or not any(m in header_blob for m in ("bill", "serial", "supplier", "amount")):
        return [], grid["hwnd"], pk
    rows = []
    for w in sorted([x for x in words if x["y"] >= gt + 24], key=lambda x: (x["y"], x["x"])):
        placed = False
        r = None
        for r in rows:
            if abs(w["y"] - r["y"]) <= 7:
                r["words"].append(w)
                placed = True
                break
        if not placed:
            rows.append({"y": w["y"], "words": [w]})
    out = []
    for r in rows:
        txt = " ".join(w["text"] for w in sorted(r["words"], key=lambda x: x["x"]))
        if txt.strip():
            out.append({"y": r["y"], "text": txt})
    return out, grid["hwnd"], pk


def _norm_bill(s):
    return re.sub(r"[^A-Z0-9]", "", str(s or "").upper())


def _quit_map_items(target_pid, map_win):
    """Close the current Map Items screen (Quit) and answer any save/confirm prompt with No/OK."""
    kids = enum_children(map_win)
    quit_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and "quit" in k["text"].replace("&", "").lower()), None)
    if not quit_btn or not quit_btn["enabled"]:
        return False
    raise_mdi_child(map_win)
    bring_to_front(map_win)
    time.sleep(0.15)
    _real_click(quit_btn["hwnd"])
    time.sleep(0.8)
    for _ in range(3):
        pops = get_popups(target_pid)
        if not pops:
            # VB6 MsgBox may be a ThunderRT6 form with Yes/No buttons.
            modal = next((mf for mf in find_modal_forms(target_pid) if mf.get("cls") != "#32770" and "map items" not in str(mf.get("title") or "").lower()), None)
            if modal:
                mk = enum_children(modal["hwnd"])
                blob = " ".join(k["text"] for k in mk if k["text"]).lower()
                btns = [k for k in mk if k["cls"] in ("ThunderRT6CommandButton", "Button")]
                pick = next((b for b in btns if b["text"].replace("&", "").strip().upper() == ("NO" if "save" in blob else "YES")), None)
                if not pick:
                    pick = next((b for b in btns if b["text"].replace("&", "").strip().upper() in ("OK", "NO", "YES")), None)
                if pick:
                    _real_click(pick["hwnd"])
                    time.sleep(0.6)
                    continue
            break
        for p in pops:
            blob = (" ".join(p.get("texts") or []) + " " + str(p.get("title") or "")).lower()
            want = ("NO", "CANCEL") if "save" in blob else ("YES", "OK")
            btn = next((b for b in p.get("buttons") or [] if b["text"].replace("&", "").strip().upper() in want), None)
            if btn:
                _real_click(btn["hwnd"])
                time.sleep(0.5)
        time.sleep(0.2)
    return not bool(_find_map_items(target_pid))


def _read_map_bill_box(map_win):
    """Read Bill Number / Supplier textboxes directly via Win32 (instant, no OCR needed)."""
    try:
        kids = enum_children(map_win)
    except Exception:
        return {"bill_no": "", "supplier": ""}
    # Top band textboxes on Map Items: y<=135. Bill Number is wider box at x ~ 180..380, y ~ 85..115.
    top_boxes = [
        k for k in kids
        if k["cls"] == "ThunderRT6TextBox" and str(k.get("text") or "").strip()
        and 75 <= int(k.get("top", 999)) <= 135
    ]
    bill_box = next(
        (k for k in top_boxes if 170 <= int(k.get("left", 0)) <= 360 and int(k.get("top", 0)) <= 112),
        None,
    )
    if not bill_box:
        # Fallback: first non-numeric/slash textbox in the top row (not Serial No. digits)
        bill_box = next(
            (k for k in sorted(top_boxes, key=lambda x: (x.get("top", 0), x.get("left", 0)))
             if int(k.get("left", 0)) >= 150 and not re.fullmatch(r"\d+", str(k.get("text") or "").strip())),
            None,
        )
    return {
        "bill_no": str(bill_box.get("text") or "").strip() if bill_box else "",
        "texts": [str(k.get("text") or "").strip() for k in top_boxes],
    }


def load_map_bill(target_pid, map_win, bill_no=""):
    """Load the requested bill in Map Items. Checks native Bill Number textbox first,
    then closes/reopens & clicks &Find only if another bill (or empty) is loaded.
    """
    out = {"find_clicked": False, "grid_rows": 0, "loaded_bill": "", "loaded_row": "", "error": "", "popups": []}
    bill_no = str(bill_no or "").strip()
    want_norm = _norm_bill(bill_no)

    # Fast path: wait briefly for native Win32 Bill Number textbox to populate after Map ? -> Yes.
    if bill_no:
        for _ in range(12):
            bx = _read_map_bill_box(map_win)
            if any(want_norm in _norm_bill(t) for t in bx.get("texts", [])):
                out["loaded_bill"] = bill_no
                out["already_loaded"] = True
                out["map_win"] = int(map_win)
                return out
            if bx.get("bill_no"):
                break  # a different bill is loaded cleanly
            time.sleep(0.25)

    # Check banner OCR once as secondary confirmation
    st0 = read_map_status(target_pid, map_win)
    raw0 = str(st0.get("raw") or "")
    if bill_no and want_norm in _norm_bill(raw0):
        out["loaded_bill"] = bill_no
        out["already_loaded"] = True
        out["map_win"] = int(map_win)
        return out
    bx_now = _read_map_bill_box(map_win)
    has_other_bill = bool(bx_now.get("bill_no") or raw0)
    if has_other_bill and bill_no and want_norm not in _norm_bill(raw0) and want_norm not in _norm_bill(bx_now.get("bill_no", "")):
        if _quit_map_items(target_pid, map_win):
            mdi = find_mdi(target_pid)
            reopened, _err = open_map_items_with_retry(target_pid, mdi)
            if reopened:
                map_win = reopened
                out["map_win"] = int(map_win)
                time.sleep(0.4)
    kids = enum_children(map_win)
    find_btn = next(
        (k for k in kids if k["cls"] == "ThunderRT6CommandButton"
         and k["text"].replace("&", "").strip().lower() == "find"),
        None,
    )
    if not find_btn or not find_btn["enabled"]:
        out["error"] = "&Find button missing/disabled on Map Items"
        return out
    picker = 0
    for try_find in range(2):
        dismiss_error_popups(target_pid)
        mdi0 = find_mdi(target_pid)
        if mdi0:
            bring_to_front(mdi0)
        raise_mdi_child(map_win)
        time.sleep(0.2)
        if try_find == 0:
            _real_click(find_btn["hwnd"])
        else:
            post_click(find_btn["hwnd"])
            time.sleep(0.2)
            _real_click(find_btn["hwnd"])
        out["find_clicked"] = True
        deadline = time.time() + 3.5
        while time.time() < deadline:
            time.sleep(0.15)
            picker = _find_bill_picker(target_pid)
            if picker:
                break
        if picker:
            break
    if not picker:
        bx2 = _read_map_bill_box(map_win)
        st = read_map_status(target_pid, map_win)
        if bill_no and (want_norm in _norm_bill(bx2.get("bill_no", "")) or want_norm in _norm_bill(st.get("raw", ""))):
            out["loaded_bill"] = bill_no
            return out
        out["error"] = "bill picker modal did not open after &Find"
        return out

    bring_to_front(picker)
    time.sleep(0.3)
    pk = enum_children(picker)
    pfind = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
    opt_all = next((k for k in pk if k["cls"] == "ThunderRT6OptionButton" and k["text"].strip().upper() == "ALL"), None)
    quit_btn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and "quit" in k["text"].lower()), None)
    bill_box = next((k for k in pk if k["cls"] == "ThunderRT6TextBox" and abs(k["top"] - 273) <= 8 and 175 <= k["left"] <= 205), None)
    if not bill_box:
        boxes = sorted([k for k in pk if k["cls"] == "ThunderRT6TextBox" and 170 <= k["left"] <= 330], key=lambda k: k["left"])
        bill_box = boxes[0] if boxes else None

    def picker_find():
        pk2 = enum_children(picker)
        pf = next((k for k in pk2 if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
        if pf and pf["enabled"]:
            _real_click(pf["hwnd"])
            time.sleep(1.8)
        return _picker_rows(target_pid, picker)

    def set_filter(value):
        if not bill_box:
            return False
        bl, bt, br, bb = win32gui.GetWindowRect(bill_box["hwnd"])
        _click_at((bl + br) // 2, (bt + bb) // 2)
        safe_set_text(bill_box["hwnd"], value)
        time.sleep(0.2)
        got = (safe_get_text(bill_box["hwnd"]) or "").strip()
        if got != value:
            for ch in value:
                win32api.PostMessage(bill_box["hwnd"], win32con.WM_CHAR, ord(ch), 0)
                time.sleep(0.03)
            time.sleep(0.2)
        return (safe_get_text(bill_box["hwnd"]) or "").strip() == value

    filtered = False
    if bill_no and bill_box:
        filtered = set_filter(bill_no)
    if not filtered and opt_all and opt_all["enabled"]:
        _real_click(opt_all["hwnd"])
        time.sleep(0.5)
    rows, grid_hwnd, pk = picker_find()

    def find_target(rs):
        want = _norm_bill(bill_no)
        want_digits = re.sub(r"\D", "", bill_no)
        for r in rs:
            rn = _norm_bill(r["text"])
            if bill_no and (want in rn or (len(want_digits) >= 4 and want_digits in re.sub(r"\D", "", r["text"]))):
                return r
        return None

    target = find_target(rows) if bill_no else (rows[0] if rows else None)
    if bill_no and not target and filtered:
        # Filter returned no match (bill number may be stored without prefix/slash): retry with ALL.
        set_filter("")
        if opt_all and opt_all["enabled"]:
            _real_click(opt_all["hwnd"])
            time.sleep(0.5)
        rows, grid_hwnd, pk = picker_find()
        target = find_target(rows)
    out["grid_rows"] = len(rows)
    if not rows or (bill_no and not target):
        if quit_btn:
            _real_click(quit_btn["hwnd"])
            time.sleep(0.4)
        out["error"] = (f"bill {bill_no} not found in picker grid" if bill_no else "picker grid has no rows")
        return out

    out["loaded_row"] = target["text"]
    out["loaded_bill"] = bill_no or target["text"]
    if not grid_hwnd:
        if quit_btn:
            _real_click(quit_btn["hwnd"])
            time.sleep(0.4)
        out["error"] = "picker DataGrid not found"
        return out
    gl, gt, gr, gb = win32gui.GetWindowRect(grid_hwnd)
    _click_at(gl + 45, target["y"] + 7)
    time.sleep(0.35)
    pk = enum_children(picker)
    select_btn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower().rstrip() == "select"), None)
    if not select_btn or not select_btn["enabled"]:
        _click_at(gl + 160, target["y"] + 7)
        time.sleep(0.35)
        pk = enum_children(picker)
        select_btn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower().rstrip() == "select"), None)
    if not select_btn or not select_btn["enabled"]:
        if quit_btn:
            _real_click(quit_btn["hwnd"])
            time.sleep(0.4)
        out["error"] = "Select button did not enable after clicking a picker row"
        out["popups"] = get_popups(target_pid)
        return out
    _real_click(select_btn["hwnd"])
    deadline = time.time() + 5.0
    while time.time() < deadline:
        time.sleep(0.3)
        if not _find_bill_picker(target_pid):
            break
    if _find_bill_picker(target_pid):
        if quit_btn:
            _real_click(quit_btn["hwnd"])
        out["error"] = "picker modal did not close after Select"
        out["popups"] = get_popups(target_pid)
        return out

    time.sleep(0.7)
    mk = enum_children(map_win)
    enabled_map_btns = [
        k["text"] for k in mk
        if k["cls"] == "ThunderRT6CommandButton" and k["enabled"]
        and any(t in k["text"].replace("&", "").lower() for t in ("auto map", "manual map"))
    ]
    if not enabled_map_btns:
        out["error"] = "Map Items grid did not populate (AUTO/Manual Map still disabled)"
    return out


def _pack_num_tokens(val):
    return sorted(set(re.findall(r"\d+(?:\.\d+)?", str(val or ""))))


def _manual_map_scan(dlg_map, supp_desc, supp_pack="", target_code="", target_desc="", debug_rows=None, debug_raw=None):
    """OCR an open Manual Map dialog and return (best_y, ml) using strict ranking."""
    if not _dialog_still_open(0, dlg_map):
        return None, 0
    try:
        ml, mt, mr, mb = win32gui.GetWindowRect(dlg_map)
    except Exception:
        return None, 0
    cwords = ocr_window_words(dlg_map)
    if debug_raw is not None:
        debug_raw[:] = [(w.get("x"), w.get("y"), w.get("text")) for w in cwords[:25]]
    crows = []
    for w in sorted([x for x in cwords if x["y"] >= mt + 75], key=lambda x: (x["y"], x["x"])):
        placed = False
        for cr in crows:
            if abs(w["y"] - cr["y"]) <= 7:
                cr["words"].append(w)
                placed = True
                break
        if not placed:
            crows.append({"y": w["y"], "words": [w]})

    # Derive header column splits if the header row is visible ("Item Description", "Packing", "M.R.P.")
    code_end = ml + 102
    desc_start, desc_end = ml + 85, ml + 245
    pack_start, pack_end = ml + 245, ml + 325
    hdr = next((cr for cr in crows[:3] if "description" in " ".join(w["text"].lower() for w in cr["words"])), None)
    if hdr:
        hw = sorted(hdr["words"], key=lambda x: x["x"])
        item_w = next((w for w in hw if "item" in w["text"].lower() or "desc" in w["text"].lower()), None)
        pack_w = next((w for w in hw if "pack" in w["text"].lower()), None)
        mrp_w = next((w for w in hw if "m.r.p" in w["text"].lower() or "mrp" in w["text"].lower() or "comp" in w["text"].lower()), None)
        if item_w:
            code_end = max(ml + 85, item_w["x"] + 2)
            desc_start = max(ml + 75, item_w["x"] - 4)
        if pack_w:
            desc_end = max(desc_start + 80, pack_w["x"] - 2)
            pack_start = pack_w["x"] - 3
        if mrp_w:
            pack_end = max(pack_start + 35, mrp_w["x"] - 2)

    tcode = str(target_code or "").strip().lstrip("0")
    s_pack_nums = _pack_num_tokens(supp_pack)
    best_score, best_y = -1, None
    from difflib import SequenceMatcher
    for cr in crows:
        if cr is hdr:
            continue
        ws = sorted(cr["words"], key=lambda x: x["x"])
        code_toks = [w["text"] for w in ws if ml + 20 <= w["x"] <= code_end and re.search(r"\d", w["text"])]
        desc_toks = [w["text"] for w in ws if desc_start <= w["x"] <= desc_end and not w["text"].isdigit()]
        pack_toks = [w["text"] for w in ws if pack_start <= w["x"] <= pack_end]
        cand_code = re.sub(r"[^0-9]", "", "".join(code_toks)).lstrip("0")
        cand_desc = " ".join(desc_toks).strip()
        cand_pack = " ".join(pack_toks).strip()
        if debug_rows is not None and len(debug_rows) < 10:
            debug_rows.append({"y": cr["y"], "code": cand_code, "desc": cand_desc, "pack": cand_pack})

        use_pack = supp_pack if cand_pack else ""
        desc_matches = bool(cand_desc) and (
            item_matches_strictly(supp_desc, use_pack, cand_desc, cand_pack)
            or (bool(target_desc) and item_matches_strictly(target_desc, use_pack, cand_desc, cand_pack))
        )
        code_hit = bool(
            tcode and cand_code and (
                cand_code == tcode
                or (len(tcode) >= 3 and cand_code.startswith(tcode))
                or (len(cand_code) >= 3 and tcode.startswith(cand_code))
            )
        )
        # Allow 1-char 8pt OCR lookalike (e.g. KETOROL OT vs KETOROL DT) ONLY when target_code matches/prefixes cleanly.
        ocr_close = bool(
            code_hit and cand_desc
            and SequenceMatcher(None, re.sub(r"[^A-Z0-9]", "", supp_desc.upper()), re.sub(r"[^A-Z0-9]", "", cand_desc.upper())).ratio() >= 0.85
        )
        # Never pick a readable candidate whose brand/modifier/strength conflicts (e.g. KETOROL SP vs KETOROL DT).
        readable_letters = len(re.sub(r"[^A-Za-z]", "", cand_desc)) >= 4
        if readable_letters and not desc_matches and not ocr_close:
            continue

        score = 0
        if code_hit:
            if cand_code == tcode:
                score += 120
            elif cand_code.startswith(tcode):
                score += 95
            else:
                score += 80
        if desc_matches:
            score += 80
        elif ocr_close:
            score += 65
        if score <= 0:
            continue
        if s_pack_nums and cand_pack:
            c_pack_nums = _pack_num_tokens(cand_pack)
            if c_pack_nums:
                score += 25 if c_pack_nums == s_pack_nums else -25
        if score > best_score:
            best_score = score
            best_y = cr["y"] + 6
    return best_y, ml


def _row_needs_remap(row, plan_item):
    """Return True if an already-mapped Map Items row clearly picked the wrong medicine."""
    if not row or row.get("unmapped") or not plan_item:
        return False
    our_desc = str(row.get("our_desc") or "").strip()
    if not our_desc:
        return False
    s_desc = str(plan_item.get("description") or "").strip()
    s_pack = str(plan_item.get("packing") or "").strip()
    o_pack = str(row.get("our_pack") or "").strip()
    t_code = str(plan_item.get("samarth_code") or plan_item.get("cached_samarth_code") or "").strip().lstrip("0")
    o_code = re.sub(r"[^0-9]", "", str(row.get("our_code") or "")).lstrip("0")
    if t_code and o_code and t_code == o_code:
        return False
    use_pack = s_pack if o_pack else ""
    if item_matches_strictly(s_desc, use_pack, our_desc, o_pack):
        return False
    a = _parse_med_strict(s_desc, use_pack)
    b = _parse_med_strict(our_desc, o_pack)
    if not a["words"] or not b["words"]:
        return False
    # Conflicting modifiers (KETOROL DT vs SP), conflicting strengths, or clearly different brand.
    if a["mods"] != b["mods"] or a["strengths"] != b["strengths"]:
        return True
    from difflib import SequenceMatcher
    return SequenceMatcher(None, a["words_ordered"][0], b["words_ordered"][0]).ratio() < 0.72


def auto_manual_map_unmapped_rows(target_pid, map_win, plan=None, debug=None):
    """Find ONLY unmapped rows (Our Code = 0) in Map Items and link strict matches via Enter."""
    st_now = read_map_status(target_pid, map_win)
    if st_now.get("unmapped") == 0 and (st_now.get("mapped") or 0) > 0:
        if debug is not None:
            debug["skipped"] = "already_fully_mapped"
        return 0
    layout = _map_grid_layout(map_win)
    if debug is not None:
        debug["layout_err"] = layout.get("err", "")
    if layout.get("err"):
        return 0
    plan_items = list((plan or {}).get("items") or [])
    todo_rows = []
    for r in (layout.get("rows") or []):
        # Never re-map rows that are already mapped (Our Code != 0).
        if not r.get("unmapped"):
            continue
        best, best_score = None, 0
        for it in plan_items:
            sc = _unmapped_row_match_score(it, r)
            if sc > best_score:
                best_score, best = sc, it
        r["search_desc"] = r.get("supp_desc", "")
        r["search_pack"] = r.get("supp_pack", "")
        r["target_code"] = ""
        r["target_desc"] = ""
        if best is not None and best_score >= 55:
            # Use the correct plan name, not OCR text with typos (AMOXYCL4V).
            r["search_desc"] = str(best.get("description") or r["search_desc"])
            r["search_pack"] = str(best.get("packing") or r["search_pack"])
            r["target_code"] = str(best.get("samarth_code") or best.get("cached_samarth_code") or "")
            r["target_desc"] = str(best.get("samarth_desc") or best.get("cached_samarth_desc") or "")
        todo_rows.append(r)

    if debug is not None:
        debug["unmapped_rows"] = [(r.get("supp_desc"), r.get("click_y")) for r in todo_rows]
    if not todo_rows:
        return 0

    def _close_dlg_hwnd(dlg_hwnd):
        if not dlg_hwnd or dlg_hwnd == map_win:
            return
        if not _dialog_still_open(target_pid, dlg_hwnd):
            return
        try:
            bring_to_front(dlg_hwnd)
            time.sleep(0.08)
            win32api.keybd_event(win32con.VK_ESCAPE, 0, 0, 0)
            time.sleep(0.05)
            win32api.keybd_event(win32con.VK_ESCAPE, 0, win32con.KEYEVENTF_KEYUP, 0)
            time.sleep(0.35)
            if _dialog_still_open(target_pid, dlg_hwnd):
                win32api.PostMessage(dlg_hwnd, win32con.WM_SYSCOMMAND, win32con.SC_CLOSE, 0)
                time.sleep(0.3)
            if _dialog_still_open(target_pid, dlg_hwnd):
                win32api.PostMessage(dlg_hwnd, win32con.WM_CLOSE, 0, 0)
                time.sleep(0.35)
            if _dialog_still_open(target_pid, dlg_hwnd):
                dl0, dt0, dr0, db0 = win32gui.GetWindowRect(dlg_hwnd)
                _click_at(dr0 - 16, dt0 + 14)
                time.sleep(0.3)
        except Exception:
            pass

    dl = layout["dl"]
    mapped_count = 0
    attempts = []
    if debug is not None:
        debug["attempts"] = attempts
    for ur in todo_rows[:15]:
      for attempt_no in range(2):
        # Clear any leftover info dialog or previous Map Item code dialog before pressing Enter on the row.
        dismiss_error_popups(target_pid)
        close_modal_form(target_pid, "Item Master - Help Selection")
        _close_dlg_hwnd(find_window_matching(target_pid, "Map Item code"))
        mdi0 = find_mdi(target_pid)
        if mdi0:
            bring_to_front(mdi0)
        raise_mdi_child(map_win)
        time.sleep(0.15)
        _click_at(dl + 120, ur["click_y"])
        time.sleep(0.15)
        before_wins = set(enum_all_top_windows(target_pid))
        # Press keyboard Enter on the selected row instead of clicking Manual Map.
        win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
        time.sleep(0.05)
        win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
        dlg_map = find_manual_map_dialog(target_pid, map_win, before_wins, timeout=3.0)
        if not dlg_map:
            # First click may only have activated Map Items MDI child; click row + Enter once more.
            raise_mdi_child(map_win)
            _click_at(dl + 120, ur["click_y"])
            time.sleep(0.15)
            before_wins = set(enum_all_top_windows(target_pid))
            win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
            time.sleep(0.05)
            win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
            dlg_map = find_manual_map_dialog(target_pid, map_win, before_wins, timeout=3.0)
        att = {"row": ur.get("supp_desc"), "search_desc": ur.get("search_desc"), "target_code": ur.get("target_code"), "try": attempt_no + 1, "dialog": bool(dlg_map)}
        attempts.append(att)
        if not dlg_map:
            att["new_windows"] = [f"{win32gui.GetClassName(w)}:{safe_get_text(w)}" for w in enum_all_top_windows(target_pid) if w not in before_wins][:8]
            mdi0 = find_mdi(target_pid)
            att["mdi_forms"] = [f"{k['cls']}:{k['text']}" for k in enum_children(mdi0) if "Form" in k["cls"] or "ListView" in k["cls"]] if mdi0 else []
            att["popups"] = get_popups(target_pid)
            break
        att["title"] = safe_get_text(dlg_map)
        att["classes"] = sorted(set(k["cls"] for k in enum_children(dlg_map)))
        time.sleep(0.35)

        s_desc, s_pack = ur["search_desc"], ur["search_pack"]
        t_code, t_desc = ur.get("target_code", ""), ur.get("target_desc", "")
        ocr_rows = []
        raw_words = []
        best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc, debug_rows=ocr_rows, debug_raw=raw_words)
        if not ocr_rows and best_y is None and _dialog_still_open(target_pid, dlg_map):
            time.sleep(0.6)
            best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc, debug_rows=ocr_rows, debug_raw=raw_words)
        if not ocr_rows and _dialog_still_open(target_pid, dlg_map):
            try:
                att["dlg_rect"] = list(win32gui.GetWindowRect(dlg_map))
                att["raw_words"] = raw_words
                att["ocr_err"] = _LAST_OCR_ERR
                att["dlg_children"] = [{"cls": k["cls"], "text": k["text"], "vis": bool(user32.IsWindowVisible(k["hwnd"]))} for k in enum_children(dlg_map)]
            except Exception:
                pass
        att["ocr_rows"] = ocr_rows
        if best_y is None:
            # Type the correct plan name, press Enter to search, then use the first result if needed.
            tb = next((k for k in enum_children(dlg_map) if k["cls"] == "ThunderRT6TextBox"), None)
            if tb:
                # Toggle F9 (CONTAINING) on Help Selection if present so % wildcards match.
                f9_cb = next(
                    (k for k in enum_children(dlg_map)
                     if k["cls"] == "ThunderRT6CheckBox" and "containing" in (k["text"] or "").lower()),
                    None,
                )
                if f9_cb and win32api.SendMessage(f9_cb["hwnd"], 0x00F0, 0, 0) == 0:
                    bring_to_front(dlg_map)
                    win32api.keybd_event(win32con.VK_F9, 0, 0, 0)
                    time.sleep(0.05)
                    win32api.keybd_event(win32con.VK_F9, 0, win32con.KEYEVENTF_KEYUP, 0)
                    time.sleep(0.1)
                for q in _map_dialog_queries(s_desc)[:4]:
                    if not _dialog_still_open(target_pid, dlg_map) or not user32.IsWindow(tb["hwnd"]):
                        break
                    bring_to_front(dlg_map)
                    l, t, r, b = win32gui.GetWindowRect(tb["hwnd"])
                    _click_at((l + r) // 2, (t + b) // 2)
                    safe_set_text(tb["hwnd"], q)
                    time.sleep(0.1)
                    win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                    win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                    time.sleep(0.65)
                    if not _dialog_still_open(target_pid, dlg_map):
                        break
                    best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc)
                    if best_y is not None:
                        break
                    lv0 = next((k for k in enum_children(dlg_map) if k["cls"] == "ListView20WndClass"), None)
                    if lv0 and user32.IsWindow(lv0["hwnd"]):
                        cnt0 = win32api.SendMessage(lv0["hwnd"], LVM_GETITEMCOUNT, 0, 0)
                        for idx in range(min(cnt0, 10)):
                            c0 = lv_item_text(lv0["hwnd"], idx, 0)
                            c1 = lv_item_text(lv0["hwnd"], idx, 1)
                            c2 = lv_item_text(lv0["hwnd"], idx, 2)
                            if item_matches_strictly(s_desc, s_pack if c2 else "", c1 or c0, c2):
                                ll, lt, lr, lb = win32gui.GetWindowRect(lv0["hwnd"])
                                _click_at(ll + 120, lt + 26 + idx * 18)
                                time.sleep(0.12)
                                win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                                win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                                time.sleep(0.45)
                                break
                        if not _dialog_still_open(target_pid, dlg_map):
                            break
            else:
                # Plain Map Item code DataGrid with no search box: scroll PageDown up to 3 pages if needed.
                for _pg in range(3):
                    if not _dialog_still_open(target_pid, dlg_map):
                        break
                    bring_to_front(dlg_map)
                    win32api.keybd_event(win32con.VK_NEXT, 0, 0, 0)
                    time.sleep(0.05)
                    win32api.keybd_event(win32con.VK_NEXT, 0, win32con.KEYEVENTF_KEYUP, 0)
                    time.sleep(0.3)
                    best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc)
                    if best_y is not None:
                        break

        att["best_y"] = best_y
        att["dialog_open_end"] = _dialog_still_open(target_pid, dlg_map)
        if best_y is not None or not _dialog_still_open(target_pid, dlg_map):
            if best_y is not None:
                bring_to_front(dlg_map)
                _click_at(ml + 160, best_y)
                time.sleep(0.12)
                _click_at(ml + 160, best_y)
                time.sleep(0.12)
                # Existing/new master row: Enter selects and applies it.
                win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                time.sleep(0.45)
                # Accept any Yes/OK confirmation dialog triggered after selecting the item.
                cpops = []
                for _ in range(3):
                    pops_now = get_popups(target_pid)
                    if not pops_now:
                        break
                    for pp in pops_now:
                        cpops.append({"title": pp.get("title"), "texts": pp.get("texts")})
                        aff_b = next((b for b in (pp.get("buttons") or []) if b["text"].replace("&", "").strip().upper() in ("YES", "OK")), None)
                        if aff_b:
                            _accept_dialog_button(pp["hwnd"], aff_b)
                    time.sleep(0.3)
                if cpops:
                    att["confirm_popups"] = cpops
                if _dialog_still_open(target_pid, dlg_map):
                    _click_at(ml + 160, best_y)
                    time.sleep(0.1)
                    win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                    win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                    time.sleep(0.4)
                if _dialog_still_open(target_pid, dlg_map):
                    lv = next((k for k in enum_children(dlg_map) if k["cls"] == "ListView20WndClass"), None)
                    _confirm_manual_map_selection(target_pid, dlg_map, lv=lv)
                for pp in get_popups(target_pid):
                    aff_b = next((b for b in (pp.get("buttons") or []) if b["text"].replace("&", "").strip().upper() in ("YES", "OK")), None)
                    if aff_b:
                        _accept_dialog_button(pp["hwnd"], aff_b)
            att["dialog_open_after"] = _dialog_still_open(target_pid, dlg_map)
            if not _dialog_still_open(target_pid, dlg_map):
                # Post-choice verification: check the row in Map Items; if Samarth picked wrong, retry once.
                ver = _map_grid_layout(map_win, retries=1)
                row_now = next((r2 for r2 in (ver.get("rows") or []) if abs(r2["click_y"] - ur["click_y"]) <= 8), None) if not ver.get("err") else None
                chose_wrong = bool(row_now and (row_now.get("unmapped") or _row_needs_remap(row_now, {"description": s_desc, "packing": s_pack, "samarth_code": t_code})))
                att["verified_our_desc"] = row_now.get("our_desc") if row_now else None
                att["chose_wrong"] = chose_wrong
                if not chose_wrong:
                    mapped_count += 1
                    break
                if attempt_no == 0:
                    continue
            else:
                _close_dlg_hwnd(dlg_map)
                if attempt_no == 0:
                    continue
        else:
            _close_dlg_hwnd(dlg_map)
            break
    return mapped_count


def click_auto_map(target_pid, map_win):
    """Click AUTO Map and answer the 'Continue to Map Item Codes automatically ?' prompt + completion OK."""
    mk = enum_children(map_win)
    auto_btn = next((k for k in mk if k["cls"] == "ThunderRT6CommandButton" and "auto" in k["text"].replace("&", "").lower() and "map" in k["text"].replace("&", "").lower()), None)
    if not auto_btn or not auto_btn["enabled"]:
        return False
    raise_mdi_child(map_win)
    bring_to_front(map_win)
    time.sleep(0.15)
    _real_click(auto_btn["hwnd"])
    saw_prompt = False
    quiet_ticks = 0
    deadline = time.time() + 8.0
    while time.time() < deadline:
        time.sleep(0.25)
        popups = get_popups(target_pid)
        if popups:
            quiet_ticks = 0
            saw_prompt = True
            if any(_is_fatal_popup(p) for p in popups):
                break
            handle_map_prompt_popups(target_pid)
            dismiss_error_popups(target_pid)
            continue
        quiet_ticks += 1
        # Wait at least 1.5s if we haven't seen a prompt yet; once prompt is handled, 3 quiet ticks (0.75s) is enough.
        if saw_prompt and quiet_ticks >= 3:
            break
        if not saw_prompt and quiet_ticks >= 8:
            break
    return True


def _norm_grid_key(value):
    return re.sub(r"[^A-Z0-9]", "", str(value or "").upper())


def _unmapped_row_match_score(it, row):
    """Score how well a plan item matches one unmapped grid row (OCR-tolerant)."""
    from difflib import SequenceMatcher
    d = str(it.get("description") or "").strip()
    pk = str(it.get("packing") or "").strip()
    ud = str(row.get("supp_desc") or "").strip()
    upk = str(row.get("supp_pack") or "").strip()
    dn, udn = _norm_grid_key(d), _norm_grid_key(ud)
    pkn, upkn = _norm_grid_key(pk), _norm_grid_key(upk)
    sc = _norm_grid_key(it.get("supplier_item_code"))
    rc = _norm_grid_key(row.get("supp_code"))
    score = 0
    # 1) Supplier item code is exact and fastest.
    if sc and rc and (sc == rc or sc.lstrip("0") == rc.lstrip("0")):
        score = 100
    elif ud and item_matches_strictly(ud, "", d, pk):
        score = 90
    elif dn and udn and dn[:6] == udn[:6]:
        score = 75
    elif dn and udn and dn[:5] == udn[:5]:
        score = 60
    elif dn and udn:
        ratio = SequenceMatcher(None, udn[:28], dn[:28]).ratio()
        if ratio >= 0.72:
            score = int(ratio * 60)
    # Packing breaks ties between similar strengths/packs.
    if score > 0 and pkn and upkn and (pkn == upkn or pkn in upkn or upkn in pkn):
        score += 10
    return score


def _plan_item_matches_unmapped(it, unmapped_rows):
    for row in (unmapped_rows or []):
        if isinstance(row, dict) and _unmapped_row_match_score(it, row) >= 55:
            return True
    return False


def ensure_masters_for_unmapped_rows(target_pid, plan, map_win):
    """Create Item/Company Masters for unmapped Map Items rows, then run AUTO Map again to link them."""
    zero = {"ok": True, "action": "ensure-masters", "companies_created": 0, "items_created": 0, "companies": [], "items": [], "warnings": [], "popups": []}
    if not plan:
        return {**zero, "ok": False, "error": "No master plan was supplied for the import."}
    layout = _map_grid_layout(map_win)
    unmapped_rows = []
    if not layout.get("err"):
        rows = layout.get("rows") or []
        unmapped_rows = [r for r in rows if r.get("unmapped") and r.get("supp_desc")]
        if not unmapped_rows:
            # OCR may read the Our Code "0" as a letter; rows with empty Our Desc/Packing are also unmapped.
            unmapped_rows = [
                r for r in rows
                if r.get("supp_desc")
                and not str(r.get("our_desc") or "").strip()
                and not str(r.get("our_pack") or "").strip()
            ]
    st = read_map_status(target_pid, map_win)
    banner_unmapped = st.get("unmapped")
    if not unmapped_rows:
        if not layout.get("err") or banner_unmapped == 0:
            return {**zero, "unmapped_remaining": 0}
        if banner_unmapped is None:
            return {**zero, "ok": False, "error": f"Could not read unmapped rows from Map Items grid: {layout.get('err')}", "unmapped_remaining": None}
        return {**zero, "ok": False, "error": "Map Items shows unmapped rows, but the grid columns could not be read.", "unmapped_remaining": banner_unmapped}

    # Check ONLY plan items that match an unmapped row, and skip items already verified in cache.
    plan_items = list(plan.get("items") or [])
    needed_items = []
    cached_items = []
    unresolved = []
    for row in unmapped_rows:
        best = None
        best_score = 0
        for it in plan_items:
            sc = _unmapped_row_match_score(it, row)
            if sc > best_score:
                best_score = sc
                best = it
        if best is not None and best_score >= 55:
            c_code = str(best.get("cached_samarth_code") or "").strip()
            c_desc = str(best.get("cached_samarth_desc") or "").strip()
            if c_code and c_desc and item_matches_strictly(best.get("description"), "", c_desc, ""):
                best["samarth_code"] = c_code
                best["samarth_desc"] = c_desc
                if all(_norm_grid_key(best.get("description")) != _norm_grid_key(x.get("description")) for x in cached_items):
                    cached_items.append({"description": best.get("description"), "status": "cached", "samarth_code": c_code, "samarth_desc": c_desc})
            elif all(_norm_grid_key(best.get("description")) != _norm_grid_key(x.get("description")) for x in needed_items):
                needed_items.append(best)
        else:
            unresolved.append(f"{row.get('supp_code')} / {row.get('supp_desc')}")
    if (not needed_items and not cached_items) or unresolved:
        return {
            **zero,
            "ok": False,
            "error": "Unmapped row(s) found but no matching plan item: " + ("; ".join(unresolved[:5]) or "; ".join(
                (f"{r.get('supp_code')} / {r.get('supp_desc')}" for r in unmapped_rows[:5])
            )),
            "unmapped_remaining": banner_unmapped if banner_unmapped is not None else len(unmapped_rows),
            "unmapped_rows": [
                {k: r.get(k) for k in ("supp_code", "supp_desc", "supp_pack", "our_code", "our_desc", "our_pack")}
                for r in unmapped_rows[:10]
            ],
        }
    if not needed_items:
        return {**zero, "items": cached_items, "cached_skipped": len(cached_items)}
    needed_cos = {str(it.get("company_name") or "").strip().upper() for it in needed_items}
    sub_plan = {
        **plan,
        "companies": [c for c in (plan.get("companies") or []) if str(c.get("name") or "").strip().upper() in needed_cos],
        "items": needed_items,
    }
    res = handle_ensure_masters(target_pid, sub_plan, commit=True)
    if cached_items:
        res["items"] = cached_items + list(res.get("items") or [])
        res["cached_skipped"] = len(cached_items)
    # Propagate resolved Samarth codes/descriptions onto plan items for downstream manual mapping.
    by_desc = {
        _norm_grid_key(ri.get("description")): ri
        for ri in (res.get("items") or [])
        if ri.get("samarth_code")
    }
    for it in plan_items:
        ri = by_desc.get(_norm_grid_key(it.get("description")))
        if ri:
            it["samarth_code"] = str(ri.get("samarth_code") or "")
            it["samarth_desc"] = str(ri.get("samarth_desc") or "")

    # Re-focus Map Items and run AUTO Map again so newly created items are linked.
    newer = _find_map_items(target_pid)
    if newer:
        map_win = newer
    else:
        reopened, _ = open_map_items_with_retry(target_pid, find_mdi(target_pid))
        if reopened:
            map_win = reopened
    if map_win and res.get("items_created", 0) > 0:
        time.sleep(0.5)
        click_auto_map(target_pid, map_win)
    return res


def handle_check_or_import(target_pid, csv_path, fmt, supplier_code, supplier_name_hint="", commit=False, plan=None):
    import os
    if not csv_path or not os.path.isfile(csv_path):
        raise RuntimeError(f"CSV file not found: {csv_path}")
    dismiss_error_popups(target_pid)
    # A stale "Map ?" prompt from a previous run should go to Map Items (Yes), not be discarded.
    handle_map_prompt_popups(target_pid)
    # Dismiss any leftover non-fatal non-map Yes/No prompt before starting fresh.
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
    # Close any stale Map Items screen cleanly via Quit -> No so the new import opens on the new bill.
    if commit:
        old_map = _find_map_items(target_pid)
        if old_map:
            _quit_map_items(target_pid, old_map)
            time.sleep(0.3)
        if _find_map_items(target_pid):
            close_modal_form(target_pid, "Map Items")
            time.sleep(0.3)
    mdi = find_mdi(target_pid)
    if mdi and user32.IsWindow(mdi):
        bring_to_front(mdi)
    dlg = find_window_matching(target_pid, "Import purchase data")
    if not dlg:
        mdi = find_mdi(target_pid)
        if not mdi or not user32.IsWindow(mdi):
            raise RuntimeError("Samarth main window not found (ensure company is logged in).")
        post_menu(mdi, MENU_IDS["import"])
        for attempt in range(60):
            time.sleep(0.2)
            dlg = find_window_matching(target_pid, "Import purchase data")
            if dlg:
                break
            if attempt == 20:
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
        time.sleep(0.3)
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
    # Wait only until the file is parsed and Import Purchase becomes enabled.
    deadline = time.time() + 4.0
    after = get_import_fields(dlg)
    af = after.get("fields", {})
    import_btn = next((b for b in after["buttons"] if "import purchase" in (b["text"] or "").lower()), None)
    while time.time() < deadline:
        if (import_btn and import_btn["enabled"]
                and str(af.get("bill_number", {}).get("text", "")).strip()):
            break
        time.sleep(0.15)
        after = get_import_fields(dlg)
        af = after.get("fields", {})
        import_btn = next((b for b in after["buttons"] if "import purchase" in (b["text"] or "").lower()), None)
    time.sleep(0.15)

    popups = get_popups(target_pid)
    checked_fields = dict(af)
    checked_bill_no = str(checked_fields.get("bill_number", {}).get("text", "") or (plan or {}).get("bill_no") or "").strip()

    import_clicked = False
    map_screen_opened = False
    map_find_clicked = False
    auto_mapped = False
    masters_result = None
    manual_mapped = 0
    unmapped_remaining = None
    map_status_before = None
    map_status_after = None
    map_error = ""
    manual_debug = {}
    if commit and not popups and import_btn and import_btn["enabled"]:
        post_click(import_btn["hwnd"])
        import_clicked = True
        popups = []
        # Import can take 20s+ on a busy PC; dismiss harmless OK dialogs AND Map ? prompts as they appear.
        for _ in range(240):
            time.sleep(0.25)
            popups = get_popups(target_pid)
            if popups:
                if any(_is_fatal_popup(p) for p in popups):
                    break
                handle_map_prompt_popups(target_pid)
                dismiss_error_popups(target_pid)
                popups = get_popups(target_pid)
                if popups and any(_is_fatal_popup(p) for p in popups):
                    break
            if _find_map_items(target_pid) and not get_popups(target_pid):
                break
        after = get_import_fields(dlg)
        af = after.get("fields", {})
        if not af.get("bill_number", {}).get("text", "").strip():
            # Import dialog closes once Map Items opens; preserve the pre-import checked fields.
            af = checked_fields
        has_error_popup = any(_is_fatal_popup(p) for p in popups)
        # Auto-click Yes/OK on "Map ? -> Proceed to Mapping of Item Codes ?" (handles both #32770 and VB6 MsgBox)
        handle_map_prompt_popups(target_pid)
        map_win = 0
        for _ in range(80):
            map_win = _find_map_items(target_pid)
            if map_win:
                break
            if get_popups(target_pid):
                handle_map_prompt_popups(target_pid)
            time.sleep(0.25)
        handle_map_prompt_popups(target_pid)
        map_win = _find_map_items(target_pid) or map_win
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
            bill_no_now = af.get("bill_number", {}).get("text", "").strip() or checked_bill_no
            map_error = _map_err or ""
            if map_win:
                map_status_before = read_map_status(target_pid, map_win)
                # Ensure the freshly imported bill is loaded (load_map_bill skips Find when already loaded).
                if bill_no_now:
                    load_out = load_map_bill(target_pid, map_win, bill_no_now)
                    if load_out.get("map_win"):
                        map_win = load_out["map_win"]
                    map_find_clicked = bool(load_out.get("find_clicked"))
                    if load_out.get("error"):
                        map_error = load_out["error"]
                    time.sleep(0.25)
                auto_mapped = click_auto_map(target_pid, map_win)
                if auto_mapped and plan:
                    masters_result = ensure_masters_for_unmapped_rows(target_pid, plan, map_win)
                    newer = _find_map_items(target_pid)
                    if newer:
                        map_win = newer
                if map_win:
                    raise_mdi_child(map_win)
                    manual_mapped = auto_manual_map_unmapped_rows(target_pid, map_win, plan, debug=manual_debug) or 0
                    map_status_after = read_map_status(target_pid, map_win)
                    unmapped_remaining = map_status_after.get("unmapped")
                    if unmapped_remaining is None:
                        # Banner unreadable/unparsed: fall back to OCR grid row count.
                        lay = _map_grid_layout(map_win)
                        if not lay.get("err"):
                            unmapped_remaining = sum(1 for r in (lay.get("rows") or []) if r.get("unmapped"))
                popups = get_popups(target_pid)
            else:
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
        "manual_mapped": manual_mapped,
        "unmapped_remaining": unmapped_remaining,
        "map_status_before": map_status_before,
        "map_status_after": map_status_after,
        "map_error": map_error,
        "masters": masters_result,
        "manual_debug": manual_debug,
        "popups": popups,
    }


def handle_map_unmapped(target_pid, bill_no="", plan=None, commit=True):
    """Re-run Find -> AUTO Map -> create missing masters -> AUTO Map again -> manual map for an imported bill."""
    dismiss_error_popups(target_pid)
    handle_map_prompt_popups(target_pid)
    if not ensure_no_modal_open(target_pid):
        return {"ok": False, "error": "Close the open Samarth dialog first.", "popups": get_popups(target_pid)}
    mdi = find_mdi(target_pid)
    if not mdi:
        return {"ok": False, "error": "Samarth main window not found."}
    map_win, open_err = open_map_items_with_retry(target_pid, mdi)
    if not map_win:
        return {"ok": False, "error": open_err or "Could not open Map Items screen.", "popups": get_popups(target_pid)}
    st_before = read_map_status(target_pid, map_win)
    map_find_clicked = False
    map_error = ""
    if str(bill_no or "").strip():
        load_out = load_map_bill(target_pid, map_win, str(bill_no).strip())
        if load_out.get("map_win"):
            map_win = load_out["map_win"]
        map_find_clicked = bool(load_out.get("find_clicked"))
        if load_out.get("error"):
            map_error = load_out["error"]
        time.sleep(0.4)
    auto_mapped = click_auto_map(target_pid, map_win)
    masters_result = None
    if plan:
        masters_result = ensure_masters_for_unmapped_rows(target_pid, plan, map_win)
        newer = _find_map_items(target_pid)
        if newer:
            map_win = newer
    manual_mapped = 0
    manual_debug = {}
    if map_win:
        raise_mdi_child(map_win)
        manual_mapped = auto_manual_map_unmapped_rows(target_pid, map_win, plan, debug=manual_debug) or 0
    st_after = read_map_status(target_pid, map_win)
    unmapped_remaining = st_after.get("unmapped")
    if unmapped_remaining is None:
        lay = _map_grid_layout(map_win)
        if not lay.get("err"):
            unmapped_remaining = sum(1 for r in (lay.get("rows") or []) if r.get("unmapped"))
    return {
        "ok": True,
        "action": "map-unmapped",
        "bill_no": str(bill_no or ""),
        "map_screen_opened": True,
        "map_find_clicked": map_find_clicked,
        "auto_mapped": auto_mapped,
        "manual_mapped": manual_mapped,
        "unmapped_remaining": unmapped_remaining,
        "map_status_before": st_before,
        "map_status_after": st_after,
        "map_error": map_error,
        "masters": masters_result,
        "manual_debug": manual_debug,
        "popups": get_popups(target_pid),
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
    parser.add_argument("action", choices=["inspect", "open", "check-file", "import-file", "create-company", "create-item", "lookup-supplier", "inspect-find", "ensure-masters", "map-unmapped"])
    parser.add_argument("--screen", choices=list(MENU_IDS.keys()), default="import")
    parser.add_argument("--csv", default="")
    parser.add_argument("--bill-no", default="")
    parser.add_argument("--out", default="")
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
        elif args.action == "map-unmapped":
            plan_data = None
            if args.plan_file:
                with open(args.plan_file, "r", encoding="utf-8") as fh:
                    plan_data = json.load(fh)
            result = handle_map_unmapped(pid, args.bill_no, plan=plan_data, commit=True)
        else:
            raise RuntimeError(f"Unsupported action: {args.action}")
        if args.out:
            try:
                with open(args.out, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps(result, default=str))
            except Exception:
                pass
        print(json.dumps(result), flush=True)
    except Exception as exc:
        import traceback
        tb = traceback.format_exc().strip().splitlines()
        short_tb = " | ".join(line.strip() for line in tb[-4:])
        print(json.dumps({"ok": False, "error": f"{exc} [{short_tb}]"}), flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
