// PLUR1BUS-Erlebnis: Hinweise, Stufenfrage und Schreibweg fuer /plur1bus start,
// /plur1bus state, den Startlog und das Dashboard.
//
// Nichts hier schreibt beim Start oder Update. Ein Bestand ohne
// experience.level bleibt "Ungewaehlt" und verhaelt sich wie bisher; nur eine
// Person waehlt, und nur ueber createExperienceSetupMutator.

import {
  EXPERIENCE_FEATURES,
  EXPERIENCE_LEVELS,
  LEVEL_INFO,
  applyExperiencePatch,
  buildExperiencePatch,
  guardedPathsIn,
  previewExperienceLevel,
} from "./experience-levels.js";
import { GUARDED_SETTING_IDS } from "../dashboard-settings.js";
import { getProcessSingleton } from "../process-singleton.js";
import { safeDebug } from "../safe-logging.js";

const PLUGIN_ID = "memory-lancedb-namespaced";
const isRecord = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const record = (v) => (isRecord(v) ? v : {});
const pick = (text, lang) => (lang === "de" ? text.de : text.en);

/**
 * Die Setup-Profile bleiben, wie sie sind (Enum nicht erweitert). Sie sind Alias
 * fuer die ersten zwei Stufen: safe = leicht, recommended = genau.
 */
export const SETUP_PROFILE_LEVEL_ALIASES = Object.freeze({ safe: "leicht", recommended: "genau" });

/** Beschriftung, die ein Stufenwechsel in setupProfile eintraegt, wenn es fehlt. */
export const LEVEL_SETUP_PROFILE = Object.freeze({
  leicht: "custom",
  genau: "custom",
  mitdenkend: "custom",
  komplett: "custom",
});

const LEVEL_WORDS = Object.freeze({
  leicht: "leicht", light: "leicht",
  genau: "genau", precise: "genau",
  mitdenkend: "mitdenkend", thoughtful: "mitdenkend",
  komplett: "komplett", complete: "komplett",
});

/**
 * Stufe aus einem getippten Wort (DE oder EN, Gross-/Kleinschreibung egal).
 * "safe" und "recommended" sind Profilnamen und ergeben hier nie eine Stufe.
 * @param {unknown} word Eingabe.
 * @returns {string|null} Stufen-ID oder null.
 */
export function parseExperienceLevelWord(word) {
  if (typeof word !== "string") return null;
  return LEVEL_WORDS[word.trim().normalize("NFC").toLowerCase()] ?? null;
}

const COST = Object.freeze({
  leicht: { de: "Kosten: nur Embeddings, keine LLM-Aufrufe.", en: "Cost: embeddings only, no LLM calls." },
  genau: { de: "Kosten: Embeddings, dazu Reranker und Anfrage-Verfeinerung bei jedem Abruf.", en: "Cost: embeddings, plus the reranker and query refinement on every recall." },
  mitdenkend: { de: "Kosten: wie Genau, dazu LLM-Aufrufe im Hintergrund (Zusammenführen, Verdichten, Stimmungen, Wichtiges, Kritisches).", en: "Cost: as Precise, plus background LLM calls (merging, condensing, moods, key knowledge, critical items)." },
  komplett: { de: "Kosten: wie Mitdenkend, dazu Skills, Persona, Afterthought und Obsidian-Reviews.", en: "Cost: as Thoughtful, plus skills, persona, afterthought and Obsidian reviews." },
});

/**
 * Die Stufen mit Name, Kurztext und Kostenzeile.
 * @param {"de"|"en"} lang Sprache.
 * @returns {string[]} Zeilen.
 */
export function renderLevelTable(lang = "en") {
  const lines = [];
  for (const level of EXPERIENCE_LEVELS) {
    const info = LEVEL_INFO[level];
    lines.push(`• ${pick(info.name, lang)} (${level}) — ${pick(info.tagline, lang)}`);
    lines.push(`  ${pick(COST[level], lang)}`);
  }
  return lines;
}

/**
 * Hinweis fuer einen Bestand ohne Stufe.
 * @param {"de"|"en"} lang Sprache.
 * @returns {string}
 */
export function renderUnchosenNotice(lang = "en") {
  return lang === "de"
    ? "Erlebnis: Ungewählt. Alles läuft wie bisher (entspricht Komplett); es wurde nichts umgestellt. Wähle eine Stufe mit /plur1bus start."
    : "Experience: unchosen. Everything runs as before (same as Complete); nothing was changed. Choose a level with /plur1bus start.";
}

/**
 * Eine Zeile zum Zustand der Stufe fuer einen Agenten.
 * @param {{state: string, level: string|null, source: string, nearest: string, deviations: unknown[]}} state Ergebnis von gate.state().
 * @param {"de"|"en"} lang Sprache.
 * @returns {string}
 */
export function renderExperienceLine(state, lang = "en") {
  if (!state || state.state === "unchosen") return renderUnchosenNotice(lang);
  const info = LEVEL_INFO[state.nearest] ?? LEVEL_INFO[state.level];
  const name = pick(info.name, lang);
  const where = { agent: lang === "de" ? "für diesen Agenten" : "for this agent", default: lang === "de" ? "Standard für Agenten" : "default for agents", global: lang === "de" ? "global" : "global" }[state.source] ?? state.source;
  if (state.state === "custom") {
    const n = state.deviations.length;
    return lang === "de"
      ? `Erlebnis: Eigene Auswahl (nächste Stufe ${name}, ${n} Abweichung${n === 1 ? "" : "en"}), ${where}.`
      : `Experience: custom (nearest level ${name}, ${n} deviation${n === 1 ? "" : "s"}), ${where}.`;
  }
  return `${lang === "de" ? "Erlebnis" : "Experience"}: ${name} (${where}) — ${pick(info.tagline, lang)}`;
}

/**
 * Ob die Installation neu ist: keine Stufe gewaehlt und nie ein Profil bestaetigt.
 * Aendert nichts am Verhalten; entscheidet nur, ob /plur1bus start fragt.
 * @param {object|null} raw Roh-Plugin-Config.
 * @returns {boolean}
 */
export function isNewInstallation(raw) {
  const cfg = record(raw);
  const exp = record(cfg.experience);
  const chosen = Boolean(exp.level) || Object.keys(record(exp.agents)).length > 0;
  return !chosen && !cfg.featuresConfirmedAt;
}

/** Umgebungsvariablen, an denen ein Chat-Schluessel erkennbar ist (nur Anwesenheit, nie der Wert). */
export const CHAT_KEY_ENV_NAMES = Object.freeze([
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY", "XAI_API_KEY", "DEEPSEEK_API_KEY", "GROQ_API_KEY",
]);

/**
 * Ob ein Chat-Schluessel erkennbar ist: ein eigener Direkt-Zugang einer Funktion
 * (Plugin-Config) oder eine uebliche Schluessel-Variable. Der Host verwaltet seine
 * Zugaenge selbst; was hier nicht erkennbar ist, zaehlt als nicht vorhanden, der
 * Vorschlag bleibt dann bei der sparsamen Stufe.
 * @param {Array<{kind?: string}|null|undefined>} routes Aufgeloeste LLM-Routen der Funktionen.
 * @param {Record<string, string|undefined>} env Umgebung.
 * @returns {boolean}
 */
export function detectChatKey(routes = [], env = {}) {
  if (routes.some((route) => route?.kind === "direct-override")) return true;
  return CHAT_KEY_ENV_NAMES.some((name) => typeof env[name] === "string" && env[name].trim() !== "");
}

/**
 * Vorschlag fuer eine neue Installation.
 * Ohne Chat- und Reranker-Schluessel: leicht. Mit mindestens einem: genau.
 * @param {{hasChatKey?: boolean, hasRerankerKey?: boolean}} facts Vorhandene Schluessel (nur Anwesenheit).
 * @returns {{level: string, reason: "no-keys"|"keys", rerankerMissing: boolean}}
 */
export function suggestExperienceLevel({ hasChatKey = false, hasRerankerKey = false } = {}) {
  if (!hasChatKey && !hasRerankerKey) return { level: "leicht", reason: "no-keys", rerankerMissing: false };
  return { level: "genau", reason: "keys", rerankerMissing: !hasRerankerKey };
}

/**
 * Die Stufenfrage fuer /plur1bus start.
 * @param {object} options Optionen.
 * @param {"de"|"en"} options.lang Sprache.
 * @param {{level: string, reason: string, rerankerMissing: boolean}} options.suggestion Ergebnis von suggestExperienceLevel.
 * @param {object} options.effectiveCfg Abgeleitete Config (fuer die Vorschau).
 * @param {{vault?: boolean, skillWorkshop?: boolean}} [options.capabilities] Voraussetzungen.
 * @returns {string[]} Zeilen.
 */
export function renderExperienceQuestion({ lang = "en", suggestion, effectiveCfg = {}, capabilities } = {}) {
  const de = lang === "de";
  const lines = [de ? "Wähle dein PLUR1BUS-Erlebnis:" : "Choose your PLUR1BUS experience:", ...renderLevelTable(lang), ""];
  const pickedName = pick(LEVEL_INFO[suggestion.level].name, lang);
  lines.push(suggestion.reason === "no-keys"
    ? (de ? `Vorschlag: ${pickedName}. Es wurde weder ein Chat- noch ein Reranker-Schlüssel gefunden, deshalb kostet nichts extra.`
      : `Suggestion: ${pickedName}. No chat or reranker key was found, so nothing costs extra.`)
    : (de ? `Vorschlag: ${pickedName}. Mindestens ein Schlüssel ist vorhanden; Kosten entstehen nur beim Abrufen.`
      : `Suggestion: ${pickedName}. At least one key is present; cost arises only when recalling.`));
  if (suggestion.rerankerMissing) {
    lines.push(de
      ? "Kein Reranker-Schlüssel gefunden: Der Reranker bleibt dann ohne Wirkung. Einen lokalen Reranker lädst du nur auf Wunsch (einmaliger Download): /plur1bus setup genau --local-reranker"
      : "No reranker key found: the reranker then has no effect. A local reranker is downloaded only on request (one-time download): /plur1bus setup precise --local-reranker");
  }
  lines.push(de ? "Wählen: /plur1bus setup leicht | genau | mitdenkend | komplett" : "Choose: /plur1bus setup light | precise | thoughtful | complete");
  lines.push(de ? "Die Wahl gilt sofort, ohne Neustart. Ein Agent kann später eine andere Stufe bekommen." : "The choice takes effect at once, without a restart. An agent can get a different level later.");
  const warnings = [];
  for (const level of EXPERIENCE_LEVELS) {
    const preview = previewExperienceLevel(effectiveCfg, level, null, { raw: {}, capabilities });
    for (const w of preview.warnings) warnings.push(`${pick(LEVEL_INFO[level].name, lang)}: ${pick(w.text, lang)}`);
  }
  if (warnings.length) lines.push("", de ? "Hinweise:" : "Notes:", ...warnings.map((w) => `- ${w}`));
  const unmeasured = EXPERIENCE_FEATURES.filter((f) => f.measured === false).map((f) => pick(f.text, lang));
  if (unmeasured.length) lines.push("", de ? `Ungemessen (schon in Leicht enthalten): ${unmeasured.join(", ")}.` : `Not yet measured (already in Light): ${unmeasured.join(", ")}.`);
  return lines;
}

const noticeKey = "plur1bus.experience.unchosen-log";

/**
 * Loggt den Hinweis "Ungewaehlt" hoechstens einmal je Prozess. Das Plugin
 * registriert sich beim Start aus zwei Modulkopien; ein Modul-Flag wuerde zweimal loggen.
 * @param {{info?: Function}|null} logger Logger.
 * @param {{level: Function}} gate Gate aus createExperienceGate.
 * @param {string} [agentId] Agent fuer die Abfrage.
 * @param {{key?: string}} [options] `key`: eigener Merker (Tests); Standard ein Merker je Prozess.
 * @returns {boolean} true, wenn geloggt wurde.
 */
export function logUnchosenOnce(logger, gate, agentId = "main", { key = "" } = {}) {
  let unchosen = false;
  try {
    unchosen = gate.level(agentId).source === "unset" && !gate.active();
  } catch (error) {
    safeDebug(logger, "experience-onboarding.log", error);
    return false;
  }
  if (!unchosen) return false;
  const flags = getProcessSingleton(`${noticeKey}${key}`, () => ({ logged: false }));
  if (flags.logged) return false;
  flags.logged = true;
  logger?.info?.(`memory-lancedb-namespaced: ${renderUnchosenNotice("en")}`);
  return true;
}

/**
 * Schlechtester Zustand ueber alle Agenten: "unchosen", sobald ein Agent keine Stufe hat,
 * sonst der Zustand des ersten Agenten ("main" ohne Agentenliste).
 * @param {{state: Function}} gate Gate aus createExperienceGate.
 * @param {string[]} agentIds Konfigurierte Agenten-IDs.
 * @returns {object} Ergebnis von gate.state().
 */
export function worstExperienceState(gate, agentIds) {
  const ids = Array.isArray(agentIds) && agentIds.length ? agentIds : ["main"];
  let first = null;
  for (const id of ids) {
    const s = gate.state(id);
    if (s?.state === "unchosen") return s;
    if (!first) first = s;
  }
  return first;
}

/**
 * Flache Darstellung fuer das Dashboard (kein Text mit Schluesseln, nur Zustand).
 * @param {{state: string, level: string|null, source: string, nearest: string, deviations: unknown[]}} state Ergebnis von gate.state().
 * @returns {{state: string, level: string|null, source: string, nearest: string, deviations: number, banner: null|{kind: "unchosen", text: {de: string, en: string}}}}
 */
export function projectExperience(state) {
  const s = state ?? { state: "unchosen", level: null, source: "unset", nearest: "komplett", deviations: [] };
  return {
    state: s.state,
    level: s.level,
    source: s.source,
    nearest: s.nearest,
    deviations: Array.isArray(s.deviations) ? s.deviations.length : 0,
    banner: s.state === "unchosen" ? { kind: "unchosen", text: { de: renderUnchosenNotice("de"), en: renderUnchosenNotice("en") } } : null,
  };
}

/**
 * Optionen fuer die Config-Mutatoren aus einem Host (runtime + logger). Haelt die
 * OpenClaw-API aus dem Engine-Code heraus.
 * @param {{runtime?: object, logger?: object}} host Host-Dienste.
 * @returns {{api: {runtime: object|undefined, logger: object|undefined}}}
 */
export function hostMutatorOptions(host) {
  return { api: { runtime: host?.runtime, logger: host?.logger } };
}

class Unchanged extends Error {}

/** Pfade, die der Setup-Schreibweg beruehrt. Keiner ist ein geschuetzter Schalter. */
export const SETUP_TOUCHED_PATHS = Object.freeze(["experience.level", "setupProfile", "featuresConfirmedAt"]);

/**
 * Schreibt die Stufenwahl der Einrichtung ueber OpenClaws serialisierten
 * Config-Writer: experience.level, dazu setupProfile (nur wenn leer, als Alias)
 * und featuresConfirmedAt (nur wenn leer). Keine Einzelschalter, kein Reranker.
 * `afterWrite.mode = "none"`: die Stufe wird zur Laufzeit gelesen.
 * @param {object} options Optionen.
 * @param {object} options.api Plugin-API (runtime.config.mutateConfigFile).
 * @param {(config: object) => unknown} options.validate Wirft bei Schema-Verstoss.
 * @param {(entry: object) => void} [options.audit] Audit-Senke.
 * @param {() => void} [options.onWritten] Nach dem Schreiben (Cache leeren).
 * @param {string[]} [options.touched] Beruehrte Pfade (Tests).
 * @param {string} [options.pluginId] Plugin-ID.
 * @returns {(request: {level: string, actor?: string, confirmedAt?: string}) => Promise<{level: string, previous: string, changed: boolean}>}
 */
export function createExperienceSetupMutator({ api, validate, audit, onWritten, touched = SETUP_TOUCHED_PATHS, pluginId = PLUGIN_ID } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") throw new Error("OpenClaw config mutation is unavailable");
  if (typeof validate !== "function") throw new Error("A config validator is required for the experience setup");
  const hits = guardedPathsIn({ features: touched.map((p) => ({ path: p.split(".") })), values: [] }, GUARDED_SETTING_IDS);
  if (hits.length) throw Object.assign(new Error(`Experience setup touches guarded settings: ${hits.join(", ")}`), { code: "guarded_path" });
  return async (request = {}) => {
    const level = typeof request.level === "string" ? request.level.normalize("NFC") : "";
    if (!EXPERIENCE_LEVELS.includes(level)) throw Object.assign(new Error("Invalid experience level"), { code: "denied_choice" });
    const patch = buildExperiencePatch(level, "global");
    const confirmedAt = request.confirmedAt || new Date().toISOString();
    let previous = "";
    let changed = false;
    try {
      await mutateConfigFile({
        afterWrite: { mode: "none", reason: "PLUR1BUS reads experience.* at run time" },
        mutate(draft) {
        const entry = draft?.plugins?.entries?.[pluginId];
        if (!isRecord(entry)) throw new Error("Active PLUR1BUS config entry is unavailable");
        const config = record(entry.config);
        previous = String(record(config.experience).level ?? "");
        let next = applyExperiencePatch(config, patch);
        if (!next.setupProfile) next = { ...next, setupProfile: LEVEL_SETUP_PROFILE[level] };
        if (!next.featuresConfirmedAt) next = { ...next, featuresConfirmedAt: confirmedAt };
        if (JSON.stringify(next) === JSON.stringify(config)) throw new Unchanged();
        validate(next); // wirft, bevor etwas zugewiesen ist
        entry.config = next;
        changed = true;
      },
    });
    } catch (error) {
      if (!(error instanceof Unchanged)) throw error;
    }
    if (changed) {
      try { onWritten?.(); } catch (error) { api?.logger?.warn?.(`experience cache refresh failed: ${String(error?.message || error)}`); }
      try {
        audit?.({ type: "experience.setup", scope: "global", level, previous, actor: request.actor ?? null, at: new Date().toISOString() });
      } catch (error) {
        api?.logger?.warn?.(`experience audit failed: ${String(error?.message || error)}`);
      }
    }
    return Object.freeze({ level, previous, changed });
  };
}
