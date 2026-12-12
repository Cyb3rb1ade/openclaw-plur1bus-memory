"""Staged model changes must retain private, separately stored metadata."""
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import lancedb
import pytest

from plur1bus_hermes import generation, retrieval_admin
from plur1bus_hermes.reembed_staged import (
    apply_staged_reembed, plan_staged_reembed, validate_staged_reembed,
)
from plur1bus_hermes.validation import ValidationError


class _Backend:
    def __init__(self, _config, _home):
        pass

    def embed(self, text):
        return [float(len(text)), 1.0]


CONFIG = {"embedding": {"provider": "test", "model": "new", "dimensions": 2}}
META = {"id": "a", "scopeKey": "private", "agentId": "default",
        "metadataJson": '{"reminder":"private reminder","importance":0.9}'}


def _plan(root, *, with_metadata=True):
    route = root / "lancedb" / "default"
    route.mkdir(parents=True)
    db = lancedb.connect(str(route))
    db.create_table("memories", data=[
        {"id": key, "content": key, "vector": [0.0]} for key in ["a", "b"]
    ])
    if with_metadata:
        db.create_table("metadata", data=[META])
    return plan_staged_reembed(root, "default", CONFIG)


def _stage(root, plan, batch_size=10):
    return apply_staged_reembed(plan, root, "default", CONFIG, batch_size=batch_size, backend_factory=_Backend)


def _activate(root, plan):
    return generation.activate_staged_generation(plan, root, "default", CONFIG, approved_plan_id=plan["planId"])


def test_preserve_separate_metadata_across_batches_and_activation(tmp_path):
    plan = _plan(tmp_path)
    assert "private reminder" not in json.dumps(plan)
    assert _stage(tmp_path, plan, 1)["completion"] == "in_progress"
    assert _stage(tmp_path, plan, 1)["completion"] == "staged"
    assert _activate(tmp_path, plan)["activated"]
    active = generation.read_generation(tmp_path, "default")
    source = lancedb.connect(plan["sourceRoute"]).open_table("metadata").to_arrow()
    target = lancedb.connect(active["targetRoute"]).open_table("metadata")
    assert source.equals(target.to_arrow(), check_metadata=True)
    # Later live writes remain legitimate on an already verified generation.
    target.add([{**META, "id": "b"}])
    assert _activate(tmp_path, plan)["idempotent"]


def test_metadata_only_change_invalidates_source_pin(tmp_path):
    plan = _plan(tmp_path)
    _stage(tmp_path, plan)
    lancedb.connect(plan["sourceRoute"]).open_table("metadata").add([{**META, "id": "b"}])
    assert plan_staged_reembed(tmp_path, "default", CONFIG)["planId"] != plan["planId"]
    with pytest.raises(ValidationError, match="source table changed"):
        _activate(tmp_path, plan)
    assert generation.read_generation(tmp_path, "default") is None


@pytest.mark.parametrize("change", ["missing", "changed", "unexpected"])
def test_target_metadata_must_match_before_activation(tmp_path, change):
    plan = _plan(tmp_path, with_metadata=change != "unexpected")
    _stage(tmp_path, plan)
    db = lancedb.connect(plan["targetRoute"])
    if change == "missing":
        if "metadata" in db:
            db.drop_table("metadata")
    elif change == "changed":
        db.create_table("metadata", data=[{**META, "metadataJson": "{}"}], mode="overwrite")
    else:
        db.create_table("metadata", data=[META])
    with pytest.raises(ValidationError, match="metadata"):
        validate_staged_reembed(plan, tmp_path, "default", CONFIG)
    with pytest.raises(ValidationError, match="metadata"):
        _activate(tmp_path, plan)
    assert generation.read_generation(tmp_path, "default") is None


def test_journal_fingerprint_is_bound_to_verified_manifest(tmp_path):
    plan = _plan(tmp_path)
    _stage(tmp_path, plan)
    _activate(tmp_path, plan)
    path = generation._journal_path(tmp_path, "default", plan["planId"])
    record = json.loads(path.read_text())
    record["plan"]["targetEmbedding"]["fingerprint"] = "0" * 64
    path.write_text(json.dumps(record))
    with pytest.raises(ValidationError, match="journal"):
        generation.read_generation(tmp_path, "default")


def test_admin_staging_uses_profile_credentials_even_with_external_data(tmp_path):
    home = tmp_path / "hermes"
    owned = home / "profiles" / "work"
    owned.mkdir(parents=True)
    data = tmp_path / "external" / "store"
    plan = _plan(data)
    view = SimpleNamespace(data_dir=data, agent_id="default", profile="work", hermes_home=home,
                           config={"hermesHome": str(home)})
    with patch("plur1bus_hermes.runtime.EmbeddingBackend.__init__", return_value=None) as init, \
         patch("plur1bus_hermes.runtime.EmbeddingBackend.embed", return_value=[1.0, 2.0]), \
         patch("plur1bus_hermes.runtime.EmbeddingBackend.close"):
        assert retrieval_admin.stage_embedding(view, CONFIG["embedding"], plan, lambda _: None)["validated"]
    assert Path(init.call_args.kwargs["credential_home"]) == owned
