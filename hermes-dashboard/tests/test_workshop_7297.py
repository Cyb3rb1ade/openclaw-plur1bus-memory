"""Only a server-selected profile and its resolved agent can expose Workshop state."""
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from test_plur1bus_dashboard import _load_api


@pytest.fixture
def workshop(tmp_path):
    api = _load_api()
    state = SimpleNamespace(profile="pilot", agent_id="writer", hermes_home=tmp_path / "pilot")
    proposal_id, revision = str(uuid4()), "a" * 64

    @contextmanager
    def runtime():
        yield SimpleNamespace(agent_id=state.agent_id, scope_key="private",
                              _writer_route=SimpleNamespace(name="active", path=tmp_path / "writer")), state

    class Workshop:
        def __init__(self, runtime):
            self.agent = runtime.agent_id

        def list(self, *, hermes_home):
            assert hermes_home == state.hermes_home
            return [{"id": proposal_id, "title": self.agent, "scopeType": "workspace",
                     "revision": revision, "publishable": False, "evidenceCount": 2}]

        def inspect(self, key):
            assert key == proposal_id
            return {**self.list(hermes_home=state.hermes_home)[0], "scopeKey": "raw-scope",
                    "evidence": [{"id": "source", "sourceProof": "hidden", "scopeKey": "raw-scope"}],
                    "nativeSkill": "/private/hidden", "status": "pending_review"}

        def withdraw(self, key, revision, home):
            assert key == proposal_id and home == state.hermes_home
            return {"id": key, "withdrawn": True, "archivePath": "/private/hidden/skill.md"}

    app = FastAPI()
    app.include_router(api.router)
    with patch.object(api, "_runtime_lease", runtime), patch.object(api, "SkillWorkshop", Workshop), \
            TestClient(app, client=("127.0.0.1", 50000)) as client:
        client.headers.update({"X-Hermes-Session-Token": "local-test-session"})
        yield state, proposal_id, client


def test_anonymous_listing_and_inspection_are_denied(workshop):
    _, key, client = workshop
    del client.headers["X-Hermes-Session-Token"]
    for path in ("/workshop/proposals", "/workshop/proposals/" + key):
        assert client.get(path).status_code == 401


def test_withdrawal_never_returns_private_host_paths(workshop):
    _, key, client = workshop
    revision = "a" * 64
    preview = client.get("/workshop/withdraw/preview/" + key, params={"revision": revision})
    assert preview.status_code == 200 and "hidden" not in preview.text
    result = client.post("/workshop/withdraw", json={"proposal_id": key, "revision": revision},
                         headers={"Origin": "http://testserver", "X-Plur1bus-Confirm": "withdraw",
                                  "X-Plur1bus-Action-Nonce": preview.json()["nonce"]})
    assert result.status_code == 200 and result.json()["withdrawn"]
    assert "hidden" not in result.text


def test_aliases_are_selected_by_server_not_client(workshop):
    state, key, client = workshop
    for profile, agent in [("pilot", "writer"), ("other", "writer"), ("pilot", "pilot-archive")]:
        state.profile, state.agent_id = profile, agent
        result = client.get("/workshop/proposals")
        assert result.status_code == 200
        assert result.json()["profile"] == profile
        assert result.json()["agentId"] == agent
        assert result.json()["proposals"][0]["title"] == agent
    info = client.get("/workshop/proposals/" + key)
    assert info.json()["scopeType"] == "workspace" and info.json()["publishable"] is False
    assert info.json()["evidenceCount"] == 2
    assert "raw-scope" not in info.text and "hidden" not in info.text


@pytest.mark.parametrize("key", ["profile", "agent", "agentId", "home", "scopeKey", "workspaceId"])
def test_browser_cannot_supply_another_route(workshop, key):
    _, proposal, client = workshop
    for path in ["/workshop/proposals", "/workshop/proposals/" + proposal]:
        response = client.get(path, params={key: "foreign"})
        assert response.status_code in (400, 422)
    assert client.post("/workshop/approve",
                       json={"proposal_id": proposal, "revision": "a" * 64, key: "foreign"}).status_code == 422
