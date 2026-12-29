"""Complete, independent writer copies for reviewed retrieval migrations."""
from __future__ import annotations

import logging
import os
from pathlib import Path
import shutil
import stat
import tempfile

from .file_lock import open_existing
from .generation import (_PLAN_ID, _atomic_json, _read_json_existing, _reject_symlink_components,
                         _root, _source_route, generation_namespace)
from .snapshot import _digest, _file_hash, _sync_directory, _walk_error
from .validation import ValidationError, safe_agent_id

_LOG = logging.getLogger(__name__)


def _directory(path: Path) -> None:
    attributes = path.lstat()
    if not stat.S_ISDIR(attributes.st_mode) or getattr(attributes, "st_file_attributes", 0) & 0x400:
        raise ValidationError("unsafe retrieval backup directory")


def _inventory(root: Path, *, copy=False) -> dict:
    """Include even empty directories, ancillary files and names resembling locks."""
    _directory(root)
    files, directories = {}, []
    for current, children, names in os.walk(root, followlinks=False, onerror=_walk_error):
        for name in children:
            child = Path(current) / name
            _directory(child)
            directories.append(child.relative_to(root).as_posix())
        for name in names:
            path = Path(current) / name
            attributes = path.lstat()
            if (not stat.S_ISREG(attributes.st_mode) or getattr(attributes, "st_file_attributes", 0) & 0x400
                    or copy and attributes.st_nlink != 1):
                raise ValidationError("unsafe file or link in retrieval backup")
            files[path.relative_to(root).as_posix()] = _file_hash(path)
    return {"directories": sorted(directories), "files": files}


def _verified(copy: Path, expected: dict, inventory: dict) -> bool:
    _directory(copy)
    if {path.name for path in copy.iterdir()} != {"snapshot.json", "database"}:
        return False
    receipt = _read_json_existing(copy / "snapshot.json", label="retrieval backup")
    # A digest in a locally writable receipt cannot prove the contents by itself.
    return _digest(receipt) == _digest(expected) and _inventory(copy / "database", copy=True) == inventory


def _copy_file(src, dest):
    with os.fdopen(open_existing(src), "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValidationError("unexpected retrieval backup source type")
        mode = 0o700 if info.st_mode & 0o111 else 0o600
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), mode)
        with os.fdopen(fd, "wb") as output:
            remaining = info.st_size
            while chunk := source.read(min(remaining + 1, 1024 * 1024)):
                remaining -= len(chunk)
                if remaining < 0:
                    raise ValidationError("retrieval source grew during backup")
                output.write(chunk)
            if remaining:
                raise ValidationError("retrieval source shrank during backup")
            output.flush()
            os.fsync(output.fileno())
    return dest


def _match(view, plan: dict, *, create: bool) -> bool:
    agent = safe_agent_id(view.agent_id)
    data = _root(view.data_dir)
    if agent != plan.get("agentId") or not _PLAN_ID.fullmatch(str(plan.get("planId") or "")):
        raise ValidationError("invalid retrieval backup identity")
    source = _source_route(data, agent, plan.get("sourceRoute"), namespace=generation_namespace(view.config))
    if str(source) != plan["sourceRoute"]:
        raise ValidationError("invalid retrieval backup source")
    route = getattr(view, "_writer_route", None)
    if route is not None and Path(route.path).resolve() != source:
        raise ValidationError("retrieval backup writer changed")
    backup_root = data / "state" / agent / "retrieval-backups"
    _reject_symlink_components(data, backup_root, message="unsafe retrieval backup path")
    for path in (data, backup_root.parent.parent, backup_root.parent, backup_root):
        if path.exists():
            _directory(path)
        elif not create:
            raise ValidationError("a verified source backup is required; run the installer stage step first")
        else:
            path.mkdir(mode=0o700)
    inventory = _inventory(source)
    expected = {"schema": 2, "plan": plan, "complete": True, "inventoryDigest": _digest(inventory)}
    prefix = plan["planId"] + "-"
    for candidate in sorted(backup_root.iterdir()):
        if not candidate.name.startswith(prefix):
            continue
        try:
            matched = _verified(candidate, expected, inventory)
        except (OSError, ValueError, RecursionError) as error:
            _LOG.debug("Ignoring invalid retrieval backup (%s)", type(error).__name__)
            continue
        if matched:
            if _inventory(source) != inventory:
                raise ValidationError("source changed during retrieval backup verification")
            return True
    if not create:
        raise ValidationError("a verified source backup is required; run the installer stage step first")

    # Retain incomplete or altered copies for inspection. Only this newly
    # allocated directory can receive a completion receipt.
    backup = Path(tempfile.mkdtemp(prefix=prefix, dir=backup_root))
    _sync_directory(backup_root)
    database = backup / "database"
    shutil.copytree(source, database, symlinks=True, copy_function=_copy_file)
    if _inventory(database, copy=True) != inventory:
        raise ValidationError("retrieval backup does not match the original writer")
    for relative in reversed(inventory["directories"]):
        _sync_directory(database / relative)
    _sync_directory(database)
    _atomic_json(backup / "snapshot.json", expected)
    if not _verified(backup, expected, inventory) or _inventory(source) != inventory:
        raise ValidationError("retrieval backup could not be verified against the current writer")
    return False


def ensure_source_backup(view, plan: dict) -> bool:
    """Reuse or create a complete backup of the validated, exclusively leased source."""
    return _match(view, plan, create=True)


def require_verified_backup(view, plan: dict) -> None:
    """Reject activation unless a full independent copy of the current writer exists."""
    _match(view, plan, create=False)
