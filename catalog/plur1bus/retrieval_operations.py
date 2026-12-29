"""Profile-bound model preparation, review and staged migration operations."""
from __future__ import annotations

import hashlib
import re
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

_NONCE_TTL_SECONDS = 300
_nonce_lock = threading.Lock()
_retrieval_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="plur1bus-retrieval")
_retrieval_reviews: dict[str, dict[str, Any]] = {}
_retrieval_jobs: dict[str, dict[str, Any]] = {}


class RetrievalError(ValueError):
    def __init__(self, status, code):
        super().__init__(code)
        self.status = status


def _owned(job, view, actor):
    return (job.get("actor") == actor and job.get("profile") == view.profile
            and job.get("home") == str(view.hermes_home) and job.get("agent") == view.agent_id)


def retrieval_options(view, actor) -> dict[str, Any]:
    """Return editable, secret-free settings for the authenticated current profile."""
    from sys import platform
    from .retrieval_admin import (public_config, gemma_default_target, shared_litert_target,
                                  EMBEDDING_PROVIDERS, RERANKER_PROVIDERS)
    from .reranker_settings import public_presets
    litert = shared_litert_target(view)
    return {**public_presets(view), "embedding": public_config(view.config.get("embedding", {})),
            "reranker": public_config(view.config.get("reranker", {})),
            "embeddingProviders": [provider for provider in EMBEDDING_PROVIDERS if provider != "litert-lm" or litert],
            "rerankerProviders": RERANKER_PROVIDERS, "sharedLitert": litert,
            "embeddingGemma2": {dtype: gemma_default_target(view, dtype) for dtype in ("q8", "q4", "fp32")},
            "engineIpcWindows": platform == "win32",
            "readOnly": actor == "hosted:read-only"}


def retrieval_preview(view, actor, *, kind, target, job_id="") -> dict[str, Any]:
    """Pin an explicit target and scope; preview does not load models or write data."""
    from .retrieval_admin import (context_revision, embedding_migration_plan, validate_target,
                                 embedding_credential_effect, config_path)
    revision = context_revision(view)
    effect = "none"
    try:
        if kind == "activate":
            with _nonce_lock:
                job = _retrieval_jobs.get(job_id)
                if (not job or not _owned(job, view, actor) or job["revision"] != revision
                        or job["kind"] != "embedding" or not job["plan"] or job["status"] != "done"):
                    raise RetrievalError(409, "reviewed_stage_required")
                target, plan = job["target"], job["plan"]
        else:
            target = validate_target(kind.removesuffix("-prepare"), target)
            if kind == "reranker":
                from .reranker_settings import reviewed_target
                effect = reviewed_target(view, target)[3]
            if kind == "embedding":
                effect = embedding_credential_effect(view, target)
            if kind == "embedding-prepare" and target["provider"] != "local-onnx":
                raise RetrievalError(422, "only_local_onnx_is_prepared")
            plan = embedding_migration_plan(view, target) if kind == "embedding" else None
        progress = None
        if plan:
            from .reembed_staged import staged_reembed_progress
            progress = staged_reembed_progress(plan, view.data_dir, view.agent_id,
                {**view.config, "embedding": target, "hermesHome": config_path(view).parents[2]})
            if kind == "activate" and progress["completion"] != "staged":
                raise RetrievalError(409, "reviewed_stage_required")
        nonce = secrets.token_urlsafe(32)
        with _nonce_lock:
            now = time.monotonic()
            for key in list(_retrieval_reviews):
                if _retrieval_reviews[key]["expires"] < now:
                    del _retrieval_reviews[key]
            if len(_retrieval_reviews) >= 32:
                raise RetrievalError(429, "too_many_reviews")
            _retrieval_reviews[nonce] = {"actor": actor, "revision": revision, "target": target,
                "plan": plan, "kind": kind, "expires": now + _NONCE_TTL_SECONDS,
                "profile": view.profile, "home": str(view.hermes_home), "agent": view.agent_id}
        return {"nonce": nonce, "kind": kind, "profile": view.profile, "agentId": view.agent_id,
                "target": target, "credentialEffect": effect, "progress": progress,
                "cards": plan["sourceCards"] if plan else (0 if kind == "embedding" else None),
                "planId": plan["planId"] if plan else None,
                "vectorBytes": plan["sourceCards"] * target["dimensions"] * 4 if plan else None,
                "requiresStoppedRuntimes": kind != "embedding-prepare",
                "externalData": target.get("provider") in {"openai-compatible", "omlx", "cohere"}}
    except RetrievalError:
        raise
    except Exception as error:
        raise RetrievalError(422, "retrieval_preview_invalid_check_target_and_source") from error


def _run_retrieval_job(identifier: str, view: Any) -> None:
    """Run once; status polling never retries a mutation."""
    from .retrieval_admin import (context_revision, prepare_embedding, prepare_reranker, save_empty_embedding,
                                                 save_reranker, stage_embedding)
    from .generation import activate_staged_generation
    from .reembed_staged import ReembedProviderPause
    with _nonce_lock:
        job = _retrieval_jobs[identifier]
        job["status"] = "running"
    def progress(value):
        with _nonce_lock:
            job["progress"] = value
    try:
        if context_revision(view) != job["revision"]:
            raise ValueError("review context changed")
        if job["kind"] == "reranker":
            result = save_reranker(view, job["target"], job["revision"])
        elif job["kind"] == "reranker-prepare":
            # The view is already bound by Hermes to the active profile.  Do
            # not reconstruct a root/profile pair here: a profile-local home
            # must remain profile-local throughout preparation and probing.
            result = prepare_reranker(view, job["target"], job["revision"])
        elif job["kind"] == "embedding-prepare":
            result = prepare_embedding(view, job["target"], job["revision"])
        elif job["kind"] == "embedding":
            if job["plan"] is None:
                result = save_empty_embedding(view, job["target"], job["revision"])
            else:
                result = stage_embedding(view, job["target"], job["plan"], progress, revision=job["revision"])
        else:
            from .retrieval_backup import require_verified_backup
            result = activate_staged_generation(job["plan"], view.data_dir, view.agent_id,
                {**view.config, "embedding": job["target"]}, approved_plan_id=job["plan"]["planId"],
                verify_backup=lambda: require_verified_backup(view, job["plan"]))
            result = {"activated": result["activated"], "restartRequired": True}
        with _nonce_lock:
            job.update(status="done", result=result)
    except ReembedProviderPause as pause:
        with _nonce_lock:
            job.update(status="failed", error="provider_paused", progress={
                "pauseKind": pause.kind, "cursor": pause.cursor, "cards": pause.cards,
                "retryAfterMs": pause.retry_after_ms})
    except Exception as error:
        # Fixed codes only: inference exceptions may contain keys or memory text.
        code = "runtime_active" if "runtime lease" in str(error) else "retrieval_job_failed"
        with _nonce_lock:
            job.update(status="failed", error=code)


def retrieval_commit(view, actor, *, nonce, confirmation) -> dict[str, Any]:
    from .retrieval_admin import context_revision
    revision = context_revision(view)
    with _nonce_lock:
        review = _retrieval_reviews.get(nonce)
        if (not review or not _owned(review, view, actor) or review["revision"] != revision
                or review["kind"] != confirmation or review["expires"] < time.monotonic()):
            raise RetrievalError(409, "retrieval_review_expired_or_changed")
        if any(job["status"] in {"queued", "running"} for job in _retrieval_jobs.values()):
            raise RetrievalError(409, "retrieval_job_already_running")
        del _retrieval_reviews[nonce]
        # Retain a bounded number of completed jobs for activation reviews.
        if len(_retrieval_jobs) >= 32:
            del _retrieval_jobs[next(iter(_retrieval_jobs))]
        identifier = secrets.token_urlsafe(24)
        _retrieval_jobs[identifier] = {**review, "status": "queued", "profile": view.profile,
                                      "home": str(view.hermes_home)}
        _retrieval_executor.submit(_run_retrieval_job, identifier, view)
    return {"job": identifier, "status": "queued"}


def retrieval_jobs(view, actor) -> dict[str, Any]:
    """Recover the latest in-process job after navigation or a lost commit response."""
    with _nonce_lock:
        matches = [{"id": identifier, **{key: job[key] for key in ("kind", "status", "progress", "result", "error") if key in job}}
                   for identifier, job in _retrieval_jobs.items()
                   if _owned(job, view, actor)]
        return {"jobs": matches[-1:]}


def retrieval_job(view, actor, identifier) -> dict[str, Any]:
    with _nonce_lock:
        job = _retrieval_jobs.get(identifier)
        if not job or not _owned(job, view, actor):
            raise RetrievalError(404, "retrieval_job_not_found")
        return {key: job[key] for key in ("kind", "status", "progress", "result", "error") if key in job}



def local_retrieval_rpc(params, *, session_id=None):
    """Use Hermes session control for server-pinned, local EmbeddingGemma models only."""
    from .retrieval_admin import gemma_default_target, shared_litert_target
    from .settings_admin import rpc_profile_view

    fields = set(params) - {"profile"}
    common = {"expectedProfile", "action", "client"}
    actions = {
        "options": set(), "jobs": set(), "job": {"job"},
        "preview": {"kind", "modelVariant", "dimensions"}, "activate": {"job"},
        "commit": {"nonce", "confirmation"},
    }
    action = params.get("action")
    client = params.get("client")
    if (session_id or not isinstance(action, str) or action not in actions
            or fields != common | actions[action] or not isinstance(client, str)
            or not re.fullmatch(r"[a-f0-9]{32}", client)):
        raise ValueError("Invalid PLUR1BUS local retrieval request.")
    view = rpc_profile_view(params)
    actor = "local-model:" + hashlib.sha256(client.encode()).hexdigest()
    if action == "options":
        return {**retrieval_options(view, actor), "profile": view.profile, "profileBinding": 1,
                "localModelOnly": True, "readOnly": False}
    if action == "jobs":
        return retrieval_jobs(view, actor)
    if action in ("job", "activate"):
        identifier = params["job"]
        if not isinstance(identifier, str) or not re.fullmatch(r"[A-Za-z0-9_-]{20,128}", identifier):
            raise ValueError("Invalid PLUR1BUS retrieval job.")
        if action == "activate":
            return retrieval_preview(view, actor, kind="activate", target={}, job_id=identifier)
        return retrieval_job(view, actor, identifier)
    if action == "commit":
        nonce, confirmation = params["nonce"], params["confirmation"]
        if (confirmation not in ("embedding-prepare", "embedding", "activate")
                or not isinstance(nonce, str) or not re.fullmatch(r"[A-Za-z0-9_-]{20,128}", nonce)):
            raise ValueError("Invalid PLUR1BUS retrieval review.")
        return retrieval_commit(view, actor, nonce=nonce, confirmation=confirmation)
    variant, kind, dimensions = params["modelVariant"], params["kind"], params["dimensions"]
    if (not isinstance(variant, str) or variant not in ("q8", "q4", "fp32", "litert-lm")
            or kind not in ("embedding", "embedding-prepare") or type(dimensions) is not int
            or dimensions not in (128, 256, 512, 768)):
        raise ValueError("Only pinned local EmbeddingGemma 2 variants are available on this route.")
    if variant == "litert-lm":
        target = shared_litert_target(view)
        if kind != "embedding" or target is None:
            raise ValueError("The shared LiteRT-LM service must be set up locally first.")
    else:
        target = gemma_default_target(view, variant)
    target = {**target, "dimensions": dimensions}
    # Native operators can select any supported width while keeping the model path pinned.
    return retrieval_preview(view, actor, kind=kind, target=target)
