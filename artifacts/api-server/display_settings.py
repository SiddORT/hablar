"""Loading and applying the system-wide timezone, date and time format."""
import logging
from datetime import datetime
from typing import NamedTuple
from zoneinfo import ZoneInfo

logger = logging.getLogger("hablar.settings")

DATE_FORMATS = {
    "DD MMM YYYY": "%d %b %Y",
    "DD/MM/YYYY": "%d/%m/%Y",
    "MM/DD/YYYY": "%m/%d/%Y",
    "YYYY-MM-DD": "%Y-%m-%d",
    "MMM DD, YYYY": "%b %d, %Y",
}
TIME_FORMATS = {"12h": "%I:%M %p", "24h": "%H:%M"}


class DisplaySettings(NamedTuple):
    timezone: str = "Asia/Kolkata"
    date_format: str = "DD MMM YYYY"
    time_format: str = "12h"

    @property
    def zone(self) -> ZoneInfo:
        return ZoneInfo(self.timezone)

    def format(self, value: datetime, seconds: bool = False) -> str:
        time_pattern = TIME_FORMATS[self.time_format]
        if seconds:
            time_pattern = time_pattern.replace("%M", "%M:%S")
        pattern = f"{DATE_FORMATS[self.date_format]}, {time_pattern}"
        return value.astimezone(self.zone).strftime(pattern)


async def load_display_settings(pool) -> DisplaySettings:
    """Fall back to the defaults so sign-in history and emails never fail on settings."""
    try:
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT timezone,date_format,time_format FROM system_settings WHERE id=1")
        if row is None:
            return DisplaySettings()
        settings = DisplaySettings(row["timezone"], row["date_format"], row["time_format"])
        settings.format(datetime.now(settings.zone))
        return settings
    except Exception:
        logger.warning("Display settings unavailable; using the defaults.")
        return DisplaySettings()
