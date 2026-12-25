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
# Native 7.27.3 additions keep exact Git blob comparisons for post-port changes.
HERMES_REVIEWED_BLOBS = {
    # Scheduled jobs per card. Covered by test_scheduled_card_jobs_7295.
    "plur1bus-hermes/src/plur1bus_hermes/obsidian_maintenance.py": "3e58e75a195c4716839311baa154156d46482b41",
    "plur1bus-hermes/src/plur1bus_hermes/proactive.py": "ac749bfe3ec9ad46b10b897bf90e51313ca1bec7",
    # 7.29.0. Review routes and ownership checks are covered by the native scenarios.
    "plur1bus-controls/src/plur1bus_controls/commands.py": "44112a4b141739448d5ab0f6e1dfcd5397dcf9d6",
    "plur1bus-hermes/src/plur1bus_hermes/automatic_merge.py": "a10f01f49a76d7e4ed94b22feda622a86007ea46",
    "plur1bus-hermes/src/plur1bus_hermes/cognitive_prompt.py": "090412dd064830113bf6ab3bbea90d5807dff232",
    "plur1bus-hermes/src/plur1bus_hermes/dreaming.py": "4457e9fb3f368e9f0b7a43456c36247ef6146a6e",
    "plur1bus-hermes/src/plur1bus_hermes/durable_merge.py": "60188b6081b031ffb33fe543f9491acb28e0c2b1",
    "plur1bus-hermes/src/plur1bus_hermes/contradiction_disclosure.py": "3e4bb317e31d02d9738c73ae5d06897f008bef43",
    "plur1bus-hermes/src/plur1bus_hermes/legacy_assets.py": "ef63e79d48eea06875e2fd44b7b8f2c658c4e228",
    "plur1bus-hermes/src/plur1bus_hermes/knowledge.py": "32cdce1346cd0739eced3f107b4e0d98d1203e50",
    "plur1bus-hermes/src/plur1bus_hermes/shared_pools.py": "ebb19a3f3069c328ba3b6bd4c408655e9dba2fa3",
    "plur1bus-hermes/src/plur1bus_hermes/validation.py": "db323a6956997d0b904c10a5f961e7ee09c6ee70",
    # 7.27.3. Knowledge provider diagnostics omit the managed file even when enabled.
    "plur1bus-hermes/src/plur1bus_hermes/llm_diagnostics.py": "836662cbb469c688829cfeda94bd27fa88841b7a",
    "plur1bus-hermes/src/plur1bus_hermes/llm_cache.py": "684de92f6fb69ee0b445230427457db293b213b7",
    "plur1bus-hermes/src/plur1bus_hermes/snapshot.py": "6c61c8d5240707ded8fba7fc7f144ac3679fc626",
    "plur1bus-hermes/src/plur1bus_hermes/cognition.py": "e23d07645869b5470dc89ad35532d4a7e3f9c582",
    "plur1bus-hermes/src/plur1bus_hermes/mood.py": "16dc1acabca8dbb2e8c6221f2ca75fb58f909723",
    "plur1bus-hermes/src/plur1bus_hermes/query_refinement.py": "7fab5136af1e8b8de77b4e9cbd8cd5a1e1cd9ea2",
    "plur1bus-hermes/src/plur1bus_hermes/reembed.py": "afd7bf67ca56d0bc0d805863f9f2b3736ed6384c",
    # Hermes.1 certified recall identities and safe retrieval setup.
    "plur1bus-hermes/src/plur1bus_hermes/generation.py": "11cbc6ce344084b89ab1a9978d986889591dd1de",
    "plur1bus-hermes/src/plur1bus_hermes/namespaces.py": "5441b42c08d9fe12e2beeac38f410121b0dab16f",
    "plur1bus-hermes/src/plur1bus_hermes/reembed_staged.py": "9920ace225a6017aee8e8672c9c6faf27df5a499",
    "plur1bus-hermes/src/plur1bus_hermes/setup_retrieval.py": "acee2b715ba777e817e1b46627b74d9578f385db",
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
