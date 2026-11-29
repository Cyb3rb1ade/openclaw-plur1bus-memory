"""Only a proven gateway's CPython tracker is a passive runtime dependent."""
import sys
import unittest
from types import ModuleType
from unittest.mock import patch

from distribution import runtime_clients as clients
from distribution import runtime_worker as worker
from distribution.tests import test_runtime_clients as fixtures


@unittest.skipIf(sys.platform == 'win32', 'POSIX multiprocessing tracker')
class ResourceTrackerTests(unittest.TestCase):
    proc = fixtures.ClientInventoryTests.proc
    missing = staticmethod(fixtures.ClientInventoryTests.missing)

    def setUp(self):
        fixtures.ClientInventoryTests.setUp(self)
        self.python = str(self.project / 'venv/bin/python')
        self.owner = self.proc(42, [self.python, str(self.project / 'hermes_cli/main.py'), 'gateway', 'run'])
        self.program = 'from multiprocessing.resource_tracker import main;main(9)'
        self.tracker = self.proc(43, [self.python, '-c', self.program], parent=42, born=11)
        control = ModuleType('gateway.control_socket')
        control.launch_supervisor = lambda identity: 'manual'
        control.pause_gateway_for_update = lambda home: {'pid': 42, 'pausing': True}
        scope = ModuleType('hermes_cli.update_fleet_scope')
        scope.gateway_pid_home = lambda pid: str(self.home)
        gateway = {'pid': 42, 'hermes_home': str(self.home), 'served_profiles': ['default'], 'state': 'ready'}
        contexts = (
            patch.dict(sys.modules, {'gateway.control_socket': control, 'hermes_cli.update_fleet_scope': scope}),
            patch.object(worker, 'identify', return_value=gateway),
            patch.object(worker, 'service_owners', return_value=[]),
        )
        for context in contexts:
            context.start()
            self.addCleanup(context.stop)

    def test_inventory_records_tracker_under_verified_gateway(self):
        for flags in ([], ['-B'], ['-I', '-B']):
            with self.subTest(flags=flags):
                self.tracker.cmdline.return_value = [self.python, *flags, '-c', self.program]
                entries = worker.inventory(self.home, self.project)
                self.assertEqual([entry['pid'] for entry in entries], [42])
                self.assertEqual(entries[0]['ownerResourceTrackers'],
                                 [dict(clients.identity(self.tracker), ownerPid=42, ownerBorn=10)])

    def test_tracker_lookalikes_remain_blocked(self):
        def command(*args):
            return patch.object(self.tracker, 'cmdline', return_value=[self.python, *args])

        sibling = self.proc(44, [], born=10)
        for change in (
            command('-c', self.program + ';pass'),
            command('-c', self.program, 'extra'),
            command('-X', 'presite=custom', '-c', self.program),
            patch.object(self.tracker, 'cmdline', return_value=[str(self.project / 'other/bin/python'), '-c', self.program]),
            patch.object(self.tracker, 'exe', return_value=str(self.project / 'custom-python')),
            patch.object(self.tracker, 'environ', return_value={
                'HERMES_HOME': str(self.home), 'PYTHONPATH': str(self.project / 'custom-modules')}),
            patch.object(self.tracker, 'environ', return_value={'HERMES_HOME': str(self.home / 'profiles/alpha')}),
            patch.object(self.tracker, 'parent', return_value=None),
            patch.object(self.tracker, 'parent', return_value=sibling),
            patch.object(self.tracker, 'create_time', return_value=9),
            patch.object(clients, 'matches', side_effect=lambda witness: witness['pid'] != 42),
        ):
            with self.subTest(change=str(change)), change, self.assertRaisesRegex(ValueError, 'unclassified'):
                worker.inventory(self.home, self.project)
        with self.assertRaisesRegex(ValueError, 'unclassified'):
            worker.inspect_clients(self.home, self.project, {42})

    def test_gateway_waits_for_tracker_without_signalling_it(self):
        gateway = worker.inventory(self.home, self.project)[0]
        self.procs.pop(42)
        with patch.object(worker, 'verify_entry'), patch.object(clients, '_wait', return_value=[]) as wait:
            self.assertEqual(worker.stop(gateway), {'stopped': 42})
            wait.assert_called_once_with(gateway['ownerResourceTrackers'], 5)
        with patch.object(worker, 'verify_entry'), patch.object(clients, '_wait',
                return_value=gateway['ownerResourceTrackers']), self.assertRaisesRegex(ValueError, 'resource tracker.*exit'):
            worker.stop(gateway)
        self.tracker.terminate.assert_not_called()
        self.tracker.kill.assert_not_called()

    def test_desktop_shutdown_also_waits_for_the_owned_gateway_tracker(self):
        gateway = worker.inventory(self.home, self.project)[0]
        desktop = self.proc(10, [str(self.app)], exe=self.app)
        entry = dict(clients.identity(desktop), kind='desktop', backends=[],
                     members=[clients.identity(self.owner)], gateways=[gateway], shutdownBudget=1)
        with patch.object(clients, 'native_close') as close, patch.object(clients, '_wait', side_effect=[
            [], [], [], gateway['ownerResourceTrackers'],
        ]) as wait, self.assertRaisesRegex(ValueError, 'resource tracker.*exit'):
            worker.stop(entry)
        close.assert_called_once_with(entry)
        wait.assert_called_with(gateway['ownerResourceTrackers'], 5)
        self.tracker.terminate.assert_not_called()
        self.tracker.kill.assert_not_called()
