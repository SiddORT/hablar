"""Generate representative XLSX files for the Excel/LibreOffice export check.

Run from the workspace root:
    uv run --project . python artifacts/api-server/tests/generate_export_app_check.py

The script prints a temporary directory containing four workbooks to open in
Excel and LibreOffice. See EXPORT_SPREADSHEET_APPS.md for the repeatable checks.
"""
import argparse
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from download_log import HEADERS as LOG_HEADERS, WIDTHS as LOG_WIDTHS
from waitlist_export import build_xlsx, xlsx_file


def fixtures():
    waitlist_rows = [
        (1, "amira@example.test", "+15550000001", "2026-12-26 09:00 UTC"),
        (2, "ben@example.test", "+15550000002", "2026-12-25 10:30 UTC"),
    ]
    log_rows = [
        (1, "2026-12-26 09:00 UTC", "Amira Admin", "hablar-waitlist-2026-12-26.xlsx",
         "Excel", "Waitlist", 2, "All entries", "192.0.2.10", "Firefox on Linux"),
        (2, "2026-12-25 10:30 UTC", "Ben Admin", "hablar-waitlist-2026-12-25.csv",
         "CSV", "Agent Portal", 5, "2026-12-25 to 2026-12-25", "192.0.2.11",
         "Chrome on macOS"),
    ]
    return {
        "waitlist-populated.xlsx": build_xlsx(
            [row[1:] for row in waitlist_rows]),
        "waitlist-header-only.xlsx": build_xlsx([]),
        "download-logs-populated.xlsx": xlsx_file(
            "Download Logs", LOG_HEADERS, LOG_WIDTHS, log_rows),
        "download-logs-header-only.xlsx": xlsx_file(
            "Download Logs", LOG_HEADERS, LOG_WIDTHS, []),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output-dir",
        type=Path,
        help="Directory for the four workbooks (defaults to a new temporary directory).",
    )
    args = parser.parse_args()
    output_dir = args.output_dir or Path(tempfile.mkdtemp(prefix="hablar-export-app-check-"))
    output_dir.mkdir(parents=True, exist_ok=True)
    workbooks = fixtures()
    for name, workbook in workbooks.items():
        (output_dir / name).write_bytes(workbook)
    print(f"Generated Excel/LibreOffice check workbooks in: {output_dir.resolve()}")
    for name in workbooks:
        print(f"  {name}")


if __name__ == "__main__":
    main()
