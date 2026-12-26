/**
 * lib/jobs/skill-miner.js
 *
 * Phase 6 — Skill Miner Orchestrator.
 *
 * Runs weekly: scans agent memories for repeatable patterns, extracts skill
 * candidates via LLM, writes proposals to .adaptive-learning/skill-proposals.jsonl.
 *
 * Pattern: rate limit → lock → pipeline → report → recordJobRun
 */

import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { checkJobRateLimit, recordJobRun, updateJobState } from "../job-rate-limit.js";
import { acquireJobLock, releaseJobLock, JOB_LOCK_HARD_CEILING_FACTOR } from "../job-lock.js";
import { safeDebug, safeWarn } from "../safe-logging.js";
import {
  aggregateEvidence,
  assessAutoApplyEvidenceEligibility,
  buildSkillMiningPartition,
  collectIndependentEvidenceOrigins,
  isSkillMemoryInPartition,
  isAdmissibleSkillEvidence,
  isTrustedSkillEvidence,
  skillEvidenceGrade,
  skillOwnershipTuple,
} from "./skill-miner/evidence-aggregator.js";
import { extractSkillFromEvidence, SKILL_EXTRACTION_PROMPT_VERSION } from "./skill-miner/llm-extractor.js";
import { isSkillNameBlocked, writeProposal, readProposals } from "./skill-miner/proposal-writer.js";
import { ensureEpistemicCutoff, readEpistemicCutoff, toFiniteMs } from "../epistemic-cutoff.js";
import { describeError, describeText } from "../log-redact.js";
import { openRowPages } from "../table-scan.js";
import { appendJsonlLines, sqlString } from "../sql-safety.js";

import { selectSkillCatalogue, findRelatedSkill, relevantSkillCatalogue, prepareSkillEvidenceGroups, prioritizeAutoApplyGroups } from "./skill-miner/candidate-matching.js";

const DEFAULT_OPTS = {
  maxPerRun: 5,
  minConfidence: 0.6,
  minEvidenceScore: 3,
  lookbackDays: 30,
};
const DEFAULT_SKILL_MINER_LOCK_STALE_MS = 45 * 60 * 1000; // 45 minutes
// 7.12.50: Der Miner laeuft naechtlich. Die Sperre faengt nur doppelte
// Ausloeser ab (Nachholstart nach Neustart, Handlauf); 20 Stunden lassen den
// naechsten Nachtlauf durch, auch wenn der Zeitstempel erst am Laufende
// entsteht.
export const SKILL_MINER_RATE_LIMIT_MS = 20 * 3600000;
const SKILL_MINER_CLUSTER_MEMO_KEY = "skillMinerClusterMemo";
const SKILL_MINER_CLUSTER_MEMO_MAX = 300;
const SKILL_DECISION_CACHE_VERSION = 2;
const SKILL_DECISION_CACHE_TTL_MS = 7 * 86400000;
// How long a remembered cluster decision is reused, per reason. Archived targets
// and deterministic publish failures are retried sooner: the owner may restore
// the skill or fix the cause.
const CLUSTER_MEMO_TTL_MS = Object.freeze({
  low_confidence: SKILL_DECISION_CACHE_TTL_MS,
  blocked_name: SKILL_DECISION_CACHE_TTL_MS,
  duplicate: SKILL_DECISION_CACHE_TTL_MS,
  archived_target: 3 * 86400000,
  publish_failed: 3 * 86400000,
});
// Host refusals that repeat identically on the next run; anything else (transport,
// timeout, rollback races) is counted but never remembered.
const DETERMINISTIC_PUBLISH_FAILURES = new Set(["workshop_invalid_name", "workshop_too_large", "workshop_target_exists"]);

const SKILL_EVIDENCE_CATEGORIES = Object.freeze([
  "decision", "fact", "strategy", "preference", "workspace_rule", "user_preference",
]);

// Obergrenze des Kandidatenscans. Greift erst NACH dem where-Pushdown, begrenzt
// also nur die Menge, nicht mehr die Auswahl.
const DEFAULT_SKILL_SCAN_LIMIT = 5000;
const DEFAULT_SKILL_MAX_SCAN_ROWS = 50_000;
const SKILL_MINER_SCAN_STATE_KEY = "skillMinerScan";
const EMPTY_WORKSPACE_ALIASES = Object.freeze({ paths: Object.freeze([]), aliases: Object.freeze([]) });

function boundedPositiveInteger(value, fallback, maximum = DEFAULT_SKILL_MAX_SCAN_ROWS) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.min(Math.max(1, Math.floor(numeric)), maximum);
}

function sqlLiteral(value) {
  return sqlString(String(value ?? ""), { escapeBackslashes: false });
}

async function readSchemaFields(table, logger) {
  try {
    const schema = await table.schema();
    return Array.isArray(schema?.fields) ? schema.fields.map((field) => field.name).filter(Boolean) : [];
  } catch (error) {
    safeDebug(logger, "skill-miner.schema", error);
    return [];
  }
}

function isLegacySkillRow(row, expectedAgentId = "") {
  const scope = row?.scope || "agent-private";
  if (scope === "user" || scope === "workspace") return false;
  if (row?.ownerUserId || row?.workspaceId || row?.workspaceKey) return false;
  const tuple = skillOwnershipTuple(row, EMPTY_WORKSPACE_ALIASES);
  if (!tuple || tuple.scope !== "agent-private") return false;
  return !expectedAgentId || !tuple.agentId || tuple.agentId === expectedAgentId;
}

function resolveSkillLoadScope(opts = {}) {
  const requestedPartition = opts.aclPartition || opts.ownershipPartition || opts.partition || null;
  const requestContext = opts.requestContext || null;
  if (requestedPartition) {
    try {
      const context = requestContext || (
        requestedPartition.scope === "agent-private" && requestedPartition.agentId
          ? { agentId: requestedPartition.agentId, workspaceAliases: EMPTY_WORKSPACE_ALIASES }
          : null
      );
      if (!context) return { partition: null, requestContext: null, strict: true, expectedAgentId: "" };
      return {
        partition: buildSkillMiningPartition(requestedPartition, context),
        requestContext: context,
        strict: true,
        expectedAgentId: context.agentId || requestedPartition.agentId || "",
      };
    } catch (error) {
      safeDebug(opts.logger, "skill-miner.partition", error);
      return { partition: null, requestContext: null, strict: true, expectedAgentId: "" };
    }
  }

  if (requestContext?.agentId) {
    try {
      return {
        partition: buildSkillMiningPartition({ scope: "agent-private", agentId: requestContext.agentId }, requestContext),
        requestContext,
        strict: true,
        expectedAgentId: requestContext.agentId,
      };
    } catch (error) {
      safeDebug(opts.logger, "skill-miner.request-context", error);
      return { partition: null, requestContext: null, strict: true, expectedAgentId: "" };
    }
  }

  // The legacy path is limited to rows that carry no protected ownership
  // binding. A later integrator can pass requestContext + aclPartition to
  // authorize workspace/user runs without changing this job's public entry.
  return {
    partition: null,
    requestContext: null,
    strict: false,
    expectedAgentId: opts.agentId || "",
  };
}

/**
 * Baut die Kandidaten-where-Klausel anhand des LIVE-Schemas.
 *
 * `epistemicStatus` bleibt bewusst DRAUSSEN: die Spalte existiert auf den
 * produktiven Tabellen noch nicht (sie kommt mit dem Release), und eine feste
 * Referenz darauf würde die Query werfen lassen — genau der Fehler, der den
 * Traum-Job stillgelegt hat. Das Trust-Gate bleibt der JS-Filter.
 */
async function buildEvidenceWhere(table, cutoff, partition, logger, admission = {}) {
  const felder = await readSchemaFields(table, logger);
  const hat = name => felder.includes(name);

  const teile = [];
  if (hat("createdAt")) {
    const lookback = `createdAt >= ${Math.floor(cutoff)}`;
    const since = toFiniteMs(admission.cutoff);
    if (admission.legacyOpen === true && since != null && since > 0) {
      const emptyEpi = hat("epistemicStatus")
        ? "(epistemicStatus = '' OR epistemicStatus IS NULL)"
        : "true";
      teile.push(`((${lookback}) OR (${emptyEpi} AND createdAt < ${Math.floor(since)}))`);
    } else {
      teile.push(lookback);
    }
  }
  if (hat("status")) teile.push("(status = 'active' OR status IS NULL OR status = '')");
  if (hat("category")) {
    // Literale aus einer eingefrorenen Konstante, keine Nutzereingabe.
    teile.push(`(${SKILL_EVIDENCE_CATEGORIES.map(c => `category = '${c}'`).join(" OR ")})`);
  }
  if (partition && hat("scope")) teile.push(`scope = ${sqlLiteral(partition.scope)}`);
  if (partition && partition.agentId) {
    const agentPredicates = [];
    if (hat("agentId")) agentPredicates.push(`agentId = ${sqlLiteral(partition.agentId)}`);
    if (hat("storedBy")) agentPredicates.push(`storedBy = ${sqlLiteral(partition.agentId)}`);
    if (agentPredicates.length > 0) teile.push(`(${agentPredicates.join(" OR ")})`);
  }
  if (partition?.scope === "workspace" && partition.workspaceIdentity) {
    const workspacePredicates = [];
    if (hat("workspaceId")) workspacePredicates.push(`workspaceId = ${sqlLiteral(partition.workspaceIdentity)}`);
    if (hat("workspaceKey")) workspacePredicates.push(`workspaceKey = ${sqlLiteral(partition.workspaceIdentity)}`);
    if (workspacePredicates.length > 0) teile.push(`(${workspacePredicates.join(" OR ")})`);
  }
  if (partition?.scope === "user" && partition.ownerUserId && hat("ownerUserId")) {
    teile.push(`ownerUserId = ${sqlLiteral(partition.ownerUserId)}`);
  }
  return teile.length > 0 ? teile.join(" AND ") : "true";
}

function normalizeSkillScanCursor(value) {
  if (!value || typeof value !== "object") return null;
  const offset = Number(value.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  return { offset };
}

function skillScanStateId(agent, workspaceKey, partition) {
  return createHash("sha256")
    .update(JSON.stringify({
      agent: agent || "",
      workspaceKey: workspaceKey || "",
      partition: partition
        ? {
          scope: partition.scope || "",
          agentId: partition.agentId || "",
          workspaceIdentity: partition.workspaceIdentity || "",
          ownerUserId: partition.ownerUserId || "",
        }
        : "legacy",
    }))
    .digest("hex")
    .slice(0, 32);
}

function readSkillScanCursor(statePath, stateId, logger) {
  if (!statePath || !existsSync(statePath)) return null;
  try {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    return normalizeSkillScanCursor(state?.[SKILL_MINER_SCAN_STATE_KEY]?.[stateId]?.cursor);
  } catch (error) {
    safeDebug(logger, "skill-miner.scan-state-read", error);
    return null;
  }
}

async function writeSkillScanCursor(statePath, stateId, cursor, partition, neoStore) {
  const normalized = normalizeSkillScanCursor(cursor);
  if (!normalized) throw new Error("skill-miner cannot persist an invalid scan cursor");
  await updateJobState(statePath, (data) => {
    const state = data || {};
    state[SKILL_MINER_SCAN_STATE_KEY] = state[SKILL_MINER_SCAN_STATE_KEY] || {};
    state[SKILL_MINER_SCAN_STATE_KEY][stateId] = {
      cursor: normalized,
      complete: false,
      updatedAt: Date.now(),
      aclBindings: partition || null,
    };
    return state;
  }, neoStore);
}

async function clearSkillScanCursor(statePath, stateId, neoStore) {
  await updateJobState(statePath, (data) => {
    const state = data || {};
    if (state[SKILL_MINER_SCAN_STATE_KEY]) {
      delete state[SKILL_MINER_SCAN_STATE_KEY][stateId];
      if (Object.keys(state[SKILL_MINER_SCAN_STATE_KEY]).length === 0) {
        delete state[SKILL_MINER_SCAN_STATE_KEY];
      }
    }
    return state;
  }, neoStore);
}

async function readPagedRows(table, whereClause, { pageSize, maxRows, startOffset = 0, logger }) {
  const rows = [];
  const seenIds = new Set();
  let offset = startOffset;
  let useWhere = true;
  let nextPage = null;

  while (rows.length < maxRows) {
    const requested = Math.min(pageSize, maxRows - rows.length);
    let query;
    let pageLimit = requested;
    try {
      query = table.query();
      if (useWhere && typeof query.where === "function") {
        query = query.where(whereClause);
      } else if (useWhere) {
        useWhere = false;
      }
      if (typeof query.execute === "function") {
        const scan = query;
        nextPage ??= openRowPages(() => scan, { offset });
      } else if (offset > 0) {
        if (typeof query.offset !== "function") {
          throw new Error("skill-miner paged scan requires query offset support");
        }
        query = query.offset(offset);
      } else if (typeof query.offset !== "function") {
        // A table implementation without offset gets one bounded, larger
        // read so it cannot silently return only the first page forever.
        pageLimit = maxRows;
      }
      if (!nextPage && typeof query.limit === "function") query = query.limit(pageLimit);
      const offsetSupported = typeof query.offset === "function";
      let page = await (nextPage ? nextPage(pageLimit) : query.toArray());
      if (!Array.isArray(page)) throw new Error("skill-miner query returned a non-array page");
      if (page.length === 0) return { rows, complete: true, nextCursor: null };
      if (page.length > pageLimit) page = page.slice(0, pageLimit);
      const rowsBeforePage = rows.length;
      for (const row of page) {
        const id = row?.id;
        if (id && seenIds.has(id)) continue;
        if (id) seenIds.add(id);
        rows.push(row);
        if (rows.length >= maxRows) break;
      }
      offset += page.length;
      if (rows.length === rowsBeforePage) {
        throw new Error("skill-miner query repeated a page without advancing");
      }
      if (page.length < pageLimit) return { rows, complete: true, nextCursor: null };
      if (rows.length >= maxRows) {
        if (!offsetSupported) {
          throw new Error("skill-miner bounded scan cannot continue without query offset support");
        }
        return { rows, complete: false, nextCursor: { offset } };
      }
    } catch (error) {
      if (useWhere) {
        safeDebug(logger, "skill-miner.where-fallback", error);
        useWhere = false;
        nextPage = null;
        rows.length = 0;
        seenIds.clear();
        offset = startOffset;
        continue;
      }
      safeDebug(logger, "skill-miner.page", error, { offset });
      throw error;
    }
  }
  return {
    rows,
    complete: false,
    nextCursor: { offset },
  };
}

function isExplicitAdmissibleStatus(row) {
  const raw = row?.epistemicStatus == null ? "" : String(row.epistemicStatus);
  return raw === "observed" || raw === "corroborated" || raw === "trusted";
}

function filterSkillRows(rows, lookbackCutoff, loadScope, admission = {}) {
  return rows
    .filter(r => r.status === "active" || !r.status)
    .filter(r => SKILL_EVIDENCE_CATEGORIES.includes(r.category))
    .filter((row) => {
      if (!isAdmissibleSkillEvidence(row, admission)) return false;
      if (isExplicitAdmissibleStatus(row)) {
        const ts = toFiniteMs(row.createdAt) ?? Number(row.createdAt) ?? 0;
        return ts >= lookbackCutoff;
      }
      return true;
    })
    .filter((row) => {
      if (loadScope.partition) {
        if (isSkillMemoryInPartition(row, loadScope.requestContext, loadScope.partition)) return true;
        return !loadScope.strict && isLegacySkillRow(row, loadScope.expectedAgentId);
      }
      return !loadScope.strict && isLegacySkillRow(row, loadScope.expectedAgentId);
    })
    .map(r => ({
      id: r.id,
      text: r.text || "",
      category: r.category,
      origin: r.origin || "dm",
      rawOrigin: r.origin == null ? "" : String(r.origin),
      sessionKey: r.sessionKey == null ? "" : String(r.sessionKey),
      sourceSessionKey: r.sourceSessionKey == null ? "" : String(r.sourceSessionKey),
      groupTitle: r.groupTitle == null ? "" : String(r.groupTitle),
      epistemicStatus: r.epistemicStatus == null ? "" : String(r.epistemicStatus),
      sourceMessageRole: r.sourceMessageRole == null ? "" : String(r.sourceMessageRole),
      sourceMessageId: r.sourceMessageId == null ? "" : String(r.sourceMessageId),
      sourceTurnId: r.sourceTurnId == null ? "" : String(r.sourceTurnId),
      chunkGroupId: r.chunkGroupId == null ? "" : String(r.chunkGroupId),
      retrievalCount: Number(r.retrievalCount || 0),
      contradictory: r.contradictory === true,
      status: r.status || "",
      scope: r.scope || "agent-private",
      agentId: r.agentId || "",
      storedBy: r.storedBy || "",
      workspaceId: r.workspaceId || "",
      workspaceKey: r.workspaceKey || "",
      ownerUserId: r.ownerUserId || "",
      createdAt: r.createdAt || 0,
    }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function categoryWhere() {
  return `(${SKILL_EVIDENCE_CATEGORIES.map((c) => `category = ${sqlLiteral(c)}`).join(" OR ")})`;
}

/**
 * Partitioned LIMIT-1 check for post-cutoff empty epistemic rows.
 * Independent of scan pagination. Any hit closes the legacy path.
 * @param {object} table
 * @param {number} since
 * @param {object|null} partition
 * @param {object} [logger]
 * @returns {Promise<boolean>} true if a post-cutoff empty row exists
 */
export async function hasPostCutoffEmptySkillEvidence(table, since, partition, logger) {
  if (!table || typeof table.query !== "function" || !Number.isFinite(since) || since <= 0) {
    return true;
  }
  const felder = await readSchemaFields(table, logger);
  const hat = (name) => felder.includes(name);
  const parts = [categoryWhere()];
  if (hat("createdAt")) parts.push(`createdAt >= ${Math.floor(since)}`);
  if (hat("epistemicStatus")) {
    parts.push("(epistemicStatus = '' OR epistemicStatus IS NULL)");
  }
  if (partition && hat("scope")) parts.push(`scope = ${sqlLiteral(partition.scope)}`);
  const where = parts.join(" AND ");
  try {
    let query = table.query();
    if (typeof query.where === "function") query = query.where(where);
    else return true;
    if (typeof query.limit === "function") query = query.limit(1);
    const page = await query.toArray();
    if (!Array.isArray(page)) return true;
    return page.some((row) => {
      const raw = row?.epistemicStatus == null ? "" : String(row.epistemicStatus);
      if (raw !== "") return false;
      if (!hat("createdAt")) return true;
      const ts = Number(row.createdAt);
      return Number.isFinite(ts) && ts >= since;
    });
  } catch (error) {
    safeDebug(logger, "skill-miner.legacy-preflight", error);
    return true;
  }
}

async function scanMemories(db, lookbackDays, opts = {}) {
  if (!db || !db.table) return { memories: [], complete: true, nextCursor: null };
  if (typeof db.table.checkoutLatest === "function") {
    await db.table.checkoutLatest();
  }
  const now = toFiniteMs(opts.now) || Date.now();
  const cutoff = now - lookbackDays * 86400000;
  const pageSize = boundedPositiveInteger(opts.scanLimit, DEFAULT_SKILL_SCAN_LIMIT);
  const maxRows = boundedPositiveInteger(opts.maxScanRows, DEFAULT_SKILL_MAX_SCAN_ROWS);
  const loadScope = resolveSkillLoadScope(opts);
  const admission = opts.admission || { legacyOpen: false, cutoff: 0 };
  const whereClause = await buildEvidenceWhere(db.table, cutoff, loadScope.partition, opts.logger, admission);
  const scan = await readPagedRows(db.table, whereClause, {
    pageSize,
    maxRows,
    startOffset: normalizeSkillScanCursor(opts.scanCursor)?.offset || 0,
    logger: opts.logger,
  });
  return {
    memories: filterSkillRows(scan.rows, cutoff, loadScope, admission),
    complete: scan.complete,
    nextCursor: scan.nextCursor,
  };
}

/**
 * Lädt Kandidaten-Evidenz für das Skill-Mining.
 *
 * Pushdown statt Nachfiltern: vorher entschied der Deckel, WELCHE Zeilen
 * überhaupt betrachtet wurden. LanceDB liefert in Einfügereihenfolge, der Präfix
 * waren also die ältesten Zeilen — auf Tabellen über dem Deckel lagen sie
 * sämtlich außerhalb des Rückschaufensters. Live gemessen erreichte der Scan auf
 * bernhardine und main 0 Zeilen, mit Pushdown 589 bzw. 323. Das Epistemic-Gate
 * wurde damit nie erreicht.
 *
 * @param {object} db Objekt mit `.table`.
 * @param {number} lookbackDays
 * @param {{scanLimit?: number, maxScanRows?: number, requestContext?: object, aclPartition?: object, ownershipPartition?: object, agentId?: string, logger?: object}} [opts]
 */
export async function loadMemories(db, lookbackDays, opts = {}) {
  const scan = await scanMemories(db, lookbackDays, opts);
  return scan.memories;
}

/**
 * Hash the evidence and extraction policy without persisting memory plaintext.
 * @param {object} group Evidence group.
 * @param {object} [policy] Model, prompt version and confidence policy.
 * @returns {string} Versioned decision fingerprint.
 */
export function clusterFingerprint(group, policy = {}) {
  const memories = (Array.isArray(group?.memories) ? group.memories : [])
    .map((m) => [String(m.id || ""), m.text || "", m.epistemicStatus || "", m.category || "",
      m.sourceMessageRole || "", m.contradictory === true, (m.retrievalCount || 0) >= 3])
    .sort((a, b) => a[0].localeCompare(b[0]) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const context = [policy.model || "", policy.kind || "", policy.baseUrl || "",
    policy.promptVersion || SKILL_EXTRACTION_PROMPT_VERSION,
    policy.minConfidence ?? 0.6, policy.minEvidenceScore ?? 3, policy.catalogue || ""];
  return createHash("sha256").update(JSON.stringify([SKILL_DECISION_CACHE_VERSION, memories, context])).digest("hex").slice(0, 24);
}

function reusableClusterDecision(entry, now) {
  const ttl = Object.hasOwn(CLUSTER_MEMO_TTL_MS, entry?.reason) ? CLUSTER_MEMO_TTL_MS[entry.reason] : 0;
  return entry?.version === SKILL_DECISION_CACHE_VERSION
    && ttl > 0
    && Number.isFinite(entry.at) && entry.at <= now && now - entry.at < ttl;
}

function readClusterMemo(statePath, stateId, logger) {
  if (!statePath || !existsSync(statePath)) return {};
  try {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const memo = state?.[SKILL_MINER_CLUSTER_MEMO_KEY]?.[stateId];
    return memo && typeof memo === "object" ? memo : {};
  } catch (error) {
    safeDebug(logger, "skill-miner.cluster-memo-read", error);
    return {};
  }
}

/**
 * Merkt sich Cluster, die nichts ergeben haben (zu unsicher, Name gesperrt).
 * Ohne das zahlt jeder Nachtlauf denselben Modellaufruf fuer dieselbe Evidenz.
 */
async function writeClusterMemo(statePath, stateId, entries, neoStore) {
  if (!statePath || entries.size === 0) return;
  await updateJobState(statePath, (data) => {
    const state = data || {};
    state[SKILL_MINER_CLUSTER_MEMO_KEY] = state[SKILL_MINER_CLUSTER_MEMO_KEY] || {};
    const memo = { ...(state[SKILL_MINER_CLUSTER_MEMO_KEY][stateId] || {}) };
    for (const [fingerprint, reason] of entries) memo[fingerprint] = { reason, at: Date.now(), version: SKILL_DECISION_CACHE_VERSION };
    const pruned = Object.entries(memo)
      .sort(([, left], [, right]) => (right?.at || 0) - (left?.at || 0))
      .slice(0, SKILL_MINER_CLUSTER_MEMO_MAX);
    state[SKILL_MINER_CLUSTER_MEMO_KEY][stateId] = Object.fromEntries(pruned);
    return state;
  }, neoStore);
}

/**
 * Mine deterministic skill candidates for one agent from trusted memories.
 * @param {object} db
 * @param {string} agent
 * @param {{dryRun?: boolean, runBudget?: {remaining:number, queueFull:boolean}, requestContext?: object, aclPartition?: object, ownershipPartition?: object, workspaceDir?: string, workspaceKey?: string, logger?: object, skillWorkshop?: object, requireSkillWorkshop?: boolean}} [opts]
 * @returns {Promise<object>}
 */
export async function runSkillMiner(db, agent, opts = {}) {
  const logger = opts.logger || { info: () => {}, warn: () => {} };
  const workspaceDir = opts.workspaceDir;
  const workspaceKey = opts.workspaceKey || workspaceDir || null;

  if (!workspaceDir) {
    logger.warn?.(`skill-miner[${agent}]: skipped — missing workspaceDir`);
    return { timestamp: new Date().toISOString(), agent, skipped: true, reason: "missing_workspace_dir" };
  }

  const mergedOpts = { ...DEFAULT_OPTS, ...opts };
  const { maxPerRun, minConfidence, minEvidenceScore, lookbackDays, llmCfg, callLlm } = mergedOpts;
  const loadScope = resolveSkillLoadScope({ ...mergedOpts, agentId: agent, logger });
  const hasPartitionIntent = Boolean(opts.requestContext || opts.aclPartition || opts.ownershipPartition || opts.partition);
  if (hasPartitionIntent && !loadScope.partition) {
    logger.warn?.(`skill-miner[${agent}]: skipped — ACL partition unavailable`);
    return { timestamp: new Date().toISOString(), agent, skipped: true, reason: "acl_partition_missing" };
  }
  const partitionKey = loadScope.partition?.key || "legacy";
  const rateLimitWorkspaceKey = loadScope.partition
    ? `${workspaceKey || "default"}:acl:${partitionKey}`
    : workspaceKey;
  const scanStateId = skillScanStateId(agent, workspaceKey, loadScope.partition);
  const lockStaleMs = Number.isFinite(mergedOpts.lockStaleMs)
    ? mergedOpts.lockStaleMs
    : DEFAULT_SKILL_MINER_LOCK_STALE_MS;

  // Rate limit gegen doppelte Ausloeser, nicht gegen die naechste Nacht.
  const statePath = join(workspaceDir, "run-state.json");
  const rateLimit = checkJobRateLimit("skill-miner", agent, rateLimitWorkspaceKey, SKILL_MINER_RATE_LIMIT_MS, statePath);
  if (!rateLimit.allowed) {
    logger.warn?.(`skill-miner[${agent}]: rate limited — ${Math.ceil(rateLimit.remainingMs / 3600000)}h remaining`);
    return { timestamp: new Date().toISOString(), agent, skipped: true, reason: "rate_limited", remainingMs: rateLimit.remainingMs };
  }

  // Atomic Lock
  const lockPath = join(workspaceDir, "locks", `skill-miner-${agent}-${partitionKey}.lock`);
  let lockAcquired = null;
  try {
    lockAcquired = acquireJobLock(lockPath, { staleMs: lockStaleMs, hardCeilingMs: lockStaleMs * JOB_LOCK_HARD_CEILING_FACTOR });
  } catch (lockErr) {
    logger.warn?.(`skill-miner[${agent}]: lock held — ${describeError(lockErr)}`);
    return { timestamp: new Date().toISOString(), agent, skipped: true, reason: "lock_held" };
  }

  let proposalsCreated = 0;
  let scanned = 0;
  let skippedLowConfidence = 0;
  let extractionFailures = 0;
  let skippedLowEvidence = 0;
  let skippedDuplicate = 0;
  let workshopPublishFailed = 0;
  let skippedArchivedTarget = 0;
  let workshopQueueFull = 0;
  // Set by the first queue-full refusal: the rest of the run does not ask the host again.
  const runBudget = opts.runBudget ?? { remaining: maxPerRun, queueFull: false };
  let workshopPublishRolledBack = 0;
  let workshopOrphaned = 0;
  let proposalPersistFailed = 0;
  let autoApplied = 0;
  let autoApplyFailed = 0;
  let autoApplySkippedReview = 0;
  let autoApplySkippedConfidence = 0;
  let skippedKnownCluster = 0;
  let llmCalls = 0;
  let extractionBudgetExhausted = false;
  const pushMessages = [];

  try {
    if (db && typeof db.init === "function") {
      await db.init();
    }

    const cutoffState = opts.cutoffState
      || (opts.baseDbPath
        ? ensureEpistemicCutoff(opts.baseDbPath, opts.now)
        : { ok: false, since: 0, legacyOpen: false, reason: "cutoff_absent" });
    let legacyOpen = cutoffState.legacyOpen === true && cutoffState.ok === true;
    if (legacyOpen) {
      const dirty = await hasPostCutoffEmptySkillEvidence(
        db.table,
        cutoffState.since,
        loadScope.partition,
        logger,
      );
      if (dirty) {
        legacyOpen = false;
        logger.warn?.(`skill-miner[${agent}]: legacy path closed — post-cutoff empty epistemic row`);
      }
    }
    const admission = { cutoff: cutoffState.since, legacyOpen };

    const scan = await scanMemories(db, lookbackDays, {
      ...opts,
      agentId: agent,
      requestContext: opts.requestContext,
      aclPartition: opts.aclPartition || opts.ownershipPartition || opts.partition,
      scanCursor: readSkillScanCursor(statePath, scanStateId, logger),
      logger,
      admission,
      now: opts.now,
    });
    const memories = scan.memories;
    scanned = memories.length;
    logger.info?.(`skill-miner[${agent}]: ${scanned} memories scanned (last ${lookbackDays}d)`);

    const baseGroups = aggregateEvidence(memories, {
      trustedOnly: false,
      workspaceAliases: loadScope.requestContext?.workspaceAliases,
      requestContext: loadScope.requestContext,
      aclPartition: loadScope.partition,
    });
    const preparedGroups = prepareSkillEvidenceGroups(memories, baseGroups, loadScope.requestContext?.workspaceAliases);
    const groups = opts.autoApply === true
      ? prioritizeAutoApplyGroups(memories, preparedGroups, {
        policy: opts.autoApplyEvidence,
        workspaceAliases: loadScope.requestContext?.workspaceAliases,
        requestContext: loadScope.requestContext,
        aclPartition: loadScope.partition,
      })
      : preparedGroups;
    const catalogue = selectSkillCatalogue(readProposals(workspaceDir), {
      agentId: agent,
      ownership: loadScope.partition,
      workspaceAliases: loadScope.requestContext?.workspaceAliases,
    });
    const catalogueHash = createHash("sha256").update(JSON.stringify(catalogue.map(p => [
      p.id, p.skillName, p.status, p.instructions, p.updatedAt || "",
    ]))).digest("hex");
    logger.info?.(`skill-miner[${agent}]: ${groups.length} evidence groups formed`);

    const clusterMemo = readClusterMemo(statePath, scanStateId, logger);
    const newClusterMemo = new Map();

    const decisionPolicy = {
      model: (Object.hasOwn(llmCfg?.agentModels ?? {}, agent) && llmCfg.agentModels[agent]) || llmCfg?.model || "host-default",
      kind: llmCfg?.kind || "", baseUrl: llmCfg?.baseUrl || "", minConfidence, minEvidenceScore,
      catalogue: catalogueHash,
    };
    for (const group of groups) {
      if (proposalsCreated >= maxPerRun || runBudget.remaining <= 0) break;
      if (group.score < minEvidenceScore) {
        skippedLowEvidence++;
        continue;
      }

      // 7.12.50: Dieselbe Evidenzmenge hat schon einmal nichts ergeben — ohne
      // neue Erinnerung im Cluster waere auch dieser Aufruf umsonst.
      const fingerprint = clusterFingerprint(group, decisionPolicy);
      if (reusableClusterDecision(clusterMemo[fingerprint], Date.now())) {
        skippedKnownCluster++;
        continue;
      }

      // Known from the Workshop sync (option): the host's draft queue is full, so a model call could not be published.
      if (!opts.dryRun && (runBudget.queueFull
        || (opts.requireSkillWorkshop === true && Number.isFinite(opts.hostDraftCount) && opts.hostDraftCount >= 50))) {
        runBudget.queueFull = true;
        workshopQueueFull++;
        continue;
      }
      if (llmCalls >= Math.min(8, Math.max(1, maxPerRun))) {
        extractionBudgetExhausted = true;
        break;
      }
      llmCalls++;
      const candidate = await extractSkillFromEvidence(group, {
        existingSkills: relevantSkillCatalogue(group, catalogue),
        minConfidence,
        agentId: agent,
        callLlm,
        llmCfg,
        timeoutMs: 30000,
        logger,
      });
      if (candidate.skip) {
        if (candidate.reason === "low_confidence") {
          skippedLowConfidence++;
          newClusterMemo.set(fingerprint, "low_confidence");
        } else {
          extractionFailures++;
        }
        continue;
      }
      if (candidate.confidence < minConfidence) {
        skippedLowConfidence++;
        newClusterMemo.set(fingerprint, "low_confidence");
        continue;
      }

      const evidenceMemories = group.memories.filter(m => !candidate.evidenceMemoryIds || candidate.evidenceMemoryIds.includes(m.id));
      const evidenceOrigins = collectIndependentEvidenceOrigins(evidenceMemories);
      const autoApplyEligibility = assessAutoApplyEvidenceEligibility(evidenceMemories, {
        policy: opts.autoApplyEvidence,
      });
      // Optional confidence floor for unattended auto-apply (default off). A missing
      // or non-finite confidence counts as below the floor. Adds to the evidence rule.
      const autoApplyMinConfidence = Number.isFinite(opts.autoApplyMinConfidence) ? opts.autoApplyMinConfidence : null;
      const confidenceHold = autoApplyMinConfidence !== null && !(candidate.confidence >= autoApplyMinConfidence);
      const proposal = {
        id: randomUUID(),
        proposedAt: new Date().toISOString(),
        skillName: candidate.skillName,
        skillTitle: candidate.skillTitle,
        description: candidate.description,
        instructions: candidate.instructions,
        benefit: candidate.benefit || "",
        examples: candidate.examples,
        evidence: {
          memoryIds: candidate.evidenceMemoryIds || group.memories.map(m => m.id),
          independentOriginCount: evidenceOrigins.count,
          independentOrigins: evidenceOrigins.keys,
          score: group.score,
          llmConfidence: candidate.confidence,
          grade: skillEvidenceGrade(evidenceMemories),
          autoApplyEligible: autoApplyEligibility.eligible,
          autoApplyEligibilityReason: autoApplyEligibility.reason,
          ...(confidenceHold ? { autoApplyHold: "low_confidence_for_auto_apply", autoApplyMinConfidence: autoApplyMinConfidence } : {}),
        },
        category: candidate.category,
        status: "pending_review",
        agentId: agent,
        workspaceKey,
        aclBindings: group.ownership || null,
      };

      const related = findRelatedSkill({ ...candidate, evidence: proposal.evidence }, catalogue);
      if (related && (related.kind === "duplicate" || related.proposal.status !== "active"
        || catalogue.some(p => p.skillName === related.proposal.skillName && ["pending_review", "activation_partial"].includes(p.status)))) {
        skippedDuplicate++;
        newClusterMemo.set(fingerprint, "duplicate");
        continue;
      }
      // Extensions are handled through the versioned Workshop path below.
      if (related) {
        proposal.updateOf = related.proposal.id;
        proposal.skillName = related.proposal.skillName;
        proposal.skillTitle = related.proposal.skillTitle;
      }
      if (!proposal.updateOf && isSkillNameBlocked(workspaceDir, proposal.skillName)) {
        skippedDuplicate++;
        newClusterMemo.set(fingerprint, "blocked_name");
        continue;
      }

      // Dry runs count simulated proposals as before, including extensions.
      // Keep them in this run's catalogue only, never in the proposal ledger.
      if (opts.dryRun) {
        catalogue.push(proposal);
        proposalsCreated++;
        continue;
      }
      if (opts.requireSkillWorkshop === true || proposal.updateOf) {
        const publishMethod = proposal.updateOf ? "updateProposal" : "createProposal";
        // Known from the Workshop sync (option): skip without any host call.
        if (opts.hostArchivedNames instanceof Set && opts.hostArchivedNames.has(proposal.skillName)) {
          skippedArchivedTarget++;
          newClusterMemo.set(fingerprint, "archived_target");
          logger.warn?.(`skill-miner[${agent}]: ${describeText(proposal.skillName)} is archived in the OpenClaw Skill Workshop; skipped`);
          continue;
        }
        if (typeof opts.skillWorkshop?.[publishMethod] !== "function") {
          workshopPublishFailed++;
          logger.warn?.(
            `skill-miner[${agent}]: OpenClaw Skill Workshop capability unavailable; proposal ${describeText(proposal.skillName)} was not persisted`,
          );
          continue;
        }
        try {
          const published = await opts.skillWorkshop[publishMethod]({ agentId: agent, proposal });
          if (
            !published
            || typeof published.proposalId !== "string"
            || typeof published.revisionHash !== "string"
            || published.status !== "pending"
            || published.skillName !== proposal.skillName
          ) {
            throw new Error("OpenClaw Skill Workshop returned an invalid or mismatched proposal binding");
          }
          proposal.openClawWorkshop = {
            proposalId: published.proposalId,
            revisionHash: published.revisionHash,
            status: published.status,
            ...(proposal.updateOf ? { operation: "update", baseContentHash: published.baseContentHash } : {}),
          };
        } catch (error) {
          const code = error?.code;
          if (code === "workshop_target_archived") {
            // The curator archived the target: not a failure of this run, and no
            // reason to ask the model about the same evidence again tomorrow.
            skippedArchivedTarget++;
            newClusterMemo.set(fingerprint, "archived_target");
            safeWarn(logger, "skill-miner.workshop-target-archived", error, { agent, skill: describeText(proposal.skillName) });
            continue;
          }
          if (code === "workshop_draft_queue_full") {
            // The queue is shared with the host's own drafts and blocks every cluster,
            // not this one: counted, no memo, and no further host calls in this run.
            workshopQueueFull++;
            runBudget.queueFull = true;
            safeWarn(logger, "skill-miner.workshop-queue-full", error, {
              agent,
              skill: describeText(proposal.skillName),
              hint: "review the waiting Workshop drafts (/learn drafts in OpenClaw)",
            });
            continue;
          }
          workshopPublishFailed++;
          if (error.workshopOrphaned === true) workshopOrphaned++;
          if (error.workshopPublishRolledBack === true) workshopPublishRolledBack++;
          if (
            DETERMINISTIC_PUBLISH_FAILURES.has(code)
            && error.workshopOrphaned !== true
            && error.workshopPublishRolledBack !== true
          ) {
            newClusterMemo.set(fingerprint, "publish_failed");
          }
          safeWarn(logger, "skill-miner.workshop-publish", error, {
            agent,
            skill: describeText(proposal.skillName),
          });
          continue;
        }
      }

      let writeResult;
      try {
        writeResult = writeProposal(workspaceDir, proposal);
      } catch (error) {
        proposalPersistFailed++;
        writeResult = { written: false, reason: "persist_failed" };
        safeWarn(logger, "skill-miner.proposal-persist", error, {
          agent,
          skill: describeText(proposal.skillName),
        });
      }
      if (writeResult.written) {
        catalogue.push(proposal);
        proposalsCreated++;
        runBudget.remaining--;
        const pushMessage = {
          skillName: proposal.skillName,
          skillTitle: proposal.skillTitle,
          confidence: candidate.confidence,
        };
        // 7.12.48 + 7.23.2: Auto-Apply nur fuer gepruefte, direkte Evidenz
        // (corroborated/trusted, keine Gruppen- oder unbestaetigten observed-Belege).
        // Alle uebrigen Entwuerfe bleiben pending_review fuer die Owner-Freigabe.
        if (!opts.dryRun && opts.autoApply === true && typeof opts.activateProposal === "function") {
          if (!autoApplyEligibility.eligible) {
            autoApplySkippedReview++;
            logger.warn?.(`skill-miner[${agent}]: skipping auto-apply of ${describeText(proposal.skillName)} (${autoApplyEligibility.reason}); awaiting owner approval`);
          } else if (confidenceHold) {
            autoApplySkippedConfidence++;
            logger.warn?.(`skill-miner[${agent}]: skipping auto-apply of ${describeText(proposal.skillName)} (low_confidence_for_auto_apply: ${Number(candidate.confidence)} < ${autoApplyMinConfidence}); awaiting owner approval`);
          } else {
            try {
              const activation = await opts.activateProposal(proposal);
              if (activation?.ok === true) {
                autoApplied++;
                pushMessage.autoApplied = true;
                pushMessage.activationStatus = activation.status || "active";
              } else {
                autoApplyFailed++;
                logger.warn?.(`skill-miner[${agent}]: auto-apply of ${describeText(proposal.skillName)} declined: ${describeText(activation?.reason || activation?.text || "unknown")}`);
              }
            } catch (error) {
              autoApplyFailed++;
              safeWarn(logger, "skill-miner.auto-apply", error, { agent, skill: describeText(proposal.skillName) });
            }
          }
        }
        pushMessages.push(pushMessage);
      } else {
        if (writeResult.reason !== "persist_failed") {
          skippedDuplicate++;
          newClusterMemo.set(fingerprint, "blocked_name");
        }
        if (proposal.openClawWorkshop) {
          try {
            if (typeof opts.skillWorkshop?.rejectProposal !== "function") {
              throw new Error("OpenClaw Skill Workshop reject capability unavailable");
            }
            const rejected = await opts.skillWorkshop.rejectProposal({
              agentId: agent,
              proposalId: proposal.openClawWorkshop.proposalId,
              expectedRevisionHash: proposal.openClawWorkshop.revisionHash,
            });
            if (
              rejected?.proposalId !== proposal.openClawWorkshop.proposalId
              || rejected?.status !== "rejected"
            ) {
              throw new Error("OpenClaw Skill Workshop returned an invalid rollback result");
            }
            workshopPublishRolledBack++;
          } catch (error) {
            workshopOrphaned++;
            safeWarn(logger, "skill-miner.workshop-rollback", error, {
              agent,
              skill: describeText(proposal.skillName),
              proposalId: proposal.openClawWorkshop.proposalId,
            });
          }
        }
      }
    }

    logger.info?.(`skill-miner[${agent}]: ${proposalsCreated} proposals created, ${skippedLowEvidence} low-evidence skipped, ${skippedLowConfidence} low-confidence skipped, ${skippedDuplicate} duplicate skipped, ${skippedArchivedTarget} archived-target skipped, ${workshopQueueFull} queue-full, ${autoApplied} auto-applied, ${autoApplyFailed} auto-apply failed, ${autoApplySkippedConfidence} held by confidence floor, ${skippedKnownCluster} known clusters skipped`);

    if (!opts.dryRun) {
      try {
        await writeClusterMemo(statePath, scanStateId, newClusterMemo, opts.neoStore);
      } catch (error) {
        safeWarn(logger, "skill-miner.cluster-memo-write", error, { agent });
      }
    }

    const report = {
      timestamp: new Date().toISOString(),
      agent,
      scanned,
      proposalsCreated,
      ...(opts.dryRun ? { proposalsPlanned: proposalsCreated } : {}),
      skippedLowEvidence,
      skippedLowConfidence,
      extractionFailures,
      skippedDuplicate,
      skippedArchivedTarget,
      workshopQueueFull,
      workshopPublishFailed,
      workshopPublishRolledBack,
      workshopOrphaned,
      proposalPersistFailed,
      skippedKnownCluster,
      llmCalls,
      extractionBudgetExhausted,
      autoApplied,
      autoApplyFailed,
      autoApplySkippedReview,
      autoApplySkippedConfidence,
      pushMessages,
      dryRun: opts.dryRun === true,
      scanComplete: scan.complete,
      aclBindings: loadScope.partition || null,
    };

    if (!scan.complete) {
      if (!opts.dryRun) {
        await writeSkillScanCursor(statePath, scanStateId, scan.nextCursor, loadScope.partition, opts.neoStore);
      }
      logger.info?.(`skill-miner[${agent}]: scan bounded at ${scanned} memories; continuation cursor persisted`);
      return report;
    }

    if (!opts.dryRun) {
      // EOF is the only point at which an old continuation can be retired.
      await clearSkillScanCursor(statePath, scanStateId, opts.neoStore);
    }

    if (workspaceDir && !opts.dryRun) {
      try {
        const reportDir = join(workspaceDir, ".adaptive-learning");
        if (!existsSync(reportDir)) mkdirSync(reportDir, { recursive: true });
        const reportPath = join(reportDir, "skill-miner-report.jsonl");
        appendJsonlLines(reportPath, [report]);
      } catch (err) {
        logger.warn?.(`skill-miner[${agent}]: report append failed: ${describeError(err)}`);
      }
    }

    if (!opts.dryRun) {
      await recordJobRun("skill-miner", agent, rateLimitWorkspaceKey, statePath, opts.neoStore);
    }

    return report;
  } finally {
    releaseJobLock(lockAcquired);
  }
}
