"""Consent records must point at the privacy notice that visitors actually see."""

from __future__ import annotations

import re
import unittest
from datetime import date
from pathlib import Path

ARTIFACTS = Path(__file__).resolve().parents[2]
API_SOURCE = ARTIFACTS / "api-server" / "fastapi_app.py"
POLICY_PAGE = ARTIFACTS / "hablar-coming-soon" / "src" / "pages" / "legal.tsx"

MONTHS = (
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)


class PrivacyNoticeVersionTests(unittest.TestCase):
    def find_one(self, path: Path, pattern: str, label: str):
        matches = re.findall(pattern, path.read_text(encoding="utf-8"), re.MULTILINE)
        self.assertEqual(
            len(matches), 1,
            f"Expected exactly one {label} in {path.name}, found {len(matches)}. "
            "If its wording or markup changed, update this check too.",
        )
        return matches[0]

    def test_policy_page_matches_api_version(self):
        version = self.find_one(
            API_SOURCE, r'^PRIVACY_NOTICE_VERSION = "([^"]+)"', "PRIVACY_NOTICE_VERSION"
        )
        label = self.find_one(
            POLICY_PAGE, r"privacy\s+notice\s+version\s+“([^”]+)”", "version label"
        )
        machine_date, shown_date = self.find_one(
            POLICY_PAGE,
            r'Content reviewed:\s*<time dateTime="([^"]+)">([^<]+)</time>',
            "reviewed date",
        )

        self.assertEqual(label, version, "Policy page label differs from the API version")
        self.assertTrue(
            version.endswith(f"-{machine_date}"),
            f"API version {version!r} does not end with the reviewed date {machine_date!r}",
        )
        reviewed = date.fromisoformat(machine_date)
        self.assertEqual(
            shown_date.strip(),
            f"{reviewed.day} {MONTHS[reviewed.month - 1]} {reviewed.year}",
            "The reviewed date visitors see differs from its dateTime value",
        )


if __name__ == "__main__":
    unittest.main()
