// PLUR1BUS-Erlebnis in der WebUI: Projektion fuer die Karte, Pruefung der
// Formularanfrage und die Liste der waehlbaren Zeilen.
//
// Alles hier ist rein: Die Projektion bekommt die wahre Roh-Config (ohne
// Schema-Standardwerte) und die abgeleitete Config, schreibt nichts und gibt
// nur geschlossene Werte zurueck (Kennungen, Aufzaehlungen, Wahrheitswerte,
// feste Texte). Die Stufe wirkt sofort; es gibt keinen "wartet auf Reload"-Zustand.

import {
  DECISION_USES,
  EXPERIENCE_DEFAULT_ROW,
  EXPERIENCE_FEATURES,
  EXPERIENCE_LEVELS,
  LEVEL_INFO,
  applyExperiencePatch,
  buildExperiencePatch,
  classifyExperienceState,
  decisionUseEnabled,
  isExperienceAgentId,
  featureEnabled,
  previewExperienceLevel,
  resolveExperienceLevel,
} from "./experience-levels.js";
import { temperamentRowIds } from "../agent-temperament.js";
import { configuredAgentModels } from "../featureModels.js";
import { safeDebug } from "../safe-logging.js";
import { worstExperienceState } from "./experience-onboarding.js";

/** Zeile fuer den Grundwert (`experience.level`). */
export const EXPERIENCE_GLOBAL_SCOPE = "global";

const isRecord = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const record = (v) => (isRecord(v) ? v : {});
const COST_ORDER = Object.freeze(["none", "per-recall", "background"]);

/**
 * Prueft eine Formularanfrage der WebUI. Eine leere Stufe entfernt die Zeile.
 * @param {{scope?: unknown, level?: unknown}} request Rohwerte aus dem Formular.
 * @returns {Readonly<{scope: string, level: string}>|null} Bereinigte Anfrage oder null.
 */
export function normalizeExperienceRequest(request = {}) {
  const scope = request?.scope;
  const level = request?.level;
  if (typeof scope !== "string" || typeof level !== "string") return null;
  const cleanScope = scope.normalize("NFC").trim();
  const cleanLevel = level.normalize("NFC").trim();
  try {
    buildExperiencePatch(cleanLevel, cleanScope);
  } catch {
    return null; // ungueltige Stufe oder Zeile: der Aufrufer meldet denied_choice
  }
  return Object.freeze({ scope: cleanScope, level: cleanLevel });
}

/**
 * Waehlbare Zeilen: Grundwert, "alle uebrigen" und jeder bekannte Agent
 * (Host-Config, Bindungen, vorhandene Zeilen).
 * @param {object} rawConfig Roh-Plugin-Config.
 * @param {object} hostConfig OpenClaw-Config.
 * @returns {string[]} Zeilen-IDs; "global" und "default" zuerst.
 */
export function experienceScopeIds(rawConfig = {}, hostConfig = {}) {
  const rows = temperamentRowIds(record(rawConfig), record(hostConfig)).filter((id) => isExperienceAgentId(id));
  const saved = Object.keys(record(record(record(rawConfig).experience).agents)).filter((id) => {
    if (!isExperienceAgentId(id) || rows.includes(id)) return false;
    return normalizeExperienceRequest({ scope: id, level: "" }) !== null;
  });
  return [EXPERIENCE_GLOBAL_SCOPE, EXPERIENCE_DEFAULT_ROW, ...rows, ...saved];
}

function hasVault(cfg) {
  const ob = record(record(cfg).obsidianBridge);
  if (typeof ob.vaultPath === "string" && ob.vaultPath.trim()) return true;
  return isRecord(ob.workspaces) && Object.keys(ob.workspaces).length > 0;
}

function levelCost(level) {
  const rank = EXPERIENCE_LEVELS.indexOf(level);
  let worst = 0;
  for (const feature of EXPERIENCE_FEATURES) {
    if (EXPERIENCE_LEVELS.indexOf(feature.minLevel) <= rank) worst = Math.max(worst, COST_ORDER.indexOf(feature.cost));
  }
  return COST_ORDER[worst];
}

function prerequisitesFor(level, config, capabilities) {
  const out = [];
  const rank = EXPERIENCE_LEVELS.indexOf(level);
  if (rank >= EXPERIENCE_LEVELS.indexOf("accurate")) {
    out.push({
      id: "reranker",
      met: typeof capabilities.reranker === "boolean" ? capabilities.reranker : null,
      text: {
        de: "Ein Reranker. Anbieter und Schlüssel richtest du getrennt ein; ohne ihn bleibt diese Funktion aus.",
        en: "A reranker. You set up provider and key separately; without it this feature stays off.",
      },
    });
  }
  if (rank >= EXPERIENCE_LEVELS.indexOf("alive")) {
    out.push({
      id: "skillWorkshop",
      met: typeof capabilities.skillWorkshop === "boolean" ? capabilities.skillWorkshop : null,
      text: {
        de: "Skills und Persona brauchen den Skill Workshop von OpenClaw.",
        en: "Skills and persona need OpenClaw's Skill Workshop.",
      },
    });
    out.push({
      id: "vault",
      met: hasVault(config),
      text: {
        de: "Obsidian und die Reviews brauchen einen eingerichteten Vault.",
        en: "Obsidian and the reviews need a configured vault.",
      },
    });
  }
  return out;
}

/** Statischer Katalog der Stufen, Funktionen und Decision-Nutzungen. */
function projectCatalog(config, capabilities) {
  return {
    levels: EXPERIENCE_LEVELS.map((id, index) => ({
      id,
      rank: index + 1,
      name: { de: LEVEL_INFO[id].name.de, en: LEVEL_INFO[id].name.en },
      tagline: { de: LEVEL_INFO[id].tagline.de, en: LEVEL_INFO[id].tagline.en },
      cost: levelCost(id),
      features: EXPERIENCE_FEATURES
        .filter((f) => EXPERIENCE_LEVELS.indexOf(f.minLevel) <= index)
        .map((f) => f.id),
      unmeasured: EXPERIENCE_FEATURES
        .filter((f) => EXPERIENCE_LEVELS.indexOf(f.minLevel) <= index && f.measured === false)
        .map((f) => f.id),
      decision: Object.entries(DECISION_USES)
        .filter(([, spec]) => EXPERIENCE_LEVELS.indexOf(spec.minLevel) <= index)
        .map(([use]) => use),
      requires: prerequisitesFor(id, config, capabilities),
    })),
    features: EXPERIENCE_FEATURES.map((f) => ({
      id: f.id,
      minLevel: f.minLevel,
      cost: f.cost,
      measured: f.measured !== false,
      perAgent: f.perAgent !== false,
      text: { de: f.text.de, en: f.text.en },
    })),
    decisionUses: Object.entries(DECISION_USES).map(([id, spec]) => ({
      id,
      minLevel: spec.minLevel,
      cost: spec.cost,
      text: { de: spec.text.de, en: spec.text.en },
    })),
  };
}

function rowPreview({ config, raw, scope, evalAgent, level, capabilities }) {
  const patched = applyExperiencePatch(raw, buildExperiencePatch(level, scope));
  const opts = { capabilities };
  const on = [];
  const off = [];
  for (const feature of EXPERIENCE_FEATURES) {
    const before = featureEnabled(config, evalAgent, feature.id, { ...opts, raw });
    const after = featureEnabled(config, evalAgent, feature.id, { ...opts, raw: patched });
    if (after && !before) on.push(feature.id);
    else if (before && !after) off.push(feature.id);
  }
  const base = previewExperienceLevel(config, level, evalAgent, { ...opts, raw: patched });
  const decisionOn = [];
  const decisionOff = [];
  for (const use of Object.keys(DECISION_USES)) {
    const before = decisionUseEnabled(config, evalAgent, use, { raw });
    const after = decisionUseEnabled(config, evalAgent, use, { raw: patched });
    if (after && !before) decisionOn.push(use);
    else if (before && !after) decisionOff.push(use);
  }
  const effective = resolveExperienceLevel(patched, evalAgent);
  return {
    on,
    off,
    noEffect: base.noEffect,
    warnings: base.warnings.map((w) => ({ code: String(w.code), feature: String(w.feature) })),
    needsRestart: base.warnings.some((w) => w.code === "needs-restart"),
    decisionOn,
    decisionOff,
    effectiveLevel: effective.level,
    shadowedBy: effective.level !== level ? effective.source : null,
  };
}

// Memo der letzten Projektion. Das Dashboard fragt den Status bis alle 3 s ab;
// die Karte rechnet featureEnabled fuer alle Zeilen x Stufen und kostet auf dem
// Main-Thread mehrere Millisekunden. Schluessel: Objekt-Referenzen (schneller
// Pfad), sonst der Inhalt der Eingaben (Roh-Config, abgeleitete Config, Zeilen
// samt Namen, Capabilities). Aendert sich nichts, kommt dieselbe Projektion zurueck.
let memo = null;

/**
 * Inhalts-Fingerabdruck der Eingaben einer Projektion.
 * @param {object} raw Roh-Plugin-Config.
 * @param {object} cfg Abgeleitete Config.
 * @param {object} hostConfig OpenClaw-Config.
 * @param {object} caps Capabilities.
 * @returns {string|null} null, wenn sich die Eingaben nicht serialisieren lassen (dann kein Memo).
 */
function projectionFingerprint(raw, cfg, hostConfig, caps) {
  try {
    const labels = configuredAgentModels(record(hostConfig)).map((agent) => [agent.id, agent.label]);
    return JSON.stringify([raw, cfg, experienceScopeIds(raw, hostConfig), labels, caps]);
  } catch (error) {
    safeDebug(null, "experience-webui.fingerprint", error);
    return null;
  }
}

/** Nur fuer Tests: Memo der Projektion verwerfen. */
export function resetExperienceCardMemo() {
  memo = null;
}

/**
 * Die Karte "PLUR1BUS-Erlebnis" fuer die Control-UI-Projektion. Die letzte
 * Projektion wird gemerkt und bei gleichen Eingaben wiederverwendet; das
 * Ergebnis darf nicht veraendert werden.
 * @param {object} options
 * @param {object} [options.rawConfig] Roh-Plugin-Config, wie sie der Host jetzt hat (ohne Schema-Standardwerte).
 * @param {object} [options.config] Abgeleitete Konstruktions-Config.
 * @param {object} [options.hostConfig] OpenClaw-Config (Agentenliste, Namen).
 * @param {{skillWorkshop?: boolean, reranker?: boolean}} [options.capabilities]
 * @returns {object} Geschlossene Projektion: Katalog, Zeilen mit Zustand und Vorschau je Stufe.
 */
export function projectExperienceCard(options = {}) {
  const { rawConfig = null, config = {}, hostConfig = {}, capabilities = {} } = options ?? {};
  const cfg = record(config);
  const raw = isRecord(rawConfig) ? rawConfig : cfg;
  const caps = {
    ...(typeof capabilities?.skillWorkshop === "boolean" ? { skillWorkshop: capabilities.skillWorkshop } : {}),
    ...(typeof capabilities?.reranker === "boolean" ? { reranker: capabilities.reranker } : {}),
  };
  const capsKey = `${caps.skillWorkshop}|${caps.reranker}`;
  if (memo && memo.raw === raw && memo.cfg === cfg && memo.hostConfig === hostConfig && memo.capsKey === capsKey) return memo.result;
  const fingerprint = projectionFingerprint(raw, cfg, hostConfig, caps);
  if (fingerprint !== null && memo && memo.fingerprint === fingerprint) {
    memo = { ...memo, raw, cfg, hostConfig, capsKey };
    return memo.result;
  }
  const result = computeExperienceCard({ raw, cfg, hostConfig, caps });
  memo = { raw, cfg, hostConfig, capsKey, fingerprint, result };
  return result;
}

function computeExperienceCard({ raw, cfg, hostConfig, caps }) {
  const labels = new Map(configuredAgentModels(record(hostConfig)).map((agent) => [agent.id, agent.label]));
  const exp = record(raw.experience);
  const agents = record(exp.agents);
  const rows = experienceScopeIds(raw, hostConfig).map((id) => {
    const kind = id === EXPERIENCE_GLOBAL_SCOPE ? "global" : id === EXPERIENCE_DEFAULT_ROW ? "default" : "agent";
    const evalAgent = kind === "agent" ? id : null;
    const chosen = kind === "global"
      ? (typeof exp.level === "string" ? exp.level : "")
      : (typeof agents[id] === "string" ? agents[id] : "");
    const resolved = resolveExperienceLevel(raw, evalAgent);
    const state = classifyExperienceState(cfg, evalAgent, { raw, capabilities: caps });
    const previews = {};
    for (const level of EXPERIENCE_LEVELS) {
      previews[level] = rowPreview({ config: cfg, raw, scope: id, evalAgent, level, capabilities: caps });
    }
    return {
      id,
      kind,
      label: kind === "agent" ? (labels.get(id) || id) : "",
      chosen: EXPERIENCE_LEVELS.includes(chosen) ? chosen : "",
      level: resolved.level,
      source: resolved.source,
      state: state.state,
      nearest: state.nearest,
      deviations: state.deviations.slice(0, 40).map((d) => ({ feature: String(d.feature), reason: String(d.reason) })),
      previews,
    };
  });
  // Ein Banner fuer alle Agenten: ungewaehlt, sobald einer von ihnen keine Stufe hat.
  const agentIds = rows.filter((row) => row.kind === "agent").map((row) => row.id);
  const worst = worstExperienceState({ state: (id) => classifyExperienceState(cfg, id, { raw, capabilities: caps }) }, agentIds.length ? agentIds : [null]);
  return {
    ...projectCatalog(cfg, caps),
    scopes: rows,
    unchosen: worst?.state === "unchosen",
  };
}
