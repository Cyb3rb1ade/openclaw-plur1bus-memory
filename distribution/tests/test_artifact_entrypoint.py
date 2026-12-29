"""Exercise the packaged CLI without source-tree imports masking missing files."""
import hashlib
import importlib.util
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch

import pytest


DISTRIBUTION = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("artifact_verification", DISTRIBUTION / "verify.py")
verification = importlib.util.module_from_spec(SPEC)
with patch.object(sys, "path", [str(DISTRIBUTION), *sys.path]):
    SPEC.loader.exec_module(verification)


def test_missing_packaged_sibling_is_not_filled_from_pythonpath(tmp_path, monkeypatch):
    bundle = tmp_path / "bundle"
    bundle.mkdir()
    source = tmp_path / "source"
    source.mkdir()
    (source / "only_source_helper.py").write_text("VALUE = 1\n", encoding="utf-8")
    monkeypatch.setenv("PYTHONPATH", str(source))
    (bundle / "installer.py").write_text("import only_source_helper\n", encoding="utf-8")
    with pytest.raises(subprocess.CalledProcessError):
        verification.verify_entrypoint(bundle)


def test_packaged_sibling_is_loaded_explicitly_from_bundle(tmp_path):
    (tmp_path / "installer.py").write_text(
        "import sys\nfrom pathlib import Path\n"
        "sys.path.insert(0, str(Path(__file__).resolve().parent))\n"
        "import bundled_helper\nassert bundled_helper.VALUE == 42\n"
        "assert sys.argv[1:] == ['--help']\n", encoding="utf-8")
    (tmp_path / "bundled_helper.py").write_text("VALUE = 42\n", encoding="utf-8")
    verification.verify_entrypoint(tmp_path)
    assert not (tmp_path / "__pycache__").exists(), "do not change a signed application during verification"


def test_entrypoint_smoke_is_bounded_and_isolated(tmp_path):
    with patch.object(verification.subprocess, "run") as run:
        verification.verify_entrypoint(tmp_path)
    command = run.call_args.args[0]
    assert command == [sys.executable, "-I", "-B", str(tmp_path / "installer.py"), "--help"]
    assert run.call_args.kwargs["timeout"] == 30
    assert run.call_args.kwargs["check"] is True


@pytest.mark.parametrize("changed", [
    "plugins/plur1bus/dashboard/dist/index.js", "plugins/plur1bus/dashboard/dist/style.css",
    "plugins/plur1bus/dashboard/plugin_api.py", "plugins/plur1bus/dashboard/manifest.json",
    "plugins/plur1bus/desktop/plugin.js", "desktop-plugins/plur1bus/plugin.js",
])
def test_installed_interfaces_must_match_verified_payload(tmp_path, changed):
    source = DISTRIBUTION.parent / "hermes-dashboard/plur1bus"
    manifest = {"files": {}}
    for name in ("dashboard/dist/index.js", "dashboard/dist/style.css", "dashboard/plugin_api.py",
                 "dashboard/manifest.json", "desktop/plugin.js", "plugin.js"):
        filename = ("desktop-plugins/plur1bus/" if name == "plugin.js" else "plugins/plur1bus/") + name
        data = (source / ("desktop/plugin.js" if name == "plugin.js" else name)).read_bytes()
        path = tmp_path / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        manifest["files"]["payload/" + filename] = hashlib.sha256(data).hexdigest()
    verification.verify_installed_interfaces(tmp_path, manifest)
    (tmp_path / changed).write_bytes(b"old version")
    with pytest.raises(ValueError, match="interface"):
        verification.verify_installed_interfaces(tmp_path, manifest)
