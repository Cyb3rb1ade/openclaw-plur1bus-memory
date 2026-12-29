/**
 * lib/setup/skill-default.js — S-5, "PLUR1BUS leads" (7.27.0).
 *
 * The default is two explicit values: the OpenClaw Skill Workshop mode `propose`
 * (`plugins.entries.skill-workshop.config.autonomous.mode`) and the optional skill
 * sync (`skillMiner.hostSync.enabled = true`). The schema default of hostSync stays
 * `false`; the plugin never writes either value by itself. A write happens only
 * through `createSkillDefaultMutator`, called by a user action (dashboard button,
 * confirmed chat command).
 *
 * This module is pure: no host handle, no `api`, no import of the sync module.
 * Everything that touches the host receives it as a parameter.
 */

import { mkdirSync, readFileSync } from "node:fs";

import { atomicJsonUpdate } from "../atomic-json.js";
import { describeError } from "../log-redact.js";
import { resolveInside } from "../sql-safety.js";

export const SKILL_WORKSHOP_PLUGIN_ID = "skill-workshop";
export const SKILL_DEFAULT_MODE = "propose";
export const SKILL_DEFAULT_NOTICE_FILE = "skill-default-notice.json";
export const SKILL_DEFAULT_RESTART_REASON = "PLUR1BUS skill default: Skill Workshop mode propose and skill sync on";

const VALID_MODES = new Set(["auto", "off", "propose"]);

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * The mode the host really runs, for display and the notices. Mirrors the host's own resolution: only
 * `plugins.entries["skill-workshop"].config.autonomous.mode` counts; a disabled entry is `off`; no entry or an invalid value
 * is `auto`. The legacy `skills.workshop` key is ignored by the host and reported only as `legacyIgnored`.
 * @param {object|null} hostCfg Host config, or null without a config handle.
 * @returns {{mode: "auto"|"off"|"propose"|"unknown", source: "config"|"default"|"invalid"|"disabled"|"unknown", legacyIgnored?: string}}
 */
export function resolveHostSkillWorkshopState(hostCfg) {
  if (!isRecord(hostCfg)) return { mode: "unknown", source: "unknown" };
  const entry = hostCfg.plugins?.entries?.[SKILL_WORKSHOP_PLUGIN_ID];
  const legacy = hostCfg.skills?.workshop?.autonomous?.mode;
  const legacyIgnored = typeof legacy === "string" && legacy ? { legacyIgnored: VALID_MODES.has(legacy) ? legacy : "invalid" } : {};
  if (entry?.enabled === false) return { mode: "off", source: "disabled", ...legacyIgnored };
  const raw = entry?.config?.autonomous?.mode;
  if (VALID_MODES.has(raw)) return { mode: raw, source: "config", ...legacyIgnored };
  return { mode: "auto", source: raw === undefined || raw === null ? "default" : "invalid", ...legacyIgnored };
}

/**
 * Why the host will not load the Skill Workshop plugin at all, from the plugin policy lists (measured on OpenClaw 2026.12.4).
 * @param {object|null} hostCfg Host config.
 * @returns {"plugins-disabled"|"plugin-denied"|"not-in-allowlist"|null}
 */
export function workshopPluginBlocked(hostCfg) {
  const plugins = hostCfg?.plugins;
  if (!isRecord(plugins)) return null;
  if (plugins.enabled === false) return "plugins-disabled";
  if (Array.isArray(plugins.deny) && plugins.deny.includes(SKILL_WORKSHOP_PLUGIN_ID)) return "plugin-denied";
  if (Array.isArray(plugins.allow) && plugins.allow.length > 0 && !plugins.allow.includes(SKILL_WORKSHOP_PLUGIN_ID)) return "not-in-allowlist";
  return null;
}

const NOTICE_TEXTS = Object.freeze({
  en: Object.freeze({
    "skill-curator-auto": "The OpenClaw Skill Workshop runs in auto mode. Its curator archives skills that were not used for 30 days. Without skill sync PLUR1BUS does not see that. To let PLUR1BUS lead, run `/plur1bus setup skills` (or `openclaw config set plugins.entries.skill-workshop.config.autonomous.mode propose`, then restart the Gateway).",
    "skill-sync-off": "Skill Workshop proposes, but skill sync is off. To finish: `/plur1bus setup skills` (sets skill sync).",
  }),
  de: Object.freeze({
    "skill-curator-auto": "Der OpenClaw Skill Workshop läuft im Modus auto. Sein Kurator archiviert Skills, die 30 Tage nicht benutzt wurden. Ohne Skill-Gleichlauf sieht PLUR1BUS das nicht. Damit PLUR1BUS führt: `/plur1bus setup skills` ausführen (oder `openclaw config set plugins.entries.skill-workshop.config.autonomous.mode propose` und danach den Gateway neu starten).",
    "skill-sync-off": "Der Skill Workshop schlägt nur vor, aber der Skill-Gleichlauf ist aus. Zum Abschluss: `/plur1bus setup skills` (schaltet den Skill-Gleichlauf ein).",
  }),
});

/**
 * Canonical notice text (the dashboard carries its own translation of the same sentences, tested for equality in English).
 * @param {"skill-curator-auto"|"skill-sync-off"} code Notice code.
 * @param {"en"|"de"} [lang] Language.
 * @returns {string}
 */
export function skillCuratorNoticeText(code, lang = "en") {
  const table = NOTICE_TEXTS[lang === "de" ? "de" : "en"];
  return Object.hasOwn(table, code) ? table[code] : "";
}

/**
 * The note about the Workshop curator and the skill sync. Changes nothing.
 * @param {object} input
 * @param {string} input.mode Effective host mode ("auto", "propose", "off", "unknown").
 * @param {string} [input.source] Where the mode comes from (see resolveHostSkillWorkshopState).
 * @param {boolean} [input.minerEnabled] `skillMiner.enabled !== false`.
 * @param {boolean} [input.hostSync] `skillMiner.hostSync.enabled === true`.
 * @param {boolean} [input.supportsHostSync] The plugin knows the sync option (always true in the code that ships it).
 * @param {string|null} [input.blocked] Reason the host does not load the Workshop plugin.
 * @param {boolean} [input.dismissed] The button was dismissed; the line stays, the button goes.
 * @returns {{code: "skill-curator-auto"|"skill-sync-off", offer: boolean}|null}
 */
export function skillCuratorNotice({ mode, source = "config", minerEnabled = true, hostSync = false, supportsHostSync = true, blocked = null, dismissed = false } = {}) {
  if (blocked) return null;
  if (mode === "auto" && minerEnabled !== false) {
    const offer = !dismissed && !hostSync && (source === "default" || source === "config");
    return { code: "skill-curator-auto", offer };
  }
  if (mode === "propose" && hostSync !== true && supportsHostSync !== false) {
    return { code: "skill-sync-off", offer: !dismissed };
  }
  return null;
}

const SOURCE_TEXTS = Object.freeze({
  en: Object.freeze({ config: "set in config", default: "not set, host default", invalid: "invalid value, the host uses auto", disabled: "plugin disabled", unknown: "host config not readable" }),
  de: Object.freeze({ config: "in der Config gesetzt", default: "nicht gesetzt, Vorgabe des Hosts", invalid: "ungültiger Wert, der Host nimmt auto", disabled: "Plugin deaktiviert", unknown: "Host-Config nicht lesbar" }),
});

/**
 * One line for chat: the effective mode with its source in parentheses.
 * @param {{mode: string, source: string}} state Result of resolveHostSkillWorkshopState.
 * @param {"en"|"de"} [lang] Language.
 * @returns {string}
 */
export function describeHostSkillWorkshopState(state, lang = "en") {
  const table = SOURCE_TEXTS[lang === "de" ? "de" : "en"];
  const mode = state?.mode && state.mode !== "unknown" ? state.mode : (lang === "de" ? "unbekannt" : "unknown");
  const source = table[state?.source] || table.unknown;
  return `${mode} (${source})`;
}

class Unchanged extends Error {
  constructor(reason) {
    super(`nothing to do: ${reason}`);
    this.reason = reason;
  }
}

const isConflict = (error) => error?.name === "ConfigMutationConflictError";
const without = (object, key) => {
  const { [key]: _removed, ...rest } = object;
  return rest;
};
const isEmpty = (value) => isRecord(value) && Object.keys(value).length === 0;

function observe(draft, pluginId) {
  const state = resolveHostSkillWorkshopState(draft);
  const hostSync = draft?.plugins?.entries?.[pluginId]?.config?.skillMiner?.hostSync?.enabled === true;
  return { mode: state.mode, source: state.source, hostSync };
}

/** Both default values set: mode `propose` and `hostSync.enabled`. */
function applyDefault(draft, pluginId, validate) {
  const entries = draft.plugins.entries;
  const pluginEntry = entries[pluginId];
  const before = observe(draft, pluginId);
  const blocked = workshopPluginBlocked(draft);
  if (blocked) throw new Unchanged(blocked);
  if (before.mode === "off") throw new Unchanged("mode-off");
  if (before.mode === "unknown") throw new Unchanged("unreadable");
  const needsMode = before.mode === "auto";
  const needsSync = before.hostSync !== true;
  if (!needsMode && !needsSync) throw new Unchanged("already-set");
  const config = isRecord(pluginEntry.config) ? pluginEntry.config : {};
  let nextConfig = config;
  if (needsSync) {
    const miner = isRecord(config.skillMiner) ? config.skillMiner : {};
    const sync = isRecord(miner.hostSync) ? miner.hostSync : {};
    nextConfig = { ...config, skillMiner: { ...miner, hostSync: { ...sync, enabled: true } } };
  }
  if (typeof validate === "function") validate(nextConfig);
  if (nextConfig !== config) pluginEntry.config = nextConfig;
  if (needsMode) {
    const current = isRecord(entries[SKILL_WORKSHOP_PLUGIN_ID]) ? entries[SKILL_WORKSHOP_PLUGIN_ID] : {};
    const workshopConfig = isRecord(current.config) ? current.config : {};
    const autonomous = isRecord(workshopConfig.autonomous) ? workshopConfig.autonomous : {};
    entries[SKILL_WORKSHOP_PLUGIN_ID] = { ...current, config: { ...workshopConfig, autonomous: { ...autonomous, mode: SKILL_DEFAULT_MODE } } };
  }
  return { before, after: observe(draft, pluginId) };
}

/** Back to "not set": both keys deleted, and the containers that thereby became empty. */
function revertDefault(draft, pluginId) {
  const entries = draft.plugins.entries;
  const before = observe(draft, pluginId);
  const pluginEntry = entries[pluginId];
  const config = isRecord(pluginEntry.config) ? pluginEntry.config : {};
  const miner = isRecord(config.skillMiner) ? config.skillMiner : null;
  const sync = miner && isRecord(miner.hostSync) ? miner.hostSync : null;
  const workshop = isRecord(entries[SKILL_WORKSHOP_PLUGIN_ID]) ? entries[SKILL_WORKSHOP_PLUGIN_ID] : null;
  const workshopConfig = workshop && isRecord(workshop.config) ? workshop.config : null;
  const autonomous = workshopConfig && isRecord(workshopConfig.autonomous) ? workshopConfig.autonomous : null;
  const hasSync = Boolean(sync) && Object.hasOwn(sync, "enabled");
  // An explicit off was the owner's own choice (apply refuses to write it), so revert leaves it: deleting it would switch the curator to auto.
  const hasMode = Boolean(autonomous) && Object.hasOwn(autonomous, "mode") && autonomous.mode !== "off";
  if (!hasSync && !hasMode) throw new Unchanged("not-set");
  if (hasSync) {
    const nextSync = without(sync, "enabled");
    const nextMiner = isEmpty(nextSync) ? without(miner, "hostSync") : { ...miner, hostSync: nextSync };
    const nextConfig = isEmpty(nextMiner) ? without(config, "skillMiner") : { ...config, skillMiner: nextMiner };
    pluginEntry.config = nextConfig;
  }
  if (hasMode) {
    const nextAutonomous = without(autonomous, "mode");
    const nextWorkshopConfig = isEmpty(nextAutonomous) ? without(workshopConfig, "autonomous") : { ...workshopConfig, autonomous: nextAutonomous };
    const nextWorkshop = isEmpty(nextWorkshopConfig) ? without(workshop, "config") : { ...workshop, config: nextWorkshopConfig };
    if (isEmpty(nextWorkshop)) delete entries[SKILL_WORKSHOP_PLUGIN_ID];
    else entries[SKILL_WORKSHOP_PLUGIN_ID] = nextWorkshop;
  }
  return { before, after: observe(draft, pluginId) };
}

/**
 * Create the one writer of the S-5 default values. Both the dashboard button and the confirmed chat command call it, so the
 * single-flight guard, the conflict rule and the audit entry are shared. Writes exactly `autonomous.mode` and
 * `skillMiner.hostSync.enabled` in one `mutateConfigFile` call; a restart (not a hot reload) is requested because the
 * plugin replacement of a hot reload has dropped crons before.
 * @param {object} options
 * @param {Function} options.mutateConfigFile The host's `runtime.config.mutateConfigFile`.
 * @param {string} [options.pluginId] PLUR1BUS plugin id.
 * @param {(config: object) => unknown} [options.validate] Throws on an invalid PLUR1BUS plugin config.
 * @param {(entry: object) => void} [options.audit] Audit sink (before/after, actor).
 * @param {{warn?: Function}} [options.logger] Logger.
 * @returns {(request: {action: "apply"|"revert", authorized?: boolean, actor?: string, via?: string}) => Promise<{code: string, reason?: string, before?: object, after?: object}>}
 */
export function createSkillDefaultMutator({ mutateConfigFile, pluginId = "memory-lancedb-namespaced", validate, audit, logger } = {}) {
  if (typeof mutateConfigFile !== "function") throw new Error("OpenClaw mutateConfigFile capability is required for the skill default");
  let inFlight = false;
  return async (request = {}) => {
    const action = request.action === "revert" ? "revert" : "apply";
    if (request.authorized !== true) return { code: "forbidden" };
    if (inFlight) return { code: "in-progress" };
    inFlight = true;
    try {
      let outcome = null;
      let hostResult = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          hostResult = await mutateConfigFile({
            afterWrite: { mode: "restart", reason: SKILL_DEFAULT_RESTART_REASON },
            mutate(draft) {
              const entry = draft?.plugins?.entries?.[pluginId];
              if (!isRecord(entry)) throw new Error("active PLUR1BUS config entry is unavailable");
              outcome = action === "apply" ? applyDefault(draft, pluginId, validate) : revertDefault(draft, pluginId);
            },
          });
          break;
        } catch (error) {
          if (error instanceof Unchanged) return { code: "nothing-to-do", reason: error.reason };
          if (isConflict(error)) {
            if (attempt === 0) continue;
            return { code: "conflict" };
          }
          throw error;
        }
      }
      const restart = hostResult?.followUp?.mode === "restart";
      const code = restart ? "restart-announced" : "applied";
      try {
        audit?.({ op: `skill.default.${action}`, actor: request.actor ?? null, via: request.via ?? null, before: outcome?.before, after: outcome?.after, code, at: new Date().toISOString() });
      } catch (error) {
        logger?.warn?.(`memory-lancedb-namespaced: skill default audit failed: ${describeError(error)}`);
      }
      return { code, before: outcome?.before, after: outcome?.after };
    } finally {
      inFlight = false;
    }
  };
}

/**
 * Read the dismissal of the dashboard button. Missing, damaged or foreign-schema files count as not dismissed.
 * @param {string} baseDbPath Plugin data directory.
 * @returns {{schema: 1, dismissedAt: string, dismissedBy: string, forVersion: string}|null}
 */
export function readSkillDefaultDismissal(baseDbPath) {
  if (!baseDbPath || typeof baseDbPath !== "string") return null;
  try {
    const value = JSON.parse(readFileSync(resolveInside(baseDbPath, SKILL_DEFAULT_NOTICE_FILE), "utf8"));
    return value?.schema === 1 && typeof value.dismissedAt === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Remember "do not show again". Installation-wide, atomic, mode 0600; touches no config.
 * @param {string} baseDbPath Plugin data directory.
 * @param {{by: string, version: string}} who Actor and plugin version.
 * @returns {Promise<void>}
 */
export async function writeSkillDefaultDismissal(baseDbPath, { by, version } = {}) {
  if (!baseDbPath || typeof baseDbPath !== "string") throw new Error("a plugin data directory is required");
  mkdirSync(baseDbPath, { recursive: true, mode: 0o700 });
  const file = resolveInside(baseDbPath, SKILL_DEFAULT_NOTICE_FILE);
  await atomicJsonUpdate(file, () => ({
    schema: 1,
    dismissedAt: new Date().toISOString(),
    dismissedBy: String(by ?? "unknown").slice(0, 120),
    forVersion: String(version ?? "").slice(0, 40),
  }), { mode: 0o600 });
}

/* --------------------------------------------------------------------------
 * Chat texts of `/plur1bus setup skills` (English and German; no i18n dictionary entries, the texts live with the feature)
 * -------------------------------------------------------------------------- */

const WORKSHOP_MODE_KEY = "plugins.entries.skill-workshop.config.autonomous.mode";
const HOST_SYNC_KEY = "plugins.entries.memory-lancedb-namespaced.config.skillMiner.hostSync.enabled";

/** Whether `skillMiner.hostSync.enabled` is true in the host config (live value, not the construction-time one). */
export function readHostSyncEnabled(hostCfg, pluginId = "memory-lancedb-namespaced") {
  return hostCfg?.plugins?.entries?.[pluginId]?.config?.skillMiner?.hostSync?.enabled === true;
}

const CHAT = Object.freeze({
  en: Object.freeze({
    statusHead: "Skill default (PLUR1BUS leads)",
    mode: "Skill Workshop mode",
    sync: "Skill sync",
    on: "on",
    off: "off",
    unreadable: "The host config is not readable here, so nothing can be shown or changed.",
    blocked: "The host does not load the Skill Workshop plugin (plugins policy), so there is nothing to change here.",
    modeOff: "The Skill Workshop is switched off or the mode is an explicit off. That is left untouched.",
    nothing: "Nothing to change: the mode and the skill sync already match the default.",
    revertNothing: "Nothing to revert: neither key is set.",
    previewHead: "Skill default: PLUR1BUS leads",
    revertHead: "Revert the skill default",
    deleted: "deleted",
    unchanged: "unchanged",
    effect: "The OpenClaw curator will no longer archive skills on its own.",
    revertEffect: "Without the mode key the host runs its default mode auto again (the curator archives skills unused for 30 days). Without the sync key the skill sync is off.",
    restart: "Applying restarts the Gateway; it is unreachable for a few minutes (about 2 on a small setup, up to 8 on a large one) and a reply that is still running is awaited first.",
    undo: "Undo: /plur1bus setup skills revert",
    confirm: (nonce) => `Confirm: /plur1bus skills confirm ${nonce} (valid for 10 minutes)`,
    cron: "This command only runs from a chat turn typed by a person.",
    unavailable: "This host cannot write the config from the plugin, so nothing can be changed here.",
    saved: "Saved. The Gateway restarts to apply it and is unreachable for a few minutes (about 2 on a small setup, up to 8 on a large one); a reply that is still running is awaited first.",
    savedNoRestart: "Saved.",
    conflict: "The config was changed by someone else at the same moment. Nothing was written; try again.",
    inProgress: "The change is already running. Wait a moment.",
    forbidden: "Not allowed.",
    failed: "The change did not go through. Nothing was altered; see the gateway log.",
    notice: "Note",
    dismissed: "The dashboard button was dismissed; the note stays.",
  }),
  de: Object.freeze({
    statusHead: "Skill-Standard (PLUR1BUS führt)",
    mode: "Skill-Workshop-Modus",
    sync: "Skill-Gleichlauf",
    on: "an",
    off: "aus",
    unreadable: "Die Host-Config ist hier nicht lesbar, deshalb lässt sich nichts anzeigen oder ändern.",
    blocked: "Der Host lädt das Skill-Workshop-Plugin nicht (Plugin-Richtlinie), deshalb gibt es hier nichts zu ändern.",
    modeOff: "Der Skill Workshop ist ausgeschaltet oder der Modus steht ausdrücklich auf off. Das bleibt unberührt.",
    nothing: "Nichts zu ändern: Modus und Skill-Gleichlauf entsprechen schon dem Standard.",
    revertNothing: "Nichts zurückzusetzen: keiner der beiden Schlüssel ist gesetzt.",
    previewHead: "Skill-Standard: PLUR1BUS führt",
    revertHead: "Skill-Standard zurücksetzen",
    deleted: "gelöscht",
    unchanged: "unverändert",
    effect: "Der OpenClaw-Kurator archiviert Skills dann nicht mehr von sich aus.",
    revertEffect: "Ohne den Modus-Schlüssel läuft der Host wieder im Standardmodus auto (der Kurator archiviert Skills, die 30 Tage ungenutzt sind). Ohne den Sync-Schlüssel ist der Skill-Gleichlauf aus.",
    restart: "Beim Übernehmen startet der Gateway neu und ist einige Minuten nicht erreichbar (kleine Installation etwa 2, große bis zu 8); eine noch laufende Antwort wird zuvor abgewartet.",
    undo: "Rückgängig: /plur1bus setup skills revert",
    confirm: (nonce) => `Bestätigen: /plur1bus skills confirm ${nonce} (10 Minuten gültig)`,
    cron: "Dieser Befehl läuft nur in einem Chat-Zug, den eine Person getippt hat.",
    unavailable: "Dieser Host lässt das Schreiben der Config durch das Plugin nicht zu, deshalb lässt sich hier nichts ändern.",
    saved: "Gespeichert. Der Gateway startet dazu neu und ist einige Minuten nicht erreichbar (kleine Installation etwa 2, große bis zu 8); eine noch laufende Antwort wird zuvor abgewartet.",
    savedNoRestart: "Gespeichert.",
    conflict: "Die Config wurde im selben Moment von anderer Seite geändert. Es wurde nichts geschrieben; versuche es erneut.",
    inProgress: "Die Änderung läuft bereits. Warte einen Moment.",
    forbidden: "Nicht erlaubt.",
    failed: "Die Änderung wurde nicht übernommen. Es wurde nichts verändert; siehe Gateway-Log.",
    notice: "Hinweis",
    dismissed: "Der Dashboard-Knopf wurde ausgeblendet; der Hinweis bleibt.",
  }),
});

/** Chat texts of the skill default in one language. */
export function skillDefaultChatTexts(lang = "en") {
  return CHAT[lang === "de" ? "de" : "en"];
}

/**
 * One-line status for `/plur1bus status` and `/state`: the effective mode with its source and the sync switch.
 * @param {{mode: string, source: string}} state Result of resolveHostSkillWorkshopState.
 * @param {boolean} hostSync Skill sync switch.
 * @param {"en"|"de"} [lang] Language.
 * @returns {string}
 */
export function skillDefaultStatusLine(state, hostSync, lang = "en") {
  const text = skillDefaultChatTexts(lang);
  return `${text.mode}: ${describeHostSkillWorkshopState(state, lang)} · ${text.sync}: ${hostSync ? text.on : text.off}`;
}

/**
 * The `/plur1bus setup skills status` answer (no write).
 * @param {object} input
 * @param {{mode: string, source: string}} input.state Effective Workshop state.
 * @param {boolean} input.hostSync Skill sync switch.
 * @param {boolean} input.minerEnabled `skillMiner.enabled !== false`.
 * @param {string|null} input.blocked Why the host does not load the Workshop plugin.
 * @param {boolean} input.dismissed The dashboard button was dismissed.
 * @param {"en"|"de"} [lang] Language.
 * @returns {string}
 */
export function renderSkillDefaultStatus({ state, hostSync, minerEnabled = true, blocked = null, dismissed = false }, lang = "en") {
  const text = skillDefaultChatTexts(lang);
  const lines = [text.statusHead, skillDefaultStatusLine(state, hostSync, lang)];
  const notice = skillCuratorNotice({ mode: state.mode, source: state.source, minerEnabled, hostSync, blocked, dismissed });
  if (state.mode === "unknown") lines.push(text.unreadable);
  else if (blocked) lines.push(text.blocked);
  else if (notice) lines.push(`${text.notice}: ${skillCuratorNoticeText(notice.code, lang)}`);
  if (state.legacyIgnored) lines.push(`skills.workshop.autonomous.mode = ${state.legacyIgnored} (${lang === "de" ? "vom Host ignoriert" : "ignored by the host"})`);
  if (dismissed) lines.push(text.dismissed);
  return lines.join("\n");
}

/**
 * Preview of the write, or null when there is nothing to do (the reason is a text key).
 * @param {object} input
 * @param {"apply"|"revert"} input.action Which change.
 * @param {{mode: string, source: string}} input.state Effective Workshop state.
 * @param {boolean} input.hostSync Skill sync switch.
 * @param {boolean} input.modeKeySet The mode key exists in the config.
 * @param {string|null} input.blocked Why the host does not load the Workshop plugin.
 * @param {string} input.nonce Confirmation nonce.
 * @param {"en"|"de"} [lang] Language.
 * @returns {{text?: string, reason?: string}}
 */
export function renderSkillDefaultPreview({ action, state, hostSync, modeKeySet, blocked = null, nonce }, lang = "en") {
  const text = skillDefaultChatTexts(lang);
  if (state.mode === "unknown") return { reason: "unreadable", text: text.unreadable };
  if (action === "apply") {
    if (blocked) return { reason: "blocked", text: text.blocked };
    if (state.mode === "off") return { reason: "mode-off", text: text.modeOff };
    const needsMode = state.mode === "auto";
    const needsSync = !hostSync;
    if (!needsMode && !needsSync) return { reason: "nothing", text: text.nothing };
    const modeLine = needsMode
      ? `• ${WORKSHOP_MODE_KEY}: ${describeHostSkillWorkshopState(state, lang)} → propose`
      : `• ${WORKSHOP_MODE_KEY}: ${describeHostSkillWorkshopState(state, lang)} (${text.unchanged})`;
    const syncLine = needsSync ? `• ${HOST_SYNC_KEY}: ${text.off} → ${text.on}` : `• ${HOST_SYNC_KEY}: ${text.on} (${text.unchanged})`;
    return { text: [text.previewHead, modeLine, syncLine, needsMode ? text.effect : "", text.restart, text.undo, text.confirm(nonce)].filter(Boolean).join("\n") };
  }
  // An explicit off stays (the owner set it; deleting it would make the host run auto).
  const modeRevertible = modeKeySet && state.mode !== "off";
  if (!modeRevertible && !hostSync) return { reason: "nothing", text: text.revertNothing };
  const modeLine = `• ${WORKSHOP_MODE_KEY}: ${modeRevertible ? `${describeHostSkillWorkshopState(state, lang)} → ${text.deleted}` : (modeKeySet ? `${describeHostSkillWorkshopState(state, lang)} (${text.unchanged})` : text.unchanged)}`;
  const syncLine = `• ${HOST_SYNC_KEY}: ${hostSync ? `${text.on} → ${text.deleted}` : text.unchanged}`;
  return { text: [text.revertHead, modeLine, syncLine, modeRevertible ? text.revertEffect : "", text.restart, text.confirm(nonce)].filter(Boolean).join("\n") };
}

/**
 * Text for the answer of the mutator after a confirmation.
 * @param {{code: string, reason?: string}} result Mutator result.
 * @param {"en"|"de"} [lang] Language.
 * @returns {string}
 */
export function renderSkillDefaultResult(result, lang = "en") {
  const text = skillDefaultChatTexts(lang);
  switch (result?.code) {
    case "restart-announced": return text.saved;
    case "applied": return text.savedNoRestart;
    case "nothing-to-do":
      if (result.reason === "mode-off") return text.modeOff;
      if (result.reason === "not-set") return text.revertNothing;
      if (result.reason === "unreadable") return text.unreadable;
      if (["plugins-disabled", "plugin-denied", "not-in-allowlist"].includes(result.reason)) return text.blocked;
      return text.nothing;
    case "conflict": return text.conflict;
    case "in-progress": return text.inProgress;
    case "forbidden": return text.forbidden;
    default: return text.failed;
  }
}
