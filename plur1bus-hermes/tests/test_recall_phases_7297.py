"""The native phase line contains durations and nothing from the prompt or route."""
from __future__ import annotations

import logging
import re
from unittest.mock import Mock

import pytest

from plur1bus_hermes.runtime import Plur1busRuntime


PREFIX = "recall phases "
OLD = ["embedMs", "retrievalMs", "filterMs", "renderMs"]
DETAIL = ["setupMs", "queryEmbedMs", "annMs", "fallbackMs", "refineMs", "lexicalMs", "scopeMs",
          "rerankMs", "mergeMs", "graphMs", "neighborMs", "smallToBigMs", "emotionMs", "finishMs", "otherMs"]


def durations(log):
    found = [line.getMessage() for line in log.records if line.getMessage().startswith(PREFIX)]
    assert len(found) == 1
    fields = found[0][len(PREFIX):].split()
    assert all(re.fullmatch(r"[a-zA-Z]+Ms=\d+\.\d", field) for field in fields)
    parsed = {field.split("=")[0]: float(field.split("=")[1]) for field in fields}
    assert len(parsed) == len(fields)
    assert list(parsed) == OLD + ["totalMs"] + DETAIL
    assert sum(parsed[key] for key in OLD) == pytest.approx(parsed["totalMs"], abs=.3)
    assert sum(parsed[key] for key in DETAIL + ["filterMs"]) == pytest.approx(parsed["totalMs"], abs=.9)
    return parsed


def make(root, *, scope=None, **overrides):
    runtime = Plur1busRuntime(root, {"embedding": {"dimensions": 2}, "styleDirective": {"enabled": True},
                                   "recall": {"queryRefinement": False}, **overrides}, "private-profile", scope)
    runtime._embedding.embed = lambda *_a, **_k: [1., 0.]
    runtime._domain.on_memory = lambda *_a, **_k: None
    return runtime


def test_completed_recall_reports_numeric_phases_and_reads_private_mood_once(tmp_path, caplog):
    rt = make(tmp_path)
    try:
        rt._remember("A yellow chair in the studio.", "private-session", "user")
        state = rt._domain._mood.state = Mock(return_value={"dominant": "joy", "intensity": .9})
        with caplog.at_level(logging.INFO, logger="plur1bus_hermes.runtime"):
            result = rt._recall("Remember that confidential meeting?", session_id="private-session", automatic=True)
        assert "yellow chair" in result and "Match positive energy" in result
        assert "memory-meta-cognition" in result
        state.assert_called_once_with()
        values = durations(caplog)
        assert values["refineMs"] == values["fallbackMs"] == 0
    finally:
        rt.shutdown()


@pytest.mark.parametrize("kind", ["no-store", "fallback-disabled", "fallback-hit", "private-disabled", "workspace"])
def test_early_and_fallback_paths_keep_their_result_and_never_consult_unneeded_mood(tmp_path, caplog, kind):
    rt = make(tmp_path, scope={"scopeType": "workspace", "workspaceIdentity": "work"} if kind == "workspace" else None,
              styleDirective={"enabled": kind == "workspace"}, continuityEngine={"enabled": kind != "private-disabled"})
    try:
        if kind != "no-store":
            rt._remember("A yellow chair in the studio.", "private-session", "user")
        if kind.startswith("fallback"):
            rt._automatic_embedding = lambda *_args: None
            rt.config["recall"]["keywordFallback"] = kind == "fallback-hit"
        state = rt._domain._mood.state = Mock(return_value={"dominant": "joy", "intensity": .9})
        with caplog.at_level(logging.INFO, logger="plur1bus_hermes.runtime"):
            result = rt._recall("Remember the chair?", automatic=True)
        if kind in {"no-store", "fallback-disabled"}:
            assert result == ""
        else:
            assert "yellow chair" in result
        if kind == "fallback-hit":
            assert 'retrieval="keyword-recent-fallback"' in result
        else:
            state.assert_not_called()
        values = durations(caplog)
        if kind != "fallback-hit":
            assert values["emotionMs"] == 0
        if kind.startswith("fallback"):
            assert values["annMs"] == 0
    finally:
        rt.shutdown()


def test_clock_is_never_sampled_for_disabled_detail_logging():
    from plur1bus_hermes.recall_phases import RecallPhases

    logger = Mock()
    logger.isEnabledFor.return_value = False
    clock = Mock(side_effect=AssertionError("inactive timer read"))
    phases = RecallPhases(logger, 2.0, clock=clock)
    phases.mark("setupMs")
    phases.finish()
    logger.info.assert_not_called()


def test_phase_timer_accounts_for_disjoint_intervals_and_unnamed_work(caplog):
    from plur1bus_hermes.recall_phases import RecallPhases

    logger = logging.getLogger("plur1bus_hermes.runtime")
    now = [0.0]
    with caplog.at_level(logging.INFO, logger=logger.name):
        phases = RecallPhases(logger, 0.0, clock=lambda: now[0])
        for key in ("setupMs", "queryEmbedMs", "lexicalMs", "annMs", "lexicalMs", "rerankMs", None,
                    "smallToBigMs", "mergeMs", "graphMs", "filterMs", "neighborMs", "finishMs", "emotionMs"):
            now[0] += .001
            phases.mark(key)
        now[0] += .002
        phases.finish()
    values = durations(caplog)
    assert values["totalMs"] == 16
    assert values["lexicalMs"] == 2 and values["otherMs"] == 1 and values["finishMs"] == 3
    assert values["smallToBigMs"] == 1 and values["mergeMs"] == 1
