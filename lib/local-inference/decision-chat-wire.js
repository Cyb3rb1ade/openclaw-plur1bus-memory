/**
 * lib/local-inference/decision-chat-wire.js: EXPERIMENTAL chat wire of the decision client's `local` route.
 *
 * An endpoint that does not speak System One (`POST /v1/systemone`) can be asked through
 * `POST /v1/chat/completions` instead: the questions go into a fixed system prompt, the state is the user message and
 * the reply must be one JSON object with the answers. The reply is checked with readDecisionAnswers
 * (`lenientType: true`, like every non-TypeSafe endpoint), so a wrong or missing answer is a failure, never a guess.
 *
 * The prompt is NOT measured. It is used only with `localInference.decision.wire = "chat"` and must not be enabled
 * before it has been measured in the measuring rig (recall filter in shadow mode first). Texts, answers and
 * credentials are never logged.
 */
import { raceAbort } from "../abort.js";
import { DECISION_USES } from "../decision/client.js";
import { readDecisionAnswers } from "../decision/answers.js";
import { withTimeout } from "../with-timeout.js";

/** Largest `max_tokens` asked for. */
export const CHAT_WIRE_MAX_TOKENS = 1024;
/** Largest reply content read. */
export const CHAT_WIRE_MAX_CONTENT_CHARS = 64 * 1024;

const PROMPT_HEAD = "You are a classifier. Read the state and answer every question. Reply with one JSON object and nothing else: "
  + "{\"answers\": {<question id>: <answer>}}. One answer per question id, no other keys.";
const PROMPT_FORMS = [
  "Answer forms by question type:",
  "type \"choice\": {\"type\": \"choice\", \"choice\": <one criteria key>, \"confidence\": <0..1>, \"probabilities\": {<criteria key>: <0..1>, ...}}",
  "type \"score\": {\"type\": \"score\", \"score\": <0..4>, \"confidence\": <0..1>}",
  "type \"noul\": {\"type\": \"noul\", \"noul\": <probability 0..1 that the statement holds>}",
].join("\n");

function describeQuestion(id, question) {
  const lines = [`Question ${JSON.stringify(id)} (type ${question?.type}):`];
  if (typeof question?.instructions === "string" && question.instructions) lines.push(question.instructions);
  const criteria = question?.criteria && typeof question.criteria === "object" ? question.criteria : null;
  if (criteria) for (const [key, text] of Object.entries(criteria)) lines.push(`- ${JSON.stringify(key)}: ${String(text)}`);
  return lines.join("\n");
}

/**
 * The chat completion request for a decision question set.
 * @param {{model?: string, state: string, questions: Record<string, {type: string, instructions?: string, criteria?: object}>}} input
 * @returns {object} Request body: temperature 0, JSON object response format, bounded `max_tokens`, fixed text blocks.
 */
export function buildChatRequest({ model, state, questions }) {
  const system = [PROMPT_HEAD, PROMPT_FORMS, ...Object.entries(questions).map(([id, question]) => describeQuestion(id, question))].join("\n\n");
  return {
    ...(model ? { model } : {}),
    messages: [{ role: "system", content: system }, { role: "user", content: String(state) }],
    temperature: 0,
    max_tokens: CHAT_WIRE_MAX_TOKENS,
    response_format: { type: "json_object" },
    stream: false,
  };
}

/**
 * Parse a chat completion reply into the answers object (unchecked) the reply carries.
 * @param {unknown} body Parsed response body.
 * @returns {object|null} The `answers` object (or the object itself when the model replied without the wrapper), or null.
 */
export function chatReplyAnswers(body) {
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim() || content.length > CHAT_WIRE_MAX_CONTENT_CHARS) return null;
  let parsed;
  try {
    parsed = JSON.parse(content.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const answers = parsed.answers && typeof parsed.answers === "object" && !Array.isArray(parsed.answers) ? parsed.answers : parsed;
  return answers;
}

/**
 * Read and validate the answers of a chat completion reply.
 * @param {unknown} body Parsed response body.
 * @param {Record<string, object>} questions The questions that were sent.
 * @returns {Record<string, object>|null} Validated answers (one per question), or null for anything else.
 */
export function readChatAnswers(body, questions) {
  const answers = chatReplyAnswers(body);
  return answers ? readDecisionAnswers(answers, questions, { lenientType: true }) : null;
}

/**
 * The decision client's `local` transport for the chat wire. Install it through the client's `transports` seam only with
 * `decision.wire = "chat"`. It serves only an instance handle that offers the chat wire; every other handle gets
 * `local-unavailable` (the controller's own server is not started while the instance serves the decision use).
 * @param {{handle: () => object|null}} input Getter for the live local handle.
 * @returns {(request: {use: string, state: string, questions: object, signal?: AbortSignal, timeoutMs?: number}) => Promise<{answers: object}|{fallback: string, status?: number}>}
 */
export function createChatWireTransport({ handle }) {
  return async function chatWireLocal({ use, state, questions, signal, timeoutMs }) {
    const h = handle();
    if (h?.instance !== true || h.wire !== "chat" || h.ready !== true) return { fallback: "local-unavailable" };
    const policy = DECISION_USES[use];
    let endpoint;
    try {
      endpoint = policy?.waitForLocal ? await h.endpoint?.(signal) : h.tryEndpoint?.(signal);
    } catch {
      return { fallback: signal?.aborted ? "aborted" : "local-unavailable" };
    }
    if (!endpoint?.address || !endpoint.apiKey) return { fallback: signal?.aborted ? "aborted" : "local-unavailable" };
    const release = h.beginWork?.();
    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const send = async () => {
        const response = await h.fetch(`${endpoint.address}/v1/chat/completions`, {
          method: "POST", redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.apiKey}` },
          body: JSON.stringify(buildChatRequest({ model: endpoint.model, state, questions })),
          signal: requestSignal,
        });
        if (!response?.ok) return { fallback: "http", status: response?.status };
        let body;
        try {
          body = await response.json();
        } catch {
          return { fallback: "invalid-response" };
        }
        const answers = policy?.rawAnswers === true ? chatReplyAnswers(body) : readChatAnswers(body, questions);
        return answers ? { answers } : { fallback: "invalid-response" };
      };
      return await withTimeout(raceAbort(send(), signal), timeoutMs || 0, "Decision request");
    } catch (error) {
      if (signal?.aborted) return { fallback: "aborted" };
      return { fallback: error?.name === "TimeoutError" ? "timeout" : "transport" };
    } finally {
      controller.abort();
      release?.();
    }
  };
}
