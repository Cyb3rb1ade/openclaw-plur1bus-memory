/**
 * critical-push-state — Datei-basierte Tageszähler pro Agent.
 *
 * Pfad: <stateDir>/<agent>.json
 *
 * Datei-Format:
 *   { "2026-05-28": 2, "2026-05-27": 1, ... }
 *
 * Auto-Cleanup: Einträge älter als 7 Tage werden via cleanupOldCounts()
 * entfernt. Aufruf üblicherweise vom Cron-Job, bevor neue Counts gelesen
 * werden.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_STATE_DIR = join(homedir(), ".openclaw", "memory", "_critical-push-state");

function resolveDir(opts) {
  return opts?.stateDir || DEFAULT_STATE_DIR;
}

function fileFor(agent, opts) {
  const dir = resolveDir(opts);
  return join(dir, `${agent}.json`);
}

/**
 * Kalendertag (YYYY-MM-DD) eines Zeitpunkts in einer Zeitzone. Ohne (oder mit
 * unbekannter) Zeitzone gilt die lokale Zeit des Prozesses, also des Gateways;
 * früher war es UTC, der Tageswechsel lag dadurch mitten am Vormittag/Abend.
 *
 * @param {Date|number} [now]
 * @param {string|null} [timeZone] IANA-Name, z. B. "Europe/Berlin".
 * @returns {string}
 */
export function localDayKey(now = new Date(), timeZone = null) {
  const date = now == null ? new Date() : now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) return localDayKey(new Date(), timeZone);
  const parts = (zone) => {
    const out = {};
    const options = { year: "numeric", month: "2-digit", day: "2-digit", ...(zone ? { timeZone: zone } : {}) };
    for (const part of new Intl.DateTimeFormat("en-US", options).formatToParts(date)) out[part.type] = part.value;
    return `${out.year}-${out.month}-${out.day}`;
  };
  try {
    return parts(timeZone || null);
  } catch {
    // Unbekannter Zeitzonenname: Systemzeit statt Absturz des Laufs.
    return parts(null);
  }
}

export function loadCounts(agent, opts = {}) {
  const path = fileFor(agent, opts);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) || {};
  } catch {
    return {};
  }
}

function atomicWrite(path, data) {
  // dirname, not the last "/": on win32 the path uses backslashes and the old
  // lastIndexOf("/") gave "", so the state directory was never created.
  const dir = dirname(path);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, path);
}

export function saveCounts(agent, counts, opts = {}) {
  const path = fileFor(agent, opts);
  atomicWrite(path, counts);
}

export function incrementCount(agent, date, opts = {}) {
  const counts = loadCounts(agent, opts);
  counts[date] = (counts[date] || 0) + 1;
  saveCounts(agent, counts, opts);
  return counts[date];
}

function daysBetween(a, b) {
  // a, b im Format YYYY-MM-DD, beide UTC-interpretiert
  const da = new Date(a + "T00:00:00Z").getTime();
  const db = new Date(b + "T00:00:00Z").getTime();
  return Math.floor((db - da) / 86400000);
}

/**
 * Entfernt Einträge älter als `maxAgeDays` (default 7) Tage relativ zu
 * `today` (Format YYYY-MM-DD).
 */
export function cleanupOldCounts(agent, today, opts = {}) {
  const maxAge = opts.maxAgeDays ?? 7;
  const counts = loadCounts(agent, opts);
  let changed = false;
  for (const date of Object.keys(counts)) {
    const age = daysBetween(date, today);
    if (age > maxAge) {
      delete counts[date];
      changed = true;
    }
  }
  if (changed) saveCounts(agent, counts, opts);
  return counts;
}
