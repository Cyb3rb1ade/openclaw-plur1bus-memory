"""Verify the exact .61 delta without weakening historical parity gates."""
import json
from pathlib import Path
import subprocess
import unittest

from test_upstream_7218_inventory import UPSTREAM_HEAD, assert_active_upstream_file

ROOT = Path(__file__).resolve().parents[2]
BASE = "bcb80ccef6ce5ab9e4604cfe923901885cc59d9e"
TARGET = "039329d0c74525448190b0bd2ec3ef3551ed168f"
HERMES_BASE = "34dfd2102a079ec818818aca39dba81134b69d2a"
# Keep exact Git blob comparisons across native runtime and adapter revisions.
HERMES_REVIEWED_BLOBS = {
    # 7.29.7. Verify installed UI hashes and keep the extracted signed app intact.
    "distribution/tests/test_artifact_entrypoint.py": "fe64987a897fb63cb1bc979210261359fd68a48f",
    "distribution/verify.py": "5ba8b3eebbdc9d9051a243957596962aa1b6922b",
    # 7.29.7. See docs/audits/hermes-7.29.7-coverage.md for behavior and regression files.
    "plur1bus-controls/src/plur1bus_controls/command_parse.py": "3709f22fb60b90bf0ba96ccd2ca1a77dd294d061",
    "plur1bus-controls/src/plur1bus_controls/confirmations.py": "0ab510307c404ec67e6e46d03474e54e6fc47a08",
    "plur1bus-hermes/src/plur1bus_hermes/cache.py": "e8527886e77941b8749b58f32224ed4714596035",
    "plur1bus-hermes/src/plur1bus_hermes/critical_reply_intent.py": "c65c7484f19a2b7b85bf7483707a44892158048b",
    "plur1bus-hermes/src/plur1bus_hermes/critical_review.py": "75dca960a84e46f7b9750f441e90d9004eecb262",
    "plur1bus-hermes/src/plur1bus_hermes/episode_narrative.py": "15a4b329b376b6d04b5a6654a96a3c9c31d87be1",
    "plur1bus-hermes/src/plur1bus_hermes/restore_guard.py": "ab16366ad9dcee045432d1fbf42af5a6069f55ba",
    "plur1bus-hermes/src/plur1bus_hermes/tombstone.py": "881dcdc5ae6b841f602ab4b5545ea01d22131da9",
    "plur1bus-hermes/src/plur1bus_hermes/valid_time.py": "39bdd51ebdcab71b5e311d939250b5f01702b203",
    # Scheduled jobs per card. Covered by test_scheduled_card_jobs_7295.
    "plur1bus-hermes/src/plur1bus_hermes/obsidian_maintenance.py": "012a2a50655ba580fd550537cea7d9cd8af24b4d",
    "plur1bus-hermes/src/plur1bus_hermes/proactive.py": "d1712832b7a135c338546995a260c902a7ecd7be",
    # 7.29.0. Review routes and ownership checks are covered by the native scenarios.
    "plur1bus-controls/src/plur1bus_controls/commands.py": "59d79e5a9d04631eb193febc40d785dab20b9202",
    "plur1bus-hermes/src/plur1bus_hermes/automatic_merge.py": "42ef6b278f7a61ff4fa89f2a6f253ff594db55b6",
    "plur1bus-hermes/src/plur1bus_hermes/cognitive_prompt.py": "f200e023f62e390d56da1fc2459bfbd4ec2b5256",
    "plur1bus-hermes/src/plur1bus_hermes/dreaming.py": "2690e1961c77954650348304f5c9168d48339de8",
    "plur1bus-hermes/src/plur1bus_hermes/durable_merge.py": "981ba4a577efe61069a52652b7b0af1585f2f7a7",
    "plur1bus-hermes/src/plur1bus_hermes/contradiction_disclosure.py": "3e4bb317e31d02d9738c73ae5d06897f008bef43",
    "plur1bus-hermes/src/plur1bus_hermes/legacy_assets.py": "b3f8e5a6df65584da9f67f1e2d5a33a6d011e1a1",
    "plur1bus-hermes/src/plur1bus_hermes/knowledge.py": "9f54a4630d69e8165c9e472139d4984791710898",
    "plur1bus-hermes/src/plur1bus_hermes/shared_pools.py": "7b5ced5f2d8df5219742f15bfc79ccad14e44b36",
    "plur1bus-hermes/src/plur1bus_hermes/validation.py": "db323a6956997d0b904c10a5f961e7ee09c6ee70",
    # 7.27.3. Knowledge provider diagnostics omit the managed file even when enabled.
    "plur1bus-hermes/src/plur1bus_hermes/llm_diagnostics.py": "836662cbb469c688829cfeda94bd27fa88841b7a",
    "plur1bus-hermes/src/plur1bus_hermes/llm_cache.py": "684de92f6fb69ee0b445230427457db293b213b7",
    "plur1bus-hermes/src/plur1bus_hermes/snapshot.py": "b13c867884a340d4aa76aa795f11ea2ebed865b0",
    "plur1bus-hermes/src/plur1bus_hermes/cognition.py": "7f21e657c3d9b159a8a9332949612767334b8753",
    "plur1bus-hermes/src/plur1bus_hermes/mood.py": "572cf97201c8cc2d65ed6c4be8bd4a4e2b731206",
    "plur1bus-hermes/src/plur1bus_hermes/query_refinement.py": "94db7253ac15c714a06a35cbb7a93e86d88437fb",
    "plur1bus-hermes/src/plur1bus_hermes/reembed.py": "ddcc69d1ca819602904ba1ad7d9a2f740e785113",
    # Hermes.1 certified recall identities and safe retrieval setup.
    "plur1bus-hermes/src/plur1bus_hermes/generation.py": "e4714fc9433c8b2ac5c26d19d6eb6c769e6ca2a4",
    "plur1bus-hermes/src/plur1bus_hermes/namespaces.py": "5441b42c08d9fe12e2beeac38f410121b0dab16f",
    "plur1bus-hermes/src/plur1bus_hermes/reembed_staged.py": "8374cede37d70774f196aae93348d7a5f8ad6ed2",
    "plur1bus-hermes/src/plur1bus_hermes/setup_retrieval.py": "dabdde9d3232d84c7209ab9c174cd1cdce98283b",
}


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True)


class Upstream761InventoryTests(unittest.TestCase):
    def test_release_ancestry_and_complete_inventory(self):
        subprocess.run(["git", "merge-base", "--is-ancestor", TARGET, "HEAD"], cwd=ROOT, check=True)
        paths = git("diff", "--name-only", BASE, TARGET).splitlines()
        self.assertEqual(len(paths), 17)
        review = (ROOT / "docs/audits/hermes-7.12.61-delta-review.md").read_text()
        self.assertIn(TARGET, review)
        for path in paths:
            with self.subTest(path=path):
                self.assertIn("`" + path + "`", review)
                if path.startswith(("lib/", "tests/")) and path != "tests/release-750-compat.test.js":
                    assert_active_upstream_file(path)

    def test_dependency_graph_matches_official_release(self):
        upstream = json.loads(git("show", UPSTREAM_HEAD + ":package-lock.json"))
        current = json.loads((ROOT / "package-lock.json").read_text())
        current["version"] = upstream["version"]
        current["packages"][""]["version"] = upstream["packages"][""]["version"]
        self.assertEqual(current, upstream)

    def test_native_runtime_installers_and_ui_are_preserved(self):
        paths = git("ls-tree", "-r", "--name-only", HERMES_BASE, "plur1bus-hermes/src",
                    "plur1bus-controls/src", "hermes-dashboard/plur1bus", "distribution").splitlines()
        metadata = {"__init__.py", "plugin.yaml", "manifest.json", "README.md", "INSTALLATION.de.md", "ACCEPTANCE.md"}
        # Explicitly reviewed .69 behavior ports, covered by test_encoding_769.
        changed_769 = {"plur1bus-hermes/src/plur1bus_hermes/" + name for name in
                       ("domain.py", "dynamics.py", "runtime.py", "jobs.py", "llm_backend.py")}
        changed_715 = {"plur1bus-hermes/src/plur1bus_hermes/" + name for name in
                       ("migrate.py", "workspace_migrate.py", "provider.py", "materialization_repair.py", "operator_status.py")}
        changed_715.update({"hermes-dashboard/plur1bus/dashboard/plugin_api.py",
                            "hermes-dashboard/plur1bus/dashboard/dist/index.js",
                            "hermes-dashboard/plur1bus/desktop/plugin.js"})
        # Reviewed native configuration redesign; both distributed UI harnesses
        # exercise grouped controls, help associations and version placement.
        # Keep every other historical artifact byte-exact.
        changed_715.update({"hermes-dashboard/plur1bus/dashboard/dist/style.css",
                            "hermes-dashboard/plur1bus/desktop/test-harness.mjs"})
        # Reviewed .16.9 native Critical and record-boundary budget ports.
        changed_715.update({"plur1bus-hermes/src/plur1bus_hermes/critical.py",
                            "plur1bus-hermes/src/plur1bus_hermes/inject_budget.py"})
        # Reviewed current-Hermes installer discovery and .18.4 evidence indexing.
        changed_715.update({"distribution/installer.py", "distribution/build.py",
                            "distribution/tests/test_installer.py",
                            "plur1bus-hermes/src/plur1bus_hermes/skill_workshop.py"})
        # Reviewed 3.14 PM wheel validation and explicit legacy/modern NumPy
        # fixtures. These regression suites intentionally extend the old tests;
        # unrelated retained files still require their original Git blob.
        changed_715.update({"distribution/tests/test_native_wheels.py",
                            "distribution/tests/test_platform_dependencies.py"})
        # Reviewed 7.18.20 ports have focused runtime and installer regressions.
        changed_715.update({"distribution/macos/Setup.swift",
                            "distribution/macos_pkg.py",
                            "distribution/tests/test_macos_setup.py",
                            "plur1bus-controls/src/plur1bus_controls/hooks.py",
                            "plur1bus-controls/src/plur1bus_controls/plugin.py",
                            "plur1bus-hermes/src/plur1bus_hermes/inject_markers.py"})
        changed_715.add("plur1bus-hermes/src/plur1bus_hermes/dream_diary.py")
        changed_715.add("distribution/tests/test_directory_project.py")
        # The 7.19.2-hermes.2 archive test verifies the bundled PM compatibility helper.
        changed_715.add("distribution/tests/test_artifact_names.py")
        # Reviewed 7.19.2-hermes.3 runtime default parity and Skill Workshop gates.
        changed_715.update({"plur1bus-hermes/src/plur1bus_hermes/feature_profiles.py",
                            "plur1bus-hermes/src/plur1bus_hermes/skill_workshop.py"})
        # The provider settings writer and dashboard share the profile view.
        changed_715.add("plur1bus-hermes/src/plur1bus_hermes/retrieval_admin.py")
        # The 7.19.2 port extends the native Obsidian importer. Its own tests
        # cover filtering, exact approval hashes and write/acknowledgement drift.
        changed_715.add("plur1bus-hermes/src/plur1bus_hermes/obsidian_sync.py")
        # Catalog review: use the Hermes credential writer, tested in test_cutover.
        changed_715.add("plur1bus-hermes/src/plur1bus_hermes/cutover.py")
        # Catalog follow-up: the status command retains the selected credential owner.
        changed_715.add("plur1bus-hermes/src/plur1bus_hermes/operator_cli.py")
        for path in paths:
            if Path(path).name in metadata or path in changed_769 or path in changed_715:
                continue
            with self.subTest(path=path):
                # Compare canonical Git blobs, applying this checkout's clean
                # filters. Windows autocrlf changes working-tree bytes without
                # changing source; binary files remain byte-exact.
                expected = HERMES_REVIEWED_BLOBS.get(path)
                if expected is None:
                    baseline = HERMES_BASE
                    expected = git("rev-parse", baseline + ":" + path).strip()
                self.assertEqual(git("hash-object", "--path=" + path, path).strip(), expected)
