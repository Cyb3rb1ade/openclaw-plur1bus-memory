"""Preserve interrupted Neo writes and prevent reuse of a damaged latest decision."""
from concurrent.futures import ThreadPoolExecutor
import json

import pytest

from plur1bus_hermes.neo_retention import NeoRetention


@pytest.mark.parametrize("tail", [b'{"id":"old","status":"open"}', b'{"id":"torn"', b'\xf0\x9f'])
def test_next_append_starts_a_new_line_without_editing_prior_bytes(tmp_path, tail):
    path = tmp_path / "neo" / "main" / "open-threads.jsonl"
    path.parent.mkdir(parents=True)
    path.write_bytes(tail)
    retention = NeoRetention(tmp_path)
    record = b'{"id":"new","status":"closed"}\n'
    retention.append(path, record)
    assert path.read_bytes() == tail + b"\n" + record
    assert retention._count(path) == 2


def test_concurrent_same_text_decisions_are_not_deduplicated(tmp_path):
    path = tmp_path / "neo" / "main" / "open-threads.jsonl"
    a, b = NeoRetention(tmp_path), NeoRetention(tmp_path)

    def append(index):
        item = {"id": "same", "text": "same", "revision": index,
                "status": "open" if index % 2 else "closed"}
        (a if index % 2 else b).append(path, (json.dumps(item) + "\n").encode())

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(append, range(30)))
    rows = [json.loads(line) for line in path.read_bytes().splitlines()]
    assert sorted(row["revision"] for row in rows) == list(range(30))
