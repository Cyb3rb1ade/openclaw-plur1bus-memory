/**
 * /status — Data-Collector.
 *
 * Liest die echte openclaw.json und sammelt Anomalien als issues.
 *
 * Der Pfad zum Bridge-Flag ist BEWUSST vollqualifiziert:
 *   plugins.entries["memory-lancedb-namespaced"].config.obsidianBridge.enabled
 *
 * Die plugin-interne Variante (api.pluginConfig.obsidianBridge.enabled)
 * spiegelt nur die ".config." Schicht und wäre für den User-facing
 * Status-String missverständlich.
 */

import { readFileSync } from "node:fs";
import { hostConfigPath } from "../host-paths.js";
import { getMetrics } from "../metrics.js";

const FEATURE_DESCRIPTIONS = {
  vaultSync: {
    title: "Vault-Sync ist aus",
    whatItDoes: "spiegelt deine Erinnerungen in den Obsidian-Vault",
    whatYouLose: "du siehst Erinnerungen nur über /memory, nicht im Vault",
    configPath: 'plugins.entries[memory-lancedb-namespaced].config.obsidianBridge.enabled',
  },
};

function resolveOpenClawConfigPath() {
  return hostConfigPath();
}

function readOpenClawConfig(path = resolveOpenClawConfigPath()) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { __readError: err.message };
  }
}

function buildVaultSyncIssue(cfg, configPath) {
  const entry = cfg?.plugins?.entries?.["memory-lancedb-namespaced"];
  const enabled = entry?.config?.obsidianBridge?.enabled;
  if (enabled === true) return null;
  const desc = FEATURE_DESCRIPTIONS.vaultSync;
  return {
    key: "vaultSync",
    title: desc.title,
    reason: `in ${configPath} steht "${desc.configPath}: ${enabled === false ? "false" : "fehlt"}"`,
    howToFix: "/einschalten vaultSync",
    whatItDoes: desc.whatItDoes,
    whatYouLose: desc.whatYouLose,
  };
}

/**
 * @param {object} [opts]
 * @param {string} [opts.configPath]    — overridable für Tests
 * @param {object} [opts.openclawConfig] — pre-loaded Config (Tests)
 * @param {object} [opts.memoryStats]    — { cardCount, lastUpdateMinutes }
 * @param {object} [opts.syncStats]      — { active, devices }
 * @param {string} [opts.plausibilityLastRun]
 * @param {object} [opts.supersession] Per-agent supersession counts.
 * @param {object} [opts.llmResultCache] — per-agent LLM result-cache metrics
 * @param {string} [opts.experienceLine] — one line on the experience level (7.26.0)
 * @param {string} [opts.decisionLine] — one line on the decision model (7.26.2)
 * @param {string} [opts.skillDefaultLine] — one line on the Skill Workshop mode and sync (7.27.0)
 * @returns {object}
 */
export function collectStatusData(opts = {}) {
  const configPath = opts.configPath || resolveOpenClawConfigPath();
  const cfg = opts.openclawConfig || readOpenClawConfig(configPath);

  const issues = [];
  const vaultIssue = buildVaultSyncIssue(cfg, configPath);
  if (vaultIssue) issues.push(vaultIssue);

  // Memory cardCount: echter Wert vom Aufrufer (DB.countRows), sonst unbekannt
  const memory = opts.memoryStats || { cardCount: null, lastUpdateMinutes: null };

  // Sync-Status: nur wenn explizit konfiguriert, sonst transparent
  const sync = opts.syncStats || { active: null, devices: 0, status: "nicht konfiguriert" };

  const plausibility = {
    lastRun: opts.plausibilityLastRun || new Date().toISOString(),
  };

  // Graph-Recall Metriken — aus run-state.json oder opts
  const persistedMetrics = opts.workspaceDir ? getMetrics(opts.workspaceDir) : {};
  const graphRecall = opts.graphRecall || persistedMetrics.graphRecall || {
    edgesTotal: null,
    edgesByType: null,
    hydrationMissRate: null,
    graphOnlyResultsAdded: null,
    recallLatencyMs: null,
  };

  // Obsidian Sync Metriken — aus run-state.json oder opts
  const obsidianSync = opts.obsidianSync || persistedMetrics.obsidianSync || {
    filesScanned: null,
    filesSkipped: null,
    filesWritten: null,
  };

  return {
    memory,
    sync,
    plausibility,
    issues,
    emotional: opts.emotional || null,
    graphRecall,
    obsidianSync,
    llmResultCache: opts.llmResultCache || null,
    ...(typeof opts.experienceLine === "string" && opts.experienceLine ? { experienceLine: opts.experienceLine } : {}),
    ...(typeof opts.decisionLine === "string" && opts.decisionLine ? { decisionLine: opts.decisionLine } : {}),
    ...(typeof opts.skillDefaultLine === "string" && opts.skillDefaultLine ? { skillDefaultLine: opts.skillDefaultLine } : {}),
    ...(opts.supersession ? { supersession: opts.supersession } : {}),
  };
}

export { resolveOpenClawConfigPath, readOpenClawConfig };
