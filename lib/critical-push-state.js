/**
 * critical-push-state — Datei-basierte Tageszähler pro Agent.
 *
 * Pfad: <stateDir>/<agent>.json
 *
 * Datei-Format:
 *   { "2026-05-28": 2, "2026-05-27": 1, ... }
 *
 * Each reservation also prunes days older than seven days.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolveInside, safeAgentId } from "./sql-safety.js";
import { removeTmpOnErrorSync, writeFileAtomicSync } from "./atomic-file.js";
import { withRegistryLock } from "./registry-lock.js";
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

/** Start at zero only on first use. Never reset a damaged daily limit. */
export function loadCounts(agent, opts = {}) {
  const path = fileFor(agent, opts);
  try {
    const counts = JSON.parse(readFileSync(path, "utf8"));
    if (!counts || typeof counts !== "object" || Array.isArray(counts)
        || Object.entries(counts).some(([day, count]) =>
          !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isSafeInteger(count) || count < 0)) {
      throw new Error("invalid daily counts");
    }
    return counts;
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw new Error("critical push counts unavailable");
  }
}

function atomicWrite(path, data) {
  // dirname, not the last "/": on win32 the path uses backslashes and the old
  // lastIndexOf("/") gave "", so the state directory was never created.
  const dir = dirname(path);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, path);
  });
}

export function saveCounts(agent, counts, opts = {}) {
  const path = fileFor(agent, opts);
  atomicWrite(path, counts);
}

// Keep the quota check and its update in the same cross-process lock.
function updateCounts(agent, opts, update) {
  const path = fileFor(agent, opts);
  mkdirSync(dirname(path), { recursive: true });
  return withRegistryLock(path + ".lock", () => update(loadCounts(agent, opts)));
}

export function incrementCount(agent, date, opts = {}) {
  return updateCounts(agent, opts, counts => {
    const used = counts[date] || 0;
    if (used >= (opts.maxPerDay ?? Infinity)) return null;
    pruneCounts(counts, date, 7);
    counts[date] = used + 1;
    saveCounts(agent, counts, opts);
    return counts[date];
  });
}

export function releaseCount(agent, date, opts = {}) {
  updateCounts(agent, opts, counts => {
    if (!counts[date]) return;
    counts[date] -= 1;
    // Repeat the same replacement under the lock, never the decrement.
    try { saveCounts(agent, counts, opts); }
    catch { saveCounts(agent, counts, opts); }
  });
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
  return updateCounts(agent, opts, counts => {
    if (pruneCounts(counts, today, maxAge)) saveCounts(agent, counts, opts);
    return counts;
  });
}

function pruneCounts(counts, today, maxAge) {
  let changed = false;
  for (const date of Object.keys(counts)) {
    if (daysBetween(date, today) > maxAge) {
      delete counts[date];
      changed = true;
    }
  }
  return changed;
}

// A response window belongs to a particular classification of a version.
// Keep its start separate from the import and edit timestamps on the row.
function pendingKey(row, type = row.type) {
  return createHash("sha256").update(JSON.stringify([row.id, String(row.createdAt), type])).digest("hex");
}

function readStarts(path) {
  let starts;
  try { starts = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error("Critical review times unavailable");
  }
  if (!starts || typeof starts !== "object" || Array.isArray(starts) ||
      Object.entries(starts).some(([key, time]) => !/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(time) || time <= 0)) {
    throw new Error("Invalid critical review times");
  }
  return starts;
}

function reviewTimesPath(root, agent) {
  return resolveInside(root, "_critical-review", safeAgentId(agent) + ".json");
}

export function criticalReviewStart(root, agent) {
  const starts = existsSync(root) ? readStarts(reviewTimesPath(root, agent)) : {};
  return row => starts[pendingKey(row)] ?? row.createdAt;
}

// Called with the memory write lock held, before the type becomes visible.
// A failed write leaves no matching pending card. A retry replaces the time.
export function beginCriticalReview(root, agent, rows, type) {
  const path = reviewTimesPath(root, agent);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withRegistryLock(path + ".lock", () => {
    const starts = readStarts(path);
    const now = Date.now();
    for (const [key, time] of Object.entries(starts)) {
      if (time < now - 7 * 86400000) delete starts[key];
    }
    for (const row of rows) starts[pendingKey(row, type)] = now;
    writeFileAtomicSync(path, JSON.stringify(starts), { mode: 0o600 });
  });
}
