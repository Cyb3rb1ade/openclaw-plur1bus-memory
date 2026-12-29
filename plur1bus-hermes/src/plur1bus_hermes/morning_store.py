"""Protected note-review bundles. No Markdown, buttons or raw actor IDs in storage."""

from __future__ import annotations

from collections import Counter
import json
import logging
import math
import re
import uuid

from . import obsidian_sync, review_store
from .generation import _reject_symlink_components
from .obsidian_sources import writes_enabled
from .review_store import Unavailable, digest, encode

_LOG = logging.getLogger(__name__)
DAY = 86_400_000
OPEN = ("pending", "approved")


def options(runtime, name="morningReview"):
    """Respect explicit bridge choices and the private agent's configured Alive workspace."""
    from .obsidian_sources import vault_options
    if runtime.scope_binding.scope_type != "agent-private":
        return {}
    gate = getattr(runtime, "experience", None)
    return vault_options(runtime.config, getattr(runtime, "agent_id", ""),
                         getattr(getattr(runtime, "_domain", None), "workspace_dir", None), name,
                         level=gate.level() if gate is not None else None)


def can_write(runtime):
    """Respect a disabled, preview-only or read-only bridge on every decision."""
    settings = options(runtime)
    return bool(settings) and settings.get("writeReviewBundle", True) is True and writes_enabled(runtime.config)


def buttons(runtime):
    config = runtime.config.get("review", {})
    return isinstance(config, dict) and config.get("morningButtons", True) is True


def _max_age(runtime):
    days = runtime.config["obsidianBridge"].get("staleBundleMaxAgeDays", 7)
    if type(days) not in (float, int) or not 0 < days < 2**62 / DAY or not math.isfinite(days):
        raise Unavailable()
    return max(1, int(days * DAY))


def counts(bundle):
    states = Counter(i["state"] for i in bundle["items"])
    return {key: states[key] for key in ("pending", "approved", "blocked", "stale", "failed", "applied", "rejected",
                                          "expired", "applying")}


def selectable(bundle):
    return [i for i in bundle["items"] if i["state"] == "pending"]


def low_risk(bundle):
    return [i for i in selectable(bundle) if i["risk"] == "low"]


def _binding(runtime):
    domain = runtime._domain
    selector = domain._scope_selector(acl_bindings=runtime.scope_binding)
    if (domain.agent_id != runtime.agent_id or selector.scope_key != runtime.scope_key
            or selector.scope_type != "agent-private"):
        raise Unavailable()
    return {
        "agentId": runtime.agent_id,
        "scopeKey": selector.scope_key,
        "workspace": str(domain._scope_workspace_dir(selector).resolve()),
        "writerRoute": str(runtime._writer_route.path.resolve()),
    }


def _source(item):
    return obsidian_sync.source_digest(item["source"]["path"], item["source"]["sha256"])


def watch_exclusions(runtime):
    """Read prior decisions under the importer's writer lease, even if reviews are now disabled."""
    domain = runtime._domain
    database = domain.data_dir / "_reviews" / "queue.sqlite3"
    _reject_symlink_components(domain.data_dir, database, message="unsafe review storage")
    try:
        if database.stat().st_size == 0:
            raise Unavailable()
    except FileNotFoundError:
        return frozenset(), frozenset()
    with review_store.open_reviews(domain) as store:
        if store is None:
            raise Unavailable()
        queue = BundleQueue(store, runtime)
        # A watcher may never turn an outstanding or uncertain decision
        # into an independent automatic approval in the same generation.
        held = frozenset(_source(item) for bundle in queue.all() for item in bundle["items"]
                         if item["state"] not in ("expired", "stale"))
        return queue.rejected, held


def _approval(bundle, item, actor):
    return digest([bundle["target"], bundle["id"], bundle["plan"]["revision"], item["source"], item["risk"], actor])


class BundleQueue:
    """Use only inside open_reviews, under the same writer lock as the note importer."""

    def __init__(self, store, runtime):
        self.store = store
        self.db = store.db
        self.runtime = runtime
        self.binding = _binding(runtime)
        self.target = digest([self.binding, runtime.config.get("_hermesProfile") or runtime.agent_id,
                              str(runtime.config.get("hermesHome") or "")])
        self._where = (store.agent, self.target)
        # Negative decisions follow the source across writer generations.
        # They carry no authority to name, display or apply a positive ticket.
        self._denial_scope = (store.agent, digest([
            "note-rejections-v1", self.binding["agentId"], runtime.config.get("_hermesProfile") or runtime.agent_id,
            self.binding["scopeKey"], self.binding["workspace"],
        ]))
        self.rejected = frozenset(row["source"] for row in self.db.execute(
            "SELECT source FROM morning_rejections WHERE agent=? AND target=?", self._denial_scope))
        if any(not re.fullmatch("[0-9a-f]{64}", key) for key in self.rejected):
            raise Unavailable()

    def _audit(self, bundle, action, result, who=None, item=None, *, automatic=False):
        domain = self.runtime._domain
        path = domain.state_dir / "destructive-operations.jsonl"
        _reject_symlink_components(domain.data_dir, path, message="unsafe review audit")
        entry = {"event": "obsidian.review." + action, "agentId": self.store.agent,
                 "scopeKey": self.binding["scopeKey"], "bundleId": bundle["id"], "result": result,
                 "actor": "auto" if automatic else "owner" if who else "operator"}
        if who:
            entry["triggeredBy" if automatic else "actorDigest"] = who.actor
        if item:
            entry["itemDigest"] = digest(item["source"])
            if "approval" in item:
                entry["approvedPayloadHash"] = item["approval"]
        domain.audit_mutation(entry)

    def _parse(self, row):
        try:
            bundle = json.loads(row["payload"])
            if (digest(bundle) != row["revision"] or bundle["target"] != self.target
                    or bundle["id"] != row["id"] or not self._matches(bundle["plan"])
                    or type(bundle["created"]) is not int or bundle["created"] != row["created"]
                    or bundle["created"] <= 0 or not isinstance(bundle["items"], list)
                    or any(i["source"] not in bundle["plan"]["files"] for i in bundle["items"])):
                raise Unavailable()
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            raise Unavailable() from exc
        return bundle

    def _matches(self, plan):
        return all(plan.get(key) == value for key, value in self.binding.items())

    def latest_offer(self):
        return self.db.execute("SELECT sent,evening FROM morning_bundles WHERE agent=? AND target=? "
                               "AND revision!='restored' ORDER BY created DESC,rowid DESC LIMIT 1",
                               self._where).fetchone()

    def inventory(self, key=None):
        sql = ("SELECT * FROM morning_bundles WHERE agent=? AND target=? AND revision!='restored'"
               + (" AND id=?" if key is not None else "") + " ORDER BY created DESC,rowid DESC")
        return self.db.execute(sql, (*self._where, key) if key is not None else self._where).fetchall()

    def get(self, key=None):
        rows = self.inventory(key)
        if not rows:
            raise Unavailable()
        return self._parse(rows[0])

    def all(self):
        return [self._parse(row) for row in self.inventory()]

    def deadline(self, bundle):
        return bundle["created"] + _max_age(self.runtime)

    def _guard(self, bundle):
        if (bundle["status"] != "open" or _binding(self.runtime) != self.binding
                or not can_write(self.runtime) or self.deadline(bundle) <= review_store.now_ms()
                or self.get(bundle["id"]) != bundle):
            raise Unavailable()

    def _save(self, bundle):
        if bundle["status"] == "open" and not any(i["state"] in OPEN for i in bundle["items"]):
            bundle["status"] = "reviewed"
        self.db.execute("UPDATE morning_bundles SET revision=?,payload=?,evening=0,sent=max(sent,?) "
                        "WHERE id=? AND agent=? AND target=?",
                        (digest(bundle), encode(bundle), int(not selectable(bundle)), bundle["id"], *self._where))
        self.db.execute("DELETE FROM tickets WHERE proposal=?", (bundle["id"],))
        self.db.commit()

    def expire(self):
        """Check independent receipts, even if a sibling receipt is unreadable."""
        now = review_store.now_ms()
        expired = 0
        for row in self.inventory():
            try:
                bundle = self._parse(row)
            except Unavailable:
                _LOG.warning("Unreadable private review bundle retained")
                continue
            if bundle["status"] != "open" or self.deadline(bundle) > now:
                continue
            for item in bundle["items"]:
                if item["state"] in OPEN:
                    item.update(state="expired", reason="auto_expired")
            bundle["status"] = "expired"
            self._audit(bundle, "expire", "auto_expired", automatic=True)
            self._save(bundle)
            expired += 1
        return expired

    def _snapshot(self):
        plan = obsidian_sync.plan_obsidian_sync(self.runtime, rejected=self.rejected)
        if not self._matches(plan) or self.binding != _binding(self.runtime):
            raise Unavailable()
        return plan

    def refresh(self, bundle, plan=None):
        """Invalidate all old offers if any outstanding revision has disappeared."""
        if bundle["status"] != "open":
            return False
        current = self._snapshot() if plan is None else plan
        changed = [i for i in bundle["items"] if i["state"] in OPEN and i["source"] not in current["files"]]
        if not changed:
            return False
        if current.get("unreadable"):
            raise Unavailable()
        for item in changed:
            item["state"] = "stale"
            self._audit(bundle, "revalidate", "stale", item=item, automatic=True)
        self._save(bundle)
        return True

    def prepare(self, who=None, *, announce=True):
        """Stage only new revisions. An unchanged rejection or uncertain write stays closed."""
        if not can_write(self.runtime):
            raise Unavailable()
        self.expire()
        previous = self.all()
        plan = self._snapshot()
        seen = set()
        for prior in previous:
            self.refresh(prior, plan)
            seen.update(digest(i["source"]) for i in prior["items"] if i["state"] not in ("expired", "stale"))
        items = []
        new = [source for source in plan["files"] if digest(source) not in seen]
        for source, text in obsidian_sync.read_planned_notes(self.runtime, plan, new, rejected=self.rejected):
            risk = obsidian_sync.note_import_risk(text)
            items.append({"source": source, "risk": risk, "state": "pending" if risk in ("low", "medium") else "blocked"})
        if not items:
            return previous[0] if previous else None
        bundle = {"id": str(uuid.uuid4()), "target": self.target, "created": review_store.now_ms(),
                  "plan": plan, "items": items, "buttons": buttons(self.runtime),
                  "status": "open" if any(i["state"] == "pending" for i in items) else "reviewed"}
        self.db.execute("DELETE FROM tickets WHERE channel IN ('button','question') AND proposal IN "
                        "(SELECT id FROM morning_bundles WHERE agent=? AND target=?)", self._where)
        self.db.execute("UPDATE morning_bundles SET sent=1,evening=0 WHERE agent=? AND target=?", self._where)
        self.db.execute("INSERT INTO morning_bundles(id,agent,target,created,revision,payload,sent) "
                        "VALUES(?,?,?,?,?,?,?)", (bundle["id"], *self._where, bundle["created"], digest(bundle),
                                                 encode(bundle), int(not announce or not bundle["buttons"]
                                                                     or bundle["status"] != "open")))
        self._audit(bundle, "prepare", bundle["status"], who)
        self.db.commit()
        if self.runtime.config["obsidianBridge"].get("autoApplyLowRisk") is True and low_risk(bundle):
            self.quick(bundle, who, automatic=True)
        return bundle

    def source(self, bundle, item):
        self._guard(bundle)
        if item not in bundle["items"] or item["state"] not in OPEN:
            raise Unavailable()
        text = obsidian_sync.read_reviewed_note(self.runtime, bundle["plan"], item["source"], rejected=self.rejected)
        if item["risk"] not in ("low", "medium") or obsidian_sync.note_import_risk(text) != item["risk"]:
            raise Unavailable()
        return text

    def decide(self, bundle, item, who, *, reject=False, automatic=False):
        """Approve a fresh snapshot, never content supplied by a chat or callback."""
        if item["state"] != "pending" or (automatic and item["risk"] != "low"):
            raise Unavailable()
        self.source(bundle, item)
        self._guard(bundle)
        if reject:
            item["state"] = "rejected"
            fingerprint = _source(item)
            # Commit together with the decision and ticket retirement in _save.
            self.db.execute("INSERT OR IGNORE INTO morning_rejections VALUES(?,?,?)",
                            (*self._denial_scope, fingerprint))
            self.rejected = self.rejected.union((fingerprint,))
        else:
            actor = "auto" if automatic else who.actor
            item.update(state="approved", actor=actor, route="" if automatic else who.route,
                        approval=_approval(bundle, item, actor))
        self._audit(bundle, "reject" if reject else "approve", item["state"], who, item, automatic=automatic)
        self._save(bundle)

    def apply(self, bundle, item, who, *, automatic=False, low_only=False):
        """Persist a claim before the first write. Uncertain completions need inspection."""
        actor = "auto" if automatic else who.actor
        if (item["state"] != "approved" or item.get("actor") != actor
                or (not automatic and item.get("route") != who.route)
                or item.get("approval") != _approval(bundle, item, actor)
                or ((automatic or low_only) and item["risk"] != "low")):
            raise Unavailable()
        self.source(bundle, item)
        self._guard(bundle)
        item["state"] = "applying"
        self._audit(bundle, "apply", "applying", who, item, automatic=automatic)
        self._save(bundle)
        try:
            if (self.deadline(bundle) <= review_store.now_ms() or not can_write(self.runtime)
                    or _binding(self.runtime) != self.binding):
                raise Unavailable()
            imported = obsidian_sync.apply_reviewed_note(self.runtime, bundle["plan"], item["source"],
                                                         low_risk_only=low_only or automatic, rejected=self.rejected)
            if not imported:
                raise Unavailable()
            item["state"] = "applied"
        except Exception as exc:
            _LOG.warning("Private review import did not verify (%s)", type(exc).__name__)
            item["state"] = "failed"
        self._audit(bundle, "apply", item["state"], who, item, automatic=automatic)
        self._save(bundle)

    def quick(self, bundle, who, *, automatic=False):
        items = low_risk(bundle)
        if not items or self.refresh(bundle):
            raise Unavailable()
        sources = [item["source"] for item in items]
        for _, text in obsidian_sync.read_planned_notes(self.runtime, bundle["plan"], sources, rejected=self.rejected):
            if obsidian_sync.note_import_risk(text) != "low":
                raise Unavailable()
        for item in items:
            self.decide(bundle, item, who, automatic=automatic)
            self.apply(bundle, item, who, automatic=automatic, low_only=True)
