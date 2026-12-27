/**
 * lib/recall-lexical-arm.js — lexical (BM25 full-text) candidate arm of the
 * recall pipeline (recall.lexicalArm, default off).
 *
 * The vector search misses rows that share rare words with the query but sit
 * far away in embedding space (ticket names, project codes, user handles,
 * German compounds). This arm asks the table's full-text index for them and
 * adds the rows the vector search did not find; it never replaces the vector
 * list:
 *
 *   query text → keywords (extractFallbackKeywords, as the keyword fallback)
 *   → FTS top-K on the agent's table (LanceDB inverted index on `text`)
 *   → the caller's gate (projection, lifecycle, ACL — the same checks as the
 *     vector rows and the keyword fallback; index membership grants nothing)
 *   → only rows not already in the vector list (by id and by message: a chunk
 *     whose whole message is there, or the whole of a listed chunk, adds
 *     nothing)
 *   → score = what the vector search would have reported for the row,
 *     distanceToScore(squared L2 to the query vector), so the scoring step
 *     and the relevance fallback stay on one scale
 *   → fusion (slots or rrf), so the reranker sees the new candidates.
 *
 * Phase A (keywords, index check, FTS query, gate) starts at pipeline entry
 * and runs while the query is embedded; LanceDB executes the search off the
 * main thread. Phase B needs the query vector. One deadline (timeoutMs from
 * the start of phase A) covers both; a late, failing or empty arm leaves the
 * vector list unchanged (fail-open). "shadow" computes and reports what would
 * have been added, "on" changes the candidate list.
 *
 * Without a full-text index on `text` the arm does nothing and warns once per
 * table handle. The recall never builds an index: that is
 * buildLexicalFtsIndex(), called only by scripts/build-fts-index.mjs. Rows
 * written after the index build are still found (LanceDB searches unindexed
 * rows flat); table.optimize() (nightly lancedbOptimize) folds them into the
 * index, and compaction, deletes and updates keep it consistent (checked on
 * LanceDB 0.26.2). Nothing here writes.
 */

import { extractFallbackKeywords } from "./recall-keyword-fallback.js";
import { distanceToScore } from "./score.js";
import { raceAbort } from "./abort.js";
import { withTimeout } from "./with-timeout.js";
import { describeError } from "./log-redact.js";

export const LEXICAL_ARM_MODES = Object.freeze(["off", "shadow", "on"]);
export const LEXICAL_ARM_FUSIONS = Object.freeze(["slots", "rrf"]);

/** Defaults of recall.lexicalArm (off). */
export const LEXICAL_ARM_DEFAULTS = Object.freeze({
  mode: "off",
  topK: 30,
  timeoutMs: 2000,
  fusion: "slots",
  slots: 30,
  rrfK: 60,
  maxTerms: 16,
  minTermChars: 3,
  minArmScore: 0.1,
});
const MIN_ARM_SCORE_EXPLICIT = Symbol("plur1bus.lexicalArm.minArmScoreExplicit");

/** Column the full-text index covers. */
export const LEXICAL_FTS_COLUMN = "text";

/**
 * Index options of buildLexicalFtsIndex: language-neutral (no stemming, no
 * stop-word list in the index; German and English stop words are dropped on
 * the query side by extractFallbackKeywords), lower case, ASCII folding
 * ("Bücher" and "bucher" meet), no positions (no phrase queries needed,
 * smaller index).
 */
export const LEXICAL_FTS_INDEX_OPTIONS = Object.freeze({
  withPosition: false,
  baseTokenizer: "simple",
  lowercase: true,
  stem: false,
  removeStopWords: false,
  asciiFolding: true,
});

// Longer prompts (pasted documents) only feed the keyword picker this much.
const MAX_QUERY_CHARS = 4_000;
// extractFallbackKeywords only knows stop words of four letters and more (the
// keyword fallback drops shorter tokens anyway); with minTermChars 3 these
// short function words (de/en) would take term slots.
const SHORT_STOPWORDS = new Set([
  "und", "der", "die", "das", "den", "dem", "des", "ein", "ist", "war", "ich", "mit", "für", "bei", "aus",
  "von", "vom", "zum", "zur", "was", "wer", "wie", "hat", "sie", "wir", "ihr", "uns", "man", "nur", "nun",
  "the", "and", "for", "are", "was", "you", "how", "who", "why", "its", "his", "her", "has", "had", "not",
  "but", "any", "all", "can", "did", "our", "out", "she", "him", "they", "too", "yet",
]);
// A missing index is looked up again after this long (an index built while
// the gateway runs is picked up without a restart).
const NO_INDEX_RECHECK_MS = 10 * 60_000;
const FTS_QUERY_TIMEOUT_MS = 5_000;
const MAX_FETCH = 100;
// Slots fusion never gives the arm more than a third of the candidate list.
const MAX_SLOT_SHARE = 1 / 3;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Normalised recall.lexicalArm; `active` is true for "shadow" and "on".
 *
 * @param {unknown} cfg recall.lexicalArm
 * @returns {Readonly<typeof LEXICAL_ARM_DEFAULTS & {active: boolean}>}
 */
const SHORT_ACRONYM_STOPWORDS = new Set([
  "AM", "PM", "IN", "ON", "OF", "TO", "BY", "AT", "OR", "IF", "IS", "IT", "NO", "SO", "UP",
  "DO", "GO", "AN", "AS", "BE", "WE", "HE", "ME", "MY", "US", "IM", "ZU", "UM", "AB", "OB",
  "ES", "ER", "DU", "JA", "DA", "WO", "OK",
]);

function expandGermanLongTermVariants(term) {
  const out = [];
  if (typeof term !== "string" || term.length < 10) return out;
  // Hyphenated compounds: keep parts if meaningful (>= 4 chars)
  if (term.includes("-")) {
    for (const part of term.split("-")) {
      if (part.length >= 4 && !SHORT_STOPWORDS.has(part)) out.push(part);
    }
  }
  // Light German inflection stripping for long words (>= 10 chars)
  const stripped = term.replace(/(?:ungen|innen|lichen|ischen|heiten|keiten|ern|ens|ern|en|er|es|em|e|n|s)$/u, "");
  if (stripped.length >= 7 && stripped !== term) out.push(stripped);
  return out;
}

export function normalizeLexicalArmConfig(cfg) {
  const s = cfg && typeof cfg === "object" ? cfg : {};
  const d = LEXICAL_ARM_DEFAULTS;
  const mode = LEXICAL_ARM_MODES.includes(s.mode) ? s.mode : "off";
  const hasExplicitMinArmScore = s.minArmScore !== undefined && s.minArmScore !== null && Number.isFinite(Number(s.minArmScore));
  const out = {
    mode,
    topK: clampInt(s.topK, d.topK, 1, MAX_FETCH),
    timeoutMs: clampInt(s.timeoutMs, d.timeoutMs, 10, 5_000),
    fusion: LEXICAL_ARM_FUSIONS.includes(s.fusion) ? s.fusion : d.fusion,
    slots: clampInt(s.slots, d.slots, 0, MAX_FETCH),
    rrfK: clampInt(s.rrfK, d.rrfK, 1, 1_000),
    maxTerms: clampInt(s.maxTerms, d.maxTerms, 1, 64),
    minTermChars: clampInt(s.minTermChars, d.minTermChars, 1, 10),
    minArmScore: clampNum(s.minArmScore, d.minArmScore, 0, 1),
    active: mode !== "off",
  };
  if (s.germanVariants === true) out.germanVariants = true;
  Object.defineProperty(out, MIN_ARM_SCORE_EXPLICIT, { value: hasExplicitMinArmScore, enumerable: false });
  return Object.freeze(out);
}

/**
 * Keywords of a query and the full-text query string built from them. The
 * terms contain only letters and digits, so the string needs no escaping.
 * Also preserves 2-character uppercase acronyms (e.g. UI, AI, DB, QA, IR) and
 * optionally adds German inflection/hyphen variants for long words (>=10 chars)
 * within the `maxTerms` budget.
 *
 * @param {unknown} query
 * @param {{maxTerms?: number, minTermChars?: number, germanVariants?: boolean}} [config]
 * @returns {{terms: string[], text: string}}
 */
export function buildLexicalQuery(query, {
  maxTerms = LEXICAL_ARM_DEFAULTS.maxTerms,
  minTermChars = LEXICAL_ARM_DEFAULTS.minTermChars,
  germanVariants = false,
} = {}) {
  const source = typeof query === "string" ? query.normalize("NFC").slice(0, MAX_QUERY_CHARS) : "";
  const base = extractFallbackKeywords(source, { max: maxTerms + 64, minChars: minTermChars })
    .filter((t) => !SHORT_STOPWORDS.has(t));
  const seen = new Set(base);
  const terms = [...base];

  // Extract 2-character uppercase acronyms (e.g. "QA", "UI", "DB", "IR", "AI")
  for (const match of source.matchAll(/(?<![\p{L}\p{N}_])([A-Z]{2})(?![\p{L}\p{N}_])/gu)) {
    const raw = match[1];
    if (SHORT_ACRONYM_STOPWORDS.has(raw)) continue;
    const lower = raw.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      terms.push(lower);
    }
  }

  // Optional query-side German inflection/hyphen variants for long words (>= 10 chars)
  if (germanVariants) {
    const rawTokens = source.toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) || [];
    for (const tok of rawTokens) {
      if (tok.length < 10) continue;
      for (const variant of expandGermanLongTermVariants(tok)) {
        if (!seen.has(variant)) {
          seen.add(variant);
          terms.push(variant);
        }
      }
    }
  }

  const bounded = terms.slice(0, maxTerms);
  return { terms: bounded, text: bounded.join(" ") };
}

// ─── Full-text index lookup (per table handle) ──────────────────────────────

const indexStates = new WeakMap();
const warnedTables = new WeakSet();

function isFtsIndex(ix) {
  const type = String(ix?.indexType ?? "").toLowerCase();
  return (type === "fts" || type === "inverted") && Array.isArray(ix?.columns) && ix.columns.includes(LEXICAL_FTS_COLUMN);
}

function warnOnce(dbTable, logger, message) {
  if (!dbTable || typeof dbTable !== "object" || warnedTables.has(dbTable)) return;
  warnedTables.add(dbTable);
  logger?.warn?.(message);
}

/**
 * Whether the table has a full-text index on `text`. Cached per table handle:
 * a found index for good (a query error forgets it), a missing one for ten
 * minutes. Concurrent lookups share one listIndices() call. Never throws.
 *
 * @param {object} dbTable LanceDB table
 * @param {{logger?: object, now?: number}} [opts]
 * @returns {Promise<{ok: boolean, name?: string, reason?: string}>}
 */
export async function resolveLexicalIndex(dbTable, { logger = null, now = Date.now() } = {}) {
  if (!dbTable || typeof dbTable !== "object" || typeof dbTable.query !== "function") return { ok: false, reason: "no-table" };
  if (typeof dbTable.listIndices !== "function") return { ok: false, reason: "no-list-indices" };
  const cached = indexStates.get(dbTable);
  if (cached?.pending) return cached.pending;
  if (cached?.result?.ok) return cached.result;
  if (cached?.result && now - cached.checkedAt < NO_INDEX_RECHECK_MS) return cached.result;
  const pending = (async () => {
    try {
      const indices = await withTimeout(dbTable.listIndices(), FTS_QUERY_TIMEOUT_MS, "recall-lexical-arm.listIndices");
      const found = (Array.isArray(indices) ? indices : []).find(isFtsIndex);
      if (found) return { ok: true, name: String(found.name || "") };
      warnOnce(dbTable, logger, `recall-lexical-arm: no full-text index on "${LEXICAL_FTS_COLUMN}" for this table; the lexical arm is skipped (build it with scripts/build-fts-index.mjs)`);
      return { ok: false, reason: "no-index" };
    } catch (error) {
      logger?.debug?.(`recall-lexical-arm: index lookup failed: ${describeError(error)}`);
      return { ok: false, reason: "index-lookup-failed" };
    }
  })();
  indexStates.set(dbTable, { pending, checkedAt: now, result: null });
  const result = await pending;
  // A failed lookup says nothing about the index. Ask again on the next recall.
  if (result.reason === "index-lookup-failed") forgetIndex(dbTable);
  else indexStates.set(dbTable, { pending: null, checkedAt: now, result });
  return result;
}

function forgetIndex(dbTable) {
  if (dbTable && typeof dbTable === "object") indexStates.delete(dbTable);
}

// ─── Scoring and fusion ──────────────────────────────────────────────────────

// LanceDB returns the vector column as an Arrow Vector: it has `length`,
// `get(i)` and `toArray()`, but `vector[i]` is undefined.
function plainVector(value) {
  if (!value) return null;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return value;
  if (typeof value.toArray === "function") return value.toArray();
  if (typeof value[Symbol.iterator] === "function") return Array.from(value);
  return null;
}

/**
 * Score the vector search would report for a row — distanceToScore of the
 * squared L2 distance (LanceDB's default metric, exact on a flat scan) — and
 * the cosine; null without a vector of the query's length.
 *
 * @param {ArrayLike<number>} queryVector
 * @param {unknown} rowVector array, typed array or Arrow vector
 * @returns {{score: number, cosine: number}|null}
 */
export function lexicalArmSimilarity(queryVector, rowVector) {
  const q = plainVector(queryVector);
  const v = plainVector(rowVector);
  if (!q || !v || v.length !== q.length || v.length === 0) return null;
  let l2 = 0;
  let dot = 0;
  let nq = 0;
  let nv = 0;
  for (let i = 0; i < q.length; i++) {
    const x = Number(q[i]);
    const y = Number(v[i]);
    const d = x - y;
    l2 += d * d;
    dot += x * y;
    nq += x * x;
    nv += y * y;
  }
  const score = distanceToScore(l2);
  if (!Number.isFinite(score)) return null;
  return { score, cosine: nq > 0 && nv > 0 ? dot / Math.sqrt(nq * nv) : 0 };
}

/**
 * Fuses the vector list with the lexical list. Only membership changes:
 * vector items stay the same objects, arm items are added, the cut is
 * `limit`.
 *
 * - "slots": the vector top (limit − s), then arm rows not yet included, then
 *   the remaining vector rows until `limit`; s = min(slots, ⌊limit / 3⌋).
 * - "rrf": Σ 1/(k + rank) over both lists, cut at `limit`; ties keep the
 *   vector order.
 *
 * @param {{vectorResults: Array<{entry: {id: string}}>, armList: Array<{entry: {id: string}}>,
 *   fusion: "slots"|"rrf", limit: number, slots?: number, rrfK?: number}} args
 * @returns {{results: Array, added: string[], displaced: string[]}}
 */
export function fuseLexicalCandidates({ vectorResults, armList, fusion, limit, slots = LEXICAL_ARM_DEFAULTS.slots, rrfK = LEXICAL_ARM_DEFAULTS.rrfK }) {
  const vector = Array.isArray(vectorResults) ? vectorResults : [];
  const arm = Array.isArray(armList) ? armList : [];
  const cap = Math.max(0, Math.floor(Number(limit) || 0));
  const vectorIds = new Set(vector.map((r) => r.entry.id));
  let results;
  if (arm.length === 0) {
    results = vector.slice(0, cap);
  } else if (fusion === "rrf") {
    const k = Math.max(1, rrfK);
    const fused = new Map();
    const add = (item, rank, listIndex) => {
      const id = item.entry.id;
      let slot = fused.get(id);
      if (!slot) {
        slot = { item, score: 0, firstList: listIndex, firstRank: rank };
        fused.set(id, slot);
      }
      slot.score += 1 / (k + rank);
    };
    vector.forEach((item, i) => add(item, i + 1, 0));
    arm.forEach((item, i) => add(item, i + 1, 1));
    results = [...fused.values()]
      .sort((a, b) => b.score - a.score || a.firstList - b.firstList || a.firstRank - b.firstRank)
      .slice(0, cap)
      .map((slot) => slot.item);
  } else {
    const share = Math.max(0, Math.min(Math.floor(slots), Math.floor(cap * MAX_SLOT_SHARE)));
    const keep = Math.max(0, cap - share);
    results = vector.slice(0, keep);
    const taken = new Set(results.map((r) => r.entry.id));
    let added = 0;
    for (const item of arm) {
      if (added >= share || results.length >= cap) break;
      if (taken.has(item.entry.id)) continue;
      taken.add(item.entry.id);
      results.push(item);
      added++;
    }
    for (let i = keep; i < vector.length && results.length < cap; i++) {
      if (taken.has(vector[i].entry.id)) continue;
      taken.add(vector[i].entry.id);
      results.push(vector[i]);
    }
  }
  const kept = new Set(results.map((r) => r.entry.id));
  return {
    results,
    added: results.filter((r) => !vectorIds.has(r.entry.id)).map((r) => r.entry.id),
    displaced: vector.filter((r) => !kept.has(r.entry.id)).map((r) => r.entry.id),
  };
}

// ─── Phases ──────────────────────────────────────────────────────────────────

const DEADLINE = Symbol("plur1bus.lexicalArm.deadline");

function deadline(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(DEADLINE), Math.max(0, ms)); });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function describe(error) {
  return String(error?.message || error || "error").slice(0, 160);
}

function looksLikeMissingIndex(error) {
  return /inverted index|full[\s_-]?text|fts|no index/i.test(describe(error));
}

/**
 * Starts phase A in the background, after the current macrotask
 * (setImmediate), so the caller's embedding request goes out first. The
 * returned promise never rejects.
 *
 * @param {{dbTable: object, query: string, config: ReturnType<typeof normalizeLexicalArmConfig>,
 *   gate: (rows: object[]) => Array<{entry: object, row: object}>, signal?: AbortSignal|null,
 *   logger?: object}} args `gate` projects raw rows and keeps those that pass
 *   lifecycle and ACL, in input order
 * @returns {{startedAt: number, promise: Promise<object>}}
 */
export function startLexicalArm({ dbTable, query, config, gate, signal = null, logger = null }) {
  const startedAt = Date.now();
  const run = async () => {
    const state = { terms: 0, raw: 0, hits: [], ftsMs: 0, skipped: null, error: null };
    try {
      const { terms, text } = buildLexicalQuery(query, config);
      state.terms = terms.length;
      if (!text) {
        state.skipped = "no-terms";
        return state;
      }
      const index = await resolveLexicalIndex(dbTable, { logger });
      if (!index.ok) {
        state.skipped = index.reason;
        return state;
      }
      const t0 = Date.now();
      let rows;
      try {
        // Twice the top-K, so rows the gate removes (inactive, foreign) leave
        // room; the arm keeps the first topK that pass. No column selection:
        // with one, LanceDB 0.26 logs a deprecation warning per query.
        const fetchLimit = Math.min(MAX_FETCH, config.topK * 2);
        const search = dbTable.query().fullTextSearch(text, { columns: LEXICAL_FTS_COLUMN }).limit(fetchLimit).toArray();
        rows = await withTimeout(raceAbort(search, signal, "recall aborted"), FTS_QUERY_TIMEOUT_MS, "recall-lexical-arm.fts");
      } catch (error) {
        if (looksLikeMissingIndex(error)) forgetIndex(dbTable);
        throw error;
      }
      state.ftsMs = Date.now() - t0;
      const list = (Array.isArray(rows) ? rows : []).filter((row) => row && row.id != null);
      state.raw = list.length;
      const bm25 = new Map(list.map((row, i) => [row, { score: Number(row._score) || 0, rank: i + 1 }]));
      const passed = typeof gate === "function" ? gate(list) : [];
      state.hits = (Array.isArray(passed) ? passed : [])
        .filter((item) => item?.entry?.id != null && item.row && bm25.has(item.row))
        .slice(0, config.topK)
        .map((item) => ({ entry: item.entry, row: item.row, ...bm25.get(item.row) }));
    } catch (error) {
      state.error = describe(error);
      logger?.debug?.(`recall-lexical-arm: phase A failed: ${describeError(error)}`);
    }
    return state;
  };
  const promise = new Promise((resolve) => { setImmediate(resolve); }).then(run);
  return { startedAt, promise };
}

/**
 * Phase B: waits for phase A until the deadline, drops rows the vector list
 * already holds (by id or, through `sameMessage`, as the same message),
 * scores the rest against the query vector and fuses. Never throws; on any
 * failure the vector list comes back unchanged.
 *
 * @param {{startedAt: number, promise: Promise<object>}} task from startLexicalArm
 * @param {{queryVector: ArrayLike<number>, vectorResults: Array, limit: number,
 *   config: ReturnType<typeof normalizeLexicalArmConfig>,
 *   sameMessage?: ((a: object, b: object) => boolean)|null, logger?: object}} args
 * @returns {Promise<{results: Array, diagnostics: object}>}
 */
export async function finishLexicalArm(task, { queryVector, vectorResults, limit, config, sameMessage = null, logger = null, hasReranker = false }) {
  const vector = Array.isArray(vectorResults) ? vectorResults : [];
  const diagnostics = {
    mode: config.mode,
    fusion: config.fusion,
    ms: 0,
    ftsMs: 0,
    timedOut: false,
    skipped: null,
    terms: 0,
    hits: 0,
    gated: 0,
    overlap: 0,
    sameMessage: 0,
    lowScore: 0,
    list: [],
    added: [],
    displaced: [],
  };
  const unchanged = () => {
    diagnostics.ms = Date.now() - task.startedAt;
    return { results: vector, diagnostics };
  };
  try {
    const expiresAt = task.startedAt + config.timeoutMs;
    const remaining = expiresAt - Date.now();
    const state = remaining > 0 ? await deadline(task.promise, remaining) : DEADLINE;
    if (state === DEADLINE || Date.now() >= expiresAt) {
      diagnostics.timedOut = true;
      return unchanged();
    }
    diagnostics.terms = state.terms;
    diagnostics.hits = state.raw;
    diagnostics.ftsMs = state.ftsMs;
    diagnostics.gated = state.hits.length;
    if (state.skipped) diagnostics.skipped = state.skipped;
    if (state.error) {
      diagnostics.error = state.error;
      return unchanged();
    }
    if (state.hits.length === 0 || !queryVector) return unchanged();
    const vectorIds = new Set(vector.map((r) => r.entry.id));
    const same = typeof sameMessage === "function" ? sameMessage : null;
    const list = [];
    for (const hit of state.hits) {
      if (vectorIds.has(hit.entry.id)) { diagnostics.overlap++; continue; }
      if (same && (vector.some((r) => same(r.entry, hit.entry)) || list.some((r) => same(r.entry, hit.entry)))) {
        diagnostics.sameMessage++;
        continue;
      }
      const sim = lexicalArmSimilarity(queryVector, hit.row.vector);
      const effectiveMinArmScore = hasReranker && config[MIN_ARM_SCORE_EXPLICIT] !== true ? 0 : config.minArmScore;
      if (!sim || sim.score < effectiveMinArmScore) { diagnostics.lowScore++; continue; }
      list.push({
        entry: hit.entry,
        score: sim.score,
        vectorScore: sim.score,
        source: "vector",
        retrievalArm: "lexical",
        lexicalScore: hit.score,
        lexicalRank: hit.rank,
        armCosine: sim.cosine,
      });
    }
    if (!list.length) return unchanged();
    diagnostics.list = list.map((r) => r.entry.id);
    const fused = fuseLexicalCandidates({ vectorResults: vector, armList: list, fusion: config.fusion, limit, slots: config.slots, rrfK: config.rrfK });
    if (Date.now() >= expiresAt) {
      diagnostics.timedOut = true;
      return unchanged();
    }
    diagnostics.added = fused.added;
    diagnostics.displaced = fused.displaced;
    diagnostics.ms = Date.now() - task.startedAt;
    return { results: fused.results, diagnostics };
  } catch (error) {
    diagnostics.error = describe(error);
    logger?.debug?.(`recall-lexical-arm: phase B failed: ${describeError(error)}`);
    return unchanged();
  }
}

// ─── Index build (operators only, never from the recall) ────────────────────

/**
 * Builds the full-text index of the lexical arm on `text`
 * (LEXICAL_FTS_INDEX_OPTIONS). Idempotent: an existing full-text index on
 * `text` is kept unless `replace` is set. Only for operator scripts
 * (scripts/build-fts-index.mjs); the recall never calls it.
 *
 * @param {object} table LanceDB table
 * @param {{Index: {fts: Function}, replace?: boolean}} opts `Index` from @lancedb/lancedb
 * @returns {Promise<{built: boolean, name: string|null, ms: number}>}
 */
export async function buildLexicalFtsIndex(table, { Index, replace = false } = {}) {
  if (!table || typeof table.createIndex !== "function" || typeof table.listIndices !== "function") {
    throw new Error("buildLexicalFtsIndex: LanceDB table required");
  }
  if (!Index || typeof Index.fts !== "function") throw new Error("buildLexicalFtsIndex: Index from @lancedb/lancedb required");
  const existing = (await table.listIndices()).find(isFtsIndex);
  if (existing && !replace) return { built: false, name: String(existing.name || ""), ms: 0 };
  const t0 = Date.now();
  await table.createIndex(LEXICAL_FTS_COLUMN, { config: Index.fts({ ...LEXICAL_FTS_INDEX_OPTIONS }), replace: true });
  forgetIndex(table);
  const created = (await table.listIndices()).find(isFtsIndex);
  return { built: true, name: created ? String(created.name || "") : null, ms: Date.now() - t0 };
}
