"""OCR fail-closed checks; run on the Windows Samarth client (pywin32 required)."""

import os
import sys

if os.name != "nt":
    raise SystemExit("SKIP: Win32 OCR matcher tests require the Windows Samarth client")

from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from samarth.mapping import _ocr_row_matches, _should_continue_grid_scan


def test_dolo_highlight_ocr_survives_lookalike():
    assert _ocr_row_matches("DOLO 650 TAB", "15 Tab", "OOLO 650", "15 Tab")


def test_prince_volume_mismatch_is_rejected():
    assert not _ocr_row_matches("PRINCE EAU DE COLOGNE", "200 ML", "PRINCE EAU DE COLOGNE", "100 ML")


def test_ketorol_dt_is_not_ketorol_ot():
    assert not _ocr_row_matches("KETOROL DT (15TAB)", "15 Tab", "KETOROL OT", "15 Tab")


def test_grid_scan_continues_past_old_page_limit():
    seen = {(("01", "ITEM A"),), (("02", "ITEM B"),), (("03", "ITEM C"),), (("04", "ITEM D"),), (("05", "ITEM E"),), (("06", "ITEM F"),), (("07", "ITEM G"),)}
    next_page = (("08", "ITEM H"),)
    assert _should_continue_grid_scan(remaining=1, page_moved=True, page_sig=next_page, seen_sigs=seen)


def test_grid_scan_stops_when_scroll_does_not_move():
    page = (("01", "ITEM A"),)
    assert not _should_continue_grid_scan(remaining=1, page_moved=False, page_sig=page, seen_sigs=set())


def test_grid_scan_stops_when_page_repeats():
    page = (("01", "ITEM A"),)
    assert not _should_continue_grid_scan(remaining=1, page_moved=True, page_sig=page, seen_sigs={page})


def test_ezorb_joints_tab_f_matches_ezorb_joint():
    assert _ocr_row_matches("EZORB JOINTS TAB[F]", "10 Tab", "EZORB JOINT", "IOT")


def test_tofadoz_5mg_matches_tofadoz_5_and_rejects_mcg():
    assert _ocr_row_matches("TOFADOZ 5MG TAB", "10 Tab", "TOFADOZ 5", "10T")
    assert _ocr_row_matches("TOFADOZ 5MG TAB[F]", "10 Tab", "TOFADOZ 5MG", "10T")
    assert not _ocr_row_matches("TOFADOZ 5MG TAB", "10 Tab", "TOFADOZ 5MCG", "10T")


def test_flexabenz_dot4_ocr_matches():
    assert _ocr_row_matches("FLEX.4BENZ GEL 30GM", "30GM", "FLEXABENZ GEL 30GM", "30GM")
    # Ensure FLEXABENZ variants never cross-match each other
    assert not _ocr_row_matches("FLEXABENZ 30GM GEL", "30GM", "FLEXABENZ PLUS TAB", "10T")
    assert not _ocr_row_matches("FLEXABENZ 30GM GEL", "30GM", "FLEXABENZ ER", "10C")
    assert not _ocr_row_matches("FLEXABENZ 30GM GEL", "30GM", "FLEXABENZ TAB", "10T")


def test_space_merged_brand_ocr_matches():
    assert _ocr_row_matches("OVAFLO Q 10", "10 TAB", "OVAFLOQ 10", "10T")
    assert _ocr_row_matches("OVAFLO Q 10", "10 TAB", "OVAFLOO 10", "10T")
    assert _ocr_row_matches("CALCIMAX K2", "15T", "CALCIMAXK2", "15T")
    assert not _ocr_row_matches("OVAFLO Q 10", "10 TAB", "OVAFLO 10", "10T")
    assert not _ocr_row_matches("OVAFLO Q 10", "10 TAB", "OVAFLO CAP", "10CAP")


if __name__ == "__main__":
    for test in (test_dolo_highlight_ocr_survives_lookalike, test_prince_volume_mismatch_is_rejected, test_ketorol_dt_is_not_ketorol_ot, test_grid_scan_continues_past_old_page_limit, test_grid_scan_stops_when_scroll_does_not_move, test_grid_scan_stops_when_page_repeats, test_ezorb_joints_tab_f_matches_ezorb_joint, test_tofadoz_5mg_matches_tofadoz_5_and_rejects_mcg, test_flexabenz_dot4_ocr_matches, test_space_merged_brand_ocr_matches):
        test()
        print(f"PASS {test.__name__}")
    print("ALL 10 CLIENT MAPPING CHECKS PASSED")
