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
import { readFeedbackLog } from "../feedback-log.js";

const META_METRICS_FILE = "meta-cognition-metrics.json";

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
 * @param {string} opts.agentId
 * @param {string} [opts.workspaceKey] Strict Neo workspace key for shared turn reads.
 * @param {string} [opts.capturedSessionId] Current capture's own session, if known.
 * @param {string} [opts.workspaceDir]
 * @param {object} [opts.logger]
 * @param {boolean} [opts.llmReport=false] — Optionaler LLM-Report (nicht in v1)
 * @returns {Promise<{ok:boolean, metrics?:object, gaps?:object[], reason?:string}>}
 */
export async function runReflectionJob({ store, agentId, workspaceKey, capturedSessionId, workspaceDir, logger = console, llmReport = false }) {
  if (!store) {
    logger?.warn?.("reflection-job: no store provided");
    return { ok: false, reason: "no_store" };
  }

  if (!agentId) return { ok: false, reason: "missing_agent" };
  const lastTurn = capturedSessionId ? null : readAgentTurns(store, agentId, workspaceKey, 200).at(-1);
  const sessionId = capturedSessionId || lastTurn?.sessionId || lastTurn?.id;
  if (!sessionId) return { ok: false, reason: "no_turns" };
  const runKey = `reflection:${JSON.stringify([agentId, sessionId])}`;

  if (store.hasCompletedRun && store.hasCompletedRun(runKey)) {
    return { ok: true, reason: "already_reflected", sessionId };
  }

  // Retrieved Memories für diese Session aus Retrieval-Ledger sammeln
  const ledger = store.readRetrievalLedger ? store.readRetrievalLedger(500) : [];
  const retrievedMemories = ledger
    .filter((entry) => entry?.agentId === agentId && entry.sessionId === sessionId)
    .map((entry) => entry.memory || entry)
    .filter(memory => !memory.agentId || memory.agentId === agentId);

  // Session-Reflexion
  const reflection = reflectOnSession({ id: sessionId }, retrievedMemories);
  if (store.appendBehaviorCards) {
    updateBehaviorCards({ ...reflection, agentId, workspaceKey }, store);
  }

  // Feedback-Log lesen und Metriken berechnen
  let metrics = null;
  if (workspaceDir) {
    metrics = computeRecallMetrics(readFeedbackLog(workspaceDir, 0, agentId));
  }

  // Coverage-Gaps aus allen Memories berechnen
  let gaps = [];
  if (store.readMemories) {
    const allMemories = store.readMemories(1000, { requesterAgentId: agentId }).filter(memory => memory?.agentId === agentId);
    gaps = findCoverageGaps(allMemories, { minMemories: 3, minStrength: 0.5 });
  }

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
          gapCount: gaps.length,
          gaps: gaps.slice(0, 20), // bounded
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  if (store.markRunCompleted) {
    store.markRunCompleted(runKey, { reflectedAt: new Date().toISOString() });
  }

  logger?.info?.(`reflection-job[${sessionId}]: classification=${reflection.classification}, metrics=${metrics ? "present" : "none"}, gaps=${gaps.length}`);

  return {
    ok: true,
    sessionId,
    classification: reflection.classification,
    metrics,
    gaps,
  };
}
