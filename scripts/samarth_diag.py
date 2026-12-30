#!/usr/bin/env python3
"""
Session-1 diagnostic harness for the Samarth GST Retail Chemist desktop app.

The client agent (scripts/samarth_agent.js) runs inside the interactive Windows session,
so every command it spawns can see and drive the Samarth UI. SSH sessions land in
session 0 and cannot. This script is the read-mostly companion to samarth_automator.py:
it inspects the Map Items screen, loads the bill, OCRs the grid and reports the
"Mapped=x, Un-Mapped=y" banner so mapping problems can be diagnosed without a human
clicking through the UI.

Usage:
  python samarth_diag.py map [--out FILE]    # dump Map Items state, click Find, OCR grid
  python samarth_diag.py grid [--out FILE]   # dump the already-open Map Items grid only
  python samarth_diag.py windows [--out FILE]

Prints one JSON object on stdout and, when --out is given, also writes it there (the
agent prefers the file because a huge OCR payload on stdout can be truncated).
"""
import json
import re
import sys
import time
import traceback

sys.path.insert(0, r"C:\medical-automation\scripts" if sys.platform == "win32" else "scripts")

try:
    import samarth_automator as sa
    from samarth import mapping as _mapping
    from samarth import matching as _matching
    from samarth import win32_ui as _win32_ui
except BaseException as exc:  # noqa: BLE001 - report import failures as JSON, never crash silently
    print(json.dumps({"ok": False, "stage": "import-failed",
                      "error": "%s: %s" % (type(exc).__name__, exc),
                      "traceback": traceback.format_exc()}))
    sys.exit(1)

STATIC_CLASSES = ("Static", "ThunderRT6Label", "ThunderRT6Static", "ThunderRT6Frame")
MAP_STATUS_RE = re.compile(r"mapped\s*=\s*(\d+).*?un-?\s*mapped\s*=\s*(\d+)", re.I | re.S)
# Words that must appear in a correctly-read Map Items grid header.
GRID_HEADER_MARKERS = ("supp", "our", "rate", "qty", "batch", "mrp", "desc")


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


def ocr_rect(l, t, r, b):
    """OCR an arbitrary screen rectangle, clamped to the virtual screen.

    ocr_window_words() in samarth_automator.py uses GetWindowRect() directly, but the
    Map Items MDI child starts at x = -6 on this PC, and
    System.Drawing.Graphics.CopyFromScreen() silently yields nothing for a negative
    source X — which is why the 'Mapped=…, Un-Mapped=…' banner was never read.
    """
    import subprocess
    import os
    sw = sa.win32api.GetSystemMetrics(0)
    sh = sa.win32api.GetSystemMetrics(1)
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
        proc = subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps],
                              capture_output=True, text=True, timeout=20,
                              creationflags=0x08000000)
        data = json.loads((proc.stdout or "").strip() or "{}")
        return data.get("words") or []
    except Exception:
        return []


def read_map_status(target_pid, map_win):
    """Return {'mapped': int, 'unmapped': int, 'raw': str} from the Map Items banner.

    The banner is a red label reading e.g. "Mapped=4, Un-Mapped=1". Prefer reading the
    control text directly (cheap and exact); fall back to OCR of the banner strip.
    """
    raw = ""
    try:
        kids = sa.enum_children(map_win)
        for k in kids:
            if k["text"] and "mapped" in k["text"].lower():
                raw = k["text"]
                break
        if not raw:
            l, t, r, b = sa.win32gui.GetWindowRect(map_win)
            # Clamped OCR: the form starts at x = -6, which breaks CopyFromScreen().
            words = ocr_rect(0, t + 85, 1024, t + 190)
            band = sorted(words, key=lambda w: (w["y"], w["x"]))
            raw = " ".join(w["text"] for w in band)
    except Exception:
        raw = ""
    m = MAP_STATUS_RE.search(raw.replace("\n", " "))
    if not m:
        return {"mapped": None, "unmapped": None, "raw": raw}
    return {"mapped": int(m.group(1)), "unmapped": int(m.group(2)), "raw": raw}


def _group(ws, tol=7):
    rows = []
    for w in sorted(ws, key=lambda x: (x["y"], x["x"])):
        for r in rows:
            if abs(w["y"] - r["y"]) <= tol:
                r["words"].append(w)
                break
        else:
            rows.append({"y": w["y"], "words": [w]})
    return rows


def grid_rows(map_win, ensure_front=True):
    """OCR the Map Items grid and group words into rows (header excluded).

    OCR reads *screen pixels*, so if any other window overlaps the grid we get another
    screen's text. We therefore raise the Map Items form first and validate that the
    header row really looks like the Map Items grid; on failure we re-raise and retry.
    """
    mk = sa.enum_children(map_win)
    dg = next((k for k in mk if k["cls"] == "DataGridWndClass"), None)
    if not dg:
        return {"grid_rect": None, "headers": [], "rows": [], "front": False, "sanity": "no-datagrid"}

    gl, gt, gr, gb = sa.win32gui.GetWindowRect(dg["hwnd"])

    def grab():
        if ensure_front:
            raise_mdi_child(map_win)
            time.sleep(0.35)
        return sa.ocr_window_words(dg["hwnd"])

    words = grab()
    header_txt = ""
    if words:
        header_txt = " ".join(
            w["text"] for r in _group([w for w in words if w["y"] < gt + 26]) for w in r["words"]
        ).lower()

    sanity = "ok" if sum(1 for m in GRID_HEADER_MARKERS if m in header_txt) >= 3 else "bad-header"
    if sanity != "ok":
        # Another window is likely on top: raise the MDI child explicitly, retry once.
        words = grab()
        header_txt = " ".join(
            w["text"] for r in _group([w for w in words if w["y"] < gt + 26]) for w in r["words"]
        ).lower()
        sanity = "ok" if sum(1 for m in GRID_HEADER_MARKERS if m in header_txt) >= 3 else "bad-header"

    if not words:
        return {"grid_rect": [gl, gt, gr, gb], "headers": [], "rows": [], "front": ensure_front, "sanity": "no-ocr"}

    header_rows = [r for r in _group([w for w in words if w["y"] < gt + 26]) if r["words"]]
    body = _group([w for w in words if w["y"] >= gt + 26])
    headers = [" ".join(w["text"] for w in sorted(r["words"], key=lambda x: x["x"])) for r in header_rows]
    rows = [{"y": r["y"],
             "text": " | ".join(w["text"] for w in sorted(r["words"], key=lambda x: x["x"]))} for r in body if r["words"]]
    return {"grid_rect": [gl, gt, gr, gb], "headers": headers, "rows": rows,
            "front": ensure_front, "sanity": sanity, "header_raw": header_txt[:300]}


def open_map_items(pid, mdi):
    map_win = sa.find_window_matching(pid, "Map Items")
    if map_win:
        return map_win, False
    for _ in range(6):
        sa.post_menu(mdi, sa.MENU_IDS["map-items"])
        for _ in range(5):
            time.sleep(0.4)
            map_win = sa.find_window_matching(pid, "Map Items")
            if map_win:
                return map_win, True
    return 0, False


def mdi_client(pid):
    """Return the MDIClient child handle of the Samarth main window (0 if absent)."""
    mdi = sa.find_mdi(pid)
    if not mdi:
        return 0
    for k in sa.enum_children(mdi):
        if k["cls"] == "MDIClient":
            return k["hwnd"]
    return 0


def raise_mdi_child(hwnd):
    """Put an MDI child window on top of its siblings.

    SetForegroundWindow() alone is not enough for MDI children: the VB6 MDI frame keeps
    the previously active child on top, so OCR (which reads raw screen pixels) would
    keep returning that sibling's text instead of the Map Items grid.
    """
    try:
        frame = sa.win32gui.GetAncestor(int(hwnd), 2)  # GA_ROOT
        if frame:
            sa.bring_to_front(frame)
            time.sleep(0.2)
        mc = sa.win32gui.GetParent(int(hwnd))  # MDIClient for an MDI child
        if mc:
            # WM_MDIACTIVATE: wParam = MDI child to activate.
            sa.win32gui.PostMessage(mc, 0x0222, int(hwnd), 0)
        sa.win32gui.SetWindowPos(
            int(hwnd), 0, 0, 0, 0, 0,
            sa.win32con.SWP_NOSIZE | sa.win32con.SWP_NOMOVE | sa.win32con.SWP_SHOWWINDOW,
        )
        time.sleep(0.35)
        return True
    except Exception:
        return False


def list_mdi_children(pid):
    """Direct MDI children (each open Samarth screen) in z-order, topmost first."""
    import ctypes
    user32 = ctypes.windll.user32
    mc = mdi_client(pid)
    children = []
    if not mc:
        return {"mdi_client": 0, "children": []}
    h = user32.GetWindow(mc, 5)  # GW_CHILD -> topmost child
    seen = 0
    while h and seen < 50:
        seen += 1
        try:
            rect = list(sa.win32gui.GetWindowRect(h))
            children.append({
                "hwnd": int(h),
                "cls": sa.win32gui.GetClassName(h),
                "title": sa.win32gui.GetWindowText(h) or "",
                "visible": bool(user32.IsWindowVisible(h)),
                "enabled": bool(user32.IsWindowEnabled(h)),
                "rect": rect,
                "z": seen,
            })
        except Exception:
            pass
        h = user32.GetWindow(h, 2)  # GW_HWNDNEXT
    return {"mdi_client": int(mc), "children": children}


def find_modal_form(pid, needle):
    needle = needle.lower()
    for w in modal_forms(pid):
        if needle in (w.get("title") or "").lower():
            return w["hwnd"]
    return 0


def click_at(x, y, double=False):
    """Real mouse click at screen coordinates (grid cells are not clickable controls)."""
    sa.win32api.SetCursorPos((int(x), int(y)))
    time.sleep(0.15)
    for _ in range(2 if double else 1):
        sa.win32api.mouse_event(sa.win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        time.sleep(0.06)
        sa.win32api.mouse_event(sa.win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        time.sleep(0.10)
    time.sleep(0.3)


def group_ocr_rows(words, y_tol=7):
    rows = []
    for w in sorted(words, key=lambda x: (x["y"], x["x"])):
        for r in rows:
            if abs(w["y"] - r["y"]) <= y_tol:
                r["words"].append(w)
                break
        else:
            rows.append({"y": w["y"], "words": [w]})
    return [{"y": r["y"],
             "text": " | ".join(w["text"] for w in sorted(r["words"], key=lambda x: x["x"]))}
            for r in rows if r["words"]]


def action_bills(pid, pick=""):
    """Drive Map Items' &Find bill picker: open it, populate it, dump rows, pick one.

    The picker is a VB6 *modal* form ("Imported purchase data transaction - Help
    selection") that get_popups() cannot see, so it must be handled explicitly —
    otherwise the Map Items grid never loads and AUTO/Manual Map stay disabled.
    """
    map_win = sa.find_window_matching(pid, "Map Items")
    if not map_win:
        return {"ok": False, "error": "Map Items window is not open"}

    modal = find_modal_form(pid, "imported purchase")
    opened_by_us = False
    if not modal:
        raise_mdi_child(map_win)
        kids = sa.enum_children(map_win)
        fbtn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton"
                     and k["text"].replace("&", "").strip().lower() == "find"), None)
        if not fbtn or not fbtn["enabled"]:
            return {"ok": False, "error": "Map Items Find button not available"}
        _win32_ui._real_click(fbtn["hwnd"])
        for _ in range(10):
            time.sleep(0.4)
            modal = find_modal_form(pid, "imported purchase")
            if modal:
                break
        if not modal:
            # Fallback to BM_CLICK in case the mouse click missed focus.
            sa.post_click(fbtn["hwnd"])
            for _ in range(6):
                time.sleep(0.4)
                modal = find_modal_form(pid, "imported purchase")
                if modal:
                    break
        opened_by_us = True
    if not modal:
        return {"ok": False, "error": "Bill picker modal did not open",
                "modals": modal_forms(pid), "popups": sa.get_popups(pid)}

    sa.bring_to_front(modal)
    time.sleep(0.4)

    def snap():
        ks = sa.enum_children(modal)
        grid = next((k for k in ks if k["cls"] == "DataGridWndClass"), None)
        return ks, grid

    ks, grid = snap()
    result = {
        "ok": True,
        "action": "bills",
        "opened_by_us": opened_by_us,
        "modal": {"hwnd": int(modal), "rect": list(sa.win32gui.GetWindowRect(modal))},
        "grid_rect": [grid["left"], grid["top"], grid["width"], grid["height"]] if grid else None,
        "buttons": [{"text": k["text"], "enabled": k["enabled"],
                     "rect": [k["left"], k["top"], k["width"], k["height"]]}
                    for k in ks if k["cls"] == "ThunderRT6CommandButton"],
        "options": [{"text": k["text"], "enabled": k["enabled"],
                     "rect": [k["left"], k["top"], k["width"], k["height"]]}
                    for k in ks if k["cls"] == "ThunderRT6OptionButton"],
    }

    if not grid:
        result["ok"] = False
        result["error"] = "Bill picker has no grid"
        return result

    rows = group_ocr_rows(sa.ocr_window_words(grid["hwnd"]))
    result["rows_before_find"] = rows

    def run_picker_find():
        """Click the bill picker's own &Find and re-OCR its grid."""
        k2, g2 = snap()
        pf = next((k for k in k2 if k["cls"] == "ThunderRT6CommandButton"
                   and k["text"].replace("&", "").strip().lower() == "find"), None)
        if pf and pf["enabled"]:
            sa.post_click(pf["hwnd"])
            time.sleep(1.8)
        k2, g2 = snap()
        return group_ocr_rows(sa.ocr_window_words(g2["hwnd"])), k2, g2

    def bill_filter_box(k2):
        # Filter row sits at y=273; the Bill No box is the second one (x ~191).
        return next((k for k in k2 if k["cls"] == "ThunderRT6TextBox"
                     and abs(k["top"] - 273) <= 8 and 175 <= k["left"] <= 205), None)

    def has_pick(rs):
        return not pick or any(pick.lower() in r["text"].lower() for r in rs)

    fb = bill_filter_box(ks)
    if pick and fb and not has_pick(rows):
        # The picker lists bills by ascending serial, so a freshly imported bill is
        # never in the first viewport — filter on Bill No instead of scrolling.
        sa.post_click(fb["hwnd"])
        time.sleep(0.3)
        try:
            sa.win32gui.SendMessage(fb["hwnd"], 0x000C, 0, pick)  # WM_SETTEXT
        except Exception:
            pass
        time.sleep(0.4)
        rows, ks, grid = run_picker_find()
        result["filter_set"] = True
        result["rows_filtered"] = rows

    if len(rows) <= 1 or not has_pick(rows):
        if pick and fb:
            try:
                sa.win32gui.SendMessage(fb["hwnd"], 0x000C, 0, "")  # clear the filter
            except Exception:
                pass
            time.sleep(0.3)
        # Nothing loaded yet: show ALL bills (a freshly imported bill is "Un-Updated")
        # and run the picker's own Find.
        all_btn = next((k for k in ks if k["cls"] == "ThunderRT6OptionButton"
                        and k["text"].strip().upper() == "ALL"), None)
        if all_btn:
            sa.post_click(all_btn["hwnd"])
            time.sleep(0.5)
        rows, ks, grid = run_picker_find()
        result["rows_after_find"] = rows

    result["rows"] = rows
    result["pick"] = pick
    result["pick_found"] = has_pick(rows)

    # Pick a data row (skip the header band) and select it.
    header_bottom = grid["top"] + 24
    target = None
    for r in rows:
        if r["y"] < header_bottom:
            continue
        if pick and pick.lower() not in r["text"].lower():
            continue
        target = r
        break
    result["target"] = target

    if target:
        click_at(grid["left"] + 45, target["y"] + 7)
        ks, grid = snap()
        sel = next((k for k in ks if k["cls"] == "ThunderRT6CommandButton"
                    and k["text"].replace("&", "").strip().lower().startswith("select")), None)
        result["select_enabled_after_click"] = bool(sel and sel["enabled"])
        if sel and sel["enabled"]:
            sa.post_click(sel["hwnd"])
            time.sleep(1.5)
        else:
            # Fall back to keyboard selection (VB6 grids accept Enter on the active row).
            sa.win32api.keybd_event(sa.win32con.VK_RETURN, 0, 0, 0)
            time.sleep(0.1)
            sa.win32api.keybd_event(sa.win32con.VK_RETURN, 0, sa.win32con.KEYEVENTF_KEYUP, 0)
            time.sleep(1.2)
        ks, grid = snap()
        result["modal_still_open"] = bool(sa.win32gui.IsWindow(modal))
        result["select_enabled_after_select"] = bool(
            next((k for k in ks if k["cls"] == "ThunderRT6CommandButton"
                  and k["text"].replace("&", "").strip().lower().startswith("select")), None) and
            next((k for k in ks if k["cls"] == "ThunderRT6CommandButton"
                  and k["text"].replace("&", "").strip().lower().startswith("select")), None)["enabled"])

    # Report the resulting Map Items state.
    time.sleep(0.5)
    raise_mdi_child(map_win)
    mk = sa.enum_children(map_win)
    result["map_buttons"] = [{"text": k["text"], "enabled": k["enabled"]}
                             for k in mk if k["cls"] == "ThunderRT6CommandButton"]
    result["map_status"] = read_map_status(pid, map_win)
    dg = next((k for k in mk if k["cls"] == "DataGridWndClass"), None)
    if dg:
        result["map_grid_rect"] = [dg["left"], dg["top"], dg["width"], dg["height"]]
        result["map_grid_rows"] = group_ocr_rows(sa.ocr_window_words(dg["hwnd"]))
    result["modals"] = modal_forms(pid)
    return result


def action_banner(pid):
    """Locate and read the 'Mapped=x, Un-Mapped=y' banner on Map Items.

    Returns every OCR word in the top strip of the form plus any word containing
    'map', so the regex/window can be corrected against real coordinates instead of
    guesses.
    """
    map_win = sa.find_window_matching(pid, "Map Items")
    if not map_win:
        return {"ok": False, "error": "Map Items window is not open"}
    raise_mdi_child(map_win)
    l, t, r, b = sa.win32gui.GetWindowRect(map_win)
    # Clamped rect OCR — GetWindowRect starts at x = -6 and breaks CopyFromScreen().
    words = ocr_rect(0, t + 60, 1024, t + 260)
    strip = [w for w in words if t + 60 <= w["y"] <= t + 230]
    hits = [w for w in words if "map" in w["text"].lower() or "=" in w["text"]]
    return {
        "ok": True,
        "action": "banner",
        "map_rect": [l, t, r, b],
        "status": read_map_status(pid, map_win),
        "strip_words": sorted(strip, key=lambda w: (w["y"], w["x"])),
        "map_hits": sorted(hits, key=lambda w: (w["y"], w["x"])),
        "all_word_count": len(words),
    }


def action_finditem(pid, spec):
    """Run the real existence check against Samarth's Item Master.

    spec is "<description>~<packing>" (packing optional). This is the exact call that
    decides whether an item gets a NEW master created, so exercising it live proves
    the fix end to end rather than only at the pure-matcher level.
    """
    if not spec:
        return {"ok": False, "error": "usage: samarth_diag.py finditem <desc>~<pack>"}
    parts = spec.split("~", 1)
    desc = parts[0].strip()
    packing = parts[1].strip() if len(parts) > 1 else ""
    if not desc:
        return {"ok": False, "error": "usage: samarth_diag.py finditem <desc>~<pack>"}
    res = sa.find_item_in_samarth(pid, desc, packing)
    return {"ok": True, "action": "finditem", "desc": desc, "packing": packing,
            "parsed": _matching._parse_med_strict(desc, packing), **res}


def _prompt_selftest():
    """Show a stand-in 'Map ?' dialog in THIS session and verify detect + click timing."""
    import subprocess
    ps = (
        "Add-Type -AssemblyName System.Windows.Forms; "
        "[System.Windows.Forms.MessageBox]::Show('Proceed to Mapping of Item Codes ?','Map ?',"
        "[System.Windows.Forms.MessageBoxButtons]::YesNo) | Out-Null"
    )
    proc = subprocess.Popen(["powershell.exe", "-NoProfile", "-STA", "-Command", ps])
    out = {"pid": proc.pid, "found": 0, "boxes": []}
    try:
        t0 = time.time()
        boxes = []
        while time.time() - t0 < 10:
            boxes = sa.find_message_boxes(proc.pid)
            if boxes:
                break
            time.sleep(0.05)
        out["found"] = len(boxes)
        out["detect_sec"] = round(time.time() - t0, 3)
        out["boxes"] = [
            {"cls": b.get("cls"), "title": b.get("title"), "texts": b.get("texts"),
             "buttons": [x.get("text") for x in (b.get("buttons") or [])]}
            for b in boxes
        ]
        if boxes:
            t1 = time.time()
            res = sa.handle_map_prompt_popups(proc.pid, rounds=1)
            out["click_sec"] = round(time.time() - t1, 3)
            out["handled"] = res.get("handled")
            out["notes"] = res.get("notes")
            try:
                proc.wait(timeout=5)
                out["dialog_closed"] = True
            except Exception:
                out["dialog_closed"] = False
    finally:
        if proc.poll() is None:
            proc.kill()
    return out


def action_prompt(pid, args=None):
    """List every message box / prompt (dialog or VB6 form) and optionally answer a Map? prompt.

    args: "click" answers an open Map? prompt; "selftest" first shows a stand-in
    prompt in this session and verifies detection + click.
    """
    args = list(args or [])
    out = {"ok": True, "action": "prompt"}
    if "selftest" in args:
        out["selftest"] = _prompt_selftest()
    boxes = sa.find_message_boxes(pid)
    out["message_boxes"] = [
        {"cls": b.get("cls"), "title": b.get("title"), "texts": b.get("texts"),
         "buttons": [x.get("text") for x in (b.get("buttons") or [])],
         "is_map_prompt": bool(sa.is_map_prompt(b))}
        for b in boxes
    ]
    if "click" in args:
        out["map_prompt_result"] = sa.handle_map_prompt_popups(pid, rounds=2)
    out["map_items_open"] = bool(sa.find_window_matching(pid, "Map Items"))
    return out


def modal_forms(pid):
    """Return visible VB6 modal forms: ordinary ThunderRT6 windows whose OWNER is disabled.

    These are invisible to get_popups() (which only looks for class #32770) yet they
    block every non-modal MDI screen with VB6 Run-time error 401.
    """
    import samarth_modals as sm
    out = []
    for w in sm.enum_all_top(pid):
        try:
            cls = sa.win32gui.GetClassName(w)
            if cls not in ("ThunderRT6FormDC", "ThunderRT6MDIForm", "#32770"):
                continue
            if not sa.win32gui.IsWindowVisible(w):
                continue
            owner = sm.user32.GetWindow(w, sm.GW_OWNER)
            if owner and not sm.user32.IsWindowEnabled(owner):
                out.append({"hwnd": int(w), "cls": cls, "title": sa.win32gui.GetWindowText(w) or ""})
        except Exception:
            continue
    return out


def action_cleanup(pid):
    """Dismiss VB6 error dialogs and close stuck modal forms so Samarth is usable again."""
    import samarth_modals as sm
    dismissed = []

    for p in sa.get_popups(pid):
        txt = " ".join(p.get("texts") or [])
        btn = next((b for b in p["buttons"]
                    if b["text"].replace("&", "").strip().upper() in ("OK", "CLOSE", "YES")), None)
        if btn:
            sa.post_click(btn["hwnd"])
            time.sleep(0.5)
            dismissed.append({"kind": "error_dialog", "title": p.get("title"), "text": txt[:160],
                              "button": btn["text"]})

    for mf in modal_forms(pid):
        if mf["cls"] == "#32770":
            continue
        try:
            sa.win32api.PostMessage(mf["hwnd"], sa.win32con.WM_CLOSE, 0, 0)
        except Exception:
            pass
        time.sleep(0.6)
        if sa.win32gui.IsWindow(mf["hwnd"]):
            try:
                sa.win32api.PostMessage(mf["hwnd"], sa.win32con.WM_SYSCOMMAND, sa.win32con.SC_CLOSE, 0)
            except Exception:
                pass
            time.sleep(0.4)
        dismissed.append({"kind": "modal_form", "title": mf["title"], "hwnd": mf["hwnd"],
                          "still_open": bool(sa.win32gui.IsWindow(mf["hwnd"]))})

    time.sleep(0.5)
    mdi = sa.find_mdi(pid)
    return {
        "ok": True,
        "action": "cleanup",
        "dismissed": dismissed,
        "remaining_popups": sa.get_popups(pid),
        "remaining_modals": modal_forms(pid),
        "mdi_enabled": bool(sm.user32.IsWindowEnabled(mdi)) if mdi else None,
        "map_items_open": bool(sa.find_window_matching(pid, "Map Items")),
    }


SAMARTH_EXE = r"C:\Program Files (x86)\ssretail\ssretail_gst.exe"
FATAL_ERROR_TOKENS = ("type mismatch", "run-time error", "runtime error", "overflow",
                      "subscript", "object variable", "divide by zero")


def samarth_running():
    try:
        return bool(sa.find_samarth_pid())
    except Exception:
        return False


def action_app(cmd="status", wait_sec=75):
    """status | start — launch/inspect ssretail_gst.exe in *this* (interactive) session.

    Relaunching matters: dismissing a VB6 run-time error dialog terminates the compiled
    app, so a wedged Samarth has to be brought back automatically or every later step
    fails with "ssretail_gst.exe is not running in this desktop session".
    """
    import os
    import subprocess

    before = samarth_running()
    out = {"ok": True, "action": "app", "command": cmd, "was_running": before,
           "exe": SAMARTH_EXE, "exe_exists": os.path.isfile(SAMARTH_EXE)}

    if cmd == "start":
        if before:
            out["started"] = False
            out["note"] = "already running"
        elif not out["exe_exists"]:
            out["ok"] = False
            out["error"] = "Samarth executable not found at %s" % SAMARTH_EXE
        else:
            subprocess.Popen([SAMARTH_EXE], cwd=os.path.dirname(SAMARTH_EXE))
            out["started"] = True
            deadline = time.time() + wait_sec
            while time.time() < deadline:
                time.sleep(1.0)
                if samarth_running():
                    break
            time.sleep(2.0)
            out["running_after_start"] = samarth_running()
            out["ok"] = bool(out["running_after_start"])

    out["running"] = samarth_running()
    if out["running"]:
        pid = sa.find_samarth_pid()
        mdi = sa.find_mdi(pid)
        out["pid"] = pid
        out["mdi_hwnd"] = int(mdi)
        out["windows"] = [{"cls": sa.win32gui.GetClassName(w), "title": sa.safe_get_text(w)}
                          for w in sa.enum_top_windows(pid)]
        out["popups"] = sa.get_popups(pid)
        out["login_screen_open"] = any("login" in (w["title"] or "").lower() for w in out["windows"])
    return out


def action_windows(pid):
    wins = []
    for w in sa.enum_top_windows(pid):
        kids = sa.enum_children(w)
        wins.append({
            "hwnd": int(w),
            "cls": sa.win32gui.GetClassName(w),
            "title": sa.safe_get_text(w),
            "kids": [{"cls": k["cls"], "text": k["text"], "enabled": k["enabled"],
                      "rect": [k["left"], k["top"], k["width"], k["height"]]} for k in kids],
        })
    return {"ok": True, "action": "windows", "pid": pid, "windows": wins}


def action_map(pid, click_find=True):
    mdi = sa.find_mdi(pid)
    if not mdi:
        return {"ok": False, "error": "Samarth main window not found"}
    sa.bring_to_front(mdi)
    time.sleep(0.3)
    # A stuck VB6 modal form (or a run-time error dialog) blocks every non-modal MDI
    # screen with Error 401 — clear them before trying to open Map Items.
    cleanup = action_cleanup(pid)
    if cleanup.get("remaining_modals") or cleanup.get("remaining_popups"):
        return {"ok": False, "error": "Could not clear blocking Samarth dialogs",
                "cleanup": cleanup}
    sa.bring_to_front(mdi)
    time.sleep(0.3)

    map_win, opened_by_us = open_map_items(pid, mdi)
    if not map_win:
        return {"ok": False, "error": "Map Items window did not open",
                "popups": sa.get_popups(pid),
                "windows": [{"cls": sa.win32gui.GetClassName(w), "title": sa.safe_get_text(w)}
                            for w in sa.enum_top_windows(pid)]}

    raise_mdi_child(map_win)

    result = {
        "ok": True,
        "action": "map",
        "opened_by_us": opened_by_us,
        "pre_cleanup": cleanup,
        "map_win": {"hwnd": int(map_win), "rect": list(sa.win32gui.GetWindowRect(map_win))},
        "popups": sa.get_popups(pid),
    }

    def snapshot():
        kids = sa.enum_children(map_win)
        return {
            "buttons": [{"text": k["text"], "enabled": k["enabled"], "hwnd": k["hwnd"],
                         "rect": [k["left"], k["top"], k["width"], k["height"]]}
                        for k in kids if k["cls"] == "ThunderRT6CommandButton"],
            "statics": [{"text": k["text"], "cls": k["cls"],
                         "rect": [k["left"], k["top"], k["width"], k["height"]]}
                        for k in kids if k["cls"] in STATIC_CLASSES],
            "non_button_text": [{"text": k["text"], "cls": k["cls"],
                                 "rect": [k["left"], k["top"], k["width"], k["height"]]}
                                for k in kids if k["text"] and k["cls"] != "ThunderRT6CommandButton"],
        }

    result["before_find"] = snapshot()
    result["status_before"] = read_map_status(pid, map_win)

    if click_find:
        kids = sa.enum_children(map_win)
        fbtn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton"
                     and k["text"].replace("&", "").strip().lower() == "find"), None)
        if fbtn and fbtn["enabled"]:
            sa.post_click(fbtn["hwnd"])
            time.sleep(1.5)
            for _ in range(6):
                if sa.get_popups(pid):
                    break
                time.sleep(0.4)
        result["popups_after_find"] = sa.get_popups(pid)
        if result["popups_after_find"]:
            p = result["popups_after_find"][0]
            pk = sa.enum_children(p["hwnd"])
            result["find_popup"] = {"title": p.get("title"),
                                    "kids": [{"cls": k["cls"], "text": k["text"], "enabled": k["enabled"]}
                                             for k in pk]}
        result["after_find"] = snapshot()
        result["status_after"] = read_map_status(pid, map_win)

    result["grid"] = grid_rows(map_win)
    result["popups"] = sa.get_popups(pid)
    return result


def _save_shot(rect, path):
    import subprocess
    l, t, r, b = rect
    sw = sa.win32api.GetSystemMetrics(0)
    sh = sa.win32api.GetSystemMetrics(1)
    l2, t2 = max(0, int(l)), max(0, int(t))
    r2, b2 = min(sw, int(r)), min(sh, int(b))
    w, h = max(10, r2 - l2), max(10, b2 - t2)
    ps = (
        "Add-Type -AssemblyName System.Drawing; "
        f"$bmp = New-Object System.Drawing.Bitmap({w}, {h}); "
        "$g = [System.Drawing.Graphics]::FromImage($bmp); "
        f"$g.CopyFromScreen({l2}, {t2}, 0, 0, $bmp.Size); "
        f"$bmp.Save('{path}', [System.Drawing.Imaging.ImageFormat]::Png); "
        "$g.Dispose(); $bmp.Dispose()"
    )
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps],
                   capture_output=True, text=True, timeout=20, creationflags=0x08000000)


def action_probe(pid, args=None):
    """Open Manual Map on the first unmapped row; dump dialog, OCR and screenshots; close it."""
    args = list(args or [])
    out = {"ok": True, "action": "probe", "shots": []}
    map_win = sa.find_window_matching(pid, "Map Items")
    if not map_win:
        return {"ok": False, "error": "Map Items window is not open"}
    if args and args[0] == "quitmap":
        res = _mapping._quit_map_items(pid, map_win)
        out["quit_result"] = res
        out["map_open_after"] = bool(sa.find_window_matching(pid, "Map Items"))
        out["popups_after"] = sa.get_popups(pid)
        out["modals_after"] = modal_forms(pid)
        return out
    if args and args[0] in ("findtest", "ui"):
        if len(args) > 1 and args[1] == "closeitem":
            out["close_item"] = sa.close_modal_form(pid, "Item Master")
            sa.close_modal_form(pid, "Company Master")
            time.sleep(0.5)
        sa.raise_mdi_child(map_win)
        time.sleep(0.3)
        kids = sa.enum_children(map_win)
        out["buttons"] = [{"text": k["text"], "enabled": k["enabled"], "rect": [k["left"], k["top"], k["width"], k["height"]], "hwnd": k["hwnd"]} for k in kids if k["cls"] == "ThunderRT6CommandButton"]
        shot = r"C:\medical-automation\data\probe_map.png"
        _save_shot(list(sa.win32gui.GetWindowRect(map_win)), shot)
        out["shots"].append(shot)
        if args[0] == "ui":
            return out
        fbtn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
        out["find_btn"] = fbtn
        def _snap():
            return {
                "modals": modal_forms(pid),
                "popups": sa.get_popups(pid),
                "top": [f"{sa.win32gui.GetClassName(w)}:{sa.safe_get_text(w)}" for w in sa.enum_top_windows(pid)],
            }
        out["tries"] = []
        if fbtn and fbtn["enabled"]:
            sa.bring_to_front(map_win)
            time.sleep(0.2)
            _win32_ui._real_click(fbtn["hwnd"])
            time.sleep(1.5)
            out["tries"].append({"how": "real_click", **_snap()})
            sa.post_click(fbtn["hwnd"])
            time.sleep(1.5)
            out["tries"].append({"how": "post_click", **_snap()})
            sa.win32api.keybd_event(sa.win32con.VK_MENU, 0, 0, 0)
            sa.win32api.keybd_event(ord("F"), 0, 0, 0)
            time.sleep(0.05)
            sa.win32api.keybd_event(ord("F"), 0, sa.win32con.KEYEVENTF_KEYUP, 0)
            sa.win32api.keybd_event(sa.win32con.VK_MENU, 0, sa.win32con.KEYEVENTF_KEYUP, 0)
            time.sleep(1.5)
            out["tries"].append({"how": "alt_f", **_snap()})
        out["mdi_after"] = [{"cls": c.get("cls"), "title": c.get("text") or c.get("title")} for c in (sa.enum_children(sa.find_mdi(pid)) or [])]
        out["modals_after"] = modal_forms(pid)
        out["popups_after"] = sa.get_popups(pid)
        out["top_after"] = [f"{sa.win32gui.GetClassName(w)}:{sa.safe_get_text(w)}" for w in sa.enum_top_windows(pid)]
        shot2 = r"C:\medical-automation\data\probe_find.png"
        _save_shot(list(sa.win32gui.GetWindowRect(map_win)), shot2)
        out["shots"].append(shot2)
        return out
    layout = _mapping._map_grid_layout(map_win)
    out["layout_err"] = layout.get("err", "")
    rows = layout.get("rows") or []
    out["rows"] = [{k: r.get(k) for k in ("y", "click_y", "supp_code", "supp_desc", "supp_pack", "our_code", "our_desc", "our_pack", "unmapped")} for r in rows]
    unm = [r for r in rows if r.get("unmapped")]
    if args and args[0]:
        want = args[0].lower()
        unm = [r for r in unm if want in str(r.get("supp_desc") or "").lower()] or unm
    if not unm:
        out["ok"] = False
        out["error"] = "no unmapped row found"
        return out
    ur = unm[0]
    out["row"] = {k: ur.get(k) for k in ("y", "click_y", "supp_code", "supp_desc", "supp_pack")}
    sa.dismiss_error_popups(pid)
    sa.close_modal_form(pid, "Item Master - Help Selection")
    mdi0 = sa.find_mdi(pid)
    if mdi0:
        sa.bring_to_front(mdi0)
    sa.raise_mdi_child(map_win)
    time.sleep(0.15)
    _mapping._click_at(layout["dl"] + 120, ur["click_y"])
    time.sleep(0.15)
    before_wins = set(sa.enum_all_top_windows(pid))
    sa.win32api.keybd_event(sa.win32con.VK_RETURN, 0, 0, 0)
    time.sleep(0.05)
    sa.win32api.keybd_event(sa.win32con.VK_RETURN, 0, sa.win32con.KEYEVENTF_KEYUP, 0)
    dlg = _mapping.find_manual_map_dialog(pid, map_win, before_wins, timeout=3.0)
    out["dialog_found"] = bool(dlg)
    if not dlg:
        out["new_windows"] = [f"{sa.win32gui.GetClassName(w)}:{sa.safe_get_text(w)}" for w in sa.enum_all_top_windows(pid) if w not in before_wins][:8]
        return out
    out["dialog"] = {
        "hwnd": int(dlg), "title": sa.safe_get_text(dlg),
        "rect": list(sa.win32gui.GetWindowRect(dlg)),
        "children": [{"cls": k["cls"], "text": k["text"], "rect": [k["left"], k["top"], k["width"], k["height"]]} for k in sa.enum_children(dlg)],
        "fg": sa.win32gui.GetWindowText(sa.win32gui.GetForegroundWindow()),
        "fg_cls": sa.win32gui.GetClassName(sa.win32gui.GetForegroundWindow()),
    }
    rect = list(sa.win32gui.GetWindowRect(dlg))
    shot1 = r"C:\medical-automation\data\probe_before.png"
    sa.bring_to_front(dlg)
    time.sleep(0.2)
    _save_shot(rect, shot1)
    out["shots"].append(shot1)
    out["words_before"] = sorted(sa.ocr_window_words(dlg), key=lambda w: (w["y"], w["x"]))
    # Test whether the DataGrid can copy its cells to the clipboard (exact text, no OCR).
    import subprocess as _sp
    def _clip():
        r = _sp.run(["powershell.exe", "-NoProfile", "-Command", "Get-Clipboard -Raw"],
                    capture_output=True, text=True, timeout=10, creationflags=0x08000000)
        return (r.stdout or "")[:2000]
    def _send_combo(*vks):
        for vk in vks:
            sa.win32api.keybd_event(vk, 0, 0, 0)
            time.sleep(0.04)
        for vk in reversed(vks):
            sa.win32api.keybd_event(vk, 0, sa.win32con.KEYEVENTF_KEYUP, 0)
            time.sleep(0.04)
    _send_combo(sa.win32con.VK_CONTROL, ord("C"))
    time.sleep(0.3)
    out["clip_ctrl_c"] = _clip()
    _send_combo(sa.win32con.VK_CONTROL, ord("A"))
    time.sleep(0.2)
    _send_combo(sa.win32con.VK_CONTROL, ord("C"))
    time.sleep(0.4)
    out["clip_ctrl_a_c"] = _clip()
    dbg = []
    best_y, ml = _mapping._manual_map_scan(dlg, ur.get("supp_desc") or "", ur.get("supp_pack") or "", "", "", debug_rows=dbg)
    out["scan_rows"] = dbg
    out["best_y"] = best_y
    # Move selection one row down and take a second look.
    sa.win32api.keybd_event(sa.win32con.VK_DOWN, 0, 0, 0)
    time.sleep(0.05)
    sa.win32api.keybd_event(sa.win32con.VK_DOWN, 0, sa.win32con.KEYEVENTF_KEYUP, 0)
    time.sleep(0.3)
    shot2 = r"C:\medical-automation\data\probe_after_down.png"
    _save_shot(rect, shot2)
    out["shots"].append(shot2)
    out["words_after_down"] = sorted(sa.ocr_window_words(dlg), key=lambda w: (w["y"], w["x"]))
    dbg2 = []
    best_y2, _ = _mapping._manual_map_scan(dlg, ur.get("supp_desc") or "", ur.get("supp_pack") or "", "", "", debug_rows=dbg2)
    out["scan_rows_after_down"] = dbg2
    out["best_y_after_down"] = best_y2
    # Close the dialog without selecting.
    sa.bring_to_front(dlg)
    sa.win32api.keybd_event(sa.win32con.VK_ESCAPE, 0, 0, 0)
    time.sleep(0.05)
    sa.win32api.keybd_event(sa.win32con.VK_ESCAPE, 0, sa.win32con.KEYEVENTF_KEYUP, 0)
    time.sleep(0.35)
    if sa.win32gui.IsWindow(dlg):
        sa.win32api.PostMessage(dlg, sa.win32con.WM_CLOSE, 0, 0)
        time.sleep(0.3)
    out["dialog_open_end"] = bool(sa.win32gui.IsWindow(dlg))
    return out


def parse_out_flag(argv):
    if "--out" in argv:
        i = argv.index("--out")
        if i + 1 < len(argv):
            return argv[i + 1]
    return ""


def main():
    raw = sys.argv[1:]
    out_path = parse_out_flag(raw)
    actions = [a for a in raw if not a.startswith("--") and a != out_path]
    if not actions:
        emit({"ok": False, "error": "usage: samarth_diag.py [map|grid|windows|modals|cleanup|mdi|bills|app] [--out FILE]"}, out_path)
        return 1
    action = actions[0]

    # `app` must run BEFORE find_samarth_pid(): its whole purpose is to cope with
    # ssretail_gst.exe not being running at all (a VB6 run-time error dialog quits the
    # compiled app), and find_samarth_pid() raises in that case.
    if action == "app":
        sub = actions[1] if len(actions) > 1 else "status"
        if sub not in ("status", "start"):
            out = {"ok": False, "error": "usage: samarth_diag.py app [status|start]"}
        else:
            out = action_app(sub)
        emit(out, out_path)
        return 0 if out.get("ok") else 1

    try:
        pid = sa.find_samarth_pid()
    except BaseException as exc:  # noqa: BLE001 - report as JSON instead of a traceback
        emit({"ok": False, "action": action, "error": "%s: %s" % (type(exc).__name__, exc)}, out_path)
        return 1

    if action == "windows":
        out = action_windows(pid)
    elif action == "cleanup":
        out = action_cleanup(pid)
    elif action == "mdi":
        out = {"ok": True, "action": "mdi", **list_mdi_children(pid)}
    elif action == "bills":
        out = action_bills(pid, actions[1] if len(actions) > 1 else "")
    elif action == "banner":
        out = action_banner(pid)
    elif action == "prompt":
        out = action_prompt(pid, args=actions[1:])
    elif action == "finditem":
        out = action_finditem(pid, actions[1] if len(actions) > 1 else "")
    elif action == "probe":
        out = action_probe(pid, actions[1:])
    elif action == "map":
        out = action_map(pid, click_find=True)
    elif action == "grid":
        map_win = sa.find_window_matching(pid, "Map Items")
        if not map_win:
            out = {"ok": False, "error": "Map Items window is not open"}
        else:
            out = {"ok": True, "action": "grid", "status": read_map_status(pid, map_win), "grid": grid_rows(map_win)}
    elif action == "layout":
        map_win = sa.find_window_matching(pid, "Map Items")
        if not map_win:
            out = {"ok": False, "error": "Map Items window is not open"}
        else:
            lay = _mapping._map_grid_layout(map_win)
            dg = next((k for k in sa.enum_children(map_win) if k["cls"] == "DataGridWndClass"), None)
            words = sa.ocr_window_words(dg["hwnd"]) if dg else []
            gl, gt, gr, gb = sa.win32gui.GetWindowRect(dg["hwnd"]) if dg else (0, 0, 0, 0)
            out = {"ok": True, "action": "layout", "layout": lay,
                   "header_words": sorted([w for w in words if w["y"] < gt + 27], key=lambda w: (w["y"], w["x"])),
                   "row_words": sorted([w for w in words if w["y"] >= gt + 27], key=lambda w: (w["y"], w["x"]))[:80]}
    else:
        out = {"ok": False, "error": "unknown action: %s" % action}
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
