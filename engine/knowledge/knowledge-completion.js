import { modelId } from "../../lib/featureModels.js";
import { resolveKnowledgeUpdateTimeoutMs, stripOuterCodeFence } from "../../lib/knowledge-update-budget.js";
import { completionStop } from "../../lib/llm-call.js";
import { LLM_RESULT_CACHE_PURPOSES } from "../../lib/llm-result-cache.js";
import { describeErrorForLog } from "../../lib/safe-logging.js";
import { resolveFeatureLlmRoute } from "../../lib/llm-router.js";
import { callLlmChecked, withDeterministicLlmContext } from "../runtime/llm-calls.js";

function warn(logger, message) {
  logger.warn(`memory-lancedb-namespaced: knowledge_update — ${describeErrorForLog(message)}`);
}

// A generic output rejection, authorization failure or empty response is
// insufficient. The host must identify the refusal specifically.
function blocksRetry(detail) {
  return ["TimeoutError", "AbortError"].includes(detail?.name)
    || ["LLM_COMPLETION_TIMEOUT", "LLM_COMPLETION_ABORTED", "LLM_COMPLETION_NOT_AUTHORIZED", "ETIMEOUT", "ABORT_ERR"].includes(detail?.code)
    || [401, 403, 408].includes(detail?.status);
}

function refusalError(details) {
  for (const detail of details) {
    if (!detail) continue;
    const stop = completionStop(detail);
    if (stop.stopReason === "refusal" || detail.reason === "refusal" || detail.errorKind === "refusal"
      || /^(?:refusal|LLM_COMPLETION_REFUSAL)$/i.test(detail.code)
      || /^(?:Plugin LLM completion failed:\s*)?refusal(?:[.:]|$)/i.test(detail.message)
      || /^(?:Plugin LLM completion failed:\s*)?(?:Isolated completion failed with )?stop[ _]?reason["']?[:=\s]+["']?refusal\b/i.test(detail.message)) {
      return { ...stop, stopReason: "refusal" };
    }
  }
  return null;
}

function unknownModel(error) {
  return ["MODEL_NOT_FOUND", "UNKNOWN_MODEL", "model_not_found"].includes(error?.code)
    || /^(?:Plugin LLM completion failed:\s*)?(?:Unknown model|Model not found)\b/i.test(error?.message);
}

function clarification(messages, text) {
  const content = "The complete file is in my previous message; it is a regular Markdown file, not a chat. Please edit it as described and reply with the rewritten file only, starting with its first heading.";
  // An API refusal can have no text. Do not send an empty assistant turn.
  if (!text) {
    const [system, ...rest] = messages;
    return [{ ...system, content: system.content + " Please edit the supplied file directly, starting with its first heading." }, ...rest];
  }
  return [...messages, { role: "assistant", content: text.slice(0, 500) }, { role: "user", content }];
}

/**
 * Run one integration or compaction. Only the original compaction route gets
 * a clarification. Every fallback starts from the original messages.
 * @param {object} options Route, agent, ordered fallbacks, messages, budget and acceptance check.
 * @returns {Promise<{text: string, verdict: object}>}
 */
export async function completeKnowledgeUpdate({
  route, agentId, fallbackModels, logger, messages, maxTokens, assess, compaction = false, verifyForCache,
}) {
  const primary = Object.hasOwn(route.agentModels || {}, agentId) ? route.agentModels[agentId] : route.model;
  const attempted = new Set([primary]);
  const phase = compaction ? "Verdichtung" : "Integration";
  const options = {
    maxTokens,
    timeoutMs: resolveKnowledgeUpdateTimeoutMs(maxTokens),
    // The same evidence must hold at admission and replay, including for
    // older entries with usage but no explicit stop marker.
    validateResult: (raw, result) => {
      const text = stripOuterCodeFence(raw);
      return Boolean(text) && assess({ text, stopReason: result?.stopReason,
        outputTokens: result?.usage?.outputTokens, maxTokens }).ok && (!verifyForCache || verifyForCache(text));
    },
  };
  async function attempt(selected, request, requested, { retry = false, skipUnknown = false } = {}) {
    let result;
    try {
      result = await callLlmChecked(request, withDeterministicLlmContext(
        selected, agentId, LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE, options, { agentId },
      ));
    } catch (error) {
      const details = [error, error?.cause, error?.error];
      if (details.some(blocksRetry)) throw error;
      if (details.some(unknownModel)) {
        warn(logger, `unbekanntes Modell ${modelId(requested) || "host-default"}`);
        if (skipUnknown) return null;
        throw error;
      }
      result = refusalError(details);
      if (!result) throw error;
    }
    const text = stripOuterCodeFence(result.text);
    const verdict = !text && result.stopReason !== "refusal"
      ? { ok: false, reason: "empty" }
      : assess({ text, stopReason: result.stopReason, outputTokens: result.usage?.outputTokens, maxTokens });
    if (verdict.reason !== "refusal") return { text, verdict };

    const actual = modelId(result.model);
    const provider = modelId(result.provider);
    const effective = actual && provider && !actual.includes("/") ? `${provider}/${actual}` : actual;
    if (effective) attempted.add(effective);
    const model = modelId(requested) || effective || "host-default";
    const stop = /^[a-z][a-z0-9_-]{0,63}$/i.test(result.stopReason || "") ? result.stopReason : "unknown";
    const category = result.stopCategory;
    const fields = [`model=${model}`, "reason=refusal", `stopReason=${stop}`];
    if (category) fields.push(`category=${category}`);
    if (effective && effective !== model) fields.push(`effectiveModel=${effective}`);
    warn(logger, `${phase} als Ablehnung erkannt (${fields.join(", ")})${retry ? ", ein Wiederholungsversuch" : ""}`);
    return { text, verdict, refusal: category ? `refusal/${category}` : "refusal" };
  }

  let result = await attempt(route, messages, primary, { retry: compaction });
  if (compaction && result.refusal) {
    result = await attempt(route, clarification(messages, result.text), primary);
  }
  const models = [...new Set(fallbackModels)].filter(id => !attempted.has(id));
  for (const [index, fallback] of models.entries()) {
    if (!result.refusal) break;
    if (attempted.has(fallback)) continue;
    // A fresh host override carries neither the primary's direct transport
    // nor agentModels (which would silently select the primary again).
    const selected = resolveFeatureLlmRoute(
      { model: fallback, disableThinking: route.disableThinking },
      { ...route, agentModels: undefined },
    );
    warn(logger, `Ausweichmodell ${fallback} nach Ablehnung (${result.refusal})`);
    // A missing model can only be skipped within an existing fallback chain.
    const next = await attempt(selected, messages, fallback, { skipUnknown: index + 1 < models.length });
    if (next) result = next;
  }
  return { text: result.text, verdict: result.verdict };
}
