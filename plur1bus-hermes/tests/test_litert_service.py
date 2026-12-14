"""A local media service is started only for an explicit operator operation."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import os
from pathlib import Path
import socket
import sys
import tempfile
from types import SimpleNamespace

import pytest

from plur1bus_hermes import litert_embedding as litert
from plur1bus_hermes import litert_service as service

pytestmark = pytest.mark.skipif(sys.platform not in {"darwin", "linux"}, reason="Unix socket")


@pytest.fixture
def setup(monkeypatch):
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="pb-ls-") as directory:
        home = Path(directory).resolve()
        view = SimpleNamespace(hermes_home=home, config={})
        path = home / "plur1bus" / "litert" / "embed.sock"
        monkeypatch.setattr(service, "sdk_directory", lambda: None)
        monkeypatch.setattr(service.subprocess, "Popen", lambda *_a, **_kw: pytest.fail("unexpected launch"))
        yield view, path


def provision(path, monkeypatch):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    model = path.parent / "embeddinggemma-2-740m.litertlm"
    model.write_bytes(b"test")
    monkeypatch.setattr(service, "MODEL_SIZE", 4)
    return model


def test_passive_checks_do_not_create_files_hash_import_or_start(setup, monkeypatch):
    view, path = setup
    assert service.service_status(view) == service.ensure_service(view) == "missing_model"
    assert not path.parent.exists()
    provision(path, monkeypatch)
    assert service.service_status(view) == service.ensure_service(view) == "missing_sdk"
    monkeypatch.setattr(service, "sdk_directory", lambda: Path("/sdk"))
    assert service.service_status(view) == "available"
    assert [file.suffix for file in path.parent.iterdir()] == [".litertlm"]


def test_reuses_owner_socket_even_without_local_sdk_or_model(setup):
    view, path = setup
    custom = view.hermes_home / "external.sock"
    view.config["embedding"] = litert.target_config(custom)
    assert service.ensure_service(view) == "unavailable"
    with socket.socket(socket.AF_UNIX) as owner:
        owner.bind(str(custom))
        owner.listen()
        custom.chmod(0o600)
        assert service.service_status(view) == service.ensure_service(view) == "ready"
        custom.chmod(0o666)
        assert service.service_status(view) == service.ensure_service(view) == "unavailable"
    assert service.ensure_service(view) == "unavailable"
    assert not path.parent.exists()


def test_untrusted_model_and_directory_are_refused(setup, monkeypatch):
    view, path = setup
    model = provision(path, monkeypatch)
    model.chmod(0o666)
    assert service.ensure_service(view) == "unavailable"
    model.chmod(0o600)
    other = model.rename(path.parent / "other")
    model.symlink_to(other)
    assert service.ensure_service(view) == "unavailable"
    model.unlink()
    other.rename(model)
    path.parent.chmod(0o755)
    assert service.ensure_service(view) == "unavailable"


def test_one_isolated_worker_across_profiles_during_concurrent_startup(setup, monkeypatch):
    view, path = setup
    provision(path, monkeypatch)
    monkeypatch.setattr(service, "sdk_directory", lambda: Path("/sdk"))
    calls, descriptors = [], []
    monkeypatch.setenv("SECRET_TOKEN", "do-not-forward")

    def spawn(args, **kwargs):
        calls.append((args, kwargs))
        descriptors.append(os.dup(kwargs["pass_fds"][0]))
        return SimpleNamespace(wait=lambda: 0)

    monkeypatch.setattr(service.subprocess, "Popen", spawn)
    other = SimpleNamespace(hermes_home=view.hermes_home / "profiles" / "coder", config={})
    try:
        with ThreadPoolExecutor(4) as pool:
            assert set(pool.map(service.ensure_service, [view, other] * 4)) == {"starting"}
        assert service.service_status(view) == "starting"
        assert len(calls) == 1
        args, opts = calls[0]
        assert args[0] == sys.executable and "-I" in args
        assert not opts.get("shell") and "SECRET_TOKEN" not in opts["env"]
        assert opts["start_new_session"] and opts["close_fds"]
    finally:
        for fd in descriptors:
            os.close(fd)
    assert service.service_status(view) == "available"


def test_loading_socket_does_not_report_ready_until_engine_is_live(setup):
    view, path = setup

    @contextmanager
    def load():
        assert service.service_status(view) == "starting"
        yield None

    with litert.shared_server(path, load):
        assert service.service_status(view) == "ready"
    assert not path.exists()


def test_launch_error_is_safe_and_releases_startup_lease(setup, monkeypatch):
    view, path = setup
    provision(path, monkeypatch)
    monkeypatch.setattr(service, "sdk_directory", lambda: Path("/sdk"))

    def fail(*_a, **_kw):
        raise OSError("private diagnostic")

    monkeypatch.setattr(service.subprocess, "Popen", fail)
    assert service.ensure_service(view) == "unavailable"
    assert service.service_status(view) == "available"


def test_service_bootstrap_uses_its_siblings_in_a_catalog_only_checkout(tmp_path):
    """A catalog install has no globally installed plur1bus_hermes module."""
    import shutil
    import subprocess

    folder = tmp_path / "plugins" / "plur1bus"
    folder.mkdir(parents=True)
    for name in ("litert_service", "litert_embedding", "embedding_ipc", "embeddinggemma2", "file_lock", "validation"):
        shutil.copyfile(Path(service.__file__).with_name(name + ".py"), folder / (name + ".py"))
    # With no site packages or model prepared, the worker must reach its own
    # checks instead of attempting to import the full plugin.
    result = subprocess.run([sys.executable, "-I", "-S", "-B", str(folder / "litert_service.py")],
                            cwd=tmp_path, capture_output=True, text=True, timeout=15)
    assert result.returncode
    assert "ModuleNotFoundError" not in result.stderr
    assert "requires an owner pipe" in result.stderr


def test_sdk_lookup_never_loads_untrusted_modules(tmp_path, monkeypatch):
    target = tmp_path / ".local/share/plur1bus/litert/sdk"
    monkeypatch.setattr(service, "sdk_root", lambda: target)
    monkeypatch.setattr(service.sysconfig, "get_path", lambda _name: str(tmp_path / "inactive"))
    info = target / f"litert_lm_api-{litert.SDK_VERSION}.dist-info"
    info.mkdir(parents=True)
    (info / "METADATA").write_text(f"Version: {litert.SDK_VERSION}\n")
    package = target / "litert_lm"
    package.mkdir()
    (package / "__init__.py").write_text("raise RuntimeError('unsafe import')\n")
    assert service.sdk_directory() == target
    package.rename(target / "old")
    package.symlink_to(target / "old", target_is_directory=True)
    with pytest.raises(RuntimeError, match="trust"):
        service.sdk_directory()


def test_managed_service_releases_its_socket_when_the_launcher_exits(setup):
    from contextlib import nullcontext
    from threading import Thread

    view, path = setup
    read_fd, write_fd = os.pipe()
    try:
        with litert.shared_server(path, nullcontext) as server:
            worker = Thread(target=service._serve_owned, args=(server, read_fd), daemon=True)
            worker.start()
            assert service.service_status(view) == "ready"
            os.close(write_fd)
            write_fd = None
            worker.join(2)
            assert not worker.is_alive()
    finally:
        if write_fd is not None:
            os.close(write_fd)
        os.close(read_fd)
    assert not path.exists()


def test_busy_socket_never_triggers_another_launch(setup, monkeypatch):
    view, path = setup
    provision(path, monkeypatch)
    path.touch()
    monkeypatch.setattr(service, "_private_socket", lambda _path: None)

    def busy(*_args):
        raise TimeoutError()

    monkeypatch.setattr(service.socket.socket, "connect", busy)
    assert service.service_status(view) == service.ensure_service(view) == "starting"


def test_failed_worker_blocks_automatic_retries_and_recovers_on_explicit_start(setup, monkeypatch):
    from threading import Event

    view, path = setup
    provision(path, monkeypatch)
    monkeypatch.setattr(service, "sdk_directory", lambda: Path("/sdk"))
    calls, exits, reaped = [], iter([1, 0, -6]), Event()
    original = service._reap

    def reap(*args):
        original(*args)
        reaped.set()

    def spawn(*args, **kwargs):
        calls.append(1)
        return SimpleNamespace(wait=lambda: next(exits))

    monkeypatch.setattr(service, "_reap", reap)
    monkeypatch.setattr(service.subprocess, "Popen", spawn)
    other = SimpleNamespace(hermes_home=view.hermes_home / "profiles" / "coder", config={})
    assert service.ensure_service(view) == "starting"
    assert reaped.wait(2)
    assert service.service_status(view) == service.service_status(other) == "start_failed"
    assert len(calls) == 1
    reaped.clear()
    assert service.ensure_service(other) == "starting"
    assert reaped.wait(2)
    assert service.service_status(view) == "available"

    reaped.clear()
    assert service.ensure_service(view) == "starting"
    assert reaped.wait(2)
    assert service.service_status(other) == "start_failed"
    with socket.socket(socket.AF_UNIX) as owner:
        owner.bind(str(path))
        owner.listen()
        path.chmod(0o600)
        assert service.service_status(view) == "ready"
    assert service.service_status(view) == "available"
    assert len(calls) == 3
