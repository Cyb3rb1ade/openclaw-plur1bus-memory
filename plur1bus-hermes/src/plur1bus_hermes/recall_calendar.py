"""Interpret profile calendar words, keeping actual comparisons on UTC instants."""
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
import re


def time_zone(name):
    """None lets Python consult system rules separately for each date, including DST."""
    if isinstance(name, str) and 0 < len(name) <= 100:
        try:
            return ZoneInfo(name)
        except (ValueError, ZoneInfoNotFoundError):
            return None
    return None


def local_stamp(instant, name):
    if instant.tzinfo is None:
        instant = instant.replace(tzinfo=timezone.utc)
    return instant.astimezone(time_zone(name))


_CLOCK = re.compile(r"\b(?:heute|today|gestern|yesterday)\b", re.I)
_DAYS = re.compile(r"\b(?:vor|ago)\s*(\d{1,4})\s*(?:tagen?|days?)\b"
                   r"|\b(\d{1,4})\s*(?:tagen?|days?)\s*(?:zuvor|ago)\b", re.I)
_HOURS = re.compile(r"\bvor\s*(\d{1,4})\s*stunden?\b|\b(\d{1,4})\s*hours?\s*ago\b", re.I)
_MONTH = re.compile(r"\b(?:im|in)\s+([a-zäöüß]+)(?:\s+(\d{4})\b)?\b", re.I)
_YEAR = re.compile(r"\b((?:19[789]|20\d|2[1-9]\d)\d)\b"
                   r"(?!\s*(?:[%€$]|(?:m|km|cm|kg|g|l|ml|mb|gb|km|ms|min|stunden?|hours?|"
                   r"tagen?|days?|jahre[n]?|years?|euros?|eur|tokens?|zeichen|wörter[n]?|words?|"
                   r"personen|menschen|people|users?|nutzer[n]?|seiten|pages|bytes?)\b))", re.I)
_SINCE = re.compile(r"\b(?:seit\s+(?:heute|gestern|letzte[rnm]?\s+(?:woche|monat))"
                    r"|since\s+(?:today|yesterday|last\s+(?:week|month)))\b", re.I)


def calendar_range(value, now, zone_name, months, weekdays):
    zone = time_zone(zone_name)
    reference = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
    instant = reference.astimezone(timezone.utc)
    today = instant.astimezone(zone).date()
    value = _SINCE.sub(" ", value)

    def utc_day(day):
        # A naive local midnight uses OS rules when no profile zone is available.
        wall = datetime(day.year, day.month, day.day, tzinfo=zone)
        return wall.astimezone(timezone.utc)

    def result(a, b, source):
        return {"start": a.isoformat(), "end": b.isoformat(), "source": source}

    def day_range(offset, match):
        start = today - timedelta(days=offset)
        return result(utc_day(start), utc_day(start + timedelta(days=1)), match.group())

    def month_range(year, month, source, count=1, through_now=False):
        start = today.replace(year=year, month=month, day=1)
        offset = month - 1 + count
        end = start.replace(year=year + offset // 12, month=1 + offset % 12)
        return result(utc_day(start), instant if through_now else utc_day(end), source)

    if match := _CLOCK.search(value):
        if match.group().lower() in {"heute", "today"}:
            return result(utc_day(today), instant, match.group())
        return day_range(1, match)
    if match := _DAYS.search(value):
        days = int(match[1] or match[2])
        if days > 0:
            return day_range(days, match)
    if match := _HOURS.search(value):
        hours = int(match[1] or match[2])
        if hours > 0:
            return result(instant - timedelta(hours=hours), instant, match.group())
    if match := re.search(r"\b(?:letzte\s+woche|last\s+week)\b", value, re.I):
        return result(instant - timedelta(days=7), instant, match.group())
    if re.search(r"\b(letzten? monat|last month)\b", value, re.I):
        previous = today.replace(day=1) - timedelta(days=1)
        return month_range(previous.year, previous.month, "last-month")
    if match := re.search(r"\bq([1-4])\s*(20\d{2})\b", value, re.I):
        return month_range(int(match[2]), 1 + 3 * (int(match[1])-1), match.group(), 3)
    for match in _MONTH.finditer(value):
        month = months.get(match[1].casefold())
        if month is None:
            continue
        year = int(match[2]) if match[2] else today.year - int(month > today.month)
        if 1970 <= year < 3000:
            return month_range(year, month, match.group(), through_now=not match[2] and month == today.month)
    for match in re.finditer(r"\b(?:am|on)\s+([a-zäöüß]+)\b", value, re.I):
        weekday = weekdays.get(match[1].casefold())
        if weekday is not None:
            return day_range((today.weekday() - weekday) % 7 or 7, match)
    if match := _YEAR.search(value):
        return month_range(int(match[1]), 1, match.group(), 12)
    return None
