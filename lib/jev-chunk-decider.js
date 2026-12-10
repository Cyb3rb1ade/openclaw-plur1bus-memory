/**
 * lib/jev-chunk-decider.js — decides per captured message whether splitting
 * it into parts makes sense, using TypeSafe's Jev decision model.
 *
 * The structural splitter (lib/memory-chunking.js) cuts at lists, headings and
 * paragraphs. That is right for a message with several independent points and
 * wrong for one coherent piece: a stored recipe became fourteen rows such as
 * "1 Prise Salz". Jev answers one Choice question — coherent, independent or
 * mixed — with a calibrated confidence:
 *
 *   coherent, confident     -> "whole": keep the message as one row
 *   independent, confident  -> "parts": store only the parts
 *   anything else, or error -> "both":  whole row plus parts (the 7.12.70 default)
 *
 * Measured 04.10.2026 on German text: recipe and explanation "coherent", four
 * unrelated requests "independent", each at confidence 1.00, 200–450 ms.
 * Jev is an external HTTP service, not a host plugin LLM, so it is not subject
 * to the post-turn caller-authority refusal (openclaw/openclaw#162941).
 */

import { createDecisionClient } from "./decision/client.js";
import { hostFetch } from "./host-network.js";
import { JEV_DEFAULT_MODEL, JEV_ENDPOINT, resolveJevApiKey } from "./decision/jev-endpoint.js";
import { safeWarn } from "./safe-logging.js";

export { JEV_DEFAULT_MODEL, JEV_ENDPOINT, resolveJevApiKey };

export const JEV_DEFAULT_MIN_CONFIDENCE = 0.85;
export const JEV_DEFAULT_TIMEOUT_MS = 5000;
// Jev takes 32k tokens for state plus the longest question; stay well below.
const JEV_MAX_STATE_CHARS = 60_000;

const STRUCTURE_QUESTION = Object.freeze({
  type: "choice",
  instructions: "Is this message one coherent unit that should be kept together (e.g. a recipe, instructions, one explanation or argument), or a collection of independent statements or requests that each make sense on their own?",
  criteria: Object.freeze({
    coherent: "One topic or one connected piece: parts depend on each other and lose meaning when separated (recipe with ingredients and steps, how-to, single explanation).",
    independent: "Several unrelated statements, facts or requests that each make sense alone.",
    mixed: "Partly connected, partly independent.",
  }),
});

/**
 * Map one Jev answer to a storage decision.
 *
 * @param {{choice?: string, confidence?: number} | null | undefined} answer
 * @param {number} [minConfidence]
 * @returns {"whole" | "parts" | "both"}
 */
export function storageForJevAnswer(answer, minConfidence = JEV_DEFAULT_MIN_CONFIDENCE) {
  const confidence = Number(answer?.confidence);
  if (!Number.isFinite(confidence) || confidence < minConfidence) return "both";
  if (answer?.choice === "coherent") return "whole";
  if (answer?.choice === "independent") return "parts";
  return "both";
}

const REASONS = { timeout: "timeout", transport: "error" };

async function decideStorage(client, text, { minConfidence, logger }) {
  const state = String(text || "").slice(0, JEV_MAX_STATE_CHARS);
  if (!state.trim()) return { storage: "both", reason: "empty" };
  const answer = await client.ask({ use: "chunking", questions: { structure: STRUCTURE_QUESTION }, state });
  if (!answer.ok) {
    // Status only: the body may echo the request. A transport may echo the bearer key in an arbitrary error message.
    if (answer.fallback === "http") safeWarn(logger, "jev-chunk-decider", `http ${answer.status ?? "?"}`);
    else if (answer.fallback === "timeout") safeWarn(logger, "jev-chunk-decider", "timeout");
    else if (answer.fallback === "transport") safeWarn(logger, "jev-chunk-decider", "request failed");
    return { storage: "both", reason: answer.fallback === "http" ? `http_${answer.status ?? "unknown"}` : REASONS[answer.fallback] ?? answer.fallback };
  }
  const verdict = answer.answers.structure;
  return {
    storage: storageForJevAnswer(verdict, minConfidence),
    choice: typeof verdict?.choice === "string" ? verdict.choice : undefined,
    confidence: Number.isFinite(Number(verdict?.confidence)) ? Number(verdict.confidence) : undefined,
  };
}

/**
 * Create a decider that asks a decision client per message. The client may be fixed or
 * handed in per call, so a turn can use the live configuration and the local runtime.
 * It never throws: every failure is a "both" verdict with a reason.
 *
 * @param {{client?: object, minConfidence?: number, logger?: object}} [opts]
 * @returns {(text: string, context?: {client?: object}) => Promise<{storage: "whole"|"parts"|"both", choice?: string, confidence?: number, reason?: string}>}
 */
export function createClientChunkDecider(opts = {}) {
  const minConfidence = Number.isFinite(opts.minConfidence) ? opts.minConfidence : JEV_DEFAULT_MIN_CONFIDENCE;
  return async (text, context = {}) => {
    const client = context.client ?? opts.client;
    if (!client) return { storage: "both", reason: "no-client" };
    return decideStorage(client, text, { minConfidence, logger: opts.logger });
  };
}

/**
 * Create the per-message decider used by the capture path, bound to one TypeSafe key.
 *
 * @param {{apiKey?: string, model?: string, minConfidence?: number, timeoutMs?: number, fetchImpl?: Function, logger?: object}} [opts]
 * @returns {((text: string) => Promise<{storage: "whole"|"parts"|"both", choice?: string, confidence?: number, reason?: string}>) | null}
 *   null when no API key is configured.
 */
export function createJevChunkDecider(opts = {}) {
  const apiKey = typeof opts.apiKey === "string" ? opts.apiKey.trim() : "";
  if (!apiKey) return null;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.ceil(opts.timeoutMs) : JEV_DEFAULT_TIMEOUT_MS;
  const client = createDecisionClient({
    cfg: { captureChunkingJev: { apiKey, model: opts.model, timeoutMs } },
    env: {},
    fetchers: { hostFetch: typeof opts.fetchImpl === "function" ? opts.fetchImpl : hostFetch },
  });
  return createClientChunkDecider({ client, minConfidence: opts.minConfidence, logger: opts.logger });
}
