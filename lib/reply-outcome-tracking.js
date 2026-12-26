/**
 * lib/reply-outcome-tracking.js — automatic reply-based outcome signals.
 *
 * Purpose: infer whether the user's next reply confirms, continues, corrects,
 * rejects, or ignores memories that were injected into the previous answer.
 * Facts remain append-only; this only emits outcome signals for feedback-log and
 * memory-dynamics reinforcement/weakening.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { writeFileAtomicSync } from "./atomic-file.js";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "./private-fs.js";
import { readJsonl, readJsonlTail } from "./jsonl-utils.js";
import { recordFeedbackBatch } from "./feedback-log.js";

export const REPLY_OUTCOME_PENDING_FILE = "reply-outcome-pending.json";
export const REPLY_OUTCOME_LOG_FILE = "reply-outcomes.jsonl";
export const DEFAULT_MAX_REPLY_OUTCOME_LOG_ENTRIES = 5000;

const POSITIVE_RE = /\b(ja|yes|genau|richtig|stimmt|passt|perfekt|super|great|good|danke|thanks|weiter|mach weiter|go on|continue|implementiere|umsetzen|merge|ship)\b/i;
const CORRECTION_RE = /\b(nein|no|falsch|wrong|incorrect|stimmt nicht|nicht korrekt|eigentlich|actually|korrig|correction|sondern|rather|not that|nicht das)\b/i;
const REJECTION_RE = /(darum ging es nicht|nicht darum|not what i meant|irrelevant|hast du nicht verstanden|you misunderstood|ignore that|vergiss das)/i;
const DETAIL_RE = /(\?|warum|wieso|wie genau|details?|genauer|mehr dazu|was fehlt|explain|why|how exactly|tell me more)/i;
const STOP_RE = /\b(ok|okay|alles klar|noted|got it|verstanden)\b[.!\s]*$/i;

function adaptiveDir(workspaceDir) {
  const dir = join(workspaceDir, ".adaptive-learning");
  ensurePrivateDir(dir);
  return dir;
}

function pendingPath(workspaceDir) {
  return join(adaptiveDir(workspaceDir), REPLY_OUTCOME_PENDING_FILE);
}

function logPath(workspaceDir) {
  return join(adaptiveDir(workspaceDir), REPLY_OUTCOME_LOG_FILE);
}

function atomicJson(path, value) {
  writeFileAtomicSync(path, JSON.stringify(value, null, 2), { mode: PRIVATE_FILE_MODE });
}

function normalizeMaxEntries(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function appendJsonl(path, entry, options = {}) {
  const existing = readJsonl(path);
  const idx = existing.findIndex((e) => e.id === entry.id);
  if (idx >= 0) return existing[idx];
  existing.push(entry);
  const maxEntries = normalizeMaxEntries(options.maxEntries, DEFAULT_MAX_REPLY_OUTCOME_LOG_ENTRIES);
  const bounded = existing.length > maxEntries ? existing.slice(-maxEntries) : existing;
  writeFileAtomicSync(path, bounded.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: PRIVATE_FILE_MODE });
  return entry;
}

export function textFromMessage(msg = {}) {
  const c = msg?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((block) => {
        if (!block || typeof block !== "object") return "";
        if (typeof block.text === "string") return block.text;
        if (typeof block.content === "string") return block.content;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function lastMessageText(messages = [], roles = []) {
  const wanted = new Set(roles);
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!wanted.has(msg?.role)) continue;
    const text = textFromMessage(msg).trim();
    if (text) return text;
  }
  return "";
}

export function sessionKeyFrom(event = {}, ctx = {}) {
  return String(
    ctx.sessionKey || ctx.sessionId || event.sessionKey || event.sessionId || event.runId || "default"
  );
}

export function normalizeMemoryIds(memoryIds = [], limit = 12) {
  const out = [];
  const seen = new Set();
  for (const raw of memoryIds || []) {
    const id = String(raw || "").trim();
    if (!id || id.startsWith("canonical:")) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

export function classifyReplyOutcome(replyText = "", previousPrompt = "", assistantText = "") {
  const reply = String(replyText || "").trim();
  if (!reply) return { outcome: "no_reply", feedback: "neutral", confidence: 0, reasons: ["empty_reply"] };

  const reasons = [];
  let outcome = "neutral";
  let feedback = "neutral";
  let confidence = 0.35;

  if (REJECTION_RE.test(reply)) {
    outcome = "rejected";
    feedback = "negative";
    confidence = 0.9;
    reasons.push("explicit_rejection");
  } else if (CORRECTION_RE.test(reply)) {
    outcome = "corrected";
    feedback = "negative";
    confidence = 0.82;
    reasons.push("correction_language");
  } else if (DETAIL_RE.test(reply)) {
    outcome = "asked_details";
    feedback = "positive";
    confidence = 0.68;
    reasons.push("followup_detail_request");
  } else if (POSITIVE_RE.test(reply)) {
    outcome = "confirmed_or_continued";
    feedback = "positive";
    confidence = 0.72;
    reasons.push("positive_or_continuation_language");
  } else if (STOP_RE.test(reply)) {
    outcome = "acknowledged";
    feedback = "neutral";
    confidence = 0.45;
    reasons.push("ack_only");
  }

  const overlap = lexicalOverlap(previousPrompt, reply);
  if (overlap >= 0.22 && feedback === "neutral") {
    outcome = "continued_topic";
    feedback = "positive";
    confidence = Math.max(confidence, 0.58);
    reasons.push("topic_continuation");
  } else if (overlap < 0.05 && previousPrompt && reply.length > 80 && !/[?]/.test(reply)) {
    if (outcome === "neutral") {
      outcome = "ignored_or_topic_shifted";
      feedback = "neutral";
      confidence = 0.5;
      reasons.push("low_topic_overlap");
    }
  }

  if (assistantText && assistantText.length > 20 && /\b(das|this|that|it)\b/i.test(reply) && feedback === "neutral") {
    outcome = "continued_topic";
    feedback = "positive";
    confidence = Math.max(confidence, 0.52);
    reasons.push("deictic_followup_after_assistant_reply");
  }

  return { outcome, feedback, confidence, reasons };
}

export function lexicalOverlap(a = "", b = "") {
  const A = tokenSet(a);
  const B = tokenSet(b);
  if (A.size === 0 || B.size === 0) return 0;
  let hits = 0;
  for (const t of A) if (B.has(t)) hits++;
  return hits / Math.min(A.size, B.size);
}

function tokenSet(text) {
  const stop = new Set(["der", "die", "das", "und", "oder", "ich", "du", "wir", "the", "and", "or", "you", "me", "it", "to", "a", "of", "in", "for", "is", "ist"]);
  return new Set(
    String(text || "")
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}\s_-]/gu, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !stop.has(t))
  );
}

function readPending(workspaceDir) {
  const p = pendingPath(workspaceDir);
  if (!existsSync(p)) return { schema: 1, pending: [] };
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return { schema: 1, pending: Array.isArray(parsed?.pending) ? parsed.pending : [] };
  } catch (_) {
    return { schema: 1, pending: [] };
  }
}

function writePending(workspaceDir, pending) {
  atomicJson(pendingPath(workspaceDir), { schema: 1, pending: pending.slice(-100) });
}

export function recordPendingReplyOutcome(workspaceDir, params = {}) {
  if (!workspaceDir) return null;
  const memoryIds = normalizeMemoryIds(params.memoryIds, params.maxMemoryIds ?? 12);
  if (memoryIds.length === 0) return null;
  const sessionKey = params.sessionKey || "default";
  const agentId = params.agentId || "default";
  const userPrompt = String(params.userPrompt || "").trim();
  if (!userPrompt) return null;

  const state = readPending(workspaceDir);
  const key = `${agentId}:${sessionKey}`;
  const now = params.now ?? Date.now();
  const promptHash = createHash("sha256").update(userPrompt).digest("hex").slice(0, 16);
  const entry = {
    id: params.id || `${key}:${promptHash}:${now}`,
    key,
    agentId,
    sessionKey,
    workspaceKey: params.workspaceKey || null,
    userPrompt,
    promptHash,
    memoryIds,
    ...(params.feedbackTargets && { feedbackTargets: memoryIds.filter(id => params.feedbackTargets.has(id))
      .map(id => [id, params.feedbackTargets.get(id)]) }),
    createdAt: now,
    assistantText: params.assistantText || "",
    source: "auto-recall",
  };
  const pending = state.pending.filter((e) => e.key !== key);
  pending.push(entry);
  writePending(workspaceDir, pending);
  return entry;
}

export function recordAgentReplyForOutcome(workspaceDir, params = {}) {
  if (!workspaceDir) return null;
  const state = readPending(workspaceDir);
  const key = `${params.agentId || "default"}:${params.sessionKey || "default"}`;
  const assistantText = String(params.assistantText || "").trim();
  if (!assistantText) return null;
  const pending = state.pending.map((e) => {
    if (e.key !== key) return e;
    return { ...e, assistantText: assistantText.slice(0, params.maxAssistantChars ?? 4000), assistantAt: params.now ?? Date.now() };
  });
  writePending(workspaceDir, pending);
  return pending.find((e) => e.key === key) || null;
}

const inflightOutcomes = new Map();

/** Share one handoff for overlapping completions of the same pending turn.
 * @param {string} workspaceDir
 * @param {object} params
 * @returns {Promise<object[]>}
 */
export async function completePendingReplyOutcomes(workspaceDir, params = {}) {
  if (!workspaceDir) return [];
  const state = readPending(workspaceDir);
  const agentId = params.agentId || "default";
  const sessionKey = params.sessionKey || "default";
  const key = `${agentId}:${sessionKey}`;
  const replyText = String(params.replyText || "").trim();
  if (!replyText) return [];

  const now = params.now ?? Date.now();
  const maxAgeMs = params.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
  const matched = [];

  for (const pending of state.pending) {
    if (pending.key !== key) {
      continue;
    }
    if (now - Number(pending.createdAt || 0) > maxAgeMs) {
      continue;
    }
    if (pending.promptHash && pending.promptHash === createHash("sha256").update(replyText).digest("hex").slice(0, 16)) {
      continue;
    }
    matched.push(pending);
  }

  if (matched.length === 0) return [];

  const token = JSON.stringify([pendingPath(workspaceDir), key, matched.map(item => item.id)]);
  if (inflightOutcomes.has(token)) return inflightOutcomes.get(token);
  const task = completeMatched();
  inflightOutcomes.set(token, task);
  try {
    return await task;
  } finally {
    inflightOutcomes.delete(token);
  }

  async function completeMatched() {
    const completed = [];
    for (const pending of matched) {
      const entry = appendJsonl(logPath(workspaceDir), {
        id: `${pending.id}:reply`,
        schema: 1,
        timestamp: now,
        agentId,
        sessionKey,
        workspaceKey: pending.workspaceKey || params.workspaceKey || null,
        source: "reply-based-outcome-tracking",
        userPrompt: pending.userPrompt,
        replyText: replyText.slice(0, params.maxReplyChars ?? 4000),
        assistantText: (pending.assistantText || "").slice(0, params.maxAssistantChars ?? 4000),
        memoryIds: pending.memoryIds || [],
        ...classifyReplyOutcome(replyText, pending.userPrompt, pending.assistantText || ""),
      }, { maxEntries: params.maxOutcomeLogEntries });
      const classification = entry;

      if (params.applyDynamics === true && params.prepareReplyFeedback) {
        await params.prepareReplyFeedback(pending, classification.feedback);
      }
      const dynamics = params.applyDynamics === true && !params.prepareReplyFeedback
        ? {
          applyDynamics: true,
          dbPool: params.dbPool,
          privateRetrievalStore: params.privateRetrievalStore,
          feedbackEventId: pending.id,
          agentId,
          logger: params.logger,
          ...(typeof params.dynamicsScheduler === "function" ? { dynamicsScheduler: params.dynamicsScheduler } : {}),
        }
        : {};
      const feedbackEntries = (pending.memoryIds || []).map((memoryId) => ({
        query: pending.userPrompt,
        memoryId,
        feedback: classification.feedback,
        scoreComponents: {
          source: "reply-outcome",
          outcome: classification.outcome,
          confidence: classification.confidence,
          reasons: classification.reasons,
        },
      }));
      const maybePromise = recordFeedbackBatch(workspaceDir, feedbackEntries, {
        ...dynamics,
        agentId,
        maxEntries: params.maxFeedbackLogEntries,
      });
      if (maybePromise && typeof maybePromise.then === "function") await maybePromise;
      completed.push(entry);
    }
    // Acknowledge only after the durable handoff. A different turn may have
    // replaced this entry while the current principal was being resolved.
    const done = new Set(matched.map(item => item.id));
    writePending(workspaceDir, readPending(workspaceDir).pending.filter(item =>
      item.key !== key || (!done.has(item.id) && now - Number(item.createdAt || 0) <= maxAgeMs)));
    return completed;
  }
}

function normalizeReplyOutcomeReadArgs(limitOrOptions = 0, maybeOptions = {}) {
  if (limitOrOptions && typeof limitOrOptions === "object" && !Array.isArray(limitOrOptions)) {
    return {
      limit: normalizeMaxEntries(limitOrOptions.limit, 0),
      options: limitOrOptions,
    };
  }
  return {
    limit: normalizeMaxEntries(limitOrOptions, 0),
    options: maybeOptions && typeof maybeOptions === "object" ? maybeOptions : {},
  };
}

/**
 * Reads reply-outcome log entries newest-first with optional tail limits.
 * `maxBytes` is a bounded read, not a skip: oversized logs are read from the
 * end (last maxBytes), so the newest entries survive; `onSkip` fires as an
 * info hook when the read is truncated.
 *
 * @param {string} workspaceDir
 * @param {number|{agentId?: string, sessionKey?: string, limit?: number, maxBytes?: number, onSkip?: (msg: string) => void}} [limitOrOptions=0]
 * @param {{agentId?: string, sessionKey?: string, maxBytes?: number, onSkip?: (msg: string) => void}} [maybeOptions={}]
 * @returns {object[]}
 */
export function readReplyOutcomeLog(workspaceDir, limitOrOptions = 0, maybeOptions = {}) {
  const { limit, options } = normalizeReplyOutcomeReadArgs(limitOrOptions, maybeOptions);
  const entries = readJsonlTail(logPath(workspaceDir), options);
  // A workspace can contain outcomes from several agents and chats.
  // Apply the requested scope before the per-reader result cap.
  const newest = entries.filter(entry =>
    (!Object.hasOwn(options, "agentId") || (options.agentId && entry?.agentId === options.agentId))
    && (!Object.hasOwn(options, "sessionKey") || (options.sessionKey && entry?.sessionKey === options.sessionKey))
  ).reverse();
  return limit > 0 ? newest.slice(0, limit) : newest;
}
