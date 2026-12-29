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

const VAULT_SYNC_CONFIG_PATH = "plugins.entries[memory-lancedb-namespaced].config.obsidianBridge.enabled";
const VAULT_SYNC_TEXT = {
  de: {
    title: "Vault-Sync ist aus",
    reason: (configPath) => `in ${configPath} steht "${VAULT_SYNC_CONFIG_PATH}: false"`,
    whatItDoes: "spiegelt deine Erinnerungen in den Obsidian-Vault",
    whatYouLose: "du siehst Erinnerungen nur über /memory, nicht im Vault",
    off: "ausgeschaltet",
    unconfigured: "nicht konfiguriert",
    on: (vaults) => `eingeschaltet (${vaults} ${vaults === 1 ? "Vault" : "Vaults"})`,
  },
  en: {
    title: "Vault sync is off",
    reason: (configPath) => `${configPath} contains "${VAULT_SYNC_CONFIG_PATH}: false"`,
    whatItDoes: "mirrors your memories into the Obsidian vault",
    whatYouLose: "you see memories only through /memory, not in the vault",
    off: "off",
    unconfigured: "not configured",
    on: (vaults) => `on (${vaults} ${vaults === 1 ? "vault" : "vaults"})`,
  },
};
const vaultSyncText = (lang) => (lang === "en" ? VAULT_SYNC_TEXT.en : VAULT_SYNC_TEXT.de);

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

function buildVaultSyncIssue(cfg, configPath, lang) {
  const entry = cfg?.plugins?.entries?.["memory-lancedb-namespaced"];
  // The bridge is on by default: only an explicit `false` switches it off. A
  // missing key or an unreadable file is no evidence that it is off.
  if (entry?.config?.obsidianBridge?.enabled !== false) return null;
  const desc = vaultSyncText(lang);
  return {
    key: "vaultSync",
    title: desc.title,
    reason: desc.reason(configPath),
    howToFix: "/enable vaultSync",
    whatItDoes: desc.whatItDoes,
    whatYouLose: desc.whatYouLose,
  };
}

const WORKSPACE_OFF_TEXT = {
  de: {
    title: "PLUR1BUS ist für diesen Workspace ausgeschaltet",
    reason: "die Workspace-Regel steht auf aus",
    whatItDoes: "merkt sich Gespräche und bringt Erinnerungen in die Antworten",
    whatYouLose: "nichts wird gespeichert oder abgerufen, bis der Workspace wieder eingeschaltet ist",
  },
  en: {
    title: "PLUR1BUS is off for this workspace",
    reason: "the workspace policy is set to off",
    whatItDoes: "remembers conversations and brings memories into the replies",
    whatYouLose: "nothing is stored or recalled until the workspace is enabled again",
  },
};

const STORE_TEXT = {
  de: {
    switching: {
      title: "Das Gedächtnis wird gerade umgestellt",
      reason: "eine neue Embedding-Generation wird aktiviert",
      whatYouLose: "bis dahin wird nichts gespeichert oder abgerufen",
    },
    unreadable: {
      title: "Der Gedächtnis-Speicher ist nicht lesbar",
      reason: "die Erinnerungen ließen sich nicht zählen, die Ursache steht im Gateway-Log",
      whatYouLose: "Suchen, Löschen und Ändern können fehlschlagen",
    },
  },
  en: {
    switching: {
      title: "Memory is being switched over",
      reason: "a new embedding generation is being activated",
      whatYouLose: "nothing is stored or recalled until it is done",
    },
    unreadable: {
      title: "The memory store cannot be read",
      reason: "the memories could not be counted, the cause is in the gateway log",
      whatYouLose: "searching, deleting and editing may fail",
    },
  },
};

/**
 * @param {object} [opts]
 * @param {"switching"|"unreadable"|null} [opts.storeState] — why the memories cannot be used now
 * @param {{revision: number}|null} [opts.disabledWorkspace] — policy of a workspace that is switched off
 * @param {string} [opts.configPath]    — overridable für Tests
 * @param {object} [opts.openclawConfig] — pre-loaded Config (Tests)
 * @param {object} [opts.memoryStats]    — { cardCount, lastUpdateMinutes }
 * @param {object} [opts.syncStats]      — { active, devices }
 * @param {{enabled: boolean, vaults: number}} [opts.vaultSync] — the bridge as this gateway runs it
 * @param {string} [opts.plausibilityLastRun]
 * @param {string} [opts.lang] — "de" (default) or "en" for the texts built here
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
  const vaultIssue = buildVaultSyncIssue(cfg, configPath, opts.lang);
  if (opts.disabledWorkspace) {
    const text = opts.lang === "en" ? WORKSPACE_OFF_TEXT.en : WORKSPACE_OFF_TEXT.de;
    issues.push({ key: "workspace", ...text, howToFix: `/plur1bus workspace enable ${opts.disabledWorkspace.revision ?? 0}` });
  }
  if (opts.storeState) issues.push({ key: "store", ...(opts.lang === "en" ? STORE_TEXT.en : STORE_TEXT.de)[opts.storeState] });
  if (vaultIssue) issues.push(vaultIssue);

  // Memory cardCount: echter Wert vom Aufrufer (DB.countRows), sonst unbekannt
  const memory = opts.memoryStats || { cardCount: null, lastUpdateMinutes: null };

  // Sync-Status: nur wenn explizit konfiguriert, sonst transparent
  const syncText = vaultSyncText(opts.lang);
  const { enabled: bridgeOn, vaults = 0 } = opts.vaultSync || {};
  const sync = opts.syncStats || {
    active: null,
    devices: 0,
    status: bridgeOn === false ? syncText.off : vaults > 0 ? syncText.on(vaults) : syncText.unconfigured,
  };

  const plausibility = {
    // Unknown stays unknown: the time of this call is not the time of a check.
    lastRun: opts.plausibilityLastRun || null,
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
