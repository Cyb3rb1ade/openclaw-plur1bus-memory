"""Check private Hermes promotions and requeue missing cards for human review."""

from __future__ import annotations

import argparse
from contextlib import nullcontext
from datetime import date, datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import uuid

from .domain import Plur1busDomain
from .file_lock import open_existing
from .generation import _reject_symlink_components
from .knowledge import content_fingerprint, is_invalidated, knowledge_path, parse_knowledge_ledger, read_knowledge
from .neo_evidence import knowledge_proof
from .knowledge_budget import compaction_limits, drop_incomplete_tail, integrated, plan_batch, resolve_knowledge_budget, units
from .namespaces import resolve_namespace_routes
from .runtime_lease import exclusive_generation_lease
from .sensitivity import is_confidential
from .snapshot import verify_snapshot
from .validation import safe_agent_id, safe_memory_id
from .writer_lock import writer_lock

DEFAULT_SINCE = "2026-10-30"
_PENDING_CAP = 200


def _snapshot_for(domain, snapshot: Path, ledger: Path) -> dict:
    manifest = verify_snapshot(snapshot)
    root = domain.data_dir.resolve()
    relative = ledger.relative_to(root).as_posix()
    writer = Path(domain._metadata_path).resolve().relative_to(root).as_posix() + "/"
    for item in manifest["roots"]:
        if item["data"] and item["path"] == str(root):
            files = item["inventory"]["files"]
            if relative in files and any(key.startswith(writer) for key in files):
                return manifest
    raise ValueError("snapshot must contain this agent's promotion ledger and writer")


def _candidates(domain, selector, latest, since, body):
    confirmed = {}
    pending = set()
    for row in latest.values():
        memory_id = safe_memory_id(row["memoryId"])
        if row.get("status") == "pending":
            pending.add(memory_id)
        elif row.get("status") == "confirmed":
            stamp = datetime.fromisoformat(row["confirmedAt"].replace("Z", "+00:00"))
            if stamp.tzinfo is not None and stamp.astimezone(timezone.utc).date() >= since:
                confirmed[memory_id] = row
    events = list(confirmed.values())
    missing = [item for item in events if not integrated(body, item["text"])]
    ready = []
    inactive, waiting = 0, 0
    for offset in range(0, len(missing), 100):
        group = missing[offset:offset + 100]
        ids = [safe_memory_id(item["memoryId"]) for item in group]
        sources = domain._knowledge_sources_by_ids(selector, ids)
        metadata = domain._metadata_rows_by_ids(selector, ids)
        if not sources["complete"] or not metadata["complete"]:
            raise ValueError("incomplete canonical lookup during knowledge alignment")
        rows = {item["id"]: item for item in sources["rows"]}
        projections = {item["id"]: domain._metadata_json(item) for item in metadata["rows"]}
        for event in group:
            key = safe_memory_id(event["memoryId"])
            row, meta = rows.get(key), projections.get(key)
            text = str((row or {}).get("content") or "").strip()
            proof = knowledge_proof(domain, selector, row, meta)
            if (not proof or event.get("sourceProof", proof) != proof
                    or domain._knowledge_source_lifecycle(row) != "eligible"
                    or is_invalidated(meta) or is_confidential(text, meta.get("sensitivity"))
                    or row.get("sensitivity") == "confidential" or row.get("type") not in ("fact", "decision")
                    or not text or len(text) > 2000 or text != event.get("text")
                    or content_fingerprint(text, row["type"], selector.scope_key) != event.get("fingerprint")):
                inactive += 1
            elif key in pending:
                waiting += 1
            else:
                ready.append({**event, "sourceProof": proof})
    selected = ready[:max(0, _PENDING_CAP - len(pending))]
    return selected, {
        "promotions": len(events), "found": len(events) - len(missing), "missing": len(missing),
        "missingInactive": inactive, "alreadyPending": waiting, "pending": len(pending),
        "wouldRequeue": len(selected), "deferred": len(ready) - len(selected),
    }


def align_knowledge(domain: Plur1busDomain, *, since: str = DEFAULT_SINCE, show_ids: bool = False,
                    apply: bool = False, stopped: bool = False, snapshot: Path | None = None) -> dict:
    """Plan by default. Reopen missing private proposals only under a verified offline lease."""
    if not re.fullmatch(r"\d{4}-\d\d-\d\d", since):
        raise ValueError("expected YYYY-MM-DD")
    day = date.fromisoformat(since)
    root = domain.data_dir.absolute()
    agent = safe_agent_id(domain.agent_id)
    ledger = knowledge_path(root, "state", agent, "knowledge-promotions.jsonl")
    path = knowledge_path(root, "profiles", agent, "workspace", "KNOWLEDGE.md")
    knowledge_path(root, "state", agent, "destructive-operations.jsonl")
    selector = domain._scope_selector()
    if selector.scope_type != "agent-private" or domain.config.get("scopeType", "agent-private") != "agent-private":
        raise ValueError("private scope required")
    if apply and (not stopped or snapshot is None):
        raise ValueError("application requires a verified snapshot and stopped runtimes")
    with exclusive_generation_lease(root) if apply else nullcontext(), writer_lock(root):
        manifest = _snapshot_for(domain, snapshot, ledger) if apply else None
        with os.fdopen(open_existing(ledger), "rb") as stream:
            original = stream.read()
        # Strict parsing prevents treating a damaged confirmation log as an empty queue.
        events = parse_knowledge_ledger(original)
        latest = domain._latest_knowledge_events(events, selector)
        _, stored, revision = read_knowledge(path)
        body = drop_incomplete_tail(stored)
        selected, counts = _candidates(domain, selector, latest, day, body)
        settings = domain.experience.knowledge_settings()
        cap = resolve_knowledge_budget(settings, agent)["cap"]
        limit = domain._bounded_int(settings.get("maxPromotionsPerRun"), 3, 0, 3)
        lengths = [units("- " + item["text"]) for item in selected]
        chars = units(body)
        # Native Hermes confirms one card at a time. Days are only an estimate
        # of the per-day allowance, never a scheduled or automatic promotion.
        fits = all(plan_batch(chars, [size], cap=cap) == (1, False) for size in lengths)
        days = math.ceil(len(selected) / limit) if fits and limit else None
        report = {
            "agent": agent, "dryRun": not apply, **counts, "requeued": 0, "bodyChars": chars,
            "incompleteTail": stored != body, "cap": cap, "capacityChars": compaction_limits(cap)[0],
            "estimatedDays": days, "needsCompaction": not fits,
        }
        if show_ids:
            report["ids"] = [item["memoryId"] for item in selected]
        if not apply or not selected:
            return report

        backup = knowledge_path(root, "state", agent, "knowledge-align-" + uuid.uuid4().hex + ".jsonl")
        descriptor = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(original)
            handle.flush()
            os.fsync(handle.fileno())
        if read_knowledge(path)[2] != revision or ledger.read_bytes() != original:
            raise RuntimeError("alignment input changed")
        audit = {
            "op": "knowledge-align", "agentId": agent, "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings,
            "snapshotDigest": manifest["digest"], "backup": backup.name, "count": len(selected),
        }
        domain.audit_mutation({**audit, "result": "attempted"})
        for event in selected:
            reopened = {key: value for key, value in event.items()
                        if key not in ("confirmedAt", "managedDigest", "verifyFailures")}
            domain._append_jsonl(ledger, {
                **reopened, "status": "pending", "reason": "knowledge-align",
                "createdAt": datetime.now(timezone.utc).isoformat(),
            })
        domain.audit_mutation({**audit, "result": "committed"})
        report["requeued"] = len(selected)
        return report


def _domains(args):
    from .operator_cli import runtime_view

    root = (args.data_dir or args.hermes_home).expanduser().absolute()
    if not root.is_dir() or root.is_symlink():
        raise ValueError("existing local root required")
    profiles = args.agent
    if args.all:
        directory = knowledge_path(root, "state" if args.data_dir else "profiles")
        profiles = [] if args.data_dir else ["default"]
        if directory.is_dir():
            profiles.extend(sorted(p.name for p in directory.iterdir()
                                   if not p.is_symlink() and p.is_dir() and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", p.name)))
    seen = set()
    for profile in profiles:
        if args.hermes_home:
            runtime = runtime_view(root, profile)
            data_dir, agent, config = runtime.data_dir, runtime.agent_id, runtime.config
        else:
            data_dir, agent, config = root, safe_agent_id(profile), {}
        if (data_dir, agent) in seen:
            continue
        seen.add((data_dir, agent))
        if not knowledge_path(data_dir, "state", agent, "knowledge-promotions.jsonl").is_file():
            if args.all:
                continue
            raise ValueError("missing private promotion ledger")
        route, _ = resolve_namespace_routes(data_dir, agent, config)
        _reject_symlink_components(data_dir, route.path, message="unsafe knowledge route")
        if not route.path.is_dir():
            raise ValueError("private writer unavailable")
        yield Plur1busDomain(data_dir, agent, config, metadata_path=route.path)


def main(argv=None) -> int:
    """Print counts by default. IDs require a single explicitly selected agent."""
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--hermes-home", type=Path, help="resolve active profiles, namespaces and settings")
    source.add_argument("--data-dir", type=Path, help="explicit root with default native routing and limits")
    agents = parser.add_mutually_exclusive_group(required=True)
    agents.add_argument("--agent", action="append")
    agents.add_argument("--all", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--runtimes-stopped", action="store_true")
    parser.add_argument("--show-ids", action="store_true")
    parser.add_argument("--since", default=DEFAULT_SINCE)
    args = parser.parse_args(argv)
    if args.show_ids and (args.all or len(args.agent) != 1):
        parser.error("--show-ids requires exactly one explicit agent")
    if args.apply and not (args.snapshot and args.runtimes_stopped):
        parser.error("--apply requires --snapshot and --runtimes-stopped")
    try:
        reports = [align_knowledge(domain, since=args.since, apply=args.apply, show_ids=args.show_ids,
                                   stopped=args.runtimes_stopped, snapshot=args.snapshot)
                   for domain in _domains(args)]
    except Exception as error:
        parser.error(f"knowledge alignment unavailable ({type(error).__name__})")
    print(json.dumps(reports))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
