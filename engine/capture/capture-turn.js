/**
 * engine/capture/capture-turn.js
 *
 * The per-turn auto-capture pipeline (was index.js:10357-11305): fail-closed
 * incognito classification, workspace-policy gate, NEO turn write, chunking,
 * embedding, dedupe, durable store, graph/episode/dream post-processing,
 * meta-reflection and reminder extraction. Host-neutral; everything it needs
 * arrives in the context object.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deriveBudgetedSignal, isAbortError, isBudgetExhaustion, raceAbort, throwIfAborted } from "../../lib/abort.js";
import { categorizeMemoryWithReason } from "../../lib/categorize.js";
import { classifySensitivityByRules } from "../../lib/sensitivity.js";
import { serializeEmotionalValence } from "../../lib/emotion.js";
import { filterAlreadyEpisoded, mergeEpisodedTurnIds, resolveWatermarkAdvance } from "../../lib/episode-watermark.js";
import { extractEpisodesWithState, writeEpisodeToVault } from "../../lib/episodes.js";
import { decideEpistemicStatusForCapture, isExplicitTurnTaint } from "../../lib/epistemic-capture.js";
import { findHostAgent } from "../../lib/featureModels.js";
import { IMPORTANCE_STATUS } from "../../lib/importance-status.js";
import { runReflectionJob } from "../../lib/jobs/reflection-job.js";
import { isLlmRouteAvailable } from "../../lib/llm-router.js";
import { expandForCapture, expandForCaptureDecided } from "../../lib/memory-chunking.js";
import { withLiveDecisionConfig } from "../../lib/decision/config.js";
import { createClientChunkDecider } from "../../lib/jev-chunk-decider.js";
import { createDecisionClient } from "../../lib/decision/client.js";
import { chunkingModeAuto, decisionModelAllowsJev } from "../../lib/setup/experience-levels.js";
import { applyDynamicsDefaults } from "../../lib/memory-dynamics.js";
import { buildEdgesForSession, canonicalGraphOwnership, createGraphMetrics, extractGraphSignals, readBoundGraph, writeGraphConstellationReport } from "../../lib/memory-graph.js";
import { chatContextFromSessionKey } from "../../lib/recall-context.js";
import { resolveMemoryRequestContext } from "../../lib/memory-request-context.js";
import { shouldTriggerReflection } from "../../lib/meta-cognition.js";
import { createNeoStore, isInjectedContextText, turnEventsFromMessages, turnIdentityParams, writeNeoPatiently } from "../../lib/neo-arch.js";
import { graphEdgeExistenceIndex } from "../../lib/graph-edge-index.js";
import { captureTurnReminders, reminderCaptureJobTimeoutMs } from "./reminder-capture.js";
import { saveReminder } from "../../lib/reminder-store.js";
import { reminderTurnSession } from "../../lib/reminder-visibility.js";
import { classifyCaptureSource, DEFAULT_CAPTURE_TIMEOUT_MS, isBackgroundTurn, shouldSkipAutoCaptureForInternalTurn } from "../../lib/runtime-scheduler.js";
import { isWorkspaceSubagent } from "../../lib/chat-model.js";
import { normalizeMemorySessionKey } from "../../lib/query-echo.js";
import { foreignCaptureSource, hasCapturePeer, sourceMessageIdForCapture } from "../../lib/source-message-id.js";
import { isContentFreeHostEnvelope } from "../../lib/recall-quality.js";
import { applyContextualEmbeddingHeader, buildContextualEmbeddingHeader, EMBEDDING_CONTEXT_VERSION, isContextualEmbeddingMode, prepareEmbeddingText, safeSliceUtf16 } from "../../lib/embedding-text.js";
import { extractGroupSessionLocation, extractGroupSpeakerContext, groupAddressingByMessage, groupSpeakerBody, groupSpeakerKey, groupSpeakerPrefix } from "../../lib/group-speaker-context.js";
import { safeDebug, trySafeWarn } from "../../lib/safe-logging.js";
import { checkAccess } from "../../lib/acl-middleware.js";
import { withMemoryWriteLock } from "../../lib/memory-write-lock.js";
import { appendDestructiveOpLog, readLoggedEvents, resolveInside } from "../../lib/sql-safety.js";
import { extractMediaOutputIds, stripMediaOutputIdToken } from "../../lib/speaker-segment-schema.js";
import { enqueuePostTurnWork, wantsPostTurnWork } from "../../lib/post-turn-queue.js";
import { chainPostTurn, commitPostTurn, createPostTurnWorkers, postTurnContext, postTurnStore, shouldDeferPostTurnLlm } from "./post-turn-work.js";
import { describeError, shortHash } from "../../lib/log-redact.js";
import { TimeoutError } from "../../lib/with-timeout.js";
import { sliceUtf16Safe, toWellFormedText } from "../../lib/text-utils.js";

/** Maximum simultaneous duplicate checks per captured turn (7.26.1). */
export const DEDUP_CHECK_CONCURRENCY = 4;

/**
 * Map `items` with at most `limit` calls in flight, keeping input order.
 * The first rejection stops starting new work and is rethrown.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { out[index] = await fn(items[index], index); } catch (err) { failed = true; throw err; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/**
 * Classifies a light-dream JobRun's effect on capture post-processing
 * (fix round 1, PR-08 review). `ledger_unwritable` is a ledger-storage
 * problem, not a dreaming failure or an incomplete dream: it must not hold
 * the capture watermark or spend the capture postProcessing retry budget
 * (`MAX_POSTPROCESSING_RETRIES`) — it is treated exactly like a skipped
 * dream. Any other `failed` run is a real dreaming failure and keeps the
 * prior behaviour (watermark held, warned every time).
 * @param {{outcome: string, reason?: string}} dreamRun
 * @returns {{advance: boolean, warnKind: "ledger_unwritable"|"failed"|null}}
 */
export function classifyLightDreamOutcome(dreamRun) {
  if (dreamRun.outcome === "completed") return { advance: true, warnKind: null };
  if (dreamRun.outcome === "failed" && dreamRun.reason === "ledger_unwritable") {
    return { advance: true, warnKind: "ledger_unwritable" };
  }
  if (dreamRun.outcome === "failed") return { advance: false, warnKind: "failed" };
  return { advance: false, warnKind: null };
}

/**
 * Builds a per-agent, warn-once-per-agent latch for the `ledger_unwritable`
 * light-dream case (fix round 1): an unwritable ledger is a standing
 * condition, not a per-turn event, so every turn re-triggering it must not
 * re-log — only the first occurrence per agent does, for the lifetime of
 * this `createTurnCapture` closure.
 * @param {{warn?: (m: string) => void}} logger
 * @returns {(agentId: string) => void}
 */
// 7.21.1: moved to ./light-dream-identity.js (shared with post-turn-work.js).
export { lightDreamIdentity } from "./light-dream-identity.js";

export function createLightDreamLedgerWarnOnce(logger) {
  const warned = new Set();
  return (agentId) => {
    if (warned.has(agentId)) return;
    warned.add(agentId);
    logger.warn?.(`memory-lancedb-namespaced: light dream ledger unwritable for agent ${agentId}; dreaming is paused for this agent until it recovers`);
  };
}

const CAPTURE_URL_PATTERN = /https?:\/\/[^\s]{10,}/;

// Multiple capture slots or engine instances may share an agent's database.
// Acquire all the current turn's proven sources together, before looking up
// siblings. Waiters hold no keys, so overlapping turns cannot deadlock.
const activeSourceWrites = new Map();

async function reserveCaptureSources(db, prepared, signal, session) {
  const keys = new Set();
  const idless = new Set();
  for (const item of prepared) {
    if (!item.ok) continue;
    const { sourceMessageId, role, attribution, text } = item.it;
    const add = (target, source) => target.add(JSON.stringify([db.dbPath ?? "", source]));
    if (sourceMessageId) add(keys, sourceMessageId);
    // The same long message can be shortened differently in two turns. A message with
    // an ID only waits for a turn that is storing its text without one.
    for (const value of session ? [text, item.text] : []) {
      add(sourceMessageId ? idless : keys, [session, role, attribution?.speakerKey || "", value]);
    }
  }
  if (!keys.size) return;
  for (;;) {
    throwIfAborted(signal);
    const waiting = new Set();
    for (const key of [...keys, ...idless]) {
      if (activeSourceWrites.has(key)) waiting.add(activeSourceWrites.get(key));
    }
    if (!waiting.size) break;
    await raceAbort(Promise.all(waiting), signal);
  }
  const done = Promise.withResolvers();
  for (const key of keys) activeSourceWrites.set(key, done.promise);
  return () => {
    for (const key of keys) activeSourceWrites.delete(key);
    done.resolve();
  };
}

/** What rows of this original text carry as `evidenceQuote`; 7.29.3 cut it without regard to emoji. */
const originalQuotes = text => [...new Set([sliceUtf16Safe(text, 0, 200), text.slice(0, 200)].map(toWellFormedText))];

/** What rows of this original text carry as `sourceTextHash` if they are stored shortened. */
const sourceTextHash = text => createHash("sha256").update(toWellFormedText(text)).digest("hex");

// The host can stamp a message in the run and again when it writes the transcript.
const MESSAGE_TIME_SKEW_MS = 5_000;

// Whether a row can stem from the message `msg`: it was written after it, and no
// message of `rivals` (the same text) can have written it as well.
// In doubt the message is stored: a double can be repaired, a lost message cannot.
function isRowOf(row, msg, rivals) {
  const writtenAfter = ({ timestamp }, undated) => {
    const at = typeof timestamp === "string" ? Date.parse(timestamp) : timestamp;
    return Number.isFinite(at) ? Number(row.createdAt) + MESSAGE_TIME_SKEW_MS >= at : undated;
  };
  return writtenAfter(msg, false) && !rivals.some(rival => writtenAfter(rival, true));
}

/**
 * Reads which run a message of the history belongs to and when it was said.
 * @param {object[]} history Messages in chronological order.
 * @param {string} turnId Run that is being captured.
 * @returns {(msg: object, now: number) => {runs: string[], at: number, current: boolean, prompt: object|undefined}}
 *   `runs`: the known run IDs, as in `sourceTurnId` of a row; `current`: from the last user message on;
 *   `prompt`: the user message before an answer.
 */
function messageRuns(history, turnId) {
  const lastUser = history.findLastIndex(msg => msg?.role === "user");
  const places = new Map();
  let prompt;
  history.forEach((msg, index) => {
    if (msg?.role === "user") prompt = msg;
    places.set(msg, { prompt, current: index >= lastUser });
  });
  return (msg, now) => {
    const { prompt, current = false } = places.get(msg) ?? {};
    const own = msg.__openclaw?.runId || String(msg.idempotencyKey ?? "").match(/^(.+):user$/)?.[1];
    const at = typeof msg.timestamp === "string" ? Date.parse(msg.timestamp) : msg.timestamp;
    return {
      prompt, current, runs: [own, current && turnId].filter(Boolean),
      // Without a usable time a message of an earlier run counts as old, one of this run as new.
      at: Number.isFinite(at) && at <= now + MESSAGE_TIME_SKEW_MS ? at : current ? Infinity : -Infinity,
    };
  };
}

/**
 * Assigns every stored row to one message at most: to the one whose ID or run
 * it carries, else to one it was written after.
 * @param {Array<{id: string, runs: string[], at: number, current: boolean}>} messages Messages with the same text.
 * @param {object[]} rows Rows with this text.
 * @returns {object[]} Messages without a row.
 */
function unprovenMessages(messages, rows) {
  const free = [...rows];
  // A row in doubt belongs to an earlier run. Among these messages the latest has the fewest rows to choose from.
  let open = [...messages].sort((a, b) => a.current - b.current || b.at - a.at || 0);
  for (const fits of [
    (row, { id }) => id && row.sourceMessageId === id,
    (row, { runs }) => runs.includes(row.sourceTurnId),
    (row, { at }) => Number(row.createdAt) + MESSAGE_TIME_SKEW_MS >= at,
  ]) {
    open = open.filter(message => {
      const index = free.findIndex(row => fits(row, message));
      if (index >= 0) free.splice(index, 1);
      return index < 0;
    });
  }
  return open;
}

/**
 * Extract the individual text and attachment items the capture can store.
 * @param {object} msg Host transcript message.
 * @param {Set<string>} [mediaOutputIds] Collector for media output references.
 * @param {string} [sourceMessageId] Proven origin of the entire host message.
 * @param {string} [sessionKey] Current session for provenance checks.
 * @returns {object[]} Items before capture filtering, shortening and chunking.
 */
export function captureMessageItems(msg, mediaOutputIds, sourceMessageId = "", sessionKey = "") {
  const role = msg?.role;
  if (role !== "user" && role !== "assistant") return [];
  const isUser = role === "user";
  const messageSource = isUser ? foreignCaptureSource(msg, sessionKey) : null;
  const itemMeta = { role, messageSource, msg, sourceMessageId };
  const items = [];
  const addText = (text) => {
    if (typeof text !== "string" || text.length <= 20) return;
    const sourceUrl = isUser ? sliceUtf16Safe(text.match(CAPTURE_URL_PATTERN)?.[0] || "", 0, 500) : "";
    if (mediaOutputIds) extractMediaOutputIds(text).forEach((id) => mediaOutputIds.add(id));
    items.push({ ...itemMeta, text: stripMediaOutputIdToken(text), isUserUrl: isUser && !!sourceUrl, sourceUrl });
  };

  const content = msg.content;
  if (typeof content === "string") addText(content);
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text") addText(block.text);
      else if (isUser && block.type) {
        const name = block.name || block.fileName || block.filename || "";
        const mediaType = block.mediaType || block.mimeType || block.mime_type || "";
        const stub = [
          `[User schickte ${block.type}`,
          name ? `: ${name}` : "",
          mediaType ? ` (${mediaType})` : "",
          "]",
        ].join("").trim();
        if (stub.length > 20) items.push({ ...itemMeta, text: stub, isUserUrl: true, sourceUrl: "" });
      }
    }
  }
  return items;
}

/**
 * Whether an earlier message may feed the contextual embedding header: the
 * same gates a capture item passes (user/assistant text above the capture
 * length, no injected context, no content-free host envelope), no message
 * from another session or subagent (provenance), and nothing the rules rate
 * as personal or confidential. Text the capture would drop never reaches a
 * stored header.
 * @param {Record<string, any>} msg Earlier message of the turn.
 * @returns {string} Cleaned lead text, or "" when the message is not eligible.
 */
export function contextLeadTextOf(msg) {
  if (!msg || !["user", "assistant"].includes(msg.role)) return "";
  if (foreignCaptureSource(msg)) return "";
  const texts = captureMessageItems(msg, null, "")
    .filter((item) => !item.isUserUrl || item.sourceUrl)
    .map((item) => item.text);
  const raw = texts.join(" ").replace(/\s+/g, " ").trim();
  if (!raw || raw.length < 12) return "";
  if (texts.some((text) => isInjectedContextText(text) || isContentFreeHostEnvelope(text))) return "";
  if (isInjectedContextText(raw) || isContentFreeHostEnvelope(raw)) return "";
  if (classifySensitivityByRules(raw).sensitivity !== "banal") return "";
  return raw;
}

/**
 * Up to two eligible earlier messages as `User: …`/`Assistant: …` snippets.
 * @param {unknown[]} eventMessages Turn messages.
 * @param {Record<string, any>} targetMsg Message the capture item comes from.
 * @returns {string} Lead text, or "".
 */
export function deriveTurnContextLead(eventMessages, targetMsg) {
  if (!Array.isArray(eventMessages) || !targetMsg) return "";
  const idx = eventMessages.indexOf(targetMsg);
  if (idx <= 0) return "";
  const snippets = [];
  for (let i = idx - 1; i >= 0 && snippets.length < 2; i--) {
    const prev = eventMessages[i];
    const raw = contextLeadTextOf(prev);
    if (!raw) continue;
    const label = prev.role === "assistant" ? "Assistant" : "User";
    snippets.unshift(`${label}: ${safeSliceUtf16(raw, 72)}`);
  }
  return snippets.join(" / ");
}

/**
 * Build the `agent_end` auto-capture handler from an already-resolved engine
 * context. Every binding the moved body closes over is destructured once,
 * here, at registration time.
 *
 * @param {Record<string, any>} ctx Engine context; see the destructuring below.
 * @returns {(event: Record<string, any>, hookCtx: Record<string, any>) => Promise<unknown>} The hook handler.
 */
export function createTurnCapture(ctx) {
  const {
    EPISODED_TURN_ID_MEMORY,
    MAX_POSTPROCESSING_RETRIES,
    NEO_HOOK_DRAIN_MARGIN_MS,
    NEO_HOOK_DRAIN_MIN_MS,
    baseDbPath,
    callLlm,
    captureSummaryLlmCfg,
    cfg,
    classifyEmotionForStore,
    classifyHostIncognitoSession,
    conversationInsightsLlmCfg,
    // 7.18.3: identity unless runtime.detachPostTurnWork (lib/post-turn-detach.js).
    detachPostTurnWork = (task) => task,
    dreamEchoLlmCfg,
    dreamNarrativeCfg,
    dreamNarrativeLlmCfg,
    duplicateThreshold,
    embeddingCleanTextCfg,
    embeddings,
    emotionIntensityHalfLifeFactor,
    emotionalPool,
    episodeExtractionLlmCfg,
    epistemicCutoffBoot,
    experienceGate = null,
    flashbulbEncodingEnabled,
    generateSummary,
    getNeoStore,
    retrievalStoresFor,
    halfLifeOverrides,
    host,
    jobs = null,
    memoryWorkspaceAliases,
    mergingEnabled,
    metaCognitionEnabled,
    metaCognitionIntervalMs,
    metaCognitionLlmReport,
    metaCognitionSessionThreshold,
    metaReflectionState,
    neoAgentEndBudgetMs,
    neoCfg,
    neoEmbeddingAutoDrainEnabled,
    neoEmbeddingDrainImpact,
    neoEmbeddingDrainMaxItems,
    neoEnabled,
    neoRoot,
    neoWorkerRuntime,
    neoWorkspaceAliases,
    personaVoiceLlmCfg,
    pool,
    rememberNeoWorkspace,
    reminderAutoExtract,
    resolveTemperamentName,
    runSpeakerProposalPipeline,
    runtimeScheduler,
    skillMinerEnabled,
    snapshotNeoMessages,
    snapshotNeoString,
    summarizeForCapture,
    summaryMaxWords,
    textSuggestsGroupOrigin,
    useStoreBatch = true,
    vectorDim,
    waitForTimeoutSettlement,
    workspacePolicyGuard,
  } = ctx;

  jobs?.bind("light-dream", async (_name, jobCtx) => {
    const work = jobCtx.input?.work;
    if (typeof work !== "function") return jobCtx.skip("no_turns");
    return { dreamed: await work() };
  });

  const configuredDeferPostTurnLlm = shouldDeferPostTurnLlm(cfg, host);
  // 7.18.18: captureChunkingMode "automatisch" laesst Jev je Nachricht
  // entscheiden: zusammenhaengend -> ganz, unabhaengig -> nur Teile,
  // unsicher -> beides. Ohne Schluessel verhaelt es sich wie "beides".
  const jevChunkCfg = cfg?.captureChunkingJev || {};
  // 7.26.0: ab der Stufe "accurate" waehlt die Stufe den Modus "automatisch", wenn
  // der Schluessel nicht ausdruecklich gesetzt ist und das Decision-Modell
  // verfuegbar ist (globale Wahl nicht "off"/"parser", Route vorhanden).
  // Ohne Stufe bleibt es beim bisherigen Verhalten. Der Entscheider wird auch ohne
  // Stufe gebaut (billig, kein Netz bis zum Aufruf), damit ein Wechsel von Ungewaehlt
  // auf eine Stufe sofort greift; ob er genutzt wird, entscheidet chunkModeAuto je Turn.
  // 7.26.2: the decider asks the decision client; each turn hands it the live
  // configuration and the local runtime. Without a key (or with the decision model
  // off) the turn stores as before: whole and parts.
  // The decider is built whenever a level or the explicit mode could use it; whether the
  // decision model allows it is read per turn from the live configuration.
  const jevChunkDecider = (cfg?.captureChunkingMode === "automatisch" || experienceGate)
    ? createClientChunkDecider({ minConfidence: jevChunkCfg.minConfidence, logger: host.logger })
    : null;
  if (cfg?.captureChunkingMode === "automatisch") {
    const startup = createDecisionClient({ cfg, env: process.env }).peek("chunking");
    if (startup.reason === "no-credential" || startup.reason === "off") {
      host.logger.warn?.("memory-lancedb-namespaced: captureChunkingMode \"automatisch\" without a Jev API key; storing whole and parts");
    }
  }
  const { runLightDreamPostTurn, runEpisodePostTurn } = createPostTurnWorkers({
    embeddings,
    conversationInsightsLlmCfg,
    dreamNarrativeLlmCfg,
    dreamEchoLlmCfg,
    personaVoiceLlmCfg,
    skillMinerEnabled,
    mergingEnabled,
    experienceGate,
    callLlm,
    logger: host.logger,
    dreamNarrativeCfg,
    resolveTemperamentName,
    cfg,
    memoryWorkspaceAliases,
    baseDbPath,
    emotionalPool,
    episodeExtractionLlmCfg,
  });

  // Per-registration one-shot warning latches (were index.js:10357-10358).
  // They are rebound at turn time, so they stay inside the closure rather
  // than travelling through the context object by value.
  let warnedMissingCaptureSessionKey = false;
  let warnedIncognitoClassifierDegraded = false;
  const warnLightDreamLedgerUnwritable = createLightDreamLedgerWarnOnce(host.logger);

  const MAINTENANCE_DEFER_MAX = 50;
  const MAINTENANCE_DEFER_POLL_MS = ctx.maintenanceDeferPollMs ?? 2_000;
  const MAINTENANCE_DEFER_GIVE_UP_MS = 15 * 60 * 1000;
  let deferredCaptures = 0;
  const deferCaptureUntilMaintenanceEnds = (check, run, firstDeferredAt = Date.now()) => {
    if (deferredCaptures >= MAINTENANCE_DEFER_MAX) {
      trySafeWarn(host.logger, "auto-capture.deferred-queue-full", new Error("capture dropped during memory maintenance: deferred queue is full"));
      return;
    }
    deferredCaptures += 1;
    const startedAt = firstDeferredAt;
    const poll = () => {
      let decision;
      try { decision = check(); } catch (error) {
        deferredCaptures -= 1;
        trySafeWarn(host.logger, "auto-capture.deferred-check", error);
        return;
      }
      if (decision.allowed) {
        deferredCaptures -= 1;
        Promise.resolve().then(run).catch((error) => trySafeWarn(host.logger, "auto-capture.deferred-run", error));
        return;
      }
      if (decision.reason !== "migration_switching" || Date.now() - startedAt > MAINTENANCE_DEFER_GIVE_UP_MS) {
        deferredCaptures -= 1;
        trySafeWarn(host.logger, "auto-capture.deferred-dropped", new Error("capture dropped: memory maintenance did not end in time"));
        return;
      }
      const timer = setTimeout(poll, MAINTENANCE_DEFER_POLL_MS);
      timer.unref?.();
    };
    const timer = setTimeout(poll, MAINTENANCE_DEFER_POLL_MS);
    timer.unref?.();
  };

  return async function captureTurn(event, hookCtx, opts = {}) {
    const runStartedAt = Number.isFinite(event?.durationMs) && event.durationMs >= 0
      ? Date.now() - event.durationMs
      : 0;
    const deferPostTurnLlm = typeof opts.deferPostTurnLlm === "boolean"
      ? shouldDeferPostTurnLlm(cfg, host, opts.deferPostTurnLlm)
      : configuredDeferPostTurnLlm;
    const sessionKey = hookCtx?.sessionKey ?? event?.sessionKey;
    // A turn without a session key cannot be an incognito session: the host
    // identifies incognito *by* that key. Both the host types and every
    // other consumer in this file treat sessionKey as optional, so a
    // missing key must not silently drop the turn — that would disable the
    // plugin's core function. Classify only when a key is actually present.
    // An Engine caller (TurnRecord.incognito === false) has already
    // classified the turn on the host side: the host routing classifier is
    // skipped, so a host without routing still captures.
    if (opts.incognitoClassified === true) {
      // classified by the caller
    } else if (typeof sessionKey === "string" && sessionKey.trim()) {
      try {
        if (await classifyHostIncognitoSession(sessionKey)) {
          host.logger.info("memory-lancedb-namespaced: skipping durable capture for incognito session");
          return undefined;
        }
      } catch (error) {
        // Fail closed: a keyed session we cannot classify must not be stored.
        trySafeWarn(host.logger, "auto-capture.incognito-classifier", error);
        if (!warnedIncognitoClassifierDegraded) {
          warnedIncognitoClassifierDegraded = true;
          trySafeWarn(host.logger, "auto-capture.incognito-classifier-degraded", new Error(
            "incognito classifier unavailable; durable capture is disabled for keyed sessions until it recovers",
          ));
        }
        return opts.memoryCtx ? { ok: false, reason: "incognito-unclassifiable" } : undefined;
      }
    } else if (!warnedMissingCaptureSessionKey) {
      warnedMissingCaptureSessionKey = true;
      trySafeWarn(host.logger, "auto-capture.session-key-missing", new Error(
        "agent_end turn has no session key; capturing without incognito classification",
      ));
    }
    host.logger.info(`memory-lancedb-namespaced: agent_end hook fired`);

    const agentId = hookCtx?.agentId || "default";
    // 7.26.0 Erlebnis-Stufe je Agent, zur Laufzeit. Ohne Stufe: Wert der Aufrufstelle.
    const xp = (feature, current) => (experienceGate ? experienceGate.enabled(agentId, feature, current) : current);
    const mergingOn = xp("merging", mergingEnabled);
    // Hat die Stufe (nicht die Config) das Zusammenfuehren abgeschaltet, laeuft die
    // LLM-freie Episoden-Extraktion inline: der Job post-turn-refine laeuft dann nicht.
    // Gilt auch bei ausdruecklich abgeschaltetem merging.enabled: der Job laeuft unter
    // aware/accurate nicht und wuerde die Episoden nie abarbeiten.
    const postTurnJobOffByLevel = Boolean(experienceGate) && !experienceGate.job(agentId, "post-turn-refine");
    const neoOn = xp("neo", neoEnabled);
    const metaCognitionOn = xp("metaCognition", metaCognitionEnabled);
    const chunkModeAuto = chunkingModeAuto(experienceGate, cfg, agentId);
    const liveChunkCfg = withLiveDecisionConfig(cfg, opts.reminderRuntime);
    const chunkClient = jevChunkDecider && chunkModeAuto && (cfg?.captureChunkingMode === "automatisch" || decisionModelAllowsJev(liveChunkCfg))
      ? createDecisionClient({ cfg: liveChunkCfg, env: process.env, localHandle: opts.reminderRuntime?.localDecision ?? null })
      : null;
    const jevChunkOn = Boolean(chunkClient) && chunkClient.peek("chunking").available;
    const background = opts.agentContext ? opts.agentContext.background === true : isBackgroundTurn(event, hookCtx);
    if (opts.agentContext ? opts.agentContext.origin !== "user" : shouldSkipAutoCaptureForInternalTurn(event, hookCtx)) {
      host.logger.info(`memory-lancedb-namespaced: skipping durable capture for internal/background turn (agent=${agentId})`);
      return undefined;
    }
    // 7.20.10: Herkunft kennzeichnen (subagent/helper/inter_session), nicht
    // filtern. Ein Fehler ergibt keine Kennzeichnung (Warnung im Log).
    const captureSource = classifyCaptureSource(event, hookCtx, {
      isWorkspaceSubagent: (id) => isWorkspaceSubagent(host.runtime?.config?.current?.() || host.config?.() || {}, id),
      logger: host.logger,
    });
    let memoryCtx = null;
    if (opts.memoryCtx) {
      memoryCtx = opts.memoryCtx;
    } else {
      try {
        memoryCtx = resolveMemoryRequestContext({
          agentId,
          workspaceDir: hookCtx?.workspaceDir,
          workspaceKey: hookCtx?.workspaceKey,
          workspaceId: hookCtx?.workspaceId,
          userId: hookCtx?.userId ?? hookCtx?.senderId,
          channel: hookCtx?.channel ?? hookCtx?.messageProvider,
          accountId: hookCtx?.accountId ?? hookCtx?.channelContext?.accountId,
          chatId: hookCtx?.chatId,
          sessionKey: hookCtx?.sessionKey ?? event?.sessionKey,
          sessionId: hookCtx?.sessionId ?? event?.sessionId,
        }, { workspaceAliases: memoryWorkspaceAliases });
      } catch (err) {
        host.logger.debug(`memory-lancedb-namespaced: capture memory context unavailable: ${describeError(err)}`);
      }
    }
    // 7.27.0: a re-embedding freeze or switch is short and retryable; keep the turn and capture it afterwards
    // instead of losing it. In memory only and bounded; a restart drops what is still waiting.
    // The gate is read once: a second read could flip to allowed and run the turn directly and again from the queue.
    const captureGate = workspacePolicyGuard.automatic(memoryCtx);
    if (captureGate.reason === "migration_switching") {
      const deferredSince = opts.deferredSince ?? Date.now();
      deferCaptureUntilMaintenanceEnds(() => workspacePolicyGuard.automatic(memoryCtx), () => {
        const { signal: _staleSignal, ...rest } = opts;
        return captureTurn(event, hookCtx, { ...rest, deferredCapture: true, deferredSince });
      }, deferredSince);
      return undefined;
    }
    if (!captureGate.allowed) {
      if (opts.deferredCapture) trySafeWarn(host.logger, "auto-capture.deferred-dropped", new Error(`deferred capture dropped: ${captureGate.reason || "not allowed"}`));
      return undefined;
    }

    // Rückgabe des Capture-Promises ermöglicht Tests, auf Abschluss zu warten.
    const normalTimeoutMs = runtimeScheduler.config?.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
    const reminderCfg = withLiveDecisionConfig(cfg, opts.reminderRuntime);
    const localDecision = opts.reminderRuntime?.localDecision;
    const localBudgetMs = reminderCaptureJobTimeoutMs(reminderCfg, normalTimeoutMs, localDecision?.ready);
    const timeoutMs = localBudgetMs > normalTimeoutMs && !captureSource && reminderTurnSession({
      event, hookCtx, memoryCtx, agentContext: opts.agentContext,
      hasInbound: event.messages?.some((message) => message?.role === "user"),
    }) ? localBudgetMs : normalTimeoutMs;
    return runtimeScheduler.enqueueCapture(agentId, { background, timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) }, detachPostTurnWork(async (signal) => {
      const captureStartedAt = Date.now();
      const throwIfCaptureAborted = () => {
        if (!signal?.aborted) return;
        if (typeof signal.throwIfAborted === "function") signal.throwIfAborted();
        const abortError = new Error("auto-capture aborted");
        abortError.name = "AbortError";
        throw abortError;
      };
      // Der Embedding-Drain ist Wartungsarbeit und lief bisher VOR der
      // Erfassung im selben 60s-Budget. Bei vollem Rueckstau (250 Items)
      // verbrauchte er es komplett, die eigentliche Erfassung wurde danach
      // jedes Mal abgebrochen — beobachtet am 2026-08-20 fuer bernhardine:
      // "found 276 texts to capture" gefolgt vom Timeout ~30ms spaeter.
      // Jetzt laeuft er nach der Erfassung mit dem, was uebrig bleibt.
      const captureSessionKey = normalizeMemorySessionKey(hookCtx?.sessionKey || event?.sessionKey);
      const ctxChatType = String(event?.chatType || hookCtx?.chatType || "").toLowerCase();
      const sessionKind = chatContextFromSessionKey(captureSessionKey).kind;
      const kinds = [ctxChatType, sessionKind, memoryCtx?.chatKind];
      const isGroupSession = kinds.some(kind => ["group", "supergroup", "channel"].includes(kind));
      const isDirectSession = !isGroupSession && kinds.some(kind => ["direct", "private", "dm"].includes(kind));
      const contextOrigin = String(event?.origin || event?.source || hookCtx?.origin || hookCtx?.source || "").toLowerCase();
      const contextKind = String(event?.kind || event?.type || hookCtx?.kind || hookCtx?.type || "").toLowerCase();
      const cronCapture = contextOrigin === "cron" || contextKind === "cron";
      const messages = Array.isArray(event.messages) ? event.messages : [];
      // 7.27.0 media intake (option): one gated hook point. Without `mediaSpace.enabled` nothing is imported, read or written.
      // The step only counts (shadow) or enqueues jobs; it never throws into the capture.
      if (cfg?.mediaSpace?.enabled === true && !cronCapture) {
        try {
          const { runMediaIntake } = await import("./media-intake.js");
          await runMediaIntake({
            config: cfg.mediaSpace, agentId, baseDbPath, messages, sessionKey: captureSessionKey,
            workspaceDir: typeof hookCtx?.workspaceDir === "string" ? hookCtx.workspaceDir : "",
            extraWorkspaceDirs: typeof event?.workspaceDir === "string" ? [event.workspaceDir] : [],
            stateDir: typeof host.stateDir === "string" ? host.stateDir : "",
            provedUserPrincipal: opts.provedUserPrincipal || opts.memoryCtx?.userPrincipal || "",
            turnId: event.turnId || event.runId || "", logger: host.logger,
          });
        } catch (mediaError) {
          trySafeWarn(host.logger, "auto-capture.media-intake", mediaError);
        }
      }
      let hostAgent;
      try {
        hostAgent = findHostAgent(host.runtime?.config?.current?.() || host.config?.(), agentId);
      } catch (error) {
        safeDebug(host.logger, "auto-capture.group-speaker-agent", error);
      }
      const speakerAgent = {
        id: hookCtx?.agentId || event?.agentId,
        name: hookCtx?.agentName || hostAgent?.name || hostAgent?.identity?.name,
      };
      const addressing = event.success && !cronCapture ? groupAddressingByMessage(messages, {
        sessionKey: captureSessionKey,
        chatType: isDirectSession ? "direct" : ctxChatType,
        names: [hookCtx?.agentName, hostAgent?.name, hostAgent?.identity?.name],
        hostFacts: opts.groupAddressFacts,
        runStartedAt,
      }) : new Map();
      let runNeoEmbeddingDrain = null;
      // Journal and episodes must build their turn IDs from the same tags.
      let turnTags = null;
      // The history as it was first reported: a CLI transcript splits an answer.
      let history = messages;
      if (neoOn) {
        try {
          const neoWorkspaceKey = rememberNeoWorkspace(hookCtx, event);
          const neoStore = createNeoStore(neoRoot, neoWorkspaceKey, { hookAgentId: agentId });
          const neoHookMeta = {
            agentId,
            sessionId: event?.sessionId || event?.sessionKey || event?.runId ||
              hookCtx?.sessionId || hookCtx?.sessionKey || hookCtx?.runId || "",
            runner: event?.runner || event?.provider || "",
            background,
          };
          const turnIdentity = turnIdentityParams(event, hookCtx, neoWorkspaceKey);
          if (messages.length && turnIdentity.sessionKey) {
            try {
              ({ messages: history, turnTags } = await neoStore.trackTurnHistory(turnIdentity, messages, { background }));
            } catch (historyErr) {
              host.logger.warn(`plur1bus-neo: turn history not recorded (messages=${messages.length}): ${describeError(historyErr)}`);
              // The next run comes to the same result and records it.
              ({ messages: history, turnTags } = await neoStore.trackTurnHistory(turnIdentity, messages, { background, record: false }));
            }
          }
          // 7.21.4: Zaehler ohne synchrone Sperre im Main-Thread (wie
          // before_prompt_build seit 7.12.30); das Watermark weiter unten
          // bleibt synchron, der naechste Lauf liest es.
          if (typeof neoStore.recordHookAsync === "function") {
            neoStore.recordHookAsync("agent_end", neoHookMeta)
              .catch((hookErr) => host.logger.debug(`plur1bus-neo: agent_end hook record skipped: ${describeError(hookErr)}`));
          } else {
            neoStore.recordHook("agent_end", neoHookMeta);
          }
          const neoEvent = {
            workspaceKey: neoWorkspaceKey,
            workspaceId: snapshotNeoString(event?.workspaceId),
            workspaceDir: snapshotNeoString(event?.workspaceDir),
            workspace: snapshotNeoString(event?.workspace),
            agentSessionKey: snapshotNeoString(event?.agentSessionKey),
            sessionKey: snapshotNeoString(event?.sessionKey),
            sessionId: snapshotNeoString(event?.sessionId),
            runId: snapshotNeoString(event?.runId),
            runner: snapshotNeoString(event?.runner),
            provider: snapshotNeoString(event?.provider),
            messages: snapshotNeoMessages(history, addressing),
          };
          const neoCtx = {
            agentId,
            workspaceKey: neoWorkspaceKey,
            workspaceId: snapshotNeoString(hookCtx?.workspaceId),
            workspaceDir: snapshotNeoString(hookCtx?.workspaceDir),
            workspace: snapshotNeoString(hookCtx?.workspace),
            agentSessionKey: snapshotNeoString(hookCtx?.agentSessionKey),
            sessionKey: snapshotNeoString(hookCtx?.sessionKey),
            sessionId: snapshotNeoString(hookCtx?.sessionId),
            runId: snapshotNeoString(hookCtx?.runId),
            captureSource: captureSource || "",
            turnTainted: isExplicitTurnTaint(hookCtx?.turnTainted) || isExplicitTurnTaint(event?.turnTainted),
            turnTags,
          };
          const neoResult = await neoWorkerRuntime.runNeoAgentEnd(neoEvent, neoCtx, {
            rootDir: neoRoot,
            defaultWorkspaceKey: neoCfg.corpusDefaultWorkspaceKey,
            workspaceAliases: neoWorkspaceAliases,
            // Provider instances and credentials remain on the main thread.
            embeddingDrainEnabled: false,
            embeddingDrainImpact: neoEmbeddingDrainImpact,
            embeddingDrainMaxItems: neoEmbeddingDrainMaxItems,
            signal: deriveBudgetedSignal(signal, neoAgentEndBudgetMs),
          });
          if (neoResult?.capture) {
            const transcriptTurns = neoResult.capture.transcript?.turns;
            const neoTimings = neoResult.timings && typeof neoResult.timings === "object"
              ? ` timings=${JSON.stringify(neoResult.timings)}`
              : "";
            host.logger.info(`plur1bus-neo: worker captured new turns=${neoResult.capture.turns}, candidates=${neoResult.capture.candidates}, reactions=${neoResult.capture.reactions}, behaviorCards=${neoResult.capture.behaviorCards}${Number.isFinite(transcriptTurns) ? ` (transcript turns=${transcriptTurns})` : ""}${neoTimings}${background ? " (background)" : ""}`);
          }
          const logDrain = (drain) => {
            if (drain && (drain.processed || drain.skipped || drain.parseErrors)) {
              host.logger.info(`plur1bus-neo: embedding queue worker-drain processed=${drain.processed} pending=${drain.pending} skipped=${drain.skipped} parseErrors=${drain.parseErrors}${drain.stoppedEarly ? " (fruehzeitig gestoppt)" : ""}`);
            }
          };
          if (neoEmbeddingAutoDrainEnabled) {
            runNeoEmbeddingDrain = async () => {
              // Der Drain bekommt nur, was vom Capture-Budget uebrig ist,
              // abzueglich einer Marge fuer den laufenden Embed-Aufruf.
              // Ohne Frist lief er bis zum Worker-Abbruch (55 s) und der
              // Hook kehrte erst nach ~62 s zurueck — jenseits der 60 s
              // des Hosts; bei Bernhardine an jedem Turn (09.09.2026).
              const remainingMs = normalTimeoutMs
                - (Date.now() - captureStartedAt) - NEO_HOOK_DRAIN_MARGIN_MS;
              if (remainingMs < NEO_HOOK_DRAIN_MIN_MS) {
                host.logger.info(`plur1bus-neo: embedding queue drain skipped — ${Math.max(0, remainingMs)}ms left in the capture budget`);
                return;
              }
              logDrain(await neoStore.drainEmbeddingQueue({
                impact: neoEmbeddingDrainImpact,
                maxItems: neoEmbeddingDrainMaxItems,
                dimensions: vectorDim,
                embedder: (text) => embeddings.embed(text, { agentId }),
                signal,
                deadlineMs: remainingMs,
              }));
            };
          } else {
            logDrain(neoResult?.drain);
          }
        } catch (neoErr) {
          if (isBudgetExhaustion(neoErr, signal)) {
            host.logger.warn(`plur1bus-neo: worker capture exceeded its ${neoAgentEndBudgetMs}ms budget (kalter Store?) — die Erfassung laeuft weiter, Neo holt beim naechsten Turn auf`);
          } else {
            host.logger.warn(`plur1bus-neo: worker capture failed: ${describeError(neoErr)}`);
          }
        }
      }

      try {
      throwIfCaptureAborted();

      if (!event.success || !event.messages || event.messages.length === 0) {
        host.logger.info(`memory-lancedb-namespaced: skipping capture - success=${event.success}, messages=${event.messages?.length || 0}`);
        return;
      }

      // await ist hier zwingend: ohne es liefe das finally unten los,
      // waehrend die Erfassung noch laeuft — genau die Gleichzeitigkeit,
      // die dieser Umbau beseitigen soll.
      const graphTimeoutSettlements = [];
      let captureResult;
      try {
      captureResult = await pool.withDb(agentId, async (db) => {
      // Engine.capture (opts.report) must know whether the pipeline got as far
      // as storing: an abort or failure before that point is swallowed below,
      // and the replay guard must not record such a turn (Q3, E4 Task 5).
      let rowsSettled = false;
      let releaseSources;
      try {
        throwIfCaptureAborted();
        // E4.3: rows an earlier capture of this same turn wrote and never
        // settled (the process died between a row's commit and the replay
        // guard marking the turn done). They go before anything else — the
        // dedup check below would otherwise find them and skip the texts —
        // so this capture stores the turn exactly once. A delete that fails
        // fails the capture: the turn stays pending and its next replay
        // tries again, rather than storing a second copy now.
        for (const staleId of Array.isArray(opts.staleRowIds) ? opts.staleRowIds : []) {
          throwIfCaptureAborted();
          await withMemoryWriteLock([db.writeKey?.(staleId) || staleId], async () => {
            const row = await db.getById(staleId);
            const dir = hookCtx?.workspaceDir || memoryCtx?.workspaceDir;
            const op = { source: "capture_replay_rollback", agentId, memoryId: staleId, runId: event?.runId ?? null };
            const audit = event => {
              if (!appendDestructiveOpLog(dir, { ...op, event, timestamp: Date.now() })) throw new Error("Capture rollback audit unavailable");
            };
            if (!row) {
              // A prior rollback may have died between delete and audit.
              const file = resolveInside(dir, ".adaptive-learning", "destructive-ops.jsonl");
              if (existsSync(file)) {
                const last = readLoggedEvents(file, staleId, host.logger).findLast(e => Object.keys(op).every(k => op[k] === e[k]));
                if (last?.event === "memory.delete_pending") audit("memory.deleted");
              }
              return;
            }
            if (row.storedBy !== agentId || row.sessionKey !== captureSessionKey
                || row.sourceTurnId !== (event.turnId || event.runId || "") || (row.status && row.status !== "active")) {
              throw new Error("Capture rollback ownership changed");
            }
            audit("memory.delete_pending");
            try {
              await db.delete(staleId);
            } catch (error) {
              if ((await waitForTimeoutSettlement(error)).status !== "fulfilled" || await db.getById(staleId)) throw error;
            }
            audit("memory.deleted");
          });
          host.logger.info(`memory-lancedb-namespaced: removed row ${staleId} of an unsettled earlier capture of this turn for agent=${agentId}`);
        }
        // Extrahiere Text aus User- und Assistant-Nachrichten + Provenance
        const maxChars = cfg.captureMaxChars || 15000;
        const turnId = event.turnId || event.runId || (addressing.size ? hookCtx?.runId : "") || "";
        const items = [];      // {text, role, isUserUrl, sourceUrl}
        const mediaOutputIds = new Set();
        const transcriptSources = await opts.resolveTranscriptSources?.(event.messages, hookCtx);
        throwIfCaptureAborted();
        const reported = new Set(event.messages);
        const replaySession = hasCapturePeer(captureSessionKey, agentId) ? captureSessionKey : "";
        for (const msg of history) {
          // A rejoined answer has no message ID, only its text. Outside a session
          // of a single chat that is weak evidence; there its own run stored it.
          if (!reported.has(msg) && !replaySession) continue;
          const sourceMessageId = sourceMessageIdForCapture(msg, {agentId, sessionKey: captureSessionKey})
            || transcriptSources?.get(msg) || "";
          items.push(...captureMessageItems(msg, mediaOutputIds, sourceMessageId, captureSessionKey));
        }

        // Systemisch injizierten Kontext (Recall-Blöcke, Status-Reminder,
        // Cron) niemals re-capturen → bricht die Recall/Capture-Rückkopplung.
        const beforeFilter = items.length;
        let hostEnvelopes = 0;
        for (let i = items.length - 1; i >= 0; i--) {
          if (isInjectedContextText(items[i].text)) items.splice(i, 1);
          // 7.20.10: reine Host-Hüllen ohne Nutzlast ("Continue the OpenClaw
          // runtime event.", "Exec failed (…)"). Alles mit Inhalt bleibt.
          else if (isContentFreeHostEnvelope(items[i].text)) {
            items.splice(i, 1);
            hostEnvelopes++;
          }
        }
        if (items.length < beforeFilter) {
          host.logger.info(`memory-lancedb-namespaced: filtered ${beforeFilter - items.length} injected-context item(s) before capture${hostEnvelopes ? ` (${hostEnvelopes} content-free host envelope(s))` : ""}`);
        }

        // 7.20.10: Reihenfolge cron → Gruppensitzung → Herkunft aus
        // classifyCaptureSource (subagent/helper/inter_session) → Gruppe laut
        // Text → dm. Die Gruppe geht vor, weil sie den Kontext der Erinnerung
        // anzeigt; eine Subagent-Sitzung ist nie eine Gruppensitzung.
        const captureOrigin = cronCapture
          ? "cron"
          : isGroupSession
            ? "group"
            : captureSource
              ? captureSource
              : !isDirectSession && items.some((it) => textSuggestsGroupOrigin(it.text))
                ? "group"
                : "dm";
        // Eine Nachricht mit eigener Herkunft (provenance) behält sie, wenn
        // der Zug sonst als dm gälte.
        const itemOrigin = (it) => {
          if (addressing.has(it.msg)) return "group";
          return captureOrigin === "dm" && it.messageSource ? it.messageSource : captureOrigin;
        };
        // Without a message id only the proven source tells two equal texts
        // apart. "group" and "dm" also follow the wording of other items.
        const provenSource = origin => !origin || origin === "dm" || origin === "group" ? "" : origin;
        const captureReminders = async () => {
          if (!reminderAutoExtract || background || isGroupSession || captureSource) return;
          const inboundIndex = event.messages.findLastIndex((message) => message?.role === "user");
          const reminderSession = reminderTurnSession({
            event, hookCtx, memoryCtx, agentContext: opts.agentContext, hasInbound: inboundIndex >= 0,
          });
          if (!reminderSession) return;
          const scope = {
            agentId,
            workspaceKey: hookCtx?.workspaceDir || "default",
            sessionKey: captureSessionKey || reminderSession,
            origin: captureOrigin,
            ownerUserId: opts.provedUserPrincipal || opts.memoryCtx?.userPrincipal || "",
          };
          const save = async (reminder) => {
            // A short acceptance can be the first write to this agent's table.
            if (!db.table) await db.init();
            if (signal?.aborted) return null;
            return saveReminder(db, {
              ...reminder, ...scope, embeddings,
              waitForQuestionWrite: waitForTimeoutSettlement,
            });
          };
          await captureTurnReminders({
            cfg: reminderCfg, localDecision, messages: event.messages, inboundIndex, items, agentId, baseDbPath,
            sessionKey: scope.sessionKey, ownerUserId: scope.ownerUserId, signal, waitForTimeoutSettlement, logger: host.logger,
            save: async (reminder) => {
              const saved = await save(reminder);
              if (saved) opts.onReminderSaved?.(agentId, saved);
            },
            ask: opts.onReminderQuestion ? async (reminder) => opts.onReminderQuestion({
              row: { ...scope, ...reminder, storedBy: agentId }, db, signal, save: () => save(reminder),
            }) : undefined,
          });
        };
        // Short replies alone store no memory, but they can accept an earlier
        // reminder offer and are turns for the episode work below.
        host.logger.info(items.length === 0
          ? `memory-lancedb-namespaced: no texts to capture`
          : `memory-lancedb-namespaced: found ${items.length} texts to capture for agent=${agentId}${background ? " (background)" : ""}`);
        const groupSpeakerEnabled = captureOrigin === "group" && cfg.captureGroupSpeakerContext !== false;
        const sessionLocation = groupSpeakerEnabled ? extractGroupSessionLocation(event.messages, captureSessionKey) : null;
        const attributionByMessage = new Map();
        const attribute = (it) => {
          if (attributionByMessage.has(it.msg)) return attributionByMessage.get(it.msg);
          const fields = extractGroupSpeakerContext(it.msg, speakerAgent, { sessionKey: captureSessionKey, sessionLocation });
          const source = { ...fields, origin: captureOrigin, sourceMessageRole: it.role, sessionKey: captureSessionKey };
          const attribution = { fields, speakerKey: groupSpeakerKey(source), prefix: groupSpeakerPrefix(source) };
          attributionByMessage.set(it.msg, attribution);
          return attribution;
        };

        // Priorisierung: User-Nachrichten mit URLs zuerst (max 3), dann neueste (max 5)
        const userUrlItems = items.filter(it => it.isUserUrl);
        const selected = [...userUrlItems.slice(-3), ...items.slice(-5)];
        const seenTexts = new Set();
        const captureList = [];
        for (const it of selected) {
          const attribution = groupSpeakerEnabled ? attribute(it) : null;
          const key = JSON.stringify([it.role, it.sourceMessageId, attribution?.speakerKey ?? "", provenSource(itemOrigin(it)), it.text]);
          if (!seenTexts.has(key)) {
            seenTexts.add(key);
            captureList.push({ ...it, attribution });
          }
          if (captureList.length >= 8) break;
        }

        let stored = 0;
        let skipped = 0;
        const captureTimestamp = Date.now();

        // Phase 1: Prepare texts (summarize/truncate) — alle parallel
        const textPrep = await Promise.all(captureList.map(async (it) => {
          // Compared with stored text later, which is always valid Unicode.
          let text = toWellFormedText(it.text);
          try {
            if (text.length > maxChars) {
              if (mergingOn && isLlmRouteAvailable(captureSummaryLlmCfg)) {
                host.logger.info(`memory-lancedb-namespaced: summarizing oversized text (${text.length} chars) for agent=${agentId}`);
                text = await summarizeForCapture(
                  text,
                  maxChars,
                  captureSummaryLlmCfg,
                  host.logger,
                  agentId,
                  { agentId, signal },
                );
              } else {
                text = sliceUtf16Safe(text, 0, maxChars);
              }
            }
            return { it, text, ok: true };
          } catch (err) {
            host.logger.warn(`memory-lancedb-namespaced: text prep failed for capture item: ${describeError(err)}`);
            return { it, text, ok: false };
          }
        }));
        throwIfCaptureAborted();

        // Phase 1b: Batch-Embedding, falls der Provider es unterstützt.
        const batchSize = cfg.embeddingBatchSize || 8;
        // Aufteilung VOR der Einbettung: nur so bekommt jedes Teilstueck
        // einen eigenen Vektor. Enthaelt eine Nachricht mehrere
        // unabhaengige Aussagen, ist ein gemeinsamer Vektor deren
        // Schwerpunkt und liegt von jeder einzelnen weiter entfernt als
        // noetig — die Zeile wird dann nicht gefunden, obwohl die
        // Information darin steht. Abschaltbar ueber captureChunking.
        const preppedOk = textPrep.filter((p) => p.ok);
        // Drei Speicherweisen, im configSchema als zwei Schalter:
        //   captureChunking: false                     -> ganz
        //   true + captureChunkingMode "beides" (Vorgabe) -> Ganzes und Teile
        //   true + captureChunkingMode "geteilt"       -> nur die Teile
        // Gemessen an 100 schweren Faellen: 36 % / 64 % / 49 %.
        const contextualEmbeddingEnabled = embeddingCleanTextCfg?.contextual === true || cfg.captureContextualEmbedding === true;
        const chunkPlan = jevChunkOn
          ? await expandForCaptureDecided(preppedOk, {
            enabled: cfg.captureChunking !== false,
            makeGroupId: randomUUID,
            decide: (text) => jevChunkDecider(text, { client: chunkClient }),
            contextualChunks: contextualEmbeddingEnabled,
          })
          : expandForCapture(preppedOk, {
            enabled: cfg.captureChunking !== false,
            keepWhole: cfg.captureChunkingMode !== "geteilt",
            makeGroupId: randomUUID,
            contextualChunks: contextualEmbeddingEnabled,
          });
        throwIfCaptureAborted();
        const validPreps = chunkPlan.items;
        if (chunkPlan.split > 0 || chunkPlan.needsLlm > 0 || chunkPlan.decisions) {
          const decided = chunkPlan.decisions ? `, jev whole=${chunkPlan.decisions.whole} parts=${chunkPlan.decisions.parts} both=${chunkPlan.decisions.both}` : "";
          if (chunkPlan.split > 0 || chunkPlan.needsLlm > 0 || decided && Object.values(chunkPlan.decisions).some(Boolean)) {
            host.logger.info(`memory-lancedb-namespaced: chunking split ${chunkPlan.split} of ${preppedOk.length} item(s) into ${chunkPlan.parts} part(s), ${chunkPlan.needsLlm} would need a model${decided} for agent=${agentId}`);
          }
        }
        // Der Kopf kommt nach der Teilung vor jedes Stück. Die Einbettung
        // bereinigt nur den Nachrichtentext und speichert ihren Modus mit.
        const contextLeadByMsg = new Map();
        const embedInputs = new Map(validPreps.map((p) => {
          const prefix = p.it.attribution?.prefix || "";
          let contextualHeader = "";
          if (contextualEmbeddingEnabled) {
            const isShort = p.text.length <= 280;
            let contextLead = "";
            if (isShort && p.it?.msg) {
              if (!contextLeadByMsg.has(p.it.msg)) {
                contextLeadByMsg.set(p.it.msg, deriveTurnContextLead(history, p.it.msg));
              }
              contextLead = contextLeadByMsg.get(p.it.msg) || "";
            }
            const groupTitle = p.it.attribution?.fields?.groupTitle || sessionLocation?.groupTitle || "";
            if (p.parentContext || contextLead || (isShort && groupTitle)) {
              contextualHeader = buildContextualEmbeddingHeader({
                groupTitle: prefix ? "" : groupTitle,
                parentLead: p.parentContext || "",
                contextLead,
              });
            }
          }
          const baseEmbed = prepareEmbeddingText(prefix + p.text, embeddingCleanTextCfg, Boolean(prefix));
          const embedInput = contextualHeader
            ? applyContextualEmbeddingHeader(baseEmbed, contextualHeader, embeddingCleanTextCfg)
            : baseEmbed;
          // The header counts only when it really went into the vector: a raw
          // base keeps its label and carries none (stored header = vector input).
          return [p, { ...embedInput, contextualHeader: isContextualEmbeddingMode(embedInput.mode) ? contextualHeader.trim() : "" }];
        }));
        const textToVector = new Map();
        if (validPreps.length > 0 && typeof embeddings.embedBatch === "function") {
          const textsToEmbed = [...new Set(validPreps.map((p) => embedInputs.get(p).text))];
          try {
            for (let i = 0; i < textsToEmbed.length; i += batchSize) {
              throwIfCaptureAborted();
              const batch = textsToEmbed.slice(i, i + batchSize);
              const batchVectors = await embeddings.embedBatch(batch, 3, { agentId, signal });
              throwIfCaptureAborted();
              for (let j = 0; j < batch.length; j++) {
                textToVector.set(batch[j], batchVectors[j]);
              }
            }
            host.logger.info(`memory-lancedb-namespaced: embedded ${textsToEmbed.length} capture item(s) in batch for agent=${agentId}${background ? " (background)" : ""}`);
          } catch (batchErr) {
            if (signal?.aborted) throw batchErr;
            // Provider errors may contain capture text or unsafe coercion hooks.
            host.logger.warn("memory-lancedb-namespaced: batch embed failed, falling back to individual embeddings operation=capture stage=batch-embedding errorCode=batch-embedding-failed");
            textToVector.clear();
          }
        }
        throwIfCaptureAborted();

        // Phase 1c: Einzel-Embedding-Fallback für nicht gebatchte/fehlgeschlagene Items.
        const prepared = await Promise.all(validPreps.map(async (p) => {
          const embedInput = embedInputs.get(p);
          let vector = textToVector.get(embedInput.text);
          if (!vector) {
            try {
              if (signal) {
                vector = await embeddings.embed(embedInput.text, { agentId, signal });
              } else {
                vector = await embeddings.embed(embedInput.text, { agentId });
              }
            } catch (err) {
              if (signal?.aborted) throw err;
              host.logger.warn(`memory-lancedb-namespaced: embed failed for capture item: ${describeError(err)}`);
              return { it: p.it, text: p.text, chunkGroupId: p.chunkGroupId || "", vector: null, ok: false };
            }
          }
          return { it: p.it, text: p.text, chunkGroupId: p.chunkGroupId || "", contextualHeader: embedInput.contextualHeader || "", vector, embeddingTextMode: embedInput.mode, ok: true };
        }));
        throwIfCaptureAborted();

        releaseSources = await reserveCaptureSources(db, prepared, signal, captureSessionKey);
        throwIfCaptureAborted();
        // Phase 2: Dedup-Checks parallel (schnell mit ANN-Index)
        // 7.26.1: bounded parallelism (an unbounded burst of ANN reads made
        // them time out together), and a failed check never drops the item:
        // a missed duplicate is repairable by consolidation, a lost memory is not.
        const unchecked = new Set();
        // Circuit breaker: after the first timed-out check the store is
        // considered unresponsive, so the remaining items skip the check
        // instead of burning one timeout per round on the capture budget.
        let dedupTripped = false;
        const answeredRows = new Set();
        const sourceRows = new Map();
        const groupRows = new Map();
        // One lookup per role for this session. Per body and speaker keep a single
        // accessible live match, the last row that is not live, and any rows
        // needing an addressing update.
        const groupIndex = async role => {
          const candidates = prepared.filter(p => p.ok && !p.it.sourceMessageId && p.it.role === role);
          const bodies = [...new Set(candidates.map(p => p.text))];
          const index = new Map(candidates.map(p => [JSON.stringify([p.it.attribution.speakerKey, p.text]), []]));
          const add = rows => {
            for (const entry of rows) {
              if (entry.sourceMessageRole !== role || entry.sessionKey !== captureSessionKey) continue;
              const body = groupSpeakerBody(entry, { allowEmbeddingModeFallback: false });
              const matches = index.get(JSON.stringify([groupSpeakerKey(entry), body]));
              if (!matches || !checkAccess(memoryCtx, entry).allowed) continue;
              const kept = matches.findIndex(match => (match.live === false) === (entry.live === false));
              if (kept < 0 || (turnId && entry.sourceTurnId === turnId && entry.addressedToAgent === false)) matches.push(entry);
              else if (entry.live === false && Number(entry.createdAt) > Number(matches[kept].createdAt)) matches[kept] = entry;
            }
          };
          const rows = await db.findCaptureReplayRows(captureSessionKey, role, bodies, true, add);
          add(rows);
          return index;
        };
        const replayRows = role => {
          if (!groupRows.has(role)) {
            const bodies = prepared.filter(p => p.ok && !p.it.sourceMessageId && p.it.role === role).map(p => p.text);
            groupRows.set(role, db.findCaptureReplayRows(captureSessionKey, role, [...new Set(bodies)], groupSpeakerEnabled));
          }
          return groupRows.get(role);
        };
        const markAnswered = (it, rows) => {
          if (!turnId || addressing.get(it.msg) !== true || it.role !== "user") return;
          for (const entry of rows) {
            if ((!entry.sourceMessageId || entry.sourceMessageId === it.sourceMessageId) && entry.live !== false
              && entry.addressedToAgent === false && entry.sourceTurnId === turnId
              && entry.sessionKey === captureSessionKey && entry.sourceMessageRole === "user") answeredRows.add(entry.id);
          }
        };
        const sameChat = (entry, it) => entry.sourceMessageRole === it.role
          && provenSource(entry.origin) === provenSource(itemOrigin(it))
          && (!groupSpeakerEnabled || groupSpeakerKey(entry) === it.attribution?.speakerKey)
          && captureSessionKey && entry.sessionKey === captureSessionKey
          && checkAccess(memoryCtx, entry).allowed;
        const sameSource = (other, it) => other.role === it.role
          && provenSource(itemOrigin(other)) === provenSource(itemOrigin(it))
          && (!groupSpeakerEnabled || attribute(other).speakerKey === it.attribution?.speakerKey);
        // Other messages of the history that could have written the same row.
        const rivalsOf = (it, sameText) => items.filter(other => other.msg !== it.msg && sameSource(other, it)
          && sameText(toWellFormedText(other.text), other)).map(other => other.msg);
        const runOf = messageRuns(history, turnId);
        // A session without a peer in its key, such as `agent:<id>:main`, can hold several
        // chats. An equal text alone proves nothing there: every message with this text
        // needs a row of its own, and only the selected ones can be stored now.
        const provesEach = (rows, it, text) => {
          if (!rows.length) return false;
          const full = toWellFormedText(it.text);
          const said = new Map();
          for (const other of items) {
            const body = toWellFormedText(other.text);
            if ((body !== full && !body.includes(text)) || !sameSource(other, it)) continue;
            const { prompt, ...place } = runOf(other.msg, captureTimestamp);
            // An answer repeated within one run is one statement.
            const key = other.role === "assistant" && prompt || other.msg;
            const known = said.get(key) ?? { id: other.sourceMessageId, ...place, due: false };
            known.due ||= body === full && !other.sourceMessageId && selected.includes(other);
            said.set(key, known);
          }
          return !unprovenMessages([...said.values()], rows).some(({ due }) => due);
        };
        // With a peer, equal texts without message IDs are one message, and a live row
        // proves it. A removed, corrected or merged row only does if all of them are
        // older, so the user can still say the same thing again.
        const provesStored = (row, it) => row.live !== false
          || [it.msg, ...rivalsOf(it, (text, other) => !other.sourceMessageId && text === toWellFormedText(it.text))]
            .every(msg => isRowOf(row, msg, []));
        const dedupFailed = async (err, it) => {
          if (err?.code === "ETIMEOUT" || err?.name === "TimeoutError") dedupTripped = true;
          await waitForTimeoutSettlement(err);
          if (signal?.aborted) throw err;
          // A rejected cached lookup must not fail every later item of the same source.
          if (it.sourceMessageId) sourceRows.delete(it.sourceMessageId);
          else groupRows.delete(it.role);
          host.logger.warn(`memory-lancedb-namespaced: dedup-check failed, storing without duplicate check: ${describeError(err)}`);
        };
        let unknown = (await mapWithConcurrency(
          prepared.filter(p => p.ok), DEDUP_CHECK_CONCURRENCY, async (p) => {
            if (dedupTripped) {
              unchecked.add(p);
              return p;
            }
            const sourceId = p.it.sourceMessageId;
            try {
              let duplicates;
              if (sourceId) {
                if (!sourceRows.has(sourceId)) {
                  sourceRows.set(sourceId, db.findCaptureRowsBySourceMessageId(sourceId));
                }
                // A later turn can supply a new group title for the same
                // original. Compare the body without the generated header.
                duplicates = (await sourceRows.get(sourceId)).filter(row =>
                  row.sourceMessageRole === p.it.role && groupSpeakerBody(row, { allowEmbeddingModeFallback: false }) === p.text);
              } else if (groupSpeakerEnabled && replaySession && db.findCaptureReplayRows) {
                const role = p.it.role;
                if (!groupRows.has(role)) groupRows.set(role, groupIndex(role));
                const index = await groupRows.get(role);
                duplicates = index.get(JSON.stringify([p.it.attribution.speakerKey, p.text])).filter(row => provesStored(row, p.it));
              } else {
                if (!captureSessionKey) return p;
                const existing = db.findCaptureReplayRows
                  ? await replayRows(p.it.role)
                  : (await db.search(p.vector, 10, duplicateThreshold)).map(hit => hit.entry);
                duplicates = existing.filter(entry => sameChat(entry, p.it) && (!replaySession || provesStored(entry, p.it))
                  && groupSpeakerBody(entry, { allowEmbeddingModeFallback: false }) === p.text);
                if (!replaySession && !provesEach(duplicates, p.it, p.text)) return p;
              }
              if (duplicates.length > 0) {
                const text = (p.it.attribution?.prefix || "") + p.text;
                markAnswered(p.it, sourceId ? duplicates : duplicates.filter(entry => entry.text === text));
                return null;
              }
              return p;
            } catch (err) {
              await dedupFailed(err, p.it);
              unchecked.add(p);
              return p;
            }
          },
        )).filter(Boolean);
        // An earlier turn may have stored a message before its ID could be resolved.
        // One lookup per role covers all messages whose ID is not known yet.
        const storedWithoutId = new Set();
        for (const role of captureSessionKey && db.findCaptureReplayRows ? ["user", "assistant"] : []) {
          const candidates = unknown.filter(p => p.it.sourceMessageId && p.it.role === role && !unchecked.has(p));
          if (!candidates.length) continue;
          if (dedupTripped) {
            for (const p of candidates) unchecked.add(p);
            continue;
          }
          try {
            const rows = (await db.findCaptureReplayRows(captureSessionKey, role, [...new Set(candidates.map(p => p.text))], groupSpeakerEnabled))
              .filter(row => !row.sourceMessageId);
            for (const p of rows.length ? candidates : []) {
              const own = rows.filter(row => sameChat(row, p.it) && groupSpeakerBody(row, { allowEmbeddingModeFallback: false }) === p.text);
              const rivals = own.length ? rivalsOf(p.it, text => text.includes(p.text)) : [];
              const duplicates = own.filter(row => isRowOf(row, p.it.msg, rivals));
              if (!duplicates.length) continue;
              markAnswered(p.it, duplicates.filter(row => row.text === (p.it.attribution?.prefix || "") + p.text));
              storedWithoutId.add(p);
            }
          } catch (err) {
            await dedupFailed(err, candidates[0].it);
            for (const p of candidates) unchecked.add(p);
          }
        }
        unknown = unknown.filter(p => !storedWithoutId.has(p));
        // A long message is stored cut or summarized, and that text can change from
        // turn to turn. Its rows are recognised by its ID or by the hash of its full
        // text. A row with another text is an earlier version of the message; if
        // there is none, only pieces that failed to store are missing.
        const storedLong = new Set();
        const longItems = [...new Set(unknown.filter(p => p.it.text.length > maxChars).map(p => p.it))];
        await mapWithConcurrency(longItems, DEDUP_CHECK_CONCURRENCY, async it => {
          const sourceId = it.sourceMessageId;
          const byText = captureSessionKey && db.findCaptureRowsBySourceText;
          if (dedupTripped || !(sourceId || byText)) return;
          try {
            const quotes = originalQuotes(it.text);
            let rows = sourceId
              ? (await (sourceRows.get(sourceId) ?? db.findCaptureRowsBySourceMessageId(sourceId)))
                .filter(row => row.sourceMessageRole === it.role && quotes.includes(row.evidenceQuote))
              : [];
            if (!rows.length && byText) {
              const rivals = sourceId ? rivalsOf(it, text => text === toWellFormedText(it.text)) : [];
              rows = (await db.findCaptureRowsBySourceText(captureSessionKey, it.role, sourceTextHash(it.text)))
                .filter(row => sameChat(row, it)
                  && (sourceId ? !row.sourceMessageId && isRowOf(row, it.msg, rivals) : !replaySession || provesStored(row, it)));
              // One capture can store a long message in several pieces.
              const captures = [...new Map(rows.map(row => [Number(row.createdAt), row])).values()];
              if (!sourceId && !replaySession && !provesEach(captures, it, toWellFormedText(it.text))) rows = [];
            }
            const texts = new Set(prepared.filter(p => p.it === it).map(p => p.text));
            if (rows.every(row => texts.has(groupSpeakerBody(row, { allowEmbeddingModeFallback: false })))) return;
            markAnswered(it, rows);
            storedLong.add(it);
          } catch (err) {
            await dedupFailed(err, it);
            for (const p of unknown) if (p.it === it) unchecked.add(p);
          }
        });
        const toStore = unknown.filter(p => !storedLong.has(p.it));
        const dedupUnchecked = toStore.filter(p => unchecked.has(p)).length;
        throwIfCaptureAborted();

        skipped = prepared.filter(p => p.ok).length - toStore.length;
        if (dedupUnchecked > 0 && opts.report) opts.report.dedupUnchecked = dedupUnchecked;

        // Phase 3: Writes sequentiell (LanceDB-Versioning erfordert serielle Writes)
        const storedMemoryRows = [];
        const sourceMessages = new Map();
        let storeFailed = 0;
        for (const id of answeredRows) {
          try {
            throwIfCaptureAborted();
            await db.update(id, { addressedToAgent: true });
          } catch (error) {
            await waitForTimeoutSettlement(error);
            if (isAbortError(error) || signal?.aborted) throw error;
            storeFailed++;
            safeDebug(host.logger, "auto-capture.group-addressing-update", error);
          }
        }
        // E4.3: the row ids are fixed here and announced before the first row
        // is written, so a process killed anywhere from here on leaves the
        // turn pending with these ids and its replay removes them first.
        const plannedIds = toStore.map(() => randomUUID());
        if (typeof opts.onRowsPlanned === "function" && plannedIds.length > 0) {
          try {
            opts.onRowsPlanned(plannedIds);
          } catch (planErr) {
            host.logger.warn(`memory-lancedb-namespaced: replay guard plan failed for agent=${agentId}: ${describeError(planErr)}`);
          }
        }
        const captureMoodContext = emotionalPool.snapshot(agentId);
        const buildRowCandidate = async (p, storeIndex) => {
          throwIfCaptureAborted();
          const categoryResult = categorizeMemoryWithReason(p.text);
          const category = categoryResult.category;
          const importance = 0.5;
          const prefix = p.it.attribution?.prefix || "";
          const summary = prefix + generateSummary(p.text, summaryMaxWords);
          const evidenceQuote = sliceUtf16Safe(p.it.text, 0, 200);
          const { emotion: captureEmotion, emotionStatus: captureEmotionStatus } = await classifyEmotionForStore(p.text, { agentId, signal, importance });
          throwIfCaptureAborted();
          // Graph signals come from the row's own text only: the contextual
          // header carries earlier messages whose entities do not belong to it.
          const graphSignals = extractGraphSignals(p.text, { category, sourceUrl: p.it.sourceUrl, role: p.it.role });
          const memoryId = plannedIds[storeIndex];

          const row = applyDynamicsDefaults({
            id: memoryId,
            text: prefix + p.text,
            summary,
            origin: itemOrigin(p.it),
            vector: p.vector,
            importance,
            importanceStatus: IMPORTANCE_STATUS.PENDING,
            category,
            createdAt: captureTimestamp,
            mergedFrom: "[]",
            expiresAt: 0,
            storedBy: agentId,
            sourceTurnId: turnId || "",
            sourceMessageId: p.it.sourceMessageId,
            chunkGroupId: p.chunkGroupId || "",
            ...p.it.attribution?.fields,
            sourceMessageRole: p.it.role || "",
            sessionKey: captureSessionKey,
            addressedToAgent: addressing.get(p.it.msg) ?? null,
            embeddingTextMode: p.embeddingTextMode || "raw",
            ...(p.contextualHeader
              ? { embeddingContextHeader: p.contextualHeader, embeddingContextVersion: EMBEDDING_CONTEXT_VERSION }
              : {}),
            sensitivity: classifySensitivityByRules(p.text).sensitivity,
            sensitivitySource: "rules",
            epistemicStatus: decideEpistemicStatusForCapture({
              text: p.text,
              sourceMessageRole: p.it.role || "",
              origin: itemOrigin(p.it),
              cutoffFailed: !epistemicCutoffBoot.ok,
              turnTainted: isExplicitTurnTaint(hookCtx?.turnTainted) || isExplicitTurnTaint(event?.turnTainted),
            }),
            sourceTimestamp: captureTimestamp,
            sourceUrl: p.it.sourceUrl || "",
            evidenceQuote,
            sourceTextHash: p.it.text.length > maxChars ? sourceTextHash(p.it.text) : "",
            scope: "agent-private",
            emotionalValence: serializeEmotionalValence(captureEmotion),
            emotionalIntensity: captureEmotion.emotionalIntensity,
            emotionalDominant: captureEmotion.emotionalDominant,
            moodContextAtCapture: serializeEmotionalValence(captureMoodContext),
            emotionStatus: captureEmotionStatus,
            topics: graphSignals.topics,
            entities: graphSignals.entities,
            people: graphSignals.people,
            projects: graphSignals.projects,
          }, captureTimestamp, halfLifeOverrides, { intensityHalfLifeFactor: emotionIntensityHalfLifeFactor, flashbulbEncodingEnabled });
          return { row, p, category };
        };

        const countStored = c => {
          storedMemoryRows.push(c.row);
          sourceMessages.set(c.row.id, c.p.it.msg);
          stored++;
          if (opts.report) opts.report.stored = stored;
          host.logger.info(`memory-lancedb-namespaced: stored memory [${c.category}|${itemOrigin(c.p.it)}] for agent=${agentId}`);
        };
        const alreadyStored = async ({ row }) => {
          const existing = await db.getById(row.id);
          if (!existing) return false;
          if (["text", "sessionKey", "storedBy", "sourceTurnId", "sourceMessageRole", "sourceMessageId"]
            .some(key => (existing[key] || "") !== (row[key] || ""))) throw new Error("Capture row collision");
          return true;
        };
        const storeOne = async c => {
          try {
            await db.store(c.row);
          } catch (error) {
            const settled = await waitForTimeoutSettlement(error);
            if ((settled.status !== "fulfilled" || error.label !== "MemoryDB.store")
                && (!db.getById || !await alreadyStored(c))) throw error;
          }
          countStored(c);
        };
        if (useStoreBatch && typeof db.storeBatch === "function") {
          // Prepare emotions in parallel before writing the batch (preserves abort & error isolation).
          const builtCandidates = await Promise.all(toStore.map(async (p, storeIndex) => {
            try {
              return { ok: true, ...(await buildRowCandidate(p, storeIndex)) };
            } catch (err) {
              return { ok: false, err, p };
            }
          }));
          throwIfCaptureAborted();

          const abortCandidate = builtCandidates.find((c) => !c.ok && isAbortError(c.err));
          if (abortCandidate) throw abortCandidate.err;

          const readyRows = [];
          for (const cand of builtCandidates) {
            if (cand.ok) {
              readyRows.push(cand);
            } else {
              const settlement = await waitForTimeoutSettlement(cand.err);
              if (settlement.status === "rejected") {
                host.logger.warn(`memory-lancedb-namespaced: late capture store settlement failed: ${describeError(settlement.error)}`);
              }
              storeFailed++;
              host.logger.warn(`memory-lancedb-namespaced: failed to store capture: ${describeError(cand.err)}`);
            }
          }

          let remaining = readyRows;
          if (readyRows.length > 1) {
            throwIfCaptureAborted();
            try {
              await db.storeBatch(readyRows.map(c => c.row));
              remaining = [];
            } catch (err) {
              const settlement = await waitForTimeoutSettlement(err);
              if (settlement.status === "fulfilled" && err.label === "MemoryDB.storeBatch") {
                remaining = [];
              } else {
                if (isAbortError(err) || signal?.aborted) throw err;
                // A failed append can have committed a subset. Never replay a
                // present id, even when its content conflicts with the plan.
                remaining = [];
                for (const c of readyRows) {
                  if (!await alreadyStored(c)) remaining.push(c);
                }
              }
            }
            for (const c of readyRows) if (!remaining.includes(c)) countStored(c);
          }
          for (const c of remaining) {
            throwIfCaptureAborted();
            try {
              await storeOne(c);
            } catch (err) {
              await waitForTimeoutSettlement(err);
              if (isAbortError(err)) throw err;
              storeFailed++;
              host.logger.warn(`memory-lancedb-namespaced: failed to store capture: ${describeError(err)}`);
            }
          }
        } else {
          // Single-row fallback preserves per-row commit ordering for replay.
          for (const [storeIndex, p] of toStore.entries()) {
            try {
              await storeOne(await buildRowCandidate(p, storeIndex));
            } catch (err) {
              await waitForTimeoutSettlement(err);
              if (isAbortError(err)) throw err;
              storeFailed++;
              host.logger.warn(`memory-lancedb-namespaced: failed to store capture: ${describeError(err)}`);
            }
          }
        }
        releaseSources?.();
        releaseSources = undefined;
        throwIfCaptureAborted();

        host.logger.info(`memory-lancedb-namespaced: capture complete - stored=${stored}, skipped=${skipped}${dedupUnchecked > 0 ? `, dedupUnchecked=${dedupUnchecked}` : ""}${background ? " (background)" : ""}`);
        rowsSettled = true;
        // An item whose preparation, embedding, dedup check or write failed
        // was not stored: the turn is incomplete, so a replay may retry it.
        const failedItems = textPrep.filter((p) => !p.ok).length + prepared.filter((p) => !p.ok).length
          + storeFailed;
        if (opts.report) {
          Object.assign(opts.report, { stored, skipped });
          if (failedItems > 0) opts.report.incomplete = "capture-incomplete";
        }
        // E4.1: the rows are in; tell Engine.capture's replay guard now,
        // before the post-store steps below (speaker pipeline, meta-cognition,
        // graph, the neo drain in `finally`), so a process killed in that
        // window does not store the turn again on journal replay. Those
        // steps are best-effort: their failure leaves the turn recorded.
        // Only a clean store (something stored, nothing failed) qualifies;
        // the OpenClaw adapter passes no callback.
        if (typeof opts.onRowsSettled === "function" && stored > 0 && failedItems === 0) {
          try {
            opts.onRowsSettled();
          } catch (settleErr) {
            host.logger.warn(`memory-lancedb-namespaced: replay guard record failed for agent=${agentId}: ${describeError(settleErr)}`);
          }
        } else if (typeof opts.onRowsKept === "function") {
          // E4.3: not a clean store, but the rows that did land stay and go
          // through the post-store steps below (graph edges will reference
          // them), so the turn is no longer pending: a replay retries the
          // turn as before instead of removing these rows.
          try {
            opts.onRowsKept();
          } catch (keptErr) {
            host.logger.warn(`memory-lancedb-namespaced: replay guard update failed for agent=${agentId}: ${describeError(keptErr)}`);
          }
        }

        // Speaker naming pipeline: propose display names from merged diarization segments.
        await runSpeakerProposalPipeline(agentId, [...mediaOutputIds]);
        throwIfCaptureAborted();

        // Meta-Cognition: Session-Counter erhöhen, ggf. Reflection triggern
        if (metaCognitionOn && stored > 0) {
          metaReflectionState.sessionCount++;
          const shouldReflect = shouldTriggerReflection(
            metaReflectionState.sessionCount,
            metaCognitionSessionThreshold,
            metaReflectionState.lastAt,
            { intervalMs: metaCognitionIntervalMs },
          );
          if (shouldReflect) {
            try {
              const neoStore = createNeoStore(neoRoot, rememberNeoWorkspace(hookCtx, event));
              const reflectionWorkspaceDir = memoryCtx?.workspaceDir || snapshotNeoString(hookCtx?.workspaceDir) || snapshotNeoString(event?.workspaceDir);
              const reflectResult = await runReflectionJob({
                store: neoStore,
                readMemories: options => db.getRecentForGraph(options),
                agentId,
                retrievalStores: retrievalStoresFor?.(memoryCtx),
                capturedSessionId: memoryCtx?.sessionId || memoryCtx?.sessionKey,
                workspaceDir: reflectionWorkspaceDir,
                logger: host.logger,
                llmReport: metaCognitionLlmReport,
              });
              if (reflectResult.ok) {
                metaReflectionState.sessionCount = 0;
                metaReflectionState.lastAt = Date.now();
                const metaStatePath = join(baseDbPath, "_meta-cognition-state.json");
                writeFileSync(metaStatePath, JSON.stringify({ sessionCountSinceReflection: metaReflectionState.sessionCount, lastReflectionAt: metaReflectionState.lastAt }, null, 2));
                host.logger.info(`memory-lancedb-namespaced: meta-reflection triggered after ${metaCognitionSessionThreshold} sessions`);
              }
            } catch (err) {
              host.logger.warn(`memory-lancedb-namespaced: meta-reflection failed: ${describeError(err)}`);
            }
          }
        }

        await captureReminders();

        throwIfCaptureAborted();

        // High-Watermark: Nur neue Messages seit letztem Durchlauf verarbeiten
        const currentCount = !background && neoOn ? event.messages?.length || 0 : 0;
        const identity = currentCount ? turnIdentityParams(event, hookCtx, rememberNeoWorkspace(hookCtx, event)) : null;
        const neoStore = currentCount ? postTurnStore(getNeoStore(hookCtx, event), identity.sessionKey, host.logger) : null;
        // The host may keep appending to its list while the work waits.
        const turnMessages = currentCount ? history.slice() : [];
        const runPostTurn = async () => {
          let settled = null;
          const hooks = neoStore.readHooks();
          // The number of the last processed turn, never a count of messages: a
          // history keeps its length in a CLI window and gets shorter or longer
          // after a compaction or a reset.
          const lastTurn = hooks?.agent_end?.lastProcessedTurn ?? 0;
          const newTags = turnTags?.map(tag => (tag?.[2] > lastTurn ? tag : null));
          const nextTurn = (newTags || []).reduce((max, tag) => Math.max(max, tag?.[2] || 0), lastTurn);

          if (newTags && nextTurn === lastTurn) {
            host.logger.info(`memory-lancedb-namespaced: no new messages since last processing (messages=${currentCount})`);
          } else {
            // Nur die neuen Messages normalisieren
            const sourceTurns = new Map();
            // 7.12.44: gleiche Turn-Identitaet wie das Journal des Workers
            // (normierter Workspace-Schluessel + stabiler Sitzungsschluessel),
            // sonst zeigen Episoden auf Turn-IDs, die es nirgends gibt.
            let normalizedTurns = turnEventsFromMessages(turnMessages, {
              ...identity,
              turnTags: newTags,
              onTurn: (msg, turn) => {
                sourceTurns.set(msg, turn.id);
                // The episode names who wrote, not the owner for everybody.
                const speakerName = isGroupSession && turn.role === "user" && cfg.captureGroupSpeakerContext !== false
                  && extractGroupSpeakerContext(msg, speakerAgent, { sessionKey: captureSessionKey })?.speakerName;
                if (speakerName) turn.speakerName = speakerName;
              },
              createdAt: new Date().toISOString(),
              turnTainted: isExplicitTurnTaint(hookCtx?.turnTainted) || isExplicitTurnTaint(event?.turnTainted),
            });

            if (hooks?.knownEpisodedTurnIds?.size) {
              // A repeated range keeps the turns of the failed attempt: their
              // episodes may exist while the light dream still has to run.
              const retried = new Set(hooks.agent_end?.retryTurnIds || []);
              normalizedTurns = normalizedTurns.filter(turn => !hooks.knownEpisodedTurnIds.has(turn.id) || retried.has(turn.id));
            }

            // Idempotenz: Session-Digest für Dreams/Episoden (nur neue Turns)
            const episodeSources = [];
            for (const row of storedMemoryRows) {
              const turnId = sourceTurns.get(sourceMessages.get(row.id));
              const ownership = canonicalGraphOwnership(row, memoryCtx?.workspaceAliases);
              if (turnId && ownership) episodeSources.push({ id: row.id, ownership, turnId });
            }
            const sessionDigest = JSON.stringify([identity.sessionKey, ...normalizedTurns.map(turn => turn.id)]);
            const { createHash } = await import("node:crypto");
            const digestHash = createHash("sha256").update(sessionDigest).digest("hex").slice(0, 16);

            // Die beiden folgenden Pfade (Light-Dream, Episoden) laufen
            // fire-and-forget. Das High-Watermark darf erst hochgezaehlt
            // werden, wenn sie durch sind — sonst liegen die Turns eines
            // fehlgeschlagenen Laufs darunter und werden NIE wieder
            // betrachtet (dauerhafter Episodenverlust, im Feld beobachtet).
            // Jeder Eintrag ist ein Promise<boolean>: true = erledigt.
            const postProcessing = [];
            // 7.18.14: Light-Traum und Episoden nur einreihen, wenn der Host
            // post-turn-refine wirklich plant. Hosts, die die Caller-Identität
            // nach dem Turn widerrufen, setzen deferPostTurnLlm und
            // capabilities.postTurnRefineScheduled. Sonst bleibt der Inline-Pfad,
            // inklusive jobs.run("light-dream").
            const deferredWork = { lightDream: false, episodes: false };

            const startLightDream = (params) => {
              // Fire-and-forget: der Traum darf den Handle des aeusseren
              // pool.withDb nach dessen Ende nicht weiter benutzen.
              const read = (fn) => pool.withDb(agentId, async (leased) => { await leased.init(); return fn(leased); });
              const write = (fn) => (typeof pool.withWriteDb === "function" ? pool.withWriteDb(agentId, async (leased) => { await leased.init(); return fn(leased); }) : read(fn));
              return runLightDreamPostTurn({
                agentId,
                neoStore,
                db: {
                  search: (...args) => read((leased) => leased.search(...args)),
                  getById: (...args) => read((leased) => leased.getById(...args)),
                  update: (...args) => write((leased) => leased.update(...args)),
                  store: (...args) => write((leased) => leased.store(...args)),
                  withWriteDb: write,
                },
                normalizedTurns,
                digestHash,
                signal,
                ...params,
              });
            };

            // v5.3.0 — Light Dreaming: Nach-Session-Reflexion (fire-and-forget)
            // A run of a plain chat has two new turns; the worker collects them
            // until a dream has enough to reflect on.
            if (normalizedTurns.length && !background && mergingOn && isLlmRouteAvailable(conversationInsightsLlmCfg) && neoOn) {
              if (deferPostTurnLlm) {
                deferredWork.lightDream = true;
              } else {
                postProcessing.push(startLightDream({
                  ctx: { ...hookCtx, provedUserPrincipal: opts.provedUserPrincipal },
                  memoryCtx: opts.memoryCtx,
                  run: jobs ? (work) => jobs.run("light-dream", agentId, { trigger: "capture", signal, input: { work } })
                    .then((dreamRun) => {
                      const { advance, warnKind } = classifyLightDreamOutcome(dreamRun);
                      if (warnKind === "ledger_unwritable") {
                        warnLightDreamLedgerUnwritable(agentId);
                      } else if (warnKind === "failed") {
                        host.logger.warn?.(`memory-lancedb-namespaced: light dream failed: ${describeError(dreamRun.error)}`);
                      }
                      return advance;
                    }) : null,
                }));
              }
            }

            // v5.3.0 — Episoden-Extraktion: Turns zu Geschichten gruppieren (fire-and-forget)
            if (normalizedTurns.length && !background && neoOn) {
              const processedEpisodes = hooks?.agent_end?.processedEpisodes || [];
              if (processedEpisodes.includes(digestHash)) {
                host.logger.info(`memory-lancedb-namespaced: episodes already processed for this session (digest=${digestHash})`);
              } else if (deferPostTurnLlm && !postTurnJobOffByLevel) {
                deferredWork.episodes = true;
              } else {
                postProcessing.push(runEpisodePostTurn({
                  agentId,
                  ctx: hookCtx,
                  sessionKey: identity.sessionKey,
                  episodeSources,
                  neoStore,
                  normalizedTurns,
                  digestHash,
                  signal,
                }));
              }
            }

            if ((deferredWork.lightDream || deferredWork.episodes)
                && wantsPostTurnWork(host.runtime?.config?.current?.() || host.config?.() || {}, agentId, event, hookCtx)) {
              try {
                const queued = enqueuePostTurnWork(baseDbPath, agentId, {
                  neoWorkspaceKey: rememberNeoWorkspace(hookCtx, event),
                  ctx: postTurnContext({ ...hookCtx, provedUserPrincipal: opts.provedUserPrincipal }),
                  sessionKey: identity.sessionKey,
                  episodeSources,
                  digestHash,
                  turns: normalizedTurns,
                  lightDream: deferredWork.lightDream,
                  episodes: deferredWork.episodes,
                }, { logger: host.logger });
                host.logger.info(`memory-lancedb-namespaced: post-turn work queued for agent=${agentId} (light=${deferredWork.lightDream}, episodes=${deferredWork.episodes}, turns=${normalizedTurns.length}${queued.dropped ? `, dropped=${queued.dropped}` : ""})`);
                postProcessing.push(Promise.resolve(true));
              } catch (queueErr) {
                host.logger.warn?.(`memory-lancedb-namespaced: post-turn queue unavailable, running inline: ${describeError(queueErr)}`);
                if (deferredWork.lightDream) {
                  postProcessing.push(startLightDream({ ctx: { ...hookCtx, provedUserPrincipal: opts.provedUserPrincipal } }));
                }
                if (deferredWork.episodes) {
                  postProcessing.push(runEpisodePostTurn({
                    agentId,
                    ctx: hookCtx,
                    sessionKey: identity.sessionKey,
                    episodeSources,
                    neoStore,
                    normalizedTurns,
                    digestHash,
                    signal,
                  }));
                }
              }
            }

            // High-Watermark aktualisieren — aber erst, wenn die
            // fire-and-forget-Nachverarbeitung durch ist. Wird es wie
            // frueher synchron hochgezaehlt, sind die Turns eines
            // fehlgeschlagenen Laufs dauerhaft verloren.
            // The next run of this session waits for it (chainPostTurn).
            const advanceWatermark = () => commitPostTurn(neoStore, {
              ...(newTags ? { lastProcessedTurn: nextTurn } : {}),
              postProcessingFailures: 0,
              retryTurnIds: [],
            });
            if (postProcessing.length === 0) {
              await advanceWatermark();
            } else {
              const failures = Number(hooks?.agent_end?.postProcessingFailures) || 0;
              settled = Promise.all(postProcessing).then(async (results) => {
                const decision = resolveWatermarkAdvance({
                  results,
                  failures,
                  maxRetries: MAX_POSTPROCESSING_RETRIES,
                });
                if (decision.gaveUp) {
                  host.logger.warn?.(`memory-lancedb-namespaced: Nachverarbeitung ${MAX_POSTPROCESSING_RETRIES}x gescheitert — Watermark wird nachgezogen, ${normalizedTurns.length} Turn(s) bleiben unverarbeitet (agent=${agentId})`);
                }
                if (decision.advance) {
                  await advanceWatermark();
                  return;
                }
                host.logger.warn?.(`memory-lancedb-namespaced: Nachverarbeitung unvollstaendig — Watermark bleibt stehen, ${normalizedTurns.length} Turn(s) werden erneut versucht (${decision.nextFailures}/${MAX_POSTPROCESSING_RETRIES}, agent=${agentId})`);
                await commitPostTurn(neoStore, {
                  postProcessingFailures: decision.nextFailures,
                  retryTurnIds: normalizedTurns.slice(-EPISODED_TURN_ID_MEMORY).map(turn => turn.id),
                });
              }).catch((aggErr) => {
                host.logger.warn?.(`memory-lancedb-namespaced: Watermark-Nachlauf fehlgeschlagen: ${describeError(aggErr)}`);
              });
            }
          }
          return { settled };
        };
        if (currentCount) {
          const postTurn = chainPostTurn(JSON.stringify([neoStore.paths.hooks, identity.sessionKey]), runPostTurn);
          // The capture does not wait for the LLM work of an earlier one.
          if (postTurn.waiting) {
            postTurn.started.catch((postTurnErr) => {
              host.logger.warn(`memory-lancedb-namespaced: post-turn work failed for agent=${agentId}: ${describeError(postTurnErr)}`);
            });
          } else {
            await postTurn.started;
          }
        }

        // v5.4.0 — Memory-Graph: Assoziative Verknüpfung
        if (!background && neoOn && storedMemoryRows.length > 0) {
          try {
            throwIfCaptureAborted();
            const neoStore = getNeoStore(hookCtx, event);
            const graphMetrics = createGraphMetrics();

            // Baue newMemories aus stored captures
            const newMemories = storedMemoryRows.map(row => ({
              id: row.id,
              createdAt: new Date(captureTimestamp).toISOString(),
              sessionId: event?.sessionId || event?.sessionKey || event?.runId || "",
              sessionKey: row.sessionKey || captureSessionKey || "",
              vector: row.vector,
              topics: row.topics || [],
              entities: row.entities || [],
              emotionalDominant: row.emotionalDominant,
              emotionalIntensity: row.emotionalIntensity,
              status: row.status || "active",
              epistemicStatus: row.epistemicStatus || "",
              expiresAt: row.expiresAt ?? 0,
              scope: row.scope,
              agentId: row.agentId,
              storedBy: row.storedBy,
              workspaceId: row.workspaceId || "",
              workspaceKey: row.workspaceKey || "",
              ownerUserId: row.ownerUserId || "",
            }));

            // Lade existierende Edges für Deduplizierung. 7.21.4: Index über
            // dieselben letzten 10 000 Zeilen, liest nur Angehängtes nach
            // (vorher 0,3-0,5 s synchron je Capture); mit Legacy-Graph wie bisher.
            const edgeIndex = graphEdgeExistenceIndex(neoStore, 10_000);
            let edgeExists;
            if (edgeIndex) {
              edgeExists = (edge) => edgeIndex.has(edge.source, edge.target, edge.type);
            } else {
              const { adjacency: existingAdj } = readBoundGraph(neoStore.readGraphEdges(10_000, memoryCtx));
              edgeExists = (edge) => Boolean(existingAdj.get(edge.source)?.find(e => e.target === edge.target && e.type === edge.type));
            }

            // Lade recent existing memories für vollständigen Edge-Aufbau
            let recentExisting = [];
            try {
              recentExisting = await db.getRecentForGraph({
                limit: 100,
                sessionId: event?.sessionId || event?.sessionKey || event?.runId || "",
                includeGlobalRecent: true,
                // text: daraus leitet buildEdgesForSession die Themen ab,
                // die in der Tabelle nicht gespeichert sind.
                fields: [
                  "id", "createdAt", "text", "sessionId", "sessionKey", "topics", "entities", "emotionalDominant", "emotionalIntensity",
                  "status", "epistemicStatus", "expiresAt", "scope", "agentId", "storedBy", "workspaceId", "workspaceKey", "ownerUserId",
                ],
              });
            } catch (err) {
              await waitForTimeoutSettlement(err);
              host.logger.debug(`memory-graph: recent ownership projection failed: ${describeError(err)}`);
            }

            // Baue neue Edges. getRecentForGraph liefert die eben
            // gespeicherten Zeilen dieses Laufs mit; ohne diesen Filter
            // stuenden sie doppelt im Bestand (7.20.6-Review).
            const neueIds = new Set(newMemories.map((m) => String(m.id)));
            const allEdges = memoryCtx ? await buildEdgesForSession(
              newMemories.filter(m => m.vector),
              [...recentExisting.filter((r) => !neueIds.has(String(r.id))), ...newMemories],
              db.table,
              host.logger,
              {
                requestContext: memoryCtx,
                schemaFieldNames: db.schemaFieldNames,
                onTimeoutSettlement: (settlement) => {
                  graphTimeoutSettlements.push(Promise.resolve(settlement).catch(() => {}));
                },
              },
            ) : [];

            // Episode anchors are committed with their source turns in post-turn-work.
            // Dedupliziere gegen existierende Edges
            const newUniqueEdges = allEdges.filter(edge => !edgeExists(edge));

            if (newUniqueEdges.length > 0) {
              await writeNeoPatiently(neoStore, "appendGraphEdges", newUniqueEdges);
              for (const edge of newUniqueEdges) {
                graphMetrics.record(edge.type);
              }
              host.logger.info(`memory-graph: ${newUniqueEdges.length} edges added for agent=${agentId}`);
            }

            // Vault-Ausgabe: Memory Constellation Report
            if (hookCtx?.workspaceDir && Math.random() < 0.1) {
              try {
                const allEdges = neoStore.readGraphEdges(5_000, memoryCtx);
                const reportPath = writeGraphConstellationReport(allEdges, hookCtx.workspaceDir);
                if (reportPath) {
                  host.logger.info(`memory-graph: constellation report written report=${shortHash(reportPath)}`);
                }
              } catch (vaultErr) {
                host.logger.warn?.(`memory-graph: vault report failed: ${describeError(vaultErr)}`);
              }
            }
          } catch (graphErr) {
            await waitForTimeoutSettlement(graphErr);
            host.logger.warn?.(`memory-lancedb-namespaced: graph build failed: ${describeError(graphErr)}`);
          }
        }
      } catch (err) {
        await waitForTimeoutSettlement(err);
        if (opts.report && !rowsSettled) opts.report.incomplete = isAbortError(err) || signal?.aborted ? "aborted" : "capture-failed";
        if (isAbortError(err)) {
          // Ohne Zaehler: `stored`/`skipped` leben im try-Block und sind
          // hier nicht sichtbar. Was gespeichert wurde, steht ohnehin je
          // Eintrag im Log ("stored memory ...").
          host.logger.info(`memory-lancedb-namespaced: capture budget exhausted for agent=${agentId} — das bereits Gespeicherte steht, der Rest folgt beim naechsten Turn`);
        } else {
          host.logger.warn(`memory-lancedb-namespaced: capture failed for agent=${agentId}: ${describeError(err)}`);
        }
      } finally {
        releaseSources?.();
      }
      if (graphTimeoutSettlements.length > 0) {
        // Propagate a synthetic TimeoutError to AgentDbPool.withDb so the B7
        // lease stays held until all timed-out vectorSearch calls settle,
        // without blocking capture completion.
        const deferred = new TimeoutError("memory-graph.vectorSearch.deferred", 0);
        deferred.settlement = Promise.allSettled(graphTimeoutSettlements);
        deferred._graphDeferredLease = true;
        throw deferred;
      }
      });
      } catch (leaseErr) {
        if (!leaseErr?._graphDeferredLease) throw leaseErr;
      }
      return captureResult;
      } finally {
        // Rest des Budgets fuer die Wartung. Ist es schon aufgebraucht,
        // bleibt der Rueckstau stehen und der naechste Lauf macht weiter —
        // besser als die Erfassung ein weiteres Mal auszuhungern.
        if (runNeoEmbeddingDrain && !signal?.aborted) {
          try {
            await runNeoEmbeddingDrain();
          } catch (drainErr) {
            host.logger.warn(`plur1bus-neo: embedding queue drain failed: ${describeError(drainErr)}`);
          }
        }
      }
    })); // runtimeScheduler.enqueueCapture (detachPostTurnWork)
  };
}
