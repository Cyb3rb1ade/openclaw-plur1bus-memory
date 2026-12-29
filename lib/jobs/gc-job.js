/**
 * lib/jobs/gc-job.js — Hintergrund-Job für Garbage Collection.
 *
 * Läuft wöchentlich (gesteuert durch externen Scheduler/Cron),
 * prüft alle Agent-DBs auf Größe und wendet die GC-Policy an.
 * Schreibt einen Report nach .adaptive-learning/gc-report.json.
 */

import { statSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../atomic-file.js";
import { getDbSize, selectCandidatesForGc, archiveMemories } from "../garbage-collector.js";
import { appendDestructiveOpLog, safeAgentId } from "../sql-safety.js";
import { withTimeout, TimeoutError, waitForTimeoutSettlement } from "../with-timeout.js";
import { describeError } from "../log-redact.js";

const REPORT_FILE = "gc-report.json";
const REPORT_MAX_ENTRIES = 50;
const DEFAULT_GC_TIMEOUT_MS = 120_000; // 2 minutes
const DEFAULT_SCAN_BATCH_SIZE = 500;

function readJsonStrict(path, fallback) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, value: fallback };
    return { ok: false, error: err };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: Object.assign(new Error("Invalid gc-report.json shape"), { code: "ECORRUPT" }) };
    }
    if (parsed.runs !== undefined && !Array.isArray(parsed.runs)) {
      return { ok: false, error: Object.assign(new Error("Invalid gc-report.json runs field"), { code: "ECORRUPT" }) };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err };
  }
}

/**
 * Agents with a memory table directly below a store root.
 * @param {string} baseDbPath Store root.
 * @param {object} logger Logger for unreadable entries.
 * @param {object[]} failures Receives one entry per unreadable directory.
 * @returns {string[]|null} Agent IDs, or null when the root cannot be read.
 */
export function listAgentIds(baseDbPath, logger, failures) {
  if (!baseDbPath) return [];
  const ids = [];
  try {
    for (const entry of readdirSync(baseDbPath, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      try {
        if (!statSync(join(baseDbPath, entry.name, "memories.lance"), { throwIfNoEntry: false })
            && !statSync(join(baseDbPath, entry.name, "memories"), { throwIfNoEntry: false })) continue;
      } catch (error) {
        logger?.warn?.(`gc-job: table discovery failed: ${describeError(error)}`);
        failures.push({ agentId: entry.name, ok: false, reason: "discovery_failed", archived: 0, skipped: 0 });
        continue;
      }
      try {
        ids.push(safeAgentId(entry.name));
      } catch (error) {
        logger?.warn?.(`gc-job: skipped invalid agent directory: ${describeError(error)}`);
      }
    }
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    logger?.warn?.(`gc-job: agent discovery failed: ${describeError(error)}`);
    return null;
  }
  return ids;
}

/**
 * Kandidaten für die Garbage Collection. Nutzt den Collectable-Scan, der neben
 * den aktiven auch die überholten (`superseded`) Zeilen liefert — der
 * Active-Scan lässt sie bewusst aus, damit Recall/Shared Search/Vault keine
 * alten Fassungen sehen. Ohne diesen Pfad hätte der GC seit der Umstellung auf
 * Soft-Delete gar keine Archivkandidaten mehr.
 */
export async function collectActiveMemories(db, { batchSize = DEFAULT_SCAN_BATCH_SIZE, signal = null } = {}) {
  if (signal?.aborted) return [];
  if (typeof db?.scanCollectableBatches === "function") {
    const memories = [];
    for await (const batch of db.scanCollectableBatches({ batchSize })) {
      if (signal?.aborted) break;
      memories.push(...batch);
      if (signal?.aborted) break;
    }
    return memories;
  }
  if (typeof db?.scanCollectable === "function") return await db.scanCollectable();
  // Ältere/duck-typed DB-Objekte (u. a. in Tests) kennen nur den Active-Scan.
  if (typeof db?.scanActiveBatches === "function") {
    const memories = [];
    for await (const batch of db.scanActiveBatches({ batchSize })) {
      if (signal?.aborted) break;
      memories.push(...batch);
      if (signal?.aborted) break;
    }
    return memories;
  }
  return await db.scanActive();
}

async function withDbLease(dbPool, agentId, fn) {
  if (typeof dbPool?.withDb === "function") {
    return await dbPool.withDb(agentId, fn);
  }
  return await fn(dbPool.getDb(agentId));
}

/**
 * Führt den Garbage-Collection-Job für alle Agent-DBs aus.
 *
 * @param {object} opts
 * @param {string} opts.baseDbPath — Root-Pfad der LanceDB-Agent-Datenbanken
 * @param {string} [opts.writerRoot] Active writer root for inventory and size only.
 * @param {Function} [opts.auditDirectory] Resolve the affected agent's workspace for mutation events.
 * @param {object} opts.dbPool — AgentDbPool mit withDb(agentId, fn); getDb bleibt als Kompatibilitäts-Fallback
 * @param {object} [opts.policy] — GC-Policy (siehe selectCandidatesForGc)
 * @param {string} [opts.workspaceDir] — Workspace für Report-Schreiben
 * @param {string} [opts.archiveDir] — Override für Archiv-Verzeichnis (default: baseDbPath/../archive)
 * @param {object} [opts.logger]
 * @param {number} [opts.now=Date.now()]
 * @returns {Promise<{ok:boolean, processed:number, totalArchived:number, totalSkipped:number, agents:Array, reportPath:string|null}>}
 */
export async function runGcJob(opts = {}) {
  const {
    baseDbPath,
    dbPool,
    policy = {},
    workspaceDir,
    archiveDir,
    logger = { info: () => {}, warn: () => {}, error: () => {} },
    now = Date.now(),
    timeoutMs = DEFAULT_GC_TIMEOUT_MS,
  } = opts;

  if (!baseDbPath || !dbPool) {
    logger.warn?.("gc-job: missing baseDbPath or dbPool");
    return { ok: false, processed: 0, totalArchived: 0, totalSkipped: 0, agents: [], reportPath: null, reason: "missing_args" };
  }

  // Backwards-compatible: wenn keine Policy konfiguriert → kein GC
  const hasMaxDbSize = typeof policy.maxDbSizeMb === "number";
  const hasMaxCount = typeof policy.maxMemoryCount === "number";
  const hasMinStrength = typeof policy.minMemoryStrength === "number";
  if (!hasMaxDbSize && !hasMaxCount && !hasMinStrength) {
    logger.info?.("gc-job: no policy configured, skipping");
    return { ok: true, processed: 0, totalArchived: 0, totalSkipped: 0, agents: [], reportPath: null, reason: "no_policy" };
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort(opts.signal.reason);
    else opts.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  try {
    return await withTimeout(
      runGcJobBody({ baseDbPath, writerRoot: opts.writerRoot, auditDirectory: opts.auditDirectory, dbPool, policy, workspaceDir, archiveDir, logger, now, signal: controller.signal }),
      timeoutMs,
      "gc-job",
    );
  } catch (err) {
    if (err instanceof TimeoutError) {
      // An inner abort must never wait on the settlement of its own job.
      controller.abort(new TimeoutError("gc-job", timeoutMs));
      const settled = await waitForTimeoutSettlement(err);
      logger.warn?.(`gc-job: timed out after ${timeoutMs}ms`);
      const partial = settled.status === "fulfilled" && Array.isArray(settled.value?.agents)
        ? settled.value : { processed: null, totalArchived: null, totalSkipped: null, agents: [], reportPath: null };
      return { ...partial, ok: false, reason: "timeout", timeoutMs };
    }
    controller.abort(err);
    await waitForTimeoutSettlement(err);
    throw err;
  } finally {
    opts.signal?.removeEventListener?.("abort", onParentAbort);
  }
}

async function runGcJobBody({ baseDbPath, writerRoot = baseDbPath, auditDirectory, dbPool, policy, workspaceDir, archiveDir, logger, now, signal = null }) {
  const results = [];
  const agentIds = listAgentIds(writerRoot, logger, results);
  if (!agentIds) return { ok: false, processed: 0, totalArchived: 0, totalSkipped: 0, agents: [], reportPath: null, reason: "discovery_failed" };
  if (agentIds.length === 0 && !results.length) {
    logger.info?.("gc-job: no agent dbs found");
    return { ok: true, processed: 0, totalArchived: 0, totalSkipped: 0, agents: [], reportPath: null, reason: "no_agents" };
  }

  const defaultArchiveDir = archiveDir || join(baseDbPath, "..", "archive");
  let totalArchived = 0;
  let totalSkipped = 0;

  for (const agentId of agentIds) {
    if (signal?.aborted) break;
    const dbPath = join(writerRoot, agentId);
    let measured = true;
    const dbSizeBytes = getDbSize(dbPath, { onError: () => { measured = false; } });
    const dbSizeMb = measured ? dbSizeBytes / (1024 * 1024) : null;

    let agentResult;
    try {
      agentResult = await withDbLease(dbPool, agentId, async (db) => {
        if (signal?.aborted) return { agentId, ok: false, archived: 0, skipped: 0, reason: "timeout" };

        // Lance commits one table version per in-place status update.
        // Any other revision invalidates the count and size estimates.
        const revision = () => db.table?.version?.();
        const bounded = typeof policy.maxMemoryCount === "number" || dbSizeMb > policy.maxDbSizeMb;
        if (bounded && !db.table) await db.init?.();
        const initialVersion = bounded ? await revision() : undefined;
        let ownUpdates = 0;
        let memories = [];
        try {
          memories = await collectActiveMemories(db, { batchSize: policy.scanBatchSize || DEFAULT_SCAN_BATCH_SIZE, signal });
        } catch (e) {
          await waitForTimeoutSettlement(e);
          logger.warn?.(`gc-job: active scan failed for agent ${agentId}: ${describeError(e)}`);
          return { agentId, ok: false, error: describeError(e), archived: 0, skipped: 0 };
        }
        if (signal?.aborted) return { agentId, ok: false, archived: 0, skipped: 0, reason: "timeout" };

        const mergedPolicy = { ...policy, dbSizeMb, vectorDim: db.vectorDim };
        const inventory = { dbSizeMb: measured ? Math.round(dbSizeMb * 100) / 100 : null };
        const rechecks = new Map();
        const selectedAt = Date.now();
        const candidates = selectCandidatesForGc(memories, mergedPolicy, rechecks, inventory);
        if (candidates.length === 0) {
          return { agentId, ok: true, archived: 0, skipped: 0, ...inventory };
        }
        // Expiration can remove count pressure without a table revision.
        let firstExpiry = Infinity;
        if (typeof policy.maxMemoryCount === "number") {
          for (const row of memories) {
            const expiresAt = Number(row.expiresAt);
            if (expiresAt > selectedAt && expiresAt < firstExpiry) firstExpiry = expiresAt;
          }
        }
        const stillSelected = async id => {
          if (Number.isSafeInteger(initialVersion)) {
            return await revision() === initialVersion + ownUpdates && Date.now() < firstExpiry;
          }
          // Older adapters do not expose a revision. Recheck pressure under the card lock.
          const fresh = await collectActiveMemories(db, { batchSize: policy.scanBatchSize, signal });
          return !signal?.aborted && selectCandidatesForGc(fresh, mergedPolicy).includes(id);
        };

        const agentArchiveDir = join(defaultArchiveDir, agentId);
        const auditRoot = auditDirectory ? await auditDirectory(agentId) : workspaceDir;
        let failures = 0;
        const archiveResult = await archiveMemories(db, candidates, agentArchiveDir, {
          signal, rechecks, stillSelected,
          onError: () => { failures++; },
          audit: event => {
            if (event.phase === "committed") ownUpdates++;
            return appendDestructiveOpLog(auditRoot || baseDbPath, {
              ts: Date.now(), op: "gc-archive", agentId, ...event,
            });
          },
        });

        logger.info?.(`gc-job[${agentId}]: archived ${archiveResult.archived}, skipped ${archiveResult.skipped} (candidates ${candidates.length})`);

        return {
          agentId,
          ok: !failures && !signal?.aborted,
          ...(failures ? { failures } : {}),
          archived: archiveResult.archived,
          skipped: archiveResult.skipped,
          candidates: candidates.length,
          ...inventory,
        };
      });
    } catch (e) {
      await waitForTimeoutSettlement(e);
      logger.warn?.(`gc-job: failed processing agent ${agentId}: ${describeError(e)}`);
      results.push({ agentId, ok: false, error: describeError(e), archived: 0, skipped: 0 });
      continue;
    }

    if (!measured && typeof policy.maxDbSizeMb === "number") {
      agentResult.ok = false;
      agentResult.reason ??= "size_unavailable";
    }
    totalArchived += agentResult.archived;
    totalSkipped += agentResult.skipped;
    results.push(agentResult);
  }

  const ok = !signal?.aborted && results.every(result => result.ok);
  const outcome = ok ? { ok } : { ok, reason: signal?.aborted ? "timeout" : "gc_failed" };
  let reportPath = null;
  if (workspaceDir) {
    const adaptiveDir = join(workspaceDir, ".adaptive-learning");
    try {
      mkdirSync(adaptiveDir, { recursive: true });
      reportPath = join(adaptiveDir, REPORT_FILE);
      const existing = readJsonStrict(reportPath, { runs: [] });
      if (!existing.ok) {
        logger.warn?.(`gc-job: refusing to overwrite unreadable report: ${describeError(existing.error)}`);
        reportPath = null;
      } else {
        const runs = Array.isArray(existing.value.runs) ? existing.value.runs : [];
        runs.push({
          timestamp: new Date(now).toISOString(),
          ...outcome,
          totalArchived,
          totalSkipped,
          agents: results,
        });
        while (runs.length > REPORT_MAX_ENTRIES) runs.shift();
        writeFileAtomicSync(reportPath, JSON.stringify({ runs }, null, 2));
      }
    } catch (e) {
      logger.warn?.(`gc-job: failed to write report: ${describeError(e)}`);
      reportPath = null;
    }
    if (!reportPath && outcome.ok) Object.assign(outcome, { ok: false, reason: "report_failed" });
  }

  return {
    ...outcome,
    processed: results.length,
    totalArchived,
    totalSkipped,
    agents: results,
    reportPath,
  };
}
