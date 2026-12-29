"""Path, read and persistence checks shared by the native Hermes vault writers."""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
from typing import Any

from . import file_lock
from .file_lock import open_existing
from .file_io import replace_file, sync_parent
from .generation import _atomic_json
from .validation import resolve_inside


def checked_path(root: Path, *parts: str) -> Path:
    """Reject redirections before resolving, including links to another scope in the same tree."""
    raw = Path(root).joinpath(*parts).absolute()
    for part in (raw, *raw.parents):
        if part == Path("/var") and os.name == "posix" and part.resolve() == Path("/private/var"):
            continue  # macOS system alias
        if part.is_symlink() or (hasattr(part, "is_junction") and part.is_junction()):
            raise ValueError("unsafe Obsidian path")
    return resolve_inside(str(root), *parts or (".",))


def read_existing(path: Path, *, limit: int = 1_000_000) -> bytes | None:
    """Read a complete regular file. Only a missing file counts as absent."""
    try:
        fd = open_existing(path)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as handle:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > limit or metadata.st_nlink != 1:
            raise ValueError("unsafe or oversized Obsidian file")
        data = handle.read(limit + 1)
        if len(data) != metadata.st_size:
            raise ValueError("Obsidian file changed during read")
        return data


def _unique_fields(fields):
    values = dict(fields)
    if len(values) != len(fields):
        raise ValueError("duplicate Obsidian state keys")
    return values


def read_object(path: Path, *, limit: int = 128 * 1024) -> dict[str, Any]:
    """Read a bounded JSON object without treating damaged receipts as empty state."""
    raw = read_existing(path, limit=limit)
    if raw is None:
        return {}
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields)
    except (ValueError, RecursionError) as error:
        raise ValueError("invalid Obsidian state") from error
    if not isinstance(value, dict):
        raise ValueError("invalid Obsidian state")
    return value


class OwnershipConflict(ValueError):
    """A file or managed block no longer matches the recorded identity and bytes."""


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _private_dir(path: Path) -> None:
    missing = []
    for parent in (path, *path.parents):
        if parent.exists():
            break
        missing.append(parent)
    for folder in reversed(missing):
        checked_path(folder).mkdir(mode=0o700, exist_ok=True)


def _publish(path: Path, data: bytes, expected: bytes | None) -> None:
    """Recheck bytes immediately before replacement. New files are created exclusively."""
    if len(data) > 1_000_000:
        raise ValueError("Obsidian output exceeds size limit")
    _private_dir(path.parent)
    fd, name = tempfile.mkstemp(prefix=".plur1bus-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if checked_path(path) != path or read_existing(path) != expected:
            raise OwnershipConflict("Obsidian file changed during publication")
        if expected is None:
            try:
                os.link(name, path)
            except FileExistsError as error:
                raise OwnershipConflict("Obsidian file appeared during publication") from error
        else:
            replace_file(name, path)
            name = ""
    finally:
        if name:
            os.unlink(name)
    sync_parent(path)
    if read_existing(path) != data:
        raise OwnershipConflict("Obsidian publication could not be verified")


def keep_legacy_copy(root: Path, relative: str, data: bytes) -> None:
    """Keep a verified byte-for-byte pre-upgrade copy. Never clobber an earlier copy."""
    for suffix in ("", "." + digest(data)[:16]):
        path = checked_path(root, relative + suffix)
        prior = read_existing(path)
        if prior is None:
            _publish(path, data, None)
            return
        if prior == data:
            return
    raise OSError("Obsidian legacy backup destinations occupied")


@dataclass
class OwnedFile:
    """The exact bytes examined by the writer, plus its independent proof of ownership."""

    path: Path
    raw: bytes | None
    proof: str | None
    receipt: Path
    identity: dict[str, str]
    backup_root: Path
    legacy: bool
    settled: bool

    def publish(self, data: bytes, *, proof: str | None = None) -> bool:
        """Record intent before publication and settle after verification for crash-safe retries."""
        next_proof = proof or digest(data)
        if self.legacy:
            keep_legacy_copy(self.backup_root, self.identity["path"], self.raw)
        changed = self.raw != data
        if not changed and self.settled and self.proof == next_proof:
            return False
        _private_dir(self.receipt.parent)
        if changed:
            _atomic_json(self.receipt, {**self.identity, "proof": self.proof, "pending": next_proof,
                                       "before": digest(self.raw) if self.raw is not None else None})
            _publish(self.path, data, self.raw)
        elif read_existing(self.path) != self.raw:
            raise OwnershipConflict("Obsidian file changed before receipt")
        _atomic_json(self.receipt, {**self.identity, "proof": next_proof})
        return changed


class VaultFiles:
    """Serialize per workspace. Receipts bind workspace, owner, relative path and content."""

    def __init__(self, workspace: Path, agent_id: str, data_dir: Path | None):
        self.workspace = checked_path(workspace)
        # Standalone callers have only their workspace. The runtime always passes data_dir.
        authority = checked_path(data_dir or workspace, ".plur1bus-authority")
        self.owner = agent_id
        self.key = digest(os.fsencode(self.workspace))
        self.receipts = checked_path(authority, "vault-writes", self.key[:16])
        self.backups = authority / "legacy-exports" / self.key[:16]

    @contextmanager
    def locked(self):
        _private_dir(self.receipts)
        fd = file_lock.open_lock(checked_path(self.receipts, "vault.lock"))
        try:
            file_lock.flock(fd, file_lock.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def inspect(self, path: Path, *, block_proof=None) -> OwnedFile:
        """A failed receipt never falls back to a self-asserted legacy checksum."""
        relative = path.relative_to(self.workspace).as_posix()
        path = checked_path(self.workspace, relative)
        receipt = checked_path(self.receipts, relative + ".json")
        identity = {"agentId": self.owner, "workspace": self.key, "path": relative}
        state = read_object(receipt)
        if any(state.get(key) != value for key, value in identity.items()) and (state or receipt.exists()):
            raise OwnershipConflict("Obsidian ownership mismatch")
        raw = read_existing(path)
        proof = None
        legacy = raw is not None and not state
        if state and raw is not None:
            if not state.get("proof") and state.get("pending") and state.get("before") == digest(raw):
                # An interrupted takeover left the old file in place. Recheck the old proof and backup.
                legacy = True
            else:
                proof = block_proof(raw) if block_proof else digest(raw)
                if not proof or proof not in (state.get("proof"), state.get("pending")):
                    raise OwnershipConflict("managed Obsidian content changed")
        settled = bool(state and "pending" not in state)
        return OwnedFile(path, raw, proof, receipt, identity, self.backups, legacy, settled)
