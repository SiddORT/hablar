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


def signed_up(value, display) -> str:
    """The table's date and time in the system timezone, with its UTC offset."""
    offset = value.astimezone(display.zone).strftime("%z")
    return f"{display.format(value, seconds=True)} UTC{offset[:3]}:{offset[3:5]}"


def _csv_text(value: str) -> str:
    return f"'{value}" if value.startswith(FORMULA_STARTS) else value


def build_csv(rows, phone_pattern) -> bytes:
    """rows: (email or None, phone or None, signed-up text), newest first."""
    output = io.StringIO(newline="")
    writer = csv.writer(output, quoting=csv.QUOTE_ALL)
    writer.writerow(HEADERS)
    for number, (email, phone, when) in enumerate(rows, 1):
        if phone and phone_pattern.fullmatch(phone):
            # Excel reads a bare +digits field as a number. A constant text formula
            # keeps it exact; the strict pattern leaves no room for anything else.
            phone = f'="{phone}"'
        else:
            phone = _csv_text(phone or "")
        writer.writerow((number, _csv_text(email or ""), phone, when))
    # The byte order mark tells Excel the file is UTF-8.
    return output.getvalue().encode("utf-8-sig")


def build_xlsx(rows) -> bytes:
    output = io.BytesIO()
    # in_memory: no temporary files containing contacts.
    with xlsxwriter.Workbook(output, {"in_memory": True}) as workbook:
        sheet = workbook.add_worksheet("Waitlist")
        bold = workbook.add_format({"bold": True})
        text = workbook.add_format({"num_format": "@"})
        # Stays text even if someone edits the cell and presses Enter.
        quoted = workbook.add_format({"num_format": "@", "quote_prefix": True})
        sheet.set_column(0, 0, 8)
        sheet.set_column(1, 1, 36)
        sheet.set_column(2, 2, 20)
        sheet.set_column(3, 3, 40)
        sheet.freeze_panes(1, 0)
        sheet.write_row(0, 0, HEADERS, bold)
        for number, row in enumerate(rows, 1):
            sheet.write_number(number, 0, number)
            for column, value in enumerate(row, 1):
                value = value or ""
                # write_string never creates a formula or a number.
                sheet.write_string(number, column, value,
                                   quoted if value.startswith(FORMULA_STARTS) else text)
    return output.getvalue()
