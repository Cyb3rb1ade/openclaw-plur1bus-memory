"""Widen only when reranked evidence warrants it, within the configured bounds."""
from plur1bus_hermes.adaptive_width import select_recall_width


def test_flat_rerank_tail_widens_but_shadow_and_unscored_rows_do_not():
    rows = [{"rerankScore": score} for score in (0.9, 0.8, 0.7, *[0.6] * 8)]
    config = {"mode": "on", "maxExpandedMemories": 7, "maxExpandedChars": 6000}
    assert select_recall_width(rows, 3, config) == (7, 4, 6000)
    assert select_recall_width(rows, 3, {**config, "mode": "shadow"}) == (3, 2, None)
    assert select_recall_width(rows, 3, {"mode": "on", "minTailRatio": 0.9}) == (3, 2, None)
    assert select_recall_width([{}] * 12, 3, config) == (3, 2, None)


def test_group_relaxation_requires_the_same_scope_and_origin():
    rows = [{"rerankScore": 0.41, "chunkGroupId": "c", "_namespace": "a",
             "scopeKey": "private", "sourceTurnId": "t"} for _ in range(3)]
    assert select_recall_width(rows, 4, {"mode": "on"}) == (4, 4, None)
    rows[-1]["_namespace"] = "b"
    assert select_recall_width(rows, 4, {"mode": "on"}) == (4, 2, None)
