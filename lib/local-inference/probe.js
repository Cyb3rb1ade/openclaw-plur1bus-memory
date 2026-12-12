/**
 * lib/local-inference/probe.js: the probe sequences of the shared inference instance.
 *
 * The light probe (periodic) asks GET /health and GET /v1/models. The deep probe (on adding, on
 * `probe --deep`, on first becoming healthy, after a change of the model list, then valid for
 * `deepTtlMs`) tests chat, System One and embeddings with constants and reads vision/audio from /props.
 *
 * Both take a `request` function (the runtime's guarded transport) and never see a credential, a
 * URL or a response body beyond what they parse. Codes come from the closed set of runtime.js.
 */
import { readDecisionAnswers } from "../decision/answers.js";
import {
  chatProbeRequest, embeddingProbeRequest, getProbeAdapter, isChatResponse, parseEmbeddingResponse, parseModels, parseProps,
  systemOneProbeRequest,
} from "./probe-adapters.js";
import { conformEmbeddingVector, cosineSimilarity } from "./profiles.js";

/** Codes after which a deep probe stops: the endpoint itself is the problem, not one capability. */
const FATAL_CODES = new Set(["timeout", "transport", "credential-rejected", "dns", "url-policy", "egress-blocked", "no-credential", "aborted"]);

/**
 * @typedef {(call: {method: "GET"|"POST", path: string, body?: object, timeoutMs: number, maxBytes: number})
 *   => Promise<{ok: true, status: number, body: unknown}|{ok: false, code: string, status?: number}>} ProbeRequest
 */

/**
 * Light probe.
 * @param {{adapter: ReturnType<typeof getProbeAdapter>, request: ProbeRequest, timeoutMs: number, clock?: () => number}} input
 * @returns {Promise<{ok: true, latencyMs: number, models: string[], modelsKey: string}|{ok: false, code: string}>}
 *   A 404 on /health does not count as a failure; healthy means HTTP 200 and a JSON body with a `data` array on /v1/models.
 */
export async function lightProbe({ adapter, request, timeoutMs, clock = Date.now }) {
  if (adapter.health) {
    const health = await request({ method: "GET", path: "/health", timeoutMs, maxBytes: 64 * 1024 });
    if (!health.ok && health.code !== "http-404") return { ok: false, code: health.code };
  }
  const began = clock();
  const models = await request({ method: "GET", path: "/v1/models", timeoutMs, maxBytes: 1024 * 1024 });
  const latencyMs = Math.max(0, clock() - began);
  if (!models.ok) return { ok: false, code: models.code };
  const ids = parseModels(models.body);
  if (!ids) return { ok: false, code: "invalid-response" };
  return { ok: true, latencyMs, models: ids, modelsKey: [...ids].sort().join("\n") };
}

async function probeEmbeddings({ request, timeoutMs, model, profile }) {
  const probe = embeddingProbeRequest({ model, passagePrefix: profile.passagePrefix });
  const response = await request({ method: "POST", path: probe.path, body: probe.body, timeoutMs, maxBytes: 4 * 1024 * 1024 });
  if (!response.ok) return { ok: false, dimensions: null, verified: "unverified", code: response.code };
  const vectors = parseEmbeddingResponse(response.body, 1);
  if (!vectors) return { ok: false, dimensions: null, verified: "unverified", code: "invalid-response" };
  const conformed = conformEmbeddingVector(vectors[0], profile);
  if (!conformed.ok) return { ok: false, dimensions: Array.isArray(vectors[0]) ? vectors[0].length : null, verified: "unverified", code: conformed.code };
  const reference = profile.canary?.vector;
  if (reference) {
    const cosine = cosineSimilarity(conformed.vector, reference);
    if (!(cosine >= profile.canary.minCosine)) return { ok: false, dimensions: conformed.vector.length, verified: "unverified", code: "identity-unverified" };
    return { ok: true, dimensions: conformed.vector.length, verified: "canary" };
  }
  return { ok: true, dimensions: conformed.vector.length, verified: "declared+probed" };
}

/**
 * Deep probe.
 * @param {{adapter: ReturnType<typeof getProbeAdapter>, request: ProbeRequest, timeoutMs: number, clock?: () => number,
 *   model?: string, embedding?: {model: string, profile: object}|null,
 *   purposes?: {text?: boolean, media?: boolean, description?: boolean}, backend?: string,
 *   mediaEmbedding?: {model: string, profile: object, modalities: ReadonlyArray<string>}|null, description?: {model: string}|null,
 *   mediaTools?: object|null}} input
 *   model is the chat model name; embedding is set only for an endpoint that declares an embedding profile. purposes says which
 *   acknowledged purposes the candidate has (default: text only, as before): the text probes run only with `text`, the media
 *   probe only with `media` and a mediaEmbedding, the description probe only with `description`. The media module is loaded
 *   only when one of the media inputs is present.
 * @returns {Promise<{ok: true, capabilities: {chat: boolean, systemone: boolean,
 *   embeddings: {ok: boolean, dimensions: number|null, verified: "declared+probed"|"canary"|"unverified"},
 *   vision: string, audio: string, estimateMs: number|null, checkedAt: number}, codes: Record<string, string>}|{ok: false, code: string}>}
 *   Fails as a whole only when the endpoint itself stops answering (timeout, transport, credential, ...).
 */
export async function deepProbe({
  adapter, request, timeoutMs, clock = Date.now, model, embedding = null, purposes = { text: true }, backend,
  mediaEmbedding = null, description = null, mediaTools = null,
}) {
  const codes = {};
  const capabilities = {
    chat: false, systemone: false, embeddings: { ok: false, dimensions: null, verified: "unverified" },
    vision: "unknown", audio: "unknown", estimateMs: null, checkedAt: clock(),
  };

  if (purposes.text !== false) {
    const textResult = await probeText({ request, timeoutMs, clock, model, embedding, capabilities, codes });
    if (textResult?.fatal) return { ok: false, code: textResult.fatal };
  }
  if (purposes.media === true && mediaEmbedding) {
    const { probeMediaEmbeddings } = await import("./media-probe.js");
    const media = await probeMediaEmbeddings({ request, timeoutMs, backend: backend ?? adapter.backend, mediaEmbedding, tools: mediaTools });
    if (media.fatal) return { ok: false, code: media.fatal };
    capabilities.mediaEmbeddings = media.caps;
    codes.mediaEmbeddings = media.codes;
  }
  if (purposes.description === true && description) {
    const { probeDescription } = await import("./media-probe.js");
    const result = await probeDescription({ request, timeoutMs, model: description.model });
    if (!result.ok && FATAL_CODES.has(result.code)) return { ok: false, code: result.code };
    capabilities.description = { ok: result.ok };
    codes.description = result.code;
  }

  if (adapter.props) {
    const props = await request({ method: "GET", path: "/props", timeoutMs, maxBytes: 256 * 1024 });
    if (props.ok) Object.assign(capabilities, parseProps(props.body));
  }
  return { ok: true, capabilities, codes };
}

async function probeText({ request, timeoutMs, clock, model, embedding, capabilities, codes }) {
  const chat = chatProbeRequest(model);
  const chatResponse = await request({ method: "POST", path: chat.path, body: chat.body, timeoutMs, maxBytes: 1024 * 1024 });
  if (!chatResponse.ok && FATAL_CODES.has(chatResponse.code)) return { fatal: chatResponse.code };
  capabilities.chat = chatResponse.ok && isChatResponse(chatResponse.body);
  codes.chat = chatResponse.ok ? (capabilities.chat ? "ok" : "invalid-response") : chatResponse.code;

  const one = systemOneProbeRequest(model);
  const began = clock();
  const oneResponse = await request({ method: "POST", path: one.path, body: one.body, timeoutMs, maxBytes: 1024 * 1024 });
  const tookMs = Math.max(0, clock() - began);
  if (!oneResponse.ok && FATAL_CODES.has(oneResponse.code)) return { fatal: oneResponse.code };
  // lenientType: a custom or local server may omit the answer's type field (decision E-1).
  capabilities.systemone = oneResponse.ok && readDecisionAnswers(oneResponse.body?.answers, one.questions, { lenientType: true }) !== null;
  codes.systemone = oneResponse.ok ? (capabilities.systemone ? "ok" : "invalid-response") : oneResponse.code;
  if (capabilities.systemone) capabilities.estimateMs = tookMs;

  if (embedding?.profile) {
    const result = await probeEmbeddings({ request, timeoutMs, model: embedding.model, profile: embedding.profile });
    if (!result.ok && FATAL_CODES.has(result.code)) return { fatal: result.code };
    capabilities.embeddings = { ok: result.ok, dimensions: result.dimensions, verified: result.verified };
    codes.embeddings = result.ok ? "ok" : result.code;
  }
  return null;
}
