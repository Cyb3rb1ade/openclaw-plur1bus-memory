"""Opt-in, hash-pinned media dependencies, separate from Hermes PM and profile memory."""
from __future__ import annotations

import hashlib
import logging
import os
from pathlib import Path
import platform
import shutil
import stat
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, build_opener
import zipfile

from . import file_lock, litert_service as service
from .embedding_ipc import _private_dir
from .generation import _reject_symlink_components
from .litert_embedding import MODEL_SHA256, SDK_VERSION
from .validation import ValidationError, resolve_inside

_LOG = logging.getLogger(__name__)
_MODEL_URL = ("https://huggingface.co/litert-community/embeddinggemma-2-740m-litert-lm/resolve/"
              "8e39b14c46793eb93dbcda2aa21c6c7bf9779689/" + service.MODEL_FILENAME)
# SHA-256 values for the dependency-free wheels listed by PyPI for litert-lm-api 0.20.1.
_WHEELS = {
    ("darwin", "arm64"): ("14/62/8f3d2e5c4b98c99f1bb944f920e87357ca0c4d57122d5a631df4785be31e",
                          "macosx_12_0_arm64", 15295368, "96ed0e54b12fdde888aad2fa4894fcf7a6de292d09f796d84ace025ab7f6876e"),
    ("linux", "aarch64"): ("2c/d6/943162bb5e2e822f135bb8a43257df7cb550ae502dfac6b30cc151b81ca8",
                           "manylinux_2_27_aarch64", 27698086, "2317eec0e06b8520e4d17310a109c405cf34ebf3af42ff4d46eb3b76c99b95e1"),
    ("linux", "x86_64"): ("7a/b0/69594fa624a639dee809399a21083b5f7e84c50d7a29ea60898f4abaaa69",
                          "manylinux_2_27_x86_64", 28672297, "223592766f7ad3495bcdafa3a02fe339b0af6541d2d1bf9ff22dbded63eeea60"),
}
_LOCK = threading.Lock()
_JOBS = {}


def _wheel():
    folder, tag, size, digest = _WHEELS[sys.platform, platform.machine().lower()]
    return (f"https://files.pythonhosted.org/packages/{folder}/litert_lm_api-{SDK_VERSION}-py3-none-{tag}.whl",
            size, digest)


class _Redirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urlsplit(newurl)
        host = parsed.hostname or ""
        if (parsed.scheme != "https" or parsed.username is not None or parsed.port not in (443, None)
                or not (host in {"huggingface.co", "files.pythonhosted.org", "cdn.hf.co"}
                        or host.endswith(".cdn.hf.co") or host.endswith(".xethub.hf.co"))):
            raise ValidationError("Unexpected model download destination")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _open(url):
    return build_opener(_Redirect()).open(url, timeout=45)


def _download(path, url, size, digest):
    total, checksum = 0, hashlib.sha256()
    deadline = time.monotonic() + 1800
    with _open(url) as response, path.open("xb") as out:
        while chunk := response.read(1024 * 1024):
            total += len(chunk)
            if total > size or time.monotonic() > deadline:
                raise ValidationError("Media download exceeds limits")
            checksum.update(chunk)
            out.write(chunk)
        if total != size or checksum.hexdigest() != digest:
            raise ValidationError("Media download verification failed")
        out.flush()
        os.fsync(out.fileno())


def _private_tree(root, directory):
    _reject_symlink_components(root, directory, message="Unsafe media installation path")
    _private_dir(root, owner_only=False)
    path = root
    for part in directory.relative_to(root).parts:
        path = resolve_inside(str(path), part)
        path.mkdir(mode=0o700, exist_ok=True)
        _private_dir(path, owner_only=path == directory)


def _install_sdk(directory):
    """Only unpack the verified module and metadata. No setup script or package manager."""
    if directory.exists() or directory.is_symlink():
        raise ValidationError("Existing SDK needs manual inspection")
    with tempfile.TemporaryDirectory(dir=directory.parent) as staging:
        wheel = Path(staging) / "sdk.whl"
        _download(wheel, *_wheel())
        extracted = Path(staging) / "sdk"
        extracted.mkdir(mode=0o700)
        with zipfile.ZipFile(wheel) as archive:
            for entry in archive.infolist():
                path = Path(entry.filename)
                if (not path.parts or path.parts[0] not in
                        {"litert_lm", f"litert_lm_api-{SDK_VERSION}.dist-info"} or ".." in path.parts
                        or stat.S_ISLNK(entry.external_attr >> 16)):
                    raise ValidationError("Unexpected SDK member")
                if not entry.is_dir():
                    dest = resolve_inside(str(extracted), entry.filename)
                    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    with archive.open(entry) as source, dest.open("xb") as out:
                        shutil.copyfileobj(source, out)
        if not (extracted/"litert_lm"/"__init__.py").is_file():
            raise ValidationError("Incomplete SDK")
        extracted.rename(directory)


def _home(view):
    home = Path(view.hermes_home).absolute()
    return home.parent.parent if home.parent.name == "profiles" else home


def _install(view):
    root = _home(view)
    folder = root / "plur1bus" / "litert"
    _private_tree(root, folder)
    # Shared across gateway processes and all profiles. Serialize the one-time
    # download without holding a memory writer lock or a gateway request.
    fd = file_lock.open_lock(folder / "prepare.lock")
    try:
        file_lock.flock(fd, file_lock.LOCK_EX)
        if service.sdk_directory() is None:
            target = service.sdk_root()
            _private_tree(target.parents[4], target.parent)
            _install_sdk(target)
        model = folder / service.MODEL_FILENAME
        if not model.exists() and not model.is_symlink():
            with tempfile.TemporaryDirectory(dir=folder) as staging:
                part = Path(staging) / "weights"
                _download(part, _MODEL_URL, service.MODEL_SIZE, MODEL_SHA256)
                part.chmod(0o600)
                os.link(part, model)
    finally:
        os.close(fd)


def preparation_state(view):
    """Report the shared download without network calls or inspecting profile contents."""
    root = _home(view)
    with _LOCK:
        status = _JOBS.get(root)
    if status == "prepare_failed" and service.service_status(view) not in ("missing_sdk", "missing_model"):
        with _LOCK:
            if _JOBS.get(root) == "prepare_failed":
                del _JOBS[root]
            return _JOBS.get(root)
    return status


def prepare_service(view):
    """Called only after the operator confirms the shared, fixed-source download."""
    state = service.service_status(view)
    if state not in ("missing_sdk", "missing_model"):
        return state
    if (sys.platform, platform.machine().lower()) not in _WHEELS:
        return "unsupported"
    root = _home(view)

    def work():
        try:
            _install(view)
        except Exception as error:
            _LOG.warning("Local media setup failed (%s)", type(error).__name__)
            with _LOCK:
                _JOBS[root] = "prepare_failed"
        else:
            with _LOCK:
                _JOBS.pop(root, None)

    with _LOCK:
        if _JOBS.get(root) != "preparing":
            _JOBS[root] = "preparing"
            try:
                threading.Thread(target=work, daemon=True, name="plur1bus-media-setup").start()
            except RuntimeError:
                _JOBS.pop(root, None)
                raise
    return "preparing"
