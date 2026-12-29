"""The scheduler must expire old bundles even without watch or a memory table."""
import json
from types import SimpleNamespace
from unittest.mock import Mock
import sys
import pytest

from plur1bus_hermes import jobs
from test_jobs import _Runtime


@pytest.fixture
def reviews(monkeypatch):
    model = SimpleNamespace(expire_bundles=Mock(return_value=8), run_scheduled_reviews=Mock(return_value={"due": 1}))
    monkeypatch.setitem(sys.modules, "plur1bus_hermes.morning_review", model)
    return model


@pytest.mark.parametrize("mode", ["daily", "hourly", "all"])
@pytest.mark.parametrize("empty", [True, False])
def test_profile_job_fires_once_at_its_own_cadence(tmp_path, reviews, mode, empty):
    class Fixture(_Runtime):
        def _table(self, create=False):
            return (None if empty else object()), None
    cfg = {"_hermesProfile": "writer", "obsidianBridge": {"watch": False, "enabled": True,
           "morningReview": {"enabled": True}}, "skillWorkshop": {"enabled": False}}
    result = jobs.run_jobs(tmp_path, cfg, "writer", mode, runtime_factory=Fixture)
    assert reviews.expire_bundles.call_count == int(mode != "hourly")
    assert reviews.run_scheduled_reviews.call_count == int(mode != "daily")
    if mode != "hourly":
        assert result["results"]["reviewExpiry"] == 8
    if mode != "daily":
        assert result["results"]["scheduledReviews"] == {"due": 1}
    assert result["status"] == "completed"


def test_profile_reviews_do_not_run_under_another_profiles_config(tmp_path, reviews):
    config = {"_hermesProfile": "elsewhere", "obsidianBridge": {"enabled": True}}
    jobs.run_jobs(tmp_path, config, "writer", "all", runtime_factory=_Runtime)
    reviews.run_scheduled_reviews.assert_not_called()
    reviews.expire_bundles.assert_not_called()


def test_review_job_failure_is_partial_without_disclosing_notes(tmp_path, reviews):
    reviews.expire_bundles.side_effect = OSError("private vault name")
    cfg = {"_hermesProfile": "writer", "obsidianBridge": {"watch": False, "enabled": True}}
    result = jobs.run_jobs(tmp_path, cfg, "writer", "all", runtime_factory=_Runtime)
    assert result["status"] == "partial" and "private vault name" not in json.dumps(result)
    assert result["results"]["reviewExpiry"]["complete"] is False
    assert "consolidation" in result["results"]


def test_maintenance_report_does_not_follow_temp_symlinks(tmp_path):
    if sys.platform == "win32":
        pytest.skip("Test fixture requires symlink support")
    owner = tmp_path / "keep"
    owner.write_text("untouched")
    path = tmp_path / "report.json"
    path.with_suffix(".json.tmp").symlink_to(owner)
    jobs._atomic_json(path, {"status": "completed"})
    assert owner.read_text() == "untouched"
    assert not path.is_symlink() and path.stat().st_mode & 0o077 == 0
