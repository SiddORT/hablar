"""Builds the waitlist export files entirely in memory; nothing is written to disk."""
import csv
import io

import xlsxwriter

HEADERS = ("Sr. No.", "Email", "Phone", "Signed up")
MEDIA_TYPES = {
    "csv": "text/csv; charset=utf-8",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}
# Leading characters a spreadsheet may treat as the start of a formula.
FORMULA_STARTS = ("=", "+", "-", "@", "\t", "\r", "\n", "\uff1d", "\uff0b", "\uff0d", "\uff20")
XLSX_HEADER_COLORS = ("#ffe6c7", "#ffd9e7", "#eadcff", "#d8e8ff", "#d2f4ea")
XLSX_MAX_ROWS = 1_048_576
XLSX_MAX_DATA_ROWS = XLSX_MAX_ROWS - 1  # The first row contains the headers.


class XlsxRowLimitExceeded(ValueError):
    """Raised rather than returning a workbook that omits rows past Excel's limit."""


def check_xlsx_row_count(row_count: int) -> None:
    if row_count > XLSX_MAX_DATA_ROWS:
        raise XlsxRowLimitExceeded(
            f"Excel exports support up to {XLSX_MAX_DATA_ROWS:,} data rows. "
            "Choose CSV or narrow the date range."
        )


def signed_up(value, display) -> str:
    """The table's date and time in the system timezone, with its UTC offset."""
    offset = value.astimezone(display.zone).strftime("%z")
    return f"{display.format(value, seconds=True)} UTC{offset[:3]}:{offset[3:5]}"


def csv_text(value: str) -> str:
    return f"'{value}" if value.startswith(FORMULA_STARTS) else value


def csv_file(headers, rows) -> bytes:
    """rows hold numbers, or text already made safe for a spreadsheet."""
    output = io.StringIO(newline="")
    writer = csv.writer(output, quoting=csv.QUOTE_ALL)
    writer.writerow(headers)
    writer.writerows(rows)
    # The byte order mark tells Excel the file is UTF-8.
    return output.getvalue().encode("utf-8-sig")


def xlsx_file(title, headers, widths, rows) -> bytes:
    """rows hold numbers or text; text never becomes a formula or a number."""
    if hasattr(rows, "__len__"):
        check_xlsx_row_count(len(rows))
    output = io.BytesIO()
    # in_memory: no temporary files containing private data.
    with xlsxwriter.Workbook(output, {"in_memory": True}) as workbook:
        sheet = workbook.add_worksheet(title)
        header_formats = [
            workbook.add_format({
                "bold": True,
                "font_color": "#151417",
                "bg_color": XLSX_HEADER_COLORS[column % len(XLSX_HEADER_COLORS)],
                "pattern": 1,
            })
            for column in range(len(headers))
        ]
        text = workbook.add_format({"num_format": "@"})
        # Stays text even if someone edits the cell and presses Enter.
        quoted = workbook.add_format({"num_format": "@", "quote_prefix": True})
        for column, width in enumerate(widths):
            sheet.set_column(column, column, width)
        sheet.freeze_panes(1, 0)
        sheet.repeat_rows(0)
        for column, header in enumerate(headers):
            sheet.write(0, column, header, header_formats[column])
        last_row = 0
        for number, row in enumerate(rows, 1):
            check_xlsx_row_count(number)
            last_row = number
            for column, value in enumerate(row):
                if isinstance(value, int):
                    sheet.write_number(number, column, value)
                    continue
                value = value or ""
                # write_string never creates a formula or a number.
                sheet.write_string(number, column, value,
                                   quoted if value.startswith(FORMULA_STARTS) else text)
        if headers:
            sheet.autofilter(0, 0, last_row, len(headers) - 1)
    return output.getvalue()


def build_csv(rows, phone_pattern) -> bytes:
    """rows: (email or None, phone or None, signed-up text), newest first."""
    lines = []
    for number, (email, phone, when) in enumerate(rows, 1):
        if phone and phone_pattern.fullmatch(phone):
            # Excel reads a bare +digits field as a number. A constant text formula
            # keeps it exact; the strict pattern leaves no room for anything else.
            phone = f'="{phone}"'
        else:
            phone = csv_text(phone or "")
        lines.append((number, csv_text(email or ""), phone, when))
    return csv_file(HEADERS, lines)


def build_xlsx(rows) -> bytes:
    check_xlsx_row_count(len(rows))
    return xlsx_file("Waitlist", HEADERS, (8, 36, 20, 40),
                     [(number, *row) for number, row in enumerate(rows, 1)])
