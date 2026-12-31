"""Low-level Win32/VB6 window primitives, modal/popup handlers, and Windows OCR."""
import ctypes
from ctypes import wintypes
import json
import os
import re
import subprocess
import sys
import tempfile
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

CB_GETCOUNT = 0x0146

CB_GETLBTEXT = 0x0148

CB_GETLBTEXTLEN = 0x0149

CB_SELECTSTRING = 0x014D

GW_OWNER = 4

WS_DISABLED = 0x08000000

EM_GETLIMITTEXT = 0x00D5

FATAL_POPUP_TOKENS = (
    "type mismatch", "run-time error", "runtime error", "overflow",
    "subscript", "object variable", "error", "not found", "invalid",
    "fail", "cannot", "already", "blank",
)

MAP_PROMPT_TOKENS = ("map", "mapping", "item code", "unmapped", "un-mapped")

LVM_GETITEMTEXTW = 0x1073

LVM_GETITEMTEXTA = 0x102D

LVIF_TEXT = 0x0001

LVM_GETITEMCOUNT = 0x1004

PICKER_TITLE = "Imported purchase data transaction - Help selection"

_LAST_OCR_ERR = ""

_OCR_SEQ = 0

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
    raise RuntimeError("Samarth (GST Retail Chemist) is not open. Please open Samarth and log in first, then try again.")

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
    try:
        win32api.PostMessage(mdi, win32con.WM_COMMAND, menu_id, 0)
        return True
    except Exception:
        return False

def post_click(hwnd):
    try:
        win32api.PostMessage(hwnd, win32con.BM_CLICK, 0, 0)
        return True
    except Exception:
        return False

def get_max_len(hwnd, default_len=40):
    try:
        lim = int(win32api.SendMessage(hwnd, EM_GETLIMITTEXT, 0, 0) or 0)
        if 1 <= lim <= 255:
            return lim
    except Exception:
        pass
    return default_len

def get_import_fields(dlg):
    try:
        kids = enum_children(dlg)
    except Exception:
        kids = []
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

class _LVITEMW32(ctypes.Structure):
    """32-bit LVITEMW layout matching VB6 ssretail_gst.exe (SysWOW64) ListView20WndClass."""
    _fields_ = [
        ("mask", wintypes.UINT),
        ("iItem", ctypes.c_int),
        ("iSubItem", ctypes.c_int),
        ("state", wintypes.UINT),
        ("stateMask", wintypes.UINT),
        ("pszText", wintypes.DWORD),
        ("cchTextMax", ctypes.c_int),
        ("iImage", ctypes.c_int),
        ("lParam", ctypes.c_int),
        ("iIndent", ctypes.c_int),
    ]


_PROCESS_VM_OP = 0x0008 | 0x0010 | 0x0020  # OPERATION | READ | WRITE
_MEM_COMMIT_RESERVE = 0x1000 | 0x2000
_MEM_RELEASE = 0x8000
_PAGE_READWRITE = 0x04


def lv_item_text(lv_hwnd, index, subitem=0, max_len=512):
    """Read one cell of a ListView safely cross-process (32-bit target compatible).

    Never raises TypeError/WinError — falls back to '' if memory cannot be read.
    """
    kernel32 = ctypes.windll.kernel32
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.VirtualAllocEx.restype = ctypes.c_void_p
    kernel32.VirtualAllocEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_size_t, wintypes.DWORD, wintypes.DWORD]
    kernel32.VirtualFreeEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_size_t, wintypes.DWORD]
    kernel32.WriteProcessMemory.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
    kernel32.ReadProcessMemory.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, ctypes.c_void_p]
    user32.SendMessageW.restype = ctypes.c_ssize_t
    user32.SendMessageA.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, ctypes.c_void_p]
    user32.SendMessageA.restype = ctypes.c_ssize_t
    lv_hwnd = int(lv_hwnd)
    try:
        _, pid = win32process.GetWindowThreadProcessId(lv_hwnd)
        hproc = kernel32.OpenProcess(_PROCESS_VM_OP, False, int(pid))
        if not hproc:
            return ""
        try:
            byte_len = int(max_len) * 2
            lvi_size = ctypes.sizeof(_LVITEMW32)
            # Allocate LVITEMW32 struct + text buffer in target process
            remote_mem = kernel32.VirtualAllocEx(hproc, None, lvi_size + byte_len, _MEM_COMMIT_RESERVE, _PAGE_READWRITE)
            if not remote_mem:
                return ""
            try:
                text_ptr = remote_mem + lvi_size
                zero_buf = ctypes.create_string_buffer(byte_len)
                for send_fn, msg_id, is_wide in (
                    (user32.SendMessageW, LVM_GETITEMTEXTW, True),
                    (user32.SendMessageA, LVM_GETITEMTEXTA, False),
                ):
                    item = _LVITEMW32()
                    item.mask = LVIF_TEXT
                    item.iItem = int(index)
                    item.iSubItem = int(subitem)
                    item.pszText = int(text_ptr) & 0xFFFFFFFF
                    item.cchTextMax = int(max_len)
                    written = ctypes.c_size_t(0)
                    if not kernel32.WriteProcessMemory(hproc, ctypes.c_void_p(remote_mem), ctypes.byref(item), lvi_size, ctypes.byref(written)):
                        continue
                    kernel32.WriteProcessMemory(hproc, ctypes.c_void_p(text_ptr), zero_buf, byte_len, ctypes.byref(written))
                    send_fn(lv_hwnd, msg_id, int(index), ctypes.c_void_p(remote_mem))
                    if is_wide:
                        buf = ctypes.create_unicode_buffer(max_len)
                        read = ctypes.c_size_t(0)
                        if kernel32.ReadProcessMemory(hproc, ctypes.c_void_p(text_ptr), buf, byte_len, ctypes.byref(read)) and buf.value:
                            return buf.value
                    else:
                        buf = ctypes.create_string_buffer(max_len)
                        read = ctypes.c_size_t(0)
                        if kernel32.ReadProcessMemory(hproc, ctypes.c_void_p(text_ptr), buf, max_len, ctypes.byref(read)) and buf.value:
                            return buf.value.decode("cp1252", errors="ignore")
                return ""
            finally:
                kernel32.VirtualFreeEx(hproc, ctypes.c_void_p(remote_mem), 0, _MEM_RELEASE)
        finally:
            kernel32.CloseHandle(hproc)
    except Exception:
        return ""

def _dialog_still_open(target_pid, dlg):
    try:
        return bool(dlg) and bool(user32.IsWindow(dlg)) and bool(user32.IsWindowVisible(dlg))
    except Exception:
        return False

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

def window_alive(hwnd):
    """True only when hwnd is still a live, visible window (stale VB6 handles raise 1400)."""
    try:
        return bool(hwnd) and bool(user32.IsWindow(int(hwnd))) and bool(user32.IsWindowVisible(int(hwnd)))
    except Exception:
        return False

PROMPT_SKIP_TITLE_TOKENS = (
    "map items", "map item code", "map item", "select item", "item help", "help selection",
    "import purchase", "imported purchase", "master", "sales invoice", "user login",
)

def find_message_boxes(target_pid):
    """Find every visible message-box window of Samarth, whatever its class.

    get_popups() only sees class #32770 dialogs. Samarth (VB6) also shows prompts as
    plain ThunderRT6 modal forms whose owner is disabled, so the 'Proceed to Mapping'
    prompt was invisible to the import loop until it timed out. This returns both,
    in the same shape as get_popups() ({hwnd, title, texts, buttons}).
    """
    out = []
    for w in enum_top_windows(target_pid):
        try:
            cls = win32gui.GetClassName(w)
            if cls not in ("#32770", "ThunderRT6FormDC", "ThunderRT6Form"):
                continue
            if not window_alive(w):
                continue
            title = safe_get_text(w) or ""
            if any(s in title.lower() for s in PROMPT_SKIP_TITLE_TOKENS):
                continue
            kids = enum_children(w)
            # Real screens have input boxes; a message box does not.
            if any(k["cls"] in ("ThunderRT6TextBox", "Edit", "MSMaskWndClass") for k in kids):
                continue
            btns = [
                {"hwnd": k["hwnd"], "text": k["text"]}
                for k in kids
                if k["cls"] in ("Button", "ThunderRT6CommandButton") and k["text"]
            ]
            if not any(b["text"].replace("&", "").strip().upper() in ("YES", "OK") for b in btns):
                continue
            texts = [
                k["text"] for k in kids
                if k["cls"] in ("Static", "ThunderRT6Label", "ThunderRT6Static") and k["text"]
            ]
            out.append({"hwnd": int(w), "cls": cls, "title": title, "texts": texts, "buttons": btns})
        except Exception:
            continue
    return out

def is_map_prompt(popup):
    blob = (" ".join(popup.get("texts") or []) + " " + str(popup.get("title") or "")).lower()
    return any(t in blob for t in MAP_PROMPT_TOKENS)

def _wait_dialog_gone(prompt_hwnd, timeout=0.3):
    deadline = time.time() + max(0.01, timeout)
    while time.time() < deadline:
        if not window_alive(prompt_hwnd):
            return True
        time.sleep(0.02)
    return not window_alive(prompt_hwnd)

def _accept_dialog_button(prompt_hwnd, aff):
    """Dismiss a Map?/confirm prompt (#32770 dialog or VB6 MsgBox form).

    Screen clicks fail when another app has focus, and BM_CLICK alone can be
    ignored by VB6 dialogs. Try real click, BM_CLICK, WM_COMMAND IDYES/IDOK,
    then Enter, and stop as soon as the dialog is gone (fast 20 ms checks).
    """
    label = (aff.get("text") or "").replace("&", "").strip().upper()
    btn_hwnd = aff["hwnd"]
    try:
        ctrl_id = win32gui.GetDlgCtrlID(btn_hwnd)
    except Exception:
        ctrl_id = 0
    ok_id = ctrl_id or (6 if label == "YES" else 1)  # IDYES / IDOK

    for _ in range(3):
        if not window_alive(prompt_hwnd):
            return True
        bring_to_front(prompt_hwnd)
        time.sleep(0.04)
        try:
            bl, bt, br, bb = win32gui.GetWindowRect(btn_hwnd)
            _click_at((bl + br) // 2, (bt + bb) // 2)
        except Exception:
            pass
        if _wait_dialog_gone(prompt_hwnd, 0.4):
            return True

        post_click(btn_hwnd)
        if _wait_dialog_gone(prompt_hwnd, 0.3):
            return True

        try:
            win32api.PostMessage(prompt_hwnd, win32con.WM_COMMAND, ok_id, btn_hwnd)
        except Exception:
            pass
        if _wait_dialog_gone(prompt_hwnd, 0.3):
            return True

        # Last fallback: focus the dialog and press Enter (default Yes/OK).
        bring_to_front(prompt_hwnd)
        time.sleep(0.05)
        try:
            win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
            time.sleep(0.04)
            win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
        except Exception:
            pass
        if _wait_dialog_gone(prompt_hwnd, 0.4):
            return True
    return not window_alive(prompt_hwnd)

def handle_map_prompt_popups(target_pid, rounds=4):
    """Click Yes/OK on the 'Map ? -> Proceed to Mapping of Item Codes ?' prompt.

    Sees BOTH #32770 dialogs and VB6 modal forms (find_message_boxes), so the prompt
    is answered the moment it appears instead of after a timeout. Broad wording
    detection (map/mapping/item code/unmapped); never clicks No/Cancel/Abort — a
    prompt without an affirmative button is left alone and reported in `notes`.
    Returns handled count, handled prompt kinds (for logs), notes and remaining popups.
    """
    handled = 0
    notes = []
    kinds = []
    for _ in range(max(1, rounds)):
        prompt = None
        for p in find_message_boxes(target_pid):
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
                kinds.append({
                    "cls": prompt.get("cls"),
                    "title": prompt.get("title"),
                    "texts": prompt.get("texts"),
                })
            else:
                notes.append({
                    "cls": prompt.get("cls"),
                    "title": prompt.get("title"),
                    "texts": prompt.get("texts"),
                    "buttons": [b["text"] for b in (prompt.get("buttons") or [])],
                    "note": "could not dismiss map prompt",
                })
            time.sleep(0.06)
        else:
            notes.append({
                "cls": prompt.get("cls"),
                "title": prompt.get("title"),
                "texts": prompt.get("texts"),
                "buttons": [b["text"] for b in (prompt.get("buttons") or [])],
                "note": "map prompt has no Yes/OK button; left untouched",
            })
            break
    return {"handled": handled, "kinds": kinds, "notes": notes, "popups": get_popups(target_pid)}

_OCR_WORKER = None
_OCR_WORKER_ATEXIT_REGISTERED = False


def _stop_ocr_worker():
    global _OCR_WORKER
    proc = _OCR_WORKER
    _OCR_WORKER = None
    if proc is None:
        return
    try:
        if proc.stdin:
            proc.stdin.write("QUIT\n")
            proc.stdin.flush()
    except Exception:
        pass
    try:
        proc.wait(timeout=1.5)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _ensure_ocr_worker():
    """Start one persistent hidden PowerShell OCR worker (loads WinRT/OcrEngine once)."""
    import atexit, base64
    global _OCR_WORKER, _OCR_WORKER_ATEXIT_REGISTERED
    if _OCR_WORKER is not None and _OCR_WORKER.poll() is None:
        return _OCR_WORKER
    if not _OCR_WORKER_ATEXIT_REGISTERED:
        atexit.register(_stop_ocr_worker)
        _OCR_WORKER_ATEXIT_REGISTERED = True
    tmp_png = os.path.join(tempfile.gettempdir(), f"samarth_ocr_w_{os.getpid()}.png").replace("'", "''")
    ps = f"""
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing,System.Runtime.WindowsRuntime
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }})[0]
function Await($op, $tp) {{ $m = $asTask.MakeGenericMethod($tp); $tk = $m.Invoke($null, @($op)); if (-not $tk.Wait(15000)) {{ throw 'WinRT timeout' }}; $tk.Result }}
$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new("en-US"))
$tmp = '{tmp_png}'
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($true) {{
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'QUIT') {{ break }}
  $parts = $line.Split(',')
  if ($parts.Length -lt 4) {{
    [Console]::Out.WriteLine('{{"err":"bad_args"}}')
    [Console]::Out.Flush()
    continue
  }}
  $l2 = [int]$parts[0]; $t2 = [int]$parts[1]; $w = [int]$parts[2]; $h = [int]$parts[3]
  $sc = 1.0
  if ($parts.Length -ge 5) {{ $sc = [double]$parts[4]; if ($sc -lt 1.0) {{ $sc = 1.0 }} }}
  $stream = $null
  try {{
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($l2, $t2, 0, 0, $bmp.Size)
    $g.Dispose()
    if ($sc -gt 1.0) {{
      $pad = 12
      $uw = [int]([math]::Round($w * $sc)); $uh = [int]([math]::Round($h * $sc))
      $ub = New-Object System.Drawing.Bitmap(($uw + $pad * 2), ($uh + $pad * 2))
      $ug = [System.Drawing.Graphics]::FromImage($ub)
      $ug.Clear([System.Drawing.Color]::White)
      $ug.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $ug.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $ug.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $ug.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
      $ug.DrawImage($bmp, $pad, $pad, $uw, $uh)
      $ub.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
      $ug.Dispose(); $ub.Dispose(); $bmp.Dispose()
    }} else {{
      $pad = 12
      $ub = New-Object System.Drawing.Bitmap(($w + $pad * 2), ($h + $pad * 2))
      $ug = [System.Drawing.Graphics]::FromImage($ub)
      $ug.Clear([System.Drawing.Color]::White)
      $ug.DrawImage($bmp, $pad, $pad, $w, $h)
      $ub.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
      $ug.Dispose(); $ub.Dispose(); $bmp.Dispose()
    }}
    $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
    $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sbmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $res = Await ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
    $words = @()
    if ($res -and $res.Lines) {{
      foreach ($ln in $res.Lines) {{
        foreach ($wd in $ln.Words) {{
          $words += @{{ text=$wd.Text; x=[int]([math]::Round(($wd.BoundingRect.X - $pad) / $sc))+$l2; y=[int]([math]::Round(($wd.BoundingRect.Y - $pad) / $sc))+$t2; w=[int]([math]::Round($wd.BoundingRect.Width / $sc)); h=[int]([math]::Round($wd.BoundingRect.Height / $sc)) }}
        }}
      }}
    }}
    $json = (@{{ words=@($words) }} | ConvertTo-Json -Depth 3 -Compress)
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
  }} catch {{
    $msg = ($_.Exception.Message -replace '[\\r\\n]+', ' ')
    $errJson = (@{{ err=$msg }} | ConvertTo-Json -Compress)
    [Console]::Out.WriteLine($errJson)
    [Console]::Out.Flush()
  }} finally {{
    if ($stream) {{ $stream.Dispose() }}
    Remove-Item -Path $tmp -Force -ErrorAction SilentlyContinue
  }}
}}
"""
    enc = base64.b64encode(ps.encode("utf-16le")).decode("ascii")
    try:
        proc = subprocess.Popen(
            ["powershell.exe", "-NoProfile", "-EncodedCommand", enc],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
            creationflags=0x08000000,
        )
        ready = _readline_with_timeout(proc.stdout, 15)
        if (ready or "").strip() == "READY":
            _OCR_WORKER = proc
            return proc
        try:
            proc.kill()
        except Exception:
            pass
    except Exception:
        pass
    return None


def _readline_with_timeout(stream, timeout):
    import queue, threading
    q = queue.Queue(maxsize=1)
    def _reader():
        try:
            q.put(stream.readline())
        except Exception:
            q.put("")
    t = threading.Thread(target=_reader, daemon=True)
    t.start()
    try:
        return q.get(timeout=timeout)
    except queue.Empty:
        return None


def ocr_screen_rect(l, t, r, b, timeout=20, scale=1.0):
    """OCR an arbitrary screen rectangle using a persistent warm PowerShell OCR worker.

    `scale` upscales the captured bitmap before OCR (2x recovers small 8pt table rows
    that Windows OCR otherwise drops, e.g. in Samarth's Map Item code grid). Returned
    word coordinates are scaled back to screen space.
    """
    import base64, subprocess, os, tempfile
    global _LAST_OCR_ERR, _OCR_SEQ
    _LAST_OCR_ERR = ""
    _OCR_SEQ += 1
    vx = win32api.GetSystemMetrics(76)
    vy = win32api.GetSystemMetrics(77)
    vw = win32api.GetSystemMetrics(78) or win32api.GetSystemMetrics(0)
    vh = win32api.GetSystemMetrics(79) or win32api.GetSystemMetrics(1)
    l2 = max(vx, min(vx + vw - 10, int(l)))
    t2 = max(vy, min(vy + vh - 10, int(t)))
    r2 = max(l2 + 10, min(vx + vw, int(r)))
    b2 = max(t2 + 10, min(vy + vh, int(b)))
    w, h = max(10, r2 - l2), max(10, b2 - t2)

    # Fast path: persistent warm OCR worker (no repeated PowerShell cold start!)
    worker_err = ""
    worker = _ensure_ocr_worker()
    if worker is not None:
        try:
            worker.stdin.write(f"{l2},{t2},{w},{h},{scale}\n")
            worker.stdin.flush()
            raw_line = _readline_with_timeout(worker.stdout, timeout)
            if raw_line is None:
                worker_err = f"worker_timeout={timeout}s"
                _stop_ocr_worker()
            elif not raw_line.strip():
                worker_err = "worker_eof"
                _stop_ocr_worker()
            else:
                data = json.loads(raw_line.strip())
                if data.get("err"):
                    worker_err = f"worker_err={data.get('err')}"
                else:
                    return data.get("words") or []
        except Exception as exc:
            worker_err = f"worker_exc={exc}"
            _stop_ocr_worker()
    if worker_err:
        _LAST_OCR_ERR = worker_err

    # Fallback: one-shot PowerShell OCR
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
  $sc = {max(1.0, float(scale))}
  $pad = 12
  $bmp = New-Object System.Drawing.Bitmap({w}, {h})
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen({l2}, {t2}, 0, 0, $bmp.Size)
  $g.Dispose()
  $uw = [int]([math]::Round({w} * $sc)); $uh = [int]([math]::Round({h} * $sc))
  $ub = New-Object System.Drawing.Bitmap(($uw + $pad * 2), ($uh + $pad * 2))
  $ug = [System.Drawing.Graphics]::FromImage($ub)
  $ug.Clear([System.Drawing.Color]::White)
  if ($sc -gt 1.0) {{
    $ug.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $ug.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $ug.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $ug.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  }}
  $ug.DrawImage($bmp, $pad, $pad, $uw, $uh)
  $ub.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
  $ug.Dispose(); $ub.Dispose(); $bmp.Dispose()
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }})[0]
  function Await($op, $tp) {{ $m = $asTask.MakeGenericMethod($tp); $tk = $m.Invoke($null, @($op)); if (-not $tk.Wait(15000)) {{ throw 'WinRT timeout' }}; $tk.Result }}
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
          $words += @{{ text=$wd.Text; x=[int]([math]::Round(($wd.BoundingRect.X - $pad) / $sc))+$l2; y=[int]([math]::Round(($wd.BoundingRect.Y - $pad) / $sc))+$t2; w=[int]([math]::Round($wd.BoundingRect.Width / $sc)); h=[int]([math]::Round($wd.BoundingRect.Height / $sc)) }}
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

def ocr_window_words(hwnd, scale=1.0):
    """Capture a window rect (brought to front & screen-clamped) and return OCR words."""
    try:
        bring_to_front(hwnd)
        time.sleep(0.08)
        l, t, r, b = win32gui.GetWindowRect(hwnd)
        return ocr_screen_rect(l, t, r, b, scale=scale)
    except Exception:
        return []


def get_last_ocr_err():
    return _LAST_OCR_ERR
