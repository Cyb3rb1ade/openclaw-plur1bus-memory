"""OpenAI-compatible internal LLM backend with oMLX defaults."""

from __future__ import annotations

import copy
import hashlib
import json
import logging
import urllib.request
from pathlib import Path
from typing import Any, Callable

from .llm_diagnostics import LlmErrorReporter
from .knowledge_completion import (
    DuplicateKnowledgeRoute, UnknownKnowledgeModel, classify_error, completion_metadata,
)
from .credentials import profile_secret
from .feature_models import configured_routes, knowledge_primary_model, resolve_feature_route
from .health_watch import owner_key, record_failure


# Native names keep their validation/logging semantics; only the cache key is
# mapped to the corresponding upstream deterministic transformation purpose.
_CACHE_PURPOSES = {"skill-workshop-mining": "skill-extraction", "episode-extraction": "episode-analysis"}


class InvalidLlmResponse(RuntimeError):
    """A received but unusable judgment, distinct from an unavailable route."""


class EmptyLlmResponse(InvalidLlmResponse):
    """An empty completion can be a refusal or a failed route."""


class InternalLlmBackend:
    """Execute explicitly configured internal JSON transformations."""

    def __init__(
        self,
        config: dict[str, Any],
        agent_id: str,
        *,
        opener: Callable[..., Any] = urllib.request.urlopen,
        cache: Any = None,
        data_dir: Path | None = None,
        scope_key: str | None = None,
    ) -> None:
        self.config = dict(config.get("llm") or {})
        self._routing_config = copy.deepcopy(config)
        encoding_budget = ((config.get("emotion") or {}).get("t3") or {}).get("encodingMaxTokens", 1500)
        try:
            parsed_budget = int(encoding_budget)
            self.encoding_max_tokens = min(16000, parsed_budget) if parsed_budget > 0 else 1500
        except (TypeError, ValueError, OverflowError):
            self.encoding_max_tokens = 1500
        # Hermes already has a shared internal transport (`llm`), independent
        # of the chat model. The upstream default is a fallback on that route,
        # never permission to replace an explicitly selected native model.
        router = config.get("llmRouter")
        default_model = router.get("defaultModel") if isinstance(router, dict) else None
        own_model = self.config.get("model")
        if not (isinstance(own_model, str) and own_model.strip()):
            if isinstance(default_model, str) and default_model.strip():
                self.config["model"] = default_model.strip()
        self.agent_id = agent_id
        self.knowledge_primary = knowledge_primary_model(config, agent_id)
        self.experience = None
        self.opener = opener
        self.cache = cache
        self._errors = LlmErrorReporter(config, agent_id, data_dir=data_dir, scope_key=scope_key)
        self._health_owner = owner_key(agent_id, scope_key)

    def available(self) -> bool:
        return bool(self.config.get("model") or configured_routes(self._routing_config))

    def complete_json(
        self,
        purpose: str,
        system: str,
        user: str,
    ) -> dict[str, Any]:
        if self.experience is not None and not self.experience.allows_model(purpose):
            raise RuntimeError("internal model purpose is disabled by the experience level")
        try:
            return self._complete_json(purpose, system, user)
        except Exception as error:
            fields = self._errors.report(error, purpose)
            record_failure(self._health_owner, agent_id=self.agent_id, feature=purpose,
                           hint=fields.get("errorHint"), error_class=fields.get("errorClass"), error=error)
            # Neither callers nor traceback logging receive upstream text,
            # endpoint URLs, arbitrary exception class names or chained errors.
            error_type = RuntimeError
            if isinstance(error, EmptyLlmResponse):
                error_type = EmptyLlmResponse
            elif isinstance(error, InvalidLlmResponse):
                error_type = InvalidLlmResponse
            raise error_type(f"internal LLM failed: {fields['errorHint']}") from None

    def _prepare_request(self, purpose: str, messages: list[dict[str, str]], *,
                         knowledge_tokens: int | None = None, fallback_model: str | None = None) -> tuple[Any, float, dict[str, Any]]:
        if not self.available():
            raise RuntimeError("internal LLM model is not configured")
        if fallback_model is None:
            route = resolve_feature_route(self._routing_config, self.config, self.agent_id, purpose)
        else:
            # Never substitute another model into the primary transport or reuse its credentials.
            route = configured_routes(self._routing_config).get(fallback_model)
            if purpose != "knowledge-update" or not route:
                raise UnknownKnowledgeModel("unknown knowledge route")
        provider = str(route.get("provider") or "omlx").lower()
        base_url = str(route.get("baseUrl") or "").rstrip("/")
        if not base_url and provider == "omlx":
            base_url = "http://127.0.0.1:8000/v1"
        if not base_url:
            raise RuntimeError("internal LLM baseUrl is not configured")
        payload = {
            "model": str(route["model"]),
            "messages": messages,
            "max_tokens": self.encoding_max_tokens if purpose == "memory-encoding" else 300,
            "response_format": {"type": "json_object"},
        }
        # No hardcoded temperature: every complete_json() call hits this raw
        # endpoint directly (there is no host-mediated "native" route to fall
        # back on here), and some coding-tuned endpoints — Kimi's among them —
        # allow exactly one temperature per thinking mode and answer HTTP 400
        # for anything else. Omitting the field lets the provider default
        # apply. The result cache distinguishes omission from explicit zero.
        # A deployment that wants a pinned temperature sets it via
        # requestExtra below.
        #
        # requestExtra also carries server-specific fields, e.g. suppressing
        # chain-of-thought on a reasoning model — a model that spends its
        # budget thinking first blows the timeout below before emitting any
        # JSON. Callers cannot reach this payload, so the escape hatch has to
        # come from configuration.
        extra = route.get("requestExtra")
        if isinstance(extra, dict):
            payload.update({key: value for key, value in extra.items()
                            if key not in {"model", "messages"}})
        if knowledge_tokens is not None:
            # These requests return Markdown. A route's JSON overrides must
            # not silently reinstate a fixed output limit or a JSON wrapper.
            for name in ("response_format", "max_completion_tokens", "max_output_tokens", "stream"):
                payload.pop(name, None)
            payload["max_tokens"] = knowledge_tokens
        headers = {"Content-Type": "application/json"}
        api_key = profile_secret(str(route.get("apiKeyEnv") or ""), self._routing_config.get("hermesHome"))
        api_key = api_key or str(route.get("apiKey") or "")
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        request = urllib.request.Request(
            base_url + "/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        if knowledge_tokens is not None:
            from .knowledge_budget import timeout_seconds
            timeout = timeout_seconds(knowledge_tokens)
        else:
            timeout = max(0.1, min(float(route.get("timeoutSeconds") or 4), 30))
        cache_request = {
            "purpose": _CACHE_PURPOSES.get(purpose, purpose), "scopeId": self.agent_id,
            "endpoint": request.full_url, "credential": api_key,
            "model": payload.get("model"), "messages": payload.get("messages"),
            "maxTokens": payload.get("max_tokens"),
            "temperature": payload.get("temperature"), "jsonMode": knowledge_tokens is None,
            "headers": headers, "payload": payload,
        }
        return request, timeout, cache_request

    def complete_knowledge(self, messages: list[dict[str, str]], *, max_tokens: int,
                           validate: Callable[[str, dict], bool], fallback_model: str | None = None,
                           attempted_routes: set[bytes] | None = None) -> tuple[str, dict]:
        """Request a Markdown edit and return finish/usage metadata even on cache hits."""
        purpose = "knowledge-update"
        if self.experience is not None and not self.experience.allows_model(purpose):
            raise RuntimeError("internal model purpose is disabled by the experience level")
        if not 3_000 <= max_tokens <= 128_000:
            raise ValueError("invalid knowledge output limit")
        try:
            request, timeout, cache_request = self._prepare_request(
                purpose, messages, knowledge_tokens=max_tokens, fallback_model=fallback_model,
            )
            if attempted_routes is not None:
                # Resolve aliases and profile-owned credentials before comparing transports.
                # The one clarification on the primary is intentional.
                identity = [cache_request[key] for key in ("endpoint", "model", "credential")]
                digest = hashlib.sha256(json.dumps(identity).encode("utf-8")).digest()
                if fallback_model is not None and digest in attempted_routes:
                    raise DuplicateKnowledgeRoute()
                attempted_routes.add(digest)

            def compute():
                try:
                    return self._request_text(request, timeout, knowledge=True)
                except Exception as error:
                    refusal = classify_error(error)
                    if refusal is not None:
                        return refusal
                    raise

            if self.cache is None:
                return compute()
            cache_request["validateResult"] = validate
            result = self.cache.get_or_compute_sync(cache_request, compute)
            return result["text"], result["usage"]
        except (UnknownKnowledgeModel, DuplicateKnowledgeRoute):
            raise
        except Exception as error:
            fields = self._errors.report(error, purpose)
            record_failure(self._health_owner, agent_id=self.agent_id, feature=purpose,
                           hint=fields.get("errorHint"), error_class=fields.get("errorClass"), error=error)
            raise RuntimeError("knowledge model unavailable") from None

    def _complete_json(self, purpose: str, system: str, user: str) -> dict[str, Any]:
        request, timeout, cache_request = self._prepare_request(purpose, [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ])
        compute = lambda: self._request_json(request, timeout, purpose)
        result = self.cache.get_or_compute_sync(cache_request, compute) if self.cache is not None else {
            "text": compute()[0],
        }
        try:
            value = json.loads(result["text"])
            if not isinstance(value, dict):
                raise ValueError("cached result is not an object")
            if purpose == "query-refinement" and (
                not isinstance(value.get("query"), str) or not 1 <= len(value["query"].strip()) <= 2048
            ):
                raise ValueError("cached query is invalid")
        except (TypeError, ValueError, KeyError) as error:
            if not result.get("cached"):
                raise InvalidLlmResponse("internal LLM returned invalid JSON") from error
            logging.getLogger(__name__).warning("Invalid cached LLM object bypassed")
            text, usage = compute()
            value = json.loads(text)
            try:
                self.cache.put(cache_request, text, usage)
            except Exception:
                logging.getLogger(__name__).warning("LLM cache repair bypassed")
        if not isinstance(value, dict):
            raise InvalidLlmResponse("internal LLM JSON result must be an object")
        return value

    def _request_text(self, request: Any, timeout: float, *, knowledge: bool = False) -> tuple[str, dict[str, Any]]:
        """Retain normalized stop reasons within the cache's existing usage envelope."""
        with self.opener(request, timeout=timeout) as response:
            try:
                body = json.loads(response.read().decode("utf-8"))
            except ValueError as error:
                raise InvalidLlmResponse("internal LLM returned invalid JSON") from error
        try:
            if knowledge and isinstance(body, dict) and "error" in body:
                refusal = classify_error(body["error"])
                if refusal is not None:
                    return refusal
                raise InvalidLlmResponse("knowledge request failed")
            if knowledge and isinstance(body, dict) and not body.get("choices"):
                meta = completion_metadata(body)
                if meta.get("stopReason") in {"refusal", "length"}:
                    return "", meta
            choice = body["choices"][0]
            message = (choice.get("message") or {}) if knowledge else choice["message"]
            content = message.get("content")
            meta = completion_metadata(choice, body, {"stopReason": "refusal"} if message.get("refusal") else {})
            usage = dict(body.get("usage") or {})
            usage.pop("stopReason", None)
            usage.pop("stopCategory", None)
            usage.update(meta)
            if message.get("refusal"):
                return "", usage
            if content is not None and not isinstance(content, str):
                raise TypeError("expected text")
            return content or "", usage
        except (AttributeError, TypeError, ValueError, KeyError, IndexError) as error:
            raise InvalidLlmResponse("internal LLM returned invalid content") from error

    def _request_json(self, request: Any, timeout: float, purpose: str) -> tuple[str, dict[str, Any]]:
        """Validate the live result before it can enter the exact cache."""
        content, usage = self._request_text(request, timeout)
        if purpose == "light-dream":
            from .light_dream import unfence
            content = unfence(content)
        if not content.strip():
            raise EmptyLlmResponse("internal LLM returned an empty completion")
        try:
            value = json.loads(content)
        except (TypeError, ValueError, KeyError, IndexError) as error:
            raise InvalidLlmResponse("internal LLM returned invalid JSON") from error
        if not isinstance(value, dict):
            raise InvalidLlmResponse("internal LLM JSON result must be an object")
        if purpose == "query-refinement":
            query = value.get("query")
            if not isinstance(query, str) or not 1 <= len(query.strip()) <= 2048:
                raise RuntimeError("internal LLM returned invalid query refinement")
        return content, usage
