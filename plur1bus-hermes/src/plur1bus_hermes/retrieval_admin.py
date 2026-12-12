"""Reviewed retrieval settings and staged migration for native operator surfaces."""
from __future__ import annotations

import hashlib
import json
import math
import re
import shutil
import tempfile
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

from .generation import _atomic_json, _reject_symlink_components
from .namespaces import binding_from_scope, normalize_scope_context, resolve_namespace_routes
from .runtime_lease import exclusive_generation_lease
from .writer_lock import writer_lock
from .validation import ValidationError, safe_agent_id

EMBEDDING_PROVIDERS = ["local-onnx", "local-transformers", "engine-ipc", "openai-compatible", "omlx", "litert-lm"]
RERANKER_PROVIDERS = ["local-transformers", "local-onnx", "openai-compatible", "cohere", "omlx", "disabled"]
IPC_FIELDS = {"stateRoot", "fingerprintId", "pipeMode"}
FIELDS = {"provider", "model", "dimensions", "baseUrl", "apiKeyEnv", "modelDir", "cacheDir",
          "revision", "queryPrefix", "passagePrefix", "license", "licenseAccepted", "localFilesOnly",
          "maxTokens", "batchSize", "dtype", "socketPath"} | IPC_FIELDS


def active_profile_name(home=None) -> str:
    """Resolve the server's profile id using the public Hermes home API."""
    import hermes_constants as host

    home = host.get_hermes_home() if home is None else home
    if resolver := getattr(host, "profile_name_for_home", None):
        return resolver(home) or "custom"
    # Older Hermes installations derive their identity from the profile home.
    path = Path(home).resolve()
    root = host.get_default_hermes_root().resolve()
    if path == root:
        return "default"
    return path.name if path.parent == root / "profiles" else "custom"


def active_runtime_view():
    """Build a read-only view of the dashboard server's active provider route.

    The browser supplies no profile, agent, table, or filesystem value.  Configuration
    resolution deliberately reuses the provider's current read-only merge semantics;
    this keeps a dashboard process scoped with ``HERMES_HOME`` on its own profile.
    """
    from .provider import Plur1busMemoryProvider
    from .generation import effective_generation_config
    from hermes_constants import get_hermes_home

    hermes_home = Path(get_hermes_home()).expanduser()
    profile = active_profile_name(hermes_home)
    # Config resolution is an instance method, but a full provider constructor
    # starts a prefetch executor and shutdown changes process health state.  A
    # bare instance has exactly the read-only fields used by _runtime_config.
    provider = object.__new__(Plur1busMemoryProvider)
    provider._hermes_home = hermes_home
    provider._supplied_config = {}
    # The host passes this exact value as ``agent_identity`` to the provider,
    # including the literal ``default`` and ``custom`` profile identities.
    config = provider._runtime_config(profile)
    agent_id = profile
    aliases = config.get("agentAliases")
    if isinstance(aliases, dict):
        agent_id = str(aliases.get(agent_id, agent_id))
    agent_id = safe_agent_id(agent_id)
    data_dir = Path(str(config.get("dataDir") or "plur1bus")).expanduser()
    if not data_dir.is_absolute():
        data_dir = hermes_home / data_dir
    config = effective_generation_config(data_dir, agent_id, config)
    scope = normalize_scope_context({
        "scopeType": config.get("scopeType"),
        "workspace": config.get("workspaceId") or config.get("workspaceIdentity"),
        "platform": config.get("platform"),
        "user": config.get("userId") or config.get("ownerUserId"),
        "chat": config.get("chatId"),
        "account": config.get("account"),
    })
    binding = binding_from_scope(agent_id, scope)
    writer_route, _ = resolve_namespace_routes(data_dir, agent_id, config)
    return SimpleNamespace(
        profile=profile,
        hermes_home=hermes_home,
        agent_id=agent_id,
        data_dir=data_dir,
        config=config,
        scope_binding=binding,
        _writer_route=writer_route,
    )


def public_config(config: dict) -> dict:
    """Expose editable nonsecret fields only; never return credential-bearing URLs."""
    result = {key: value for key, value in config.items() if key in FIELDS}
    url = str(result.get("baseUrl") or "")
    if url:
        parts = urlsplit(url)
        if parts.username or parts.password or parts.query or parts.fragment:
            result.pop("baseUrl", None)
    return result


def validate_target(kind: str, value: dict) -> dict:
    """Validate an explicit vector space or reranker without network/model loading."""
    if kind not in {"embedding", "reranker"} or not isinstance(value, dict) or set(value) - FIELDS:
        raise ValidationError("invalid retrieval fields")
    result = dict(value)
    choices = EMBEDDING_PROVIDERS if kind == "embedding" else RERANKER_PROVIDERS
    if result.get("provider") not in choices:
        raise ValidationError("unsupported retrieval provider")
    if result["provider"] == "engine-ipc":
        if result.keys() - IPC_FIELDS - {"provider", "model", "dimensions"}:
            raise ValidationError("Engine IPC settings accept only a local endpoint and pinned identity")
    elif IPC_FIELDS & result.keys():
        raise ValidationError("Engine IPC settings require the matching provider")
    if "socketPath" in result and result["provider"] != "litert-lm":
        raise ValidationError("socketPath is only for the shared LiteRT-LM provider")
    for key, item in result.items():
        if key in {"licenseAccepted", "localFilesOnly"}:
            if type(item) is not bool:
                raise ValidationError("invalid retrieval flag")
        elif key in {"dimensions", "maxTokens", "batchSize"}:
            if type(item) is not int or not 1 <= item <= 8192:
                raise ValidationError(f"{key} must be between 1 and 8192")
        elif not isinstance(item, str) or len(item) > 2048 or any(ord(c) < 32 for c in item):
            raise ValidationError("invalid retrieval text")
    if result["provider"] != "disabled" and not str(result.get("model") or "").strip():
        raise ValidationError("model is required")
    if kind == "embedding" and "dimensions" not in result:
        raise ValidationError("dimensions are required")
    if result.get("apiKeyEnv") and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", result["apiKeyEnv"]):
        raise ValidationError("use an environment variable name, not an API key")
    if result.get("baseUrl"):
        if kind == "reranker" and result["provider"] not in {"omlx", "openai-compatible"}:
            raise ValidationError("only compatible endpoint rerankers accept a custom base URL")
        url = urlsplit(result["baseUrl"])
        if (url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password
                or url.query or url.fragment or (url.scheme == "http" and url.hostname not in {"localhost", "127.0.0.1", "::1"})):
            raise ValidationError("use HTTPS or a loopback URL without credentials or query")
    if result["provider"] == "openai-compatible" and not result.get("baseUrl"):
        raise ValidationError("an explicit endpoint is required")
    if "dtype" in result and (kind != "embedding" or result.get("model") != "google/embeddinggemma-2"):
        raise ValidationError("dtype is only configurable for EmbeddingGemma 2")
    if kind == "embedding":
        from .runtime import validate_native_embedding_config
        validate_native_embedding_config(result)
    elif result["provider"] == "local-onnx":
        from .bge_onnx import BgeOnnxError, validate_config
        try:
            validate_config(result)
        except BgeOnnxError as error:
            raise ValidationError(str(error)) from error
    return result


def prepare_reranker_model(target: dict) -> dict:
    """Explicitly fetch/verify a reviewed BGE ONNX directory without activating it."""
    checked = validate_target("reranker", target)
    if checked["provider"] != "local-onnx":
        return {"prepared": True, "activeConfigurationUnchanged": True}
    from .bge_onnx import prepare_model
    prepared = prepare_model(checked["modelDir"])
    return {**prepared, "activeConfigurationUnchanged": True}


def prepare_reranker(view, target: dict, revision: str) -> dict:
    """Prepare and probe a reviewed BGE directory without persisting configuration."""
    checked = validate_target("reranker", target)
    if checked["provider"] != "local-onnx":
        raise ValidationError("only native ONNX rerankers have a separate preparation step")
    with exclusive_generation_lease(view.data_dir), writer_lock(view.data_dir):
        if context_revision(view) != revision:
            raise ValidationError("configuration changed; review again")
        prepared = prepare_reranker_model(checked)
        from .runtime import RerankerBackend
        backend = RerankerBackend(checked, view.hermes_home)
        try:
            ranked = backend._rerank_with(
                checked, "PLUR1BUS configuration probe", [{"content": "PLUR1BUS probe document"}]
            )
        finally:
            backend.close()
        if not ranked or not math.isfinite(float(ranked[0].get("rerankScore", float("nan")))):
            raise ValidationError("reranker model probe returned no finite score")
        return {**prepared, "modelProbePassed": True, "activeConfigurationUnchanged": True}


def config_path(view) -> Path:
    """Resolve only the server-owned profile's configuration, never a request path."""
    home = Path(view.hermes_home).absolute()
    path = home / "plugins" / "plur1bus" / "config.json"
    nested = home / "profiles" / view.profile / "plugins" / "plur1bus" / "config.json"
    _reject_symlink_components(home, nested, message="unsafe profile config")
    if view.profile != "default" and (home / "profiles" / view.profile).is_dir():
        path = nested
    _reject_symlink_components(home, path, message="unsafe profile config")
    return path


def gemma_default_target(view, dtype: str) -> dict:
    """Select an operator-visible model directory under the owning profile."""
    from .embeddinggemma2 import default_config, model_artifacts
    model_artifacts(dtype)
    profile_home = config_path(view).parents[2]
    directory = profile_home / "plur1bus" / "models" / "embeddinggemma-2" / dtype
    return default_config(directory, dtype=dtype)


def shared_litert_target(view) -> dict | None:
    """Return one default socket for the root and all its Hermes profiles."""
    import sys
    from .litert_embedding import target_config

    if sys.platform not in {"darwin", "linux"}:
        return None
    home = Path(view.hermes_home).resolve()
    root = home.parent.parent if home.parent.name == "profiles" else home
    try:
        return target_config(root / "plur1bus" / "litert" / "embed.sock")
    except ValidationError:
        # Long custom roots can configure a shorter socket through the operator CLI.
        return None


def embedding_migration_plan(view, target: dict) -> dict | None:
    """Plan a preserved-source migration, or identify an empty store."""
    from .generation import generation_namespace, read_generation
    from .reembed_staged import plan_staged_reembed

    source = view._writer_route.path
    _reject_symlink_components(view.data_dir.absolute(), source, message="unsafe source database")
    active = read_generation(view.data_dir, view.agent_id, generation_namespace(view.config))
    if source.exists():
        import lancedb
        database = lancedb.connect(str(source))
        if "memories" in database.list_tables().tables:
            table = database.open_table("memories")
            width = getattr(table.schema.field("vector").type, "list_size", None)
            if table.count_rows() or active is not None or width != target["dimensions"]:
                # Keep the original schema even when the populated content is
                # empty. A different width needs a staged Arrow schema.
                return plan_staged_reembed(view.data_dir, view.agent_id, {**view.config, "embedding": target},
                                           allow_empty_schema=True)
    if active is not None:
        raise ValidationError("active generation is missing its memory table")
    return None


def _probe_embedding(view, target: dict) -> None:
    from .reembed_staged import _finite_vector
    from .runtime import EmbeddingBackend

    base = config_path(view).parents[2]
    backend = EmbeddingBackend(target, view.hermes_home, credential_home=base)
    try:
        _finite_vector(backend.embed("PLUR1BUS configuration probe"), target["dimensions"])
        if target["provider"] in {"local-onnx", "engine-ipc", "litert-lm"}:
            _finite_vector(backend.embed("PLUR1BUS configuration probe", purpose="query"), target["dimensions"])
    finally:
        backend.close()


def prepare_embedding(view, target: dict, revision: str) -> dict:
    """Fetch and probe an explicitly selected model without changing configuration."""
    checked = validate_target("embedding", target)
    if context_revision(view) != revision:
        raise ValidationError("configuration changed; review again")
    # Preparation publishes only verified model files and can run while
    # Hermes holds a memory lease. Config and vector changes stay exclusive.
    prepared = {"prepared": True}
    if checked["provider"] == "local-onnx":
        from . import embeddinggemma2, native_onnx
        if checked["model"] == embeddinggemma2.MODEL_ID:
            directory = Path(checked["modelDir"]).expanduser().absolute()
            builtin = gemma_default_target(view, checked.get("dtype", "q8"))
            if directory == Path(builtin["modelDir"]).absolute():
                profile_home = config_path(view).parents[2]
                _reject_symlink_components(profile_home, directory, message="unsafe profile model directory")
                embeddinggemma2.safe_model_path(directory).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        prepared = native_onnx.prepare_model(checked)
    _probe_embedding(view, checked)
    return {**prepared, "modelProbePassed": True, "activeConfigurationUnchanged": True}


def save_empty_embedding(view, target: dict, revision: str, *, backup_key: str | None = None) -> dict:
    """Configure an empty writer after rechecking its state and running a model probe."""
    checked = validate_target("embedding", target)
    with exclusive_generation_lease(view.data_dir), writer_lock(view.data_dir):
        if context_revision(view) != revision or embedding_migration_plan(view, checked) is not None:
            raise ValidationError("configuration or source changed; review again")
        _probe_embedding(view, checked)
        path = config_path(view)
        existed = path.exists()
        original = json.loads(path.read_text(encoding="utf-8")) if existed else {}
        if not isinstance(original, dict):
            raise ValidationError("invalid profile configuration")
        path.parent.mkdir(parents=True, exist_ok=True)
        backup = path.with_name("config.before-embedding-" + (backup_key or revision)[:16] + ".json")
        _reject_symlink_components(Path(view.hermes_home), backup, message="unsafe config backup")
        if not backup.exists():
            _atomic_json(backup, {"existed": existed, "config": original})
        _atomic_json(path, {**original, "embedding": checked, "reranker": view.config.get("reranker", {}),
                            "retrieval": {**original.get("retrieval", {}), "mode": "plur1bus"}})
        return {"saved": True, "restartRequired": True, "backup": str(backup), "memoryMigrationRequired": False}


def context_revision(view) -> str:
    """Pin the effective config, disk config and exact partition for review."""
    path = config_path(view)
    raw = path.read_bytes() if path.exists() else b""
    value = [str(view.hermes_home), view.profile, view.agent_id, str(view._writer_route.path),
             view.scope_binding.as_dict(), view.config, hashlib.sha256(raw).hexdigest()]
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


def save_reranker(view, target: dict, revision: str) -> dict:
    """Back up and atomically save one profile override while all runtimes are stopped."""
    target = validate_target("reranker", target)
    with exclusive_generation_lease(view.data_dir), writer_lock(view.data_dir):
        if context_revision(view) != revision:
            raise ValidationError("configuration changed; review again")
        if target["provider"] != "disabled":
            from .runtime import RerankerBackend
            # The public rerank method deliberately fails open; settings must
            # instead fail closed when this explicit synthetic smoke test fails.
            backend = RerankerBackend(target, view.hermes_home)
            try:
                ranked = backend._rerank_with(target, "test", [{"content": "test"}])
            finally:
                backend.close()
            if not ranked or not math.isfinite(float(ranked[0].get("rerankScore", float("nan")))):
                raise ValidationError("reranker smoke test returned no finite score")
        path = config_path(view)
        had_config = path.exists()
        original = json.loads(path.read_text()) if had_config else {}
        if not isinstance(original, dict):
            raise ValidationError("invalid profile config")
        path.parent.mkdir(parents=True, exist_ok=True)
        if had_config:
            backup = path.with_name("config.before-reranker-" + revision[:16] + ".json")
            _reject_symlink_components(Path(view.hermes_home), backup, message="unsafe backup")
            if not backup.exists():
                _atomic_json(backup, original)
        # Keep the effective vector space when opting out of central routing.
        updated = {**original, "embedding": view.config["embedding"], "reranker": target,
                   "retrieval": {**original.get("retrieval", {}), "mode": "plur1bus"}}
        _atomic_json(path, updated)
        return {"saved": True, "restartRequired": True, "backup": had_config}


def stage_embedding(view, target: dict, plan: dict, progress, *, revision: str | None = None) -> dict:
    """Snapshot the source, re-embed into a separate table, then verify all metadata."""
    from .reembed_staged import apply_staged_reembed, _validate_plan
    from .generation import _validate_complete
    # Resolve credentials against the same profile as the configuration probe.
    config = {**view.config, "embedding": target, "hermesHome": config_path(view).parents[2]}
    with exclusive_generation_lease(view.data_dir), writer_lock(view.data_dir):
        if revision is not None and context_revision(view) != revision:
            raise ValidationError("configuration changed; review again")
        source, _ = _validate_plan(plan, view.data_dir, view.agent_id, config, None)
        backup_root = Path(view.data_dir).resolve() / "state" / view.agent_id / "retrieval-backups"
        _reject_symlink_components(Path(view.data_dir).resolve(), backup_root, message="unsafe backup path")
        backup_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        # A fresh complete copy precedes any staging writes. Failed copies are
        # retained for inspection and are never represented as complete backups.
        for item in source.rglob("*"):
            if item.is_symlink():
                raise ValidationError("source backup contains a symlink")
        backup = Path(tempfile.mkdtemp(prefix=plan["planId"] + "-", dir=backup_root))
        shutil.copytree(source, backup / "database")
        _atomic_json(backup / "snapshot.json", {"plan": plan, "complete": True})
        while True:
            result = apply_staged_reembed(plan, view.data_dir, view.agent_id, config, batch_size=100)
            progress({"cursor": result["cursor"], "cards": result["cards"]})
            if result["completion"] == "staged":
                break
        _validate_complete(plan, view.data_dir, view.agent_id, config, None)
        return {"validated": True, "active": False, "cards": result["cards"], "backup": True}
