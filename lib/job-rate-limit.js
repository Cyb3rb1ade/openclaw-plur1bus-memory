/**
 * lib/job-rate-limit.js — Persistentes Rate-Limiting für teure Hintergrund-Jobs.
 *
 * Speichert lastRunAt pro Job+Agent+Workspace in run-state.json.
 * Keine In-Memory-Lösung — State überlebt Gateway-Restarts.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { atomicJsonUpdate } from "./atomic-json.js";

const RATE_LIMIT_STATE_KEY = "jobRateLimits";

function readRateLimitState(statePath) {
  if (!statePath || !existsSync(statePath)) return {};
  try {
    const raw = readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed[RATE_LIMIT_STATE_KEY] || {};
  } catch {
    return {};
  }
}

function buildKey(jobKey, agentId, workspaceKey) {
  return `${jobKey}:${agentId || "all"}:${workspaceKey || "all"}`;
}

/**
 * Prüft, ob ein Job ausgeführt werden darf.
 * @returns {{allowed: boolean, remainingMs?: number, lastRunAt?: number}}
 */
export function checkJobRateLimit(jobKey, agentId, workspaceKey, intervalMs, statePath) {
  const state = readRateLimitState(statePath);
  const key = buildKey(jobKey, agentId, workspaceKey);
  const lastRunAt = state[key]?.lastRunAt || 0;
  const now = Date.now();
  const elapsed = now - lastRunAt;

  if (elapsed >= intervalMs) {
    return { allowed: true, lastRunAt };
  }
  return { allowed: false, remainingMs: intervalMs - elapsed, lastRunAt };
}

/**
 * Read, change and write a job's run-state.json. A state file inside a Neo
 * store goes through that store: it has its own writers, and they hold the
 * workspace lock, not the lock file of atomicJsonUpdate.
 *
 * @param {string} statePath
 * @param {(state: object) => object} updater synchronous
 * @param {object|null} [neoStore] The store that may own `statePath`.
 * @returns {Promise<object>} The written state.
 */
export async function updateJobState(statePath, updater, neoStore = null) {
  if (neoStore?.paths?.runs === statePath) {
    if (typeof neoStore.updateRunStateAsync === "function") return neoStore.updateRunStateAsync(updater);
    if (typeof neoStore.updateRunState === "function") return neoStore.updateRunState(updater);
  }
  return atomicJsonUpdate(statePath, updater);
}

/**
 * Aktualisiert den State nach erfolgreicher Job-Ausführung.
 * `neoStore`: siehe updateJobState.
 */
export async function recordJobRun(jobKey, agentId, workspaceKey, statePath, neoStore = null) {
  if (!statePath) return;
  const dir = dirname(statePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const key = buildKey(jobKey, agentId, workspaceKey);
  await updateJobState(statePath, (data) => {
    const state = data;
    const limits = state[RATE_LIMIT_STATE_KEY];
    if (limits !== undefined && (!limits || typeof limits !== "object" || Array.isArray(limits))) {
      throw new Error("Invalid rate limit state");
    }
    state[RATE_LIMIT_STATE_KEY] = state[RATE_LIMIT_STATE_KEY] || {};
    state[RATE_LIMIT_STATE_KEY][key] = {
      lastRunAt: Date.now(),
      runCount: (state[RATE_LIMIT_STATE_KEY][key]?.runCount || 0) + 1,
    };
    return state;
  }, neoStore);
}
