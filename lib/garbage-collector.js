/**
 * lib/garbage-collector.js — Garbage Collection für das PLUR1BUS Memory-System (v6).
 *
 * Bietet Funktionen zur Auswahl und Archivierung schwacher/alter Memories,
 * um die LanceDB-Größe pro Agent in Grenzen zu halten.
 *
 * Constraints:
 *   - Memories werden archiviert (status = "archived"), NICHT hart gelöscht.
 *   - Vor der Archivierung wird ein JSON-Backup geschrieben.
 *   - Idempotent: bereits archivierte Memories werden übersprungen.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "./atomic-file.js";
import { randomUUID } from "node:crypto";
import { outputFile } from "./vault-output.js";
import { withMemoryWriteLock } from "./memory-write-lock.js";
import { isCurrentMemoryRow } from "./recall-pipeline.js";
import { safeStatus } from "./sql-safety.js";
import { isNeverForgetValue, isPendingCriticalReview, isReviewMemory } from "./critical-review.js";
import { waitForTimeoutSettlement } from "./with-timeout.js";

/**
 * Schätzt die Größe einer LanceDB-Agent-Datenbank in Bytes.
 *
 * @param {string} dbPath — absoluter Pfad zum Agent-DB-Verzeichnis
 * @returns {number} Gesamtgröße in Bytes (nur Dateien, keine Symlinks)
 */
export function getDbSize(dbPath, { onError } = {}) {
  if (!dbPath) return 0;
  let total = 0;
  const stack = [dbPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      onError?.();
      continue;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name === "." || name === "..") continue;
      const entryPath = join(dir, name);
      let st;
      try {
        st = lstatSync(entryPath);
      } catch {
        onError?.();
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(entryPath);
      } else if (st.isFile()) {
        total += st.size;
      }
    }
  }
  return total;
}

function isActiveMemory(m) {
  return m && m.status !== "archived" && m.status !== "deleted";
}

function toGcTimestampMs(value, fallbackMs) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isFinite(num) ? num : fallbackMs;
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) return num;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function toGcStrength(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return 1.0;
}

function memoryPriorityScore(m, fallbackNow) {
  const strength = toGcStrength(m.memoryStrength);
  const age = toGcTimestampMs(m.createdAt, fallbackNow);
  const sharedPenalty = m.scope === "shared" ? 1 : 0;
  // Schwäche = niedriger score = zuerst
  // Alter = niedriger timestamp = zuerst
  // Nicht-geteilt = sharedPenalty 0 = zuerst (da strength gleich)
  return { strength, age, sharedPenalty };
}

function sortByPriorityWithFallback(fallbackNow) {
  return (a, b) => {
    const sa = memoryPriorityScore(a, fallbackNow);
    const sb = memoryPriorityScore(b, fallbackNow);
    if (sa.strength !== sb.strength) return sa.strength - sb.strength;
    if (sa.age !== sb.age) return sa.age - sb.age;
    return sa.sharedPenalty - sb.sharedPenalty;
  };
}

/**
 * Wählt Memories für die Archivierung basierend auf einer Policy aus.
 *
 * Policy-Optionen:
 *   - maxDbSizeMb: Wenn dbSizeMb > maxDbSizeMb → archiviere bis unter Limit
 *   - maxMemoryCount: Wenn mehr als X active Memories → älteste/schwächste
 *   - minMemoryStrength: Archiviere Memories mit Stärke < X
 *
 * @param {Array<object>} memories — Array von Memory-Objekten
 * @param {object} policy
 * @param {number} [policy.maxDbSizeMb]
 * @param {number} [policy.dbSizeMb] — aktuelle DB-Größe in MB (erforderlich für maxDbSizeMb)
 * @param {number} [policy.maxMemoryCount]
 * @param {number} [policy.minMemoryStrength]
 * @returns {string[]} Array von Memory-IDs die archiviert werden sollen
 */
function isProtectedFromGc(m) {
  // neverForget and core-class memories must never be archived by GC — same
  // contract memory-compaction enforces. neverForget may be stored as Bool or Int64 (BigInt).
  return m && (!isReviewMemory(m) || isPendingCriticalReview(m) || m.status === "pending_review" || m.status === "conflict"
    || m.epistemicStatus === "disputed" || m.memoryClass === "core" || isNeverForgetValue(m.neverForget));
}

/**
 * Whether a row counts toward `maxMemoryCount`. The job, the dashboard headroom
 * and the guard on the cap setting share this rule.
 * @param {object} m Projected row, see GC_CAP_FIELDS.
 * @param {number} [now=Date.now()]
 * @returns {boolean}
 */
export function countsTowardGcCap(m, now = Date.now()) {
  return Boolean(isActiveMemory(m)) && !isProtectedFromGc(m) && (m.status === "superseded" || isCurrentMemoryRow(m, now));
}

/** Every column countsTowardGcCap reads. */
export const GC_CAP_FIELDS = Object.freeze([
  "status", "memoryKind", "type", "confirmed", "epistemicStatus", "memoryClass", "neverForget", "expiresAt",
]);

// Estimate only the projected row and its float32 vector. Lance retains
// old versions and archived rows, so physical bytes do not fall on archive.
function collectableBytes(row, dimension) {
  const { vector, ...fields } = row;
  return Buffer.byteLength(JSON.stringify(fields, (_, v) => typeof v === "bigint" ? String(v) : v))
    + 4 * (vector?.length ?? dimension ?? 0);
}

export function selectCandidatesForGc(memories, policy = {}, rechecks = null, inventory = null) {
  const list = Array.isArray(memories) ? memories : [];
  // Exclude protected memories up front so no policy branch can select them.
  const active = list.filter((m) => isActiveMemory(m) && !isProtectedFromGc(m));
  const fallbackNow = Date.now();
  const counted = m => countsTowardGcCap(m, fallbackNow);
  const sizePressure = typeof policy.maxDbSizeMb === "number" && policy.dbSizeMb > policy.maxDbSizeMb;
  const bytes = m => collectableBytes(m, policy.vectorDim);
  let remaining = sizePressure ? active.reduce((sum, m) => sum + bytes(m), 0) : 0;
  if (inventory) {
    inventory.memoryCount = list.filter(m => isReviewMemory(m) && isCurrentMemoryRow(m, fallbackNow)).length;
    inventory.physicalOverLimit = sizePressure;
    if (sizePressure) inventory.collectableSizeMb = remaining / (1024 * 1024);
  }
  if (active.length === 0) return [];

  const candidates = new Set();

  // 1. minMemoryStrength — unabhängig, immer anwenden wenn gesetzt
  if (typeof policy.minMemoryStrength === "number") {
    for (const m of active) {
      const strength = toGcStrength(m.memoryStrength);
      if (strength < policy.minMemoryStrength) {
        candidates.add(m.id);
        rechecks?.set(m.id, current => toGcStrength(current.memoryStrength) < policy.minMemoryStrength);
      }
    }
  }

  // Account for weak rows first. Obsolete versions can be collected
  // before current cards, but cannot push a current card below the cap.
  const pool = active.filter(m => !candidates.has(m.id));
  if (sizePressure) {
    for (const m of active) if (candidates.has(m.id)) remaining -= bytes(m);
  }
  const maxBytes = sizePressure ? policy.maxDbSizeMb * 1024 * 1024 : Infinity;
  const limit = typeof policy.maxMemoryCount === "number" ? policy.maxMemoryCount : Infinity;
  let count = pool.filter(counted).length;
  if (count > limit || remaining > maxBytes) {
    const priority = sortByPriorityWithFallback(fallbackNow);
    pool.sort((a, b) => Number(b.status === "superseded") - Number(a.status === "superseded") || priority(a, b));
    for (const row of pool) {
      if (count <= limit && remaining <= maxBytes) break;
      if (counted(row)) count--;
      else if (remaining <= maxBytes) continue;
      if (sizePressure) remaining -= bytes(row);
      if (rechecks) {
        const rank = memoryPriorityScore(row, fallbackNow);
        rechecks.set(row.id, (current, stillSelected) => {
          const latest = memoryPriorityScore(current, fallbackNow);
          return rank.strength === latest.strength && rank.age === latest.age && rank.sharedPenalty === latest.sharedPenalty
            && (row.status === "superseded") === (current.status === "superseded")
            && (!stillSelected || stillSelected(row.id));
        });
      }
      candidates.add(row.id);
    }
  }

  return Array.from(candidates);
}

/**
 * Archiviert Memories: schreibt JSON-Backup und setzt status auf "archived".
 *
 * @param {object} db — MemoryDB-ähnliches Objekt mit getById(id) und update(id, patch)
 * @param {string[]} memoryIds — zu archivierende IDs
 * @param {string} archiveDir — absoluter Pfad zum Archiv-Verzeichnis
 * @returns {Promise<{archived:number, skipped:number}>}
 */
export async function archiveMemories(db, memoryIds, archiveDir, { signal = null, rechecks, stillSelected, audit, onError } = {}) {
  if (!db || !Array.isArray(memoryIds) || memoryIds.length === 0) {
    return { archived: 0, skipped: 0 };
  }
  if (!existsSync(archiveDir)) {
    mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  }

  let archived = 0;
  let skipped = 0;

  for (const id of memoryIds) {
    if (signal?.aborted) break;
    const committed = await withMemoryWriteLock([db.writeKey?.(id) || id], async () => {
      if (signal?.aborted) return false;
      try {
        const memory = await db.getById(id);
        if (!isActiveMemory(memory) || isProtectedFromGc(memory) || signal?.aborted) return false;
        if (rechecks && !(await rechecks.get(id)?.(memory, stillSelected))) return false;
        if (signal?.aborted) return false;
        if (!lstatSync(archiveDir).isDirectory()) {
          onError?.();
          return false;
        }
        const backupPath = outputFile(archiveDir, `memory-${id}-${Date.now()}-${randomUUID()}.json`);
        const body = JSON.stringify(memory, (_k, v) => typeof v === "bigint" ? String(v) : v, 2);
        writeFileAtomicSync(backupPath, body, { mode: 0o600 });
      } catch (err) {
        await waitForTimeoutSettlement(err);
        onError?.();
        return false;
      }

      const operationId = randomUUID();
      if (audit && !audit({ id, operationId, phase: "intent" })) {
        onError?.();
        return false;
      }
      let updated = false;
      try {
        const beforeCommit = rechecks && (row => isActiveMemory(row) && !isProtectedFromGc(row)
          && rechecks.get(id)?.(row, stillSelected));
        const result = await db.update(id, { status: safeStatus("archived") }, { signal, beforeCommit });
        if (result === false) {
          if (audit && !audit({ id, operationId, phase: "skipped" })) onError?.();
          return false;
        }
        updated = true;
      } catch (err) {
        const settled = await waitForTimeoutSettlement(err);
        updated = settled.status === "fulfilled" && err.preInsert !== true
          && /^MemoryDB\.update\.(inPlace|replace):/.test(err.label);
      }
      const recorded = !audit || audit({ id, operationId, phase: updated ? "committed" : "unconfirmed" });
      if (!updated || !recorded) onError?.();
      return updated;
    });
    if (committed) archived++;
    else skipped++;
  }

  return { archived, skipped };
}
