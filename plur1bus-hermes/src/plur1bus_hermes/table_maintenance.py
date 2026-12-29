"""Opt-in daily compaction of the agent's own LanceDB tables."""

from __future__ import annotations

from collections.abc import Mapping
from contextlib import contextmanager
from datetime import timedelta
import hashlib
import logging
import time
from typing import Any

from .operator_status import _TABLES as TABLES, _exact_route, _open_exact_table, optimize_runtime_table

LOGGER = logging.getLogger(__name__)
_OPEN_FILES = 4_096
_SETTINGS = {
    "minFragments": (100, 2, 100_000),
    "minVersions": (500, 2, 1_000_000),
    # Readers and a running job may still use a recent version.
    "keepDays": (7, 1, 3_650),
}


def compaction_options(config: Mapping[str, Any]) -> dict[str, int] | None:
    """Return the settings, or None while the owner has not switched the step on.

    An explicit but invalid value raises. Falling back to a default could prune
    versions that the owner asked to keep for longer.
    """
    maintenance = config.get("maintenance")
    options = maintenance.get("compaction") if isinstance(maintenance, Mapping) else None
    if not isinstance(options, Mapping) or options.get("enabled") is not True:
        return None
    selected = {}
    for name, (default, minimum, maximum) in _SETTINGS.items():
        value = options.get(name, default)
        if type(value) is not int or not minimum <= value <= maximum:
            raise ValueError(f"maintenance.compaction.{name} must be an integer from {minimum} to {maximum}")
        selected[name] = value
    return selected


@contextmanager
def _more_open_files():
    """Merging many fragments needs more descriptors than launchd's default of 256."""
    raised = False
    try:
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        wanted = _OPEN_FILES if hard == resource.RLIM_INFINITY else min(_OPEN_FILES, hard)
        if soft != resource.RLIM_INFINITY and soft < wanted:
            resource.setrlimit(resource.RLIMIT_NOFILE, (wanted, hard))
            raised = True
    except (ImportError, OSError, ValueError) as error:
        LOGGER.debug("Retaining process file limit (%s)", type(error).__name__)
    try:
        yield
    finally:
        if raised:
            try:
                resource.setrlimit(resource.RLIMIT_NOFILE, (soft, resource.getrlimit(resource.RLIMIT_NOFILE)[1]))
            except (OSError, ValueError) as error:
                LOGGER.warning("open file limit was not restored (%s)", type(error).__name__)


def _shape(table: Any) -> dict[str, int]:
    """Use committed physical state, independent of which process last wrote."""
    fragments = table.stats()["fragment_stats"]["num_fragments"]
    versions = table.list_versions()
    if type(fragments) is not int or fragments < 0 or not isinstance(versions, (list, tuple)) or not versions:
        raise ValueError("unavailable table measurement")
    return {"fragments": fragments, "versions": len(versions)}


def _private_table(runtime, name):
    """Authorize the whole table only for the unbound private writer."""
    if name not in TABLES or getattr(runtime._writer_route, "writable", None) is not True:
        raise ValueError("invalid maintenance target")
    binding = getattr(runtime, "scope_binding", None)
    if binding is not None and (
        getattr(binding, "agent_id", None) != runtime.agent_id
        or getattr(binding, "scope_type", None) != "agent-private"
        or any(getattr(binding, key, None) for key in ("platform", "user_id", "chat_id", "account"))
    ):
        raise ValueError("table maintenance requires a private scheduled writer")
    path = _exact_route(runtime) / f"{name}.lance"
    if path.is_symlink():
        raise ValueError("unsafe table route")
    return path


def _gate_key(runtime, name):
    """A replacement or newly active generation gets its own first inspection."""
    job = f"table-compaction-{name}"
    if not hasattr(runtime, "_writer_route"):
        # Legacy scheduler adapters have no route handle. The optimizer
        # still requires one before opening a production table.
        return job
    path = _private_table(runtime, name)
    try:
        info = path.stat()
        identity = f"{info.st_dev}:{info.st_ino}"
    except FileNotFoundError:
        identity = "absent"
    return job + "-" + hashlib.sha256(f"{path}:{identity}".encode()).hexdigest()[:32]


def scheduled_compaction(runtime, gate):
    """Check each table independently at the existing daily cadence."""
    options = runtime.config.get("maintenance")
    options = options.get("compaction") if isinstance(options, Mapping) else None
    if not isinstance(options, Mapping) or options.get("enabled") is not True:
        return {}
    results = {}
    for name in TABLES:
        try:
            key = _gate_key(runtime, name)
            results[name] = gate.run(key, 72_000, lambda: compact_table(runtime, name))
        except Exception as error:
            LOGGER.warning("Table maintenance incomplete (%s)", type(error).__name__)
            results[name] = {"complete": False, "code": "table-check-failed"}
    if any(result.get("complete") is False for result in results.values()):
        results["complete"] = False
    return {"tableCompaction": results}


def compact_table(runtime: Any, name: str) -> dict[str, Any]:
    """Compact one table of the active writer. Rows and routes never change.

    The writer lock covers the whole data directory. Other writers wait while a
    merge runs, and a merge that has started cannot be interrupted.
    """
    try:
        options = compaction_options(runtime.config)
        if options is None:
            return {"skipped": True, "reason": "disabled"}
        path = _private_table(runtime, name)
        if not path.exists():
            return {"skipped": True, "reason": "missing"}
        before = {}

        def due(table):
            # Recheck after waiting and on every conflict retry. An earlier
            # writer may have already merged this table or changed its route.
            if _private_table(runtime, name) != path or compaction_options(runtime.config) != options:
                raise ValueError("maintenance authorization changed")
            before.update(_shape(table))
            return before["fragments"] >= options["minFragments"] or before["versions"] >= options["minVersions"]

        started = time.monotonic()
        with _more_open_files():
            outcome = optimize_runtime_table(
                runtime, authorized=True, table_name=name, retry_budget_seconds=300,
                keep_versions_for=timedelta(days=options["keepDays"]), should_optimize=due)
            if outcome["code"] == "below-threshold":
                return {"skipped": True, "reason": "below-threshold", **before}
            if not outcome["ok"]:
                return {"complete": False, "code": outcome["code"], "writerWaitMs": outcome.get("writerWaitMs", 0)}
            try:
                after = _shape(_open_exact_table(runtime, None, name))
            except Exception as error:
                # The merge itself is done. A failed count must not repeat it.
                LOGGER.warning("compacted table could not be measured (%s)", type(error).__name__)
                after = None
        return {"complete": outcome["ok"], "code": outcome["code"], "before": before, "after": after,
                "writerWaitMs": outcome.get("writerWaitMs", 0), "ms": round((time.monotonic() - started) * 1000)}
    except Exception as error:
        # One damaged table must stop neither the other one nor the daily report.
        LOGGER.warning("table compaction failed (%s)", type(error).__name__)
        return {"complete": False, "code": type(error).__name__}
