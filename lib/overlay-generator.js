// lib/overlay-generator.js
import { randomUUID } from "node:crypto";
import { throwIfAborted } from "./abort.js";
import { safeWarnLlmFailure } from "./llm-failure.js";
import { safeWarn, safeDebug } from "./safe-logging.js";
import { classifySensitivityByRules } from "./sensitivity.js";
import { sliceUtf16Safe } from "./text-utils.js";

const ALLOWED_SHIFT_TYPES = new Set(["meaning", "confidence", "context", "unresolved-thread"]);
const MIN_RELEVANCE = 0.7;
const UNRESOLVED_HINT_RE = /\b(unresolved|offen|noch nicht|pending|follow.?up)\b/i;

/**
 * Defensive overlay generator. Decides whether a recalled memory deserves an
 * interpretation overlay, and if so calls an LLM to produce a provisional
 * overlay record. Factual memory is never mutated.
 */
export class OverlayGenerator {
  constructor({
    llm,
    enabled = false,
    confidenceThreshold = 0.3,
    maxPerSession = 3,
    minRelevance = MIN_RELEVANCE,
    model = null,
    overlayStore = null,
    logger = null,
    provisionalByDefault = true,
    contradictionLlm = null,
    autoResolveContradictions = false,
    workspaceDir = null,
    maxAgeDays = null,
  } = {}) {
    this.llm = llm;
    this.enabled = enabled;
    this.confidenceThreshold = confidenceThreshold;
    this.maxPerSession = maxPerSession;
    this.minRelevance = minRelevance;
    this.model = typeof model === "string" && model.trim() ? model.trim() : null;
    this.overlayStore = overlayStore;
    this.logger = logger;
    this.provisionalByDefault = provisionalByDefault;
    this.contradictionLlm = contradictionLlm;
    this.autoResolveContradictions = autoResolveContradictions;
    this.workspaceDir = workspaceDir;
    this.maxAgeDays = maxAgeDays;
  }

  /**
   * @param {Object} opts
   * @param {Object} opts.memory — recalled memory record
   * @param {string} opts.conversationContext
   * @param {number} [opts.relevanceScore=0] — recall relevance score
   * @param {string} [opts.currentRegister]
   * @param {string[]} [opts.triggerMemoryIds]
   * @param {Object} [opts.sessionState={}] — mutable per-recall state
   * @param {AbortSignal} [opts.signal] — scheduler cancellation signal
   * @returns {Promise<object|null>}
   */
  async generate({
    memory,
    conversationContext,
    relevanceScore = 0,
    currentRegister = null,
    triggerMemoryIds = null,
    sessionState = {},
    signal = null,
  }) {
    throwIfAborted(signal, "overlay generation aborted");
    if (!this.enabled || !this.llm) return null;
    if (!memory?.id || !conversationContext) return null;

    // Evidence threshold guard.
    if (relevanceScore < this.minRelevance) return null;
    if (!memory.text && !memory.summary) return null;
    if (String(memory.id).startsWith("canonical:") || memory.source === "knowledge") return null;

    // Contextual signal: only generate if there is a concrete shift signal.
    const hasSignal = this._hasContextualSignal(memory, currentRegister, conversationContext);
    if (!hasSignal) return null;

    // Session rate limits (attempt-side: one overlay per target).
    if (!sessionState.overlayTargets) sessionState.overlayTargets = new Set();
    if (sessionState.overlayTargets.has(memory.id)) return null;

    const currentCount = sessionState.overlayGeneratedCount ?? 0;
    if (currentCount >= this.maxPerSession) return null;

    // Early dedupe is only applied to the unresolved-thread inferred shift type,
    // which is cheap to detect and expensive to LLM twice. All other shift types
    // are deduplicated after the LLM response has determined the actual type.
    let earlyDedupeKey = null;
    if (this.overlayStore) {
      const inferredShiftType = this._inferShiftType(memory, conversationContext);
      if (inferredShiftType === "unresolved-thread") {
        earlyDedupeKey = this.overlayStore.computeDedupeKey(
          memory.id,
          inferredShiftType,
          conversationContext,
        );
        const recent = await this.overlayStore.loadFor([memory.id], 7);
        if (recent.some((r) => r.dedupeKey === earlyDedupeKey)) return null;
      }
    }

    const memoryText = memory.summary || memory.text || "";
    const prompt = this._buildPrompt(memoryText, currentRegister, conversationContext);

    let completion;
    try {
      completion = await this.llm(prompt);
      throwIfAborted(signal, "overlay generation aborted");
    } catch (error) {
      throwIfAborted(signal, "overlay generation aborted");
      safeWarnLlmFailure(this.logger, "OverlayGenerator.llm", error, { memoryId: memory.id });
      return null;
    }

    const response = typeof completion === "string" ? completion : completion?.text;
    const resolvedModel = typeof completion?.model === "string" && completion.model.trim()
      ? completion.model.trim()
      : null;

    if (typeof response !== "string" || !response || response.trim().toLowerCase() === "no shift") return null;

    let parsed;
    try {
      parsed = JSON.parse(response);
    } catch (error) {
      safeDebug(this.logger, "OverlayGenerator.parse", error, {
        memoryId: memory.id,
        responseLength: String(response).length,
      });
      return null;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!ALLOWED_SHIFT_TYPES.has(parsed.shiftType)) return null;
    if (!parsed.shiftDescription || typeof parsed.shiftDescription !== "string") return null;

    const confidence = typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
      ? parsed.confidence
      : null;
    if (confidence === null || confidence < 0 || confidence > 1 || confidence < this.confidenceThreshold) return null;

    const confidenceDelta = typeof parsed.confidenceDelta === "number"
      ? Math.max(-1, Math.min(1, parsed.confidenceDelta))
      : 0;

    // Final idempotency check with the LLM-determined shift type.
    let dedupeKey = null;
    if (this.overlayStore) {
      dedupeKey = this.overlayStore.computeDedupeKey(memory.id, parsed.shiftType, conversationContext);
      if (dedupeKey !== earlyDedupeKey) {
        const recent = await this.overlayStore.loadFor([memory.id], 7);
        if (recent.some((r) => r.dedupeKey === dedupeKey)) return null;
      }
    }

    // Count only successful generations against the per-session quota.
    throwIfAborted(signal, "overlay generation aborted");
    sessionState.overlayGeneratedCount = currentCount + 1;
    sessionState.overlayTargets.add(memory.id);

    const result = {
      id: randomUUID(),
      targetMemoryId: memory.id,
      createdAt: new Date().toISOString(),
      status: this.provisionalByDefault ? "provisional" : "active",
      shiftType: parsed.shiftType,
      shiftDescription: sliceUtf16Safe(parsed.shiftDescription, 0, 400),
      confidence,
      confidenceDelta,
      triggerContext: sliceUtf16Safe(conversationContext, 0, 500),
      // Judged before the cut: the description can draw on the whole message.
      sensitivity: classifySensitivityByRules(conversationContext).sensitivity,
      dedupeKey,
      provenance: {
        triggerMemoryIds: triggerMemoryIds || [memory.id],
        ...(resolvedModel ? { llmModel: resolvedModel } : {}),
      },
    };

    const resolved = await this._resolveContradictions(result, memory, signal);
    throwIfAborted(signal, "overlay generation aborted");
    return resolved;
  }

  _hasContextualSignal(memory, currentRegister, conversationContext) {
    const context = String(conversationContext);

    // Unresolved-thread signal: explicit phrase in current context.
    if (UNRESOLVED_HINT_RE.test(context)) return true;

    // Explicit contextual shift signal.
    const contextualShiftPhrases = [
      "since then", "since we last", "since that", "no longer",
      "used to", "mittlerweile", "inzwischen", "nunmehr", "nicht mehr",
    ];
    const lowerContext = context.toLowerCase();
    if (contextualShiftPhrases.some((phrase) => lowerContext.includes(phrase))) return true;
    if (/\bnow\b/i.test(context)) return true;

    // Emotional mismatch signal — requires both current register and stored valence.
    if (!currentRegister || !memory.emotionalValence || typeof memory.emotionalValence !== "object" || Array.isArray(memory.emotionalValence)) return false;
    const negativeWords = ["grief", "conflict", "loss", "anger", "anguish", "sadness", "fear", "disgust"];
    const positiveWords = ["celebration", "joy", "triumph", "delight", "elation"];
    const dominant = Object.entries(memory.emotionalValence)
      // A memory without any feeling lists every dimension with 0.
      .filter(([k, v]) => !["nuances", "emotionalIntensity"].includes(k) && v > 0)
      .sort((a, b) => b[1] - a[1])[0]?.[0] || "";
    const registerLower = String(currentRegister).toLowerCase();
    const memoryLower = String(dominant).toLowerCase();
    const registerNegative = negativeWords.some((w) => registerLower.includes(w));
    const registerPositive = positiveWords.some((w) => registerLower.includes(w));
    const memoryNegative = negativeWords.some((w) => memoryLower.includes(w));
    const memoryPositive = positiveWords.some((w) => memoryLower.includes(w));
    return (memoryNegative && registerPositive) || (memoryPositive && registerNegative);
  }

  _inferShiftType(memory, conversationContext) {
    if (UNRESOLVED_HINT_RE.test(conversationContext)) {
      return "unresolved-thread";
    }
    return "meaning";
  }

  _buildPrompt(memoryText, currentRegister, conversationContext) {
    const safeContext = String(conversationContext);
    return [
      {
        role: "system",
        content: `You are a memory-reconsolidation assistant. A factual memory is being recalled in a new context. Decide whether the meaning, confidence, context, or resolution status of the memory has shifted.

Allowed shift types: meaning, confidence, context, unresolved-thread.

Reply with a JSON object:
{
  "shiftType": "meaning",
  "shiftDescription": "One sentence describing the shift.",
  "confidence": 0.85,
  "confidenceDelta": 0.0
}

Confidence must be 0.0–1.0. "confidenceDelta" must be -1.0 to 1.0. If no shift is needed, reply exactly with: no shift`,
      },
      {
        role: "user",
        content: `Memory: "${sliceUtf16Safe(memoryText, 0, 1000)}"
Current emotional register: ${currentRegister || "neutral"}
Current conversation context: ${sliceUtf16Safe(safeContext, 0, 500)}`,
      },
    ];
  }

  async _resolveContradictions(result, memory, signal = null) {
    throwIfAborted(signal, "overlay generation aborted");
    if (!this.autoResolveContradictions || !this.contradictionLlm) return result;
    if (!this.overlayStore || result.shiftType !== "meaning") return result;

    const { ContradictionDetector } = await import("./contradiction-detector.js");
    const detector = new ContradictionDetector({
      llm: this.contradictionLlm,
      workspaceDir: this.workspaceDir,
      logger: this.logger,
    });

    const existing = await this.overlayStore.loadAllOverlays([memory.id], {
      includeProvisional: false,
      includeSuperseded: false,
      includeDisabled: false,
      maxAgeDays: this.maxAgeDays,
    });
    const meaningOverlays = existing.filter((o) => o.shiftType === "meaning");
    const contradictions = await detector.findContradictionsForNewOverlay(result, meaningOverlays, { signal });
    throwIfAborted(signal, "overlay generation aborted");
    if (contradictions.length === 0) return result;

    // Supersede the most recent contradictory overlay.
    const byId = new Map(meaningOverlays.map((o) => [o.id, o]));
    const sorted = contradictions.sort((a, b) => {
      const aTime = new Date(byId.get(a.overlayB)?.createdAt || 0).getTime();
      const bTime = new Date(byId.get(b.overlayB)?.createdAt || 0).getTime();
      return bTime - aTime;
    });
    const target = sorted[0];

    result.supersedes = target.overlayB;
    result.status = "active";
    result.triggerContext += " [auto-resolved contradiction]";
    result.autoContradiction = {
      targetMemoryId: memory.id,
      overlayA: result.id,
      overlayB: target.overlayB,
      descriptionA: result.shiftDescription,
      descriptionB: byId.get(target.overlayB)?.shiftDescription,
    };

    return result;
  }
}
