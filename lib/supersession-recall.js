import { performance } from "node:perf_hooks";
import { checkAccess } from "./acl-middleware.js";
import { groupSpeakerBody } from "./group-speaker-context.js";
import { MERGED_RECORDS, chatContextFromSessionKey, contextAllows, originRelation } from "./recall-context.js";
import { isRecallEntryLive, projectRecallEntry } from "./recall-pipeline.js";
import { hasLinkMark } from "./relevant-memory-context.js";
import { isSafeAgentId, safeUuid } from "./sql-safety.js";
import { canUseSupersessionPair } from "./supersession-scan.js";
import { backfillCallsToday, openSupersessionStore, supersessionHash } from "./supersession-store.js";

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
  predecessorMode: "auto",
  includeContradictions: true,
  includeSupplements: true,
  includeExplicitStores: false,
});
const PREDECESSOR_MODES = new Set(["auto", "always", "off"]);
const CHANGE_OR_HISTORY_CUE_RE = /(?<![\p{L}\p{N}_])(?:vorher(?:ige[nrs]?)?|zuvor|davor|früher(?:e[nrs]?)?|ursprünglich(?:e[nrs]?)?|anfangs|damals|geändert|verändert|änderung(?:en)?|wechsel(?:t|te|ten)?|gewechselt|umgestellt|umstellung|abgelöst|vor\s+de[mr]|vorige[nrs]?|alte[nrs]?\s+stand|was\s+galt|historie|previous(?:ly)?|prior|before|earlier|formerly|originally|initially|changed?|changes|switched|replaced|superseded|used\s+to|old\s+(?:version|state|status|value|setup)|history)(?![\p{L}\p{N}_])/iu;
const LOOKUP_LIMIT = 40;
const BRANCH_LIMIT = 16;
const recallMetrics = new Map();
const emptyMetrics = () => ({ recalls: 0, marked: 0, inserted: 0, plannedMarked: 0, plannedInserted: 0, timeouts: 0, ms: 0, maxMs: 0 });

function bounded(value, fallback, min, max, integer = true) {
  return typeof value === "number" && Number.isFinite(value) && (!integer || Number.isInteger(value))
    && value >= min && value <= max ? value : fallback;
}

function resolveBackfillConfig(raw, jobTimeoutMs) {
  let minSimilarity = bounded(raw?.minSimilarity, 0.75, 0.01, 1, false);
  let maxSimilarity = bounded(raw?.maxSimilarity, 0.95, 0.01, 1, false);
  if (minSimilarity >= maxSimilarity) {
    minSimilarity = 0.75;
    maxSimilarity = 0.95;
  }
  return {
    enabled: raw?.enabled === true,
    maxCallsPerDay: bounded(raw?.maxCallsPerDay, 24, 1, 1000),
    maxCallsPerRun: bounded(raw?.maxCallsPerRun, 3, 1, 100),
    maxMsPerRun: Math.min(bounded(raw?.maxMsPerRun, 30_000, 1, 150_000), Math.floor(jobTimeoutMs / 2)),
    minSimilarity, maxSimilarity,
    maxPairsPerRow: bounded(raw?.maxPairsPerRow, 2, 1, 20),
    maxAgeDays: bounded(raw?.maxAgeDays, 0, 0, 36500),
  };
}

/**
 * Resolve runtime defaults and bounds for the regular scan, backfill, and recall.
 * @param {object} [raw]
 * @returns {object}
 */
export function resolveSupersessionConfig(raw = {}) {
  const jobTimeoutMs = bounded(raw?.jobTimeoutMs, DEFAULTS.jobTimeoutMs, 100, 300_000);
  return {
    mode: ["off", "shadow", "on"].includes(raw?.mode) ? raw.mode : DEFAULTS.mode,
    minConfidence: bounded(raw?.minConfidence, DEFAULTS.minConfidence, 0, 1, false),
    maxInserted: bounded(raw?.maxInserted, DEFAULTS.maxInserted, 0, 10),
    timeoutMs: bounded(raw?.timeoutMs, DEFAULTS.timeoutMs, 1, 2000),
    maxCallsPerRun: bounded(raw?.maxCallsPerRun, DEFAULTS.maxCallsPerRun, 1, 100),
    maxCallsPerDay: bounded(raw?.maxCallsPerDay, DEFAULTS.maxCallsPerDay, 1, 1000),
    maxErrorRate: bounded(raw?.maxErrorRate, DEFAULTS.maxErrorRate, 0, 1, false),
    callTimeoutMs: bounded(raw?.callTimeoutMs, DEFAULTS.callTimeoutMs, 100, 60_000),
    jobTimeoutMs,
    predecessorMode: PREDECESSOR_MODES.has(raw?.predecessorMode) ? raw.predecessorMode : DEFAULTS.predecessorMode,
    includeContradictions: typeof raw?.includeContradictions === "boolean" ? raw.includeContradictions : DEFAULTS.includeContradictions,
    includeSupplements: typeof raw?.includeSupplements === "boolean" ? raw.includeSupplements : DEFAULTS.includeSupplements,
    includeExplicitStores: raw?.includeExplicitStores === true,
    backfill: resolveBackfillConfig(raw?.backfill, jobTimeoutMs),
  };
}

/**
 * Detect whether a recall query asks about an earlier state, change, or history.
 * @param {string} [query]
 * @returns {boolean}
 */
export function hasChangeOrHistoryCue(query) {
  return typeof query === "string" && query.trim().length > 0 && CHANGE_OR_HISTORY_CUE_RE.test(query);
}

function countsFor(baseDir, agentId) {
  if (!recallMetrics.has(baseDir)) recallMetrics.set(baseDir, new Map());
  const agents = recallMetrics.get(baseDir);
  if (!agents.has(agentId)) agents.set(agentId, emptyMetrics());
  return agents.get(agentId);
}

function accountRecall(baseDir, agentId, result) {
  const previous = countsFor(baseDir, agentId);
  previous.recalls++;
  previous.plannedMarked += result.marked;
  previous.plannedInserted += result.inserted;
  previous.timeouts += Number(result.timedOut);
  previous.ms += result.ms;
  previous.maxMs = Math.max(previous.maxMs, result.ms);
}

function summarizeRecall(counts) {
  return {
    ...counts,
    avgMs: counts.recalls ? counts.ms / counts.recalls : 0,
    timeoutRate: counts.recalls ? counts.timeouts / counts.recalls : 0,
  };
}

/**
 * Snapshot lookup counters for configured and observed agents in this store root.
 * @param {string} baseDir
 * @param {Iterable<string>} [agentIds] Configured agent ids, including those with no lookups yet.
 * @param {{namespace?: string, enabled?: boolean, logger?: object}} [backfillOptions]
 * @returns {object} Agent and total lookup counters and per-agent durable progress.
 */
export function supersessionRecallSummary(baseDir, agentIds = [], backfillOptions) {
  const agents = recallMetrics.get(baseDir);
  const ids = [...new Set([...agentIds, ...(agents?.keys() ?? [])])].filter(isSafeAgentId).sort();
  const total = emptyMetrics();
  const byAgent = ids.map(agentId => {
    const counts = agents?.get(agentId) ?? emptyMetrics();
    for (const key of Object.keys(total)) {
      total[key] = key === "maxMs" ? Math.max(total[key], counts[key]) : total[key] + counts[key];
    }
    const progress = backfillOptions ? summarizeScanProgress(baseDir, agentId, backfillOptions) : {};
    return { agentId, ...summarizeRecall(counts), ...progress };
  });
  return { byAgent, total: summarizeRecall(total) };
}

function projectBackfill(store, baseDir, agentId, { namespace = "", enabled = false }) {
  const state = store?.backfill(namespace);
  if (!state && !enabled) return null;
  const legacy = state && Object.hasOwn(state, "inventoried");
  const failures = store?.backfillFailureCounts(namespace) ?? { openFailures: 0, finalFailures: 0 };
  const cursorAt = (!legacy && state?.cursor?.createdAt) || state?.anchor?.createdAt;
  const causes = store?.failureCounts("backfill");
  return {
    ...(causes && { failures: causes }),
    enabled,
    checkedRows: legacy ? 0 : state?.checkedRows ?? 0,
    eligibleRows: legacy ? 0 : state?.eligibleRows ?? 0,
    ...failures,
    callsToday: backfillCallsToday(baseDir, agentId),
    cursorAt: Number.isSafeInteger(cursorAt) && cursorAt > 0 && cursorAt <= 1e15 ? cursorAt : null,
    done: !legacy && state?.done === true && failures.openFailures === 0,
  };
}

function summarizeScanProgress(baseDir, agentId, options) {
  try {
    const store = openSupersessionStore(baseDir, agentId);
    try {
      const scanFailures = store?.failureCounts("scan");
      const backfill = projectBackfill(store, baseDir, agentId, options);
      return { ...(scanFailures && { scanFailures }), ...(backfill && { backfill }) };
    } finally {
      store?.close();
    }
  } catch {
    options.logger?.debug?.("plur1bus supersession: scan or backfill progress unavailable");
    return {};
  }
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
 * @param {object} [logger] Optional logger for scan read failures.
 * @param {{namespace?: string, enabled?: boolean}} [backfillOptions]
 * @returns {object}
 */
export function supersessionMetrics(baseDir, agentId, logger, backfillOptions = {}) {
  const recall = summarizeRecall(recallMetrics.get(baseDir)?.get(agentId) ?? emptyMetrics());
  try {
    const store = openSupersessionStore(baseDir, agentId);
    try {
      let backfill = null;
      try {
        backfill = projectBackfill(store, baseDir, agentId, backfillOptions);
      } catch {
        logger?.debug?.("plur1bus supersession: backfill progress unavailable");
      }
      return {
        scan: store?.stats() || { checked: 0, failed: 0, skippedTables: 0, ms: 0 },
        classes: store?.counts("scan") || {},
        recall,
        ...(backfill && { backfill }),
      };
    } finally {
      store?.close();
    }
  } catch {
    logger?.debug?.("plur1bus supersession: scan metrics unavailable");
    return { scan: null, classes: {}, recall };
  }
}

function relationModes(config, query) {
  const predecessorMode = PREDECESSOR_MODES.has(config?.predecessorMode) ? config.predecessorMode : DEFAULTS.predecessorMode;
  return {
    wantPredecessors: predecessorMode === "always" || (predecessorMode === "auto" && hasChangeOrHistoryCue(query)),
    wantContradictions: typeof config?.includeContradictions === "boolean" ? config.includeContradictions : DEFAULTS.includeContradictions,
    wantSupplements: typeof config?.includeSupplements === "boolean" ? config.includeSupplements : DEFAULTS.includeSupplements,
  };
}

function hasEligibleLink(store, namespace, id, minConfidence, { wantPredecessors, wantContradictions, wantSupplements }) {
  if (store.links(namespace, id, minConfidence, 1).length) return true;
  if (wantPredecessors && store.predecessors(namespace, id, minConfidence, 1).length) return true;
  if (wantContradictions || wantSupplements) {
    const relations = [
      ...(wantContradictions ? ["WIDERSPRICHT"] : []),
      ...(wantSupplements ? ["ERGÄNZT"] : []),
    ];
    if (store.relatedLinks(namespace, id, minConfidence, 1, relations).length) return true;
  }
  return false;
}

/**
 * The stored memories behind a shown record, whose ids and texts the links name. A record that
 * joins the parts of a turn (recall.mergeTurnParts) has the id of one part and the text of all.
 */
function anchorsOf({ entry, namespace }) {
  return (entry[MERGED_RECORDS] ?? [entry]).map(part => ({ entry: part, namespace, shownId: entry.id }));
}

/**
 * Marks of one record. A record that joins several parts carries the mark for the whole only when
 * every part is linked. `parts` lists the linked ones, unless one record is the target of them all.
 */
function markOf(entry, linkByPart) {
  const joined = entry[MERGED_RECORDS];
  if (!joined) return { whole: linkByPart.get(entry.id) };
  const linked = [...new Map(joined.map(part => [part.id, part])).values()].filter(part => linkByPart.has(part.id))
    .map(part => ({ ...linkByPart.get(part.id), text: groupSpeakerBody(part) }));
  if (!linked.length) return {};
  const complete = joined.every(part => linkByPart.has(part.id));
  const { id, createdAt } = linked.reduce((a, b) => (Number(b.createdAt) > Number(a.createdAt) ? b : a));
  return {
    whole: complete ? { id, createdAt } : undefined,
    parts: complete && linked.every(part => part.id === id) ? undefined : linked,
  };
}

async function makePlan(results, opts, store, readById, expired, readByIds = null) {
  const { config, namespace, memoryCtx, sessionKey, contextPolicy, validAt, exclusionReason, query } = opts;
  const { wantPredecessors, wantContradictions, wantSupplements } = relationModes(config, query);
  const request = contextPolicy?.request || chatContextFromSessionKey(sessionKey);
  const gates = contextPolicy ? { ...contextPolicy, enqueueClassification: null } : null;
  const now = Date.now();
  const partition = { ...memoryCtx, now, includeExplicitStores: config?.includeExplicitStores === true };
  const anchors = results.flatMap(anchorsOf);
  // The record of the block that shows a memory.
  const shownBy = new Map(anchors.map(({ entry, shownId }) => [entry.id, shownId]));
  const shownId = id => shownBy.get(id) ?? id;
  const existing = new Set([...results.map(r => r.entry.id), ...shownBy.keys()]);
  for (const id of opts.existingIds ?? []) existing.add(id);
  const readCache = new Map();
  const edgeCache = new Map();
  const predecessorCache = new Map();
  const relatedCache = new Map();
  const maxForeign = contextPolicy?.config?.maxForeignPerBlock ?? 0;
  // Visible rows are in memory. Links to other rows must not use up the limit.
  const lookupLimit = opts.visibleOnly ? Infinity : LOOKUP_LIMIT;
  // Links left out at a lookup limit. The rest of the plan stays valid.
  let skipped = 0;

  // Feature-detect batch edge lookup (from supersession-store) to avoid N+1 SQLite queries.
  if (typeof store.getLatestLinksForIds === "function") {
    const anchorIds = anchors.filter(r => (r.namespace ?? "") === namespace).map(r => r.entry.id);
    if (anchorIds.length > 0) {
      const batchLinks = store.getLatestLinksForIds(namespace, anchorIds, config.minConfidence);
      if (batchLinks instanceof Map) {
        for (const id of anchorIds) {
          const list = batchLinks.get(id) ?? [];
          edgeCache.set(id, list.filter(l => l.older === id && l.relation === "ERSETZT"));
          if (wantPredecessors) {
            predecessorCache.set(id, latestPredecessors(list.filter(l => l.newer === id && l.relation === "ERSETZT")));
          }
        }
      }
    }
  }
  function sameChat(entry) {
    return originRelation(entry, request) === "sameChat";
  }
  function allowed(entry) {
    return checkAccess(memoryCtx, entry).allowed && isRecallEntryLive(entry, now, validAt)
      && (gates ? contextAllows(entry, gates) : sameChat(entry));
  }
  async function prehydrateIds(ids) {
    if (typeof readByIds !== "function" || expired()) return;
    const missing = [...new Set(ids)].filter(id => id && !readCache.has(id)).slice(0, Math.max(0, lookupLimit - readCache.size));
    if (missing.length === 0) return;
    const safeIds = [];
    for (const id of missing) {
      try { safeIds.push(safeUuid(id)); } catch { readCache.set(id, null); }
    }
    if (!safeIds.length) return;
    const map = await readByIds(safeIds);
    if (!(map instanceof Map)) return;
    for (const id of safeIds) {
      const raw = map.get(id) ?? null;
      readCache.set(id, raw && raw.id === id && allowed(raw) ? raw : null);
    }
  }
  /** @returns {Promise<object|null|undefined>} null if not usable, undefined if not read. */
  async function read(id) {
    if (expired()) return undefined;
    if (!readCache.has(id)) {
      if (readCache.size >= lookupLimit) { skipped++; return undefined; }
      const raw = await readById(safeUuid(id));
      readCache.set(id, raw && raw.id === id && allowed(raw) ? raw : null);
    }
    return readCache.get(id);
  }
  async function readVerifiedAnchor(result) {
    if ((result.namespace ?? "") !== namespace) return null;
    const current = await read(result.entry.id);
    return current && current.text === result.entry.text ? current : null;
  }
  function edges(id) {
    if (!edgeCache.has(id)) edgeCache.set(id, store.links(namespace, id, config.minConfidence));
    return edgeCache.get(id);
  }
  /** A memory with too many links contributes none of them. */
  function withinBranchLimit(list) {
    if (list.length <= BRANCH_LIMIT) return list;
    skipped++;
    return [];
  }
  /** Each predecessor is a verified pair of its own, so the limit only bounds the reads: the latest links stay. */
  function latestPredecessors(list) {
    if (list.length > BRANCH_LIMIT) skipped++;
    return list.slice(0, BRANCH_LIMIT);
  }
  function predecessorEdges(id) {
    if (!predecessorCache.has(id)) {
      predecessorCache.set(id, latestPredecessors(store.predecessors(namespace, id, config.minConfidence)));
    }
    return predecessorCache.get(id);
  }
  function relatedEdges(id) {
    if (!relatedCache.has(id)) {
      const relations = [
        ...(wantContradictions ? ["WIDERSPRICHT"] : []),
        ...(wantSupplements ? ["ERGÄNZT"] : []),
      ];
      const list = relations.length ? store.relatedLinks(namespace, id, config.minConfidence, BRANCH_LIMIT + 1, relations) : [];
      relatedCache.set(id, withinBranchLimit(list));
    }
    return relatedCache.get(id);
  }
  // Batch-hydrate visible anchors and their direct 1-hop link targets when readByIds is available.
  // Past the lookup limit, replacements come first and the other links use what is left.
  const laterIds = [];
  if (typeof readByIds === "function") {
    const replacementIds = [];
    for (const result of anchors) {
      if ((result.namespace ?? "") !== namespace) continue;
      const fwd = edges(result.entry.id);
      const pred = wantPredecessors ? predecessorEdges(result.entry.id) : [];
      const rel = (wantContradictions || wantSupplements) ? relatedEdges(result.entry.id) : [];
      if (fwd.length || pred.length || rel.length) {
        if (fwd.length) replacementIds.push(result.entry.id, ...fwd.map(l => l.newer));
        laterIds.push(result.entry.id, ...pred.map(l => l.older),
          ...rel.map(l => l.older === result.entry.id ? l.newer : l.older));
      }
    }
    const fitsLimit = new Set([...replacementIds, ...laterIds]).size <= lookupLimit;
    await prehydrateIds(fitsLimit ? [...replacementIds, ...laterIds.splice(0)] : replacementIds);
  }
  async function verifyLinkedCandidate(link, current, currentIsOlder) {
    const currentHash = currentIsOlder ? link.oldHash : link.newHash;
    const otherHash = currentIsOlder ? link.newHash : link.oldHash;
    if (currentHash !== supersessionHash(current.text)) return null;
    const counterpart = await read(currentIsOlder ? link.newer : link.older);
    if (!counterpart || otherHash !== supersessionHash(counterpart.text)) return null;
    const olderRow = currentIsOlder ? current : counterpart;
    const newerRow = currentIsOlder ? counterpart : current;
    if (!canUseSupersessionPair(olderRow, newerRow, partition)) return null;
    const entry = projectRecallEntry(counterpart);
    if (exclusionReason?.(entry)) return null;
    return entry;
  }
  async function newestReplacement(anchor) {
    let newest = null;
    const visited = new Set([anchor.id]);
    const queue = [anchor];
    for (const older of queue) {
      if (expired()) return null;
      const links = edges(older.id);
      // An incomplete chain may miss the current state. Then nothing is marked.
      if (links.length > BRANCH_LIMIT) { skipped++; return null; }
      for (const link of links) {
        if (link.oldHash !== supersessionHash(older.text)) continue;
        const newer = await read(link.newer);
        if (newer === undefined) return null;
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

  let inserted = 0;
  let foreign = contextPolicy ? results.filter(r => !sameChat(r.entry)).length : 0;
  const canInsert = entry => !existing.has(entry.id) && inserted < config.maxInserted
    && (sameChat(entry) || foreign < maxForeign);
  const recordInserted = entry => {
    existing.add(entry.id);
    inserted++;
    if (!sameChat(entry)) foreign++;
  };
  const beforeByAnchor = new Map();
  const afterByAnchor = new Map();
  const pushBefore = (anchorId, row) => {
    const list = beforeByAnchor.get(anchorId) ?? [];
    list.push(row);
    beforeByAnchor.set(anchorId, list);
  };
  const pushAfter = (anchorId, row) => {
    const list = afterByAnchor.get(anchorId) ?? [];
    list.push(row);
    afterByAnchor.set(anchorId, list);
  };
  // By the ID of the stored memory, which can be one part of a shown record.
  const replacementById = new Map();
  const conflictById = new Map();

  // Pass 1: forward ERSETZT (older -> newer).
  for (const result of anchors) {
    if (expired()) return null;
    if ((result.namespace ?? "") !== namespace || !edges(result.entry.id).length) continue;
    const current = await readVerifiedAnchor(result);
    if (!current) continue;
    const replacement = await newestReplacement(current);
    if (!replacement) continue;
    if (canInsert(replacement)) {
      pushBefore(result.shownId, { entry: replacement, source: "supersession", namespace: result.namespace });
      recordInserted(replacement);
    }
    if (existing.has(replacement.id) && shownId(replacement.id) !== result.shownId) {
      replacementById.set(result.entry.id, { id: shownId(replacement.id), createdAt: replacement.createdAt });
    }
  }

  await prehydrateIds(laterIds);

  // Pass 2: backward ERSETZT (newer -> immediate older predecessor) on history/change cues or mode="always".
  if (wantPredecessors && inserted < config.maxInserted) {
    for (const result of anchors) {
      if (expired()) return null;
      if (inserted >= config.maxInserted) break;
      if ((result.namespace ?? "") !== namespace || !predecessorEdges(result.entry.id).length) continue;
      const currentB = await readVerifiedAnchor(result);
      if (!currentB) continue;
      const verified = [];
      for (const link of predecessorEdges(result.entry.id)) {
        if (expired()) return null;
        const entryA = await verifyLinkedCandidate(link, currentB, false);
        if (entryA) verified.push(entryA);
      }
      verified.sort((a, b) => Number(b.createdAt) - Number(a.createdAt) || a.id.localeCompare(b.id));
      for (const entryA of verified) {
        if (inserted >= config.maxInserted) break;
        if (!canInsert(entryA)) continue;
        const replacement = { id: result.shownId, createdAt: currentB.createdAt };
        pushAfter(result.shownId, { entry: entryA, source: "supersession-predecessor", namespace: result.namespace, replacement });
        replacementById.set(entryA.id, replacement);
        recordInserted(entryA);
      }
    }
  }

  // Pass 3: WIDERSPRICHT (both directions) — insert counterpart if room, mark both when visible.
  if (wantContradictions) {
    for (const result of anchors) {
      if (expired()) return null;
      if ((result.namespace ?? "") !== namespace) continue;
      const contradictions = relatedEdges(result.entry.id).filter(link => link.relation === "WIDERSPRICHT");
      if (!contradictions.length) continue;
      const current = await readVerifiedAnchor(result);
      if (!current) continue;
      for (const link of contradictions) {
        if (expired()) return null;
        const entryOther = await verifyLinkedCandidate(link, current, link.older === current.id);
        if (!entryOther) continue;
        if (canInsert(entryOther)) {
          const toCurrent = { id: result.shownId, createdAt: current.createdAt };
          pushAfter(result.shownId, {
            entry: entryOther, source: "supersession-contradiction", namespace: result.namespace, conflictWith: toCurrent,
          });
          conflictById.set(entryOther.id, toCurrent);
          recordInserted(entryOther);
        }
        const otherId = shownId(entryOther.id);
        if (existing.has(entryOther.id) && otherId !== result.shownId) {
          if (!conflictById.has(result.entry.id)) {
            conflictById.set(result.entry.id, { id: otherId, createdAt: entryOther.createdAt });
          }
          if (!conflictById.has(entryOther.id)) {
            conflictById.set(entryOther.id, { id: result.shownId, createdAt: current.createdAt });
          }
        }
      }
    }
  }

  // Pass 4: ERGÄNZT (both directions) — fill remaining slots after ERSETZT and WIDERSPRICHT.
  if (wantSupplements && inserted < config.maxInserted) {
    for (const result of anchors) {
      if (expired()) return null;
      if (inserted >= config.maxInserted) break;
      if ((result.namespace ?? "") !== namespace) continue;
      const supplements = relatedEdges(result.entry.id).filter(link => link.relation === "ERGÄNZT");
      if (!supplements.length) continue;
      const current = await readVerifiedAnchor(result);
      if (!current) continue;
      for (const link of supplements) {
        if (expired()) return null;
        if (inserted >= config.maxInserted) break;
        const counterpartId = link.older === current.id ? link.newer : link.older;
        if (existing.has(counterpartId)) continue;
        const entryOther = await verifyLinkedCandidate(link, current, link.older === current.id);
        if (!entryOther || !canInsert(entryOther)) continue;
        pushAfter(result.shownId, { entry: entryOther, source: "supersession-supplement", namespace: result.namespace });
        recordInserted(entryOther);
      }
    }
  }

  const output = [];
  let marked = 0;
  for (const result of results) {
    for (const row of beforeByAnchor.get(result.entry.id) ?? []) {
      output.push(row);
    }
    const { whole: replacement, parts: replacedParts } = markOf(result.entry, replacementById);
    const { whole: conflictWith, parts: conflictingParts } = markOf(result.entry, conflictById);
    const row = {
      ...result,
      ...(replacement && { replacement }),
      ...(replacedParts && { replacedParts }),
      ...(conflictWith && { conflictWith }),
      ...(conflictingParts && { conflictingParts }),
    };
    if (hasLinkMark(row)) marked++;
    output.push(row);
    for (const row of afterByAnchor.get(result.entry.id) ?? []) {
      if (hasLinkMark(row)) marked++;
      output.push(row);
    }
  }
  if (skipped) opts.logger?.debug?.(`plur1bus supersession recall: lookup limit reached, skipped=${skipped}`);
  return { results: marked || inserted ? output : results, marked, inserted };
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
  let plan;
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
        const modes = relationModes(config, opts.query);
        if (expired() || !results.flatMap(anchorsOf).some(r => (r.namespace ?? "") === opts.namespace
          && hasEligibleLink(store, opts.namespace, r.entry.id, config.minConfidence, modes))) return null;
        return await withReader((readById, readByIds) => makePlan(results, opts, store, readById, expired, readByIds));
      } finally {
        store.close();
      }
    })();
    plan = await Promise.race([timeout, planned]);
  } catch {
    logger?.debug?.("plur1bus supersession recall: lookup unavailable");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
  const elapsed = performance.now() - started;
  const late = timedOut || elapsed >= timeoutMs;
  const result = {
    ...empty, ...(!late && !signal?.aborted && plan),
    timedOut: !signal?.aborted && late,
    ms: Math.round(elapsed),
  };
  if (config.mode === "shadow") result.results = results;
  if (!opts.visibleOnly) accountRecall(baseDir, agentId, result);
  if (result.marked || result.inserted || result.timedOut) {
    logger?.debug?.(`plur1bus supersession recall (${config.mode}): marked=${result.marked} inserted=${result.inserted} timeout=${result.timedOut} ms=${result.ms}`);
  }
  return result;
}

/**
 * Resolve the authoritative read route only for an enabled, nonempty recall.
 * @param {object[]} results
 * @param {object} opts Set visibleOnly to annotate only these rows, without
 *   additional LanceDB reads, inserted rows, or counters.
 * @returns {Promise<object[]>}
 */
export async function applyAuthoritativeSupersession(results, opts) {
  const config = opts.config ?? resolveSupersessionConfig(opts.rawConfig);
  if (config.mode === "off" || !results.length) return results;
  const { pool, agentId, logger } = opts;
  try {
    const namespace = pool.authoritativeRouteDescriptor(agentId).namespace ?? "";
    if (opts.visibleOnly) {
      const visible = new Map(results.flatMap(anchorsOf).filter(row => (row.namespace ?? "") === namespace).map(row => [row.entry.id, row.entry]));
      if (visible.size < 2) return results;
      const applied = await applySupersession(results, {
        ...opts, namespace, config: { ...config, maxInserted: 0 },
        withReader: fn => fn(id => visible.get(id)),
      });
      return applied.results;
    }
    const applied = await applySupersession(results, {
      ...opts, config, namespace,
      withReader: fn => pool.withAuthoritativeReadDb(agentId, async db => {
        if (await db.init() === false || !db.table) return null;
        const readByIds = typeof db.getByIds === "function" ? ids => db.getByIds(ids) : null;
        // getById refuses an id that occurs more than once, which would discard every link of the block.
        return fn(readByIds ? async id => (await readByIds([id])).get(id) ?? null : id => db.getById(id), readByIds);
      }),
    });
    return applied.results;
  } catch {
    logger?.debug?.("plur1bus supersession recall: authoritative route unavailable");
    return results;
  }
}
