"""Late speculative recall cannot spend delivery credit or inject into another scope."""
import time
from concurrent.futures import Future, ThreadPoolExecutor
from threading import Event, Thread
from uuid import uuid4

from plur1bus_hermes import recall_origins
from plur1bus_hermes.inject_budget import TRUNCATION_MARKER, apply_global_inject_budget, trim_memory_items
from plur1bus_hermes.provider import Plur1busMemoryProvider
from plur1bus_hermes.recall_neighbors import find_recall_neighbors
from plur1bus_hermes.runtime import Plur1busRuntime


def test_hydrated_whole_belongs_to_the_same_session_and_agent():
    part = {"id": "part", "sourceRole": "user", "scopeKey": "scope", "sourceTurnId": "turn",
            "content": "part", "chunkGroupId": "g", "sessionId": "real", "agentId": "mine"}
    whole = {**part, "id": "full", "chunkGroupId": "", "content": "part and more"}
    for wrong in ({"agentId": "other"}, {"sessionId": "elsewhere"}):
        assert recall_origins.prefer_whole_rows([part], [{**whole, **wrong}]) == [part]


def test_supplements_never_replace_existing_rows_or_repeat_covered_children():
    primary = {"id": "p", "content": "Before.\n- Yellow chair in the kitchen.\n- After.", "_namespace": "local",
               "scopeKey": "scope", "sessionId": "s", "sourceTurnId": "t", "sourceRole": "user", "validUntil": 23}
    child = {**primary, "id": "c", "content": "Yellow chair in the kitchen.", "chunkGroupId": "g"}
    history = {**child, "id": "old", "validFrom": 23, "validUntil": 80}
    unrelated = {**child, "id": "new", "content": "Chair from trip."}
    group = [dict(child, id=key, content=key) for key in ("one", "two", "three")]
    result = recall_origins.additional_recall_rows(
        [primary], [dict(primary, content="wrong"), child, history, unrelated, *group], group_cap=2)
    assert result == [history, unrelated]
    assert primary["content"].startswith("Before.")


def test_neighbor_does_not_duplicate_a_turn_already_shown_by_another_anchor():
    def row(card_id, offset, turn, text):
        return {"id": card_id, "_namespace": "private", "sessionId": "s", "scopeKey": "owner",
                "createdAt": 1_800_000_000_000 + offset, "sourceRole": "user", "content": text,
                "sourceTurnId": turn}
    anchors = [row("a", 0, "initial", "A"), row("b", 3000, "next", "Blue chair. More details.")]
    candidates = [row("c", 1000, "next", "Blue chair."), row("d", 5000, "third", "Finish")]
    with ThreadPoolExecutor() as executor:
        additions = find_recall_neighbors(anchors, {"enabled": True}, executor,
                                          lambda *_args: candidates, lambda _row: True, time.monotonic() + 2)
    assert [r["id"] for r in additions] == ["d"]


def test_exact_count_tracks_kept_records_despite_reordered_or_repeated_substrings():
    items = ["- Short answer\n- repeated " + "A" * 64, "- repeated", "- " + "b" * 200]
    receipt = {}
    first = trim_memory_items(items, 145, [1, 0, 2], receipt=receipt)
    assert receipt["count"] == 2 and first.startswith("- repeated")
    result = apply_global_inject_budget(
        blocks=[{"name": "memories", "text": first, "items": items, "droppable": True},
                {"name": "fixed", "text": "F" * 60}], max_chars=len(items[0]) + len(TRUNCATION_MARKER) + 70, receipt=receipt)
    assert receipt["count"] == 1 and items[1] in result
    assert apply_global_inject_budget(
        blocks=[{"name": "memories", "text": first, "items": items, "droppable": True}],
        max_chars=8, receipt=receipt) == ""
    assert receipt["count"] == 0


def test_profile_switch_during_synchronous_wait_cannot_deliver_old_results():
    provider = Plur1busMemoryProvider({"autoRecall": True})
    entered, release = Event(), Event()
    def old(*_args):
        entered.set()
        assert release.wait(3)
        return "private-old-profile"
    provider._run_recall = old
    outcome = []
    thread = Thread(target=lambda: outcome.append(provider.prefetch("question")))
    try:
        thread.start()
        assert entered.wait(2)
        provider._invalidate_prefetch()
        release.set()
        thread.join(3)
        assert outcome == [""]
        assert not provider._prefetch_cache
    finally:
        release.set()
        thread.join(3)
        provider.shutdown()


def test_consumed_result_is_not_republished_by_late_callback():
    provider = Plur1busMemoryProvider({"autoRecall": True})
    future = Future()
    future.set_result("not-for-replay")
    try:
        provider._store_prefetch_result("no-longer-outstanding", future, provider._prefetch_generation)
        assert not provider._prefetch_cache
    finally:
        provider.shutdown()


def test_reactivation_consumes_cooldown_only_after_exact_prompt_delivery(tmp_path):
    runtime = Plur1busRuntime(tmp_path, {
        "embedding": {"dimensions": 2}, "conversationReactivationRecall": {"enabled": True},
        "recall": {"queryRefinement": False, "memoriesMaxChars": 160},
    }, "main")
    provider = Plur1busMemoryProvider({"autoRecall": True})
    calls, delivered = [], []
    domain = runtime._domain
    extra = str(uuid4())
    domain._graph_neighbor_ids = lambda *_a, **_k: set()
    domain._semantic_lens_ids = lambda *_a, **_k: set()
    domain._reactivation_ids = lambda *_a, **_k: calls.append(True) or {extra}
    runtime._embedding.embed = lambda *_a, **_k: [1., 0.]
    domain.on_memory = lambda *_a, **_k: None
    try:
        runtime._remember("A separate first fact.", "other", "user")
        table, _ = runtime._table(create=False)
        base = table.search().limit(1).to_list()[0]
        domain._hydrate_ids = lambda _table, ids, *_a, **_k: [
            dict(base, content="Reactivated " + "x" * 200, id=extra, sourceTurnId=str(uuid4()))
        ] if extra in ids else []
        # A truncated, speculative answer cannot consume the trigger.
        preview = provider._run_recall("Remember the chair?", "s", runtime)
        assert len(calls) == 1 and "Reactivated" not in preview and "separate" in preview
        assert extra not in preview, "the meta-cognition block must not name dropped rows"
        provider._format_recall_context(preview)
        runtime.config["recall"]["memoriesMaxChars"] = 3000
        candidate = provider._run_recall("Remember the seat?", "s", runtime)
        assert "Reactivated" in candidate and len(calls) == 2
        assert not any(s.get("lastAttemptMs") for s in domain._reactivation_sessions.values())
        delivered.append(provider._format_recall_context(candidate))
        assert "Reactivated" in delivered[0]
        assert len([s for s in domain._reactivation_sessions.values() if s.get("lastAttemptMs")]) == 1
        assert "Reactivated" not in provider._run_recall("weiter", "s", runtime)
        assert len(calls) == 2
    finally:
        provider.shutdown()
        runtime.shutdown()


def test_first_item_too_big_does_not_emit_phantom_overlay_or_usage(tmp_path):
    receipt = {"count": 1}
    assert trim_memory_items(["a long card"], 3, receipt=receipt) == ""
    assert receipt["count"] == 0
    runtime = Plur1busRuntime(tmp_path, {"embedding": {"dimensions": 2},
        "recall": {"memoriesMaxChars": 3, "queryRefinement": False}}, "main")
    runtime._embedding.embed = lambda *_a, **_k: [1., 0.]
    try:
        key = runtime._remember("There is no room for this card.", "s", "user")
        result = runtime.recall("room", automatic=True, session_id="s")
        assert key not in result and "no room" not in result
        assert "memory-meta-cognition" not in result
    finally:
        runtime.shutdown()
