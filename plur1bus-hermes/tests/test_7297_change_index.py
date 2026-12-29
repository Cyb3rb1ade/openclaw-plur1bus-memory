"""Link all source release entries to the port and verify the two delivery paths."""
from pathlib import Path
import re
import subprocess
import tomllib

ROOT = Path(__file__).resolve().parents[2]
SOURCE = "d3b94250389c58a744c1f7700a402b3d23f8b337"


def test_every_release_note_has_an_audited_hermes_area():
    notes = subprocess.check_output(["git", "show", SOURCE + ":CHANGELOG.md"], cwd=ROOT).decode().splitlines()
    expected = {}
    for number, line in enumerate(notes, 1):
        if line.startswith("## [7.29.2]"):
            break
        if line.startswith("## ["):
            version = line[4:].split("]")[0]
        if line.startswith("- "):
            expected[number] = version
    folder = ROOT / "docs/audits"
    review = (folder / "hermes-7.29.7-coverage.md").read_text(encoding="utf-8")
    rows = (folder / "hermes-7.29.7-change-index.tsv").read_text(encoding="utf-8").splitlines()
    assert rows[0] == "release\tline\ttopic\tareas"
    assert len(rows) == len(expected) + 1 == 336
    for row in rows[1:]:
        version, number, title, areas = row.split("\t")
        assert expected.pop(int(number)) == version
        line = notes[int(number) - 1]
        if line.startswith("- **"):
            assert title == line[4:].split("**")[0]
        assert title and areas and all(f"| {name} |" in review for name in areas.split(", "))
    assert not expected
    for linked in re.findall(r"\]\((hermes-7\.29\.7-[^#)]+)", review):
        assert (folder / linked).is_file(), linked


def test_catalog_payload_matches_installed_runtime_and_both_interfaces():
    directory = ROOT / "catalog/plur1bus"
    native = ROOT / "plur1bus-hermes/src/plur1bus_hermes"
    dashboard = ROOT / "hermes-dashboard/plur1bus"
    files = {p.name: p for p in native.glob("*.py")}
    assert files.keys() == {p.name for p in directory.glob("*.py")}
    for name in ("dashboard/manifest.json", "dashboard/plugin_api.py", "desktop/plugin.js",
                 "dashboard/dist/index.js", "dashboard/dist/style.css"):
        files[name] = dashboard / name
    for name, origin in files.items():
        assert (directory / name).read_bytes() == origin.read_bytes(), name
    deps = tomllib.loads((directory / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    assert deps["version"] == "7.29.7"
    assert 'version: "7.29.7-hermes.0"' in (directory / "plugin.yaml").read_text(encoding="utf-8")
