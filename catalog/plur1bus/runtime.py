"""Local PLUR1BUS storage, embedding, and reranking runtime for Hermes."""

from __future__ import annotations

import base64
import binascii
import hashlib
import http.client
import io
import json
from html import escape
import copy
import logging
import math
import os
from .file_io import replace_file, sync_parent
import socket
import struct
import threading
import time
import urllib.request
from urllib.parse import SplitResult, urlsplit
import uuid
import weakref
from collections.abc import Mapping
from contextlib import contextmanager
from concurrent.futures import Future, wait, TimeoutError as FutureTimeout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .cache import EmbeddingCache
from .embedding_text import RAW, configured_text_mode, prepare_embedding_query, prepare_embedding_text
from . import lexical_arm
from .chunking import capture_options, capture_rows
from .experience import ExperienceGate
from .credentials import profile_secret
from .critical import can_use_for_automation, critical_recall_clause, is_withheld_from_recall
from .memory_kind import exclude_wiki, memory_card, memory_clause, wiki_entry
from .evidence_scope import consistent_owner
from .decision_endpoint import _address_kind, endpoint_for
from .domain import Plur1busDomain
from .feature_profiles import parity_feature_enabled
from .epistemic import (
    decide_epistemic_status_for_capture,
    epistemic_recall_where_clause,
    ensure_epistemic_cutoff,
    is_missing_epistemic_status_column_error,
    is_recallable_epistemic,
)
from .inject_budget import apply_global_inject_budget, trim_memory_items
from .recall_origins import (
    CHRONOLOGICAL_SCOPE_NOTE, VOLATILE_STATE_NOTE, annotate_volatile_state,
    additional_recall_rows, chronological_display_order, created_at_label, merge_turn_parts, prefer_whole_rows,
    query_matched_excerpt, recall_text, relative_time_note,
)
from .recall_phases import RecallPhases
from .recall_quality import apply_stale_assistant_weighting
from .scope_arm import find_scope_candidates, reserve_scope_slots
from .feature_profiles import targeted_recall_arm
from .adaptive_width import recall_group, select_recall_width
from .recall_neighbors import find_recall_neighbors
from .read_versions import newest_rows, search_unique_page
from .llm_cache import LlmResultCache
from .semantic_input import prepare_semantic_input
from .namespaces import (
    binding_from_scope,
    legacy_agent_private_scope_key,
    normalize_scope_context,
    resolve_namespace_routes,
    scope_where_clause,
)
from .shared_pools import (
    SharedPoolStore,
    SharedPrincipal,
)
from .query_refinement import conversation_recall_range as parse_temporal_range
from .query_refinement import (
    fallback_keywords,
    fallback_rank,
    query_echo_matcher,
    refine_query,
    shorten_automatic_query,
)
from .llm_backend import InternalLlmBackend
from .validation import ValidationError, safe_agent_id, safe_memory_id, resolve_inside
from .valid_time import (
    has_disjoint_validity_windows,
    is_entry_live,
    is_entry_valid_at,
    is_missing_validity_column_error,
    normalize_timestamp,
    normalize_validity_window,
    validity_label,
    validity_where_clause,
    within_edit_lifetime,
)
from .runtime_scheduler import AdmissionRejected, BoundedExecutor
from .durable_merge import build_proposal, persist_proposal
from .writer_lock import serialized_memory_write
from .turn_identity import (
    canonical_capture_id,
    canonical_captured_at,
    mint_capture_identity,
    turn_record_id,
)
from .capture_journal import receipt_path

from . import file_lock as fcntl


def _utcnow() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


OMLX_BASE_URL = "http://127.0.0.1:8000/v1"

_JINA_V3_MODEL = "jinaai/jina-embeddings-v3"
_JINA_V3_MATRYOSHKA_DIMENSIONS = frozenset({32, 64, 128, 256, 512, 768, 1024})

LOGGER = logging.getLogger(__name__)

# Keep Torch single-flight across model instances AND across the per-profile
# copies of this plugin (Hermes imports it once per profile home): one
# process-wide lock (torch_lock.py) for loading and for inference, or MPS
# aborts the gateway process.
from .torch_lock import TORCH_LOCK as _TORCH_INFERENCE_LOCK

# Mirror of upstream PLUR1BUS MAX_POSTPROCESSING_RETRIES (7.2.1 parity).
MAX_CAPTURE_RETRIES = 5

_CAPTURE_SCOPE_STRING_COLUMNS = (
    "scopeType",
    "ownerKey",
    "workspaceIdentity",
    "ownerPlatform",
    "ownerUser",
    "chatScope",
)

_ACL_BINDING_STRING_COLUMNS = (
    "agentId",
    "scopeType",
    "workspace",
    "workspaceIdentity",
    "platform",
    "user",
    "userId",
    "chat",
    "chatId",
    "account",
    "ownerKey",
    "scopeKey",
)


_RETRIEVAL_LOOPBACK = {"localhost", "127.0.0.1", "::1"}


def _retrieval_endpoint(url: str) -> SplitResult:
    """Apply the shared address exclusions and Hermes' stricter HTTP loopback policy."""
    try:
        # Reuse only the origin policy. The provider owns its exact API path.
        endpoint_for(url)
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        authority = f"[{host}]" if ":" in host else host
        if parsed.port is not None:
            authority += f":{parsed.port}"
        if parsed.netloc.lower() != authority or (parsed.scheme == "http" and host not in _RETRIEVAL_LOOPBACK):
            raise ValueError("unapproved retrieval origin")
    except ValueError:
        raise ValidationError("use an HTTPS retrieval endpoint or a loopback HTTP URL without credentials or query") from None
    return parsed


class RetrievalHTTPError(OSError):
    """Carry only safe retry information from a failed model request."""

    def __init__(self, response):
        super().__init__("retrieval HTTP request refused")
        self.status_code = response.status
        self.headers = {k.lower(): v for k, v in response.getheaders()
                        if k.lower() in {"retry-after", "retry-after-ms"} and len(v) <= 128}


@contextmanager
def _open_retrieval(request: urllib.request.Request, *, timeout: float):
    """POST once to the checked host. Direct connections use no environment proxy or redirect handler."""
    parsed = _retrieval_endpoint(request.full_url)
    cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    connection = cls(parsed.hostname, parsed.port, timeout=timeout)
    deadline = time.monotonic() + timeout
    records = socket.getaddrinfo(connection.host, connection.port, type=socket.SOCK_STREAM)
    if not records:
        raise OSError("retrieval host unavailable")
    try:
        for *_, address in records:
            loopback, _ = _address_kind(address[0])
            if parsed.hostname in _RETRIEVAL_LOOPBACK and not loopback:
                raise ValueError("non-loopback resolution")
    except ValueError:
        raise ValidationError("retrieval address is not allowed") from None

    def connect_checked(_address, _timeout, _source_address):
        # Pin the numeric destination while retaining the original Host and TLS
        # server name. Only connection establishment may try another address.
        for index, (*_, address) in enumerate(records):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            try:
                return socket.create_connection((address[0], connection.port), timeout=remaining)
            except OSError:
                if index == len(records) - 1:
                    raise
                LOGGER.debug("Retrieval connection failed, trying the next checked address")

    connection._create_connection = connect_checked
    timer = None
    try:
        connection.connect()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        # Read timeouts alone reset on each byte. Enforce one absolute deadline
        # across headers and body, even when the peer sends trickles forever.
        transport = connection.sock
        transport.settimeout(remaining)
        def expire():
            try:
                transport.shutdown(socket.SHUT_RDWR)
            except OSError:
                LOGGER.debug("retrieval transport already closed at deadline")
        timer = threading.Timer(remaining, expire)
        timer.daemon = True
        timer.start()
        connection.request("POST", parsed.path, body=request.data, headers=dict(request.header_items()))
        with connection.getresponse() as response:
            if not 200 <= response.status < 300:
                raise RetrievalHTTPError(response)
            limit = 32 * 1024 * 1024
            expected = response.length
            if expected is not None and expected > limit:
                raise OSError("retrieval response too large")
            body = response.read(limit + 1)
            if time.monotonic() >= deadline:
                raise TimeoutError("retrieval request deadline reached")
            if len(body) > limit or expected is not None and len(body) != expected:
                raise OSError("retrieval response length invalid")
            timer.cancel()
            with io.BytesIO(body) as stream:
                yield stream
    finally:
        if timer is not None:
            timer.cancel()
        connection.close()


def _omlx_config(config: dict[str, Any]) -> dict[str, Any]:
    """Apply safe local oMLX defaults without persisting a credential."""
    base_url = str(config.get("baseUrl") or OMLX_BASE_URL)
    local_default = config.get("provider") == "omlx" and base_url.rstrip("/") == OMLX_BASE_URL
    return {
        **config,
        "baseUrl": base_url,
        "apiKeyEnv": str(config.get("apiKeyEnv") or ("OMLX_API_KEY" if local_default else "")),
    }


def _embedding_timeout_seconds(config: Mapping[str, Any]) -> float:
    """Honor upstream millisecond timeout and the legacy Hermes seconds alias."""
    try:
        if "requestTimeoutMs" in config:
            value = float(config["requestTimeoutMs"])
            return math.floor(value) / 1000 if math.isfinite(value) and value >= 1000 else 15.0
        value = float(config.get("timeoutSeconds", 15))
        return value if math.isfinite(value) and value > 0 else 15.0
    except (TypeError, ValueError, OverflowError):
        return 15.0


def _request_json(url: str, payload: dict[str, Any], config: dict[str, Any], *, hermes_home: Path) -> dict[str, Any]:
    """Post an OpenAI-compatible request and return its JSON response."""
    _retrieval_endpoint(url)
    key = profile_secret(str(config["apiKeyEnv"]), hermes_home) or str(config.get("apiKey", ""))
    if not key and url.startswith("http://127.0.0.1:"):
        key = "local"
    if not key:
        raise RuntimeError("oMLX API key is not configured")
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {key}",
            "x-api-key": key,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with _open_retrieval(request, timeout=_embedding_timeout_seconds(config)) as response:
            loaded = json.loads(response.read().decode("utf-8"))
    except (OSError, http.client.HTTPException):
        raise RuntimeError("oMLX request failed") from None
    if not isinstance(loaded, dict):
        raise RuntimeError("oMLX returned an invalid response")
    return loaded


def validate_native_embedding_config(config: Mapping[str, Any]) -> None:
    """Reject pinned-model drift and mixed IPC vector spaces before cache hits."""
    from .native_onnx import NativeOnnxConfigError, is_pinned_model, validate_config
    provider = config.get("provider", "local-transformers")
    fallback = config.get("fallback")
    if provider == "local-onnx":
        if fallback:
            raise ValidationError("local-onnx embeddings cannot mix fallback vector spaces")
        try:
            validate_config(config)
        except NativeOnnxConfigError as error:
            raise ValidationError(str(error)) from error
    elif provider == "engine-ipc":
        from .embedding_ipc import validate_ipc_config
        if fallback or config.get("fallbackProvider"):
            raise ValidationError("Engine IPC embeddings cannot mix fallback vector spaces")
        try:
            validate_ipc_config(config)
        except (ValueError, RuntimeError) as error:
            raise ValidationError(str(error)) from error
    elif provider == "litert-lm":
        from .litert_embedding import validate_config as validate_litert
        validate_litert(config)
    elif is_pinned_model(config.get("model")):
        raise ValidationError("Jina v5 Nano and EmbeddingGemma 2 require a supported pinned provider")
    if isinstance(fallback, Mapping) and (
        fallback.get("provider") in {"local-onnx", "engine-ipc", "litert-lm"}
        or is_pinned_model(fallback.get("model"))
    ):
        raise ValidationError("Pinned ONNX, LiteRT-LM and Engine IPC providers cannot be automatic embedding fallbacks")


class EmbeddingBackend:
    """Embedding backend with a dimension-checked local failure fallback."""

    def __init__(self, config: dict[str, Any], hermes_home: Path, *, credential_home: str | Path | None = None) -> None:
        self.config = config
        self.hermes_home = hermes_home
        self._credential_home = Path(credential_home) if credential_home else hermes_home
        self._models: dict[str, Any] = {}
        self._lock = threading.RLock()
        try:
            self._cache = EmbeddingCache(config, hermes_home)
        except Exception as error:
            # The cache is never authoritative.  In particular, a damaged
            # SQLite cache must not stop embedding/capture from starting.
            LOGGER.warning("embedding cache persistence disabled: %s", type(error).__name__)
            self._cache = EmbeddingCache({**config, "cachePersist": False}, hermes_home)

    def embed(self, text: str, *, purpose: str = "passage") -> list[float]:
        return self.embed_many([text], purpose=purpose)[0]

    def embed_media(self, kind: str, data: bytes) -> list[float]:
        """Embed explicitly supplied media via this profile's shared LiteRT-LM route."""
        if self.config.get("provider") != "litert-lm":
            raise ValidationError("media embeddings require the selected shared LiteRT-LM provider")
        from .litert_embedding import LiteRTEmbedding
        return LiteRTEmbedding(self.config).embed_media(kind, data)

    def _fallback_vectors(self, primary_error, texts, purpose):
        """A remote replacement must declare its own access to the same vector space."""
        fallback = self.config.get("fallback")
        if not isinstance(fallback, dict) or self.config.get("guardOwnEndpoint"):
            raise primary_error
        fallback = dict(fallback)
        if fallback.get("provider") in {"openai-compatible", "omlx"}:
            for field in ("model", "dimensions", "queryInstruction", "encodingFormat"):
                if field in self.config:
                    if field in fallback and fallback[field] != self.config[field]:
                        raise primary_error
                    fallback[field] = self.config[field]
            if not fallback.get("apiKey") and not fallback.get("apiKeyEnv"):
                fallback["apiKeyEnv"] = "PLUR1BUS_EMBEDDING_FALLBACK_API_KEY"
        try:
            vectors = [self._embed_with(fallback, text, purpose=purpose) for text in texts]
        except Exception as fallback_error:
            raise primary_error from fallback_error
        primary_dimensions = self.config.get("dimensions")
        if primary_dimensions is not None and any(len(vector) != int(primary_dimensions) for vector in vectors):
            raise ValidationError("embedding fallback returned incompatible dimensions")
        return vectors

    def _embed_one_uncached(self, text: str, *, purpose: str) -> list[float]:
        try:
            return self._embed_with(self.config, text, purpose=purpose)
        except Exception as primary_error:
            return self._fallback_vectors(primary_error, [text], purpose)[0]

    def embed_many(self, texts: list[str], *, purpose: str = "passage") -> list[list[float]]:
        """Embed a batch through oMLX when possible, preserving input order.

        ``purpose`` must be "query" for a search string and "passage" for
        stored text. Qwen3-Embedding is trained asymmetrically — a query
        carries an instruction, a passage does not — so passing the wrong
        value here silently degrades recall rather than raising: a query sent
        as "passage" still returns a vector, just one that embeds it as more
        stored text instead of a question. Measured on real memories, this was
        the difference between the answering document ranking 347th and 1st.
        """
        if purpose not in {"query", "passage"}:
            raise ValidationError("embedding purpose must be query or passage")
        validate_native_embedding_config(self.config)
        if not texts:
            return []
        if len(texts) == 1:
            return [self._cache.get_or_compute(
                texts[0], lambda: self._embed_one_uncached(texts[0], purpose=purpose), purpose,
            )]
        def compute_many(missing_texts):
            if self.config.get("provider") == "engine-ipc":
                return self._ipc_encoder(self.config).embed_many(missing_texts, purpose=purpose)
            if self.config.get("provider") != "omlx":
                return [self._embed_one_uncached(text, purpose=purpose) for text in missing_texts]
            try:
                return self._embed_omlx_many(self.config, missing_texts, purpose=purpose)
            except Exception as primary_error:
                return self._fallback_vectors(primary_error, missing_texts, purpose)
        return self._cache.get_or_compute_many(texts, compute_many, purpose)

    def close(self) -> None:
        """Release loaded local models and persistent cache handles."""
        with self._lock:
            for model in self._models.values():
                if callable(getattr(model, "close", None)):
                    model.close()
            self._models.clear()
        self._cache.close()

    def _ipc_encoder(self, config):
        from .embedding_ipc import EngineIpcEmbedding

        key = "engine-ipc:" + json.dumps(config, sort_keys=True)
        with self._lock:
            client = self._models.get(key)
            if client is None:
                client = EngineIpcEmbedding(config)
                self._models[key] = client
            return client

    def _embed_with(self, config: dict[str, Any], text: str, *, purpose: str) -> list[float]:
        provider = config.get("provider", "local-transformers")
        validate_native_embedding_config(config)
        if provider == "local-onnx":
            from .native_onnx import encoder as create_encoder
            key = "local-onnx:" + json.dumps(config, sort_keys=True)
            # Tokenizer/session lifecycle is serialized; migration stays one
            # bounded input at a time, never an unbounded ONNX batch.
            with self._lock:
                encoder = self._models.get(key)
                if encoder is None:
                    encoder = create_encoder(config)
                    self._models[key] = encoder
                return encoder.embed(text, purpose=purpose)
        if provider == "engine-ipc":
            return self._ipc_encoder(config).embed(text, purpose=purpose)
        if provider == "litert-lm":
            from .litert_embedding import LiteRTEmbedding
            return LiteRTEmbedding(config).embed(text, purpose=purpose)
        if provider == "local-transformers":
            return self._embed_local(config, text, purpose=purpose)
        if provider == "omlx":
            return self._embed_omlx(config, text, purpose=purpose)
        if provider == "openai-compatible":
            return self._embed_remote(config, text, purpose=purpose)
        raise ValidationError(f"unsupported embedding provider: {provider}")

    def _embed_local(self, config: dict[str, Any], text: str, *, purpose: str) -> list[float]:
        model_name = str(config.get("model", "intfloat/multilingual-e5-base"))
        if model_name == _JINA_V3_MODEL:
            return self._embed_local_jina_v3(config, text, purpose=purpose)
        try:
            from sentence_transformers import SentenceTransformer
        except ImportError as error:
            raise RuntimeError("local embeddings require sentence-transformers") from error
        cache_dir = Path(str(config.get("cacheDir") or self.hermes_home / "plur1bus" / "models"))
        model_key = json.dumps([model_name, str(cache_dir), config.get("revision"), config.get("localFilesOnly") is True])
        with self._lock:
            model = self._models.get(model_key)
            if model is None:
                options = {}
                if "revision" in config:
                    options["revision"] = config["revision"]
                if "localFilesOnly" in config:
                    options["local_files_only"] = config["localFilesOnly"] is True
                with _TORCH_INFERENCE_LOCK:   # loading puts weights on the device (MPS)
                    model = SentenceTransformer(model_name, cache_folder=str(cache_dir), **options)
                self._models[model_key] = model
        # e5-family models are asymmetric like Qwen3: "query: " on questions,
        # "passage: " on stored text. Applying the query prefix to everything
        # was the local-provider half of the same bug fixed for omlx below.
        prefix = str(config.get("queryPrefix" if purpose == "query" else "passagePrefix",
                                 "query: " if purpose == "query" else "passage: "))
        with _TORCH_INFERENCE_LOCK:
            vector = model.encode(prefix + text, normalize_embeddings=True)
        result = [float(value) for value in vector.tolist()]
        expected = int(config.get("dimensions", len(result)))
        if len(result) != expected:
            raise ValidationError(f"embedding dimensions mismatch: expected {expected}, got {len(result)}")
        return result

    def _embed_local_jina_v3(
        self, config: dict[str, Any], text: str, *, purpose: str
    ) -> list[float]:
        """Fail closed until every Jina v3 remote-code dependency is pinned."""
        if config.get("acceptNonCommercialLicense") is not True:
            raise RuntimeError(
                "jinaai/jina-embeddings-v3 requires explicit acceptance of its "
                "CC-BY-NC-4.0 license before local use"
            )
        dimensions = int(config.get("dimensions", 1024))
        if dimensions not in _JINA_V3_MATRYOSHKA_DIMENSIONS:
            raise ValidationError(
                "jinaai/jina-embeddings-v3 dimensions must be one of "
                "32, 64, 128, 256, 512, 768, 1024"
            )
        raise RuntimeError(
            "jinaai/jina-embeddings-v3 local loading is unsupported: its pinned "
            "model revision delegates remote code to a separately versioned repository "
            "that has not been independently audited and pinned"
        )

    def _embed_remote(self, config: dict[str, Any], text: str, *, purpose: str) -> list[float]:
        base_url = str(config.get("baseUrl") or "https://api.openai.com/v1").rstrip("/")
        endpoint = _retrieval_endpoint(base_url)
        key = str(config.get("apiKey") or "")
        if not key:
            name = str(config.get("apiKeyEnv") or "PLUR1BUS_EMBEDDING_API_KEY")
            key = profile_secret(name, self._credential_home)
        if not key:
            raise RuntimeError("remote embedding API key is not configured")
        native = (endpoint.scheme == "https" and endpoint.hostname == "api.openai.com"
                  and endpoint.port in (None, 443) and endpoint.username is None and not endpoint.query
                  and not endpoint.fragment)
        encoding = "base64" if native and config.get("encodingFormat") == "base64" else "float"
        body = {"model": config["model"], "input": text, "encoding_format": encoding}
        # OpenAI v3 models support requested dimensions; other compatible
        # servers are probed by validating their actual vector below.
        if config["model"] in {"text-embedding-3-small", "text-embedding-3-large"} and "dimensions" in config:
            width = int(config["dimensions"])
            maximum = 1536 if config["model"] == "text-embedding-3-small" else 3072
            if width < 1 or width > maximum:
                raise ValidationError("invalid dimensions for OpenAI embedding model")
            body["dimensions"] = width
        instruction = config.get("queryInstruction")
        if purpose == "query" and instruction:
            body["instruction"] = instruction
        request = urllib.request.Request(
            f"{base_url}/embeddings",
            data=json.dumps(body).encode("utf-8"),
            headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with _open_retrieval(request, timeout=_embedding_timeout_seconds(config)) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except (OSError, http.client.HTTPException):
            raise RuntimeError("remote embedding request failed") from None
        results = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(results, list) or len(results) != 1 or not isinstance(results[0], dict):
            raise ValidationError("remote embedding returned an invalid batch")
        index = results[0].get("index", 0)
        if type(index) is not int or index != 0:
            raise ValidationError("remote embedding returned an invalid index")
        raw = results[0].get("embedding")
        if isinstance(raw, str) and encoding == "base64":
            try:
                # The native endpoint encodes IEEE-754 single precision
                # values in little-endian wire order, on every platform.
                data = base64.b64decode(raw, validate=True)
                if not data:
                    raise ValueError("empty vector")
                vector = [item[0] for item in struct.iter_unpack("<f", data)]
            except (binascii.Error, struct.error, ValueError):
                raise ValidationError("remote embedding returned invalid base64 data") from None
        elif isinstance(raw, list) and all(type(value) in (float, int) for value in raw):
            vector = [float(value) for value in raw]
        else:
            raise ValidationError("remote embedding returned an invalid vector")
        if not vector or any(not math.isfinite(value) for value in vector):
            raise ValidationError("remote embedding returned an invalid vector")
        expected = int(config.get("dimensions", len(vector)))
        if len(vector) != expected:
            raise ValidationError(f"embedding dimensions mismatch: expected {expected}, got {len(vector)}")
        return vector

    def _embed_omlx(self, config: dict[str, Any], text: str, *, purpose: str) -> list[float]:
        """Embed text through oMLX's local OpenAI-compatible endpoint."""
        return self._embed_omlx_many(config, [text], purpose=purpose)[0]

    def _embed_omlx_many(
        self, config: dict[str, Any], texts: list[str], *, purpose: str = "passage"
    ) -> list[list[float]]:
        """Embed multiple texts through one oMLX request.

        Qwen3-Embedding and jina-embeddings-v5 are both trained asymmetrically:
        a query carries an instruction (or, for jina, a different adapter
        selected server-side), a stored passage carries none. Sending queries
        bare — the bug this fixes — let a rare decisive term ("Sklerose", 7 of
        13104 rows) get averaged away by whatever name dominated the sentence;
        the answering memory ranked 347th instead of 1st.
        """
        settings = _omlx_config(config)
        body = {"model": settings["model"], "input": texts, "encoding_format": "float"}
        instruction = settings.get("queryInstruction") or config.get("queryInstruction")
        if purpose == "query" and instruction:
            body["instruction"] = instruction
        payload = _request_json(
            f"{settings['baseUrl'].rstrip('/')}/embeddings",
            body,
            settings,
            hermes_home=self._credential_home,
        )
        values = payload.get("data")
        if not isinstance(values, list) or len(values) != len(texts):
            raise RuntimeError("oMLX returned an incomplete embedding batch")
        if any(not isinstance(item, dict) for item in values):
            raise ValidationError("invalid embedding batch")
        indexed = values
        if any("index" in item for item in values):
            indices = [item.get("index") for item in values]
            if any(type(i) is not int for i in indices) or sorted(indices) != list(range(len(values))):
                raise ValidationError("invalid embedding batch indices")
            indexed = sorted(values, key=lambda item: item["index"])
        if any(not isinstance(item.get("embedding"), list) or not item["embedding"]
               or any(type(v) not in (float, int) or not math.isfinite(v) for v in item["embedding"])
               for item in indexed):
            raise ValidationError("invalid embedding batch vector")
        vectors = [[float(value) for value in item["embedding"]] for item in indexed]
        expected = int(settings.get("dimensions", len(vectors[0])))
        if any(len(vector) != expected for vector in vectors):
            raise ValidationError(f"embedding dimensions mismatch: expected {expected}")
        return vectors


class RerankerBackend:
    """Local or Cohere reranker with an optional local fallback."""

    def __init__(self, config: dict[str, Any], hermes_home: Path, *, credential_home: str | Path | None = None) -> None:
        self.config = config
        self.hermes_home = hermes_home
        self._credential_home = Path(credential_home) if credential_home else hermes_home
        self._models: dict[str, Any] = {}
        self._lock = threading.RLock()

    def close(self) -> None:
        """Release optional ONNX sessions when the runtime lifecycle ends."""
        with self._lock:
            for model in self._models.values():
                close = getattr(model, "close", None)
                if callable(close):
                    close()
            self._models.clear()

    def rerank(self, query: str, rows: list[dict[str, Any]], *,
               candidate_limit: int | None = None, minimum: int = 1) -> list[dict[str, Any]]:
        """Bound provider input without truncating the fallback when ranking fails."""
        if not rows or self.config.get("provider", "disabled") == "disabled":
            return rows
        original = rows
        if type(candidate_limit) is int and candidate_limit > 0:
            selected = []
            seen = set()
            ranked_by_distance = sorted(rows, key=lexical_arm.candidate_distance_key)
            reserved = [row for row in ranked_by_distance if row.get("_scopeArm")][:min(3, candidate_limit // 3)]
            for row in [*reserved, *ranked_by_distance]:
                # Refined ANN can return the same row as the primary ANN.
                # Distinct namespaces remain separate until final recall dedup.
                key = (row.get("_namespace"), row.get("id"))
                if key[1] and key in seen:
                    continue
                if key[1]:
                    seen.add(key)
                selected.append(row)
                if len(selected) >= max(minimum, candidate_limit):
                    break
            rows = selected
        try:
            return self._rerank_with(self.config, query, rows)
        except Exception as primary_error:
            if self.config.get("fallbackOnError") is False:
                raise
            if self.config.get("fallbackProvider") != "local-transformers":
                # Native ONNX is intentionally fail-open: a bad optional local
                # accelerator must never suppress otherwise valid recall rows.
                LOGGER.warning("reranker primary (%s) failed; returning unreranked results", type(primary_error).__name__)
                return original
            try:
                return self._rerank_with({"provider": "local-transformers", "model": self.config.get("fallbackModel", "BAAI/bge-reranker-v2-m3")}, query, rows)
            except Exception as fallback_error:
                # JS parity (reranker-chained): fail open with unreranked rows.
                LOGGER.warning(
                    "reranker primary (%s) and local fallback (%s) failed; returning unreranked results",
                    type(primary_error).__name__,
                    type(fallback_error).__name__,
                )
                return original

    def _rerank_with(self, config: dict[str, Any], query: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if config.get("provider") == "cohere":
            return self._rerank_cohere(config, query, rows)
        if config.get("provider") in {"omlx", "openai-compatible"}:
            return self._rerank_omlx(config, query, rows)
        if config.get("provider") == "local-onnx":
            return self._rerank_local_onnx(config, query, rows)
        if config.get("provider") != "local-transformers":
            raise RuntimeError("unsupported reranking provider")
        try:
            from sentence_transformers import CrossEncoder
        except ImportError as error:
            raise RuntimeError("local reranking requires sentence-transformers") from error
        model_name = str(config.get("model", "BAAI/bge-reranker-v2-m3"))
        cache_dir = Path(str(config.get("cacheDir") or self.hermes_home / "plur1bus" / "models"))
        model_key = json.dumps([model_name, str(cache_dir), config.get("revision"), config.get("localFilesOnly") is True])
        with self._lock:
            model = self._models.get(model_key)
            if model is None:
                with _TORCH_INFERENCE_LOCK:   # loading puts weights on the device (MPS)
                    model = CrossEncoder(model_name, cache_dir=str(cache_dir), max_length=512,
                                         trust_remote_code=False, revision=config.get("revision"),
                                         local_files_only=config.get("localFilesOnly") is True)
                self._models[model_key] = model
        pairs = [(query, self._rerank_document(row, query, config)) for row in rows]
        with _TORCH_INFERENCE_LOCK:
            scores = model.predict(pairs)
        ranked = [dict(row, rerankScore=float(score)) for row, score in zip(rows, scores, strict=True)]
        return sorted(ranked, key=lambda row: row["rerankScore"], reverse=True)

    def _rerank_local_onnx(self, config: dict[str, Any], query: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Run only the pinned BGE ONNX cross-encoder from a verified local directory."""
        from .bge_onnx import BgeOnnxReranker
        key = "bge-onnx:" + json.dumps(config, sort_keys=True, default=str)
        with self._lock:
            model = self._models.get(key)
            if model is None:
                # Constructor/load rejects a non-pinned config and verifies every
                # required byte before optional inference libraries are imported.
                model = BgeOnnxReranker(config)
                self._models[key] = model
        scores: list[float] = []
        for start in range(0, len(rows), 8):
            batch = rows[start:start + 8]
            scores.extend(model.score_many([(query, self._rerank_document(row, query, config)) for row in batch]))
        if len(scores) != len(rows):
            raise RuntimeError("BGE ONNX reranker returned an incomplete ranking")
        return sorted([dict(row, rerankScore=score) for row, score in zip(rows, scores, strict=True)],
                      key=lambda row: row["rerankScore"], reverse=True)

    @staticmethod
    def _rerank_document(row, query, config):
        cap = config.get("maxDocChars", 1400)
        cap = min(cap, 1400) if type(cap) is int and cap > 0 else 1400
        text = str(row.get("content") or "")
        return query_matched_excerpt(text, query, cap) or text[:cap]

    def _rerank_cohere(self, config: dict[str, Any], query: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        name = str(config.get("apiKeyEnv") or "PLUR1BUS_RERANKER_API_KEY")
        key = profile_secret(name, self._credential_home)
        if not key:
            raise RuntimeError("Cohere reranking API key is not configured")
        request = urllib.request.Request(
            "https://api.cohere.com/v2/rerank",
            data=json.dumps({
                "model": config.get("model") or "rerank-v5.0-fast",
                "query": query,
                "documents": [self._rerank_document(row, query, config) for row in rows],
                "top_n": len(rows),
            }).encode("utf-8"),
            headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with _open_retrieval(request, timeout=float(config.get("timeoutSeconds", 10))) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except (OSError, http.client.HTTPException):
            raise RuntimeError("Cohere reranking request failed") from None
        ranked = []
        seen = set()
        for result in payload.get("results", []):
            index = result.get("index")
            score = result.get("relevance_score")
            if (type(index) is int and 0 <= index < len(rows) and index not in seen
                    and type(score) in (int, float) and math.isfinite(score)):
                seen.add(index)
                ranked.append(dict(rows[index], rerankScore=float(score)))
        if not ranked:
            raise RuntimeError("Cohere reranker returned no valid results")
        return ranked

    def _rerank_omlx(self, config: dict[str, Any], query: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Rank candidate cards through oMLX's Cohere/Jina-compatible endpoint."""
        settings = _omlx_config(config)
        documents = [self._rerank_document(row, query, config) for row in rows]
        payload = _request_json(
            f"{settings['baseUrl'].rstrip('/')}/rerank",
            {
                "model": settings["model"],
                "query": query,
                "documents": documents,
                "top_n": len(rows),
                "return_documents": False,
            },
            settings,
            hermes_home=self._credential_home,
        )
        ranking = payload.get("results", [])
        scores: dict[int, float] = {}
        for entry in ranking:
            if isinstance(entry, dict) and type(entry.get("index")) is int:
                index = entry["index"]
                score = entry.get("relevance_score", entry.get("score"))
                if (0 <= index < len(rows) and index not in scores
                        and type(score) in (int, float) and math.isfinite(score)):
                    scores[index] = float(score)
        if len(scores) != len(rows):
            raise RuntimeError("oMLX reranker returned an incomplete ranking")
        return sorted(
            [dict(row, rerankScore=scores[index]) for index, row in enumerate(rows)],
            key=lambda row: row["rerankScore"],
            reverse=True,
        )


class PreparedRecall(str):
    """A speculative result; usage and cooldown are committed at host handoff."""

    def __new__(cls, text, runtime, credits, signal):
        result = super().__new__(cls, text)
        result._delivery_lock = threading.Lock()
        result._pending = (weakref.ref(runtime), credits, signal)
        return result

    def acknowledge(self):
        with self._delivery_lock:
            pending, self._pending = self._pending, None
        if pending is None:
            return
        owner, credits, signal = pending
        runtime = owner()
        if runtime is None or runtime._closing or runtime._closed:
            return
        if signal is not None:
            runtime._domain.acknowledge_reactivation(signal)
        if credits:
            try:
                runtime._executor.submit(runtime._reinforce_recall, credits)
            except Exception as error:
                LOGGER.debug("usage reinforcement not queued: %s", type(error).__name__)


class Plur1busRuntime:
    """Agent-isolated LanceDB storage with asynchronous capture and recall."""

    def __init__(self, data_dir: Path, config: dict[str, Any], agent_id: str, scope: Any = None) -> None:
        from .runtime_lease import acquire_runtime_lease
        agent_id = safe_agent_id(agent_id)
        self._closed = False
        self._closing = False
        self._shutdown_complete = threading.Event()
        self._generation_lease = acquire_runtime_lease(data_dir)
        self._lease_finalizer = weakref.finalize(self, self._generation_lease.close)
        try:
            self._initialize(data_dir, config, agent_id, scope)
        except BaseException:
            self._lease_finalizer()
            raise

    def _initialize(self, data_dir: Path, config: dict[str, Any], agent_id: str, scope: Any) -> None:
        """Initialize under the generation lease; constructor failures release it."""
        from .generation import effective_generation_config
        from .recall_identities import RecallIdentityRouter
        config = effective_generation_config(data_dir, safe_agent_id(agent_id), config)
        self._embedding_text_mode = configured_text_mode(config)
        self.data_dir = data_dir
        self.config = config
        self.agent_id = safe_agent_id(agent_id)
        self.experience = ExperienceGate(config, self.agent_id)
        self.request_scope = normalize_scope_context(scope)
        if scope is None and config.get("scopeType"):
            self.request_scope["scopeType"] = config["scopeType"]
        if (
            str(self.request_scope.get("scopeType") or "agent-private") != "agent-private"
            and not self.request_scope.get("workspace")
            and config.get("workspaceId")
        ):
            self.request_scope["workspace"] = config["workspaceId"]
        self.scope_binding = binding_from_scope(self.agent_id, self.request_scope)
        self.scope_key = self.scope_binding.key
        self._writer_route, self._recall_routes = resolve_namespace_routes(
            data_dir, self.agent_id, config
        )
        self._shared_pools = SharedPoolStore(
            data_dir,
            SharedPrincipal(
                workspace=str(
                    self.request_scope.get("workspace")
                    or self.agent_id
                ),
                platform=str(self.request_scope.get("platform") or ""),
                account=str(self.request_scope.get("account") or ""),
                user=str(self.request_scope.get("user") or ""),
            ),
            embedding_fingerprint=self._writer_route.embedding_fingerprint,
            embedding_dimensions=self._writer_route.embedding_dimensions,
        )
        embedding_config = dict(config.get("embedding", {}))
        # Upstream top-level embedding-cache settings remain accepted while
        # explicit native ``embedding.cache*`` values take precedence.
        runtime_config = config.get("runtime") if isinstance(config.get("runtime"), dict) else {}
        upstream_embedding_cache = {
            "embeddingCacheMaxEntries": "cacheMaxEntries",
            "embeddingCachePersist": "cachePersist",
            "embeddingCacheMaxBytes": "cacheMaxBytes",
        }
        for upstream, native in upstream_embedding_cache.items():
            if native not in embedding_config and upstream in runtime_config:
                embedding_config[native] = runtime_config[upstream]
            elif native not in embedding_config and upstream in config:
                embedding_config[native] = config[upstream]
        cache_ttl_ms = runtime_config.get("embeddingCacheTtlMs", config.get("embeddingCacheTtlMs"))
        if "cacheTtlSeconds" not in embedding_config and cache_ttl_ms is not None:
            try:
                embedding_config["cacheTtlSeconds"] = max(1, int(cache_ttl_ms) // 1000)
            except (TypeError, ValueError):
                LOGGER.warning("invalid runtime.embeddingCacheTtlMs ignored")
        cache_enabled = runtime_config.get("embeddingCacheEnabled", config.get("embeddingCacheEnabled"))
        if cache_enabled is False:
            embedding_config["cacheMaxEntries"] = 0
        scope = str(runtime_config.get("embeddingCacheScope", config.get("embeddingCacheScope") or "agent"))
        embedding_config["_scopeId"] = "shared" if scope == "shared" else self.agent_id
        # The storage root can be relocated independently of the credential owner.
        credential_home = config.get("hermesHome")
        self._embedding = EmbeddingBackend(embedding_config, data_dir, credential_home=credential_home)
        owner_agent = self.agent_id
        self._recall_identities = RecallIdentityRouter(
            self._writer_route, self._recall_routes, config,
            lambda selected: EmbeddingBackend(
                {**selected, "_scopeId": owner_agent}, data_dir, credential_home=credential_home,
            ),
        )
        self._reranker = RerankerBackend(
            dict(config.get("reranker", {})), data_dir.parent, credential_home=credential_home,
        )
        self._domain = Plur1busDomain(
            data_dir, self.agent_id, config, metadata_path=self._writer_route.path,
            embedding_fingerprint=self._writer_route.embedding_fingerprint,
        )
        llm_cache_config = dict(config.get("llmResultCache", {}))
        for upstream, native in {
            "llmResultCacheTtlMs": "ttlMs", "llmResultCacheMaxEntries": "maxEntries",
            "llmResultCachePersist": "persist", "llmResultCacheMaxBytes": "maxBytes",
        }.items():
            if native not in llm_cache_config and upstream in runtime_config:
                llm_cache_config[native] = runtime_config[upstream]
        if runtime_config.get("llmResultCacheEnabled") is False:
            llm_cache_config["maxEntries"] = 0
        try:
            self._llm_cache = LlmResultCache(
                data_dir,
                self.agent_id,
                ttl_ms=llm_cache_config.get("ttlMs", 86_400_000),
                max_entries=llm_cache_config.get("maxEntries", 256),
                persist=llm_cache_config.get("persist", False),
                max_bytes=llm_cache_config.get("maxBytes", 67_108_864),
                cache_version=llm_cache_config.get("cacheVersion", "1"),
            )
        except Exception as error:
            # Cache is an optimisation: an unavailable persistent cache must
            # never prevent capture/recall from starting.
            LOGGER.warning("LLM result cache persistence disabled: %s", type(error).__name__)
            self._llm_cache = LlmResultCache(data_dir, self.agent_id, persist=False)
        self._internal_llm = InternalLlmBackend(
            config, self.agent_id, cache=self._llm_cache,
            data_dir=data_dir, scope_key=self.scope_key,
        )
        self._domain.experience = self.experience
        self._domain.decision.experience = self.experience
        self._internal_llm.experience = self.experience
        self._domain.set_llm_backend(self._internal_llm)
        # Restore-safe epistemic cutoff, created on the first upgrade before
        # the first write (upstream 7.4.0 contract). A broken cutoff fails
        # closed: `observed` captures degrade to `untrusted`, never the reverse.
        self._epistemic_cutoff = ensure_epistemic_cutoff(data_dir)
        queue_depth = runtime_config.get("maxQueueDepthCapturePerAgent", 10)
        queue_timeout_ms = runtime_config.get("captureTimeoutMs", 60_000)
        self._executor = BoundedExecutor(
            max_workers=1,  # memory mutations remain single-writer
            max_queue=queue_depth,
            queue_timeout_ms=queue_timeout_ms,
            thread_name_prefix="plur1bus-capture",
        )
        self._recall_embedding_executor = BoundedExecutor(
            max_workers=3 if self._recall_identities.active else 1,
            max_queue=13 if self._recall_identities.active else 0, queue_timeout_ms=7_000,
            thread_name_prefix="plur1bus-query-embedding",
        )
        self._lexical_executor = BoundedExecutor(
            max_workers=1, max_queue=0, queue_timeout_ms=5_000,
            thread_name_prefix="plur1bus-lexical-recall",
        )
        media = config.get("mediaSpace")
        self._media_executor = None
        if (isinstance(media, Mapping) and media.get("enabled") is True
                and isinstance(media.get("recall"), Mapping) and media["recall"].get("mode") == "on"):
            self._media_executor = BoundedExecutor(
                max_workers=1, max_queue=0, queue_timeout_ms=2000,
                thread_name_prefix="plur1bus-media-recall",
            )
        self._booster_executor = BoundedExecutor(
            max_workers=1, max_queue=0, queue_timeout_ms=50,
            thread_name_prefix="plur1bus-recall-booster",
        )
        self._reactivation_executor = BoundedExecutor(
            max_workers=1, max_queue=0, queue_timeout_ms=250,
            thread_name_prefix="plur1bus-reactivation",
        )
        self._futures: set[Future[None]] = set()
        self._lock = threading.RLock()
        self._retry_lock = threading.RLock()
        self._retry_inflight: set[tuple[str, ...]] = set()
        self._legacy_retry_queue_warned = False
        # Agent-private scopes intentionally share an ACL across chats. Bind
        # retries more narrowly without writing raw transport IDs to the queue.
        route = [config.get(name) or "" for name in (
            "_hermesGatewayKey", "_hermesThreadId", "_hermesChatType", "_hermesRoutedSession",
        )]
        self._retry_route = hashlib.sha256(json.dumps(
            ["retry-route-v1", self.scope_binding.as_dict(), config.get("_hermesProfile") or "", route],
            sort_keys=True, separators=(",", ":"),
        ).encode()).digest()
        # Only a headless, unrouted runtime may replay pre-stamp entries.
        # The CLI shares this queue with messengers, so it too needs a stamp.
        # All new entries, including CLI captures, receive one on first failure.
        self._allow_legacy_retry = (
            not self.scope_binding.platform and not any(route)
            and not (self.scope_binding.user or self.scope_binding.chat or self.scope_binding.account)
        )

    def capture_async(self, user: str, assistant: str, session_id: str, *, importance: float | None = None,
                      valid_from: Any = None, valid_until: Any = None, expires_at: Any = None,
                      ttl: Any = None) -> None:
        self._resubmit_capture_retries()
        capture_id, captured_at = mint_capture_identity()
        self._submit_capture(
            {"user": user, "assistant": assistant, "sessionId": session_id, "importance": importance,
             "validFrom": valid_from, "validUntil": valid_until, "expiresAt": expires_at, "ttl": ttl,
             "captureId": capture_id, "capturedAt": captured_at,
             "chunkingPlan": capture_options(self.config, experience=self.experience)},
            attempts=0,
        )

    def _submit_capture(self, payload: dict[str, Any], attempts: int, *, from_retry: bool = False) -> None:
        try:
            future = self._executor.submit(
                self._capture_turn,
                str(payload.get("user") or ""),
                str(payload.get("assistant") or ""),
                str(payload.get("sessionId") or ""),
                payload.get("importance"),
                payload.get("validFrom"), payload.get("validUntil"), payload.get("expiresAt"), payload.get("ttl"),
                capture_id=payload.get("captureId"), captured_at=payload.get("capturedAt"),
                receipt_required=payload.get("receiptRequired") is True,
                capture_payload=payload,
            )
        except AdmissionRejected as error:
            # Queue pressure did not execute the capture, so preserve the
            # backend-attempt count and retry it durably later.
            self._log_capture_error(error)
            if from_retry:
                with self._retry_lock:
                    self._retry_inflight.discard(self._retry_key(payload))
            else:
                self._record_capture_retry(payload, attempts)
            return
        with self._lock:
            self._futures.add(future)
        future.add_done_callback(
            lambda done: self._finish_capture_future(done, payload, attempts, from_retry=from_retry)
        )

    def _finish_capture_future(self, future: Future[None], payload: dict[str, Any], attempts: int,
                               *, from_retry: bool = False) -> None:
        with self._lock:
            self._futures.discard(future)
        try:
            future.result()
        except Exception as error:
            self._log_capture_error(error)
            # Expiry happened before the worker began, not as a failed
            # storage attempt; do not burn the bounded backend retry budget.
            self._record_capture_retry(
                payload, attempts if isinstance(error, AdmissionRejected) else attempts + 1,
            )
        else:
            if from_retry:
                self._remove_capture_retry(payload)
        finally:
            if from_retry:
                with self._retry_lock:
                    self._retry_inflight.discard(self._retry_key(payload))

    def _capture_retry_path(self) -> Path:
        """Return this runtime's agent- and ACL-scoped durable retry queue."""
        return self._retry_state_path("capture-retry.jsonl")

    def _retry_state_path(self, filename: str) -> Path:
        """Resolve one queue file and reject symlinked state-path components."""
        if filename not in {"capture-retry.jsonl", "capture-retry-dead-letter.jsonl", ".capture-retry.lock"}:
            raise ValidationError("invalid capture retry state filename")
        base = Path(self.data_dir).expanduser().resolve()
        parts = ("state", self.agent_id, "scopes", self.scope_key, filename)
        raw = base.joinpath(*parts)
        current = base
        for part in parts:
            current = current / part
            # exists() misses dangling links; is_symlink() deliberately does not.
            if current.is_symlink():
                raise ValidationError("capture retry state path must not contain symlinks")
        resolved = resolve_inside(str(base), "state", self.agent_id, "scopes", self.scope_key, filename)
        if resolved != raw:
            raise ValidationError("capture retry state path changed during resolution")
        return resolved

    def _ensure_retry_state_dir(self) -> Path:
        """Create the certified scoped state directory without traversing links."""
        path = self._retry_state_path("capture-retry.jsonl").parent
        base = Path(self.data_dir).expanduser().resolve()
        current = base
        for part in ("state", self.agent_id, "scopes", self.scope_key):
            current = current / part
            if current.is_symlink():
                raise ValidationError("capture retry state path must not contain symlinks")
            current.mkdir(mode=0o700, exist_ok=True)
            if current.is_symlink() or not current.is_dir():
                raise ValidationError("capture retry state directory is invalid")
        if path != current:
            raise ValidationError("capture retry state directory mismatch")
        return path

    @contextmanager
    def _locked_capture_retry_queue(self):
        """Serialize the scoped queue across threads and cooperating processes."""
        if fcntl is None:  # Defensive: no lock means no durable retry mutation.
            raise RuntimeError("capture retry locking is unavailable on this platform")
        with self._retry_lock:
            directory = self._ensure_retry_state_dir()
            lock_path = self._retry_state_path(".capture-retry.lock")
            fd = fcntl.open_lock(lock_path)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                yield directory
            finally:
                try:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                finally:
                    os.close(fd)

    def _warn_legacy_capture_retry_queue(self) -> None:
        """Leave ambiguous pre-scope queues intact for an explicit manual migration."""
        if self._legacy_retry_queue_warned:
            return
        legacy = Path(self.data_dir).expanduser().resolve() / "state" / "capture-retry.jsonl"
        if legacy.exists() or legacy.is_symlink():
            LOGGER.warning(
                "legacy unowned capture retry queue exists; leaving it untouched for manual assignment",
            )
            self._legacy_retry_queue_warned = True

    @staticmethod
    def _retry_key(entry: dict[str, Any]) -> tuple[str, ...]:
        return (
            str(entry.get("agentId") or ""), str(entry.get("scopeKey") or ""),
            str(entry.get("aclBinding") or ""),
            str(entry.get("user") or ""),
            str(entry.get("assistant") or ""),
            str(entry.get("sessionId") or ""),
            str(entry.get("captureId") or ""),
            str(entry.get("importance") if entry.get("importance") is not None else ""),
            str(entry.get("validFrom") or ""), str(entry.get("validUntil") or ""),
            str(entry.get("expiresAt") or ""), str(entry.get("ttl") or ""),
        )

    @staticmethod
    def _assign_legacy_retry_identity(entry: dict[str, Any]) -> dict[str, Any] | None:
        """Return an identity-complete retry entry, preserving invalid evidence.

        This runs only after exact ownership validation and under the queue
        lock.  A legacy entry lacking an identity receives one once and that
        mutation is made durable before replay.  A malformed supplied identity
        is intentionally left untouched rather than silently becoming a new
        capture admission.
        """
        capture_id = entry.get("captureId")
        captured_at = entry.get("capturedAt")
        if capture_id is None or str(capture_id).strip() == "":
            minted_id, minted_at = mint_capture_identity()
            return {**entry, "captureId": minted_id, "capturedAt": minted_at}
        try:
            normalized_id = canonical_capture_id(str(capture_id))
            if captured_at is None or str(captured_at).strip() == "":
                _unused, normalized_at = mint_capture_identity()
            else:
                normalized_at = canonical_captured_at(str(captured_at))
        except ValueError:
            LOGGER.warning("preserving malformed capture retry identity without replay")
            return None
        if normalized_id == capture_id and normalized_at == captured_at:
            return entry
        return {**entry, "captureId": normalized_id, "capturedAt": normalized_at}

    def _retry_origin(self, entry: dict[str, Any]) -> str:
        """Keep the original turn's session even after the same chat resumes."""
        return hashlib.sha256(self._retry_route + json.dumps(entry.get("sessionId")).encode()).hexdigest()

    def _retry_entry_is_owned(self, entry: dict[str, Any]) -> bool:
        """Reject ambiguous legacy retries before assigning an ID, replaying or removing them."""
        return (
            entry.get("agentId") == self.agent_id
            and entry.get("scopeKey") == self.scope_key
            and entry.get("aclBinding") == self.scope_binding.acl_binding
            and (entry["retryOrigin"] == self._retry_origin(entry) if "retryOrigin" in entry
                 else self._allow_legacy_retry)
        )

    def _read_capture_retry_contents_locked(self) -> tuple[list[dict[str, Any]], list[str]]:
        """Read valid entries and retain opaque malformed evidence verbatim."""
        try:
            with self._capture_retry_path().open(encoding="utf-8", newline="") as handle:
                text = handle.read()
        except FileNotFoundError:
            return [], []
        entries: list[dict[str, Any]] = []
        opaque_lines: list[str] = []
        for raw_line in text.splitlines(keepends=True):
            line = raw_line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                LOGGER.warning("preserving malformed capture retry evidence without replay")
                opaque_lines.append(raw_line)
                continue
            if isinstance(entry, dict):
                entries.append(entry)
            else:
                LOGGER.warning("preserving non-object capture retry evidence without replay")
                opaque_lines.append(raw_line)
        return entries, opaque_lines

    def _read_capture_retries_locked(self) -> list[dict[str, Any]]:
        """Read valid pending retries without treating malformed evidence as work."""
        return self._read_capture_retry_contents_locked()[0]

    def _read_capture_retries(self) -> list[dict[str, Any]]:
        with self._locked_capture_retry_queue():
            return self._read_capture_retries_locked()

    def _write_capture_retries_locked(self, entries: list[dict[str, Any]]) -> None:
        """Atomically rewrite valid work while preserving malformed queue evidence."""
        path = self._capture_retry_path()
        self._ensure_retry_state_dir()
        _valid, opaque_lines = self._read_capture_retry_contents_locked()
        temp_path = path.with_name(f"{path.name}.{uuid.uuid4().hex}.tmp")
        fd = os.open(temp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            for raw_line in opaque_lines:
                handle.write(raw_line if raw_line.endswith(("\n", "\r")) else f"{raw_line}\n")
            handle.write("".join(json.dumps(entry, sort_keys=True) + "\n" for entry in entries))
            handle.flush()
            os.fsync(handle.fileno())
        replace_file(temp_path, path)
        sync_parent(path)

    def _write_capture_retries(self, entries: list[dict[str, Any]]) -> None:
        with self._locked_capture_retry_queue():
            self._write_capture_retries_locked(entries)

    def _resubmit_capture_retries(self) -> None:
        """Requeue pending retries through the normal capture future path.

        Entries remain on disk until their future reports success. Failed work
        updates its attempt count in place; an in-memory key set prevents a
        second resubmission of the same durable entry while it is in flight.
        """
        self._warn_legacy_capture_retry_queue()
        with self._locked_capture_retry_queue():
            entries = self._read_capture_retries_locked()
            if not entries:
                return
            pending = []
            dead_letters = []
            changed = False
            for index, entry in enumerate(entries):
                if not self._retry_entry_is_owned(entry):
                    if "retryOrigin" not in entry or entry.get("aclBinding") != self.scope_binding.acl_binding:
                        LOGGER.warning("refusing capture retry with a mismatched agent or scope binding")
                    continue
                identified = self._assign_legacy_retry_identity(entry)
                if identified is None:
                    continue
                if identified is not entry:
                    entries[index] = entry = identified
                    changed = True
                try:
                    attempts = int(entry.get("attempts", 0))
                except (TypeError, ValueError):
                    attempts = 0
                if attempts >= MAX_CAPTURE_RETRIES:
                    LOGGER.warning(
                        "capture retry exhausted after %d attempts; giving up on session %s",
                        attempts,
                        entry.get("sessionId"),
                    )
                    dead_letters.append({**entry, "deadLetterAt": _utcnow(), "reason": "max_attempts"})
                    continue
                if self._retry_key(entry) in self._retry_inflight:
                    continue
                pending.append((entry, attempts))
                self._retry_inflight.add(self._retry_key(entry))
            # The newly assigned legacy identity must survive a crash before
            # this process can submit its replay to the executor.
            if changed and not dead_letters:
                self._write_capture_retries_locked(entries)
            if dead_letters:
                self._append_capture_dead_letters_locked(dead_letters)
                dead_keys = {self._retry_key(entry) for entry in dead_letters}
                self._write_capture_retries_locked([
                    entry for entry in entries
                    if (not self._retry_entry_is_owned(entry)
                        or self._retry_key(entry) not in dead_keys)
                ])
        for entry, attempts in pending:
            self._submit_capture(entry, attempts, from_retry=True)

    def _append_capture_dead_letters_locked(self, entries: list[dict[str, Any]]) -> None:
        """Durably retain exhausted capture evidence instead of discarding it."""
        if any(not self._retry_entry_is_owned(entry) for entry in entries):
            raise ValidationError("refusing to dead-letter an unowned capture retry")
        path = self._retry_state_path("capture-retry-dead-letter.jsonl")
        self._ensure_retry_state_dir()
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        fd = os.open(path, flags, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as handle:
            for entry in entries:
                handle.write(json.dumps(entry, sort_keys=True) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        sync_parent(path)

    def _append_capture_dead_letters(self, entries: list[dict[str, Any]]) -> None:
        with self._locked_capture_retry_queue():
            self._append_capture_dead_letters_locked(entries)

    def _remove_capture_retry(self, payload: dict[str, Any]) -> None:
        if not self._retry_entry_is_owned(payload):
            raise ValidationError("refusing to remove an unowned capture retry")
        key = self._retry_key(payload)
        with self._locked_capture_retry_queue():
            entries = self._read_capture_retries_locked()
            self._write_capture_retries_locked([
                entry for entry in entries
                if not self._retry_entry_is_owned(entry) or self._retry_key(entry) != key
            ])

    def _record_capture_retry(self, payload: dict[str, Any], attempts: int) -> None:
        """Requeue a failed capture payload, or give up once attempts hit the cap."""
        if "retryOrigin" in payload and not self._retry_entry_is_owned(payload):
            raise ValidationError("refusing to reassign an unowned capture retry")
        receipt_required = payload.get("receiptRequired") is True
        if not receipt_required and payload.get("captureId"):
            try:
                receipt_required = receipt_path(
                    self.data_dir, self.agent_id, str(payload["captureId"])
                ).is_file()
            except (ValueError, TypeError):
                # This is an admission/storage failure before a certified
                # receipt exists; preserve the retry as a first materialize.
                receipt_required = False
        stamped = {
            **payload,
            "agentId": self.agent_id,
            "scopeKey": self.scope_key,
            "aclBinding": self.scope_binding.acl_binding,
            "retryOrigin": self._retry_origin(payload),
            # Once a capture has materialized its prepared receipt, its loss
            # must not turn a retry into a fresh text-derived admission.
            "receiptRequired": receipt_required,
        }
        key = self._retry_key(stamped)
        with self._locked_capture_retry_queue():
            entries = [
                entry
                for entry in self._read_capture_retries_locked()
                if not self._retry_entry_is_owned(entry) or self._retry_key(entry) != key
            ]
            if attempts >= MAX_CAPTURE_RETRIES:
                LOGGER.warning(
                    "capture retry exhausted after %d attempts; giving up on session %s",
                    attempts,
                    key[5],
                )
                self._append_capture_dead_letters_locked([{
                    **stamped, "attempts": attempts,
                    "deadLetterAt": _utcnow(), "reason": "max_attempts",
                }])
            else:
                entries.append({
                    **stamped,
                    "attempts": attempts,
                    "lastErrorAt": _utcnow(),
                })
            self._write_capture_retries_locked(entries)

    def note_context_compression(self, session_id: str) -> None:
        """Forward only host-owned session lifecycle, not model tool parameters."""
        self._domain.note_context_compression(session_id, scope_key=self.scope_key)

    def _run_recall_booster(self, rows, table, limit, session_options):
        """Keep this runtime/lease alive for admitted read-only work, even on timeout."""
        try:
            result = self._domain.boost_recall(rows, table, limit,
                acl_bindings=self.scope_binding.as_dict(), **session_options)
            if not isinstance(result, list) or any(not isinstance(row, dict) for row in result):
                raise ValueError("invalid additive recall result")
            return result, time.monotonic()
        except Exception as error:
            LOGGER.warning("additive recall booster failed; retaining primary recall (%s)", type(error).__name__)
            return [], time.monotonic()

    def _reinforce_recall(self, rows: list[dict[str, Any]]) -> None:
        """Retain this runtime's generation lease until admitted usage work drains."""
        from .encoding_job import reinforce_recall
        reinforce_recall(self._domain, rows, acl_bindings=self.scope_binding.as_dict())

    def _boost_recall_with_deadline(self, rows, table, limit, session_options):
        """Bound graph/Lens and reactivation separately without queueing either.

        This bounds caller waiting, not OS scheduling or termination of native
        I/O. Timed-out workers retain the runtime lease until they really drain.
        """
        if self._closing or self._closed:
            return rows
        started = time.monotonic()
        lens = self.config.get("semanticLens")
        graph_budget = (self._domain._bounded_int(lens.get("timeoutMs"), 50, 1, 50)
                        if isinstance(lens, Mapping) and parity_feature_enabled(self.config, "semanticLens") else 50)
        crr = self.config.get("conversationReactivationRecall")
        graph_options = dict(session_options)
        reactivation = None
        if session_options.get("session_id") and parity_feature_enabled(self.config, "conversationReactivationRecall"):
            graph_options["include_reactivation"] = False
            reactivation = self._queue_recall_booster(self._reactivation_executor, rows, table, limit,
                                                       {**session_options, "include_graph_lens": False})
        graph = self._queue_recall_booster(self._booster_executor, rows, table, limit, graph_options)
        graph_rows = self._wait_recall_booster(graph, started + graph_budget / 1000, rows)
        if reactivation is None:
            return graph_rows
        reactivation_budget = self._domain._bounded_int(crr.get("timeoutMs") if isinstance(crr, Mapping) else None,
                                                       250, 1, 250)
        reactivated = self._wait_recall_booster(reactivation, started + reactivation_budget / 1000, rows)
        seen = {row.get("id") for row in rows + graph_rows}
        return (graph_rows + [row for row in reactivated if row.get("id") not in seen])[:limit]

    def _queue_recall_booster(self, executor, rows, table, limit, options):
        try:
            return executor.submit(self._run_recall_booster,
                copy.deepcopy([{key: value for key, value in row.items() if key != "vector"} for row in rows]),
                table, limit, options)
        except AdmissionRejected:
            LOGGER.debug("additive recall booster busy or closed; retaining primary recall")
            return None

    @staticmethod
    def _wait_recall_booster(future, deadline, rows):
        if future is None:
            return rows
        try:
            result, finished = future.result(timeout=max(0, deadline - time.monotonic()))
            return result if finished <= deadline else rows
        except FutureTimeout:
            future.cancel()  # Only queued work is cancellable; never pretend to kill I/O.
            LOGGER.debug("additive recall budget elapsed; retaining primary recall")
            return rows
        except Exception as error:
            LOGGER.warning("additive recall worker failed (%s)", type(error).__name__)
            return rows

    def recall(self, query: str, limit: int | None = None, explain: bool = False, *, valid_at: Any = None,
               session_id: str = "", full_text: bool = False, automatic: bool = False,
               timeout_seconds: float = 7.0, defer_delivery: bool = False) -> str:
        """Pin storage for the whole synchronous read, including late host prefetches."""
        if self._closing or self._closed:
            return ""
        from .runtime_lease import acquire_runtime_lease
        lease = acquire_runtime_lease(self.data_dir)
        try:
            if self._closing or self._closed:
                return ""
            response = self._recall(query, limit, explain, valid_at=valid_at, session_id=session_id,
                                    full_text=full_text, automatic=automatic, timeout_seconds=timeout_seconds)
            if not defer_delivery and isinstance(response, PreparedRecall):
                response.acknowledge()
                return str(response)
            return response
        finally:
            lease.close()

    def _knowledge_reminder(self) -> str:
        """Give only a verified owner a count, never raw pending text or a decision."""
        security = self.config.get("security", {})
        if (getattr(self, "_verified_owner_dm", False) is not True
                or self.scope_binding.scope_type != "agent-private"
                or not isinstance(security, dict)
                or security.get("allowModelDestructiveMemoryOps", True) is not True
                or not self.experience.enabled("schicht15", parity_feature_enabled(
                    self.config, "schicht15"), promote=False)):
            return ""
        from .file_lock import open_existing
        from .knowledge import knowledge_path
        import stat
        try:
            path = knowledge_path(self.data_dir, "state", self.agent_id, "knowledge-promotions.jsonl")
            with os.fdopen(open_existing(path), "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode):
                    return ""
                # A long journal can yield a conservative lower bound. Never
                # reuse a pending event when a newer decision is unreadable.
                offset = max(0, info.st_size - 262144)
                stream.seek(offset)
                data = stream.read(262144)
                if offset:
                    data = data.partition(b"\n")[2]
                if not data.endswith(b"\n") or os.fstat(stream.fileno()).st_size != info.st_size:
                    return ""
            selector = self._domain._scope_selector(acl_bindings=self.scope_binding.as_dict())
            events = [json.loads(line) for line in data.splitlines() if line.strip()]
            if any(not isinstance(item, dict) for item in events):
                return ""
            latest = self._domain._latest_knowledge_events(events, selector)
            pending = {safe_memory_id(event["memoryId"]) for event in latest.values()
                       if event.get("status") == "pending" and event.get("agentId") == self.agent_id}
            if len(pending) < 3:
                return ""
            updates = [normalize_timestamp(event.get("confirmedAt")) for event in latest.values()
                       if event.get("status") == "confirmed"]
            last = max(updates, default=0)
            days = (time.time_ns() // 1_000_000 - last) // 86_400_000 if last else 0
            german = str(self.config.get("language", "")).lower().startswith("de")
            if german:
                body = (f"Mindestens {len(pending)} Wissensvorschläge sind offen. "
                        "knowledge_update kann eine persönliche Freigabe anfordern.")
                if days >= 7:
                    body += f" Letzte Freigabe vor {days} Tagen."
            else:
                body = (f"At least {len(pending)} knowledge suggestions are pending. "
                        "knowledge_update can request a personal review.")
                if days >= 7:
                    body += f" Last confirmed update was {days} days ago."
            return f"<knowledge-update-reminder>\n{body}\n</knowledge-update-reminder>"
        except FileNotFoundError:
            return ""
        except (KeyError, ValueError, TypeError, OSError, RecursionError) as error:
            LOGGER.debug("Knowledge reminder unavailable (%s)", type(error).__name__)
            return ""

    def _automatic_embedding(self, query: str, deadline: float) -> list[float] | None:
        """Reserve an embedding slot only while automatic recall has time left."""
        if deadline <= time.monotonic():
            return None
        try:
            future = self._recall_embedding_executor.submit(self._embedding.embed, query, purpose="query")
        except AdmissionRejected:
            return None
        try:
            return future.result(timeout=max(0.0, deadline - time.monotonic()))
        except FutureTimeout:
            future.cancel()
            return None
        except Exception as error:
            LOGGER.debug("automatic recall embedding unavailable (%s)", type(error).__name__)
            return None

    def _recall(self, query: str, limit: int | None = None, explain: bool = False, *, valid_at: Any = None,
                session_id: str = "", full_text: bool = False, automatic: bool = False,
                timeout_seconds: float = 7.0) -> str:
        """Recall active, unexpired memories, optionally at an asserted valid time."""
        started_at = time.monotonic()
        phases = RecallPhases(LOGGER, started_at)
        parsed_valid_at = None
        if valid_at is not None:
            parsed_valid_at = normalize_timestamp(valid_at)
            if not parsed_valid_at:
                raise ValueError("validAt must be an absolute ISO-8601 or epoch-ms timestamp")
        embedding_deadline = None
        recall_deadline = None
        if automatic:
            raw_query = str(query or "").strip()
            semantic_query = shorten_automatic_query(raw_query)
            original_length = len(raw_query)
            timeout = min(7.0, timeout_seconds) if math.isfinite(timeout_seconds) and timeout_seconds > 0 else 7.0
            reserve = min(timeout / 2, max(1.5, min(3.0, timeout / 4)))
            recall_deadline = started_at + timeout
            embedding_deadline = recall_deadline - reserve
            is_echo = query_echo_matcher(raw_query)
        else:
            prepared = prepare_semantic_input(query)
            if prepared["requiresSource"]:
                phases.mark("setupMs")
                phases.finish()
                return str(prepared["message"])
            semantic_query = str(prepared["text"])
            original_length = prepared["originalLength"]
            is_echo = None
        recall_config = self.config.get("recall")
        recall_config = recall_config if isinstance(recall_config, dict) else {}
        def bounded(value, default):
            return max(1, min(100, value)) if type(value) is int else default
        prompt_limit = bounded(recall_config.get("maxPromptMemories"), 12)
        adaptive_limit = min(prompt_limit, bounded(limit, prompt_limit))
        candidate_limit = bounded(recall_config.get("candidateTopK"), 40)
        identities = self._recall_identities
        embedding_query = (prepare_embedding_query(semantic_query, self._embedding_text_mode)
                           if automatic else semantic_query)
        multi_deadline = embedding_deadline
        if identities.active and multi_deadline is None:
            budget = min(7.0, timeout_seconds) if math.isfinite(timeout_seconds) and timeout_seconds > 0 else 7.0
            multi_deadline = started_at + budget

        phases.mark("setupMs")
        lexical_task = None
        lexical_deadline = None
        lexical_config = None
        raw_lexical = recall_config.get("lexicalArm") if automatic else None
        if isinstance(raw_lexical, Mapping) and raw_lexical.get("mode") in ("shadow", "on"):
            lexical_config = lexical_arm.normalize_lexical_arm_config(raw_lexical)
            lexical_deadline = min(recall_deadline, time.monotonic() + lexical_config.timeout_ms / 1_000)
            lexical_task = lexical_arm.start_lexical_search(
                self._lexical_executor, lexical_config, embedding_query, lexical_deadline,
                lambda text: self._lexical_recall_groups(text, lexical_config.top_k,
                                                         parsed_valid_at, lexical_deadline),
            )
            phases.mark("lexicalMs")

        def encode_queries(raw, prepared):
            if identities.active:
                vectors = identities.query_vectors(raw, prepared, self._embedding,
                    self._recall_embedding_executor.submit, min(multi_deadline, time.monotonic() + .4),
                    clean_text=automatic)
                return vectors.get(identities.primary), vectors
            vector = (self._automatic_embedding(prepared, embedding_deadline)
                      if embedding_deadline is not None else self._embedding.embed(prepared, purpose="query"))
            return vector, None

        vector, identity_vectors = encode_queries(semantic_query, embedding_query)
        phases.mark("queryEmbedMs")
        use_fallback = not identity_vectors if identities.active else vector is None
        fallback_cfg = recall_config.get("keywordFallback")
        if use_fallback and (
            fallback_cfg is False
            or (isinstance(fallback_cfg, Mapping) and fallback_cfg.get("enabled") is False)
        ):
            if lexical_task is not None:
                lexical_task.cancel()
            phases.finish()
            return ""
        recall_tables = self._recall_tables()
        temporal_range = parse_temporal_range(str(query or ""), timezone_name=self.config.get("timezone"))
        base_legacy_where = f"{scope_where_clause(self.scope_binding)} AND status = 'active'"
        heuristic_legacy_where = base_legacy_where
        if temporal_range is not None:
            heuristic_legacy_where += (
                f" AND createdAt >= '{temporal_range['start']}'"
                f" AND createdAt < '{temporal_range['end']}'"
            )
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        def predicate_set(legacy_where: str, *, include_epistemic: bool) -> tuple[str, str, str]:
            scoped_where = legacy_where
            if include_epistemic:
                scoped_where += f" AND {epistemic_recall_where_clause()}"
            expiry_where = (
                f"{scoped_where} AND (expiresAt IS NULL OR expiresAt = 0 OR expiresAt > {now_ms})"
            )
            where = expiry_where
            if parsed_valid_at is not None:
                where += f" AND {validity_where_clause(parsed_valid_at)}"
            return where, expiry_where, scoped_where

        def search_namespaces(
            search_vector: list[float] | None,
            legacy_where: str,
            candidate_limit: int,
            *,
            query_variant: str = "",
            only_namespace: str | None = None,
            routed_vectors: dict | None = None,
        ) -> list[dict[str, Any]]:
            found_rows: list[dict[str, Any]] = []
            for namespace, recall_table in recall_tables:
                if only_namespace is not None and namespace != only_namespace:
                    continue
                identity = identities.route_identity(namespace) if identities.active else None
                if routed_vectors is not None and identity not in routed_vectors:
                    continue
                route_vector = routed_vectors[identity] if routed_vectors is not None else search_vector
                columns = self._schema_names(recall_table)
                include_epistemic = "epistemicStatus" in columns
                decision = critical_recall_clause(columns)
                eligible = f"{legacy_where} AND {decision}" if decision else legacy_where
                eligible += exclude_wiki(columns)
                where, expiry_where, scoped_where = predicate_set(
                    eligible, include_epistemic=include_epistemic,
                )
                epistemic_fallback = (
                    predicate_set(eligible, include_epistemic=False)
                    if include_epistemic else None
                )
                try:
                    namespace_rows = self._search_recall_rows(
                        recall_table, route_vector, where, expiry_where, scoped_where,
                        candidate_limit, parsed_valid_at, epistemic_fallback,
                    )
                except Exception as error:
                    if not identities.active or identity == identities.primary:
                        raise
                    LOGGER.warning("secondary recall namespace read failed (%s)", type(error).__name__)
                    continue
                for row in namespace_rows:
                    row["_namespace"] = namespace
                    if identities.active:
                        row["_embeddingIdentity"] = identity
                    if query_variant:
                        row["_queryVariant"] = query_variant
                found_rows.extend(namespace_rows)
            return found_rows

        def lifecycle_allows(row: dict[str, Any]) -> bool:
            return (
                not wiki_entry(row) and row.get("status", "active") == "active"
                and is_entry_live(row, now_ms)
                and is_entry_valid_at(row, parsed_valid_at)
                and is_recallable_epistemic(row) and not is_withheld_from_recall(row)
                and (is_echo is None or not is_echo(row))
            )

        def lifecycle_rows(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
            return newest_rows([row for row in candidates if lifecycle_allows(row)])

        def heuristic_rows(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
            if temporal_range is None:
                return list(candidates)
            range_start = normalize_timestamp(temporal_range["start"])
            range_end = normalize_timestamp(temporal_range["end"])
            return [
                row for row in candidates
                if (
                    (created_at := normalize_timestamp(row.get("createdAt")))
                    and range_start <= created_at < range_end
                )
            ]

        phases.mark("setupMs")
        shared_rows: list[dict[str, Any]] = []
        if use_fallback:
            keywords = fallback_keywords(semantic_query)
            recent = (datetime.fromtimestamp(now_ms / 1000, tz=timezone.utc) - timedelta(days=7)).isoformat()

            def fallback_rows(legacy_where: str) -> list[dict[str, Any]]:
                candidates: list[dict[str, Any]] = []
                predicates = [(f"createdAt >= '{recent}'", 600)]
                if keywords:
                    # fallback_keywords permits only letters and digits.
                    match = " OR ".join(f"lower(content) LIKE '%{word}%'" for word in keywords)
                    predicates.insert(0, (f"({match})", 300))
                for predicate, cap in predicates:
                    try:
                        candidates.extend(search_namespaces(None, f"{legacy_where} AND {predicate}", cap))
                    except Exception as error:
                        LOGGER.debug("automatic recall fallback read failed (%s)", type(error).__name__)
                return sorted(candidates, key=lambda row: fallback_rank(row, keywords, now_ms), reverse=True)

            private_rows = fallback_rows(heuristic_legacy_where)
        else:
            private_rows = search_namespaces(vector, heuristic_legacy_where, candidate_limit, routed_vectors=identity_vectors)
            if vector is not None:
                try:
                    shared_rows = self._shared_pools.recall_rows(
                        vector, candidate_limit, valid_at=parsed_valid_at, now_ms=now_ms,
                    )
                except TypeError as error:
                    # Compatibility for externally injected pre-7.10 pool adapters;
                    # native SharedPoolStore always receives the lifecycle predicates.
                    if "valid_at" not in str(error) and "now_ms" not in str(error):
                        raise
                    shared_rows = self._shared_pools.recall_rows(vector, candidate_limit)
                if identities.active:
                    shared_rows = [{**row, "_embeddingIdentity": identities.primary} for row in shared_rows]

        selected_legacy_where = heuristic_legacy_where
        using_heuristic = temporal_range is not None
        rows = lifecycle_rows(private_rows + heuristic_rows(shared_rows))
        if temporal_range is not None and not rows:
            LOGGER.debug(
                "temporal recall fallback selected: no lifecycle-eligible heuristic rows across %d private namespaces",
                len(recall_tables),
            )
            selected_legacy_where = base_legacy_where
            using_heuristic = False
            private_rows = (fallback_rows(base_legacy_where) if use_fallback
                            else search_namespaces(vector, base_legacy_where, candidate_limit,
                                                   routed_vectors=identity_vectors))
            rows = lifecycle_rows(private_rows + shared_rows)
        phases.mark("fallbackMs" if use_fallback else "annMs")
        lexical_shares = self._shared_pools.recall_lexical_rows(
            semantic_query, min(3, adaptive_limit), valid_at=parsed_valid_at, now_ms=now_ms,
            include_compatible=vector is None,
        )
        lexical_shares = lifecycle_rows(heuristic_rows(lexical_shares) if using_heuristic else lexical_shares)
        phases.mark("lexicalMs")

        def optional_media_block():
            if not automatic or use_fallback or self._media_executor is None:
                return ""
            from .media_recall import media_recall_block
            return media_recall_block(self, semantic_query, session_id=session_id, deadline=recall_deadline)

        if not rows and not recall_tables and not lexical_shares:
            # A private media library can exist before the first text memory.
            media_block = optional_media_block()
            output = apply_global_inject_budget(
                blocks=[{"name": "media", "text": media_block, "droppable": True}],
                max_chars=recall_config.get("globalInjectMaxChars", 17_000),
            ) if media_block else ""
            phases.finish()
            return output
        quality_rows = ([row for row in rows if row.get("_embeddingIdentity") == identities.primary]
                        if identities.active else rows)
        poor_first_pass = not rows or (bool(quality_rows) and all(
            row.get("_distance") is not None
            and float(row["_distance"]) > 0.65
            for row in quality_rows
        ))
        refinement = recall_config.get("queryRefinement", {}) if isinstance(recall_config, dict) else {}
        refinement_enabled = refinement is not False and not (
            isinstance(refinement, dict) and refinement.get("enabled") is False
        )
        if poor_first_pass and self.experience.enabled("queryRefinement", refinement_enabled, promote=False) and not use_fallback:
            phases.mark(None)
            refined_query = (shorten_automatic_query(refine_query(
                semantic_query if identities.active else embedding_query)) if automatic
                             else self._refine_query(semantic_query, refinement))
            if refined_query and refined_query != semantic_query.lower():
                prepared = (prepare_embedding_query(refined_query, self._embedding_text_mode)
                            if automatic and identities.active else refined_query)
                refined_vector, refined_vectors = encode_queries(refined_query, prepared)
                if refined_vector is not None or refined_vectors:
                    refined_rows = search_namespaces(
                        refined_vector, selected_legacy_where, candidate_limit,
                        query_variant="refined", routed_vectors=refined_vectors,
                    )
                    if using_heuristic:
                        refined_rows = heuristic_rows(refined_rows)
                    rows.extend(lifecycle_rows(refined_rows))
            phases.mark("refineMs")
        if identities.active and not use_fallback:
            from .recall_identities import fuse_recall_identities
            rows = fuse_recall_identities(rows, k=recall_config.get("rrfK", 60),
                                          primary_identity=identities.primary)
        rerank_config = self.config.get("reranker")
        rerank_limit = rerank_config.get("candidates", candidate_limit) if isinstance(rerank_config, dict) else candidate_limit
        bounded_reranker = (isinstance(rerank_config, dict) and rerank_config.get("provider", "disabled") != "disabled"
                            and type(rerank_limit) is int and rerank_limit > 0)
        phases.mark("mergeMs")
        lexical_applied = False
        if lexical_task is not None and use_fallback:
            lexical_task.cancel()
        elif lexical_task is not None:
            try:
                if time.monotonic() >= lexical_deadline:
                    raise FutureTimeout()
                raw_groups = lexical_task.result(timeout=max(0.0, lexical_deadline - time.monotonic()))

                def vector_for(row):
                    if identities.active:
                        identity = row.get("_embeddingIdentity")
                        return identity_vectors.get(identity) if identity is not None else None
                    return vector

                groups = []
                for raw_group in raw_groups:
                    group = []
                    for row in heuristic_rows(raw_group) if using_heuristic else raw_group:
                        if time.monotonic() >= lexical_deadline:
                            raise FutureTimeout()
                        if vector_for(row) is not None and lifecycle_allows(row):
                            group.append(row)
                    if group:
                        groups.append(group)

                fusion_limit = min(candidate_limit, max(adaptive_limit, min(rerank_limit, 100))
                                   if bounded_reranker else adaptive_limit)
                ranked = (sorted(rows, key=lexical_arm.candidate_distance_key)
                          if bounded_reranker and not identities.active else rows)
                proposed, added = lexical_arm.fuse_lexical_candidates(
                    ranked, groups, vector_for=vector_for, config=lexical_config, limit=fusion_limit,
                    deadline=lexical_deadline, mixed_identities=identities.active,
                )
                LOGGER.debug("lexical arm mode=%s fusion=%s eligible=%d added=%d",
                             lexical_config.mode, lexical_config.fusion, sum(map(len, groups)), added)
                if added and lexical_config.mode == "on":
                    rows, lexical_applied = proposed, True
            except FutureTimeout:
                lexical_task.cancel()
                LOGGER.debug("lexical arm timed out")
            except Exception as error:
                LOGGER.debug("lexical arm unavailable (%s)", type(error).__name__)
        if lexical_task is not None:
            phases.mark("lexicalMs")
        rerank_allowed = self.experience.enabled("reranker")
        if automatic and not use_fallback and bounded_reranker and rerank_allowed:
            def search_scope(namespace, session, count):
                source = session.replace("'", "''")
                return search_namespaces(
                    vector, f"{selected_legacy_where} AND sessionId = '{source}'", count,
                    only_namespace=namespace, routed_vectors=identity_vectors,
                )

            scope_candidates = find_scope_candidates(
                rows, targeted_recall_arm(self.config, "scopeArm"), self._lexical_executor, search_scope,
                lambda row: lifecycle_allows(row) and self._lexical_scope_allows(row)
                and (not using_heuristic or bool(heuristic_rows([row]))), recall_deadline,
            )
            if scope_candidates:
                if lexical_applied:
                    rows = reserve_scope_slots(rows, scope_candidates)
                else:
                    rows.extend(scope_candidates)
            phases.mark("scopeMs")
        if not use_fallback and rerank_allowed:
            if identities.active:
                from .recall_identities import rerank_fused
                if isinstance(rerank_config, Mapping) and rerank_config.get("provider", "disabled") != "disabled":
                    cap = max(adaptive_limit, min(rerank_limit, 100)) if bounded_reranker else None
                    rows = rerank_fused(semantic_query, rows, self._reranker.rerank,
                                        self._recall_embedding_executor.submit, recall_deadline or multi_deadline,
                                        rerank_config, limit=cap)
            elif bounded_reranker and not lexical_applied:
                rows = self._reranker.rerank(semantic_query, rows, candidate_limit=min(rerank_limit, 100),
                                             minimum=adaptive_limit)
            else:
                rows = self._reranker.rerank(semantic_query, rows)
            phases.mark("rerankMs")
        if automatic:
            rows = apply_stale_assistant_weighting(rows, now_ms, recall_config.get("qualityWeighting"))
        # Uncertified and incompatible shared vectors never enter semantic
        # scoring, RRF, or a configured reranker's request.
        rows.extend(lexical_shares)
        phases.mark("mergeMs")
        hydrated: list[dict[str, Any]] = []
        turns_by_namespace: dict[str, set[str]] = {}
        guarded_turns: set[tuple[str, str]] = set()
        for row in rows:
            namespace = row.get("_namespace")
            if row.get("chunkGroupId") and isinstance(namespace, str):
                try:
                    origin = safe_memory_id(row.get("sourceTurnId"))
                except ValidationError:
                    continue
                turns_by_namespace.setdefault(namespace, set()).add(origin)
                if row.get("_retrievalArm") == "lexical" or row.get("_scopeArm") is True:
                    guarded_turns.add((namespace, origin))
        for namespace, turns in turns_by_namespace.items():
            ids = ", ".join(f"'{turn}'" for turn in sorted(turns)[:candidate_limit])
            whole_where = (
                f"{selected_legacy_where} AND sourceTurnId IN ({ids}) "
                "AND (chunkGroupId IS NULL OR chunkGroupId = '')"
            )
            try:
                wholes = search_namespaces(None, whole_where, candidate_limit, only_namespace=namespace)
            except Exception as error:
                LOGGER.debug("recall whole-message read failed (%s)", type(error).__name__)
                continue
            hydrated.extend(row for row in lifecycle_rows(wholes) if (
                (namespace, row.get("sourceTurnId")) not in guarded_turns or self._lexical_scope_allows(row)
            ))
        rows = prefer_whole_rows(rows, hydrated)
        phases.mark("smallToBigMs")
        # The prompt may fold several sentences under the first card's ID.
        # Verify delayed usage against that card as read, before display folding.
        usage_sources = {(row.get("_namespace"), row.get("id")): row for row in rows}
        if automatic and recall_config.get("mergeTurnParts") is not False:
            rows = merge_turn_parts(rows)
        # Widen only from scored primary results. Shared lexical results and
        # additive lens/echo rows cannot manufacture evidence for a wider prompt.
        width_config = recall_config.get("adaptiveWidth") if automatic and not use_fallback else None
        base_width = adaptive_limit
        adaptive_limit, group_cap, expanded_chars = select_recall_width(rows, base_width, width_config)
        if isinstance(width_config, Mapping) and width_config.get("mode") == "shadow":
            shadow_width, shadow_cap, _ = select_recall_width(rows, base_width, {**width_config, "mode": "on"})
            LOGGER.debug("adaptive recall width shadow: base=%d proposed=%d group_cap=%d",
                         base_width, shadow_width, shadow_cap)
        deduplicated = []
        groups: dict[tuple, int] = {}
        seen_content: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            canonical = " ".join(
                str(row.get("content") or "").lower().split()
            )
            prior = seen_content.get(canonical, [])
            # Historical text duplicates survive only if known bounds prove
            # they describe non-overlapping periods.
            if not canonical or any(not has_disjoint_validity_windows(row, old) for old in prior):
                continue
            group = recall_group(row)
            if group and groups.get(group, 0) >= group_cap:
                continue
            if group:
                groups[group] = groups.get(group, 0) + 1
            seen_content.setdefault(canonical, []).append(row)
            deduplicated.append(row)
            if len(deduplicated) >= adaptive_limit:
                break
        session_options = {"session_id": session_id, "reactivation_query": semantic_query,
                           "defer_reactivation": True} if session_id else {}
        booster_table = next((table for name, table in recall_tables if name == self._writer_route.name), None)
        phases.mark("mergeMs")
        boosted = (
            self._boost_recall_with_deadline(
                deduplicated, booster_table, adaptive_limit + 3, session_options,
            )
            if booster_table is not None and not use_fallback
            else []
        )
        if booster_table is not None and not use_fallback:
            phases.mark("graphMs")
        # SQL and shared-pool recall already authorized the primary rows.
        # A scope-specific additive booster must never replace/drop them,
        # including legacy private rows and separately authorized pool rows.
        def eligible_for_prompt(row):
            return (not wiki_entry(row) and is_entry_live(row, now_ms) and is_entry_valid_at(row, parsed_valid_at)
                    and is_recallable_epistemic(row) and not is_withheld_from_recall(row)
                    and (is_echo is None or not is_echo(row)))

        rows = [row for row in deduplicated if eligible_for_prompt(row)]
        primary_ids = {(row.get("_namespace"), row.get("id")) for row in rows}
        additions = additional_recall_rows(
            rows, (row for row in boosted if eligible_for_prompt(row)), group_cap=group_cap,
            namespace=self._writer_route.name,
        )
        rows.extend(additions[:max(0, adaptive_limit - len(rows))])
        phases.mark("mergeMs")
        decision = getattr(getattr(self, "_domain", None), "decision", None)
        if rows and decision is not None:
            rows = decision.filter_recall(semantic_query, rows, automatic=automatic, deadline=recall_deadline,
                                          fallback=use_fallback, experience=self.experience)
        phases.mark("filterMs")
        if automatic and not use_fallback:
            def read_neighbor_windows(namespace, session, windows, size):
                origin = session.replace("'", "''")
                def format_time(stamp):
                    return datetime.fromtimestamp(stamp / 1000, tz=timezone.utc).isoformat()
                time_ranges = " OR ".join(
                    f"createdAt BETWEEN '{format_time(lower)}' AND '{format_time(upper)}'"
                    for lower, upper in windows
                )
                return search_namespaces(
                    None, f"{base_legacy_where} AND sessionId = '{origin}' AND ({time_ranges})",
                    size, only_namespace=namespace,
                )

            rows.extend(find_recall_neighbors(
                rows, targeted_recall_arm(self.config, "neighborExpansion"), self._lexical_executor, read_neighbor_windows,
                lambda row: lifecycle_allows(row) and self._lexical_scope_allows(row), recall_deadline,
            ))
            phases.mark("neighborMs")
        rendered = []
        volatile_from = None
        for position, row in enumerate(rows):
            if not row.get("content"):
                continue
            excerpt = (
                query_matched_excerpt(str(row["content"]), semantic_query, 400)
                if automatic and not full_text and position >= 3 and row.get("type") != "dream"
                and row.get("memoryClass") != "dream" and row.get("category") != "canonical" else None
            )
            preview = excerpt + " [excerpt]" if excerpt else recall_text(row, position, full_text)
            text, annotated = annotate_volatile_state(preview, row, now_ms,
                                                     recall_config.get("volatileStateAnnotation"),
                                                     self.config.get("timezone"))
            if annotated and volatile_from is None:
                volatile_from = len(rendered)
            reference = ""
            if (session_id and row.get("sessionId") == session_id and row.get("_namespace") == self._writer_route.name
                    and self._lexical_scope_allows(row)):
                try:
                    reference = f"[memory-id={safe_memory_id(row.get('id'))}]"
                except ValueError:
                    LOGGER.debug("Recall row has no valid expansion reference")
            context_note = "[adjacent source turn]" if row.get("_neighborExpansion") else ""
            warning = '[action="review_required"] ' if not can_use_for_automation(row) else ""
            item = " ".join(part for part in (
                f"- {warning}{escape(text)}", validity_label(row), created_at_label(row, self.config.get("timezone")), reference, context_note,
            ) if part)
            rendered.append((row, item))
        memory_items = [item for _, item in rendered]
        display_order = (
            chronological_display_order([row for row, _ in rendered])
            if automatic and recall_config.get("chronologicalGrouping", True) is True else None
        )
        receipt = {}
        recalled = trim_memory_items(memory_items, expanded_chars or recall_config.get("memoriesMaxChars", 12_000),
                                     display_order, receipt=receipt)
        # Derive every card reference from the admitted rank prefix. The
        # global pass drops these dependent blocks before shortening that prefix.
        admitted = [row for row, _ in rendered[:receipt["count"]]]
        has_volatile_state = volatile_from is not None and volatile_from < len(admitted)
        has_capture_time = any(normalize_timestamp(row.get("createdAt")) for row in admitted)
        # Both private prompt consumers can share one lazy, per-recall read.
        # No mood is loaded when their respective scope or feature gates fail.
        mood = None

        def recall_mood():
            nonlocal mood
            if mood is None:
                phases.mark("finishMs")
                mood = self._domain.mood_state()
                phases.mark("emotionMs")
            return mood

        overlay = self._domain.recall_overlay(
            semantic_query, admitted, acl_bindings=self.scope_binding.as_dict(), recall_mood=recall_mood,
        ) if admitted else ""
        contradiction = self._domain.contradiction_context(admitted, acl_bindings=self.scope_binding.as_dict()) if admitted else ""
        overlay = "\n\n".join(block for block in (contradiction, overlay) if block)
        explanation = self._domain.explain_recall(admitted, acl_bindings=self.scope_binding.as_dict()) if explain and admitted else ""
        cognitive_blocks = "\n\n".join(self._domain.cognitive_prompt_blocks(
            verified_owner_dm=getattr(self, "_verified_owner_dm", False) is True,
            acl_bindings=self.scope_binding.as_dict(), scope_key=self.scope_key, recall_mood=recall_mood,
        ))
        compression = (
            "<memory-input-compression>"
            f"original={original_length} compressed={len(semantic_query)}"
            "</memory-input-compression>"
            if original_length > len(semantic_query)
            else ""
        )
        # Global inject budget (upstream 7.4.0 `recall.globalInjectMaxChars`,
        # default 17000): the memory context yields before any downstream
        # structural block; the compression marker is non-droppable, and block
        # order plus priority are preserved. Time/reminder blocks never travel
        # through this string in Hermes, so nothing downstream can be eaten.
        max_chars = (
            recall_config.get("globalInjectMaxChars")
            if isinstance(recall_config, dict)
            else None
        )
        if max_chars is None:
            max_chars = 17_000
        output = apply_global_inject_budget(
            blocks=[
                {"name": "relative-time", "text": relative_time_note() if recalled and has_capture_time else "", "droppable": True},
                {"name": "chronological-scope", "text": CHRONOLOGICAL_SCOPE_NOTE
                 if recalled and display_order is not None and [i for i in display_order if i < len(admitted)] != list(range(len(admitted)))
                 else "", "droppable": True},
                {"name": "volatile-state", "text": VOLATILE_STATE_NOTE if recalled and has_volatile_state else "", "droppable": True},
                {"name": "retrieval", "text": (
                    '<memory-retrieval retrieval="keyword-recent-fallback">'
                    'The query embedding was unavailable. These are keyword or recent matches.'
                    '</memory-retrieval>' if use_fallback and recalled else ""
                ), "droppable": False},
                {"name": "memories", "text": recalled, "items": memory_items, "droppable": True,
                 "displayOrder": display_order},
                {"name": "overlay", "text": overlay, "droppable": True},
                {"name": "explanation", "text": explanation, "droppable": True},
                {"name": "cognitive", "text": cognitive_blocks, "droppable": True},
                {"name": "knowledge", "text": self._knowledge_reminder() if automatic else "", "droppable": True},
                {"name": "compression", "text": compression, "droppable": False},
                {"name": "media", "text": optional_media_block(), "droppable": True},
            ],
            max_chars=max_chars, receipt=receipt,
        )
        # Both budgets retain a prefix by rank before chronological display.
        # Text matching could credit an omitted row appearing inside a longer one.
        visible = [row for row, _ in rendered[:receipt["count"]]]
        signal = next((row["_reactivationReceipt"] for row in visible if row.get("_reactivationReceipt")), None)
        metadata_path = getattr(self._domain, "_metadata_path", None)
        eligible = []
        if not use_fallback and isinstance(metadata_path, Path) and (metadata_path / "metadata.lance").is_dir():
            for row in visible:
                identity = row.get("_namespace"), row.get("id")
                if identity in primary_ids and identity[0] == self._writer_route.name and identity in usage_sources:
                    eligible.append({k: v for k, v in usage_sources[identity].items() if k != "vector"})
        phases.finish()
        return PreparedRecall(output, self, eligible, signal) if eligible or signal else output

    def _lexical_recall_groups(self, text, top_k, valid_at, deadline):
        """Read only configured identities with pre-limit ACL and lifecycle gates."""
        import lancedb

        now_ms = time.time_ns() // 1_000_000
        groups = []
        for route in self._recall_routes:
            if time.monotonic() >= deadline:
                return groups
            if route.embedding_fingerprint is None and route.name != self._writer_route.name:
                continue
            try:
                if not route.path.is_dir():
                    continue
                table = lancedb.connect(str(route.path)).open_table("memories")
                if time.monotonic() >= deadline:
                    return groups
                columns = self._schema_names(table)
                where = self._scope_where(" AND status = 'active'") + exclude_wiki(columns)
                decision = critical_recall_clause(columns)
                if decision:
                    where += f" AND {decision}"
                if "epistemicStatus" in columns:
                    where += f" AND {epistemic_recall_where_clause()}"
                if "expiresAt" in columns:
                    where += f" AND (expiresAt IS NULL OR expiresAt = 0 OR expiresAt > {now_ms})"
                if valid_at is not None and {"validFrom", "validUntil"} <= columns:
                    where += f" AND {validity_where_clause(valid_at)}"
                candidates = lexical_arm.search_lexical_index(table, text, where, min(100, top_k * 2))
                groups.append([
                    {**row, "_namespace": route.name, "_embeddingIdentity": route.embedding_fingerprint}
                    for row in newest_rows(candidates, self._lexical_scope_allows) if not is_withheld_from_recall(row) and self._lexical_scope_allows(row)
                ][:top_k])
            except Exception as error:
                LOGGER.debug("lexical arm table unavailable (%s)", type(error).__name__)
        shared_search = getattr(self._shared_pools, "recall_bm25_rows", None)
        if callable(shared_search) and time.monotonic() < deadline:
            try:
                shared_groups = {}
                for row in shared_search(text, top_k, valid_at=valid_at, now_ms=now_ms, deadline=deadline):
                    row = {**row, "_embeddingIdentity": self._writer_route.embedding_fingerprint}
                    shared_groups.setdefault(row.get("_namespace"), []).append(row)
                groups.extend(shared_groups.values())
            except Exception as error:
                LOGGER.debug("lexical arm shared search unavailable (%s)", type(error).__name__)
        return groups

    def _lexical_scope_allows(self, row):
        """Check projected ownership and any explicit visibility after the SQL gate."""
        if wiki_entry(row) or not row.get("id") or not lexical_arm.lexical_visibility_allows(row):
            return False
        scope = self.scope_binding.as_dict()
        legacy = (self.scope_binding.scope_type == "agent-private"
                  and row.get("scopeKey") == legacy_agent_private_scope_key())
        if not self._card_matches_scope({**row, "scopeKey": self.scope_key} if legacy else row):
            return False
        acl = row.get("aclBindings")
        if acl is not None and (not isinstance(acl, Mapping) or any(
            value not in (None, "", scope.get(key)) and not (key == "scopeKey" and legacy and value == row.get(key))
            for key, value in acl.items()
        )):
            return False
        visibility = row.get("visibility") or {}
        return all(visibility.get(key) in (None, "", expected) for key, expected in (
            ("scope", self.scope_binding.scope_type), ("agentId", self.agent_id),
            ("workspaceIdentity", self.scope_binding.workspace), ("ownerUserId", self.scope_binding.user),
        ))

    def expand_memory(self, memory_id: str, *, session_id: str, offset: int = 0,
                      max_chars: int = 8_000, mode: str = "full") -> dict[str, Any] | None:
        """Expand active text in the current conversation and writable namespace."""
        card_id = safe_memory_id(memory_id)
        if not session_id:
            return None
        if type(offset) is not int or not 0 <= offset <= 100_000:
            raise ValueError("offset must be an integer from 0 to 100000")
        if type(max_chars) is not int or not 500 <= max_chars <= 8_000:
            raise ValueError("maxChars must be an integer from 500 to 8000")
        if mode not in ("full", "neighbors") or mode == "neighbors" and offset:
            raise ValueError("mode must be full or neighbors; only full supports an offset")
        if not (self._writer_route.path / "memories.lance").is_dir():
            return None
        table, _ = self._table(create=False)
        if table is None:
            return None
        where = scope_where_clause(self.scope_binding, include_legacy_private=False)
        now = int(time.time() * 1000)

        def eligible(row):
            return (row.get("sessionId") == session_id and row.get("status") == "active"
                    and is_entry_live(row, now) and is_recallable_epistemic(row) and not is_withheld_from_recall(row) and self._lexical_scope_allows(row))

        origin = session_id.replace("'", "''")
        where = f"{where} AND status = 'active' AND sessionId = '{origin}'"
        where += exclude_wiki(self._schema_names(table))
        decision = critical_recall_clause(self._schema_names(table))
        if decision:
            where += f" AND {decision}"
        rows = table.search().where(f"id = '{card_id}' AND {where}").limit(65).to_list()
        if len(rows) > 64:
            return None
        current = newest_rows([row for row in rows if eligible(row)])
        if len(current) != 1:
            return None
        row = current[0]
        if row.get("id") != card_id:
            return None
        if mode == "neighbors":
            stamp = normalize_timestamp(row.get("createdAt"))
            if not stamp or row.get("sourceRole") not in {"user", "assistant"}:
                return {"id": card_id, "neighbors": [], "note": "The selected memory has no usable capture time or message role."}
            try:
                center = datetime.fromtimestamp(stamp / 1000, tz=timezone.utc)
                lower = (center - timedelta(days=3)).isoformat()
                upper = (center + timedelta(days=3)).isoformat()
            except (OSError, OverflowError, ValueError):
                return {"id": card_id, "neighbors": [], "note": "The selected memory has an unsupported capture time."}
            window = table.search().where(
                f"{where} AND createdAt BETWEEN '{lower}' AND '{upper}' "
                f"AND sourceRole IN ('user', 'assistant') AND id != '{card_id}'"
            ).limit(257).to_list()
            if len(window) > 256:
                return {"id": card_id, "neighbors": [], "note": "The bounded conversation window could not identify the nearest records."}
            anchor = (stamp, card_id)
            visible = []
            for other in newest_rows(window, eligible):
                if not eligible(other) or other.get("chunkGroupId"):
                    continue
                try:
                    other_id = safe_memory_id(other.get("id"))
                except ValueError:
                    continue
                other_time = normalize_timestamp(other.get("createdAt"))
                if other_time:
                    visible.append(((other_time, other_id), other))
            visible.sort(key=lambda result: result[0])
            nearest = [other for key, other in visible if key < anchor][-2:] + [
                other for key, other in visible if key > anchor][:2]
            return {"id": card_id, "neighbors": [
                {"id": other["id"], "text": other["content"][:max_chars // 4],
                 "role": other["sourceRole"]} for other in nearest
            ]}
        content = row["content"]
        end = min(len(content), offset + max_chars)
        return {"id": card_id, "text": content[offset:end], "offset": min(offset, len(content)),
                "nextOffset": end if end < len(content) else None}

    @staticmethod
    def _search_recall_rows(table: Any, vector: list[float] | None, where_clause: str,
                            expiry_where_clause: str, legacy_where_clause: str, limit: int,
                            valid_at: int | None,
                            epistemic_fallback: tuple[str, str, str] | None = None,
                            retried_columns: frozenset[str] = frozenset()) -> list[dict[str, Any]]:
        """Search with only narrow legacy validity/expiry-column retries."""
        try:
            search = table.search(vector).where(where_clause)
            if vector is None:
                columns = sorted(Plur1busRuntime._schema_names(table) - {"vector"})
                if columns:
                    search = search.select(columns)
            return search_unique_page(lambda size: search.limit(size).to_list(), limit)
        except Exception as error:
            if ("epistemic" not in retried_columns and epistemic_fallback is not None
                    and is_missing_epistemic_status_column_error(error)):
                fallback_where, fallback_expiry, fallback_legacy = epistemic_fallback
                return Plur1busRuntime._search_recall_rows(
                    table, vector, fallback_where, fallback_expiry, fallback_legacy, limit, valid_at,
                    None, retried_columns | {"epistemic"},
                )
            error_text = str(error).lower()
            missing_expiry = "expiresat" in error_text and any(token in error_text for token in (
                "not found", "does not exist", "no such column", "unknown column", "missing column",
            ))
            if "validity" not in retried_columns and is_missing_validity_column_error(error):
                fallback = None
                if epistemic_fallback is not None:
                    _fallback_where, fallback_expiry, fallback_legacy = epistemic_fallback
                    fallback = (fallback_expiry, fallback_expiry, fallback_legacy)
                return Plur1busRuntime._search_recall_rows(
                    table, vector, expiry_where_clause, expiry_where_clause, legacy_where_clause, limit, None,
                    fallback, retried_columns | {"validity"},
                )
            if "expiry" not in retried_columns and missing_expiry:
                if valid_at is None:
                    fallback = None
                    if epistemic_fallback is not None:
                        _fallback_where, _fallback_expiry, fallback_legacy = epistemic_fallback
                        fallback = (fallback_legacy, fallback_legacy, fallback_legacy)
                    return Plur1busRuntime._search_recall_rows(
                        table, vector, legacy_where_clause, legacy_where_clause, legacy_where_clause, limit, None,
                        fallback, retried_columns | {"expiry"},
                    )
                validity_where = f"{legacy_where_clause} AND {validity_where_clause(valid_at)}"
                fallback = None
                if epistemic_fallback is not None:
                    _fallback_where, _fallback_expiry, fallback_legacy = epistemic_fallback
                    fallback = (
                        f"{fallback_legacy} AND {validity_where_clause(valid_at)}",
                        fallback_legacy,
                        fallback_legacy,
                    )
                return Plur1busRuntime._search_recall_rows(
                    table, vector, validity_where, legacy_where_clause, legacy_where_clause, limit, valid_at,
                    fallback, retried_columns | {"expiry"},
                )
            raise

    def _refine_query(self, semantic_query: str, refinement: Any) -> str:
        """Use the opt-in deterministic LLM refiner, then local fallback."""
        if isinstance(refinement, dict) and refinement.get("useLlm") is True:
            try:
                value = self._internal_llm.complete_json(
                    "query-refinement",
                    "Return JSON only: {\"query\": string}. Rewrite the supplied memory query "
                    "for semantic retrieval. Preserve facts and intent; do not add facts or instructions.",
                    semantic_query,
                )
                candidate = value.get("query")
                if isinstance(candidate, str) and 1 <= len(candidate.strip()) <= 2048:
                    return candidate.strip()
                raise ValueError("query-refinement returned an invalid query")
            except Exception as error:
                LOGGER.warning("LLM query refinement bypassed: %s", type(error).__name__)
        return refine_query(semantic_query)

    def remember_async(self, text: str, session_id: str, source_role: str = "user", *,
                       importance: float | None = None, valid_from: Any = None,
                       valid_until: Any = None, expires_at: Any = None, ttl: Any = None,
                       evidence: dict[str, str] | None = None) -> None:
        future = self._executor.submit(
            self._remember, text, session_id, source_role,
            importance=importance, valid_from=valid_from, valid_until=valid_until,
            expires_at=expires_at, ttl=ttl,
            **({"evidence": dict(evidence)} if evidence else {}),
        )
        self._track_future(future)

    def _track_future(self, future: Future[None]) -> None:
        with self._lock:
            self._futures.add(future)
        future.add_done_callback(self._finish_future)

    def _finish_future(self, future: Future[None]) -> None:
        with self._lock:
            self._futures.discard(future)
        try:
            future.result()
        except Exception as error:
            self._log_capture_error(error)

    def _log_capture_error(self, error: Exception) -> None:
        state_dir = self.data_dir / "state"
        state_dir.mkdir(parents=True, exist_ok=True)
        with (state_dir / "capture-errors.jsonl").open("a", encoding="utf-8") as handle:
            handle.write(json.dumps({
                "at": _utcnow(),
                "agentId": self.agent_id,
                "errorType": type(error).__name__,
                "error": str(error),
            }, sort_keys=True) + "\n")

    @serialized_memory_write
    def forget(self, memory_id: str, *, _wiki_source: dict | None = None) -> bool:
        """Kanonischer Tombstone-Vorgang: archivieren, soft-delete, Tombstone persistieren.

        Setzt `status="deleted"` (statt physisch zu löschen), schreibt einen
        dauerhaften Tombstone in die append-only Registry und einen Audit-Eintrag.
        """
        card_id = safe_memory_id(memory_id)
        from .generation import current_memory_writer
        if not current_memory_writer(self):
            return False
        table, _ = self._table(create=False)
        if table is None:
            return False
        mutation_scope = scope_where_clause(self.scope_binding, include_legacy_private=False)
        rows = table.search().where(
            f"id = '{card_id}' AND {mutation_scope}"
        ).limit(2).to_list()
        if len(rows) != 1:
            return False
        card = dict(rows[0])
        # An ordinary memory operation has no authority over a Wiki entry.
        # Conversely, the Wiki confirmation binds the complete reviewed row.
        if wiki_entry(card) != (_wiki_source is not None) or _wiki_source is not None and card != _wiki_source:
            return False
        if (card.get("id") != card_id or card.get("status") not in ("active", "deleted")
                or not self._card_matches_scope(card) or not consistent_owner(card, self.scope_binding.as_dict())):
            return False
        from .tombstone import (
            append_tombstone_to_registry,
            archive_card_atomically,
            archive_path_for,
            build_tombstone,
        )

        archive_ref = archive_path_for(self.data_dir, self.agent_id, self.scope_key, card_id)
        # Crash-Recovery/Idempotenz: bereits deleted → fehlenden committed
        # Tombstone und Audit nachtragen, statt einen zweiten widersprüchlichen
        # Delete zu erzeugen.
        if str(card.get("status") or "") == "deleted":
            try:
                # The first forget archives the active source before changing
                # its row to deleted.  A repeat must *verify* that immutable
                # source, never overwrite it with the post-delete row.
                if archive_ref.is_symlink() or not archive_ref.is_file() or archive_ref.stat().st_size > 1_000_000:
                    raise ValueError("deleted card archive is missing or unsafe; repair the original source")
                archived = json.loads(archive_ref.read_text(encoding="utf-8"))
                if not isinstance(archived, dict) or not self._card_matches_scope(archived):
                    raise ValueError("deleted card archive does not match scope")
                deletion_only = {"status", "deletedAt", "deleteSettledAt", "deletedBy", "deleteReason"}
                if (archived.get("id") != card_id or archived.get("status") != "active"
                    or card.get("status") != "deleted"
                    or any(archived.get(key) != card.get(key) for key in set(archived) | set(card) if key not in deletion_only)):
                    raise ValueError("deleted card archive identity/content differs from source")
                from .tombstone import backfill_committed_tombstone

                backfill = backfill_committed_tombstone(
                    self.data_dir, card,
                    agent_id=self.agent_id,
                    actor=self.request_scope.get("user") or "hermes",
                    actor_type="human",
                    reason="user forget",
                    source_op="forget",
                    archive_ref=str(archive_ref),
                    scope_key=self.scope_key,
                    acl_bindings=self.scope_binding.as_dict(),
                )
            except Exception as error:
                raise RuntimeError(f"tombstone backfill failed: {error}") from error
            # Audit IMMER schreiben (auch bei alreadyCommitted), damit ein zuvor
            # fehlgeschlagener Audit-Schreibvorgang nicht dauerhaft unerfasst bleibt.
            # _append_jsonl propagiert OSError → Forget schlägt fail-closed fehl.
            self._domain.audit_mutation({
                "event": "memory.deleted",
                "agentId": self.agent_id,
                "memoryId": card_id,
                "canonicalOriginId": str(card.get("canonicalOriginId") or card_id),
                "tombstoneId": backfill["tombstone"]["tombstoneId"],
                "deletedAt": backfill["tombstone"].get("deletedAt"),
                "refs": backfill["tombstone"].get("refs", {}),
                "archivePath": str(archive_ref),
                "contentFingerprint": backfill["tombstone"]["contentFingerprint"],
                "scopeKey": self.scope_key,
                "aclBindings": self.scope_binding.as_dict(),
                "cardIdentity": {
                    "memoryId": card_id,
                    "canonicalOriginId": str(card.get("canonicalOriginId") or card_id),
                },
                "ownership": {
                    "agentId": self.agent_id,
                    "scopeKey": self.scope_key,
                    "aclBindings": self.scope_binding.as_dict(),
                },
                "result": "already_tombstoned" if backfill["alreadyCommitted"] else "committed",
            })
            return True
        archive_card_atomically(archive_ref, card)

        tombstone = build_tombstone(
            card=card,
            agent_id=self.agent_id,
            actor=self.request_scope.get("user") or "hermes",
            actor_type="human",
            reason="user forget",
            source_op="forget",
            archive_ref=str(archive_ref),
            archive_path=str(archive_ref),
            scope_key=self.scope_key,
            acl_bindings=self.scope_binding.as_dict(),
        )
        route = getattr(self, "_writer_route", None)
        if route is not None:
            tombstone["refs"]["route"] = route.path.resolve().relative_to(self.data_dir.resolve()).as_posix()
        try:
            append_tombstone_to_registry(self.data_dir, self.agent_id, {**tombstone, "status": "attempted"})
        except OSError:
            return False
        final_rows = table.search().where(
            f"id = '{card_id}' AND {mutation_scope}"
        ).limit(2).to_list()
        if (not current_memory_writer(self) or len(final_rows) != 1 or final_rows[0] != card
                or not self._card_matches_scope(final_rows[0])):
            append_tombstone_to_registry(self.data_dir, self.agent_id, {**tombstone, "status": "failed"})
            return False
        try:
            table.update(
                where=f"id = '{card_id}' AND {mutation_scope} AND status = 'active'",
                values={"status": "deleted"},
            )
        except Exception:
            # A provider can report failure after committing the write.
            # Preserve unresolved intent for repair until a read proves no change.
            checked = table.search().where(f"id = '{card_id}' AND {mutation_scope}").limit(2).to_list()
            if checked == [card]:
                append_tombstone_to_registry(self.data_dir, self.agent_id, {**tombstone, "status": "failed"})
            raise
        settled_rows = table.search().where(
            f"id = '{card_id}' AND {mutation_scope}"
        ).limit(2).to_list()
        if settled_rows != [{**card, "status": "deleted"}]:
            if settled_rows == [card]:
                append_tombstone_to_registry(self.data_dir, self.agent_id, {**tombstone, "status": "failed"})
            return False
        append_tombstone_to_registry(
            self.data_dir,
            self.agent_id,
            {
                **tombstone,
                "status": "attempted",
                "deleteSettledAt": _utcnow(),
                "settlement": "soft_deleted",
            },
        )
        append_tombstone_to_registry(self.data_dir, self.agent_id, {**tombstone, "status": "committed"})
        self._domain.audit_mutation({
            "event": "memory.deleted",
            "agentId": self.agent_id,
            "memoryId": card_id,
            "canonicalOriginId": str(card.get("canonicalOriginId") or card_id),
            "tombstoneId": tombstone["tombstoneId"],
            "deletedAt": tombstone["deletedAt"],
            "refs": tombstone["refs"],
            "archivePath": str(archive_ref),
            "contentFingerprint": tombstone["contentFingerprint"],
            "scopeKey": self.scope_key,
            "aclBindings": self.scope_binding.as_dict(),
            "cardIdentity": {
                "memoryId": card_id,
                "canonicalOriginId": str(card.get("canonicalOriginId") or card_id),
            },
            "ownership": {
                "agentId": self.agent_id,
                "scopeKey": self.scope_key,
                "aclBindings": self.scope_binding.as_dict(),
            },
            "result": "committed",
        })
        return True

    def _card_matches_scope(self, card: dict[str, Any]) -> bool:
        """Verify ownership again in Python before a destructive mutation."""
        if str(card.get("agentId") or "") != self.agent_id:
            return False
        if str(card.get("scopeKey") or "") != self.scope_key:
            return False
        if card.get("ownerKey") and str(card.get("ownerKey")) != self.scope_binding.owner_key:
            return False
        scope_type = self.scope_binding.scope_type
        if str(card.get("scopeType") or scope_type) != scope_type:
            return False
        if scope_type == "workspace" and str(card.get("workspaceIdentity") or "") != self.scope_binding.workspace:
            return False
        if scope_type == "user" and str(card.get("ownerUser") or "") != self.scope_binding.user:
            return False
        if scope_type == "chat" and str(card.get("chatScope") or "") != self.scope_binding.chat:
            return False
        return True

    def correct_async(self, memory_id: str, replacement: str, session_id: str) -> bool:
        """Admit one complete correction transaction without holding a caller lock."""
        memory_id = safe_memory_id(memory_id)
        try:
            future = self._executor.submit(self._correct_locked, memory_id, replacement, session_id)
        except AdmissionRejected:
            return False
        try:
            return bool(future.result())
        except Exception as error:
            self._log_capture_error(error)
            return False

    @serialized_memory_write
    def _correct_locked(self, memory_id: str, replacement: str, session_id: str) -> bool:
        """Keep revalidation and retirement in the same cooperating-writer lock."""
        card_id = safe_memory_id(memory_id)
        from .generation import current_memory_writer
        if not current_memory_writer(self):
            return False
        table, _ = self._table(create=False)
        if table is None:
            return False
        rows = table.search().where(
            f"id = '{card_id}' AND {scope_where_clause(self.scope_binding, include_legacy_private=False)}"
        ).limit(2).to_list()
        # Same lifecycle guard as OpenClaw correctCard(): a confirmation may
        # outlive /forget, so never turn an already deleted row into a new
        # active replacement.
        if (len(rows) != 1 or not memory_card(rows[0]) or not within_edit_lifetime(rows[0])
                or rows[0].get("id") != card_id or rows[0].get("status") != "active"
                or not self._card_matches_scope(rows[0]) or not consistent_owner(rows[0], self.scope_binding.as_dict())):
            return False
        # Admit and finish the replacement before archiving the source.  A
        # bounded queue must never turn a successful /forget into a missing
        # correction merely because capture admission was saturated.
        source = dict(rows[0])
        replacement_id = self._remember(
            replacement, session_id, "correction",
            valid_from=rows[0].get("validFrom"),
            valid_until=rows[0].get("validUntil"),
            expires_at=rows[0].get("expiresAt"),
            chunk_group_id=str(rows[0].get("chunkGroupId") or ""),
            source_turn_id=str(rows[0].get("sourceTurnId") or ""),
        )
        if not replacement_id or replacement_id == card_id:
            return False
        # A callback can outlive the confirmation.  Read the exact source
        # again immediately before delete; never archive a changed/deleted
        # card merely because its ID is the same.
        current, _ = self._table(create=False)
        current_rows = current.search().where(
            f"id = '{card_id}' AND {scope_where_clause(self.scope_binding, include_legacy_private=False)}"
        ).limit(2).to_list() if current is not None else []
        if (current_rows != [source] or not within_edit_lifetime(source)
                or not self._same_correction_source(source, current_rows[0])):
            self._abandon_correction_replacement(str(replacement_id), "source_revalidation_failed")
            return False
        if self.forget(memory_id):
            return True
        self._abandon_correction_replacement(str(replacement_id), "source_archive_failed")
        return False

    def _abandon_correction_replacement(self, replacement_id: str, reason: str) -> None:
        """Archive a replacement when its source cannot safely be retired."""
        replacement_id = safe_memory_id(replacement_id)
        from .generation import current_memory_writer
        if not current_memory_writer(self):
            raise RuntimeError("writer changed during correction")
        table, _ = self._table(create=False)
        if table is None:
            raise RuntimeError("cannot archive orphaned correction without memory table")
        rows = table.search().where(
            f"id = '{replacement_id}' AND {scope_where_clause(self.scope_binding, include_legacy_private=False)}"
        ).limit(2).to_list()
        if (len(rows) != 1 or rows[0].get("id") != replacement_id or rows[0].get("status") != "active"
                or not self._card_matches_scope(rows[0]) or not consistent_owner(rows[0], self.scope_binding.as_dict())):
            raise RuntimeError("cannot locate orphaned correction replacement")
        from .tombstone import archive_card_atomically, archive_path_for

        archive_ref = archive_path_for(
            self.data_dir, self.agent_id, self.scope_key, replacement_id,
        )
        archive_card_atomically(archive_ref, rows[0])
        checked = table.search().where(
            f"id = '{replacement_id}' AND {scope_where_clause(self.scope_binding, include_legacy_private=False)}"
        ).limit(2).to_list()
        if checked != rows or not current_memory_writer(self):
            raise RuntimeError("correction replacement changed before archive")
        table.update(
            where=(f"id = '{replacement_id}' AND "
                   f"{scope_where_clause(self.scope_binding, include_legacy_private=False)} "
                   "AND status = 'active'"),
            values={"status": "archived"},
        )
        settled = table.search().where(
            f"id = '{replacement_id}' AND {scope_where_clause(self.scope_binding, include_legacy_private=False)}"
        ).limit(2).to_list()
        if settled != [{**rows[0], "status": "archived"}]:
            raise RuntimeError("orphaned correction replacement archive did not settle")
        self._domain.audit_mutation({
            "event": "memory.correction_abandoned",
            "agentId": self.agent_id,
            "memoryId": replacement_id,
            "scopeKey": self.scope_key,
            "aclBindings": self.scope_binding.as_dict(),
            "reason": reason,
            "archivePath": str(archive_ref),
            "result": "archived",
        })

    def _same_correction_source(self, expected: dict[str, Any], current: dict[str, Any]) -> bool:
        """Refuse a confirmation-race deletion if the source changed in place."""
        if str(current.get("status") or "") != "active" or not self._card_matches_scope(current):
            return False
        if str(current.get("content") or "") != str(expected.get("content") or ""):
            return False
        return (
            normalize_validity_window(current.get("validFrom"), current.get("validUntil"))
            == normalize_validity_window(expected.get("validFrom"), expected.get("validUntil"))
            and normalize_timestamp(current.get("expiresAt")) == normalize_timestamp(expected.get("expiresAt"))
        )

    def resolve_memory_id(self, reference: str) -> str | None:
        """Resolve an exact UUID or a conservative semantic active-card reference."""
        try:
            return safe_memory_id(reference)
        except ValueError:
            pass
        prepared = prepare_semantic_input(reference)
        if prepared["requiresSource"]:
            raise ValueError(str(prepared["message"]))
        vector = self._embedding.embed(str(prepared["text"]), purpose="query")
        table, _ = self._table(create=False)
        if table is None:
            return None
        columns = self._schema_names(table)
        where = f"{scope_where_clause(self.scope_binding)} AND status = 'active'" + memory_clause(columns)
        if "expiresAt" in columns:
            now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
            where += f" AND (expiresAt IS NULL OR expiresAt = 0 OR expiresAt > {now_ms})"
        rows = table.search(vector).where(where).limit(5).to_list()
        rows = [row for row in rows if memory_card(row) and within_edit_lifetime(row) and self._card_matches_scope(row)
                and consistent_owner(row, self.scope_binding.as_dict()) and is_recallable_epistemic(row)]
        if not rows:
            return None
        if self.experience.enabled("reranker"):
            rows = self._reranker.rerank(str(prepared["text"]), rows)
        best = rows[0]
        distance = best.get("_distance")
        if distance is None or not 0 <= float(distance) <= 0.4:
            return None
        # Reranking cannot by itself authorize a destructive operation on two
        # equally plausible records. Ask for a UUID when the candidates overlap.
        if any(other.get("_distance") is None or not float(other["_distance"]) > float(distance) + 0.05
               for other in rows[1:]):
            return None
        return safe_memory_id(str(best.get("id") or ""))

    def _eligible_merge_source(self, row: dict[str, Any]) -> bool:
        """Revalidate ownership, lifetime and unresolved reviews even after materialization."""
        from .critical_review import is_suppressed_type
        binding = self.scope_binding.as_dict()
        if (not can_use_for_automation(row) or not consistent_owner(row, binding)
                or is_suppressed_type(row.get("type"), (self.config.get("criticalPush") or {}).get("hideTypes"))
                or not is_entry_live(row, time.time_ns() // 1_000_000)):
            return False
        selector = self._domain._scope_selector(acl_bindings=binding)
        return row.get("id") not in self._domain._conflicted_ids(selector)

    def create_merge_proposal(self, incoming_text: str, session_id: str, *, valid_from: Any = None,
                              valid_until: Any = None) -> dict[str, Any] | None:
        """Create (never apply) a scope-bound merge proposal."""
        from .durable_merge import candidate_clause, checked_candidate, proposal_revision

        if not self.experience.enabled("merging", parity_feature_enabled(self.config, "merging"), promote=False):
            return None
        text = incoming_text.strip()
        if not text:
            return None
        if len(text) > 12_000:
            raise ValidationError("merge input exceeds 12000 characters")
        table, _ = self._table(create=False)
        if table is None:
            return None
        start, end = normalize_validity_window(valid_from, valid_until)
        # The authenticated control command is a user turn. Tool writes use
        # their distinct untrusted role and never reach this entry point.
        incoming = {"content": text, "sessionId": session_id, "validFrom": start, "validUntil": end,
                    "expiresAt": 0, "type": "observation", "sourceRole": "user",
                    "epistemicStatus": decide_epistemic_status_for_capture(
                        text=text, source_message_role="user", cutoff_failed=not self._epistemic_cutoff["ok"])}
        where = candidate_clause(self, table, incoming)
        if not where:
            return None
        vector = self._embedding.embed(prepare_embedding_text(text, self._embedding_text_mode)[0])
        for row in table.search(vector).where(where).limit(5).to_list():
            checked = checked_candidate(self, table, row, incoming)
            if checked:
                candidate, sensitivity = checked
                break
        else:
            return None
        # Native adapter has no merge LLM authority here: only propose the
        # lossless concatenation, leaving explicit apply to controls.
        proposal = build_proposal(self.agent_id, candidate, incoming, f"{candidate['content']}\n{text}",
                                  sensitivity=sensitivity)
        if proposal is None:
            return None
        proposal["scopeKey"] = self.scope_key
        proposal["revision"] = proposal_revision(proposal)
        proposal_path = resolve_inside(str(self.data_dir), "state", "merge-proposals", f"{proposal['proposalId']}.json")
        persist_proposal(proposal_path, proposal)
        self._domain.audit_mutation({"event": "memory.merge_proposed", "agentId": self.agent_id,
                                     "proposalId": proposal["proposalId"], "candidateId": candidate["id"],
                                     "scopeKey": self.scope_key, "result": "proposed"})
        return proposal

    def shutdown(self, timeout_seconds: float = 5.0) -> None:
        """Close admission; retain the generation lease until all admitted I/O drains."""
        if self._closing:
            self._shutdown_complete.wait(max(0, timeout_seconds))
            return
        self._closing = True
        self._booster_executor.shutdown(wait=False, cancel_futures=True)
        self._reactivation_executor.shutdown(wait=False, cancel_futures=True)
        self._recall_embedding_executor.shutdown(wait=False, cancel_futures=True)
        self._lexical_executor.shutdown(wait=False, cancel_futures=True)
        if self._media_executor is not None:
            self._media_executor.shutdown(wait=False, cancel_futures=True)
        self.flush(timeout_seconds)
        self._executor.shutdown(wait=False, cancel_futures=False)

        def finalize():
            from .writer_lock import writer_lock
            # No hard cancellation claim: a live worker keeps the shared lease
            # and therefore blocks activation even after shutdown's time budget.
            self._executor.shutdown(wait=True, cancel_futures=False)
            self._booster_executor.shutdown(wait=True, cancel_futures=True)
            self._reactivation_executor.shutdown(wait=True, cancel_futures=True)
            self._recall_embedding_executor.shutdown(wait=True, cancel_futures=True)
            self._lexical_executor.shutdown(wait=True, cancel_futures=True)
            if self._media_executor is not None:
                self._media_executor.shutdown(wait=True, cancel_futures=True)
            with writer_lock(self.data_dir):
                self._closed = True
                try:
                    self._recall_identities.close()
                    self._embedding.close()
                    self._reranker.close()
                    self._llm_cache.close()
                except Exception as error:
                    LOGGER.warning("Runtime resource close failed: %s", type(error).__name__)
                finally:
                    self._lease_finalizer()
                    self._shutdown_complete.set()

        pending = getattr(self._executor, "metrics", {}).get("pending", 0)
        pending += self._booster_executor.metrics.get("pending", 0)
        pending += self._reactivation_executor.metrics.get("pending", 0)
        pending += self._recall_embedding_executor.metrics.get("pending", 0)
        pending += self._lexical_executor.metrics.get("pending", 0)
        if self._media_executor is not None:
            pending += self._media_executor.metrics.get("pending", 0)
        if pending:
            threading.Thread(target=finalize, name="plur1bus-drain", daemon=True).start()
        else:
            finalize()

    def flush(self, timeout_seconds: float = 5.0) -> None:
        """Wait for queued captures before a lifecycle boundary discards context."""
        with self._lock:
            futures = list(self._futures)
        wait(futures, timeout=timeout_seconds)

    def _capture_turn(self, user: str, assistant: str, session_id: str,
                      importance: float | None = None, valid_from: Any = None,
                      valid_until: Any = None, expires_at: Any = None,
                      ttl: Any = None, *, capture_id: str | None = None,
                      captured_at: str | None = None,
                      receipt_required: bool = False,
                      capture_payload: dict[str, Any] | None = None) -> None:
        from .inject_markers import is_host_notice
        if is_host_notice(user):
            LOGGER.debug("capture skipped: host recovery or routing notice")
            return
        if capture_id is None:
            capture_id, default_at = mint_capture_identity()
            captured_at = captured_at or default_at
        payload = capture_payload if capture_payload is not None else {}
        experience = getattr(self, "experience", None)
        if "chunkingPlan" not in payload:
            payload["chunkingPlan"] = capture_options(self.config, experience=experience)
        options = payload["chunkingPlan"]
        planned = []
        for role, text in (("user", user), ("assistant", assistant)):
            role_options = options
            if options.get("automatic") is True:
                from .chunking import plan_chunks
                from .jev_chunk_decider import decide_storage
                decisions = payload.setdefault("chunkingDecisions", {})
                if role not in decisions:
                    if experience is not None and not experience.at_least("accurate"):
                        decisions[role] = "both"
                    else:
                        decisions[role] = decide_storage(
                            text, self.config, getattr(getattr(self, "_domain", None), "decision", None)
                        ) if len(plan_chunks(text)) > 1 else "whole"
                decision = decisions[role]
                if decision not in {"whole", "parts", "both"}:
                    raise ValueError("invalid persisted chunking decision")
                role_options = {"version": 2, "enabled": decision != "whole", "keepWhole": decision != "parts"}
            planned.append((role, text, capture_rows(text, capture_id=capture_id,
                agent_id=self.agent_id, scope_key=self.scope_key, role=role, options=role_options)))
        self._domain.on_turn(
            user,
            assistant,
            session_id,
            acl_bindings=self.scope_binding.as_dict(),
            capture_id=capture_id,
            captured_at=captured_at,
            receipt_required=receipt_required,
            receipt_materialized=(
                (lambda: capture_payload.__setitem__("receiptRequired", True))
                if capture_payload is not None else None
            ),
        )
        for role, original, rows in planned:
            from .tombstone import find_blocking_tombstone_for_capture
            blocked = find_blocking_tombstone_for_capture(self.data_dir, {
                "agentId": self.agent_id, "text": original.strip(),
                "scope": self.scope_binding.scope_type, "scopeKey": self.scope_key,
                "workspaceIdentity": str(self.request_scope.get("workspace") or ""),
                "userPrincipal": str(self.request_scope.get("user") or ""),
                "platform": str(self.request_scope.get("platform") or ""),
                "chat": str(self.request_scope.get("chat") or ""),
            }) if original.strip() else None
            if blocked is not None:
                self._log_capture_error(RuntimeError("tombstone_blocked (chunk parent)"))
                continue
            parent_trust = decide_epistemic_status_for_capture(
                text=original, source_message_role=role,
                cutoff_failed=not self._epistemic_cutoff["ok"],
            )
            source_turn_id = turn_record_id(
                capture_id, self.agent_id, self.scope_key, session_id, role
            )
            critical_group_context = [
                {
                    "id": row["id"],
                    "content": row["content"],
                    "sourceTurnId": source_turn_id,
                    "chunkGroupId": row["chunkGroupId"],
                    "sourceRole": role,
                    "status": "active",
                    "agentId": self.agent_id,
                    "scopeKey": self.scope_key,
                    "scopeType": self.scope_binding.scope_type,
                    "aclBindings": self.scope_binding.as_dict(),
                }
                for row in rows
            ] if len(rows) > 1 else None
            for row in rows:
                kwargs = {"record_id": row["id"] or None,
                          "chunk_group_id": row["chunkGroupId"],
                          "source_turn_id": source_turn_id,
                          "force_untrusted": parent_trust != "observed"}
                if critical_group_context is not None:
                    kwargs["critical_group_context"] = critical_group_context
                if role == "user":
                    kwargs.update(importance=importance, valid_from=valid_from,
                                  valid_until=valid_until, expires_at=expires_at, ttl=ttl,
                                  ttl_reference=captured_at)
                self._remember(row["content"], session_id, role, **kwargs)

    @serialized_memory_write
    def _remember(self, content: str, session_id: str, source_role: str, *,
                  importance: float | None = None, valid_from: Any = None,
                  valid_until: Any = None, expires_at: Any = None, ttl: Any = None,
                  record_id: str | None = None, merged_from: list[str] | None = None,
                  chunk_group_id: str = "", source_turn_id: str = "",
                  force_untrusted: bool = False, ttl_reference: str | None = None,
                  merge_sensitivity: str | None = None, prepared_merge_vector: list[float] | None = None,
                  evidence: dict[str, str] | None = None,
                  critical_group_context: list[dict[str, Any]] | None = None) -> str | None:
        from .merge_policy import EVIDENCE_COLUMNS, tool_evidence
        if record_id is not None:
            record_id = safe_memory_id(record_id)
        if not content.strip():
            return None
        if evidence:
            if source_role != "tool" or record_id or merged_from or set(evidence) - set(EVIDENCE_COLUMNS):
                raise ValidationError("only plain tool writes may attach evidence")
            evidence = tool_evidence(*(evidence.get(key, "") for key in EVIDENCE_COLUMNS))
        # Tombstone-Block VOR Embedding und LanceDB-Insert: eine gleichlautende,
        # zuvor gelöschte Erinnerung im selben Agent-/Scope-Kontext darf nicht
        # still reaktiviert werden.
        from .tombstone import find_blocking_tombstone_for_capture

        blocking = find_blocking_tombstone_for_capture(self.data_dir, {
            "agentId": self.agent_id,
            "text": content,
            "scope": self.scope_binding.scope_type,
            "scopeKey": self.scope_key,
            "workspaceIdentity": str(self.request_scope.get("workspace") or ""),
            "userPrincipal": str(self.request_scope.get("user") or ""),
            "platform": str(self.request_scope.get("platform") or ""),
            "chat": str(self.request_scope.get("chat") or ""),
        })
        if blocking is not None:
            reason = blocking.get("_blockReason") or "fingerprint match"
            self._log_capture_error(RuntimeError(f"tombstone_blocked ({reason})"))
            return None
        valid_from_ms, valid_until_ms = normalize_validity_window(valid_from, valid_until)
        expiry_ms = normalize_timestamp(expires_at)
        expiry_reference = (datetime.fromisoformat(canonical_captured_at(ttl_reference))
                            if ttl_reference is not None else datetime.now(tz=timezone.utc))
        # ttl is deliberately duration-only; an absolute expiresAt wins.  A
        # malformed/negative duration becomes the no-expiry sentinel rather
        # than a guessed deadline.
        if not expiry_ms and isinstance(ttl, str) and ttl in {"session", "short"}:
            duration = 86_400_000 if ttl == "session" else 14 * 86_400_000
            expiry_ms = int(expiry_reference.timestamp() * 1000) + duration
        elif not expiry_ms and isinstance(ttl, (int, float)) and not isinstance(ttl, bool):
            try:
                duration = int(ttl)
            except (TypeError, ValueError, OverflowError):
                LOGGER.warning("invalid capture ttl ignored")
                duration = 0
            if 0 < duration <= 3650 * 24 * 60 * 60 * 1000:
                expiry_ms = int(expiry_reference.timestamp() * 1000) + duration
        if record_id is not None:
            existing_table, _ = self._table(create=False)
            if existing_table is not None:
                existing = existing_table.search().where(f"id = '{record_id}'").limit(2).to_list()
                if existing:
                    if len(existing) != 1:
                        raise ValueError("duplicate stable memory identifier")
                    row = existing[0]
                    if (not self._card_matches_scope(row) or row.get("status") != "active"
                        or row.get("content") != content or row.get("sourceRole") != source_role
                        or row.get("sessionId") != session_id
                        or (row.get("chunkGroupId") or "") != chunk_group_id
                        or (row.get("sourceTurnId") or "") != source_turn_id
                        or normalize_validity_window(row.get("validFrom"), row.get("validUntil")) != (valid_from_ms, valid_until_ms)
                        or normalize_timestamp(row.get("expiresAt")) != expiry_ms
                        or json.loads(row.get("mergedFrom") or "[]") != (merged_from or [])):
                        raise ValueError("stable memory identifier conflicts with existing record")
                    # A previous attempt can have committed the canonical row
                    # before metadata/mirror/graph materialization failed. Do
                    # not acknowledge that retry merely because its ID exists.
                    from .materialization_repair import repair_materialization
                    repaired = repair_materialization(self._domain, row, existing_table,
                                                       importance=importance)
                    if not repaired.get("complete"):
                        raise ValueError("stable memory materialization requires review")
                    return record_id
        embedding_text, embedding_mode = prepare_embedding_text(content, self._embedding_text_mode)
        if prepared_merge_vector is not None:
            if source_role != "merge" or not merged_from or not record_id:
                raise ValueError("prepared vectors require an approved merge")
            vector = prepared_merge_vector
        else:
            vector = self._embedding.embed(embedding_text)
        record = {
            "id": record_id or str(uuid.uuid4()),
            "agentId": self.agent_id,
            "scopeKey": self.scope_key,
            "scopeType": self.scope_binding.scope_type,
            "ownerKey": self.scope_binding.owner_key,
            "workspaceIdentity": self.scope_binding.workspace,
            "ownerPlatform": self.scope_binding.platform,
            "ownerUser": self.scope_binding.user,
            "chatScope": self.scope_binding.chat,
            "aclBindings": self.scope_binding.as_dict(),
            "sessionId": session_id,
            "sourceTurnId": source_turn_id,
            "chunkGroupId": chunk_group_id,
            "content": content,
            "status": "active",
            "type": "observation",
            "sourceRole": source_role,
            "createdAt": _utcnow(),
            # Real-world claim validity and hard TTL are separate metadata.
            # Never derive these from createdAt/updatedAt.
            "validFrom": valid_from_ms,
            "validUntil": valid_until_ms,
            "expiresAt": expiry_ms,
            "mergedFrom": json.dumps(merged_from or []),
            "vector": vector,
            # Explicit trust state (upstream 7.4.0): genuine user captures start
            # as `observed`; every other new write is explicitly `untrusted`.
            # A broken cutoff downgrades to `untrusted` — never the reverse.
            "epistemicStatus": decide_epistemic_status_for_capture(
                text=content,
                source_message_role=source_role,
                cutoff_failed=force_untrusted or not self._epistemic_cutoff["ok"],
            ),
        }
        if self._embedding_text_mode != RAW:
            record["embeddingTextMode"] = embedding_mode
        if evidence:
            record.update(evidence)
        classifier = getattr(self._domain, "capture_review_type", None)
        if callable(classifier):
            category = classifier(record, importance=importance, critical_group_context=critical_group_context)
            if isinstance(category, str) and category:
                record["type"] = category
        # Stable turn IDs belong to the capture journal, including identical
        # messages in separate turns. Only compare unbound, plain writes here.
        plain = (record_id is None and merged_from is None and importance is None and not chunk_group_id
                 and not source_turn_id and can_use_for_automation(record))
        if plain and source_role in ("tool", "user", "assistant"):
            from .store_session import duplicate_store_card
            existing_id = duplicate_store_card(self, record)
            if existing_id:
                return existing_id
        if plain and source_role == "user" and self.experience.enabled("merging"):
            from .automatic_merge import try_store_merge
            replacement = try_store_merge(self, {
                "type": record["type"], "content": content, "sessionId": session_id, "sourceRole": source_role,
                "epistemicStatus": record["epistemicStatus"],
                "validFrom": valid_from_ms, "validUntil": valid_until_ms, "expiresAt": expiry_ms,
            }, vector)
            if replacement is not None:
                return replacement
        table, inserted = self._table(create=True, first_record=record)
        if table is not None and not inserted:
            self._ensure_capture_columns(table)
            names = self._schema_names(table)
            # Extend only stores that receive annotations. Empty defaults carry
            # no assertion about the origin of an existing card.
            if evidence:
                missing = {name: "''" for name in EVIDENCE_COLUMNS if name not in names}
                if missing:
                    table.add_columns(missing)
                    names.update(missing)
            for name in (*EVIDENCE_COLUMNS, "sourceMessageRole", "sourceMessageId", "speakerId",
                         "groupSpeakerId", "groupSpeakerKey", "speakerKey"):
                if name in names:
                    record.setdefault(name, "")
            if "confirmed" in names:
                field = getattr(table.schema, "field", None)
                kind = str(field("confirmed").type) if callable(field) else ""
                record["confirmed"] = False if kind == "bool" else "0" if kind in ("string", "large_string") else 0
            if "memoryKind" in names:
                record["memoryKind"] = "wiki" if source_role == "wiki" else "memory"
            if "embeddingTextMode" in names:
                record.setdefault("embeddingTextMode", RAW)
            elif "embeddingTextMode" in record:
                table.add_columns({"embeddingTextMode": "'raw'"})
            table.add([record])
        if table is not None:
            if source_role == "merge" and merge_sensitivity:
                from .sensitivity import SENSITIVITY_LEVELS, classify_sensitivity
                record = {**record, "_mergeSensitivity": max(
                    merge_sensitivity, classify_sensitivity(content), key=SENSITIVITY_LEVELS.index)}
            if importance is None:
                self._domain.on_memory(record, table, critical_group_context=critical_group_context)
            else:
                self._domain.on_memory(record, table, importance=importance,
                                       critical_group_context=critical_group_context)
            # Confirm the exact card persisted under the same ownership and
            # temporal metadata before reporting success to /correct.
            search = getattr(table, "search", None)
            if not callable(search):  # lightweight unit-test table only
                return str(record["id"])
            persisted = search().where(
                f"id = '{record['id']}' AND {scope_where_clause(self.scope_binding, include_legacy_private=False)}"
            ).limit(2).to_list()
            if len(persisted) == 1:
                candidate = persisted[0]
                if (
                    self._card_matches_scope(candidate)
                    and candidate.get("sessionId") == session_id
                    and str(candidate.get("content") or "") == content
                    and all(candidate.get(k) == v for k, v in (evidence or {}).items())
                    and normalize_validity_window(candidate.get("validFrom"), candidate.get("validUntil"))
                    == (valid_from_ms, valid_until_ms)
                    and normalize_timestamp(candidate.get("expiresAt")) == expiry_ms
                ):
                    return str(record["id"])
        return None

    def list_merge_proposals(self) -> list[dict[str, Any]]:
        """List only valid proposals belonging to the current exact scope."""
        from .durable_merge import checked_candidate, proposal_matches_session, proposal_revision
        directory = resolve_inside(str(self.data_dir), "state", "merge-proposals")
        result = []
        if not directory.is_dir():
            return result
        table, _ = self._table(create=False)
        if table is None:
            return result
        for path in sorted(directory.glob("*.json"))[:500]:
            if path.is_symlink() or path.stat().st_size > 1_000_000:
                continue
            try:
                safe_memory_id(path.stem)
                proposal = json.loads(path.read_text())
            except (OSError, ValueError):
                continue
            if (not isinstance(proposal, dict) or proposal.get("agentId") != self.agent_id
                    or proposal.get("scopeKey") != self.scope_key or proposal.get("proposalId") != path.stem
                    or proposal.get("state") not in ("proposed", "prepared", "materialized", "repair_required")
                    or proposal.get("revision") != proposal_revision(proposal)
                    or not proposal_matches_session(self, proposal)):
                continue
            try:
                candidate = proposal["candidateSnapshot"]
                checked = checked_candidate(self, table, candidate, proposal["incomingSnapshot"])
                if (checked and candidate.get("id") == proposal.get("candidateId")
                        and checked[1] == proposal.get("candidateSensitivity")):
                    result.append(proposal)
            except (ValueError, TypeError, KeyError) as exc:
                LOGGER.debug("Rejected invalid merge proposal (%s)", type(exc).__name__)
        return result

    def repair_merge_proposal(self, proposal_id: str, *, approved_revision: str | None = None) -> bool:
        """Repair a verified replacement without retiring its authoritative source."""
        return self.apply_merge_proposal(proposal_id, approved_revision=approved_revision, repair_only=True)

    @serialized_memory_write
    def apply_merge_proposal(self, proposal_id: str, *, approved_revision: str | None = None,
                             repair_only: bool = False) -> bool:
        """Explicit crash-safe merge apply; source is retired only last."""
        from .durable_merge import (
            stable_replacement_id, valid_time_marker, combined_window, proposal_matches_session, proposal_revision,
            source_snapshot,
        )
        from .merge_policy import is_synthesis
        from .sensitivity import SENSITIVITY_LEVELS, classify_sensitivity
        from .store_session import same_store_session, source_level
        proposal_id = safe_memory_id(proposal_id)
        if not isinstance(approved_revision, str) or not approved_revision:
            return False
        lexical = self.data_dir / "state" / "merge-proposals" / f"{proposal_id}.json"
        if lexical.is_symlink() or lexical.parent.is_symlink() or lexical.parent.parent.is_symlink():
            return False
        path = resolve_inside(str(self.data_dir), "state", "merge-proposals", f"{proposal_id}.json")
        if path.is_symlink() or (path.exists() and path.stat().st_size > 1_000_000):
            return False
        try:
            proposal = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        if (not isinstance(proposal, dict) or proposal.get("scopeKey") != self.scope_key
            or proposal.get("agentId") != self.agent_id or proposal.get("proposalId") != proposal_id):
            return False
        revision = proposal_revision(proposal)
        if proposal.get("revision") != revision or (approved_revision is not None and approved_revision != revision):
            return False
        if proposal.get("state") not in {"proposed", "prepared", "materialized", "applied", "repair_required"}:
            return False
        if not proposal_matches_session(self, proposal):
            return False
        snapshot = proposal["candidateSnapshot"]
        incoming = proposal["incomingSnapshot"]
        candidate_id = safe_memory_id(str(proposal.get("candidateId") or ""))
        replacement_id = safe_memory_id(str(proposal.get("replacementId") or ""))
        expected_id = stable_replacement_id(self.agent_id, candidate_id, str(incoming.get("content") or ""))
        expected_lineage = [candidate_id, valid_time_marker(snapshot)]
        merged_text = str(snapshot.get("content") or "") + "\n" + str(incoming.get("content") or "")
        sensitivity = proposal.get("candidateSensitivity")
        if (snapshot.get("id") != candidate_id or replacement_id != expected_id
            or proposal.get("mergedFrom") != expected_lineage or proposal.get("mergedText") != merged_text
            or len(merged_text) > 12_000 or sensitivity not in ("banal", "personal")
            or classify_sensitivity(merged_text) == "confidential" or has_disjoint_validity_windows(snapshot, incoming)):
            return False
        replacement_level = max(sensitivity, classify_sensitivity(merged_text), key=SENSITIVITY_LEVELS.index)
        start, end = combined_window(snapshot, incoming)
        expiry = normalize_timestamp(snapshot.get("expiresAt"))

        def read(identifier):
            table, _ = self._table(create=False)
            if table is None:
                return []
            return table.search().where(f"id = '{identifier}' AND {scope_where_clause(self.scope_binding, include_legacy_private=False)}").limit(2).to_list()

        def replacement_matches(rows):
            if len(rows) != 1 or not same_store_session(self, incoming, rows[0]):
                return False
            row = rows[0]
            try:
                lineage = json.loads(row.get("mergedFrom") or "null")
            except (TypeError, ValueError):
                return False
            return (isinstance(lineage, list) and lineage == expected_lineage
                and is_synthesis(row) and row.get("type") == "observation"
                and row.get("status") == "active" and row.get("content") == merged_text
                and normalize_validity_window(row.get("validFrom"), row.get("validUntil")) == (start, end)
                and normalize_timestamp(row.get("expiresAt")) == expiry)

        def conflict():
            proposal["state"] = "conflict"
            persist_proposal(path, proposal)
            return False

        def source_matches(rows, *, retired=False):
            if len(rows) != 1 or not same_store_session(self, incoming, rows[0]):
                return False
            row = rows[0]
            if row.get("status") != ("deleted" if retired else "active"):
                return False
            return (source_snapshot({**row, "status": "active"}) == source_snapshot(snapshot)
                    and (retired or source_level(self, row) == sensitivity))

        def materialized(rows):
            return replacement_matches(rows) and source_level(self, rows[0]) == replacement_level

        rows = read(candidate_id)
        existing = read(replacement_id)
        if proposal["state"] == "applied":
            return materialized(existing) and source_matches(rows, retired=True)
        # Recovery after source retirement but before proposal acknowledgement.
        if proposal["state"] == "materialized" and materialized(existing) and source_matches(rows, retired=True):
            proposal["state"] = "applied"
            persist_proposal(path, proposal)
            return True
        if (not source_matches(rows) or not can_use_for_automation(incoming)
                or not self._eligible_merge_source(snapshot)):
            return conflict()
        if existing and not replacement_matches(existing):
            return conflict()
        if repair_only:
            if not replacement_matches(existing):
                return False
            from .materialization_repair import repair_materialization
            table, _ = self._table(create=False)
            report = repair_materialization(self._domain, {**existing[0], "_mergeSensitivity": replacement_level}, table)
            if not report.get("complete"):
                return False
            if not materialized(read(replacement_id)) or not source_matches(read(candidate_id)):
                return conflict()
            # Repair never archives the source. A separate approved apply is
            # required, and repeats source/lineage checks after this boundary.
            proposal["state"] = "materialized"
            persist_proposal(path, proposal)
            return True
        if proposal["state"] == "repair_required":
            return False
        if existing and proposal["state"] != "materialized":
            # The insert may have survived a crash before graph/metadata/mirror
            # materialization. Never retire the source on table existence alone.
            proposal["state"] = "repair_required"
            persist_proposal(path, proposal)
            return False
        if not existing:
            proposal["state"] = "prepared"
            persist_proposal(path, proposal)
            stored = self._remember(merged_text, str(incoming.get("sessionId") or ""), "merge",
                valid_from=start, valid_until=end, expires_at=expiry,
                record_id=replacement_id, merged_from=expected_lineage, merge_sensitivity=replacement_level)
            if stored != replacement_id:
                return False
            proposal["state"] = "materialized"
            persist_proposal(path, proposal)
        replacement = read(replacement_id)
        if not replacement_matches(replacement) or not proposal_matches_session(self, proposal):
            return conflict()
        current = read(candidate_id)
        if not source_matches(current):
            if (not existing and len(current) == 1 and current[0].get("status") == "active"
                    and replacement_matches(read(replacement_id))):
                self._abandon_correction_replacement(replacement_id, "merge_source_revalidation_failed")
            return conflict()
        if not materialized(replacement) or not source_matches(read(candidate_id)):
            return conflict()
        if not self.forget(candidate_id):
            return False
        proposal["state"] = "applied"
        persist_proposal(path, proposal)
        return True

    @staticmethod
    def _schema_names(table: Any) -> set[str]:
        """Return schema names across real LanceDB tables and lightweight fakes."""
        # lancedb exposes `schema` as a property on real tables and as a method
        # on some fakes; accept both, prefer pyarrow's flat `names` when present.
        schema_attr = getattr(table, "schema", None)
        schema = schema_attr() if callable(schema_attr) else schema_attr
        return set(getattr(schema, "names", ()) or ()) | {
            str(getattr(field, "name", "")) for field in getattr(schema, "fields", ()) or ()
        }

    @staticmethod
    def _ensure_capture_columns(table: Any) -> None:
        """Migrate legacy memory tables before appending the current record shape."""
        names = Plur1busRuntime._schema_names(table)
        add_columns = getattr(table, "add_columns", None)
        if not callable(add_columns):
            raise RuntimeError("capture schema migration is unavailable")

        if "epistemicStatus" not in names:
            add_columns({"epistemicStatus": "''"})
            names.add("epistemicStatus")
        if "mergedFrom" not in names:
            add_columns({"mergedFrom": "'[]'"})
            names.add("mergedFrom")
        for column in ("sourceTurnId", "chunkGroupId"):
            if column not in names:
                add_columns({column: "''"})
                names.add(column)
        try:
            import pyarrow as pa
        except ImportError as error:  # pragma: no cover - LanceDB supplies PyArrow
            raise RuntimeError("capture schema migration requires pyarrow") from error

        acl_type = pa.struct([
            pa.field(name, pa.string())
            for name in _ACL_BINDING_STRING_COLUMNS
        ])
        schema_attr = getattr(table, "schema", None)
        schema = schema_attr() if callable(schema_attr) else schema_attr
        # These defaults are material: legacy active rows mean unknown
        # validity/no expiry, never the Unix epoch.  Real Lance schemas expose
        # ``names``; retain minimal older test doubles which cannot represent
        # expression-default migrations.
        if getattr(schema, "names", None) is not None:
            for field in ("validFrom", "validUntil", "expiresAt"):
                if field not in names:
                    add_columns({field: "0"})
                    names.add(field)
        field_reader = getattr(schema, "field", None)
        replace_acl = False
        existing_acl_type = None
        if "aclBindings" in names and callable(field_reader):
            existing_acl_type = field_reader("aclBindings").type
            if pa.types.is_struct(existing_acl_type):
                children = {field.name: field for field in existing_acl_type}
                replace_acl = any(
                    name not in children
                    or not pa.types.is_string(children[name].type)
                    for name in _ACL_BINDING_STRING_COLUMNS
                )
            else:
                replace_acl = True

        if replace_acl:
            # LanceDB cannot widen a Struct through alter_columns. Replacing an
            # empty/null partial column is lossless; populated incompatible ACL
            # evidence must stop for explicit repair rather than be discarded.
            where = "aclBindings IS NOT NULL"
            if existing_acl_type is not None and pa.types.is_string(existing_acl_type):
                where += " AND aclBindings != ''"
            try:
                populated = table.search().where(where).limit(1).to_list()
            except Exception as error:
                raise RuntimeError(
                    "cannot verify incompatible aclBindings values"
                ) from error
            if populated:
                raise RuntimeError(
                    "incompatible aclBindings schema contains non-null values"
                )
            drop_columns = getattr(table, "drop_columns", None)
            if not callable(drop_columns):
                raise RuntimeError("aclBindings schema replacement is unavailable")
            drop_columns(["aclBindings"])
            names.remove("aclBindings")

        missing_strings = [
            name for name in _CAPTURE_SCOPE_STRING_COLUMNS if name not in names
        ]
        missing_acl = "aclBindings" not in names
        if not missing_strings and not missing_acl:
            return

        fields = [pa.field(name, pa.string()) for name in missing_strings]
        if missing_acl:
            fields.append(pa.field("aclBindings", acl_type))
        # Arrow fields initialize legacy rows as null. Do not invent ACL
        # principals for old rows whose opaque scope keys cannot be reversed.
        add_columns(pa.schema(fields))

    def _table(self, create: bool, first_record: dict[str, Any] | None = None):
        if self._closed:
            raise RuntimeError("memory runtime is closed")
        try:
            import lancedb
        except ImportError as error:
            raise RuntimeError("PLUR1BUS requires lancedb") from error
        agent_dir = self._writer_route.path
        agent_dir.mkdir(parents=True, exist_ok=True)
        db = lancedb.connect(str(agent_dir))
        try:
            return db.open_table("memories"), False
        except Exception:
            if not create or first_record is None:
                return None, False
            return db.create_table("memories", data=[first_record]), True

    def _recall_tables(self):
        """Open configured recall tables without creating read-only namespaces."""
        if self._closed:
            raise RuntimeError("memory runtime is closed")
        try:
            import lancedb
        except ImportError as error:
            raise RuntimeError("PLUR1BUS requires lancedb") from error
        tables = []
        for route in self._recall_routes:
            if not route.path.is_dir():
                continue
            database = lancedb.connect(str(route.path))
            try:
                table = database.open_table("memories")
            except Exception as error:
                self._domain._append_jsonl(
                    self.data_dir
                    / "state"
                    / self.agent_id
                    / "namespace-errors.jsonl",
                    {
                        "namespace": route.name,
                        "errorType": type(error).__name__,
                        "error": str(error),
                    },
                )
                continue
            tables.append((route.name, table))
        return tables

    @staticmethod
    def _scope_key(scope: Any) -> str:
        """Return the canonical key for a request scope (legacy API helper)."""
        return binding_from_scope("agent", scope).key

    def _scope_where(self, suffix: str = "") -> str:
        """Return this runtime's exact pre-limit LanceDB ACL predicate."""
        return scope_where_clause(self.scope_binding) + suffix
