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
UTF8_BOM = b"\xef\xbb\xbf"


def signed_up(value, display) -> str:
    """The table's date and time in the system timezone, with its UTC offset."""
    offset = value.astimezone(display.zone).strftime("%z")
    return f"{display.format(value, seconds=True)} UTC{offset[:3]}:{offset[3:5]}"


def csv_text(value: str) -> str:
    return f"'{value}" if value.startswith(FORMULA_STARTS) else value


def csv_line(values) -> bytes:
    """Encode one CSV row without retaining the rest of the file."""
    output = io.StringIO(newline="")
    writer = csv.writer(output, quoting=csv.QUOTE_ALL)
    writer.writerow(values)
    return output.getvalue().encode("utf-8")


def csv_chunks(headers, rows):
    """Yield a BOM and individually encoded CSV rows."""
    yield UTF8_BOM
    yield csv_line(headers)
    for row in rows:
        yield csv_line(row)


async def async_csv_chunks(headers, rows):
    """Yield a BOM and individually encoded rows from an async iterable."""
    yield UTF8_BOM
    yield csv_line(headers)
    try:
        async for row in rows:
            yield csv_line(row)
    finally:
        close = getattr(rows, "aclose", None)
        if close:
            await close()


def csv_file(headers, rows) -> bytes:
    """Build a CSV in memory for callers that explicitly need bytes."""
    return b"".join(csv_chunks(headers, rows))


def xlsx_file(title, headers, widths, rows) -> bytes:
    """rows hold numbers or text; text never becomes a formula or a number."""
    output = io.BytesIO()
    # in_memory: no temporary files containing private data.
    with xlsxwriter.Workbook(output, {"in_memory": True}) as workbook:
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

        def add_sheet(sheet_number):
            if sheet_number == 1:
                sheet_title = title
            else:
                suffix = f" {sheet_number}"
                sheet_title = f"{title[:31 - len(suffix)]}{suffix}"
            worksheet = workbook.add_worksheet(sheet_title)
            for column, width in enumerate(widths):
                worksheet.set_column(column, column, width)
            worksheet.freeze_panes(1, 0)
            worksheet.repeat_rows(0)
            for column, header in enumerate(headers):
                worksheet.write(0, column, header, header_formats[column])
            return worksheet

        sheet_number = 1
        sheet = add_sheet(sheet_number)
        sheet_row = 0

        def finish_sheet(worksheet, data_row):
            if headers:
                worksheet.autofilter(0, 0, data_row, len(headers) - 1)

        for number, row in enumerate(rows, 1):
            if sheet_row == XLSX_MAX_DATA_ROWS:
                finish_sheet(sheet, sheet_row)
                sheet_number += 1
                sheet = add_sheet(sheet_number)
                sheet_row = 0
            sheet_row += 1
            for column, value in enumerate(row):
                if isinstance(value, int):
                    sheet.write_number(sheet_row, column, value)
                    continue
                value = value or ""
                # write_string never creates a formula or a number.
                sheet.write_string(sheet_row, column, value,
                                   quoted if value.startswith(FORMULA_STARTS) else text)
        finish_sheet(sheet, sheet_row)
    return output.getvalue()


def build_csv(rows, phone_pattern) -> bytes:
    """rows: (email or None, phone or None, signed-up text), newest first."""
    return csv_file(HEADERS, (
        csv_contact_row(number, email, phone, when, phone_pattern)
        for number, (email, phone, when) in enumerate(rows, 1)
    ))


def csv_contact_row(number, email, phone, when, phone_pattern):
    if phone and phone_pattern.fullmatch(phone):
        # Excel reads a bare +digits field as a number. A constant text formula
        # keeps it exact; the strict pattern leaves no room for anything else.
        phone = f'="{phone}"'
    else:
        phone = csv_text(phone or "")
    return number, csv_text(email or ""), phone, when


def build_xlsx(rows) -> bytes:
    return xlsx_file("Waitlist", HEADERS, (8, 36, 20, 40),
                     [(number, *row) for number, row in enumerate(rows, 1)])
