"""Calendar boundaries for capture, episode titles and background dream jobs."""
from datetime import datetime, time, timedelta, timezone
import re
import logging
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def local_time(moment: datetime, name: str | None = None) -> datetime:
    """Keep absolute timestamps in storage and derive a local calendar view."""
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    try:
        return moment.astimezone(ZoneInfo(name) if name else None)
    except (TypeError, ValueError, ZoneInfoNotFoundError) as error:
        logging.getLogger(__name__).warning("Unknown calendar zone (%s)", type(error).__name__)
        return moment.astimezone(timezone.utc)


def _midnight(day, name):
    wall = datetime.combine(day, time.min)
    if not name:
        return wall.astimezone()
    return wall.replace(tzinfo=local_time(wall, name).tzinfo)


def week_key(text):
    """Normalize both W1 and W01 from existing reports, including ISO year boundaries."""
    match = re.fullmatch(r"(\d{4})-W(\d{1,2})", str(text))
    if not match:
        return ""
    year, number = map(int, match.groups())
    try:
        datetime.fromisocalendar(year, number, 1)
    except ValueError:
        return ""
    return f"{year:04d}-W{number:02d}"


def previous_week(now, name):
    """Previous completed local Monday-to-Monday week, right endpoint exclusive."""
    current_day = local_time(now, name).date()
    end = current_day - timedelta(days=current_day.weekday())
    start = end - timedelta(days=7)
    year, number, _ = start.isocalendar()
    return {"weekOf": f"{year:04d}-W{number:02d}",
            "startMs": round(_midnight(start, name).timestamp() * 1000),
            "endMs": round(_midnight(end, name).timestamp() * 1000)}


def calendar_job(gate, name, operation, *, config, scope, weekly=False, now=None):
    """Keep each exact route's existing rate gate aligned to local day or ISO week."""
    from .dream_records import partition_key
    moment = now or datetime.now(timezone.utc)
    zone = config.get("timezone")
    day = local_time(moment, zone).date()
    if weekly:
        day -= timedelta(days=day.weekday())
    start = _midnight(day, zone).timestamp()
    epoch = moment.timestamp()
    # A call exactly at midnight must count, too. Keep the legacy key for
    # the unbound default route so an upgrade cannot rerun the same period.
    key = name
    if scope or config.get("_hermesThreadId") or config.get("_hermesProfile"):
        key += "-" + partition_key(config, scope)
    try:
        result = gate.run(key, max(0, epoch - start) + .000001, operation, now=epoch)
        if isinstance(result, dict) and result.get("reason") == "rate-limited":
            result["nextEligibleAt"] = _midnight(day + timedelta(days=7 if weekly else 1), zone).timestamp()
        return result
    except Exception as error:
        logging.getLogger(__name__).warning("%s job incomplete (%s)", name, type(error).__name__)
        return {"executed": False, "complete": False, "reason": "job-failed"}


def scoped_calendar_jobs(gate, name, method, *args, config, scope, owners, weekly=False):
    """Keep each validated owner's gate, attempt state and private evidence independent."""
    def invoke(kwargs):
        return calendar_job(
            gate, name, lambda: method(*args, **kwargs), config=config, scope=kwargs, weekly=weekly,
        )

    result = invoke(scope)
    summary = {
        field: result[field] for field in (
            "executed", "skipped", "reason", "weekOf", "attempts", "complete", "nextEligibleAt", "remaining",
            "skippedEpisodedSpans", "truncated", "selected", "planned", "persisted", "failed", "dreamed",
        ) if field in result and type(result[field]) in (str, bool, int, float)
    }
    # The maintenance report may be shared with other routes. Never include
    # the private narrative, insight, speaker names or underlying memory IDs.
    for binding in owners():
        extra = invoke({"acl_bindings": binding.as_dict(), "scope_key": binding.scope_key})
        summary["ownerPartitions"] = summary.get("ownerPartitions", 0) + 1
        if extra.get("executed"):
            summary["ownerExecutions"] = summary.get("ownerExecutions", 0) + 1
        if extra.get("complete") is False:
            summary["complete"] = False
            summary["ownerIncomplete"] = summary.get("ownerIncomplete", 0) + 1
    return summary
