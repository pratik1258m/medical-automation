"""Focused regression checks for Samarth's safety-critical lookup decisions."""

from matching import _item_lookup_failure, item_matches_strictly


def test_complete_empty_search_is_a_real_no_match():
    assert _item_lookup_failure(search_completed=True, search_failed=False) is False


def test_failed_search_must_not_be_treated_as_no_match():
    assert _item_lookup_failure(search_completed=False, search_failed=True) is True


def test_partial_search_failure_is_conservatively_incomplete():
    assert _item_lookup_failure(search_completed=True, search_failed=True) is True


def test_volume_pack_must_not_match_when_candidate_volume_is_missing():
    assert not item_matches_strictly(
        "PRINCE EAU DE COLOGNE", "200 ML", "PRINCE EAU DE COLOGNE", ""
    )


def test_different_volume_packs_are_rejected():
    assert not item_matches_strictly(
        "PRINCE EAU DE COLOGNE", "200 ML", "PRINCE EAU DE COLOGNE", "100 ML"
    )


def test_trailing_f_marker_is_ignored():
    assert item_matches_strictly(
        "TOFADOZ 5MG TAB[F]", "10 Tab", "TOFADOZ 5MG", "10T"
    )
    assert item_matches_strictly(
        "TOFADOZ 5MG TAB (F)", "10 Tab", "TOFADOZ 5", "10T"
    )


def test_real_screenshot_bill_variants_match():
    from matching import _row_needs_remap

    # Bill 26441892 (CHIMANLAL)
    assert item_matches_strictly("NEZACT AZ NASAL SPR", "", "NEZACT AZ NASAL SPRAY", "SPRAY")
    assert item_matches_strictly("NEPATOP OD EYE DROP", "3M1", "NEPATOP OD EYE DROP", "3 ML")
    # Bill IDB26536802 (INNLIFE)
    assert item_matches_strictly("RE-XITE CD3 TAB", "15 TAB", "REXITE CD3 TAB", "15 TAB")
    assert item_matches_strictly("PAN 40 TAB@ (FULL LO", "15 TAB", "PAN 40 TAB", "15 TAB")
    assert item_matches_strictly("CALCIMAX FORTE + TAB", "30 TAB", "CALCIMAX FORTE PLUS TAB", "30 TAB")
    assert not item_matches_strictly("CALCIMAX FORTE + TAB", "30 TAB", "CALCIMAX FORTE TAB", "30 TAB")
    # Blank pack must not trigger false remap on matching strengths
    row = {"unmapped": False, "our_code": "48750", "our_desc": "PAN 40 TAB", "our_pack": "15 TAB"}
    assert not _row_needs_remap(row, {"description": "PAN 40 TAB", "packing": ""})


if __name__ == "__main__":
    tests = [
        test_complete_empty_search_is_a_real_no_match,
        test_failed_search_must_not_be_treated_as_no_match,
        test_partial_search_failure_is_conservatively_incomplete,
        test_volume_pack_must_not_match_when_candidate_volume_is_missing,
        test_different_volume_packs_are_rejected,
        test_trailing_f_marker_is_ignored,
        test_real_screenshot_bill_variants_match,
    ]
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
    print(f"ALL {len(tests)} SAMARTH LOOKUP TESTS PASSED")
