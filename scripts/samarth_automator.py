#!/usr/bin/env python3
"""
Fast Win32 automation bridge for Samarth GST Retail Chemist (SS_GST2.0 / ssretail_gst.exe).

Thin CLI entry point & compatibility re-export layer over scripts/samarth/:
  - samarth.win32_ui : Win32/VB6 primitives, modals, popups, Windows OCR
  - samarth.matching : Pure-Python medicine/company/bill matching helpers
  - samarth.masters  : Supplier, Company, and Item Master lookup & creation
  - samarth.mapping  : Map Items screen, bill picker, grid OCR, AUTO/Enter mapping
  - samarth.importer : High-level import-file and map-unmapped workflows
"""
import argparse
import json
import os
import sys

# Ensure scripts/ is on sys.path whether executed as a script or imported as a module.
_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from samarth.win32_ui import *  # noqa: F401,F403,E402
from samarth.matching import *  # noqa: F401,F403,E402
from samarth.masters import *   # noqa: F401,F403,E402
from samarth.mapping import *   # noqa: F401,F403,E402
from samarth.importer import *  # noqa: F401,F403,E402
from samarth.win32_ui import (  # noqa: E402
    FORMAT_LABELS,
    MENU_IDS,
    find_samarth_pid,
    inspect_all,
    open_screen,
)
from samarth.masters import (  # noqa: E402
    handle_create_company,
    handle_create_item,
    handle_ensure_masters,
    handle_lookup_supplier,
    inspect_find_dialog,
)
from samarth.importer import (  # noqa: E402
    confirm_update_inward_prompt,
    handle_check_or_import,
    handle_map_unmapped,
)
from samarth.overlay import AutomationCancelled, start_overlay, set_overlay_status, stop_overlay  # noqa: F401,E402

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["inspect", "open", "check-file", "import-file", "create-company", "create-item", "lookup-supplier", "inspect-find", "ensure-masters", "map-unmapped", "confirm-update-inward"])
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
    parser.add_argument("--post-update-inward", action="store_true")
    parser.add_argument("--reconciled", action="store_true")
    args = parser.parse_args()

    try:
        if args.action == "import-file" and args.commit:
            start_overlay("Starting Samarth automation…", "Getting things ready…")
        elif args.action == "ensure-masters" and args.commit:
            start_overlay("Checking items gently…", "Getting things ready…")
        elif args.action == "map-unmapped":
            start_overlay(f"Matching {args.bill_no or 'items'}…", "Getting things ready…")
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
            if args.action == "import-file" and args.commit:
                bill_lbl = str((plan_data or {}).get("bill_no") or args.bill_no or "bill")
                start_overlay(f"Working on {bill_lbl}…", "Opening Import Purchase…", samarth_pid=pid)
            result = handle_check_or_import(pid, args.csv, args.format, args.supplier_code, args.supplier_name, commit=(args.action == "import-file" and args.commit), plan=plan_data, post_update_inward=args.post_update_inward, reconciled=args.reconciled)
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
            if args.commit:
                bill_lbl = str(plan_data.get("bill_no") or "").strip()
                start_overlay("Checking items gently…", f"Scanning {bill_lbl or 'your bill'}…", samarth_pid=pid)
            result = handle_ensure_masters(pid, plan_data, commit=args.commit)
        elif args.action == "confirm-update-inward":
            start_overlay("Updating inward…", "Confirming Update Inward…", samarth_pid=pid)
            result = confirm_update_inward_prompt(pid)
        elif args.action == "map-unmapped":
            plan_data = None
            if args.plan_file:
                with open(args.plan_file, "r", encoding="utf-8") as fh:
                    plan_data = json.load(fh)
            start_overlay(f"Matching {args.bill_no or 'items'}…", "Opening Map Items…", samarth_pid=pid)
            result = handle_map_unmapped(pid, args.bill_no, plan=plan_data, commit=True, post_update_inward=args.post_update_inward, reconciled=args.reconciled)
        else:
            raise RuntimeError(f"Unsupported action: {args.action}")
        if args.out:
            try:
                with open(args.out, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps(result, default=str))
            except Exception:
                pass
        print(json.dumps(result), flush=True)
    except AutomationCancelled as exc:
        print(json.dumps({"ok": False, "cancelled": True, "error": str(exc)}), flush=True)
        sys.exit(2)
    except Exception as exc:
        import traceback
        tb = traceback.format_exc().strip().splitlines()
        short_tb = " | ".join(line.strip() for line in tb[-4:])
        print(json.dumps({"ok": False, "error": f"{exc} [{short_tb}]"}), flush=True)
        sys.exit(1)
    finally:
        stop_overlay()


if __name__ == "__main__":
    main()
