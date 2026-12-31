"""Pure geometry helpers for Win32 ListView selection."""


def visible_row_y(list_top, item_index, top_index, header_height=26, row_height=18):
    """Return the screen Y coordinate for an item after it has been scrolled visible."""
    return int(list_top) + int(header_height) + (int(item_index) - int(top_index)) * int(row_height)
