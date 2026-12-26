"""Indian pincode lookup through India Post's public service (no API key)."""
import asyncio
import json
import re
import urllib.request

PINCODE_PATTERN = re.compile(r"^[1-9][0-9]{5}$")
SERVICE = "https://api.postalpincode.in/pincode/"
TIMEOUT_SECONDS = 6
CACHE_LIMIT = 2048
_cache: dict[str, dict | None] = {}


class LookupUnavailable(Exception):
    pass


def _fetch(pincode: str):
    request = urllib.request.Request(SERVICE + pincode, headers={"User-Agent": "HABLAR/1.0"})
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
        return json.loads(response.read(1_000_000))


def parse(body) -> dict | None:
    """Return the place, None for an unknown pincode, or raise for anything unexpected."""
    try:
        result = body[0]
        offices = result.get("PostOffice")
        if result["Status"] == "Success" and offices:
            # Several localities share this pincode: the district names them all.
            city = offices[0]["District"] if len(offices) > 1 else offices[0]["Name"]
            place = {"city": city.strip()[:100], "state": offices[0]["State"].strip()[:100],
                     "country": "India"}
            if place["city"] and place["state"]:
                return place
        elif result["Status"] == "Error" and result.get("Message") == "No records found":
            return None
    except (AttributeError, IndexError, KeyError, TypeError):
        pass
    raise LookupUnavailable


async def lookup_pincode(pincode: str) -> dict | None:
    if pincode in _cache:
        return _cache[pincode]
    try:
        body = await asyncio.wait_for(asyncio.to_thread(_fetch, pincode), TIMEOUT_SECONDS + 1)
    except (OSError, ValueError, asyncio.TimeoutError):
        raise LookupUnavailable from None
    place = parse(body)
    if len(_cache) >= CACHE_LIMIT:
        _cache.clear()
    _cache[pincode] = place
    return place
