/**
 * lib/jobs/reflection-job.js — Hintergrund-Job für Meta-Reflexion.
 *
 * Läuft wöchentlich oder nach Session-Threshold, aggregiert Feedback,
 * findet Coverage-Gaps und aktualisiert Behavior-Cards.
 * Idempotent via run-state.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  reflectOnSession,
  readAgentTurns,
  updateBehaviorCards,
  computeRecallMetrics,
  findCoverageGaps,
} from "../meta-cognition.js";
import { retrievalSessionHash } from "../memory-dynamics.js";
import { readFeedbackLog } from "../feedback-log.js";
import { describeSessionKey } from "../log-redact.js";
import { writeNeoPatiently } from "../neo-arch.js";
import { canonicalGraphOwnership, withGraphSignals } from "../memory-graph.js";

const META_METRICS_FILE = "meta-cognition-metrics.json";

// LanceDB does not persist topics. Derive them as the graph does, only
// after verifying that the agent alone can read each active private row.
async function measureCoverage(store, readMemories, agentId, logger) {
  try {
    const allMemories = readMemories
      ? await readMemories({ limit: 1000, fields: [
        "id", "text", "topics", "memoryStrength", "scope", "agentId", "storedBy", "workspaceId", "workspaceKey", "ownerUserId",
      ] })
      : await store.readMemories?.(1000, { requesterAgentId: agentId });
    if (!Array.isArray(allMemories)) return null;
    const memories = allMemories.filter(row => {
      const owner = canonicalGraphOwnership(row);
      return row?.id && owner?.scope === "agent-private" && owner.agentId === agentId;
    }).map(withGraphSignals).filter(row => Array.isArray(row.topics) && row.topics.length);
    return memories.length ? findCoverageGaps(memories, { minMemories: 3, minStrength: 0.5 }) : null;
  } catch {
    logger?.warn?.("reflection-job: coverage unavailable");
    return null;
  }
}

function getAdaptiveDir(workspaceDir) {
  const dir = join(workspaceDir, ".adaptive-learning");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Führt den Meta-Reflexions-Job aus.
 *
 * @param {object} opts
 * @param {object} [opts.store] — Neo-Arch Store
 * @param {Function} [opts.readMemories] Agent-bound recent active memory reader.
 * @param {string} opts.agentId
 * @param {string} [opts.workspaceKey] Strict Neo workspace key for shared turn reads.
 * @param {string} [opts.capturedSessionId] Current capture's own session, if known.
 * @param {string} [opts.workspaceDir]
 * @param {object} [opts.logger]
 * @param {boolean} [opts.llmReport=false] — Optionaler LLM-Report (nicht in v1)
 * @returns {Promise<{ok:boolean, metrics?:object, gaps?:object[]|null, reason?:string}>}
 */
export async function runReflectionJob({ store, retrievalStores = [], readMemories, agentId, workspaceKey, capturedSessionId, workspaceDir, logger = console, llmReport = false }) {
  if (!store) {
    logger?.warn?.("reflection-job: no store provided");
    return { ok: false, reason: "no_store" };
  }

  if (!agentId) return { ok: false, reason: "missing_agent" };
  const lastTurn = capturedSessionId ? null : readAgentTurns(store, agentId, workspaceKey, 200).at(-1);
  const sessionId = capturedSessionId || lastTurn?.sessionId || lastTurn?.id;
  if (!sessionId) return { ok: false, reason: "no_turns" };
  const runKey = `reflection:${JSON.stringify([agentId, sessionId])}`;

  const completed = store.hasCompletedRun?.(runKey);

  // Partition journals contain IDs only. Never fetch extra card text for reflection.
  const hash = retrievalSessionHash(agentId, sessionId);
  const retrievedMemories = [];
  let selectedCount = 0, measured = false;
  const seen = new Set();
  for (const source of completed ? [] : [store, ...retrievalStores]) {
    const key = source.paths?.retrievalLedger || source;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const entry of source.readRetrievalLedger?.(500) ?? []) {
      if (entry?.agentId !== agentId) continue;
      if (entry.sessionHash ? entry.sessionHash !== hash : entry.sessionId !== sessionId) continue;
      if (Array.isArray(entry.selectedIds)) {
        selectedCount += entry.selectedIds.length;
        measured = true;
      } else if (entry.memory && (!entry.memory.agentId || entry.memory.agentId === agentId)) {
        retrievedMemories.push(entry.memory);
        measured = true;
      }
    }
  }
  const reflection = measured ? reflectOnSession({ id: sessionId, selectedCount }, retrievedMemories) : null;
  if (reflection && store.appendBehaviorCards) {
    await updateBehaviorCards({ ...reflection, agentId, workspaceKey }, store);
  }

  // Feedback-Log lesen und Metriken berechnen
  let metrics = null;
  if (workspaceDir) {
    metrics = computeRecallMetrics(readFeedbackLog(workspaceDir, 0, agentId));
  }

  const gaps = await measureCoverage(store, readMemories, agentId, logger);

  // Persistiere Metriken und Gaps
  if (workspaceDir) {
    const adaptiveDir = getAdaptiveDir(workspaceDir);
    const metricsPath = join(adaptiveDir, META_METRICS_FILE);
    writeFileSync(
      metricsPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          agentId,
          sessionId,
          metrics,
          gapCount: gaps?.length ?? null,
          gaps: gaps?.slice(0, 20) ?? null,
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  // The metrics schedule can advance without classifying or sealing this session.
  if (!reflection) return { ok: true, reason: completed ? "already_reflected" : "no_retrieval_measurement", sessionId, metrics, gaps };
  if (store.markRunCompleted) {
    await writeNeoPatiently(store, "markRunCompleted", runKey, { reflectedAt: new Date().toISOString() });
  }

  logger?.info?.(`reflection-job[${describeSessionKey(sessionId)}]: classification=${reflection.classification}, metrics=${metrics ? "present" : "none"}, gaps=${gaps?.length ?? "unknown"}`);

  return {
    ok: true,
    sessionId,
    classification: reflection.classification,
    metrics,
    gaps,
  };
}
