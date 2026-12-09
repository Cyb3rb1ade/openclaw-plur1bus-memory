/**
 * /plur1bus level — Erlebnis-Stufe im Chat (7.26.0).
 *
 * Reine Funktionen: Argumente zerlegen, Uebersicht und Vorschau als Text,
 * Telegram-Knoepfe, Hinweis fuer /enable und /disable. Kein I/O, kein Zugriff
 * auf Config oder Store; die Bindung (Auth, Bestaetigung, Mutator) liegt in
 * adapter/openclaw/register-commands.js.
 */

import { t } from "../i18n.js";
import {
  DECISION_USES,
  EXPERIENCE_DEFAULT_ROW,
  EXPERIENCE_FEATURES,
  EXPERIENCE_LEVELS,
  LEVEL_INFO,
  applyExperiencePatch,
  buildExperiencePatch,
  classifyExperienceState,
  experienceFeature,
  previewExperienceLevel,
  resolveExperienceLevel,
} from "../setup/experience-levels.js";

/** Namespace der Telegram-Callback-Daten (`plurl:<y|n>:<nonce ohne Bindestriche>`). */
export const LEVEL_BUTTON_NAMESPACE = "plurl";

/** Telegram erlaubt hoechstens 64 Byte callback_data. */
const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;
const AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_SCOPES = new Set(["default", "global"]);
const UNSAFE_IDS = new Set(["__proto__", "prototype", "constructor"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX32_RE = /^[0-9a-f]{32}$/;

const LEVEL_ALIASES = Object.freeze({
  leicht: "leicht", light: "leicht",
  genau: "genau", precise: "genau",
  mitdenkend: "mitdenkend", thoughtful: "mitdenkend",
  komplett: "komplett", complete: "komplett",
});

/**
 * Stufen-ID zu einem Namen (DE/EN, Gross-/Kleinschreibung egal).
 * @param {unknown} value
 * @returns {string|null} leicht | genau | mitdenkend | komplett oder null.
 */
export function normalizeLevelName(value) {
  if (typeof value !== "string") return null;
  return LEVEL_ALIASES[value.normalize("NFC").trim().toLowerCase()] ?? null;
}

/**
 * Ist das eine ID, unter der eine eigene Wahl stehen darf?
 * @param {unknown} id
 * @returns {boolean} false fuer "default"/"global" (eigene Zeilen) und unsichere Namen.
 */
export function isChoosableAgentId(id) {
  return typeof id === "string" && AGENT_RE.test(id) && !RESERVED_SCOPES.has(id.toLowerCase()) && !UNSAFE_IDS.has(id);
}

/**
 * Zerlegt die Argumente nach `level`.
 * Gesetzt: `<stufe> [agent <id> | default | global]`, `agent <id> <stufe>`,
 * `default <stufe>`, `global <stufe>`; `reset [agent <id> | default | global]`;
 * `confirm <nonce>`, `cancel <nonce>`; leer/`status`/`list` = Uebersicht.
 * @param {string[]} tokens Tokens nach "level".
 * @returns {{kind: "overview"|"help"}
 *   | {kind: "confirm"|"cancel", nonce: string}
 *   | {kind: "set", level: string, scope: {type: "chat"|"agent"|"default"|"global", agentId?: string}}
 *   | {kind: "reset", scope: {type: "chat"|"agent"|"default"|"global", agentId?: string}}
 *   | {kind: "invalid", reason: string, id?: string}}
 */
export function parseLevelArgs(tokens) {
  const parts = (Array.isArray(tokens) ? tokens : []).map((p) => String(p).normalize("NFC"));
  if (parts.length === 0) return { kind: "overview" };
  const head = parts[0].toLowerCase();
  if (parts.length === 1 && ["status", "list", "overview", "uebersicht", "übersicht"].includes(head)) return { kind: "overview" };
  if (head === "help" || head === "hilfe" || head === "?") return { kind: "help" };
  if (head === "confirm" || head === "cancel") {
    if (parts.length !== 2 || !UUID_RE.test(parts[1])) return { kind: "invalid", reason: "nonce" };
    return { kind: head, nonce: parts[1].toLowerCase() };
  }
  const scopeOf = (rest) => {
    if (rest.length === 0) return { type: "chat" };
    const key = rest[0].toLowerCase();
    if (rest.length === 1 && key === "default") return { type: "default" };
    if (rest.length === 1 && key === "global") return { type: "global" };
    if (rest.length === 2 && key === "agent") {
      if (!isChoosableAgentId(rest[1])) return { type: "invalid", id: rest[1] };
      return { type: "agent", agentId: rest[1] };
    }
    return null;
  };
  const finish = (kind, level, rest) => {
    const scope = scopeOf(rest);
    if (!scope) return { kind: "invalid", reason: "scope" };
    if (scope.type === "invalid") return { kind: "invalid", reason: "agent", id: scope.id };
    return kind === "set" ? { kind, level, scope } : { kind, scope };
  };
  if (head === "reset" || head === "zuruecksetzen" || head === "zurücksetzen") return finish("reset", null, parts.slice(1));
  const first = normalizeLevelName(parts[0]);
  if (first) return finish("set", first, parts.slice(1));
  // "agent <id> <stufe>", "default <stufe>", "global <stufe>"
  const last = normalizeLevelName(parts[parts.length - 1]);
  if (last && parts.length >= 2) return finish("set", last, parts.slice(0, -1));
  return { kind: "invalid", reason: "level" };
}

/**
 * Mutator-Scope zu einem aufgeloesten Ziel.
 * @param {{type: string, agentId?: string}} scope
 * @param {string} chatAgentId Agent des aktuellen Chats.
 * @returns {{scope: string, agentId: string|null, type: string}|{error: "reserved_agent", id: string}}
 */
export function resolveLevelTarget(scope, chatAgentId) {
  if (scope.type === "default") return { scope: EXPERIENCE_DEFAULT_ROW, agentId: null, type: "default" };
  if (scope.type === "global") return { scope: "global", agentId: null, type: "global" };
  const id = scope.type === "agent" ? scope.agentId : chatAgentId;
  if (!isChoosableAgentId(id)) return { error: "reserved_agent", id: String(id ?? "") };
  return { scope: id, agentId: id, type: scope.type === "agent" ? "agent" : "chat" };
}

/**
 * Wert der Zeile, die der Scope in der Roh-Config hat.
 * @param {object} raw Roh-Plugin-Config.
 * @param {string} scope Mutator-Scope.
 * @returns {string} Stufe oder "".
 */
export function storedLevel(raw, scope) {
  const exp = raw && typeof raw === "object" ? raw.experience : null;
  if (!exp || typeof exp !== "object") return "";
  const value = scope === "global" ? exp.level : exp.agents?.[scope];
  return typeof value === "string" && EXPERIENCE_LEVELS.includes(value) ? value : "";
}

/**
 * @param {string} nonce UUID mit Bindestrichen.
 * @returns {string} 32 Hex-Zeichen.
 */
const compactNonce = (nonce) => nonce.replace(/-/g, "").toLowerCase();

/**
 * Callback-Daten eines Knopfes.
 * @param {"y"|"n"} action y = uebernehmen, n = abbrechen.
 * @param {string} nonce UUID.
 * @returns {string|null} null, wenn die Daten nicht in 64 Byte passen.
 */
export function levelButtonData(action, nonce) {
  const data = `${LEVEL_BUTTON_NAMESPACE}:${action}:${compactNonce(nonce)}`;
  return Buffer.byteLength(data, "utf8") <= TELEGRAM_CALLBACK_DATA_MAX_BYTES ? data : null;
}

/**
 * Zerlegt die Callback-Nutzlast (Teil nach dem Namespace).
 * @param {unknown} payload `y:<hex32>` oder `n:<hex32>`.
 * @returns {{accept: boolean, nonce: string}|null} nonce als UUID mit Bindestrichen.
 */
export function parseLevelButtonPayload(payload) {
  const parts = String(payload ?? "").split(":");
  if (parts.length !== 2 || !["y", "n"].includes(parts[0]) || !HEX32_RE.test(parts[1])) return null;
  const h = parts[1];
  return { accept: parts[0] === "y", nonce: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
}

/**
 * Telegram-Knoepfe einer Vorschau, als `channelData` fuer die Antwort.
 * @param {string} nonce UUID.
 * @param {{lang?: string}} [opts]
 * @returns {{telegram: {buttons: Array<Array<object>>}}|undefined} undefined, wenn die Daten zu lang waeren.
 */
export function levelButtonChannelData(nonce, { lang = "de" } = {}) {
  const yes = levelButtonData("y", nonce);
  const no = levelButtonData("n", nonce);
  if (!yes || !no) return undefined;
  return {
    telegram: {
      buttons: [[
        { text: t("plur1bus.level.button_confirm", { lang }), callback_data: yes, style: "success" },
        { text: t("plur1bus.level.button_cancel", { lang }), callback_data: no },
      ]],
    },
  };
}

const pick = (obj, lang) => (obj && (obj[lang] ?? obj.en)) || "";
const levelName = (level, lang) => pick(LEVEL_INFO[level]?.name, lang) || String(level);

function costOf(level) {
  const upto = EXPERIENCE_LEVELS.indexOf(level);
  let worst = "none";
  for (const f of EXPERIENCE_FEATURES) {
    if (EXPERIENCE_LEVELS.indexOf(f.minLevel) > upto) continue;
    if (f.cost === "background") return "background";
    if (f.cost === "per-recall") worst = "per-recall";
  }
  return worst;
}

function costText(level, lang) {
  const cost = costOf(level);
  if (cost === "background") return t("plur1bus.level.cost_background", { lang });
  if (cost === "per-recall") return t("plur1bus.level.cost_per_recall", { lang });
  return t("plur1bus.level.cost_none", { lang });
}

function featureNames(ids, lang) {
  return ids.map((id) => pick(experienceFeature(id)?.text, lang) || id).join(", ");
}

/**
 * Zustand eines Agenten als Zeile.
 * @param {object} state Ergebnis von classifyExperienceState.
 * @param {string} lang
 * @returns {string}
 */
export function describeLevelState(state, lang) {
  if (state.state === "level") {
    const sourceKey = state.source === "agent" ? "plur1bus.level.source_agent"
      : state.source === "default" ? "plur1bus.level.source_default"
        : "plur1bus.level.source_global";
    return t("plur1bus.level.state_level", { lang, vars: { name: levelName(state.level, lang), source: t(sourceKey, { lang }) } });
  }
  if (state.state === "custom") {
    return t("plur1bus.level.state_custom", { lang, vars: { name: levelName(state.nearest, lang), count: state.deviations.length } });
  }
  return t("plur1bus.level.state_unchosen", { lang, vars: { name: levelName(state.nearest, lang) } });
}

/**
 * Uebersicht: Stufen mit Kurztext und Kosten, aktive Stufe je Agent, Abweichungen.
 * @param {object} input
 * @param {object} input.raw Roh-Plugin-Config.
 * @param {object} input.effective Abgeleitete Config.
 * @param {string} input.agentId Agent des Chats.
 * @param {string[]} [input.agents] Weitere Agenten (bekannte plus mit eigener Zeile).
 * @param {boolean} [input.groupView] true: nur der aktuelle Agent, kein Agentenverzeichnis.
 * @param {string} [input.lang]
 * @returns {string}
 */
export function renderLevelOverview({ raw, effective, agentId, agents = [], groupView = false, lang = "de" }) {
  const lines = [t("plur1bus.level.header", { lang })];
  for (const level of EXPERIENCE_LEVELS) {
    lines.push(`• ${levelName(level, lang)} (${level}) — ${pick(LEVEL_INFO[level].tagline, lang)} [${costText(level, lang)}]`);
  }
  lines.push("");
  const stateOf = (id) => classifyExperienceState(effective, id, { raw });
  const current = stateOf(agentId);
  lines.push(`${t("plur1bus.level.active_for", { lang, vars: { agent: agentId } })} ${describeLevelState(current, lang)}`);
  const shown = current.deviations.slice(0, 6);
  if (current.state === "custom" && shown.length) {
    lines.push(t("plur1bus.level.deviations", { lang, vars: { list: featureNames(shown.map((d) => d.feature), lang) } }));
  }
  if (!groupView) {
    const others = [...new Set(agents)].filter((id) => id !== agentId && isChoosableAgentId(id)).sort();
    if (others.length) {
      lines.push("", t("plur1bus.level.agents_header", { lang }));
      for (const id of others) lines.push(`• ${id}: ${describeLevelState(stateOf(id), lang)}`);
    }
    const none = t("plur1bus.level.none", { lang });
    const def = storedLevel(raw, EXPERIENCE_DEFAULT_ROW);
    const global = storedLevel(raw, "global");
    lines.push("", t("plur1bus.level.rows", { lang, vars: { def: def ? levelName(def, lang) : none, global: global ? levelName(global, lang) : none } }));
  } else {
    lines.push("", t("plur1bus.level.group_view", { lang }));
  }
  if (!resolveExperienceLevel(raw, agentId).level) lines.push("", t("plur1bus.level.unchosen_banner", { lang }));
  lines.push("", t("plur1bus.level.usage", { lang }));
  return lines.join("\n");
}

/**
 * Bezeichnung des Scopes.
 * @param {{scope: string, type: string, agentId: string|null}} target
 * @param {string} lang
 * @returns {string}
 */
export function describeLevelScope(target, lang) {
  if (target.type === "default") return t("plur1bus.level.scope_default", { lang });
  if (target.type === "global") return t("plur1bus.level.scope_global", { lang });
  return t("plur1bus.level.scope_agent", { lang, vars: { id: target.agentId } });
}

/**
 * Vorschau eines Wechsels (oder Zuruecksetzens). Schreibt nichts.
 * @param {object} input
 * @param {object} input.raw Roh-Plugin-Config.
 * @param {object} input.effective Abgeleitete Config.
 * @param {{scope: string, type: string, agentId: string|null}} input.target
 * @param {string} input.level Zielstufe, "" = zuruecksetzen.
 * @param {string} input.agentId Agent, fuer den die Vorschau gilt (Chat-Agent bei default/global).
 * @param {string} [input.lang]
 * @returns {string}
 */
export function renderLevelPreview({ raw, effective, target, level, agentId, lang = "de" }) {
  const scopeText = describeLevelScope(target, lang);
  const before = storedLevel(raw, target.scope);
  const previous = before ? t("plur1bus.level.previous_was", { lang, vars: { level: levelName(before, lang) } }) : t("plur1bus.level.previous_none", { lang });
  const subject = target.agentId ?? agentId;
  if (!level) {
    const next = applyExperiencePatch(raw, buildExperiencePatch("", target.scope));
    const resolved = resolveExperienceLevel(next, subject);
    const after = resolved.level ? levelName(resolved.level, lang) : t("plur1bus.level.after_unchosen", { lang });
    return t("plur1bus.level.preview_reset", { lang, vars: { scope: scopeText, previous, after } });
  }
  const lines = [t("plur1bus.level.preview_set", { lang, vars: { scope: scopeText, level: levelName(level, lang), previous } })];
  lines.push(`${pick(LEVEL_INFO[level].tagline, lang)} [${costText(level, lang)}]`);
  const preview = previewExperienceLevel(effective, level, subject, { raw });
  if (preview.on.length) lines.push(t("plur1bus.level.preview_on", { lang, vars: { list: featureNames(preview.on, lang) } }));
  if (preview.off.length) lines.push(t("plur1bus.level.preview_off", { lang, vars: { list: featureNames(preview.off, lang) } }));
  lines.push(t("plur1bus.level.preview_same", { lang, vars: { count: preview.unchanged.length } }));
  if (preview.warnings.length) {
    lines.push(t("plur1bus.level.preview_warn", { lang, vars: { list: preview.warnings.map((w) => pick(w.text, lang)).join(" ") } }));
  }
  const uses = Object.entries(preview.decision).filter(([, on]) => on).map(([use]) => pick(DECISION_USES[use]?.text, lang) || use);
  lines.push(t("plur1bus.level.preview_decision", { lang, vars: { list: uses.length ? uses.join(", ") : t("plur1bus.level.preview_nothing", { lang }) } }));
  lines.push(t("plur1bus.level.preview_note", { lang }));
  return lines.join("\n");
}

/**
 * Hinweis fuer die Antwort auf /enable und /disable: weicht der Schalter von
 * der Stufe des Agenten ab? Vergleich ueber den Config-Pfad, nie ueber den
 * Namen (kritischPush und vaultSync sind Aliase).
 * @param {object} input
 * @param {object} input.raw Roh-Plugin-Config (mit `experience`).
 * @param {string|null} input.agentId Agent des Chats.
 * @param {string[]|undefined} input.configPath Vollpfad aus FEATURE_WHITELIST (plugins.entries.<id>.config.…).
 * @param {boolean} input.enable Was der Befehl setzt.
 * @param {string} [input.lang]
 * @returns {string} Leer, wenn keine Stufe gilt oder der Schalter zur Stufe passt.
 */
export function featureLevelNote({ raw, agentId, configPath, enable, lang = "de" }) {
  if (!Array.isArray(configPath) || configPath.length <= 4) return "";
  const dotted = configPath.slice(4).join(".");
  const feature = EXPERIENCE_FEATURES.find((f) => f.path.join(".") === dotted || f.fallbackPath?.join(".") === dotted);
  if (!feature) return "";
  const exp = raw && typeof raw === "object" ? raw.experience : null;
  const source = feature.perAgent ? raw : { experience: { ...(exp && typeof exp === "object" ? exp : {}), agents: {} } };
  const { level } = resolveExperienceLevel(source, feature.perAgent ? agentId : null);
  if (!level) return "";
  const expected = EXPERIENCE_LEVELS.indexOf(level) >= EXPERIENCE_LEVELS.indexOf(feature.minLevel);
  if (enable === expected) return "";
  const name = levelName(level, lang);
  if (enable) return t("plur1bus.level.above_level", { lang, vars: { feature: pick(feature.text, lang), level: name } });
  return t("plur1bus.level.deviates", { lang, vars: { level: name } });
}

/**
 * Zeile fuer /plur1bus start und /state.
 * @param {object} input
 * @param {object} input.raw Roh-Plugin-Config.
 * @param {object} input.effective Abgeleitete Config.
 * @param {string} input.agentId
 * @param {string} [input.lang]
 * @returns {string}
 */
export function renderLevelStateLine({ raw, effective, agentId, lang = "de" }) {
  const state = classifyExperienceState(effective, agentId, { raw });
  const lines = [t("plur1bus.level.start_hint", { lang, vars: { agent: agentId, state: describeLevelState(state, lang) } })];
  if (state.state === "unchosen") lines.push(t("plur1bus.level.unchosen_banner", { lang }));
  return lines.join("\n");
}

const CHAT_KEY_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "XAI_API_KEY", "MOONSHOT_API_KEY"];

/**
 * Grobe Erkennung eines Chat-Schluessels (nur Vorhandensein, nie der Wert).
 * @param {Record<string, string|undefined>} env
 * @returns {boolean}
 */
export function detectChatKey(env = {}) {
  return CHAT_KEY_ENV.some((name) => typeof env[name] === "string" && env[name].trim() !== "");
}

/**
 * Vorschlag fuer eine neue Installation: ohne Chat- und Reranker-Schluessel
 * die leichte Stufe, sonst die genaue.
 * @param {{hasChatKey: boolean, hasRerankerKey: boolean}} keys
 * @param {string} [lang]
 * @returns {{level: string, text: string}}
 */
export function renderLevelSuggestion({ hasChatKey, hasRerankerKey }, lang = "de") {
  const noKeys = !hasChatKey && !hasRerankerKey;
  const level = noKeys ? "leicht" : hasChatKey ? "mitdenkend" : "genau";
  return {
    level,
    text: t("plur1bus.level.start_ask", {
      lang,
      vars: { suggest: `${levelName(level, lang)} (${level})`, why: noKeys ? t("plur1bus.level.start_why_nokeys", { lang }) : "" },
    }),
  };
}
