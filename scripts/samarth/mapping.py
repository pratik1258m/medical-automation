"""Map Items screen, bill picker, grid OCR, AUTO Map, and manual Enter mapping."""
from difflib import SequenceMatcher
import json
import re
import time

from .overlay import set_overlay_status
from .listview_geometry import visible_row_y
from .dialog_freshness import is_fresh_dialog
from . import win32_ui
from .win32_ui import (
    LVM_GETITEMCOUNT,
    MENU_IDS,
    PICKER_TITLE,
    _accept_dialog_button,
    _click_at,
    _dialog_still_open,
    _is_fatal_popup,
    _real_click,
    bring_to_front,
    close_all_modals,
    close_modal_form,
    dismiss_error_popups,
    enum_all_top_windows,
    enum_children,
    enum_top_windows,
    find_mdi,
    find_modal_forms,
    find_window_matching,
    get_popups,
    handle_map_prompt_popups,
    lv_item_text,
    ocr_screen_rect,
    ocr_window_words,
    post_click,
    post_menu,
    raise_mdi_child,
    safe_get_text,
    safe_set_text,
    user32,
    window_alive,
    win32api,
    win32con,
    win32gui,
)
from .matching import (
    _forms_compatible,
    _map_dialog_queries,
    _norm_bill,
    _norm_grid_key,
    _pack_num_tokens,
    _parse_med_strict,
    _plan_item_matches_unmapped,
    _row_needs_remap,
    _unmapped_row_match_score,
    item_matches_strictly,
    medicine_variant_signature,
)
from .masters import handle_ensure_masters

GRID_HEADER_MARKERS = ("supp", "our", "rate", "qty", "batch", "mrp", "desc")

def _parse_map_banner(blob):
    """Parse 'Mapped=4, Un-Mapped=1' style banners -> (mapped, unmapped)."""
    mapped_v = None
    unmapped_v = None
    text = str(blob or "")
    ocr_digits = str.maketrans({"O": "0", "o": "0", "D": "0", "I": "1", "l": "1", "|": "1", "S": "5", "s": "5", "B": "8", "G": "6", "Z": "2", "z": "2"})
    # OCR often reads 'Mapped' as 'Mappecl'/'Mappea'/'Mappe0', '=' as '-'/'~' or drops it,
    # and 'Un-' as 'Vn-'/'Ln-'/'IJn-'/'Um-'.
    for m in re.finditer(r"mapp[a-z0-9]{0,5}\s*[=:\-–~]?\s*([0-9OoDIl|SsBGZz]+)", text, re.I):
        raw_num = m.group(1).translate(ocr_digits)
        if not raw_num.isdigit():
            continue
        val = int(raw_num)
        pre = re.sub(r"[^a-z]", "", text[max(0, m.start() - 12):m.start()].lower())
        if re.search(r"(?:u|v|l|ij)n$|(?:u|v)m$", pre):
            unmapped_v = val
        elif mapped_v is None:
            mapped_v = val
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
        if re.search(r"mapp[a-z0-9]{0,5}\s*[=:\-–~]", txt, re.I):
            mv, uv = _parse_map_banner(txt)
            if mv is not None or uv is not None:
                out.update({"mapped": mv, "unmapped": uv, "raw": txt.strip(), "source": "control"})
                return out
    # OCR fallback — screen pixels only see whatever is on top, so raise Map Items first,
    # and use the CLAMPED helper (the form starts at x=-6, which breaks CopyFromScreen).
    raise_mdi_child(map_win)
    try:
        if not window_alive(map_win):
            return out
        fl, ft, fr, fb = win32gui.GetWindowRect(map_win)
    except Exception:
        return out
    scan_w = max(1024, fr)
    # Try 1x first, then 2x on the banner strip for small red text over gray.
    for sc in (1.0, 2.0):
        words = ocr_screen_rect(0, ft + 85, scan_w, ft + 190, scale=sc)
        if not words:
            words = ocr_screen_rect(0, ft + 85, scan_w, fb, scale=sc)
        if not words:
            continue
        blob = " ".join(w["text"] for w in sorted(words, key=lambda x: (round(x["y"] / 6), x["x"])))
        if re.search(r"mapp[a-z0-9]{0,5}\s*[=:\-–~]?\s*[0-9OoDIl|SsBGZz]+", blob, re.I):
            mv, uv = _parse_map_banner(blob)
            if mv is not None and uv is not None:
                out.update({"mapped": mv, "unmapped": uv, "raw": blob.strip(), "source": f"ocr_{int(sc)}x"})
                return out
            if (mv is not None or uv is not None) and out.get("mapped") is None and out.get("unmapped") is None:
                out.update({"mapped": mv, "unmapped": uv, "raw": blob.strip(), "source": f"ocr_{int(sc)}x"})
    return out

def _find_map_items(target_pid):
    """Locate the Map Items MDI child (never mistake a #32770 popup for it)."""
    w = find_window_matching(target_pid, "Map Items")
    if w and win32gui.GetClassName(w) == "#32770":
        return 0
    return w

def resolve_map_window(target_pid, map_win=None, reopen=True):
    """Return a LIVE Map Items handle.

    Samarth recreates the Map Items form after import / AUTO Map, so a handle kept
    from an earlier step can die (Win32 error 1400 'Invalid window handle').
    Re-find it by title, and re-open the screen once if it is gone.
    """
    if map_win and window_alive(map_win):
        return map_win
    fresh = _find_map_items(target_pid)
    if fresh:
        return fresh
    if reopen:
        reopened, _err = open_map_items_with_retry(target_pid, find_mdi(target_pid), attempts=2)
        if reopened:
            return reopened
    return 0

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
        pr = handle_map_prompt_popups(target_pid, rounds=1)
        if pr.get("handled"):
            # Map Items opens by itself once the prompt is answered; give it a moment.
            prompt_deadline = time.time() + 2.5
            while time.time() < prompt_deadline:
                time.sleep(0.08)
                map_win = _find_map_items(target_pid)
                if map_win:
                    return map_win, ""
        if get_popups(target_pid):
            dismiss_error_popups(target_pid)
            if get_popups(target_pid):
                last_err = "popup blocked menu post: " + json.dumps(get_popups(target_pid))
                continue
        bring_to_front(mdi)
        post_menu(mdi, MENU_IDS["map-items"])
        probe_deadline = time.time() + 2.0
        while time.time() < probe_deadline:
            time.sleep(0.08)
            map_win = _find_map_items(target_pid)
            if map_win:
                return map_win, ""
        last_err = f"Map Items window not found after menu attempt {attempt}"
    return 0, last_err or f"Map Items window not found after {attempts} attempts."

def _map_grid_layout(map_win, retries=3):
    """OCR the Map Items DataGrid and derive column x-ranges from its header row.

    Header sanity check first: OCR reads raw screen pixels, so a modal or a sibling
    MDI child covering the grid returns *that* window's text. Only words containing
    the known Map Items header markers are trusted; otherwise the child is re-raised
    and OCR retried. Returns None (with err) when sanity never passes — never silently
    maps nothing.
    """
    err = "DataGridWndClass not found on Map Items form"
    dg = None
    for _ in range(max(1, retries)):
        if not window_alive(map_win):
            return {"err": "Map Items window closed during grid read"}
        try:
            kids = enum_children(map_win)
            dg = next((k for k in kids if k["cls"] == "DataGridWndClass"), None)
            if not dg:
                err = "DataGridWndClass not found on Map Items form"
                time.sleep(0.2)
                continue
            raise_mdi_child(map_win)
            dl, dt, dr, db = win32gui.GetWindowRect(dg["hwnd"])
        except Exception as exc:
            err = f"Map Items grid unavailable: {exc}"
            time.sleep(0.2)
            continue
        words = ocr_window_words(dg["hwnd"])
        if not words:
            err = "grid OCR returned no words"
            continue
        header_words = [w for w in words if w["y"] < dt + 27]  # two header lines: ~y181 & y194
        header_blob = " ".join(w["text"].lower() for w in header_words)
        hits = sum(1 for m in GRID_HEADER_MARKERS if m in header_blob)
        has_core = all(m in header_blob for m in ("supp", "our", "desc"))
        if hits < 4 and not has_core:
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
                    if i + 1 < len(cells):
                        right = cells[i + 1]["left"] - 2
                    else:
                        right = max(c["left"] + 30, dr)
                    return (max(dl, c["left"] - 3), max(c["left"] + 8, right))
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
        # Clamp every ordered column's right edge so narrow/OCR-dropped headers never bleed.
        col_order = ("supp_code", "supp_desc", "supp_pack", "our_code", "our_desc", "our_pack")
        for idx, cname in enumerate(col_order[:-1]):
            nxt_name = col_order[idx + 1]
            if cols.get(cname) and cols.get(nxt_name) and cols[cname][1] >= cols[nxt_name][0]:
                cols[cname] = (cols[cname][0], max(cols[cname][0] + 8, cols[nxt_name][0] - 2))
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
            code_blank = bool(re.fullmatch(r"[0OoDQ]*", our_code.strip() or ""))
            # Unmapped row = Our Code is 0/blank (or no nonzero digit when navy OCR garbles 0), Our Description & Packing empty.
            unmapped = bool(supp) and not our_desc.strip() and not our_pack.strip() and (code_blank or not re.search(r"[1-9]", our_code))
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

def _snapshot_dialog_handles(target_pid):
    """Snapshot top-level and MDI-child handles before opening a row's lookup dialog."""
    handles = set(enum_all_top_windows(target_pid))
    mdi = find_mdi(target_pid)
    if mdi:
        handles.update(k["hwnd"] for k in enum_children(mdi))
    return handles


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
            if is_fresh_dialog(w, before_wins) and w != map_win and win32gui.GetClassName(w) != "#32770":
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
                if not is_fresh_dialog(c["hwnd"], before_wins) or c["hwnd"] == map_win or c["cls"] not in ("ThunderRT6FormDC", "ThunderRT6Form"):
                    continue
                t = (c["text"] or "").lower()
                if any(n in t for n in ("map item", "map ite", "select item", "item help")):
                    return c["hwnd"]
        time.sleep(0.25)
    return 0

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
    try:
        gl, gt, gr, gb = win32gui.GetWindowRect(grid["hwnd"])
    except Exception:
        return [], 0, pk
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

def _quit_map_items(target_pid, map_win):
    """Close the current Map Items screen (Quit) and answer any save/confirm prompt with No/OK."""
    if not map_win or _find_map_items(target_pid) != map_win:
        return False
    try:
        kids = enum_children(map_win)
    except Exception:
        kids = []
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
    def _find_button():
        try:
            mk_ids = enum_children(map_win)
        except Exception:
            mk_ids = []
        return next(
            (k for k in mk_ids if k["cls"] == "ThunderRT6CommandButton"
             and k["text"].replace("&", "").strip().lower() == "find"),
            None,
        )

    find_btn = _find_button()
    if not find_btn or not find_btn["enabled"]:
        out["error"] = "&Find button missing/disabled on Map Items"
        return out
    picker = 0
    for try_find in range(2):
        # Re-read the button every attempt: Samarth can recreate the form (stale hwnd).
        find_btn = _find_button() or find_btn
        if not window_alive(map_win) or not window_alive(find_btn["hwnd"]):
            map_win = resolve_map_window(target_pid, map_win, reopen=False)
            out["map_win"] = int(map_win) if map_win else 0
            if not map_win:
                out["error"] = "Map Items closed before &Find could be clicked"
                return out
            find_btn = _find_button()
            if not find_btn:
                out["error"] = "&Find button missing/disabled on Map Items"
                return out
        dismiss_error_popups(target_pid)
        mdi0 = find_mdi(target_pid)
        if mdi0:
            bring_to_front(mdi0)
        raise_mdi_child(map_win)
        time.sleep(0.12)
        if try_find == 0:
            _real_click(find_btn["hwnd"])
        else:
            post_click(find_btn["hwnd"])
            time.sleep(0.12)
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
    def quit_picker():
        # Re-resolve the picker and its Quit child at click time; never use a stale
        # button handle that could now belong to the Map Items screen.
        if _find_bill_picker(target_pid) != picker or not window_alive(picker):
            return False
        current = next(
            (k for k in enum_children(picker)
             if k["cls"] == "ThunderRT6CommandButton" and "quit" in k["text"].replace("&", "").lower()),
            None,
        )
        if not current or not current["enabled"] or win32gui.GetParent(current["hwnd"]) != picker:
            return False
        _real_click(current["hwnd"])
        return True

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
        try:
            bl, bt, br, bb = win32gui.GetWindowRect(bill_box["hwnd"])
        except Exception:
            return False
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
        if quit_picker():
            time.sleep(0.4)
        out["error"] = (f"bill {bill_no} not found in picker grid" if bill_no else "picker grid has no rows")
        return out

    out["loaded_row"] = target["text"]
    out["loaded_bill"] = bill_no or target["text"]
    if not grid_hwnd:
        if quit_picker():
            time.sleep(0.4)
        out["error"] = "picker DataGrid not found"
        return out
    try:
        gl, gt, gr, gb = win32gui.GetWindowRect(grid_hwnd)
    except Exception:
        quit_picker()
        out["error"] = "picker grid disappeared before a row could be clicked"
        return out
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
        if quit_picker():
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
        quit_picker()
        out["error"] = "picker modal did not close after Select"
        out["popups"] = get_popups(target_pid)
        return out

    time.sleep(0.7)
    try:
        mk = enum_children(map_win)
    except Exception:
        mk = []
    enabled_map_btns = [
        k["text"] for k in mk
        if k["cls"] == "ThunderRT6CommandButton" and k["enabled"]
        and any(t in k["text"].replace("&", "").lower() for t in ("auto map", "manual map"))
    ]
    if not enabled_map_btns:
        out["error"] = "Map Items grid did not populate (AUTO/Manual Map still disabled)"
    return out

def _ocr_skeleton(text):
    """Map common 8pt VB6 DataGrid OCR lookalikes onto a canonical skeleton.

    Used ONLY when reading OCR pixels inside the Map Item code dialog (never for
    Item Master creation/dedup). Handles D/O/Q/0, I/L/1, S/5, B/8 and glued
    pack+dosage suffixes like 'TEXAKINOTAB' -> 'TEXAK1N0' and
    'SZETALO PLUS 10TAB' -> '5ZETA10P1U5'.
    """
    s = str(text or "").upper()
    s = re.sub(r"\s*[\[(]\s*F\s*[\])]\s*$", "", s)
    s = re.sub(r"\(\s*\d{1,3}\s*(?:TABS?|CAPS?|TABLETS?|CAPSULES?|T|C|S)?\s*\)", " ", s)
    s = re.sub(r"\b\d{1,3}(?:TABLETS?|TABS?|CAPSULES?|CAPS?|T|C|S)\b", " ", s)
    s = re.sub(r"(?<=[A-Z])\.?4(?=[A-Z])", "A", s)
    s = re.sub(r"[^A-Z0-9]+", "", s)
    s = re.sub(r"(?<!J)(?:TABLETS|TABLET|TABS|TAB|CAPSULES|CAPSULE|CAPS|CAP|SYRUP|SYP|INJECTION|INJ|CREAM|OINTMENT|OINT|LOTION|EYEDROPS|EYEDROP|DROPS|DROP|GEL|NASAL|SPRAY|SPR|SUSPENSION|SUSP|SOLUTION|SOLN|SACHET|LIQUID|LIQ|POWDER|PWD)$", "", s)
    s = re.sub(r"(?<=\d)MG$", "", s)
    return s.translate(str.maketrans({"D": "0", "O": "0", "Q": "0", "I": "1", "L": "1", "S": "5", "B": "8"}))

def _ocr_row_matches(supp_desc, supp_pack, cand_desc, cand_pack):
    """True when an 8pt OCR'd DataGrid row matches the target medicine generically."""
    if not cand_desc:
        return False
    a_sk = _ocr_skeleton(supp_desc)
    b_sk = _ocr_skeleton(cand_desc)
    if len(a_sk) < 4 or len(b_sk) < 4:
        return False
    # Exact match, or singular/plural 'S' ('5' in skeleton) on long brand names only (e.g. EZORB JOINTS vs EZORB JOINT).
    if a_sk != b_sk:
        shorter, longer = (a_sk, b_sk) if len(a_sk) < len(b_sk) else (b_sk, a_sk)
        if not (len(shorter) >= 8 and longer == shorter + "5"):
            return False
    a_p = _parse_med_strict(supp_desc, supp_pack)
    b_p = _parse_med_strict(cand_desc, cand_pack)
    if not _forms_compatible(a_p.get("form", ""), b_p.get("form", "")):
        return False
    # Explicit variant modifiers must agree; a missing/OCR-damaged modifier is
    # not enough evidence to map a different combination (e.g. KETOROL DT vs OT).
    if a_p["mods"] != b_p["mods"]:
        return False
    if a_p["vols"] and b_p["vols"] and a_p["vols"] != b_p["vols"]:
        return False
    if a_p["units"] and b_p["units"] and a_p["units"] != b_p["units"]:
        return False
    if a_p.get("form") in ("tablet", "capsule") and any(v.endswith(("ml", "l")) for v in b_p["vols"]):
        return False
    return True

def _manual_map_scan(dlg_map, supp_desc, supp_pack="", target_code="", target_desc="", debug_rows=None, debug_raw=None, words=None):
    """OCR an open Manual Map dialog and return (best_y, ml) using strict ranking."""
    if not _dialog_still_open(0, dlg_map):
        return None, 0
    try:
        ml, mt, mr, mb = win32gui.GetWindowRect(dlg_map)
    except Exception:
        return None, 0
    cwords = words if words is not None else ocr_window_words(dlg_map)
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

    def _ocr_norm_num_units(txt):
        s = re.sub(r"(?i)g(?:lvl|ivl|lvi|rn|nn)\b", "GM", str(txt or ""))
        s = s.upper()
        return re.sub(
            r"(?<![A-Z0-9])([0-9OILQDB]+)(?=\s*(?:ML|L|GM|G|TAB|TABS|CAP|CAPS|VIAL|AMP|BOT|STRIP|T|C)(?![A-Z0-9]))",
            lambda m: m.group(1).translate(str.maketrans({"I": "1", "L": "1", "O": "0", "Q": "0", "D": "0", "B": "8"})),
            s,
        )

    def _has_vol_or_wt(txt):
        return bool(re.search(r"(?<![A-Z0-9])[0-9OILQDB]+\s*(?:ML|L|GM|G|KG)(?![A-Z0-9])", _ocr_norm_num_units(txt)))

    def _extract_pack_nums(pack_txt, desc_txt=""):
        nums = _pack_num_tokens(_ocr_norm_num_units(pack_txt))
        if not nums and desc_txt:
            nums = [
                m.group(1)
                for m in re.finditer(
                    r"(?<![A-Z0-9])(\d+(?:\.\d+)?)\s*(?:ML|L|GM|G|TAB|TABS|CAP|CAPS|VIAL|AMP|BOT|STRIP)(?![A-Z0-9])",
                    _ocr_norm_num_units(desc_txt),
                )
            ]
        return nums

    # Primary #1 (Supplier Packing) & Primary #2 (Supplier Additional Version/Form)
    s_pack_nums = _extract_pack_nums(supp_pack, supp_desc)
    # The supplier row is the lookup target. A cached Samarth descriptor may be stale
    # and must not veto the requested medicine's explicit form/version.
    s_mods, s_form, s_extra = medicine_variant_signature(supp_desc, supp_pack)
    s_mods, s_extra = set(s_mods), set(s_extra)
    s_parsed = _parse_med_strict(supp_desc, supp_pack)
    s_joined_sk = _ocr_skeleton("".join(s_parsed.get("words_ordered") or []))
    best_score, best_y = -1, None
    from difflib import SequenceMatcher
    for cr in crows:
        if cr is hdr:
            continue
        ws = sorted(cr["words"], key=lambda x: x["x"])
        code_toks = [w["text"] for w in ws if ml + 20 <= w["x"] <= code_end and re.search(r"\d", w["text"])]
        desc_toks = [
            w["text"] for w in ws
            if desc_start <= w["x"] <= desc_end
            and not (w["x"] < desc_start + 18 and w["text"].isdigit() and len(w["text"]) >= 4)
        ]
        pack_toks = [w["text"] for w in ws if pack_start <= w["x"] <= pack_end]
        cand_code = re.sub(
            r"[^0-9]",
            "",
            "".join(code_toks).upper().translate(str.maketrans({"O": "0", "D": "0", "Q": "0", "I": "1", "L": "1", "S": "5", "B": "8"})),
        ).lstrip("0")
        cand_desc = " ".join(desc_toks).strip()
        cand_pack = _ocr_norm_num_units(" ".join(pack_toks).strip()) if pack_toks else ""
        debug_row = None
        if debug_rows is not None and len(debug_rows) < 10:
            debug_row = {"y": cr["y"], "code": cand_code, "desc": cand_desc, "pack": cand_pack}
            debug_rows.append(debug_row)

        cand_desc_norm = _ocr_norm_num_units(cand_desc)
        c_mods, c_form, c_extra = medicine_variant_signature(cand_desc_norm, cand_pack)
        c_mods, c_extra = set(c_mods), set(c_extra)
        c_pack_nums = _extract_pack_nums(cand_pack, cand_desc_norm)

        # --- PRIMARY CHECK #1: PACKING ---
        is_vol_wt = _has_vol_or_wt(supp_pack) or _has_vol_or_wt(supp_desc) or _has_vol_or_wt(cand_pack) or _has_vol_or_wt(cand_desc_norm)
        if is_vol_wt and s_pack_nums and c_pack_nums and c_pack_nums != s_pack_nums:
            if debug_row is not None:
                debug_row["reject"] = "packing_mismatch"
            continue
        exact_or_longer_code = bool(tcode and cand_code and (cand_code == tcode or cand_code.startswith(tcode)))
        if is_vol_wt and s_pack_nums and not c_pack_nums and tcode and not exact_or_longer_code:
            if debug_row is not None:
                debug_row["reject"] = "candidate_pack_missing"
            continue
        pack_exact = bool(s_pack_nums and c_pack_nums and c_pack_nums == s_pack_nums)

        # --- PRIMARY CHECK #2: ADDITIONAL VERSIONS (e.g. PLUS, GEL, ER, SPRAY, ALPHA, BETA) ---
        if not _forms_compatible(s_form, c_form):
            if debug_row is not None:
                debug_row["reject"] = "form_mismatch"
            continue
        if s_mods != c_mods:
            if debug_row is not None:
                debug_row["reject"] = "modifier_mismatch"
            continue
        if s_extra != c_extra and (s_extra or c_extra):
            # Allow space-merged/split brand OCR (e.g. "OVAFLO Q 10" vs "OVAFLOQ 10" / "OVAFLOO 10",
            # "CALCIMAX K2" vs "CALCIMAXK2") when joined brand skeletons match identically.
            c_parsed = _parse_med_strict(cand_desc_norm, cand_pack)
            c_joined_sk = _ocr_skeleton("".join(c_parsed.get("words_ordered") or []))
            same_joined_brand = bool(len(s_joined_sk) >= 4 and s_joined_sk == c_joined_sk)
            # Never confuse distinct variants (e.g. ALPHA vs BETA, PLUS vs plain, CAP vs Q).
            if not (same_joined_brand or (exact_or_longer_code and len(s_extra) == len(c_extra))):
                if debug_row is not None:
                    debug_row["reject"] = "version_words_mismatch"
                continue
        else:
            same_joined_brand = True
        version_exact = bool(s_mods == c_mods and (s_extra == c_extra or same_joined_brand) and (not s_form or not c_form or s_form == c_form))

        # --- SECONDARY CHECKS: Description / OCR skeleton / Target code ---
        use_pack = supp_pack if cand_pack else ""
        desc_matches = bool(cand_desc_norm) and (
            item_matches_strictly(supp_desc, use_pack, cand_desc_norm, cand_pack)
            or (bool(target_desc) and item_matches_strictly(target_desc, use_pack, cand_desc_norm, cand_pack))
            or _ocr_row_matches(supp_desc, use_pack, cand_desc_norm, cand_pack)
            or (bool(target_desc) and _ocr_row_matches(target_desc, use_pack, cand_desc_norm, cand_pack))
        )
        code_hit = bool(
            tcode and cand_code and (
                cand_code == tcode
                or (len(tcode) >= 3 and cand_code.startswith(tcode))
                or (len(cand_code) >= 3 and tcode.startswith(cand_code))
            )
        )
        cand_sk = _ocr_skeleton(cand_desc_norm)
        exact_code_prefix = bool(
            tcode and cand_code == tcode and len(cand_sk) >= 3
            and (
                (bool(target_desc) and _ocr_skeleton(target_desc).startswith(cand_sk))
                or _ocr_skeleton(supp_desc).startswith(cand_sk)
            )
        )
        ocr_close = exact_code_prefix or bool(
            code_hit and cand_desc_norm
            and SequenceMatcher(None, re.sub(r"[^A-Z0-9]", "", supp_desc.upper()), re.sub(r"[^A-Z0-9]", "", cand_desc_norm.upper())).ratio() >= 0.85
        )
        readable_letters = len(re.sub(r"[^A-Za-z]", "", cand_desc_norm)) >= 4
        if readable_letters and not desc_matches and not ocr_close:
            if debug_row is not None:
                debug_row["reject"] = "description_mismatch"
            continue

        score = 0
        # Primary scores first (Packing + Additional Version)
        if pack_exact:
            score += 90
        elif cand_pack == "" and s_pack_nums:
            score -= 10
        if version_exact:
            score += 90
        # Secondary scores (code + text match)
        if desc_matches:
            score += 60
        elif ocr_close:
            score += 45
        if code_hit:
            if cand_code == tcode:
                score += 80
            elif cand_code.startswith(tcode):
                score += 60
            else:
                score += 45
        if debug_row is not None:
            debug_row.update({"score": score, "desc_match": desc_matches, "ocr_close": ocr_close, "code_hit": code_hit, "pack_exact": pack_exact})
        if not (desc_matches or ocr_close or code_hit):
            if debug_row is not None:
                debug_row["reject"] = "no_description_or_code_match"
            continue
        if score > best_score:
            best_score = score
            best_y = cr["y"] + 6
    return best_y, ml

def auto_manual_map_unmapped_rows(target_pid, map_win, plan=None, debug=None, _prev_sig=None, _seen_sigs=None):
    """Find ONLY unmapped rows (Our Code = 0) in Map Items and link strict matches via Enter."""
    map_win = resolve_map_window(target_pid, map_win, reopen=False) or map_win
    if not map_win or not window_alive(map_win):
        return 0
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
    db_lim = layout.get("db")
    todo_rows = []
    skipped_clipped = []
    for r in (layout.get("rows") or []):
        # Never re-map rows that are already mapped (Our Code != 0).
        if not r.get("unmapped"):
            continue
        s_txt = str(r.get("supp_desc") or "").strip()
        # Skip ANY row hugging the bottom 16-20px horizontal scrollbar strip (614..630).
        # Clicking/OCRing there clicks the horizontal scrollbar instead of a medicine row!
        if db_lim and r.get("click_y", 0) >= db_lim - 20:
            skipped_clipped.append((s_txt, r.get("click_y")))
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

    page_sig = tuple(
        (str(r.get("supp_code") or ""), str(r.get("supp_desc") or ""))
        for r in (layout.get("rows") or [])
        if len(str(r.get("supp_desc") or "").strip()) >= 3
    )
    if debug is not None:
        debug["unmapped_rows"] = [(r.get("supp_desc"), r.get("click_y")) for r in todo_rows]
        if skipped_clipped:
            debug["skipped_clipped"] = skipped_clipped
        debug["grid_bottom"] = db_lim
    seen_sigs = set(_seen_sigs or ())
    if page_sig in seen_sigs or (_prev_sig is not None and page_sig == _prev_sig):
        return 0
    seen_sigs.add(page_sig)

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
    unmapped_before = read_map_status(target_pid, map_win).get("unmapped")
    attempts = []
    if debug is not None:
        debug["attempts"] = attempts
    total_todo = len(todo_rows)
    for idx, ur in enumerate(todo_rows, start=1):
      set_overlay_status(f"Mapping item {idx}/{total_todo}: {str(ur.get('supp_desc') or '')[:26]}…")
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
        before_wins = _snapshot_dialog_handles(target_pid)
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
            before_wins = _snapshot_dialog_handles(target_pid)
            win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
            time.sleep(0.05)
            win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
            dlg_map = find_manual_map_dialog(target_pid, map_win, before_wins, timeout=3.0)
        att = {
            "row": ur.get("supp_desc"),
            "search_desc": ur.get("search_desc"),
            "search_pack": ur.get("search_pack"),
            "target_code": ur.get("target_code"),
            "target_desc": ur.get("target_desc"),
            "try": attempt_no + 1,
            "dialog": bool(dlg_map),
        }
        attempts.append(att)
        if not dlg_map:
            try:
                att["new_windows"] = [f"{win32gui.GetClassName(w)}:{safe_get_text(w)}" for w in enum_all_top_windows(target_pid) if w not in before_wins][:8]
            except Exception:
                att["new_windows"] = []
            mdi0 = find_mdi(target_pid)
            att["mdi_forms"] = [f"{k['cls']}:{k['text']}" for k in enum_children(mdi0) if "Form" in k["cls"] or "ListView" in k["cls"]] if mdi0 else []
            att["popups"] = get_popups(target_pid)
            break
        time.sleep(0.25)
        dlg_kids = enum_children(dlg_map)
        dlg_classes = sorted(set(k["cls"] for k in dlg_kids))
        if not any(c in dlg_classes for c in ("DataGridWndClass", "ListView20WndClass", "ThunderRT6TextBox")):
            # Re-poll briefly: VB6 sometimes creates DataGridWndClass a moment after the dialog frame.
            for _ in range(4):
                time.sleep(0.15)
                dlg_kids = enum_children(dlg_map)
                dlg_classes = sorted(set(k["cls"] for k in dlg_kids))
                if any(c in dlg_classes for c in ("DataGridWndClass", "ListView20WndClass", "ThunderRT6TextBox")):
                    break
        att["title"] = safe_get_text(dlg_map)
        att["classes"] = dlg_classes
        # If Samarth genuinely popped a Yes/No/OK prompt instead of a DataGrid/ListView (e.g. no match found),
        # dismiss it safely via No/Cancel/OK immediately — never OCR or WM_CLOSE it (prevents Time Lapsed/crash).
        if not any(c in dlg_classes for c in ("DataGridWndClass", "ListView20WndClass", "ThunderRT6TextBox")):
            no_btn = next(
                (k for k in dlg_kids if k["cls"] in ("ThunderRT6CommandButton", "Button")
                 and k["text"].replace("&", "").strip().upper() in ("NO", "CANCEL", "OK")),
                None,
            )
            if no_btn:
                post_click(no_btn["hwnd"])
                time.sleep(0.25)
                att["skipped_no_grid"] = True
                att["dismissed_btn"] = no_btn["text"]
                break
            dismiss_error_popups(target_pid)
            time.sleep(0.15)
            win32api.PostMessage(dlg_map, win32con.WM_CLOSE, 0, 0)
            time.sleep(0.25)
            att["skipped_no_grid"] = True
            att["dismissed_btn"] = "OK_CLOSE"
            break

        s_desc, s_pack = ur["search_desc"], ur["search_pack"]
        t_code, t_desc = ur.get("target_code", ""), ur.get("target_desc", "")
        ocr_rows = []
        raw_words = []
        # Fast path: if dialog has a native Win32 ListView20WndClass, match exact text (<10ms, 0% OCR error!) first.
        lv_fast = next((k for k in enum_children(dlg_map) if k["cls"] == "ListView20WndClass"), None)
        best_y, ml = None, 0
        if lv_fast and user32.IsWindow(lv_fast["hwnd"]):
            cnt_f = win32api.SendMessage(lv_fast["hwnd"], LVM_GETITEMCOUNT, 0, 0)
            for idx in range(min(cnt_f, 30)):
                c0 = lv_item_text(lv_fast["hwnd"], idx, 0)
                c1 = lv_item_text(lv_fast["hwnd"], idx, 1)
                c2 = lv_item_text(lv_fast["hwnd"], idx, 2)
                if item_matches_strictly(s_desc, s_pack if c2 else "", c1 or c0, c2):
                    try:
                        win32api.SendMessage(lv_fast["hwnd"], 0x1013, int(idx), 0)  # LVM_ENSUREVISIBLE
                        top_idx = int(win32api.SendMessage(lv_fast["hwnd"], 0x1027, 0, 0))  # LVM_GETTOPINDEX
                    except Exception:
                        top_idx = 0
                    ll, lt, lr, lb = win32gui.GetWindowRect(lv_fast["hwnd"])
                    best_y, ml = visible_row_y(lt, idx, top_idx), ll
                    att["fast_lv_match"] = f"{c0} | {c1} | {c2}"
                    break
        if best_y is None:
            best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc, debug_rows=ocr_rows, debug_raw=raw_words)
        if best_y is None and _dialog_still_open(target_pid, dlg_map):
            # The "Map Item code" dialog is a dense 8pt DataGrid. Native OCR
            # sometimes drops a whole row (e.g. HIFENAC P, DOLO 650, TOFADOZ 5MG), so
            # retry just the grid rect upscaled 2x and then 3x — that reliably reads every row.
            dg_dlg = next((k for k in enum_children(dlg_map) if k["cls"] == "DataGridWndClass"), None)
            if dg_dlg and not lv_fast:
                try:
                    gl, gt, gr, gb = win32gui.GetWindowRect(dg_dlg["hwnd"])
                except Exception:
                    gl = gt = gr = gb = 0
                if gr > gl and gb > gt:
                    for ocr_scale in (2.0, 3.0):
                        if not _dialog_still_open(target_pid, dlg_map):
                            break
                        try:
                            hi_words = ocr_screen_rect(gl, gt, gr, gb, scale=ocr_scale)
                        except Exception:
                            hi_words = []
                        if hi_words:
                            scan_rows = []
                            best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc, debug_rows=scan_rows, words=hi_words)
                            if scan_rows:
                                att[f"ocr_rows_{int(ocr_scale)}x"] = scan_rows
                            if best_y is not None:
                                att["scan_source"] = f"grid_ocr_{int(ocr_scale)}x"
                                break
        if not ocr_rows and best_y is None and _dialog_still_open(target_pid, dlg_map):
            time.sleep(0.35)
            best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc, debug_rows=ocr_rows, debug_raw=raw_words)
        if not ocr_rows and _dialog_still_open(target_pid, dlg_map):
            try:
                att["dlg_rect"] = list(win32gui.GetWindowRect(dlg_map))
                att["raw_words"] = raw_words
                att["ocr_err"] = win32_ui.get_last_ocr_err()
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
                for q in _map_dialog_queries(s_desc)[:3]:
                    if not _dialog_still_open(target_pid, dlg_map) or not user32.IsWindow(tb["hwnd"]):
                        break
                    bring_to_front(dlg_map)
                    l, t, r, b = win32gui.GetWindowRect(tb["hwnd"])
                    _click_at((l + r) // 2, (t + b) // 2)
                    safe_set_text(tb["hwnd"], q)
                    time.sleep(0.08)
                    win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                    win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                    time.sleep(0.35)
                    if not _dialog_still_open(target_pid, dlg_map):
                        break
                    # Check exact native Win32 ListView text FIRST before slow OCR.
                    lv0 = next((k for k in enum_children(dlg_map) if k["cls"] == "ListView20WndClass"), None)
                    if lv0 and user32.IsWindow(lv0["hwnd"]):
                        cnt0 = win32api.SendMessage(lv0["hwnd"], LVM_GETITEMCOUNT, 0, 0)
                        for idx in range(min(cnt0, 20)):
                            c0 = lv_item_text(lv0["hwnd"], idx, 0)
                            c1 = lv_item_text(lv0["hwnd"], idx, 1)
                            c2 = lv_item_text(lv0["hwnd"], idx, 2)
                            if item_matches_strictly(s_desc, s_pack if c2 else "", c1 or c0, c2):
                                ll, lt, lr, lb = win32gui.GetWindowRect(lv0["hwnd"])
                                _click_at(ll + 120, lt + 26 + idx * 18)
                                time.sleep(0.10)
                                win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                                win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                                time.sleep(0.35)
                                break
                        if not _dialog_still_open(target_pid, dlg_map):
                            break
                    best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc)
                    if best_y is not None:
                        break
            else:
                # Plain Map Item code DataGrid with no search box: page down until a match or no movement.
                page_rows = []
                _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc, debug_rows=page_rows)
                page_sig = tuple((r.get("code"), r.get("desc"), r.get("pack")) for r in page_rows)
                seen_pages = {page_sig}
                while _dialog_still_open(target_pid, dlg_map):
                    bring_to_front(dlg_map)
                    win32api.keybd_event(win32con.VK_NEXT, 0, 0, 0)
                    time.sleep(0.05)
                    win32api.keybd_event(win32con.VK_NEXT, 0, win32con.KEYEVENTF_KEYUP, 0)
                    time.sleep(0.3)
                    page_rows = []
                    best_y, ml = _manual_map_scan(dlg_map, s_desc, s_pack, t_code, t_desc, debug_rows=page_rows)
                    next_sig = tuple((r.get("code"), r.get("desc"), r.get("pack")) for r in page_rows)
                    if best_y is not None or not _should_continue_grid_scan(1, bool(next_sig and next_sig != page_sig), next_sig, seen_pages):
                        break
                    seen_pages.add(next_sig)
                    page_sig = next_sig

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
                # Fast banner check first: avoids full-grid OCR and false retries on navy-highlighted rows.
                st_after = read_map_status(target_pid, map_win)
                unmapped_after = st_after.get("unmapped")
                banner_dropped = (
                    unmapped_after is not None
                    and (unmapped_after == 0 or (unmapped_before is not None and unmapped_after < unmapped_before))
                )
                if banner_dropped and best_y is not None:
                    unmapped_before = unmapped_after
                    att["verified_via"] = "banner_drop"
                    att["unmapped_after"] = unmapped_after
                    att["chose_wrong"] = False
                    mapped_count += 1
                    break
                # Fallback full-grid check only if banner count did not drop (or dialog closed without strict pick).
                ver = _map_grid_layout(map_win, retries=1)
                row_now = next((r2 for r2 in (ver.get("rows") or []) if abs(r2["click_y"] - ur["click_y"]) <= 8), None) if not ver.get("err") else None
                chose_wrong = bool(row_now and (row_now.get("unmapped") or _row_needs_remap(row_now, {"description": s_desc, "packing": s_pack, "samarth_code": t_code})))
                att["verified_via"] = "grid"
                att["verified_our_desc"] = row_now.get("our_desc") if row_now else None
                att["chose_wrong"] = chose_wrong
                if row_now is not None and not chose_wrong:
                    if unmapped_after is not None:
                        unmapped_before = unmapped_after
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
    # Multi-page auto-scroll only when Samarth shows a visible, enabled vertical
    # ScrollBar. Never send WM_VSCROLL to an MSDATGRD.OCX grid without one —
    # VB6's MSDATGRD.OCX crashes with 0xc0000005 if sent raw WM_VSCROLL with no active scrollbar.
    st_end = read_map_status(target_pid, map_win)
    rem = st_end.get("unmapped")
    if rem is not None and rem > 0:
        dg, vsb = _find_grid_vsb(map_win)
        if not (dg and vsb and user32.IsWindow(vsb["hwnd"])):
            if debug is not None:
                debug["scroll_stop_reason"] = "no_active_vertical_scrollbar"
            return mapped_count
        set_overlay_status(f"Scrolling Samarth grid for {rem} more item(s)…")
        raise_mdi_child(map_win)
        scroll_info = {
            "page": len(seen_sigs),
            "rem": rem,
            "mapped_on_page": mapped_count,
            "dg_hwnd": dg["hwnd"],
            "dg_rect": list(win32gui.GetWindowRect(dg["hwnd"])),
            "vsb_found": True,
            "vsb_hwnd": vsb["hwnd"],
            "vsb_rect": list(win32gui.GetWindowRect(vsb["hwnd"])),
            "before_first": list(page_sig[0]) if page_sig else None,
            "before_last": list(page_sig[-1]) if page_sig else None,
            "methods": [],
        }
        def _sig_now():
            lay2 = _map_grid_layout(map_win, retries=1)
            if lay2.get("err"):
                return page_sig
            return tuple(
                (str(r.get("supp_code") or ""), str(r.get("supp_desc") or ""))
                for r in (lay2.get("rows") or [])
                if len(str(r.get("supp_desc") or "").strip()) >= 3
            )
        moved = False
        after_sig = page_sig
        # 1. Native Win32 SB_PAGEDOWN (3) on the DataGrid owning the active scrollbar
        win32api.SendMessage(dg["hwnd"], 0x0115, 3, vsb["hwnd"])
        time.sleep(0.2)
        scroll_info["methods"].append("wm_vscroll_vsb")
        after_sig = _sig_now()
        moved = (after_sig != page_sig)
        if not moved:
            # 2. Click lower half of the Samarth vertical scrollbar track (below thumb)
            sl, st, sr, sb = win32gui.GetWindowRect(vsb["hwnd"])
            _click_at((sl + sr) // 2, st + int((sb - st) * 0.82))
            time.sleep(0.25)
            scroll_info["methods"].append("click_vsb_track")
            after_sig = _sig_now()
            moved = (after_sig != page_sig)
        scroll_info["moved"] = moved
        scroll_info["after_first"] = list(after_sig[0]) if after_sig else None
        scroll_info["after_last"] = list(after_sig[-1]) if after_sig else None
        if debug is not None:
            debug.setdefault("scroll_debug", []).append(scroll_info)
        if _should_continue_grid_scan(rem, moved, after_sig, seen_sigs):
            sub_debug = {} if debug is not None else None
            mapped_count += auto_manual_map_unmapped_rows(target_pid, map_win, plan=plan, debug=sub_debug, _prev_sig=page_sig, _seen_sigs=seen_sigs)
            if debug is not None and sub_debug:
                debug.setdefault("pages", []).append(sub_debug)
        elif debug is not None:
            scroll_info["stop_reason"] = "scroll_did_not_advance" if not moved else "repeated_page"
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
        time.sleep(0.12)
        # Prompt may be a #32770 dialog OR a VB6 modal form — find_message_boxes sees both.
        pr = handle_map_prompt_popups(target_pid, rounds=1)
        popups = get_popups(target_pid)
        if pr.get("handled") or popups:
            quiet_ticks = 0
            saw_prompt = True
            if any(_is_fatal_popup(p) for p in popups):
                break
            if popups:
                dismiss_error_popups(target_pid)
            continue
        quiet_ticks += 1
        # Once the prompt was answered, 0.75s of quiet is enough; before it appears, 2s.
        if saw_prompt and quiet_ticks >= 6:
            break
        if not saw_prompt and quiet_ticks >= 16:
            break
    return True

def _should_continue_grid_scan(remaining, page_moved, page_sig, seen_sigs):
    """Continue only while Samarth reports work and scrolling reaches a new page."""
    return bool(remaining and remaining > 0 and page_moved and page_sig and page_sig not in seen_sigs)


def _collect_grid_unmapped_rows(rows, db_lim=None):
    """Extract readable unmapped rows from a single OCR'd grid page, skipping clipped bottom edge."""
    clean = []
    for r in (rows or []):
        s_txt = str(r.get("supp_desc") or "").strip()
        if not s_txt or len(re.sub(r"[^A-Za-z]", "", s_txt)) < 4:
            continue
        if db_lim and r.get("click_y", 0) >= db_lim - 16:
            continue
        our_empty = not str(r.get("our_desc") or "").strip() and not str(r.get("our_pack") or "").strip()
        our_code = str(r.get("our_code") or "").strip()
        if r.get("unmapped") or (our_empty and not re.search(r"[1-9]", our_code)):
            clean.append(r)
    return clean

def _find_grid_vsb(map_win):
    kids_m = enum_children(map_win)
    dg = next((k for k in kids_m if k["cls"] == "DataGridWndClass"), None)
    dg_kids = enum_children(dg["hwnd"]) if dg else kids_m
    def _is_active_vsb(k):
        return (
            k["cls"] == "ScrollBar"
            and k.get("height", 0) > k.get("width", 0) * 2
            and user32.IsWindow(k["hwnd"])
            and user32.IsWindowVisible(k["hwnd"])
            and user32.IsWindowEnabled(k["hwnd"])
        )
    vsb = next((k for k in dg_kids if _is_active_vsb(k)), None)
    if not vsb:
        vsb = next((k for k in kids_m if _is_active_vsb(k)), None)
    return dg, vsb

def _send_grid_vscroll(map_win, sb_code):
    """Send Win32 WM_VSCROLL ONLY when Samarth's DataGrid has a visible, enabled vertical ScrollBar."""
    dg, vsb = _find_grid_vsb(map_win)
    if not (dg and vsb):
        return False
    raise_mdi_child(map_win)
    win32api.SendMessage(dg["hwnd"], 0x0115, sb_code, vsb["hwnd"])
    time.sleep(0.25)
    return True

def ensure_masters_for_unmapped_rows(target_pid, plan, map_win):
    """Create Item/Company Masters for unmapped Map Items rows across ALL grid pages, then run AUTO Map again."""
    zero = {"ok": True, "action": "ensure-masters", "companies_created": 0, "items_created": 0, "companies": [], "items": [], "warnings": [], "popups": []}
    if not plan:
        return {**zero, "ok": False, "error": "No master plan was supplied for the import."}
    set_overlay_status("Reading unmapped rows in Samarth…")
    map_win = resolve_map_window(target_pid, map_win, reopen=False) or map_win
    st = read_map_status(target_pid, map_win)
    banner_unmapped = st.get("unmapped")
    layout = _map_grid_layout(map_win) if map_win else {"err": "Map Items window is not open"}
    unmapped_rows = []
    seen_keys = set()
    def _add_page_rows(lay):
        for r in _collect_grid_unmapped_rows(lay.get("rows") or [], lay.get("db")):
            rk = (re.sub(r"[^A-Z0-9]", "", str(r.get("supp_code") or "").upper()), _norm_grid_key(r.get("supp_desc")))
            if rk not in seen_keys:
                seen_keys.add(rk)
                unmapped_rows.append(r)
    def _lay_sig(lay):
        return tuple(
            (str(r.get("supp_code") or ""), str(r.get("supp_desc") or ""))
            for r in (lay.get("rows") or [])
            if len(str(r.get("supp_desc") or "").strip()) >= 3
        )
    if not layout.get("err"):
        _add_page_rows(layout)
        prev_sig = _lay_sig(layout)
        # Multi-page scan: if banner shows more unmapped rows than seen so far, scroll Samarth's scrollbar.
        if map_win and (banner_unmapped is None or len(unmapped_rows) < banner_unmapped):
            _, vsb = _find_grid_vsb(map_win)
            if vsb:
                # Start from the top so we don't miss rows if the grid was left scrolled partway down.
                _send_grid_vscroll(map_win, 6)  # SB_TOP
                top_lay = _map_grid_layout(map_win, retries=1)
                if not top_lay.get("err"):
                    _add_page_rows(top_lay)
                    prev_sig = _lay_sig(top_lay)
                seen_page_sigs = {prev_sig}
                while banner_unmapped is None or len(unmapped_rows) < banner_unmapped:
                    _send_grid_vscroll(map_win, 3)  # SB_PAGEDOWN
                    nxt_lay = _map_grid_layout(map_win, retries=1)
                    if nxt_lay.get("err"):
                        break
                    nxt_sig = _lay_sig(nxt_lay)
                    if nxt_sig == prev_sig or nxt_sig in seen_page_sigs:
                        break
                    seen_page_sigs.add(nxt_sig)
                    _add_page_rows(nxt_lay)
                    prev_sig = nxt_sig
                # Return cleanly to top before master creation / AUTO Map.
                _send_grid_vscroll(map_win, 6)  # SB_TOP
    if not unmapped_rows:
        if banner_unmapped == 0 or (banner_unmapped is None and not layout.get("err")):
            return {**zero, "unmapped_remaining": 0}
        if banner_unmapped is None:
            return {**zero, "ok": False, "error": f"Could not read unmapped rows from Map Items grid: {layout.get('err')}", "unmapped_remaining": None}
        return {**zero, "ok": False, "error": f"Map Items shows {banner_unmapped} unmapped row(s), but grid OCR did not capture them.", "unmapped_remaining": banner_unmapped}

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
            b_key = (_norm_grid_key(best.get("description")), _norm_grid_key(best.get("packing")))
            c_code = str(best.get("cached_samarth_code") or "").strip()
            c_desc = str(best.get("cached_samarth_desc") or "").strip()
            if c_code and c_desc and item_matches_strictly(best.get("description"), "", c_desc, ""):
                best["samarth_code"] = c_code
                best["samarth_desc"] = c_desc
                if all(b_key != (_norm_grid_key(x.get("description")), _norm_grid_key(x.get("packing"))) for x in cached_items):
                    cached_items.append({"description": best.get("description"), "packing": best.get("packing"), "status": "cached", "samarth_code": c_code, "samarth_desc": c_desc})
            elif all(b_key != (_norm_grid_key(x.get("description")), _norm_grid_key(x.get("packing"))) for x in needed_items):
                needed_items.append(best)
        else:
            unresolved.append(f"{row.get('supp_code')} / {row.get('supp_desc')}")
    if not needed_items and not cached_items:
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
    try:
        res = handle_ensure_masters(target_pid, sub_plan, commit=True)
    except Exception as exc:
        res = {**zero, "ok": False, "error": f"Master creation failed: {type(exc).__name__}: {exc}"}
    if cached_items:
        res["items"] = cached_items + list(res.get("items") or [])
        res["cached_skipped"] = len(cached_items)
    if unresolved:
        res["unresolved_rows"] = unresolved
        res["warnings"] = list(res.get("warnings") or []) + [f"Unresolved unmapped row(s): {'; '.join(unresolved[:5])}"]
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
    reopened_map = False
    if newer:
        map_win = newer
    else:
        reopened, _ = open_map_items_with_retry(target_pid, find_mdi(target_pid))
        if reopened:
            map_win = reopened
            reopened_map = True
    if map_win and res.get("items_created", 0) > 0:
        bill_no_reload = str(plan.get("bill_no") or "").strip()
        if reopened_map and bill_no_reload:
            load_out = load_map_bill(target_pid, map_win, bill_no_reload)
            if load_out.get("map_win"):
                map_win = load_out["map_win"]
        time.sleep(0.5)
        click_auto_map(target_pid, map_win)
    return res
