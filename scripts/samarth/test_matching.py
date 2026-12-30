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


if __name__ == "__main__":
    tests = [
        test_complete_empty_search_is_a_real_no_match,
        test_failed_search_must_not_be_treated_as_no_match,
        test_partial_search_failure_is_conservatively_incomplete,
        test_volume_pack_must_not_match_when_candidate_volume_is_missing,
        test_different_volume_packs_are_rejected,
    ]
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
    print(f"ALL {len(tests)} SAMARTH LOOKUP TESTS PASSED")
