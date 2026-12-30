from posting_gate import update_inward_block_reason


def test_allows_fully_mapped_bill_even_without_reconciliation():
    assert update_inward_block_reason(False, "B-1", "B-1", 2, {"mapped": 2, "unmapped": 0}) == ""


def test_blocks_when_bill_or_counts_are_not_exact():
    status = {"mapped": 2, "unmapped": 0}
    assert update_inward_block_reason(True, "B-1", "B-2", 2, status)
    assert update_inward_block_reason(True, "B-1", "B-1", 3, status)
    assert update_inward_block_reason(True, "B-1", "B-1", 2, {"mapped": None, "unmapped": 0})
    assert update_inward_block_reason(True, "B-1", "B-1", 2, {"mapped": 2, "unmapped": None})


def test_blocks_mapping_errors_and_popups():
    status = {"mapped": 2, "unmapped": 0}
    assert update_inward_block_reason(True, "B-1", "B-1", 2, status, map_error="failed")
    assert update_inward_block_reason(True, "B-1", "B-1", 2, status, popups=[{"texts": ["Error"]}])


def test_allows_only_fully_reconciled_exact_bill():
    assert update_inward_block_reason(True, "B-1", "B-1", 2, {"mapped": 2, "unmapped": 0}) == ""


def test_blocks_unmapped_or_incomplete_mapping():
    assert update_inward_block_reason(True, "B-1", "B-1", 2, {"mapped": 1, "unmapped": 1})


def test_importer_regex_is_not_shadowed_by_conditional_local_import():
    import ast
    from pathlib import Path

    source = Path(__file__).with_name("importer.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    function = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "handle_check_or_import")
    nested_re_import = any(
        isinstance(node, (ast.Import, ast.ImportFrom))
        and any((alias.asname or alias.name.split(".")[0]) == "re" for alias in node.names)
        for node in ast.walk(function)
    )
    assert not nested_re_import, "local re import shadows module-level re during Update Inward button scan"


def test_update_confirmation_accepts_only_exact_confirmation_prompt():
    from posting_gate import update_confirmation_yes_button

    popup = {
        "title": "Update?",
        "texts": ["Continue to Update imported purchase data ? "],
        "buttons": [{"hwnd": 10, "text": "&Yes"}, {"hwnd": 11, "text": "&No"}],
    }
    assert update_confirmation_yes_button([popup]) == 10
    assert update_confirmation_yes_button([{**popup, "texts": ["Delete imported purchase data?"]}]) is None
    assert update_confirmation_yes_button([{**popup, "buttons": [{"hwnd": 11, "text": "&No"}]}]) is None


def test_done_popup_extracts_serial_and_inward_numbers_only():
    from posting_gate import inward_done_details

    popup = {
        "title": "Done",
        "texts": ["Serial No. 50034 updated and New Inward No.53017 generated"],
        "buttons": [{"hwnd": 12, "text": "OK"}],
    }
    assert inward_done_details([popup]) == {"serial_no": "50034", "inward_no": "53017", "done_text": popup["texts"][0]}
    assert inward_done_details([{**popup, "texts": ["Something else completed"]}]) is None
    assert inward_done_details([{**popup, "title": "Warning"}]) is None


if __name__ == "__main__":
    test_allows_fully_mapped_bill_even_without_reconciliation()
    test_blocks_when_bill_or_counts_are_not_exact()
    test_blocks_mapping_errors_and_popups()
    test_allows_only_fully_reconciled_exact_bill()
    test_blocks_unmapped_or_incomplete_mapping()
    test_importer_regex_is_not_shadowed_by_conditional_local_import()
    test_update_confirmation_accepts_only_exact_confirmation_prompt()
    test_done_popup_extracts_serial_and_inward_numbers_only()
    print("8 posting gate checks passed")
