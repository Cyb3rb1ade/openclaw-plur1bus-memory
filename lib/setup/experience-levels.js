// PLUR1BUS-Erlebnis: vier Stufen (aware | accurate | active | alive).
//
// Eine Stufe ist ein Overlay ueber die Einzelschalter, kein Schreibzugriff auf
// sie. Rangfolge: experience.agents.<id> > experience.agents.default >
// experience.level > Einzelschalter. Ohne experience.level in der Roh-Config
// ("Ungewaehlt") bleibt jedes Verhalten wie bisher: die Gates geben dann den
// bereits abgeleiteten Wert unveraendert zurueck.
//
// Obergrenze: ein Einzelschalter, der in der Roh-Config ausdruecklich false
// ist, bleibt aus. Nie Teil einer Stufe: die geschuetzten Schalter
// (GUARDED_SETTING_IDS), Auto-Apply, Obsidian-Schreibrechte, Reranker-
// Provider/Schluessel, dreaming.enabled, gc, die Vertraulichkeitspruefung.

import { normalizeDecisionConfig } from "../decision/config.js";
import { FEATURE_DEFINITIONS } from "../feature-definitions.js";
import { agentConfigKey, agentConfigValue, hostAgentId } from "../featureModels.js";
import { describeError } from "../log-redact.js";
import { configuredPath, workspaceEntryPath } from "../obsidian/safe-paths.js";
import { safeDebug } from "../safe-logging.js";
import {
  applyExperienceOverlay, bumpExperienceGeneration, experienceGeneration, fingerprintExperienceKeys, publishExperienceOverlay,
} from "./experience-overlay.js";

const PLUGIN_ID = "memory-lancedb-namespaced";

/** Zeile fuer alle Agenten ohne eigene Wahl. */
export const EXPERIENCE_DEFAULT_ROW = "default";
const AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/** Stufen in aufsteigender Reihenfolge. */
export const EXPERIENCE_LEVELS = Object.freeze(["aware", "accurate", "active", "alive"]);


/** Fehlercodes des Mutators. */
export const EXPERIENCE_DENIED = "denied_choice";
export const EXPERIENCE_GUARDED = "guarded_path";

/** Warncode der Vorschau, wenn eine Voraussetzung (Skill Workshop) nicht feststellbar ist. */
export const CAPABILITY_UNKNOWN_CODE = "unknown-skillWorkshop";

const rank = (level) => EXPERIENCE_LEVELS.indexOf(level) + 1;
const isRecord = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const record = (v) => (isRecord(v) ? v : {});
// "global" und "default" sind Zeilenkennungen (Grundwert, alle uebrigen) und nie Agent-IDs.
const RESERVED_ROWS = new Set(["global", EXPERIENCE_DEFAULT_ROW]);
const validAgentId = (v) => typeof v === "string" && AGENT_RE.test(v) && !UNSAFE_KEYS.has(v) && !RESERVED_ROWS.has(v.toLowerCase());

/**
 * Darf unter dieser ID eine eigene Stufe stehen? "global" und "default" sind
 * Zeilenkennungen, keine Agenten; unsichere Namen und Gross-/Kleinschreibung
 * der Zeilenkennungen zaehlen ebenfalls nicht.
 * @param {unknown} id Kandidat.
 * @returns {boolean}
 */
export function isExperienceAgentId(id) {
  return validAgentId(id);
}
const isLevel = (v) => typeof v === "string" && EXPERIENCE_LEVELS.includes(v);

/** Namen und Kurztexte je Stufe. */
export const LEVEL_INFO = Object.freeze({
  aware: Object.freeze({
    name: Object.freeze({ de: "Aware", en: "Aware" }),
    tagline: Object.freeze({
      de: "Erinnern und Wiederfinden, ohne Zusatzkosten.",
      en: "Remember and find again, at no extra cost.",
    }),
  }),
  accurate: Object.freeze({
    name: Object.freeze({ de: "Accurate", en: "Accurate" }),
    tagline: Object.freeze({
      de: "Bessere Treffer; Kosten nur beim Abrufen.",
      en: "Better hits; cost only when recalling.",
    }),
  }),
  active: Object.freeze({
    name: Object.freeze({ de: "Active", en: "Active" }),
    tagline: Object.freeze({
      de: "Dein Agent denkt auch zwischen den Gesprächen mit: führt Doppeltes zusammen, verdichtet täglich, liest Stimmungen, hebt Wichtiges hervor, meldet Kritisches; dafür laufen LLM-Aufrufe im Hintergrund.",
      en: "Your agent also thinks between conversations: merges duplicates, condenses daily, reads moods, highlights what matters and reports critical items; LLM calls run in the background for this.",
    }),
  }),
  alive: Object.freeze({
    name: Object.freeze({ de: "Alive", en: "Alive" }),
    tagline: Object.freeze({
      de: "Alle Funktionen inklusive Skills, Persona, Afterthought und Obsidian-Reviews.",
      en: "All features including skills, persona, afterthought and Obsidian reviews.",
    }),
  }),
});

// Ein Eintrag je Funktion. `path` und der Standardwert stammen, wo es einen
// FEATURE_DEFINITIONS-Eintrag gibt, von dort (canonicalFeatureSpec); nur die
// uebrigen tragen ihren Pfad selbst.
//   minLevel   kleinste Stufe, die die Funktion enthaelt
//   cost       none | per-recall | background
//   perAgent   false: die Funktion ist global (kein Agent am Einstieg)
//   runtimeOn  true: eine Stufe darf sie zur Laufzeit einschalten, auch wenn der
//              abgeleitete Wert aus ist (nur ohne ausdrueckliches false). false:
//              zur Konstruktion gebaut (Reranker-Instanz, Entscheider), die
//              Stufe wirkt nur als Maske.
//   requires   Voraussetzungen: Funktions-IDs oder "cap:<name>"
//   measured   false: ungemessen
const DEFINITION_BY_NAME = new Map(FEATURE_DEFINITIONS.map((d) => [d.name, d]));
// Legacy-Fallback der Reviews (lib/dashboard-settings.js CANONICAL_FEATURE_OVERRIDES).
const FALLBACK_PATHS = { morningReview: ["morningReview", "enabled"], eveningReview: ["eveningReview", "enabled"] };

function def(id, minLevel, cost, extra = {}) {
  const base = extra.path ? null : DEFINITION_BY_NAME.get(id);
  const spec = base ? { ...base, fallbackPath: FALLBACK_PATHS[id] } : null;
  if (!extra.path && !spec) throw new Error(`experience feature without definition: ${id}`);
  return Object.freeze({
    id,
    minLevel,
    cost,
    perAgent: extra.perAgent !== false,
    runtimeOn: extra.runtimeOn !== false,
    requires: Object.freeze(extra.requires ?? []),
    measured: extra.measured !== false,
    path: Object.freeze(extra.path ?? [...spec.path]),
    fallbackPath: spec?.fallbackPath ? Object.freeze([...spec.fallbackPath]) : undefined,
    defaultValue: extra.defaultValue ?? spec?.defaultValue ?? true,
    text: Object.freeze(extra.text ?? { de: id, en: id }),
  });
}

/** Stufentabelle: Funktion -> Pfad -> kleinste Stufe. Wert ist immer "an". */
export const EXPERIENCE_FEATURES = Object.freeze([
  def("autoCapture", "aware", "none", { text: { de: "Gespräche merken", en: "Capture conversations" } }),
  def("autoRecall", "aware", "none", { text: { de: "Erinnerungen abrufen", en: "Recall memories" } }),
  def("neo", "aware", "none", { text: { de: "Neo-Schicht", en: "Neo layer" } }),
  def("temporalContext", "aware", "none", { text: { de: "Zeitbezug im Prompt", en: "Temporal context" } }),
  def("decisionTrace", "aware", "none", { text: { de: "Entscheidungsspur", en: "Decision trace" } }),
  def("scopeArm", "aware", "none", { path: ["recall", "scopeArm", "enabled"], measured: false, text: { de: "Scope-Zweitarm", en: "Scope arm" } }),
  def("neighborExpansion", "aware", "none", { path: ["recall", "neighborExpansion", "enabled"], measured: false, text: { de: "Nachbar-Erweiterung", en: "Neighbour expansion" } }),
  def("chronologicalGrouping", "aware", "none", { path: ["recall", "chronologicalGrouping"], measured: false, text: { de: "Zeitliche Gruppierung", en: "Chronological grouping" } }),
  def("relativeFreshness", "aware", "none", { path: ["recall", "relativeFreshness"], measured: false, text: { de: "Relative Frische", en: "Relative freshness" } }),

  def("reranker", "accurate", "per-recall", { runtimeOn: false, text: { de: "Reranker", en: "Reranker" } }),
  // 7.26.2: Recall-Filter des Decision-Modells. Standard an (recall.decisionFilter.mode),
  // gemessen auf GroupMemBench. Die Stufe schaltet ihn nicht gegen die Config ein
  // (runtimeOn false); sie maskiert ihn nur: unter accurate (aware) ist er aus, ab accurate gilt
  // der Config-Wert (Standard an, ausdruecklich off/false bleibt aus).
  def("decisionFilter", "accurate", "per-recall", { runtimeOn: false, path: ["recall", "decisionFilter", "mode"], defaultValue: true, text: { de: "Recall-Filter (Decision-Modell)", en: "Recall filter (decision model)" } }),
  def("semanticLens", "accurate", "none", { text: { de: "Semantic Lens", en: "Semantic lens" } }),
  def("queryRefinement", "accurate", "per-recall", { text: { de: "Anfrage-Verfeinerung", en: "Query refinement" } }),

  def("merging", "active", "background", { text: { de: "Doppeltes zusammenführen", en: "Merge duplicates" } }),
  def("dailyConsolidation", "active", "background", { text: { de: "Tägliche Verdichtung", en: "Daily consolidation" } }),
  def("emotionTier3", "active", "background", { text: { de: "Stimmungen lesen", en: "Read moods" } }),
  def("knowledgePromotion", "active", "background", { text: { de: "Wichtiges hervorheben", en: "Promote key knowledge" } }),
  def("criticalPush", "active", "background", { text: { de: "Kritisches melden", en: "Critical push" } }),
  def("conversationReactivationRecall", "active", "none", { text: { de: "Gesprächs-Reaktivierung", en: "Conversation reactivation" } }),
  def("dreamEcho", "active", "background", { text: { de: "Traum-Echo", en: "Dream echo" } }),
  def("continuityEngine", "active", "background", { text: { de: "Kontinuität", en: "Continuity" } }),
  def("replyOutcomeTracking", "active", "background", { text: { de: "Antwort-Ergebnisse", en: "Reply outcomes" } }),
  def("contradictionDisclosure", "active", "background", { text: { de: "Widersprüche offenlegen", en: "Contradiction disclosure" } }),

  def("skillMiner", "alive", "background", { requires: ["cap:skillWorkshop"], text: { de: "Skills", en: "Skills" } }),
  def("personaVoice", "alive", "background", { requires: ["skillMiner"], text: { de: "Persona", en: "Persona" } }),
  def("afterthought", "alive", "background", { text: { de: "Afterthought", en: "Afterthought" } }),
  def("metaCognition", "alive", "background", { text: { de: "Meta-Kognition", en: "Meta-cognition" } }),
  def("reactionNudge", "alive", "background", { text: { de: "Reaktions-Hinweis", en: "Reaction nudge" } }),
  def("semanticCompression", "alive", "per-recall", { text: { de: "Semantische Verdichtung", en: "Semantic compression" } }),
  def("obsidianBridge", "alive", "background", { perAgent: false, requires: ["cap:vault"], text: { de: "Obsidian-Bridge", en: "Obsidian bridge" } }),
  def("morningReview", "alive", "background", { requires: ["obsidianBridge", "cap:vault"], text: { de: "Morgen-Review", en: "Morning review" } }),
  def("eveningReview", "alive", "background", { requires: ["obsidianBridge", "cap:vault"], text: { de: "Abend-Review", en: "Evening review" } }),
]);

const FEATURE_BY_ID = new Map(EXPERIENCE_FEATURES.map((f) => [f.id, f]));

/** Namen aus der Produktbeschreibung -> Funktions-ID. */
export const FEATURE_ALIASES = Object.freeze({
  emotionT3: "emotionTier3",
  "emotion.t3": "emotionTier3",
  schicht15: "knowledgePromotion",
  conversationReactivationRecall: "conversationReactivationRecall",
  crr: "conversationReactivationRecall",
});

/**
 * Nutzung des Decision-Modells je Stufe. Das Modell selbst (JEV / lokal / aus)
 * bleibt eine globale Wahl; die Stufe legt nur fest, wofuer ein Agent es nutzt.
 */
export const DECISION_USES = Object.freeze({
  reminder: Object.freeze({ minLevel: "aware", cost: "per-recall", text: { de: "Reminder-Erkennung", en: "Reminder detection" } }),
  captureChunking: Object.freeze({ minLevel: "accurate", cost: "background", text: { de: "Capture-Aufteilung", en: "Capture chunking decision" } }),
  jevRecallFilter: Object.freeze({ minLevel: "accurate", cost: "per-recall", text: { de: "JEV-Recall-Filter", en: "JEV recall filter" } }),
  jevEmotion: Object.freeze({ minLevel: "active", cost: "per-recall", text: { de: "JEV-Emotion", en: "JEV emotion" } }),
});

/**
 * Standardwerte, die eine Stufe setzt, solange der Schluessel in der Roh-Config
 * nicht ausdruecklich gesetzt ist.
 */
export const EXPERIENCE_VALUES = Object.freeze([
  Object.freeze({ minLevel: "active", path: Object.freeze(["schicht15", "maxPromotionsPerRun"]), value: 8 }),
  // Capture-Aufteilung durch das Decision-Modell: nur wenn der Modus nicht ausdruecklich gesetzt ist.
  Object.freeze({ minLevel: "accurate", path: Object.freeze(["captureChunkingMode"]), value: "automatisch" }),
]);

/**
 * Hintergrundjobs: kleinste Stufe je Job. `null` = stufenunabhaengig.
 * Zuordnung nach Code geprueft (siehe Entscheidungen); gc-run, reminder-dispatch
 * und embedding-drain laufen immer.
 */
export const JOB_MIN_LEVEL = Object.freeze({
  "embedding-drain": null,
  "gc-run": null,
  "reminder-dispatch": null,
  // consolidate-daily traegt die Neo-Wartung (Retention, Index-Cap, Vektor-Kompaktierung,
  // Graph-Prune, optimize); der Job laeuft stufenunabhaengig, nur seine LLM-Teile
  // folgen der Stufe (merging, dailyConsolidation) im Jobkoerper.
  "consolidate-daily": null,
  "emotion-refine": "active",
  "post-turn-refine": "active",
  "supersession-scan": "active",
  "classify-recent": "active",
  "auto-accept-stale": "active",
  "rem-dream": "active",
  "episodes-rebuild": "active",
  "light-dream": "active",
  "skill-miner": "alive",
  "skill-benefit-backfill": "alive",
  "persona-evolve": "alive",
  afterthought: "alive",
  "meta-reflect": "alive",
  // Private Lens maintenance starts at accurate. The job body separately
  // gates the Obsidian export at alive and checks its mutation policy.
  "discover-semantic-links": "accurate",
  "feedback-report": "alive",
  "proactive-check": "alive",
});

// ---------------------------------------------------------------- Lesen

function getPath(obj, path) {
  let cur = obj;
  for (const seg of path) {
    if (!isRecord(cur) || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

// Wert eines Schalters: boolean direkt, sonst false = aus, alles andere an.
// Ein Modus-Schalter (off|shadow|on) zaehlt mit "off" als aus.
const asOn = (v) => v !== false && v !== "off";

function featureOf(name) {
  const id = FEATURE_ALIASES[name] ?? name;
  return FEATURE_BY_ID.get(id) ?? null;
}

/** @param {string} name Funktionsname oder Alias. @returns {object|null} Tabellenzeile. */
export function experienceFeature(name) {
  return featureOf(name);
}

function currentValue(feature, cfg) {
  const direct = getPath(cfg, feature.path);
  if (direct !== undefined) return asOn(direct);
  if (feature.fallbackPath) {
    const fb = getPath(cfg, feature.fallbackPath);
    if (fb !== undefined) return asOn(fb);
  }
  return feature.defaultValue;
}

function rawExplicit(feature, raw) {
  if (!isRecord(raw)) return undefined;
  const direct = getPath(raw, feature.path);
  if (direct !== undefined) return direct;
  return feature.fallbackPath ? getPath(raw, feature.fallbackPath) : undefined;
}

/**
 * Welche Stufe gilt fuer einen Agenten.
 * @param {object} rawCfg Roh-Plugin-Config (oder jedes Objekt mit `experience`).
 * @param {string|null} agentId Agent-ID.
 * @returns {{level: string|null, source: "agent"|"default"|"global"|"unset"}}
 */
export function resolveExperienceLevel(rawCfg, agentId) {
  const exp = record(record(rawCfg).experience);
  const agents = record(exp.agents);
  const own = validAgentId(agentId) ? agentConfigValue(agents, agentId) : undefined;
  if (isLevel(own)) return { level: own, source: "agent" };
  if (Object.hasOwn(agents, EXPERIENCE_DEFAULT_ROW) && isLevel(agents[EXPERIENCE_DEFAULT_ROW])) {
    return { level: agents[EXPERIENCE_DEFAULT_ROW], source: "default" };
  }
  if (isLevel(exp.level)) return { level: exp.level, source: "global" };
  return { level: null, source: "unset" };
}

/**
 * Ob die Config eine Vault-Konfiguration hat: `vaultPath` oder ein Eintrag mit Pfad in der Liste `workspaces`.
 * @param {object} cfg Plugin-Config.
 * @returns {boolean}
 */
export function hasVault(cfg) {
  const ob = record(record(cfg).obsidianBridge);
  if (configuredPath(ob.vaultPath)) return true;
  if (Array.isArray(ob.workspaces)) return ob.workspaces.some((entry) => Boolean(workspaceEntryPath(entry)));
  return isRecord(ob.workspaces) && Object.keys(ob.workspaces).length > 0;
}

function capabilityOk(name, cfg, capabilities) {
  const caps = record(capabilities);
  if (name === "vault") return caps.vault ?? hasVault(cfg);
  if (name === "skillWorkshop") return caps.skillWorkshop !== false; // unbekannt = ok
  return caps[name] !== false;
}

/**
 * Overlay fuer eine Funktion bei gegebener Stufe.
 * @param {object} feature Tabellenzeile.
 * @param {string} level Stufe.
 * @param {object} cfg Abgeleitete Config.
 * @param {object} ctx {raw, capabilities, current}
 * @param {Set<string>} [seen]
 * @returns {{on: boolean, reason: string}}
 */
function evaluate(feature, level, cfg, ctx, seen = new Set()) {
  if (rank(level) < rank(feature.minLevel)) return { on: false, reason: "below-level" };
  const raw = ctx.raw;
  const explicit = rawExplicit(feature, raw);
  if (explicit === false || explicit === "off") return { on: false, reason: "global-off" };
  const current = ctx.current !== undefined ? ctx.current : currentValue(feature, cfg);
  for (const req of feature.requires) {
    if (req.startsWith("cap:")) {
      if (!capabilityOk(req.slice(4), cfg, ctx.capabilities)) return { on: false, reason: `requires-${req.slice(4)}` };
    } else if (!seen.has(req)) {
      const dep = FEATURE_BY_ID.get(req);
      const next = new Set(seen).add(feature.id);
      if (dep && !evaluate(dep, level, cfg, { ...ctx, current: undefined }, next).on) return { on: false, reason: `requires-${req}` };
    }
  }
  const rawKnown = isRecord(raw);
  if (rawKnown && explicit === undefined && feature.runtimeOn) return { on: true, reason: "level" };
  if (!current) return { on: false, reason: rawKnown && explicit === undefined ? "construction-bound" : "global-off" };
  return { on: true, reason: "level" };
}

/**
 * Ist eine Funktion fuer den Agenten an? Ohne Stufe (Ungewaehlt) kommt der
 * abgeleitete Wert unveraendert zurueck.
 * @param {object} cfg Abgeleitete Config (mit `experience`, wenn gewaehlt).
 * @param {string|null} agentId Agent-ID.
 * @param {string} featureName Funktions-ID oder Alias.
 * @param {{raw?: object, capabilities?: object, current?: boolean}} [opts] `raw`: Roh-Config
 *   (ausdruecklich gesetzte Werte); ohne sie wirkt die Stufe nur als Maske. `current`: der
 *   bereits abgeleitete Wert der Aufrufstelle.
 * @returns {boolean}
 */
export function featureEnabled(cfg, agentId, featureName, opts = {}) {
  const feature = featureOf(featureName);
  if (!feature) throw new TypeError(`unknown experience feature: ${String(featureName)}`);
  const current = opts.current !== undefined ? Boolean(opts.current) : currentValue(feature, cfg);
  const source = opts.raw ?? cfg;
  const { level } = resolveExperienceLevel(feature.perAgent ? source : { experience: { ...record(record(source).experience), agents: {} } }, feature.perAgent ? agentId : null);
  if (!level) return current;
  return evaluate(feature, level, cfg, { raw: opts.raw, capabilities: opts.capabilities, current }).on;
}

/**
 * Darf der Agent das Decision-Modell fuer diese Nutzung verwenden?
 * @param {object} cfg Config mit `experience`.
 * @param {string|null} agentId Agent-ID.
 * @param {"reminder"|"captureChunking"|"jevRecallFilter"|"jevEmotion"} use Nutzung.
 * @param {{raw?: object}} [opts]
 * @returns {boolean}
 */
export function decisionUseEnabled(cfg, agentId, use, opts = {}) {
  const spec = DECISION_USES[use];
  if (!spec) throw new TypeError(`unknown decision use: ${String(use)}`);
  const { level } = resolveExperienceLevel(opts.raw ?? cfg, agentId);
  return level ? rank(level) >= rank(spec.minLevel) : true;
}

/**
 * Darf der Hintergrundjob fuer den Agenten laufen?
 * @param {object} cfg Config mit `experience`.
 * @param {string|null} agentId Agent-ID.
 * @param {string} jobName Jobname.
 * @param {{raw?: object}} [opts]
 * @returns {boolean}
 */
export function jobAllowed(cfg, agentId, jobName, opts = {}) {
  const min = JOB_MIN_LEVEL[jobName];
  if (!min) return true;
  const { level } = resolveExperienceLevel(opts.raw ?? cfg, agentId);
  if (!level) return true;
  if (rank(level) < rank(min)) return false;
  return true;
}

/**
 * Enthaelt die Stufe des Agenten die Funktion? Prueft nur die Stufe, auch bei
 * einer globalen Funktion: fuer Teilarbeiten, die ein Agentenjob fuer sie erledigt.
 * @param {object} rawCfg Config mit `experience`.
 * @param {string|null} agentId Agent-ID.
 * @param {string} featureName Funktions-ID oder Alias.
 * @returns {boolean} Ohne Stufe true.
 */
export function levelIncludes(rawCfg, agentId, featureName) {
  const feature = featureOf(featureName);
  if (!feature) throw new TypeError(`unknown experience feature: ${String(featureName)}`);
  const { level } = resolveExperienceLevel(rawCfg, agentId);
  return !level || rank(level) >= rank(feature.minLevel);
}

/**
 * Wert, den die Stufe setzt (z. B. schicht15.maxPromotionsPerRun), sonst `current`.
 * @param {object} cfg Config.
 * @param {string|null} agentId Agent-ID.
 * @param {string} dottedPath Pfad.
 * @param {*} current Wert ohne Stufe.
 * @param {{raw?: object}} [opts]
 * @returns {*}
 */
export function levelValue(cfg, agentId, dottedPath, current, opts = {}) {
  const row = EXPERIENCE_VALUES.find((v) => v.path.join(".") === dottedPath);
  if (!row) return current;
  const source = opts.raw ?? cfg;
  const { level } = resolveExperienceLevel(source, agentId);
  if (!level || rank(level) < rank(row.minLevel)) return current;
  if (isRecord(opts.raw) && getPath(opts.raw, row.path) !== undefined) return current;
  if (!isRecord(opts.raw) && current !== undefined && current !== 0) return current;
  return row.value;
}

// ---------------------------------------------------------------- Vorschau

function levelFeatureStates(effectiveCfg, level, opts) {
  const ctx = { raw: opts.raw, capabilities: opts.capabilities };
  return EXPERIENCE_FEATURES.map((feature) => {
    const current = currentValue(feature, effectiveCfg);
    const after = evaluate(feature, level, effectiveCfg, { ...ctx, current });
    return { feature, current, after };
  });
}

/**
 * Was ein Stufenwechsel bewirken wuerde. Schreibt nichts.
 * @param {object} effectiveCfg Abgeleitete Config.
 * @param {string} level Zielstufe.
 * @param {string|null} agentId Agent-ID (nur fuer die Anzeige).
 * @param {{raw?: object, capabilities?: object}} [opts]
 * @returns {{level: string, on: string[], off: string[], unchanged: string[], noEffect: string[], warnings: Array<{code: string, feature: string, text: object}>, decision: Record<string, boolean>}}
 */
export function previewExperienceLevel(effectiveCfg, level, agentId, opts = {}) {
  if (!isLevel(level)) throw new TypeError(`unknown experience level: ${String(level)}`);
  void agentId;
  const out = { level, on: [], off: [], unchanged: [], noEffect: [], warnings: [], decision: {} };
  for (const { feature, current, after } of levelFeatureStates(effectiveCfg, level, opts)) {
    const wants = rank(level) >= rank(feature.minLevel);
    if (wants && !after.on) {
      out.noEffect.push(feature.id);
      const code = after.reason === "construction-bound" ? "needs-restart" : after.reason;
      out.warnings.push({
        code,
        feature: feature.id,
        text: {
          de: `${feature.text.de}: gehört zur Stufe, bleibt aber aus (${code}).`,
          en: `${feature.text.en}: belongs to the level but stays off (${code}).`,
        },
      });
      if (current && feature.perAgent) out.off.push(feature.id);
      continue;
    }
    // Eine globale Funktion folgt nur ihrem eigenen Schalter; die Stufe schaltet sie nicht um.
    if (after.on === current || !feature.perAgent) out.unchanged.push(feature.id);
    else if (after.on) out.on.push(feature.id);
    else out.off.push(feature.id);
  }
  for (const [use, spec] of Object.entries(DECISION_USES)) out.decision[use] = rank(level) >= rank(spec.minLevel);
  // Ist unbekannt, ob der Skill Workshop da ist, rechnet die Laufzeit mit "ok" (kein
  // neues Laufzeitverhalten). Die Vorschau sagt es aber, statt still "ok" zu zeigen.
  const needsWorkshop = EXPERIENCE_FEATURES.filter((f) => f.requires.includes("cap:skillWorkshop") && rank(level) >= rank(f.minLevel));
  if (needsWorkshop.length && typeof record(opts.capabilities).skillWorkshop !== "boolean") {
    for (const feature of needsWorkshop) {
      if (rawExplicit(feature, opts.raw) === false) continue; // bleibt ohnehin aus
      out.warnings.push({
        code: CAPABILITY_UNKNOWN_CODE,
        feature: feature.id,
        text: {
          de: `${feature.text.de}: Ob der Skill Workshop von OpenClaw verfügbar ist, ist nicht bekannt; die Funktion läuft nur mit ihm.`,
          en: `${feature.text.en}: it is not known whether OpenClaw's Skill Workshop is available; the feature only runs with it.`,
        },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- Zustand

/**
 * Berechneter Zustand (nicht waehlbar): level | custom | unchosen.
 * - unchosen: keine Stufe in der Roh-Config; nearest = naechste Stufe zum Ist-Zustand.
 * - custom: Stufe gewaehlt, aber Einzelschalter verhindern Teile davon.
 * - level: Stufe gewaehlt und vollstaendig wirksam.
 * @param {object} effectiveCfg Abgeleitete Config (oder Roh-Config in Tests).
 * @param {string|null} agentId Agent-ID.
 * @param {{raw?: object, capabilities?: object}} [opts]
 * @returns {{state: "level"|"custom"|"unchosen", level: string|null, source: string, nearest: string, deviations: Array<{feature: string, expected: boolean, actual: boolean, reason: string}>}}
 */
export function classifyExperienceState(effectiveCfg, agentId, opts = {}) {
  const resolved = resolveExperienceLevel(opts.raw ?? effectiveCfg, agentId);
  if (resolved.level) {
    const deviations = [];
    for (const { feature, after } of levelFeatureStates(effectiveCfg, resolved.level, opts)) {
      if (rank(resolved.level) >= rank(feature.minLevel) && !after.on) {
        deviations.push({ feature: feature.id, expected: true, actual: false, reason: after.reason });
      }
    }
    return {
      // Eine fehlende Voraussetzung (requires-*, z. B. kein Vault) ist ein Hinweis, keine
      // eigene Auswahl: nur ein ausdruecklich abgeschalteter Schalter macht aus der Stufe "custom".
      state: deviations.some((d) => !String(d.reason).startsWith("requires-")) ? "custom" : "level",
      level: resolved.level,
      source: resolved.source,
      nearest: resolved.level,
      deviations,
    };
  }
  const actual = new Map(EXPERIENCE_FEATURES.map((f) => [f.id, currentValue(f, effectiveCfg)]));
  let best = null;
  for (const level of EXPERIENCE_LEVELS) {
    const diffs = [];
    for (const feature of EXPERIENCE_FEATURES) {
      const expected = rank(level) >= rank(feature.minLevel);
      if (expected !== actual.get(feature.id)) diffs.push({ feature: feature.id, expected, actual: actual.get(feature.id), reason: "differs" });
    }
    // Bei Gleichstand gewinnt die hoehere Stufe: Ungewaehlt verhaelt sich wie alive.
    if (!best || diffs.length <= best.diffs.length) best = { level, diffs };
  }
  return { state: "unchosen", level: null, source: "unset", nearest: best.level, deviations: best.diffs };
}

// ---------------------------------------------------------------- Schreiben

// "default" is the row all other agents share: only that exact key names it.
const experienceRowKey = (agents, id) => id === EXPERIENCE_DEFAULT_ROW
  ? (Object.hasOwn(agents, id) ? id : undefined) : agentConfigKey(agents, id);

/**
 * Gespeicherter Wert einer Zeile, auch unter einer anderen Schreibweise der Agent-ID.
 * @param {object} config Roh-Plugin-Config.
 * @param {string} scope "global", "default" oder eine Agent-ID.
 * @returns {string} "" ohne Eintrag.
 */
export function storedExperienceValue(config, scope) {
  const experience = record(record(config).experience);
  if (scope === "global") return String(experience.level ?? "");
  const agents = record(experience.agents);
  const key = experienceRowKey(agents, scope);
  return key === undefined ? "" : String(agents[key] ?? "");
}

/**
 * Patch fuer den Mutator.
 * @param {string} level Stufe, oder "" zum Entfernen der Zeile.
 * @param {string} scope "global", "default" oder eine Agent-ID.
 * @returns {{path: string[], value: string|undefined, remove: boolean}}
 */
export function buildExperiencePatch(level, scope = "global") {
  if (level !== "" && !isLevel(level)) throw Object.assign(new Error("Invalid experience level"), { code: EXPERIENCE_DENIED });
  let path;
  if (scope === "global") path = ["experience", "level"];
  else if (scope === EXPERIENCE_DEFAULT_ROW) path = ["experience", "agents", EXPERIENCE_DEFAULT_ROW];
  else if (validAgentId(scope) && validAgentId(hostAgentId(scope))) path = ["experience", "agents", hostAgentId(scope)];
  else throw Object.assign(new Error("Invalid experience scope"), { code: EXPERIENCE_DENIED });
  return { path, value: level === "" ? undefined : level, remove: level === "" };
}

/**
 * Plugin-Config mit angewandtem Patch; andere Schluessel bleiben. Leere
 * Container (`agents`, `experience`) werden entfernt. Rein.
 * @param {object} config Roh-Plugin-Config.
 * @param {{path: string[], value: string|undefined, remove: boolean}} patch
 * @returns {object}
 */
export function applyExperiencePatch(config, patch) {
  if (patch.path[0] !== "experience") throw Object.assign(new Error("Patch outside experience"), { code: EXPERIENCE_GUARDED });
  const next = { ...record(config) };
  const experience = { ...record(next.experience) };
  if (patch.path[1] === "level") {
    if (patch.remove) delete experience.level;
    else experience.level = patch.value;
  } else {
    const agents = { ...record(experience.agents) };
    const key = experienceRowKey(agents, patch.path[2]) ?? patch.path[2];
    if (patch.remove) delete agents[key];
    else agents[key] = patch.value;
    if (Object.keys(agents).length) experience.agents = agents;
    else delete experience.agents;
  }
  if (Object.keys(experience).length) next.experience = experience;
  else delete next.experience;
  return next;
}

/**
 * Alle Config-Pfade, die die Tabelle beruehrt (als Punktpfade).
 * @param {{features?: object[], values?: object[]}} [table]
 * @returns {string[]}
 */
export function experienceTablePaths(table = {}) {
  const features = table.features ?? EXPERIENCE_FEATURES;
  const values = table.values ?? EXPERIENCE_VALUES;
  return [...features.map((f) => f.path.join(".")), ...values.map((v) => v.path.join("."))];
}

/**
 * Pfade der Tabelle, die ein geschuetzter Schalter sind.
 * @param {{features?: object[], values?: object[]}} table
 * @param {Iterable<string>} guarded Geschuetzte Schalter-IDs.
 * @returns {string[]}
 */
export function guardedPathsIn(table, guarded) {
  const set = new Set(guarded);
  const hits = [];
  for (const p of experienceTablePaths(table)) {
    for (const g of set) if (p === g || p.startsWith(`${g}.`) || g.startsWith(`${p}.`)) hits.push(p);
  }
  return [...new Set(hits)];
}

class Unchanged extends Error {}

/**
 * Abschluss jeder Stufenwahl, egal ueber welchen Weg (Chat, Einrichtung, Dashboard):
 * setupProfile ("custom": es wurde kein Profil angewendet) und featuresConfirmedAt
 * nur setzen, wenn sie leer sind. Die einzige Stelle dafuer.
 * @param {object} config Plugin-Config nach dem Stufen-Patch.
 * @param {string} confirmedAt ISO-Zeitstempel.
 * @returns {object} Config (neues Objekt, falls etwas ergaenzt wurde).
 */
export function markLevelChosen(config, confirmedAt) {
  let next = config;
  if (!next.setupProfile) next = { ...next, setupProfile: "custom" };
  if (!next.featuresConfirmedAt) next = { ...next, featuresConfirmedAt: confirmedAt };
  return next;
}

/**
 * Schreibt eine Stufenwahl ueber OpenClaws serialisierten Config-Writer.
 * Vor dem Schreiben: Tabelle auf geschuetzte Pfade pruefen, Ergebnis mit
 * `validate` (resolveEffectiveConfig) pruefen. `afterWrite.mode = "none"`: die
 * Stufe wird zur Laufzeit neu gelesen, ein Plugin-Reload ist nicht noetig.
 * Eine Anfrage ohne Aenderung schreibt nichts. Jeder Wechsel erzeugt einen
 * Audit-Eintrag.
 * @param {object} options
 * @param {object} options.api Plugin-API.
 * @param {(config: object) => unknown} options.validate Wirft bei Schema-Verstoss.
 * @param {Iterable<string>} options.guarded Geschuetzte Schalter-IDs (GUARDED_SETTING_IDS).
 * @param {{features?: object[], values?: object[]}} [options.table] Tabelle (Tests).
 * @param {(entry: object) => void} [options.audit] Audit-Senke.
 * @param {() => void} [options.onWritten] Wird nach dem Schreiben gerufen (Cache leeren).
 * @param {() => (object|null)} [options.readHost] Roh-Plugin-Config laut Host (ohne Overlay). Mit ihr legt ein Write das prozessweite Overlay ab, damit die Stufe sofort gilt.
 * @param {string} [options.pluginId]
 * @returns {(request: {scope?: string, level: string, actor?: string, confirmedAt?: string}) => Promise<{scope: string, level: string, previous: string, changed: boolean}>}
 */
export function createExperienceMutator({ api, validate, guarded, table, audit, onWritten, readHost, pluginId = PLUGIN_ID } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") throw new Error("OpenClaw config mutation is unavailable");
  if (typeof validate !== "function") throw new Error("A config validator is required for the experience switch");
  if (!guarded) throw new Error("The guarded setting list is required for the experience switch");
  const hits = guardedPathsIn(table ?? {}, guarded);
  if (hits.length) {
    throw Object.assign(new Error(`Experience table touches guarded settings: ${hits.join(", ")}`), { code: EXPERIENCE_GUARDED });
  }
  return async (request = {}) => {
    const scope = request.scope ?? "global";
    const level = typeof request.level === "string" ? request.level.normalize("NFC") : "";
    const patch = buildExperiencePatch(level, scope);
    let previous = "";
    let written = null;
    let hostBefore = null;
    if (typeof readHost === "function") {
      try { hostBefore = fingerprintExperienceKeys(readHost()); } catch (error) { api?.logger?.warn?.(`experience host read failed: ${describeError(error)}`); }
    }
    try {
      await mutateConfigFile({
        afterWrite: { mode: "none", reason: "PLUR1BUS reads experience.* at run time" },
        mutate(draft) {
          const entry = draft?.plugins?.entries?.[pluginId];
          if (!isRecord(entry)) throw new Error("Active PLUR1BUS config entry is unavailable");
          const config = record(entry.config);
          previous = storedExperienceValue(config, patch.path[1] === "level" ? "global" : patch.path[2]);
          if (previous === (patch.value ?? "")) throw new Unchanged();
          let next = applyExperiencePatch(config, patch);
          if (level) next = markLevelChosen(next, request.confirmedAt || new Date().toISOString());
          validate(next); // wirft, bevor etwas zugewiesen ist
          entry.config = next;
          written = next;
        },
      });
    } catch (error) {
      if (error instanceof Unchanged) return Object.freeze({ scope, level, previous, changed: false });
      throw error;
    }
    // Ohne Reload zeigt der Host-Snapshot den Write nicht: Overlay prozessweit ablegen.
    if (hostBefore !== null && written) publishExperienceOverlay({ written, hostBefore });
    else bumpExperienceGeneration();
    try { onWritten?.(); } catch (error) { api?.logger?.warn?.(`experience cache refresh failed: ${describeError(error)}`); }
    try {
      audit?.({ type: "experience.set", scope, level, previous, actor: request.actor ?? null, at: new Date().toISOString() });
    } catch (error) {
      api?.logger?.warn?.(`experience audit failed: ${describeError(error)}`);
    }
    return Object.freeze({ scope, level, previous, changed: true });
  };
}

// ---------------------------------------------------------------- Laufzeit

/**
 * Gate fuer die Aufrufstellen: liest `experience.*` zur Laufzeit neu (kleiner
 * TTL-Cache auf dem Host-Config-Zeiger, keine Datei, keine Last je Turn).
 * Ungewaehlt oder ohne Gate: die Aufrufstelle behaelt ihren Wert.
 * @param {object} options
 * @param {object} options.cfg Abgeleitete Config zur Konstruktion.
 * @param {() => (object|null)} [options.readRaw] Aktuelle Roh-Plugin-Config (livePluginConfig).
 * @param {number} [options.ttlMs]
 * @param {() => number} [options.now]
 * @param {() => object} [options.capabilities]
 * @returns {{level: Function, enabled: Function, decision: Function, job: Function, value: Function, active: Function, invalidate: Function, state: Function}}
 */
export function createExperienceGate({ cfg, readRaw, logger = null, ttlMs = 2000, now = Date.now, capabilities } = {}) {
  let cached = null;
  let cachedAt = 0;
  let cachedGeneration = -1;
  const fresh = () => {
    const t = now();
    if (cached && t - cachedAt < ttlMs && t >= cachedAt && cachedGeneration === experienceGeneration()) return cached;
    let raw = null;
    try { raw = typeof readRaw === "function" ? readRaw() : null; } catch (error) { safeDebug(logger, "experience-gate.read", error); raw = null; }
    // Ein frisch geschriebener Block (prozessweites Overlay) gilt, solange der Host
    // noch den Wert davor liefert; danach gewinnt der Host.
    const applied = applyExperienceOverlay(raw, record(cfg));
    // Eine Quelle ohne experience-Block wird nicht durch die Konstruktions-Config
    // ueberstimmt: der Wechsel zurueck auf Ungewaehlt muss wirken.
    cachedGeneration = experienceGeneration();
    cached = isRecord(applied) ? applied : record(cfg);
    cachedAt = t;
    return cached;
  };
  const caps = () => (typeof capabilities === "function" ? capabilities() : undefined);
  return {
    /** @returns {{level: string|null, source: string}} */
    level: (agentId) => resolveExperienceLevel(fresh(), agentId),
    /** Funktion an? `current` = bisheriger abgeleiteter Wert der Aufrufstelle. */
    enabled(agentId, feature, current) {
      const raw = fresh();
      if (!raw.experience) return current === undefined ? currentValue(featureOf(feature) ?? { path: [], defaultValue: true }, cfg) : current;
      return featureEnabled(cfg, agentId, feature, { raw, capabilities: caps(), current });
    },
    decision: (agentId, use) => decisionUseEnabled(cfg, agentId, use, { raw: fresh() }),
    /** Enthaelt die Stufe des Agenten die Funktion? Nur die Stufe, ohne Schalter. */
    includes: (agentId, feature) => levelIncludes(fresh(), agentId, feature),
    job: (agentId, jobName) => jobAllowed(cfg, agentId, jobName, { raw: fresh() }),
    value: (agentId, dottedPath, current) => levelValue(cfg, agentId, dottedPath, current, { raw: fresh() }),
    /** Aktuelle Roh-Plugin-Config (gleicher TTL-Cache); nur lesen. */
    raw: () => fresh(),
    active: () => Boolean(fresh().experience),
    /** Wirkt prozessweit: auch Gate-Instanzen anderer Modulkopien lesen neu. */
    invalidate() { cached = null; cachedAt = 0; bumpExperienceGeneration(); },
    state: (agentId) => classifyExperienceState(cfg, agentId, { raw: fresh(), capabilities: caps() }),
  };
}

/**
 * Entscheidet die Capture-Aufteilung durch das Decision-Modell (captureChunkingMode
 * "automatisch") fuer einen Agenten. Ausdruecklich "automatisch": die Stufe darf es
 * nur zurueckhalten (unter "accurate"). Nicht gesetzt: die Stufe waehlt es ab "accurate".
 * Ausdruecklich "beides" oder "geteilt" gewinnt immer. Ohne Gate oder Stufe gilt der
 * Wert der Config.
 * @param {{decision: Function, value: Function}|null} gate Gate aus createExperienceGate.
 * @param {{captureChunkingMode?: string}} cfg Abgeleitete Config.
 * @param {string|null} agentId Agent-ID.
 * @returns {boolean}
 */
export function chunkingModeAuto(gate, cfg, agentId) {
  const mode = cfg?.captureChunkingMode;
  if (mode === "automatisch") return gate ? gate.decision(agentId, "captureChunking") : true;
  return Boolean(gate) && gate.value(agentId, "captureChunkingMode", mode) === "automatisch";
}

/**
 * Ob die globale Decision-Modell-Wahl das Decision-Modell fuer die Capture-Aufteilung
 * zulaesst. Nur "aus" (decisionModel.provider "off" oder reminders.decider "parser")
 * schliesst es aus; "local", "custom" und "jev" lassen es zu, ein fehlender Wert auch.
 * Ob ein Schluessel oder eine Route da ist, prueft der Decision-Client.
 * @param {{decisionModel?: object, reminders?: {decider?: string}}} cfg Abgeleitete Config.
 * @returns {boolean}
 */
export function decisionModelAllowsJev(cfg) {
  return normalizeDecisionConfig(cfg).provider !== "off";
}
