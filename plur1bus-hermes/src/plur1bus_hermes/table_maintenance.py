"""Opt-in daily compaction of the agent's own LanceDB tables."""

from __future__ import annotations

from collections.abc import Mapping
from contextlib import contextmanager
from datetime import timedelta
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
    except (ImportError, OSError, ValueError):
        pass  # The step still runs with the limit it was given.
    try:
        yield
    finally:
        if raised:
            try:
                resource.setrlimit(resource.RLIMIT_NOFILE, (soft, resource.getrlimit(resource.RLIMIT_NOFILE)[1]))
            except (OSError, ValueError) as error:
                LOGGER.warning("open file limit was not restored (%s)", type(error).__name__)


def _shape(table: Any) -> dict[str, int]:
    return {"fragments": int(table.stats()["fragment_stats"]["num_fragments"]),
            "versions": len(table.list_versions())}


def compact_table(runtime: Any, name: str) -> dict[str, Any]:
    """Compact one table of the active writer. Rows and routes never change.

    The writer lock covers the whole data directory. Other writers wait while a
    merge runs, and a merge that has started cannot be interrupted.
    """
    try:
        options = compaction_options(runtime.config)
        if options is None:
            return {"skipped": True, "reason": "disabled"}
        if not (_exact_route(runtime) / f"{name}.lance").exists():
            return {"skipped": True, "reason": "missing"}
        before = _shape(_open_exact_table(runtime, None, name))
        if before["fragments"] < options["minFragments"] and before["versions"] < options["minVersions"]:
            return {"skipped": True, "reason": "below-threshold", **before}
        started = time.monotonic()
        with _more_open_files():
            outcome = optimize_runtime_table(
                runtime, authorized=True, table_name=name, retry_budget_seconds=300,
                keep_versions_for=timedelta(days=options["keepDays"]))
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
