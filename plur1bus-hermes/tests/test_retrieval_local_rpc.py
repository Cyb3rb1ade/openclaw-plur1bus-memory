"""Server-owned EmbeddingGemma defaults and profile-isolated review operations."""
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from plur1bus_hermes import retrieval_operations as ops
from plur1bus_hermes.namespaces import binding_from_scope


def test_local_gemma_review_job_does_not_accept_endpoints_or_other_profiles(tmp_path):
    def view(profile):
        home = tmp_path / profile
        home.mkdir()
        return SimpleNamespace(
            profile=profile, agent_id=profile, hermes_home=home, data_dir=home / "data",
            scope_binding=binding_from_scope(profile), config={"embedding": {}},
            _writer_route=SimpleNamespace(path=home / "data" / "lancedb" / profile),
        )

    mtplx, coder = view("mtplx"), view("coder")

    def request(action, profile="mtplx", client="1" * 32, **kwargs):
        return ops.local_retrieval_rpc({"expectedProfile": profile, "action": action,
                                        "client": client, **kwargs})

    with (
        patch("plur1bus_hermes.settings_admin.rpc_profile_view", side_effect=lambda params:
              {"mtplx": mtplx, "coder": coder}[params["expectedProfile"]]),
        patch.object(ops, "_retrieval_reviews", {}),
        patch.object(ops, "_retrieval_jobs", {}),
        patch.object(ops._retrieval_executor, "submit") as submit,
        patch("plur1bus_hermes.retrieval_admin.prepare_embedding",
              return_value={"modelProbePassed": True, "activeConfigurationUnchanged": True}),
    ):
        options = request("options")
        assert options["profile"] == "mtplx" and options["localModelOnly"]
        preview = request("preview", kind="embedding-prepare", modelVariant="q4", dimensions=256)
        assert preview["target"]["model"] == "google/embeddinggemma-2"
        assert preview["target"]["dimensions"] == 256
        assert preview["target"]["modelDir"].startswith(str(mtplx.hermes_home))
        assert not preview["externalData"]
        with pytest.raises(ValueError):
            request("preview", kind="embedding-prepare", modelVariant="q4", dimensions=256,
                    target={"provider": "openai-compatible", "baseUrl": "https://example.invalid/v1"})
        with pytest.raises(ops.RetrievalError):
            request("commit", profile="coder", nonce=preview["nonce"], confirmation="embedding-prepare")
        with pytest.raises(ops.RetrievalError):
            request("commit", client="2" * 32, nonce=preview["nonce"], confirmation="embedding-prepare")
        result = request("commit", nonce=preview["nonce"], confirmation="embedding-prepare")
        submit.assert_called_once()
        ops._run_retrieval_job(result["job"], mtplx)
        assert request("job", job=result["job"])["result"]["modelProbePassed"]
        assert request("jobs", profile="coder") == {"jobs": []}
        assert request("jobs", client="2" * 32) == {"jobs": []}
        with pytest.raises(ops.RetrievalError):
            request("commit", nonce=preview["nonce"], confirmation="embedding-prepare")
