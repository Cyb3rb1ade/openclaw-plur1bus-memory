"""Offline installer safeguards for preserved settings, interruptions and rollback."""
import json
import os
from pathlib import Path
import stat
import sys
import unittest
from unittest.mock import patch

from distribution.tests import test_installer as fixtures

installer = fixtures.installer


class InstallerRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.InstallerTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.home = self.fixture.home
        self.config = self.home / "config.yaml"
        self.provider = self.home / "plugins/plur1bus/__init__.py"
        self.provider.parent.mkdir(parents=True)
        self.provider.write_bytes(b"original")
        self.commands = []
        self.hook = lambda cmd: None

        def offline(cmd, **kwargs):
            if "pip" in cmd:
                self.commands.append(cmd)
                self.hook(cmd)
            return self.fixture.fake_run(cmd, **kwargs)

        for context in (patch.object(installer.subprocess, "run", side_effect=offline),
                        patch.object(installer, "run_python", side_effect=self.fixture.fake_python),
                        patch.object(installer, "torch_version", return_value=None),
                        patch.object(installer, "environment_state",
                                     return_value={"fingerprint": "offline-fixture", "pipAvailable": True})):
            context.start()
            self.addCleanup(context.stop)

    def plan(self, **kwargs):
        return installer.plan_install(self.fixture.bundle, self.home, python=sys.executable, **kwargs)

    def apply(self, plan, progress=None):
        return installer.apply_install(plan, plan["confirmation"], stopped=True, progress=progress)

    def receipt(self):
        transaction, = (self.home / "plur1bus-install-backups").iterdir()
        return transaction, json.loads((transaction / "journal.json").read_bytes())

    def test_activation_preserves_active_yaml_bytes_permissions_and_timestamp(self):
        original = (b"# keep the user's words\nmemory:\n  provider: plur1bus\n  memory_enabled: true\n"
                    b"plugins:\n  enabled: [other, plur1bus-controls, plur1bus]\n")
        self.config.write_bytes(original)
        os.chmod(self.config, 0o640)
        before = self.config.stat()
        with patch.object(installer, "config_bytes", side_effect=AssertionError("unrequested YAML rewrite")):
            transaction = self.apply(self.plan(activate=True))
        self.assertEqual(self.config.read_bytes(), original)
        self.assertEqual(self.config.stat().st_mtime_ns, before.st_mtime_ns)
        self.assertEqual(self.config.stat().st_mode, before.st_mode)
        self.assertNotIn("config.yaml", json.loads((transaction / "journal.json").read_bytes())["files"])

    def test_invalid_falsy_yaml_documents_are_never_treated_as_empty_config(self):
        for raw in (b"false\n", b"0\n", b"[]\n", b"null\n", b"''\n"):
            with self.subTest(raw=raw):
                self.config.write_bytes(raw)
                with self.assertRaisesRegex(ValueError, "mapping"):
                    self.plan(activate=True)
                self.assertEqual(self.config.read_bytes(), raw)
        self.assertEqual(self.commands, [])

    def test_wrong_yaml_helper_result_is_rejected_before_pip_or_activation(self):
        before = self.config.read_bytes()
        plan = self.plan(activate=True)
        broken = b"memory: {provider: plur1bus}\nplugins: {enabled: [plur1bus, plur1bus-controls]}\n"
        with patch.object(installer, "config_bytes", return_value=broken), self.assertRaisesRegex(ValueError, "config"):
            self.apply(plan)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual(self.provider.read_bytes(), b"original")
        self.assertEqual(self.commands, [])

    def test_previous_receipt_cannot_retire_a_user_edited_obsolete_file(self):
        old = self.provider.with_name("old.py")
        old.write_bytes(b"local edits")
        (self.home / installer.RECEIPT).write_text(json.dumps({
            "version": "7.12.0-hermes.1", "files": {"plugins/plur1bus/old.py": installer.digest(b"distributed")}}))
        with self.assertRaisesRegex(ValueError, "obsolete|modified"):
            self.plan()
        self.assertEqual(old.read_bytes(), b"local edits")

    def test_model_and_vault_config_are_outside_installer_ownership(self):
        for relative in ("plugins/plur1bus/config.json", "plugins/plur1bus/config.before-settings-1234.json",
                         "plugins/plur1bus-controls/config.json", "plugins/plur1bus/Config.JSON"):
            with self.subTest(relative=relative):
                key = "payload/" + relative
                self.fixture.files[key] = b"unwanted"
                self.fixture.write_bundle()
                with self.assertRaisesRegex(ValueError, "invalid plugin payload"):
                    self.plan()
                self.fixture.files.pop(key)
                self.fixture.write_bundle()
                local = self.home / relative
                local.parent.mkdir(parents=True, exist_ok=True)
                local.write_bytes(b"private settings")
                (self.home / installer.RECEIPT).write_text(json.dumps({"version": "7.12.0-hermes.1",
                    "files": {relative: installer.digest(local.read_bytes())}}))
                with self.assertRaisesRegex(ValueError, "receipt"):
                    self.plan()
                (self.home / installer.RECEIPT).unlink()
                self.assertEqual(local.read_bytes(), b"private settings")

    def test_before_copy_must_read_back_exactly_before_any_dependency_or_file_write(self):
        original = installer.atomic_write

        def fault(path, data):
            original(path, data)
            if path.as_posix().endswith("/before/config.yaml"):
                path.write_bytes(b"truncated")

        before = self.config.read_bytes()
        with patch.object(installer, "atomic_write", side_effect=fault), self.assertRaisesRegex(ValueError, "backup"):
            self.apply(self.plan(activate=True))
        self.assertEqual(self.commands, [])
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual(self.provider.read_bytes(), b"original")

    def test_edit_during_preparation_invalidates_the_approved_plan(self):
        def edit(event):
            if event["phase"] == "preparing":
                self.config.write_bytes(b"new: 'different decision'\n")

        with self.assertRaisesRegex(ValueError, "changed|stale"):
            self.apply(self.plan(activate=True), edit)
        self.assertEqual(self.commands, [])
        self.assertEqual(self.config.read_bytes(), b"new: 'different decision'\n")
        self.assertEqual(self.provider.read_bytes(), b"original")

    def test_wheel_changed_after_review_blocks_pip(self):
        plan = self.plan()

        def edit(event):
            if event["phase"] == "installing-dependencies":
                (self.fixture.bundle / plan["wheels"][0]).write_bytes(b"different wheel")

        with self.assertRaisesRegex(ValueError, "checksum|changed"):
            self.apply(plan, edit)
        self.assertFalse(any("install" in cmd for cmd in self.commands))
        self.assertEqual(self.provider.read_bytes(), b"original")

    def test_edit_during_dependency_resolution_blocks_file_publication(self):
        def edit(cmd):
            if "install" in cmd:
                self.provider.write_bytes(b"fresh work")

        self.hook = edit
        before = self.config.read_bytes()
        with self.assertRaisesRegex(ValueError, "changed|stale"):
            self.apply(self.plan(activate=True))
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual(self.provider.read_bytes(), b"fresh work")
        self.assertFalse((self.home / installer.RECEIPT).exists())
        _, journal = self.receipt()
        self.assertTrue(journal["pipChanged"])
        self.assertNotIn("runtimeRecovery", journal)

    def test_interrupted_write_restores_only_installer_changes_across_profiles(self):
        original = installer.atomic_write
        before = self.config.read_bytes()
        old = self.provider.with_name("old.py")
        old.write_bytes(b"retired")
        previous = {"version": "7.12.0-hermes.1", "files": {"plugins/plur1bus/old.py": installer.digest(old.read_bytes())}}
        (self.home / installer.RECEIPT).write_text(json.dumps(previous))

        def fault(path, data):
            if path == self.config:
                self.assertEqual(self.provider.read_bytes(), b"new provider")
                self.assertFalse(old.exists())
                raise KeyboardInterrupt()
            original(path, data)

        with patch.object(installer, "atomic_write", side_effect=fault), self.assertRaises(KeyboardInterrupt):
            self.apply(self.plan(activate=True, profiles=["all"]))
        self.assertEqual(self.provider.read_bytes(), b"original")
        self.assertEqual(old.read_bytes(), b"retired")
        self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse((self.home / "profiles/alpha/plugins/plur1bus/__init__.py").exists())
        transaction, journal = self.receipt()
        self.assertTrue((transaction / "removed/profiles/alpha/plugins/plur1bus/__init__.py").is_file())
        self.assertEqual(journal["fileRecovery"]["status"], "restored")
        self.assertTrue(journal["pipChanged"])
        self.assertNotIn("runtimeRecovery", journal)

    def test_abort_preserves_new_local_edits_and_reverts_unchanged_installer_bytes(self):
        def edit(event):
            if event["phase"] == "verifying":
                self.provider.write_bytes(b"new user work")
                raise RuntimeError("private test detail")

        before = self.config.read_bytes()
        with self.assertRaisesRegex(RuntimeError, "private test detail"):
            self.apply(self.plan(activate=True), edit)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual(self.provider.read_bytes(), b"new user work")
        self.assertFalse((self.home / installer.RECEIPT).exists())
        _, journal = self.receipt()
        self.assertEqual(journal["fileRecovery"]["status"], "review-required")
        self.assertNotIn("private test detail", json.dumps(journal))

    @unittest.skipIf(os.name == "nt", "POSIX permission preservation")
    def test_config_mode_is_preserved_across_activation_and_rollback(self):
        os.chmod(self.config, 0o640)
        before = self.config.read_bytes()
        transaction = self.apply(self.plan(activate=True))
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o640)
        review = installer.rollback(self.home, transaction.name)
        installer.rollback(self.home, transaction.name, review["confirmation"], True)
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o640)
        self.assertEqual(self.config.read_bytes(), before)

    def test_rollback_rejects_invalid_pm_selection_before_touching_files(self):
        transaction = self.apply(self.plan(activate=True))
        journal = transaction / "journal.json"
        body = json.loads(journal.read_bytes())
        for selection in ({"profile": "unknown", "beforeEnabled": [], "beforeDisabled": []},
                          {"profile": "default", "beforeEnabled": "broken", "beforeDisabled": []}):
            with self.subTest(selection=selection):
                body["pmSelections"] = [selection]
                journal.write_text(json.dumps(body))
                with self.assertRaisesRegex(ValueError, "PM selection"):
                    installer.rollback(self.home, transaction.name)
                self.assertEqual(self.provider.read_bytes(), b"new provider")
                self.assertTrue((self.home / installer.RECEIPT).is_file())

    def test_rollback_checks_for_edits_again_at_each_write(self):
        transaction = self.apply(self.plan())
        review = installer.rollback(self.home, transaction.name)
        original = installer.atomic_write

        def fault(path, data):
            original(path, data)
            if path == transaction / "journal.json" and json.loads(data)["status"] == "rollback-started":
                self.provider.write_bytes(b"changed while rolling back")

        with patch.object(installer, "atomic_write", side_effect=fault), self.assertRaisesRegex(ValueError, "changed"):
            installer.rollback(self.home, transaction.name, review["confirmation"], True)
        self.assertEqual(self.provider.read_bytes(), b"changed while rolling back")

    def test_rollback_rechecks_backup_if_changed_after_confirmation(self):
        transaction = self.apply(self.plan())
        review = installer.rollback(self.home, transaction.name)
        original = installer.atomic_write

        def fault(path, data):
            original(path, data)
            if path == transaction / "journal.json" and json.loads(data)["status"] == "rollback-started":
                (transaction / "before/plugins/plur1bus/__init__.py").write_bytes(b"corrupt")

        with patch.object(installer, "atomic_write", side_effect=fault), self.assertRaisesRegex(ValueError, "backup"):
            installer.rollback(self.home, transaction.name, review["confirmation"], True)
        self.assertEqual(self.provider.read_bytes(), b"new provider")

    def test_rollback_verifies_restored_bytes_before_claiming_success(self):
        transaction = self.apply(self.plan())
        review = installer.rollback(self.home, transaction.name)
        original = installer.atomic_write

        def fault(path, data):
            original(path, data)
            if path == self.provider:
                self.provider.write_bytes(b"wrong bytes on disk")

        with patch.object(installer, "atomic_write", side_effect=fault), self.assertRaisesRegex(ValueError, "verif"):
            installer.rollback(self.home, transaction.name, review["confirmation"], True)
        _, journal = self.receipt()
        self.assertEqual(journal["status"], "rollback-failed-review-required")
        self.assertNotIn("runtimeRecovery", journal)

    def test_rollback_binds_original_backup_hashes_to_the_reviewed_plan(self):
        transaction = self.apply(self.plan(activate=True))
        receipt = transaction / "journal.json"
        journal = json.loads(receipt.read_bytes())
        relative = "plugins/plur1bus/__init__.py"
        fabricated = b"a matching checksum does not make this the original file"
        (transaction / "before" / relative).write_bytes(fabricated)
        journal["files"][relative]["before"] = installer.digest(fabricated)
        receipt.write_text(json.dumps(journal))
        with self.assertRaisesRegex(ValueError, "plan"):
            installer.rollback(self.home, transaction.name)
        self.assertEqual(self.provider.read_bytes(), b"new provider")

    def test_rollback_refuses_incomplete_installation_evidence(self):
        transaction = self.apply(self.plan(activate=True))
        receipt = transaction / "journal.json"
        journal = json.loads(receipt.read_bytes())
        original = receipt.read_bytes()
        del journal["files"]["config.yaml"]
        receipt.write_text(json.dumps(journal))
        with self.assertRaisesRegex(ValueError, "plan"):
            installer.rollback(self.home, transaction.name)
        receipt.write_bytes(original)
        (transaction / "plan.json").unlink()
        with self.assertRaisesRegex(ValueError, "plan"):
            installer.rollback(self.home, transaction.name)
        self.assertEqual(self.provider.read_bytes(), b"new provider")

    def test_rollback_does_not_grant_pm_access_to_a_legacy_installer(self):
        transaction = self.apply(self.plan(activate=True))
        receipt = transaction / "journal.json"
        journal = json.loads(receipt.read_bytes())
        journal["pmSelections"].append({"profile": "default", "applied": True, "beforeEnabled": [], "beforeDisabled": []})
        receipt.write_text(json.dumps(journal))
        with self.assertRaisesRegex(ValueError, "PM selection"):
            installer.rollback(self.home, transaction.name)
        self.assertEqual(self.provider.read_bytes(), b"new provider")

    def test_pre_pm_release_with_saved_plan_can_restore_its_original_files(self):
        # Original schema from df68fb5598 predates shared Desktop and PM receipts.
        transaction = self.apply(self.plan(activate=True))
        receipt = transaction / "journal.json"
        journal = json.loads(receipt.read_bytes())
        journal.pop("installConfirmation")
        journal.pop("pmSelections")
        journal["files"].pop(installer.SHARED_DESKTOP_RECEIPT)
        (self.home / installer.SHARED_DESKTOP_RECEIPT).unlink()
        receipt.write_text(json.dumps(journal))
        saved = transaction / "plan.json"
        plan = json.loads(saved.read_bytes())
        for name in ("confirmation", "sharedDesktop", "pmManaged", "profileStatus", "pmNativeCache"):
            plan.pop(name)
        plan["confirmation"] = installer.digest(json.dumps(
            {key: value for key, value in plan.items() if key != "bundle"}, sort_keys=True).encode())
        saved.write_text(json.dumps(plan))
        review = installer.rollback(self.home, transaction.name)
        self.assertTrue(installer.rollback(self.home, transaction.name, review["confirmation"], True)["restored"])
        self.assertEqual(self.provider.read_bytes(), b"original")

    def pm_fixture(self):
        self.fixture.files["payload/plugins/plur1bus/plugin.yaml"] = b'{"name":"plur1bus","version":"7.12.0"}'
        self.fixture.write_bundle()
        for context in (patch.object(installer, "pm_selected_environment", return_value=Path(sys.prefix)),
                        patch.object(installer, "interpreter", return_value=Path(sys.executable)),
                        patch.object(installer, "run_pm_inspection", return_value="[]"),
                        patch.object(installer, "probe_macos_pm_sync")):
            context.start()
            self.addCleanup(context.stop)
        return self.plan(activate=True)

    def test_pm_cannot_admit_package_changed_after_staging(self):
        plan = self.pm_fixture()
        before = self.config.read_bytes()

        def edit(event):
            if event["phase"] == "admitting-pm-profile":
                self.provider.write_bytes(b"user changes just before PM")

        with patch.object(installer, "run_pm_selection") as admit, self.assertRaisesRegex(ValueError, "changed"):
            self.apply(plan, edit)
        admit.assert_not_called()
        self.assertEqual(self.provider.read_bytes(), b"user changes just before PM")
        self.assertEqual(self.config.read_bytes(), before)
        _, journal = self.receipt()
        self.assertNotIn("pendingPmProfile", journal)
        self.assertFalse(journal["pmSelections"][0]["applied"])

    def test_pm_failure_preserves_pending_admission_for_explicit_rollback(self):
        plan = self.pm_fixture()
        with patch.object(installer, "run_pm_selection", side_effect=RuntimeError("PM stopped")), \
                self.assertRaisesRegex(RuntimeError, "PM stopped"):
            self.apply(plan)
        transaction, journal = self.receipt()
        self.assertEqual(journal["pendingPmProfile"], "default")
        self.assertNotIn("fileRecovery", journal)
        self.assertEqual(self.provider.read_bytes(), b"new provider")
        review = installer.rollback(self.home, transaction.name)
        with patch.object(installer, "run_pm_selection") as admit:
            installer.rollback(self.home, transaction.name, review["confirmation"], True)
        admit.assert_called_once()
        self.assertEqual(self.provider.read_bytes(), b"original")
