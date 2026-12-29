"""Staged, resumable re-embedding with no live-table or config mutation.

The functions here are deliberately separate from :mod:`reembed`: staging
creates a new target table and leaves the configured writer untouched.  An
operator must perform any later gateway-offline switch as a distinct audited
operation; this module therefore reports ``completion='staged'``, never
``active``.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import struct
from contextlib import contextmanager
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Callable, Mapping

from . import file_lock as fcntl
from .card_ownership import identity_key, validate_card
from .deletion_history import DeletionIndex
from .embedding_text import prepare_embedding_text
from .generation import _atomic_json, _read_json_existing, _reject_symlink_components
from .restore_guard import assert_restore_idle
from .tombstone import TombstoneRegistryReadError
from .writer_lock import writer_lock
from .runtime import EmbeddingBackend
from .validation import ValidationError, safe_agent_id

_PLAN_VERSION = 2
_CHECKPOINT = "reembed-staged-checkpoint.json"
_PLAN_ID_RE = re.compile(r"^[0-9a-f]{24}$")


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def _digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()).hexdigest()


def _embedding_fingerprint(config: Mapping[str, Any]) -> dict[str, Any]:
    embedding = config.get("embedding")
    if not isinstance(embedding, Mapping):
        raise ValidationError("configuration has no embedding section")
    try:
        dimensions = int(embedding.get("dimensions", 0))
    except (TypeError, ValueError) as error:
        raise ValidationError("embedding.dimensions must be positive") from error
    if dimensions <= 0:
        raise ValidationError("embedding.dimensions must be positive")
    if embedding.get("fallback") is not None or embedding.get("fallbackProvider") is not None:
        # A fallback can silently mix two vector spaces in one target.  Staging
        # has to stop on primary failure so the operator can make one explicit
        # target-vector-space decision.
        raise ValidationError("staged re-embedding does not permit embedding fallbacks")
    public = {
        "provider": str(embedding.get("provider") or "local-transformers"),
        "model": str(embedding.get("model") or ""),
        "dimensions": dimensions,
    }
    if not public["model"]:
        raise ValidationError("embedding.model is required")
    return {**public, "fingerprint": _digest(_semantic_embedding_config(embedding))}


def _semantic_embedding_config(value: Mapping[str, Any]) -> dict[str, Any]:
    """Hash all vector-space inputs; credentials/headers never leave as plaintext."""
    secret_markers = ("key", "token", "secret", "password", "authorization", "credential")

    def clean(item: Any, key: str = "") -> Any:
        lowered = key.casefold()
        if lowered == "headers" or any(marker in lowered for marker in secret_markers):
            return {"valueHash": _digest(item)}
        if isinstance(item, Mapping):
            return {str(name): clean(child, str(name)) for name, child in sorted(item.items(), key=lambda pair: str(pair[0]))}
        if isinstance(item, (list, tuple)):
            return [clean(child, key) for child in item]
        if isinstance(item, (str, int, float, bool)) or item is None:
            return item
        return str(item)

    return clean(value)


def _connect(path: Path, connect: Callable[[str], Any] | None) -> Any:
    if connect is None:
        try:
            import lancedb
        except ImportError as error:  # pragma: no cover - environment-dependent
            raise RuntimeError("re-embedding requires the lancedb Python dependency") from error
        connect = lancedb.connect
    return connect(str(path))


def _exact_source_route(data_dir: Path, agent_id: str, config: Mapping[str, Any]) -> Path:
    """Return only the canonical private writer route, never a caller path."""
    raw_data_dir = Path(data_dir).expanduser().absolute()
    if raw_data_dir.is_symlink():
        raise ValidationError("canonical private source route is unavailable")
    data_dir = raw_data_dir.resolve()
    # First-generation staging is deliberately bound to the canonical private
    # writer.  It must not consult normal generation-aware routing: during a
    # pointer_swapped crash that routing correctly fails closed until recovery.
    # Legacy namespace staging retains its existing resolver behaviour.
    from .generation import generation_namespace
    namespace = generation_namespace(config)
    if namespace is None:
        expected = data_dir / "lancedb" / agent_id
    else:
        expected = data_dir / "lancedb-namespaces" / namespace / agent_id
    if not expected.is_absolute() or not expected.is_dir():
        raise ValidationError("canonical private source route is unavailable")
    current = expected
    while current != data_dir:
        if current.is_symlink() or current.parent == current:
            raise ValidationError("canonical private source route is invalid")
        current = current.parent
    resolved = expected.resolve()
    if resolved != expected or resolved.parent != expected.parent or resolved.name != agent_id:
        raise ValidationError("canonical private source route is invalid")
    return resolved


def _table_version(table: Any, rows: list[dict[str, Any]]) -> str:
    value = getattr(table, "version", None)
    try:
        value = value() if callable(value) else value
    except Exception:
        value = None
    # Some LanceDB versions do not expose a table version.  The deterministic
    # source manifest is still a pinned version and detects every row change.
    return str(value) if value is not None else f"manifest:{_digest(rows)}"


def _metadata_snapshot(database: Any) -> Any:
    """Read the optional private table without treating read errors as absence."""
    if hasattr(database, "__contains__"):
        if "metadata" not in database:
            return None
        table = database.open_table("metadata")
    else:
        # Mapping-backed adapters signal an absent table with KeyError.
        try:
            table = database.open_table("metadata")
        except KeyError:
            return None
    return table.to_arrow()


def _snapshot_with_metadata(source: Path, connect: Callable[[str], Any] | None) -> tuple[list[dict[str, Any]], str, str, Any]:
    database = _connect(source, connect)
    table = database.open_table("memories")
    rows = [dict(row) for row in table.to_arrow().to_pylist()]
    metadata = _metadata_snapshot(database)
    fingerprint = _digest(rows)
    if metadata is not None:
        # Preserve existing pins for stores without a separate metadata table.
        fingerprint = _digest({
            "memories": fingerprint,
            "metadataSchema": hashlib.sha256(metadata.schema.serialize().to_pybytes()).hexdigest(),
            "metadata": metadata.to_pylist(),
        })
    return rows, _table_version(table, rows), fingerprint, metadata


def _source_snapshot(source: Path, connect: Callable[[str], Any] | None) -> tuple[list[dict[str, Any]], str, str]:
    rows, version, fingerprint, _ = _snapshot_with_metadata(source, connect)
    return rows, version, fingerprint


def _check_metadata(database: Any, expected: Any, *, initialize: bool = False) -> None:
    """Copy the pinned Arrow table once and reject missing, extra or altered data."""
    actual = _metadata_snapshot(database)
    if initialize and expected is not None and actual is None:
        database.create_table("metadata", data=expected)
        actual = _metadata_snapshot(database)
    if (actual is None) != (expected is None) or (
        expected is not None and not expected.equals(actual, check_metadata=True)
    ):
        raise ValidationError("staged target metadata differs from pinned source")


def _schema_preserving_data(cards: list[dict[str, Any]], table: Any, dimensions: int) -> Any:
    """Keep non-vector Arrow fields (notably empty ACL structs) intact."""
    schema_getter = getattr(table, "schema", None)
    schema = schema_getter() if callable(schema_getter) else schema_getter
    if schema is None or not hasattr(schema, "get_field_index"):
        return cards
    try:
        import pyarrow as pa
        index = schema.get_field_index("vector")
        if index < 0:
            raise ValidationError("source table has no vector field")
        old = schema.field(index)
        target_schema = schema.set(index, pa.field("vector", pa.list_(pa.float32(), dimensions), nullable=old.nullable))
        return pa.Table.from_pylist(cards, schema=target_schema)
    except ValidationError:
        raise
    except Exception as error:
        raise ValidationError("unable to preserve staged target schema") from error


def _target_dir(source: Path, agent_id: str, plan_id: str) -> Path:
    if not _PLAN_ID_RE.fullmatch(plan_id):
        raise ValidationError("staged re-embedding plan id is invalid")
    return source.parent / f".{agent_id}.reembed-staged-{plan_id}"


@contextmanager
def _stage_lock(source: Path, agent_id: str, plan_id: str):
    """Serialize applies for one deterministic target without following links."""
    lock = source.parent / f".{agent_id}.reembed-staged-{plan_id}.lock"
    if lock.is_symlink():
        raise ValidationError("staged re-embedding lock is unsafe")
    fd = fcntl.open_lock(lock)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _checkpoint_path(target: Path) -> Path:
    return target / _CHECKPOINT


class ReembedProviderPause(RuntimeError):
    """Safe resume information for the current explicit stage, without raw provider details."""

    def __init__(self, kind: str, cursor: int, cards: int, retry_after_ms: int):
        self.kind, self.cursor, self.cards = kind, cursor, cards
        self.retry_after_ms = retry_after_ms
        super().__init__(f"re-embedding paused ({kind}) after {cursor}/{cards} cards")


def _retry_after_ms(headers):
    if not hasattr(headers, "items"):
        return 0
    values = {k.lower(): str(v).strip() for k, v in headers.items() if isinstance(k, str)}
    try:
        if "retry-after-ms" in values:
            wait = float(values["retry-after-ms"])
        else:
            value = values.get("retry-after", "")
            if not value:
                return 0
            try:
                wait = float(value) * 1000
            except ValueError:
                wait = (parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds() * 1000
        return max(0, int(wait))
    except (ValueError, OverflowError, TypeError):
        return 0


def _provider_pause(error):
    # The native HTTP clients intentionally sanitize remote errors. Inspect
    # their exception chain for status and delay only, never serialize the body.
    for _ in range(4):
        if error is None or isinstance(error, ValidationError):
            return None
        response = getattr(error, "response", None)
        code = getattr(error, "code", None)
        status = getattr(error, "status_code", None) or getattr(response, "status_code", None) or code
        retry = _retry_after_ms(getattr(error, "headers", None) or getattr(response, "headers", None))
        if code in ("insufficient_quota", "billing_hard_limit_reached", "quota_exceeded") or status == 402:
            return {"kind": "quota", "retryAfterMs": 0}
        if status == 429:
            return {"kind": "rate_limit", "retryAfterMs": retry}
        if status in (408, 500, 502, 503, 504) or isinstance(error, (TimeoutError, ConnectionError)):
            return {"kind": "outage", "retryAfterMs": retry}
        if isinstance(status, int) and 400 <= status < 500:
            return None
        error = error.__cause__ or error.__context__
    return None


def _write_checkpoint(path: Path, value: Mapping[str, Any]) -> None:
    """Commit via private, fsynced replacement. A torn checkpoint never advances the cursor."""
    _atomic_json(path, {**value, "digest": _digest(value)})


def _read_checkpoint(path: Path, plan: Mapping[str, Any]) -> dict[str, Any]:
    value = _read_json_existing(path, label="staged checkpoint")
    if not value or value.pop("digest", None) != _digest(value) or value.get("plan") != dict(plan):
        raise ValidationError("staged checkpoint is damaged or belongs to another plan")
    cursor, completed = value.get("cursor"), value.get("completed")
    initialized = value.get("tableInitialized")
    if (type(cursor) is not int or not 0 <= cursor <= plan["sourceCards"]
            or type(value.get("written")) is not int or value["written"] != cursor
            or type(completed) is not bool or type(initialized) is not bool
            or initialized != bool(cursor or completed)
            or completed != (cursor == plan["sourceCards"] and initialized)
            or not re.fullmatch("[a-f0-9]{64}", str(value.get("vectorDigest") or ""))):
        raise ValidationError("staged checkpoint cursor is invalid")
    pending = value.get("pending")
    if pending is not None and (completed or not isinstance(pending, dict)
            or type(pending.get("end")) is not int
            or not cursor <= pending["end"] <= min(cursor + 1000, plan["sourceCards"])
            or pending["end"] == cursor and cursor != plan["sourceCards"]
            or not re.fullmatch("[a-f0-9]{64}", str(pending.get("vectorDigest") or ""))):
        raise ValidationError("invalid pending staged write")
    pause = value.get("pause")
    if pause is not None and (not isinstance(pause, dict) or pause.get("kind") not in ("outage", "quota", "rate_limit")
            or type(pause.get("retryAfterMs")) is not int or pause["retryAfterMs"] < 0):
        raise ValidationError("invalid staged provider pause")
    return value


def _validate_sources(data_dir, agent_id, rows, metadata):
    try:
        history = DeletionIndex.read(data_dir, agent_id)
    except TombstoneRegistryReadError as error:
        raise ValidationError("unavailable deletion registry") from error

    def indexed(records):
        by_id = {}
        for row in records:
            key = row.get("id")
            if not isinstance(key, str) or not key.strip() or key != key.strip():
                raise ValidationError("missing source identity")
            key = identity_key(key)
            if key in by_id:
                raise ValidationError("reembedding_duplicate_ids")
            by_id[key] = row
        return by_id

    cards = indexed(rows)
    details = indexed(metadata.to_pylist()) if metadata is not None else {}
    if details.keys() - cards.keys():
        raise ValidationError("unbound source metadata")
    for key, row in cards.items():
        validate_card(agent_id, row, details.get(key))
        if row.get("status") != "deleted" and history.blocks(row):
            raise ValidationError("source still contains a recorded deletion")


def _safe_tables(directory):
    for table in ("memories.lance", "metadata.lance"):
        _reject_symlink_components(directory, directory / table, message="unsafe staged table path")


def _staging_source(plan, data_dir, agent_id, config):
    from .generation import generation_namespace, read_generation

    assert_restore_idle(data_dir)
    active = read_generation(data_dir, agent_id, generation_namespace(config))
    expected = active["targetRoute"] if active else str(_exact_source_route(data_dir, agent_id, config))
    if expected != plan.get("sourceRoute"):
        raise ValidationError("staged re-embedding active source changed")


def plan_staged_reembed(
    data_dir: Path, agent_id: str, config: Mapping[str, Any], *, connect: Callable[[str], Any] | None = None,
    allow_empty_schema: bool = False,
) -> dict[str, Any]:
    """Plan an immutable re-embedding or an explicit schema-only conversion."""
    agent_id = safe_agent_id(agent_id)
    assert_restore_idle(data_dir)
    source = _exact_source_route(Path(data_dir).expanduser().absolute(), agent_id, config)
    from .generation import read_generation, generation_namespace
    active = read_generation(data_dir, agent_id, generation_namespace(config))
    if active is not None:
        source = Path(active["targetRoute"])
    _safe_tables(source)
    rows, source_version, source_fingerprint, metadata = _snapshot_with_metadata(source, connect)
    _validate_sources(data_dir, agent_id, rows, metadata)
    if not rows and not allow_empty_schema:
        raise ValidationError("source table is empty; no re-embedding is required")
    return _make_plan(source, agent_id, rows, source_version, source_fingerprint, config)


def _plan_id(version, source, agent_id, source_version, source_pin, target_pin, cards):
    """Retain the exact v1 identity for active stores while separating new stage receipts."""
    material = {"source": source, "sourceVersion": source_version,
                "sourceFingerprint": source_pin, "target": target_pin}
    if version == 2:
        material.update(planVersion=version, agentId=agent_id, sourceCards=cards)
    return _digest(material)[:24]


def _make_plan(source: Path, agent_id: str, rows: list[dict[str, Any]], source_version: str, source_fingerprint: str, config: Mapping[str, Any]) -> dict[str, Any]:
    """Build the sole accepted plan shape from verified current inputs."""
    target = _embedding_fingerprint(config)
    plan_id = _plan_id(_PLAN_VERSION, str(source), agent_id, source_version, source_fingerprint,
                       target["fingerprint"], len(rows))
    return {
        "planVersion": _PLAN_VERSION,
        "planId": plan_id,
        "agentId": agent_id,
        "sourceRoute": str(source),
        "sourceVersion": source_version,
        "sourceFingerprint": source_fingerprint,
        "sourceCards": len(rows),
        "targetEmbedding": target,
        "targetRoute": str(_target_dir(source, agent_id, plan_id)),
        "completion": "planned",
        "active": False,
    }


def _validate_plan(plan: Mapping[str, Any], data_dir: Path, agent_id: str, config: Mapping[str, Any], connect: Callable[[str], Any] | None) -> tuple[Path, list[dict[str, Any]]]:
    source, rows, _ = _validated_snapshot(plan, data_dir, agent_id, config, connect)
    return source, rows


def _validated_snapshot(plan: Mapping[str, Any], data_dir: Path, agent_id: str, config: Mapping[str, Any], connect: Callable[[str], Any] | None) -> tuple[Path, list[dict[str, Any]], Any]:
    assert_restore_idle(data_dir)
    if not isinstance(plan, Mapping) or plan.get("planVersion") != _PLAN_VERSION or str(plan.get("agentId") or "") != agent_id:
        raise ValidationError("staged re-embedding plan does not match this agent")
    source = _exact_source_route(data_dir, agent_id, config)
    from .generation import _source_route, _read_pointer_raw, generation_namespace
    namespace = generation_namespace(config)
    source = _source_route(data_dir, agent_id, str(plan.get("sourceRoute") or ""), namespace=namespace)
    active = _read_pointer_raw(data_dir, agent_id, require_verified=False, namespace=namespace)
    if active is not None and active["targetRoute"] not in {str(source), str(plan.get("targetRoute"))}:
        raise ValidationError("staged re-embedding active source changed")
    if active is None and source.name != agent_id:
        raise ValidationError("staged re-embedding active source changed")
    if str(source) != str(plan.get("sourceRoute") or ""):
        raise ValidationError("staged re-embedding source route changed")
    _safe_tables(source)
    rows, version, fingerprint, metadata = _snapshot_with_metadata(source, connect)
    if version != str(plan.get("sourceVersion") or "") or fingerprint != str(plan.get("sourceFingerprint") or ""):
        raise ValidationError("source table changed; create a new staged plan")
    _validate_sources(data_dir, agent_id, rows, metadata)
    expected = _make_plan(source, agent_id, rows, version, fingerprint, config)
    if dict(plan) != expected:
        raise ValidationError("staged re-embedding plan does not match verified source and target")
    return source, rows, metadata


def _finite_vector(vector: Any, dimensions: int) -> list[float]:
    if hasattr(vector, "tolist"):
        vector = vector.tolist()
    if not isinstance(vector, (list, tuple)) or len(vector) != dimensions:
        raise ValidationError("staged embedding dimensions mismatch")
    if any(type(value) not in (int, float) for value in vector):
        raise ValidationError("staged embedding contains a non-number")
    values = [float(value) for value in vector]
    if any(not math.isfinite(value) or abs(value) > 3.4028234663852886e38 for value in values):
        raise ValidationError("staged embedding contains non-finite values")
    return values


def _vector_digest(previous, cards, dimensions):
    """Hash exact float32 values in source order, independent of provider precision."""
    current = bytes.fromhex(previous)
    for row in cards:
        vector = _finite_vector(row.get("vector"), dimensions)
        current = hashlib.sha256(current + struct.pack(f"<{dimensions}f", *vector)).digest()
    return current.hex()


def _initial(plan):
    return {"plan": dict(plan), "cursor": 0, "written": 0, "completed": False,
            "tableInitialized": False, "vectorDigest": _digest(plan), "pending": None, "pause": None}


def _verified_cursor(target, plan, rows, metadata, connect):
    """Inspect a complete prefix or settle one prepared batch after a lost acknowledgement."""
    if target.is_symlink():
        raise ValidationError("staged re-embedding target is unsafe")
    if not target.exists():
        return _initial(plan), False
    if not target.is_dir() or target.resolve() != target:
        raise ValidationError("staged re-embedding target is unsafe")
    if not any(target.iterdir()):
        return _initial(plan), False
    _safe_tables(target)
    checkpoint = _read_checkpoint(_checkpoint_path(target), plan)
    database = _connect(target, connect)
    initialized = checkpoint["tableInitialized"]
    if initialized or _metadata_snapshot(database) is not None:
        _check_metadata(database, metadata)
    if hasattr(database, "__contains__") and "memories" not in database:
        table = None
    else:
        try:
            table = database.open_table("memories")
        except KeyError:
            table = None
    if table is None:
        if initialized:
            raise ValidationError("staged target table is unavailable")
        return checkpoint, False
    _check_metadata(database, metadata)
    arrow = table.to_arrow()
    dimensions = plan["targetEmbedding"]["dimensions"]
    if hasattr(arrow, "schema") and getattr(arrow.schema.field("vector").type, "list_size", None) != dimensions:
        raise ValidationError("staged table has the wrong vector schema")
    target_rows = arrow.to_pylist()
    pending = checkpoint["pending"]
    settled = pending and len(target_rows) == pending["end"]
    if (not settled and (not initialized or len(target_rows) != checkpoint["cursor"])):
        raise ValidationError("staged target/checkpoint mismatch")
    # Each source ID is unique, so a different scan order is harmless.
    index = {row["id"]: row for row in target_rows}
    prefix = rows[:len(target_rows)]
    ordered = []
    for expected in prefix:
        row = index.get(expected["id"])
        if row is None or {**row, "vector": expected.get("vector")} != expected:
            raise ValidationError("staged target changed non-vector memory identity")
        ordered.append(row)
    cursor = checkpoint["cursor"]
    digest = _vector_digest(_digest(plan), ordered[:cursor], dimensions)
    if digest != checkpoint["vectorDigest"]:
        raise ValidationError("staged target vector receipt mismatch")
    if settled:
        digest = _vector_digest(digest, ordered[cursor:], dimensions)
        if digest != pending["vectorDigest"]:
            raise ValidationError("pending staged vector receipt mismatch")
        cursor = pending["end"]
        checkpoint.update(cursor=cursor, written=cursor, completed=cursor == len(rows),
                          tableInitialized=True, vectorDigest=digest, pending=None)
        return checkpoint, True
    return checkpoint, False


def staged_reembed_progress(plan, data_dir, agent_id, config, *, connect=None):
    """Return verified progress without publishing a checkpoint or opening a provider."""
    agent_id = safe_agent_id(agent_id)
    data_dir = Path(data_dir).expanduser().absolute()
    source, rows, metadata = _validated_snapshot(plan, data_dir, agent_id, config, connect)
    _staging_source(plan, data_dir, agent_id, config)
    target = _target_dir(source, agent_id, plan["planId"])
    checkpoint, _ = _verified_cursor(target, plan, rows, metadata, connect)
    pause = checkpoint["pause"] or {}
    return {"cursor": checkpoint["cursor"], "cards": len(rows),
            "completion": "staged" if checkpoint["completed"] else (
                "in_progress" if _checkpoint_path(target).exists() else "planned"),
            "pauseKind": pause.get("kind", ""), "retryAfterMs": pause.get("retryAfterMs", 0)}


def _apply_staged_reembed_unlocked(
    plan: Mapping[str, Any], data_dir: Path, agent_id: str, config: Mapping[str, Any], *, batch_size: int = 100,
    connect: Callable[[str], Any] | None = None, backend_factory: Callable[[dict[str, Any], Path], Any] | None = None,
) -> dict[str, Any]:
    """Persist a checked provider prefix before surfacing a retryable interruption."""
    if type(batch_size) is not int or not 1 <= batch_size <= 1000:
        raise ValidationError("batch_size must be between 1 and 1000")
    data_dir = Path(data_dir).expanduser().absolute()
    source, rows, metadata = _validated_snapshot(plan, data_dir, agent_id, config, connect)
    _staging_source(plan, data_dir, agent_id, config)
    target = _target_dir(source, agent_id, plan["planId"])
    path = _checkpoint_path(target)
    checkpoint, recovered = _verified_cursor(target, plan, rows, metadata, connect)
    if not path.exists() or recovered:
        target.mkdir(mode=0o700, exist_ok=True)
        _write_checkpoint(path, checkpoint)
    cursor = checkpoint["cursor"]
    if checkpoint["completed"]:
        return {"completion": "staged", "active": False, "targetRoute": str(target),
                "cursor": cursor, "cards": len(rows), "batchWritten": 0}
    dimensions = plan["targetEmbedding"]["dimensions"]
    cards, pause, backend = [], None, None
    try:
        for row in rows[cursor:cursor + batch_size] or [None]:
            if row is not None and row.get("status") == "deleted":
                # Keep the row's lifecycle and width without sending forgotten
                # plaintext to the newly selected provider.
                cards.append({**row, "vector": [0.0] * dimensions})
                continue
            if backend is None:
                if backend_factory is None:
                    backend = EmbeddingBackend(dict(config["embedding"]), data_dir.parent,
                                               credential_home=config.get("hermesHome"))
                else:
                    backend = backend_factory(dict(config["embedding"]), data_dir.parent)
            if row is None:
                _finite_vector(backend.embed("PLUR1BUS configuration probe"), dimensions)
                continue
            content = str(row.get("content") or "").strip()
            if not content:
                raise ValidationError("memory has no content to re-embed")
            embedding_text, _ = prepare_embedding_text(content, row.get("embeddingTextMode"))
            cards.append({**row, "vector": _finite_vector(backend.embed(embedding_text), dimensions)})
    except Exception as error:
        pause = _provider_pause(error)
        if pause is None:
            raise
    finally:
        close = getattr(backend, "close", None)
        if callable(close):
            close()
    _validate_plan(plan, data_dir, agent_id, config, connect)
    _staging_source(plan, data_dir, agent_id, config)
    verified, _ = _verified_cursor(target, plan, rows, metadata, connect)
    if verified != checkpoint:
        raise ValidationError("staged checkpoint changed during inference")
    checkpoint["pause"] = pause
    if cards or not pause:
        database = _connect(target, connect)
        first = not checkpoint["tableInitialized"]
        _check_metadata(database, metadata, initialize=first)
        table = (_connect(source, connect) if first else database).open_table("memories")
        data = _schema_preserving_data(cards, table, dimensions)
        checkpoint["pending"] = {"end": cursor + len(cards),
                                 "vectorDigest": _vector_digest(checkpoint["vectorDigest"], cards, dimensions)}
        _write_checkpoint(path, checkpoint)
        if first:
            database.create_table("memories", data=data)
        else:
            table.add(data)
        checkpoint, recovered = _verified_cursor(target, plan, rows, metadata, connect)
        if not recovered:
            raise ValidationError("staged batch did not settle")
    _write_checkpoint(path, checkpoint)
    if pause:
        raise ReembedProviderPause(pause["kind"], checkpoint["cursor"], len(rows), pause["retryAfterMs"])
    return {"completion": "staged" if checkpoint["completed"] else "in_progress", "active": False,
            "targetRoute": str(target), "cursor": checkpoint["cursor"], "cards": len(rows),
            "batchWritten": len(cards)}


def apply_staged_reembed(
    plan: Mapping[str, Any], data_dir: Path, agent_id: str, config: Mapping[str, Any], *, batch_size: int = 100,
    connect: Callable[[str], Any] | None = None, backend_factory: Callable[[dict[str, Any], Path], Any] | None = None,
) -> dict[str, Any]:
    """Serialize one safe staged apply for the verified, deterministic plan."""
    safe_agent = safe_agent_id(agent_id)
    plan_id = str(plan.get("planId") or "") if isinstance(plan, Mapping) else ""
    if not _PLAN_ID_RE.fullmatch(plan_id):
        raise ValidationError("staged re-embedding plan id is invalid")
    source = _exact_source_route(Path(data_dir).expanduser().absolute(), safe_agent, config)
    with writer_lock(data_dir), _stage_lock(source, safe_agent, plan_id):
        return _apply_staged_reembed_unlocked(
            plan, data_dir, safe_agent, config, batch_size=batch_size,
            connect=connect, backend_factory=backend_factory,
        )


def validate_staged_reembed(
    plan: Mapping[str, Any], data_dir: Path, agent_id: str, config: Mapping[str, Any], *,
    connect: Callable[[str], Any] | None = None,
) -> dict[str, Any]:
    """Validate a completed target table without switching it into production."""
    if not isinstance(plan, Mapping):
        raise ValidationError("staged re-embedding plan is invalid")
    agent_id = safe_agent_id(agent_id)
    if str(plan.get("agentId") or "") != agent_id:
        raise ValidationError("staged re-embedding plan does not match this agent")
    # Never call a target valid while its source pin cannot be verified live.
    source, rows, metadata = _validated_snapshot(plan, Path(data_dir).expanduser().absolute(), agent_id, config, connect)
    target = _target_dir(source, agent_id, plan["planId"])
    checkpoint, recovered = _verified_cursor(target, plan, rows, metadata, connect)
    if recovered or not checkpoint["completed"]:
        raise ValidationError("staged re-embedding is incomplete, resume before activation")
    return {"completion": "staged", "active": False, "validated": True,
            "targetRoute": str(target), "cards": len(rows)}
