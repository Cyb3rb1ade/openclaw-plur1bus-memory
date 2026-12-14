"""Local, deterministic preparation tests. No download, process launch or real home."""
from contextlib import closing
import hashlib
import io
import os
from types import SimpleNamespace
import zipfile

import pytest

from plur1bus_hermes import litert_prepare as prep, litert_service as service

pytestmark = pytest.mark.skipif(os.name == "nt", reason="Local socket backend")


def test_verified_download_rejects_drift_and_oversize(tmp_path, monkeypatch):
    raw = b"pinned"
    expected = hashlib.sha256(raw).hexdigest()
    monkeypatch.setattr(prep, "_open", lambda url: closing(io.BytesIO(raw)))
    for size, digest in ((5, expected), (7, expected), (6, "0"*64)):
        with pytest.raises(ValueError):
            prep._download(tmp_path / f"bad-{size}", "test", size, digest)
    path = tmp_path / "ok"
    prep._download(path, "test", len(raw), expected)
    assert path.read_bytes() == raw


def test_prepare_explicit_and_scoped(tmp_path, monkeypatch):
    root = tmp_path / "hermes"
    root.mkdir(mode=0o700)
    target = tmp_path / "user" / ".local/share/plur1bus/litert/sdk"
    target.parents[4].mkdir()
    view = SimpleNamespace(hermes_home=root, config={"mediaSpace":{"enabled": True}})
    monkeypatch.setattr(service, "sdk_root", lambda: target)
    monkeypatch.setattr(service, "sdk_directory", lambda: target if target.exists() else None)
    monkeypatch.setattr(service, "MODEL_SIZE", 6)
    monkeypatch.setattr(prep, "_wheel", lambda: ("sdk", 100, "abc"))
    calls = []
    def download(path, url, size, digest):
        calls.append(url)
        if url == "sdk":
            with zipfile.ZipFile(path, "w") as wheel:
                wheel.writestr("litert_lm/__init__.py", "test")
                wheel.writestr("litert_lm_api-0.20.1.dist-info/METADATA", "test")
        else:
            path.write_bytes(b"pinned")
    monkeypatch.setattr(prep, "_download", download)
    assert not prep.preparation_state(view)
    assert not list(root.iterdir())
    prep._install(view)
    assert len(calls) == 2
    assert (target/"litert_lm"/"__init__.py").is_file()
    assert (root/"plur1bus/litert"/service.MODEL_FILENAME).read_bytes() == b"pinned"
    prep._install(view)
    assert len(calls) == 2
    assert not list(root.rglob("config.json"))


def test_prepare_does_not_follow_redirects_or_links_outside_allowlist(tmp_path):
    handler = prep._Redirect()
    for url in ("https://untrusted.invalid/a","http://huggingface.co/a","https://cdn.hf.co.evil.invalid/a"):
        with pytest.raises(ValueError):
            handler.redirect_request(None, None, 302, "", {}, url)
    (tmp_path / "plur1bus").symlink_to(tmp_path)
    with pytest.raises((ValueError, RuntimeError, OSError)):
        prep._private_tree(tmp_path, tmp_path/"plur1bus/litert")
    assert not (tmp_path / "litert").exists()
