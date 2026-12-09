from concurrent.futures import ThreadPoolExecutor
import time

from plur1bus_hermes.scope_arm import find_scope_candidates


def test_scope_arm_only_adds_allowed_results_from_an_attested_seed_conversation():
    def row(identifier, session="current", namespace="primary", visible=True):
        return {"id": identifier, "sessionId": session, "_namespace": namespace, "allowed": visible}

    calls = []

    def search(namespace, session, limit):
        calls.append((namespace, session, limit))
        return [row("seed"), row("outside", session="other"), row("other", namespace="secondary"),
                row("hidden", visible=False), row("new")]

    rows = [row("seed"), row("seed-2"), row("hidden-seed", session="outside", visible=False), row("fourth", session="fourth")]
    with ThreadPoolExecutor(max_workers=1) as executor:
        deadline = time.monotonic() + 2
        assert not find_scope_candidates(rows, {}, executor, search, lambda candidate: candidate["allowed"], deadline)
        assert calls == []
        added = find_scope_candidates(
            rows, {"enabled": True, "maxScopes": 1, "maxCandidates": 4}, executor, search,
            lambda candidate: candidate["allowed"], deadline,
        )
    assert calls == [("primary", "current", 4)]
    assert added == [{**row("new"), "_scopeArm": True}]


def test_scope_arm_does_not_read_after_the_recall_deadline():
    with ThreadPoolExecutor(max_workers=1) as executor:
        def unexpected(*_args):
            raise AssertionError("an expired request must never read a table")

        assert not find_scope_candidates(
            [{"id": "seed", "sessionId": "active", "_namespace": "main"}],
            {"enabled": True}, executor, unexpected, lambda _row: True, time.monotonic() - 0.1,
        )


def test_reserved_scope_slots_do_not_displace_lexical_and_canonical_results():
    from plur1bus_hermes.scope_arm import reserve_scope_slots

    rows = [{"id": name} for name in ("best", "second", "replaceable")]
    rows += [{"id": "lexical", "_retrievalArm": "lexical"},
             {"id": "canonical", "category": "canonical"}]
    assert [row["id"] for row in reserve_scope_slots(rows, [{"id": "scope"}])] == [
        "best", "second", "lexical", "canonical", "scope",
    ]
