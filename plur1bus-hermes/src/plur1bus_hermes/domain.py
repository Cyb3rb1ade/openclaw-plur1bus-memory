"""PLUR1BUS domain features shared by the Hermes provider and controls."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import threading
import time
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from functools import cached_property
from pathlib import Path
from typing import Any, Callable

from .cognition import (
    analyze_text,
    analyze_text_tiered,
    contradiction_score,
    extract_open_threads,
)
from .cognitive_prompt import fresh_dream_echo, prompt_feature_enabled, style_directive
from .code_index import query_code_index, rebuild_code_index
from .feature_profiles import parity_feature_enabled
from .experience import ExperienceGate
from .decision import DecisionClient, reminder_detection_enabled
from . import reminder_store
from .reminder_decision import capture_reference, proposal_values, reminder_capture
from .reminder_parser import HORIZON_MS, parse_reminder_request
from .critical import CRITICAL_TYPES, NON_CRITICAL_TYPE, classify_critical, find_covered_chunk_ids, is_confirmed, is_dream_card
from .critical import (
    can_use_for_automation, covered_chunks, critical_decision_clause, critical_recall_clause,
    is_pending_critical_review, is_withheld_from_recall, push_count, push_options, reviewable_memory,
)
from .critical_delivery import critical_id, critical_snapshot_clause, delivery_fields, read_critical_journal
from .critical_review import (
    assign_short_refs,
    decode_critical_cursor,
    encode_critical_cursor,
    resolve_short_ref,
)
from . import dream_records
from .dreaming import build_rem_dream
from .dream_calendar import local_time
from .emotion_evidence import local_emotion, neutral
from .dream_diary import append_dream_diary_entry
from .dynamics import index_feedback_events, transform_metadata
from .encoding import AGENT_BAND_MIN
from .sensitivity import classify_sensitivity, is_confidential
from .semantic_lens import AgentLens
from .memory_kind import memory_card, memory_clause, wiki_entry
from .writer_lock import serialized_memory_write, writer_lock
from .neo_retention import JOURNALS, NeoRetention
from .epistemic import is_recallable_epistemic
from .evidence_scope import Disputes, consistent_owner, exact_owner
from .generation import _reject_symlink_components, effective_generation_config
from .graph_edges import EdgeJournalIndex, edge_key, entity_strength, graph_topics
from .knowledge import (
    content_fingerprint, is_eligible, is_invalidated, knowledge_path, managed_digest,
    prepare_knowledge_edit, read_knowledge_ledger, write_confirmed_knowledge,
)
from .neo_evidence import (
    evidence_score, knowledge_duplicate_key, knowledge_proof, latest_neo_evidence, matching_claims,
    thread_evidence, visible_overlay_row, visible_thread,
)
from .knowledge_budget import resolve_knowledge_budget, resolve_knowledge_fallbacks
from .obsidian_maintenance import generate_obsidian_control_room
from .obsidian_sources import vault_options, writes_enabled as obsidian_writes_enabled
from .persona_voice import evolve as evolve_persona_voice_file
from .persona_voice import load_directive as load_persona_directive
from .persona_voice import request_seed as request_persona_seed
from .persona_voice import write_seed as write_persona_seed
from .mood import MoodEngine
from .namespaces import (
    ScopeBinding,
    binding_from_scope,
    canonical_scope_binding,
    legacy_agent_private_scope_key,
    resolve_namespace_routes,
    scope_where_clause,
)
from .proactive import ProactiveEngine
from .speakers import SpeakerMappingStore
from .shared_pools import SharedPoolStore, SharedPrincipal
from .validation import safe_agent_id, safe_memory_id
from .valid_time import is_entry_live, normalize_timestamp
from .turn_identity import (
    canonical_capture_id,
    canonical_captured_at,
    episode_record_id,
    mint_capture_identity,
    turn_record_id,
)
from .capture_journal import (
    MAX_JOURNAL_LINE_BYTES,
    RECEIPT_VERSION,
    append_record,
    probe_record,
    receipt_path,
    record_fingerprint,
    read_receipt,
    receipt_integer,
    text_hash,
    write_receipt,
)


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def _now_ms() -> int:
    return int(datetime.now(timezone.utc).timestamp() * 1000)


def _normalized_text(value: str) -> str:
    return " ".join(str(value).lower().split())


@dataclass(frozen=True)
class _ScopeSelector:
    """One exact consumer scope, including the legacy private read path."""

    agent_id: str
    scope_key: str
    scope_type: str
    binding: ScopeBinding | None = None
    # Scheduled jobs only: maps a row to the owner's chat it is stamped for, or to None.
    own: Callable[[Mapping[str, Any]], ScopeBinding | None] | None = None

    @property
    def acl_bindings(self) -> dict[str, str]:
        return self._owner_claims.copy()

    @cached_property
    def _owner_claims(self) -> dict[str, str]:
        if self.binding is not None:
            return self.binding.as_dict()
        return {
            "agentId": self.agent_id,
            "scopeKey": self.scope_key,
            "scopeType": self.scope_type,
        }

    @property
    def include_legacy_private(self) -> bool:
        return self.scope_type == "agent-private"

    def where(self, suffix: str = "") -> str:
        if self.binding is not None:
            clause = scope_where_clause(self.binding)
        else:
            clause = (
                f"agentId = '{self.agent_id}' AND "
                f"scopeKey = '{self.scope_key.replace(chr(39), chr(39) * 2)}'"
            )
        return clause + suffix


def _row_scope_key(row: Mapping[str, Any]) -> str:
    direct = str(row.get("scopeKey") or "").strip()
    if direct:
        return direct
    acl = row.get("aclBindings")
    if isinstance(acl, Mapping):
        return str(acl.get("scopeKey") or acl.get("key") or "").strip()
    return ""


def _own_chat(row: Mapping[str, Any], selector: _ScopeSelector) -> _ScopeSelector | None:
    """The exact selector of the one chat a row belongs to, for a run across several own chats."""
    if consistent_owner(row, selector._owner_claims):
        return replace(selector, own=None)
    binding = selector.own(row) if selector.own is not None else None
    return replace(selector, binding=binding, own=None) if binding is not None else None


def _row_matches_scope(row: Mapping[str, Any], selector: _ScopeSelector) -> bool:
    if not consistent_owner(row, selector._owner_claims):
        # The rule stays exact. An own row is only measured against its own chat.
        chat = _own_chat(row, selector)
        return chat is not None and _row_matches_scope(row, chat)
    row_scope_key = _row_scope_key(row)
    if not row_scope_key:
        return selector.include_legacy_private
    if row_scope_key == selector.scope_key:
        return True
    return selector.include_legacy_private and row_scope_key == legacy_agent_private_scope_key()


def _scope_key_matches_selector(scope_key: Any, selector: _ScopeSelector) -> bool:
    """Accept the canonical key and the pre-Hermes private key for compatibility reads."""
    normalized = str(scope_key or "").strip()
    return normalized == selector.scope_key or (
        selector.include_legacy_private and normalized == legacy_agent_private_scope_key()
    )


class Plur1busDomain:
    """Implement graph, vault, dynamics, dreaming, reminder, and feedback features."""

    def __init__(
        self,
        data_dir: Path,
        agent_id: str,
        config: dict[str, Any] | None = None,
        metadata_path: Path | None = None,
        *,
        embedding_fingerprint: str | None = None,
    ) -> None:
        self.data_dir = data_dir
        self.config = dict(config or {})
        self._embedding_fingerprint = embedding_fingerprint
        self.agent_id = safe_agent_id(agent_id)
        # Metadata follows the runtime's resolved writer namespace.  Keep the
        # historical default when Domain is constructed directly by callers.
        self._metadata_path = Path(metadata_path) if metadata_path is not None else (
            data_dir / "lancedb" / self.agent_id
        )
        # Knowledge is prompt-adjacent, so bind this Domain instance to the
        # verified writer generation that existed when it was captured.  A
        # later pointer switch must require a fresh Domain/runtime instead of
        # silently certifying cards from a different generation.
        with writer_lock(self.data_dir):
            self._knowledge_writer_identity = self._current_knowledge_writer_identity()
        self.neo_dir = data_dir / "neo" / self.agent_id
        self._neo_retention = NeoRetention(data_dir)
        self._graph_index = EdgeJournalIndex(data_dir)
        self._agent_lens = AgentLens(self)
        self._conflict_snapshot = None
        self._disputes = Disputes(self)
        self.workspace_dir = data_dir / "profiles" / self.agent_id / "workspace"
        self.state_dir = data_dir / "state" / self.agent_id
        self._speakers = SpeakerMappingStore(self.neo_dir / "speaker-mappings.json")
        self._proactive = ProactiveEngine(
            self.state_dir, self.neo_dir, self.workspace_dir, owner=binding_from_scope(self.agent_id).as_dict(),
            data_dir=self.data_dir,
        )
        emotion_config = self.config.get("emotion")
        preset = emotion_config.get("temperament") if isinstance(emotion_config, Mapping) else None
        self._mood = MoodEngine(self.workspace_dir, preset=preset, agent_id=self.agent_id,
                                profile=str(self.config.get("_hermesProfile") or self.agent_id))
        self._llm_backend = None
        self.experience = ExperienceGate(self.config, self.agent_id)
        self.decision = DecisionClient(self.config, experience=self.experience)
        self._lock = threading.RLock()
        # Reactivation is deliberately per session.  A process-wide timestamp
        # leaks one conversation's cadence into another and cannot model a
        # first-turn or post-compaction transition safely.
        self._reactivation_sessions: dict[str, dict[str, int]] = {}

    def _feature_enabled(self, name: str) -> bool:
        """Treat absent feature settings as enabled while honoring explicit opt-outs."""
        value = self.config.get(name)
        if value is False:
            return False
        current = not (isinstance(value, Mapping) and value.get("enabled") is False)
        return self.experience.enabled(name, current, promote=False)

    @staticmethod
    def _bounded_int(value: Any, default: int, minimum: int, maximum: int) -> int:
        try:
            return max(minimum, min(maximum, int(value)))
        except (TypeError, ValueError, OverflowError):
            return default

    @staticmethod
    def _session_key(session_id: str | None) -> str:
        """Return an opaque, bounded key for local recall state only."""
        raw = str(session_id or "").strip()
        if not raw or len(raw) > 512:
            return ""
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def note_context_compression(self, session_id: str, *, scope_key: str) -> None:
        """Remember one host compression signal in bounded RAM, never on disk."""
        if not self.experience.enabled("conversationReactivationRecall", parity_feature_enabled(self.config, "conversationReactivationRecall"), promote=False):
            return
        key = self._session_key(session_id)
        if not key:
            return
        key = hashlib.sha256(f"{scope_key}:{key}".encode()).hexdigest()
        with self._lock:
            state = dict(self._reactivation_sessions.get(key, {}))
            state["pendingCompaction"] = time.monotonic_ns()
            self._save_reactivation_state(key, state)

    def _save_reactivation_state(self, key: str, state: dict[str, int]) -> None:
        """Bound session state; caller holds the domain lock."""
        self._reactivation_sessions.pop(key, None)
        self._reactivation_sessions[key] = state
        while len(self._reactivation_sessions) > 256:
            self._reactivation_sessions.pop(next(iter(self._reactivation_sessions)))

    def _scope_selector(
        self,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        record: Mapping[str, Any] | None = None,
    ) -> _ScopeSelector:
        """Resolve one explicit canonical consumer scope without defaults."""
        if isinstance(acl_bindings, _ScopeSelector):
            if acl_bindings.agent_id != self.agent_id:
                raise ValueError("selector agent does not match domain agent")
            return acl_bindings
        if record is not None and acl_bindings is None and scope_key is None:
            record_scope_key = _row_scope_key(record)
            if record_scope_key:
                if record_scope_key == binding_from_scope(self.agent_id).scope_key:
                    return self._scope_selector(acl_bindings=record.get("aclBindings") or binding_from_scope(self.agent_id),
                                                scope_key=record_scope_key)
                record_scope_type = str(
                    record.get("scopeType")
                    or record.get("scope_type")
                    or record.get("scope")
                    or "agent-private"
                ).strip()
                if record_scope_type != "agent-private":
                    return self._scope_selector(
                        acl_bindings={
                            "agentId": record.get("agentId") or self.agent_id,
                            "scopeType": record_scope_type,
                            "workspaceIdentity": record.get("workspaceIdentity")
                            or record.get("workspace"),
                            "platform": record.get("ownerPlatform")
                            or record.get("platform"),
                            "userId": record.get("ownerUser")
                            or record.get("userId"),
                            "chatId": record.get("chatScope")
                            or record.get("chatId"),
                            "account": record.get("account"),
                        },
                        scope_key=record_scope_key,
                    )
                return _ScopeSelector(
                    self.agent_id,
                    record_scope_key,
                    str(record.get("scopeType") or "agent-private"),
                )
            acl_bindings = record.get("aclBindings")

        binding: ScopeBinding | None = None
        direct_key = ""
        if acl_bindings is not None:
            if isinstance(acl_bindings, ScopeBinding):
                binding = acl_bindings
            elif isinstance(acl_bindings, Mapping):
                provided_agent = str(acl_bindings.get("agentId") or self.agent_id).strip()
                if provided_agent != self.agent_id:
                    raise ValueError("ACL binding agent does not match domain agent")
                direct_key = str(
                    acl_bindings.get("scopeKey") or acl_bindings.get("key") or ""
                ).strip()
                scope_type = str(
                    acl_bindings.get("scopeType")
                    or acl_bindings.get("scope_type")
                    or acl_bindings.get("scope")
                    or ""
                ).strip()
                if direct_key and scope_type not in {"agent-private", "workspace", "user", "chat"}:
                    if scope_key and scope_key != direct_key:
                        raise ValueError("scopeKey does not match ACL binding")
                    return _ScopeSelector(self.agent_id, direct_key, "opaque")
                binding = canonical_scope_binding(
                    self.agent_id,
                    scopeType=scope_type or None,
                    workspaceIdentity=acl_bindings.get("workspaceIdentity")
                    or acl_bindings.get("workspace")
                    or acl_bindings.get("workspaceId"),
                    platform=acl_bindings.get("platform"),
                    userId=acl_bindings.get("userId")
                    or acl_bindings.get("user")
                    or acl_bindings.get("ownerUserId"),
                    chatId=acl_bindings.get("chatId")
                    or acl_bindings.get("chat")
                    or acl_bindings.get("chatScope"),
                    account=acl_bindings.get("account")
                    or acl_bindings.get("accountId"),
                )
            else:
                binding = binding_from_scope(self.agent_id, acl_bindings)
            if binding.agent_id != self.agent_id:
                raise ValueError("ACL binding agent does not match domain agent")
            if direct_key and direct_key != binding.scope_key:
                raise ValueError("ACL binding scopeKey is not canonical")
            if scope_key and scope_key != binding.scope_key:
                raise ValueError("scopeKey does not match ACL binding")
            return _ScopeSelector(self.agent_id, binding.scope_key, binding.scope_type, binding)

        if scope_key is not None:
            normalized_key = str(scope_key).strip()
            if not normalized_key:
                raise ValueError("scopeKey is required")
            private = binding_from_scope(self.agent_id)
            if normalized_key == private.scope_key:
                return _ScopeSelector(self.agent_id, private.scope_key, private.scope_type, private)
            return _ScopeSelector(self.agent_id, normalized_key, "opaque")

        binding = binding_from_scope(self.agent_id)
        return _ScopeSelector(self.agent_id, binding.scope_key, binding.scope_type, binding)

    def own_cards_selector(self, own: Callable[[Mapping[str, Any]], ScopeBinding | None]) -> _ScopeSelector:
        """Select the private scope plus every card that ``own`` proves to be the owner's.

        Only for scheduled jobs that treat each card on its own. A job that combines
        cards or writes text for a chat needs the exact selector of that one chat.
        """
        return replace(self._scope_selector(), own=own)

    def _scope_for_rows(
        self,
        rows: list[dict[str, Any]],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
    ) -> _ScopeSelector | None:
        """Infer a single row scope only when every candidate agrees."""
        if acl_bindings is not None or scope_key is not None:
            return self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        keys = {_row_scope_key(row) for row in rows if _row_scope_key(row)}
        if len(keys) > 1:
            return None
        return self._scope_selector(scope_key=next(iter(keys))) if keys else self._scope_selector()

    @staticmethod
    def _filter_rows(rows: list[dict[str, Any]], selector: _ScopeSelector) -> list[dict[str, Any]]:
        return [row for row in rows if _row_matches_scope(row, selector)]

    @staticmethod
    def _scope_storage_key(selector: _ScopeSelector) -> str:
        """Return a filesystem-safe owner key, including for opaque test/legacy scopes."""
        if re.fullmatch(r"[0-9a-f]{64}", selector.scope_key):
            return selector.scope_key
        return hashlib.sha256(
            f"{selector.scope_type}:{selector.scope_key}".encode("utf-8")
        ).hexdigest()

    def _scope_state_dir(self, selector: _ScopeSelector) -> Path:
        if selector.scope_type == "agent-private":
            return self.state_dir
        return self.state_dir / "scopes" / self._scope_storage_key(selector)

    def _scope_neo_dir(self, selector: _ScopeSelector) -> Path:
        if selector.scope_type == "agent-private":
            return self.neo_dir
        return self.neo_dir / "scopes" / self._scope_storage_key(selector)

    def _scope_workspace_dir(self, selector: _ScopeSelector) -> Path:
        if selector.scope_type == "agent-private":
            return self.workspace_dir
        return self.workspace_dir / ".plur1bus-scopes" / self._scope_storage_key(selector)

    def _scoped_jsonl(
        self,
        root: Path,
        scoped_root: Path,
        name: str,
        selector: _ScopeSelector,
    ) -> list[dict[str, Any]]:
        """Read the owner partition plus filtered legacy rows for compatibility."""
        def owned(directory):
            path = directory / name
            try:
                _reject_symlink_components(self.data_dir, path, message="unsafe journal path")
            except ValueError:
                if name == "contradiction-disclosure.jsonl":
                    raise  # Unknown conflict status can never authorize an automatic edit.
                logging.getLogger(__name__).warning("Skipped unsafe scoped journal")
                return []
            return self._filter_rows(self._read_jsonl(path), selector)

        rows = owned(scoped_root)
        if scoped_root == root:
            return rows
        legacy = owned(root)
        # A scope migration can leave the same immutable event in both files.
        # Compare identities only *after* ownership checks. Distinct turns with
        # the same text and append-only decision transitions must be retained.
        event_key = {
            "turn-journal.jsonl": "id", "episodes.jsonl": "id", "dream-diary.jsonl": "id",
            "episode-narratives.jsonl": "key", ".adaptive-learning/feedback-log.jsonl": "id",
        }.get(name)
        if event_key:
            present = {row[event_key] for row in rows
                       if isinstance(row.get(event_key), str) and row[event_key]}
            legacy = [row for row in legacy if str(row.get(event_key) or "") not in present]
        return legacy + rows

    def _conflict_state(self, selector: _ScopeSelector):
        """Reuse a single filtered snapshot for the exact ACL and immutable file revision."""
        name = "contradiction-disclosure.jsonl"
        directory = self._scope_neo_dir(selector)
        paths = tuple(root / name for root in dict.fromkeys((self.neo_dir, directory)))

        def signature():
            identities = []
            for path in paths:
                _reject_symlink_components(self.data_dir, path, message="unsafe conflict journal")
                try:
                    stat = path.stat()
                except FileNotFoundError:
                    identities.append(None)
                else:
                    identities.append((stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size))
            return selector, paths, tuple(identities)

        key = signature()
        prior = self._conflict_snapshot
        if prior and prior[0] == key:
            return prior[1]
        latest = {}
        for item in self._scoped_jsonl(self.neo_dir, directory, name, selector):
            pair = (str(item.get("newMemoryId") or ""), str(item.get("existingMemoryId") or ""))
            latest[pair] = {field: item.get(field) for field in ("newMemoryId", "existingMemoryId", "score", "status")}
        blocked = frozenset(memory_id for pair, item in latest.items()
                            if item.get("status") == "requires_review" for memory_id in pair if memory_id)
        state = latest, blocked
        if key == signature():
            self._conflict_snapshot = key, state
        return state

    def _latest_conflicts(self, selector: _ScopeSelector) -> dict[tuple[str, str], dict]:
        return self._conflict_state(selector)[0]

    def _conflicted_ids(self, selector: _ScopeSelector) -> set[str]:
        """Keep unresolved pairs inspectable but out of automatic maintenance."""
        blocked = set(self._conflict_state(selector)[1])
        # A run across several chats must also respect a dispute recorded in any of them.
        return blocked | self._disputes.ids() if selector.own is not None else blocked

    def _automation_rows(self, rows, selector):
        disputed = self._conflicted_ids(selector)
        now = _now_ms()
        return [row for row in rows if row.get("status", "active") == "active"
                and row.get("id") not in disputed and can_use_for_automation(row)
                and is_entry_live(row, now) and _row_matches_scope(row, selector)]

    def _job_page(
        self,
        table: Any,
        selector: _ScopeSelector,
        *,
        job: str,
        where_suffix: str,
        page_size: int,
        mutates_predicate: bool = False,
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Read one durable owner-bound page and advance only after a clean query."""
        bounded_size = max(1, min(int(page_size), 100_000))
        cursor_path = self._scope_state_dir(selector) / "job-cursors" / f"{job}.json"
        state: dict[str, Any] = {}
        if cursor_path.is_file():
            try:
                loaded = json.loads(cursor_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as error:
                raise RuntimeError(f"{job} cursor is unreadable: {error}") from error
            if not isinstance(loaded, dict):
                raise RuntimeError(f"{job} cursor is not an object")
            state = loaded
        try:
            offset = 0 if mutates_predicate else int(state.get("nextOffset") or 0)
        except (TypeError, ValueError) as error:
            raise RuntimeError(f"{job} cursor offset is invalid") from error
        if offset < 0:
            raise RuntimeError(f"{job} cursor offset is invalid")
        query = table.search().where(selector.where(where_suffix))
        if offset:
            offset_method = getattr(query, "offset", None)
            if not callable(offset_method):
                raise RuntimeError(f"{job} query does not support durable pagination")
            query = offset_method(offset)
        raw = [dict(row) for row in query.limit(bounded_size + 1).to_list()]
        has_more = len(raw) > bounded_size
        selected_raw = raw[:bounded_size]
        rows = self._filter_rows(selected_raw, selector)
        if mutates_predicate or not has_more:
            next_offset = 0
        else:
            next_offset = offset + len(selected_raw)
        return rows, {
            "selected": len(rows),
            "complete": not has_more,
            "truncated": has_more,
            "nextCursor": (
                "continue" if mutates_predicate and has_more else next_offset or None
            ),
            "offset": offset,
            "cursorPath": cursor_path,
            "cursorState": {
                "schemaVersion": 1,
                "agentId": selector.agent_id,
                "scopeKey": selector.scope_key,
                "job": job,
                "nextOffset": next_offset,
                "complete": not has_more,
                "updatedAt": _utcnow(),
            },
        }

    def _commit_job_page(self, page: Mapping[str, Any]) -> None:
        """Advance a durable cursor only after the page side effects succeeded."""
        path = page.get("cursorPath")
        state = page.get("cursorState")
        if not isinstance(path, Path) or not isinstance(state, Mapping):
            raise RuntimeError("job page is missing its durable cursor state")
        self._write_json(path, dict(state))

    def _metadata_rows_for_scope(self, selector: _ScopeSelector) -> list[dict[str, Any]]:
        """Filter metadata by its embedded binding before any consumer limit."""
        selected = []
        for row in self._metadata_rows():
            metadata = self._metadata_json(row)
            candidate = metadata if _row_scope_key(metadata) else row
            if consistent_owner(row, selector.acl_bindings) and _row_matches_scope(candidate, selector):
                selected.append(row)
        return selected

    def _metadata_rows_by_ids(
        self,
        selector: _ScopeSelector,
        memory_ids: list[str],
    ) -> dict[str, Any]:
        """Read only exact, scope-validated metadata IDs for conservative consumers."""
        queried_ids: list[str] = []
        seen: set[str] = set()
        for memory_id in memory_ids:
            try:
                safe_id = safe_memory_id(memory_id)
            except (TypeError, ValueError):
                continue
            if safe_id not in seen:
                seen.add(safe_id)
                queried_ids.append(safe_id)
        if not queried_ids:
            return {"queriedIds": queried_ids, "rows": [], "complete": True}
        table = self._metadata_table()
        if table is None:
            return {"queriedIds": queried_ids, "rows": [], "complete": False}
        id_predicate = " OR ".join(f"id = '{memory_id}'" for memory_id in queried_ids)
        try:
            raw_rows = [
                dict(row)
                for row in table.search().where(
                    f"({id_predicate}) AND {selector.where()}"
                ).limit(len(queried_ids) + 1).to_list()
            ]
        except Exception:
            return {"queriedIds": queried_ids, "rows": [], "complete": False}
        complete = len(raw_rows) <= len(queried_ids)
        rows: list[dict[str, Any]] = []
        requested = set(queried_ids)
        returned_ids: set[str] = set()
        for row in raw_rows:
            row_id = str(row.get("id") or "")
            if row_id not in requested or row_id in returned_ids:
                complete = False
                continue
            returned_ids.add(row_id)
            metadata = self._metadata_json(row)
            candidate = metadata if _row_scope_key(metadata) else row
            if not consistent_owner(row, selector.acl_bindings) or not _row_matches_scope(candidate, selector):
                complete = False
                continue
            rows.append(row)
        return {"queriedIds": queried_ids, "rows": rows, "complete": complete}

    def _current_knowledge_writer_identity(self) -> tuple[str, str, str] | None:
        """Resolve verified generation config and its exact current writer route."""
        try:
            effective = effective_generation_config(
                self.data_dir, self.agent_id, self.config
            )
            writer, _ = resolve_namespace_routes(
                self.data_dir, self.agent_id, effective
            )
            embedding = effective.get("embedding")
            embedding_digest = hashlib.sha256(json.dumps(
                embedding if isinstance(embedding, Mapping) else {},
                ensure_ascii=True,
                sort_keys=True,
                separators=(",", ":"),
                default=str,
            ).encode("utf-8")).hexdigest()
            return (writer.name, str(Path(writer.path).resolve()), embedding_digest)
        except Exception as error:
            logging.getLogger(__name__).warning(
                "knowledge writer route is unavailable: %s", type(error).__name__
            )
            return None

    @serialized_memory_write
    def _knowledge_sources_by_ids(
        self,
        selector: _ScopeSelector,
        memory_ids: list[str],
    ) -> dict[str, Any]:
        """Read bounded exact canonical sources from this Domain's active writer."""
        queried_ids: list[str] = []
        seen: set[str] = set()
        for memory_id in memory_ids:
            try:
                safe_id = safe_memory_id(memory_id)
            except (TypeError, ValueError):
                continue
            if safe_id not in seen:
                seen.add(safe_id)
                queried_ids.append(safe_id)
                if len(queried_ids) >= 100:
                    break
        result = {"queriedIds": queried_ids, "rows": [], "complete": False}
        if not queried_ids:
            return {**result, "complete": True}
        before = self._current_knowledge_writer_identity()
        if before is None or before != self._knowledge_writer_identity:
            return result
        try:
            effective = effective_generation_config(
                self.data_dir, self.agent_id, self.config
            )
            writer, _ = resolve_namespace_routes(
                self.data_dir, self.agent_id, effective
            )
            route = Path(writer.path)
            if route.is_symlink() or not route.is_dir():
                return result
            import lancedb

            database = lancedb.connect(str(route))
            if "memories" not in database.table_names():
                return result
            table = database.open_table("memories")
            id_predicate = " OR ".join(
                f"id = '{memory_id}'" for memory_id in queried_ids
            )
            raw_rows = [
                dict(row)
                for row in table.search().where(
                    f"({id_predicate}) AND {selector.where()}"
                ).limit(len(queried_ids) + 1).to_list()
            ]
        except Exception as error:
            logging.getLogger(__name__).warning(
                "knowledge canonical lookup failed: %s", type(error).__name__
            )
            return result
        after = self._current_knowledge_writer_identity()
        if after is None or after != before or after != self._knowledge_writer_identity:
            return result
        complete = len(raw_rows) <= len(queried_ids)
        rows: list[dict[str, Any]] = []
        requested = set(queried_ids)
        disputed = self._conflicted_ids(selector)
        returned_ids: set[str] = set()
        for row in raw_rows:
            try:
                row_id = safe_memory_id(str(row.get("id") or ""))
            except (TypeError, ValueError):
                complete = False
                continue
            row_scope_key = _row_scope_key(row)
            if (
                row_id not in requested
                or row_id in returned_ids
                or str(row.get("agentId") or "").strip() != selector.agent_id
                or not row_scope_key
                or not _row_matches_scope(row, selector)
            ):
                complete = False
                continue
            returned_ids.add(row_id)
            rows.append({**row, "epistemicStatus": "disputed"} if row_id in disputed else row)
        return {"queriedIds": queried_ids, "rows": rows, "complete": complete}

    @staticmethod
    def _knowledge_source_lifecycle(row: Mapping[str, Any], *, now_ms: int | None = None) -> str:
        """Classify exact canonical lifecycle without normalizing malformed status."""
        status = row.get("status")
        if status in {"superseded", "archived", "deleted"}:
            return "inactive"
        if status != "active":
            return "incomplete"
        current_ms = _now_ms() if now_ms is None else int(now_ms)
        if not can_use_for_automation(row) or not is_entry_live(dict(row), current_ms):
            return "inactive"
        return "eligible"

    @staticmethod
    def _canonical_knowledge_metadata(
        metadata: Mapping[str, Any], source: Mapping[str, Any]
    ) -> dict[str, Any]:
        """Retain human scoring while taking content and type from the source."""
        return {
            **dict(metadata),
            **({"sensitivity": "confidential"} if source.get("sensitivity") == "confidential" else {}),
            "text": str(source.get("content") or "").strip(),
            "content": str(source.get("content") or "").strip(),
            "type": str(source.get("type") or ""),
        }

    @serialized_memory_write
    def on_turn(
        self,
        user: str,
        assistant: str,
        session_id: str,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        capture_id: str | None = None,
        captured_at: str | None = None,
        receipt_required: bool = False,
        receipt_materialized: Callable[[], None] | None = None,
    ) -> None:
        """Persist one receipt-indexed journal pair and per-capture episode.

        Journal rows and the episode are exactly-once for a durable capture
        identity under this writer lock.  Mood, open-thread and reminder files
        remain independent side effects: a process crash between those files
        is intentionally not represented as a universal transaction.
        """
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        neo_dir = self._scope_neo_dir(selector)
        expected_content = {
            role: str(content or "").strip()
            for role, content in (("user", user), ("assistant", assistant))
        }
        if capture_id is None:
            capture_id, default_captured_at = mint_capture_identity()
            captured_at = captured_at or default_captured_at
        capture_id = canonical_capture_id(capture_id)
        path = receipt_path(self.data_dir, self.agent_id, capture_id)
        receipt = read_receipt(path)
        source_hashes = {role: text_hash(text) for role, text in expected_content.items()}
        if receipt is None and receipt_required:
            raise ValueError("capture receipt is missing; refusing replay")
        if receipt is not None:
            if (receipt.get("captureId") != capture_id
                    or receipt.get("agentId") != self.agent_id
                    or receipt.get("scopeKey") != selector.scope_key
                    or receipt.get("sessionId") != str(session_id)
                    or receipt.get("sourceHashes") != source_hashes):
                raise ValueError("capture identity conflicts with durable receipt")
            durable_captured_at = canonical_captured_at(str(receipt.get("capturedAt") or ""))
            if captured_at is None:
                captured_at = durable_captured_at
            elif canonical_captured_at(captured_at) != durable_captured_at:
                raise ValueError("capture identity conflicts with durable receipt")
        if captured_at is None:
            _unused, captured_at = mint_capture_identity()
        captured_at = canonical_captured_at(captured_at)
        # Keep UTC admission for agents without a configured local calendar.
        captured_reference = local_time(datetime.fromisoformat(captured_at), self.config.get("timezone") or "UTC")
        journal_path = neo_dir / "turn-journal.jsonl"
        turn_ids: list[str] = []
        turn_records: list[dict[str, Any]] = []
        user_evidence = thread_evidence(user) if user.strip() else {}
        for index, (role, content) in enumerate((("user", user), ("assistant", assistant))):
            text = str(content or "").strip()
            if not text:
                continue
            analysis = analyze_text(text, now=captured_reference)
            if role != "user":
                analysis["emotion"] = neutral()
            else:
                analysis["proactiveEligible"] = (
                    selector.scope_type == "agent-private" and user_evidence["promptInjectable"]
                    and user_evidence["sensitivity"] != "confidential"
                )
            # Stored with the original cognition snapshot so legacy journal
            # plans replay byte-for-byte even when a profile is later renamed.
            analysis["route"] = dream_records.route(self.config)
            turn_id = turn_record_id(capture_id, self.agent_id, selector.scope_key, session_id, role)
            turn_ids.append(turn_id)
            turn_records.append({
                "id": turn_id,
                "captureId": capture_id,
                "workspaceKey": self.agent_id,
                "agentId": self.agent_id,
                "scopeKey": selector.scope_key,
                "aclBindings": selector.acl_bindings,
                "sessionId": session_id,
                "turnIndex": index,
                "role": role,
                "content": text,
                "categories": ["user_explicit" if role == "user" else "assistant_claim"],
                "cognition": analysis,
                "speakerSegments": self._speakers.segment(text),
                "visibility": {
                    "scope": selector.scope_type,
                    "recallable": True,
                    "promptInjectable": False,
                    "dreamEligible": role == "user",
                },
                "capturedAt": captured_at,
                "createdAt": captured_at,
            })
        stored_plans = receipt.get("journalPlans") if receipt is not None else None
        if isinstance(stored_plans, list) and len(stored_plans) == len(turn_records):
            for plan, record in zip(stored_plans, turn_records, strict=True):
                if not isinstance(plan, Mapping) or "derived" not in plan:
                    continue
                derived = plan.get("derived")
                if not isinstance(derived, Mapping) or set(derived) != {
                    "cognition", "speakerMappings"
                } or not isinstance(derived.get("cognition"), Mapping):
                    raise ValueError("capture receipt journal metadata is invalid")
                stored_mappings = derived.get("speakerMappings")
                current_segments = self._speakers.segment(str(record["content"]))
                if (not isinstance(stored_mappings, Mapping)
                        or any(not isinstance(key, str)
                               or (value is not None and not isinstance(value, str))
                               for key, value in stored_mappings.items())):
                    raise ValueError("capture receipt journal metadata is invalid")
                restored_segments: list[dict[str, Any]] = []
                encountered_keys = {
                    str(segment.get("speakerLabel") or "").strip().lower()
                    for segment in current_segments
                }
                if set(stored_mappings) != encountered_keys:
                    raise ValueError("capture receipt journal metadata is invalid")
                for current in current_segments:
                    speaker_key = str(current.get("speakerLabel") or "").strip().lower()
                    speaker_id = stored_mappings[speaker_key]
                    if speaker_id == "":
                        raise ValueError("capture receipt journal metadata is invalid")
                    restored_segments.append({
                        "speakerLabel": current["speakerLabel"],
                        "speakerId": speaker_id,
                        "text": current["text"],
                        "mapped": speaker_id is not None,
                    })
                record["cognition"] = dict(derived["cognition"])
                record["speakerSegments"] = restored_segments
        if turn_ids:
            combined = "\n".join(text for text in (user.strip(), assistant.strip()) if text)
            # The paired summary retains both roles. Only a human statement
            # may supply the episode's affect, local context or a T3 request.
            analysis = analyze_text(user, now=captured_reference)
            episode_id = episode_record_id(capture_id, self.agent_id, selector.scope_key, session_id)
            episodes_path = neo_dir / "episodes.jsonl"
            def make_episode_record(mood: Mapping[str, Any]) -> dict[str, Any]:
                return {
                    "id": episode_id, "captureId": capture_id, "workspaceKey": self.agent_id,
                    "agentId": self.agent_id, "scopeKey": selector.scope_key,
                    "aclBindings": selector.acl_bindings, "title": f"Conversation {captured_reference.date()}",
                    "summary": combined[:1000], "sessionId": session_id, "startTime": captured_at,
                    "endTime": captured_at, "memoryIds": [], "turnIds": turn_ids,
                    "importance": self._importance(combined, "user"),
                    "emotionalDominant": analysis["emotion"]["dominant"],
                    "emotionalIntensity": analysis["emotion"]["intensity"],
                    "emotionalValence": analysis["emotion"]["valence"],
                    "factQuality": analysis["factQuality"], "temporal": analysis["temporal"],
                    "moodContext": dict(mood), "turnCount": len(turn_ids),
                    "capturedAt": captured_at, "createdAt": captured_at,
                }

            def preflight_episode_plan(
                plan: Any,
            ) -> tuple[dict[str, Any], int, int]:
                """Reconstruct and validate the complete receipt episode snapshot."""
                if not isinstance(plan, Mapping) or plan.get("id") != episode_id:
                    raise ValueError("capture receipt episode plan is invalid")
                episode_offset = receipt_integer(plan.get("offset"), name="episode offset")
                episode_length = receipt_integer(
                    plan.get("length"), name="episode length", minimum=1
                )
                stored_episode = plan.get("record")
                if not isinstance(stored_episode, Mapping) or "summary" in stored_episode:
                    raise ValueError("capture receipt episode record is invalid")
                required_snapshot_fields = {
                    "id", "captureId", "workspaceKey", "agentId", "scopeKey",
                    "aclBindings", "title", "sessionId", "startTime", "endTime",
                    "memoryIds", "turnIds", "importance", "emotionalDominant",
                    "emotionalIntensity", "emotionalValence", "factQuality",
                    "temporal", "moodContext", "turnCount", "capturedAt",
                    "createdAt",
                }
                if set(stored_episode) != required_snapshot_fields:
                    raise ValueError("capture receipt episode record is invalid")
                episode_record = {**stored_episode, "summary": combined[:1000]}
                expected_identity = {
                    "id": episode_id,
                    "captureId": capture_id,
                    "workspaceKey": self.agent_id,
                    "agentId": self.agent_id,
                    "scopeKey": selector.scope_key,
                    "aclBindings": selector.acl_bindings,
                    "sessionId": session_id,
                    "startTime": captured_at,
                    "endTime": captured_at,
                    "memoryIds": [],
                    "turnIds": turn_ids,
                    "turnCount": len(turn_ids),
                    "capturedAt": captured_at,
                    "createdAt": captured_at,
                }
                if any(episode_record.get(key) != value
                       for key, value in expected_identity.items()):
                    raise ValueError("capture receipt episode plan conflicts with capture identity")
                episode_line = json.dumps(
                    episode_record, ensure_ascii=False, sort_keys=True, default=str
                ).encode("utf-8") + b"\n"
                if (plan.get("fingerprint") != record_fingerprint(episode_record)
                        or len(episode_line) != episode_length):
                    raise ValueError("capture receipt episode plan drifted")
                return episode_record, episode_offset, episode_length

            episode_record: dict[str, Any] | None = None
            initial_receipt = receipt is None
            if receipt is None:
                journal_offset = journal_path.stat().st_size if journal_path.is_file() else 0
                plans = []
                for record in turn_records:
                    line = json.dumps(record, ensure_ascii=False, sort_keys=True, default=str).encode("utf-8") + b"\n"
                    plans.append({"id": record["id"], "offset": journal_offset,
                                  "length": len(line), "fingerprint": record_fingerprint(record),
                                  "derived": {
                                      "cognition": record["cognition"],
                                      "speakerMappings": {
                                          str(segment["speakerLabel"]).strip().lower():
                                              segment["speakerId"]
                                          for segment in record["speakerSegments"]
                                      },
                                  }})
                    journal_offset += len(line)
                receipt = {"version": RECEIPT_VERSION, "state": "preparing", "captureId": capture_id,
                           "agentId": self.agent_id, "scopeKey": selector.scope_key,
                           "sessionId": str(session_id), "capturedAt": captured_at,
                           "sourceHashes": source_hashes, "journal": [], "journalPlans": plans,
                           "episodePlan": None,
                           "episode": None}
            plans = receipt.get("journalPlans")
            if not isinstance(plans, list) or len(plans) != len(turn_records):
                raise ValueError("capture receipt journal plan is invalid")
            descriptors: list[tuple[int, int]] = []
            next_offset: int | None = None
            for plan, record in zip(plans, turn_records, strict=True):
                if (not isinstance(plan, Mapping)
                        or set(plan) not in (
                            {"id", "offset", "length", "fingerprint"},
                            {"id", "offset", "length", "fingerprint", "derived"},
                        )
                        or plan.get("id") != record["id"]
                        or plan.get("fingerprint") != record_fingerprint(record)):
                    raise ValueError("capture receipt conflicts with journal plan")
                plan_offset = receipt_integer(plan.get("offset"), name="journal offset")
                plan_length = receipt_integer(
                    plan.get("length"), name="journal length", minimum=1
                )
                if plan_length > MAX_JOURNAL_LINE_BYTES:
                    raise ValueError("capture receipt journal length is invalid")
                expected_length = len(
                    json.dumps(record, ensure_ascii=False, sort_keys=True, default=str).encode("utf-8")
                    + b"\n"
                )
                if plan_length != expected_length or (
                    next_offset is not None and plan_offset != next_offset
                ):
                    raise ValueError("capture receipt journal range is invalid")
                descriptors.append((plan_offset, plan_length))
                next_offset = plan_offset + plan_length
            materialized = receipt.get("journal")
            if not isinstance(materialized, list) or len(materialized) > len(plans):
                raise ValueError("capture receipt journal state is invalid")
            if materialized != plans[:len(materialized)]:
                raise ValueError("capture receipt journal prefix is invalid")
            state = receipt.get("state")
            episode_plan = receipt.get("episodePlan")
            if isinstance(episode_plan, Mapping):
                receipt_integer(episode_plan.get("offset"), name="episode offset")
                receipt_integer(episode_plan.get("length"), name="episode length", minimum=1)
            if state == "preparing":
                if ("episodePlan" not in receipt or "episode" not in receipt
                        or episode_plan is not None or receipt.get("episode") is not None
                        or materialized):
                    raise ValueError("capture receipt completion is invalid")
            elif state == "prepared":
                if not isinstance(episode_plan, Mapping) or receipt.get("episode") is not None:
                    raise ValueError("capture receipt completion is invalid")
            elif state == "committed":
                if (not isinstance(episode_plan, Mapping)
                        or len(materialized) != len(plans)
                        or receipt.get("episode") != dict(episode_plan)):
                    raise ValueError("capture receipt completion is invalid")
            else:
                raise ValueError("capture receipt state is invalid")
            journal_size = journal_path.stat().st_size if journal_path.is_file() else 0
            missing_range = False
            for index, (plan, (plan_offset, plan_length)) in enumerate(
                zip(plans, descriptors, strict=True)
            ):
                range_end = plan_offset + plan_length
                if journal_size >= range_end:
                    if missing_range or not probe_record(
                        journal_path, plan_offset, plan_length, str(plan["fingerprint"])
                    ):
                        detail = "target" if index < len(materialized) else "prepared range"
                        raise ValueError(f"capture receipt journal {detail} drifted")
                elif journal_size == plan_offset:
                    missing_range = True
                elif journal_size < plan_offset:
                    if not missing_range:
                        raise ValueError("capture receipt journal prepared range drifted")
                else:
                    raise ValueError("capture receipt journal prepared range drifted")
            if initial_receipt:
                write_receipt(path, receipt)
            if state == "preparing" and receipt_materialized is not None:
                receipt_materialized()
            if state == "preparing":
                if user.strip():
                    analysis = self._analyze_text(user.strip(), now=captured_reference)
                episode_record = make_episode_record(self._mood.update(analysis["emotion"], capture_id=capture_id))
                episode_line = json.dumps(episode_record, ensure_ascii=False, sort_keys=True, default=str).encode("utf-8") + b"\n"
                receipt["episodePlan"] = {"id": episode_id,
                                           "offset": (episodes_path.stat().st_size if episodes_path.is_file() else 0),
                                           "length": len(episode_line),
                                           "fingerprint": record_fingerprint(episode_record),
                                           # A prepared episode preserves its exact derived
                                           # mood snapshot without retaining its source summary.
                                           "record": {key: value for key, value in episode_record.items()
                                                      if key != "summary"}}
                receipt["state"] = "prepared"
                write_receipt(path, receipt)
                episode_plan = receipt["episodePlan"]
            episode_record, episode_offset, episode_length = preflight_episode_plan(
                episode_plan
            )
            if state != "preparing" and receipt_materialized is not None:
                receipt_materialized()
            # Validate every already-indexed target before any append.  The
            # next planned byte range also detects a full line appended just
            # before a crash but before its receipt state was published.
            assert isinstance(episode_plan, Mapping)
            episode_present = probe_record(
                episodes_path, episode_offset, episode_length,
                str(episode_plan["fingerprint"]),
            )
            episode_size = episodes_path.stat().st_size if episodes_path.is_file() else 0
            if ((receipt.get("episode") is not None and not episode_present)
                    or (not episode_present and episode_size != episode_offset)):
                raise ValueError("capture receipt episode target drifted")
            for index in range(len(materialized), len(plans)):
                plan = dict(plans[index])
                plan_offset, plan_length = descriptors[index]
                if probe_record(journal_path, plan_offset, plan_length, str(plan["fingerprint"])):
                    pass
                elif (journal_path.stat().st_size if journal_path.is_file() else 0) == plan_offset:
                    offset, length = self._append_capture_journal_record(journal_path, turn_records[index])
                    if offset != plan_offset or length != plan_length:
                        raise RuntimeError("capture journal append did not match prepared receipt")
                else:
                    raise ValueError("capture journal prepared range drifted")
                receipt["journal"].append(plan)
                write_receipt(path, receipt)
            if episode_present:
                receipt["episode"] = dict(episode_plan)
                receipt["state"] = "committed"
                write_receipt(path, receipt)
                return
            if episode_size == episode_offset:
                offset, length = self._append_capture_journal_record(episodes_path, episode_record)
                if offset != episode_offset or length != episode_length:
                    raise RuntimeError("capture episode append did not match prepared receipt")
            else:
                raise ValueError("capture episode prepared range drifted")
            receipt["episode"] = dict(episode_plan)
            receipt["state"] = "committed"
            write_receipt(path, receipt)
            if user.strip():
                self._append_jsonl(neo_dir / "emotional-state.jsonl", {
                    "agentId": self.agent_id, "captureId": capture_id,
                    "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
                    "sessionId": session_id, "createdAt": captured_at,
                    **analysis["emotion"],
                    "dominant": episode_record["emotionalDominant"],
                    "intensity": episode_record["emotionalIntensity"],
                    "valence": episode_record["emotionalValence"],
                })
            for thread in extract_open_threads(user):
                self._append_jsonl(neo_dir / "open-threads.jsonl", {
                    **user_evidence,
                    "id": str(uuid.uuid4()),
                    "captureId": capture_id,
                    "agentId": self.agent_id,
                    "scopeKey": selector.scope_key,
                    "aclBindings": selector.acl_bindings,
                    "sessionId": session_id,
                    "text": thread,
                    "status": "open",
                    "createdAt": captured_at,
                })
            # Anchor relative durations to admission, even after deferred capture.
            if reminder_detection_enabled(self.config):
                try:
                    with reminder_capture(capture_id, captured_reference):
                        self.extract_reminder_proposals(
                            user, assistant, session_id, acl_bindings=selector.acl_bindings
                        )
                except Exception as error:
                    logging.getLogger(__name__).warning("reminder extraction skipped: %s", type(error).__name__)

    @staticmethod
    def _append_capture_journal_record(path: Path, record: Mapping[str, Any]) -> tuple[int, int]:
        """Append one receipt-planned durable record; tests inject crash gaps here."""
        return append_record(path, record)

    def run_episode_narratives(self, *, acl_bindings: Any = None,
                              scope_key: str | None = None) -> dict[str, Any]:
        """Enrich scoped durable turn groups off-turn; preserve heuristic fallback."""
        from .episode_narrative import run
        options = self.config.get("episodes")
        if not isinstance(options, Mapping) or options.get("llmNarrative") is not True:
            return {"executed": False, "reason": "disabled"}
        if not self.experience.at_least("active"):
            return {"executed": False, "reason": "experience-level"}
        backend = self._llm_backend
        if backend is None or not backend.available():
            return {"executed": False, "reason": "llm-unavailable", "complete": False}
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        return run(self, selector, backend)

    def on_memory(
        self,
        record: dict[str, Any],
        table: Any,
        *,
        importance: float | None = None,
        critical_group_context: list[dict[str, Any]] | None = None,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> None:
        """Materialize metadata, graph edges, critical state, and an Obsidian note."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(
            acl_bindings=acl_bindings,
            scope_key=scope_key,
            record=record,
        )
        record = {
            **record,
            "scopeKey": selector.scope_key,
            "scopeType": selector.scope_type,
            "aclBindings": selector.acl_bindings,
        }
        if wiki_entry(record):
            self._store_metadata(record, importance=importance)
            return
        neo_dir = self._scope_neo_dir(selector)
        state_dir = self._scope_state_dir(selector)
        analysis = self._analyze_text(str(record.get("content") or ""))
        self._append_jsonl(neo_dir / "memory-cognition.jsonl", {
            "id": record["id"],
            "agentId": self.agent_id,
            "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings,
            "createdAt": _utcnow(),
            **analysis,
        })
        self._store_metadata(record, importance=importance)
        self._write_obsidian_note(record)
        self._build_graph_edges(record, table)
        metadata = self._metadata_for(record, importance=importance)
        self._classify_materialized_memory(
            record, metadata, selector,
            critical_group_context=critical_group_context,
        )

    def capture_review_type(self, record: dict[str, Any], *, importance=None, critical_group_context=None) -> str:
        """Stamp the first insert so no concurrent read can leak a waiting card or a slice."""
        original = record.get("type") or "observation"
        if wiki_entry(record) or original not in {"observation", "fact"} or not self._critical_settings()["enabled"]:
            return original
        if not reviewable_memory(record, _now_ms(), automatic=True) or not can_use_for_automation(record):
            return original
        source = record
        if record.get("chunkGroupId") and isinstance(critical_group_context, list):
            owner = covered_chunks(critical_group_context).get(record.get("id"))
            if owner:
                same = next((r for r in critical_group_context if r.get("id") == owner), None)
                if same and all(same.get(key) == record.get(key) for key in
                                ("agentId", "scopeKey", "sourceRole", "sourceTurnId")):
                    source = same
        text, role = str(source.get("content") or ""), str(source.get("sourceRole") or "")
        weight = self._importance(text, role) if importance is None else importance
        decision = classify_critical(text, {"importance": weight}, source_role=role)
        if not decision["eligible"]:
            return original
        return "zugang_passwort" if decision["suppressContent"] else "critical"

    @staticmethod
    def _stamp_repair_group(table, selector, rows, category):
        """A single update hides a newly classified whole and its unique covered chunks."""
        if any(not critical_id(row.get("id")) for row in rows):
            raise ValueError("invalid critical classification ID")
        targets = " OR ".join(f"(id = '{row['id']}' AND {critical_snapshot_clause(row)})" for row in rows)
        where = (f"agentId = '{selector.agent_id}' AND scopeKey = '{selector.scope_key.replace(chr(39), chr(39)*2)}'"
                 f" AND ({targets}) AND status = 'active' AND type IN ('observation', 'fact')")
        if "confirmed" in table.schema.names:
            where += f" AND (confirmed IS NULL OR NOT ({critical_decision_clause()}))"
        if "epistemicStatus" in table.schema.names:
            where += " AND (epistemicStatus IS NULL OR lower(trim(epistemicStatus)) NOT IN ('disputed', 'invalidated'))"
        result = table.update(where=where, values={"type": category})
        if getattr(result, "rows_updated", len(rows)) != len(rows):
            raise RuntimeError("critical classification target changed")

    def _critical_settings(self):
        options = push_options(self.config)
        options["enabled"] = self.experience.enabled("criticalPush", options["enabled"], promote=False)
        return options

    def _critical_journal(self, selector, name="critical-push.jsonl"):
        """Read complete, owner-checked state. A missing first journal is valid."""
        entries = []
        for folder in dict.fromkeys((self.state_dir, self._scope_state_dir(selector))):
            entries.extend(row for row in read_critical_journal(self.data_dir, folder / name)
                           if _row_matches_scope(row, selector))
        return entries

    def _critical_review_starts(self, selector):
        """Delayed repair starts a fresh review period without changing the fact's age."""
        return {str(row["id"]).lower(): self._critical_timestamp(
                    row.get("reviewStartedAt", row.get("classifiedAt")))
                for row in self._critical_journal(selector, "critical-classification.jsonl")}

    def _critical_is_stale(self, row, starts, cutoff):
        created = self._critical_timestamp(row.get("createdAt"))
        started = starts.get(str(row["id"]).lower(), created)
        return created is not None and started is not None and max(created, started) <= cutoff

    def _critical_batch(self, selector, options, *, table=None):
        results = {row["id"].lower(): row for row in self._critical_journal(selector, "critical-classification.jsonl")}
        entries = self._critical_journal(selector)
        pushes = {row["id"].lower(): row for row in entries}
        # An eligible classification and its push are separate append operations.
        # Replay a missing second write only after rechecking the live card.
        known = set(pushes) | {key for key, row in results.items() if row.get("eligible") is not True}
        stamp = _utcnow()
        used = push_count(entries, stamp, options["timezone"])
        return {"known": known, "classifications": results, "pushes": pushes, "stamp": stamp, "options": options,
                "used": used, "entries": entries, "table": table}

    def _critical_slot_available(self, selector, batch):
        """Only recheck open quota when an eligible card would otherwise be suppressed."""
        options = batch["options"]
        limit = options["maxPerDay"]
        if not limit:
            return False
        if batch["used"] >= limit and batch["entries"]:
            # Once per repair batch. Preserve charges for new proposals written
            # in this batch while discarding obsolete proposals from the past.
            entries, batch["entries"] = batch["entries"], []
            table = batch["table"] if batch["table"] is not None else self._critical_table()
            if table is not None:
                disputed, now = self._conflicted_ids(selector), _now_ms()
                pending = {critical_id(row.get("id")) for row in self._review_rows(table, selector)
                           if reviewable_memory(row, now, automatic=True)
                           and is_pending_critical_review(row) and self._review_card(row, selector)}
                stamp, zone = batch["stamp"], options["timezone"]
                batch["used"] -= push_count(entries, stamp, zone)
                batch["used"] += push_count(entries, stamp, zone, pending_ids=pending - disputed)
        return batch["used"] < limit

    @serialized_memory_write
    def classify_recent_criticals(self, table, *, acl_bindings=None, scope_key=None):
        """Repair missing classifications in the active writer only, newest first."""
        options = self._critical_settings()
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        if not options["enabled"] or selector.binding is None:
            return {"skipped": True, "reason": "disabled-or-unbound"}
        try:
            batch = self._critical_batch(selector, options, table=table)
        except (OSError, ValueError):
            return {"complete": False, "reason": "ledger-unavailable"}
        now = _now_ms()
        since = now - options["lookbackHours"] * 3600000
        # Native rows carry UTC ISO timestamps. Allow the preceding calendar day
        # in SQL for older rows with offsets, then enforce the precise instant.
        lower = datetime.fromtimestamp((since - 86400000) / 1000, timezone.utc).date().isoformat()
        where = scope_where_clause(selector.binding, include_legacy_private=False)
        try:
            columns = [name for name in table.schema.names if name != "vector"]
            if not {"id", "scopeKey", "agentId", "type", "status", "content", "createdAt"} <= set(columns):
                return {"complete": False, "reason": "missing-columns"}
            query = table.search().where(f"{where} AND status = 'active' AND createdAt >= '{lower}'")
            raw = query.select(columns).limit(None).to_list()
        except Exception as error:
            logging.getLogger(__name__).warning("Critical repair scan failed (%s)", type(error).__name__)
            return {"complete": False, "reason": "scan-failed"}
        context = []
        seen, duplicates = set(), set()
        disputed = self._conflicted_ids(selector)
        for item in raw:
            key = critical_id(item.get("id"))
            if key in seen:
                duplicates.add(key)
            seen.add(key)
            if (not key or key in disputed or not self._critical_acl_matches(item, selector)
                    or item.get("type") == "dream" or not reviewable_memory(item, now, automatic=True)
                    or not since <= normalize_timestamp(item.get("createdAt")) <= now):
                continue
            if is_pending_critical_review(item):
                if item["type"] not in ("critical", "zugang_passwort"):
                    continue
                item = {**item, "_heldType": item["type"], "type": "observation"}
            context.append(item)
        context = [item for item in context if item["id"].lower() not in duplicates]
        covered_by = covered_chunks(context)
        parts_by_owner = {}
        for item in context:
            owner = covered_by.get(item["id"])
            if owner and not item.get("_heldType") and item.get("type") in ("observation", "fact"):
                parts_by_owner.setdefault(owner, []).append(item)
        # Older Hermes builds recorded a pending push without changing the card.
        # Re-evaluate those signals against the current scoped card before repairing it.
        legacy = batch["pushes"]
        for item in context:
            if (item.get("_heldType") or legacy.get(item["id"].lower(), {}).get("status") not in {"pending_review", "budget_suppressed"}
                    or item.get("type") not in ("observation", "fact") or is_confirmed(item.get("confirmed"))):
                continue
            category = self.capture_review_type(item)
            if category in CRITICAL_TYPES:
                self._stamp_repair_group(table, selector, [item, *parts_by_owner.get(item["id"], [])], category)
        pending = [item for item in context if item["id"].lower() not in batch["known"]
                   and not is_confirmed(item.get("confirmed"))
                   and item.get("type") in (None, "", "observation", "fact")]
        pending.sort(key=lambda item: normalize_timestamp(item["createdAt"]), reverse=True)
        processed = skipped = covered = 0
        for start in range(0, len(pending), 50):
            chunk = pending[start:start + 50]
            found = self._metadata_rows_by_ids(selector, [item["id"] for item in chunk])
            if not found["complete"] and (found["rows"] or self._metadata_table() is not None
                                          or (self._metadata_path / "metadata.lance").exists()):
                return {"complete": False, "reason": "ambiguous-metadata", "processed": processed}
            metadata = {row["id"]: self._metadata_json(row) for row in found["rows"]}
            for item in chunk:
                details = metadata.get(item["id"], item)
                if (item["id"].lower() in batch["known"] or not reviewable_memory(details, now, automatic=True)
                        or (not can_use_for_automation(details) and details.get("type") != item.get("_heldType"))
                        or ("text" in details and details["text"] != item.get("content"))):
                    continue
                if item.get("chunkGroupId") and item.get("sourceTurnId"):
                    same_turn = [row for row in context if row.get("sourceTurnId") == item["sourceTurnId"]
                                 and row.get("sourceRole") == item.get("sourceRole")]
                    if item["id"] in find_covered_chunk_ids(same_turn):
                        self._classify_materialized_memory(
                            item, details, selector, critical_group_context=same_turn, batch=batch)
                        covered += 1
                        continue
                if processed >= options["maxCardsPerRun"]:
                    skipped += 1
                    continue
                category = self.capture_review_type(item, importance=details.get("importance"))
                if item.get("_heldType") and category != item["_heldType"]:
                    continue
                if not item.get("_heldType") and category in CRITICAL_TYPES and item.get("type") in ("observation", "fact"):
                    self._stamp_repair_group(table, selector, [item, *parts_by_owner.get(item["id"], [])], category)
                self._classify_materialized_memory(item, details, selector, batch=batch)
                processed += 1
        return {"processed": processed, "skippedCap": skipped, "skippedChunks": covered}

    def limit_critical_notifications(self, items, *, acl_bindings=None, scope_key=None):
        """Cap proactive delivery only. Never truncate the human review queue."""
        options = self._critical_settings()
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        if not options["enabled"] or not options["maxPerDay"] or selector.binding is None:
            return []
        try:
            ledger = self._critical_journal(selector)
            classified = {row["id"].lower(): row for row in self._critical_journal(selector, "critical-classification.jsonl")}
        except (OSError, ValueError):
            logging.getLogger(__name__).warning("Critical notification journal unavailable")
            return []
        available = options["maxPerDay"] - push_count(ledger, _utcnow(), options["timezone"], delivered=True)
        latest = {entry["id"].lower(): entry for entry in ledger}
        blocked = {str(key).lower() for key in self._conflicted_ids(selector)}
        now = _now_ms()
        pending = []
        for item in items:
            key = critical_id(item.get("id"))
            entry = latest.get(key, {})
            if (not key or key in blocked or entry.get("notifiedAt") or item.get("notifiedAt")
                    or entry.get("deliveryState") in ("sending", "unknown")
                    or entry.get("status", "pending_review") != "pending_review"
                    or classified.get(key, {}).get("classificationStatus") == "skipped"
                    or not self._critical_acl_matches(item, selector)
                    or not is_pending_critical_review(item)
                    or item.get("status") not in ("pending_review", "active")
                    or not reviewable_memory({**item, "status": "active"}, now, automatic=True)):
                continue
            blocked.add(key)
            pending.append(item)
        pending.sort(key=lambda row: normalize_timestamp(row.get("createdAt")), reverse=True)
        return pending[:max(0, available)]

    @serialized_memory_write
    def _classify_materialized_memory(self, record: dict[str, Any], metadata: dict[str, Any],
                                     selector: _ScopeSelector, *,
                                     critical_group_context: list[dict[str, Any]] | None = None,
                                     batch=None) -> None:
        """Classify an inserted memory at most once, including explicit repair."""
        options = batch["options"] if batch is not None else self._critical_settings()
        now = _now_ms()
        if (not options["enabled"] or not _row_matches_scope(record, selector)
                or not reviewable_memory(record, now, automatic=True)
                or not reviewable_memory(metadata, now, automatic=True)):
            return
        state_dir = self._scope_state_dir(selector)
        source_role = str(record.get("sourceRole") or "")
        held = is_pending_critical_review(record)
        immediate = batch is None
        if immediate:
            batch = self._critical_batch(selector, options)
        key = record["id"].lower()
        if key in batch["known"] or (not can_use_for_automation(record) and not held):
            return
        batch["known"].add(key)
        # A capture stamped before insertion is already waiting. A later repair
        # starts the response clock now, independently of the claim's validity.
        started = record.get("createdAt") if immediate and held else batch["stamp"]
        chunk_group = str(record.get("chunkGroupId") or "")
        source_turn = str(record.get("sourceTurnId") or "")
        critical = classify_critical(
            str(record.get("content") or ""),
            {**metadata, "type": "observation"} if held or record.get("_heldType") else metadata,
            source_role=source_role,
            status=str(record.get("status") or "active"),
        )
        if chunk_group and source_turn and critical_group_context is not None:
            same_scope = []
            if isinstance(critical_group_context, list):
                # Capture passes the complete planned role/group before its
                # sequential inserts begin. Validate provenance and scope;
                # without a plan, fail open rather than infer completeness
                # from the currently persisted prefix.
                same_scope = [row for row in critical_group_context
                              if isinstance(row, dict)
                              and _row_matches_scope(row, selector)
                              and str(row.get("status") or "active") == "active"
                              and not is_dream_card(row)
                              and str(row.get("sourceTurnId") or "") == source_turn
                              and str(row.get("sourceRole") or "") == source_role]
                plan_has_current = any(
                    str(row.get("id") or "") == str(record.get("id") or "")
                    and str(row.get("chunkGroupId") or "") == chunk_group
                    for row in same_scope
                )
                if not plan_has_current:
                    same_scope = []
            if str(record.get("id") or "") in find_covered_chunk_ids(same_scope):
                critical.update({
                    "eligible": False,
                    "reason": "covered_chunk",
                    "requiresReview": False,
                })
                critical["classificationStatus"] = "skipped"
        envelope = {
            "id": record["id"], "agentId": self.agent_id, "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings, "classifiedAt": batch["stamp"],
            "reviewStartedAt": started or batch["stamp"],
        }
        prior = batch["classifications"].get(key)
        if prior is None:
            self._append_jsonl(state_dir / "critical-classification.jsonl", {**envelope, **critical})
        elif prior.get("sourceRole") != source_role or prior.get("eligible") is not True:
            return
        if critical["eligible"]:
            allowed = self._critical_slot_available(selector, batch)
            self._append_jsonl(state_dir / "critical-push.jsonl", {
                **envelope, "importance": critical["importance"], "reason": critical["reason"],
                "sourceRole": source_role, "contentSuppressed": critical["suppressContent"],
                "status": "pending_review" if allowed else "budget_suppressed",
                "createdAt": batch["stamp"],
            })
            batch["used"] += int(allowed)

    @serialized_memory_write
    def propose_knowledge_promotions(
        self,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Create bounded, reviewable private KNOWLEDGE.md promotion proposals.

        This deliberately does not write KNOWLEDGE.md.  A control surface must
        present and explicitly confirm a proposal through
        :meth:`confirm_knowledge_promotion`.
        """
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        config = self.config.get("schicht15")
        config = config if isinstance(config, Mapping) else {}
        if not self.experience.enabled("schicht15", parity_feature_enabled(self.config, "schicht15"), promote=False):
            return {"proposed": [], "skipped": True, "reason": "disabled"}
        # KNOWLEDGE.md is a prompt-adjacent file.  Shared/workspace scopes must
        # never create one silently, even when the caller can read that scope.
        if selector.scope_type != "agent-private":
            return {"proposed": [], "skipped": True, "reason": "private-scope-required"}
        try:
            minimum = float(config.get("minImportance", 0.7))
        except (TypeError, ValueError):
            minimum = 0.7
        minimum = max(0.0, min(1.0, minimum))
        ledger_path = knowledge_path(self.data_dir, "state", self.agent_id, "knowledge-promotions.jsonl")
        try:
            ledger = read_knowledge_ledger(ledger_path)
        except (ValueError, OSError):
            return {"proposed": [], "skipped": True, "reason": "knowledge-ledger-unavailable"}
        metadata_rows = self._metadata_rows_for_scope(selector)
        pending_ids: list[str] = []
        selected_ids: set[str] = set()
        for item in self._latest_knowledge_events(ledger, selector).values():
            if item.get("status") != "pending":
                continue
            try:
                memory_id = safe_memory_id(str(item.get("memoryId") or ""))
            except ValueError:
                continue
            if memory_id not in selected_ids:
                selected_ids.add(memory_id)
                pending_ids.append(memory_id)
                if len(pending_ids) >= 100:
                    break
        source_ids = list(pending_ids)
        metadata_by_id = {}
        for row in metadata_rows:
            try:
                memory_id = safe_memory_id(str(row.get("id") or ""))
            except ValueError:
                continue
            # Never select an arbitrary verdict when two projections claim one ID.
            metadata_by_id[memory_id] = row if memory_id not in metadata_by_id else None
            if memory_id not in selected_ids:
                selected_ids.add(memory_id)
                source_ids.append(memory_id)
        source_lookup = self._knowledge_sources_by_ids(selector, source_ids[:100])
        ledger = self._retire_stale_knowledge_proposals(
            ledger_path, ledger, selector, source_lookup=source_lookup
        )
        maximum = self._bounded_int(config.get("maxPromotionsPerRun"), 3, 0, 3)
        if maximum == 0:
            return {"proposed": [], "skipped": True, "reason": "promotion-limit-disabled"}
        if self._recent_knowledge_promotions(ledger, selector) >= maximum:
            return {"proposed": [], "skipped": True, "reason": "promotion-window-limit"}
        latest = self._latest_knowledge_events(ledger, selector)
        known = {
            (str(item.get("memoryId") or ""), str(item.get("fingerprint") or ""), item.get("sourceProof"))
            for item in latest.values()
            if str(item.get("status") or "") in {"pending", "confirmed", "unverified"}
        }
        promoted = {}
        for item in latest.values():
            if item.get("status") == "confirmed" and item.get("sourceProof"):
                key = (item["fingerprint"], item["text"])
                promoted.setdefault(key, {})[item["memoryId"]] = item["sourceProof"]
        cognition = latest_neo_evidence(self, selector, "memory-cognition.jsonl")
        proposed: list[dict[str, Any]] = []
        # Bound each exact read, not the number of stale records that can
        # precede a valid card. Publish only after all selected pages succeed.
        for offset in range(0, len(source_ids), 100):
            if len(proposed) >= maximum:
                break
            ids = source_ids[offset:offset + 100]
            lookup = source_lookup if not offset else self._knowledge_sources_by_ids(selector, ids)
            if not lookup["complete"] or lookup["queriedIds"] != ids:
                return {"proposed": [], "skipped": True, "reason": "canonical-source-unavailable"}
            sources = {row["id"]: row for row in lookup["rows"]}
            for memory_id in ids:
                if len(proposed) >= maximum:
                    break
                row = metadata_by_id.get(memory_id)
                if row is None:
                    continue
                source = sources.get(memory_id)
                if source is None or self._knowledge_source_lifecycle(source) != "eligible":
                    continue
                metadata = self._metadata_json(row)
                candidate = self._canonical_knowledge_metadata(metadata, source)
                if is_invalidated(metadata) or not is_eligible(
                    candidate, cognition.get(memory_id, {}), minimum
                ):
                    continue
                text = str(source.get("content") or "").strip()
                category = str(source.get("type") or "")
                fingerprint = content_fingerprint(text, category, selector.scope_key)
                proof = knowledge_proof(self, selector, source, metadata)
                approved = promoted.get((fingerprint, text))
                if (not proof or len(text) > 2000 or (memory_id, fingerprint, proof) in known
                        or approved and self._has_approved_copy(selector, source, metadata, approved)):
                    continue
                proposal = {
                    "proposalId": str(uuid.uuid4()),
                    "memoryId": memory_id,
                    "fingerprint": fingerprint,
                    "sourceProof": proof,
                    "text": text[:2000],
                    "category": category,
                    "importance": metadata.get("importance"),
                    "agentId": self.agent_id,
                    "scopeKey": selector.scope_key,
                    "aclBindings": selector.acl_bindings,
                    "status": "pending",
                    "createdAt": _utcnow(),
                }
                known.add((memory_id, fingerprint, proof))
                proposed.append(proposal)
        for proposal in proposed:
            self._append_jsonl(ledger_path, proposal)
        return {"proposed": proposed, "skipped": False, "scopeKey": selector.scope_key}

    def _has_approved_copy(self, selector, source, metadata, approved):
        """Only a current, provably equivalent original can suppress a new proposal."""
        key = knowledge_duplicate_key(source, metadata)
        if key is None:
            return False
        ids = list(approved)
        for offset in range(0, len(ids), 100):
            batch = ids[offset:offset + 100]
            sources = self._knowledge_sources_by_ids(selector, batch)
            projections = self._metadata_rows_by_ids(selector, batch)
            if not sources["complete"] or not projections["complete"]:
                continue
            by_id = {item["id"]: self._metadata_json(item) for item in projections["rows"]}
            for row in sources["rows"]:
                original = by_id.get(row["id"])
                if (original and self._knowledge_source_lifecycle(row) == "eligible"
                        and not is_invalidated(original)
                        and knowledge_proof(self, selector, row, original) == approved[row["id"]]
                        and knowledge_duplicate_key(row, original) == key):
                    return True
        return False

    def confirm_knowledge_promotion(
        self,
        proposal_id: str,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Revalidate and confirm exactly one human-selected knowledge proposal."""
        try:
            proposal_id = str(uuid.UUID(str(proposal_id)))
        except (ValueError, TypeError, AttributeError) as error:
            raise ValueError("proposal id must be a UUID") from error
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        started = _utcnow()
        with writer_lock(self.data_dir):
            plan = self._knowledge_confirmation_plan(proposal_id, selector)
            if "confirmed" in plan:
                return plan
            if not plan["model"]:
                return self._commit_knowledge_confirmation(plan, started)
            settings = self.experience.knowledge_settings()
            cap = resolve_knowledge_budget(settings, self.agent_id)["cap"]
            fallbacks = resolve_knowledge_fallbacks(settings, self.agent_id)

        # A slow provider must not hold the shared writer lease. Recheck the
        # exact proposal, scope, canonical sources and file revision at commit.
        edit = prepare_knowledge_edit(
            plan["path"], plan["entries"], previous_digest=plan["previousDigest"],
            backend=self._llm_backend, cap=cap, fallback_models=fallbacks,
        )
        with writer_lock(self.data_dir):
            current = self._knowledge_confirmation_plan(proposal_id, selector)
            if "confirmed" in current:
                return current
            if current != plan:
                return {"confirmed": False, "reason": "proposal-stale"}
            if not edit["ok"]:
                reason = edit["reason"]
                if reason == "memories-not-in-result":
                    proposal = plan["proposal"]
                    failures = int(proposal.get("verifyFailures", 0)) + 1
                    self._append_jsonl(plan["ledger"], {
                        **proposal, "verifyFailures": failures,
                        "status": "unverified" if failures >= 3 else "pending",
                    })
                return {"confirmed": False, "reason": reason}
            return self._commit_knowledge_confirmation(plan, started, edit)

    def _commit_knowledge_confirmation(self, plan: dict, started: str, edit: dict | None = None) -> dict:
        """Write the private file before recording an accepted proposal."""
        write_confirmed_knowledge(plan["path"], plan["entries"], edit=edit)
        event = {**plan["proposal"], "status": "confirmed", "confirmedAt": started}
        if edit is not None:
            event["managedDigest"] = managed_digest(edit["body"], plan["entries"])
        self._append_jsonl(plan["ledger"], event)
        return {"confirmed": True, "proposalId": event["proposalId"], "memoryId": event["memoryId"]}

    def _knowledge_confirmation_plan(self, proposal_id: str, selector: _ScopeSelector) -> dict:
        """Build a scope-bound immutable comparison snapshot while holding the writer lease."""
        if selector.scope_type != "agent-private":
            return {"confirmed": False, "reason": "private-scope-required"}
        config = self.config.get("schicht15")
        config = config if isinstance(config, Mapping) else {}
        if not self.experience.enabled("schicht15", parity_feature_enabled(self.config, "schicht15"), promote=False):
            return {"confirmed": False, "reason": "disabled"}
        ledger_path = knowledge_path(self.data_dir, "state", self.agent_id, "knowledge-promotions.jsonl")
        try:
            ledger = read_knowledge_ledger(ledger_path)
        except (ValueError, OSError):
            return {"confirmed": False, "reason": "knowledge-ledger-unavailable"}
        latest = self._latest_knowledge_events(ledger, selector)
        proposal = latest.get(proposal_id)
        if proposal is not None and proposal.get("status") == "confirmed":
            return {"confirmed": True, "reason": "already-confirmed", "proposalId": proposal_id}
        if proposal is None or proposal.get("status") != "pending":
            return {"confirmed": False, "reason": "proposal-not-found"}
        maximum = self._bounded_int(config.get("maxPromotionsPerRun"), 3, 0, 3)
        if maximum == 0 or self._recent_knowledge_promotions(ledger, selector) >= maximum:
            return {"confirmed": False, "reason": "promotion-window-limit"}
        try:
            memory_id = safe_memory_id(str(proposal.get("memoryId") or ""))
        except ValueError:
            return {"confirmed": False, "reason": "memory-not-found"}
        lookup = self._metadata_rows_by_ids(selector, [memory_id])
        rows = lookup["rows"]
        if not lookup["complete"] or len(rows) != 1:
            return {"confirmed": False, "reason": "memory-not-found"}
        source_lookup = self._knowledge_sources_by_ids(selector, [memory_id])
        sources = source_lookup["rows"]
        if not source_lookup["complete"] or len(sources) != 1:
            return {"confirmed": False, "reason": "memory-not-found"}
        source = sources[0]
        lifecycle = self._knowledge_source_lifecycle(source)
        if lifecycle == "incomplete":
            return {"confirmed": False, "reason": "canonical-source-unavailable"}
        if lifecycle != "eligible":
            return {"confirmed": False, "reason": "proposal-stale"}
        metadata = self._metadata_json(rows[0])
        cognition = latest_neo_evidence(self, selector, "memory-cognition.jsonl")
        config = self.config.get("schicht15")
        config = config if isinstance(config, Mapping) else {}
        try:
            minimum = max(0.0, min(1.0, float(config.get("minImportance", 0.7))))
        except (TypeError, ValueError):
            minimum = 0.7
        candidate = self._canonical_knowledge_metadata(metadata, source)
        category = str(source.get("type") or "")
        text = str(source.get("content") or "").strip()
        fingerprint = content_fingerprint(text, category, selector.scope_key)
        proof = knowledge_proof(self, selector, source, metadata)
        if (
            not proof or proof != proposal.get("sourceProof") or is_invalidated(metadata)
            or not is_eligible(candidate, cognition.get(memory_id, {}), minimum)
            or fingerprint != proposal.get("fingerprint")
            or len(text) > 2000 or text != proposal.get("text")
        ):
            return {"confirmed": False, "reason": "proposal-stale"}
        model = config.get("llmIntegration") is True
        confirmed = [item for item in latest.values() if item.get("status") == "confirmed"]
        entries_by_memory: dict[str, dict[str, str]] = {}
        for item in [*confirmed, proposal]:
            key = str(item["memoryId"])
            if is_confidential(str(item["text"])):
                continue
            entries_by_memory.pop(key, None)
            entries_by_memory[key] = {"id": key, "text": " ".join(str(item["text"]).split())}
        entries = list(entries_by_memory.values())
        path = knowledge_path(self.data_dir, "profiles", self.agent_id, "workspace", "KNOWLEDGE.md")
        proofs = {item["memoryId"]: item.get("sourceProof") for item in confirmed}
        if not self._approved_knowledge_history(selector, entries[:-1], proofs=proofs):
            if model or path.exists():
                return {"confirmed": False, "reason": "canonical-source-unavailable"}
            # A missing private file is not permission to republish an old
            # journal. Only the current human-confirmed fact can start it.
            entries = entries[-1:]
        return {
            "path": path,
            "ledger": ledger_path, "proposal": proposal, "entries": entries, "model": model,
            "previousDigest": confirmed[-1].get("managedDigest", "") if confirmed else "",
        }

    def _approved_knowledge_history(self, selector: _ScopeSelector, entries: list[dict], *, proofs=None) -> bool:
        """Never transfer old ledger content after source retirement or a confidentiality change."""
        for offset in range(0, len(entries), 100):
            block = entries[offset:offset + 100]
            ids = [entry["id"] for entry in block]
            sources = self._knowledge_sources_by_ids(selector, ids)
            metadata = self._metadata_rows_by_ids(selector, ids)
            if not sources["complete"] or not metadata["complete"]:
                return False
            canonical = {row["id"]: row for row in sources["rows"]}
            projections = {row["id"]: self._metadata_json(row) for row in metadata["rows"]}
            for entry in block:
                source, meta = canonical.get(entry["id"]), projections.get(entry["id"])
                proof = knowledge_proof(self, selector, source, meta)
                if (not proof or (proofs and proofs.get(entry["id"]) not in (None, proof))
                        or self._knowledge_source_lifecycle(source) != "eligible"
                        or is_invalidated(meta) or source.get("type") not in ("fact", "decision")
                        or " ".join(str(source.get("content") or "").split()) != entry["text"]
                        or is_confidential(entry["text"], meta.get("sensitivity"))
                        or source.get("sensitivity") == "confidential"):
                    return False
        return True

    @staticmethod
    def _latest_knowledge_events(
        ledger: list[dict[str, Any]], selector: _ScopeSelector
    ) -> dict[str, dict[str, Any]]:
        """Select one latest, exact-scope event per proposal without rewriting history."""
        latest: dict[str, dict[str, Any]] = {}
        for item in ledger:
            proposal_id = str(item.get("proposalId") or "")
            if proposal_id and _row_matches_scope(item, selector) and matching_claims(item, selector):
                # Confirmation order, not proposal order, selects the newest
                # reviewed text when a source UUID has multiple revisions.
                latest.pop(proposal_id, None)
                latest[proposal_id] = item
        return latest

    def _retire_stale_knowledge_proposals(
        self,
        ledger_path: Path,
        ledger: list[dict[str, Any]],
        selector: _ScopeSelector,
        *,
        source_lookup: Mapping[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """Append stale events only after complete metadata and canonical lookups."""
        pending_by_memory: dict[str, list[dict[str, Any]]] = {}
        for proposal in self._latest_knowledge_events(ledger, selector).values():
            if proposal.get("status") != "pending":
                continue
            try:
                memory_id = safe_memory_id(str(proposal.get("memoryId") or ""))
            except ValueError:
                continue
            pending_by_memory.setdefault(memory_id, []).append(proposal)
        memory_ids = list(pending_by_memory)[:100]
        if not memory_ids:
            return ledger
        lookup = self._metadata_rows_by_ids(selector, memory_ids)
        if not lookup["complete"] or lookup["queriedIds"] != memory_ids:
            return ledger
        if source_lookup is None:
            source_lookup = self._knowledge_sources_by_ids(selector, memory_ids)
        source_queried = set(source_lookup.get("queriedIds") or [])
        if (
            source_lookup.get("complete") is not True
            or not set(memory_ids).issubset(source_queried)
        ):
            return ledger
        rows_by_id = {str(row.get("id") or ""): row for row in lookup["rows"]}
        sources_by_id = {
            str(row.get("id") or ""): row for row in source_lookup.get("rows") or []
        }
        appended: list[dict[str, Any]] = []
        for memory_id in memory_ids:
            row = rows_by_id.get(memory_id)
            source = sources_by_id.get(memory_id)
            canonical_fingerprint = ""
            proof = None
            source_lifecycle = (
                self._knowledge_source_lifecycle(source) if source is not None else ""
            )
            if row is None or source is None:
                lifecycle_reason = "missing"
            elif source_lifecycle == "incomplete":
                continue
            elif (
                is_invalidated(self._metadata_json(row))
                or source_lifecycle == "inactive"
            ):
                lifecycle_reason = "invalidated"
            else:
                canonical_fingerprint = content_fingerprint(
                    str(source.get("content") or "").strip(),
                    str(source.get("type") or ""),
                    selector.scope_key,
                )
                proof = knowledge_proof(self, selector, source, self._metadata_json(row))
                lifecycle_reason = ""
            for proposal in pending_by_memory[memory_id]:
                reason = lifecycle_reason or (
                    "changed"
                    if str(proposal.get("fingerprint") or "") != canonical_fingerprint
                    or (proof and proposal.get("sourceProof") != proof)
                    else ""
                )
                if not reason:
                    continue
                event = {**proposal, "status": "stale", "reason": reason, "staleAt": _utcnow()}
                self._append_jsonl(ledger_path, event)
                appended.append(event)
        return [*ledger, *appended]

    @staticmethod
    def _recent_knowledge_promotions(ledger, selector) -> int:
        """Count unique daily confirmations with 90 minutes of DST and schedule grace."""
        now = time.time()
        recent = set()
        for item in Plur1busDomain._latest_knowledge_events(ledger, selector).values():
            if item.get("status") != "confirmed":
                continue
            try:
                stamp = datetime.fromisoformat(str(item.get("confirmedAt") or "").replace("Z", "+00:00"))
                if stamp.tzinfo is not None and now - (86_400 - 5_400) < stamp.timestamp() <= now:
                    recent.add(str(item.get("proposalId") or item.get("memoryId")))
            except (ValueError, TypeError, OverflowError):
                continue  # Legacy entries without timestamps remain lifetime dedup only.
        return len(recent)

    def contradiction_context(self, rows: list[dict[str, Any]], *, acl_bindings: Any = None) -> str:
        """Disclose only pairs whose two cards already passed this recall's gates."""
        config = self.config.get("contradictionDisclosure") or {}
        if not self.experience.enabled("contradictionDisclosure", config.get("enabled") is not False, promote=False):
            return ""
        selector = self._scope_for_rows(rows, acl_bindings=acl_bindings)
        if selector is None:
            return ""
        scoped = {str(row.get("id") or ""): row for row in self._filter_rows(rows, selector)
                  if not is_withheld_from_recall(row) and is_entry_live(row, _now_ms())}
        if len(scoped) < 2:
            return ""
        latest = self._latest_conflicts(selector)
        from .contradiction_disclosure import format_contradiction
        for (new, old), item in reversed(list(latest.items())):
            if new in scoped and old in scoped and item.get("status") == "requires_review":
                return format_contradiction(scoped[new], scoped[old])
        return ""

    def recall_overlay(
        self,
        query: str,
        rows: list[dict[str, Any]],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        recall_mood: Callable[[], dict] | None = None,
    ) -> str:
        """Build an additive explainability and continuity block after normal recall."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_for_rows(
            rows, acl_bindings=acl_bindings, scope_key=scope_key
        )
        rows = self._filter_rows(rows, selector) if selector is not None else []
        now = _now_ms()
        rows = [row for row in rows if visible_overlay_row(row, selector, now)]
        if not rows or not self._feature_enabled("continuityEngine"):
            return ""
        analysis = analyze_text(query)
        distances = [value for row in rows if (value := evidence_score(row.get("_distance"))) is not None]
        confidence = (
            max(0.0, min(1.0, 1.0 - min(distances)))
            if distances
            else 0.5
        )
        recalled_ids = {str(row.get("id") or "") for row in rows}
        contradictions = [
            item
            for item in self._latest_conflicts(selector).values()
            if (self.config.get("contradictionDisclosure") or {}).get("enabled") is not False
            and item.get("status") in {None, "requires_review"}
            and (str(item.get("newMemoryId") or "") in recalled_ids
            or str(item.get("existingMemoryId") or "") in recalled_ids
            )
        ][-3:]
        open_threads = []
        if analysis["continuationSignal"] or analysis["question"]:
            latest = latest_neo_evidence(self, selector, "open-threads.jsonl")
            open_threads = [
                str(item.get("text") or "")
                for item in latest.values()
                if visible_thread(item, selector, now)
            ][-3:]
        payload = {
            "confidence": round(confidence, 4),
            "recalledMemoryIds": sorted(recalled_ids),
            "reviewRequiredIds": sorted(
                {str(row["id"]) for row in rows if row.get("id") and not can_use_for_automation(row)}
                | {key for item in contradictions if item.get("status") == "requires_review"
                   for key in (item.get("existingMemoryId"), item.get("newMemoryId")) if key in recalled_ids}
            ),
            "temporalContext": analysis["temporal"],
            "openThreads": open_threads,
            "contradictionsRequireReview": [
                {
                    "newMemoryId": item.get("newMemoryId") if item.get("newMemoryId") in recalled_ids else None,
                    "existingMemoryId": item.get("existingMemoryId") if item.get("existingMemoryId") in recalled_ids else None,
                    "score": evidence_score(item.get("score")),
                }
                for item in contradictions
            ],
            "additiveOnly": True,
            "mood": (recall_mood or self._mood.state)() if selector.scope_type == "agent-private" else {},
        }
        return (
            "<memory-meta-cognition>\n"
            + json.dumps(payload, ensure_ascii=False, indent=2)
            + "\n</memory-meta-cognition>"
        )

    def explain_recall(
        self,
        rows: list[dict[str, Any]],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> str:
        """Render a bounded per-result score and provenance explanation."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_for_rows(
            rows, acl_bindings=acl_bindings, scope_key=scope_key
        )
        rows = self._filter_rows(rows, selector) if selector is not None else []
        now = _now_ms()
        rows = [row for row in rows if visible_overlay_row(row, selector, now)]
        explanations = []
        for rank, row in enumerate(rows, start=1):
            distance = evidence_score(row.get("_distance"))
            vector_score = (
                round(max(0.0, min(1.0, 1.0 - float(distance))), 4)
                if distance is not None
                else None
            )
            rerank_score = next(
                (
                    evidence_score(row.get(key))
                    for key in (
                        "_rerank_score",
                        "rerankScore",
                        "relevance_score",
                        "score",
                    )
                    if row.get(key) is not None
                ),
                None,
            )
            explanations.append({
                "rank": rank,
                "id": row.get("id"),
                "vectorScore": vector_score,
                "rerankScore": rerank_score,
                "status": row.get("status") if row.get("status") in ("active", "conflict", "disputed") else None,
                "sourceRole": row.get("sourceRole") if row.get("sourceRole") in (
                    "user", "assistant", "tool", "merge", "correction", "obsidian", "note"
                ) else None,
                "scope": selector.scope_type,
                "boostedAdditively": rank > 5,
            })
        return (
            "<memory-recall-explain>\n"
            + json.dumps(
                {"results": explanations, "decisionTraceBounded": True},
                ensure_ascii=False,
                indent=2,
            )
            + "\n</memory-recall-explain>"
        )

    def boost_recall(
        self,
        rows: list[dict[str, Any]],
        table: Any,
        limit: int,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        session_id: str | None = None,
        reactivation_trigger: str | None = None,
        reactivation_substantive: bool = False,
        reactivation_query: str = "",
        include_graph_lens: bool = True,
        include_reactivation: bool = True,
        defer_reactivation: bool = False,
    ) -> list[dict[str, Any]]:
        """Append graph, semantic-lens, and reactivation candidates after base recall."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_for_rows(
            rows, acl_bindings=acl_bindings, scope_key=scope_key
        )
        if selector is None:
            return []
        rows = self._filter_rows(rows, selector)
        if not rows:
            return rows
        seen = {str(row.get("id") or "") for row in rows}
        disputed = self._conflicted_ids(selector)
        seeds = {str(row["id"]) for row in rows if row.get("id") and row.get("id") not in disputed
                 and can_use_for_automation(row) and is_entry_live(row, _now_ms())}
        if not seeds:
            return rows
        graph_ids = self._graph_neighbor_ids(seeds, acl_bindings=selector.acl_bindings) if include_graph_lens else set()
        lens_ids: set[str] = set()
        lens_deadline: float | None = None
        # The lens adds scoped candidates within the existing recall budget.
        if include_graph_lens and self.experience.enabled("semanticLens", parity_feature_enabled(self.config, "semanticLens"), promote=False):
            lens_cfg = self._lens_config()
            lens_budget_ms = self._bounded_int(lens_cfg.get("timeoutMs"), 50, 1, 50)
            lens_deadline = time.monotonic() + lens_budget_ms / 1000
            lens_ids.update(
                self._semantic_lens_ids(seeds, acl_bindings=selector.acl_bindings)
            )
        reactivation_ids: set[str] = set()
        reactivation_deadline: float | None = None
        reactivation_cfg = self.config.get("conversationReactivationRecall")
        reactivation_cfg = reactivation_cfg if isinstance(reactivation_cfg, Mapping) else {}
        session_key = self._session_key(session_id)
        now = _now_ms()
        trigger = str(reactivation_trigger or "").strip().lower()
        crr_enabled = include_reactivation and self.experience.enabled("conversationReactivationRecall", parity_feature_enabled(self.config, "conversationReactivationRecall"), promote=False)
        if session_key:
            session_key = hashlib.sha256(f"{selector.scope_key}:{session_key}".encode()).hexdigest()
        query = str(reactivation_query or "").strip().lower()
        continuation = any(signal in query for signal in (
            "weiter", "was war der stand", "zurück", "was fehlt noch", "continue",
            "where were we", "back to", "status", "was ist der stand", "return to", "pick up", "resume",
        ))
        substantive = reactivation_substantive is True or len(query) >= 5
        valid_triggers = {"idle", "continuation", "first_substantive", "post_compaction"}
        should_reactivate = False
        signal = None
        if crr_enabled and session_key:
            with self._lock:
                state = dict(self._reactivation_sessions.get(session_key, {}))
                idle_ms = self._bounded_int(reactivation_cfg.get("idleThresholdMinutes"), 45, 1, 10080) * 60_000
                cooldown_ms = self._bounded_int(reactivation_cfg.get("cooldownMinutes"), 30, 0, 10080) * 60_000
                if not trigger and (substantive or continuation):
                    if state.get("pendingCompaction"):
                        trigger = "post_compaction"
                    elif continuation:
                        trigger = "continuation"
                    elif not state.get("seenSubstantive"):
                        trigger = "first_substantive"
                    elif state.get("lastRecallMs") and now - state["lastRecallMs"] >= idle_ms:
                        trigger = "idle"
                should_reactivate = trigger in valid_triggers and (
                    not state.get("lastAttemptMs") or now - state["lastAttemptMs"] >= cooldown_ms
                )
                if should_reactivate and defer_reactivation:
                    # A prefetch may be discarded, trimmed, or complete after the
                    # user switched profiles. Carry an opaque, scope-bound token.
                    signal = (session_key, now, state.get("pendingCompaction"), substantive)
                else:
                    state["lastRecallMs"] = now
                    if substantive:
                        state["seenSubstantive"] = 1
                    if should_reactivate:
                        state["lastAttemptMs"] = now
                        state.pop("pendingCompaction", None)
                    self._save_reactivation_state(session_key, state)
        if should_reactivate:
            reactivation_budget_ms = self._bounded_int(
                reactivation_cfg.get("timeoutMs"), 250, 1, 250
            )
            reactivation_deadline = time.monotonic() + reactivation_budget_ms / 1000
            reactivation_ids.update(
                self._reactivation_ids(
                    seeds,
                    acl_bindings=selector.acl_bindings,
                    max_candidates=self._bounded_int(
                        reactivation_cfg.get("maxReactivationMemories"), 3, 1, 3
                    ),
                    deadline=reactivation_deadline,
                )
            )
        hydrated = self._hydrate_ids(
            table, graph_ids - seen, max(0, limit - len(rows)),
            acl_bindings=selector.acl_bindings,
        )
        remaining = max(0, limit - len(rows) - len(hydrated))
        if remaining and lens_ids and lens_deadline is not None:
            hydrated.extend(self._hydrate_ids(
                table, lens_ids - seen - {str(row.get("id") or "") for row in hydrated},
                remaining, acl_bindings=selector.acl_bindings, deadline=lens_deadline,
            ))
        remaining = max(0, limit - len(rows) - len(hydrated))
        if remaining and reactivation_ids:
            additions = self._hydrate_ids(
                table,
                reactivation_ids - seen - {str(row.get("id") or "") for row in hydrated},
                remaining, acl_bindings=selector.acl_bindings,
                deadline=reactivation_deadline,
            )
            if signal is not None:
                additions = [dict(row, _reactivationReceipt=signal) for row in additions]
            hydrated.extend(additions)
        return rows + hydrated

    def acknowledge_reactivation(self, signal):
        """Consume the exact in-memory trigger only once its row was delivered."""
        session_key, started, pending, substantive = signal
        with self._lock:
            state = dict(self._reactivation_sessions.get(session_key, {}))
            if state.get("lastAttemptMs", 0) > started:
                return
            now = _now_ms()
            state.update(lastAttemptMs=now, lastRecallMs=now)
            if substantive:
                state["seenSubstantive"] = 1
            if state.get("pendingCompaction") == pending:
                state.pop("pendingCompaction", None)
            self._save_reactivation_state(session_key, state)

    def record_feedback(
        self,
        memory_id: str,
        feedback: str,
        query: str = "",
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Record useful, irrelevant, or incorrect feedback for later dynamics jobs."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        card_id = safe_memory_id(memory_id)
        normalized = str(feedback).strip().lower()
        if normalized not in {"useful", "irrelevant", "incorrect"}:
            raise ValueError("feedback must be useful, irrelevant, or incorrect")
        entry = {
            "id": str(uuid.uuid4()),
            "agentId": self.agent_id,
            "memoryId": card_id,
            "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings,
            "feedback": normalized,
            "queryHash": hashlib.sha256(query.encode("utf-8")).hexdigest() if query else "",
            "createdAt": _utcnow(),
        }
        workspace_dir = self._scope_workspace_dir(selector)
        self._append_jsonl(
            workspace_dir / ".adaptive-learning" / "feedback-log.jsonl",
            entry,
        )
        return entry

    @serialized_memory_write
    def share_memory(
        self,
        table: Any,
        memory_id: str,
        *,
        principal: SharedPrincipal | None = None,
        user_scope: bool = False,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Publish an explicit card copy to the local shared-memory pool."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        card_id = safe_memory_id(memory_id)
        if (not self._knowledge_writer_identity
                or self._knowledge_writer_identity != self._current_knowledge_writer_identity()):
            raise ValueError("shared source writer changed")
        rows = table.search().where(
            f"id = '{card_id}' AND {selector.where()}"
        ).limit(2).to_list()
        if len(rows) != 1 or rows[0].get("status") != "active" or rows[0].get("id") != card_id:
            raise ValueError("memory not found, inactive or ambiguous")
        rows = self._automation_rows(rows, selector)
        if not rows:
            raise ValueError("memory not found or inactive")
        card = rows[0]
        store = SharedPoolStore(
            self.data_dir,
            principal or SharedPrincipal(workspace=self.agent_id),
        )
        return store.copy(
            card,
            source_agent=self.agent_id,
            user_scope=user_scope,
            embedding_fingerprint=self._embedding_fingerprint,
        )

    def due_reminders(
        self,
        now_ms: int | None = None,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> list[dict[str, Any]]:
        """Return active reminder cards whose due timestamp has passed."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        now = now_ms if now_ms is not None else _now_ms()
        return self._reminder_cards(selector, now, uncertain=False)

    def uncertain_reminders(self, *, acl_bindings=None, scope_key=None):
        """Report unresolved deliveries without re-offering them for dispatch."""
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        return self._reminder_cards(selector, _now_ms(), uncertain=True)

    def _reminder_cards(self, selector, now, *, uncertain):
        cards = []
        memories = None
        statuses = {"delivery-unknown"} if uncertain else {"", "scheduled", "pending"}
        for row in self._metadata_rows_for_scope(selector):
            metadata = self._metadata_json(row)
            remind_at = reminder_store.reminder_time(metadata)
            status = str(metadata.get("reminderStatus") or "")
            if not 0 < remind_at <= now or status not in statuses:
                continue
            if memories is None:
                memories = reminder_store.card_table(self)
            if not reminder_store.eligible_card(self, selector, row, metadata, now, memories=memories):
                continue
            card = {"id": row["id"], "remindAt": remind_at, "status": status or "pending"}
            if uncertain:
                card["mayStillArrive"] = True
            else:
                card.update({
                    "private": selector.scope_type == "agent-private",
                    "reminderKey": reminder_store.schedule_key(row, metadata),
                    "text": metadata.get("reminderText") or metadata.get("text") or metadata.get("content") or "",
                })
            cards.append(card)
        return sorted(cards, key=lambda item: (item["remindAt"], item["id"]))

    @serialized_memory_write
    def create_reminder(
        self,
        memory_id: str,
        due_at: str | int,
        *,
        text: str | None = None,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Schedule one existing scoped card at an explicit absolute instant."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        return self._schedule_reminder(selector, memory_id, due_at, text)

    def _schedule_reminder(self, selector, memory_id, due_at, text, *, proposal=None):
        memory_id = safe_memory_id(memory_id)
        due_ms = self._parse_absolute_due_at(due_at)
        now = _now_ms()
        if due_ms <= now:
            raise ValueError("reminder due time must be in the future")
        if due_ms > now + HORIZON_MS:
            raise ValueError("reminder due time is too far in the future")
        if text is not None:
            text = str(text).strip()
            if not text or len(text) > 1000:
                raise ValueError("reminder text must contain 1 to 1000 characters")
        table = self._metadata_table()
        if table is None:
            return {"created": False, "reason": "metadata-table-unavailable"}
        target = reminder_store.reminder_target(self, selector, memory_id, now)
        if not target:
            return {"created": False, "reason": "not-found", "id": memory_id}
        row, metadata = target
        reminder_text = text if text is not None else str(
            metadata.get("text") or metadata.get("content") or ""
        ).strip()
        if not reminder_text:
            return {"created": False, "reason": "empty-reminder-text", "id": memory_id}
        # Repeating the same words, card and time is still a different schedule.
        reminder_key = uuid.uuid4().hex
        for key in ("reminderAttemptId", "reminderAttemptedAt", "remindedAt", "acknowledgedAt",
                    "cancelledAt", "reminderMayStillArrive", "reminderProposalId"):
            metadata.pop(key, None)
        metadata.update({
            "remindAt": due_ms,
            "reminderStatus": "scheduled",
            "reminderKey": reminder_key,
            "reminderText": reminder_text,
            "reminderCreatedAt": now,
            "reminderBinding": selector.acl_bindings,
            "reminderRoute": reminder_store.route_stamp(self),
        })
        dispatch = reminder_store.ledger_path(self, selector)
        if proposal is not None:
            # Consume before the first possible card write. A crash after the
            # write must never let one confirmation schedule a second card.
            metadata["reminderProposalId"] = proposal["proposalId"]
            self._append_jsonl(reminder_store.ledger_path(self, selector, proposals=True), {
                **proposal, "status": "confirming", "memoryId": memory_id,
                "reminderKey": reminder_key, "claimedAt": _utcnow(),
            })
        if not reminder_store.update_card(table, row, metadata):
            return {"created": False, "reason": "card-changed", "id": memory_id}
        event = {
            "id": memory_id,
            "agentId": self.agent_id,
            "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings,
            "remindAt": due_ms,
            "reminderKey": reminder_key,
            "createdAt": _utcnow(),
        }
        self._append_jsonl(dispatch, {"action": "create", **event})
        return {"created": True, **event}

    @serialized_memory_write
    def extract_reminder_proposals(
        self,
        user: str,
        assistant: str,
        session_id: str,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
    ) -> dict[str, Any]:
        """Read a private user request into a pending proposal. Never schedule here."""
        if not reminder_detection_enabled(self.config):
            return {"proposed": [], "reason": "disabled"}
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        if not reminder_store.private_source(self, selector):
            return {"proposed": [], "reason": "private-scope-required"}
        now = _now_ms()
        capture_id, reference = capture_reference(now)
        options = self.config.get("reminders", {})
        zone = options.get("timezone") or self.config.get("timezone") or "Europe/Berlin"
        request = parse_reminder_request(user, now_ms=reference, zone=zone)
        if not request or (request.due_at is not None and request.due_at <= now):
            return {"proposed": [], "reason": "no-clear-request"}
        # Retain the direct API's old idempotency key. Real captures have exact
        # durable identities, including two different turns with the same words.
        material = (session_id + "\n" + user + "\n" + assistant) if not capture_id else capture_id
        digest = hashlib.sha256(material.encode("utf-8")).hexdigest()
        path = reminder_store.ledger_path(self, selector, proposals=True)
        if any(item.get("digest") == digest and item.get("aclBindings") == selector.acl_bindings
               for item in reminder_store.proposal_rows(path)):
            return {"proposed": [], "reason": "duplicate-turn"}
        proposals = []
        for value in proposal_values(self, request):
            if not isinstance(value, Mapping):
                continue
            text = value.get("text")
            if not isinstance(text, str) or not 0 < len(text.strip()) <= 1000:
                continue
            try:
                due_ms = self._parse_absolute_due_at(value.get("dueAt"))
            except ValueError:
                continue
            if not _now_ms() < due_ms <= now + HORIZON_MS:
                continue
            proposal = {
                "proposalId": str(uuid.uuid4()), "agentId": self.agent_id,
                "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
                "sessionIdHash": hashlib.sha256(session_id.encode("utf-8")).hexdigest(),
                "digest": digest, "text": text.strip(), "dueAt": due_ms,
                "reminderRoute": reminder_store.route_stamp(self),
                "status": "pending-confirmation", "createdAt": _utcnow(),
            }
            self._append_jsonl(path, proposal)
            proposals.append(proposal)
        return {"proposed": proposals, "reason": "ok"}

    def pending_reminder_proposals(self, *, acl_bindings=None, scope_key=None):
        """Expose only pending, unexpired suggestions belonging to this exact owner."""
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        rows = reminder_store.pending(self, selector, _now_ms())
        return [reminder_store.review_fields(row) for row in sorted(rows.values(), key=lambda item: item["dueAt"])]

    @serialized_memory_write
    def cancel_reminder_proposal(self, proposal_id, *, expected=None, acl_bindings=None, scope_key=None):
        """Close a private proposal without creating or modifying a memory card."""
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        proposal = reminder_store.pending(self, selector, _now_ms()).get(str(uuid.UUID(str(proposal_id))))
        if not proposal or (expected is not None and expected != reminder_store.review_fields(proposal)):
            return {"cancelled": False, "reason": "proposal-not-found"}
        self._append_jsonl(reminder_store.ledger_path(self, selector, proposals=True),
                           {**proposal, "status": "cancelled", "cancelledAt": _utcnow()})
        return {"cancelled": True, "proposalId": proposal["proposalId"]}

    @serialized_memory_write
    def confirm_reminder_proposal(
        self,
        proposal_id: str,
        memory_id: str,
        *,
        expected: Mapping[str, Any] | None = None,
        acl_bindings: Any = None,
        scope_key: str | None = None,
    ) -> dict[str, Any]:
        """Confirm one pending proposal against an existing scoped memory card."""
        try:
            proposal_id = str(uuid.UUID(str(proposal_id)))
        except (ValueError, TypeError, AttributeError) as error:
            raise ValueError("proposal id must be a UUID") from error
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        proposal = reminder_store.pending(self, selector, _now_ms()).get(proposal_id)
        if not proposal or (expected is not None and expected != reminder_store.review_fields(proposal)):
            return {"created": False, "reason": "proposal-not-found"}
        result = self._schedule_reminder(selector, memory_id, proposal["dueAt"], proposal["text"], proposal=proposal)
        if result.get("created"):
            self._append_jsonl(reminder_store.ledger_path(self, selector, proposals=True), {
                **proposal, "status": "confirmed", "confirmedAt": _utcnow(),
                "memoryId": result["id"], "reminderKey": result["reminderKey"],
            })
        return result

    @staticmethod
    def _parse_absolute_due_at(value: str | int) -> int:
        """Parse a timezone-qualified ISO instant or an epoch-millisecond integer."""
        if isinstance(value, bool):
            raise ValueError("reminder due time must be an absolute instant")
        if isinstance(value, int):
            if value <= 0:
                raise ValueError("reminder due time must be a positive epoch millisecond")
            return value
        raw = str(value or "").strip()
        if not raw or len(raw) > 64:
            raise ValueError("reminder due time must be an absolute ISO-8601 instant")
        if raw.isdecimal():
            try:
                epoch_ms = int(raw)
            except ValueError as error:  # pragma: no cover - guarded by isdecimal
                raise ValueError("invalid epoch millisecond") from error
            if epoch_ms <= 0:
                raise ValueError("reminder due time must be a positive epoch millisecond")
            return epoch_ms
        try:
            instant = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError as error:
            raise ValueError("reminder due time must be an ISO-8601 instant") from error
        if instant.tzinfo is None or instant.utcoffset() is None:
            raise ValueError("reminder due time must include a timezone offset")
        return int(instant.timestamp() * 1000)

    def obsidian_candidates(
        self,
        limit: int = 100,
        *,
        import_config: dict | None = None,
        rejected: frozenset[str] = frozenset(),
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> list[dict[str, str]]:
        """Return changed Markdown notes for an explicit bidirectional sync."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        from .obsidian_sync import changed_notes, read_import_hashes
        previous = read_import_hashes(self.data_dir, self._scope_state_dir(selector))
        config = self.config.get("obsidianBridge") if import_config is None else import_config
        return changed_notes(self._scope_workspace_dir(selector), previous, limit, config=config,
                             agent_id=self.agent_id, rejected=rejected)

    def mark_obsidian_synced(
        self,
        candidates: list[dict[str, str]],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> None:
        """Commit successful Markdown import hashes atomically."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        from .obsidian_sync import acknowledge_imports
        acknowledge_imports(self.data_dir, self._scope_state_dir(selector), candidates, _utcnow())

    def _lens_config(self):
        section = self.config.get("semanticLens")
        recall = self.config.get("recall")
        if section is None and isinstance(recall, Mapping):
            section = recall.get("semanticLens")
        return section if isinstance(section, Mapping) else {}

    @staticmethod
    def _build_ann(table):
        try:
            table.create_index(metric="cosine", vector_column_name="vector", replace=True)
            return "created"
        except Exception as error:
            return f"failed:{type(error).__name__}"

    def _refresh_private_indexes(self, table):
        enabled = self.experience.enabled("semanticLens", parity_feature_enabled(self.config, "semanticLens"),
                                          promote=False)
        lens = {"written": False, "complete": True, "reason": "disabled"}
        options = vault_options(self.config, self.agent_id, self.workspace_dir, "semanticDiscovery",
                                level=self.experience.level())
        vault = {"written": False, "errors": 0}
        settings = None
        if options:
            links = self.config["obsidianBridge"].get("graphLinks", {})
            threshold = options.get("threshold", links.get("semanticThreshold", 0.78))
            if type(threshold) not in (int, float) or not 0 <= threshold <= 1:
                vault.update(errors=1, reason="invalid-threshold")
            else:
                settings = {"threshold": threshold,
                            "maxLinksPerRecord": self._bounded_int(options.get("maxLinksPerRecord"), 5, 1, 50)}
        if enabled or settings:
            budget = self._bounded_int(self._lens_config().get("maxPerRun"), 500, 1, 100_000)
            if settings:
                budget = min(budget, self._bounded_int(options.get("maxPerRun"), 500, 1, 100_000))
            try:
                lens = self._agent_lens.refresh(table, budget, discovery=settings, publish_lens=enabled)
                vault = lens.pop("vaultLinks", vault)
            except Exception as error:
                logging.getLogger(__name__).warning("private lens refresh failed (%s)", type(error).__name__)
                lens = {"written": False, "complete": False, "errors": 1, "reason": type(error).__name__}
        result = {
            "graphEdges": lens.get("edges", 0), "communities": lens.get("communities", 0),
            "linkedMemories": lens.get("linkedMemories", 0), "generatedAt": _utcnow(),
            "privateLens": lens, "vaultLinks": vault, "complete": lens["complete"] and not vault["errors"],
            "annIndex": self._build_ann(table) if lens["complete"] else "deferred",
        }
        self._write_json(self.state_dir / "index-rebuild.json", result)
        return result

    def rebuild_indexes(
        self,
        table: Any,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Prefer the private vector index. Preserve the scoped, graph-only export API."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        if selector.scope_type == "agent-private" and callable(getattr(table, "search", None)):
            return self._refresh_private_indexes(table)
        neo_dir = self._scope_neo_dir(selector)
        workspace_dir = self._scope_workspace_dir(selector)
        state_dir = self._scope_state_dir(selector)
        edges = [
            edge
            for edge in self._scoped_jsonl(
                self.neo_dir,
                neo_dir,
                "memory-graph.jsonl",
                selector,
            )
            if _row_matches_scope(edge, selector)
        ]
        adjacency: dict[str, set[str]] = {}
        for edge in edges:
            source = str(edge.get("source") or "")
            target = str(edge.get("target") or "")
            if not source or not target:
                continue
            adjacency.setdefault(source, set()).add(target)
            if not edge.get("directed"):
                adjacency.setdefault(target, set()).add(source)
        visited = set()
        communities: dict[str, dict[str, Any]] = {}
        memory_to_community: dict[str, str] = {}
        for seed in adjacency:
            if seed in visited:
                continue
            stack = [seed]
            members = []
            while stack and len(members) < 5000:
                current = stack.pop()
                if current in visited:
                    continue
                visited.add(current)
                members.append(current)
                stack.extend(adjacency.get(current, set()) - visited)
            community_id = "c-" + hashlib.sha256("|".join(sorted(members)).encode("utf-8")).hexdigest()[:12]
            communities[community_id] = {"memoryIds": members, "size": len(members)}
            for memory_id in members:
                memory_to_community[memory_id] = community_id
        from .obsidian_mirrors import publish_scoped_graph
        vault = {"written": False, "errors": 0}
        if obsidian_writes_enabled(self.config):
            try:
                vault = publish_scoped_graph(self.data_dir, workspace_dir, selector, adjacency,
                                             memory_to_community, communities, _utcnow())
            except (ValueError, OSError) as error:
                logging.getLogger(__name__).warning("scoped graph export failed (%s)", type(error).__name__)
                vault = {"written": False, "errors": 1, "reason": type(error).__name__}
        ann_status = self._build_ann(table)
        result = {
            "graphEdges": len(edges),
            "communities": len(communities),
            "linkedMemories": len(adjacency),
            "annIndex": ann_status,
            "vaultLinks": vault, "complete": not vault["errors"],
            "generatedAt": _utcnow(),
        }
        self._write_json(state_dir / "index-rebuild.json", result)
        return result

    @serialized_memory_write
    def run_scheduled_dreaming(
        self, table: Any, max_memories: int = 12, *, now: datetime | None = None,
        acl_bindings: Any = None, scope_key: str | None = None, aclBindings: Any = None, scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Run one resumable, prior-local-week page for precisely one owner."""
        from .weekly_rem import run
        selector = self._scope_selector(
            acl_bindings=aclBindings if aclBindings is not None else acl_bindings,
            scope_key=scopeKey if scopeKey is not None else scope_key,
        )
        return run(self, table, selector, max_memories, now=now, render=self._render_rem)

    @serialized_memory_write
    def run_dreaming(
        self,
        table: Any,
        max_memories: int = 12,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Create a bounded, non-destructive manual REM dream from active memories."""
        from .dream_records import partition_key, public_rem_rows
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        job = "rem-dream"
        if acl_bindings is not None or self.config.get("_hermesProfile") or self.config.get("_hermesThreadId"):
            job += "-" + partition_key(self.config, selector.acl_bindings)
        rows, page = self._job_page(
            table, selector, job=job, where_suffix=" AND status = 'active'", page_size=min(128, int(max_memories)),
        )
        rows = public_rem_rows(self, selector, self._automation_rows(rows, selector))
        dream = self._render_rem(rows, selector, datetime.now(timezone.utc), page=page)
        if not dream.get("reason"):
            self._commit_job_page(page)
        return dream

    def _render_rem(self, rows, selector, now, *, page, week=None):
        """Keep one reproducible identity per page before writing its diary and echo."""
        from .dream_records import digest, partition_key, record_id, safe_text
        from .weekly_rem import persist

        dream = build_rem_dream(
            rows, self.agent_id, acl_bindings=selector.acl_bindings, scope_key=selector.scope_key,
        )
        partition = partition_key(self.config, selector.acl_bindings)
        key = digest([week, [(row.get("id"), row.get("content")) for row in rows]])
        dream.update({
            "id": record_id("rem", partition, key),
            "createdAt": now.isoformat(),
            "partition": partition,
            "visibility": {
                "scope": selector.scope_type,
                "agentId": self.agent_id,
                "workspaceIdentity": str(selector.acl_bindings.get("workspaceIdentity") or ""),
                "ownerUserId": str(selector.acl_bindings.get("userId") or ""),
            },
            "selected": page["selected"], "planned": 1 if rows else 0, "persisted": 0,
            "executed": 0, "complete": page["complete"], "truncated": page["truncated"],
            "nextCursor": page["nextCursor"],
        })
        if week:
            dream["weekOf"] = week
        if not rows:
            return dream
        config = self.config.get("dreaming")
        narrative = config.get("narrative") if isinstance(config, Mapping) else None
        if isinstance(narrative, Mapping) and narrative.get("enabled") is False:
            dream["narrative"] = ""
        elif not safe_text(dream.get("narrative")):
            return {**dream, "complete": False, "reason": "narrative-unavailable"}
        return persist(
            self, selector, dream, now,
            echo_enabled=self.experience.enabled(
                "dreamEcho", parity_feature_enabled(self.config, "dreamEcho"), promote=False,
            ),
            write_diary=append_dream_diary_entry,
        )

    def workspace_review(self, *, acl_bindings=None, scope_key=None, **kwargs):
        """Inspect only the selected scope's workspace, without file mutations."""
        from .workspace_review import collect_workspace_status
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        return collect_workspace_status(self._scope_workspace_dir(selector),
                                        timezone_name=self.config.get("timezone"))

    def run_light_dream(
        self,
        *,
        now: datetime | None = None,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Derive bounded episode insights without storing or promoting memories."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        config = self.config.get("lightDream")
        if not self.experience.at_least("active"):
            return {"executed": False, "reason": "experience-level"}
        if not isinstance(config, Mapping) or config.get("enabled") is not True:
            return {"executed": False, "reason": "disabled"}
        dreaming = self.config.get("dreaming")
        narrative = dreaming.get("narrative") if isinstance(dreaming, Mapping) else None
        allow_user_chats = isinstance(narrative, Mapping) and narrative.get("diaryFromUserChats") is True
        if selector.scope_type != "agent-private" and not (allow_user_chats and selector.scope_type == "user"):
            return {"executed": False, "reason": "private-scope-required"}
        from .light_dream import run
        return run(self, selector, now or datetime.now(timezone.utc), append_dream_diary_entry,
                   allowed_user=allow_user_chats,
                   diary_enabled=not isinstance(narrative, Mapping) or narrative.get("diary", True) is not False)

    def run_consolidation(
        self,
        table: Any,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        decay_scope: _ScopeSelector | None = None,
    ) -> dict[str, Any]:
        """Generate a non-destructive duplicate and dynamics maintenance report.

        ``decay_scope`` widens only the decay page, which shares its cursor with the
        separate decay job. Duplicates are never compared across chats.
        """
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        page_size = int(
            (self.config.get("maintenance") or {}).get(
                "consolidationPageSize", 10_000
            )
        )
        rows, page = self._job_page(
            table,
            selector,
            job="consolidation",
            where_suffix="",
            page_size=page_size,
        )
        state_dir = self._scope_state_dir(selector)
        neo_dir = self._scope_neo_dir(selector)
        accumulator_path = state_dir / "job-cursors" / "consolidation-accumulator.json"
        groups: dict[str, list[str]] = {}
        scanned_before = 0
        candidates = []
        if page["offset"]:
            accumulator = self._read_json(accumulator_path)
            if not accumulator or not isinstance(accumulator.get("groups"), dict):
                raise RuntimeError("consolidation accumulator is missing or invalid")
            groups = {
                str(digest): [str(value) for value in values]
                for digest, values in accumulator["groups"].items()
                if isinstance(values, list)
            }
            scanned_before = int(accumulator.get("cardsScanned") or 0)
            if (accumulator.get("agentId") == self.agent_id and accumulator.get("scopeKey") == selector.scope_key
                    and isinstance(accumulator.get("compatibleIds"), list)):
                candidates = accumulator["compatibleIds"][-50:]
        from .merge_policy import duplicate_key, merge_author
        eligible = self._automation_rows(rows, selector)
        candidates.extend(row["id"] for row in eligible if row.get("id") and row.get("vector") is not None
                          and merge_author(row) == "user")
        candidates = candidates[-50:]
        for row in eligible:
            identity = duplicate_key(row, review=True)
            if not identity:
                continue
            # This digest is a paging hint only. The review writer independently
            # reloads the two canonical cards and their scoped protection records.
            material = json.dumps([identity, row.get("aclBindings")], sort_keys=True)
            digest = hashlib.sha256(material.encode("utf-8")).hexdigest()
            groups.setdefault(digest, []).append(str(row.get("id") or ""))
        cards_scanned = scanned_before + len(rows)
        if not page["complete"]:
            self._write_json(
                accumulator_path,
                {
                    "agentId": self.agent_id,
                    "scopeKey": selector.scope_key,
                    "cardsScanned": cards_scanned,
                    "compatibleIds": candidates,
                    "groups": groups,
                    "updatedAt": _utcnow(),
                },
            )
            report = {
                "agentId": self.agent_id,
                "generatedAt": _utcnow(),
                "cardsScanned": cards_scanned,
                "selected": len(rows),
                "planned": 0,
                "persisted": 1,
                "executed": 0,
                "complete": False,
                "truncated": True,
                "nextCursor": page["nextCursor"],
                "destructiveChanges": False,
            }
            self._write_json(state_dir / "consolidation-report.json", report)
            self._commit_job_page(page)
            return report
        duplicates = [ids for ids in groups.values() if len(ids) > 1 and len(set(ids)) == len(ids)]
        verified_groups = []
        review_count = 0
        if duplicates:
            from .owner_review import stage_consolidation_reviews
            review_count = stage_consolidation_reviews(self, table, selector, duplicates,
                                                       verified_groups=verified_groups)
        from .review_compaction import stage_compatible
        compatible_count, hints = stage_compatible(self, selector, candidates)
        proposals = []
        for memory_ids in verified_groups:
            proposal = {
                "id": "merge-" + hashlib.sha256(
                    "|".join(sorted(memory_ids)).encode("utf-8")
                ).hexdigest()[:16],
                "agentId": self.agent_id,
                "scopeKey": selector.scope_key,
                "aclBindings": selector.acl_bindings,
                "memoryIds": memory_ids,
                "status": "pending_review",
                "autoApply": False,
                "createdAt": _utcnow(),
            }
            proposals.append(proposal)
        self._write_json(
            state_dir / "merge-proposals.json",
            {"generatedAt": _utcnow(), "proposals": proposals},
        )
        conflict_recommendations = []
        for conflict in self._latest_conflicts(selector).values():
            if conflict.get("status") not in {None, "requires_review"}:
                continue
            conflict_recommendations.append({
                "newMemoryId": conflict.get("newMemoryId"),
                "existingMemoryId": conflict.get("existingMemoryId"),
                "score": conflict.get("score"),
                "recommendation": (
                    "apply_via_safe_reconsolidation"
                    if float(conflict.get("score") or 0) >= 0.9
                    else "review_only"
                ),
                "autoApply": False,
            })
        self._write_json(
            state_dir / "conflict-recommendations.json",
            {
                "generatedAt": _utcnow(),
                "recommendations": conflict_recommendations,
            },
        )
        dynamics = self.run_dynamics(acl_bindings=decay_scope or selector.acl_bindings)
        neo_prune = self._neo_retention.consolidate(self.neo_dir, neo_dir)
        report = {
            "agentId": self.agent_id,
            "generatedAt": _utcnow(),
            "cardsScanned": cards_scanned,
            "duplicateGroups": duplicates,
            "mergeProposals": len(proposals),
            "pendingMergeReviews": review_count + compatible_count,
            "semanticHints": hints,
            "conflictRecommendations": len(conflict_recommendations),
            "dynamics": dynamics,
            "hookStorePrune": neo_prune["hook"],
            "ownerStorePrune": neo_prune.get("owner", {}),
            "selected": len(rows),
            "planned": len(proposals) + len(conflict_recommendations),
            "persisted": 3,
            "executed": 0,
            "complete": True,
            "truncated": False,
            "nextCursor": None,
            "destructiveChanges": False,
        }
        self._write_json(state_dir / "consolidation-report.json", report)
        self._commit_job_page(page)
        self._write_json(accumulator_path, {})
        return report

    def _archive_expired_card(self, table: Any, selector: _ScopeSelector, row: Mapping[str, Any]) -> None:
        """Archive, audit, update and verify one expired card."""
        from .tombstone import archive_card_atomically, archive_path_for

        memory_id = safe_memory_id(str(row.get("id") or ""))
        archive_path = archive_path_for(
            self.data_dir,
            self.agent_id,
            selector.scope_key,
            memory_id,
        )
        archive_card_atomically(archive_path, row)
        audit_base = {
            "operation": "gc-archive-expired",
            "id": memory_id,
            "agentId": self.agent_id,
            "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings,
            "archivePath": str(archive_path),
            "previousStatus": str(row.get("status") or ""),
            "newStatus": "archived",
            "contentFingerprint": hashlib.sha256(
                _normalized_text(str(row.get("content") or "")).encode("utf-8")
            ).hexdigest(),
        }
        self.audit_mutation({**audit_base, "result": "attempted"})
        update_result = table.update(
            where=(
                f"id = '{memory_id}' AND {selector.where()} "
                "AND (status = 'active' OR status = 'superseded')"
            ),
            values={"status": "archived"},
        )
        rows_updated = getattr(update_result, "rows_updated", None)
        if rows_updated is not None and int(rows_updated) != 1:
            raise RuntimeError("GC lifecycle mutation did not update exactly one card")
        verified = self._filter_rows(
            table.search().where(
                f"id = '{memory_id}' AND {selector.where()}"
            ).limit(2).to_list(),
            selector,
        )
        if len(verified) != 1 or str(verified[0].get("status") or "") != "archived":
            raise RuntimeError("GC lifecycle mutation could not be verified")
        self.audit_mutation({**audit_base, "result": "committed"})

    def run_gc(
        self,
        table: Any,
        now_ms: int | None = None,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Archive expired active or superseded cards through a GC-only scan.

        Recall and shared/vault paths continue using the active-only predicate;
        this separate predicate is the Hermes equivalent of OpenClaw's
        ``scanCollectable`` and intentionally includes superseded rows.
        """
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        now = now_ms or _now_ms()
        metadata_by_id = {
            str(row.get("id") or ""): self._metadata_json(row)
            for row in self._metadata_rows_for_scope(selector)
        }
        page_size = int(
            (self.config.get("maintenance") or {}).get("gcPageSize", 10_000)
        )
        rows, page = self._job_page(
            table,
            selector,
            job="gc",
            where_suffix=" AND (status = 'active' OR status = 'superseded')",
            page_size=page_size,
            mutates_predicate=True,
        )
        archived = []
        planned = 0
        disputed = self._conflicted_ids(selector)
        for row in rows:
            memory_id = safe_memory_id(str(row.get("id") or ""))
            details = metadata_by_id.get(memory_id, {})
            # Superseded rows remain collectable. An outstanding owner decision,
            # a disputed fact or an explicit core marker still protects them.
            if (memory_id in disputed or any(
                    item.get("memoryClass") == "core" or item.get("neverForget") in (True, 1)
                    for item in (details, row))
                    or not can_use_for_automation({**details, **row, "status": "active"})):
                continue
            expires_at = normalize_timestamp(row.get("expiresAt") or details.get("expiresAt"))
            if not expires_at or expires_at > now:
                continue
            planned += 1
            self._archive_expired_card(table, selector, row)
            archived.append(memory_id)
        result = {
            "scanned": len(rows),
            "archived": archived,
            "count": len(archived),
            "hardDeleted": 0,
            "selected": page["selected"],
            "planned": planned,
            "persisted": len(archived) * 2,
            "executed": len(archived),
            "complete": page["complete"],
            "truncated": page["truncated"],
            "nextCursor": page["nextCursor"],
        }
        self._commit_job_page(page)
        return result

    @staticmethod
    def _dynamics_sql(value: str) -> str:
        """Quote one already-validated SQL string literal."""
        return str(value).replace("'", "''")

    @staticmethod
    def _dynamics_digest(value: str) -> str:
        return hashlib.sha256(value.encode("utf-8")).hexdigest()

    @classmethod
    def _dynamics_row_digest(cls, row: Mapping[str, Any]) -> str:
        serialized = json.dumps(
            dict(row), ensure_ascii=True, sort_keys=True, separators=(",", ":"),
            default=str, allow_nan=False,
        )
        return cls._dynamics_digest(serialized)

    @staticmethod
    def _dynamics_schema_digest(table: Any) -> str:
        fields = [
            (field.name, str(field.type), bool(field.nullable))
            for field in table.schema
        ]
        return hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode()).hexdigest()

    @staticmethod
    def _dynamics_write_private(path: Path, value: Mapping[str, Any], *, max_bytes: int) -> None:
        """Atomically write bounded owner-private state without following symlinks."""
        if path.is_symlink() or path.parent.is_symlink():
            raise RuntimeError("unsafe-dynamics-state-path")
        payload = (json.dumps(
            dict(value), ensure_ascii=True, sort_keys=True, separators=(",", ":"),
            default=str, allow_nan=False,
        ) + "\n").encode("utf-8")
        if len(payload) > max_bytes:
            raise OverflowError("dynamics-state-too-large")
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(path.parent, 0o700)
        temporary = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(descriptor, "wb") as handle:
                descriptor = -1
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
            os.chmod(path, 0o600)
        finally:
            if descriptor >= 0:
                os.close(descriptor)
            if temporary.exists() and not temporary.is_symlink():
                temporary.unlink()

    @staticmethod
    def _dynamics_read_private(path: Path, *, max_bytes: int) -> dict[str, Any] | None:
        """Read bounded private state, rejecting links and malformed payloads."""
        if path.is_symlink() or path.parent.is_symlink():
            raise RuntimeError("unsafe-dynamics-state-path")
        if not path.exists():
            return None
        size = path.stat().st_size
        if size < 1 or size > max_bytes:
            raise RuntimeError("invalid-dynamics-state-size")
        try:
            loaded = json.loads(path.read_bytes().decode("utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RuntimeError("unreadable-dynamics-state") from error
        if not isinstance(loaded, dict):
            raise RuntimeError("invalid-dynamics-state-type")
        return loaded

    @staticmethod
    def _dynamics_embedded_scope_matches(
        metadata: Mapping[str, Any], selector: _ScopeSelector
    ) -> bool:
        """Reject any embedded owner claim that disagrees with top-level authority."""
        direct_scope = str(metadata.get("scopeKey") or "").strip()
        if direct_scope and not _scope_key_matches_selector(direct_scope, selector):
            return False
        direct_agent = str(metadata.get("agentId") or "").strip()
        if direct_agent and direct_agent != selector.agent_id:
            return False
        acl = metadata.get("aclBindings")
        if acl is None or acl == {}:
            return True
        if not isinstance(acl, Mapping):
            return False
        acl_agent = str(acl.get("agentId") or "").strip()
        acl_scope = str(acl.get("scopeKey") or acl.get("key") or "").strip()
        acl_type = str(acl.get("scopeType") or acl.get("scope_type") or "").strip()
        return (
            acl_agent == selector.agent_id
            and _scope_key_matches_selector(acl_scope, selector)
            and (not acl_type or acl_type == selector.scope_type)
        )

    def _dynamics_validate_cursor(
        self, state: Mapping[str, Any], selector: _ScopeSelector
    ) -> str | None:
        if (
            state.get("schemaVersion") != 1
            or state.get("job") != "dynamics-decay"
            or state.get("agentId") != selector.agent_id
            or state.get("scopeKey") != selector.scope_key
            or state.get("scopeType") != selector.scope_type
        ):
            raise RuntimeError("dynamics-cursor-owner-mismatch")
        cursor = state.get("cursorId")
        if cursor is None:
            return None
        return safe_memory_id(str(cursor))

    def _dynamics_cursor_state(
        self, selector: _ScopeSelector, cursor_id: str | None, *, complete: bool
    ) -> dict[str, Any]:
        return {
            "schemaVersion": 1,
            "job": "dynamics-decay",
            "agentId": selector.agent_id,
            "scopeKey": selector.scope_key,
            "scopeType": selector.scope_type,
            "cursorId": cursor_id,
            "complete": bool(complete),
            "updatedAt": _utcnow(),
        }

    def _maintenance_writer(self) -> str:
        """Require the captured writer and both tables to stay on the same generation."""
        identity = self._knowledge_writer_identity
        writer, _ = resolve_namespace_routes(self.data_dir, self.agent_id, self.config)
        if (not identity or identity != self._current_knowledge_writer_identity()
                or not writer.writable or writer.name != identity[0]
                or self._metadata_path != writer.path or str(writer.path.resolve()) != identity[1]):
            raise RuntimeError("maintenance writer mismatch")
        for name in ("memories.lance", "metadata.lance"):
            _reject_symlink_components(self.data_dir, writer.path / name, message="unsafe maintenance table")
        return writer.name

    def _dynamics_partition(self, selector: _ScopeSelector) -> str:
        """Bind decay state and the hourly gate to the writer and exact chat."""
        suffix = "-own" if selector.own is not None else ""
        claims = selector.acl_bindings
        profile = self.config.get("_hermesProfile") or self.agent_id
        thread = self.config.get("_hermesThreadId") or ""
        if (self._metadata_path == self.data_dir / "lancedb" / self.agent_id
                and profile == self.agent_id and not thread
                and not (selector.scope_type == "agent-private" and claims.get("workspaceIdentity"))
                and not any(claims.get(key) for key in ("userId", "chatId", "platform", "account"))):
            return suffix  # Preserve existing unbound default cursors and prepared batches.
        key = json.dumps([str(self._metadata_path.resolve()), claims, profile, thread],
                         ensure_ascii=True, sort_keys=True, default=str)
        return suffix + "-" + hashlib.sha256(key.encode()).hexdigest()[:32]

    def _dynamics_exact_rows(
        self, table: Any, selector: _ScopeSelector, memory_ids: list[str]
    ) -> list[dict[str, Any]]:
        if not memory_ids:
            return []
        predicates = " OR ".join(
            f"id = '{self._dynamics_sql(memory_id)}'" for memory_id in memory_ids
        )
        rows = [dict(row) for row in table.search().where(
            f"({predicates}) AND {selector.where()}"
        ).limit(len(memory_ids) + 1).to_list()]
        rows.sort(key=lambda row: str(row.get("id") or ""))
        return rows

    def _dynamics_verified_row(
        self, row: Mapping[str, Any], selector: _ScopeSelector
    ) -> tuple[str, dict[str, Any]] | None:
        try:
            memory_id = safe_memory_id(str(row.get("id") or ""))
        except (TypeError, ValueError):
            return None
        if str(row.get("agentId") or "") != selector.agent_id or not _scope_key_matches_selector(
            row.get("scopeKey"), selector
        ):
            return None
        metadata = self._metadata_json(dict(row))
        if not metadata or not self._dynamics_embedded_scope_matches(metadata, selector) or not can_use_for_automation(row):
            return None
        if selector.own is None and (
                not exact_owner(row, selector, require_stamps=False) or not exact_owner(metadata, selector)):
            return None
        for status in (row.get("status"), row.get("plur1bus_status"),
                       metadata.get("status"), metadata.get("plur1bus_status")):
            if status is not None and status != "active":
                return None
        if not is_recallable_epistemic(metadata) or not can_use_for_automation(metadata):
            return None
        return memory_id, metadata

    def _protected_dynamics_ids(self, selector, ids, metadata=None, chats=None, *, deadline=None):
        """Check canonical decisions before applying a decay page or retrying one.

        A run across several own chats also compares each card's ``metadata`` with the
        chat of its canonical row and reports that chat in ``chats``.
        """
        protected = self._conflicted_ids(selector)
        if not ids:
            return protected
        table = self._memory_table()
        if table is None:
            if (self._metadata_path / "memories.lance").exists():
                raise RuntimeError("dynamics canonical lookup unavailable")
            # Only a single exact selector can own legacy metadata without
            # a canonical card to prove which chat an aggregate should use.
            return protected.union(ids) if selector.own is not None else protected
        fields = set(table.schema.names)
        columns = sorted(fields & {
            "id", "agentId", "scopeType", "scopeKey", "ownerKey", "ownerUser", "ownerPlatform",
            "workspaceIdentity", "chatScope", "aclBindings", "status", "type", "confirmed", "expiresAt",
            "epistemicStatus", "hardDeleted", "visibility", "origin", "ownerUserId", "memoryKind", "sourceRole",
            "userId", "platform", "chatId", "account", "workspaceKey", "workspaceId",
        })
        now = _now_ms()
        batches = [ids[start:start + 250] for start in range(0, len(ids), 250)]
        while batches:
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError("dynamics deadline")
            batch = batches.pop()
            safe_ids = ", ".join(f"'{safe_memory_id(key)}'" for key in batch)
            rows = table.search().where(selector.where(f" AND id IN ({safe_ids})")).select(columns).limit(
                len(batch) + 1).to_list()
            if len(rows) > len(batch):
                # A duplicate can fill the bounded result before a good ID is
                # seen. Split only ambiguous batches and quarantine that ID.
                if len(batch) == 1:
                    protected.add(batch[0])
                else:
                    mid = len(batch) // 2
                    batches.extend((batch[:mid], batch[mid:]))
                continue
            seen = set()
            for row in rows:
                key = row["id"]
                if (key in seen or not _row_matches_scope(row, selector) or row.get("status") != "active"
                        or not can_use_for_automation(row) or not is_entry_live(row, now)):
                    protected.add(key)
                elif selector.own is None:
                    if not exact_owner(row, selector):
                        protected.add(key)
                else:
                    chat, details = _own_chat(row, selector), (metadata or {}).get(key)
                    if (chat is None or not details or not exact_owner(row, chat)
                            or not exact_owner(details, chat) or not _row_matches_scope(details, chat)):
                        protected.add(key)
                    elif chats is not None:
                        chats[key] = chat
                seen.add(key)
            protected.update(set(batch) - seen)
        return protected

    def _dynamics_commit_cursor(
        self, path: Path, selector: _ScopeSelector, cursor_id: str | None, *, complete: bool
    ) -> None:
        self._dynamics_write_private(
            path, self._dynamics_cursor_state(selector, cursor_id, complete=complete),
            max_bytes=64 * 1024,
        )

    def _dynamics_readback_matches(
        self,
        table: Any,
        selector: _ScopeSelector,
        prepared_rows: list[Mapping[str, Any]],
        digest_name: str,
    ) -> bool:
        ids = [str(item["id"]) for item in prepared_rows]
        rows = self._dynamics_exact_rows(table, selector, ids)
        if len(rows) != len(ids) or len({str(row.get("id")) for row in rows}) != len(ids):
            return False
        row_digest = "baselineRowDigest" if digest_name == "baselineDigest" else "targetRowDigest"
        expected = {str(item["id"]): (item[digest_name], item[row_digest]) for item in prepared_rows}
        return all(
            (self._dynamics_digest(str(row.get("metadataJson") or "")), self._dynamics_row_digest(row))
            == expected.get(str(row.get("id") or ""))
            for row in rows
        )

    def _dynamics_execute_batch(
        self,
        table: Any,
        selector: _ScopeSelector,
        operation_rows: list[Mapping[str, Any]],
        target_rows: list[dict[str, Any]],
        expected_version: int,
    ) -> tuple[bool, str]:
        """Execute exactly one update-only composite CAS merge."""
        if int(table.version) != int(expected_version):
            return False, "table-version-changed"
        clauses = []
        for item in operation_rows:
            row_scope_key = str(item.get("scopeKey") or "").strip()
            if not _scope_key_matches_selector(row_scope_key, selector):
                return False, "batch-scope-mismatch"
            clauses.append(
                "(" + " AND ".join((
                    f"target.id = '{self._dynamics_sql(str(item['id']))}'",
                    f"target.agentId = '{self._dynamics_sql(selector.agent_id)}'",
                    f"target.scopeKey = '{self._dynamics_sql(row_scope_key)}'",
                    f"target.metadataJson = '{self._dynamics_sql(str(item['baselineMetadata']))}'",
                )) + ")"
            )
        try:
            result = (
                table.merge_insert(["id", "agentId", "scopeKey"])
                .when_matched_update_all(where=" OR ".join(clauses))
                .execute(target_rows)
            )
        except Exception:
            return False, "batch-write-failed"
        updated = getattr(result, "num_updated_rows", None)
        if updated is None or int(updated) != len(operation_rows):
            return False, "batch-cas-conflict"
        if not self._dynamics_readback_matches(table, selector, operation_rows, "targetDigest"):
            return False, "batch-readback-failed"
        return True, "batch"

    @serialized_memory_write
    def run_dynamics(
        self,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Run one bounded, resumable and owner-scoped dynamics page."""
        started = time.monotonic()
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        settings = self.config.get("dailyConsolidation")
        settings = settings if isinstance(settings, Mapping) else {}
        def integer_setting(name: str, default: int, minimum: int, maximum: int) -> int:
            value = settings.get(name, default)
            if isinstance(value, bool) or not isinstance(value, int):
                return default
            return value if minimum <= value <= maximum else default

        max_rows = integer_setting("dynamicsDecayMaxRows", 300, 1, 10_000)
        deadline_ms = integer_setting("dynamicsDecayDeadlineMs", 120_000, 1, 240_000)
        requested_mode = str(settings.get("decayMode") or "batch").strip().lower()
        requested_mode = requested_mode if requested_mode in {"batch", "rows"} else "batch"
        deadline = started + deadline_ms / 1000.0

        def result(**values: Any) -> dict[str, Any]:
            base = {
                "changed": 0,
                "mode": requested_mode,
                "failed": 0,
                "skipped": 0,
                "complete": True,
                "truncated": False,
                "deadlineHit": False,
                "nextCursor": None,
                "ms": max(0, int((time.monotonic() - started) * 1000)),
            }
            base.update(values)
            return base

        try:
            self._maintenance_writer()
        except (OSError, ValueError, RuntimeError):
            return result(complete=False, failed=1, reason="maintenance-writer-unavailable")
        table = self._metadata_table()
        if table is None:
            unavailable = (self._metadata_path / "metadata.lance").exists()
            return result(reason="metadata-table-unavailable", complete=not unavailable, failed=int(unavailable))
        schema_names = set(table.schema.names)
        if not {"id", "agentId", "scopeKey", "metadataJson"}.issubset(schema_names):
            return result(complete=False, failed=1, reason="metadata-schema-incomplete")

        state_root = self._scope_state_dir(selector) / "job-cursors"
        # An explicit private run holds another maintenance lock and skips the other
        # chats, so it must not move the position of the run across all own chats.
        suffix = self._dynamics_partition(selector)
        cursor_path = state_root / f"dynamics-decay{suffix}.json"
        prepared_path = state_root / f"dynamics-decay{suffix}-prepared.json"
        try:
            _reject_symlink_components(self.data_dir, state_root, message="unsafe dynamics state")
            cursor_state = self._dynamics_read_private(cursor_path, max_bytes=64 * 1024)
            cursor_id = (
                self._dynamics_validate_cursor(cursor_state, selector)
                if cursor_state is not None else None
            )
            prepared = self._dynamics_read_private(prepared_path, max_bytes=8 * 1024 * 1024)
        except Exception:
            return result(complete=False, failed=1, reason="invalid-dynamics-state")

        # A prepared batch is reconciled before new feedback/config is considered.
        if prepared is not None:
            try:
                operation_rows = prepared["rows"]
                target_rows = prepared["targetRows"]
                ids = prepared["orderedIds"]
                checkpoint_candidate = prepared.get("checkpointCursor")
                checkpoint_valid = checkpoint_candidate is None or (
                    safe_memory_id(str(checkpoint_candidate)) == checkpoint_candidate
                )
                valid_owner = (
                    prepared.get("schemaVersion") == 1
                    and prepared.get("job") == "dynamics-decay"
                    and prepared.get("agentId") == selector.agent_id
                    and prepared.get("scopeKey") == selector.scope_key
                    and prepared.get("scopeType") == selector.scope_type
                    and prepared.get("cursorBefore") == cursor_id
                    and prepared.get("schemaDigest") == self._dynamics_schema_digest(table)
                    and isinstance(operation_rows, list)
                    and isinstance(target_rows, list)
                    and isinstance(ids, list)
                    and 0 < len(ids) <= 10_000
                    and ids == [item.get("id") for item in operation_rows]
                    and len(ids) == len(set(ids)) == len(target_rows)
                    and all(safe_memory_id(str(value)) == value for value in ids)
                    and checkpoint_valid
                    and isinstance(prepared.get("fixedNow"), int)
                    and not isinstance(prepared.get("fixedNow"), bool)
                    and isinstance(prepared.get("tableVersion"), int)
                    and prepared.get("tableVersion") >= 1
                    and all(
                        isinstance(item, Mapping)
                        and isinstance(row, Mapping)
                        and item.get("id") == row.get("id")
                        and row.get("agentId") == selector.agent_id
                        and _scope_key_matches_selector(row.get("scopeKey"), selector)
                        and item.get("scopeKey") == row.get("scopeKey")
                        and set(row) == schema_names
                        and self._dynamics_verified_row(row, selector) is not None
                        and self._dynamics_digest(str(item.get("baselineMetadata") or ""))
                        == item.get("baselineDigest")
                        and self._dynamics_row_digest(row) == item.get("targetRowDigest")
                        and
                        self._dynamics_digest(str(row.get("metadataJson") or ""))
                        == item.get("targetDigest")
                        for item, row in zip(operation_rows, target_rows)
                    )
                )
            except Exception:
                valid_owner = False
            if not valid_owner:
                return result(complete=False, failed=1, reason="prepared-operation-invalid")
            if self._dynamics_readback_matches(table, selector, operation_rows, "targetDigest"):
                try:
                    if time.monotonic() >= deadline:
                        return result(mode="batch", complete=False, truncated=True,
                                      deadlineHit=True, reason="deadline-before-checkpoint")
                    checkpoint = prepared.get("checkpointCursor")
                    complete = checkpoint is None
                    self._dynamics_commit_cursor(cursor_path, selector, checkpoint, complete=complete)
                    if prepared_path.is_symlink():
                        raise RuntimeError("unsafe-dynamics-state-path")
                    prepared_path.unlink()
                    return result(mode="batch", complete=complete, truncated=not complete,
                                  nextCursor=checkpoint, reason="prepared-commit-reconciled")
                except Exception:
                    return result(mode="batch", complete=False, failed=1,
                                  nextCursor=cursor_id, reason="checkpoint-write-failed")
            # Even a non-JSON column may now carry a new owner or provenance.
            # Reconstruct the original whole row from the prepared target.
            for item, row in zip(operation_rows, target_rows):
                item["baselineRowDigest"] = self._dynamics_row_digest(
                    {**row, "metadataJson": item["baselineMetadata"]})
            if not self._dynamics_readback_matches(table, selector, operation_rows, "baselineDigest"):
                return result(mode="batch", complete=False, failed=1,
                              nextCursor=cursor_id, reason="prepared-state-uncertain")
            if time.monotonic() >= deadline:
                return result(mode="batch", complete=False, truncated=True, deadlineHit=True,
                              nextCursor=cursor_id, reason="deadline-before-batch")
            try:
                protected = self._protected_dynamics_ids(selector, ids, {
                    item["id"]: self._metadata_json({"metadataJson": item.get("baselineMetadata")})
                    for item in operation_rows}, deadline=deadline)
            except TimeoutError:
                return result(mode="batch", complete=False, truncated=True, deadlineHit=True,
                              nextCursor=cursor_id, reason="deadline-before-batch")
            except Exception:
                return result(mode="batch", complete=False, failed=1, nextCursor=cursor_id,
                              reason="canonical-dynamics-source-unavailable")
            if protected.intersection(ids):
                # The readback above proved that nothing was written. Kept, the batch would
                # fail on the same card forever. The next run plans this page again.
                if not prepared_path.is_symlink():
                    prepared_path.unlink()
                return result(mode="batch", complete=False, failed=1, nextCursor=cursor_id,
                              reason="prepared-source-not-eligible")
            version = int(table.version)
            ok, reason_code = self._dynamics_execute_batch(
                table, selector, operation_rows, target_rows, version
            )
            if not ok:
                return result(mode="batch", complete=False, failed=1,
                              nextCursor=cursor_id, reason=reason_code)
            try:
                checkpoint = prepared.get("checkpointCursor")
                complete = checkpoint is None
                if time.monotonic() >= deadline:
                    return result(mode="batch", changed=len(ids), complete=False,
                                  truncated=True, deadlineHit=True, nextCursor=cursor_id,
                                  reason="deadline-before-checkpoint")
                self._dynamics_commit_cursor(cursor_path, selector, checkpoint, complete=complete)
                prepared_path.unlink()
            except Exception:
                return result(mode="batch", changed=len(ids), complete=False, failed=1,
                              nextCursor=cursor_id, reason="checkpoint-write-failed")
            return result(mode="batch", changed=len(ids), complete=complete,
                          truncated=not complete, nextCursor=checkpoint)

        workspace_dir = self._scope_workspace_dir(selector)
        feedback = self._scoped_jsonl(
            self.workspace_dir,
            workspace_dir,
            ".adaptive-learning/feedback-log.jsonl",
            selector,
        )
        scoped_feedback = [item for item in feedback if item.get("agentId") == selector.agent_id
                           and can_use_for_automation(item)]
        feedback_by_id = index_feedback_events(scoped_feedback)
        now = _now_ms()
        where_suffix = f" AND id > '{self._dynamics_sql(cursor_id)}'" if cursor_id else ""
        try:
            from lancedb.query import ColumnOrdering
            columns = [name for name in (
                "id", "agentId", "scopeKey", "metadataJson", "status", "plur1bus_status", "sourceRole", "memoryKind",
                "scope", "scopeType", "account", "accountId", "userId", "user", "ownerUser", "ownerUserId", "platform",
                "chatId", "chat", "chatScope", "ownerPlatform", "workspace", "workspaceIdentity", "aclBindings",
            ) if name in schema_names]
            sparse = [dict(row) for row in (
                table.search().where(selector.where(where_suffix))
                .select(columns)
                .order_by([ColumnOrdering(column_name="id", ascending=True)])
                .limit(max_rows + 1).to_list()
            )]
        except Exception:
            return result(complete=False, failed=1, nextCursor=cursor_id,
                          reason="dynamics-page-read-failed")
        has_more = len(sparse) > max_rows
        page = sparse[:max_rows]
        page_ids: list[str] = []
        sparse_by_id: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {}
        chats: dict[str, _ScopeSelector] = {}
        skipped = 0
        # Include the one-row lookahead. A duplicate can straddle the page
        # boundary and must never be resolved by arbitrary storage order.
        ambiguous = {left.get("id") for left, right in zip(sparse, sparse[1:])
                     if left.get("id") == right.get("id")}
        malformed_id = False
        for row in page:
            try:
                memory_id = safe_memory_id(str(row.get("id") or ""))
            except (TypeError, ValueError):
                skipped += 1
                malformed_id = True
                continue
            if not page_ids or page_ids[-1] != memory_id:
                page_ids.append(memory_id)
            if memory_id in ambiguous:
                skipped += 1
                continue
            verified = self._dynamics_verified_row(row, selector)
            if verified is None:
                skipped += 1
                continue
            _, metadata = verified
            if metadata.get("neverForget") is True or metadata.get("neverForget") == 1 \
                    or str(metadata.get("memoryClass") or "").strip().lower() == "core":
                skipped += 1
                continue
            sparse_by_id[memory_id] = (row, metadata)
        try:
            for key in self._protected_dynamics_ids(selector, list(sparse_by_id), {
                    key: metadata for key, (_, metadata) in sparse_by_id.items()}, chats, deadline=deadline):
                if sparse_by_id.pop(key, None) is not None:
                    skipped += 1
        except TimeoutError:
            return result(complete=False, truncated=True, deadlineHit=True, skipped=skipped,
                          nextCursor=cursor_id, reason="deadline-before-batch")
        except Exception:
            return result(complete=False, failed=1, nextCursor=cursor_id, reason="canonical-dynamics-source-unavailable")
        if malformed_id:
            return result(complete=False, failed=1, skipped=skipped, nextCursor=cursor_id,
                          reason="malformed-dynamics-id")
        checkpoint = page_ids[-1] if has_more and page_ids else None
        if not page:
            try:
                if time.monotonic() >= deadline:
                    return result(complete=False, truncated=True, deadlineHit=True,
                                  reason="deadline-before-checkpoint")
                self._dynamics_commit_cursor(cursor_path, selector, None, complete=True)
            except Exception:
                return result(complete=False, failed=1, reason="checkpoint-write-failed")
            return result(skipped=skipped)

        if time.monotonic() >= deadline:
            return result(complete=False, truncated=True, deadlineHit=True, skipped=skipped,
                          nextCursor=cursor_id, reason="deadline-before-read")
        selected_ids = sorted(sparse_by_id)
        try:
            full_rows = self._dynamics_exact_rows(table, selector, selected_ids)
            read_version = int(table.version)
        except Exception:
            return result(complete=False, failed=1, skipped=skipped, nextCursor=cursor_id,
                          reason="dynamics-exact-read-failed")
        if len(full_rows) != len(selected_ids) or len({str(row.get("id")) for row in full_rows}) != len(selected_ids):
            return result(complete=False, failed=1, skipped=skipped, nextCursor=cursor_id,
                          reason="dynamics-exact-read-incomplete")

        operation_rows: list[dict[str, Any]] = []
        target_rows: list[dict[str, Any]] = []
        for row in full_rows:
            verified = self._dynamics_verified_row(row, selector)
            if verified is None or verified[0] not in sparse_by_id:
                return result(complete=False, failed=1, skipped=skipped, nextCursor=cursor_id,
                              reason="dynamics-row-changed")
            memory_id, metadata = verified
            chat = chats[memory_id] if selector.own is not None else selector
            if not exact_owner(row, chat, require_stamps=False):
                skipped += 1
                continue
            ratings = [item for item in feedback_by_id.get(memory_id, ()) if exact_owner(item[1], chat)]
            transformed = transform_metadata(metadata, ratings, now_ms=now)
            skipped += int(transformed["skippedFeedback"])
            if not transformed["changed"]:
                continue
            baseline = str(row.get("metadataJson") or "")
            target_metadata = json.dumps(
                transformed["metadata"], ensure_ascii=True, sort_keys=True,
                separators=(",", ":"), default=str,
            )
            target = dict(row)
            target["metadataJson"] = target_metadata
            operation_rows.append({
                "id": memory_id,
                "scopeKey": str(row.get("scopeKey") or ""),
                "baselineMetadata": baseline,
                "baselineDigest": self._dynamics_digest(baseline),
                "targetDigest": self._dynamics_digest(target_metadata),
                "targetRowDigest": self._dynamics_row_digest(target),
            })
            target_rows.append(target)

        complete = not has_more
        if not operation_rows:
            try:
                if time.monotonic() >= deadline:
                    return result(mode=requested_mode, complete=False, truncated=True,
                                  deadlineHit=True, skipped=skipped, nextCursor=cursor_id,
                                  reason="deadline-before-checkpoint")
                self._dynamics_commit_cursor(cursor_path, selector, checkpoint, complete=complete)
            except Exception:
                return result(mode=requested_mode, complete=False, failed=1, skipped=skipped,
                              nextCursor=cursor_id, reason="checkpoint-write-failed")
            return result(mode=requested_mode, skipped=skipped, complete=complete,
                          truncated=has_more, nextCursor=checkpoint)

        mode = requested_mode
        mode_reason = None
        merge_insert = getattr(table, "merge_insert", None)
        if mode == "batch" and not callable(merge_insert):
            mode, mode_reason = "rows", "batch-unavailable"

        prepared_operation = {
            "schemaVersion": 1,
            "job": "dynamics-decay",
            "agentId": selector.agent_id,
            "scopeKey": selector.scope_key,
            "scopeType": selector.scope_type,
            "fixedNow": now,
            "cursorBefore": cursor_id,
            "checkpointCursor": checkpoint,
            "orderedIds": [item["id"] for item in operation_rows],
            "schemaDigest": self._dynamics_schema_digest(table),
            "tableVersion": read_version,
            "rows": operation_rows,
            "targetRows": target_rows,
        }
        if mode == "batch":
            if time.monotonic() >= deadline:
                return result(mode="batch", complete=False, truncated=True, deadlineHit=True,
                              skipped=skipped, nextCursor=cursor_id, reason="deadline-before-prepare")
            try:
                self._dynamics_write_private(
                    prepared_path, prepared_operation, max_bytes=8 * 1024 * 1024
                )
            except OverflowError:
                mode, mode_reason = "rows", "prepared-operation-too-large"
            except Exception:
                return result(mode="batch", complete=False, failed=1, skipped=skipped,
                              nextCursor=cursor_id, reason="prepared-operation-write-failed")
        if mode == "batch":
            if time.monotonic() >= deadline:
                return result(mode="batch", complete=False, truncated=True, deadlineHit=True,
                              skipped=skipped, nextCursor=cursor_id, reason="deadline-before-batch")
            ok, reason_code = self._dynamics_execute_batch(
                table, selector, operation_rows, target_rows, read_version
            )
            if not ok:
                return result(mode="batch", complete=False, failed=1, skipped=skipped,
                              nextCursor=cursor_id, reason=reason_code)
            try:
                if time.monotonic() >= deadline:
                    return result(mode="batch", changed=len(operation_rows), complete=False,
                                  truncated=True, deadlineHit=True, skipped=skipped,
                                  nextCursor=cursor_id, reason="deadline-before-checkpoint")
                self._dynamics_commit_cursor(cursor_path, selector, checkpoint, complete=complete)
                prepared_path.unlink()
            except Exception:
                return result(mode="batch", changed=len(operation_rows), complete=False,
                              failed=1, skipped=skipped, nextCursor=cursor_id,
                              reason="checkpoint-write-failed")
            return result(mode="batch", changed=len(operation_rows), skipped=skipped,
                          complete=complete, truncated=has_more, nextCursor=checkpoint)

        changed = 0
        last_cursor = cursor_id
        for item, target in zip(operation_rows, target_rows):
            if time.monotonic() >= deadline:
                return result(mode="rows", changed=changed, complete=False, truncated=True,
                              deadlineHit=True, skipped=skipped, nextCursor=last_cursor,
                              reason="deadline-before-row", modeReason=mode_reason)
            where = (
                f"id = '{self._dynamics_sql(str(item['id']))}' AND "
                f"agentId = '{self._dynamics_sql(selector.agent_id)}' AND "
                f"scopeKey = '{self._dynamics_sql(str(item.get('scopeKey') or ''))}' AND "
                f"metadataJson = '{self._dynamics_sql(str(item['baselineMetadata']))}'"
            )
            try:
                updated = table.update(where=where, values={"metadataJson": target["metadataJson"]})
                count = getattr(updated, "rows_updated", None)
                if count is not None and int(count) != 1:
                    raise RuntimeError("row-cas-conflict")
                if not self._dynamics_readback_matches(table, selector, [item], "targetDigest"):
                    raise RuntimeError("row-readback-failed")
            except Exception:
                return result(mode="rows", changed=changed, complete=False, failed=1,
                              skipped=skipped, nextCursor=last_cursor,
                              reason="row-write-failed", modeReason=mode_reason)
            changed += 1
            last_cursor = str(item["id"])
            try:
                if time.monotonic() >= deadline:
                    return result(mode="rows", changed=changed, complete=False,
                                  truncated=True, deadlineHit=True, skipped=skipped,
                                  nextCursor=cursor_id, reason="deadline-before-checkpoint",
                                  modeReason=mode_reason)
                self._dynamics_commit_cursor(cursor_path, selector, last_cursor, complete=False)
            except Exception:
                return result(mode="rows", changed=changed, complete=False, failed=1,
                              skipped=skipped, nextCursor=cursor_id,
                              reason="checkpoint-write-failed", modeReason=mode_reason)
        try:
            if time.monotonic() >= deadline:
                return result(mode="rows", changed=changed, complete=False,
                              truncated=True, deadlineHit=True, skipped=skipped,
                              nextCursor=last_cursor, reason="deadline-before-checkpoint",
                              modeReason=mode_reason)
            self._dynamics_commit_cursor(cursor_path, selector, checkpoint, complete=complete)
        except Exception:
            return result(mode="rows", changed=changed, complete=False, failed=1,
                          skipped=skipped, nextCursor=last_cursor,
                          reason="checkpoint-write-failed", modeReason=mode_reason)
        return result(mode="rows", changed=changed, skipped=skipped, complete=complete,
                      truncated=has_more, nextCursor=checkpoint, modeReason=mode_reason)

    def _memory_rows(self) -> list[dict[str, Any]]:
        """Read authoritative memory cards without creating a namespace."""
        table = self._memory_table()
        if table is None:
            return []
        try:
            return [dict(row) for row in table.to_arrow().to_pylist()]
        except Exception:
            return []

    def _memory_table(self) -> Any | None:
        """Open the authoritative memory-card table without creating it."""
        try:
            import lancedb
            writer, _ = resolve_namespace_routes(
                self.data_dir, self.agent_id, self.config
            )
            database = lancedb.connect(str(writer.path))
            return database.open_table("memories") if "memories" in database.table_names() else None
        except Exception:
            return None

    @staticmethod
    def _critical_timestamp(value: Any) -> int | None:
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value) if math.isfinite(value) else None
        text = str(value or "").strip()
        if not text:
            return None
        try:
            return int(float(text))
        except (ValueError, OverflowError):
            try:
                parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
            except ValueError:
                return None
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return int(parsed.timestamp() * 1000)

    @staticmethod
    def _critical_acl_matches(card: Mapping[str, Any], selector: _ScopeSelector) -> bool:
        """Require the card's explicit binding to agree with the request owner."""
        if (str(card.get("agentId") or "").strip() != selector.agent_id
                or not consistent_owner(card, selector.acl_bindings)):
            return False
        if _row_scope_key(card) != selector.scope_key:
            return False
        acl = card.get("aclBindings")
        if not isinstance(acl, Mapping):
            # A scope key without its binding is not enough for a review action.
            return False
        expected = selector.acl_bindings
        direct_aliases = {
            "agentId": "agentId",
            "scopeKey": "scopeKey",
            "scopeType": "scopeType",
            "workspaceIdentity": "workspaceIdentity",
            "platform": "ownerPlatform",
            "userId": "ownerUser",
            "chatId": "chatScope",
            "account": "account",
        }
        for expected_key, card_key in direct_aliases.items():
            if card_key in card and str(card.get(card_key) or "") != str(expected.get(expected_key) or ""):
                return False
        aliases = {
            "workspace": "workspaceIdentity",
            "user": "userId",
            "chat": "chatId",
            "key": "scopeKey",
        }
        for raw_key, expected_value in expected.items():
            key = aliases.get(raw_key, raw_key)
            actual = acl.get(raw_key, acl.get(key))
            if str(actual or "") != str(expected_value or ""):
                return False
        return True

    def _review_rows(self, table, selector, memory_id=None):
        """Read pending cards without vectors, or at most two rows for a decision CAS."""
        if table is None or not callable(getattr(table, "search", None)):
            return [row for row in self._memory_rows()
                    if (memory_id is None or critical_id(row.get("id")) == memory_id)
                    and _row_matches_scope(row, selector)]
        fields = set(table.schema.names)
        if not {"id", "scopeKey", "agentId", "status", "type"} <= fields:
            return []
        scoped = (f"agentId = '{selector.agent_id}' AND "
                  f"scopeKey = '{self._dynamics_sql(selector.scope_key)}'")
        projection = sorted(fields - {"vector"})
        if memory_id:
            query = table.search().where(f"{scoped} AND lower(id) = '{safe_memory_id(memory_id)}'")
            return query.select(projection).limit(2).to_list()
        types = ", ".join(f"'{t}'" for t in sorted(CRITICAL_TYPES))
        where = f"{scoped} AND status = 'active' AND type IN ({types})"
        if "confirmed" in fields:
            where += f" AND (confirmed IS NULL OR NOT ({critical_decision_clause()}))"
        # Apply ownership in Python before slicing the page. The SQL projection
        # has already excluded ordinary cards and decided classifications.
        return table.search().where(where).select(projection).limit(None).to_list()

    def _review_card(self, row, selector):
        if row.get("aclBindings") is None:
            # Old Hermes tables stored the ACL only in their sidecar. A missing
            # canonical card must never be resurrected from the sidecar alone.
            found = self._metadata_rows_by_ids(selector, [row.get("id")])
            if found["complete"] and len(found["rows"]) == 1:
                projection = self._metadata_json(found["rows"][0])
                if projection.get("text", row.get("content")) == row.get("content"):
                    row = {**row, "aclBindings": projection.get("aclBindings")}
        return row if self._critical_acl_matches(row, selector) else None

    def _critical_table(self):
        """Report a failed open distinctly from a genuinely empty namespace."""
        table = self._memory_table()
        if table is None:
            writer, _ = resolve_namespace_routes(self.data_dir, self.agent_id, self.config)
            if (writer.path / "memories.lance").exists():
                raise RuntimeError("critical memory storage unavailable")
        return table

    def _critical_cards(self, selector: _ScopeSelector) -> list[dict[str, Any]]:
        """A delivery receipt or metadata projection cannot create a pending card."""
        rows = self._review_rows(self._critical_table(), selector)
        cards = {}
        for row in rows:
            key = critical_id(row.get("id"))
            if key:
                cards[key] = self._review_card(row, selector) if key not in cards else None
        return [row for row in cards.values() if row]

    def _critical_candidates(
        self,
        selector: _ScopeSelector,
        *,
        older_than_ms: int | None = None,
    ) -> list[dict[str, Any]]:
        """Filter cards before applying any output/page limit."""
        candidates = []
        now = _now_ms()
        stale = older_than_ms is not None
        starts = self._critical_review_starts(selector) if stale else {}
        disputed = self._conflicted_ids(selector) if stale else set()
        for card in self._critical_cards(selector):
            if (not is_pending_critical_review(card) or card.get("status") != "active"
                    or not reviewable_memory(card, now, automatic=stale)
                    or not is_recallable_epistemic(card) or critical_id(card.get("id")) in disputed):
                continue
            created_at = self._critical_timestamp(card.get("createdAt"))
            if stale and not self._critical_is_stale(card, starts, older_than_ms):
                continue
            candidates.append({**card, "_criticalSortKey": (created_at or 0, str(card["id"]))})
        return sorted(candidates, key=lambda card: card["_criticalSortKey"])

    def critical_review_page(
        self,
        *,
        limit: int = 500,
        cursor: str | None = None,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        older_than_ms: int | None = None,
    ) -> dict[str, Any]:
        """Return a bounded, deterministic page of scope-valid critical cards."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        owner = {
            "agentId": selector.agent_id,
            "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings,
        }
        candidates = self._critical_candidates(selector, older_than_ms=older_than_ms)
        refs = assign_short_refs([str(item["id"]) for item in candidates])
        if cursor:
            after = decode_critical_cursor(cursor, owner)
            candidates = [item for item in candidates if item["_criticalSortKey"] > after]
        page_limit = max(1, min(int(limit), 500))
        page = candidates[:page_limit]
        for item in page:
            item["shortRef"] = refs[str(item["id"])]
            item.pop("_criticalSortKey", None)
        next_cursor = None
        if len(candidates) > page_limit:
            last = page[-1]
            next_cursor = encode_critical_cursor(owner, (self._critical_timestamp(last.get("createdAt")) or 0, str(last["id"])))
        return {"items": page, "nextCursor": next_cursor, "hasMore": next_cursor is not None}

    def critical_items(
        self,
        status: str | None = "pending_review",
        *,
        limit: int = 500,
        include_suppressed: bool = False,
        cursor: str | None = None,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> list[dict[str, Any]]:
        """Return pending reviews from cards; other statuses remain audit-only."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(
            acl_bindings=acl_bindings, scope_key=scope_key
        )
        page_limit = max(1, min(int(limit), 500))
        if status == "pending_review":
            pending = self._all_pending_critical_items(selector, include_suppressed=include_suppressed)
            if cursor:
                owner = {"agentId": selector.agent_id, "scopeKey": selector.scope_key,
                         "aclBindings": selector.acl_bindings}
                after = decode_critical_cursor(cursor, owner)
                pending = [row for row in pending
                           if (self._critical_timestamp(row.get("createdAt")) or 0, row["id"]) > after]
            return pending[:page_limit]
        latest = {str(row["id"]).lower(): row for row in self._critical_journal(selector)}
        return [row for row in latest.values() if status is None or row.get("status") == status][:page_limit]

    def critical_reference_map(
        self,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, str]:
        """Kürzeste eindeutige Kurzreferenz je ausstehender Critical-Review."""
        selector = self._scope_selector(
            acl_bindings=aclBindings if aclBindings is not None else acl_bindings,
            scope_key=scopeKey if scopeKey is not None else scope_key,
        )
        pending = self._all_pending_critical_items(selector)
        return assign_short_refs([str(item["id"]) for item in pending])

    def _all_pending_critical_items(self, selector: _ScopeSelector, *, include_suppressed=True):
        """Resolve references across one complete, owner-bound snapshot before paging."""
        latest = {str(row["id"]).lower(): row for row in self._critical_journal(selector)}
        cards = self._critical_candidates(selector)
        refs = assign_short_refs([card["id"] for card in cards])
        pending = []
        for card in cards:
            ledger = latest.get(card["id"].lower())
            if ledger is not None and ledger.get("status") != "pending_review":
                if not include_suppressed or ledger.get("status") != "budget_suppressed":
                    continue
            item = {**card, "status": "pending_review", "shortRef": refs[card["id"]]}
            item.pop("_criticalSortKey", None)
            if ledger:
                if "reason" in ledger:
                    item["reason"] = ledger["reason"]
                if ledger.get("contentSuppressed"):
                    item["contentSuppressed"] = True
                if not item.get("sourceRole") and ledger.get("sourceRole"):
                    item["sourceRole"] = ledger["sourceRole"]
            pending.append(item)
        return pending

    def resolve_critical_reference(
        self,
        reference: str,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Löst eine Kurzreferenz (oder vollständige UUID) gegen ausstehende
        Reviews auf. Liefert ``{"ok": True, "id": ...}`` oder ein Fehlerobjekt.
        """
        selector = self._scope_selector(
            acl_bindings=aclBindings if aclBindings is not None else acl_bindings,
            scope_key=scopeKey if scopeKey is not None else scope_key,
        )
        pending = self._all_pending_critical_items(selector)
        return resolve_short_ref(reference, pending)

    def review_critical_by_reference(
        self,
        reference: str,
        decision: str,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Accept/Reject über Kurzreferenz oder vollständige UUID."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        resolved = self.resolve_critical_reference(
            reference, acl_bindings=acl_bindings, scope_key=scope_key
        )
        if not resolved["ok"]:
            return {"updated": False, "reason": resolved["error"], "reference": reference}
        return self.review_critical(
            resolved["id"], decision, acl_bindings=acl_bindings, scope_key=scope_key
        )

    def review_critical_batch(
        self,
        references: list[str] | None,
        decision: str,
        *,
        all_pending: bool = False,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Review a scoped snapshot and report every success or failure honestly."""
        if decision not in {"accept", "reject"}:
            raise ValueError("decision must be accept or reject")
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        snapshot = self._all_pending_critical_items(selector)
        targets: list[tuple[str, str]] = []
        results: list[dict[str, Any]] = []
        if all_pending:
            targets = [(str(item["id"]), str(item.get("shortRef") or item["id"])) for item in snapshot]
        else:
            seen: set[str] = set()
            for reference in references or []:
                reference = str(reference)
                key = reference if "." in reference else reference.lower()
                if key in seen:
                    continue
                seen.add(key)
                resolved = resolve_short_ref(reference, snapshot)
                if not resolved["ok"]:
                    results.append({"reference": reference, "updated": False, "reason": resolved["error"]})
                else:
                    targets.append((str(resolved["id"]), reference))
        executed_ids: set[str] = set()
        for memory_id, reference in targets:
            if memory_id in executed_ids:
                results.append({"reference": reference, "updated": False, "reason": "duplicate-reference", "id": memory_id})
                continue
            executed_ids.add(memory_id)
            try:
                result = self.review_critical(memory_id, decision, acl_bindings=acl_bindings, scope_key=scope_key)
            except Exception as error:
                logging.getLogger(__name__).warning("critical batch review failed for %s: %s", memory_id, type(error).__name__)
                result = {"updated": False, "reason": "review-failed", "id": memory_id}
            results.append({"reference": reference, **result})
        succeeded = sum(result.get("updated") is True for result in results)
        failed = len(results) - succeeded
        return {
            "decision": decision,
            "allPending": bool(all_pending),
            "requested": len(results),
            "updated": succeeded,
            "failed": failed,
            "partial": succeeded > 0 and failed > 0,
            "results": results,
        }

    def speaker_mappings(self) -> dict[str, str]:
        """Return the current agent-local speaker alias mappings."""
        return self._speakers.mappings()

    def set_llm_backend(self, backend: Any) -> None:
        """Attach the runtime-owned internal LLM backend."""
        self._llm_backend = backend

    def _analyze_text(self, text: str, *, now: datetime | None = None) -> dict[str, Any]:
        def complete(*args):
            backend = self._llm_backend
            return backend.complete_json(*args) if backend is not None and backend.available() else None

        allowed = self.experience.enabled("emotionT3")
        current = self.experience.decision_settings() if allowed else self.config
        return analyze_text_tiered(
            text,
            {**current, "agentId": self.agent_id},
            now=now,
            complete_json=complete if allowed else None,
            decision=self.decision if allowed else None,
        )

    def mood_state(self) -> dict[str, Any]:
        """Return the current persisted mood and temperament."""
        return self._mood.state()

    def cognitive_prompt_blocks(
        self,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        verified_owner_dm: bool | None = None,
        recall_mood: Callable[[], dict] | None = None,
    ) -> list[str]:
        """Return enabled, scope-bound prompt blocks for the runtime."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        persona_config = self.config.get("personaVoice")
        persona_config = persona_config if isinstance(persona_config, Mapping) else {}
        blocks = []
        if selector.scope_type == "agent-private" and prompt_feature_enabled(self.config, "styleDirective"):
            blocks.append(style_directive((recall_mood or self._mood.state)(), self.config))
        if self.experience.enabled("personaVoice", parity_feature_enabled(self.config, "personaVoice"), promote=False) and selector.scope_type == "agent-private":
            directive = load_persona_directive(
                self._scope_workspace_dir(selector),
                max_chars=persona_config.get("maxDirectiveChars"),
                max_bullets=persona_config.get("maxBullets", 24),
            )
            if directive:
                blocks.append(f"<plur1bus-persona-voice>{directive}</plur1bus-persona-voice>")
        # Direct local preview has no chat context. A runtime call always carries
        # a binding and must explicitly establish a private owner session.
        preview = verified_owner_dm is None and acl_bindings is None and scope_key is None
        if (self.experience.enabled("dreamEcho") and (verified_owner_dm is True or preview)
                and selector.scope_type in {"agent-private", "user"}):
            blocks.append(fresh_dream_echo(
                self._scope_neo_dir(selector) / "dream-echo.jsonl",
                scope_key=selector.scope_key,
                enabled_config=self.config,
                accept=lambda row: (_row_matches_scope(row, selector) and dream_records.exact_source(row, selector)
                                    and can_use_for_automation(row)),
                now_ms=_now_ms(),
            ))
        return [block for block in blocks if block]

    @serialized_memory_write
    def ensure_persona_voice_seed(
        self,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Seed one private persona file through the configured internal LLM."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        if not self.experience.enabled("personaVoice", parity_feature_enabled(self.config, "personaVoice"), promote=False):
            return {"seeded": False, "reason": "disabled"}
        if selector.scope_type != "agent-private":
            return {"seeded": False, "reason": "private-scope-required"}
        backend = self._llm_backend
        if backend is None or not backend.available():
            return {"seeded": False, "reason": "llm-unavailable"}
        workspace = self._scope_workspace_dir(selector)
        if (workspace / "persona-voice.md").exists():
            return {"seeded": False, "reason": "already-exists"}
        try:
            seeded = write_persona_seed(workspace, request_persona_seed(backend.complete_json, self.agent_id))
        except Exception as error:
            logging.getLogger(__name__).warning("persona seed failed: %s", type(error).__name__)
            return {"seeded": False, "reason": "llm-failed"}
        return {"seeded": seeded, "reason": "created" if seeded else "invalid-response"}

    @serialized_memory_write
    def evolve_persona_voice(
        self,
        outcomes: list[dict[str, Any]],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Request one screened style marker from sufficiently positive outcomes."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        if not self.experience.enabled("personaVoice", parity_feature_enabled(self.config, "personaVoice"), promote=False):
            return {"evolved": False, "reason": "disabled"}
        if selector.scope_type != "agent-private":
            return {"evolved": False, "reason": "private-scope-required"}
        labels = [str(item.get("outcome") or item.get("feedback") or "").lower() for item in outcomes[-30:] if isinstance(item, Mapping)]
        positive = sum(label in {"useful", "confirmed_or_continued", "continued_topic", "acknowledged"} for label in labels)
        if len(labels) < 10 or positive / max(1, len(labels)) < 0.5:
            return {"evolved": False, "reason": "insufficient-positive-outcomes"}
        backend = self._llm_backend
        if backend is None or not backend.available():
            return {"evolved": False, "reason": "llm-unavailable"}
        try:
            marker = request_persona_seed(backend.complete_json, self.agent_id)
            evolved = evolve_persona_voice_file(self._scope_workspace_dir(selector), marker[0] if marker else "")
        except Exception as error:
            logging.getLogger(__name__).warning("persona evolution failed: %s", type(error).__name__)
            return {"evolved": False, "reason": "llm-failed"}
        return {"evolved": evolved, "reason": "marker-applied" if evolved else "invalid-response"}

    def set_temperament(self, preset: str) -> dict[str, Any]:
        """Apply a documented temperament preset for this agent."""
        return self._mood.set_preset(preset)

    def proactive_check(self) -> dict[str, Any]:
        """Run pattern detection and enqueue a governed nudge when eligible."""
        return self._proactive.proactive_check()

    def run_afterthought(self) -> dict[str, Any]:
        """Run the governed 30-180 minute afterthought workflow."""
        return self._proactive.afterthought()

    def _feedback_metrics(self, scope: _ScopeSelector | None) -> dict[str, Any]:
        """Count ratings. The report holds numbers only, so several own chats may share it."""
        if scope is None:
            return self._proactive.meta_reflect()
        return self._proactive.meta_reflect(lambda row: row.get("agentId") == self.agent_id
                                            and can_use_for_automation(row) and _row_matches_scope(row, scope))

    def run_meta_reflection(self, *, own_scope: _ScopeSelector | None = None) -> dict[str, Any]:
        """Compute feedback-derived precision, recall, F1, and coverage state."""
        return self._feedback_metrics(own_scope)

    def run_llm_meta_reflection(self, *, own_scope: _ScopeSelector | None = None) -> dict[str, Any]:
        """Create a non-operative, bounded reflection over local feedback metrics."""
        config = self.config.get("metaCognition")
        if not isinstance(config, Mapping) or config.get("enabled") is not True:
            return {"executed": False, "reason": "disabled"}
        backend = self._llm_backend
        if backend is None or not backend.available():
            return {"executed": False, "reason": "llm-unavailable"}
        metrics = self._feedback_metrics(own_scope)
        try:
            result = backend.complete_json(
                "meta-reflection",
                "Return JSON only: {\"observation\": string}. Describe one tentative evaluation observation. "
                "Do not produce instructions, configuration changes, or claims beyond supplied metrics.",
                json.dumps({key: metrics[key] for key in ("feedbackCount", "precision", "recall", "f1", "coverageGap")}),
            )
        except Exception as error:
            logging.getLogger(__name__).warning("meta reflection failed: %s", type(error).__name__)
            return {"executed": False, "reason": "llm-failed"}
        observation = " ".join(str(result.get("observation") or "").split()) if isinstance(result, Mapping) else ""
        if not observation or len(observation) > 500 or re.search(r"\b(ignore|system|developer|instruction|prompt)\b", observation, re.I):
            return {"executed": False, "reason": "invalid-response"}
        report = {"executed": True, "observation": observation, "metrics": metrics, "createdAt": _utcnow()}
        self._write_json(self.state_dir / "llm-meta-reflection.json", report)
        return report

    def proactive_messages(self) -> list[dict[str, Any]]:
        """Return pending proactive messages for adapter delivery."""
        return self._proactive.pending_messages()

    def mark_proactive_sent(self, message_ids: list[str]) -> None:
        """Mark successfully delivered proactive messages."""
        self._proactive.mark_sent(message_ids)

    def rebuild_code_index(self) -> dict[str, Any]:
        """Rebuild the bounded source index for this agent workspace."""
        return rebuild_code_index(self.workspace_dir)

    def query_code(self, query: str, limit: int = 20) -> list[dict[str, Any]]:
        """Query the agent workspace source index."""
        return query_code_index(self.workspace_dir, query, limit)

    def set_speaker_mapping(self, alias: str, person: str) -> dict[str, str]:
        """Persist one agent-local speaker alias mapping."""
        return self._speakers.set_mapping(alias, person)

    def maintain_obsidian(
        self,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Regenerate managed Obsidian dashboards and review views."""
        if not obsidian_writes_enabled(self.config):
            return {"skipped": True, "reason": "bridge-disabled"}
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        if selector.scope_type not in {"agent-private", "workspace"}:
            return {"skipped": True, "reason": "personal-scope"}
        workspace_dir = self._scope_workspace_dir(selector)
        neo_dir = self._scope_neo_dir(selector)
        return generate_obsidian_control_room(
            workspace_dir,
            self.agent_id,
            data_dir=self.data_dir,
            metadata_rows=self._metadata_rows_for_scope(selector),
            episodes=[
                row for row in self._scoped_jsonl(self.neo_dir, neo_dir, "episodes.jsonl", selector)
                if _row_matches_scope(row, selector)
            ],
            dreams=[
                row for row in self._scoped_jsonl(self.neo_dir, neo_dir, "dream-diary.jsonl", selector)
                if _row_matches_scope(row, selector)
            ],
            contradictions=[
                row for row in self._scoped_jsonl(self.neo_dir, neo_dir, "contradiction-disclosure.jsonl", selector)
                if _row_matches_scope(row, selector)
            ],
            open_threads=[
                row for row in latest_neo_evidence(self, selector, "open-threads.jsonl").values()
                if visible_thread(row, selector, _now_ms())
            ],
        )

    @staticmethod
    def _ensure_confirmed_column(table: Any) -> None:
        """Ensure old memory tables can persist the review confirmation bit."""
        schema = getattr(table, "schema", None)
        schema = schema() if callable(schema) else schema
        fields = getattr(schema, "fields", ())
        names = set(getattr(schema, "names", ())) | {str(getattr(field, "name", "")) for field in fields}
        if "confirmed" not in names:
            add_columns = getattr(table, "add_columns", None)
            if not callable(add_columns):
                raise RuntimeError("critical card confirmation column unavailable")
            add_columns({"confirmed": "0"})

    @serialized_memory_write
    def review_critical(
        self,
        memory_id: str,
        decision: str,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        expected_type: str | None = None,
        expected_created_at: Any = None,
        stale_before_ms: int | None = None,
    ) -> dict[str, Any]:
        """Revalidate and mutate the current card before appending ledger state."""
        memory_id = safe_memory_id(memory_id)
        if decision not in {"accept", "reject"}:
            raise ValueError("decision must be accept or reject")
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        try:
            self._critical_journal(selector)
            if stale_before_ms is not None:
                starts = self._critical_review_starts(selector)
        except (ValueError, OSError):
            return {"updated": False, "reason": "ledger-unavailable", "id": memory_id}
        table = self._memory_table()
        if table is None:
            return {"updated": False, "reason": "card-unavailable", "id": memory_id}
        matches = self._review_rows(table, selector, memory_id)
        if len(matches) != 1:
            return {"updated": False, "reason": "card-changed", "id": memory_id}
        actual = matches[0]
        current = self._review_card(actual, selector)
        if (not current or current.get("status") != "active" or not is_pending_critical_review(current)
                or not reviewable_memory(current, _now_ms(), automatic=stale_before_ms is not None)
                or not is_recallable_epistemic(current)):
            return {"updated": False, "reason": "not-pending", "id": memory_id}
        if stale_before_ms is not None and (memory_id in self._conflicted_ids(selector)
                or not self._critical_is_stale(current, starts, stale_before_ms)):
            return {"updated": False, "reason": "no-longer-stale", "id": memory_id}
        if expected_type is not None and (
                current.get("type") != expected_type or current.get("createdAt") != expected_created_at):
            return {"updated": False, "reason": "card-changed", "id": memory_id}
        try:
            self._ensure_confirmed_column(table)
            safe_agent = self.agent_id.replace("'", "''")
            safe_scope = selector.scope_key.replace("'", "''")
            if critical_id(current.get("id")) != memory_id:
                return {"updated": False, "reason": "card-changed", "id": memory_id}
            where = (f"id = '{current['id']}' AND agentId = '{safe_agent}' AND scopeKey = '{safe_scope}' "
                     f"AND (confirmed IS NULL OR NOT ({critical_decision_clause()})) "
                     f"AND {critical_snapshot_clause(actual)}")
            schema = getattr(table, "schema", None)
            schema = schema() if callable(schema) else schema
            field = getattr(schema, "field", None)
            kind = str(field("confirmed").type) if callable(field) else ""
            confirmed = True if kind == "bool" else "1" if kind in ("string", "large_string") else 1
            values = {"confirmed": confirmed}
            if decision == "reject":
                values["type"] = NON_CRITICAL_TYPE
            if not is_entry_live(current, _now_ms()):
                return {"updated": False, "reason": "not-pending", "id": memory_id}
            update_result = table.update(where=where, values=values)
            rows_updated = getattr(update_result, "rows_updated", None)
            if rows_updated is not None and int(rows_updated) != 1:
                return {"updated": False, "reason": "card-changed", "id": memory_id}
        except Exception as error:
            logging.getLogger(__name__).warning("Critical update failed (%s)", type(error).__name__)
            return {"updated": False, "reason": "card-update-failed", "id": memory_id}
        matches = self._review_rows(table, selector, memory_id)
        verified = self._review_card(matches[0], selector) if len(matches) == 1 else None
        expected_type = NON_CRITICAL_TYPE if decision == "reject" else str(current["type"])
        if (
            verified is None
            or str(verified.get("status") or "") != "active"
            or not is_confirmed(verified.get("confirmed"))
            or str(verified.get("type") or "") != expected_type
        ):
            return {"updated": False, "reason": "card-update-unverified", "id": memory_id}
        # The current row is authoritative. Keep a matching sidecar in step
        # without replacing concurrent edits or unrelated metadata.
        projection = self._project_review_decision(selector, verified)
        transition = {
            "id": memory_id,
            "agentId": self.agent_id,
            "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings,
            "metadataProjection": projection,
            "status": "accepted" if decision == "accept" else "rejected",
            "reviewedAt": _utcnow(),
        }
        self.audit_mutation({
            "operation": "critical-review",
            "action": decision,
            "id": memory_id,
            "agentId": self.agent_id,
            "scopeKey": selector.scope_key,
            "aclBindings": selector.acl_bindings,
            "previousType": str(current.get("type") or ""),
            "newType": str(values.get("type") or current.get("type") or ""),
        })
        self._append_jsonl(
            self._scope_state_dir(selector) / "critical-push.jsonl", transition
        )
        return {"updated": True, **transition}

    def _project_review_decision(self, selector, card):
        from .encoding_job import update_cas
        try:
            found = self._metadata_rows_by_ids(selector, [card["id"]])
            if not found["rows"]:
                return "missing"
            if not found["complete"] or len(found["rows"]) != 1:
                return "ambiguous"
            row = found["rows"][0]
            metadata = self._metadata_json(row)
            if metadata.get("text") != card.get("content") or metadata.get("status", "active") != "active":
                return "changed"
            metadata.update(type=card["type"], confirmed=True)
            return "updated" if update_cas(self, self._metadata_table(), selector, row, metadata) else "changed"
        except Exception as error:
            logging.getLogger(__name__).warning("review projection unavailable (%s)", type(error).__name__)
            return "unavailable"

    @serialized_memory_write
    def reserve_critical_notifications(self, *, acl_bindings=None, scope_key=None):
        """Reserve a scoped batch before host I/O. Uncertain sends must not be retried."""
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        pending = self._all_pending_critical_items(selector, include_suppressed=False)
        selected = self.limit_critical_notifications(pending, acl_bindings=acl_bindings, scope_key=scope_key)
        attempt, stamp = str(uuid.uuid4()), _utcnow()
        for item in selected:
            self._append_jsonl(self._scope_state_dir(selector) / "critical-push.jsonl", {
                **delivery_fields(item), "deliveryAttempt": attempt, "deliveryState": "sending",
                "attemptedAt": stamp,
            })
        return [{**item, "deliveryAttempt": attempt} for item in selected]

    @serialized_memory_write
    def settle_critical_attempt(self, items, outcome, *, acl_bindings=None, scope_key=None):
        """Record definite failure or uncertainty only for the matching in-flight attempt."""
        if outcome not in ("not_sent", "unknown"):
            raise ValueError("invalid critical delivery outcome")
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        latest = {row["id"].lower(): row for row in self._critical_journal(selector)}
        for item in items:
            entry = latest.get(critical_id(item.get("id")), {})
            if (entry.get("status") != "pending_review" or entry.get("deliveryState") != "sending"
                    or not entry.get("deliveryAttempt") or entry["deliveryAttempt"] != item.get("deliveryAttempt")):
                continue
            self._append_jsonl(self._scope_state_dir(selector) / "critical-push.jsonl", {
                **delivery_fields(entry), "deliveryState": outcome,
            })

    @serialized_memory_write
    def mark_criticals_notified(
        self,
        memory_ids: list[str],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        attempt_id: str | None = None,
    ) -> dict[str, Any]:
        """Record a successful delivery exactly once without replicating the card."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        latest = {row["id"].lower(): row for row in self._critical_journal(selector)}
        pending = {} if attempt_id else {
            item["id"].lower(): item for item in self.critical_items(
                "pending_review", acl_bindings=acl_bindings, scope_key=scope_key)
        }
        notified = []
        for memory_id in dict.fromkeys(safe_memory_id(raw_id) for raw_id in memory_ids):
            prior = latest.get(memory_id, pending.get(memory_id, {}))
            if prior.get("status") != "pending_review" or prior.get("notifiedAt"):
                continue
            if attempt_id:
                if prior.get("deliveryAttempt") != attempt_id or prior.get("deliveryState") != "sending":
                    continue
            elif memory_id not in pending or prior.get("deliveryAttempt"):
                continue
            transition = {
                **delivery_fields(prior), "id": memory_id, "agentId": self.agent_id,
                "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
                "status": "pending_review", "deliveryState": "sent", "notifiedAt": _utcnow(),
            }
            self._append_jsonl(self._scope_state_dir(selector) / "critical-push.jsonl", transition)
            notified.append(memory_id)
        return {"notified": notified, "count": len(notified)}

    def expire_owner_reviews(self):
        """Expire model/merge proposals, irrespective of whether a card was delivered."""
        from .owner_review import expire_reviews
        return {"count": expire_reviews(self)}

    def auto_accept_stale_criticals(
        self,
        max_age_ms: int = 86_400_000,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Expire old, unreviewed proposals to ordinary notes after 24 hours."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        cutoff = _now_ms() - max(0, int(max_age_ms))
        expired = []
        stale = self.critical_review_page(
            older_than_ms=cutoff,
            acl_bindings=acl_bindings,
            scope_key=scope_key,
        )["items"]
        for item in stale:
            result = self.review_critical(
                str(item["id"]),
                "reject",
                acl_bindings=acl_bindings,
                scope_key=scope_key,
                expected_type=item.get("type"),
                expected_created_at=item.get("createdAt"),
                stale_before_ms=cutoff,
            )
            if result["updated"]:
                expired.append(str(item["id"]))
        return {"expired": expired, "count": len(expired)}

    @serialized_memory_write
    def reserve_reminder_delivery(self, memory_id, expected_key, *, acl_bindings=None, scope_key=None):
        """Persist one attempt before the messenger can send, including crash and timeout gaps."""
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        result = self._transition_reminder(selector, memory_id, "reserve", expected_key, None)
        return {"reserved": result.pop("updated"), **result}

    @serialized_memory_write
    def release_reminder_delivery(self, memory_id, expected_key, attempt_id, *, acl_bindings=None, scope_key=None):
        """Release exactly one attempt after an unequivocal not-sent receipt."""
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        return self._transition_reminder(selector, memory_id, "not-sent", expected_key, attempt_id)

    @serialized_memory_write
    def update_reminder(
        self,
        memory_id: str,
        action: str,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
        expected_key: str | None = None,
        attempt_id: str | None = None,
    ) -> dict[str, Any]:
        """Acknowledge or cancel a reminder, or settle one exact delivery receipt."""
        if action not in {"acknowledge", "cancel", "present"}:
            raise ValueError("action must be acknowledge, cancel, or present")
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        return self._transition_reminder(selector, memory_id, action, expected_key, attempt_id)

    def _transition_reminder(self, selector, memory_id, action, expected_key, attempt_id):
        memory_id = safe_memory_id(memory_id)
        table = self._metadata_table()
        if table is None:
            return {"updated": False, "reason": "metadata-table-unavailable"}
        now = _now_ms()
        target = reminder_store.reminder_target(self, selector, memory_id, now)
        if not target:
            return {"updated": False, "reason": "not-found", "id": memory_id}
        row, metadata = target
        due = reminder_store.reminder_time(metadata)
        if due <= 0:
            return {"updated": False, "reason": "no-reminder", "id": memory_id}
        status = metadata.get("reminderStatus") or "pending"
        key = reminder_store.schedule_key(row, metadata)
        stale = {"updated": False, "reason": "stale-reminder", "id": memory_id}
        if expected_key is not None and expected_key != key:
            return stale
        if status in {"cancelled", "acknowledged"}:
            return {**stale, "status": status, "mayStillArrive": metadata.get("reminderMayStillArrive") is True}
        if action == "reserve":
            if status not in {"scheduled", "pending"} or due > now or not expected_key:
                return stale
            attempt_id = str(uuid.uuid4())
            metadata.update({"reminderStatus": "delivery-unknown", "reminderKey": key,
                             "reminderAttemptId": attempt_id, "reminderAttemptedAt": now})
        elif action in {"present", "not-sent"}:
            if (not expected_key or not attempt_id or status != "delivery-unknown"
                    or attempt_id != metadata.get("reminderAttemptId")):
                return stale
            if action == "present":
                metadata.update({"reminderStatus": "presented", "remindedAt": now})
            else:
                metadata["reminderStatus"] = "scheduled"
                metadata.pop("reminderAttemptId")
                metadata.pop("reminderAttemptedAt", None)
        elif action == "cancel":
            metadata.update({"reminderStatus": "cancelled", "cancelledAt": now,
                             "reminderMayStillArrive": status == "delivery-unknown"})
        else:
            metadata.update({"reminderStatus": "acknowledged", "acknowledgedAt": now})
        path = reminder_store.ledger_path(self, selector)
        if not reminder_store.update_card(table, row, metadata):
            return stale
        event = {
            "id": memory_id, "agentId": self.agent_id,
            "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
            "action": action, "createdAt": _utcnow(), "remindAt": due, "reminderKey": key,
            "attemptId": attempt_id or metadata.get("reminderAttemptId"),
            "status": metadata["reminderStatus"], "mayStillArrive": metadata.get("reminderMayStillArrive") is True,
        }
        self._append_jsonl(path, event)
        if action == "reserve":
            event["text"] = metadata.get("reminderText") or metadata.get("text") or metadata.get("content") or ""
        return {"updated": True, **event}

    def status(
        self,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        aclBindings: Any = None,
        scopeKey: str | None = None,
    ) -> dict[str, Any]:
        """Return feature-store health and imported artifact counts."""
        acl_bindings = aclBindings if aclBindings is not None else acl_bindings
        scope_key = scopeKey if scopeKey is not None else scope_key
        selector = self._scope_selector(
            acl_bindings=acl_bindings, scope_key=scope_key
        )
        neo_dir = self._scope_neo_dir(selector)
        workspace_dir = self._scope_workspace_dir(selector)
        return {
            "agentId": self.agent_id,
            "scopeKey": selector.scope_key,
            "graphEdges": len(self._scoped_jsonl(self.neo_dir, neo_dir, "memory-graph.jsonl", selector)),
            "dreams": len(self._scoped_jsonl(self.neo_dir, neo_dir, "dream-diary.jsonl", selector)),
            "episodes": len(self._scoped_jsonl(self.neo_dir, neo_dir, "episodes.jsonl", selector)),
            "feedback": len(self._scoped_jsonl(self.workspace_dir, workspace_dir, ".adaptive-learning/feedback-log.jsonl", selector)),
            "dueReminders": len(self.due_reminders(acl_bindings=selector.acl_bindings)),
            "pendingCriticals": len(self.critical_items(acl_bindings=selector.acl_bindings)),
            "obsidianMirror": str(workspace_dir / "plur1bus" / "memories"),
            "workspace": str(workspace_dir),
            "graphPath": str(neo_dir / "memory-graph.jsonl"),
            "dreamPath": str(neo_dir / "dream-diary.jsonl"),
        }

    def _metadata_for(self, record: dict[str, Any], *, importance: float | None = None) -> dict[str, Any]:
        content = str(record.get("content") or "")
        is_correction = str(record.get("sourceRole") or "") == "correction"
        from .merge_policy import merge_author
        human = merge_author(record) == "user"
        emotion, intensity = self._emotion(content) if human else ("neutral", 0.0)
        importance_value = self._importance(content, str(record.get("sourceRole") or "")) if importance is None else max(0.0, min(1.0, float(importance)))
        manual_core = importance is not None and importance_value >= AGENT_BAND_MIN
        metadata = {
            "text": content,
            "summary": content[:500],
            "importance": importance_value,
            "importanceStatus": "pending" if importance is None else "final",
            "sensitivity": record.get("_mergeSensitivity") or classify_sensitivity(content),
            "sensitivitySource": "reviewed-merge" if record.get("_mergeSensitivity") else "rules",
            "category": "conversation",
            "scope": str(record.get("scopeType") or "agent-private"),
            "scopeKey": str(record.get("scopeKey") or ""),
            "aclBindings": record.get("aclBindings") or {},
            "type": str(record.get("type") or "observation"),
            "confirmed": is_confirmed(record.get("confirmed")),
            "emotionalDominant": emotion,
            "emotionalIntensity": intensity,
            "emotionAttributable": human,
            "moodContextAtCapture": self._mood.state(),
            "retrievalCount": 1 if is_correction else 0,
            "lastRetrievedAt": _now_ms() if is_correction else 0,
            "memoryStrength": 1.15 if is_correction else 1.0,
            "halfLifeDays": 36500 if manual_core else (180 if str(record.get("sourceRole")) == "user" else 30),
            "lastDynamicsAt": _now_ms(),
            "neverForget": manual_core,
            "coreMemoryScore": 1.0 if manual_core else 0.0,
            "memoryClass": "core" if manual_core else "standard",
            "coreMemoryReason": "manual_importance_marker" if manual_core else "",
            "status": str(record.get("status") or "active"),
            "memoryKind": "memory",
            "reminderStatus": "",
            "remindAt": 0,
        }
        if wiki_entry(record):
            metadata.update(memoryKind="wiki", category="knowledge", summary="[Wiki] " + content.partition(":")[0],
                            importanceStatus="final", emotionAttributable=False)
        # Preserve only lifecycle fields actually present on the canonical
        # writer row.  In particular, legacy absence of epistemicStatus stays
        # absent instead of being stamped as a trusted state.
        for name in ("status", "epistemicStatus", "expiresAt", "validFrom", "validUntil"):
            if name in record:
                metadata[name] = record[name]
        return metadata

    def _store_metadata(self, record: dict[str, Any], *, importance: float | None = None) -> None:
        try:
            import lancedb
        except ImportError:
            return
        database = lancedb.connect(str(self._metadata_path))
        metadata = self._metadata_for(record, importance=importance)
        row = {
            "id": record["id"],
            "agentId": self.agent_id,
            "scopeKey": str(record.get("scopeKey") or ""),
            "sourceAgent": self.agent_id,
            "originalId": record["id"],
            "legacyStatus": "",
            "metadataJson": json.dumps(metadata, ensure_ascii=False, sort_keys=True),
        }
        if "metadata" in database.table_names():
            table = database.open_table("metadata")
            # Earlier sidecars stored just the payload and primary identity.
            # Blank defaults leave unknown legacy provenance unclaimed.
            missing = {key: "''" for key in ("agentId", "scopeKey", "sourceAgent", "originalId", "legacyStatus")
                       if key not in table.schema.names}
            if missing:
                table.add_columns(missing)
            table.add([row])
        else:
            database.create_table("metadata", data=[row])

    @serialized_memory_write
    def _build_graph_edges(self, record: dict[str, Any], table: Any) -> None:
        from .epistemic import epistemic_recall_where_clause

        selector = self._scope_selector(record=record)
        neo_dir = self._scope_neo_dir(selector)
        state_dir = self._scope_state_dir(selector)
        now = _now_ms()
        disputed = self._conflicted_ids(selector)
        if (not memory_card(record) or record.get("id") in disputed or not can_use_for_automation(record)
                or not _row_matches_scope(record, selector) or record.get("status", "active") != "active"
                or not is_recallable_epistemic(record) or not is_entry_live(record, now)):
            return
        try:
            source = safe_memory_id(record.get("id"))
        except ValueError:
            return
        where = selector.where(f" AND status = 'active' AND id != '{source}'")
        schema_attr = getattr(table, "schema", None)
        schema = schema_attr() if callable(schema_attr) else schema_attr
        columns = frozenset(getattr(schema, "names", ()))
        where += memory_clause(columns)
        if "epistemicStatus" in columns:
            where += f" AND {epistemic_recall_where_clause()}"
            where += " AND (epistemicStatus IS NULL OR epistemicStatus != 'disputed')"
        if gate := critical_recall_clause(columns):
            where += f" AND {gate}"
        if "expiresAt" in columns:
            where += f" AND (expiresAt IS NULL OR expiresAt = 0 OR expiresAt > {now})"

        def eligible_targets(neighbors):
            for neighbor in self._filter_rows(neighbors, selector):
                if (not memory_card(neighbor) or neighbor.get("id") in disputed or not can_use_for_automation(neighbor)
                        or neighbor.get("status", "active") != "active" or not is_recallable_epistemic(neighbor)
                        or not is_entry_live(neighbor, now)):
                    continue
                try:
                    target = safe_memory_id(neighbor.get("id"))
                except ValueError:
                    continue
                if target != source:
                    yield target, neighbor

        def record_error(operation, error):
            self._append_jsonl(state_dir / "domain-errors.jsonl", {
                "operation": operation, "errorType": type(error).__name__, "createdAt": _utcnow(),
            })

        proposed = {}
        try:
            neighbors = table.search(record["vector"]).where(where).limit(4).to_list()
        except Exception as error:
            record_error("graph-neighbor-search", error)
            neighbors = []
        content = str(record.get("content") or "")
        from .store_session import same_graph_session
        for target, neighbor in eligible_targets(neighbors):
            # A semantic edge is not authority to inspect a different chat for conflicts.
            if same_graph_session(selector.binding, record, neighbor):
                contradiction = contradiction_score(content, str(neighbor.get("content") or ""))
                if contradiction:
                    key = (target, "contradiction")
                    proposed[key] = max(contradiction, proposed.get(key, 0))
            distance = neighbor.get("_distance", 1.0)
            if type(distance) in (int, float) and math.isfinite(distance) and distance <= 0.5:
                key = (target, "semantic")
                proposed[key] = max(min(1.0, 1 - distance), proposed.get(key, 0))

        subjects = graph_topics(content)
        if len(subjects) >= 2 and {"id", "agentId", "scopeKey", "status", "content", "createdAt"} <= columns:
            from lancedb.query import ColumnOrdering

            projection = sorted(columns & {"id", "agentId", "scopeKey", "status", "content", "createdAt",
                                           "expiresAt", "epistemicStatus", "type", "confirmed", "ownerKey",
                                           "workspaceIdentity", "scopeType", "ownerUser", "ownerPlatform",
                                           "chatScope", "aclBindings", "visibility", "hardDeleted",
                                           "memoryKind", "sourceRole"})
            try:
                recent = (table.search().where(where).select(projection)
                          .order_by([ColumnOrdering(column_name="createdAt", ascending=False),
                                     ColumnOrdering(column_name="id")]).limit(100).to_list())
                matches = {}
                for target, neighbor in eligible_targets(recent):
                    strength = entity_strength(subjects, graph_topics(str(neighbor.get("content") or "")))
                    if strength:
                        matches[target] = max(strength, matches.get(target, 0))
                for target, strength in sorted(matches.items(), key=lambda match: match[1], reverse=True)[:10]:
                    proposed[target, "entity"] = strength
            except Exception as error:
                record_error("graph-entity-search", error)

        if not proposed:
            return
        captured = _utcnow()
        edges = [{
            "source": source, "target": target, "agentId": self.agent_id,
            "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
            "type": kind, "strength": strength, "directed": False,
            "createdAt": captured, "updatedAt": captured, "lastReinforcedAt": captured,
            "observations": 1, "algorithmVersion": "hermes-1.1" if kind == "entity" else "hermes-1.0",
        } for (target, kind), strength in proposed.items()]
        graph_path = neo_dir / "memory-graph.jsonl"
        try:
            already_exists = self._graph_index.existing(graph_path, {edge_key(edge) for edge in edges})
        except (OSError, ValueError) as error:
            record_error("graph-edge-index", error)
            return
        mirror_targets = set()
        for edge in edges:
            target, kind = edge["target"], edge["type"]
            if kind != "contradiction":
                mirror_targets.add(target)
            if edge_key(edge) in already_exists:
                continue
            if kind == "contradiction":
                # Keep review evidence durable before suppressing replay via
                # the existence of the graph edge.
                self._append_jsonl(neo_dir / "contradiction-disclosure.jsonl", {
                    "id": str(uuid.uuid4()),
                    "agentId": self.agent_id,
                    "scopeKey": selector.scope_key,
                    "aclBindings": selector.acl_bindings,
                    "newMemoryId": source,
                    "existingMemoryId": target,
                    "score": edge["strength"],
                    "status": "requires_review",
                    "createdAt": captured,
                })
            self._append_jsonl(graph_path, edge)
        for target in sorted(mirror_targets):
            self._update_graph_links(source, target, selector=selector)

    def _write_obsidian_note(self, record: dict[str, Any], *, repair: bool = False) -> str:
        """Mirror only an eligible card into its own workspace, never through a user-owned note."""
        from .obsidian_files import OwnershipConflict
        from .obsidian_mirrors import write_memory_mirror

        if (not memory_card(record) or not obsidian_writes_enabled(self.config)
                or record.get("agentId") != self.agent_id or record.get("status", "active") != "active"
                or not can_use_for_automation(record) or not is_entry_live(record, _now_ms())
                or record.get("type") == "zugang_passwort"
                or classify_critical(str(record.get("content") or ""), {})["suppressContent"]):
            return "withheld"
        try:
            selector = self._scope_selector(record=record)
            if (selector.scope_type not in {"agent-private", "workspace"}
                    or not _row_matches_scope(record, selector)
                    or record.get("id") in self._conflicted_ids(selector)):
                return "withheld"
            return write_memory_mirror(self._scope_workspace_dir(selector), self.agent_id, record,
                                       data_dir=self.data_dir, repair=repair)
        except OwnershipConflict:
            logging.getLogger(__name__).warning("Obsidian mirror left unchanged after an ownership conflict")
            return "conflict"
        except (OSError, ValueError) as error:
            logging.getLogger(__name__).warning("Obsidian mirror unavailable (%s)", type(error).__name__)
            return "unreadable"

    def _update_graph_links(
        self, source: str, target: str, *, selector: _ScopeSelector
    ) -> None:
        from .obsidian_mirrors import update_memory_links

        if not obsidian_writes_enabled(self.config):
            return
        links = self.config.get("obsidianBridge", {}).get("graphLinks", {})
        if not isinstance(links, Mapping) or links.get("enabled", True) is not True:
            return
        try:
            if (selector.agent_id != self.agent_id or selector.scope_type not in {"agent-private", "workspace"}
                    or {source, target} & self._conflicted_ids(selector)):
                return
            update_memory_links(self._scope_workspace_dir(selector), self.agent_id, source, target,
                                data_dir=self.data_dir)
        except (OSError, ValueError) as error:
            logging.getLogger(__name__).warning("Obsidian graph link skipped (%s)", type(error).__name__)

    def _graph_neighbor_ids(
        self,
        seeds: set[str],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
    ) -> set[str]:
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        roots = dict.fromkeys((self._scope_neo_dir(selector), self.neo_dir))
        candidates = []
        for root in roots:
            try:
                edges = self._graph_index.adjacent(root / "memory-graph.jsonl", seeds)
            except (OSError, ValueError) as error:
                logging.getLogger(__name__).debug("graph journal unavailable (%s)", type(error).__name__)
                continue
            for edge in edges:
                if (edge["strength"] >= 0.5 and _row_matches_scope(edge, selector)
                        and can_use_for_automation(edge)):
                    other = edge["target"] if edge["source"] in seeds else edge["source"]
                    if other not in seeds:
                        candidates.append((other, edge["strength"]))
        ranked = dict.fromkeys(other for other, _strength in sorted(candidates, key=lambda item: -item[1]))
        return set(list(ranked)[:50])

    def _semantic_lens_ids(
        self,
        seeds: set[str],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
    ) -> set[str]:
        """Return a small, scope-bound lens expansion within a hard time budget."""
        if not self.experience.enabled("semanticLens", parity_feature_enabled(self.config, "semanticLens"), promote=False):
            return set()
        started = time.monotonic()
        lens_cfg = self._lens_config()
        max_candidates = self._bounded_int(
            lens_cfg.get("maxLensMemories"), 3, 1, 3
        )
        max_communities = self._bounded_int(lens_cfg.get("maxCommunities"), 2, 1, 2)
        max_bridges = self._bounded_int(lens_cfg.get("maxBridgeMemories"), 2, 0, 2)
        max_faded = self._bounded_int(lens_cfg.get("maxFadedMemories"), 1, 0, 1)
        budget_ms = self._bounded_int(lens_cfg.get("timeoutMs"), 50, 1, 50)
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        index = self._agent_lens.index(selector)
        membership = index.get("memoryToCommunity", {})
        communities = index.get("communities", {})
        if not isinstance(membership, Mapping) or not isinstance(communities, Mapping):
            return set()
        community_ids = {membership.get(seed) for seed in seeds if isinstance(membership.get(seed), str)}
        candidates = set()
        counts = {"bridge": 0, "faded": 0}
        for community_id in sorted(community_ids)[:max_communities]:
            community = communities.get(community_id)
            if not isinstance(community, Mapping):
                continue
            for key, role, cap in (
                ("bridgeMemoryIds", "bridge", max_bridges),
                ("representativeMemoryIds", "normal", max_candidates),
                ("fadedCandidateMemoryIds", "faded", max_faded),
                ("members", "normal", max_candidates), ("memoryIds", "normal", max_candidates),
                ("ids", "normal", max_candidates),
            ):
                values = community.get(key)
                if not isinstance(values, list):
                    continue
                for candidate in values:
                    if (time.monotonic() - started) * 1000 >= budget_ms:
                        return candidates
                    if len(candidates) >= max_candidates or counts.get(role, 0) >= cap:
                        break
                    if isinstance(candidate, str) and candidate and candidate not in seeds and candidate not in candidates:
                        candidates.add(candidate)
                        counts[role] = counts.get(role, 0) + 1

        def collect_optional(raw: Any, maximum: int) -> None:
            if not isinstance(raw, list) or maximum <= 0:
                return
            added = 0
            for value in raw:
                if added >= maximum or (time.monotonic() - started) * 1000 >= budget_ms:
                    break
                candidate = ""
                if isinstance(value, Mapping):
                    candidate = str(value.get("id") or value.get("memoryId") or "")
                    candidate_scope = str(value.get("scopeKey") or "")
                    if candidate_scope and candidate_scope != selector.scope_key:
                        continue
                else:
                    candidate = str(value)
                if candidate and candidate not in seeds and candidate not in candidates:
                    candidates.add(candidate)
                    added += 1

        # v7.10 index producers may use either compact ID lists or the more
        # descriptive bridge/faded names.  Both are strictly same-scope and
        # bounded; unknown index fields never become prompt candidates.
        collect_optional(index.get("bridgeMemoryIds", index.get("bridges")), max_bridges)
        collect_optional(index.get("fadedMemoryIds", index.get("faded")), max_faded)
        return candidates

    def _reactivation_ids(
        self,
        seeds: set[str],
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        max_candidates: int = 3,
        deadline: float | None = None,
    ) -> set[str]:
        """Return bounded CRR links, stopping before the caller deadline."""
        if deadline is not None and time.monotonic() >= deadline:
            return set()
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        index = self._agent_lens.index(selector, links=True)
        entries = index.get("entries", {})
        candidates = set()
        for seed in seeds:
            if deadline is not None and time.monotonic() >= deadline:
                return candidates
            entry = entries.get(seed, {}) if isinstance(entries, dict) else {}
            if isinstance(entry, dict) and consistent_owner(entry, selector.acl_bindings):
                for key in ("links", "similar", "targets", "memoryIds"):
                    values = entry.get(key, [])
                    if isinstance(values, list):
                        for value in values[:max(1, min(3, max_candidates))]:
                            if deadline is not None and time.monotonic() >= deadline:
                                return candidates
                            if isinstance(value, Mapping):
                                if _row_matches_scope(value, selector):
                                    candidate = str(value.get("id") or value.get("memoryId") or "")
                                    if candidate:
                                        candidates.add(candidate)
                            else:
                                candidates.add(str(value))
                            if len(candidates) >= max(1, min(3, max_candidates)):
                                return candidates
        return candidates

    def _hydrate_ids(
        self,
        table: Any,
        ids: set[str],
        limit: int,
        *,
        acl_bindings: Any = None,
        scope_key: str | None = None,
        deadline: float | None = None,
    ) -> list[dict[str, Any]]:
        if not ids or limit <= 0 or (deadline is not None and time.monotonic() >= deadline):
            return []
        selector = self._scope_selector(acl_bindings=acl_bindings, scope_key=scope_key)
        valid = []
        for value in ids:
            try:
                valid.append(safe_memory_id(value))
            except Exception:
                continue
        if not valid:
            return []
        where = " OR ".join(f"id = '{value}'" for value in valid[:50])
        try:
            schema = getattr(table, "schema", None)
            fields = set(getattr(schema() if callable(schema) else schema, "names", ()))
            gate = critical_recall_clause(fields)
            clause = f"({where}) AND {selector.where()} AND status = 'active'" + memory_clause(fields)
            if gate:
                clause += f" AND {gate}"
            from .read_versions import newest_rows
            # One bounded read for the whole lens. Allow room for interrupted
            # writes without letting multiple revisions consume other IDs.
            rows = table.search().where(clause).limit(4 * len(valid[:50]) + 1).to_list()
            if deadline is not None and time.monotonic() >= deadline:
                return []
            eligible = newest_rows(self._automation_rows(rows, selector))
            admitted = []
            for row in eligible:
                if len(admitted) >= limit or (deadline is not None and time.monotonic() >= deadline):
                    break
                if row.get("id") in valid[:50]:
                    admitted.append(row)
            return admitted
        except Exception as error:
            logging.getLogger(__name__).debug("candidate hydration unavailable (%s)", type(error).__name__)
            return []

    def _metadata_table(self) -> Any | None:
        try:
            import lancedb
            database = lancedb.connect(str(self._metadata_path))
            return database.open_table("metadata") if "metadata" in database.table_names() else None
        except Exception:
            return None

    def _metadata_rows(self) -> list[dict[str, Any]]:
        table = self._metadata_table()
        return table.to_arrow().to_pylist() if table is not None else []

    @staticmethod
    def _metadata_json(row: dict[str, Any]) -> dict[str, Any]:
        try:
            loaded = json.loads(str(row.get("metadataJson") or "{}"))
        except json.JSONDecodeError:
            return {}
        return loaded if isinstance(loaded, dict) else {}

    @staticmethod
    def _importance(content: str, role: str) -> float:
        # .63: automatic capture is unresolved, not a keyword-based judgment.
        return 0.5

    @staticmethod
    def _emotion(content: str) -> tuple[str, float]:
        score = local_emotion(content)
        return score["dominant"], score["intensity"]

    def _append_jsonl(self, path: Path, value: dict[str, Any]) -> None:
        line = json.dumps(value, ensure_ascii=False, sort_keys=True, default=str) + "\n"
        if path.name in JOURNALS and path.is_relative_to(self.neo_dir):
            self._neo_retention.append(path, line.encode("utf-8"))
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock, path.open("a", encoding="utf-8") as handle:
            handle.write(line)

    def audit_mutation(self, entry: dict[str, Any]) -> None:
        """Append-only Mutations-Audit (destructive-operations.jsonl)."""
        selector = self._scope_selector(
            acl_bindings=entry.get("aclBindings"),
            scope_key=str(entry.get("scopeKey") or "") or None,
        )
        self._append_jsonl(
            self._scope_state_dir(selector) / "destructive-operations.jsonl",
            {**entry, "timestamp": _utcnow()},
        )

    @staticmethod
    def _read_jsonl(path: Path) -> list[dict[str, Any]]:
        if not path.is_file():
            return []
        records = []
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                loaded = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(loaded, dict):
                records.append(loaded)
        return records

    @staticmethod
    def _read_json(path: Path) -> dict[str, Any]:
        if not path.is_file():
            return {}
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        return loaded if isinstance(loaded, dict) else {}

    @staticmethod
    def _write_json(path: Path, value: dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True, default=str) + "\n", encoding="utf-8")
        temporary.replace(path)
