from samarth.listview_geometry import visible_row_y


def test_visible_row_uses_offset_after_scroll():
    # Item 12 is the third visible row when the ListView has scrolled to item 10.
    assert visible_row_y(200, item_index=12, top_index=10) == 262


def test_visible_row_first_item_without_scroll():
    assert visible_row_y(200, item_index=1, top_index=0) == 244


if __name__ == "__main__":
    test_visible_row_uses_offset_after_scroll()
    test_visible_row_first_item_without_scroll()
    print("PASS ListView row geometry checks")
