"""Retry behavior for the Samarth mapping orchestration (Windows client)."""

import os
import sys
from pathlib import Path
from unittest.mock import patch

if os.name != "nt":
    print("SKIP: importer retry checks require the Windows Samarth client")
else:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from samarth import importer

    def test_does_not_retry_explicit_automation_cancel():
        from samarth.overlay import AutomationCancelled

        with (
            patch.object(importer, "resolve_map_window", return_value=123),
            patch.object(importer, "raise_mdi_child"),
            patch.object(importer, "click_auto_map", side_effect=AutomationCancelled("Cancelled by user")) as click,
            patch.object(importer.time, "sleep"),
        ):
            try:
                importer._click_auto_map_with_retry(1, 123)
            except AutomationCancelled:
                pass
            else:
                raise AssertionError("Explicit cancellation must propagate")
        assert click.call_count == 1

        with patch.object(importer, "_run_mapping_passes", side_effect=AutomationCancelled("Cancelled by user")) as run:
            try:
                importer._run_mapping_passes_with_retry(1, 123, {})
            except AutomationCancelled:
                pass
            else:
                raise AssertionError("Mapping cancellation must propagate")
        assert run.call_count == 1

    def test_retries_auto_map_after_exception():
        with (
            patch.object(importer, "resolve_map_window", return_value=123),
            patch.object(importer, "raise_mdi_child"),
            patch.object(importer, "click_auto_map", side_effect=[RuntimeError("transient"), True]) as click,
            patch.object(importer.time, "sleep"),
        ):
            result = importer._click_auto_map_with_retry(1, 123, manual_debug={})
        assert result == (True, 123)
        assert click.call_count == 2

    def test_quit_map_items_refuses_stale_or_wrong_window_handle():
        from samarth import mapping

        with (
            patch.object(mapping, "_find_map_items", return_value=999),
            patch.object(mapping, "enum_children") as children,
        ):
            assert mapping._quit_map_items(1, 123) is False
        children.assert_not_called()

    def test_stall_retries_do_not_quit_the_loaded_map_screen():
        with (
            patch.object(importer, "set_overlay_status"),
            patch.object(importer, "dismiss_error_popups"),
            patch.object(importer, "ensure_no_modal_open"),
            patch.object(importer, "resolve_map_window", return_value=123),
            patch.object(importer, "_find_map_items", return_value=123),
            patch.object(importer, "_quit_map_items") as quit_map,
            patch.object(importer, "load_map_bill") as reload_bill,
            patch.object(importer, "click_auto_map", return_value=True),
            patch.object(importer, "ensure_masters_for_unmapped_rows", return_value={"items_created": 0}),
            patch.object(importer, "auto_manual_map_unmapped_rows", return_value=0),
            patch.object(importer, "raise_mdi_child"),
            patch.object(importer, "read_map_status", return_value={"mapped": 1, "unmapped": 1}),
            patch.object(importer.time, "sleep"),
        ):
            importer._run_mapping_passes(1, 123, {"items": []}, bill_no="BILL-1")
        assert quit_map.call_count == 0
        assert reload_bill.call_count == 0

    def test_retries_mapping_after_exception():
        success = (123, None, 1, 0, {"mapped": 2, "unmapped": 0})
        debug = {}
        with (
            patch.object(importer, "_run_mapping_passes", side_effect=[RuntimeError("transient"), success]) as run,
            patch.object(importer, "dismiss_error_popups"),
            patch.object(importer, "find_window_matching", return_value=None),
            patch.object(importer, "handle_map_prompt_popups"),
            patch.object(importer, "ensure_no_modal_open"),
            patch.object(importer, "resolve_map_window", return_value=123),
            patch.object(importer, "raise_mdi_child"),
            patch.object(importer, "click_auto_map"),
            patch.object(importer.time, "sleep"),
        ):
            result = importer._run_mapping_passes_with_retry(1, 123, {}, manual_debug=debug)
        assert run.call_count == 2
        assert result == success
        assert "transient" in debug["mapping_retry_errors"][0]

    def test_reports_exhausted_mapping_retries():
        debug = {}
        with (
            patch.object(importer, "_run_mapping_passes", side_effect=RuntimeError("persistent")) as run,
            patch.object(importer, "dismiss_error_popups"),
            patch.object(importer, "find_window_matching", return_value=None),
            patch.object(importer, "handle_map_prompt_popups"),
            patch.object(importer, "ensure_no_modal_open"),
            patch.object(importer, "resolve_map_window", return_value=123),
            patch.object(importer, "raise_mdi_child"),
            patch.object(importer, "click_auto_map"),
            patch.object(importer, "read_map_status", return_value={"mapped": 1, "unmapped": 1}),
            patch.object(importer.time, "sleep"),
        ):
            result = importer._run_mapping_passes_with_retry(1, 123, {}, manual_debug=debug, max_attempts=3)
        assert run.call_count == 3
        assert "persistent" in result[4]["mapping_error"]
        assert len(debug["mapping_retry_errors"]) == 3

    if __name__ == "__main__":
        test_does_not_retry_explicit_automation_cancel()
        test_retries_auto_map_after_exception()
        test_quit_map_items_refuses_stale_or_wrong_window_handle()
        test_stall_retries_do_not_quit_the_loaded_map_screen()
        test_retries_mapping_after_exception()
        test_reports_exhausted_mapping_retries()
        print("PASS importer mapping retry checks")
