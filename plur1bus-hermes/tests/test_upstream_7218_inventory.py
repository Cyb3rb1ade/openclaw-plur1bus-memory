"""Verify the active OpenClaw sources retained by the Hermes release."""
from functools import lru_cache
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[2]
UPSTREAM_BASE = "5a427be86ecab36a9f725974f980f01fa85e3312"  # v7.20.2
PREVIOUS_UPSTREAM = "5c1d37e3a2bfe24fca464828929aa38e44c49ef6"  # v7.29.0
# Retain the merged upstream commit also in source checkouts without release tags.
UPSTREAM_HEAD = "b892946fde292af99568eb754d06526d80d9b352"
SOURCE_PATHS = ("index.js", "adapter/openclaw", "engine", "lib", "scripts", "tests", "test", ".openclaw", "dist/control-ui")
# Hermes pack exclusions, portable validation fixtures, version assertions,
# and normalized trailing blanks.
REVIEWED_JS_BLOBS = {
    "lib/local-inference/runtime.js": "7c26df7f66893673cdc8b3c278f711869f7f13b1",
    "scripts/lib/deploy-integrity.mjs": "95fbd3ca5b7827f16eb03df5984503ed10d30299",
    "tests/db-adapter-timeouts.test.js": "019aa6650d7b272a13d3acdcdde53e2a34532f7b",
    "tests/dev-openclaw-pin.test.js": "8bb26608be53ad15c8e85034b854334db721c5e4",
    "tests/release-750-compat.test.js": "6c963a79bc3a88e25c9a6ceccfb8ca942460b5e1",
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
    assert git("rev-parse", "v7.29.0^{}").strip() == PREVIOUS_UPSTREAM
    assert git("rev-parse", UPSTREAM_HEAD + "^{commit}").strip() == UPSTREAM_HEAD
    if git("tag", "--list", "v7.29.2").strip():
        assert git("rev-parse", "v7.29.2^{}").strip() == UPSTREAM_HEAD
    inventory = git("log", "--reverse", "--topo-order", "--format=%H%x09%P%x09%f",
                    f"{PREVIOUS_UPSTREAM}..{UPSTREAM_HEAD}")
    assert (ROOT / "docs/audits/hermes-7.29.2-upstream-commits.tsv").read_text().splitlines() == inventory.splitlines()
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
