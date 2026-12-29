#!/usr/bin/env python3
"""PLUR1BUS portable installer. Default: verified read-only plan, never implicit activation."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import tomllib

# When imported by the distribution unit tests this file is not the process
# entrypoint, so retain the sibling-module lookup used by the frozen/script form.
_DISTRIBUTION_DIR = str(Path(__file__).resolve().parent)
if _DISTRIBUTION_DIR not in sys.path:
    sys.path.insert(0, _DISTRIBUTION_DIR)
from runtime_lifecycle import RuntimeLifecycle
import runtime_recovery
from types import SimpleNamespace
from native_launcher import apply as apply_native_launcher
from native_launcher import plan as plan_native_launcher
from macos_pm_compat import approved_sources as approved_macos_pm_sources

MANIFEST = "distribution.json"
RECEIPT = "plur1bus-install.json"
DESKTOP_RECEIPT = "plur1bus-desktop-install.json"
SHARED_DESKTOP_RECEIPT = "plur1bus-shared-desktop-install.json"
CPU_TORCH_INDEX = "https://download.pytorch.org/whl/cpu"


def redirected(path):
    """Include Windows junctions on Python 3.11 (before Path.is_junction)."""
    try:
        return path.is_symlink() or bool(getattr(path.lstat(), "st_file_attributes", 0) & 0x400)
    except FileNotFoundError:
        return path.is_symlink()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def resolve_inside(root, relative):
    """Constrain paths on Windows and POSIX, including junctions and absent targets."""
    if not isinstance(relative, str) or not relative or "\\" in relative or ":" in relative:
        raise ValueError("invalid relative path")
    part = Path(relative)
    if part.is_absolute() or any(p in {"..", ".", ""} for p in relative.split("/")):
        raise ValueError("path traversal refused")
    target = root
    for component in part.parts:
        if os.name == "nt" and (component.endswith((" ", ".")) or re.fullmatch(r"(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?", component)):
            raise ValueError("reserved Windows path refused")
        target = target / component
        if redirected(target):
            raise ValueError("symbolic links/junctions are not installation targets")
    if not target.resolve().is_relative_to(root.resolve()):
        raise ValueError("path escapes installation root")
    return target


def root_path(value):
    path = Path(value).expanduser().absolute()
    # macOS /var and /tmp aliases are resolved only for the parent; final homes
    # and all managed descendants must be real directories, not redirects.
    if redirected(path):
        raise ValueError("redirected root refused")
    return path.resolve()


def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".plur1bus-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def atomic_create_verified(path, data, expected_hash):
    """Create a content-addressed file without replacing a concurrently-created target."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".plur1bus-wheel-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            # Same-directory hard-link publication is atomic and fails if the
            # destination already exists; unlike replace(), it cannot clobber it.
            os.link(temporary, path)
        except FileExistsError:
            if redirected(path) or not path.is_file() or digest(path.read_bytes()) != expected_hash:
                raise ValueError("shared PM native wheel cache collision; existing target was not replaced")
            return False
        except OSError as error:
            raise ValueError("filesystem cannot atomically stage the shared PM native wheel") from error
        if redirected(path) or digest(path.read_bytes()) != expected_hash:
            raise ValueError("shared PM native wheel failed post-stage verification")
        return True
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def run_python(python, code, data=None, timeout=None):
    try:
        arguments = [str(python), "-I", "-X", "utf8", "-c", code]
        options = {"input": data, "capture_output": True, "text": True, "encoding": "utf-8"}
        if timeout is not None:
            options["timeout"] = timeout
        result = subprocess.run(arguments, **options)
    except subprocess.TimeoutExpired as error:
        raise ValueError("Hermes Python preflight timed out") from error
    if result.returncode:
        raise ValueError("Hermes Python preflight failed; inspect its installation (no raw config is logged)")
    return result.stdout


def module_path_allowed(module_path, prefix, managed_plugin_root):
    """Allow venv imports plus Hermes' in-home plugin bridge, never outside it."""
    path = Path(module_path).resolve()
    roots = (Path(prefix).resolve(), Path(managed_plugin_root).resolve())
    return any(path == root or root in path.parents for root in roots)


def read_config(python, path):
    """Decode a single config document without converting invalid empty values to a mapping."""
    return _decode_config(python, path.read_text(encoding="utf-8"))


def _decode_config(python, text):
    code = """
import json,sys
try:
    import yaml
except ModuleNotFoundError as error:
    if error.name != 'yaml':
        raise
    from ruamel.yaml import YAML
    _safe_load = YAML(typ='safe').load
else:
    _safe_load = yaml.safe_load
print(json.dumps(_safe_load(sys.stdin.read()), allow_nan=False))
"""
    return json.loads(run_python(python, code, text))


def config_bytes(python, config):
    code = """
import io,json,sys
try:
    import yaml
except ModuleNotFoundError as error:
    if error.name != 'yaml':
        raise
    from ruamel.yaml import YAML
    _yaml = YAML(typ='safe')
    _yaml.default_flow_style = False
    _yaml.allow_unicode = True
    _yaml.sort_base_mapping_type_on_output = False
    _stream = io.StringIO()
    _yaml.dump(json.load(sys.stdin), _stream)
    sys.stdout.write(_stream.getvalue())
else:
    sys.stdout.write(yaml.safe_dump(json.load(sys.stdin), allow_unicode=True, sort_keys=False))
"""
    return run_python(python, code, json.dumps(config)).encode("utf-8")


def _checked_config(python, config):
    """Require the emitted configuration to preserve the entire intended mapping."""
    data = config_bytes(python, config)
    if not isinstance(data, bytes) or not data.strip():
        raise ValueError("empty Hermes config output")
    try:
        # PM can also provide JSON, a valid YAML subset.
        actual = json.loads(data)
    except json.JSONDecodeError:
        actual = _decode_config(python, data.decode("utf-8"))
    if json.dumps(actual, sort_keys=True) != json.dumps(config, sort_keys=True):
        raise ValueError("generated Hermes config verification failed")
    return data


def environment_state(python):
    """Fingerprint a venv without pip, suppressing raw direct-URL credentials."""
    code = """
# PLUR1BUS_ENVIRONMENT_STATE: read-only, standard-library-only preflight.
import hashlib, importlib.metadata, importlib.util, json
packages = sorted((dist.metadata.get('Name', ''), dist.version,
                   dist.read_text('direct_url.json') or '')
                  for dist in importlib.metadata.distributions())
print(json.dumps({'fingerprint': hashlib.sha256(json.dumps(packages).encode()).hexdigest(),
                  'pipAvailable': importlib.util.find_spec('pip') is not None,
                  'ensurepipAvailable': importlib.util.find_spec('ensurepip') is not None}))
"""
    return json.loads(run_python(python, code))


def run_pm_selection(home, profile_home, enabled, disabled, expected_config, require_volume_sync=False):
    """Ask Hermes PM to publish one profile selection and its dependency generation."""
    project = home / "hermes-agent"
    python = interpreter(home)
    selection = {"home": str(profile_home.resolve()), "enabled": sorted(enabled),
                 "disabled": sorted(disabled), "extra_dirs": [], "expected_config": expected_config}
    code = (
        "import json,sys; from pathlib import Path; "
        "project=Path(sys.argv[1]).resolve(); sys.path.insert(0,str(project)); "
        "from pm.client import sync_venv; from pm.plugin_inputs import Selection; "
        "sync_venv(explicit=True, plugins=Selection(json.load(sys.stdin)), project_root=project)"
    )
    environment = dict(os.environ)
    environment["HERMES_HOME"] = str(home)
    command = [str(python), "-I", "-X", "utf8", "-c", code, str(project)]
    if sys.platform == "darwin":
        command = macos_pm_command(python, project, "admit", require_volume_sync)
    try:
        result = subprocess.run(command,
                                input=json.dumps(selection), capture_output=True, text=True,
                                encoding="utf-8", env=environment, timeout=1800)
    except subprocess.TimeoutExpired as error:
        raise ValueError("Hermes PM admission timed out; inspect Hermes PM state before retrying") from error
    if result.returncode:
        raise ValueError("Hermes PM refused the plugin selection; config and dependency selection were not admitted")


def _is_within(path, roots):
    return any(path == root or root in path.parents for root in roots)


def pm_plugin_source_root(selected_environment):
    """Return a non-redirected PM workspace plugin source root if present."""
    generation = Path(selected_environment).resolve().parent
    candidate = resolve_inside(generation, "workspace/plugin-sources")
    if not candidate.exists():
        return None
    if not candidate.is_dir():
        raise ValueError("Hermes PM plugin source workspace is not a directory")
    return candidate.resolve()


def validate_pm_import_locations(home, selected_environment, module_paths, expected_hashes):
    """Require imported packages under trusted roots and matching bundled Python sources."""
    selected = Path(selected_environment).resolve()
    roots = [selected, resolve_inside(home, "plugins/plur1bus").resolve(),
             resolve_inside(home, "plugins/plur1bus-controls").resolve()]
    workspace_sources = pm_plugin_source_root(selected)
    if workspace_sources is not None:
        roots.append(workspace_sources)
    if not isinstance(module_paths, dict) or set(module_paths) != {"plur1bus_hermes", "plur1bus_controls"}:
        raise ValueError("Hermes PM plugin import verification returned invalid paths")
    for module_name, plugin_name in (("plur1bus_hermes", "plur1bus"),
                                     ("plur1bus_controls", "plur1bus-controls")):
        raw_path = module_paths[module_name]
        if not isinstance(raw_path, str) or not raw_path:
            raise ValueError("Hermes PM plugin import verification returned invalid paths")
        module_path = Path(raw_path)
        try:
            module_path = module_path.resolve(strict=True)
        except OSError as error:
            raise ValueError("Hermes PM plugin import target is missing") from error
        if module_path.suffix != ".py" or not _is_within(module_path, roots):
            raise ValueError("Hermes PM plugin import escaped its trusted runtime roots")
        expected = expected_hashes.get(plugin_name)
        if not isinstance(expected, dict) or "__init__.py" not in expected:
            raise ValueError("verified bundle is missing canonical plugin Python sources")
        source_root = module_path.parent
        for relative, expected_hash in expected.items():
            try:
                source = resolve_inside(source_root, relative).resolve(strict=True)
            except (OSError, ValueError) as error:
                raise ValueError("Hermes PM imported plugin source is incomplete") from error
            if not source.is_file() or digest(source.read_bytes()) != expected_hash:
                raise ValueError("Hermes PM imported plugin source differs from the verified bundle")


def verify_pm_plugin_imports(python, home, selected_environment, manifest, expected_version):
    """Probe selected PM imports, then verify their trusted paths and bundled code hashes."""
    state = json.loads(run_python(python, """
import json
import plur1bus_hermes, plur1bus_controls
print(json.dumps({
    'version': [plur1bus_hermes.__version__, plur1bus_controls.__version__],
    'paths': {'plur1bus_hermes': plur1bus_hermes.__file__,
              'plur1bus_controls': plur1bus_controls.__file__},
}))
"""))
    if (not isinstance(state, dict) or state.get("version") != [expected_version, expected_version]
            or not isinstance(state.get("paths"), dict)):
        raise ValueError("Hermes PM plugin version verification failed")
    validate_pm_import_locations(home, selected_environment, state["paths"], pm_bundle_source_hashes(manifest))


def pm_bundle_source_hashes(manifest):
    """Project the verified Python files of each canonical distribution package."""
    expected = {}
    for plugin_name in ("plur1bus", "plur1bus-controls"):
        prefix = f"payload/plugins/{plugin_name}/"
        expected[plugin_name] = {
            name[len(prefix):]: sha for name, sha in manifest["files"].items()
            if name.startswith(prefix) and name.endswith(".py")
        }
    return expected


def verify_pm_files_only_sources(home, python, environment, manifest):
    """Check admitted module locations and exact bytes without importing PLUR1BUS."""
    code = """
import importlib.util, json
paths = {}
for module in ('plur1bus_hermes', 'plur1bus_controls'):
    spec = importlib.util.find_spec(module)
    paths[module] = spec.origin if spec is not None else None
print(json.dumps(paths))
"""
    try:
        paths = json.loads(run_pm_inspection(home, python, code))
        validate_pm_import_locations(home, environment, paths, pm_bundle_source_hashes(manifest))
    except (OSError, ValueError) as error:
        raise ValueError(
            "The active Hermes PM runtime could not be verified against this bundle. "
            "Select all active PLUR1BUS profiles and rerun with --activate (Install and activate)."
        ) from error


def _desired_plugin_selection(config):
    """Return current allow/deny lists with the two PLUR1BUS plugins enabled."""
    plugins = config.get("plugins", {})
    if not isinstance(plugins, dict):
        raise ValueError("invalid Hermes plugin configuration")
    enabled, disabled = plugins.get("enabled", []), plugins.get("disabled", [])
    if (not isinstance(enabled, list) or not isinstance(disabled, list)
            or not all(isinstance(value, str) for value in enabled + disabled)):
        raise ValueError("invalid Hermes plugin allow/deny lists")
    selected = {"plur1bus", "plur1bus-controls"}
    return sorted(set(enabled) | selected), sorted(set(disabled) - selected)


def pm_member_project_bytes(data, plugin_name, profile_home, native_sources=None):
    """Give profile members unique uv names and bind approved native wheels to shared paths."""
    try:
        document = tomllib.loads(data.decode("utf-8"))
        original = document["project"]["name"]
    except (UnicodeError, tomllib.TOMLDecodeError, KeyError, TypeError) as error:
        raise ValueError("invalid bundled Hermes PM plugin project metadata") from error
    if not isinstance(original, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", original):
        raise ValueError("invalid bundled Hermes PM project name")
    identity = hashlib.sha256(str(profile_home.resolve()).encode("utf-8")).hexdigest()[:16]
    normalized = re.sub(r"[^A-Za-z0-9-]+", "-", plugin_name).strip("-").lower()
    unique_name = f"{normalized}-profile-{identity}"
    text = data.decode("utf-8")
    heading = re.search(r"(?m)^\[project\]\s*$", text)
    if heading is None:
        raise ValueError("Hermes PM plugin pyproject has no [project] table")
    next_table = re.search(r"(?m)^\[", text[heading.end():])
    stop = heading.end() + next_table.start() if next_table else len(text)
    section = text[heading.end():stop]
    updated, count = re.subn(r'(?m)^name\s*=\s*["\'][^"\']+["\']\s*$',
                             'name = "' + unique_name + '"', section)
    if count != 1:
        raise ValueError("Hermes PM plugin project name could not be uniquely rewritten")
    rewritten = text[:heading.end()] + updated + text[stop:]
    if native_sources:
        if plugin_name != "plur1bus" or set(native_sources) != {"lancedb", "pyarrow"}:
            raise ValueError("invalid shared Hermes PM native sources")
        try:
            project = tomllib.loads(rewritten)
            sources = project["tool"]["uv"]["sources"]
        except (KeyError, TypeError, tomllib.TOMLDecodeError) as error:
            raise ValueError("invalid PM native source declaration") from error
        marker = "sys_platform == 'win32' and platform_machine == 'ARM64' and python_version >= '3.14' and python_version < '3.15'"
        expected = {
            "lancedb": ("vendor/windows-arm64/lancedb-0.34.0-cp39-abi3-win_arm64.whl", marker),
            "pyarrow": ("vendor/windows-arm64/pyarrow-25.0.1-cp314-cp314-win_arm64.whl", marker),
        }
        if set(sources) != set(expected):
            raise ValueError("unexpected PM native source metadata")
        for name, (bundle_path, expected_marker) in expected.items():
            declaration = sources.get(name)
            shared = native_sources.get(name)
            if (not isinstance(declaration, dict) or declaration.get("marker") != expected_marker
                    or set(declaration) != {"path", "marker"}
                    or declaration.get("path") not in {bundle_path, shared}):
                raise ValueError("PM native source metadata differs from the approved bundle pair")
            if not isinstance(shared, str) or not Path(shared).is_absolute():
                raise ValueError("invalid shared PM native wheel path")
            if declaration["path"] == bundle_path:
                pattern = re.compile(r"(?m)^" + re.escape(name) + r"\s*=\s*\{[^\n]*\bpath\s*=\s*(['\"])(?:" + re.escape(bundle_path) + r")\1")
                rewritten, count = pattern.subn(
                    lambda match: match.group(0)[:match.group(0).find("path")]
                    + "path = " + json.dumps(shared.replace("\\", "/"), ensure_ascii=False), rewritten)
                if count != 1:
                    raise ValueError("PM native source path could not be uniquely rewritten")
        try:
            roundtrip = tomllib.loads(rewritten)
        except tomllib.TOMLDecodeError as error:
            raise ValueError("rewritten PM project metadata is invalid") from error
        if roundtrip["tool"]["uv"]["sources"] != {
                name: {"path": native_sources[name], "marker": expected[name][1]}
                for name in expected}:
            raise ValueError("rewritten PM native source metadata did not roundtrip")
    return rewritten.encode("utf-8")


PM_NATIVE_FILENAMES = frozenset({
    "lancedb-0.34.0-cp39-abi3-win_arm64.whl",
    "pyarrow-25.0.1-cp314-cp314-win_arm64.whl",
})
PM_NATIVE_MARKER = "sys_platform == 'win32' and platform_machine == 'ARM64' and python_version >= '3.14' and python_version < '3.15'"


def pm_native_cache_path(version, sha, filename):
    """Return the exact content-addressed path for one approved PM ARM wheel."""
    if (not re.fullmatch(r"\d+\.\d+\.\d+-hermes(?:\.\d+)?", str(version))
            or not re.fullmatch(r"[a-f0-9]{64}", str(sha))
            or filename not in PM_NATIVE_FILENAMES):
        raise ValueError("invalid shared PM native wheel identity")
    return f".plur1bus-managed/native-wheels/{version}/{sha}/{filename}"


def pm_native_cache_entries(home, bundle, manifest, relative_wheels):
    """Validate pre-existing content cache entries and bind source paths to hashes."""
    if not relative_wheels:
        return []
    entries = []
    for relative in relative_wheels:
        sha = manifest["files"][relative]
        filename = Path(relative).name
        cache = pm_native_cache_path(manifest["version"], sha, filename)
        source = resolve_inside(bundle, relative)
        target = resolve_inside(home, cache)
        if not source.is_file() or digest(source.read_bytes()) != sha:
            raise ValueError("PM native wheel differs from the verified bundle")
        if target.exists() and (not target.is_file() or digest(target.read_bytes()) != sha):
            raise ValueError("shared PM native wheel cache collision; no files were changed")
        entries.append({"bundle": relative, "cache": cache, "sha256": sha, "filename": filename})
    if {row["filename"] for row in entries} != PM_NATIVE_FILENAMES:
        raise ValueError("incomplete shared PM native wheel pair")
    return entries


def pm_native_source_paths(home, entries):
    """Create stable absolute wheel paths for PM project source declarations."""
    mapping = {}
    for entry in entries:
        name = "lancedb" if entry["filename"].startswith("lancedb-") else "pyarrow"
        mapping[name] = (home / entry["cache"]).as_posix()
    return mapping


def run_pm_inspection(home, python, code, arguments=()):
    """Run a bounded read-only PM query against this exact Hermes home."""
    project = home / "hermes-agent"
    if redirected(project) or not project.is_dir():
        raise ValueError("Hermes PM project is missing or redirected")
    environment = dict(os.environ)
    environment["HERMES_HOME"] = str(home)
    try:
        result = subprocess.run(
            [str(python), "-I", "-B", "-X", "utf8", "-c", code, str(project), *arguments],
            capture_output=True, text=True, encoding="utf-8", env=environment, timeout=60)
    except subprocess.TimeoutExpired as error:
        raise ValueError("Hermes PM active plugin inspection timed out") from error
    if result.returncode:
        raise ValueError("Hermes PM active plugin inspection failed")
    return result.stdout


def require_stopped_pm_gateways(home, python):
    """Refuse writes when Hermes still owns a gateway in the shared PM home."""
    candidates = {name: str(target) for name, target in targets(home, ["all"]).items()
                  if any(resolve_inside(target, marker).exists() for marker in ("gateway.pid", "gateway.lock"))}
    if not candidates:
        return
    code = """
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from gateway.status import get_running_pid
homes = json.loads(sys.argv[2])
print(json.dumps([name for name, home in homes.items()
                  if get_running_pid(Path(home) / 'gateway.pid', cleanup_stale=False) is not None]))
"""
    running = json.loads(run_pm_inspection(home, python, code, (json.dumps(candidates),)))
    if not isinstance(running, list) or any(not isinstance(name, str) or name not in candidates for name in running):
        raise ValueError("Hermes gateway status could not be verified; no files were changed")
    if running:
        raise ValueError("Hermes gateway still running for " + ", ".join(running) + "; stop it before installing")


def macos_pm_command(python, project, mode, require_volume_sync, *args):
    """Run the bundled helper in the isolated Hermes interpreter."""
    helper = Path(_DISTRIBUTION_DIR) / "macos_pm_compat.py"
    return [str(python), "-I", "-B", "-X", "utf8", str(helper), mode, str(project),
            "required" if require_volume_sync else "auto", *map(str, args)]


def probe_macos_pm_sync(home, python, generation, require_volume_sync=False):
    """Check the host's flush barrier before staging any install files."""
    command = macos_pm_command(python, home / "hermes-agent", "probe", require_volume_sync, generation)
    # A macOS syscall can stay blocked in the kernel even after a signal.
    # Use no pipes and never wait again after timing out this read-only probe.
    probe = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        result = probe.wait(timeout=15)
    except subprocess.TimeoutExpired as error:
        probe.terminate()
        raise ValueError("macOS filesystem synchronization did not finish during Hermes PM preflight; no files were changed") from error
    if result:
        raise ValueError("macOS filesystem synchronization failed during Hermes PM preflight; no files were changed")


def pm_active_members(home, python):
    """Return the Hermes PM profile home and selected PLUR1BUS plugin names."""
    selection = {"plur1bus", "plur1bus-controls"}
    code = """
import json, sys
from pathlib import Path
project = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(project))
from pm.plugins_state import enabled_plugins_ordered
selection = set(json.loads(sys.argv[2]))
rows = []
for plugins_dir, names in enabled_plugins_ordered().items():
    if selection.intersection(names):
        rows.append({'plugins': str(plugins_dir.resolve()), 'names': names})
print(json.dumps(rows))
"""
    payload = run_pm_inspection(home, python, code, (json.dumps(sorted(selection)),))
    try:
        rows = json.loads(payload)
    except (ValueError, TypeError) as error:
        raise ValueError("Hermes PM active plugin selection is invalid") from error
    if not isinstance(rows, list):
        raise ValueError("Hermes PM active plugin selection is invalid")
    root = home.resolve()
    active = {}
    for row in rows:
        if (not isinstance(row, dict) or not isinstance(row.get("plugins"), str)
                or not isinstance(row.get("names"), list)
                or any(not isinstance(name, str) for name in row["names"])):
            raise ValueError("Hermes PM active plugin selection is invalid")
        members = selection.intersection(row["names"])
        if not members:
            continue
        plugin_dir = Path(row["plugins"])
        profile = plugin_dir.parent
        if profile == root:
            name = "default"
            resolve_inside(home, "plugins")
        else:
            try:
                relative = profile.relative_to(root / "profiles")
            except ValueError as error:
                raise ValueError("Hermes PM selected a profile outside the installation home") from error
            if len(relative.parts) != 1 or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", relative.name):
                raise ValueError("Hermes PM selected an invalid profile identity")
            name = relative.name
            resolve_inside(home, "profiles/" + name + "/plugins")
        if plugin_dir != (profile / "plugins").resolve() or name in active:
            raise ValueError("Hermes PM active profile list is ambiguous")
        active[name] = (profile, members)
    return active


def verify_pm_native_cache(home, entries):
    """Recheck shared wheel identity and containment immediately before PM sync."""
    for entry in entries:
        target = resolve_inside(home, entry["cache"])
        resolved = target.resolve(strict=True) if target.exists() else target
        if (not resolved.is_relative_to(home.resolve()) or redirected(target)
                or not target.is_file() or digest(target.read_bytes()) != entry["sha256"]
                or target.resolve(strict=True) != resolved):
            raise ValueError("shared PM native wheel changed before dependency synchronization")


def verify_pm_member_native_sources(home, profiles, entries):
    """Revalidate selected profile declarations immediately before PM sync."""
    if not entries:
        return
    expected = pm_native_source_paths(home, entries)
    marker = "sys_platform == 'win32' and platform_machine == 'ARM64' and python_version >= '3.14' and python_version < '3.15'"
    for name, profile in profiles.items():
        project_path = resolve_inside(profile, "plugins/plur1bus/pyproject.toml")
        try:
            project = tomllib.loads(project_path.read_text(encoding="utf-8"))
            sources = project["tool"]["uv"]["sources"]
        except (OSError, UnicodeError, KeyError, TypeError, tomllib.TOMLDecodeError) as error:
            raise ValueError("Hermes PM native project declaration changed before dependency synchronization") from error
        if set(sources) != set(expected) or any(
                not isinstance(sources.get(key), dict)
                or sources[key] != {"path": value, "marker": marker}
                for key, value in expected.items()):
            raise ValueError("Hermes PM native project declaration changed before dependency synchronization")


def verify_pm_materialized_native_sources(home, environment, entries):
    """Require each active PM profile member to materialize the same shared wheel URLs."""
    if not entries:
        return
    if not isinstance(environment, Path):
        raise ValueError("Hermes PM did not publish a selected dependency environment")
    expected_paths = pm_native_source_paths(home, entries)
    expected_sources = {key: {"path": value, "marker": PM_NATIVE_MARKER}
                        for key, value in expected_paths.items()}
    workspace = environment.parent / "workspace" / "plugin-sources"
    if redirected(workspace) or not workspace.is_dir():
        raise ValueError("Hermes PM native source workspace is missing or redirected")
    try:
        active_members = pm_active_members(home, interpreter(home))
        provider_homes = [profile_home for profile_home, members in active_members.values() if "plur1bus" in members]
        for profile_home in provider_homes:
            identity = resolve_inside(profile_home, "plugins/plur1bus").resolve()
            member_key = "plur1bus-" + hashlib.sha256(str(identity).encode("utf-8")).hexdigest()[:16]
            project_file = resolve_inside(workspace, member_key + "/pyproject.toml")
            if not project_file.is_file():
                raise ValueError("Hermes PM workspace is missing an active PLUR1BUS member")
            project = tomllib.loads(project_file.read_text(encoding="utf-8"))
            name = project.get("project", {}).get("name")
            if not isinstance(name, str) or not name.startswith("plur1bus-profile-"):
                raise ValueError("Hermes PM materialized a PLUR1BUS member with a non-unique project name")
            sources = project.get("tool", {}).get("uv", {}).get("sources", {})
            if sources != expected_sources:
                raise ValueError("Hermes PM materialized a profile member with noncanonical native wheel paths")
    except (OSError, UnicodeError, tomllib.TOMLDecodeError, TypeError) as error:
        raise ValueError("Hermes PM materialized native project metadata is invalid") from error
    if not provider_homes:
        raise ValueError("Hermes PM workspace has no active PLUR1BUS profile members")


def check_unselected_pm_profiles(home, selected_names, python, bundle, manifest, expected_plugin_version,
                                 native_sources=None):
    """Refuse mixed or duplicate active members in Hermes PM's all-profile workspace."""
    for name, (target, members) in pm_active_members(home, python).items():
        if name in selected_names:
            continue
        for plugin_name in sorted(members):
            manifest_name = f"plugins/{plugin_name}/plugin.yaml"
            plugin_manifest = resolve_inside(target, manifest_name)
            if not plugin_manifest.is_file() or "payload/" + manifest_name not in manifest["files"]:
                raise ValueError("an unselected active Hermes profile has no verifiable PLUR1BUS version; select all profiles")
            if plugin_name == "plur1bus":
                installed = read_config(python, plugin_manifest)
                if not isinstance(installed, dict) or installed.get("version") != expected_plugin_version:
                    raise ValueError("an unselected active Hermes profile has different PLUR1BUS code; select all profiles")
            prefix = f"payload/plugins/{plugin_name}/"
            for source_name, expected_hash in manifest["files"].items():
                if not source_name.startswith(prefix):
                    continue
                relative = source_name[8:]
                if not relative.endswith(".py") and relative != manifest_name:
                    continue
                current = resolve_inside(target, relative)
                if not current.is_file() or digest(current.read_bytes()) != expected_hash:
                    raise ValueError("an unselected active Hermes profile has different PLUR1BUS code; select all profiles")
            project_file = resolve_inside(target, f"plugins/{plugin_name}/pyproject.toml")
            bundled_project = resolve_inside(bundle, f"payload/plugins/{plugin_name}/pyproject.toml")
            if not project_file.is_file() or not bundled_project.is_file():
                raise ValueError("an unselected active Hermes profile has unverifiable PM project metadata; select all profiles")
            try:
                expected_name = tomllib.loads(pm_member_project_bytes(
                    bundled_project.read_bytes(), plugin_name, target,
                    native_sources if plugin_name == "plur1bus" and native_sources else None
                ).decode("utf-8"))["project"]["name"]
                actual_project = tomllib.loads(project_file.read_text(encoding="utf-8"))
                actual_name = actual_project["project"]["name"]
            except (OSError, UnicodeError, tomllib.TOMLDecodeError, KeyError, TypeError) as error:
                raise ValueError("an unselected active Hermes profile has invalid PM project metadata; select all profiles") from error
            if actual_name != expected_name:
                raise ValueError("an unselected active Hermes profile has a non-unique PM project name; select all profiles")
            if plugin_name == "plur1bus" and native_sources:
                actual_sources = actual_project.get("tool", {}).get("uv", {}).get("sources", {})
                expected_sources = {key: {"path": value, "marker": PM_NATIVE_MARKER}
                                    for key, value in native_sources.items()}
                if actual_sources != expected_sources:
                    raise ValueError("an unselected active Hermes profile has noncanonical PM wheel sources; select all profiles")


def torch_version(python):
    """Read installed Torch metadata without importing its native extension."""
    value = run_python(python, """
import importlib.metadata, json
try:
    value = importlib.metadata.version('torch')
except importlib.metadata.PackageNotFoundError:
    value = None
print(json.dumps(value))
""")
    version = json.loads(value)
    if version is not None and (not isinstance(version, str) or not re.fullmatch(r"[A-Za-z0-9.+!_-]{1,128}", version)):
        raise ValueError("invalid installed Torch metadata")
    return version


def cpu_torch_decision(info, installed, dependencies):
    """Bind CPU Torch only for a fresh Linux/Windows-x64 dependency install."""
    platform_name = info["platform"]
    machine = str(info.get("architecture", "")).upper()
    eligible = (platform_name == "linux" and machine in {"AMD64", "X86_64"}) or (
        platform_name == "win32" and machine in {"AMD64", "X86_64"})
    if installed:
        return {"action": "preserve", "version": installed, "index": None}
    if dependencies and eligible:
        return {"action": "install-cpu", "version": None, "index": CPU_TORCH_INDEX}
    return {"action": "resolver-default", "version": None, "index": None}


def pm_native_target_supported(info):
    """Allow only the explicitly supported standard-ABI PM ARM interpreter."""
    if info.get("platform") != "win32":
        return True
    architecture = info.get("architecture")
    if architecture != "ARM64":
        return str(architecture).upper() not in {"ARM64", "AARCH64"}
    version = info.get("version")
    return (isinstance(version, list) and len(version) == 3
            and all(isinstance(item, int) and not isinstance(item, bool) for item in version)
            and version[:2] == [3, 14]
            and info.get("implementation") == "cpython" and info.get("freeThreaded") is False)


def pm_arm_native_wheels(bundle, manifest):
    """Validate the contained CPython 3.14 PM source-wheel declaration."""
    relative = [
        "payload/plugins/plur1bus/vendor/windows-arm64/lancedb-0.34.0-cp39-abi3-win_arm64.whl",
        "payload/plugins/plur1bus/vendor/windows-arm64/pyarrow-25.0.1-cp314-cp314-win_arm64.whl",
    ]
    mapping = manifest.get("pmNativeDependencies", {})
    if not isinstance(mapping, dict) or set(mapping) - {"win32/ARM64/cp314"}:
        raise ValueError("invalid PM native dependency mapping")
    if not mapping:
        return []
    if mapping.get("win32/ARM64/cp314") != relative or not all(item in manifest["files"] for item in relative):
        raise ValueError("invalid PM Windows ARM native dependency pair")
    project_path = resolve_inside(bundle, "payload/plugins/plur1bus/pyproject.toml")
    try:
        project = tomllib.loads(project_path.read_text(encoding="utf-8"))
        sources = project["tool"]["uv"]["sources"]
        deps = project["project"]["dependencies"]
    except (OSError, KeyError, TypeError, tomllib.TOMLDecodeError) as error:
        raise ValueError("invalid PM native source declaration") from error
    marker = "sys_platform == 'win32' and platform_machine == 'ARM64' and python_version >= '3.14' and python_version < '3.15'"
    expected_sources = {
        "lancedb": {"path": "vendor/windows-arm64/" + Path(relative[0]).name, "marker": marker},
        "pyarrow": {"path": "vendor/windows-arm64/" + Path(relative[1]).name, "marker": marker},
    }
    if set(sources) != set(expected_sources) or any(sources.get(name) != value for name, value in expected_sources.items()):
        raise ValueError("PM native sources must be exact, marker-scoped local plugin wheels")
    if not any(isinstance(dep, str) and dep.startswith("pyarrow==25.0.1;") and marker in dep for dep in deps):
        raise ValueError("PM native PyArrow dependency marker is missing")
    # Confirm the source paths resolve beneath the copied plugin, not elsewhere.
    plugin_root = resolve_inside(bundle, "payload/plugins/plur1bus")
    for source in expected_sources.values():
        source_path = resolve_inside(plugin_root, source["path"])
        if source_path.is_symlink() or not source_path.is_file():
            raise ValueError("PM native wheel source is not a contained regular file")
    return relative


def verify_cpu_torch(python, expected_version, require_cpu=True):
    """Probe Torch's native loader, requiring CPU-only identity when requested."""
    state = json.loads(run_python(python, """
import json
try:
    import torch
    state = {'ok': True, 'version': torch.__version__,
             'cuda': getattr(torch.version, 'cuda', None),
             'hip': getattr(torch.version, 'hip', None)}
except Exception as error:
    # Keep installer diagnostics useful without exposing DLL paths, environment,
    # or arbitrary exception text from the target installation.
    state = {'ok': False, 'errorType': type(error).__name__}
    winerror = getattr(error, 'winerror', None)
    if isinstance(winerror, int) and not isinstance(winerror, bool):
        state['winerror'] = winerror
print(json.dumps(state))
""", timeout=60))
    if not isinstance(state, dict) or not isinstance(state.get("ok"), bool):
        raise ValueError("Torch native runtime probe returned invalid data")
    if not state["ok"]:
        error_type = state.get("errorType")
        if not isinstance(error_type, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", error_type):
            raise ValueError("Torch native runtime probe returned invalid failure data")
        detail = error_type
        winerror = state.get("winerror")
        if winerror is not None:
            if not isinstance(winerror, int) or isinstance(winerror, bool) or not 0 <= winerror <= 0xFFFFFFFF:
                raise ValueError("Torch native runtime probe returned invalid failure data")
            detail += ", WinError " + str(winerror)
        raise ValueError("Torch native runtime could not load (" + detail + "); inspect target native runtime prerequisites; no installer fallback was applied")
    if state.get("version") != expected_version:
        raise ValueError("installed Torch version differs from the confirmed runtime")
    if require_cpu and (state.get("cuda") is not None or state.get("hip") is not None):
        raise ValueError("installed Torch is not the confirmed CPU runtime")
    return state


def verify_bundle(bundle):
    manifest = json.loads(resolve_inside(bundle, MANIFEST).read_text(encoding="utf-8"))
    if not isinstance(manifest, dict) or manifest.get("schema") != 1 or not isinstance(manifest.get("files"), dict):
        raise ValueError("unsupported distribution manifest")
    if not re.fullmatch(r"\d+\.\d+\.\d+-hermes(?:\.\d+)?", str(manifest.get("version", ""))) or not re.fullmatch(r"\d+\.\d+\.\d+(?:\.post\d+)?", str(manifest.get("pythonVersion", ""))):
        raise ValueError("invalid distribution version identity")
    for name, expected in manifest["files"].items():
        path = resolve_inside(bundle, name)
        if not path.is_file() or digest(path.read_bytes()) != expected:
            raise ValueError("distribution checksum mismatch: " + name)
    return manifest


def targets(home, profiles, desktop_only=False):
    selected = sorted(set(profiles or ["default"]))
    if "all" in selected:
        if selected != ["all"]:
            raise ValueError("all cannot be combined with profile names")
        selected = ["default"]
        directory = resolve_inside(home, "profiles")
        if directory.exists():
            selected += sorted(p.name for p in directory.iterdir() if p.is_dir() and (desktop_only or (p / "config.yaml").is_file()))
    result = {}
    for name in sorted(selected):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):
            raise ValueError("invalid profile")
        target = home if name == "default" else resolve_inside(home, "profiles/" + name)
        if not target.is_dir() or (not desktop_only and not resolve_inside(target, "config.yaml").is_file()):
            raise ValueError("profile does not exist: " + name)
        result[name] = target
    return result


def configured_pm_python():
    """Prove the canonical Python in an explicitly selected PM byte store."""
    configured = os.environ.get("HERMES_RUNTIME_DIR")
    if not configured:
        return None
    try:
        if not Path(configured).is_absolute():
            raise ValueError("relative runtime store")
        store = root_path(configured)
        facts = json.loads(resolve_inside(store, "facts.json").read_text(encoding="utf-8-sig"))
        if facts.get("schema") != 1:
            raise ValueError("runtime facts schema")
        entry = resolve_inside(store, facts["packages"]["python"]["entry"])
        # PM's PythonPackage.binary_rel is python.exe / bin/python3. Its final
        # versioned POSIX symlink is allowed only inside this recorded entry.
        directory = entry if os.name == "nt" else resolve_inside(entry, "bin")
        binary = directory / ("python.exe" if os.name == "nt" else "python3")
        resolved = binary.resolve()
        if not binary.is_file() or not resolved.is_relative_to(entry.resolve()):
            raise ValueError("runtime Python escaped its entry")
        return resolved
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise ValueError("Hermes PM configured runtime store Python identity is invalid; repair it with Hermes PM") from None


def interpreter(home, override=None):
    if override:
        return Path(override).expanduser().absolute()
    selected = pm_selected_environment(home)
    if selected is not None:
        candidate = selected / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        executable_dir = candidate.parent
        if redirected(executable_dir) or not executable_dir.is_dir() or not candidate.is_file():
            raise ValueError("Hermes PM selected Python is missing; repair it with Hermes PM")
        # Standard venvs may symlink bin/python to Hermes' managed base runtime.
        # Keep invoking the lexical venv path so CPython discovers this venv's
        # pyvenv.cfg; resolve only for validating the final executable target.
        resolved_candidate = candidate.resolve()
        managed_tools = home / "tools"
        trusted_roots = [selected.resolve()]
        if managed_tools.is_dir() and not redirected(managed_tools):
            trusted_roots.append(managed_tools.resolve())
        trusted = any(resolved_candidate == root or root in resolved_candidate.parents for root in trusted_roots)
        if not trusted:
            trusted = resolved_candidate == configured_pm_python()
        if not resolved_candidate.is_file() or not trusted:
            raise ValueError("Hermes PM selected Python target is outside its trusted runtime roots")
        if os.name != "nt" and not os.access(resolved_candidate, os.X_OK):
            raise ValueError("Hermes PM selected Python is not executable; repair it with Hermes PM")
        return candidate
    for relative in ("hermes-agent/venv/Scripts/python.exe", "hermes-agent/venv/bin/python",
                     "hermes-agent/.venv/Scripts/python.exe", "hermes-agent/.venv/bin/python"):
        candidate = home / relative
        if candidate.is_file():
            return candidate
    raise ValueError("Hermes Python not found; pass --python pointing to the Hermes virtual environment")


def pm_install_state_root(home):
    """Resolve the install state directory using Hermes PM's checkout identity."""
    project = resolve_inside(home, "hermes-agent").resolve()
    key = hashlib.sha256(str(project).encode("utf-8")).hexdigest()[:16]
    return resolve_inside(home, f"installs/{key}")


def pm_selected_environment(home):
    """Read Hermes PM's committed generation without booting its mutating launcher."""
    project = home / "hermes-agent"
    if project.is_dir() and not redirected(project):
        # Match pm.environments.install_key/runtime_facts_path. The in-tree venv
        # predates PM and can have the wrong ABI after a managed Python upgrade.
        # Do not run Hermes' launch bootstrap: it may synchronize dependencies.
        state_root = pm_install_state_root(home)
        facts_path = resolve_inside(state_root, "facts.json")
        if facts_path.exists():
            try:
                facts = json.loads(facts_path.read_text(encoding="utf-8-sig"))
                environment = facts["packages"]["venv"]["environment"]
            except (OSError, ValueError, KeyError, TypeError) as error:
                raise ValueError("Hermes PM dependency selection is invalid; repair it with Hermes PM") from error
            if not isinstance(environment, str) or not Path(environment).is_absolute():
                raise ValueError("Hermes PM dependency selection is invalid; repair it with Hermes PM")
            selected = Path(environment)
            generations = state_root / "environments"
            try:
                relative = selected.relative_to(generations.absolute())
            except ValueError as error:
                raise ValueError("Hermes PM dependency selection is outside its managed environment store") from error
            selected = resolve_inside(generations, relative.as_posix())
            if not selected.resolve().is_relative_to(generations.resolve()):
                raise ValueError("Hermes PM dependency selection is outside its managed environment store")
            selected = selected.resolve()
            if not (selected / "pyvenv.cfg").is_file():
                raise ValueError("Hermes PM selected environment is missing; repair it with Hermes PM")
            return selected
    return None


def managed(relative):
    """Provider settings and their backups are user files, even under a plugin root."""
    if not isinstance(relative, str) or any(part in {"", ".", ".."} for part in relative.split("/")):
        return False
    if re.fullmatch(r"plugins/plur1bus(?:-controls)?/config(?:[.]before-[^/]+)?[.]json", relative, re.I):
        return False
    return relative.startswith(("plugins/plur1bus/", "plugins/plur1bus-controls/", "desktop-plugins/plur1bus/"))


def is_pm_native_cache_relative(relative):
    """Recognize only exact version/hash paths for approved PM native wheels."""
    return isinstance(relative, str) and re.fullmatch(
        r"\.plur1bus-managed/native-wheels/\d+\.\d+\.\d+-hermes(?:\.\d+)?/[a-f0-9]{64}/(?:"
        + "|".join(re.escape(name) for name in sorted(PM_NATIVE_FILENAMES)) + r")", relative) is not None


def activation_status(config):
    """Report provider/plugin consistency without exposing profile secrets."""
    memory, plugins = config.get("memory", {}), config.get("plugins", {})
    if not isinstance(memory, dict) or not isinstance(plugins, dict):
        raise ValueError("invalid memory/plugins configuration")
    enabled, disabled = plugins.get("enabled", []), plugins.get("disabled", [])
    if not isinstance(enabled, list) or not isinstance(disabled, list) or not all(isinstance(v, str) for v in enabled + disabled):
        raise ValueError("invalid plugin allow/deny lists")
    provider = memory.get("provider") == "plur1bus"
    memory_enabled = memory.get("memory_enabled", True) is True
    missing = sorted({"plur1bus", "plur1bus-controls"} - (set(enabled) - set(disabled)))
    return {"providerSelected": provider, "memoryEnabled": memory_enabled, "missingPlugins": missing,
            "active": provider and memory_enabled and not missing,
            "inconsistent": provider and (not memory_enabled or bool(missing))}


def inspect_profiles(home, python=None):
    """Read existing profiles for setup; never create profiles or modify config."""
    home = root_path(home)
    if home.parent.name == "profiles":
        raise ValueError("select the root Hermes home, not a named profile")
    python = interpreter(home, python)
    rows = []
    for name, target in targets(home, ["all"]).items():
        config = read_config(python, resolve_inside(target, "config.yaml"))
        if not isinstance(config, dict):
            raise ValueError("invalid Hermes config mapping")
        rows.append({"name": name, **activation_status(config)})
    return {"home": str(home), "python": str(python), "profiles": rows}


def shared_desktop_receipt(home, manifest):
    """Track app-wide UI separately from backend versions, including legacy installs."""
    receipt = resolve_inside(home, SHARED_DESKTOP_RECEIPT)
    incoming_version = tuple(map(int, re.findall(r"\d+", manifest["version"])))
    if receipt.exists():
        previous = json.loads(receipt.read_text(encoding="utf-8"))
        if (not isinstance(previous, dict) or previous.get("schema") != 1
            or not re.fullmatch(r"\d+\.\d+\.\d+-hermes(?:\.\d+)?", str(previous.get("version", "")))
            or not re.fullmatch(r"[a-f0-9]{64}", str(previous.get("entrySha256", "")))):
            raise ValueError("invalid shared desktop version receipt")
        if tuple(map(int, re.findall(r"\d+", previous["version"]))) > incoming_version:
            raise ValueError("shared desktop downgrade refused")
    else:
        # Before this receipt existed a newer named profile could supply the
        # app-wide frontend while the default backend receipt stayed older.
        roots = [home]
        profiles = resolve_inside(home, "profiles")
        if profiles.exists():
            for profile in profiles.iterdir():
                if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", profile.name) and (profile.is_dir() or redirected(profile)):
                    roots.append(resolve_inside(home, "profiles/" + profile.name))
        for root in roots:
            for name in (RECEIPT, DESKTOP_RECEIPT):
                legacy = resolve_inside(root, name)
                if not legacy.exists():
                    continue
                previous = json.loads(legacy.read_text(encoding="utf-8"))
                if not isinstance(previous, dict) or not isinstance(previous.get("files"), dict):
                    raise ValueError("invalid legacy desktop installation receipt")
                if not {"plugins/plur1bus/desktop/plugin.js", "desktop-plugins/plur1bus/plugin.js"}.intersection(previous["files"]):
                    continue
                version = previous.get("version", "0")
                if not isinstance(version, str):
                    raise ValueError("invalid legacy desktop installation version")
                if tuple(map(int, re.findall(r"\d+", version))) > incoming_version:
                    raise ValueError("shared desktop downgrade refused")
    return json.dumps({"schema": 1, "version": manifest["version"],
                      "entrySha256": manifest["files"]["payload/desktop-plugins/plur1bus/plugin.js"]}, indent=2).encode()


def shared_desktop_updates(bundle, home, selected, manifest, desktop_only=False):
    """Refresh existing app-wide UI without installing an unselected backend."""
    unified = "plugins/plur1bus/desktop/plugin.js"
    materialized = "desktop-plugins/plur1bus/plugin.js"
    # Also record a fresh named-profile install: Hermes can move/materialize
    # that UI into the app root later, outside this installation transaction.
    incoming = {SHARED_DESKTOP_RECEIPT: shared_desktop_receipt(home, manifest)}
    def source_bytes():
        key = "payload/" + materialized
        if key not in manifest["files"]:
            raise ValueError("verified desktop entry is required for shared UI updates")
        return resolve_inside(bundle, key).read_bytes()
    if "default" not in selected:
        directory = home / "desktop-plugins/plur1bus"
        if directory.exists() or redirected(directory):
            directory = resolve_inside(home, "desktop-plugins/plur1bus")
            if not directory.is_dir():
                raise ValueError("shared desktop destination is not a directory")
            incoming[materialized] = source_bytes()
    if "default" not in selected or desktop_only:
        path = home / unified
        if path.exists() or redirected(path):
            path = resolve_inside(home, unified)
            if not path.is_file():
                raise ValueError("shared desktop source is not a regular file")
            incoming[unified] = source_bytes()
    # Our distribution owns standalone desktop entries. Archive host-generated
    # materialization markers so reconciliation cannot recursively replace the
    # refreshed directory and discard local sibling files on the next launch.
    marker_homes = dict(selected)
    if materialized in incoming:
        marker_homes["default"] = home
    for name, target in marker_homes.items():
        relative = "desktop-plugins/plur1bus/.hermes-package.json"
        marker = target / relative
        if marker.exists() or redirected(marker):
            marker = resolve_inside(target, relative)
            if not marker.is_file():
                raise ValueError("desktop materialization marker is not a regular file")
            prefix = "" if name == "default" else "profiles/" + name + "/"
            incoming[prefix + relative] = None
    for relative in incoming:
        path = resolve_inside(home, relative)
        if path.exists() and not path.is_file():
            raise ValueError("shared desktop destination is not a regular file")
    hashes = {relative: digest(data) if data is not None else None for relative, data in incoming.items()
              if not relative.startswith("profiles/") and relative != SHARED_DESKTOP_RECEIPT}
    if "default" in selected:
        hashes[materialized] = digest(source_bytes())
        if not desktop_only and "payload/" + unified in manifest["files"]:
            hashes[unified] = manifest["files"]["payload/" + unified]
    if not hashes:
        return incoming
    for receipt_name in (RECEIPT, DESKTOP_RECEIPT):
        if "default" in selected and receipt_name == (DESKTOP_RECEIPT if desktop_only else RECEIPT):
            continue
        receipt = resolve_inside(home, receipt_name)
        if not receipt.exists():
            continue
        previous = json.loads(receipt.read_text(encoding="utf-8"))
        if not isinstance(previous, dict) or not isinstance(previous.get("files"), dict):
            raise ValueError("invalid shared desktop installation receipt")
        if not all(managed(relative) for relative in previous["files"]):
            raise ValueError("invalid shared desktop installation receipt")
        if tuple(map(int, re.findall(r"\d+", previous.get("version", "0")))) > tuple(map(int, re.findall(r"\d+", manifest["version"]))):
            raise ValueError("shared desktop downgrade refused")
        updated = {relative: value for relative, value in hashes.items() if relative in previous["files"]}
        if updated:
            for relative, value in updated.items():
                if value is None:
                    previous["files"].pop(relative, None)
                else:
                    previous["files"][relative] = value
            incoming[receipt_name] = json.dumps(previous, indent=2).encode()
    return incoming


def plan_install(bundle, home, profiles=None, python=None, activate=False, dependencies=True, desktop_only=False):
    bundle, home = root_path(bundle), root_path(home)
    manifest = verify_bundle(bundle)
    if not home.is_dir() or (not desktop_only and not (home / "config.yaml").is_file()):
        raise ValueError("select an existing Hermes root home")
    if home.parent.name == "profiles":
        raise ValueError("pass the root Hermes home and select --profile separately")
    if desktop_only and activate:
        raise ValueError("desktop-only cannot activate a backend provider")
    info = None
    pm_managed = False
    if not desktop_only:
        selected_pm_environment = pm_selected_environment(home)
        pm_managed = selected_pm_environment is not None
        if pm_managed:
            selected_python = interpreter(home)
            if python is not None and Path(python).expanduser().absolute() != selected_python:
                raise ValueError("explicit --python cannot override Hermes PM's selected generation")
            python = selected_python
        else:
            python = interpreter(home, python)
        info = json.loads(run_python(python, "import json,sys,platform,sysconfig; print(json.dumps({'version':list(sys.version_info[:3]),'venv':sys.prefix!=sys.base_prefix,'prefix':sys.prefix,'platform':sys.platform,'architecture':platform.machine(),'implementation':sys.implementation.name,'freeThreaded':bool(sysconfig.get_config_var('Py_GIL_DISABLED'))}))"))
        if info["version"] < [3, 11, 0] or not info["venv"] or info["platform"] != sys.platform:
            raise ValueError("same-platform Python >=3.11 in a Hermes virtual environment required; global or Windows/WSL-crossed pip refused")
        if pm_managed and not pm_native_target_supported(info):
            raise ValueError("bundled Hermes PM Windows ARM storage requires standard-ABI CPython 3.14; no files or dependencies were changed")
        if pm_managed and activate and not dependencies:
            raise ValueError("Hermes PM admission resolves the complete plugin dependency graph; --no-deps cannot activate a PM-managed profile")
    selected = targets(home, profiles, desktop_only)
    destinations, configs, receipts = {}, {}, {}
    profile_status, warnings = {}, []
    payload = {key[8:]: key for key in manifest["files"] if key.startswith("payload/")}
    if desktop_only:
        payload = {key: value for key, value in payload.items() if key.startswith("desktop-plugins/plur1bus/")}
    if not payload or not all(managed(name) for name in payload):
        raise ValueError("invalid plugin payload")
    shared_updates = shared_desktop_updates(bundle, home, selected, manifest, desktop_only)
    shared_desktop = {
        relative: {"before": digest(resolve_inside(home, relative).read_bytes()) if resolve_inside(home, relative).exists() else None,
                   "after": digest(data) if data is not None else None}
        for relative, data in shared_updates.items()
    }
    wheels = sorted(key for key in manifest["files"] if key.startswith("wheels/") and key.endswith(".whl"))
    if len(wheels) != 2:
        raise ValueError("both Python wheels are required")
    native = manifest.get("nativeDependencies", {})
    if not isinstance(native, dict) or set(native) - {"darwin/x86_64", "win32/ARM64"}:
        raise ValueError("unsupported bundled native dependency mapping")
    for key, wheel in native.items():
        if key == "win32/ARM64":
            expected = ["vendor/windows-arm64/lancedb-0.34.0-cp39-abi3-win_arm64.whl",
                        "vendor/windows-arm64/pyarrow-25.0.1-cp313-cp313-win_arm64.whl"]
            if wheel != expected or not all(path in manifest["files"] for path in expected):
                raise ValueError("invalid bundled ARM native dependency pair")
        elif (not isinstance(wheel, str) or wheel not in manifest["files"]
            or not re.fullmatch(r"vendor/macos-x86_64/lancedb-0\.34\.0-cp3\d+-abi3-macosx_\d+_\d+_x86_64\.whl", wheel)):
            raise ValueError("invalid bundled native dependency")
    pm_native = pm_arm_native_wheels(bundle, manifest)
    pm_native_cache = pm_native_cache_entries(home, bundle, manifest, pm_native) if pm_managed else []
    native_wheels = []
    pm_native_wheels = []
    if not desktop_only and dependencies:
        architecture = str(info.get("architecture", ""))
        if info["platform"] == "win32" and architecture.upper() in {"ARM64", "AARCH64"}:
            architecture = "ARM64"
        target = info["platform"] + "/" + architecture
        is_pm_arm = (pm_managed and target == "win32/ARM64")
        if is_pm_arm:
            if info["version"][:2] != [3, 14] or not pm_native:
                raise ValueError("this Hermes PM Windows ARM target has no approved CPython 3.14 source-wheel pair")
            pm_native_wheels = list(pm_native)
        elif target in native:
            if target == "win32/ARM64":
                if (info["version"][:2] != [3, 13] or info.get("implementation") != "cpython"
                    or info.get("freeThreaded") is not False):
                    raise ValueError("bundled Windows ARM storage requires native CPython / Python 3.13 with the standard GIL ABI")
                native_wheels = list(native[target])
            else:
                native_wheels = [native[target]]
    if pm_managed and native_wheels:
        raise ValueError("this bundled native wheel has no Hermes PM dependency declaration; no environment was changed")
    for name, target in selected.items():
        config_path = resolve_inside(target, "config.yaml")
        configs[name] = digest(config_path.read_bytes()) if config_path.exists() else None
        if not desktop_only:
            config = read_config(python, config_path)
            if not isinstance(config, dict):
                raise ValueError("invalid Hermes config mapping")
            profile_status[name] = activation_status(config)
            if not activate and profile_status[name]["inconsistent"]:
                warnings.append(f"{name}: PLUR1BUS is selected but memory or required plugins are disabled/missing; memory, dashboard or controls may be unavailable. Re-run with --activate to repair.")
            elif not activate and not profile_status[name]["active"]:
                warnings.append(f"{name}: files will be installed WITHOUT activating PLUR1BUS. Use --activate to enable it.")
        receipt = resolve_inside(target, DESKTOP_RECEIPT if desktop_only else RECEIPT)
        receipts[name] = digest(receipt.read_bytes()) if receipt.exists() else None
        previous = json.loads(receipt.read_text(encoding="utf-8")) if receipt.exists() else {}
        if tuple(map(int, re.findall(r"\d+", previous.get("version", "0")))) > tuple(map(int, re.findall(r"\d+", manifest["version"]))):
            raise ValueError("downgrade refused; restore a compatible backup instead")
        old_files = previous.get("files", {})
        if not isinstance(old_files, dict) or not all(managed(relative) and (not desktop_only or relative.startswith("desktop-plugins/plur1bus/")) for relative in old_files):
            raise ValueError("invalid previous installation receipt")
        for relative in set(payload) | set(old_files):
            dest = resolve_inside(target, relative)
            if dest.exists() and not dest.is_file():
                raise ValueError("file destination is not a regular file")
            previous_digest = digest(dest.read_bytes()) if dest.exists() else None
            if relative not in payload and previous_digest is not None and previous_digest != old_files[relative]:
                raise ValueError("obsolete installer file was modified; preserve local changes before upgrading")
            destinations[name + "/" + relative] = previous_digest
    if pm_managed:
        bundled_manifest = resolve_inside(bundle, "payload/plugins/plur1bus/plugin.yaml")
        if not bundled_manifest.is_file():
            raise ValueError("Hermes PM installation requires the plugin manifest in the verified payload")
        bundled_plugin = read_config(python, bundled_manifest)
        plugin_version = bundled_plugin.get("version") if isinstance(bundled_plugin, dict) else None
        if not isinstance(plugin_version, str):
            raise ValueError("Hermes PM plugin version is missing from the verified payload")
        check_unselected_pm_profiles(home, set(selected), python, bundle, manifest, plugin_version,
                                     pm_native_source_paths(home, pm_native_cache))
        if not activate and selected.keys() & pm_active_members(home, python).keys():
            verify_pm_files_only_sources(home, python, selected_pm_environment, manifest)
    torch = None if desktop_only else (
        {"action": "pm-managed", "version": torch_version(python), "index": None}
        if pm_managed else cpu_torch_decision(info, torch_version(python), dependencies)
    )
    result = {"schema": 1, "version": manifest["version"], "bundle": str(bundle), "home": str(home),
              "manifest": digest((bundle / MANIFEST).read_bytes()), "python": str(python) if not desktop_only else None, "pythonInfo": info,
              "desktopOnly": desktop_only, "pmManaged": pm_managed,
              "profiles": list(selected), "activate": activate, "dependencies": dependencies,
              "profileStatus": profile_status, "warnings": warnings,
              "sharedDesktop": shared_desktop,
              "configs": configs, "receipts": receipts, "destinations": destinations, "wheels": wheels,
              "nativeWheels": native_wheels, "pmNativeWheels": pm_native_wheels,
              "pmNativeCache": pm_native_cache, "torch": torch,
              "effects": ("Stage plugin files and use Hermes PM to atomically admit the dependency selection when activated; no direct pip writes to a PM-owned generation."
                         if pm_managed else "Install Python wheels into the selected legacy Hermes venv, back up and update selected plugin/UI files; optional explicit activation. No models, memory migration, host patch, restart or unselected profile configuration/backend writes. File rollback does not roll back pip dependencies.")}
    if not desktop_only:
        environment = environment_state(python)
        if not pm_managed and not environment["pipAvailable"] and not environment["ensurepipAvailable"]:
            raise ValueError("Hermes venv has neither pip nor ensurepip; provision pip with its environment manager first")
        result["environmentFingerprint"] = environment["fingerprint"]
        result["bootstrapPip"] = not pm_managed and not environment["pipAvailable"]
        if result["bootstrapPip"]:
            result["effects"] += " Confirmed apply first bootstraps pip in this venv using Python's bundled ensurepip."
        if torch["action"] == "pm-managed":
            if sys.platform == "darwin" and activate and approved_macos_pm_sources(home / "hermes-agent") is not None:
                result["macOSPMVolumeSync"] = True
                result["warnings"].append("macOS: This install uses volume-only synchronization for the verified Hermes 0.23.0 PM files.")
            if not activate and dependencies:
                result["warnings"].append("Python dependencies remain deferred until Hermes PM admits the plugins.")
            result["effects"] += " Hermes PM owns the dependency graph and publishes a replacement generation; restart Hermes after admission."
        elif torch["action"] == "install-cpu":
            result["effects"] += " Confirmed apply installs Torch from PyTorch's official CPU index before resolving PLUR1BUS dependencies; the resolver is constrained to that CPU version."
        elif torch["action"] == "preserve":
            result["effects"] += " Existing Torch is preserved and constrained against replacement during dependency resolution."
    else:
        result["effects"] = "Install desktop frontend only. No Python, backend, model, provider configuration or host patch changes."
    if shared_desktop:
        result["effects"] += " The shared Desktop UI version is tracked separately from profile backend versions, including backup and rollback."
        result["effects"] += " Also refresh existing app-wide Desktop entries and existing default unified UI; their receipt hashes, backups and rollback are included under sharedDesktop."
        result["effects"] += " Existing Hermes materialization markers are archived so these standalone installer-owned Desktop entries retain local sibling files on restart."
    # A frozen one-file executable extracts into a different directory per run.
    # Bind to verified content, not that ephemeral extraction path.
    result["confirmation"] = digest(json.dumps({k: v for k, v in result.items() if k != "bundle"}, sort_keys=True).encode())
    return result


def _runtime_api():
    return SimpleNamespace(**globals())


def restore_runtimes(bundle, home, receipt_id, progress=None):
    return runtime_recovery.restore(bundle, home, receipt_id, progress, _runtime_api())


def _file_digest(home, relative):
    path = resolve_inside(home, relative)
    if not path.exists():
        return None
    if not path.is_file():
        raise ValueError("installation file changed to a non-file")
    return digest(path.read_bytes())


def _expected_files(plan):
    """Use only destinations, profile config and receipts from the approved plan."""
    paths = {relative: item["before"] for relative, item in plan.get("sharedDesktop", {}).items()}
    for name in plan["profiles"]:
        prefix = "" if name == "default" else "profiles/" + name + "/"
        paths[prefix + "config.yaml"] = plan["configs"][name]
        paths[prefix + (DESKTOP_RECEIPT if plan["desktopOnly"] else RECEIPT)] = plan["receipts"][name]
    for key, sha in plan["destinations"].items():
        profile, relative = key.split("/", 1)
        paths[("" if profile == "default" else "profiles/" + profile + "/") + relative] = sha
    return paths


def _require_originals(home, expected):
    if any(_file_digest(home, relative) != sha for relative, sha in expected.items()):
        raise ValueError("installation files changed after review")


def _require_wheels(bundle, manifest, plan):
    for relative in plan["nativeWheels"] + plan["wheels"]:
        if _file_digest(bundle, relative) != manifest["files"][relative]:
            raise ValueError("distribution wheel checksum changed after review")


def _backup_contents(transaction, relative, item):
    """Verify the exact bytes returned for restoration, including after a long admission."""
    path = resolve_inside(transaction, "before/" + relative)
    if not path.is_file() or path.lstat().st_nlink != 1:
        raise ValueError("installation backup is missing or linked")
    data = path.read_bytes()
    if digest(data) != item["before"]:
        raise ValueError("installation backup checksum mismatch")
    return data


def _verify_backups(transaction, journal):
    for relative, item in journal["files"].items():
        if item["before"] is not None:
            _backup_contents(transaction, relative, item)


def _restore_file(home, transaction, relative, item, expected):
    """Restore one verified preimage or retain a new file in the recovery directory."""
    if is_pm_native_cache_relative(relative):
        # An admitted generation can continue to reference these shared bytes.
        return
    actual = _file_digest(home, relative)
    if actual == item["before"]:
        return
    if actual != expected:
        raise ValueError("file changed during rollback; manual merge required")
    destination = resolve_inside(home, relative)
    if item["before"] is not None:
        original = _backup_contents(transaction, relative, item)
        if _file_digest(home, relative) != expected:
            raise ValueError("file changed while reading installation backup")
        atomic_write(destination, original)
        if "beforeMode" in item and os.name != "nt":
            os.chmod(destination, item["beforeMode"])
        if "beforeMtimeNs" in item:
            os.utime(destination, ns=(item["beforeMtimeNs"], item["beforeMtimeNs"]))
    else:
        removed = resolve_inside(transaction, "removed/" + relative)
        if removed.exists():
            raise ValueError("rollback destination already holds a recovered file")
        removed.parent.mkdir(parents=True, exist_ok=True)
        os.replace(destination, removed)
        if digest(removed.read_bytes()) != expected:
            raise ValueError("removed installation file verification failed")
    if _file_digest(home, relative) != item["before"]:
        raise ValueError("restored file verification failed")


def _recover_published(home, transaction, journal, published):
    """Undo only this attempt's writes while the installer still owns the lock."""
    failures = []
    for relative in reversed(published):
        item = journal["files"][relative]
        try:
            _restore_file(home, transaction, relative, item, item["after"])
        except Exception as error:
            # Continue restoring independent files without disclosing private diagnostics.
            failures.append({"file": relative, "errorType": type(error).__name__})
    return {"status": "review-required" if failures else "restored", "failures": failures}


def apply_install(plan, confirmation, stopped=False, progress=None, *, stop_runtimes=False):
    """Apply a confirmed plan and emit profile-level progress when requested."""
    if stopped and stop_runtimes:
        raise ValueError("choose --stop-runtimes or --runtimes-stopped, not both")
    if not stopped and not stop_runtimes:
        raise ValueError("pass --stop-runtimes to authorize normal graceful shutdown, or --runtimes-stopped")
    python_arg = None if plan.get("pmManaged") else plan["python"]
    fresh = plan_install(plan["bundle"], plan["home"], plan["profiles"], python_arg, plan["activate"], plan["dependencies"], plan["desktopOnly"])
    if fresh != plan or confirmation != plan["confirmation"]:
        raise ValueError("stale plan or invalid confirmation; no writes performed")
    if stop_runtimes and plan["desktopOnly"]:
        raise ValueError("Desktop-only setup cannot coordinate a WSL/remote backend. Close the local Hermes Desktop, then retry with --runtimes-stopped instead of --stop-runtimes; no local Hermes Python is required.")
    home, bundle = root_path(plan["home"]), root_path(plan["bundle"])
    lock = resolve_inside(home, ".plur1bus-install-lock")
    try:
        lock.mkdir()
    except FileExistsError as error:
        raise FileExistsError(error.errno, "another installation is running or was interrupted; inspect the installation journal before retrying", str(lock)) from error
    transaction = None
    lifecycle = None
    writes_started = False
    installed = False
    published = []
    pm_attempted = False
    expected_files = _expected_files(plan)
    journal = {"schema": 1, "status": "preparing", "home": str(home), "files": {}, "version": plan["version"],
               "installConfirmation": confirmation, "pipChanged": False, "pmSelections": [],
               "torch": None if plan["torch"] is None else dict(plan["torch"])}
    if plan.get("macOSPMVolumeSync"):
        journal["macOSPMVolumeSync"] = True
    try:
        # Recheck under the lock, including every target and configuration digest.
        if plan_install(bundle, home, plan["profiles"], python_arg, plan["activate"], plan["dependencies"], plan["desktopOnly"]) != plan:
            raise ValueError("installation changed while acquiring lock")
        if plan["pmManaged"]:
            if resolve_inside(pm_install_state_root(home), "publication.json").exists():
                raise ValueError("Hermes PM has an unfinished publication; let it finish or recover it with Hermes PM before retrying")
            if not stop_runtimes:
                require_stopped_pm_gateways(home, plan["python"])
            if sys.platform == "darwin":
                probe_macos_pm_sync(home, plan["python"], pm_selected_environment(home), plan.get("macOSPMVolumeSync", False))
        if progress is not None:
            progress({"phase": "preparing"})
        backups = resolve_inside(home, "plur1bus-install-backups")
        backups.mkdir(exist_ok=True)
        transaction = Path(tempfile.mkdtemp(prefix=time.strftime("%Y%m%d-%H%M%S-"), dir=backups))
        def record():
            atomic_write(transaction / "journal.json", json.dumps(journal, indent=2).encode())
        atomic_write(transaction / "plan.json", json.dumps(plan, indent=2).encode())
        record()
        if stop_runtimes:
            journal["runtimeRecoveryBefore"] = runtime_recovery.snapshot(plan, journal, _runtime_api())
            journal["runtimeRecovery"] = {"phase": "prewrite", "snapshot": journal["runtimeRecoveryBefore"]}
            record()
            def persist_runtimes(state):
                journal["runtimes"] = state
                record()
            lifecycle = RuntimeLifecycle(home, lambda: interpreter(home) if plan.get("pmManaged") else plan["python"],
                                         persist_runtimes, progress)
            lifecycle.pause()
        if plan["pmManaged"] and stop_runtimes:
            require_stopped_pm_gateways(home, plan["python"])
        selected = targets(home, plan["profiles"], plan["desktopOnly"])
        manifest = verify_bundle(bundle)
        if _file_digest(bundle, MANIFEST) != plan["manifest"]:
            raise ValueError("distribution manifest changed after review")
        _require_originals(home, expected_files)
        incoming = shared_desktop_updates(bundle, home, selected, manifest, plan["desktopOnly"])
        if ({key: digest(data) if data is not None else None for key, data in incoming.items()}
                != {key: record["after"] for key, record in plan["sharedDesktop"].items()}):
            raise ValueError("shared desktop update changed after review")
        pm_native_cache = plan.get("pmNativeCache", [])
        pm_native_sources = pm_native_source_paths(home, pm_native_cache)
        for entry in pm_native_cache:
            source = resolve_inside(bundle, entry["bundle"])
            data = source.read_bytes()
            if digest(data) != entry["sha256"]:
                raise ValueError("PM native wheel differs from the verified bundle")
            destination = resolve_inside(home, entry["cache"])
            if destination.exists() and digest(destination.read_bytes()) != entry["sha256"]:
                raise ValueError("shared PM native wheel cache collision; no files were changed")
            if destination.is_file():
                # Existing content-addressed entries are immutable and already
                # verified; do not journal-copy or atomically replace large wheels.
                continue
            incoming[entry["cache"]] = data
        pm_requests = {}
        for name, target in selected.items():
            prefix = "" if name == "default" else "profiles/" + name + "/"
            receipt_files = {}
            receipt_name = DESKTOP_RECEIPT if plan["desktopOnly"] else RECEIPT
            receipt = target / receipt_name
            previous = json.loads(receipt.read_text(encoding="utf-8")) if receipt.exists() else {}
            for relative in previous.get("files", {}):
                if "payload/" + relative not in manifest["files"]:
                    incoming[prefix + relative] = None
            for key, sha in manifest["files"].items():
                if key.startswith("payload/"):
                    relative = key[8:]
                    if plan["desktopOnly"] and not relative.startswith("desktop-plugins/plur1bus/"):
                        continue
                    data = resolve_inside(bundle, key).read_bytes()
                    if digest(data) != sha:
                        raise ValueError("distribution payload checksum changed after review")
                    if plan["pmManaged"] and relative.endswith("/pyproject.toml"):
                        plugin_root = relative.rsplit("/pyproject.toml", 1)[0]
                        if plugin_root in {"plugins/plur1bus", "plugins/plur1bus-controls"}:
                            data = pm_member_project_bytes(
                                data, Path(plugin_root).name, target,
                                pm_native_sources if plugin_root == "plugins/plur1bus" and pm_native_sources else None)
                    incoming[prefix + relative] = data
                    receipt_files[relative] = digest(data)
            if plan["activate"]:
                config = read_config(plan["python"], target / "config.yaml")
                if plan["pmManaged"]:
                    memory = config.get("memory", {})
                    if not isinstance(memory, dict):
                        raise ValueError("invalid Hermes memory configuration")
                    enabled, disabled = _desired_plugin_selection(config)
                    before_config = resolve_inside(target, "config.yaml").read_bytes()
                    pm_requests[name] = {"target": target, "enabled": enabled, "disabled": disabled,
                                         "beforeConfig": before_config, "prefix": prefix}
                    plugins = config.get("plugins", {})
                    journal["pmSelections"].append({
                        "profile": name,
                        "beforeEnabled": sorted(set(plugins.get("enabled", []))),
                        "beforeDisabled": sorted(set(plugins.get("disabled", []))),
                        "applied": False,
                    })
                elif not activation_status(config)["active"]:
                    memory = config.setdefault("memory", {})
                    plugins = config.setdefault("plugins", {})
                    if not isinstance(memory, dict) or not isinstance(plugins, dict):
                        raise ValueError("invalid memory/plugins configuration")
                    enabled, disabled = plugins.get("enabled", []), plugins.get("disabled", [])
                    if not isinstance(enabled, list) or not isinstance(disabled, list) or not all(isinstance(v, str) for v in enabled + disabled):
                        raise ValueError("invalid plugin allow/deny lists")
                    memory["provider"] = "plur1bus"
                    memory["memory_enabled"] = True
                    plugins["enabled"] = sorted(set(enabled) | {"plur1bus", "plur1bus-controls"})
                    plugins["disabled"] = [v for v in disabled if v not in {"plur1bus", "plur1bus-controls"}]
                    incoming[prefix + "config.yaml"] = _checked_config(plan["python"], config)
            receipt_data = {"schema": 1, "version": plan["version"], "files": receipt_files}
            if plan["pmManaged"] and pm_native_cache:
                receipt_data["sharedFiles"] = {entry["cache"]: entry["sha256"] for entry in pm_native_cache}
            incoming[prefix + receipt_name] = json.dumps(receipt_data, indent=2).encode()
        for relative, data in incoming.items():
            destination = resolve_inside(home, relative)
            old = destination.read_bytes() if destination.exists() else None
            old_digest = digest(old) if old is not None else None
            if not is_pm_native_cache_relative(relative) and (
                    relative not in expected_files or old_digest != expected_files[relative]):
                raise ValueError("installation destination changed after review")
            if old is not None:
                atomic_write(resolve_inside(transaction, "before/" + relative), old)
            journal["files"][relative] = {"before": old_digest, "after": digest(data) if data is not None else None}
            if old is not None and os.name != "nt":
                journal["files"][relative]["beforeMode"] = stat.S_IMODE(destination.stat().st_mode) & 0o777
            if old is not None and relative.endswith("plugins/plur1bus/desktop/plugin.js"):
                # Restoring a host marker also restores the source timestamp it
                # refers to, so rollback cannot trigger a destructive recopy.
                journal["files"][relative]["beforeMtimeNs"] = destination.stat().st_mtime_ns
        for request in pm_requests.values():
            relative = request["prefix"] + "config.yaml"
            old = request["beforeConfig"]
            if digest(old) != expected_files[relative]:
                raise ValueError("PM config changed after review")
            atomic_write(resolve_inside(transaction, "before/" + relative), old)
            journal["files"][relative] = {"before": digest(old), "after": None}
            if os.name != "nt":
                journal["files"][relative]["beforeMode"] = stat.S_IMODE(resolve_inside(home, relative).stat().st_mode) & 0o777
        record()
        if lifecycle is not None:
            lifecycle.verify_stopped()
        # Legacy installs use pip separately. PM-managed profiles are admitted
        # after the plugin files are staged, through PM's generation publisher.
        if not plan["desktopOnly"] and not plan["pmManaged"]:
            if progress is not None:
                progress({"phase": "installing-dependencies"})
            _require_originals(home, expected_files)
            _verify_backups(transaction, journal)
            _require_wheels(bundle, manifest, plan)
            if plan["bootstrapPip"]:
                writes_started = True
                journal.update(status="bootstrapping-pip", pipChanged=True)
                record()
                with (transaction / "pip-bootstrap.log").open("w", encoding="utf-8") as log:
                    subprocess.run([plan["python"], "-I", "-m", "ensurepip"],
                                   stdout=log, stderr=subprocess.STDOUT, check=True)
            before = subprocess.run([plan["python"], "-I", "-m", "pip", "freeze"], capture_output=True, check=True)
            atomic_write(transaction / "pip-before.txt", before.stdout)
            before_check = subprocess.run([plan["python"], "-I", "-m", "pip", "check"], capture_output=True, text=True)
            atomic_write(transaction / "pip-check-before.txt", before_check.stdout.encode())
            constraint = None
            if plan["torch"]["action"] == "install-cpu":
                writes_started = True
                journal.update(status="installing-cpu-torch", pipChanged=True)
                record()
                with (transaction / "pip-cpu-torch.log").open("w", encoding="utf-8") as log:
                    subprocess.run([plan["python"], "-I", "-m", "pip", "install", "--disable-pip-version-check",
                                    "--no-cache-dir", "--only-binary=:all:", "--index-url", plan["torch"]["index"], "torch"],
                                   stdout=log, stderr=subprocess.STDOUT, check=True)
                installed_torch = torch_version(plan["python"])
                if not installed_torch or not installed_torch.endswith("+cpu"):
                    raise ValueError("official CPU index did not install a CPU Torch build")
                verify_cpu_torch(plan["python"], installed_torch)
                constraint = transaction / "torch-constraint.txt"
                atomic_write(constraint, ("torch==" + installed_torch + "\n").encode("utf-8"))
                journal["torch"]["version"] = installed_torch
                record()
            elif plan["torch"]["action"] == "preserve":
                # Existing installations are never replaced, including GPU
                # builds, but must still load before the resolver is allowed to
                # retain them through a constraint.
                verify_cpu_torch(plan["python"], plan["torch"]["version"], require_cpu=False)
                constraint = transaction / "torch-constraint.txt"
                atomic_write(constraint, ("torch==" + plan["torch"]["version"] + "\n").encode("utf-8"))
            writes_started = True
            journal.update(status="installing-python", pipChanged=True)
            record()
            with (transaction / "pip.log").open("w", encoding="utf-8") as log:
                command = [plan["python"], "-I", "-m", "pip", "install", "--disable-pip-version-check"]
                if constraint is not None:
                    command += ["--constraint", str(constraint)]
                if not plan["dependencies"]:
                    command += ["--no-deps", "--force-reinstall"]
                command += [str(resolve_inside(bundle, wheel)) for wheel in plan["nativeWheels"]]
                command += [str(resolve_inside(bundle, wheel)) + ("[local-onnx]" if plan["dependencies"] and Path(wheel).name.startswith("plur1bus_hermes-") else "") for wheel in plan["wheels"]]
                _require_wheels(bundle, manifest, plan)
                subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, check=True)
                if plan["dependencies"]:
                    _require_wheels(bundle, manifest, plan)
                    # Resolve dependencies normally, but do not let pip's same-
                    # version shortcut retain stale wheel code from an old build.
                    subprocess.run([plan["python"], "-I", "-m", "pip", "install", "--no-deps", "--force-reinstall",
                                    *[str(resolve_inside(bundle, wheel)) for wheel in plan["nativeWheels"] + plan["wheels"]]],
                                   stdout=log, stderr=subprocess.STDOUT, check=True)
            after_check = subprocess.run([plan["python"], "-I", "-m", "pip", "check"], capture_output=True, text=True)
            atomic_write(transaction / "pip-check-after.txt", after_check.stdout.encode())
            if after_check.returncode and (not after_check.stdout.strip() or set(after_check.stdout.splitlines()) - set(before_check.stdout.splitlines())):
                raise ValueError("new dependency conflicts; plugin files not activated, inspect pip-check-after.txt")
            if plan["torch"]["action"] == "install-cpu" and torch_version(plan["python"]) != journal["torch"]["version"]:
                raise ValueError("dependency resolver changed the planned CPU Torch version")
            if plan["torch"]["action"] == "install-cpu":
                verify_cpu_torch(plan["python"], journal["torch"]["version"])
            if plan["torch"]["action"] == "preserve" and torch_version(plan["python"]) != plan["torch"]["version"]:
                raise ValueError("dependency resolver replaced an existing Torch installation")
            if plan["torch"]["action"] == "preserve":
                verify_cpu_torch(plan["python"], plan["torch"]["version"], require_cpu=False)
            expected = manifest["pythonVersion"]
            managed_plugin_root = resolve_inside(home, "plugins/plur1bus").resolve()
            run_python(plan["python"], "import plur1bus_hermes,plur1bus_controls,sys; from pathlib import Path; "
                       "assert plur1bus_hermes.__version__ == plur1bus_controls.__version__ == " + repr(expected) + "; "
                       "roots = (Path(sys.prefix).resolve(), Path(" + repr(str(managed_plugin_root)) + ").resolve()); "
                       "assert all(any(path == root or root in path.parents for root in roots) "
                       "for path in (Path(plur1bus_hermes.__file__).resolve(), Path(plur1bus_controls.__file__).resolve())), "
                       "'wheel import escaped target venv or managed Hermes plugin root'")
        if lifecycle is not None:
            lifecycle.verify_stopped()
        _require_originals(home, expected_files)
        _verify_backups(transaction, journal)
        writes_started = True
        journal["status"] = "writing-files"
        record()
        for relative, data in incoming.items():
            destination = resolve_inside(home, relative)
            if is_pm_native_cache_relative(relative) and destination.is_file():
                # Verified content-addressed bytes are immutable. Keep the same
                # inode/path rather than atomically replacing a live PM source.
                if digest(destination.read_bytes()) != digest(data):
                    raise ValueError("shared PM native wheel cache collision; no files were changed")
                continue
            if is_pm_native_cache_relative(relative):
                atomic_create_verified(destination, data, digest(data))
                continue
            item = journal["files"][relative]
            if _file_digest(home, relative) != item["before"]:
                raise ValueError("installation file changed before publication")
            if item["before"] == item["after"]:
                continue
            published.append(relative)
            if data is None:
                retired = resolve_inside(transaction, "retired/" + relative)
                retired.parent.mkdir(parents=True, exist_ok=True)
                os.replace(destination, retired)
            else:
                atomic_write(destination, data)
                if "beforeMode" in item:
                    os.chmod(destination, item["beforeMode"])
        pending_configs = {request["prefix"] + "config.yaml" for request in pm_requests.values()}
        for index, (name, request) in enumerate(pm_requests.items()):
            before = request["beforeConfig"]
            if progress is not None:
                progress({"phase": "admitting-pm-profile", "profile": name, "completed": index, "total": len(pm_requests)})
            admission_options = {"require_volume_sync": True} if plan.get("macOSPMVolumeSync") else {}
            verify_pm_native_cache(home, pm_native_cache)
            verify_pm_member_native_sources(home, selected, pm_native_cache)
            _verify_backups(transaction, journal)
            _require_originals(home, {key: item["before" if key in pending_configs else "after"]
                                      for key, item in journal["files"].items()})
            journal.update(status="admitting-pm-profile", pendingPmProfile=name)
            record()
            pm_attempted = True
            run_pm_selection(home, request["target"], request["enabled"], request["disabled"], digest(before), **admission_options)
            config_path = resolve_inside(request["target"], "config.yaml")
            config_after_selection = config_path.read_bytes()
            selection_record = next(row for row in journal["pmSelections"] if row["profile"] == name)
            selection_record["applied"] = True
            relative = request["prefix"] + "config.yaml"
            journal["files"][relative]["after"] = digest(config_after_selection)
            record()
            selected_python = interpreter(home)
            config = read_config(selected_python, config_path)
            memory = config.setdefault("memory", {})
            if not isinstance(memory, dict):
                raise ValueError("invalid Hermes memory configuration")
            if not activation_status(config)["active"]:
                memory["provider"] = "plur1bus"
                memory["memory_enabled"] = True
                data = _checked_config(selected_python, config)
                if resolve_inside(home, relative).read_bytes() != config_after_selection:
                    raise ValueError("PM config changed during activation")
                atomic_write(config_path, data)
                if "beforeMode" in journal["files"][relative]:
                    os.chmod(config_path, journal["files"][relative]["beforeMode"])
                journal["files"][relative]["after"] = digest(data)
            pending_configs.remove(relative)
            journal.pop("pendingPmProfile")
            journal["status"] = "writing-files"
            record()
        if progress is not None:
            progress({"phase": "verifying"})
        if pm_requests:
            selected_python = interpreter(home)
            selected_environment = pm_selected_environment(home)
            if pm_native_cache:
                verify_pm_native_cache(home, pm_native_cache)
                verify_pm_materialized_native_sources(home, selected_environment, pm_native_cache)
            verify_pm_plugin_imports(selected_python, home, selected_environment,
                                     manifest, manifest["pythonVersion"])
        _verify_backups(transaction, journal)
        for relative, state in journal["files"].items():
            destination = resolve_inside(home, relative)
            if (digest(destination.read_bytes()) if destination.exists() else None) != state["after"]:
                raise ValueError("installed-file verification failed")
        if plan["activate"]:
            verification_python = interpreter(home) if plan["pmManaged"] else plan["python"]
            for target in targets(home, plan["profiles"]).values():
                if not activation_status(read_config(verification_python, resolve_inside(target, "config.yaml")))["active"]:
                    raise ValueError("installed profile activation verification failed")
        if lifecycle is not None:
            journal["runtimeRecovery"] = {"phase": "installed", "snapshot": runtime_recovery.snapshot(plan, journal, _runtime_api())}
        installed = True
        journal["status"] = "installed-restart-required"
        record()
        if lifecycle is not None:
            try:
                lifecycle.restore()
            except BaseException:
                journal["status"] = "installed-restart-failed"
                record()
                raise
            journal["status"] = "installed-restored"
            record()
        if progress is not None and lifecycle is not None:
            progress({"phase": "installation-outcome", "status": journal["status"],
                      "receipt": str(transaction), "runtimes": journal.get("runtimes"),
                      "recoveryAvailable": runtime_recovery.available(journal) and journal["status"] in {"installed-restart-failed", "refused-recovery-required"}})
        print("Installed. Runtime status: " + journal["status"] + ". Receipt/backup: " + str(transaction))
        return transaction
    except BaseException:
        if transaction is not None:
            if not installed:
                if published and not pm_attempted:
                    journal["fileRecovery"] = _recover_published(home, transaction, journal, published)
                if writes_started:
                    journal.pop("runtimeRecovery", None)
                journal["status"] = (("install-failed-recovery-required" if writes_started else "refused-restored")
                                     if lifecycle is not None else "failed-review-required")
                if lifecycle is not None and not writes_started:
                    try:
                        lifecycle.restore()
                    except BaseException:
                        journal["status"] = "refused-recovery-required"
            atomic_write(transaction / "journal.json", json.dumps(journal, indent=2).encode())
            if progress is not None and lifecycle is not None:
                progress({"phase": "installation-outcome", "status": journal["status"],
                          "receipt": str(transaction), "runtimes": journal.get("runtimes"),
                      "recoveryAvailable": runtime_recovery.available(journal) and journal["status"] in {"installed-restart-failed", "refused-recovery-required"}})
            print("Installation outcome: " + journal["status"] + ". Inspect backup/journal: " + str(transaction), file=sys.stderr)
        raise
    finally:
        lock.rmdir()


def _rollback_selections(journal):
    """Validate all profile references before any package declaration is restored."""
    selections = journal.get("pmSelections", [])
    if not isinstance(selections, list):
        raise ValueError("invalid PM selection journal")
    paths = {}
    for item in selections:
        if not isinstance(item, dict):
            raise ValueError("invalid PM selection journal")
        profile = item.get("profile")
        enabled, disabled = item.get("beforeEnabled"), item.get("beforeDisabled")
        if (not isinstance(profile, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", profile)
                or profile in paths or type(item.get("applied", False)) is not bool
                or not isinstance(enabled, list) or not isinstance(disabled, list)
                or not all(isinstance(value, str) for value in enabled + disabled)):
            raise ValueError("invalid PM selection journal")
        relative = ("" if profile == "default" else "profiles/" + profile + "/") + "config.yaml"
        if journal["files"].get(relative, {}).get("before") is None:
            raise ValueError("PM selection has no matching config backup")
        paths[profile] = relative
    if "pendingPmProfile" in journal and journal["pendingPmProfile"] not in paths:
        raise ValueError("invalid PM selection journal")
    return selections, paths


def _verify_rollback_plan(backup, journal, config_paths):
    """Cross-check new receipts against the separate, approved input document."""
    path = resolve_inside(backup, "plan.json")
    if "installConfirmation" not in journal and not path.exists():
        # Legacy recovery receipts can precede saved plans.
        return
    if not path.is_file() or path.lstat().st_nlink != 1:
        raise ValueError("missing or linked installation plan")
    plan = json.loads(path.read_bytes())
    if not isinstance(plan, dict):
        raise ValueError("invalid installation plan")
    approved = {key: value for key, value in plan.items() if key not in {"confirmation", "bundle"}}
    confirmation = digest(json.dumps(approved, sort_keys=True).encode())
    if (confirmation != journal.get("installConfirmation", confirmation) or confirmation != plan.get("confirmation")
            or plan.get("home") != journal["home"] or plan.get("version") != journal.get("version")):
        raise ValueError("installation plan does not match the transaction")
    members = set(plan["profiles"]) if plan.get("pmManaged") and plan["activate"] else set()
    if set(config_paths) != members:
        raise ValueError("PM selection differs from the installation plan")
    expected = _expected_files(plan)
    required = set(expected)
    for name in plan["profiles"]:
        relative = ("" if name == "default" else "profiles/" + name + "/") + "config.yaml"
        if not plan["activate"] or (not plan.get("pmManaged") and plan.get("profileStatus", {}).get(name, {}).get("active")):
            required.discard(relative)
            if "installConfirmation" in journal:
                expected.pop(relative)
    for entry in plan.get("pmNativeCache", []):
        expected[entry["cache"]] = None
    if not required.issubset(journal["files"]) or any(
            key not in expected or item["before"] != expected[key] for key, item in journal["files"].items()):
        raise ValueError("backup file list or checksums differ from the approved installation plan")


def rollback(home, transaction, confirmation=None, stopped=False):
    """Preview or restore only validated files belonging to one local transaction."""
    if not isinstance(transaction, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", transaction):
        raise ValueError("invalid installation transaction identifier")
    home = root_path(home)
    backup = resolve_inside(home, "plur1bus-install-backups/" + transaction)
    raw = resolve_inside(backup, "journal.json").read_bytes()
    journal = json.loads(raw)
    if not isinstance(journal, dict) or journal.get("home") != str(home):
        raise ValueError("backup belongs to another installation")
    if not isinstance(journal.get("files"), dict):
        raise ValueError("invalid rollback journal")
    current = {}
    for relative, item in journal["files"].items():
        # Restrict even a manipulated local journal to our explicit file domains.
        stripped = re.sub(r"^profiles/[A-Za-z0-9_-]{1,64}/", "", relative)
        if is_pm_native_cache_relative(stripped) and not is_pm_native_cache_relative(relative):
            raise ValueError("shared PM native wheels must be rooted directly in the Hermes home")
        if (not is_pm_native_cache_relative(relative)
                and relative != SHARED_DESKTOP_RECEIPT
                and stripped not in {"config.yaml", RECEIPT, DESKTOP_RECEIPT}
                and not managed(stripped)):
            raise ValueError("invalid rollback target")
        if (not isinstance(item, dict) or not {"before", "after"}.issubset(item)
                or any(value is not None and (not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value))
                       for value in (item["before"], item["after"]))
                or stripped == "config.yaml" and item["before"] is None):
            raise ValueError("invalid rollback checksums")
        if "beforeMode" in item and (type(item["beforeMode"]) is not int or not 0 <= item["beforeMode"] <= 0o777):
            raise ValueError("invalid backup source mode")
        if "beforeMtimeNs" in item and type(item["beforeMtimeNs"]) is not int:
            raise ValueError("invalid backup source timestamp")
        sha = _file_digest(home, relative)
        if sha not in {item["before"], item["after"]}:
            raise ValueError("file changed since installation; manual merge required: " + relative)
        current[relative] = sha
    selections, config_paths = _rollback_selections(journal)
    _verify_rollback_plan(backup, journal, config_paths)
    _verify_backups(backup, journal)
    token = digest(raw + json.dumps(current, sort_keys=True).encode())
    if confirmation is None:
        return {"confirmation": token, "files": len(current), "pipRollback": False,
                "pmSelectionRollback": bool(journal.get("pmSelections"))}
    if not stopped or confirmation != token:
        raise ValueError("stop runtimes and confirm the exact rollback plan")
    lock = resolve_inside(home, ".plur1bus-install-lock")
    lock.mkdir()
    try:
        if rollback(home, transaction)["confirmation"] != token:
            raise ValueError("stale rollback")
        journal["status"] = "rollback-started"
        journal.pop("runtimeRecovery", None)
        journal.pop("pmRollbackFailures", None)
        atomic_write(backup / "journal.json", json.dumps(journal, indent=2).encode())
        try:
            _require_originals(home, current)
            _verify_backups(backup, journal)
            # Restore every package/project file before PM scans the workspace.
            # Otherwise PM would resolve dependencies against the new declarations
            # and the restored source could then fail its version/import guard.
            for relative, item in journal["files"].items():
                if relative not in config_paths.values():
                    _restore_file(home, backup, relative, item, current[relative])
            journal["status"] = "rollback-files-restored-awaiting-pm"
            atomic_write(backup / "journal.json", json.dumps(journal, indent=2).encode())

            pm_failures = []
            pm_admission_attempted = False
            for selection in reversed(selections):
                profile = selection["profile"]
                enabled, disabled = selection["beforeEnabled"], selection["beforeDisabled"]
                relative = config_paths[profile]
                config_path = resolve_inside(home, relative)
                profile_home = config_path.parent
                current_config = config_path.read_bytes()
                if digest(current_config) != current[relative]:
                    raise ValueError("PM config changed during rollback")
                before_hash = journal["files"][relative]["before"]
                # Admission can replace the dependency graph while preserving
                # config bytes (an enabled plugin's version-only upgrade).
                if (selection.get("applied") is True or journal.get("pendingPmProfile") == profile
                        or digest(current_config) != before_hash):
                    pm_admission_attempted = True
                    try:
                        run_pm_selection(home, profile_home, enabled, disabled, digest(current_config))
                    except Exception as error:
                        # Do not persist arbitrary PM diagnostics (which may
                        # contain paths, URLs, or environment details).
                        pm_failures.append({"profile": profile, "errorType": type(error).__name__})
                    else:
                        current[relative] = _file_digest(home, relative)
                        if current[relative] is None:
                            raise ValueError("PM config disappeared during rollback")
                        journal["files"][relative]["after"] = current[relative]
                        journal["status"] = "rollback-pm-profile-admitted"
                        journal["lastPmProfile"] = profile
                        atomic_write(backup / "journal.json", json.dumps(journal, indent=2).encode())

            # Restore original config bytes last, after PM has seen old package
            # declarations. PM may publish a compatible regenerated graph; it
            # cannot guarantee byte-for-byte restoration of its prior generation.
            for relative in config_paths.values():
                _restore_file(home, backup, relative, journal["files"][relative], current[relative])
            for relative, item in journal["files"].items():
                if not is_pm_native_cache_relative(relative) and _file_digest(home, relative) != item["before"]:
                    raise ValueError("rollback verification failed; preserve concurrent edits")

            if pm_failures:
                journal["status"] = "files-restored-pm-repair-required"
                journal["pmRollbackFailures"] = pm_failures
                journal["pmGenerationRecovery"] = "repair-required"
            elif pm_admission_attempted:
                journal["status"] = "files-restored-pm-selection-admitted"
                journal["pmGenerationRecovery"] = "admitted-compatible-graph; original-generation-identity-unverified"
            elif selections:
                journal["status"] = "files-restored-pm-selection-unchanged"
                journal["pmGenerationRecovery"] = "not-modified"
            else:
                journal["status"] = "files-restored-python-unchanged"
            if journal.get("runtimes"):
                original_plan = json.loads(resolve_inside(backup, "plan.json").read_text())
                runtime_recovery.verify_rollback(original_plan, journal, _runtime_api())
            atomic_write(backup / "journal.json", json.dumps(journal, indent=2).encode())
        except BaseException as error:
            journal["status"] = "rollback-failed-review-required"
            journal["rollbackErrorType"] = type(error).__name__
            atomic_write(backup / "journal.json", json.dumps(journal, indent=2).encode())
            raise
    finally:
        lock.rmdir()
    result = {"restored": True, "pipRollback": False}
    if selections:
        result["pmGenerationRecovery"] = journal.get("pmGenerationRecovery", "unknown")
        result["repairRequired"] = bool(journal.get("pmRollbackFailures"))
    return result


def retrieval_command(args):
    """Run the installed adapter's migration API in its own verified interpreter."""
    if args.desktop_only or args.rollback or args.activate or args.no_deps:
        raise ValueError("retrieval changes are a separate backend operation; omit package/rollback flags")
    home = root_path(args.home)
    if home.parent.name == "profiles":
        raise ValueError("use the root Hermes home and select --profile separately")
    selected = targets(home, args.profile)
    if len(selected) != 1 or args.profile == ["all"]:
        raise ValueError("review and migrate one explicitly selected profile at a time")
    python = interpreter(home, args.python)
    manifest = verify_bundle(root_path(args.bundle))
    info = json.loads(run_python(python, "import json,sys; print(json.dumps({'venv':sys.prefix!=sys.base_prefix,'platform':sys.platform}))"))
    if not info["venv"] or info["platform"] != sys.platform:
        raise ValueError("same-platform Hermes virtual environment required")
    request = {"home": str(home), "profile": next(iter(selected)), "kind": args.retrieval_kind,
               "target": json.loads(Path(args.retrieval_target).read_text(encoding="utf-8")),
               "action": args.retrieval_action, "confirmation": args.confirm, "stopped": args.runtimes_stopped}
    if request["action"] in {"prepare", "stage", "activate"} and not args.apply:
        raise ValueError("retrieval stage/activation requires --apply and its own confirmation")
    if request["action"] in {"plan", "validate"} and args.apply:
        raise ValueError("retrieval plan/validation is read-only; omit --apply")
    code = ("import json,sys,plur1bus_hermes; from pathlib import Path; "
            "from plur1bus_hermes.setup_retrieval import execute; "
            "assert plur1bus_hermes.__version__ == " + repr(manifest["pythonVersion"]) + "; "
            "request=json.load(sys.stdin); request['home']=Path(request['home']); "
            "print(json.dumps(execute(**request),indent=2))")
    return json.loads(run_python(python, code, json.dumps(request)))


def main():
    if sys.platform == "win32" and getattr(sys, "frozen", False):
        # The one-file loader's DLL directory must not leak into external Hermes
        # Python/pip subprocesses (PyInstaller common-issues guidance).
        import ctypes
        if not ctypes.windll.kernel32.SetDllDirectoryW(None):
            raise ctypes.WinError()
    parser = argparse.ArgumentParser(description=__doc__)
    default_bundle = Path(getattr(sys, "_MEIPASS", Path(__file__).parent))
    parser.add_argument("--bundle", default=str(default_bundle))
    parser.add_argument("--home")
    parser.add_argument("--interactive", action="store_true", help="guided console installer; requires a TTY")
    parser.add_argument("--python")
    parser.add_argument("--profile", action="append", help="existing name, default, or all")
    parser.add_argument("--activate", action="store_true")
    parser.add_argument("--inspect-profiles", action="store_true", help="read-only profile activation inventory for setup")
    parser.add_argument("--desktop-only", action="store_true", help="UI for a separate WSL/remote backend; no Python or config changes")
    parser.add_argument("--no-deps", action="store_true")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm")
    parser.add_argument("--runtimes-stopped", action="store_true")
    parser.add_argument("--stop-runtimes", action="store_true", help="Stop and restore verified Hermes runtimes. Running replies/jobs may be interrupted after Hermes normal configured shutdown interval.")
    parser.add_argument("--progress", action="store_true", help="emit structured installation progress on stderr")
    parser.add_argument("--restore-runtimes", metavar="RECEIPT_ID", help="Retry runtime restoration using the original installer bundle and a verified safe receipt")
    parser.add_argument("--rollback", help="transaction directory name from the backup receipt")
    parser.add_argument("--retrieval-target", help="explicit embedding/reranker JSON; separate from package installation")
    parser.add_argument("--retrieval-kind", choices=("embedding", "reranker"), default="embedding")
    parser.add_argument("--retrieval-action", choices=("plan", "prepare", "stage", "validate", "activate"), default="plan")
    parser.add_argument("--native-arm-launcher", action="store_true", help="plan/apply a separate Windows ARM desktop launcher; never changes Hermes shortcuts")
    parser.add_argument("--native-root", help="existing Hermes source root bound to the separate ARM launcher")
    parser.add_argument("--native-python", help="existing ARM64 CPython 3.13 Hermes venv executable")
    parser.add_argument("--native-desktop-exe", help="existing ARM64 Hermes Desktop executable")
    args = parser.parse_args()
    interactive = (args.interactive or len(sys.argv) == 1) and sys.stdin.isatty()
    try:
        if args.restore_runtimes:
            if not args.home or any((args.apply, args.confirm, args.interactive, args.inspect_profiles, args.rollback, args.retrieval_target,
                                     args.native_arm_launcher, args.activate, args.profile, args.python, args.stop_runtimes, args.runtimes_stopped, args.desktop_only)):
                raise ValueError("--restore-runtimes requires --home and the original --bundle without installation actions")
            def recovery_progress(event):
                print("PLUR1BUS_PROGRESS " + json.dumps(event), file=sys.stderr, flush=True)
            receipt = restore_runtimes(args.bundle, args.home, args.restore_runtimes, recovery_progress if args.progress else None)
            print("Runtime recovery verified. Receipt: " + str(receipt))
            return 0
        if args.inspect_profiles:
            if not args.home or any((args.apply, args.activate, args.rollback, args.retrieval_target, args.native_arm_launcher, args.desktop_only, args.interactive)):
                raise ValueError("--inspect-profiles requires --home and cannot perform installation actions")
            print(json.dumps(inspect_profiles(args.home, args.python)))
            return 0
        if args.native_arm_launcher:
            if not args.home or not all((args.native_root, args.native_python, args.native_desktop_exe)):
                raise ValueError("--native-arm-launcher requires --home, --native-root, --native-python, and --native-desktop-exe")
            if any((args.interactive, args.profile, args.activate, args.desktop_only, args.no_deps,
                    args.runtimes_stopped, args.stop_runtimes, args.rollback, args.retrieval_target)):
                raise ValueError("native ARM launcher mode cannot be combined with package or retrieval operations")
            result = plan_native_launcher(args.home, args.native_root, args.native_python, args.native_desktop_exe)
            print(json.dumps(result, indent=2))
            if args.apply:
                apply_native_launcher(result, args.confirm)
            return 0
        if any((args.native_root, args.native_python, args.native_desktop_exe)):
            raise ValueError("native ARM launcher paths require --native-arm-launcher")
        if interactive:
            print("PLUR1BUS for Hermes — package installation and model/memory changes require separate review.")
            suggested_home = os.environ.get("HERMES_HOME") or str(Path(os.environ["LOCALAPPDATA"]) / "hermes" if sys.platform == "win32" and "LOCALAPPDATA" in os.environ else Path.home() / ".hermes")
            args.home = input("Hermes root home [" + suggested_home + "]: ").strip() or suggested_home
            print("Profiles: all = ALL existing profiles; default = root profile only; or enter one existing name.")
            print("New profiles created later require setup again. No profiles are created here.")
            args.profile = [input("Install for which profiles? [all]: ").strip() or "all"]
            args.desktop_only = input("Desktop UI only, backend in WSL/remote? [y/N]: ").strip().lower() == "y"
            if not args.desktop_only:
                args.python = input("Hermes venv Python executable [automatic]: ").strip() or None
                if input("Operation: package install or model/memory change? [install/retrieval]: ").strip().lower() == "retrieval":
                    args.retrieval_target = input("Path to explicit target-model JSON: ").strip()
                    if not args.retrieval_target:
                        raise ValueError("an explicit target-model JSON is required")
                    args.retrieval_kind = input("Model kind [embedding/reranker]: ").strip() or "embedding"
                    args.retrieval_action = "plan"
                else:
                    print("Activation selects PLUR1BUS as memory provider and enables its Agent plugin. Existing Desktop preferences, models and memories are preserved.")
                    activation = input("Install AND activate PLUR1BUS for the selected profiles? [Y/n]: ").strip().lower()
                    if activation not in {"", "y", "yes", "n", "no"}:
                        raise ValueError("answer yes or no for activation")
                    args.activate = activation in {"", "y", "yes"}
        if not args.home:
            raise ValueError("--home is required in noninteractive use; no writes performed")
        if args.retrieval_target:
            result = retrieval_command(args)
            print(json.dumps(result, indent=2))
            if interactive:
                action = input("Next action [plan/prepare/stage/validate/activate; default plan]: ").strip() or "plan"
                if action not in {"plan", "prepare", "stage", "validate", "activate"}:
                    raise ValueError("unknown retrieval action")
                if action == "plan":
                    return 0
                args.retrieval_action = action
                if action in {"prepare", "stage", "activate"}:
                    if input("After reviewing provider data transfer and stopping runtimes, type CHANGE: ") != "CHANGE":
                        return 0
                    args.apply, args.runtimes_stopped, args.confirm = True, True, result["confirmation"]
                print(json.dumps(retrieval_command(args), indent=2))
            return 0
        if args.rollback:
            result = rollback(args.home, args.rollback, args.confirm if args.apply else None, args.runtimes_stopped)
        else:
            result = plan_install(args.bundle, args.home, args.profile, args.python, args.activate, not args.no_deps, args.desktop_only)
            print(json.dumps({k: v for k, v in result.items() if k != "destinations"}, indent=2))
            if interactive:
                print("Profiles: " + ", ".join(result["profiles"]))
                print("Action: " + ("INSTALL AND ACTIVATE" if result["activate"] else "INSTALL FILES ONLY; activation unchanged"))
                if result.get("desktopOnly"):
                    print("Close the local Hermes Desktop before installing its UI files, then reopen it yourself. Setup does not control the WSL/remote backend and needs no local Hermes Python.")
                    choice = input("Type MANUAL after closing the local Desktop to install; or Enter to cancel: ").strip()
                    choices = {"MANUAL"}
                else:
                    print("Save unsent work. Setup will close selected local Desktop, gateways and supported CLI sessions, install, then reopen the original Desktop and services. Active replies and jobs may finish within Hermes' normal shutdown interval and may then be interrupted. Saved CLI sessions remain resumable; commands and jobs are not replayed.")
                    if sys.platform == "win32":
                        print("Close interactive Hermes CLI sessions yourself before continuing. Setup refuses before shutdown if a Windows CLI is still open.")
                    choice = input("Type INSTALL to stop, install and reopen; MANUAL if runtimes are already stopped; or Enter to cancel: ").strip()
                    choices = {"INSTALL", "MANUAL"}
                if choice not in choices:
                    return 0
                args.apply, args.confirm = True, result["confirmation"]
                args.stop_runtimes, args.runtimes_stopped = choice == "INSTALL", choice == "MANUAL"
            if args.apply:
                outcome = {}
                def progress(event):
                    if event.get("phase") == "installation-outcome":
                        outcome.update(event)
                    if args.progress:
                        print("PLUR1BUS_PROGRESS " + json.dumps(event), file=sys.stderr, flush=True)
                    if interactive:
                        print("Setup: " + event.get("phase", "") + (" (" + str(event["elapsedSeconds"]) + "s)" if "elapsedSeconds" in event else ""), flush=True)
                try:
                    apply_install(result, args.confirm, args.runtimes_stopped, progress if args.progress or interactive else None, stop_runtimes=args.stop_runtimes)
                except (ValueError, OSError, subprocess.SubprocessError):
                    failed_status = outcome.get("status")
                    if interactive:
                        messages = {
                            "installed-restart-failed": "Installation verified, but reopening Hermes failed.",
                            "refused-restored": "Installation refused before changes; original runtimes restored.",
                            "refused-recovery-required": "Installation refused before changes; runtime restoration needs attention.",
                            "install-failed-recovery-required": "Installation may be partial; review the receipt before restarting Hermes.",
                        }
                        print(messages.get(failed_status, "Operation did not complete; review the details."))
                    if interactive and outcome.get("recoveryAvailable") and input("Retry reopening Hermes using the verified receipt? [y/N]: ").strip().lower() in {"y", "yes"}:
                        restore_runtimes(args.bundle, args.home, Path(outcome["receipt"]).name, progress)
                        if failed_status != "installed-restart-failed":
                            raise
                    else:
                        raise
                if interactive:
                    print("Installation verified; runtime status: " + outcome.get("status", "manual restart required") + ".")
                    print("Existing Desktop preferences are preserved. If the navigation entry is absent, open Hermes > Capabilities > Plugins > PLUR1BUS and enable Desktop.")
                return 0
        if args.rollback:
            print(json.dumps(result, indent=2))
        return 0
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print("Refused/failed: " + str(error), file=sys.stderr)
        if interactive:
            input("Press Enter to close.")
        return 4


if __name__ == "__main__":
    raise SystemExit(main())
