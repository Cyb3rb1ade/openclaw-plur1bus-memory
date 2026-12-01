import { performance } from "node:perf_hooks";
import { checkAccess } from "./acl-middleware.js";
import { chatContextFromSessionKey, contextAllows, originRelation } from "./recall-context.js";
import { isRecallEntryLive, projectRecallEntry } from "./recall-pipeline.js";
import { safeUuid } from "./sql-safety.js";
import { canUseSupersessionPair } from "./supersession-scan.js";
import { openSupersessionStore, supersessionHash } from "./supersession-store.js";

const DEFAULTS = Object.freeze({
  mode: "off",
  minConfidence: 0.9,
  maxInserted: 2,
  timeoutMs: 150,
  maxCallsPerRun: 20,
  maxCallsPerDay: 100,
  maxErrorRate: 0.5,
  callTimeoutMs: 20_000,
  jobTimeoutMs: 240_000,
});
const LOOKUP_LIMIT = 40;
const BRANCH_LIMIT = 16;
const recallMetrics = new Map();
const emptyMetrics = () => ({ recalls: 0, marked: 0, inserted: 0, plannedMarked: 0, plannedInserted: 0, timeouts: 0, ms: 0 });

function bounded(value, fallback, min, max, integer = true) {
  return typeof value === "number" && Number.isFinite(value) && (!integer || Number.isInteger(value))
    && value >= min && value <= max ? value : fallback;
}

/** Runtime defaults for recall.supersession. The manifest validates the same bounds. */
export function resolveSupersessionConfig(raw = {}) {
  return {
    mode: ["off", "shadow", "on"].includes(raw?.mode) ? raw.mode : DEFAULTS.mode,
    minConfidence: bounded(raw?.minConfidence, DEFAULTS.minConfidence, 0, 1, false),
    maxInserted: bounded(raw?.maxInserted, DEFAULTS.maxInserted, 0, 10),
    timeoutMs: bounded(raw?.timeoutMs, DEFAULTS.timeoutMs, 1, 2000),
    maxCallsPerRun: bounded(raw?.maxCallsPerRun, DEFAULTS.maxCallsPerRun, 1, 100),
    maxCallsPerDay: bounded(raw?.maxCallsPerDay, DEFAULTS.maxCallsPerDay, 1, 1000),
    maxErrorRate: bounded(raw?.maxErrorRate, DEFAULTS.maxErrorRate, 0, 1, false),
    callTimeoutMs: bounded(raw?.callTimeoutMs, DEFAULTS.callTimeoutMs, 100, 60_000),
    jobTimeoutMs: bounded(raw?.jobTimeoutMs, DEFAULTS.jobTimeoutMs, 100, 300_000),
  };
}

function countsFor(baseDir, agentId) {
  const key = `${baseDir}\0${agentId}`;
  if (!recallMetrics.has(key)) recallMetrics.set(key, emptyMetrics());
  return recallMetrics.get(key);
}

function accountRecall(baseDir, agentId, result) {
  const previous = countsFor(baseDir, agentId);
  previous.recalls++;
  previous.plannedMarked += result.marked;
  previous.plannedInserted += result.inserted;
  previous.timeouts += Number(result.timedOut);
  previous.ms += result.ms;
}

/** Count changes actually published after the renderer's capacity checks. */
export function recordRenderedSupersession(baseDir, agentId, { marked, inserted }) {
  const metrics = countsFor(baseDir, agentId);
  metrics.marked += marked;
  metrics.inserted += inserted;
}

/**
 * Read durable scan counts and process-local recall counts, without creating files.
 * @param {string} baseDir
 * @param {string} agentId
 * @returns {object}
 */
export function supersessionMetrics(baseDir, agentId) {
  const store = openSupersessionStore(baseDir, agentId);
  try {
    return {
      scan: store?.stats() || { checked: 0, failed: 0, skippedTables: 0, ms: 0 },
      classes: store?.counts() || {},
      recall: { ...(recallMetrics.get(`${baseDir}\0${agentId}`) || emptyMetrics()) },
    };
  } finally {
    store?.close();
  }
}

async function makePlan(results, opts, store, readById, expired) {
  const { config, namespace, memoryCtx, sessionKey, contextPolicy, validAt, exclusionReason } = opts;
  const request = contextPolicy?.request || chatContextFromSessionKey(sessionKey);
  const gates = contextPolicy ? { ...contextPolicy, enqueueClassification: null } : null;
  const now = Date.now();
  const partition = { ...memoryCtx, now };
  const existing = new Set(results.map(r => r.entry.id));
  for (const id of opts.existingIds ?? []) existing.add(id);
  const readCache = new Map();
  const edgeCache = new Map();
  function sameChat(entry) {
    return originRelation(entry, request) === "sameChat";
  }
  function allowed(entry) {
    return checkAccess(memoryCtx, entry).allowed && isRecallEntryLive(entry, now, validAt)
      && (gates ? contextAllows(entry, gates) : sameChat(entry));
  }
  async function read(id) {
    if (expired()) return null;
    if (!readCache.has(id)) {
      if (readCache.size >= LOOKUP_LIMIT) throw new Error("supersession lookup limit");
      const raw = await readById(safeUuid(id));
      readCache.set(id, raw && raw.id === id && allowed(raw) ? raw : null);
    }
    return readCache.get(id);
  }
  function edges(id) {
    if (!edgeCache.has(id)) edgeCache.set(id, store.links(namespace, id, config.minConfidence));
    return edgeCache.get(id);
  }
  async function newestReplacement(anchor) {
    let newest = null;
    const visited = new Set([anchor.id]);
    const queue = [anchor];
    for (const older of queue) {
      if (expired()) return null;
      const links = edges(older.id);
      if (links.length > BRANCH_LIMIT) throw new Error("supersession branch limit");
      for (const link of links) {
        if (link.oldHash !== supersessionHash(older.text)) continue;
        const newer = await read(link.newer);
        if (!newer || link.newHash !== supersessionHash(newer.text)
          || !canUseSupersessionPair(older, newer, partition) || visited.has(newer.id)) continue;
        const entry = projectRecallEntry(newer);
        if (exclusionReason?.(entry)) continue;
        visited.add(newer.id);
        queue.push(newer);
        if (!newest || Number(entry.createdAt) > Number(newest.createdAt)
          || (entry.createdAt === newest.createdAt && entry.id < newest.id)) newest = entry;
      }
    }
    return newest;
  }

  const output = [];
  let marked = 0;
  let inserted = 0;
  let foreign = contextPolicy ? results.filter(r => !sameChat(r.entry)).length : 0;
  for (const result of results) {
    if (expired()) return null;
    let replacement = null;
    if ((result.namespace ?? "") === namespace && edges(result.entry.id).length) {
      const current = await read(result.entry.id);
      if (current && current.text === result.entry.text) replacement = await newestReplacement(current);
    }
    if (!replacement) {
      output.push(result);
      continue;
    }
    const foreignReplacement = !sameChat(replacement);
    if (!existing.has(replacement.id) && inserted < config.maxInserted
      && (!foreignReplacement || foreign < (contextPolicy?.config?.maxForeignPerBlock ?? 0))) {
      output.push({ entry: replacement, source: "supersession", namespace: result.namespace });
      existing.add(replacement.id);
      inserted++;
      foreign += Number(foreignReplacement);
    }
    if (existing.has(replacement.id)) {
      output.push({ ...result, replacement: { id: replacement.id, createdAt: replacement.createdAt } });
      marked++;
    } else {
      output.push(result);
    }
  }
  return { results: marked ? output : results, marked, inserted };
}

/**
 * Plan changes after normal recall. A late operation keeps its independent DB
 * lease until settlement and cannot publish any partial result.
 * @param {object[]} results Base recall.
 * @param {object} opts Agent, request context, exact namespace and lease factory. `existingIds` can include other rendered records in the block.
 * @returns {Promise<{results: object[], marked: number, inserted: number, timedOut: boolean, ms: number}>}
 */
export async function applySupersession(results, opts) {
  const { baseDir, agentId, config, withReader, signal, deadlineMs, logger } = opts;
  const empty = { results, marked: 0, inserted: 0, timedOut: false, ms: 0 };
  if (config.mode === "off" || !results.length || signal?.aborted) return empty;
  if (!opts.contextPolicy && chatContextFromSessionKey(opts.sessionKey).kind === "unknown") return empty;
  const started = performance.now();
  const timeoutMs = Math.min(config.timeoutMs, deadlineMs ?? Infinity);
  if (!(timeoutMs > 0)) return empty;
  let timer;
  let stop;
  let timedOut = false;
  const expired = () => signal?.aborted || timedOut || performance.now() - started >= timeoutMs;
  try {
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { timedOut = true; resolve(null); }, timeoutMs);
      stop = () => resolve(null);
      signal?.addEventListener("abort", stop, { once: true });
    });
    const planned = (async () => {
      const store = openSupersessionStore(baseDir, agentId);
      if (!store) return null;
      try {
        if (expired() || !results.some(r => (r.namespace ?? "") === opts.namespace
          && store.links(opts.namespace, r.entry.id, config.minConfidence, 1).length)) return null;
        return await withReader(readById => makePlan(results, opts, store, readById, expired));
      } finally {
        store.close();
      }
    })();
    const plan = await Promise.race([timeout, planned]);
    const late = expired();
    const result = {
      ...empty, ...(!late && plan),
      timedOut: !signal?.aborted && late,
      ms: Math.round(performance.now() - started),
    };
    if (config.mode === "shadow") result.results = results;
    accountRecall(baseDir, agentId, result);
    if (result.marked || result.timedOut) {
      logger?.debug?.(`plur1bus supersession recall (${config.mode}): marked=${result.marked} inserted=${result.inserted} timeout=${result.timedOut} ms=${result.ms}`);
    }
    return result;
  } catch {
    logger?.debug?.("plur1bus supersession recall: lookup unavailable");
    return empty;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * Resolve the authoritative read route only for an enabled, nonempty recall.
 * @param {object[]} results
 * @param {object} opts
 * @returns {Promise<object[]>}
 */
export async function applyAuthoritativeSupersession(results, opts) {
  const config = opts.config ?? resolveSupersessionConfig(opts.rawConfig);
  if (config.mode === "off" || !results.length) return results;
  const { pool, agentId, logger } = opts;
  try {
    const namespace = pool.authoritativeRouteDescriptor(agentId).namespace ?? "";
    const applied = await applySupersession(results, {
      ...opts, config, namespace,
      withReader: fn => pool.withAuthoritativeReadDb(agentId, async db => {
        if (await db.init() === false || !db.table) return null;
        return fn(id => db.getById(id));
      }),
    });
    return applied.results;
  } catch {
    logger?.debug?.("plur1bus supersession recall: authoritative route unavailable");
    return results;
  }
}
