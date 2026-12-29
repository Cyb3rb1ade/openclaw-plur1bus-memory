"""Persistent proactive pattern, afterthought, and meta-reflection governor."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import stat
import uuid
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .critical import can_use_for_automation
from .evidence_scope import consistent_owner
from .file_lock import open_existing, open_lock
from .generation import _reject_symlink_components
from .neo_evidence import direct_nudge_eligible, latest_owned_events, matching_claims, permits_prompt, visible_thread
from .sensitivity import evidence_sensitivity
from .valid_time import is_entry_live
from .validation import resolve_inside
from .writer_lock import writer_lock


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def _read_json(path: Path, default: Any) -> Any:
    if not path.is_file():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, TypeError, ValueError):
        return default


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary, path)


def _append_jsonl(path: Path, value: dict[str, Any], *, root: Path) -> None:
    _reject_symlink_components(root, path, message="unsafe proactive outbox")
    path.parent.mkdir(parents=True, exist_ok=True)
    line = (json.dumps(value, ensure_ascii=False) + "\n").encode()
    with writer_lock(root), os.fdopen(open_lock(path), "r+b") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError("invalid proactive outbox")
        if handle.seek(0, os.SEEK_END):
            handle.seek(-1, os.SEEK_END)
            if handle.read(1) != b"\n":
                line = b"\n" + line
        handle.seek(0, os.SEEK_END)
        handle.write(line)
        handle.flush()
        os.fsync(handle.fileno())


def _proof(record):
    return hashlib.sha256(json.dumps(record, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _pattern_text(text):
    return f"Mir fällt ein wiederkehrendes Thema auf: {text[:500]}"


def _afterthought_text(text):
    return f"Mir ist zu „{text[:400]}“ noch etwas eingefallen."


def _vector(text: str, dimensions: int = 128) -> list[float]:
    vector = [0.0] * dimensions
    for token in re.findall(r"[\wäöüß-]{3,}", text.lower()):
        index = int(hashlib.sha256(token.encode("utf-8")).hexdigest()[:8], 16) % dimensions
        vector[index] += 1.0
    length = math.sqrt(sum(value * value for value in vector)) or 1.0
    return [value / length for value in vector]


def _cosine(first: list[float], second: list[float]) -> float:
    return sum(left * right for left, right in zip(first, second))


def _nearest_pattern_cluster(vector: list[float], clusters: list[dict], threshold: float) -> dict | None:
    """Use running centroids, preserving legacy decisions near ties/thresholds.

    This private path handles at most 500 nonnegative unit vectors of 128
    dimensions from _vector. 1e-10 conservatively exceeds accumulation and dot
    product roundoff for those bounds; it is not a new similarity threshold.
    """
    scored = [(_cosine(vector, cluster['_centroid']), cluster) for cluster in clusters]
    if not scored:
        return None
    scores = sorted((score for score, _ in scored), reverse=True)
    margin = 1e-10
    if (abs(scores[0]) <= margin or abs(scores[0] - threshold) <= margin
            or (len(scores) > 1 and scores[0] - scores[1] <= 2 * margin)):
        # Reproduce the original summation and strict > tie rule exactly.
        scored = [(_cosine(vector, [sum(v[d] for v in cluster['_vectors']) / len(cluster['_vectors'])
                                   for d in range(len(vector))]), cluster) for cluster in clusters]
    best, best_score = None, 0.0
    for score, cluster in scored:
        if score > best_score:
            best, best_score = cluster, score
    return best if best is not None and not best_score < threshold else None


class ProactiveEngine:
    """Agent-local persistent governor for nudges, afterthoughts, and reflection."""

    def __init__(self, state_dir: Path, neo_dir: Path, workspace_dir: Path, *, owner=None, data_dir=None) -> None:
        self.owner = dict(owner or {})
        self.state_dir = Path(state_dir)
        self.data_dir = Path(data_dir) if data_dir is not None else self.state_dir.parent
        self.neo_dir = Path(neo_dir)
        self.workspace_dir = Path(workspace_dir)

    def _owned(self, row):
        if not can_use_for_automation(row):
            return False
        return not self.owner or (row.get("agentId") == self.owner["agentId"]
                                  and consistent_owner(row, self.owner))

    def _jsonl(self, path: Path, accept: Callable[[dict[str, Any]], bool] | None = None) -> list[dict[str, Any]]:
        if path == self.neo_dir / "open-threads.jsonl" and accept is None:
            # A later invalidation must end the thread even when it carries no
            # usable text. Apply status and sensitivity only after this fold.
            events = latest_owned_events(
                self.neo_dir.parent, (self.neo_dir,), path.name,
                self._belongs,
            )
            return list(events.values())
        if not path.is_file():
            return []
        values = []
        for line in path.read_text(encoding="utf-8").splitlines():
            try:
                value = json.loads(line)
            except (TypeError, ValueError):
                continue
            if isinstance(value, dict) and (accept or self._owned)(value):
                values.append(value)
        return values

    def _jsonl_tail(self, path: Path, limit: int, *, strict_turns=False) -> list[dict[str, Any]]:
        """Read the last valid objects, not merely the last physical lines.

        Read an initial-size prefix backwards in 64 KiB chunks. Decode only
        complete LF-delimited segments, so UTF-8 boundaries stay intact;
        splitlines preserves legacy CR/Unicode separator handling as well.
        Long/no-LF segments may require more I/O, never silent truncation.
        Other journal readers deliberately retain their full-history semantics.
        """
        if type(limit) is not int or limit < 0:
            raise ValueError('invalid journal tail limit')
        if limit == 0:
            return []
        _reject_symlink_components(self.neo_dir.parent, path, message="unsafe proactive journal")
        checked = resolve_inside(str(self.neo_dir), str(path.relative_to(self.neo_dir)))
        try:
            descriptor = open_existing(checked)
        except FileNotFoundError:
            return []
        values: list[dict[str, Any]] = []
        with os.fdopen(descriptor, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                return []
            position = info.st_size
            pending: list[bytes] = []

            def consume(segment: bytes) -> bool:
                for line in reversed(segment.decode('utf-8').splitlines()):
                    if not line.strip():
                        continue
                    try:
                        value = json.loads(line)
                    except (TypeError, ValueError):
                        if strict_turns:
                            raise ValueError("damaged turn evidence")
                        logging.getLogger(__name__).debug('Skipping malformed proactive journal record')
                        continue  # Same malformed-record policy as _jsonl.
                    if strict_turns and not isinstance(value, dict):
                        raise ValueError("invalid turn event")
                    if isinstance(value, dict) and (self._belongs(value) if strict_turns else self._owned(value)):
                        values.append(value)
                        if len(values) == limit:
                            return True
                return False

            while position:
                length = min(65536, position)
                position -= length
                stream.seek(position)
                chunk = stream.read(length)
                if len(chunk) != length:
                    raise OSError('journal changed during tail read')
                parts = chunk.split(b'\n')
                if len(parts) == 1:
                    # A large record/no-LF file must not repeatedly copy its
                    # growing suffix on every chunk (quadratic work).
                    pending.append(chunk)
                    continue
                last = parts[-1] + b''.join(reversed(pending))
                pending = [parts[0]]
                if consume(last):
                    return list(reversed(values))
                for segment in reversed(parts[1:-1]):
                    if consume(segment):
                        return list(reversed(values))
            consume(b''.join(reversed(pending)))
        return list(reversed(values))

    def _belongs(self, item):
        return ((not self.owner or item.get("agentId") == self.owner.get("agentId"))
                and matching_claims(item, self.owner))

    def _pattern_turns(self):
        try:
            candidates = self._jsonl_tail(self.neo_dir / "turn-journal.jsonl", 500, strict_turns=True)
        except (OSError, ValueError) as error:
            logging.getLogger(__name__).warning("Pattern evidence unavailable (%s)", type(error).__name__)
            return []
        now = int(datetime.now(timezone.utc).timestamp() * 1000)
        if self.owner:
            # Native turn IDs are unique. Never let an earlier event survive
            # an ambiguous second row or a later explicit disqualification.
            seen, repeated = set(), set()
            for turn in candidates:
                key = turn.get("id")
                if isinstance(key, str):
                    if key in seen:
                        repeated.add(key)
                    seen.add(key)
            candidates = [item for item in candidates if str(item.get("id")) not in repeated]
        return [item for item in candidates if direct_nudge_eligible(item, self.owner, now)]

    def detect_patterns(
        self,
        *,
        min_cluster_size: int = 3,
        similarity_threshold: float = 0.55,
    ) -> dict[str, Any]:
        turns = self._pattern_turns()
        clusters: list[dict[str, Any]] = []
        for turn in turns:
            text = str(turn["content"])
            vector = _vector(text)
            best = _nearest_pattern_cluster(vector, clusters, similarity_threshold)
            if best is None:
                clusters.append({
                    "id": "p-" + hashlib.sha256(text.encode("utf-8")).hexdigest()[:12],
                    "turnIds": [str(turn.get("id") or "")],
                    "_proofs": [_proof(turn)],
                    "examples": [text[:500]],
                    "_vectors": [vector],
                    "_sum": list(vector),
                    "_centroid": vector,
                })
            else:
                best["turnIds"].append(str(turn.get("id") or ""))
                best["_proofs"].append(_proof(turn))
                best["examples"].append(text[:500])
                best["_vectors"].append(vector)
                count = len(best["_vectors"])
                best["_sum"] = [a + b for a, b in zip(best["_sum"], vector)]
                best["_centroid"] = [value / count for value in best["_sum"]]
        persisted = [
            {
                "id": cluster["id"],
                "size": len(cluster["turnIds"]),
                "turnIds": cluster["turnIds"],
                "sourceProof": _proof(cluster["_proofs"]),
                "examples": cluster["examples"][-5:],
            }
            for cluster in clusters
            if len(cluster["turnIds"]) >= min_cluster_size
        ]
        result = {"generatedAt": _utcnow(), "clusters": persisted}
        _write_json(self.state_dir / "pattern-clusters.json", result)
        return result

    def _consume_budget(self, topic_id: str, now: datetime) -> bool:
        path = self.state_dir / "proactive-governor.json"
        state = _read_json(path, {"day": "", "count": 0, "topics": {}})
        day = now.date().isoformat()
        if state.get("day") != day:
            state = {"day": day, "count": 0, "topics": {}}
        last = state.get("topics", {}).get(topic_id)
        if last:
            try:
                previous = datetime.fromisoformat(last)
            except ValueError:
                previous = now
            if (now - previous).total_seconds() < 86_400:
                return False
        if int(state.get("count") or 0) >= 3:
            return False
        state["count"] = int(state.get("count") or 0) + 1
        state.setdefault("topics", {})[topic_id] = now.isoformat()
        _write_json(path, state)
        return True

    def _enqueue(self, kind: str, topic_id: str, text: str, proof: str, source_ids=None) -> dict[str, Any]:
        message = {
            **({"agentId": self.owner["agentId"], "scopeKey": self.owner["scopeKey"]} if self.owner else {}),
            "id": str(uuid.uuid4()),
            "kind": kind,
            "topicId": topic_id,
            "sourceProof": proof,
            **({"sourceIds": source_ids} if source_ids else {}),
            "text": text[:1000],
            "status": "pending",
            "createdAt": _utcnow(),
        }
        _append_jsonl(self.state_dir / "proactive-outbox.jsonl", message, root=self.data_dir)
        return message

    def proactive_check(self, *, now: datetime | None = None) -> dict[str, Any]:
        reference = now or datetime.now(timezone.utc)
        patterns = self.detect_patterns()["clusters"]
        if not patterns:
            return {"skipped": True, "reason": "no-pattern"}
        pattern = max(patterns, key=lambda item: item["size"])
        if not self._consume_budget(str(pattern["id"]), reference):
            return {"skipped": True, "reason": "governor-budget-or-cooldown"}
        example = str(pattern["examples"][-1])
        message = self._enqueue(
            "pattern-nudge",
            str(pattern["id"]),
            _pattern_text(example), pattern["sourceProof"], pattern["turnIds"],
        )
        return {"skipped": False, "message": message}

    def afterthought(self, *, now: datetime | None = None) -> dict[str, Any]:
        reference = now or datetime.now(timezone.utc)
        episodes = self._jsonl(self.neo_dir / "episodes.jsonl")
        # Latest state per thread wins: a later closed record cannot be
        # resurrected by an earlier open record in this append-only journal.
        threads = {str(item.get("id")): item for item in
                   self._jsonl(self.neo_dir / "open-threads.jsonl") if item.get("id")}
        now_ms = int(reference.timestamp() * 1000)
        candidates = []
        for item in threads.values():
            if not visible_thread(item, self.owner, now_ms, include_corrected=True):
                continue
            timestamp = item.get("createdAt")
            if timestamp is None:
                # Legacy threads have no creation time. Only a unique matching
                # episode is evidence; an unrelated newest heartbeat is not.
                matching = [episode for episode in episodes
                            if episode.get("sessionId") == item.get("sessionId")]
                timestamp = matching[0].get("endTime") if len(matching) == 1 else None
            try:
                ended = datetime.fromisoformat(str(timestamp or ""))
            except ValueError:
                continue
            if ended.tzinfo is None:
                ended = ended.replace(tzinfo=timezone.utc)
            if 30 <= (reference - ended).total_seconds() / 60 <= 180:
                candidates.append((ended, item))
        if not candidates:
            return {"skipped": True, "reason": "no-open-outcome"}
        _, thread = max(candidates, key=lambda candidate: candidate[0])
        topic_id = "afterthought:" + str(thread.get("id") or "")
        if not self._consume_budget(topic_id, reference):
            return {"skipped": True, "reason": "governor-budget-or-cooldown"}
        message = self._enqueue(
            "afterthought",
            topic_id,
            _afterthought_text(thread["text"]), _proof(thread),
        )
        return {"skipped": False, "message": message}

    def meta_reflect(self, accept: Callable[[dict[str, Any]], bool] | None = None) -> dict[str, Any]:
        feedback = self._jsonl(
            self.workspace_dir / ".adaptive-learning" / "feedback-log.jsonl", accept
        )
        labels = [
            str(
                item.get("feedback")
                or item.get("rating")
                or item.get("value")
                or ""
            ).lower()
            for item in feedback
        ]
        positive = sum(label in {"useful", "positive", "+", "up"} for label in labels)
        negative = sum(label in {"incorrect", "negative", "-", "down"} for label in labels)
        neutral = sum(label in {"irrelevant", "neutral", "~"} for label in labels)
        precision = positive / max(1, positive + negative)
        recall = positive / max(1, positive + neutral)
        f1 = 2 * precision * recall / max(1e-9, precision + recall)
        report = {
            "generatedAt": _utcnow(),
            "feedbackCount": len(labels),
            "precision": round(precision, 4),
            "recall": round(recall, 4),
            "f1": round(f1, 4),
            "coverageGap": len(labels) < 5,
        }
        _write_json(self.state_dir / "meta-cognition-state.json", report)
        return report

    def pending_messages(self) -> list[dict[str, Any]]:
        """Return only exact current offers. A stale queue entry carries no permission."""
        latest = latest_owned_events(
            self.data_dir, (self.state_dir,), "proactive-outbox.jsonl", self._belongs,
        )
        turns, threads = None, None
        now = int(datetime.now(timezone.utc).timestamp() * 1000)
        offers = []
        for item in latest.values():
            topic, proof = item.get("topicId"), item.get("sourceProof")
            if (item.get("status") != "pending" or not isinstance(topic, str) or not proof
                    or not permits_prompt(item) or not can_use_for_automation(item) or not is_entry_live(item, now)
                    or evidence_sensitivity(item, {}) not in ("banal", "personal")):
                continue
            if item.get("kind") == "afterthought" and topic.startswith("afterthought:"):
                if threads is None:
                    threads = {row["id"]: row for row in self._jsonl(self.neo_dir / "open-threads.jsonl")}
                thread = threads.get(topic.removeprefix("afterthought:"))
                if (thread and visible_thread(thread, self.owner, now, include_corrected=True)
                        and proof == _proof(thread) and item.get("text") == _afterthought_text(thread["text"])):
                    offers.append(item)
            elif item.get("kind") == "pattern-nudge":
                ids = item.get("sourceIds")
                if (not isinstance(ids, list) or not 3 <= len(ids) <= 500
                        or not all(isinstance(k, str) for k in ids) or len(ids) != len(set(ids))):
                    continue
                if turns is None:
                    turns = {row["id"]: row for row in self._pattern_turns()}
                if (all(key in turns for key in ids) and proof == _proof([_proof(turns[k]) for k in ids])
                        and topic == "p-" + hashlib.sha256(turns[ids[0]]["content"].encode()).hexdigest()[:12]
                        and item.get("text") == _pattern_text(turns[ids[-1]]["content"])):
                    offers.append(item)
        return offers

    def mark_sent(self, message_ids: list[str]) -> None:
        pending = {item["id"]: item for item in self.pending_messages()}
        for message_id in message_ids:
            if message_id in pending:
                _append_jsonl(
                    self.state_dir / "proactive-outbox.jsonl",
                    {**pending[message_id], "status": "sent", "sentAt": _utcnow()},
                    root=self.data_dir,
                )
