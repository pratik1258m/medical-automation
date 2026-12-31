"""Supplier, Company, and Item Master lookup and creation in Samarth."""
import json
import re
import time

from .overlay import set_overlay_status
from .listview_geometry import visible_row_y
from . import win32_ui
from .win32_ui import (
    LVM_GETITEMCOUNT,
    MENU_IDS,
    bring_to_front,
    close_modal_form,
    dismiss_error_popups,
    ensure_no_modal_open,
    enum_children,
    enum_top_windows,
    find_mdi,
    find_modal_forms,
    find_window_matching,
    get_combo_items,
    get_import_fields,
    get_max_len,
    get_popups,
    lv_item_text,
    ocr_window_words,
    post_click,
    post_menu,
    relative_controls,
    safe_get_text,
    safe_set_text,
    select_combo_item,
    set_vb6_lookup_box,
    user32,
    win32api,
    win32con,
    win32gui,
)
from .matching import (
    _as_mrp,
    _brand_plausible,
    _company_matches_smart,
    _norm_company_tokens,
    _norm_item_key,
    _parse_med_strict,
    _item_lookup_failure,
    gen_company_code,
    is_proper_company_name,
    item_matches_strictly,
)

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

def select_generic_group_via_f1(target_pid, form, gen_hwnd, generic_name):
    """Select the matching salt/generic composition in Item Master's Generic Group via F1 Help."""
    target = str(generic_name or "").strip().upper()
    if not target or not gen_hwnd:
        return ""
    tokens = [t for t in re.split(r"[^A-Z0-9]+", target) if len(t) >= 3]
    if not tokens:
        return ""
    queries = [target]
    if tokens[0] != target:
        queries.append(tokens[0])

    bring_to_front(form)
    l, t, r, b = win32gui.GetWindowRect(gen_hwnd)
    win32api.SetCursorPos(((l + r) // 2, (t + b) // 2))
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    time.sleep(0.08)
    safe_set_text(gen_hwnd, "")
    before = set(enum_top_windows(target_pid))
    win32api.keybd_event(win32con.VK_F1, 0, 0, 0)
    win32api.keybd_event(win32con.VK_F1, 0, win32con.KEYEVENTF_KEYUP, 0)
    popup = 0
    for _ in range(10):
        time.sleep(0.18)
        new_wins = [w for w in enum_top_windows(target_pid) if w not in before]
        if new_wins:
            popup = new_wins[0]
            break
    if not popup:
        return ""

    chosen = ""
    for q in queries:
        if not win32gui.IsWindow(popup):
            break
        pk = enum_children(popup)
        boxes = [k for k in pk if k["cls"] == "ThunderRT6TextBox"]
        lv = next((k for k in pk if k["cls"] == "ListView20WndClass"), None)
        if len(boxes) >= 2 and lv:
            safe_set_text(boxes[1]["hwnd"], q)
            win32api.PostMessage(boxes[1]["hwnd"], win32con.WM_KEYDOWN, win32con.VK_RETURN, 0)
            win32api.PostMessage(boxes[1]["hwnd"], win32con.WM_KEYUP, win32con.VK_RETURN, 0)
            prev_cnt = -1
            for tick in range(8):
                time.sleep(0.12)
                try:
                    cnt = int(win32api.SendMessage(lv["hwnd"], LVM_GETITEMCOUNT, 0, 0))
                except Exception:
                    cnt = 0
                if cnt > 0 and cnt == prev_cnt and tick >= 2:
                    break
                prev_cnt = cnt
            rows = _lv_help_rows(lv["hwnd"], limit=25)
            # Prefer exact match on full target, else best prefix/first-salt match
            hit = next((row for row in rows if row["desc"].strip().upper() == target), None)
            if not hit:
                hit = next((row for row in rows if tokens[0] in row["desc"].strip().upper()), None)
            if hit:
                ll, lt, lr, lb = win32gui.GetWindowRect(lv["hwnd"])
                win32api.SetCursorPos((ll + 100, lt + 26 + hit["idx"] * 18))
                win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
                win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
                time.sleep(0.12)
                win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
                win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
                time.sleep(0.3)
                chosen = hit["desc"].strip().upper()
                break

    if win32gui.IsWindow(popup):
        pk = enum_children(popup)
        qbtn = next((k for k in pk if k["cls"] == "ThunderRT6CommandButton" and "quit" in k["text"].lower()), None)
        if qbtn:
            post_click(qbtn["hwnd"])
        else:
            win32api.PostMessage(popup, win32con.WM_CLOSE, 0, 0)
        time.sleep(0.2)
    return chosen

def handle_create_item(target_pid, desc, item_type, category, manufacturer, company_code, packing, commit=False, bill_rate=0, mrp=0, hsn_code="", igst_per=0, sgst_per=0, cgst_per=0, generic_group=""):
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
    # Locate Generic Group (row 4, right between Category Code and Company Code — DPI-independent)
    cat_y = fields["category_code"]["ry"] if fields["category_code"] else (ay + 49)
    comp_y = fields["company_code"]["ry"] if fields["company_code"] else (ay + 116)
    left_between = sorted([b for b in boxes if abs(b["rx"] - ax) <= 18 and (cat_y + 8) < b["ry"] < (comp_y - 8)], key=lambda b: b["ry"])
    if left_between:
        fields["generic_group"] = left_between[0]
    # Locate Location, Bill Rate, Sales Rate, M.R.P. by left-column order below Company (DPI-independent)
    left_below = sorted([b for b in boxes if abs(b["rx"] - ax) <= 18 and b["ry"] > comp_y + 8], key=lambda b: b["ry"])
    if len(left_below) >= 4:
        fields["bill_rate"] = left_below[1]
        fields["sales_rate"] = left_below[2]
        fields["mrp"] = left_below[3]
    item_type_combo = combos[0] if combos else None
    item_type_options = get_combo_items(item_type_combo["hwnd"]) if item_type_combo else []
    selected_item_type = ""
    saved = False
    created_code = ""
    failure_popups = []

    if commit:
        dismiss_error_popups(target_pid)
        new_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "new"), None)
        if new_btn:
            post_click(new_btn["hwnd"])
            time.sleep(0.45)
        pre_save_code = safe_get_text(fields["code"]["hwnd"], 200).strip() if fields.get("code") else ""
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
        selected_generic = ""
        if str(generic_group or "").strip() and fields.get("generic_group"):
            selected_generic = select_generic_group_via_f1(target_pid, form, fields["generic_group"]["hwnd"], generic_group)
            if not selected_generic:
                dismiss_error_popups(target_pid)
        if company_code and fields["company_code"]:
            set_vb6_lookup_box(form, fields["company_code"]["hwnd"], company_code[:get_max_len(fields["company_code"]["hwnd"], 6)])
            time.sleep(0.2)
            co_popups = get_popups(target_pid)
            co_modals = find_modal_forms(target_pid)
            if co_popups or co_modals:
                failure_popups.extend(co_popups)
                dismiss_error_popups(target_pid)
                for mf in co_modals:
                    close_modal_form(target_pid, safe_get_text(mf) or "Help")
                return {
                    "ok": False,
                    "action": "create-item",
                    "description": desc,
                    "saved": False,
                    "code": "",
                    "error": f"Company code '{company_code}' triggered a popup/modal.",
                    "popups": failure_popups,
                }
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
        if not popups_now and (not save_btn or not save_btn["enabled"]):
            for _ in range(4):
                time.sleep(0.2)
                kids_after = enum_children(form)
                save_btn = next((k for k in kids_after if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() in ("save", "ok")), None)
                if save_btn and save_btn["enabled"]:
                    break
        if not popups_now and save_btn and save_btn["enabled"]:
            if fields.get("code"):
                pre_save_code = safe_get_text(fields["code"]["hwnd"], 200).strip() or pre_save_code
            post_click(save_btn["hwnd"])
            popups_after = []
            for _ in range(6):
                time.sleep(0.25)
                popups_after = get_popups(target_pid)
                if popups_after:
                    break
            if not popups_after:
                saved = True
                code_hwnd = fields["code"]["hwnd"] if fields.get("code") else 0
                if code_hwnd:
                    for _ in range(4):
                        created_code = safe_get_text(code_hwnd, 200).strip()
                        if created_code:
                            break
                        time.sleep(0.2)
                if not created_code:
                    created_code = pre_save_code
            else:
                failure_popups.extend(popups_after)
        if not saved:
            dismiss_error_popups(target_pid)
            cancel_btn = next((k for k in enum_children(form) if k["cls"] == "ThunderRT6CommandButton" and "cancel" in k["text"].replace("&", "").lower()), None)
            if cancel_btn and cancel_btn["enabled"]:
                post_click(cancel_btn["hwnd"])
                time.sleep(0.3)
            ensure_no_modal_open(target_pid)

    return {
        "ok": True,
        "action": "create-item",
        "dry_run": not commit,
        "saved": saved,
        "code": created_code,
        "samarth_code": created_code,
        "description": desc,
        "item_type": selected_item_type or item_type,
        "item_type_options": item_type_options,
        "category": category,
        "generic_group": str(generic_group or "").strip().upper(),
        "manufacturer": manufacturer,
        "company_code": company_code,
        "packing": packing,
        "mapped_fields": {k: ({"hwnd": v["hwnd"], "rx": v["rx"], "ry": v["ry"], "w": v["width"]} if v else None) for k, v in fields.items()},
        "item_type_combo_hwnd": item_type_combo["hwnd"] if item_type_combo else None,
        "popups": failure_popups or get_popups(target_pid),
    }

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

def _lv_help_rows(lv_hwnd, limit=40):
    """Read the Help Selection list straight from the ListView (Code / Item Description /
    Packing), falling back to 2x OCR on the ListView if cross-process ListView reads fail."""
    try:
        cnt = int(win32api.SendMessage(int(lv_hwnd), LVM_GETITEMCOUNT, 0, 0))
    except Exception:
        return []
    rows = []
    for i in range(min(cnt, limit)):
        cells = [lv_item_text(lv_hwnd, i, s).strip() for s in range(4)]
        code = cells[0] if cells[0] and re.fullmatch(r"\d{1,8}", cells[0]) else ""
        rest = cells[1:] if code else cells
        desc_i = next((j for j, t in enumerate(rest) if re.search(r"[A-Za-z]", t)), None)
        if desc_i is None:
            continue
        desc = rest[desc_i]
        pack = next((t for j, t in enumerate(rest) if j != desc_i and t and re.search(r"\d", t) and len(t) <= 14), "")
        rows.append({"idx": i, "code": code, "desc": desc, "pack": pack})
    if rows or cnt <= 0:
        return rows
    # OCR fallback when VB6 ListView text cannot be read cross-process
    try:
        ll, lt, lr, lb = win32gui.GetWindowRect(int(lv_hwnd))
        words = ocr_window_words(int(lv_hwnd), scale=2.0)
    except Exception:
        words = []
        ll, lt = 0, 0
    if not words:
        return []
    line_groups = []
    for w in sorted([x for x in words if x["y"] >= lt + 16], key=lambda x: (x["y"], x["x"])):
        placed = False
        for g in line_groups:
            if abs(w["y"] - g["y"]) <= 7:
                g["words"].append(w)
                placed = True
                break
        if not placed:
            line_groups.append({"y": w["y"], "words": [w]})
    # Ignore column header row if captured ("Code", "Description", "Packing")
    for idx, g in enumerate(line_groups[:limit]):
        ws = sorted(g["words"], key=lambda x: x["x"])
        line_txt = " ".join(w["text"] for w in ws)
        if idx == 0 and any(tok in line_txt.lower() for tok in ("description", "packing")):
            continue
        code = ""
        rest_ws = ws
        if ws and re.fullmatch(r"\d{1,8}", ws[0]["text"].strip()) and ws[0]["x"] <= ll + 110:
            code = ws[0]["text"].strip()
            rest_ws = ws[1:]
        desc_toks = [w["text"] for w in rest_ws if w["x"] <= ll + 430]
        pack_toks = [w["text"] for w in rest_ws if ll + 430 < w["x"] <= ll + 560]
        desc = " ".join(desc_toks).strip()
        pack = " ".join(pack_toks).strip()
        if desc and re.search(r"[A-Za-z]", desc):
            rows.append({"idx": len(rows), "code": code, "desc": desc, "pack": pack})
    return rows

def _read_item_master_row(form):
    """Read Code / Description / Packing / M.R.P. back from the Item Master form
    using the same DPI-independent anchor as handle_create_item()."""
    out = {"code": "", "desc": "", "pack": "", "mrp": 0.0}
    try:
        rel = relative_controls(form)
    except Exception:
        return out
    boxes = [k for k in rel["kids"] if k["cls"] == "ThunderRT6TextBox"]
    if not boxes:
        return out
    r1 = sorted([b for b in boxes if abs(b["ry"] - boxes[0]["ry"]) <= 10], key=lambda b: b["rx"])
    if len(r1) >= 1:
        out["code"] = safe_get_text(r1[0]["hwnd"], 80).strip()
    if len(r1) >= 2:
        out["desc"] = safe_get_text(r1[1]["hwnd"], 80).strip()
    if len(r1) >= 3:
        out["pack"] = safe_get_text(r1[2]["hwnd"], 80).strip()
        ax, ay = r1[0]["rx"], r1[0]["ry"]
        comp = next((b for b in boxes if abs(b["rx"] - ax) <= 20 and abs((b["ry"] - ay) - 116) <= 12), None)
        comp_y = comp["ry"] if comp else ay + 116
        left_below = sorted([b for b in boxes if abs(b["rx"] - ax) <= 18 and b["ry"] > comp_y + 8], key=lambda b: b["ry"])
        if len(left_below) >= 4:
            try:
                out["mrp"] = float(str(safe_get_text(left_below[3]["hwnd"], 60) or "").strip() or 0)
            except (TypeError, ValueError):
                out["mrp"] = 0.0
    return out

def _row_confirms_match(csv_desc, csv_packing, loaded, mrp=0):
    """Decide whether a loaded Item Master row IS the searched medicine.

    An exact text match (same strengths) always wins. A pack-tolerant text match only
    counts when both M.R.P.s are known and agree — same brand + same M.R.P. is the
    same medicine ('SZETALO PLUS' 10T @379.30 vs supplier 'SZETALO PLUS 10TAB'
    15 TAB @379.30) — while a differing M.R.P. proves a different pack, so a new
    master really is needed. Unknown M.R.P. on either side keeps the text verdict.
    """
    ld = str(loaded.get("desc") or "").strip()
    lp = str(loaded.get("pack") or "").strip()
    if not ld:
        return False
    a = _parse_med_strict(csv_desc, csv_packing)
    b = _parse_med_strict(ld, lp)
    if item_matches_strictly(csv_desc, csv_packing, ld, lp):
        if a["strengths"] == b["strengths"]:
            return True
        want, got = _as_mrp(mrp), _as_mrp(loaded.get("mrp"))
        return not (want and got and abs(want - got) > 0.01)
    want, got = _as_mrp(mrp), _as_mrp(loaded.get("mrp"))
    if want and got and abs(want - got) <= 0.01:
        return bool(a["words"]) and a["words"] == b["words"] and a["mods"] == b["mods"]
    return False

def _load_help_row(target_pid, lv_hwnd, sel_hwnd, form, idx, expected_desc="", before_desc=""):
    """Select one Help Selection row and confirm the Item Master form really loaded it.

    Clicks the exact row first (row 1 sits 26px below the ListView top, 18px per row —
    the same geometry the Manual Map scanner uses), then falls back to keyboard
    navigation, then to a double-click, because a DPI-scaled header can swallow the
    first click. Success is judged by what appears in the form, never by the dialog
    closing: a stale description means the row was not loaded and we must keep looking.
    """
    def _enter():
        win32api.keybd_event(win32con.VK_RETURN, 0, 0, 0)
        win32api.keybd_event(win32con.VK_RETURN, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.5)

    def _clicked(x, y):
        win32api.SetCursorPos((int(x), int(y)))
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        time.sleep(0.1)

    def _loaded():
        got = _read_item_master_row(form)
        d = got.get("desc") or ""
        if not d or (before_desc and d == before_desc):
            return None
        # Never treat some other visible row (often the last row when idx is off-screen)
        # as the requested candidate.
        if expected_desc and _norm_item_key(d) != _norm_item_key(expected_desc):
            return None
        return got

    try:
        ll, lt, lr, lb = win32gui.GetWindowRect(lv_hwnd)
    except Exception:
        return None
    # Navigate by index first: absolute y = top + idx*row_height breaks once the
    # requested item is below the visible viewport and hits the final visible row.
    bring_to_front(sel_hwnd)
    _clicked(ll + 80, lt + 26)
    for vk in [win32con.VK_HOME] + [win32con.VK_DOWN] * int(idx):
        win32api.keybd_event(vk, 0, 0, 0)
        win32api.keybd_event(vk, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.05)
    time.sleep(0.1)
    _enter()
    got = _loaded()
    if got:
        return got

    # Fallback click after explicitly scrolling the target into view. Click y is
    # relative to the ListView's current top item, not the absolute result index.
    try:
        win32api.SendMessage(lv_hwnd, 0x1013, int(idx), 0)  # LVM_ENSUREVISIBLE
        top_idx = int(win32api.SendMessage(lv_hwnd, 0x1027, 0, 0))  # LVM_GETTOPINDEX
    except Exception:
        top_idx = 0
    y_row = visible_row_y(lt, idx, top_idx)
    bring_to_front(sel_hwnd)
    _clicked(ll + 80, y_row)
    _enter()
    got = _loaded()
    if got:
        return got
    _clicked(ll + 80, y_row)
    _clicked(ll + 80, y_row)
    time.sleep(0.4)
    return _loaded()

def find_item_in_samarth(target_pid, item_desc, packing="", mrp=0):
    trace = []
    parsed = _parse_med_strict(item_desc, packing)
    # Search using brand words in order (not sorted alphabetically!) so Samarth's prefix filter returns real candidates,
    # then item_matches_strictly() enforces exact strength/volume/unit/combo matching.
    query = " ".join(w.upper() for w in (parsed.get("words_ordered") or parsed["words"])[:2]).strip() or str(item_desc or "").strip()[:20]
    trace.append(f"query={query!r} words={parsed['words']} strengths={parsed['strengths']}")

    def done(result):
        result["trace"] = trace
        return result

    if not ensure_no_modal_open(target_pid):
        return done({"exists": False, "matched_desc": "", "code": "", "failed_at": "modal_open"})
    close_modal_form(target_pid, "Company Master")
    form = find_window_matching(target_pid, "Item Master")
    if not form:
        mdi = find_mdi(target_pid)
        if not mdi:
            return done({"exists": False, "matched_desc": "", "code": "", "failed_at": "no_mdi"})
        post_menu(mdi, MENU_IDS["item-master"])
        for _ in range(10):
            time.sleep(0.2)
            form = find_window_matching(target_pid, "Item Master")
            if form:
                break
    if not form:
        return done({"exists": False, "matched_desc": "", "code": "", "failed_at": "no_item_master_form"})
    trace.append("item master form open")

    kids = enum_children(form)
    find_btn = next((k for k in kids if k["cls"] == "ThunderRT6CommandButton" and k["text"].replace("&", "").strip().lower() == "find"), None)
    if not find_btn:
        return done({"exists": False, "matched_desc": "", "code": "", "failed_at": "no_find_button"})
    post_click(find_btn["hwnd"])
    sel = 0
    for _ in range(10):
        time.sleep(0.18)
        sel = find_window_matching(target_pid, "Item Master - Help Selection")
        if sel:
            break
    if not sel:
        return done({"exists": False, "matched_desc": "", "code": "", "failed_at": "no_help_selection"})
    sk = enum_children(sel)
    boxes = [k for k in sk if k["cls"] == "ThunderRT6TextBox"]
    lv = next((k for k in sk if k["cls"] == "ListView20WndClass"), None)
    if len(boxes) < 2 or not lv:
        win32api.PostMessage(sel, win32con.WM_CLOSE, 0, 0)
        return done({"exists": False, "matched_desc": "", "code": "", "failed_at": f"help_layout boxes={len(boxes)} lv={bool(lv)}"})
    trace.append("help selection open")

    name_box = boxes[1]["hwnd"]
    words_ord = [w.upper() for w in parsed["words_ordered"]]
    desc_strengths = parsed.get("desc_strengths") or []
    candidates = []
    if words_ord and desc_strengths:
        s_tok = f"{desc_strengths[0]:g}"
        candidates.append(f"{words_ord[0][:5]}%{s_tok}")
    if words_ord:
        candidates.append(words_ord[0])
    if len(words_ord) >= 2:
        candidates.append(f"{words_ord[0][:4]}%{words_ord[1][:4]}")
    candidates.append(query)
    seen_c = set()
    candidates = [c for c in candidates if c and not (c in seen_c or seen_c.add(c))][:4]
    trace.append(f"candidates={candidates}")

    rows_seen = False
    search_completed = False
    search_failed = False
    tried_loads = 0

    def reopen_help(q, retry_attempt=0):
        """(Re)open Help Selection, run query `q`, poll until ListView populates, return (dialog, listview).

        Automatically retries up to 2 times when dialog fails to populate (transient SQL/network issues).
        """
        max_retries = 2
        d = find_window_matching(target_pid, "Item Master - Help Selection")
        if not d:
            post_click(find_btn["hwnd"])
            for _ in range(10):
                time.sleep(0.15)
                d = find_window_matching(target_pid, "Item Master - Help Selection")
                if d:
                    break
        if not d:
            return None, None
        ks = enum_children(d)
        bs = [k for k in ks if k["cls"] == "ThunderRT6TextBox"]
        lvx = next((k for k in ks if k["cls"] == "ListView20WndClass"), None)
        if len(bs) < 2 or not lvx:
            close_modal_form(target_pid, "Item Master - Help Selection")
            return None, None
        safe_set_text(bs[1]["hwnd"], q)
        win32api.PostMessage(bs[1]["hwnd"], win32con.WM_KEYDOWN, win32con.VK_RETURN, 0)
        win32api.PostMessage(bs[1]["hwnd"], win32con.WM_KEYUP, win32con.VK_RETURN, 0)
        # Poll LVM_GETITEMCOUNT instead of a blind sleep (fast when local, reliable on LAN SQL Express).
        prev_cnt = -1
        count_read = False
        for tick in range(10):
            time.sleep(0.12)
            try:
                cur_cnt = int(win32api.SendMessage(lvx["hwnd"], LVM_GETITEMCOUNT, 0, 0))
                count_read = True
            except Exception:
                continue
            if cur_cnt > 0 and cur_cnt == prev_cnt and tick >= 2:
                break
            prev_cnt = cur_cnt
        if not count_read:
            if retry_attempt < max_retries:
                trace.append(f"reopen_help({q!r}) -> ListView count unreadable, retrying ({retry_attempt + 1}/{max_retries})...")
                close_modal_form(target_pid, "Item Master - Help Selection")
                time.sleep(0.4)
                return reopen_help(q, retry_attempt + 1)
            return None, None
        return d, lvx

    def scan_queries(queries):
        """Run every search query, read its result rows as TEXT, then load only the few
        rows that could be this medicine.

        Trying each query matters: the old code stopped at the first query returning any
        row, so a narrow pattern ('SZETA%10') could hide the real master and the item was
        reported missing — which is exactly how a duplicate Item Master got created.
        """
        nonlocal rows_seen, tried_loads, search_completed, search_failed
        for cand_q in queries:
            d, lvx = reopen_help(cand_q)
            if not d or not lvx:
                search_failed = True
                trace.append(f"cand {cand_q!r} -> dialog/list read failed")
                continue
            try:
                cnt = int(win32api.SendMessage(lvx["hwnd"], LVM_GETITEMCOUNT, 0, 0))
            except Exception as exc:
                search_failed = True
                trace.append(f"cand {cand_q!r} -> row count failed ({type(exc).__name__})")
                continue
            search_completed = True
            trace.append(f"cand {cand_q!r} -> rows={cnt}")
            if cnt <= 0:
                continue
            rows_seen = True
            rows = _lv_help_rows(lvx["hwnd"])
            if not rows:
                search_failed = True
                trace.append(f"cand {cand_q!r} -> rows unreadable")
                continue
            exact = [r for r in rows if item_matches_strictly(item_desc, packing if r["pack"] else "", r["desc"], r["pack"])]
            plausible = [r for r in rows if r not in exact and _brand_plausible(parsed, r["desc"])]
            trace.append(f"  exact={[r['desc'] for r in exact][:4]} plausible={[r['desc'] for r in plausible][:4]}")
            # Fast & duplicate-proof: if Help Selection ListView already has a strict match
            # with a valid code AND identical dosage strengths, return exists=True immediately
            # (no slow form reload, zero risk of creating a duplicate!).
            for r in exact:
                if r.get("code"):
                    rp = _parse_med_strict(r["desc"], r["pack"])
                    if parsed.get("desc_strengths") == rp.get("desc_strengths") and (
                        parsed["strengths"] == rp["strengths"] or not r["pack"]
                    ):
                        close_modal_form(target_pid, "Item Master - Help Selection")
                        return done({"exists": True, "matched_desc": r["desc"], "code": r["code"], "mrp": 0})
            # Otherwise load the best candidate rows so M.R.P. decides (e.g. SZETALO PLUS vs 10TAB).
            to_check = exact[:2] if exact else plausible[:2]
            for r in to_check:
                if tried_loads >= 4:
                    break
                before = _read_item_master_row(form).get("desc") or ""
                d2, lv2 = reopen_help(cand_q)
                if not d2:
                    if r in exact and r.get("code"):
                        return done({"exists": True, "matched_desc": r["desc"], "code": r["code"], "mrp": 0})
                    break
                tried_loads += 1
                got = _load_help_row(target_pid, lv2["hwnd"], d2, form, r["idx"], r["desc"], before)
                if not got:
                    trace.append(f"  row {r['idx']} {r['desc']!r} could not be loaded")
                    if r in exact and r.get("code"):
                        close_modal_form(target_pid, "Item Master - Help Selection")
                        return done({"exists": True, "matched_desc": r["desc"], "code": r["code"], "mrp": 0})
                    continue
                if _row_confirms_match(item_desc, packing, got, mrp):
                    close_modal_form(target_pid, "Item Master - Help Selection")
                    return done({"exists": True, "matched_desc": got.get("desc") or "", "code": got.get("code") or "", "mrp": got.get("mrp") or 0})
                trace.append(f"  row {r['idx']} {got.get('desc')!r} rejected (form mrp={got.get('mrp')})")
                if get_popups(target_pid):
                    dismiss_error_popups(target_pid)
                    close_modal_form(target_pid, "Item Master - Help Selection")
                    return None
            if tried_loads >= 4:
                break
        return None

    hit = scan_queries(candidates)
    if hit is not None:
        return hit

    longest_tok = max(words_ord, key=len) if words_ord else ""
    if not rows_seen and longest_tok and len(longest_tok) >= 4:
        # Final fallback: ensure Help Selection is open & focused, toggle F9 (CONTAINING), search longest root stem
        d_f9 = find_window_matching(target_pid, "Item Master - Help Selection")
        if not d_f9:
            post_click(find_btn["hwnd"])
            time.sleep(0.7)
            d_f9 = find_window_matching(target_pid, "Item Master - Help Selection")
        if d_f9:
            bring_to_front(d_f9)
            win32api.keybd_event(win32con.VK_F9, 0, 0, 0)
            time.sleep(0.05)
            win32api.keybd_event(win32con.VK_F9, 0, win32con.KEYEVENTF_KEYUP, 0)
            time.sleep(0.2)
            stem = longest_tok[:5] if len(longest_tok) >= 6 else longest_tok[:4]
            trace.append(f"F9 containing fallback stem={stem!r}")
            hit = scan_queries([stem])
            if hit is not None:
                return hit

    close_modal_form(target_pid, "Item Master - Help Selection")
    incomplete = _item_lookup_failure(search_completed, search_failed)
    return done({
        "exists": False,
        "matched_desc": "",
        "code": "",
        "failed_at": "lookup_incomplete" if incomplete else "no_match",
        "loaded_rows": tried_loads,
    })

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
        item_mrp = float(it.get("mrp") or 0)
        set_overlay_status(f"Checking item: {desc[:28]}")
        cache_key = (desc.upper(), packing.upper())
        if cache_key in checked_cache:
            continue
        found = find_item_in_samarth(target_pid, desc, packing, mrp=item_mrp)
        checked_cache[cache_key] = found
        if found["exists"]:
            items_checked.append({"description": desc, "status": "exists", "samarth_code": found["code"], "samarth_desc": found["matched_desc"]})
        elif found.get("failed_at") and found.get("failed_at") != "no_match":
            # Lookup was blocked or incomplete (UI/modal/network) — NEVER risk creating a duplicate master!
            items_checked.append({"description": desc, "status": "lookup_failed", "failed_at": found.get("failed_at")})
            warnings.append(f"Skipped creating Item Master for '{desc}' because lookup failed ({found.get('failed_at')}).")
        else:
            if cache_key not in seen_missing:
                seen_missing.add(cache_key)
                missing_items.append(it)
    dismiss_error_popups(target_pid)
    close_modal_form(target_pid, "Item Master - Help Selection")
    close_modal_form(target_pid, "Item Master")
    if not ensure_no_modal_open(target_pid):
        dismiss_error_popups(target_pid)
        close_modal_form(target_pid, "Item Master - Help Selection")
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
    dismiss_error_popups(target_pid)
    ensure_no_modal_open(target_pid)

    # 3. Create missing items in Item Master (never let one item's error abort remaining items!)
    for it in missing_items:
        desc = str(it.get("description") or "").strip()
        packing = str(it.get("packing") or "").strip()
        cname = str(it.get("company_name") or "").strip()
        resolved_ccode = company_code_map.get(cname.upper(), "")
        if not resolved_ccode:
            # Never attempt to save an Item Master with a blank Company Code (Samarth rejects it).
            items_checked.append({"description": desc, "status": "skipped_no_company", "company_code": ""})
            warnings.append(f"Skipped creating Item Master for '{desc}' because no valid Company Code was resolved for '{cname or 'blank'}'.")
            continue
        if commit:
            set_overlay_status(f"Creating master: {desc[:26]}")
            try:
                dismiss_error_popups(target_pid)
                ensure_no_modal_open(target_pid)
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
                    generic_group=str(it.get("generic_group") or ""),
                )
            except Exception as exc:
                res = {"saved": False, "code": "", "error": f"{type(exc).__name__}: {exc}", "popups": get_popups(target_pid)}
                warnings.append(f"Failed creating Item Master for '{desc}': {res['error']}")
                dismiss_error_popups(target_pid)
                close_modal_form(target_pid, "Item Master - Help Selection")
                close_modal_form(target_pid, "Item Master")
                if not ensure_no_modal_open(target_pid):
                    time.sleep(0.5)
                    close_modal_form(target_pid, "Item Master - Help Selection")
                    close_modal_form(target_pid, "Item Master")
            if res.get("saved"):
                items_created += 1
            elif res.get("error"):
                warnings.append(f"Item Master '{desc}' not saved: {res['error']}")
            created_code = str(res.get("code") or res.get("samarth_code") or "").strip()
            items_checked.append({
                "description": desc,
                "status": "created" if res.get("saved") else "failed",
                "samarth_code": created_code,
                "samarth_desc": desc,
                "company_code": resolved_ccode,
                "error": res.get("error", ""),
                "popups": res.get("popups"),
            })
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
