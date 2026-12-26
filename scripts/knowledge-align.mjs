#!/usr/bin/env node
/**
 * scripts/knowledge-align.mjs — bring KNOWLEDGE.md back in line (7.27.0).
 *
 * Until 7.27.0 the nightly knowledge_update cut the file at the token budget
 * (about 2026-10-30 to 2026-12-11) and still stamped the queued memories as
 * promoted (run-state.json `promotedKnowledge`). The memories exist in the
 * store; they are only missing from KNOWLEDGE.md. The fixed pipeline counts a
 * memory only when the new body shows it (lib/knowledge-update-budget.js
 * `verifyIntegratedMemories`); this script uses exactly that check on the
 * recorded promotions since --since and hands the missing, still active
 * memories back to the normal path:
 *
 *   1. the memory goes into the knowledge pending queue
 *      (`trackKnowledgePending`, reason "knowledge-align"), and
 *   2. its promotion stamp (id, content hash, timestamp) is removed from
 *      run-state.json, because the nightly run skips every stamped memory
 *      (`isKnowledgePromoted`). Without 2 the queue entry would be ignored.
 *
 * KNOWLEDGE.md itself is never edited and nothing is deleted: the nightly
 * knowledge_update integrates the queue (at most maxPromotionsPerRun per
 * night), through the fixed, truncation-safe path.
 *
 *   node scripts/knowledge-align.mjs --all
 *   node scripts/knowledge-align.mjs --agent <id> --show-ids
 *   node scripts/knowledge-align.mjs --all --apply --snapshot ~/.openclaw/.snapshots/plur1bus-YYYYMMDD-HHMMSS
 *
 * Options:
 *   --agent <id>             repeatable; agent whose workspace is aligned
 *   --all                    every agent of the OpenClaw config, with its own
 *                            workspace or the one the host gives it; an agent
 *                            whose workspace cannot be resolved is an error
 *   --since <YYYY-MM-DD>     only promotions stamped from this day on
 *                            (default 2026-10-30)
 *   --dry-run                default: read and count, write nothing; works
 *                            while the gateway runs (read-only opens)
 *   --apply                  write; needs the gateway stopped and --snapshot
 *   --snapshot <dir>         existing snapshot directory (scripts/backup-
 *                            snapshot.sh) that holds the agent's store
 *   --show-ids               print the ids of the memories that would be
 *                            re-queued; only together with exactly one
 *                            --agent (refused with --all or several agents:
 *                            other people's data). Ids only, never text
 *   --config <file>          default: the config of the running host (read-only)
 *   --base <dir>             default: the store configured by baseDbPath
 *                            and namespaces
 *   --json                   JSON report on stdout
 *   --allow-running-gateway  only for copies outside ~/.openclaw; with --apply
 *                            the workspaces must be copies too, so --config
 *                            has to name a config with their folders
 *
 * Output is numbers only: never memory text, ids or titles (except
 * --show-ids with a single --agent). The audit entry (destructive-ops.jsonl next to the
 * store, op "knowledge-align") holds counts, the snapshot path and the backup
 * directory only.
 *
 * Idempotent: a re-queued memory is no longer a recorded promotion, so a
 * second run finds nothing for it; memories already pending are not queued
 * twice. The pending queue holds 200 entries (KNOWLEDGE_PENDING_CAP); the
 * script fills only the free slots and leaves the rest stamped for the next
 * run, after the queue has been consumed.
 *
 * Rollback: before writing, run-state.json and knowledge-pending.json are
 * copied to <workspace>/.adaptive-learning/knowledge-align-<stamp>/ (named in
 * the audit entry); copy them back with the gateway stopped.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";

import { findHostAgent, hostAgentEntries, hostAgentId } from "../lib/featureModels.js";
import { stripFrontmatter } from "../lib/frontmatter.js";
import { writeFileAtomicSync } from "../lib/atomic-file.js";
import { computeContentHash } from "../lib/jobs/schicht15-tracker.js";
import {
  DEFAULT_CAP_TOKENS, assessKnowledgeResult, dropIncompleteTail, knowledgeBodyCapacityChars,
  knowledgeEntryLine, planKnowledgeBatch, resolveKnowledgeBudget, resolveKnowledgeUpdateMaxTokens, verifyIntegratedMemories,
} from "../lib/knowledge-update-budget.js";
import { levelValue } from "../lib/setup/experience-levels.js";
import { ROW_VERSION_FIELDS } from "../lib/memory-columns.js";
import { isRecallEntryLive, keepRowOfId } from "../lib/recall-pipeline.js";
import { tryAcquireOwnedLock, withRegistryLock } from "../lib/registry-lock.js";
import { appendDestructiveOpLog, resolveInside, safeAgentId, safeUuidList } from "../lib/sql-safety.js";
import {
  configuredStoreRoot, configuredWriterRoot, hostConfigPath, liveStoreRoots, openclawStateDir, readHostConfigFile,
  resolveConfiguredPath, snapshotWriterRoots,
} from "../lib/store-location.js";
import {
  KNOWLEDGE_LOCK_FILE, readKnowledgePendingSnapshot, trackKnowledgePending,
} from "../engine/knowledge/knowledge-pending.js";

import { describeAgents } from "./lib/installer-config.mjs";
import { checkApplyPreconditions, isInsideDir } from "./neo-origin-backfill.mjs";
import { isMain } from "./lib/is-main.mjs";

const require = createRequire(import.meta.url);

/** OpenClaw's default agent id; it falls back to `agents.defaults.workspace`. */
const DEFAULT_AGENT_ID = "main";
/** First night of the truncation (about 2026-10-30). */
export const DEFAULT_SINCE = "2026-10-30";
/** Pending queue size (KNOWLEDGE_PENDING_CAP in engine/knowledge/knowledge-pending.js). */
export const PENDING_CAP = 200;
/** Schema default before experience levels apply (zero means unlimited). */
export const FALLBACK_PROMOTIONS_PER_RUN = 0;
/** Reason stamped on queue entries written by this script. */
export const QUEUE_REASON = "knowledge-align";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PLUGIN_ID = "memory-lancedb-namespaced";

function describe(error) {
  return String(error?.message || error);
}

function readJsonFile(path, label) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`${label} unreadable: ${describe(error)}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} is not valid JSON (${describe(error)}); nothing done`);
  }
}

// ---------------------------------------------------------------------------
// CLI and configuration
// ---------------------------------------------------------------------------

/**
 * --show-ids prints memory ids of one agent's store, so it is allowed only
 * together with exactly one --agent (never with --all or several agents).
 * @param {{showIds: boolean, all: boolean, agents: string[]}} opts
 */
function assertShowIdsScope(opts) {
  if (opts.showIds && (opts.all || opts.agents.length !== 1)) {
    throw new Error("--show-ids is allowed only with exactly one --agent (not with --all or several agents)");
  }
}

/**
 * Parse the command line.
 * @param {string[]} argv arguments after the script name
 * @param {string} [home] home directory for the defaults
 * @returns {object} options
 */
export function parseArgs(argv, home = homedir()) {
  const opts = {
    agents: [], all: false, since: DEFAULT_SINCE, apply: false, snapshot: "", showIds: false, json: false,
    allowRunningGateway: false, config: hostConfigPath(process.env, home), stateDir: openclawStateDir(process.env, home), base: "",
  };
  const value = (index, flag) => {
    const v = argv[index];
    if (typeof v !== "string" || v === "" || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--agent") {
      const id = hostAgentId(safeAgentId(value(++i, a)));
      if (!opts.agents.includes(id)) opts.agents.push(id);
    } else if (a === "--all") opts.all = true;
    else if (a === "--since") {
      opts.since = value(++i, a);
      if (!DATE_RE.test(opts.since) || Number.isNaN(Date.parse(`${opts.since}T00:00:00Z`))) throw new Error("--since needs a date YYYY-MM-DD");
    } else if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--snapshot") opts.snapshot = resolve(value(++i, a));
    else if (a === "--show-ids") opts.showIds = true;
    else if (a === "--config") {
      opts.config = resolve(value(++i, a));
      opts.stateDir = dirname(opts.config);
    }
    else if (a === "--base") opts.base = resolve(value(++i, a));
    else if (a === "--json") opts.json = true;
    else if (a === "--allow-running-gateway") opts.allowRunningGateway = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (opts.agents.length === 0 && !opts.all) throw new Error("--agent <id> (repeatable) or --all is required");
  assertShowIdsScope(opts);
  return opts;
}

/**
 * Read the OpenClaw config (read-only) and resolve workspace, store directory
 * and promotion and token limits per agent.
 * @param {object} opts from parseArgs
 * @returns {{base: string, storeRoot: string, agents: Array<{agentId: string, workspaceDir: string|null, problem?: string, perRunLimit: number, knowledgeMaxTokens: number, limitFromConfig: boolean}>}}
 */
export function resolveAgentPaths(opts) {
  const configDir = opts.stateDir ?? dirname(opts.config);
  const config = readHostConfigFile(configDir, opts.config, { agents: opts.all, allowInclude: Boolean(opts.base) });
  if (!config) throw new Error(`config not found: ${opts.config}`);
  const pluginCfg = config.plugins?.entries?.[PLUGIN_ID]?.config || {};
  const base = opts.base || configuredWriterRoot(pluginCfg, configDir);
  const limit = Number(pluginCfg.schicht15?.maxPromotionsPerRun);
  const limitFromConfig = Number.isFinite(limit) && limit >= 0;
  // Without a `workspace` of its own an agent has the folder the host gives it.
  const given = new Map(describeAgents({ stateDir: configDir, host: config }).map((agent) => [agent.id, agent]));
  const shared = config.agents?.defaults?.workspace;
  const isPath = (value) => typeof value === "string" && value.trim() !== "";
  const workspaceOf = (agentId) => {
    const own = findHostAgent(config, agentId)?.workspace;
    if (isPath(own)) return { workspaceDir: resolveConfiguredPath(own.trim(), configDir) };
    if (given.has(agentId)) return { workspaceDir: given.get(agentId).workspace, problem: given.get(agentId).problem };
    if (agentId === DEFAULT_AGENT_ID && isPath(shared)) return { workspaceDir: resolveConfiguredPath(shared.trim(), configDir) };
    return { workspaceDir: null, problem: "not configured" };
  };
  const ids = new Set(opts.agents);
  if (opts.all) {
    for (const entry of hostAgentEntries(config)) if (isPath(entry?.id)) ids.add(hostAgentId(entry.id));
    for (const { id, assumed } of given.values()) if (!assumed) ids.add(id);
    if (isPath(shared)) ids.add(DEFAULT_AGENT_ID);
  }
  const agents = [...ids].map((agentId) => {
    const { workspaceDir, problem } = workspaceOf(agentId);
    if (!workspaceDir && opts.agents.includes(agentId)) throw new Error(`agent ${agentId}: no workspace in ${opts.config} (${problem})`);
    const { cap: knowledgeMaxTokens } = resolveKnowledgeBudget(pluginCfg.schicht15, agentId);
    const perRunLimit = levelValue(pluginCfg, agentId, "schicht15.maxPromotionsPerRun",
      limitFromConfig ? Math.floor(limit) : FALLBACK_PROMOTIONS_PER_RUN, { raw: pluginCfg });
    return { agentId, workspaceDir, ...(workspaceDir ? {} : { problem }), knowledgeMaxTokens, perRunLimit, limitFromConfig };
  });
  return { base, storeRoot: configuredStoreRoot(pluginCfg, configDir), agents };
}

// ---------------------------------------------------------------------------
// Memory rows (read-only)
// ---------------------------------------------------------------------------

const ROW_COLUMNS = ["id", "text", "category", "scope", "importance", "status", "expiresAt", "epistemicStatus", "validFrom", "validUntil", ...ROW_VERSION_FIELDS];

/**
 * Default memory loader: the agent's own LanceDB table, read-only.
 * @param {string} base store directory (<base>/<agentId>)
 * @returns {(agentId: string, ids: string[]) => Promise<Map<string, object>>}
 */
export function createLanceMemoryLoader(base) {
  return async (agentId, ids) => {
    const rows = new Map();
    if (ids.length === 0) return rows;
    const dir = resolveInside(base, safeAgentId(agentId));
    if (!existsSync(dir)) throw new Error(`no store for agent ${agentId} under ${base}`);
    const lancedb = require("@lancedb/lancedb");
    const db = await lancedb.connect(dir);
    const table = await db.openTable("memories");
    try {
      const fields = new Set(((await table.schema())?.fields || []).map((f) => f.name));
      const columns = ROW_COLUMNS.filter((name) => fields.has(name));
      for (let i = 0; i < ids.length; i += 100) {
        const inList = safeUuidList(ids.slice(i, i + 100), 100);
        if (inList === null) continue;
        for (const row of await table.query().where(`id IN (${inList})`).select(columns).toArray()) keepRowOfId(rows, row);
      }
    } finally {
      table.close?.();
    }
    return rows;
  };
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

/**
 * Recorded promotions of one agent since `sinceMs`: the union over all
 * `schicht15:<workspaceKey>:<agentId>` entries of run-state.json.
 * @param {object|null} state parsed run-state.json
 * @param {string} agentId
 * @param {number} sinceMs
 * @returns {{keys: string[], since: Map<string, number>, unstamped: number, total: number}}
 */
export function collectPromotions(state, agentId, sinceMs) {
  const promoted = state?.promotedKnowledge && typeof state.promotedKnowledge === "object" ? state.promotedKnowledge : {};
  const keys = Object.keys(promoted).filter((key) => key.startsWith("schicht15:") && key.endsWith(`:${agentId}`));
  const since = new Map();
  const all = new Set();
  let unstamped = 0;
  for (const key of keys) {
    const entry = promoted[key] || {};
    const stamps = entry.promotedAt && typeof entry.promotedAt === "object" ? entry.promotedAt : {};
    for (const id of Array.isArray(entry.ids) ? entry.ids : []) {
      if (typeof id !== "string" || all.has(id)) continue;
      all.add(id);
      const at = Number(stamps[id]);
      if (!Number.isFinite(at) || at <= 0) { unstamped++; continue; }
      if (at >= sinceMs) since.set(id, at);
    }
  }
  return { keys, since, unstamped, total: all.size };
}

/**
 * Report body size, capacity in characters, token budget and a cut-off tail.
 * @param {string} workspaceDir
 * @param {number} [cap] Effective output limit.
 * @returns {{exists: boolean, body: string, summary: object}}
 */
export function inspectKnowledgeFile(workspaceDir, cap = DEFAULT_CAP_TOKENS) {
  const path = resolveInside(workspaceDir, "memory", "KNOWLEDGE.md");
  const capacityChars = knowledgeBodyCapacityChars(cap);
  if (!existsSync(path)) return { exists: false, body: "", summary: { exists: false, capacityChars } };
  const content = readFileSync(path, "utf8");
  const { body } = stripFrontmatter(content);
  const tail = assessKnowledgeResult({ currentBody: "", updatedBody: body });
  const truncatedTail = dropIncompleteTail(body).dropped || (!tail.ok && tail.reason === "incomplete-last-line");
  return {
    exists: true,
    body,
    summary: {
      exists: true,
      bytes: Buffer.byteLength(content, "utf8"),
      bodyChars: body.length,
      truncatedTail,
      endsWithNewline: content.endsWith("\n"),
      budgetTokens: resolveKnowledgeUpdateMaxTokens(body, { cap }),
      capacityChars,
      fitsBudget: body.length <= capacityChars,
    },
  };
}

/**
 * Analyse one agent (read-only): which recorded promotions are missing from
 * KNOWLEDGE.md and what would be re-queued. Estimated nights are null when
 * pre-compaction is required or no card fits.
 * @param {{agentId: string, workspaceDir: string, perRunLimit: number, knowledgeMaxTokens?: number}} agent
 * @param {{since: string}} opts
 * @param {{loadMemories: (agentId: string, ids: string[]) => Promise<Map<string, object>>, now?: number}} deps
 * @returns {Promise<{counts: object, requeue: object[], alreadyPendingRows: object[], unstampIds: string[], promotionKeys: string[]}>}
 */
export async function analyzeAgent(agent, opts, deps) {
  const { agentId, workspaceDir, perRunLimit, knowledgeMaxTokens: cap = DEFAULT_CAP_TOKENS } = agent;
  const sinceMs = Date.parse(`${opts.since}T00:00:00Z`);
  const now = Number.isFinite(deps.now) ? deps.now : Date.now();
  const statePath = resolveInside(workspaceDir, "run-state.json");
  const promotions = collectPromotions(readJsonFile(statePath, `run-state.json of ${agentId}`), agentId, sinceMs);
  const knowledge = inspectKnowledgeFile(workspaceDir, cap);

  const ids = [...promotions.since.keys()].filter((id) => UUID_RE.test(id));
  const rows = await deps.loadMemories(agentId, ids);

  let gone = 0;
  let inactive = 0;
  for (const id of ids) {
    const row = rows.get(id);
    if (!row) { gone++; continue; }
    if (!isRecallEntryLive(row, now)) inactive++;
  }
  // Same check as the nightly run: found = shown in the body (any status).
  const { verified, missing } = verifyIntegratedMemories(knowledge.body, [...rows.values()].map((row) => ({ ...row, id: String(row.id) })));
  const foundIds = new Set(verified.map((m) => m.id));
  const missingLive = missing.filter((m) => isRecallEntryLive(m, now));
  const missingInactive = missing.length - missingLive.length;

  const pendingState = readKnowledgePendingSnapshot(workspaceDir, { readOnly: true });
  const pendingForAgent = new Set(pendingState.pending.filter((p) => p.sourceAgent === agentId).map((p) => p.memoryId));
  const alreadyPending = missingLive.filter((m) => pendingForAgent.has(m.id));
  const candidates = missingLive.filter((m) => !pendingForAgent.has(m.id));
  const freeSlots = Math.max(0, PENDING_CAP - pendingState.pending.length);
  // Highest importance first: it is what the cap would keep anyway.
  candidates.sort((a, b) => (Number(b.importance ?? 0.5) - Number(a.importance ?? 0.5)) || String(a.id).localeCompare(String(b.id)));
  const requeue = candidates.slice(0, freeSlots);

  // Estimate with the current body held constant. Future edits and the
  // gain from a required pre-compaction cannot be predicted offline.
  const bodyChars = dropIncompleteTail(knowledge.body).body.length;
  const nights = (cards) => {
    const lengths = cards.map((card) => knowledgeEntryLine(card).length);
    const limit = perRunLimit > 0 ? Math.min(perRunLimit, 100) : 100;
    let runs = 0;
    for (let i = 0; i < lengths.length; runs++) {
      const { fitted, compact } = planKnowledgeBatch(bodyChars, lengths.slice(i, i + limit), { cap });
      if (compact || !fitted) return null;
      i += fitted;
    }
    return runs;
  };
  const pendingIds = [...pendingForAgent].filter((id) => UUID_RE.test(id));
  const otherIds = pendingIds.filter((id) => !rows.has(id));
  const otherRows = otherIds.length ? await deps.loadMemories(agentId, otherIds) : new Map();
  const queued = pendingIds.map((id) => rows.get(id) ?? otherRows.get(id)).filter((row) => row && isRecallEntryLive(row, now));

  const counts = {
    agent: agentId,
    since: opts.since,
    promotionsSince: promotions.since.size,
    promotionsWithoutTimestamp: promotions.unstamped,
    promotionsTotal: promotions.total,
    found: ids.filter((id) => foundIds.has(id)).length,
    missing: missing.length + gone,
    missingNotActive: missingInactive + gone,
    missingMemoryGone: gone,
    missingStillActive: missingLive.length,
    alreadyPending: alreadyPending.length,
    wouldRequeue: requeue.length,
    deferredByQueueCap: candidates.length - requeue.length,
    pendingNow: pendingState.pending.length,
    pendingCap: PENDING_CAP,
    perRunLimit,
    knowledgeMaxTokens: cap,
    nightsNeeded: nights([...queued, ...requeue]),
    nightsForRequeuedOnly: nights(requeue),
    notActiveInWindow: gone + inactive,
    knowledge: knowledge.summary,
  };
  return {
    counts,
    requeue,
    alreadyPendingRows: alreadyPending,
    unstampIds: [...requeue, ...alreadyPending].map((m) => m.id),
    promotionKeys: promotions.keys,
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function snapshotHoldsAgent(snapshot, agentId, live) {
  return snapshotWriterRoots(snapshot, live).some((root) => existsSync(root) && existsSync(resolveInside(root, agentId)));
}

/** Other jobs keep their state in the same file and write it under this lock. */
function removeStamps(statePath, keys, ids, hashes) {
  return withRegistryLock(`${statePath}.lock`, () => dropStamps(statePath, keys, ids, hashes));
}

function dropStamps(statePath, keys, ids, hashes) {
  const state = readJsonFile(statePath, "run-state.json");
  if (!state) throw new Error("run-state.json vanished; nothing unstamped");
  const drop = new Set(ids);
  const dropHashes = new Set(hashes.filter(Boolean));
  let removed = 0;
  for (const key of keys) {
    const entry = state.promotedKnowledge?.[key];
    if (!entry) continue;
    const before = Array.isArray(entry.ids) ? entry.ids.length : 0;
    entry.ids = (entry.ids || []).filter((id) => !drop.has(id));
    removed += before - entry.ids.length;
    entry.hashes = (entry.hashes || []).filter((hash) => !dropHashes.has(hash));
    if (entry.promotedAt && typeof entry.promotedAt === "object") for (const id of drop) delete entry.promotedAt[id];
    entry.count = entry.ids.length;
  }
  writeFileAtomicSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  return removed;
}

/**
 * Re-queue the analysed memories for one agent: queue entries first, then the
 * promotion stamps. Under the same lock the nightly run takes.
 * @param {{agentId: string, workspaceDir: string}} agent
 * @param {{counts: object, requeue: object[], alreadyPendingRows?: object[], unstampIds: string[], promotionKeys: string[]}} analysis
 * @param {{base: string, snapshot: string}} opts
 * @param {{stamp: string}} ctx
 * @returns {{queued: number, unstamped: number, backupDir: string}}
 */
export function applyAgent(agent, analysis, opts, ctx) {
  const { agentId, workspaceDir } = agent;
  if (analysis.unstampIds.length === 0) return { queued: 0, unstamped: 0, backupDir: "" };
  const logDir = join(opts.base, "..");
  const alDir = resolveInside(workspaceDir, ".adaptive-learning");
  mkdirSync(alDir, { recursive: true });
  const lock = tryAcquireOwnedLock(join(alDir, KNOWLEDGE_LOCK_FILE), { staleMs: 15 * 60 * 1000 });
  if (!lock) throw new Error(`${agentId}: a knowledge_update run holds the lock; nothing written`);
  try {
    const backupDir = join(alDir, `knowledge-align-${ctx.stamp}`);
    mkdirSync(backupDir, { recursive: true });
    for (const name of ["run-state.json", join(".adaptive-learning", "knowledge-pending.json")]) {
      const src = join(workspaceDir, name);
      const copy = join(backupDir, basename(name));
      // Agents can share a workspace. The state from before the run counts.
      if (existsSync(src) && !existsSync(copy)) copyFileSync(src, copy);
    }
    const started = appendDestructiveOpLog(logDir, {
      timestamp: new Date().toISOString(), op: "knowledge-align", phase: "started", agent: agentId, snapshot: opts.snapshot,
      backupDir, since: analysis.counts.since, planned: analysis.requeue.length, unstampPlanned: analysis.unstampIds.length,
    });
    if (!started) throw new Error(`${agentId}: cannot write destructive-ops.jsonl; nothing written`);

    for (const memory of analysis.requeue) {
      trackKnowledgePending(workspaceDir, {
        sourceAgent: agentId, memoryId: memory.id, reason: QUEUE_REASON,
        category: memory.category || "fact", importance: Number(memory.importance ?? 0.5),
      });
    }
    // trackKnowledgePending swallows its own errors: check that the entries stand.
    const pendingIds = new Set(readKnowledgePendingSnapshot(workspaceDir, { readOnly: true }).pending
      .filter((p) => p.sourceAgent === agentId).map((p) => p.memoryId));
    const queuedIds = analysis.unstampIds.filter((id) => pendingIds.has(id));
    const lost = analysis.unstampIds.length - queuedIds.length;
    let unstamped = 0;
    if (queuedIds.length > 0) {
      const wanted = new Set(queuedIds);
      const hashes = [...analysis.requeue, ...(analysis.alreadyPendingRows || [])].filter((m) => wanted.has(m.id)).map((m) => computeContentHash(m));
      unstamped = removeStamps(join(workspaceDir, "run-state.json"), analysis.promotionKeys, queuedIds, hashes);
    }
    appendDestructiveOpLog(logDir, {
      timestamp: new Date().toISOString(), op: "knowledge-align", phase: lost > 0 ? "committed-partial" : "committed", agent: agentId,
      queued: queuedIds.length, unstamped, notQueued: lost, backupDir,
    });
    if (lost > 0) throw new Error(`${agentId}: ${lost} queue entries did not stand after writing (queue lock busy?); the others are written, run again`);
    return { queued: queuedIds.length, unstamped, backupDir };
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// Run and report
// ---------------------------------------------------------------------------

/**
 * The first of the agents whose workspace belongs to the running host: inside
 * its directories, or a workspace of its config, or a folder around one.
 */
function agentWithLiveWorkspace(agents, home) {
  const stateDir = openclawStateDir(process.env, home);
  const host = readHostConfigFile(stateDir, hostConfigPath(process.env, home), { agents: true, allowInclude: true }) ?? {};
  const live = describeAgents({ stateDir, host });
  const unknown = live.find(({ workspace }) => !workspace);
  if (unknown) throw new Error(`--allow-running-gateway: the workspace of agent ${unknown.id} in the live config is unknown (${unknown.problem}); nothing written`);
  const roots = [...liveStoreRoots(home), ...live.map(({ workspace }) => workspace)];
  return agents.find(({ workspaceDir }) => workspaceDir && roots.some((root) => isInsideDir(root, workspaceDir) || isInsideDir(workspaceDir, root)));
}

/**
 * Run the alignment (dry run or apply) for the selected agents.
 * @param {object} opts from parseArgs
 * @param {{loadMemories?: Function, gatewayRunning?: Function, home?: string, now?: number, stamp?: string}} [deps]
 * @returns {Promise<{apply: boolean, agents: object[], errors: string[]}>}
 */
export async function runKnowledgeAlign(opts, deps = {}) {
  const home = deps.home || homedir();
  const { base, storeRoot, agents } = resolveAgentPaths(opts);
  const resolved = { ...opts, base };
  assertShowIdsScope({ showIds: opts.showIds, all: opts.all, agents: agents.map((a) => a.agentId) });
  if (opts.allowRunningGateway && liveStoreRoots(home).some((root) => isInsideDir(root, base))) {
    throw new Error("--allow-running-gateway is only allowed for a copy outside ~/.openclaw and the configured store");
  }
  if (opts.apply && opts.allowRunningGateway) {
    const live = agentWithLiveWorkspace(agents, home);
    if (live) throw new Error(`--allow-running-gateway: the workspace of agent ${live.agentId} belongs to the live installation; name a config with copied workspaces in --config, or stop the gateway`);
  }
  if (opts.apply) {
    checkApplyPreconditions(resolved, { gatewayRunning: deps.gatewayRunning, home });
    for (const { agentId } of agents) {
      // An agent that never stored anything has nothing to queue and nothing to save.
      if (!opts.agents.includes(agentId) && !existsSync(resolveInside(base, agentId))) continue;
      if (!snapshotHoldsAgent(opts.snapshot, agentId, { writerRoot: base, storeRoot, stateDir: opts.stateDir })) {
        throw new Error(`snapshot ${opts.snapshot} holds no store for agent ${agentId}; take one with scripts/backup-snapshot.sh`);
      }
      if (isInsideDir(base, opts.snapshot) || isInsideDir(opts.snapshot, base)) {
        throw new Error("--snapshot must be a copy outside the live store directory");
      }
    }
  }
  const loadMemories = deps.loadMemories || createLanceMemoryLoader(base);
  const stamp = deps.stamp || new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  const errors = [];
  const results = [];
  for (const agent of agents) {
    const entry = { agent: agent.agentId };
    // The host creates the folder with the first turn of the agent.
    if (agent.workspaceDir && !opts.agents.includes(agent.agentId) && !existsSync(agent.workspaceDir)) {
      results.push({ ...entry, skipped: `no workspace folder at ${agent.workspaceDir}` });
      continue;
    }
    try {
      if (!agent.workspaceDir) throw new Error(`workspace cannot be resolved (${agent.problem})`);
      const analysis = await analyzeAgent(agent, opts, { loadMemories, now: deps.now });
      Object.assign(entry, analysis.counts);
      if (opts.showIds) entry.ids = analysis.requeue.map((m) => m.id);
      if (opts.apply) {
        const done = applyAgent(agent, analysis, resolved, { stamp });
        entry.applied = { queued: done.queued, unstamped: done.unstamped, backup: done.backupDir ? `.adaptive-learning/${basename(done.backupDir)}` : "" };
      }
    } catch (error) {
      entry.error = describe(error);
      errors.push(`${agent.agentId}: ${entry.error}`);
    }
    results.push(entry);
  }
  return { apply: opts.apply, agents: results, errors };
}

function formatReport(report, showIds) {
  const lines = [];
  for (const a of report.agents) {
    if (a.promotionsSince === undefined) { lines.push(`${a.agent}: ${a.error || a.skipped}`); continue; }
    const k = a.knowledge;
    lines.push(`${a.agent}: promotions since ${a.since} ${a.promotionsSince} (without timestamp, not counted: ${a.promotionsWithoutTimestamp})`);
    lines.push(`  found in KNOWLEDGE.md ${a.found}, missing ${a.missing} (memory no longer active or gone ${a.missingNotActive}, still active ${a.missingStillActive})`);
    lines.push(`  already pending ${a.alreadyPending}, ${report.apply ? "re-queued" : "would re-queue"} ${a.wouldRequeue}${a.deferredByQueueCap ? `, deferred (queue cap ${a.pendingCap}, pending ${a.pendingNow}) ${a.deferredByQueueCap}` : ""}`);
    lines.push(`  estimated nights at current size (limit ${a.perRunLimit || "unlimited"}, cap ${a.knowledgeMaxTokens} tokens, capacity ${k.capacityChars} chars): ${a.nightsNeeded ?? "compaction required"} (queue incl. already pending), ${a.nightsForRequeuedOnly ?? "compaction required"} for the re-queued ones`);
    lines.push(k.exists
      ? `  KNOWLEDGE.md ${k.bytes} bytes, body ${k.bodyChars} chars, budget ${k.budgetTokens} tokens, ${k.fitsBudget ? "fits" : "does NOT fit"} one pass; tail ${k.truncatedTail ? "CUT OFF (ends mid-line)" : "complete"}${k.endsWithNewline ? "" : ", no final newline"}`
      : "  KNOWLEDGE.md does not exist");
    if (a.applied) lines.push(`  written: queued ${a.applied.queued}, stamps removed ${a.applied.unstamped}${a.applied.backup ? `, backup ${a.applied.backup}` : ""}`);
    if (showIds && a.ids) lines.push(`  ids to re-queue (${a.ids.length}): ${a.ids.join(" ")}`);
    if (a.error) lines.push(`  ERROR: ${a.error}`);
  }
  if (!report.apply) lines.push("(dry run — nothing written)");
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runKnowledgeAlign(opts);
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatReport(report, opts.showIds));
  if (report.errors.length > 0) {
    for (const error of report.errors) process.stderr.write(`knowledge-align: ${error}\n`);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(`knowledge-align: ${describe(error)}`);
    process.exit(1);
  });
}
