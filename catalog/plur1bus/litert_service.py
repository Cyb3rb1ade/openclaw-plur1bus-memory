"""Detect and launch a single operator-requested, local LiteRT-LM process."""
from __future__ import annotations

import logging
import os
from pathlib import Path
import selectors
import socket
import stat
import subprocess
import sys
import sysconfig
import threading

# Treat the worker as a package rooted at its own code. This also works
# for catalog-only installs without adding the plugins directory to sys.path.
if __name__ == "__main__" and not __package__:
    __path__ = [str(Path(__file__).resolve().parent)]
    __package__ = __name__

from . import file_lock, litert_embedding
from .embedding_ipc import _assert_peer, _private_dir, _private_socket
from .validation import ValidationError, resolve_inside

_LOG = logging.getLogger(__name__)
MODEL_FILENAME = "embeddinggemma-2-740m.litertlm"
MODEL_SIZE = 484622336
_WORKER_LOCK = threading.Lock()
_FAILED = object()
_WORKERS: dict[Path, object] = {}


def sdk_root() -> Path:
    """Resolve the dedicated user SDK independently of the profile and its environment."""
    import pwd
    return Path(pwd.getpwuid(os.geteuid()).pw_dir) / ".local/share/plur1bus/litert/sdk"


def sdk_directory() -> Path | None:
    """Check metadata without loading native libraries on the gateway thread."""
    def installed(folder):
        info = folder / f"litert_lm_api-{litert_embedding.SDK_VERSION}.dist-info"
        return (info / "METADATA").is_file() and (folder / "litert_lm" / "__init__.py").is_file()

    for name in ("purelib", "platlib"):
        directory = Path(sysconfig.get_path(name))
        if installed(directory):
            return directory

    directory = sdk_root()
    if not directory.exists():
        return None
    for part in (*reversed(directory.parents[:5]), directory):
        _private_dir(part, owner_only=False)
    if not installed(directory):
        return None
    _private_dir(directory / "litert_lm", owner_only=False)
    _private_dir(directory / f"litert_lm_api-{litert_embedding.SDK_VERSION}.dist-info", owner_only=False)
    return directory


class _ListenerBusy(Exception):
    """A live listener has temporarily filled its accept queue."""


def _listening(path: Path) -> bool:
    """Perform only a bounded owner check. No text or media crosses the socket."""
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    _private_dir(path.parent)
    _private_socket(path)
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(0.05)
        try:
            connection.connect(str(path))
        except ConnectionRefusedError:
            return False
        except (BlockingIOError, TimeoutError):
            raise _ListenerBusy() from None
        _assert_peer(connection)
    with _WORKER_LOCK:
        if _WORKERS.get(path) is _FAILED:
            del _WORKERS[path]  # A manually started listener has recovered the socket.
    return True


def _held(path: Path) -> bool:
    try:
        descriptor = file_lock.open_existing(path)
    except FileNotFoundError:
        return False
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1:
            raise ValidationError("Unsafe LiteRT-LM lock")
        try:
            file_lock.flock(descriptor, file_lock.LOCK_SH | file_lock.LOCK_NB)
        except BlockingIOError:
            return True
        return False
    finally:
        os.close(descriptor)


def _reap(process, owner, path):
    try:
        result = process.wait()
        with _WORKER_LOCK:
            # An older process may finish retiring after an explicit restart.
            if _WORKERS.get(path) is process:
                if result:
                    _WORKERS[path] = _FAILED
                else:
                    del _WORKERS[path]
    finally:
        os.close(owner)


def _launch(path: Path) -> str:
    # Pass the already held startup lock through exec. This closes the gap
    # between concurrent profile requests and the service acquiring embed.lock.
    descriptor = file_lock.open_lock(path.with_suffix(".start"))
    try:
        try:
            file_lock.flock(descriptor, file_lock.LOCK_EX | file_lock.LOCK_NB)
        except BlockingIOError:
            return "starting"
        if _listening(path):
            return "ready"
        if _held(path.with_suffix(".lock")):
            return "starting"
        # Only this Hermes process holds the writing end. Kernel EOF
        # releases the worker on clean shutdown and on an abrupt parent exit.
        reader, owner = os.pipe()
        try:
            process = subprocess.Popen(
                [sys.executable, "-I", "-B", str(Path(__file__).resolve()), str(reader)],
                cwd=path.parent, env={"HOME": str(path.parent), "PATH": os.defpath},
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                pass_fds=(descriptor, reader), close_fds=True, start_new_session=True, umask=0o077,
            )
            with _WORKER_LOCK:
                _WORKERS[path] = process
            threading.Thread(target=_reap, args=(process, owner, path),
                             name="plur1bus-litert-wait", daemon=True).start()
        except BaseException:
            with _WORKER_LOCK:
                _WORKERS.pop(path, None)
            os.close(owner)
            raise
        finally:
            os.close(reader)
        return "starting"
    finally:
        os.close(descriptor)


def _state(view, *, start: bool) -> str:
    if sys.platform not in {"darwin", "linux"}:
        return "unsupported"
    from .retrieval_admin import shared_litert_target

    target = shared_litert_target(view)
    text = view.config.get("embedding")
    if isinstance(text, dict) and text.get("provider") == "litert-lm":
        litert_embedding.validate_config(text)
        if not target or text["socketPath"] != target["socketPath"]:
            return "ready" if _listening(Path(text["socketPath"])) else "unavailable"
    if not target:
        return "unavailable"
    path = Path(target["socketPath"])
    if not path.parent.exists() and not path.parent.is_symlink():
        return "missing_model"
    _private_dir(path.parent.parent.parent, owner_only=False)
    _private_dir(path.parent.parent, owner_only=False)
    _private_dir(path.parent)
    if _listening(path):
        return "ready"
    if _held(path.with_suffix(".start")) or _held(path.with_suffix(".lock")):
        return "starting"
    model = path.parent / MODEL_FILENAME
    try:
        info = model.lstat()
    except FileNotFoundError:
        return "missing_model"
    if (not stat.S_ISREG(info.st_mode) or info.st_size != MODEL_SIZE or
            info.st_uid != os.geteuid() or info.st_mode & 0o022):
        return "unavailable"
    if sdk_directory() is None:
        return "missing_sdk"
    if start:
        return _launch(path)
    with _WORKER_LOCK:
        worker = _WORKERS.get(path)
        if worker is _FAILED:
            return "start_failed"
        return "starting" if worker is not None else "available"


def _checked_state(view, *, start: bool) -> str:
    try:
        return _state(view, start=start)
    except _ListenerBusy:
        return "starting"
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError) as error:
        _LOG.debug("LiteRT-LM service unavailable (%s)", type(error).__name__)
        return "unavailable"


def service_status(view) -> str:
    """Read local availability without starting a process or creating files."""
    return _checked_state(view, start=False)


def ensure_service(view) -> str:
    """Start the prepared service only for an authorized, explicit operation."""
    return _checked_state(view, start=True)


def _serve_owned(server, owner: int) -> None:
    """Finish an admitted request, then stop as soon as the launching process is gone."""
    with selectors.DefaultSelector() as selector:
        selector.register(owner, selectors.EVENT_READ)
        selector.register(server, selectors.EVENT_READ)
        server.timeout = 0
        while True:
            ready = selector.select()
            if any(key.fd == owner for key, _ in ready):
                return
            if ready:
                server.handle_request()


def _serve() -> int:
    if len(sys.argv) != 2 or not stat.S_ISFIFO(os.fstat(int(sys.argv[1])).st_mode):
        raise ValidationError("Managed LiteRT-LM requires an owner pipe")
    directory = Path.cwd()
    _private_dir(directory)
    sdk = sdk_directory()
    if sdk is None:
        raise ValidationError("LiteRT-LM SDK is unavailable")
    sys.path.insert(0, str(sdk))
    model = resolve_inside(str(directory), MODEL_FILENAME)
    if model != directory / MODEL_FILENAME:
        raise ValidationError("Invalid managed LiteRT-LM model")

    def open_model():
        return litert_embedding.open_engine(model, directory)

    with litert_embedding.shared_server(directory / "embed.sock", open_model) as server:
        _serve_owned(server, int(sys.argv[1]))
    return 0


if __name__ == "__main__":
    raise SystemExit(_serve())
