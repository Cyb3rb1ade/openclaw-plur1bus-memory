import { createHash } from "node:crypto";
import { withTimeout } from "./with-timeout.js";
import { sanitizeProviderSdkError } from "./provider-error.js";
import { SECRET_PURPOSES, resolveHostSecret, sdkFetchOptions } from "./host-network.js";

const DEFAULT_LLM_TIMEOUT_MS = 30_000;
const MAX_CACHED_CLIENTS_PER_CTOR = 32;
/** @type {WeakMap<Function, Map<string, { client: object, fetchRef: unknown }>>} */
const clientCacheByCtor = new WeakMap();

function clientCacheKey(baseUrl, apiKey, headers) {
  const apiKeyHash = apiKey
    ? createHash("sha256").update(String(apiKey), "utf8").digest("hex")
    : "";
  const sortedHeaders = headers && typeof headers === "object"
    ? Object.keys(headers).sort().map((k) => [k, headers[k]])
    : [];
  return JSON.stringify([baseUrl || "", apiKeyHash, sortedHeaders]);
}

function getOrCreateOpenAIClient(OpenAI, baseUrl, apiKey, headers, fetchOpts) {
  let byKey = clientCacheByCtor.get(OpenAI);
  if (!byKey) {
    byKey = new Map();
    clientCacheByCtor.set(OpenAI, byKey);
  }
  const key = clientCacheKey(baseUrl, apiKey, headers);
  const cached = byKey.get(key);
  if (cached && cached.fetchRef === fetchOpts.fetch) {
    byKey.delete(key);
    byKey.set(key, cached);
    return cached.client;
  }
  const clientOpts = { apiKey, baseURL: baseUrl, ...fetchOpts };
  if (headers) clientOpts.defaultHeaders = headers;
  const client = new OpenAI(clientOpts);
  if (cached) byKey.delete(key);
  byKey.set(key, { client, fetchRef: fetchOpts.fetch });
  while (byKey.size > MAX_CACHED_CLIENTS_PER_CTOR) {
    const oldest = byKey.keys().next().value;
    if (oldest === undefined) break;
    byKey.delete(oldest);
  }
  return client;
}

function normalizeTimeoutMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LLM_TIMEOUT_MS;
  return Math.max(1, Math.floor(parsed));
}

async function loadDefaultOpenAI() {
  const module = await import("openai");
  return module.default;
}

/**
 * Call an OpenAI-compatible chat completion endpoint with a bounded timeout.
 *
 * @param {Array<object>} messages
 * @param {object} llmCfg
 * @param {object} [options]
 * @param {Function} [options.OpenAI] — injected OpenAI-compatible class for tests
 * @param {Function} [options.loadOpenAI] — async loader used by index.js fallback paths
 * @param {object} [options.resultCache] — exact LLM result cache
 * @returns {Promise<string|null>}
 *
 * `llmCfg.apiKeyRef` (contract 1.15.0) names a key in the host's secret store;
 * it is resolved through HostServices.secrets on every call (never cached, so
 * a rotated key applies to the next call) and only when `apiKey` is unset.
 * Requests go through HostServices.fetch when the host injected one.
 */
export async function callLlm(messages, llmCfg = {}, options = {}) {
  const apiKey = llmCfg.apiKey
    || (llmCfg.apiKeyRef ? await resolveHostSecret(llmCfg.apiKeyRef, SECRET_PURPOSES.LLM) : undefined);
  const compute = async () => {
    const loadOpenAI = options.loadOpenAI || loadDefaultOpenAI;
    const OpenAI = options.OpenAI || await loadOpenAI();
    const client = getOrCreateOpenAIClient(OpenAI, llmCfg.baseUrl, apiKey, llmCfg.headers, sdkFetchOptions());
    const body = {
      model: llmCfg.model,
      max_tokens: llmCfg.maxTokens || 450,
      ...(Number.isFinite(llmCfg.temperature) ? { temperature: llmCfg.temperature } : {}),
      ...(llmCfg.jsonMode ? { response_format: { type: "json_object" } } : {}),
      messages,
    };
    // kimi-for-coding: omitting thinking defaults to ON, then content may be empty
    // and the answer can arrive in reasoning_content instead.
    if (llmCfg.disableThinking) body.thinking = { type: "disabled" };
    const timeoutMs = normalizeTimeoutMs(llmCfg.timeoutMs);
    const request = llmCfg.signal
      ? client.chat.completions.create(body, { signal: llmCfg.signal })
      : client.chat.completions.create(body);
    let response;
    try {
      response = await withTimeout(
        request,
        timeoutMs,
        "callLlm",
      );
    } catch (err) {
      throw sanitizeProviderSdkError(err, "LLM");
    }
    const msg = response.choices[0]?.message;
    const content = msg?.content?.trim();
    const reasoning = msg?.reasoning_content;
    const text = content
      || ((typeof reasoning === "string" && reasoning.trim()) ? reasoning.trim() : null);
    const inputTokens = response.usage?.prompt_tokens ?? response.usage?.input_tokens;
    const outputTokens = response.usage?.completion_tokens ?? response.usage?.output_tokens;
    const providerCachedInputTokens = response.usage?.prompt_tokens_details?.cached_tokens
      ?? response.usage?.input_tokens_details?.cached_tokens;
    return {
      text,
      usage: {
        inputTokens: Number.isFinite(inputTokens) ? inputTokens : null,
        outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
        providerCachedInputTokens: Number.isFinite(providerCachedInputTokens)
          ? providerCachedInputTokens
          : null,
      },
    };
  };

  const cacheRequest = {
    scopeId: llmCfg.resultCacheContext?.scopeId,
    purpose: llmCfg.resultCacheContext?.purpose,
    endpoint: llmCfg.baseUrl || "https://api.openai.com/v1",
    credential: apiKey || "",
    model: llmCfg.model || "",
    messages,
    maxTokens: llmCfg.maxTokens || 450,
    temperature: llmCfg.temperature,
    jsonMode: llmCfg.jsonMode === true,
    disableThinking: llmCfg.disableThinking === true,
    headers: llmCfg.headers || {},
    validateResult: llmCfg.resultCacheContext?.validateResult,
  };
  const result = options.resultCache
    ? await options.resultCache.getOrCompute(cacheRequest, compute)
    : await compute();
  return result.text;
}
