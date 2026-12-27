/**
 * lib/recall-phase-line.js — compact one-line phase summary of a finished recall.
 *
 * Built from `RecallResult.timing` (`lib/recall-phase-timer.js` summary plus the
 * per-namespace phase list). Carries counts and durations only: no query,
 * memory text, prompt, vector or credential ever enters the line.
 */

const ORIGINS = new Set(["user", "heartbeat", "cron", "background"]);

function textOf(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Classify where a recall came from: user, heartbeat, cron or background.
 * An explicit engine origin wins; subagent and system turns count as background.
 * @param {{event?: object, hookCtx?: object, agentContext?: {origin?: string, background?: boolean}|null, background?: boolean}} [input] Turn data.
 * @returns {"user"|"heartbeat"|"cron"|"background"} Origin label.
 */
export function classifyRecallOrigin({ event = {}, hookCtx = {}, agentContext = null, background = false } = {}) {
  const explicit = textOf(agentContext?.origin);
  if (ORIGINS.has(explicit) && explicit !== "background") return explicit;
  const sessionKey = textOf(hookCtx?.sessionKey || event?.sessionKey || event?.sessionId || event?.runId);
  const kind = textOf(event?.kind || event?.type || hookCtx?.kind || hookCtx?.type);
  const trigger = textOf(event?.trigger || hookCtx?.trigger);
  const origin = textOf(event?.origin || event?.source || hookCtx?.origin || hookCtx?.source);
  if (kind === "heartbeat" || trigger === "heartbeat" || sessionKey.includes(":heartbeat")) return "heartbeat";
  if (kind === "cron" || trigger === "cron" || origin === "cron" || sessionKey.includes(":cron:")) return "cron";
  if (explicit === "heartbeat" || explicit === "cron") return explicit;
  if (explicit === "subagent" || explicit === "system" || explicit === "background") return "background";
  if (background === true || agentContext?.background === true) return "background";
  return "user";
}

function sumPhase(completed, phase) {
  let total = 0;
  for (const entry of completed) {
    if (entry?.phase === phase && Number.isFinite(entry.ms)) total += entry.ms;
  }
  return total;
}

function namespaceGroups(namespacePhases) {
  const groups = new Map();
  for (const entry of namespacePhases) {
    if (!entry || !Number.isFinite(entry.ms)) continue;
    const key = String(entry.namespace ?? "");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups.values()];
}

/** Namespace phases with a field of their own, after the fields the line has always had. */
const NAMESPACE_FIELDS = Object.freeze({
  refineMs: ["query_refinement"],
  lexicalMs: ["lexical_arm"],
  scopeMs: ["scope_arm"],
  graphMs: ["graph", "graph_hydration"],
  neighborMs: ["neighbor_expansion"],
});
const NAMESPACE_REPORTED = new Set(["embedding", "vector_search", "rerank", ...Object.values(NAMESPACE_FIELDS).flat()]);
const RECALL_REPORTED = new Set(["queue", "prelude", "setup", "emotion", "namespace-recall", "finish"]);

/**
 * Reduce a recall's timing to the phase figures the log line reports.
 * Namespaces run in parallel, so embed/ann/rerank take the slowest namespace.
 * `mergeMs` is the outer namespace-recall time not explained by the slowest
 * namespace (merge, context weighting, dedup, multi-identity rerank).
 * `smallToBigMs` is part of `mergeMs`, not in addition to it. `setupMs` runs from
 * the prelude to the namespace recall, `finishMs` from there to the end;
 * `emotionMs` is the mood step between them. `otherMs` is what no field explains.
 * @param {{phases?: {completed?: {phase: string, ms: number}[]}|null, totalMs?: number, namespacePhases?: {namespace: string, phase: string, ms: number}[]}|null|undefined} timing RecallResult.timing.
 * @returns {{queueWaitMs: number, embedMs: number, annMs: number, neoPreludeMs: number, rerankMs: number, mergeMs: number, totalMs: number, setupMs: number, emotionMs: number, refineMs: number, lexicalMs: number, scopeMs: number, graphMs: number, neighborMs: number, smallToBigMs: number, finishMs: number, otherMs: number}} Rounded milliseconds.
 */
export function summarizeRecallPhases(timing) {
  const completed = Array.isArray(timing?.phases?.completed) ? timing.phases.completed : [];
  const nsPhases = Array.isArray(timing?.namespacePhases) ? timing.namespacePhases : [];
  const groups = namespaceGroups(nsPhases);
  const slowest = (phase) => groups.reduce((max, group) => Math.max(max, sumPhase(group, phase)), 0);
  const sumOf = (entries) => entries.reduce((sum, entry) => sum + entry.ms, 0);
  // small_to_big was never a phase of its own; its time stays in mergeMs.
  const ownPhases = groups.map((group) => group.filter((entry) => entry.phase !== "small_to_big"));
  const slowestGroup = ownPhases.reduce((max, group) => (sumOf(group) > sumOf(max) ? group : max), []);
  const slowestNamespace = sumOf(slowestGroup);
  const explained = sumOf(completed.filter((entry) => RECALL_REPORTED.has(entry?.phase) && Number.isFinite(entry.ms)));
  const unnamed = sumOf(slowestGroup.filter((entry) => !NAMESPACE_REPORTED.has(entry.phase)));
  const outer = sumPhase(completed, "namespace-recall");
  const round = (value) => Math.max(0, Math.round(Number.isFinite(value) ? value : 0));
  return {
    queueWaitMs: round(sumPhase(completed, "queue")),
    embedMs: round(slowest("embedding")),
    annMs: round(slowest("vector_search")),
    neoPreludeMs: round(sumPhase(completed, "prelude")),
    rerankMs: round(slowest("rerank")),
    mergeMs: round(outer - slowestNamespace),
    totalMs: round(timing?.totalMs),
    setupMs: round(sumPhase(completed, "setup")),
    emotionMs: round(sumPhase(completed, "emotion")),
    ...Object.fromEntries(Object.entries(NAMESPACE_FIELDS)
      .map(([field, phases]) => [field, round(phases.reduce((sum, phase) => sum + slowest(phase), 0))])),
    smallToBigMs: round(slowest("small_to_big")),
    finishMs: round(sumPhase(completed, "finish")),
    otherMs: round(timing?.totalMs - explained + unnamed),
  };
}

/**
 * One info line for a finished recall; always the same key order. New fields go to the end.
 * @param {{agentId?: string, origin?: string, timing?: object|null, candidates?: number, promptEntries?: number, fromCache?: boolean}} input Recall facts.
 * @returns {string} Log line without any memory or query text.
 */
export function formatRecallPhaseLine({ agentId = "default", origin = "user", timing = null, candidates = 0, promptEntries = 0, fromCache = false } = {}) {
  const p = summarizeRecallPhases(timing);
  const safeAgent = String(agentId || "default").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "default";
  const safeOrigin = ORIGINS.has(origin) ? origin : "background";
  const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
  return `memory-lancedb-namespaced: recall phases agent=${safeAgent} origin=${safeOrigin}`
    + ` queueWaitMs=${p.queueWaitMs} embedMs=${p.embedMs} annMs=${p.annMs} neoPreludeMs=${p.neoPreludeMs}`
    + ` rerankMs=${p.rerankMs} mergeMs=${p.mergeMs} totalMs=${p.totalMs}`
    + ` candidates=${count(candidates)} promptEntries=${count(promptEntries)}${fromCache ? " cache=yes" : ""}`
    + ` setupMs=${p.setupMs} emotionMs=${p.emotionMs} refineMs=${p.refineMs} lexicalMs=${p.lexicalMs} scopeMs=${p.scopeMs}`
    + ` graphMs=${p.graphMs} neighborMs=${p.neighborMs} smallToBigMs=${p.smallToBigMs} finishMs=${p.finishMs} otherMs=${p.otherMs}`;
}
