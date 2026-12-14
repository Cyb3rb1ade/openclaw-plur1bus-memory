"""A blocked PLUR1BUS writer must never block Hermes' dispatch loop."""

import asyncio
import json
import threading
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from plur1bus_controls.plugin import Plur1busControlsPlugin
from plur1bus_controls.request_context import RequestIdentity
from plur1bus_controls.service import PLUR1BUS_CONTROLS_CONTAINER


def _identity(kind="private"):
    return RequestIdentity("telegram", "73", "73" if kind == "private" else "-88", kind, "test", False)


def test_group_rejected_before_runtime_open(tmp_path):
    plugin = Plur1busControlsPlugin({"hermesHome": tmp_path})
    plugin._background = Mock()
    with patch("plur1bus_controls.plugin.Plur1busRuntime") as factory:
        factory.return_value.config = {}
        asyncio.run(_dispatch(plugin, SimpleNamespace(text="ping"), _identity("group")))
        factory.assert_not_called()
    plugin._background.unregister.assert_called_once_with("telegram:-88:test")
    plugin._background.register.assert_not_called()
    assert not list(tmp_path.iterdir())


def test_rejected_configured_user_never_opens_a_store(tmp_path):
    plugin = Plur1busControlsPlugin({"hermesHome": tmp_path})
    plugin._background = Mock()
    path = plugin._config_path()
    path.parent.mkdir(parents=True)
    policy = {"controls": {"allowedUserIds": ["999"]}}
    path.write_text(json.dumps(policy))
    with patch("plur1bus_controls.plugin.Plur1busRuntime") as factory:
        factory.return_value.config = policy
        asyncio.run(_dispatch(plugin, SimpleNamespace(text="ping"), _identity()))
        factory.assert_not_called()
    plugin._background.unregister.assert_called_once_with("telegram:73:test")


@pytest.mark.parametrize("branch", ["denied", "control", "busy", "delivery"])
def test_loop_keeps_processing_while_shutdown_waits_for_writer(tmp_path, branch):
    entered, release, closed = threading.Event(), threading.Event(), threading.Event()
    calls = []

    def shutdown():
        calls.append(threading.get_ident())
        entered.set()
        release.wait(3)
        closed.set()

    async def exercise():
        loop_thread = threading.get_ident()
        plugin = Plur1busControlsPlugin({"hermesHome": tmp_path})
        runtime = SimpleNamespace(config={}, shutdown=shutdown)
        plugin._runtime = lambda *args: runtime
        if branch == "busy":
            plugin._delivery_tasks.add("telegram:73:test")
        event = SimpleNamespace(text="/plur1bus" if branch == "control" else "hi")
        try:
            plugin._on_gateway_dispatch(event, object(), _identity("group" if branch == "denied" else "private"))
            assert await asyncio.to_thread(entered.wait, 2)
            # The loop must be able to deliver another callback *before* the writer drains.
            marker = asyncio.Event()
            asyncio.get_running_loop().call_soon(marker.set)
            await asyncio.wait_for(marker.wait(), 1)
            assert calls and loop_thread not in calls
            assert not closed.is_set()
        finally:
            release.set()
            assert await asyncio.to_thread(closed.wait, 2)
        assert len(calls) == 1

    asyncio.run(exercise())


def test_synchronous_cli_still_closes_before_return():
    shutdown = Mock()
    Plur1busControlsPlugin._shutdown_runtime(SimpleNamespace(shutdown=shutdown))
    shutdown.assert_called_once_with()


def test_async_cleanup_reports_error_and_releases_next_runtime(monkeypatch):
    errors = []
    monkeypatch.setattr(PLUR1BUS_CONTROLS_CONTAINER, "put", lambda k, v: errors.append((k, v)))

    def fail():
        raise RuntimeError("SENSITIVE")

    async def exercise():
        done = threading.Event()
        Plur1busControlsPlugin._shutdown_runtime(SimpleNamespace(shutdown=fail))
        Plur1busControlsPlugin._shutdown_runtime(SimpleNamespace(shutdown=done.set))
        assert await asyncio.to_thread(done.wait, 2)

    asyncio.run(exercise())
    assert errors and errors[0][0] == "last_delivery_error"
    assert "RuntimeError" in str(errors) and "SENSITIVE" not in str(errors)

async def _dispatch(plugin, event, identity):
    task = plugin._on_gateway_dispatch(event, object(), identity)
    assert task is not None
    await task


@pytest.mark.parametrize("cancel", [True, False])
def test_constructor_and_writer_drain_cannot_hold_up_another_turn(tmp_path, cancel):
    from plur1bus_hermes.runtime import Plur1busRuntime
    from plur1bus_hermes.writer_lock import writer_lock
    entered, release, started = threading.Event(), threading.Event(), threading.Event()
    opened = []

    def block_writer():
        with writer_lock(tmp_path / "plur1bus"):
            entered.set()
            release.wait(5)

    def create(*args):
        started.set()
        instance = Plur1busRuntime(*args)
        opened.append(instance)
        return instance

    async def exercise():
        plugin = Plur1busControlsPlugin({"hermesHome": tmp_path})
        with patch("plur1bus_controls.plugin.Plur1busRuntime", side_effect=create):
            active = plugin._on_gateway_dispatch(SimpleNamespace(text="/plur1bus status"), object(), _identity())
            assert await asyncio.to_thread(started.wait, 2)
            await asyncio.wait_for(_dispatch(plugin, SimpleNamespace(text="other"), _identity("group")), 2)
            assert worker.is_alive()
            if cancel:
                active.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await active
            release.set()
            if not cancel:
                await active
            for _ in range(150):
                if opened and opened[0]._shutdown_complete.is_set():
                    break
                await asyncio.sleep(.02)
        assert len(opened) == 1
        assert opened[0]._shutdown_complete.is_set()
        assert opened[0]._generation_lease.fd is None

    worker = threading.Thread(target=block_writer)
    worker.start()
    try:
        assert entered.wait(2)
        asyncio.run(exercise())
    finally:
        release.set()
        worker.join(3)
