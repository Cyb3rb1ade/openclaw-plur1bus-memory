/**
 * lib/jobs/feedback-analyzer.js — Observierender Feedback-Analyzer Job.
 *
 * Phase 1b: KEIN Auto-Tune. Nur Report-Generierung.
 * Läuft wöchentlich (empfohlen via cron/scheduler), produziert
 * feedback-report.json im .adaptive-learning/ Verzeichnis.
 */

import { generateFeedbackReport } from "../feedback-log.js";

/**
 * Führt den Feedback-Analyzer aus und liefert den Report.
 * Enthält zusätzlich den Zeitraum der Auswertung.
 *
 * @param {string} workspaceDir
 * @returns {Promise<object>}
 */
export async function runFeedbackAnalyzer(workspaceDir, agentId) {
  return generateFeedbackReport(workspaceDir, agentId);
}
