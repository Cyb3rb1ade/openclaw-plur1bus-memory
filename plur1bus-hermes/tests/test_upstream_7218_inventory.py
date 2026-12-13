"""Verify the active OpenClaw sources retained by the Hermes release."""
from functools import lru_cache
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[2]
UPSTREAM_BASE = "5a427be86ecab36a9f725974f980f01fa85e3312"  # v7.20.2
PREVIOUS_UPSTREAM = "61a75142e31674e25ef4f4a6a9743c33cc3d056b"  # v7.26.0
# Retain the merged upstream commit also in source checkouts without release tags.
UPSTREAM_HEAD = "f19b8cd030a709ba625ac73131814b31f5426e14"
SOURCE_PATHS = ("index.js", "adapter/openclaw", "engine", "lib", "scripts", "tests", "test", ".openclaw", "dist/control-ui")
# Hermes pack exclusions, portable validation fixtures, version assertions,
# and normalized trailing blanks.
REVIEWED_JS_BLOBS = {
    # PR 326. Preserve provider stops and validate knowledge before replay.
    "engine/knowledge/knowledge-completion.js": "d97a0b3c8e6ff23883c4b93773270a9b49b5bc8a",
    "engine/runtime/llm-calls.js": "a084e04f53d21483afc509374e88ca7b422bd279",
    "engine/tools/memory-tools.js": "386f5be7399e984d01a2cf31fca1048598ceedbf",
    "lib/llm-call.js": "31fc5599898cc27f557977dc7b4ace705233b9b5",
    "lib/llm-result-cache.js": "29b10d59f44d3bf8fd9930605d0b0d87c15b8eca",
    "tests/knowledge-update-truncation.test.js": "8e2acd9cd7aa18c9ac9b636986155af2201360b9",
    "tests/llm-call.test.js": "19cb958687efcbae0ebc2da8870ebca238134cd8",
    "tests/llm-result-cache.test.js": "b711de13c708cbef1bab31acf05c608f8fd986a4",
    # Upstream PR 324. A pruned Lance transaction must not abort a media copy.
    "lib/reembedding/lance-backend.js": "62f5a6c542c36988982cb2913def0030bfe872f2",
    "tests/reembedding-lance-backend.test.js": "f6699717968c2c7fb472d03e078e7591197e241b",
    "lib/local-inference/runtime.js": "7c26df7f66893673cdc8b3c278f711869f7f13b1",
    "scripts/lib/deploy-integrity.mjs": "db08905473180bef2ed312efebf2d638fb34e93b",
    "tests/db-adapter-timeouts.test.js": "019aa6650d7b272a13d3acdcdde53e2a34532f7b",
    "tests/dev-openclaw-pin.test.js": "8eea9de81178136589ebcdbd564fa11938a59219",
    "tests/release-750-compat.test.js": "1df51d2d43f739f8a85d546c28e767802e90cd6e",
    "scripts/lib/host-run-keys.mjs": "8a80a5f8dcf3c219d10ad9581a9d1e7393d07209",
    "scripts/lib/memory-backfill.mjs": "98f7162b8a6355c96db3ff41179e3c4ea4c9a2b5",
}


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True)


def historical_commits(base, head):
    """Use the eight-character commit IDs written in the historical audits."""
    commits = git("log", "--no-merges", "--format=%H", f"{base}..{head}").splitlines()
    return [commit[:8] for commit in commits]


@lru_cache(maxsize=1)
def upstream_delta():
    """Pin additions and deletions separately, including both ends of a move."""
    changed = git("diff", "--name-status", "--no-renames", "-z", UPSTREAM_BASE, UPSTREAM_HEAD,
                  "--", *SOURCE_PATHS).split("\0")
    assert changed.pop() == ""
    assert len(changed) % 2 == 0
    return {path: status for status, path in zip(changed[::2], changed[1::2])}


@lru_cache(maxsize=1)
def upstream_blobs():
    """Load canonical blob IDs once for use by all the retained inventories."""
    entries = git("ls-tree", "-r", "-z", UPSTREAM_HEAD, "--", *SOURCE_PATHS).split("\0")
    result = {}
    for entry in filter(None, entries):
        metadata, path = entry.split("\t", 1)
        _mode, kind, digest = metadata.split()
        assert kind == "blob", path
        result[path] = digest
    return result


def assert_active_upstream_file(path):
    """Check the exact current source blob or an explicitly upstream-deleted path."""
    if upstream_delta().get(path) == "D":
        candidate = ROOT / path
        assert not candidate.exists() and not candidate.is_symlink(), path
        return
    expected = REVIEWED_JS_BLOBS.get(path, upstream_blobs()[path])
    # Windows autocrlf is normalized by Git's clean conversion, not by
    # decoding the blob as text and ignoring whitespace or binary changes.
    assert git("hash-object", "--path=" + path, path).strip() == expected, path


def test_current_upstream_release_is_retained_at_exact_pin():
    assert git("rev-parse", "v7.26.0^{}").strip() == PREVIOUS_UPSTREAM
    assert git("rev-parse", UPSTREAM_HEAD + "^{commit}").strip() == UPSTREAM_HEAD
    if git("tag", "--list", "v7.27.3").strip():
        assert git("rev-parse", "v7.27.3^{}").strip() == UPSTREAM_HEAD
    inventory = git("log", "--reverse", "--topo-order", "--format=%H%x09%P%x09%f",
                    f"{PREVIOUS_UPSTREAM}..{UPSTREAM_HEAD}")
    assert (ROOT / "docs/audits/hermes-7.27.3-upstream-commits.tsv").read_text().splitlines() == inventory.splitlines()
    for target in (UPSTREAM_BASE, PREVIOUS_UPSTREAM, UPSTREAM_HEAD):
        subprocess.run(["git", "merge-base", "--is-ancestor", target, "HEAD"], cwd=ROOT, check=True)
    assert upstream_delta()
    assert all(re.fullmatch(r"[ADMT]", status) for status in upstream_delta().values())


def test_active_upstream_delta_includes_moves_and_deletions():
    for path, status in upstream_delta().items():
        if status == "D":
            assert_active_upstream_file(path)
    upstream_delta_paths = upstream_blobs().keys() - REVIEWED_JS_BLOBS.keys()
    # Restrict Git to source roots, then intersect its results with the
    # canonical paths. Passing thousands of individual paths exceeds the
    # Windows process command-line limit.
    changed = git("diff", "--name-only", "--no-renames", "-z", UPSTREAM_HEAD, "--", *SOURCE_PATHS)
    diff = upstream_delta_paths.intersection(changed.split("\0"))
    assert not diff, sorted(diff)


def test_package_adaptations_match_reviewed_blobs():
    assert REVIEWED_JS_BLOBS.keys() <= upstream_blobs().keys()
    for path in REVIEWED_JS_BLOBS:
        assert_active_upstream_file(path)
