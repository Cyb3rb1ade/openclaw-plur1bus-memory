"""Safe LanceDB re-embedding for a PLUR1BUS Hermes agent."""

from __future__ import annotations

import argparse
import json
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .generation import _activation_preconditions, activate_staged_generation, generation_namespace, read_generation
from .reembed_staged import _exact_source_route, _safe_tables, apply_staged_reembed, plan_staged_reembed
from .runtime_lease import exclusive_generation_lease
from .writer_lock import writer_lock
from .runtime import EmbeddingBackend
from .validation import ValidationError, safe_agent_id


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def _as_path(value: str) -> Path:
    return Path(value).expanduser().resolve()


def _read_json(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValidationError(f"cannot read configuration: {path}") from error
    if not isinstance(value, dict):
        raise ValidationError("PLUR1BUS configuration must be a JSON object")
    return value


def _vector_dimension(value: Any) -> int:
    if hasattr(value, "tolist"):
        value = value.tolist()
    return len(value) if isinstance(value, (list, tuple)) else 0


def _source_rows(agent_dir: Path) -> list[dict[str, Any]]:
    try:
        import lancedb
    except ImportError as error:
        raise RuntimeError("re-embedding requires the lancedb Python dependency") from error
    try:
        table = lancedb.connect(str(agent_dir)).open_table("memories")
    except Exception as error:
        raise RuntimeError(f"unable to open PLUR1BUS memories table: {agent_dir}") from error
    return [dict(row) for row in table.to_arrow().to_pylist()]


def build_report(data_dir: Path, agent_id: str, config: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Inventory an agent table without loading an embedding model or writing data."""
    agent_id = safe_agent_id(agent_id)
    agent_dir = _exact_source_route(data_dir, agent_id, config)
    active = read_generation(data_dir, agent_id, generation_namespace(config))
    if active:
        agent_dir = Path(active["targetRoute"])
    _safe_tables(agent_dir)
    rows = _source_rows(agent_dir)
    dimensions = Counter(_vector_dimension(row.get("vector")) for row in rows)
    embedding = config.get("embedding")
    if not isinstance(embedding, dict):
        raise ValidationError("configuration has no embedding section")
    target_dimensions = int(embedding.get("dimensions", 0))
    if target_dimensions <= 0:
        raise ValidationError("embedding.dimensions must be positive")
    return {
        "generatedAt": _utcnow(),
        "agentId": agent_id,
        "dataDir": str(data_dir),
        "sourceTable": str(agent_dir),
        "cards": len(rows),
        "sourceVectorDimensions": dict(sorted(dimensions.items())),
        "targetEmbedding": {
            "provider": str(embedding.get("provider", "local-transformers")),
            "model": str(embedding.get("model", "")),
            "dimensions": target_dimensions,
        },
    }, rows


def reembed(data_dir: Path, agent_id: str, config: dict[str, Any], *, apply: bool) -> dict[str, Any]:
    """Rebuild one LanceDB agent table using the configured embedding backend."""
    report, rows = build_report(data_dir, agent_id, config)
    report["mode"] = "apply" if apply else "dry-run"
    if not apply:
        report["status"] = "ready"
        report["nextStep"] = "rerun with --apply after reviewing this report"
        return report
    # Retain the original complete source as the backup. The only cutover is
    # the normal verified pointer transaction, never a recursive replacement.
    agent_id = safe_agent_id(agent_id)
    with exclusive_generation_lease(data_dir), writer_lock(data_dir):
        plan = plan_staged_reembed(data_dir, agent_id, config, allow_empty_schema=True)
        _activation_preconditions(plan, data_dir, agent_id, config, plan["planId"])
        if plan["sourceRoute"] != report["sourceTable"] or len(rows) != plan["sourceCards"]:
            raise ValidationError("source changed before re-embedding")
        while True:
            batch = apply_staged_reembed(plan, data_dir, agent_id, config, backend_factory=EmbeddingBackend)
            if batch["completion"] == "staged":
                break
    switch = activate_staged_generation(plan, data_dir, agent_id, config, approved_plan_id=plan["planId"])
    report.update({
        "status": "completed",
        "reembeddedCards": batch["cards"],
        "backupPath": plan["sourceRoute"],
        "activePath": switch["targetRoute"],
        "targetVectorDimensions": plan["targetEmbedding"]["dimensions"],
    })
    return report


def build_parser() -> argparse.ArgumentParser:
    """Build the CLI parser for explicit, opt-in re-embedding."""
    parser = argparse.ArgumentParser(description="Re-embed a PLUR1BUS Hermes LanceDB table safely")
    parser.add_argument("--hermes-home", default=str(Path.home() / ".hermes"), help="Hermes home directory")
    parser.add_argument("--config", default="", help="PLUR1BUS config.json; defaults to HERMES_HOME/plugins/plur1bus/config.json")
    parser.add_argument("--data-dir", default="", help="Override configured PLUR1BUS dataDir")
    parser.add_argument("--agent-id", default="", help="Override configured PLUR1BUS agentId")
    parser.add_argument("--apply", action="store_true", help="Build a new table, back up the old table, and switch atomically")
    return parser


def main(argv: list[str] | None = None) -> int:
    """Run dry-run or explicit apply and render a machine-readable report."""
    args = build_parser().parse_args(argv)
    hermes_home = _as_path(args.hermes_home)
    config_path = _as_path(args.config) if args.config else hermes_home / "plugins" / "plur1bus" / "config.json"
    try:
        config = _read_json(config_path)
        agent_id = safe_agent_id(str(args.agent_id or config.get("agentId", "default")))
        configured_dir = Path(str(args.data_dir or config.get("dataDir", "plur1bus"))).expanduser()
        data_dir = configured_dir if configured_dir.is_absolute() else hermes_home / configured_dir
        report = reembed(data_dir.resolve(), agent_id, config, apply=args.apply)
    except (RuntimeError, ValidationError, OSError) as error:
        report = {"generatedAt": _utcnow(), "status": "blocked", "error": str(error)}
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if report["status"] in {"ready", "completed"} else 2


if __name__ == "__main__":
    raise SystemExit(main())
