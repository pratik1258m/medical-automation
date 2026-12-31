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


def test_ocr_dot4_and_shared_prefix_non_collision():
    from matching import _unmapped_row_match_score

    # OCR '.4' inside brand word ('FLEX.4BENZ' -> 'FLEXABENZ') must match cleanly without breaking D3/PAN 40
    assert item_matches_strictly("FLEX.4BENZ 30GM GEL", "30GM", "FLEXABENZ GEL 30GM", "30GM")
    assert item_matches_strictly("FLEX.4BENZ 30GM GEL", "", "FLEXABENZ GEL 30GM", "30GM")
    assert not item_matches_strictly("DOLO 650 TAB", "15 TAB", "PAN 40 TAB", "15 TAB")

    plan_items = [
        {"description": "VERITEST ALPHA 50MG TAB", "packing": "10 TAB", "supplier_item_code": "990301"},
        {"description": "VERITEST BETA 100MG SYP", "packing": "100 ML", "supplier_item_code": "990302"},
        {"description": "FLEXABENZ 30GM GEL", "packing": "30GM", "supplier_item_code": "12228"},
    ]
    beta_row = {"supp_desc": "VERITEST BETA 100M", "supp_pack": "", "supp_code": ""}
    alpha_sc = _unmapped_row_match_score(plan_items[0], beta_row)
    beta_sc = _unmapped_row_match_score(plan_items[1], beta_row)
    assert alpha_sc == 0 and beta_sc >= 75

    flex_row = {"supp_desc": "FLEX.4BENZ 30GM GEL", "supp_pack": "30GM", "supp_code": ""}
    assert _unmapped_row_match_score(plan_items[2], flex_row) >= 90

    # Samarth OCR sometimes reads the printed 30GM as "30B M"; that must not
    # become phantom B/M variant modifiers and block the correct existing item.
    noisy_flex_row = {"supp_desc": "FLEX.4BENZ 30GM GEL", "supp_pack": "30B M", "supp_code": ""}
    assert _unmapped_row_match_score(plan_items[2], noisy_flex_row) >= 90
    assert item_matches_strictly("FLEX.4BENZ 30GM GEL", "30B M", "FLEXABENZ GEL 30GM", "30GM")

    zynova_item = {"description": "ZYNOVA 100MG SYP", "packing": "100 ML", "supplier_item_code": "994201"}
    zynova_row = {"supp_desc": "ZYNOVA IOOMG syp", "supp_pack": "", "supp_code": ""}
    assert _unmapped_row_match_score(zynova_item, zynova_row) >= 75

    from matching import _unmapped_row_match_score
    with_missing_pack = {"description": "ALPHA 20MG SYP", "packing": "100 ML"}
    noisy_strength = {"supp_desc": "ALPHA 2O MG SYP", "supp_pack": "", "supp_code": ""}
    wrong_strength_unit = {"supp_desc": "ALPHA 20MCG SYP", "supp_pack": "", "supp_code": ""}
    assert _unmapped_row_match_score(with_missing_pack, noisy_strength) >= 75
    assert _unmapped_row_match_score(with_missing_pack, wrong_strength_unit) == 0


def test_unmapped_brand_with_attached_ocr_digit_still_matches_plan():
    from matching import _unmapped_row_match_score, item_matches_strictly

    plan_item = {"description": "ORVEXA 20MG TAB", "packing": "10 TAB", "supplier_item_code": "994101"}
    ocr_row = {"supp_desc": "ORVEX4 20MG TAB", "supp_pack": "10 TAB", "supp_code": ""}
    assert _unmapped_row_match_score(plan_item, ocr_row) >= 90
    assert item_matches_strictly("ORVEXA 20MG TAB", "10 TAB", "ORVEX4 20MG TAB", "10 TAB")


def test_unit_aware_ocr_normalization_is_generic():
    from matching import _parse_med_strict

    gram_pack = _parse_med_strict("NEUTRAL GEL 30B M", "30B M")
    assert gram_pack["vols"] == ["30gm"] and gram_pack["units"] == ["gm"]

    strength = _parse_med_strict("ALPHA 2O MG TAB", "10 TAB")
    assert strength["desc_strengths"] == [20.0] and strength["units"] == ["mg"]

    # OCR digit substitutions are corrected only before recognized measurement units.
    from matching import _med_clean
    assert _med_clean("B12 PLUS") == "b12 plus"


def test_manual_map_variant_signature_uses_supplier_description():
    from matching import medicine_variant_signature

    # A stale cached Samarth descriptor must not turn a Flexabenz Gel lookup
    # into the unrelated OLMIN tablet variant.
    supplier = medicine_variant_signature("FLEXABENZ 30GM GEL", "30GM")
    candidate = medicine_variant_signature("FLEXABENZ GEL 30GM", "30GM")
    stale = medicine_variant_signature("OLMIN 20MG TAB", "10T")
    assert supplier == candidate
    assert supplier != stale


if __name__ == "__main__":
    tests = [
        test_complete_empty_search_is_a_real_no_match,
        test_failed_search_must_not_be_treated_as_no_match,
        test_partial_search_failure_is_conservatively_incomplete,
        test_volume_pack_must_not_match_when_candidate_volume_is_missing,
        test_different_volume_packs_are_rejected,
        test_trailing_f_marker_is_ignored,
        test_real_screenshot_bill_variants_match,
        test_ocr_dot4_and_shared_prefix_non_collision,
        test_unmapped_brand_with_attached_ocr_digit_still_matches_plan,
        test_unit_aware_ocr_normalization_is_generic,
        test_manual_map_variant_signature_uses_supplier_description,
    ]
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
    print(f"ALL {len(tests)} SAMARTH LOOKUP TESTS PASSED")