/**
 * /memory — Inspection command.
 *
 * Parsing, render logic and the reads across the pools a principal can reach.
 *
 * Two modes:
 *   - time:  e.g. "heute", "gestern", "diese Woche", "Mai"
 *   - topic: everything else, e.g. "über Eva", "PinchTab Bug"
 */

import { inlineText, t } from "../i18n.js";
import { criticalRecallClause, isReviewMemory } from "../critical-review.js";
import { parseFilters } from "../filter-parser.js";
import { filterMemoriesByAcl } from "../acl-middleware.js";
import { safeAgentId, safeUuid, selectSafeUuids } from "../sql-safety.js";
import { buildWhereClause } from "../filter-parser.js";
import { MONTH_INDEX, computeCutoff, memoryDay } from "../db-adapter.js";
import { newestRows } from "../memory-columns.js";
import { distanceToScore, withTrueDistances } from "../score.js";
import {
  canonicalMemoryOriginKey,
  isRecallEntryLive,
  projectRecallEntry,
  readRowsOfIds,
} from "../recall-pipeline.js";
import { withAccessReadDbs } from "../shared-memory.js";
import { SHARED_MEMORY_UNSUPPORTED } from "../shared-memory-pool.js";
import { listPreviousVersions } from "../tombstone.js";
import { trySafeWarn } from "../safe-logging.js";
import { waitForTimeoutSettlement } from "../with-timeout.js";
import { sliceUtf16Safe } from "../text-utils.js";

const TIME_KEYWORDS = {
  __proto__: null,
  heute: "today",
  today: "today",
  gestern: "yesterday",
  yesterday: "yesterday",
  "diese woche": "this_week",
  "die woche": "this_week",
  "this week": "this_week",
  "dieser monat": "this_month",
  "diesen monat": "this_month",
  "this month": "this_month",
};

const TOPIC_PREFIXES = [
  /^was\s+weißt\s+du\s+(über|von)\s+(.+)$/i,
  /^was\s+weisst\s+du\s+(über|ueber|von)\s+(.+)$/i,
  /^erinnerst\s+du\s+dich\s+an\s+(.+)$/i,
  /^über\s+(.+)$/i,
  /^ueber\s+(.+)$/i,
  /^zu\s+(.+)$/i,
  /^what\s+do\s+you\s+know\s+(about|of)\s+(.+)$/i,
  /^do\s+you\s+remember\s+(.+)$/i,
  /^about\s+(.+)$/i,
];

/**
 * Parses a user query into {mode, range|topic, filters}.
 *
 * Filter syntax (topic mode only):
 *   /memory <topic> [category:<cat>] [source:<src>] [origin:<origin>]
 *                    [minImportance:<0-1>] [from:YYYY-MM-DD] [to:YYYY-MM-DD]
 *                    [emotion:<emotion>]
 *
 * @param {string} input
 * @param {string} [lang] Language of filter errors, "de" (default) or "en".
 * @returns {{mode: 'time'|'topic'|'help', range?: string, topic?: string, filters?: object}}
 */
export function parseQuery(input, lang = "de") {
  let raw = (input || "").trim();
  if (!raw) return { mode: "help" };

  // Explicit help subcommand
  if (raw.toLowerCase() === "help") {
    return { mode: "help", helpReason: "explicit" };
  }

  // Detect --explain flag anywhere in the input
  const explain = /(?:^|\s)--explain\b/i.test(raw);
  if (explain) {
    raw = raw.replace(/(?:^|\s)--explain\b/gi, "").trim();
    if (!raw) return { mode: "help" };
  }

  const lower = raw.toLowerCase();

  // Time keywords (first, because they are unambiguous)
  if (TIME_KEYWORDS[lower]) {
    return { mode: "time", range: TIME_KEYWORDS[lower], explain };
  }
  // Month name (single word)
  const tokens = raw.split(/\s+/);
  if (tokens.length === 1 && lower in MONTH_INDEX) {
    // Capitalize first letter for display key
    const cap = lower.charAt(0).toUpperCase() + lower.slice(1);
    return { mode: "time", range: `month:${cap}`, explain };
  }

  // Extract filters from the end of the input
  const { topic: filteredTopic, filters, errors } = parseFilters(raw, lang);

  // If there are parse errors, return help mode with errors
  if (errors && errors.length > 0) {
    return { mode: "help", helpReason: "filter_error", errors, explain };
  }

  const topic = filteredTopic || raw;

  // Topic prefixes
  for (const re of TOPIC_PREFIXES) {
    const m = topic.match(re);
    if (m) {
      // Capture group is the last one
      const extracted = m[m.length - 1].trim();
      if (extracted) return { mode: "topic", topic: extracted, filters, explain };
    }
  }

  // Default: remaining string as topic
  return { mode: "topic", topic, filters, explain };
}

/**
 * Projects a persisted memory into the existing Telegram formatter shape.
 * @param {object} row Persisted memory row.
 * @param {string|null} [timeZone] IANA zone of the displayed day, default: system zone.
 * @returns {object} ACL-safe formatter card retaining provenance/lifecycle fields.
 */
export function projectMemoryQueryCard(row, timeZone) {
  const entry = projectRecallEntry(row);
  const summary = entry.summary || entry.text || "";
  const sourceMap = {
    __proto__: null,
    dm: "konversation",
    group: "gruppe",
    voice: "sprachnotiz",
    note: "notiz",
  };
  return {
    ...entry,
    title: sliceUtf16Safe(summary.split("\n")[0], 0, 80) || "(ohne Titel)",
    source: sourceMap[entry.origin] || entry.origin || "notiz",
    date: entry.createdAt ? memoryDay(entry.createdAt, timeZone) : "",
    score: typeof row?._distance === "number" ? distanceToScore(row._distance) : row?.score,
    explanation: row?.explanation,
  };
}

/**
 * Queries one already-authorized physical MemoryDB with a hard acquisition bound.
 * @param {object} db Read-only MemoryDB.
 * @param {object} parsed Parsed /memory request.
 * @param {object} requestEmbeddings Request-bound embedding adapter.
 * @param {object} ctx Canonical memory request context.
 * @param {{hardLimit?: number, now?: number, timeZone?: string|null, excludeOrigins?: Set<string>, originGate?: object|null}} options Query limits, zone of calendar days, preferred origins already selected and the origin gate of a chat command.
 * @returns {Promise<object[]>} Projected live candidates.
 */
export async function queryMemoryDbCandidates(
  db,
  parsed,
  requestEmbeddings,
  ctx,
  { hardLimit = 100, now = Date.now(), timeZone, excludeOrigins, originGate = null } = {},
) {
  if (!db || !parsed || parsed.mode === "help") return [];
  const initialized = await db.init();
  if (initialized === false || !db.table) return [];
  // Read-only LanceDB table handles can retain the version observed when the
  // lease was first opened. Rejoin the live head before every command query so
  // a completed /forget or /correct cannot remain visible through a stale
  // reader snapshot.
  if (typeof db.table.checkoutLatest === "function") {
    await db.table.checkoutLatest();
  }
  const limit = candidateLimit(hardLimit);
  const review = criticalRecallClause(db.schemaFieldNames);
  const lifecycleSql = `(status = 'active' OR status IS NULL OR status = '') AND (expiresAt IS NULL OR expiresAt = 0 OR expiresAt > ${now})${review ? ` AND ${review}` : ""}`;
  const epistemicSql = db.schemaFieldNames?.has("epistemicStatus")
    ? " AND (epistemicStatus IS NULL OR epistemicStatus != 'invalidated')"
    : "";
  const memorySql = db.schemaFieldNames?.has("memoryKind")
    ? " AND (memoryKind IS NULL OR memoryKind = '' OR memoryKind = 'memory')" : "";
  const liveSql = `(${lifecycleSql})${epistemicSql}${memorySql}`;
  const visible = [];
  const origins = new Set();
  function appendRows(batch, chronological) {
    const live = batch.filter(isReviewMemory).map(row => projectMemoryQueryCard(row, timeZone)).filter(card => isRecallEntryLive(card, now));
    const allowed = newestRows(filterMemoriesByAcl(ctx, live), () => true);
    if (chronological) allowed.sort((a, b) => b.createdAt - a.createdAt);
    for (const card of allowed) {
      // Before the origins are noted: a withheld row must not hide a copy that may be shown.
      if (originGate && !originGate.admits(card)) continue;
      const key = canonicalMemoryOriginKey(card);
      if (key && (origins.has(key) || excludeOrigins?.has(key))) continue;
      if (key) origins.add(key);
      visible.push(card);
      if (visible.length === limit) break;
    }
  }
  if (parsed.mode === "topic") {
    const vector = await requestEmbeddings.embedQuery(parsed.topic);
    const filterClause = buildWhereClause(parsed.filters, { localDates: true, timeZone });
    const whereClause = filterClause ? `(${liveSql}) AND (${filterClause})` : liveSql;
    // A wider nearest-neighbor search can change the ranking, so project
    // each result set independently before applying the caller's page size.
    // A refill has already exhausted the first page.
    for (let size = excludeOrigins?.size ? 2 * limit : limit; ; size *= 2) {
      let query = withTrueDistances(db.table.vectorSearch(vector), size);
      if (typeof query.where === "function") query = query.where(whereClause);
      const rows = await query.limit(size).toArray();
      visible.length = 0;
      origins.clear();
      appendRows(rows, false);
      if (visible.length === limit || rows.length < size || (originGate && size >= GATED_TOPIC_DEPTH)) return visible;
    }
  } else if (parsed.mode === "time") {
    const { from, to } = computeCutoff(parsed.range, now, timeZone);
    const whereClause = `${liveSql} AND createdAt >= ${Math.floor(from)} AND createdAt <= ${Math.floor(to)}`;
    // LanceDB scans in storage order. Read the timestamps once, then
    // hydrate descending, disjoint ranges including all ties. Grow the
    // range when hidden rows or duplicate origins displaced visible rows.
    const keys = await db.table.query().where(whereClause).select(["id", "createdAt"]).toArray();
    const times = keys.map(key => Number(key.createdAt)).sort((a, b) => b - a);
    let upper;
    for (let i = 0, size = limit; i < times.length && !(originGate && i >= GATED_TIME_DEPTH); size *= 2) {
      const lower = times[Math.min(i + size, times.length) - 1];
      let range = whereClause;
      if (upper !== undefined) range += ` AND createdAt < ${Math.floor(upper)}`;
      if (i + size < times.length) range += ` AND createdAt >= ${Math.floor(lower)}`;
      const batch = await db.table.query().where(range).toArray();
      appendRows(batch, true);
      if (visible.length === limit) return visible;
      i += size;
      while (i < times.length && times[i] === lower) i++;
      upper = lower;
    }
    return visible;
  } else {
    return [];
  }
}

/**
 * How far a gated search looks for rows it may show. Otherwise a chat that may see
 * nothing reads the whole table. By topic as deep as memory_recall.
 */
const GATED_TOPIC_DEPTH = 100;
const GATED_TIME_DEPTH = 1_000;

/** One more than the MemoryOps list maximum (100), so a caller can tell "more matched". */
const MAX_CANDIDATES_PER_SOURCE = 101;
const candidateLimit = value => Math.min(MAX_CANDIDATES_PER_SOURCE, Math.max(1, Math.floor(value)));

function accessSourcePriority(kind) {
  return kind === "private" ? 0 : kind === "workspace" ? 1 : 2;
}

/**
 * Queries all authorized private/workspace/user pools and applies one global merge.
 * Each pool contributes at most `hardLimit` candidates after skipping
 * origins already represented by a higher-priority source.
 * @param {object} options Query dependencies; `hardLimit` (default 100, at most 101) caps each pool, `timeZone` is the zone of calendar days, `originGate` (createCommandOriginGate) withholds memories of other chats.
 * @returns {Promise<object[]>} Globally ordered and origin-deduplicated cards.
 */
export async function queryMemoryAcrossAccessPools({
  privatePool,
  sharedPool,
  embeddings,
  agent,
  parsed,
  ctx,
  now = Date.now(),
  timeZone,
  hardLimit = 100,
  originGate = null,
  onOptionalFailure,
}) {
  if (!parsed || parsed.mode === "help") return [];
  let queryEmbedding;
  const requestEmbeddings = Object.freeze({
    embedQuery: (text) => {
      if (!queryEmbedding) {
        queryEmbedding = Promise.resolve(
          typeof embeddings.embedQuery === "function"
            ? embeddings.embedQuery(text, { agentId: agent })
            : embeddings.embed(text, { agentId: agent }),
        );
      }
      return queryEmbedding;
    },
    embed: (text) => embeddings.embed(text, { agentId: agent }),
  });
  const leaseCtx = { ...ctx, logger: ctx?.logger };
  return withAccessReadDbs(privatePool, sharedPool, agent, leaseCtx, async (sources) => {
    const settled = await Promise.allSettled(sources.map(async (source) => ({
      source,
      cards: await queryMemoryDbCandidates(
        source.db,
        parsed,
        requestEmbeddings,
        ctx,
        { hardLimit, now, timeZone, originGate },
      ),
    })));
    for (const result of settled) {
      if (result.status === "rejected") await waitForTimeoutSettlement(result.reason);
    }
    // withAccessReadDbs orders the leases by source priority. A re-embedded
    // copy can outscore its original. Refill only saturated pages that lose
    // a slot to an earlier source, using the same query embedding and ACL.
    const candidates = [];
    const preferred = new Set();
    const limit = candidateLimit(hardLimit);
    for (let index = 0; index < settled.length; index++) {
      const result = settled[index];
      const source = sources[index];
      if (result.status === "rejected") {
        if (!source.optional) throw result.reason;
        trySafeWarn(ctx?.logger, `memory-query.${source.namespace}`, result.reason);
        onOptionalFailure?.(source, result.reason);
        continue;
      }
      let cards = result.value.cards;
      if (cards.length === limit && cards.some(card => preferred.has(canonicalMemoryOriginKey(card)))) {
        try {
          cards = await queryMemoryDbCandidates(source.db, parsed, requestEmbeddings, ctx,
            { hardLimit, now, timeZone, excludeOrigins: preferred, originGate });
        } catch (error) {
          await waitForTimeoutSettlement(error);
          if (!source.optional) throw error;
          trySafeWarn(ctx?.logger, `memory-query.${source.namespace}`, error);
        }
      }
      for (const card of cards) {
        const key = canonicalMemoryOriginKey(card);
        if (key) preferred.add(key);
        candidates.push({ card, sourceKind: source.sourceKind, ordinal: candidates.length });
      }
    }
    const authorized = filterMemoriesByAcl(ctx, candidates.map(({ card }) => card));
    const authorizedSet = new Set(authorized);
    const winners = new Map();
    const unique = [];
    for (const candidate of candidates) {
      if (!authorizedSet.has(candidate.card)) continue;
      const key = canonicalMemoryOriginKey(candidate.card);
      if (!key) {
        unique.push(candidate);
        continue;
      }
      const existing = winners.get(key);
      if (!existing
        || accessSourcePriority(candidate.sourceKind) < accessSourcePriority(existing.sourceKind)) {
        winners.set(key, candidate);
      }
    }
    unique.push(...winners.values());
    unique.sort((left, right) => parsed.mode === "time"
      ? (Number(right.card.createdAt) - Number(left.card.createdAt)) || left.ordinal - right.ordinal
      : (Number(right.card.score ?? Number.NEGATIVE_INFINITY)
        - Number(left.card.score ?? Number.NEGATIVE_INFINITY)) || left.ordinal - right.ordinal);
    return unique.map(({ card }) => card);
  }, { onOptionalFailure });
}

/**
 * The live shared copies an agent made of one of its private memories, also of
 * an earlier version of it: a correction leaves the copy with the old source id.
 * @param {object} options
 * @param {object} options.sharedPool Shared workspace/user pool.
 * @param {string} options.agent Agent that owns the memory and shared it.
 * @param {string} options.id Id of the private memory.
 * @param {(id: string) => Promise<object|null>} options.readRow Raw reader of the private table.
 * @param {object} options.ctx Canonical memory request context.
 * @param {number} [options.now] Liveness reference time.
 * @returns {Promise<Array<{id: string, current: boolean}>>} The copies; `current` when the copy was made of this very version, so that it can be
 *   corrected. Throws when a shared pool cannot be read.
 */
export async function findOwnSharedCopies({ sharedPool, agent, id, readRow, ctx, now = Date.now() }) {
  const ids = selectSafeUuids([id, ...await listPreviousVersions(readRow, id, ctx?.logger)], 51);
  const where = `sourceAgentId = "${safeAgentId(agent)}" AND sourceMemoryId IN (${ids.map((source) => `"${source}"`).join(", ")})`;
  const read = async (db) => {
    if (!db || await db.init() === false || !db.table) return [];
    if (typeof db.table.checkoutLatest === "function") await db.table.checkoutLatest();
    const live = (await db.table.query().where(where).toArray()).filter(isReviewMemory)
      .map((row) => projectMemoryQueryCard(row)).filter((card) => isRecallEntryLive(card, now));
    return filterMemoriesByAcl(ctx, live).map((card) => [card.id, { id: card.id, current: String(card.sourceMemoryId).toLowerCase() === String(id).toLowerCase() }]);
  };
  try {
    return [...new Map([
      ...await sharedPool.withWorkspaceReadDb(ctx, read),
      ...await sharedPool.withUserReadDb(ctx, read),
    ]).values()];
  } catch (error) {
    await waitForTimeoutSettlement(error);
    if (error?.code === SHARED_MEMORY_UNSUPPORTED && error.reason === "platform") return [];
    throw error;
  }
}

/**
 * What a reply says about the shared copies that a change of the original leaves as they are.
 * @param {Array<{id: string, current: boolean}>|null} copies From findOwnSharedCopies, null when they could not be read.
 * @param {"forget"|"correct"|"corrected"} kind Deletion (before or after), correction ahead, correction done.
 * @param {{lang?: string, tone?: string}} locale
 * @returns {string} Empty without a copy.
 */
export function sharedCopiesNote(copies, kind, locale) {
  if (!copies) return t("plur1bus.shared_copies.unchecked", locale);
  const list = (text, command, ids) => (ids.length === 0 ? [] : [t(`plur1bus.shared_copies.${text}`, locale), ...ids.map((id) => `\`${command(id)}\``)]);
  const retract = (id) => `/forget ${id}`;
  if (kind !== "correct") return list(kind, retract, copies.map(({ id }) => id)).join("\n");
  // A copy of an earlier version cannot be corrected any more, only retracted.
  const idsOf = (current) => copies.filter((copy) => copy.current === current).map(({ id }) => id);
  return [...list("correct", (id) => `/correct ${id} -> …`, idsOf(true)), ...list("corrected", retract, idsOf(false))].join("\n");
}

/**
 * Looks one memory id up across every pool the principal can reach — the same
 * private/workspace/user fan-out and ACL `queryMemoryAcrossAccessPools` applies
 * for a list — and returns the live, ACL-visible copy with the highest source
 * priority (private before workspace before user), or null.
 * @param {object} options Lookup dependencies.
 * @param {object} options.privatePool Private MemoryDB pool.
 * @param {object} options.sharedPool Shared workspace/user pool.
 * @param {string} options.agent Agent identifier.
 * @param {string} options.id Memory id (validated with safeUuid).
 * @param {object} options.ctx Canonical memory request context.
 * @param {number} [options.now] Liveness reference time.
 * @param {string[]|null} [options.sourceKinds] Restrict to these source kinds ("private", "workspace", "user").
 * @param {boolean} [options.strict] Throw if nothing was found but a shared pool could not be read: null then means absent.
 * @returns {Promise<{card: object, sourceKind: string}|null>} The visible copy, or null.
 */
export async function findMemoryAcrossAccessPools({
  privatePool,
  sharedPool,
  agent,
  id,
  ctx,
  now = Date.now(),
  sourceKinds = null,
  strict = false,
}) {
  const safe = safeUuid(id);
  const leaseCtx = { ...ctx, logger: ctx?.logger };
  const wanted = (kind) => !sourceKinds || sourceKinds.includes(kind);
  let failure = null;
  return withAccessReadDbs(privatePool, sharedPool, agent, leaseCtx, async (sources) => {
    const eligible = sources.filter((source) => source.db && wanted(source.sourceKind));
    const settled = await Promise.allSettled(eligible.map(async (source) => {
      const initialized = await source.db.init();
      if (initialized === false || !source.db.table) return null;
      // Same stale-reader guard as queryMemoryDbCandidates.
      if (typeof source.db.table.checkoutLatest === "function") {
        await source.db.table.checkoutLatest();
      }
      // An id can occur more than once in a table. A dead or withheld twin must
      // not hide the row that may be shown, whichever is stored first.
      const rows = await readRowsOfIds(source.db.table, `id = "${safe}"`, 1);
      const live = rows.filter(isReviewMemory).map((row) => projectMemoryQueryCard(row)).filter((card) => isRecallEntryLive(card, now));
      return newestRows(filterMemoriesByAcl(ctx, live), () => true)[0] ?? null;
    }));
    for (const result of settled) {
      if (result.status === "rejected") await waitForTimeoutSettlement(result.reason);
    }
    const visible = [];
    for (let index = 0; index < settled.length; index++) {
      const result = settled[index];
      const source = eligible[index];
      if (result.status === "rejected") {
        if (!source.optional) throw result.reason;
        trySafeWarn(ctx?.logger, `memory-query.find.${source.namespace}`, result.reason);
        failure ??= result.reason;
        continue;
      }
      if (result.value) visible.push({ card: result.value, sourceKind: source.sourceKind });
    }
    visible.sort((left, right) => accessSourcePriority(left.sourceKind) - accessSourcePriority(right.sourceKind));
    if (strict && failure && visible.length === 0) throw failure;
    return visible[0] ?? null;
  }, { onOptionalFailure: ({ sourceKind }, error) => { if (wanted(sourceKind)) failure ??= error; } });
}

// Cards carry the German source names; an English reply shows its own.
const ENGLISH_SOURCES = {
  __proto__: null, konversation: "conversation", gruppe: "group", sprachnotiz: "voice note", notiz: "note",
};

/**
 * Name of a card's source in the language of the reply.
 * @param {string|undefined} source `source` of a card.
 * @param {string} lang
 * @returns {string}
 */
export function memorySourceName(source, lang) {
  return (lang === "en" && ENGLISH_SOURCES[source]) || source || "?";
}

function formatRangeLabel(range, lang = "en", tone = "default") {
  if (range === "today") return t("range.today", { lang, tone });
  if (range === "yesterday") return t("range.yesterday", { lang, tone });
  if (range === "this_week") return t("range.this_week", { lang, tone });
  if (range === "this_month") return t("range.this_month", { lang, tone });
  if (range && range.startsWith("month:")) return t("range.month", { lang, tone, vars: { month: range.slice("month:".length) } });
  return range || "";
}

function formatHelp(lang = "en", tone = "default") {
  return [
    t("memory.help_header", { lang, tone }),
    "",
    t("memory.help_examples", { lang, tone }),
    "",
    t("memory.help_filters", { lang, tone }),
  ].join("\n");
}

function formatHelpWithErrors(errors, lang = "en", tone = "default") {
  const lines = [
    t("memory.help_filter_error_header", { lang, tone }),
    "",
  ];
  for (const err of errors) {
    lines.push(`• ${inlineText(err)}`);
  }
  lines.push("");
  lines.push(t("memory.help_filters", { lang, tone }));
  return lines.join("\n");
}

/**
 * What a chat command says about memories it held back, "" for none.
 * @param {number} count
 * @param {{lang?: string, tone?: string}} locale
 * @returns {string}
 */
export function withheldNote(count, locale) {
  return count > 0 ? t(count === 1 ? "memory.withheld_one" : "memory.withheld", { ...locale, vars: { count } }) : "";
}

/**
 * Renders a result list as Telegram-Markdown.
 *
 * @param {Array} items   — [{title, source, date, id}]
 * @param {object} parsed — parseQuery output, influences header
 * @param {object} opts   — { lang, tone }
 * @returns {string}
 */
export function formatResults(items, parsed, opts = {}) {
  const { lang = "en", tone = "default", showIds = false } = opts;
  if (parsed?.mode === "help") {
    if (parsed.helpReason === "filter_error" && parsed.errors?.length > 0) {
      return formatHelpWithErrors(parsed.errors, lang, tone);
    }
    return formatHelp(lang, tone);
  }

  const safeItems = Array.isArray(items) ? items : [];
  if (safeItems.length === 0) {
    if (parsed?.mode === "time") {
      return t("memory.no_results_time", { lang, tone, vars: { range: formatRangeLabel(parsed.range, lang, tone) } });
    }
    if (parsed?.mode === "topic") {
      return t("memory.no_results_topic", { lang, tone, vars: { topic: inlineText(parsed.topic) } });
    }
    return t("memory.no_results", { lang, tone });
  }

  const MAX_SHOW = 5;
  const shown = safeItems.slice(0, MAX_SHOW);
  const more = safeItems.length - MAX_SHOW;

  let header;
  if (parsed?.mode === "time") {
    header = t("memory.header_time", { lang, tone, vars: { range: formatRangeLabel(parsed.range, lang, tone), count: safeItems.length } });
  } else if (parsed?.mode === "topic") {
    header = t("memory.header_topic", { lang, tone, vars: { topic: inlineText(parsed.topic), count: safeItems.length } });
  } else {
    header = t("memory.header_default", { lang, tone, vars: { count: safeItems.length } });
  }

  const lines = [header, ""];
  for (const item of shown) {
    const title = item.title || "(untitled)";
    const source = memorySourceName(item.source, lang);
    const date = item.date || "?";
    lines.push(t("memory.item", { lang, tone, vars: { title: inlineText(title), source, date } }));
    if (showIds && item.id) {
      lines.push(`  \`ID: ${item.id}\``);
    }
    if (parsed?.explain && item.explanation) {
      lines.push(`  _${item.explanation}_`);
    }
  }
  if (more > 0) {
    lines.push("");
    lines.push(t("memory.more_results", { lang, tone, vars: { count: more } }));
  }
  if (showIds) {
    lines.push("");
    lines.push(t("memory.feedback_hint", { lang, tone }));
  }
  return lines.join("\n");
}

const FEEDBACK_ALIASES = {
  "+": "positive",
  "👍": "positive",
  "positive": "positive",
  "-": "negative",
  "👎": "negative",
  "negative": "negative",
  "~": "neutral",
  "neutral": "neutral",
};

/**
 * Parses a memory-feedback command.
 * Syntax: /memory-feedback <memoryId> <feedback>
 *         /mf <memoryId> <feedback>
 *
 * @param {string} input
 * @returns {{memoryId: string, feedback: string}|null}
 */
export function parseMemoryFeedback(input) {
  const raw = (input || "").trim();
  if (!raw) return null;
  const parts = raw.split(/\s+/);
  if (parts.length < 2) return null;
  let memoryId;
  try {
    memoryId = safeUuid(parts[0]);
  } catch {
    return null;
  }
  const feedbackRaw = parts[1].toLowerCase();
  if (!Object.hasOwn(FEEDBACK_ALIASES, feedbackRaw)) return null;
  return { memoryId, feedback: FEEDBACK_ALIASES[feedbackRaw] };
}
