"""Real-Postgres/ASGI checks in a disposable schema; no real contacts are read."""
import csv
import io
import json
import os
from pathlib import Path
import secrets
import sys
import unittest
import uuid
import zipfile
from datetime import datetime, timedelta
from xml.etree import ElementTree
from unittest.mock import AsyncMock, patch

import asyncpg
from fastapi.responses import StreamingResponse
from starlette.requests import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import download_log
import fastapi_app
from fastapi_app import (WaitlistExportInput, app, _contact_lookup_hash,
                         _database_connection_args, _encrypt_contact)
from auth_crypto import decrypt, lookup
from auth_store import audit, insert_record, now, stamp, update_record
from download_log import import_waitlist_exports
from migrate import CONVERSIONS
import waitlist_export
from waitlist_export import XLSX_HEADER_COLORS, xlsx_file

ROOT = Path(__file__).resolve().parents[3]
EMAIL, PHONE = "contact@example.com", "+919876543210"


def _xlsx_workbook_rows(content):
    namespace = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    with zipfile.ZipFile(io.BytesIO(content)) as book:
        workbook = ElementTree.fromstring(book.read("xl/workbook.xml"))
        names = [
            sheet.get("name")
            for sheet in workbook.findall("m:sheets/m:sheet", namespace)
        ]
        strings = ["".join(item.itertext()) for item in ElementTree.fromstring(
            book.read("xl/sharedStrings.xml")).findall("m:si", namespace)]
        sheet_files = sorted(
            (name for name in book.namelist()
             if name.startswith("xl/worksheets/sheet") and name.endswith(".xml")),
            key=lambda name: int(name.rsplit("sheet", 1)[1].removesuffix(".xml")),
        )
        sheets = []
        for sheet_file in sheet_files:
            sheet = ElementTree.fromstring(book.read(sheet_file))
            if sheet.findall(".//m:f", namespace):
                raise AssertionError(f"Unexpected spreadsheet formula in {sheet_file}")
            rows = []
            for row in sheet.findall(".//m:row", namespace):
                cells = []
                for cell in row.findall("m:c", namespace):
                    value = cell.findtext("m:v", "", namespace)
                    cells.append(("text", strings[int(value)]) if cell.get("t") == "s"
                                 else ("number", value))
                rows.append(cells)
            sheets.append(rows)
    return names, sheets


class XlsxExportLimitTests(unittest.IsolatedAsyncioTestCase):
    def test_xlsx_sheets_repeat_headers_and_keep_global_row_numbers(self):
        rows = [(number, f"record-{number}") for number in range(1, 6)]
        with patch.object(waitlist_export, "XLSX_MAX_DATA_ROWS", 2):
            content = xlsx_file("Records", ("Sr. No.", "Value"), (10, 24), rows)

        names, sheets = _xlsx_workbook_rows(content)
        self.assertEqual(names, ["Records", "Records 2", "Records 3"])
        self.assertEqual([len(sheet) for sheet in sheets], [3, 3, 2])
        self.assertTrue(all(sheet[0] == [("text", "Sr. No."), ("text", "Value")]
                            for sheet in sheets))
        data = [row for sheet in sheets for row in sheet[1:]]
        self.assertEqual(data, [
            [("number", str(number)), ("text", f"record-{number}")]
            for number in range(1, 6)
        ])
        namespace = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        with zipfile.ZipFile(io.BytesIO(content)) as book:
            filters = []
            for sheet_number in range(1, 4):
                worksheet = ElementTree.fromstring(
                    book.read(f"xl/worksheets/sheet{sheet_number}.xml"))
                filters.append(worksheet.find("m:autoFilter", namespace).get("ref"))
        self.assertEqual(filters, ["A1:B3", "A1:B3", "A1:B2"])


class _EmptyTransactionPool:
    def acquire(self):
        return _EmptyTransaction()


class _EmptyTransaction:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    def transaction(self):
        return _EmptyTransaction()


def _request():
    return Request({
        "type": "http", "method": "POST", "scheme": "https",
        "path": "/", "query_string": b"", "headers": [],
        "client": ("192.0.2.18", 5555), "server": ("contacts.invalid", 443),
        "app": app,
    })


def _restore_pool(previous_pool):
    if previous_pool is None:
        del app.state.db_pool
    else:
        app.state.db_pool = previous_pool


@unittest.skipUnless(os.environ.get("WAITLIST_CONTACTS_POSTGRES_TESTS") == "1",
                     "Set WAITLIST_CONTACTS_POSTGRES_TESTS=1 for disposable database checks.")
class WaitlistContactTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = "contacts_check_" + uuid.uuid4().hex
        args = _database_connection_args(os.environ["DATABASE_URL"])
        self.admin = await asyncpg.connect(**args)
        await self.admin.execute(f'CREATE SCHEMA "{self.schema}"')
        args["server_settings"]["search_path"] = f"{self.schema},public"
        self.pool = await asyncpg.create_pool(**args, min_size=1, max_size=2)
        self.previous_pool = getattr(app.state, "db_pool", None)
        app.state.db_pool = self.pool
        self.role, self.user, self.sid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        self.token = secrets.token_urlsafe(32)
        at = now()
        session = {"start_time": stamp(at), "last_activity": stamp(at),
                   "idle_deadline": stamp(at + timedelta(minutes=30)),
                   "absolute_deadline": stamp(at + timedelta(hours=8)),
                   "stop_time": None, "stop_reason": None, "processed_at": None,
                   "login_event_id": str(uuid.uuid4()), "logout_event_id": None}
        async with self.pool.acquire() as conn:
            # Every migration, so the waitlist and audit tables match the real ones.
            for path in sorted((ROOT / "lib/db/drizzle").glob("*.sql")):
                await conn.execute(path.read_text())
                if path.name in CONVERSIONS:
                    await CONVERSIONS[path.name](conn)
            # Guard against touching real data if a migration ever pins a schema.
            self.assertEqual(await conn.fetchval(
                "SELECT relnamespace::regnamespace::text FROM pg_class "
                "WHERE oid='waitlist_signups'::regclass"), self.schema)
            await insert_record(conn, "roles", self.role, {"label": "superadmin"},
                                id=self.role, lookup_hash=lookup("role", str(self.role)))
            await insert_record(conn, "users", self.user, {"enabled": True}, id=self.user,
                                role_id=self.role, email_lookup_hash=lookup("email", str(self.user)))
            await insert_record(conn, "auth_sessions", self.sid, session,
                                id=self.sid, user_id=self.user, token_hash=lookup("session", self.token))
            for field, value, age in (("email", EMAIL, 2), ("phone", PHONE, 1)):
                await conn.execute(
                    f"INSERT INTO waitlist_signups ({field}_ciphertext, {field}_lookup_hash,"
                    " encryption_key_version, consent_version, privacy_notice_version,"
                    " terms_version, created_at) VALUES($1,$2,1,'v','v','v',$3)",
                    _encrypt_contact(value, field), _contact_lookup_hash(value, field),
                    at - timedelta(days=age))

    async def asyncTearDown(self):
        app.state.db_pool = self.previous_pool
        await self.pool.close()
        await self.admin.execute(f'DROP SCHEMA "{self.schema}" CASCADE')
        await self.admin.close()

    async def view(self, body=None, *, authenticated=True, intent=True,
                   origin="https://contacts.invalid", action="view", area="waitlist"):
        path, raw = f"/api/auth/{area}/{action}", json.dumps(body or {}).encode()
        headers = [(b"host", b"contacts.invalid"), (b"origin", origin.encode()),
                   (b"content-type", b"application/json")]
        if authenticated:
            headers.append((b"cookie", f"hablar_admin={self.token}".encode()))
        if intent:
            headers.append((b"x-hablar-intent", b"admin"))
        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
                 "http_version": "1.1", "method": "POST", "scheme": "https", "path": path,
                 "raw_path": path.encode(), "query_string": b"", "root_path": "",
                 "headers": headers, "client": ("192.0.2.18", 5555),
                 "server": ("contacts.invalid", 443)}
        messages = []

        async def receive():
            return {"type": "http.request", "body": raw, "more_body": False}

        async def send(message):
            messages.append(message)

        await app(scope, receive, send)
        start = next(m for m in messages if m["type"] == "http.response.start")
        content = b"".join(m.get("body", b"") for m in messages
                           if m["type"] == "http.response.body")
        self.headers = dict(start["headers"])
        self.assertEqual(self.headers[b"cache-control"], b"no-store")
        self.content = content
        return start["status"], content.decode(errors="replace")

    async def export(self, format, dates=None, **options):
        return await self.view({"format": format, **(dates or {})}, action="export", **options)

    async def count_export(self, dates=None, **options):
        return await self.view(dates or {}, action="export/count", **options)

    async def add(self, field, value, days_ago):
        await self.pool.execute(
            f"INSERT INTO waitlist_signups ({field}_ciphertext, {field}_lookup_hash,"
            " encryption_key_version, consent_version, privacy_notice_version,"
            " terms_version, created_at) VALUES($1,$2,1,'v','v','v',$3)",
            _encrypt_contact(value, field), _contact_lookup_hash(value, field),
            now() - timedelta(days=days_ago))

    def csv_rows(self):
        self.assertTrue(self.content.startswith(b"\xef\xbb\xbf"))
        return list(csv.reader(io.StringIO(self.content.decode("utf-8-sig"), newline="")))

    def xlsx_rows(self):
        """Cell values as (type, text); also proves the workbook holds no formulas."""
        with zipfile.ZipFile(io.BytesIO(self.content)) as book:
            self.assertIsNone(book.testzip())
        _, sheets = _xlsx_workbook_rows(self.content)
        return sheets[0]

    def xlsx_sheets(self):
        return _xlsx_workbook_rows(self.content)

    def xlsx_header_styles(self):
        """Header fill and font styling, in worksheet column order."""
        ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        with zipfile.ZipFile(io.BytesIO(self.content)) as book:
            sheet = ElementTree.fromstring(book.read("xl/worksheets/sheet1.xml"))
            styles = ElementTree.fromstring(book.read("xl/styles.xml"))
        fills = styles.find("m:fills", ns).findall("m:fill", ns)
        fonts = styles.find("m:fonts", ns).findall("m:font", ns)
        cell_formats = styles.find("m:cellXfs", ns).findall("m:xf", ns)
        header = sheet.find(".//m:sheetData/m:row", ns)
        result = []
        for cell in header.findall("m:c", ns):
            cell_format = cell_formats[int(cell.get("s", "0"))]
            fill = fills[int(cell_format.get("fillId", "0"))]
            pattern = fill.find("m:patternFill", ns)
            foreground = pattern.find("m:fgColor", ns) if pattern is not None else None
            font = fonts[int(cell_format.get("fontId", "0"))]
            bold = font.find("m:b", ns) is not None
            font_color = font.find("m:color", ns)
            result.append((
                foreground.get("rgb")[-6:].lower() if foreground is not None else None,
                bold,
                font_color.get("rgb")[-6:].lower() if font_color is not None else None,
                pattern.get("patternType") if pattern is not None else None,
            ))
        return result

    def xlsx_filter_range(self):
        """Worksheet AutoFilter range, including the header row."""
        ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        with zipfile.ZipFile(io.BytesIO(self.content)) as book:
            sheet = ElementTree.fromstring(book.read("xl/worksheets/sheet1.xml"))
        auto_filter = sheet.find("m:autoFilter", ns)
        return auto_filter.get("ref") if auto_filter is not None else None

    def xlsx_print_title_rows(self):
        """Print-title row settings declared for the workbook's worksheet."""
        ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        with zipfile.ZipFile(io.BytesIO(self.content)) as book:
            workbook = ElementTree.fromstring(book.read("xl/workbook.xml"))
        return [
            defined_name.text
            for defined_name in workbook.findall(".//m:definedName", ns)
            if defined_name.get("name") == "_xlnm.Print_Titles"
        ]

    async def test_exports_hold_every_contact_newest_first_and_are_logged(self):
        # More than the largest page, so a paged export would be caught.
        for index in range(105):
            await self.add("email", f"bulk{index}@example.com", 10 + index)
        status, _ = await self.export("csv")
        self.assertEqual(status, 200)
        self.assertEqual(self.headers[b"content-type"], b"text/csv; charset=utf-8")
        self.assertRegex(self.headers[b"content-disposition"].decode(),
                         r'^attachment; filename="hablar-waitlist-\d{4}-\d\d-\d\d\.csv"$')
        rows = self.csv_rows()
        self.assertEqual(rows[0], ["Sr. No.", "Email", "Phone", "Signed up"])
        self.assertEqual(len(rows), 108)
        self.assertEqual(rows[1][:3], ["1", "", f'="{PHONE}"'])
        self.assertEqual(rows[2][:3], ["2", EMAIL, ""])
        self.assertEqual(rows[-1][:3], ["107", "bulk104@example.com", ""])
        self.assertRegex(rows[1][3], r" UTC\+05:30$")

        with patch.object(waitlist_export, "XLSX_MAX_DATA_ROWS", 50):
            status, _ = await self.export("xlsx")
        self.assertEqual(status, 200)
        self.assertIn(b'.xlsx"', self.headers[b"content-disposition"])
        book = self.xlsx_rows()
        sheet_names, sheets = self.xlsx_sheets()
        self.assertEqual(sheet_names, ["Waitlist", "Waitlist 2", "Waitlist 3"])
        self.assertEqual([len(sheet) for sheet in sheets], [51, 51, 8])
        self.assertTrue(all([text for _, text in sheet[0]] == rows[0]
                            for sheet in sheets))
        self.assertEqual([text for _, text in book[0]], rows[0])
        self.assertEqual(self.xlsx_header_styles(), [
            (color.removeprefix("#"), True, "151417", "solid")
            for color in XLSX_HEADER_COLORS[:4]
        ])
        self.assertEqual(self.xlsx_print_title_rows(), [
            "Waitlist!$1:$1", "'Waitlist 2'!$1:$1", "'Waitlist 3'!$1:$1",
        ])
        self.assertEqual(len(book), 51)
        self.assertEqual(self.xlsx_filter_range(), "A1:D51")
        self.assertEqual(book[1][:3], [("number", "1"), ("text", ""), ("text", PHONE)])
        self.assertEqual(book[2][:3], [("number", "2"), ("text", EMAIL), ("text", "")])
        all_data = [row for sheet in sheets for row in sheet[1:]]
        self.assertEqual(len(all_data), 107)
        self.assertEqual([row[0][1] for row in all_data],
                         [str(number) for number in range(1, 108)])
        self.assertEqual(all_data[-1][1], ("text", "bulk104@example.com"))

        events = [data for _, data in await self.audits()]
        self.assertEqual(sorted(data["event"] for data in events),
                         ["contacts_exported_csv", "contacts_exported_xlsx"])
        for data in events:
            self.assertEqual(
                set(data),
                {"event", "timestamp", "ip", "user_agent", "start_date", "end_date",
                 "date_range_recorded"},
            )
            self.assertIsNone(data["start_date"])
            self.assertIsNone(data["end_date"])
            self.assertTrue(data["date_range_recorded"])
            self.assertNotIn(EMAIL, json.dumps(data))
            self.assertNotIn(PHONE, json.dumps(data))

    async def test_interrupted_csv_export_keeps_audit_and_releases_stream_cursor(self):
        display = await fastapi_app.load_display_settings(self.pool)
        request = _request()
        with (
            patch.object(fastapi_app, "require_intent"),
            patch.object(fastapi_app, "load_display_settings",
                         new=AsyncMock(return_value=display)),
            patch.object(fastapi_app, "locked_session",
                         new=AsyncMock(return_value=(
                             {"user_id": self.user, "id": self.sid}, None))),
        ):
            response = await fastapi_app.export_waitlist_contacts(
                request, WaitlistExportInput(format="csv"))

        self.assertIsInstance(response, StreamingResponse)
        self.assertEqual(len(await self.audits()), 1)
        self.assertEqual(len(await self.downloads()), 1)
        chunks = response.body_iterator
        self.assertEqual(await anext(chunks), b"\xef\xbb\xbf")
        self.assertIn(b"Email", await anext(chunks))
        first_contact = await anext(chunks)
        self.assertIn(PHONE.encode(), first_contact)
        self.assertLess(self.pool.get_idle_size(), self.pool.get_size())
        await chunks.aclose()
        self.assertEqual(self.pool.get_idle_size(), self.pool.get_size())
        self.assertEqual(len(await self.audits()), 1)
        self.assertEqual(len(await self.downloads()), 1)

    async def test_formula_like_values_cannot_run(self):
        hostile = ["=1+1@example.com", "+sum@example.com", "-2@example.com",
                   "@cmd", "\t=1", "\uff1d1+1", '=HYPERLINK("x","y")']
        for index, value in enumerate(hostile):
            await self.add("email", value, -1 - index)
        await self.add("phone", "=1+1", -100)
        self.assertEqual((await self.export("csv"))[0], 200)
        rows = self.csv_rows()
        self.assertEqual(rows[1][2], "'=1+1")
        # Added oldest first above (days_ago falls as index rises), so newest is last added.
        self.assertEqual([row[1] for row in rows[2:9]], [f"'{v}" for v in reversed(hostile)])
        self.assertEqual((await self.export("xlsx"))[0], 200)
        texts = [text for row in self.xlsx_rows() for kind, text in row if kind == "text"]
        for value in [*hostile, "=1+1"]:
            self.assertIn(value, texts)

    async def test_empty_waitlist_exports_headings_only(self):
        await self.pool.execute("DELETE FROM waitlist_signups")
        self.assertEqual((await self.export("csv"))[0], 200)
        self.assertEqual(self.csv_rows(), [["Sr. No.", "Email", "Phone", "Signed up"]])
        self.assertEqual((await self.export("xlsx"))[0], 200)
        self.assertEqual(len(self.xlsx_rows()), 1)
        self.assertEqual(self.xlsx_print_title_rows(), ["Waitlist!$1:$1"])
        self.assertEqual(self.xlsx_header_styles(), [
            (color.removeprefix("#"), True, "151417", "solid")
            for color in XLSX_HEADER_COLORS[:4]
        ])
        self.assertEqual(self.xlsx_filter_range(), "A1:D1")
        self.assertEqual(len(await self.audits()), 2)

    async def test_refused_exports_return_nothing_and_log_nothing(self):
        for expected, options in ((401, {"authenticated": False}), (403, {"intent": False}),
                                  (403, {"origin": "https://evil.invalid"})):
            status, content = await self.count_export({"startDate": "2026-03-10"}, **options)
            self.assertEqual(status, expected)
            self.assertNotIn("count", content)
        for format in ("csv", "xlsx"):
            for expected, options in ((401, {"authenticated": False}), (403, {"intent": False}),
                                      (403, {"origin": "https://evil.invalid"})):
                status, content = await self.export(format, **options)
                self.assertEqual(status, expected)
                self.assertNotIn(EMAIL, content)
                self.assertNotIn(b"content-disposition", self.headers)
        self.assertEqual((await self.export("pdf"))[0], 422)
        await update_record(self.pool, "roles", self.role, {"label": "listener"})
        status, content = await self.export("csv")
        self.assertEqual(status, 401)
        self.assertNotIn(EMAIL, content)
        self.assertEqual(await self.audits(), [])

    async def test_no_file_is_returned_when_the_log_cannot_be_saved(self):
        await self.pool.execute("ALTER TABLE auth_audit ADD CONSTRAINT refuse CHECK (false)")
        for format in ("csv", "xlsx"):
            with self.assertRaises(asyncpg.CheckViolationError):
                await self.export(format)
        self.assertEqual(await self.audits(), [])
        self.assertEqual(await self.downloads(), [])

    async def test_viewing_and_export_match_the_same_signup_dates_in_the_system_timezone(self):
        await self.pool.execute("DELETE FROM waitlist_signups")
        # Default timezone is Asia/Kolkata (UTC+05:30): these sit either side of its midnights.
        for name, at in (("before", "2026-03-09T18:29:59+00:00"), ("first", "2026-03-09T18:30:00+00:00"),
                         ("last", "2026-03-11T18:29:59+00:00"), ("after", "2026-03-11T18:30:00+00:00")):
            await self.pool.execute(
                "INSERT INTO waitlist_signups (email_ciphertext, email_lookup_hash,"
                " encryption_key_version, consent_version, privacy_notice_version,"
                " terms_version, created_at) VALUES($1,$2,1,'v','v','v',$3)",
                _encrypt_contact(f"{name}@example.com", "email"),
                _contact_lookup_hash(f"{name}@example.com", "email"), datetime.fromisoformat(at))
        cases = (
            ({"startDate": "2026-03-10", "endDate": "2026-03-11"}, ["last", "first"]),
            ({"startDate": "2026-03-10", "endDate": "2026-03-10"}, ["first"]),
            ({"startDate": "2026-03-11"}, ["after", "last"]),
            ({"endDate": "2026-03-10"}, ["first", "before"]),
            ({"startDate": "2027-01-01", "endDate": "9999-12-31"}, []),
            ({"startDate": None, "endDate": None}, ["after", "last", "first", "before"]),
        )
        for dates, names in cases:
            expected = [f"{name}@example.com" for name in names]
            with self.subTest(dates=dates):
                count_status, count_body = await self.count_export(dates)
                self.assertEqual(count_status, 200)
                self.assertEqual(json.loads(count_body), {"count": len(names)})
                self.assertEqual((await self.export("csv", dates))[0], 200)
                self.assertEqual([row[1] for row in self.csv_rows()[1:]], expected)
                self.assertEqual((await self.export("xlsx", dates))[0], 200)
                self.assertEqual([row[1][1] for row in self.xlsx_rows()[1:]], expected)
                # One contact per page, so totals and paging must count matches only.
                pages = max(1, len(expected))
                seen = []
                for number in range(1, pages + 1):
                    status, content = await self.view({"page": number, "pageSize": 1, **dates})
                    body = json.loads(content)
                    self.assertEqual(status, 200)
                    self.assertEqual((body["page"], body["total"], body["totalPages"]),
                                     (number, len(expected), pages))
                    seen += [item["email"] for item in body["items"]]
                self.assertEqual(seen, expected)
                status, content = await self.view({"page": 9, "pageSize": 1, **dates})
                self.assertEqual(json.loads(content)["page"], pages)
        logged = [data for _, data in await self.audits()]
        events = [data for data in logged if data["event"] != "contacts_viewed"]
        self.assertEqual(len(logged) - len(events), sum(1 + max(1, len(names)) for _, names in cases))
        self.assertEqual(len(events), 2 * len(cases))
        actual_ranges = []
        for data in events:
            self.assertEqual(
                set(data),
                {"event", "timestamp", "ip", "user_agent", "start_date", "end_date",
                 "date_range_recorded"},
            )
            self.assertTrue(data["date_range_recorded"])
            self.assertNotIn(EMAIL, json.dumps(data))
            self.assertNotIn(PHONE, json.dumps(data))
            actual_ranges.append((data["start_date"], data["end_date"]))
        expected_ranges = [
            (dates.get("startDate"), dates.get("endDate"))
            for dates, _ in cases for _ in range(2)
        ]
        self.assertEqual(sorted(actual_ranges, key=str), sorted(expected_ranges, key=str))

    async def test_invalid_date_ranges_are_refused_and_not_logged(self):
        for dates in ({"startDate": "2026-03-11", "endDate": "2026-03-10"},
                      {"startDate": "2026-02-30"}, {"endDate": "10/03/2026"}, {"startDate": ""},
                      {"startDate": 0}, {"endDate": "2026-03-10T00:00:00"}):
            for format in ("csv", "xlsx"):
                with self.subTest(dates=dates, format=format):
                    status, content = await self.export(format, dates)
                    self.assertEqual(status, 422)
                    self.assertIn("valid dates", content)
                    self.assertNotIn(b"content-disposition", self.headers)
            count_status, count_content = await self.count_export(dates)
            self.assertEqual(count_status, 422)
            self.assertIn("valid dates", count_content)
            with self.subTest(dates=dates, action="view"):
                status, content = await self.view(dates)
                self.assertEqual(status, 422)
                self.assertIn("dates", content)
                self.assertNotIn(EMAIL, content)
        self.assertEqual(await self.audits(), [])

    async def audits(self):
        rows = await self.pool.fetch("SELECT * FROM auth_audit")
        return [(row, decrypt("auth_audit", row)) for row in rows]

    async def test_each_viewing_returns_contacts_and_is_logged_without_them(self):
        status, content = await self.view({"page": 1, "pageSize": 1})
        first = json.loads(content)
        self.assertEqual(status, 200)
        self.assertEqual((first["total"], first["totalPages"]), (2, 2))
        self.assertEqual((first["items"][0]["email"], first["items"][0]["phone"]), (None, PHONE))
        status, content = await self.view({"page": 9, "pageSize": 1})
        second = json.loads(content)
        self.assertEqual((status, second["page"], second["items"][0]["email"]), (200, 2, EMAIL))
        events = await self.audits()
        self.assertEqual(len(events), 2)
        for row, data in events:
            self.assertEqual((row["user_id"], row["session_id"]), (self.user, self.sid))
            # Date-scope fields belong to exports, so they stay empty for a viewing.
            self.assertEqual({field for field, value in data.items() if value is not None},
                             {"event", "timestamp", "ip", "user_agent"})
            self.assertEqual(data["event"], "contacts_viewed")

    async def test_refused_requests_return_nothing_and_log_nothing(self):
        for expected, options in ((401, {"authenticated": False}), (403, {"intent": False}),
                                  (403, {"origin": "https://evil.invalid"})):
            status, content = await self.view(**options)
            self.assertEqual(status, expected)
            self.assertNotIn(EMAIL, content)
        self.assertEqual((await self.view({"pageSize": 101}))[0], 422)
        await update_record(self.pool, "roles", self.role, {"label": "listener"})
        status, content = await self.view()
        self.assertEqual(status, 401)
        self.assertNotIn(EMAIL, content)
        self.assertEqual(await self.audits(), [])

    async def test_no_contacts_are_returned_when_the_log_cannot_be_saved(self):
        await self.pool.execute("ALTER TABLE auth_audit ADD CONSTRAINT refuse CHECK (false)")
        with self.assertRaises(asyncpg.CheckViolationError):
            await self.view()
        self.assertEqual(await self.audits(), [])

    async def downloads(self):
        rows = await self.pool.fetch("SELECT * FROM download_logs ORDER BY downloaded_at, id")
        return [(row, decrypt("download_logs", row)) for row in rows]

    async def logs(self, body=None, action="view", **options):
        return await self.view(body, action=action, area="download-logs", **options)

    async def listed(self, **body):
        status, content = await self.logs(body)
        self.assertEqual(status, 200)
        return json.loads(content)

    async def old_audit(self, event, at, **details):
        """An audit event written before download records existed."""
        event_id = uuid.uuid4()
        async with self.pool.acquire() as conn:
            await audit(conn, event_id, self.user, self.sid,
                        {"event": event, "timestamp": at, "ip": "198.51.100.7",
                         "user_agent": "Mozilla/5.0 (Windows NT 10.0) Firefox/130.0", **details})
        return event_id

    async def test_each_waitlist_export_format_is_recorded_once(self):
        dates = {"startDate": "2000-01-01"}
        self.assertEqual((await self.export("csv"))[0], 200)
        self.assertEqual((await self.export("xlsx", dates))[0], 200)
        # The history import must not copy exports that already have a record.
        await import_waitlist_exports(self.pool)
        records = await self.downloads()
        self.assertEqual({row["id"] for row, _ in records}, {row["id"] for row, _ in await self.audits()})
        self.assertEqual(len(records), 2)
        for (row, data), format, start in zip(records, ("csv", "xlsx"), (None, "2000-01-01")):
            self.assertEqual((row["user_id"], row["agent_id"]), (self.user, None))
            self.assertRegex(data["file_name"], rf"^hablar-waitlist-\d{{4}}-\d\d-\d\d\.{format}$")
            self.assertEqual((data["file_type"], data["source"], data["record_count"], data["ip"]),
                             (format, "Waitlist", "2", "192.0.2.18"))
            self.assertEqual((data["start_date"], data["end_date"], data["date_range_recorded"]),
                             (start, None, True))
            self.assertNotIn(EMAIL, json.dumps(data))
            self.assertNotIn(PHONE, json.dumps(data))
        body = await self.listed()
        self.assertEqual([item["fileType"] for item in body["items"]], ["Excel", "CSV"])
        self.assertEqual([item["scope"] for item in body["items"]],
                         ["From 2000-01-01 onward", "All entries"])

    async def test_earlier_exports_appear_without_guessed_details(self):
        unknown = await self.old_audit("contacts_exported_csv", "2026-01-01T10:00:00+00:00")
        everyone = await self.old_audit("contacts_exported_xlsx", "2026-01-02T10:00:00+00:00",
                                        date_range_recorded=True)
        ranged = await self.old_audit("contacts_exported_csv", "2026-01-03T10:00:00+00:00",
                                      date_range_recorded=True, start_date="2025-12-01",
                                      end_date="2025-12-31")
        await self.old_audit("contacts_viewed", "2026-01-04T10:00:00+00:00")
        await import_waitlist_exports(self.pool)
        await import_waitlist_exports(self.pool)
        items = (await self.listed())["items"]
        self.assertEqual([item["id"] for item in items], [str(ranged), str(everyone), str(unknown)])
        self.assertEqual([item["scope"] for item in items],
                         ["2025-12-01 to 2025-12-31 (inclusive)", "All entries", None])
        self.assertEqual(items[2], {
            "id": str(unknown), "downloadedAt": "2026-01-01T10:00:00+00:00",
            "downloadedBy": "Superadmin", "fileName": None, "fileType": "CSV", "source": "Waitlist",
            "recordCount": None, "scope": None, "ipAddress": "198.51.100.7",
            "device": "Firefox on Windows"})
        self.assertEqual((await self.logs({"format": "csv"}, "export"))[0], 200)
        row = self.csv_rows()[-1]
        self.assertEqual([row[3], row[6], row[7]], ["Not recorded"] * 3)

    async def test_download_log_search_matches_decrypted_details_and_filtered_exports(self):
        await update_record(self.pool, "users", self.user, {"enabled": True, "name": "Taylor Listener"})
        at = now()
        records = (
            ("hablar-monthly-report.csv", "csv", "Analytics"),
            ("hablar-agent-archive.xlsx", "xlsx", "Waitlist"),
            ("hablar-contact-list.csv", "csv", "Waitlist"),
        )
        async with self.pool.acquire() as conn, conn.transaction():
            for offset, (filename, filetype, source) in enumerate(records):
                record_id = uuid.uuid4()
                await insert_record(
                    conn, "download_logs", record_id,
                    {"file_name": filename, "file_type": filetype, "source": source,
                     "record_count": "1", "start_date": None, "end_date": None,
                     "date_range_recorded": True, "ip": None, "user_agent": None},
                    id=record_id, user_id=self.user, downloaded_at=at - timedelta(days=offset))

        for term, count in (("taylor listener", 3), ("REPORT", 1), ("analytics", 1),
                            ("excel", 1), ("archive.xlsx", 1)):
            with self.subTest(search=term):
                result = await self.listed(search=term)
                self.assertEqual(result["total"], count)
        result = await self.listed(search="waitlist")
        self.assertEqual(result["total"], 2)
        self.assertEqual(await self.listed(search="missing"), {
            "items": [], "total": 0, "page": 1, "pageSize": 10, "totalPages": 1})

        scope = {"startDate": "2000-01-01", "search": "archive"}
        status, content = await self.logs(scope, "export/count")
        self.assertEqual((status, json.loads(content)), (200, {"count": 1}))
        status, _ = await self.logs({"format": "csv", **scope}, "export")
        self.assertEqual(status, 200)
        rows = self.csv_rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1][3], "hablar-agent-archive.xlsx")
        self.assertEqual((await self.logs({"search": "x" * 201}))[0], 422)

    async def test_download_logs_filter_page_export_and_record_themselves(self):
        await self.pool.execute("DELETE FROM waitlist_signups")
        await update_record(self.pool, "users", self.user, {"enabled": True, "name": "=1+1"})
        # Either side of midnight in the default timezone (UTC+05:30).
        for at in ("2026-03-09T18:29:59+00:00", "2026-03-09T18:30:00+00:00",
                   "2026-03-10T18:29:59+00:00", "2026-03-10T18:30:00+00:00"):
            await self.old_audit("contacts_exported_csv", at, date_range_recorded=True)
        await import_waitlist_exports(self.pool)
        day = {"startDate": "2026-03-10", "endDate": "2026-03-10"}
        body = await self.listed(pageSize=1, page=9, **day)
        self.assertEqual((body["total"], body["page"], body["totalPages"]), (2, 2, 2))
        self.assertEqual(body["items"][0]["downloadedAt"], "2026-03-09T18:30:00+00:00")

        total = 4
        for format in ("csv", "xlsx"):
            for dates, count in ((day, 2), ({}, total)):
                if not dates:
                    count = total
                with self.subTest(format=format, dates=dates):
                    status, content = await self.logs(dates, "export/count")
                    self.assertEqual(json.loads(content), {"count": count})
                    if format == "xlsx":
                        with patch.object(waitlist_export, "XLSX_MAX_DATA_ROWS", 1):
                            export_status, _ = await self.logs(
                                {"format": format, **dates}, "export")
                    else:
                        export_status, _ = await self.logs(
                            {"format": format, **dates}, "export")
                    self.assertEqual(export_status, 200)
                    self.assertRegex(self.headers[b"content-disposition"].decode(),
                                     rf'filename="hablar-download-logs-[0-9-]{{10}}\.{format}"$')
                    if format == "csv":
                        rows = self.csv_rows()
                        self.assertEqual(rows[1][2], "'=1+1")
                    else:
                        sheet_names, sheets = self.xlsx_sheets()
                        self.assertEqual(len(sheets), count)
                        self.assertEqual(sheet_names[0], "Download Logs")
                        self.assertTrue(all(
                            [text for _, text in sheet[0]]
                            == ["Sr. No.", "Downloaded at", "Downloaded by", "File name",
                                "File type", "Page", "Records", "Scope", "IP address", "Device"]
                            for sheet in sheets
                        ))
                        rows = [[text for _, text in row] for row in sheets[0]]
                        rows += [[text for _, text in row]
                                 for sheet in sheets[1:] for row in sheet[1:]]
                        self.assertEqual(len(self.xlsx_print_title_rows()), count)
                        self.assertEqual(
                            self.xlsx_header_styles(),
                            [(color.removeprefix("#"), True, "151417", "solid")
                             for color in XLSX_HEADER_COLORS * 2],
                        )
                        self.assertEqual(self.xlsx_filter_range(), "A1:J2")
                        self.assertEqual(rows[1][2], "=1+1")
                    self.assertEqual(rows[0][:4], ["Sr. No.", "Downloaded at", "Downloaded by", "File name"])
                    self.assertEqual(len(rows), count + 1)
                    total += 1
                    newest = (await self.listed())["items"][0]
                    self.assertEqual(
                        (newest["source"], newest["recordCount"], newest["fileType"], newest["scope"]),
                        ("Download Logs", count, "CSV" if format == "csv" else "Excel",
                         "2026-03-10 to 2026-03-10 (inclusive)" if dates else "All entries"))
        # Exporting the log adds nothing to Activity Logs.
        self.assertEqual(len(await self.audits()), 4)

    async def test_empty_download_log_xlsx_has_themed_headers(self):
        status, _ = await self.logs({"format": "xlsx"}, "export")
        self.assertEqual(status, 200)
        self.assertEqual(len(self.xlsx_rows()), 1)
        self.assertEqual(self.xlsx_print_title_rows(), ["'Download Logs'!$1:$1"])
        self.assertEqual(
            self.xlsx_header_styles(),
            [(color.removeprefix("#"), True, "151417", "solid")
             for color in XLSX_HEADER_COLORS * 2],
        )
        self.assertEqual(self.xlsx_filter_range(), "A1:J1")

    async def test_refused_download_log_requests_return_and_record_nothing(self):
        self.assertEqual((await self.export("csv"))[0], 200)
        requests = (({}, "view"), ({"format": "csv"}, "export"), ({}, "export/count"))
        for body, action in requests:
            for expected, options in ((401, {"authenticated": False}), (403, {"intent": False}),
                                      (403, {"origin": "https://evil.invalid"})):
                status, content = await self.logs(body, action, **options)
                self.assertEqual(status, expected)
                self.assertNotIn("hablar-waitlist", content)
                self.assertNotIn(b"content-disposition", self.headers)
            status, _ = await self.logs({**body, "startDate": "2026-02-30"}, action)
            self.assertEqual(status, 422)
        self.assertEqual((await self.logs({"format": "pdf"}, "export"))[0], 422)
        await update_record(self.pool, "roles", self.role, {"label": "listener"})
        for body, action in requests:
            self.assertEqual((await self.logs(body, action))[0], 401)
        self.assertEqual(len(await self.downloads()), 1)

    async def test_no_file_without_a_download_record_and_records_cannot_change(self):
        self.assertEqual((await self.export("csv"))[0], 200)
        for statement in ("UPDATE download_logs SET source=NULL", "DELETE FROM download_logs"):
            with self.assertRaises(asyncpg.RaiseError):
                await self.pool.execute(statement)
        await self.pool.execute(
            "ALTER TABLE download_logs ADD CONSTRAINT refuse CHECK (false) NOT VALID")
        for request in (self.export("csv"), self.logs({"format": "xlsx"}, "export")):
            with self.assertRaises(asyncpg.CheckViolationError):
                await request
        # The audit event of the refused export was rolled back with it.
        self.assertEqual((len(await self.audits()), len(await self.downloads())), (1, 1))
