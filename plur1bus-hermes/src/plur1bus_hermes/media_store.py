"""Private media database. A single transaction covers bytes, vectors and audit.

There is no shared pool, text-table entry, file name from an upload or secondary
blob path. Keeping the previous vector on the row makes deletion reach both
generations atomically. Queries never select blob contents.
"""

from __future__ import annotations

from contextlib import closing, contextmanager, nullcontext
import hashlib
import os
from pathlib import Path
import sqlite3
import stat
import uuid

from .namespaces import ScopeBinding
from .restore_guard import assert_restore_idle
from .runtime_lease import acquire_runtime_lease
from .validation import ValidationError, resolve_inside, safe_agent_id


_SCHEMA = (
    """CREATE TABLE room (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        scope TEXT NOT NULL, active TEXT NOT NULL, previous TEXT
    )""",
    """CREATE TABLE live (
        id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, modality TEXT NOT NULL,
        label TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
        bytes INTEGER NOT NULL, data BLOB NOT NULL, vector BLOB NOT NULL, previous BLOB
    )""",
    "CREATE INDEX recent ON live(createdAt DESC, id)",
    """CREATE TABLE archive (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, modality TEXT NOT NULL, label TEXT NOT NULL,
        createdAt INTEGER NOT NULL, removeAt INTEGER NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL
    )""",
    "CREATE TABLE audit (at INTEGER NOT NULL, operation TEXT NOT NULL, id TEXT, count INTEGER NOT NULL)",
)
_PUBLIC = "id, modality, label, createdAt, expiresAt, bytes"
_VISIBLE = "(expiresAt = 0 OR expiresAt > ?)"
_EXPIRED = "(expiresAt > 0 AND expiresAt <= ?)"


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _safe_path(root: Path, name: str, *, directory=False) -> Path:
    path = root / name
    if path.is_symlink() or resolve_inside(str(root), name) != path:
        raise ValidationError("Unsafe media path")
    try:
        info = path.lstat()
    except FileNotFoundError:
        return path
    if (getattr(info, "st_file_attributes", 0) & 0x400 or
            (not stat.S_ISDIR(info.st_mode) if directory else
             not stat.S_ISREG(info.st_mode) or info.st_nlink != 1)):
        raise ValidationError("Unsafe media file type")
    return path


def _append_destructive_op_log(db, at, operation, count, row_id=None):
    db.execute("INSERT INTO audit VALUES (?,?,?,?)", (at, operation, row_id, count))


class MediaStore:
    """One physical database per trusted profile and agent, bound to its original root."""

    def __init__(self, data_dir, agent_id, profile, identity):
        if not isinstance(profile, str) or not profile.strip() or len(profile) > 256:
            raise ValidationError("Invalid media profile")
        self.root = Path(data_dir).expanduser().absolute()
        self.agent_id = safe_agent_id(agent_id)
        self.profile_key = _hash(profile)
        acl = ScopeBinding(self.agent_id).acl_binding
        self.scope = _hash(f"{self.root.resolve()}\0{acl}\0{self.profile_key}")
        self.identity = identity

    def _path(self, create):
        if self.root.is_symlink():
            raise ValidationError("Unsafe media root")
        root = self.root.resolve()
        for part in ("_media", self.agent_id, self.profile_key):
            root = _safe_path(root, part, directory=True)
            if create:
                root.mkdir(mode=0o700, exist_ok=True)
        path = _safe_path(root, "media.sqlite3")
        for suffix in ("-journal", "-wal", "-shm"):
            _safe_path(root, path.name + suffix)
        if create and not path.exists():
            try:
                fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except FileExistsError:
                return _safe_path(root, path.name)
            os.close(fd)
        return path

    @contextmanager
    def _transaction(self, *, write=False, create=False):
        """Coordinate writes with offline snapshots, without holding the text writer lock."""
        assert_restore_idle(self.root)
        lease = closing(acquire_runtime_lease(self.root)) if write else nullcontext()
        with lease:
            path = self._path(create)
            if not path.exists() or (not create and path.stat().st_size == 0):
                yield None
                return
            mode = "rw" if write else "ro"
            with closing(sqlite3.connect(path.as_uri() + "?mode=" + mode, uri=True)) as db, db:
                db.row_factory = sqlite3.Row
                db.execute("PRAGMA trusted_schema=OFF")
                if write:
                    db.execute("PRAGMA secure_delete=ON")
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                if create and not db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone():
                    for statement in _SCHEMA:
                        db.execute(statement)
                    db.execute("INSERT INTO room VALUES (1,?,?,NULL)", (self.scope, self.identity))
                room = db.execute("SELECT scope FROM room WHERE singleton=1").fetchone()
                if not room or room["scope"] != self.scope:
                    raise ValidationError("Media scope mismatch")
                yield db

    def _check_active(self, db):
        if db.execute("SELECT active FROM room").fetchone()[0] != self.identity:
            raise ValidationError("Media identity changed, reembed required")

    def status(self, now):
        """Return counts only. Disabled callers should not open this database."""
        with self._transaction() as db:
            if db is None:
                return {}
            room = db.execute("SELECT active, previous FROM room").fetchone()
            counts = dict(db.execute(
                f"SELECT COUNT(*) AS rows, COALESCE(SUM(modality='image'),0) AS images,"
                f" COALESCE(SUM(modality='audio'),0) AS audio FROM live WHERE {_VISIBLE}", (now,)
            ).fetchone())
            counts.update(db.execute("SELECT COUNT(*) AS archived, COALESCE(SUM(bytes),0) AS archiveBytes FROM archive").fetchone())
            counts["bytes"] = db.execute("SELECT COALESCE(SUM(bytes),0) FROM live").fetchone()[0]
            counts["expired"] = db.execute(f"SELECT COUNT(*) FROM live WHERE {_EXPIRED}", (now,)).fetchone()[0]
            counts["needsReembed"] = room["active"] != self.identity
            counts["hasPrevious"] = room["previous"] is not None
            counts["canRollback"] = counts["hasPrevious"] and not db.execute(
                "SELECT 1 FROM live WHERE previous IS NULL LIMIT 1"
            ).fetchone()
            return counts

    def recent(self, now, limit):
        """List active rows by recency, also when the configured model has changed."""
        with self._transaction() as db:
            if db is None:
                return []
            return [dict(row) for row in db.execute(
                f"SELECT {_PUBLIC} FROM live WHERE {_VISIBLE} ORDER BY createdAt DESC, id LIMIT ?", (now, limit)
            )]

    def candidates(self, now, *, references_only=False):
        """Stream vectors and public metadata only. Never return archived or expired items."""
        with self._transaction() as db:
            if db is None:
                return
            self._check_active(db)
            fields = "id, modality, createdAt" if references_only else _PUBLIC
            for row in db.execute(f"SELECT {fields}, vector FROM live WHERE {_VISIBLE}", (now,)):
                yield dict(row)

    def admit(self, data, now, quota, *, record=None):
        """Check duplicate and quota before inference and again under a write transaction."""
        digest = hashlib.sha256(data).hexdigest()
        write = record is not None
        with self._transaction(write=write, create=write) as db:
            if db is not None:
                self._check_active(db)
                row = db.execute("SELECT id, modality, expiresAt FROM live WHERE digest=?", (digest,)).fetchone()
                if row:
                    if 0 < row["expiresAt"] <= now:
                        raise ValidationError("Purge expired media before uploading this file again")
                    return {"id": row["id"], "modality": row["modality"], "duplicate": True}
                quota -= db.execute(
                    "SELECT (SELECT COALESCE(SUM(bytes),0) FROM live) + (SELECT COALESCE(SUM(bytes),0) FROM archive)"
                ).fetchone()[0]
            if len(data) > quota:
                raise ValidationError("Media store quota exceeded")
            if not write:
                return None
            modality, label, expires, vector = record
            row_id = str(uuid.uuid4())
            db.execute("INSERT INTO live VALUES (?,?,?,?,?,?,?,?,?,NULL)",
                       (row_id, digest, modality, label, now, expires, len(data), data, vector))
            return {"id": row_id, "modality": modality, "duplicate": False}

    def remove(self, now, remove_at, *, row_id=None):
        """Archive and remove all live vectors for one id, or purge expired rows and archives."""
        where, value = ("id=?", row_id) if row_id else (_EXPIRED, now)
        with self._transaction(write=True) as db:
            if db is None:
                return {"deleted": 0, "expiredArchives": 0}
            expired = 0
            if not row_id:
                expired = db.execute("DELETE FROM archive WHERE removeAt <= ?", (now,)).rowcount
                if expired:
                    _append_destructive_op_log(db, now, "archive.purge", expired)
            db.execute(f"INSERT INTO archive SELECT id, digest, modality, label, createdAt, ?, bytes, data "
                       f"FROM live WHERE {where}", (remove_at, value))
            deleted = db.execute(f"DELETE FROM live WHERE {where}", (value,)).rowcount
            if deleted:
                _append_destructive_op_log(db, now, "delete" if row_id else "purge", deleted, row_id)
            return {"deleted": deleted, "expiredArchives": expired}

    @staticmethod
    def _generation(db):
        # Matching model names alone miss a competing switch followed by a
        # rollback or discard. The append-only audit also distinguishes those.
        return tuple(db.execute(
            "SELECT active, previous, (SELECT MAX(rowid) FROM audit WHERE operation='reembed') FROM room"
        ).fetchone())

    @staticmethod
    def _source_data(db, item):
        """Return one intact blob, allowing only removals since the initial inventory."""
        if db is None:
            raise ValidationError("Media database changed during reembedding")
        row = db.execute("SELECT modality, digest, data FROM live WHERE id=?", (item["id"],)).fetchone()
        if row is None:
            return None
        if row["modality"] != item["modality"] or row["digest"] != item["digest"]:
            raise ValidationError("Media content changed during reembedding")
        if hashlib.sha256(row["data"]).hexdigest() != item["digest"]:
            raise ValidationError("Damaged media blob")
        return row["data"]

    def reembed(self, now, embed):
        """Compute off-lock and atomically switch the surviving, unchanged rows."""
        # Pin the root against offline restores for the whole operation. SQLite's
        # private temporary database spills vectors to disk and is removed on close.
        with closing(acquire_runtime_lease(self.root)), closing(sqlite3.connect("", isolation_level=None)) as stage:
            stage.row_factory = sqlite3.Row
            stage.execute("PRAGMA cache_size=-2048")
            stage.execute("CREATE TABLE plan (id TEXT PRIMARY KEY, modality TEXT, digest TEXT, vector BLOB)")
            with self._transaction() as db:
                if db is None:
                    return {"reembedded": 0}
                generation = self._generation(db)
                if generation[1] is not None:
                    raise ValidationError("Rollback or discard the previous media generation first")
                if db.execute(f"SELECT 1 FROM live WHERE {_EXPIRED} LIMIT 1", (now,)).fetchone():
                    raise ValidationError("Purge expired media before reembedding")
                with stage:
                    stage.execute("BEGIN")
                    stage.executemany("INSERT INTO plan(id, modality, digest) VALUES (?,?,?)",
                                      db.execute("SELECT id, modality, digest FROM live ORDER BY rowid"))

            # Finish both SELECTs before calling the model. No live or temporary
            # database transaction spans inference, even when the model stalls.
            cursor = 0
            while True:
                item = stage.execute("SELECT rowid, * FROM plan WHERE rowid > ? ORDER BY rowid LIMIT 1",
                                     (cursor,)).fetchone()
                if item is None:
                    break
                cursor = item["rowid"]
                with self._transaction() as db:
                    data = self._source_data(db, item)
                if data is not None:
                    vector = embed(item["modality"], data)
                    stage.execute("UPDATE plan SET vector=? WHERE rowid=?", (vector, cursor))
                    del data

            with self._transaction(write=True) as db:
                if db is None or self._generation(db) != generation:
                    raise ValidationError("Media generation changed during reembedding")
                count = 0
                for item in stage.execute("SELECT * FROM plan WHERE vector IS NOT NULL"):
                    if self._source_data(db, item) is None:
                        continue
                    db.execute("UPDATE live SET previous=vector, vector=? WHERE id=?", (item["vector"], item["id"]))
                    count += 1
                # Every updated ID was unique in the plan. Any extra live ID,
                # even a re-upload of the same bytes, requires a fresh run.
                if db.execute("SELECT COUNT(*) FROM live").fetchone()[0] != count:
                    raise ValidationError("Media inventory changed during reembedding")
                db.execute("UPDATE room SET previous=active, active=?", (self.identity,))
                _append_destructive_op_log(db, now, "reembed", count)
                return {"reembedded": count}

    def retire_generation(self, now, *, rollback):
        """Drop one generation. Refuse a rollback that would silently lose newer uploads."""
        with self._transaction(write=True) as db:
            if db is None or db.execute("SELECT previous FROM room").fetchone()[0] is None:
                raise ValidationError("No previous media generation")
            if rollback:
                if db.execute("SELECT 1 FROM live WHERE previous IS NULL LIMIT 1").fetchone():
                    raise ValidationError("New uploads prevent lossless media rollback")
                db.execute("UPDATE room SET active=previous")
                db.execute("UPDATE live SET vector=previous")
            count = db.execute("UPDATE live SET previous=NULL WHERE previous IS NOT NULL").rowcount
            db.execute("UPDATE room SET previous=NULL")
            _append_destructive_op_log(db, now, "rollback" if rollback else "discard", count)
            return {"rolledBack" if rollback else "discarded": count}
