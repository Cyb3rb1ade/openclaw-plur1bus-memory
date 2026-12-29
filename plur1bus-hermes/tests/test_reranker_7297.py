"""A reviewed target may reuse a secret only for the original provider and address."""
import json
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from plur1bus_hermes import retrieval_admin as admin, retrieval_operations as ops, runtime
from plur1bus_hermes.namespaces import binding_from_scope

REMOTE = {"provider": "openai-compatible", "baseUrl": "https://rank.example.org/v1", "model": "v2",
          "apiKey": "inline-test-only", "protocol": "cohere", "maxDocChars": 588}
LOCAL = {"provider": "local-transformers", "model": "BAAI/bge-reranker-v2-m3", "localFilesOnly": True}


def profile(tmp_path, target):
    (tmp_path / "profiles/a").mkdir(parents=True)
    view = SimpleNamespace(hermes_home=tmp_path, profile="a", agent_id="writer", data_dir=tmp_path / "data",
                           config={"embedding": {"provider": "test"}, "reranker": target},
                           scope_binding=binding_from_scope("writer"), _writer_route=SimpleNamespace(path=tmp_path / "db"))
    path = admin.config_path(view)
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(view.config))
    return view


def save(view, target):
    with patch.object(runtime.RerankerBackend, "_rerank_with", autospec=True, return_value=[{"rerankScore": 0.51}]) as call:
        assert admin.save_reranker(view, target, admin.context_revision(view))["saved"]
        view.config = json.loads(admin.config_path(view).read_text())
        return call


@pytest.mark.parametrize("transition", [{"provider": "disabled"}, LOCAL, {"provider": "cohere", "model": "other"}])
def test_toggle_and_provider_switch_restore_secret_only_to_same_provider(tmp_path, transition):
    v = profile(tmp_path, REMOTE)
    call = save(v, transition)
    current = v.config["reranker"]
    assert "apiKey" not in current and "baseUrl" not in current and "protocol" not in current
    if transition["provider"] == "disabled":
        call.assert_not_called()
    else:
        assert "inline-test-only" not in str(call.call_args.args[1])
    opts = ops.retrieval_options(v, "a")
    preset = opts["rerankerPresets"]["openai-compatible"]
    assert preset == admin.public_config(REMOTE)
    preview = ops.retrieval_preview(v, "a", kind="reranker", target=preset)
    assert "inline-test-only" not in json.dumps([opts, preview])
    assert preview["credentialEffect"] == "same-target"
    call = save(v, preset)
    assert call.call_args.args[0]._credential_home == tmp_path / "profiles/a"
    assert call.call_args.args[1]["apiKey"] == "inline-test-only"
    assert v.config["reranker"] == REMOTE


@pytest.mark.parametrize("change", ["https://other.example.org/v1", "https://rank.example.org/v2",
                                    "http://127.0.0.1:9100/rerank"])
def test_old_environment_name_cannot_be_forwarded_to_another_service(tmp_path, change):
    old = {**REMOTE, "apiKeyEnv": "ALPHA_TOKEN"}
    v = profile(tmp_path, old)
    target = {**admin.public_config(old), "baseUrl": change}
    with patch.object(runtime.RerankerBackend, "_rerank_with", autospec=True) as call:
        with pytest.raises(ValueError, match="credential"):
            admin.save_reranker(v, target, admin.context_revision(v))
        call.assert_not_called()
        with pytest.raises(ops.RetrievalError):
            ops.retrieval_preview(v, "a", kind="reranker", target=target)
    target["apiKeyEnv"] = "NEW_RANK_TOKEN"
    assert ops.retrieval_preview(v, "a", kind="reranker", target=target)["credentialEffect"] == "replace-target"
    call = save(v, target)
    assert "inline-test-only" not in str(call.call_args.args[1])
    assert v.config["reranker"] == target


def test_disable_local_switch_and_disabled_again_retains_remote_secret(tmp_path):
    v = profile(tmp_path, REMOTE)
    for cfg in (LOCAL, {"provider": "disabled"}, {"provider": "disabled"}):
        save(v, cfg)
    options = ops.retrieval_options(v, "a")
    assert options["rerankerPresets"]["local-transformers"] == LOCAL
    assert options["lastReranker"] == LOCAL["provider"]
    assert "apiKey" not in options["rerankerPresets"][REMOTE["provider"]]
    assert "inline-test-only" not in json.dumps(options)
    save(v, options["rerankerPresets"][REMOTE["provider"]])
    assert v.config["reranker"]["apiKey"] == REMOTE["apiKey"]


def test_refuses_cross_provider_reuse_and_nonlocal_omlx_never_inherits_token(tmp_path):
    v = profile(tmp_path, {**REMOTE, "apiKeyEnv": "ALPHA_TOKEN"})
    target = {"provider": "cohere", "model": "v5", "apiKeyEnv": "ALPHA_TOKEN"}
    with pytest.raises(ops.RetrievalError):
        ops.retrieval_preview(v, "a", kind="reranker", target=target)
    assert runtime._omlx_config({"provider": "omlx", "baseUrl": "https://other.example.org"})["apiKeyEnv"] == ""
    assert runtime._omlx_config({"provider": "omlx"})["apiKeyEnv"] == "OMLX_API_KEY"


def test_provider_errors_do_not_log_plaintext_or_access_tokens(caplog, tmp_path):
    backend = runtime.RerankerBackend({**REMOTE, "fallbackProvider": "local-transformers"}, tmp_path)
    with patch.object(backend, "_rerank_with", side_effect=RuntimeError("sensitive content 123")):
        assert backend.rerank("abc", [{"id": "one"}]) == [{"id": "one"}]
    assert "sensitive content" not in caplog.text
    assert "RuntimeError" in caplog.text

def test_native_setup_leaves_unchanged_profile_and_previous_endpoint_intact(tmp_path):
    from plur1bus_hermes.provider import Plur1busMemoryProvider
    provider = Plur1busMemoryProvider()
    path = tmp_path / "plugins/plur1bus/config.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"reranker": REMOTE, "mode": "unchanged"}))
    provider.save_config({}, str(tmp_path))
    assert json.loads(path.read_text())["reranker"] == REMOTE
    provider.save_config({"rerankerProvider": "disabled"}, str(tmp_path))
    latest = json.loads(path.read_text())
    assert latest["reranker"] == {"provider": "disabled"}
    assert latest["rerankerPresets"][REMOTE["provider"]] == REMOTE
    assert latest["mode"] == "unchanged"


def test_profile_setup_never_moves_existing_key_to_different_reranker(tmp_path):
    from plur1bus_hermes.provider import Plur1busMemoryProvider
    provider = Plur1busMemoryProvider()
    path = tmp_path / "plugins/plur1bus/config.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"reranker": REMOTE}))
    provider.save_config({"rerankerProvider": "cohere", "rerankerModel": "cohere-rerank"}, str(tmp_path))
    latest = json.loads(path.read_text())
    assert "apiKey" not in latest["reranker"]
    assert "protocol" not in latest["reranker"]
    assert latest["rerankerPresets"][REMOTE["provider"]] == REMOTE
