"""Private, restart-safe proposal receipts and single-use review references."""

from __future__ import annotations

from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import time
import uuid

from .file_lock import open_lock
from .generation import _reject_symlink_components
from .validation import resolve_inside, safe_agent_id
from .writer_lock import writer_lock


LIFETIME_MS = 24 * 60 * 60 * 1000
MAX_PER_ACTOR = 8
MAX_PENDING = 32
MAX_MERGES = 500


class Unavailable(ValueError):
    """A private operation, reference or source is missing, stale or not allowed."""


def now_ms() -> int:
    return int(time.time() * 1000)


def encode(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def digest(value) -> str:
    return hashlib.sha256(encode(value).encode("utf-8")).hexdigest()


def _private_database(root: Path) -> Path:
    directory = root / "_reviews"
    path = directory / "queue.sqlite3"
    _reject_symlink_components(root, path, message="unsafe review storage")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    resolve_inside(str(root), "_reviews", path.name)
    for candidate in (directory, path, *(directory / (path.name + s) for s in ("-journal", "-wal", "-shm"))):
        try:
            attrs = candidate.lstat()
        except FileNotFoundError:
            continue
        if getattr(attrs, "st_file_attributes", 0) & 0x400:
            raise Unavailable()
        if candidate == directory:
            if not stat.S_ISDIR(attrs.st_mode):
                raise Unavailable()
        elif (not stat.S_ISREG(attrs.st_mode) or attrs.st_nlink != 1
              or (candidate == path and attrs.st_size == 0)):
            # A truncated queue must never appear to have no prior decisions.
            raise Unavailable()
        if os.name == "posix" and attrs.st_uid != os.getuid():
            raise Unavailable()
    if os.name == "posix":
        directory.chmod(0o700)
    fd = open_lock(path)
    try:
        if os.name == "posix":
            os.fchmod(fd, 0o600)
    finally:
        os.close(fd)
    return path


_SCHEMA = """
CREATE TABLE IF NOT EXISTS instances(agent TEXT PRIMARY KEY, store TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reviews(
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, scope TEXT NOT NULL, kind TEXT NOT NULL,
    actor TEXT NOT NULL, route TEXT NOT NULL, revision TEXT NOT NULL, draft TEXT,
    created INTEGER NOT NULL, deadline INTEGER NOT NULL, status TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0, page INTEGER NOT NULL DEFAULT 0, decided INTEGER
);
CREATE INDEX IF NOT EXISTS pending_reviews ON reviews(agent,status,scope,kind);
CREATE TABLE IF NOT EXISTS tickets(
    hash TEXT PRIMARY KEY, route TEXT NOT NULL, family TEXT NOT NULL, channel TEXT NOT NULL,
    verb TEXT NOT NULL, proposal TEXT NOT NULL, page INTEGER NOT NULL,
    remainder TEXT NOT NULL, deadline INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS review_references ON tickets(proposal,channel,route);
CREATE TABLE IF NOT EXISTS morning_bundles(
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, target TEXT NOT NULL, created INTEGER NOT NULL,
    revision TEXT NOT NULL, payload TEXT NOT NULL, sent INTEGER NOT NULL, evening INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS morning_target ON morning_bundles(agent,target,created);
CREATE TABLE IF NOT EXISTS morning_rejections(
    agent TEXT NOT NULL, target TEXT NOT NULL, source TEXT NOT NULL,
    PRIMARY KEY(agent,target,source)
);
CREATE TABLE IF NOT EXISTS morning_runs(
    target TEXT NOT NULL, job TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY(target,job)
);
"""


@contextmanager
def open_reviews(domain, *, create=False):
    """Serialize queue decisions with the same cross-process lease as card mutations.

    Never hold this lease while delivering messages or generating model edits.
    Claims commit independently *before* applying a mutation. An interrupted
    claim is a terminal receipt requiring manual inspection, not a retry.
    """
    root = Path(domain.data_dir)
    if not create and not (root / "_reviews" / "queue.sqlite3").exists():
        yield None
        return
    with writer_lock(root):
        path = _private_database(root)
        with closing(sqlite3.connect(path)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA secure_delete=ON")
            db.execute("PRAGMA synchronous=FULL")
            db.executescript(_SCHEMA)
            store = ReviewStore(db, domain)
            store.expire()
            store.check_instance(path)
            db.commit()
            yield store


class ReviewStore:
    def __init__(self, db, domain):
        self.db, self.domain = db, domain
        self.agent = safe_agent_id(domain.agent_id)
        self.expired = 0

    def audit(self, row, status, actor=None):
        event = "compaction.review" if row["kind"] == "merge" else "model.review"
        # Opaque scoped receipts require only the validated partition digest.
        # Scheduled expiry must not impersonate the original user.
        selector = self.domain._scope_selector(scope_key=row["scope"])
        path = self.domain._scope_state_dir(selector) / "destructive-operations.jsonl"
        _reject_symlink_components(self.domain.data_dir, path, message="unsafe review audit")
        self.domain.audit_mutation({
            "event": event + (".expired" if status == "expired" else ""),
            "agentId": self.agent, "scopeKey": row["scope"], "tool": row["kind"],
            "aclBindings": selector.acl_bindings,
            "proposalId": row["id"], "actorDigest": actor or row["actor"] or "system",
            "sourceIds": json.loads(row["draft"])["ids"], "result": status,
        })

    def check_instance(self, path):
        """Reject approvals copied back by a restore, even at the same data path.

        An offline restore replaces the data root and queue file. Both retain
        their physical identity on an ordinary gateway restart. Settle each
        agent independently so its stale audit records stay in its own scope.
        """
        ids = []
        for target in (self.domain.data_dir, path):
            attrs = target.stat()
            ids.append([attrs.st_dev, attrs.st_ino, getattr(attrs, "st_birthtime", None)])
        stamp = digest(ids)
        saved = self.db.execute("SELECT store FROM instances WHERE agent=?", (self.agent,)).fetchone()
        if saved and saved["store"] == stamp:
            return
        if saved:
            # A restored copy is never evidence of an outstanding approval, even
            # if it contains the card and the original reference together.
            self.db.execute("DELETE FROM tickets WHERE proposal IN "
                            "(SELECT id FROM morning_bundles WHERE agent=?)", (self.agent,))
            self.db.execute("UPDATE morning_bundles SET revision='restored',payload='{}',sent=1,evening=0 "
                            "WHERE agent=?", (self.agent,))
        rows = self.db.execute(
            "SELECT * FROM reviews WHERE agent=? AND status='pending'", (self.agent,),
        ).fetchall()
        for row in rows:
            self.finish(row, "restored")
        self.db.execute("INSERT OR REPLACE INTO instances VALUES (?,?)", (self.agent, stamp))

    def expire(self):
        current = now_ms()
        # Morning references follow their bundle's live age setting. The
        # protected bundle sweep removes all channels together, including on a
        # shortened lifetime. A deadline extension must also survive a restart.
        self.db.execute("DELETE FROM tickets WHERE deadline<=? AND verb NOT LIKE 'morning:%'", (current,))
        rows = self.db.execute(
            "SELECT * FROM reviews WHERE agent=? AND status='pending' AND deadline<=?",
            (self.agent, current),
        ).fetchall()
        for row in rows:
            self.finish(row, "expired")
        self.expired = len(rows)

    def pending(self, scope, *, kind=None, unsent=False):
        sql = "SELECT * FROM reviews WHERE agent=? AND scope=? AND status='pending' AND deadline>?"
        params = [self.agent, scope, now_ms()]
        if kind:
            sql += " AND kind=?"
            params.append(kind)
        if unsent:
            sql += " AND sent=0"
        return self.db.execute(sql + " ORDER BY created,id", params).fetchall()

    def get(self, scope, proposal):
        return self.db.execute(
            "SELECT * FROM reviews WHERE agent=? AND scope=? AND id=? AND status='pending' AND deadline>?",
            (self.agent, scope, proposal, now_ms()),
        ).fetchone()

    def add(self, scope, kind, draft, *, actor="", route=""):
        revision = digest([self.agent, scope, kind, route, draft])
        current = now_ms()
        if kind == "merge":
            key = revision[:24]
            if self.db.execute("SELECT 1 FROM reviews WHERE id=?", (key,)).fetchone():
                return None
        else:
            prior = self.db.execute(
                "SELECT * FROM reviews WHERE agent=? AND scope=? AND status='pending' AND revision=? AND deadline>?",
                (self.agent, scope, revision, current),
            ).fetchone()
            if prior:
                return prior
            counts = self.db.execute(
                "SELECT count(*),count(CASE WHEN actor=? THEN 1 END) FROM reviews "
                "WHERE agent=? AND status='pending' AND kind!='merge' AND deadline>?", (actor, self.agent, current),
            ).fetchone()
            if counts[0] >= MAX_PENDING or counts[1] >= MAX_PER_ACTOR:
                raise Unavailable()
            key = str(uuid.uuid4())
        self.db.execute(
            "INSERT INTO reviews(id,agent,scope,kind,actor,route,revision,draft,created,deadline,status) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,'pending')",
            (key, self.agent, scope, kind, actor, route, revision, encode(draft), current, current + LIFETIME_MS),
        )
        row = self.get(scope, key)
        self.audit(row, "proposed")
        return row

    def finish(self, row, status, actor=None):
        """Erase the draft and all channels' references while keeping an immutable dedupe receipt."""
        self.audit(row, status, actor)
        self.db.execute(
            "UPDATE reviews SET status=?,draft=NULL,decided=? WHERE id=? AND agent=?",
            (status, now_ms(), row["id"], self.agent),
        )
        self.db.execute("DELETE FROM tickets WHERE proposal=?", (row["id"],))

    def claim(self, row, actor):
        if row["deadline"] <= now_ms() or self.get(row["scope"], row["id"]) is None:
            raise Unavailable()
        self.finish(row, "applying", actor)
        self.db.commit()

    def ticket(self, route, channel, verb, proposal, deadline, *, page=1, remainder=(), family=None):
        """Store only digests. Sibling buttons on one card share a single-use claim."""
        if family is None:
            family = secrets.token_hex(16)
            self.db.execute(
                "DELETE FROM tickets WHERE channel=? AND route=? AND proposal=? AND verb=?",
                (channel, route, proposal, verb),
            )
        secret = secrets.token_hex(8) if channel == "question" else secrets.token_urlsafe(24)
        self.db.execute(
            "INSERT INTO tickets VALUES(?,?,?,?,?,?,?,?,?)",
            (digest(secret), route, family, channel, verb, proposal, page, encode(list(remainder)), deadline),
        )
        return secret

    def revoke(self, route, secret, channel="button"):
        return self.db.execute(
            "DELETE FROM tickets WHERE family IN "
            "(SELECT family FROM tickets WHERE hash=? AND route=? AND channel=?)",
            (digest(secret), route, channel),
        ).rowcount

    def redeem(self, route, channel, secret, verb=None, *, reply_to_id=""):
        ticket = self.db.execute(
            "SELECT * FROM tickets WHERE hash=? AND route=? AND channel=? "
            "AND (deadline>? OR verb LIKE 'morning:%')",
            (digest(secret), route, channel, now_ms()),
        ).fetchone()
        if not ticket or (verb and verb != ticket["verb"]):
            raise Unavailable()
        if ticket["verb"].startswith("morning:"):
            # Only morning_review.answer may execute this ticket. Recheck the
            # current lifetime here too, before consuming any sibling.
            from .morning_store import _max_age
            bundle = self.db.execute("SELECT created FROM morning_bundles WHERE agent=? AND id=?",
                                     (self.agent, ticket["proposal"])).fetchone()
            if not bundle or bundle["created"] + _max_age(self.domain) <= now_ms():
                raise Unavailable()
            state = json.loads(ticket["remainder"])
            if reply_to_id and len(state) > 2 and state[2] != digest(str(reply_to_id)):
                raise Unavailable()
        self.db.execute("DELETE FROM tickets WHERE family=?", (ticket["family"],))
        self.db.commit()
        return ticket
