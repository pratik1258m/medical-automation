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


def safe_get_text(hwnd, timeout_ms=200):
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
            if cls == "ThunderRT6Frame":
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


def find_window_matching(target_pid, needle):
    needle_l = needle.lower()
    for w in enum_top_windows(target_pid):
        if needle_l in safe_get_text(w).lower():
            return w
    mdi = find_mdi(target_pid)
    if mdi:
        for c in enum_children(mdi):
            if c["cls"] == "ThunderRT6FormDC" and needle_l in (c["text"] or "").lower():
                return c["hwnd"]
    return 0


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


def post_menu(mdi, menu_id):
    win32api.PostMessage(mdi, win32con.WM_COMMAND, menu_id, 0)


def post_click(hwnd):
    win32api.PostMessage(hwnd, win32con.BM_CLICK, 0, 0)


def gen_company_code(name):
    chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    letters = "".join(ch for ch in str(name).upper() if "A" <= ch <= "Z")
    prefix = (letters[:2] or "CO").ljust(2, "X")
    return prefix + "".join(random.choice(chars) for _ in range(3))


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


def open_screen(target_pid, screen):
    mdi = find_mdi(target_pid)
    if not mdi:
        raise RuntimeError("Samarth main window (ThunderRT6MDIForm) not found.")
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


def handle_check_or_import(target_pid, csv_path, fmt, supplier_code, commit=False):
    import os
    if not csv_path or not os.path.isfile(csv_path):
        raise RuntimeError(f"CSV file not found: {csv_path}")
    dlg = find_window_matching(target_pid, "Import purchase data")
    if not dlg:
        mdi = find_mdi(target_pid)
        if not mdi:
            raise RuntimeError("Samarth main window not found.")
        post_menu(mdi, MENU_IDS["import"])
        for _ in range(10):
            time.sleep(0.4)
            dlg = find_window_matching(target_pid, "Import purchase data")
            if dlg:
                break
    if not dlg:
        raise RuntimeError("Could not open Import purchase data dialog.")

    ui = get_import_fields(dlg)
    if len(ui["boxes"]) < 6:
        raise RuntimeError(f"Unexpected Import purchase data layout: {len(ui['boxes'])} textboxes.")

    label = FORMAT_LABELS[fmt]
    radio = next((r for r in ui["radios"] if r["text"] == label), None)
    if not radio:
        raise RuntimeError(f"Format radio not found: {label}")
    post_click(radio["hwnd"])
    time.sleep(0.25)

    if supplier_code:
        safe_set_text(ui["fields"]["supplier_code"]["hwnd"], supplier_code)
        time.sleep(0.15)
    safe_set_text(ui["fields"]["file_name"]["hwnd"], csv_path)
    time.sleep(0.2)

    check_btn = next((b for b in ui["buttons"] if "check file" in (b["text"] or "").lower()), None)
    if not check_btn:
        raise RuntimeError("Check file button not found.")
    post_click(check_btn["hwnd"])
    time.sleep(1.8)

    popups = get_popups(target_pid)
    after = get_import_fields(dlg)
    import_btn = next((b for b in after["buttons"] if "import purchase" in (b["text"] or "").lower()), None)

    if commit and not popups and import_btn and import_btn["enabled"]:
        post_click(import_btn["hwnd"])
        time.sleep(2.5)
        popups = get_popups(target_pid)
        after = get_import_fields(dlg)

    return {
        "ok": True,
        "action": "import-file" if commit else "check-file",
        "format": label,
        "csv_path": csv_path,
        "supplier_code": after["fields"]["supplier_code"]["text"],
        "supplier_name": after["fields"]["supplier_name"]["text"],
        "file_name": after["fields"]["file_name"]["text"],
        "bill_number": after["fields"]["bill_number"]["text"],
        "bill_date": after["fields"]["bill_date"]["text"],
        "recd_date": after["fields"]["recd_date"]["text"],
        "import_enabled": bool(import_btn and import_btn["enabled"]),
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
            saved = True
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


def handle_create_item(target_pid, desc, item_type, category, manufacturer, company_code, packing, commit=False):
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
    kids = enum_children(form)
    boxes = [k for k in kids if k["cls"] == "ThunderRT6TextBox"]
    combos = [k for k in kids if k["cls"] == "ThunderRT6ComboBox"]
    return {
        "ok": True,
        "action": "create-item",
        "dry_run": not commit,
        "description": desc,
        "item_type": item_type,
        "category": category,
        "manufacturer": manufacturer,
        "company_code": company_code,
        "packing": packing,
        "textbox_count": len(boxes),
        "combo_count": len(combos),
        "boxes_preview": boxes[:25],
        "combos_preview": combos,
        "note": "Verify Item Master control coordinates from boxes_preview/combos_preview before committing.",
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["inspect", "open", "check-file", "import-file", "create-company", "create-item"])
    parser.add_argument("--screen", choices=list(MENU_IDS.keys()), default="import")
    parser.add_argument("--csv", default="")
    parser.add_argument("--format", choices=list(FORMAT_LABELS.keys()), default="Samarth")
    parser.add_argument("--supplier-code", default="")
    parser.add_argument("--company-name", default="")
    parser.add_argument("--company-code", default="")
    parser.add_argument("--item-desc", default="")
    parser.add_argument("--item-type", default="TAB")
    parser.add_argument("--category", default="ETHICAL")
    parser.add_argument("--manufacturer", default="")
    parser.add_argument("--packing", default="")
    parser.add_argument("--commit", action="store_true")
    args = parser.parse_args()

    try:
        pid = find_samarth_pid()
        if args.action == "inspect":
            result = inspect_all(pid)
        elif args.action == "open":
            result = open_screen(pid, args.screen)
        elif args.action in ("check-file", "import-file"):
            result = handle_check_or_import(pid, args.csv, args.format, args.supplier_code, commit=(args.action == "import-file" and args.commit))
        elif args.action == "create-company":
            result = handle_create_company(pid, args.company_name, args.company_code, commit=args.commit)
        elif args.action == "create-item":
            result = handle_create_item(pid, args.item_desc, args.item_type, args.category, args.manufacturer, args.company_code, args.packing, commit=args.commit)
        else:
            raise RuntimeError(f"Unsupported action: {args.action}")
        print(json.dumps(result))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
