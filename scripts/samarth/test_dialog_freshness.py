from samarth.dialog_freshness import is_fresh_dialog


def test_rejects_a_dialog_that_preexisted_the_row_action():
    assert not is_fresh_dialog(200, {100, 200})


def test_accepts_a_new_dialog_handle():
    assert is_fresh_dialog(201, {100, 200})


def test_rejects_empty_dialog_handles():
    assert not is_fresh_dialog(0, set())
    assert not is_fresh_dialog(None, set())


if __name__ == "__main__":
    test_rejects_a_dialog_that_preexisted_the_row_action()
    test_accepts_a_new_dialog_handle()
    test_rejects_empty_dialog_handles()
    print("PASS manual-map dialog freshness checks")
