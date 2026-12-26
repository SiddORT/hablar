# Spreadsheet app check for XLSX exports

Generate the four workbooks from the same builders used by the API:

```sh
uv run --project . python artifacts/api-server/tests/generate_export_app_check.py
```

The command prints the temporary directory containing the samples. To keep
them in a known location instead, pass `--output-dir /path/to/export-check`.
Open all four files in both Microsoft Excel and LibreOffice Calc.

## Populated workbooks

For `waitlist-populated.xlsx`, confirm a dropdown control appears in each of
the four headers. Open and apply a filter in each column, one at a time, and
confirm the matching row remains visible:

| Header | Sample value |
| --- | --- |
| Sr. No. | `1` |
| Email | `amira@example.test` |
| Phone | `+15550000001` |
| Signed up | `2026-12-26 09:00 UTC` |

For `download-logs-populated.xlsx`, confirm the dropdown control appears and
works in all ten headers. Apply and clear a filter for each column; use the
first sample row's value in that column. This checks text, number, date/time,
and long-text columns.

## Header-only workbooks

Open `waitlist-header-only.xlsx` and `download-logs-header-only.xlsx`. Confirm
that every header retains its bold, dark text and pastel fill, and that each
header still has a dropdown control that opens. The waitlist colors are orange,
pink, lavender, and blue. The Download Logs colors repeat the orange, pink,
lavender, blue, and green sequence twice.

## Existing automated coverage

`test_waitlist_contacts.py` verifies that both populated and header-only exports
contain the expected AutoFilter range and themed header styles. The app check
above supplements those XML-level assertions by exercising the controls in the
spreadsheet applications.
