"""Private morning review orchestration and quiet, latest-bundle evening notices."""

from __future__ import annotations

from datetime import datetime, timezone
import logging
import re
from zoneinfo import ZoneInfo

from . import obsidian_sync, review_store
from .morning_store import BundleQueue, DAY, buttons, can_write, counts, options, selectable
from .review_store import Unavailable, open_reviews
from .obsidian_sources import review_schedule, writes_enabled

_LOG = logging.getLogger(__name__)


def expire_bundles(runtime) -> int:
    """Sweep this native agent/profile without watch, source scans, imports or vault writes."""
    bridge = runtime.config.get("obsidianBridge")
    if (not isinstance(bridge, dict) or bridge.get("enabled") is not True or not writes_enabled(runtime.config)
            or runtime.scope_binding.scope_type != "agent-private"):
        return 0
    with open_reviews(runtime._domain) as store:
        return BundleQueue(store, runtime).expire() if store else 0


def _due(runtime, name):
    settings = options(runtime, name)
    if not settings:
        return None
    morning = options(runtime)
    zone, _ = review_schedule(runtime.config, settings, morning)
    moment = datetime.fromtimestamp(review_store.now_ms() / 1000, timezone.utc).astimezone(ZoneInfo(zone))
    hour = settings.get("hour", 9 if name == "morningReview" else 18)
    if "hour" not in settings and "cron" in settings:
        match = re.fullmatch(r"0\s+([0-9]{1,2})\s+\*\s+\*\s+\*", str(settings["cron"]).strip())
        if not match:
            raise ValueError("the hourly Hermes scheduler needs a whole-hour daily review time")
        hour = int(match[1])
    if type(hour) is not int or not 0 <= hour <= 23:
        raise ValueError("invalid private review hour")
    # The hourly job need not start on the minute. No retroactive morning
    # delivery from an evening-only run after a disconnected machine restarts.
    return moment.date().isoformat() if hour == moment.hour else None


def _announce(runtime, name):
    _, channel = review_schedule(runtime.config, options(runtime, name), options(runtime))
    return channel == "announce"


def _fresh(bundle):
    return (bundle["status"] == "open" and 0 <= review_store.now_ms() - bundle["created"] < DAY
            and bool(selectable(bundle)))


def _schedule(queue, name):
    runtime = queue.runtime
    queue.expire()
    if name == "morningReview":
        bundle = queue.prepare(announce=_announce(runtime, name))
        return counts(bundle) if bundle else {"pending": 0}
    recent = queue.all()
    if not recent or not _fresh(recent[0]):
        return {"pending": 0}
    latest = recent[0]
    queue.refresh(latest)
    if _fresh(latest) and _announce(runtime, name):
        queue.db.execute("UPDATE morning_bundles SET evening=?,sent=1 WHERE id=?",
                         (review_store.now_ms(), latest["id"]))
    return {"pending": len(selectable(latest))}


def run_scheduled_reviews(runtime) -> dict:
    """Latch local calendar slots and queue a private handoff. No cron or model receives note text."""
    result = {}
    if not options(runtime) or not can_write(runtime):
        return result
    for job in ("morning", "evening"):
        name = job + "Review"
        try:
            day = _due(runtime, name)
            if not day:
                continue
            with open_reviews(runtime._domain, create=True) as store:
                queue = BundleQueue(store, runtime)
                if store.db.execute("SELECT 1 FROM morning_runs WHERE target=? AND job=? AND day=?",
                                    (queue.target, job, day)).fetchone():
                    continue
                result[job] = _schedule(queue, name)
                store.db.execute("INSERT OR REPLACE INTO morning_runs VALUES(?,?,?)", (queue.target, job, day))
        except Exception as exc:
            _LOG.warning("Private %s review unavailable (%s)", job, type(exc).__name__)
            result[job] = {"error": job + "_write_failed"}
            result["complete"] = False
    return result


def _authorized(who):
    return (who.owner and who.selector.scope_type == "agent-private" and who.address[0] in ("telegram", "discord")
            and who.address[3] not in ("", "*") and bool(options(who.runtime)))


def delivery(store, who):
    """Reserve a single fresh private offer. Never re-send an uncertain delivery."""
    if not _authorized(who) or not can_write(who.runtime):
        return None
    from .morning_cards import render, tr
    queue = BundleQueue(store, who.runtime)
    # The timer's common idle path reads one small row, without scanning the archive.
    offer = queue.latest_offer()
    if not offer or (offer["sent"] and not offer["evening"]):
        return None
    queue.expire()
    bundle = queue.all()[0]
    if bundle["status"] != "open":
        return None
    queue.refresh(bundle)
    pending = len(selectable(bundle))
    if not pending:
        return None
    if offer["evening"]:
        if (who.address[0] != "telegram" or not _fresh(bundle) or not options(who.runtime, "eveningReview")
                or not _announce(who.runtime, "eveningReview") or not queue.latest_offer()["evening"]):
            return None
        detail = tr(who, "1 proposal awaits your decision", "1 Vorschlag wartet auf deine Entscheidung") if pending == 1 else tr(
            who, f"{pending} proposals await your decision", f"{pending} Vorschläge warten auf deine Entscheidung")
        text = detail + " – /plur1bus review show"
        card = {"text": text, "buttons": []}
    else:
        if not bundle["buttons"] or not buttons(who.runtime):
            return None
        card = render(queue, who, bundle, "button" if who.buttons else "question")
    store.db.execute("UPDATE morning_bundles SET sent=1,evening=0 WHERE id=?", (bundle["id"],))
    return card


def answer(store, who, ticket, *, yes=True, reply_to_id=""):
    """Redeem a private command, button or Discord reference under live authority."""
    from .morning_cards import resolve
    if not _authorized(who) or not can_write(who.runtime):
        raise Unavailable()
    queue = BundleQueue(store, who.runtime)
    queue.expire()
    return resolve(queue, who, ticket, yes, reply_to_id)


def command(who, command, args, *, on_ready=None):
    """Dispatch only verified, literal private human commands, never model calls."""
    from .morning_cards import backlog, evening_report, render, tr
    if not _authorized(who):
        raise Unavailable()
    prepare = (command == "obsidian" and args == ["morning-review"]) or (
        command == "review" and args == ["prepare"])
    evening = (command == "obsidian" and args == ["evening-review"]) or (command == "evening" and not args)
    if not prepare and not evening and (command != "review" or len(args) > 2):
        raise Unavailable()
    writable = can_write(who.runtime)
    if prepare and not writable:
        preview = obsidian_sync.plan_obsidian_sync(who.runtime)
        count = len(preview["files"])
        label = tr(who, f"Preview only · {count} files", f"Vorschau · {count} Dateien")
        with open_reviews(who.domain) as store:
            return label if not store else label + "\n" + backlog(BundleQueue(store, who.runtime), who)
    with open_reviews(who.domain, create=prepare) as store:
        if not store:
            return tr(who, "No review bundles.", "Keine Prüfpakete.")
        queue = BundleQueue(store, who.runtime)
        if writable:
            queue.expire()
        if evening:
            return evening_report(queue, who)
        if prepare:
            bundle = queue.prepare(who, announce=args != ["prepare"])
            if not bundle:
                return tr(who, "No eligible notes.", "Keine passenden Notizen.")
        else:
            verb = args[0] if args else "show"
            value = args[1] if len(args) == 2 else None
            if verb == "backlog":
                return backlog(queue, who, cursor=value)
            if verb in ("show", "explain", "erklären", "aufdröseln") or (
                    verb == "apply" and value and re.fullmatch("[0-9a-f-]{36}", value)):
                if value is None:
                    all_bundles = queue.all()
                    if not all_bundles:
                        return tr(who, "No review bundles.", "Keine Prüfpakete.")
                    bundle = all_bundles[0]
                else:
                    bundle = queue.get(value)
                if writable:
                    queue.refresh(bundle)
            elif writable and verb in ("view", "quickapply", "approve", "apply", "reject", "next") and value:
                ticket = store.redeem(who.route, "typed", value, "morning:" + verb)
                return answer(store, who, ticket)["text"]
            else:
                raise Unavailable()
        response = render(queue, who, bundle, "typed")["text"]
        if (on_ready is not None and prepare and command == "obsidian" and bundle["buttons"]
                and buttons(who.runtime) and selectable(bundle)):
            on_ready()
        return response
