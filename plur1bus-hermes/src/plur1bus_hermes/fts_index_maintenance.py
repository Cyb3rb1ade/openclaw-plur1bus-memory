"""Maintain retrieval indexes on a certified Hermes writer table."""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Mapping
from contextlib import ExitStack
from pathlib import Path

from .operator_status import _connect, _exact_route
from .runtime_lease import acquire_runtime_lease
from .writer_lock import WriterLockTimeout, writer_lock


LEXICAL_FTS_COLUMN = "content"
_LEXICAL_INDEX_NAME = "plur1bus_content_fts"
_SHARED_CHECK_LIMIT = 32
_POOL_PREFIXES = {"users": "u-", "workspaces": "w-"}
_LOG = logging.getLogger(__name__)


def lexical_fts_enabled(config: Mapping) -> bool:
    """The same exact opt-in modes enable recall and index maintenance."""
    recall = config.get("recall")
    arm = recall.get("lexicalArm") if isinstance(recall, Mapping) else None
    return isinstance(arm, Mapping) and arm.get("mode") in ("shadow", "on")


def _find_lexical_index(table):
    for index in table.list_indices():
        index_type = str(getattr(index, "index_type", "")).casefold()
        columns = getattr(index, "columns", ())
        if index_type in {"fts", "inverted"} and LEXICAL_FTS_COLUMN in columns:
            return index
    return None


def has_lexical_fts_index(table) -> bool:
    """Check for an available content index without changing the table."""
    try:
        return _find_lexical_index(table) is not None
    except Exception as error:
        _LOG.debug("Lexical FTS index lookup failed (%s)", type(error).__name__)
        return False


def _existing_writer_path(runtime):
    if not runtime._writer_route.writable:
        raise ValueError("lexical FTS requires the writable namespace")
    writer = _exact_route(runtime)
    root = Path(runtime.data_dir).expanduser().absolute()
    relative = Path(runtime._writer_route.path).expanduser().absolute().relative_to(root)
    if writer != root.resolve() / relative:
        raise ValueError("unsafe lexical FTS writer path")
    return writer if _existing_table(writer, "memories") else None


def _existing_table(path, name):
    table_path = path / f"{name}.lance"
    if table_path.is_symlink() or table_path.resolve() != table_path:
        raise ValueError("unsafe lexical FTS table path")
    return table_path.is_dir()


def _maintain_table(table, *, apply):
    if _find_lexical_index(table) is not None:
        return {"status": "present"}
    if LEXICAL_FTS_COLUMN not in table.schema.names:
        return {"status": "skipped", "reason": "content-column-unavailable"}
    if not apply:
        return {"status": "missing"}

    from lancedb.index import FTS

    index = FTS(with_position=False, base_tokenizer="simple", lower_case=True,
                stem=False, remove_stop_words=False, ascii_folding=True)
    # No replacement or synchronous time limit: the writer lease stays
    # with the native operation until it has completed or failed.
    table.create_index(LEXICAL_FTS_COLUMN, config=index, name=_LEXICAL_INDEX_NAME, replace=False)
    if _find_lexical_index(table) is None:
        raise RuntimeError("lexical FTS index was not published")
    return {"status": "built"}


def maintain_lexical_fts_index(runtime, *, apply: bool = True, connect=None, writer_wait_seconds: float = 1.0) -> dict:
    """Check or build one existing index under the same leases as ordinary writes."""
    if not lexical_fts_enabled(runtime.config):
        return {"status": "skipped", "reason": "disabled"}
    return _maintain_writer_indexes(
        runtime, lambda table: _maintain_table(table, apply=apply), apply, connect, writer_wait_seconds,
        failure_reason="fts-index-unavailable",
    )


def conversation_indexes_enabled(config: Mapping) -> bool:
    """Only maintain targeted-read indexes when their recall paths are enabled."""
    recall = config.get("recall")
    return isinstance(recall, Mapping) and any(
        isinstance(recall.get(arm), Mapping) and recall[arm].get("enabled") is True
        for arm in ("scopeArm", "neighborExpansion")
    )


def _ensure_conversation_indexes(table):
    from lancedb.index import BTree

    existing = {column for index in table.list_indices()
                if str(getattr(index, "index_type", "")).casefold() == "btree"
                for column in index.columns}
    built = []
    for column in ("sessionId", "createdAt"):
        if column in table.schema.names and column not in existing:
            table.create_index(column, config=BTree(), name=f"plur1bus_{column}_btree", replace=False)
            built.append(column)
    return {"status": "built" if built else "no-changes", "columns": built}


def maintain_conversation_indexes(runtime, *, connect=None, writer_wait_seconds: float = 1.0) -> dict:
    """Build missing BTree indexes outside recall without evicting valid indexes."""
    if not conversation_indexes_enabled(runtime.config):
        return {"status": "skipped", "reason": "disabled"}
    return _maintain_writer_indexes(runtime, _ensure_conversation_indexes, True, connect, writer_wait_seconds)


def _maintain_writer_indexes(runtime, maintain, apply, connect, writer_wait_seconds,
                             *, failure_reason="retrieval-index-unavailable"):
    if runtime.scope_binding.scope_type != "agent-private":
        return {"status": "skipped", "reason": "agent-private-only"}
    try:
        path = _existing_writer_path(runtime)
        if path is None:
            return {"status": "skipped", "reason": "memory-table-unavailable"}
        with ExitStack() as leases:
            if apply:
                data_dir = Path(runtime.data_dir)
                leases.callback(acquire_runtime_lease(data_dir).close)
                leases.enter_context(writer_lock(data_dir, timeout=writer_wait_seconds))
                if _existing_writer_path(runtime) != path:
                    raise ValueError("retrieval index writer table changed")
            return maintain(_connect(path, connect).open_table("memories"))
    except WriterLockTimeout:
        return {"status": "skipped", "reason": "writer-busy"}
    except Exception as error:
        _LOG.warning("Retrieval index maintenance failed (%s)", type(error).__name__)
        return {"status": "failed", "reason": failure_reason}


def _profile_owned_data_dir(runtime):
    profile_home = runtime.config.get("hermesHome")
    if not isinstance(profile_home, str) or not profile_home:
        return None
    home = Path(profile_home).expanduser().absolute()
    data_dir = Path(runtime.data_dir).expanduser().absolute()
    if data_dir == home or not data_dir.is_relative_to(home) or data_dir.relative_to(home).parts[0] == "profiles":
        return None
    configured = home / Path(runtime.config.get("dataDir") or "plur1bus").expanduser()
    if data_dir != configured or home.resolve() != home or data_dir.resolve() != data_dir:
        return None
    return data_dir


def _shared_pool_paths(data_dir):
    paths = []
    for kind, prefix in _POOL_PREFIXES.items():
        parent = data_dir / ".plur1bus-shared" / kind
        if parent.resolve() != parent or not parent.is_dir():
            continue
        paths.extend(path for path in parent.iterdir() if re.fullmatch(prefix + r"[0-9a-f]{62}", path.name))
    return sorted(paths)


def maintain_shared_lexical_fts_indexes(runtime, *, connect=None) -> dict:
    """Maintain certified tables from a locally owned profile's shared root."""
    if not lexical_fts_enabled(runtime.config) or runtime.scope_binding.scope_type != "agent-private":
        return {"status": "skipped", "reason": "disabled-or-scoped-job"}
    try:
        data_dir = _profile_owned_data_dir(runtime)
        if data_dir is None:
            return {"status": "skipped", "reason": "shared-root-not-profile-local"}
        store = runtime._shared_pools
        fingerprint = store.embedding_fingerprint
        if not isinstance(fingerprint, str) or not re.fullmatch(r"[0-9a-f]{64}", fingerprint):
            return {"status": "skipped", "reason": "shared-generation-not-certified"}
        writer = runtime._writer_route
        if (Path(store.data_dir).absolute() != data_dir or fingerprint != writer.embedding_fingerprint
                or store.embedding_dimensions != writer.embedding_dimensions):
            raise ValueError("shared FTS store does not match the active writer")
        table_name = store._table_name(fingerprint)
        paths = _shared_pool_paths(data_dir)
        limit = min(_SHARED_CHECK_LIMIT, len(paths))
        summary = {"checked": 0, "built": 0, "present": 0, "skipped": 0, "failed": 0,
                   "deferred": len(paths) - limit}
        if not limit:
            return summary
        # Rotate the bounded window on each UTC day so a larger set of
        # principals eventually gets indexed without extra on-disk state.
        start = int(time.time() // 86_400) * limit
        lease = acquire_runtime_lease(data_dir)
        try:
            if _existing_writer_path(runtime) is None:
                return {"status": "skipped", "reason": "memory-table-unavailable"}
            for offset in range(limit):
                path = paths[(start + offset) % len(paths)]
                summary["checked"] += 1
                try:
                    with writer_lock(data_dir, timeout=0):
                        if not _existing_table(path, table_name):
                            summary["skipped"] += 1
                            continue
                        table = _connect(path, connect).open_table(table_name)
                        outcome = _maintain_table(table, apply=True) if store._compatible(table) else {"status": "skipped"}
                        summary[outcome["status"]] += 1
                except WriterLockTimeout:
                    summary["skipped"] += 1
                except Exception as error:
                    _LOG.warning("Shared lexical FTS pool maintenance failed (%s)", type(error).__name__)
                    summary["failed"] += 1
        finally:
            lease.close()
        return summary
    except Exception as error:
        _LOG.warning("Shared lexical FTS index maintenance failed (%s)", type(error).__name__)
        return {"status": "failed", "reason": "shared-fts-index-unavailable"}
