"""Profile-local calendar days; persisted instants remain unambiguous UTC."""
from datetime import datetime, timedelta, timezone
import os
import time

import pytest

from plur1bus_hermes.cognition import parse_temporal_range
from plur1bus_hermes.query_refinement import conversation_recall_range
from plur1bus_hermes.recall_origins import created_at_label


def window(phrase, now, zone):
    bounds = parse_temporal_range(phrase, now=datetime.fromisoformat(now), timezone_name=zone)
    return tuple(datetime.fromisoformat(bounds[k]) for k in ("start", "end"))


def test_local_day_is_not_utc_and_previous_month_can_cross_year():
    now = "2026-01-01T02:05:00+00:00"
    start, stop = window("gestern", now, "America/Los_Angeles")
    assert start.isoformat() == "2025-12-30T08:00:00+00:00"
    assert stop.isoformat() == "2025-12-31T08:00:00+00:00"
    assert window("on Tuesday", now, "America/Los_Angeles") == (start, stop)
    december = window("im Dezember", now, "Europe/Berlin")
    assert december[0].isoformat() == "2025-11-30T23:00:00+00:00"
    assert december[1].isoformat() == "2025-12-31T23:00:00+00:00"


@pytest.mark.parametrize("after, hours", [("2026-03-30", 23), ("2026-10-26", 25)])
def test_daylight_saving_boundaries_use_each_local_midnight(after, hours):
    moment = after + "T05:00:00+00:00"
    start, end = window("yesterday", moment, "Europe/Berlin")
    assert end - start == timedelta(hours=hours)
    begin, now = window("24 hours ago", moment, "Europe/Berlin")
    assert now - begin == timedelta(hours=24)
    bounds = conversation_recall_range("Was hast du mir gestern zum Dach gesagt?",
                                      now=datetime.fromisoformat(moment), timezone_name="Europe/Berlin")
    assert datetime.fromisoformat(bounds["start"]) == start - timedelta(hours=2)
    assert datetime.fromisoformat(bounds["end"]) == end + timedelta(hours=2)


@pytest.mark.skipif(not hasattr(time, "tzset"), reason="platform has no tzset")
def test_system_zone_default_and_malformed_setting_are_both_safe():
    original = os.environ.get("TZ")
    try:
        os.environ["TZ"] = "Asia/Tokyo"
        time.tzset()
        for name in (None, "", "not/a-zone", {}, "../fake"):
            start, _ = window("heute", "2026-07-06T01:00:00+00:00", name)
            assert start.isoformat() == "2026-07-05T15:00:00+00:00"
    finally:
        if original is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = original
        time.tzset()


def test_display_uses_local_clock_but_does_not_change_valid_time():
    row = {"createdAt": "2026-07-04T23:30:00+00:00", "validFrom": 42}
    assert created_at_label(row, "Europe/Berlin") == "[created-at=2026-07-05T01:30:00+02:00]"
    assert row["validFrom"] == 42
    assert created_at_label({"validFrom": row["createdAt"]}, "UTC") == ""


def test_duration_never_masquerades_as_single_day_and_year_is_not_a_quantity():
    for expression in ("seit gestern", "since yesterday", "seit letzter Woche", "since last month",
                       "this plan costs 2025 €", "2026 tokens", "2026 Stunden"):
        assert parse_temporal_range(expression, now=datetime(2026, 3, 8, tzinfo=timezone.utc)) is None
    assert parse_temporal_range("am constructor und am Dienstag", now=datetime(2026, 3, 8, tzinfo=timezone.utc))["source"] == "am Dienstag"
