"""High-level Samarth import and unmapped-row mapping workflows."""
import json
import os
import re
import time

from .overlay import AutomationCancelled, set_overlay_status
from .win32_ui import (
    FORMAT_LABELS,
    MENU_IDS,
    _accept_dialog_button,
    _is_fatal_popup,
    bring_to_front,
    close_modal_form,
    dismiss_error_popups,
    ensure_no_modal_open,
    find_mdi,
    find_message_boxes,
    find_modal_forms,
    find_window_matching,
    get_import_fields,
    get_popups,
    handle_map_prompt_popups,
    post_click,
    post_menu,
    raise_mdi_child,
    safe_set_text,
    user32,
    win32api,
    win32con,
    win32gui,
    enum_children,
)
from .masters import select_supplier_via_f1
from .mapping import (
    _find_map_items,
    _map_grid_layout,
    _quit_map_items,
    auto_manual_map_unmapped_rows,
    click_auto_map,
    ensure_masters_for_unmapped_rows,
    load_map_bill,
    open_map_items_with_retry,
    read_map_status,
    resolve_map_window,
)
from .posting_gate import update_inward_block_reason, update_confirmation_yes_button, inward_done_details


def _update_inward_popups(target_pid):
    popups = get_popups(target_pid)
    if popups:
        return popups
    return find_message_boxes(target_pid)


def click_inward_done_popup(target_pid, popups=None):
    popups = popups if popups is not None else _update_inward_popups(target_pid)
    details = inward_done_details(popups)
    if not details:
        return {"ok": False, "done_clicked": False, "error": "Exact Samarth Done popup with serial and inward numbers was not found.", "popups": popups}
    popup = next((p for p in (popups or []) if inward_done_details([p])), popups[0])
    ok_button = next((button for button in popup.get("buttons") or []
                      if str(button.get("text") or "").replace("&", "").strip().casefold() == "ok"
                      and button.get("hwnd")), None)
    if not ok_button:
        return {"ok": False, "done_clicked": False, "error": "Samarth Done popup did not have an OK button.", "popups": popups, **details}
    set_overlay_status("Acknowledging completed inward…")
    _accept_dialog_button(popup.get("hwnd", 0), ok_button)
    deadline = time.time() + 5.0
    after_popups = []
    while time.time() < deadline:
        time.sleep(0.15)
        after_popups = _update_inward_popups(target_pid)
        if not inward_done_details(after_popups):
            break
    if inward_done_details(after_popups):
        return {"ok": False, "done_clicked": False, "error": "Samarth Done popup remained open after clicking its exact OK button.", "popups": after_popups, **details}
    return {"ok": True, "done_clicked": True, "popups": after_popups, **details}


def confirm_update_inward_prompt(target_pid, wait_timeout=10.0, done_timeout=30.0):
    popups = _update_inward_popups(target_pid)
    if inward_done_details(popups):
        return click_inward_done_popup(target_pid, popups)
    deadline = time.time() + wait_timeout
    yes_btn = None
    yes_popup = None
    while time.time() < deadline:
        popups = _update_inward_popups(target_pid)
        yes_hwnd = update_confirmation_yes_button(popups)
        if yes_hwnd:
            yes_popup = next((p for p in popups if any(b.get("hwnd") == yes_hwnd for b in (p.get("buttons") or []))), popups[0] if popups else None)
            yes_btn = next((b for b in ((yes_popup or {}).get("buttons") or []) if b.get("hwnd") == yes_hwnd), {"hwnd": yes_hwnd, "text": "&Yes"})
            break
        if any(_is_fatal_popup(p) for p in popups):
            return {"ok": False, "confirmed": False, "done_clicked": False, "error": "Fatal Samarth popup appeared instead of Update Inward confirmation.", "popups": popups}
        time.sleep(0.15)
    if not yes_btn:
        return {"ok": False, "confirmed": False, "done_clicked": False, "error": "Exact Update Inward confirmation popup with Yes button was not found.", "popups": popups}
    set_overlay_status("Clicking Yes to update inward…")
    _accept_dialog_button((yes_popup or {}).get("hwnd", 0), yes_btn)
    done_deadline = time.time() + done_timeout
    after_popups = []
    while time.time() < done_deadline:
        time.sleep(0.2)
        after_popups = _update_inward_popups(target_pid)
        details = inward_done_details(after_popups)
        if details:
            done_result = click_inward_done_popup(target_pid, after_popups)
            return {"confirmed": True, "yes_clicked": True, **done_result}
        if any(_is_fatal_popup(p) for p in after_popups):
            return {"ok": False, "confirmed": True, "yes_clicked": True, "done_clicked": False,
                    "error": "Fatal popup appeared after confirming Update Inward.", "popups": after_popups}
    return {"ok": False, "confirmed": True, "yes_clicked": True, "done_clicked": False,
            "error": "Samarth did not show the exact Done popup after Update Inward confirmation.", "popups": after_popups}


def _is_already_imported_popup(popups):
    blob = " ".join(
        " ".join(str(t or "") for t in (p.get("texts") or []))
        for p in (popups or [])
        if isinstance(p, dict)
    ).lower()
    return bool(re.search(r"\balready\b.*\b(?:import|exist|present|loaded)\b|\bduplicate\b", blob))


def _run_mapping_passes(target_pid, map_win, plan, bill_no="", manual_debug=None, debug_dir="", initial_masters=None):
    """Run multi-pass OCR manual map + missing-master checks, retrying cleanly on transient stalls."""
    masters_result = initial_masters
    manual_mapped = 0
    unmapped_remaining = None
    map_status_after = None
    prev_unmapped = None
    stall_count = 0

    for map_pass in range(1, 7):
        pass_masters_created = 0
        if map_pass == 1:
            set_overlay_status("Manual mapping unmapped rows…")
        else:
            rem_lbl = unmapped_remaining if unmapped_remaining is not None else "?"
            set_overlay_status(f"Re-checking & mapping remaining ({rem_lbl})… [pass {map_pass}]")
            if stall_count >= 1:
                # Recovery retry: dismiss any stale popup/modal, reopen Map Items, reload bill, re-run AUTO Map
                dismiss_error_popups(target_pid)
                ensure_no_modal_open(target_pid)
                old_map = _find_map_items(target_pid)
                if old_map:
                    _quit_map_items(target_pid, old_map)
                    time.sleep(0.2)
                map_win = resolve_map_window(target_pid, 0, reopen=True) or map_win
                if map_win and bill_no:
                    load_out = load_map_bill(target_pid, map_win, bill_no)
                    if load_out.get("map_win"):
                        map_win = load_out["map_win"]
                if map_win:
                    click_auto_map(target_pid, map_win)
            if plan:
                map_win = resolve_map_window(target_pid, map_win, reopen=True) or map_win
                masters_result = ensure_masters_for_unmapped_rows(target_pid, plan, map_win)
                pass_masters_created = int((masters_result or {}).get("items_created", 0) or 0)
                newer = _find_map_items(target_pid)
                if newer:
                    map_win = newer
        raise_mdi_child(map_win)
        pass_mapped = auto_manual_map_unmapped_rows(target_pid, map_win, plan, debug=manual_debug) or 0
        manual_mapped += pass_mapped
        if manual_debug and debug_dir:
            try:
                with open(os.path.join(debug_dir, "last_manual_debug.json"), "w", encoding="utf-8") as _fh:
                    json.dump({"bill_no": bill_no, "manual_mapped": manual_mapped, "map_pass": map_pass, "debug": manual_debug}, _fh, default=str, indent=2)
            except Exception:
                pass
        map_win = resolve_map_window(target_pid, map_win, reopen=True) or map_win
        if not map_win:
            break
        map_status_after = read_map_status(target_pid, map_win)
        banner_rem = map_status_after.get("unmapped")
        unmapped_remaining = banner_rem
        if unmapped_remaining is None:
            lay = _map_grid_layout(map_win)
            if not lay.get("err"):
                unmapped_remaining = sum(1 for r in (lay.get("rows") or []) if r.get("unmapped"))
        if banner_rem == 0:
            break
        no_progress = (
            prev_unmapped is not None
            and unmapped_remaining is not None
            and unmapped_remaining >= prev_unmapped
            and pass_mapped == 0
            and pass_masters_created == 0
        )
        if no_progress:
            stall_count += 1
            if stall_count >= 2:
                break
        else:
            stall_count = 0
        if unmapped_remaining is not None:
            prev_unmapped = unmapped_remaining
        time.sleep(0.3)

    return map_win, masters_result, manual_mapped, unmapped_remaining, map_status_after


def _click_auto_map_with_retry(target_pid, map_win, manual_debug=None, max_attempts=3):
    """Retry AUTO Map clicks without preventing the OCR/manual mapping fallback."""
    errors = []
    attempt_limit = max(1, int(max_attempts))
    for attempt in range(1, attempt_limit + 1):
        try:
            map_win = resolve_map_window(target_pid, map_win, reopen=True) or map_win
            if map_win:
                raise_mdi_child(map_win)
                if click_auto_map(target_pid, map_win):
                    return True, map_win
            errors.append(f"attempt {attempt}/{attempt_limit}: AUTO Map did not confirm a click")
        except AutomationCancelled:
            raise
        except Exception as exc:
            errors.append(f"attempt {attempt}/{attempt_limit}: {type(exc).__name__}: {exc}")
        if attempt < attempt_limit:
            try:
                dismiss_error_popups(target_pid)
            except Exception as cleanup_exc:
                errors.append(f"retry cleanup: {type(cleanup_exc).__name__}: {cleanup_exc}")
            time.sleep(0.25)
    if errors and manual_debug is not None:
        manual_debug.setdefault("auto_map_retry_errors", []).extend(errors)
    return False, map_win


def _run_mapping_passes_with_retry(target_pid, map_win, plan, bill_no="", manual_debug=None, debug_dir="", initial_masters=None, max_attempts=3):
    """Retry the complete mapping sequence after an exception, preserving final failure details."""
    errors = []
    attempt_limit = max(1, int(max_attempts))
    for attempt in range(1, attempt_limit + 1):
        try:
            result = _run_mapping_passes(
                target_pid,
                map_win,
                plan,
                bill_no=bill_no,
                manual_debug=manual_debug,
                debug_dir=debug_dir,
                initial_masters=initial_masters,
            )
            return result
        except AutomationCancelled:
            raise
        except Exception as exc:
            errors.append(f"attempt {attempt}/{attempt_limit}: {type(exc).__name__}: {exc}")
            if manual_debug is not None:
                manual_debug.setdefault("mapping_retry_errors", []).append(errors[-1])
            if attempt >= attempt_limit:
                break

            # Clear only mapping-related dialogs/popups, then resume on the same loaded bill.
            try:
                dismiss_error_popups(target_pid)
                for title in ("Map Item code", "Item Master - Help Selection"):
                    if find_window_matching(target_pid, title):
                        close_modal_form(target_pid, title)
                handle_map_prompt_popups(target_pid)
                ensure_no_modal_open(target_pid)
                map_win = resolve_map_window(target_pid, map_win, reopen=True) or map_win
                if map_win and str(bill_no or "").strip():
                    load_out = load_map_bill(target_pid, map_win, str(bill_no).strip())
                    if load_out.get("error"):
                        raise RuntimeError(load_out["error"])
                    map_win = load_out.get("map_win") or map_win
                if map_win:
                    raise_mdi_child(map_win)
                    click_auto_map(target_pid, map_win)
            except Exception as recovery_exc:
                errors.append(f"retry recovery: {type(recovery_exc).__name__}: {recovery_exc}")
            time.sleep(0.3)

    try:
        map_status = read_map_status(target_pid, map_win) if map_win else {"mapped": None, "unmapped": None, "raw": "", "source": ""}
    except Exception as exc:
        map_status = {"mapped": None, "unmapped": None, "raw": "", "source": "", "mapping_error": f"Final Map Items status read failed: {type(exc).__name__}: {exc}"}
    if map_status.get("unmapped") != 0:
        map_status["mapping_error"] = "Mapping retries exhausted: " + " | ".join(errors)
    unmapped = map_status.get("unmapped")
    return map_win, initial_masters, 0, unmapped, map_status


def _execute_update_inward(target_pid, map_win, reconciled, expected_bill, map_loaded_bill, expected_items, map_status_after, map_error, popups):
    """Run final fail-closed eligibility gate, click Update Inward, and acknowledge Done popup."""
    reason = update_inward_block_reason(
        reconciled, expected_bill, map_loaded_bill, expected_items, map_status_after, map_error, popups
    )
    if reason:
        return {"clicked": False, "confirmed": False, "done_clicked": False, "serial_no": "", "inward_no": "", "error": "", "blocked_reason": reason, "popups": popups}
    current_map = resolve_map_window(target_pid, map_win, reopen=False)
    buttons = enum_children(current_map) if current_map else []
    update_button = next((b for b in buttons
                          if b["cls"] in ("Button", "ThunderRT6CommandButton")
                          and re.sub(r"[&\s]+", " ", (b.get("text") or "")).strip().casefold() == "update inward"
                          and b.get("enabled")), None)
    if not update_button:
        return {"clicked": False, "confirmed": False, "done_clicked": False, "serial_no": "", "inward_no": "", "error": "", "blocked_reason": "Enabled Update Inward button was not found on the verified Map Items screen.", "popups": popups}
    set_overlay_status("Updating inward stock…")
    bring_to_front(current_map)
    post_click(update_button["hwnd"])
    confirmation = confirm_update_inward_prompt(target_pid)
    return {
        "clicked": True,
        "confirmed": bool(confirmation.get("confirmed")),
        "done_clicked": bool(confirmation.get("done_clicked")),
        "serial_no": confirmation.get("serial_no", ""),
        "inward_no": confirmation.get("inward_no", ""),
        "error": confirmation.get("error", ""),
        "blocked_reason": "",
        "popups": confirmation.get("popups") or [],
    }


def handle_check_or_import(target_pid, csv_path, fmt, supplier_code, supplier_name_hint="", commit=False, plan=None, post_update_inward=False, reconciled=False):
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
    for needle in ("Map Item code", "Company Master - Help", "Supplier Master - Help", "Item Master - Help Selection"):
        if find_window_matching(target_pid, needle):
            close_modal_form(target_pid, needle)
    if get_popups(target_pid) or any(find_window_matching(target_pid, n) for n in ("Map Item code", "Company Master - Help", "Supplier Master - Help", "Item Master - Help Selection")):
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
    set_overlay_status("Selecting supplier in Samarth…")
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
    set_overlay_status("Checking CSV file in Samarth…")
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
    already_imported_on_check = _is_already_imported_popup(popups)
    if commit and already_imported_on_check:
        dismiss_error_popups(target_pid)
        close_modal_form(target_pid, "Import purchase data")
        time.sleep(0.2)
        popups = get_popups(target_pid)

    import_clicked = False
    map_screen_opened = False
    map_find_clicked = False
    auto_mapped = False
    masters_result = None
    manual_mapped = 0
    unmapped_remaining = None
    map_status_before = None
    map_status_after = None
    map_loaded_bill = ""
    map_error = ""
    manual_debug = {}
    prompt_debug = []
    update_inward_clicked = False
    update_inward_confirmed = False
    update_inward_done_clicked = False
    serial_no = ""
    inward_no = ""
    update_inward_confirmation_error = ""
    update_inward_blocked_reason = ""
    timings = {}
    if commit and ((not popups and import_btn and import_btn["enabled"]) or already_imported_on_check):
        t_import = time.time()
        saw_fatal = False
        if not already_imported_on_check:
            set_overlay_status("Importing bill into Samarth…")
            post_click(import_btn["hwnd"])
            import_clicked = True
            popups = []
            # Import can take 20s+ on a busy PC. Wait for the Map Items screen and answer the
            # "Proceed to Mapping" prompt the moment it appears — it may be a #32770 dialog OR
            # a VB6 modal form, so every tick checks both (no fixed 60 s stall, no missed prompt).
            import_deadline = time.time() + 60.0
            while time.time() < import_deadline:
                if _find_map_items(target_pid) and not get_popups(target_pid) and not find_modal_forms(target_pid):
                    break
                pr = handle_map_prompt_popups(target_pid, rounds=1)
                if pr.get("kinds"):
                    prompt_debug.extend(pr["kinds"])
                    set_overlay_status("Proceeding to Map Items…")
                popups = get_popups(target_pid)
                if any(_is_fatal_popup(p) for p in popups):
                    saw_fatal = True
                    break
                if popups:
                    dismiss_error_popups(target_pid)
                time.sleep(0.08)
        timings["import_to_map_screen_sec"] = round(time.time() - t_import, 2)
        after = get_import_fields(dlg) if user32.IsWindow(dlg) else {}
        af = after.get("fields", {})
        if not af.get("bill_number", {}).get("text", "").strip():
            # Import dialog closes once Map Items opens; preserve the pre-import checked fields.
            af = checked_fields
        has_error_popup = saw_fatal or any(_is_fatal_popup(p) for p in popups)
        # Wait for Map Items if it is not open yet (usually it appears within ~100 ms).
        map_win = 0
        t_map_wait = time.time()
        set_overlay_status("Waiting for Map Items screen…")
        map_deadline = time.time() + (3.0 if already_imported_on_check else 20.0)
        while time.time() < map_deadline:
            map_win = _find_map_items(target_pid)
            if map_win:
                break
            pr = handle_map_prompt_popups(target_pid, rounds=1)
            if pr.get("kinds"):
                prompt_debug.extend(pr["kinds"])
                set_overlay_status("Proceeding to Map Items…")
            popups = get_popups(target_pid)
            if any(_is_fatal_popup(p) for p in popups):
                break
            if popups:
                dismiss_error_popups(target_pid)
            time.sleep(0.08)
        timings["map_screen_wait_sec"] = round(time.time() - t_map_wait, 2)
        map_win = _find_map_items(target_pid) or map_win
        popups = get_popups(target_pid)
        # Auto-click harmless confirmation/info OK popups (e.g. "Imported successfully")
        if popups and not has_error_popup:
            dismiss_error_popups(target_pid)
            time.sleep(0.15)
            popups = get_popups(target_pid)
        _map_err = ""
        if (map_win or (not popups and not has_error_popup)) and mdi:
            # One bad window handle must never lose the fact that the bill WAS imported:
            # every mapping sub-step is guarded and reported in map_error.
            try:
                if not map_win:
                    map_win, _map_err = open_map_items_with_retry(target_pid, mdi)
                map_win = resolve_map_window(target_pid, map_win, reopen=False) or map_win
                popups = get_popups(target_pid)
                map_screen_opened = bool(map_win)
                bill_no_now = af.get("bill_number", {}).get("text", "").strip() or checked_bill_no
                map_error = _map_err or ""
                if map_win:
                    map_status_before = read_map_status(target_pid, map_win)
                    # Ensure the freshly imported bill is loaded (load_map_bill skips Find when already loaded).
                    if bill_no_now:
                        set_overlay_status(f"Loading bill {bill_no_now}…")
                        load_out = load_map_bill(target_pid, map_win, bill_no_now)
                        if load_out.get("map_win"):
                            map_win = load_out["map_win"]
                        map_find_clicked = bool(load_out.get("find_clicked"))
                        map_loaded_bill = str(load_out.get("loaded_bill") or "")
                        if load_out.get("error"):
                            map_error = load_out["error"]
                        time.sleep(0.1)
                    map_win = resolve_map_window(target_pid, map_win, reopen=False) or map_win
                    if map_win:
                        set_overlay_status("Running AUTO Map…")
                        auto_mapped, map_win = _click_auto_map_with_retry(target_pid, map_win, manual_debug=manual_debug)
                    # Check Map Item code panel FIRST (fast OCR match against existing items),
                    # and only open Item Master to check/create masters for items STILL unmapped!
                    if map_win:
                        dbg_dir = r"C:\medical-automation\data" if os.path.isdir(r"C:\medical-automation\data") else os.path.dirname(csv_path)
                        map_win, masters_result, manual_mapped, unmapped_remaining, map_status_after = _run_mapping_passes_with_retry(
                            target_pid, map_win, plan, bill_no=bill_no_now, manual_debug=manual_debug, debug_dir=dbg_dir, initial_masters=masters_result
                        )
                        retry_error = str((map_status_after or {}).get("mapping_error") or "")
                        if retry_error:
                            map_error = (f"{map_error}; " if map_error else "") + retry_error
                        if not auto_mapped and (map_status_after or {}).get("unmapped") != 0:
                            auto_errors = "; ".join(manual_debug.get("auto_map_retry_errors") or [])
                            if auto_errors:
                                map_error = (f"{map_error}; " if map_error else "") + f"AUTO Map failed after retries: {auto_errors}"
                    popups = get_popups(target_pid)
                else:
                    popups = get_popups(target_pid)
            except Exception as exc:
                map_error = (f"{map_error}; " if map_error else "") + f"{type(exc).__name__}: {exc}"
                map_win = _find_map_items(target_pid) or map_win
                popups = get_popups(target_pid)

    if commit and post_update_inward:
        expected_items = len((plan or {}).get("items") or [])
        inward_out = _execute_update_inward(
            target_pid,
            map_win,
            reconciled,
            (plan or {}).get("bill_no") or checked_bill_no,
            map_loaded_bill,
            expected_items,
            map_status_after,
            map_error,
            popups,
        )
        update_inward_clicked = inward_out["clicked"]
        update_inward_confirmed = inward_out["confirmed"]
        update_inward_done_clicked = inward_out["done_clicked"]
        serial_no = inward_out["serial_no"]
        inward_no = inward_out["inward_no"]
        update_inward_confirmation_error = inward_out["error"]
        update_inward_blocked_reason = inward_out["blocked_reason"]
        popups = inward_out["popups"]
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
        "map_loaded_bill": map_loaded_bill,
        "map_error": map_error,
        "update_inward_requested": bool(post_update_inward),
        "update_inward_clicked": update_inward_clicked,
        "update_inward_confirmed": update_inward_confirmed,
        "update_inward_done_clicked": update_inward_done_clicked,
        "serial_no": serial_no,
        "inward_no": inward_no,
        "update_inward_confirmation_error": update_inward_confirmation_error,
        "update_inward_blocked_reason": update_inward_blocked_reason,
        "masters": masters_result,
        "manual_debug": manual_debug,
        "prompt_debug": prompt_debug,
        "timings": timings,
        "popups": popups,
    }

def handle_map_unmapped(target_pid, bill_no="", plan=None, commit=True, post_update_inward=False, reconciled=False):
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
    map_loaded_bill = ""
    map_error = ""
    auto_mapped = False
    masters_result = None
    manual_mapped = 0
    manual_debug = {}
    try:
        if str(bill_no or "").strip():
            load_out = load_map_bill(target_pid, map_win, str(bill_no).strip())
            if load_out.get("map_win"):
                map_win = load_out["map_win"]
            map_find_clicked = bool(load_out.get("find_clicked"))
            map_loaded_bill = str(load_out.get("loaded_bill") or "")
            if load_out.get("error"):
                map_error = load_out["error"]
            time.sleep(0.1)
        map_win = resolve_map_window(target_pid, map_win, reopen=False) or map_win
        if map_win:
            set_overlay_status("Running AUTO Map…")
            auto_mapped, map_win = _click_auto_map_with_retry(target_pid, map_win, manual_debug=manual_debug)
        # Check Map Item code panel FIRST, then Item Master only for items still unmapped.
        if map_win:
            dbg_dir = r"C:\medical-automation\data" if os.path.isdir(r"C:\medical-automation\data") else ""
            map_win, masters_result, manual_mapped, unmapped_remaining, st_check = _run_mapping_passes_with_retry(
                target_pid, map_win, plan, bill_no=str(bill_no or "").strip(), manual_debug=manual_debug, debug_dir=dbg_dir, initial_masters=masters_result
            )
            retry_error = str((st_check or {}).get("mapping_error") or "")
            if retry_error:
                map_error = (f"{map_error}; " if map_error else "") + retry_error
            if not auto_mapped and (st_check or {}).get("unmapped") != 0:
                auto_errors = "; ".join(manual_debug.get("auto_map_retry_errors") or [])
                if auto_errors:
                    map_error = (f"{map_error}; " if map_error else "") + f"AUTO Map failed after retries: {auto_errors}"
    except Exception as exc:
        map_error = (f"{map_error}; " if map_error else "") + f"{type(exc).__name__}: {exc}"
    map_win = resolve_map_window(target_pid, map_win, reopen=False) or map_win
    st_after = read_map_status(target_pid, map_win) if map_win else {"mapped": None, "unmapped": None, "raw": "", "source": ""}
    unmapped_remaining = st_after.get("unmapped")
    if unmapped_remaining is None and map_win:
        lay = _map_grid_layout(map_win)
        if not lay.get("err"):
            unmapped_remaining = sum(1 for r in (lay.get("rows") or []) if r.get("unmapped"))
    popups = get_popups(target_pid)
    update_inward_clicked = False
    update_inward_confirmed = False
    update_inward_done_clicked = False
    serial_no = ""
    inward_no = ""
    update_inward_confirmation_error = ""
    update_inward_blocked_reason = ""
    if commit and post_update_inward:
        inward_out = _execute_update_inward(
            target_pid,
            map_win,
            reconciled,
            bill_no,
            map_loaded_bill,
            len((plan or {}).get("items") or []),
            st_after,
            map_error,
            popups,
        )
        update_inward_clicked = inward_out["clicked"]
        update_inward_confirmed = inward_out["confirmed"]
        update_inward_done_clicked = inward_out["done_clicked"]
        serial_no = inward_out["serial_no"]
        inward_no = inward_out["inward_no"]
        update_inward_confirmation_error = inward_out["error"]
        update_inward_blocked_reason = inward_out["blocked_reason"]
        popups = inward_out["popups"]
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
        "map_loaded_bill": map_loaded_bill,
        "map_error": map_error,
        "update_inward_requested": bool(post_update_inward),
        "update_inward_clicked": update_inward_clicked,
        "update_inward_confirmed": update_inward_confirmed,
        "update_inward_done_clicked": update_inward_done_clicked,
        "serial_no": serial_no,
        "inward_no": inward_no,
        "update_inward_confirmation_error": update_inward_confirmation_error,
        "update_inward_blocked_reason": update_inward_blocked_reason,
        "masters": masters_result,
        "manual_debug": manual_debug,
        "popups": get_popups(target_pid),
    }
