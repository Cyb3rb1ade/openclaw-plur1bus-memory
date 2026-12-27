import { decodeFeatureCron } from "../feature-cron-decoder.js";
import { featureEnabled } from "../setup/experience-levels.js";
// Meldet OpenClaws Gedaechtnisseite, wie PLUR1BUS tatsaechlich traeumt.
//
// Der Host kennt fuer den Schlafplan nur EIN Cron-Feld fuer alle drei Phasen
// und liest Zaehler aus memory-cores eigenem Zustand. PLUR1BUS faehrt REM und
// Tiefschlaf aber als eigene Feature-Crons je Agent, versetzt, und den
// Leichtschlaf nach einem Gespraech. Dieser Provider bedient die optionale
// Naht `dreaming` an der Memory-Capability (openclaw/openclaw#155860). Ein Host
// ohne diese Naht ignoriert das Feld; nichts aendert sich dann.
//
// Quelle sind die tatsaechlich eingetragenen Jobs aus dem Cron-Dienst des
// Gateways, nicht der Plan: wer einen Job von Hand verschiebt, soll auf der
// Seite genau das sehen, was laeuft.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicJsonUpdate } from "../atomic-json.js";
import { describeError } from "../log-redact.js";

const LIST_TIMEOUT_MS = 5_000;
// Liegt neben der Datenbank und haelt je Agent fest, wann der Leichtschlaf
// zuletzt lief. Er hat keinen Zeitplan, also ist das die einzige Zeit, die die
// Seite fuer ihn zeigen kann.
export const PHASE_RUNS_FILE = "dreaming-phase-runs.json";
const AGENT_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const validAgentKey = (value) => typeof value === "string" && AGENT_KEY_RE.test(value) && !UNSAFE_KEYS.has(value);

/**
 * Haelt fest, dass fuer einen Agenten gerade ein Leichtschlaf abgeschlossen wurde.
 * @param {{baseDbPath: string, agentId: string, atMs?: number}} params
 * @returns {Promise<void>}
 */
export async function recordLightDreamRun({ baseDbPath, agentId, atMs = Date.now() }) {
  if (!validAgentKey(agentId)) throw new Error("Invalid agent id for light dream run");
  if (!Number.isFinite(atMs)) throw new Error("Invalid light dream timestamp");
  await atomicJsonUpdate(join(baseDbPath, PHASE_RUNS_FILE), (data) => {
    const light = data?.light && typeof data.light === "object" && !Array.isArray(data.light) ? data.light : {};
    return { ...data, light: { ...light, [agentId]: atMs } };
  });
}

/**
 * Liest den letzten Leichtschlaf eines Agenten; undefined, wenn keiner bekannt ist.
 * @param {{baseDbPath: string, agentId: string}} params
 * @returns {Promise<number|undefined>}
 */
export async function readLightDreamRun({ baseDbPath, agentId }) {
  if (!validAgentKey(agentId)) return undefined;
  let data;
  try {
    data = JSON.parse(await readFile(join(baseDbPath, PHASE_RUNS_FILE), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  const value = data?.light && Object.hasOwn(data.light, agentId) ? data.light[agentId] : undefined;
  return Number.isFinite(value) ? value : undefined;
}

// Feature-Cron -> Phase auf der Gedaechtnisseite.
const PHASE_BY_FEATURE = Object.freeze({
  "rem-dream": "rem",
  "consolidate-daily": "deep",
});

function phaseStatus(job) {
  const state = job?.state ?? {};
  return {
    enabled: true,
    cron: job.schedule.expr,
    scheduled: true,
    ...(Number.isFinite(state.nextRunAtMs) ? { nextRunAtMs: state.nextRunAtMs } : {}),
    ...(Number.isFinite(state.lastRunAtMs) ? { lastRunAtMs: state.lastRunAtMs } : {}),
  };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`cron list timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Baut den dreaming-Provider fuer `registerMemoryCapability`.
 *
 * @param {object} deps
 * @param {() => object} deps.getPluginConfig Aktuelle PLUR1BUS-Konfiguration.
 * @param {object} [deps.experienceGate] Live per-agent feature settings shared with turn capture.
 * @param {() => ({list: Function}|null|undefined)} deps.getCron Cron-Dienst des Gateways, sobald bekannt.
 * @param {(agentId: string) => Promise<number|undefined>} [deps.readLastLightRun] Letzter Leichtschlaf des Agenten.
 * @param {object} [deps.logger]
 * @returns {{getStatus: (params: {cfg: object, agentId: string}) => Promise<object|null>}}
 */
export function createDreamingStatusProvider({ getPluginConfig, getCron, experienceGate, readLastLightRun = null, logger = null } = {}) {
  return {
    async getStatus({ agentId } = {}) {
      // null heisst: der Host behaelt seine eigene Aufloesung. Jeder Fehler
      // endet dort, damit die Seite nie schlechter wird als ohne Provider.
      if (typeof agentId !== "string" || !agentId) return null;
      let cron;
      try {
        cron = getCron?.();
      } catch (error) {
        logger?.debug?.(`dreaming-status: cron service lookup failed: ${describeError(error)}`);
        return null;
      }
      if (!cron || typeof cron.list !== "function") return null;

      let jobs;
      try {
        jobs = await withTimeout(Promise.resolve(cron.list({ includeDisabled: false })), LIST_TIMEOUT_MS);
      } catch (error) {
        logger?.debug?.(`dreaming-status: cron list failed: ${describeError(error)}`);
        return null;
      }
      if (!Array.isArray(jobs)) return null;

      const phases = {};
      let timezone;
      for (const job of jobs) {
        if (job?.enabled === false) continue;
        // Legacy text-only events are display hints, never delivery evidence.
        const decoded = decodeFeatureCron(job?.payload?.text && !job.payload.message && job.payload.kind !== "command"
          ? { ...job, payload: { message: job.payload.text } } : job);
        if (decoded.agentId !== agentId) continue;
        const phase = PHASE_BY_FEATURE[decoded.feature];
        if (!phase || phases[phase] || job?.schedule?.kind !== "cron" || typeof job.schedule.expr !== "string") continue;
        phases[phase] = phaseStatus(job);
        timezone ??= typeof job.schedule.tz === "string" ? job.schedule.tz : undefined;
      }

      const pluginCfg = getPluginConfig?.() ?? {};
      // Match turn capture. A missing level preserves the configured defaults.
      const enabled = feature => {
        const current = pluginCfg[feature]?.enabled !== false;
        return experienceGate ? experienceGate.enabled(agentId, feature, current)
          : featureEnabled(pluginCfg, agentId, feature, { raw: pluginCfg, current });
      };
      if (enabled("merging") && enabled("neo")) {
        phases.light = { enabled: true, scheduled: true, cron: "" };
        let lastRunAtMs;
        try {
          lastRunAtMs = await readLastLightRun?.(agentId);
        } catch (error) {
          logger?.debug?.(`dreaming-status: light dream run unreadable: ${describeError(error)}`);
        }
        if (Number.isFinite(lastRunAtMs)) phases.light.lastRunAtMs = lastRunAtMs;
      }

      if (!phases.rem && !phases.deep) return null;
      return {
        enabled: true,
        ...(timezone ? { timezone } : {}),
        phases,
      };
    },
  };
}
