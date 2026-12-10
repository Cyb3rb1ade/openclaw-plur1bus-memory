/**
 * lib/local-inference/probe-adapters.js: what the probe asks of each backend and how it reads the answers.
 *
 * The field names of external servers (llama-server /props, LiteRT-LM) are assumptions that the tests
 * check against fakes and that the measuring rig confirms against the real binary (spec 4.4).
 * Probes send constants only, never memory text.
 */

/** Text sent by chat, System One and embedding probes. */
export const PROBE_CHAT_TEXT = "ping";
/** Fixed text of the embedding probe and of scripts/localInferenceCanary.mjs (after the profile's passage prefix). */
export const CANARY_TEXT = "PLUR1BUS embedding canary 7.27";

const ADAPTERS = Object.freeze({
  "llama-server": Object.freeze({ backend: "llama-server", health: true, props: true }),
  "litert-lm": Object.freeze({ backend: "litert-lm", health: false, props: false }),
  other: Object.freeze({ backend: "other", health: false, props: false }),
});

/**
 * Probe adapter of a backend.
 * @param {string} backend llama-server, litert-lm or other (anything else is treated as other).
 * @returns {Readonly<{backend: string, health: boolean, props: boolean}>} health: GET /health is part of the light probe;
 *   props: GET /props reports vision and audio.
 */
export function getProbeAdapter(backend) {
  return ADAPTERS[backend] ?? ADAPTERS.other;
}

/**
 * Model ids from a /v1/models body.
 * @param {unknown} body Parsed JSON.
 * @returns {string[]|null} Ids, or null when the body is not an OpenAI-style list (a `data` array).
 */
export function parseModels(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.data)) return null;
  return body.data.map(entry => (entry && typeof entry === "object" && typeof entry.id === "string" ? entry.id : "")).filter(Boolean).slice(0, 256);
}

/**
 * Modalities from a llama-server /props body.
 * @param {unknown} body Parsed JSON.
 * @returns {{vision: "yes"|"no"|"unknown", audio: "yes"|"no"|"unknown"}}
 */
export function parseProps(body) {
  const modalities = body && typeof body === "object" && body.modalities && typeof body.modalities === "object" ? body.modalities : {};
  const read = value => (value === true ? "yes" : value === false ? "no" : "unknown");
  return { vision: read(modalities.vision), audio: read(modalities.audio) };
}

/**
 * Chat completion probe request (one token).
 * @param {string} [model] Model name the server expects.
 * @returns {{path: string, body: object}}
 */
export function chatProbeRequest(model) {
  return {
    path: "/v1/chat/completions",
    body: { ...(model ? { model } : {}), messages: [{ role: "user", content: PROBE_CHAT_TEXT }], max_tokens: 1, stream: false },
  };
}

/**
 * Whether a chat completion body has at least one choice.
 * @param {unknown} body Parsed JSON.
 * @returns {boolean}
 */
export function isChatResponse(body) {
  return Boolean(body) && typeof body === "object" && Array.isArray(body.choices) && body.choices.length > 0
    && body.choices.every(choice => choice && typeof choice === "object");
}

/**
 * System One probe request: one yes/no question and the state "ping".
 * @param {string} [model] Model name.
 * @returns {{path: string, body: object, questions: Record<string, object>}}
 */
export function systemOneProbeRequest(model) {
  const questions = { ping: { type: "noul", instructions: "Probe: answer with the probability that the state is a ping.", criteria: { true: "The state is ping.", false: "The state is not ping." } } };
  return { path: "/v1/systemone", body: { ...(model ? { model } : {}), state: PROBE_CHAT_TEXT, questions }, questions };
}

/**
 * Embedding probe request: the profile's passage prefix plus the fixed canary text.
 * @param {{model: string, passagePrefix?: string}} input Server-side model name and profile prefix.
 * @returns {{path: string, body: object, text: string}}
 */
export function embeddingProbeRequest({ model, passagePrefix = "" }) {
  const text = `${passagePrefix}${CANARY_TEXT}`;
  return { path: "/v1/embeddings", body: { ...(model ? { model } : {}), input: [text], encoding_format: "float" }, text };
}

/**
 * Vectors of an OpenAI-style embeddings body, in input order.
 * @param {unknown} body Parsed JSON.
 * @param {number} count Number of inputs that were sent.
 * @returns {number[][]|null} One array per input, or null when the shape is wrong or the count differs.
 */
export function parseEmbeddingResponse(body, count) {
  if (!body || typeof body !== "object" || !Array.isArray(body.data) || body.data.length !== count) return null;
  const rows = body.data.map((entry, position) => ({
    index: entry && Number.isInteger(entry.index) ? entry.index : position,
    embedding: entry?.embedding,
  }));
  if (!rows.every(row => Array.isArray(row.embedding))) return null;
  rows.sort((a, b) => a.index - b.index);
  if (rows.some((row, position) => row.index !== position)) return null;
  return rows.map(row => row.embedding);
}
