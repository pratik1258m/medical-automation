"""Fail-closed eligibility checks for the Samarth Update Inward action."""
import re


def inward_done_details(popups):
    if not isinstance(popups, list) or len(popups) != 1 or not isinstance(popups[0], dict):
        return None
    popup = popups[0]
    if str(popup.get("title") or "").strip().casefold() != "done":
        return None
    text = " ".join(str(part or "") for part in (popup.get("texts") or []))
    match = re.search(r"Serial\s+No\.?\s*(\d+).*?New\s+Inward\s+No\.?\s*(\d+)\s+generated", text, re.IGNORECASE)
    if not match:
        return None
    return {"serial_no": match.group(1), "inward_no": match.group(2), "done_text": text}


def update_confirmation_yes_button(popups):
    if not isinstance(popups, list) or len(popups) != 1:
        return None
    popup = popups[0] if isinstance(popups[0], dict) else {}
    text = " ".join(str(part or "") for part in (popup.get("texts") or [])).casefold()
    if "continue to update imported purchase data" not in " ".join(text.split()):
        return None
    for button in popup.get("buttons") or []:
        label = str(button.get("text") or "").replace("&", "").strip().casefold()
        if label == "yes" and button.get("hwnd"):
            return button["hwnd"]
    return None


def update_inward_block_reason(reconciled, expected_bill, loaded_bill, expected_items,
                               map_status, map_error="", popups=None):
    if not reconciled:
        return "Gateway invoice totals are not confirmed as reconciled."
    expected_bill = str(expected_bill or "").strip()
    loaded_bill = str(loaded_bill or "").strip()
    if not expected_bill or loaded_bill.casefold() != expected_bill.casefold():
        return "The exact expected bill is not confirmed as loaded in Map Items."
    if not isinstance(expected_items, int) or expected_items <= 0:
        return "Expected item count is missing or invalid."
    status = map_status if isinstance(map_status, dict) else {}
    mapped = status.get("mapped")
    unmapped = status.get("unmapped", status.get("unmapped_remaining"))
    if not isinstance(mapped, int) or not isinstance(unmapped, int):
        return "Samarth did not provide a complete mapped/unmapped count."
    if mapped != expected_items or unmapped != 0:
        return f"Mapping is incomplete (mapped={mapped}, unmapped={unmapped}, expected={expected_items})."
    if str(map_error or "").strip():
        return f"Mapping reported an error: {map_error}"
    if popups:
        return "A Samarth popup is still open."
    return ""
