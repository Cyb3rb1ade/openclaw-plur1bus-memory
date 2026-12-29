"""PLUR1BUS dashboard status plus narrow, reviewed Skill Workshop actions."""

from __future__ import annotations

import hashlib
import json
import hmac
from ipaddress import ip_address
import re
import secrets
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, ConfigDict

from plur1bus_hermes import retrieval_operations as retrieval_ops
from plur1bus_hermes.operator_status import browse_runtime_memories, read_operator_status
from plur1bus_hermes.retrieval_admin import active_profile_name, active_runtime_view as _active_runtime_view
from plur1bus_hermes.runtime import Plur1busRuntime
from plur1bus_hermes.skill_workshop import SkillWorkshop, review_projection


def _require_profile_binding(request: Request) -> None:
    """Assert the native caller's expected profile; never use it to select a home."""
    expected = request.query_params.getlist("expectedProfile")
    if not expected:
        return  # Existing browser clients stay process-scoped.
    _actor(request, read_only=True)
    if len(expected) != 1 or expected[0] != active_profile_name():
        raise HTTPException(status_code=409, detail="PLUR1BUS backend profile mismatch")


router = APIRouter(dependencies=[Depends(_require_profile_binding)])
_REVISION = re.compile(r"^[a-f0-9]{64}$")
_NONCE_TTL_SECONDS = 300
_nonce_lock = threading.Lock()
_nonces: dict[str, dict[str, Any]] = {}


@router.get("/status")
def get_status() -> dict[str, Any]:
    """Return the safe status projection for only the server-derived profile."""
    try:
        return read_operator_status(_active_runtime_view())
    except Exception:
        # Configuration and storage details can include a local path or endpoint.
        raise HTTPException(status_code=503, detail="status_unavailable")


class _WorkshopAction(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    proposal_id: str
    revision: str


@router.get("/memories")
def get_memories(request: Request, query: str = Query("", max_length=200), status: str = Query("active", pattern="^(active|superseded|archived|deleted)$"),
                 offset: int = Query(0, ge=0, le=100000), limit: int = Query(20, ge=1, le=50)) -> dict[str, Any]:
    """Inspect bounded content from the server-selected scope; never a client-selected path."""
    _actor(request, read_only=True)
    try:
        return browse_runtime_memories(_active_runtime_view(), query=query, status=status, offset=offset, limit=limit)
    except ValueError as error:
        raise HTTPException(status_code=422, detail="memory_request_invalid") from error
    except Exception as error:
        raise HTTPException(status_code=503, detail="memories_unavailable") from error


class _DesktopWorkshopAction(_WorkshopAction):
    confirmation: str
    nonce: str


def _desktop_actor(request: Request, *, read_only: bool = False) -> str:
    """Authenticate native IPC transport, never a browser cookie or an origin bypass.

    Electron sends a host-issued session token (or verified OAuth bearer), JSON,
    and no browser Origin/Fetch-Metadata headers. Web actions retain their
    independent same-origin + confirmation-header checks unchanged.
    """
    if request.headers.get("origin") is not None or request.headers.get("sec-fetch-site") is not None:
        raise HTTPException(status_code=403, detail="native_transport_required")
    session = getattr(request.state, "session", None)
    if session is not None:
        token = str(getattr(session, "access_token", "") or "")
        presented = request.headers.get("authorization", "")
        if not token or not hmac.compare_digest(presented, "Bearer " + token):
            raise HTTPException(status_code=401, detail="native_bearer_required")
    return _actor(request, read_only=read_only)


@router.get("/desktop/capabilities")
def desktop_capabilities(request: Request) -> dict[str, Any]:
    try:
        _desktop_actor(request)
        actions = True
    except HTTPException:
        actions = False
    hosted_read = False
    if not actions:
        try:
            hosted_read = _desktop_actor(request, read_only=True) == "hosted:read-only"
        except HTTPException:
            hosted_read = False
    result = {"memoryBrowser": True, "workshopActions": actions, "retrievalActions": actions, "obsidianActions": actions}
    if actions or hosted_read:
        from hermes_cli.config import load_config_readonly
        result.update(profileBinding=1, profile=active_profile_name(), hostedReadOnly=hosted_read)
        config = load_config_readonly()
        memory = config.get("memory") or {}
        result["memoryProviderEnabled"] = (isinstance(memory, dict)
            and memory.get("provider") == "plur1bus" and memory.get("memory_enabled", True) is True)
    return result


class _RetrievalPreview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str = Field(pattern="^(embedding|embedding-prepare|reranker|reranker-prepare|activate)$")
    target: dict = Field(default_factory=dict, max_length=20)
    job: str = Field(default="", max_length=64)


class _SettingChange(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    identifier: str = Field(max_length=100)
    value: bool | str | int
    revision: str = Field(pattern="^[a-f0-9]{64}$")
    nonce: str = Field(default="", max_length=128)


def _settings_context(view):
    return {"profile": view.profile, "agentId": view.agent_id,
            "home": str(view.hermes_home), "scopeKey": view.scope_binding.scope_key}


def _settings_actor(request, verb=None):
    if "/desktop/settings" in request.url.path:
        return _desktop_actor(request, read_only=verb is None)
    actor = _actor(request, read_only=verb is None)
    if verb:
        _same_origin_confirmation(request, verb)
    return actor


class _MediaRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    verb: str = Field(pattern="^(status|list|search|upload|delete|purge|reembed|cancel-rebuild|rollback|discard|start|prepare|calibrate)$")
    payload: dict = Field(default_factory=dict, max_length=4)


@router.post("/media")
@router.post("/desktop/media")
def media_request(body: _MediaRequest, request: Request):
    """Require the operator transport even for a media inventory."""
    if request.url.path.endswith("/desktop/media"):
        _desktop_actor(request)
    else:
        _actor(request)
        _same_origin_confirmation(request, "media-" + body.verb)
    from plur1bus_hermes.media_space import media_action
    try:
        return media_action(_active_runtime_view(), {"verb": body.verb, "payload": body.payload})
    except (OSError, RuntimeError, ValueError):
        raise HTTPException(409, "media_request_failed") from None


@router.get("/settings")
@router.get("/desktop/settings")
def settings_options(request: Request):
    actor = _settings_actor(request)
    from plur1bus_hermes.settings_admin import public_settings
    language = request.query_params.get("language", "en")
    return {**public_settings(_active_runtime_view(), language=language), "readOnly": actor == "hosted:read-only"}


@router.post("/settings/preview")
@router.post("/desktop/settings/preview")
def settings_preview(body: _SettingChange, request: Request):
    actor = _settings_actor(request, "settings-preview")
    from plur1bus_hermes.settings_admin import validate_change
    from plur1bus_hermes.retrieval_admin import context_revision
    view = _active_runtime_view()
    if context_revision(view) != body.revision:
        raise HTTPException(409, "settings_changed")
    try:
        validate_change(view, body.identifier, body.value)
    except ValueError:
        raise HTTPException(400, "invalid_setting") from None
    digest = hashlib.sha256(json.dumps([body.identifier, body.value], sort_keys=True).encode()).hexdigest()
    nonce = _issue_nonce(actor=actor, context=_settings_context(view), verb="settings",
                         proposal_id=digest, revision=body.revision)
    return {"nonce": nonce, "agentId": view.agent_id, "identifier": body.identifier,
            "value": body.value, "revision": body.revision, "restartRequired": body.identifier != "experience.level"}


@router.post("/settings")
@router.post("/desktop/settings")
def settings_commit(body: _SettingChange, request: Request):
    actor = _settings_actor(request, "settings")
    from plur1bus_hermes.settings_admin import save_setting
    view = _active_runtime_view()
    digest = hashlib.sha256(json.dumps([body.identifier, body.value], sort_keys=True).encode()).hexdigest()
    _consume_nonce(nonce=body.nonce, actor=actor, context=_settings_context(view), verb="settings",
                   proposal_id=digest, revision=body.revision)
    try:
        return save_setting(view, body.identifier, body.value, body.revision)
    except (ValueError, OSError):
        raise HTTPException(409, "settings_save_failed") from None


class _RetrievalCommit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    nonce: str = Field(max_length=128)
    confirmation: str = Field(pattern="^(embedding|embedding-prepare|reranker|reranker-prepare|activate)$")


def _retrieval_call(method, request, *, read_only=False, **kwargs):
    actor = _desktop_actor(request, read_only=read_only)
    try:
        return method(_active_runtime_view(), actor, **kwargs)
    except retrieval_ops.RetrievalError as error:
        raise HTTPException(error.status, str(error)) from None


@router.get("/desktop/retrieval")
def retrieval_options(request: Request):
    return _retrieval_call(retrieval_ops.retrieval_options, request, read_only=True)


@router.post("/desktop/retrieval/preview")
def retrieval_preview(body: _RetrievalPreview, request: Request):
    return _retrieval_call(retrieval_ops.retrieval_preview, request,
                           kind=body.kind, target=body.target, job_id=body.job)


@router.post("/desktop/retrieval/commit")
def retrieval_commit(body: _RetrievalCommit, request: Request):
    return _retrieval_call(retrieval_ops.retrieval_commit, request,
                           nonce=body.nonce, confirmation=body.confirmation)


@router.get("/desktop/retrieval/jobs")
def retrieval_jobs(request: Request):
    return _retrieval_call(retrieval_ops.retrieval_jobs, request)


@router.get("/desktop/retrieval/jobs/{identifier}")
def retrieval_job(identifier: str, request: Request):
    return _retrieval_call(retrieval_ops.retrieval_job, request, identifier=identifier)


def _actor(request: Request, *, read_only: bool = False) -> str:
    """Return a server-authenticated actor without accepting browser identity."""
    native = getattr(request.state, "native_http_principal", None)
    if native is not None:
        from hermes_constants import get_hermes_home
        if (not isinstance(native, dict) or native.get("purpose") != "native-http"
                or not isinstance(native.get("subject"), str) or not native["subject"]
                or not isinstance(native.get("profile_id"), str) or not native["profile_id"]
                or Path(native["profile_id"]).resolve() != Path(get_hermes_home()).resolve()):
            raise HTTPException(status_code=403, detail="native_profile_mismatch")
        return "native:" + hashlib.sha256(native["subject"].encode("utf-8")).hexdigest()
    hosted = getattr(request.state, "hosted_http_authenticated", None)
    if hosted is False:
        raise HTTPException(status_code=401, detail="authenticated_actor_required")
    if hosted is True:
        # Hermes 0.23 strips transport credentials and sends admission, not a
        # stable actor. Reads remain profile-bound; never mint a write nonce
        # for every authenticated caller as one shared synthetic actor.
        if read_only and request.method in {"GET", "HEAD"}:
            return "hosted:read-only"
        raise HTTPException(status_code=403, detail="hosted_actor_unavailable")
    session = getattr(request.state, "session", None)
    user_id = str(getattr(session, "user_id", "") or "")
    provider = str(getattr(session, "provider", "") or "")
    access_token = str(getattr(session, "access_token", "") or "")
    if user_id and provider and access_token:
        # The user id alone would let a second browser session replay a review
        # nonce.  Keep only a digest of Hermes' already-verified token.
        return "oauth:{}:{}:{}".format(
            provider,
            user_id,
            hashlib.sha256(access_token.encode("utf-8")).hexdigest(),
        )
    if session is not None:
        raise HTTPException(status_code=503, detail="action_identity_unavailable")
    # Hermes' outer /api/plugins authentication already verified this header.
    # Bind reviews to the presented credential and a loopback transport.
    presented = request.headers.get("X-Hermes-Session-Token", "")
    try:
        loopback = request.client is not None and ip_address(request.client.host).is_loopback
    except ValueError:
        loopback = False
    if not presented or not loopback:
        raise HTTPException(status_code=401, detail="authenticated_actor_required")
    return "loopback:" + hashlib.sha256(presented.encode("utf-8")).hexdigest()


def _same_origin_confirmation(request: Request, verb: str) -> None:
    """Require a non-simple, same-origin reviewed browser action."""
    if request.headers.get("X-Plur1bus-Confirm") != verb:
        raise HTTPException(status_code=403, detail="confirmation_header_required")
    origin = request.headers.get("Origin", "").rstrip("/")
    expected = f"{request.url.scheme}://{request.headers.get('host', '')}".rstrip("/")
    if not origin or not expected or not hmac.compare_digest(origin, expected):
        raise HTTPException(status_code=403, detail="same_origin_required")


def _route_context(runtime: Plur1busRuntime, view: Any) -> dict[str, str]:
    route = runtime._writer_route
    return {
        "profile": str(view.profile),
        "agentId": str(runtime.agent_id),
        "scopeKey": str(runtime.scope_key),
        "writerName": str(route.name),
        "writerPath": str(Path(route.path).resolve()),
    }


@contextmanager
def _runtime_lease() -> Iterator[tuple[Plur1busRuntime, Any]]:
    """Open and always close the one server-selected runtime for an action."""
    view = _active_runtime_view()
    runtime = Plur1busRuntime(
        view.data_dir, {**view.config, "hermesHome": str(view.hermes_home)}, view.agent_id, view.scope_binding.as_dict()
    )
    try:
        yield runtime, view
    finally:
        runtime.shutdown()


def _prune_nonces(now: float) -> None:
    expired = [key for key, value in _nonces.items() if value["expiresAt"] <= now]
    for key in expired:
        _nonces.pop(key, None)
    while len(_nonces) > 512:
        _nonces.pop(next(iter(_nonces)), None)


def _issue_nonce(*, actor: str, context: dict[str, str], verb: str, proposal_id: str, revision: str) -> str:
    nonce = secrets.token_urlsafe(32)
    with _nonce_lock:
        _prune_nonces(time.monotonic())
        _nonces[nonce] = {
            "actor": actor, "context": context, "verb": verb,
            "proposalId": proposal_id, "revision": revision,
            "expiresAt": time.monotonic() + _NONCE_TTL_SECONDS,
        }
    return nonce


def _consume_nonce(*, nonce: str, actor: str, context: dict[str, str], verb: str, proposal_id: str, revision: str) -> None:
    with _nonce_lock:
        _prune_nonces(time.monotonic())
        record = _nonces.pop(nonce, None)
    if record is None:
        raise HTTPException(status_code=409, detail="review_nonce_invalid_or_replayed")
    expected = {
        "actor": actor, "context": context, "verb": verb,
        "proposalId": proposal_id, "revision": revision,
    }
    if any(record.get(key) != value for key, value in expected.items()):
        raise HTTPException(status_code=409, detail="review_nonce_stale")


def _review(workshop: SkillWorkshop, proposal_id: str, revision: str) -> dict[str, Any]:
    if not _REVISION.fullmatch(revision):
        raise HTTPException(status_code=422, detail="revision_invalid")
    try:
        proposal = workshop.inspect(proposal_id)
    except Exception as error:
        raise HTTPException(status_code=404, detail="proposal_unavailable") from error
    if proposal.get("revision") != revision:
        raise HTTPException(status_code=409, detail="proposal_revision_stale")
    return review_projection(proposal)


class _ObsidianAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: str = Field(pattern=r"^[a-f0-9]{64}$")
    nonce: str = Field(min_length=20, max_length=128)
    confirmation: str


@router.get("/obsidian/preview")
def obsidian_preview(request: Request) -> dict[str, Any]:
    """Discover changed notes only in the server-selected scoped workspace."""
    actor = _actor(request)
    from plur1bus_hermes.obsidian_sync import plan_obsidian_sync
    try:
        with _runtime_lease() as (runtime, view):
            plan = plan_obsidian_sync(runtime)
            nonce = _issue_nonce(actor=actor, context=_route_context(runtime, view), verb="obsidian-sync",
                                 proposal_id="workspace", revision=plan["revision"])
        return {"files": plan["files"], "unreadable": plan.get("unreadable", 0), "revision": plan["revision"], "nonce": nonce,
                "agentId": plan["agentId"], "mode": plan["mode"], "expiresInSeconds": _NONCE_TTL_SECONDS,
                "warning": "Append-only import. Source notes and existing memories are not overwritten. Changed notes create new observations."}
    except (ValueError, OSError) as error:
        raise HTTPException(409, "obsidian_source_unavailable_or_outside_budget") from error


def _commit_obsidian(action: _ObsidianAction, actor: str) -> dict[str, Any]:
    from plur1bus_hermes.obsidian_sync import apply_obsidian_sync
    if action.confirmation != "obsidian-sync":
        raise HTTPException(403, "explicit_confirmation_required")
    with _runtime_lease() as (runtime, view):
        _consume_nonce(nonce=action.nonce, actor=actor, context=_route_context(runtime, view),
                       verb="obsidian-sync", proposal_id="workspace", revision=action.revision)
        try:
            return apply_obsidian_sync(runtime, approved_revision=action.revision)
        except Exception as error:
            raise HTTPException(409, "obsidian_sync_incomplete_review_before_retry") from error


@router.post("/obsidian/sync")
def obsidian_sync(action: _ObsidianAction, request: Request) -> dict[str, Any]:
    _same_origin_confirmation(request, "obsidian-sync")
    return _commit_obsidian(action, _actor(request))


@router.post("/desktop/obsidian/sync")
def desktop_obsidian_sync(action: _ObsidianAction, request: Request) -> dict[str, Any]:
    actor = _desktop_actor(request)
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(415, "json_required")
    return _commit_obsidian(action, actor)


@router.get("/workshop/proposals")
def workshop_list(request: Request) -> dict[str, Any]:
    """Expose the server-selected profile and resolved agent alongside eligible proposals."""
    _actor(request, read_only=True)
    if set(request.query_params) - {"expectedProfile"}:
        raise HTTPException(status_code=422, detail="unsupported_workshop_parameter")
    with _runtime_lease() as (runtime, view):
        return {"profile": str(view.profile), "agentId": str(runtime.agent_id),
                "proposals": SkillWorkshop(runtime).list(hermes_home=view.hermes_home)}


@router.get("/workshop/proposals/{proposal_id}")
def workshop_inspect(proposal_id: str, request: Request) -> dict[str, Any]:
    """Return the safe review projection for one proposal in this scope."""
    _actor(request, read_only=True)
    if set(request.query_params) - {"expectedProfile"}:
        raise HTTPException(status_code=422, detail="unsupported_workshop_parameter")
    with _runtime_lease() as (runtime, _view):
        try:
            proposal = SkillWorkshop(runtime).inspect(proposal_id)
        except Exception as error:
            raise HTTPException(status_code=404, detail="proposal_unavailable") from error
        return review_projection(proposal)


@router.get("/workshop/approve/preview/{proposal_id}")
def workshop_approve_preview(proposal_id: str, revision: str, request: Request) -> dict[str, Any]:
    actor = _actor(request)
    with _runtime_lease() as (runtime, view):
        review = _review(SkillWorkshop(runtime), proposal_id, revision)
        nonce = _issue_nonce(actor=actor, context=_route_context(runtime, view), verb="approve",
                             proposal_id=proposal_id, revision=revision)
    return {"review": review, "nonce": nonce, "expiresInSeconds": _NONCE_TTL_SECONDS}


@router.get("/workshop/publish/preview/{proposal_id}")
def workshop_publish_preview(proposal_id: str, revision: str, request: Request) -> dict[str, Any]:
    actor = _actor(request)
    with _runtime_lease() as (runtime, view):
        review = _review(SkillWorkshop(runtime), proposal_id, revision)
        if review.get("publishable") is False:
            raise HTTPException(status_code=409, detail="private_skill_required")
        nonce = _issue_nonce(actor=actor, context=_route_context(runtime, view), verb="publish",
                             proposal_id=proposal_id, revision=revision)
    return {
        "review": review,
        "warning": "Publishing creates a Hermes profile-global skill accessible to profile agents; it is not protected by a PLUR1BUS agent ACL.",
        "nonce": nonce,
        "expiresInSeconds": _NONCE_TTL_SECONDS,
    }


def _run_workshop_action(action: _WorkshopAction, request: Request, verb: str) -> dict[str, Any]:
    _same_origin_confirmation(request, verb)
    actor = _actor(request)
    nonce = request.headers.get("X-Plur1bus-Action-Nonce", "")
    return _commit_workshop_action(action, actor, nonce, verb)


def _commit_workshop_action(action: _WorkshopAction, actor: str, nonce: str, verb: str) -> dict[str, Any]:
    if verb not in {"approve", "publish", "reject", "withdraw"}:
        raise HTTPException(status_code=403, detail="unsupported_workshop_action")
    with _runtime_lease() as (runtime, view):
        context = _route_context(runtime, view)
        _consume_nonce(nonce=nonce, actor=actor, context=context, verb=verb,
                       proposal_id=action.proposal_id, revision=action.revision)
        workshop = SkillWorkshop(runtime)
        try:
            method = getattr(workshop, verb)
            args = (action.proposal_id, action.revision)
            result = method(*args, view.hermes_home) if verb in {"publish", "withdraw"} else method(*args)
        except Exception as error:
            # Do not expose local paths, evidence, or backend details.
            raise HTTPException(status_code=409, detail="workshop_action_rejected") from error
    return {key: value for key, value in result.items() if key not in {"archivePath", "nativeSkill"}}


@router.post("/desktop/workshop/{verb}")
def desktop_workshop_action(verb: str, action: _DesktopWorkshopAction, request: Request) -> dict[str, Any]:
    """Native JSON confirmation over host-authenticated IPC with the same review nonce."""
    actor = _desktop_actor(request)
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(status_code=415, detail="json_required")
    if verb not in {"approve", "publish", "reject", "withdraw"} or action.confirmation != verb:
        raise HTTPException(status_code=403, detail="explicit_confirmation_required")
    return _commit_workshop_action(action, actor, action.nonce, verb)


@router.post("/workshop/approve")
def workshop_approve(action: _WorkshopAction, request: Request) -> dict[str, Any]:
    return _run_workshop_action(action, request, "approve")


@router.post("/workshop/publish")
def workshop_publish(action: _WorkshopAction, request: Request) -> dict[str, Any]:
    return _run_workshop_action(action, request, "publish")


@router.get("/workshop/{verb}/preview/{proposal_id}")
def workshop_remove_preview(verb: str, proposal_id: str, revision: str, request: Request) -> dict[str, Any]:
    """Review rejection or recoverable withdrawal, bound to actor and revision."""
    if verb not in {"reject", "withdraw"}:
        raise HTTPException(status_code=404, detail="unsupported_workshop_action")
    actor = _actor(request)
    with _runtime_lease() as (runtime, view):
        review = _review(SkillWorkshop(runtime), proposal_id, revision)
        nonce = _issue_nonce(actor=actor, context=_route_context(runtime, view), verb=verb,
                             proposal_id=proposal_id, revision=revision)
    return {"review": review, "nonce": nonce, "expiresInSeconds": _NONCE_TTL_SECONDS,
            "warning": "Withdrawal archives only an unchanged PLUR1BUS-generated skill. Manual edits are preserved."
            if verb == "withdraw" else "Reject this proposal and reserve its name against repeated mining."}


@router.post("/workshop/reject")
def workshop_reject(action: _WorkshopAction, request: Request) -> dict[str, Any]:
    return _run_workshop_action(action, request, "reject")


@router.post("/workshop/withdraw")
def workshop_withdraw(action: _WorkshopAction, request: Request) -> dict[str, Any]:
    return _run_workshop_action(action, request, "withdraw")
