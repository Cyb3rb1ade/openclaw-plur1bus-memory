/**
 * lib/wiki-command.js — /wiki Telegram command for PLUR1BUS.
 *
 * /wiki <Begriff>              — search + LLM synthesis
 * /wiki add <Begriff>: <Text>  — store new wiki entry
 * /wiki delete <Begriff>       — delete the entry with this term (archive-first), otherwise offer the closest
 * /wiki delete id:<UUID>       — delete by UUID directly
 */

import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { distanceToScore, withTrueDistances } from "./score.js";
import { applyDynamicsDefaults } from "./memory-dynamics.js";
import { archiveCard, resolveDefaultArchiveDir } from "./telegram-commands/memory-edit.js";
import { resolveLocale, readSoulToneCached, pickTone, inlineText, t } from "./i18n.js";
import { isAuthorized } from "./security.js";
import {
  mutationAudit,
  resolveInside,
  safeUuid,
  sqlString,
} from "./sql-safety.js";
import { recordRemoval } from "./tombstone.js";
import { checkAccess } from "./acl-middleware.js";
import { resolveMemoryRequestContext } from "./memory-request-context.js";
import { validateCommandArgs } from "./input-limits.js";
import { safeDebug } from "./safe-logging.js";
import { describeError } from "./log-redact.js";
import { projectRecallEntry, toEpochNumber } from "./recall-pipeline.js";
import { withheldNote } from "./telegram-commands/memory-query.js";
import { classifySensitivityByRules } from "./sensitivity.js";
import { isWithheldFromRecall } from "./critical-review.js";
import { isSameText, sameEvidence, sameStoreBinding, resolveMergePolicy } from "./memory-merge-safety.js";
import { withMemoryWriteLock } from "./memory-write-lock.js";
import { TimeoutError, waitForTimeoutSettlement, withTimeout } from "./with-timeout.js";
import { sliceUtf16Safe } from "./text-utils.js";

const SEARCH_CANDIDATE_MULTIPLIER = 5;
const WIKI_SUMMARY_PREFIX = "[Wiki] ";
const MAX_DELETE_CHOICES = 20;
const DELETE_COMMANDS = new Set(["delete", "löschen", "loeschen"]);

/** Reply and log line of a failed command. Store and archive errors carry host paths, so both name only class, code and hash. */
function wikiFailure(key, error, { lang, tone, logger }) {
  const detail = describeError(error);
  logger?.warn?.(`memory-lancedb-namespaced: ${key}: ${detail}`);
  return { text: t(key, { lang, tone, vars: { error: detail } }) };
}

// ─── Locale ───────────────────────────────────────────────────────────────────

function resolveLocaleFromCtx(commandCtx) {
  const messages = commandCtx?.messages || [];
  const lang = resolveLocale({ ctx: commandCtx, messages, fallback: "en" });
  const toneHint = commandCtx?.workspaceDir ? readSoulToneCached(commandCtx.workspaceDir) : null;
  const tone = pickTone(toneHint);
  return { lang, tone };
}

// ─── Visibility ───────────────────────────────────────────────────────────────

function isActiveKindRow(row, kind, now) {
  const active = row?.status == null || row.status === "" || row.status === "active";
  if (!active) return false;

  // Converging JS-side safety net for both the WHERE-available and the
  // fallback vector-search path below — mirrors the pre-existing status
  // check, since this row shape has no separate per-path filter chain.
  if (isWithheldFromRecall(row)) return false;

  const expiry = toEpochNumber(row?.expiresAt, row?.expiresAt);
  const live = expiry == null
    || expiry === 0
    || (typeof expiry === "number" && Number.isFinite(expiry) && expiry > now);
  if (!live) return false;

  if (kind === "memory") return !row?.memoryKind || row.memoryKind === "memory";
  return row?.memoryKind === kind;
}

function visibleResults(ctx, results, kind, now, originGate = null) {
  return (Array.isArray(results) ? results : []).filter((result) => {
    const row = result?.entry || result;
    return isActiveKindRow(row, kind, now)
      && checkAccess(ctx, result?.entry || result).allowed
      && (!originGate || originGate.admits(gateEntry(row)));
  });
}

/**
 * A wiki entry is stored without a level. Judge it by the rules, as every captured memory is when
 * it is stored; from there on it takes the same way as a memory.
 */
function gateEntry(row) {
  const entry = projectRecallEntry(row);
  if (entry.memoryKind !== "wiki" || entry.sensitivity) return entry;
  return { ...entry, sensitivity: classifySensitivityByRules(entry.text).sensitivity, sensitivitySource: "rules" };
}

/** The answer with the number of results held back, or only that number when nothing was found. */
function withWithheld(originGate, text, { lang, tone, found }) {
  const note = withheldNote(originGate?.withheld() ?? 0, { lang, tone });
  if (!note) return { text };
  return { text: found ? `${text}\n\n${note}` : note };
}

function sqlEqualsAny(field, values) {
  return [...values].map((value) => `${field} = ${sqlString(value, { escapeBackslashes: false })}`).join(" OR ");
}

function ownershipSqlPredicate(ctx) {
  const branches = [];
  if (typeof ctx?.agentId === "string" && ctx.agentId) {
    const agent = sqlString(ctx.agentId, { escapeBackslashes: false });
    const matchingAgent = `((agentId = ${agent} AND (storedBy = ${agent} OR storedBy IS NULL OR storedBy = '')) OR (storedBy = ${agent} AND (agentId = ${agent} OR agentId IS NULL OR agentId = '')))`;
    branches.push(`((scope IS NULL OR scope = '' OR scope = 'agent-private') AND ${matchingAgent})`);
  }

  if (typeof ctx?.workspaceIdentity === "string" && ctx.workspaceIdentity) {
    const workspaceValues = new Set([ctx.workspaceIdentity]);
    for (const alias of ctx.workspaceAliases?.aliases || []) {
      if (alias?.workspaceKey === ctx.workspaceIdentity && typeof alias.alias === "string") {
        workspaceValues.add(alias.alias);
      }
    }
    const workspaceId = sqlEqualsAny("workspaceId", workspaceValues);
    const workspaceKey = sqlEqualsAny("workspaceKey", workspaceValues);
    branches.push(`(scope = 'workspace' AND ((${workspaceId}) OR (${workspaceKey})))`);
  }

  if (typeof ctx?.userPrincipal === "string" && ctx.userPrincipal) {
    branches.push(`(scope = 'user' AND ownerUserId = ${sqlString(ctx.userPrincipal, { escapeBackslashes: false })})`);
  }

  return branches.length > 0 ? `(${branches.join(" OR ")})` : "(1 = 0)";
}

// ─── DB helpers ───────────────────────────────────────────────────────────────

function liveKindClause(kind, requestNow, ctx) {
  const kindFilter = kind === "memory"
    ? "memoryKind = 'memory' OR memoryKind IS NULL OR memoryKind = ''"
    : `memoryKind = '${kind}'`;
  return `(${kindFilter}) AND (status = 'active' OR status IS NULL OR status = '') AND (epistemicStatus IS NULL OR epistemicStatus != 'invalidated') AND (expiresAt IS NULL OR expiresAt = 0 OR expiresAt > ${requestNow}) AND ${ownershipSqlPredicate(ctx)}`;
}

const readTimed = (db, query, label) => typeof db._read === "function"
  ? db._read(query, label) : withTimeout(query, 30_000, label);

const foldText = value => String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const wordsOf = value => foldText(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The term an entry was stored under, see wikiAdd. */
function wikiTerm(row) {
  const summary = String(row?.summary ?? "");
  return summary.startsWith(WIKI_SUMMARY_PREFIX)
    ? summary.slice(WIKI_SUMMARY_PREFIX.length) : String(row?.text ?? "").split(":")[0];
}

/**
 * All live wiki entries, without a vector search: a score cannot tell
 * whether an entry was meant. Unrelated texts reach 1/(1+2) = 0.33 or more
 * with every embedding model, and closer entries can crowd out the named one.
 *
 * NOT access-checked: the check costs far more than a comparison of words, so
 * callers narrow the rows down first. Nothing of a row, not even that it
 * exists, may reach an answer before it went through firstVisible().
 */
async function readUncheckedWikiEntries(db, requestNow, ctx) {
  let read = db.table.query().where(liveKindClause("wiki", requestNow, ctx));
  if (db.schemaFieldNames?.size) read = read.select([...db.schemaFieldNames].filter(field => field !== "vector"));
  const rows = await readTimed(db, read.toArray(), "wiki.entries");
  return rows.map(entry => ({ entry }));
}

/** The first `limit` results the requester may see, in the given order. */
function firstVisible(ctx, results, requestNow, limit, originGate) {
  const visible = [];
  for (const result of results) {
    if (visible.length === limit) break;
    visible.push(...visibleResults(ctx, [result], "wiki", requestNow, originGate));
  }
  return visible;
}

/**
 * Orders wiki entries for a query: the entry of that name, then entries with
 * all asked words in their name, then the rest, each by similarity.
 */
async function rankEntries(db, results, query, vector, logger) {
  if (results.length < 2) return results;
  const asked = wordsOf(query);
  const ids = results.map(({ entry }) => sqlString(entry.id, { escapeBackslashes: false })).join(", ");
  let found = [];
  try {
    found = await readTimed(db, withTrueDistances(db.table.vectorSearch(vector), results.length)
      .where(`id IN (${ids})`).select(["id", "_distance"]).limit(results.length).toArray(), "wiki.rank");
  } catch (error) {
    // The words already found these entries; only their order by similarity is missing.
    await waitForTimeoutSettlement(error);
    safeDebug(logger, "wiki ranking failed", describeError(error));
  }
  const distances = new Map(found.map(row => [row.id, row._distance]));
  const tier = ({ entry }) => isNamed(entry, query) ? 0 : hasWords(wikiTerm(entry), asked) ? 1 : 2;
  return results
    .map(result => ({ result, tier: tier(result), distance: distances.get(result.entry.id) ?? Infinity }))
    .sort((a, b) => a.tier - b.tier || (a.distance === b.distance ? 0 : a.distance - b.distance))
    .map(({ result }) => result);
}

/** Whether the query is the term of an entry, or its whole text. */
function isNamed(entry, query) {
  const wanted = foldText(query);
  return foldText(wikiTerm(entry)) === wanted || foldText(entry.text) === wanted;
}

const hasWords = (text, words) => {
  const present = new Set(wordsOf(text));
  return words.length > 0 && words.every(word => present.has(word));
};

/** One full row, or null when the id is missing or ambiguous. */
async function readWikiCard(db, safeId, logger) {
  let failure = null;
  try {
    const card = await db.getById(safeId);
    if (card) return card;
  } catch (error) {
    failure = error;
    await waitForTimeoutSettlement(error);
    safeDebug(logger, "wiki getById failed", error);
  }
  if (typeof db.table?.query === "function") {
    try {
      const rows = await readTimed(db, db.table.query().where(`id = "${safeId}"`).limit(2).toArray(), "wiki.delete.fallback");
      return rows.length === 1 ? rows[0] : null;
    } catch (error) {
      failure = error;
      await waitForTimeoutSettlement(error);
      safeDebug(logger, "wiki ID fallback failed", error);
    }
  }
  if (failure) throw failure;
  return null;
}

/**
 * Vector-searches a LanceDB table for live rows of one memory kind.
 * @param {object} table LanceDB table.
 * @param {Float32Array|number[]} vector Query vector.
 * @param {"wiki"|"memory"} kind Required memory kind.
 * @param {number} limit Maximum result count.
 * @param {number} minScore Minimum normalized score.
 * @param {number} requestNow Immutable request timestamp.
 * @param {object|null|undefined} logger Safe diagnostic logger.
 * @param {object} ctx Canonical ACL request context.
 * @param {object|null} [originGate] Origin gate of the command (createCommandOriginGate).
 * @returns {Promise<Array<{entry: object, score: number}>>}
 */
async function searchByKind(table, vector, kind, limit, minScore, requestNow, logger, ctx, originGate) {
  const whereClause = liveKindClause(kind, requestNow, ctx);
  const candidateLimit = limit * SEARCH_CANDIDATE_MULTIPLIER;

  try {
    const builder = withTrueDistances(table.vectorSearch(vector), candidateLimit);
    if (typeof builder.where === "function") {
      const rows = await builder.where(whereClause).limit(candidateLimit).toArray();
      if (Array.isArray(rows)) {
        const candidates = rows
          .map((row) => ({ entry: row, score: distanceToScore(row._distance) }))
          .filter((result) => result.score >= minScore && isActiveKindRow(result.entry, kind, requestNow));
        return visibleResults(ctx, candidates, kind, requestNow, originGate).slice(0, limit);
      }
    }
  } catch (error) {
    safeDebug(logger, "wiki search failed", "filtered vector search unavailable");
  }

  try {
    const rows = await withTrueDistances(table.vectorSearch(vector), candidateLimit).limit(candidateLimit).toArray();
    const candidates = rows
      .map((row) => ({ entry: row, score: distanceToScore(row._distance) }))
      .filter((result) => result.score >= minScore && isActiveKindRow(result.entry, kind, requestNow));
    return visibleResults(ctx, candidates, kind, requestNow, originGate).slice(0, limit);
  } catch (error) {
    // Both searches failed: that is no answer to what the store holds.
    safeDebug(logger, "wiki search failed", "fallback vector search unavailable");
    throw error;
  }
}

/**
 * Parses and validates the complete Wiki command grammar without data access.
 * @param {unknown} rawArgs Optional PluginCommandContext arguments.
 * @returns {{ready: boolean, args: string, action?: string, subCmd?: string, rest?: string, term?: string, bodyText?: string, fullText?: string, destructive?: boolean, responseKey?: string, responseVars?: object}}
 */
export function parseWikiCommandInput(rawArgs) {
  const validation = validateCommandArgs(rawArgs);
  if (!validation.ok) {
    return {
      ready: false,
      args: "",
      responseKey: "wiki.input_too_long",
      responseVars: validation.tooLong,
    };
  }

  const args = (validation.value ?? "").trim();
  if (!args) {
    return { ready: false, args, responseKey: "wiki.usage", responseVars: {} };
  }

  const tokens = args.split(/\s+/);
  const subCmd = tokens[0]?.toLowerCase();
  const rest = args.slice(tokens[0].length).trim();
  if (subCmd === "add") {
    const colonIdx = rest.indexOf(":");
    const term = colonIdx >= 0 ? rest.slice(0, colonIdx).trim() : "";
    const bodyText = colonIdx >= 0 ? rest.slice(colonIdx + 1).trim() : "";
    if (colonIdx < 1 || !term || !bodyText) {
      return { ready: false, args, responseKey: "wiki.add_usage", responseVars: {} };
    }
    return {
      ready: true,
      action: "add",
      subCmd,
      args,
      rest,
      term,
      bodyText,
      fullText: `${term}: ${bodyText}`,
      destructive: true,
    };
  }

  if (DELETE_COMMANDS.has(subCmd)) {
    if (!rest) {
      return { ready: false, args, responseKey: "wiki.usage", responseVars: {} };
    }
    if (rest.startsWith("id:") && !validatedUuid(rest.slice(3).trim())) {
      return {
        ready: false,
        args,
        responseKey: "wiki.delete_not_found",
        responseVars: {},
      };
    }
    return {
      ready: true,
      action: "delete",
      subCmd,
      args,
      rest,
      destructive: true,
    };
  }

  return {
    ready: true,
    action: "search",
    subCmd,
    args,
    rest: args,
    destructive: false,
  };
}

async function embedQuery(embeddings, text, agentId) {
  const context = { agentId };
  if (typeof embeddings?.embedQuery === "function") {
    return embeddings.embedQuery(text, context);
  }
  return embeddings.embed(text, context);
}

/**
 * Builds an LLM-synthesized answer, with visible excerpts as fallback.
 */
async function synthesizeAnswer(results, query, { lang, tone, callLlm, llmCfg, logger, sayMore = false }) {
  const memoryLines = results
    .slice(0, 6)
    .map((result, index) => {
      const entry = result.entry || result;
      return `[${index + 1}] ${sliceUtf16Safe(entry.text || entry.summary, 0, 400)}`;
    })
    .join("\n\n");

  if (llmCfg && callLlm) {
    try {
      const prompt =
        lang === "de"
          ? `Du bist ein Wissens-Assistent. Der Nutzer fragt: "${query}"\n\nHier sind relevante gespeicherte Erinnerungen (intern, nicht extern verifiziert):\n\n${memoryLines}\n\nFasse zusammen, was bekannt ist. Kennzeichne Unsicherheit. Maximal 3–4 Sätze.`
          : `You are a knowledge assistant. The user asks: "${query}"\n\nHere are relevant stored memories (internal, not externally verified):\n\n${memoryLines}\n\nSummarize what is known. Flag uncertainty. Maximum 3–4 sentences.`;
      const raw = await callLlm(
        [{ role: "user", content: prompt }],
        { ...llmCfg, maxTokens: 600 },
      );
      if (raw) {
        return raw.replace(/^```(?:\w+)?\s*/m, "").replace(/\s*```\s*$/m, "").trim();
      }
    } catch (error) {
      safeDebug(logger, "wiki synthesis failed", error);
    }
  }

  const lines = results
    .slice(0, 3)
    .map((result) => {
      const entry = result.entry || result;
      // The summary of a wiki entry is only its term.
      const text = entry.memoryKind === "wiki" ? entry.text || entry.summary : entry.summary || entry.text;
      return `• ${inlineText(text, 200)}`;
    });
  if (sayMore && results.length > lines.length) lines.push("", t("wiki.more_entries", { lang, tone }));
  return lines.join("\n");
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

/**
 * Authorizes a Wiki request against its resolved immutable memory context.
 * @param {object} memoryCtx Canonical memory request context.
 * @param {object} cfg Plugin configuration.
 * @param {object} options Authorization and localization options.
 * @returns {{text: string}|null} A localized denial or null.
 */
export function checkWikiAuth(
  memoryCtx,
  cfg,
  {
    destructive = false,
    chatKind = memoryCtx.chatKind,
    localeCtx = null,
  } = {},
) {
  const auth = isAuthorized(memoryCtx, cfg, { destructive, chatKind });
  if (!auth.authorized) {
    const { lang, tone } = resolveLocaleFromCtx(localeCtx);
    return { text: t("wiki.unauthorized", { lang, tone }) };
  }
  return null;
}

// ─── Search ───────────────────────────────────────────────────────────────────

async function wikiSearch(
  query,
  {
    db,
    embeddings,
    callLlm,
    llmCfg,
    lang,
    tone,
    ctx,
    requestNow,
    logger,
    originGate,
  },
) {
  let vector;
  try {
    vector = await embedQuery(embeddings, query, ctx.agentId);
  } catch (error) {
    return wikiFailure("wiki.search_error", error, { lang, tone, logger });
  }

  const shown = inlineText(query);
  const answering = { lang, tone, callLlm, llmCfg, logger };
  const entries = await readUncheckedWikiEntries(db, requestNow, ctx);
  const asked = wordsOf(query);
  const closestVisible = async (results, limit) =>
    firstVisible(ctx, await rankEntries(db, results, query, vector, logger), requestNow, limit, originGate);
  const matching = await closestVisible(entries.filter(({ entry }) => isNamed(entry, query)
    || hasWords(`${String(entry.summary ?? "").replace(WIKI_SUMMARY_PREFIX, "")} ${entry.text ?? ""}`, asked)), 8);
  if (matching.length > 0) {
    const answer = await synthesizeAnswer(matching, query, { ...answering, sayMore: true });
    return withWithheld(originGate, t("wiki.result_wiki", { lang, tone, vars: { query: shown, answer } }), { lang, tone, found: true });
  }

  // Some wiki entry is always the nearest one. Rank it against the memories
  // instead of letting it hide them; both scores come from the same vector.
  // Entries whose term is part of the question come first.
  const mentioned = await closestVisible(entries.filter(({ entry }) => hasWords(query, wordsOf(wikiTerm(entry)))), 4);
  const mentionedIds = new Set(mentioned.map(({ entry }) => entry.id));
  const similar = [
    ...await searchByKind(db.table, vector, "wiki", 8, 0.2, requestNow, logger, ctx, originGate),
    ...await searchByKind(db.table, vector, "memory", 8, 0.2, requestNow, logger, ctx, originGate),
  ].filter(({ entry }) => !mentionedIds.has(entry.id)).sort((a, b) => b.score - a.score);
  const closest = [...mentioned, ...similar].slice(0, 8);
  if (closest.length > 0) {
    const answer = await synthesizeAnswer(closest, query, answering);
    return withWithheld(originGate, t("wiki.result_fallback", { lang, tone, vars: { query: shown, answer } }), { lang, tone, found: true });
  }

  return withWithheld(originGate, t("wiki.not_found", { lang, tone, vars: { query: shown } }), { lang, tone, found: false });
}

// ─── Add ──────────────────────────────────────────────────────────────────────

async function wikiAdd(
  parsed,
  {
    db,
    embeddings,
    ctx,
    lang,
    tone,
    requestNow,
    logger,
    mergePolicy,
    originGate,
  },
) {
  const { fullText, term } = parsed;
  let vector;
  try {
    vector = await embeddings.embed(fullText, { agentId: ctx.agentId });
  } catch (error) {
    return wikiFailure("wiki.search_error", error, { lang, tone, logger });
  }

  const entry = applyDynamicsDefaults({
    id: randomUUID(),
    text: fullText,
    summary: `${WIKI_SUMMARY_PREFIX}${term}`,
    origin: "note",
    vector,
    importance: 0.9,
    category: "knowledge",
    memoryKind: "wiki",
    createdAt: requestNow,
    mergedFrom: "[]",
    expiresAt: 0,
    agentId: ctx.agentId,
    storedBy: ctx.agentId,
    sourceTurnId: "",
    sourceMessageRole: "",
    sourceTimestamp: requestNow,
    sourceUrl: "",
    evidenceQuote: "",
    scope: "workspace",
    workspaceId: ctx.workspaceIdentity,
    workspaceKey: ctx.workspaceIdentity,
    ownerUserId: "",
    emotionalValence: "neutral",
    emotionalIntensity: 0,
    emotionalDominant: "neutral",
    moodContextAtCapture: "",
    emotionStatus: "final",
  }, requestNow, {});

  try {
    // Only an entry which can stand in for this one may reject the request.
    const target = { ...entry, workspaceIdentity: ctx.workspaceIdentity };
    const replaces = row => mergePolicy === "semantic" || (isSameText(row.text, fullText)
      && sameStoreBinding(row, target, ctx.workspaceAliases) && sameEvidence(row, target));
    const eligible = hit => visibleResults(ctx, [hit], "wiki", requestNow).length > 0 && replaces(hit.entry || hit);
    const existing = await db.findSimilar(vector, fullText, 0.92, eligible);
    const visibleDuplicates = existing.filter(eligible);
    if (visibleDuplicates.length > 0) {
      const duplicate = visibleDuplicates[0].entry || visibleDuplicates[0];
      if (originGate && !originGate.admits(gateEntry(duplicate))) return { text: t("wiki.duplicate_withheld", { lang, tone }) };
      const preview = duplicate.summary || duplicate.text;
      return {
        text: t("wiki.duplicate", {
          lang,
          tone,
          vars: { existing: inlineText(preview, 100) },
        }),
      };
    }
  } catch (error) {
    await waitForTimeoutSettlement(error);
    safeDebug(logger, "wiki duplicate search failed", error);
  }

  await db.store(entry);
  return { text: t("wiki.added", { lang, tone, vars: { term: inlineText(term) } }) };
}

// ─── Delete ───────────────────────────────────────────────────────────────────

function genericDeleteNotFound(lang, tone) {
  return { text: t("wiki.delete_not_found", { lang, tone }) };
}

function validatedUuid(value) {
  try {
    return safeUuid(value);
  } catch {
    return null;
  }
}

async function deleteWikiCard(
  card,
  {
    db,
    agentId,
    lang,
    tone,
    archiveDir,
    workspaceDir,
    via, audit,
    logger = null,
  },
) {
  const safeId = validatedUuid(card?.id);
  if (!safeId) return genericDeleteNotFound(lang, tone);
  if (!workspaceDir) {
    return { text: t("wiki.audit_unavailable", { lang, tone }) };
  }

  let archivePath;
  try {
    archivePath = archiveCard(card, agentId, archiveDir);
  } catch (error) {
    return wikiFailure("wiki.archive_failed", error, { lang, tone, logger });
  }

  // Keeps the entry deleted after a store restore, blocks nothing else.
  const noteRemoval = (restored) => {
    if (db.registryRoot) recordRemoval(db.registryRoot, agentId, { memoryId: safeId, source: "wiki.delete", restored });
  };
  try {
    noteRemoval(false);
    if (typeof db.delete === "function") {
      try {
        await db.delete(safeId);
      } catch (error) {
        if (!(error instanceof TimeoutError) || !error.settlement || typeof error.settlement.then !== "function") {
          throw error;
        }
        if (!error.label?.startsWith("MemoryDB.delete:")) {
          await error.settlement.catch((settleErr) => {
            safeDebug(logger, "wiki.delete.pre-write-timeout-settlement", settleErr);
          });
          throw error;
        }
        // Keep the DB pool lease held until the native delete finishes, then
        // let audit.finish() record the committed deletion below.
        await error.settlement;
      }
    } else {
      const key = typeof db.writeKey === "function" ? db.writeKey(safeId) : safeId;
      await withMemoryWriteLock([key], async () => {
        if (typeof db._assertWritable === "function") db._assertWritable("delete");
        const where = `id = "${safeId}"`;
        if (typeof db.table?.query === "function") {
          const rows = await db.table.query().where(where).limit(2).toArray();
          if (rows.length > 1) throw new Error("Missing or ambiguous deletion target");
        }
        const deleted = await db.table.delete(where);
        if (deleted?.rowsDeleted !== undefined && Number(deleted.rowsDeleted) !== 1) {
          throw new Error("Unexpected memory deletion count");
        }
      });
    }
  } catch (error) {
    // An overlapping delete may already have removed the row. Only a row that is
    // still there makes the note wrong; without it a restore brings the entry back.
    const present = await wikiRowPresent(db, safeId, logger);
    if (present === null) return { ...wikiDeleteUnclear(lang), archivePath };
    if (present) {
      try {
        noteRemoval(true);
      } catch (noteError) {
        safeDebug(logger, "wiki.delete.removal-note", noteError);
      }
      return { ...wikiFailure("wiki.archive_failed", error, { lang, tone, logger }), archivePath };
    }
    safeDebug(logger, "wiki.delete.already-gone", error);
  }

  if (!audit.finish({ event: "memory.deleted", memoryId: safeId, via, archivePath })) {
    return wikiAuditFailure(lang);
  }
  return { text: t("wiki.deleted", { lang, tone, vars: { title: inlineText(wikiTerm(card), 80) } }) };
}

/** Whether the row still exists: true, false, or null when the store cannot tell. */
async function wikiRowPresent(db, safeId, logger) {
  try {
    const query = db.table.query().where(`id = "${safeId}"`).limit(1).toArray();
    const rows = typeof db._read === "function"
      ? await db._read(query, "wiki.delete.verify")
      : await withTimeout(query, 30_000, "wiki.delete.verify");
    return rows.length > 0;
  } catch (error) {
    await waitForTimeoutSettlement(error);
    safeDebug(logger, "wiki.delete.verify", error);
    return null;
  }
}

function wikiDeleteUnclear(lang) {
  return { ok: false, text: lang === "de"
    ? "Unklar, ob der Wiki-Eintrag gelöscht wurde. Denselben Befehl erneut aufrufen."
    : "It is unclear whether the wiki entry was deleted. Retry the same command." };
}

function wikiAuditFailure(lang) {
  return { ok: false, committed: true, text: lang === "de"
    ? "Wiki-Eintrag gelöscht. Protokoll fehlt. Denselben Befehl erneut aufrufen."
    : "Wiki deletion committed. Audit missing. Retry the same command." };
}

async function wikiDelete(
  rawArgs,
  {
    db,
    embeddings,
    ctx,
    lang,
    tone,
    archiveDir,
    workspaceDir,
    requestNow,
    logger,
    originGate,
  },
) {
  const notFound = () => withWithheld(originGate, genericDeleteNotFound(lang, tone).text, { lang, tone, found: false });
  const audit = mutationAudit(archiveDir || resolveDefaultArchiveDir(), workspaceDir, ctx, "wiki.delete", rawArgs);
  const retry = workspaceDir && audit.resume();
  if (retry) return retry.ok
    ? { text: t("wiki.deleted", { lang, tone, vars: { title: inlineText(rawArgs.replace(/^id:\s*/, ""), 80) } }) }
    : wikiAuditFailure(lang);
  if (rawArgs.startsWith("id:")) {
    const safeId = validatedUuid(rawArgs.slice(3).trim());
    if (!safeId) return genericDeleteNotFound(lang, tone);

    let card;
    try {
      card = await readWikiCard(db, safeId, logger);
    } catch (error) {
      return wikiFailure("wiki.search_error", error, { lang, tone, logger });
    }
    if (!card) return genericDeleteNotFound(lang, tone);

    const visibleWiki = visibleResults(ctx, [{ entry: card }], "wiki", requestNow, originGate);
    if (visibleWiki.length === 0) {
      const visibleMemory = visibleResults(ctx, [{ entry: card }], "memory", requestNow);
      if (visibleMemory.length > 0) {
        return { text: t("wiki.delete_not_wiki", { lang, tone, vars: { query: safeId } }) };
      }
      return notFound();
    }

    return deleteWikiCard(visibleWiki[0].entry, {
      db,
      agentId: ctx.agentId,
      lang,
      tone,
      archiveDir,
      workspaceDir,
      via: "id", audit,
      logger,
    });
  }

  const query = rawArgs.trim();
  if (!query) return { text: t("wiki.usage", { lang, tone }) };

  // Only the term deletes without a second look. The nearest entry is no
  // evidence that it was meant, not even when it is the only one.
  const named = firstVisible(ctx, (await readUncheckedWikiEntries(db, requestNow, ctx))
    .filter(({ entry }) => isNamed(entry, query)), requestNow, MAX_DELETE_CHOICES, originGate);
  if (named.length === 1) {
    const card = await readWikiCard(db, safeUuid(named[0].entry.id), logger);
    if (visibleResults(ctx, [{ entry: card }], "wiki", requestNow, originGate).length === 0) return genericDeleteNotFound(lang, tone);
    return deleteWikiCard(card, {
      db,
      agentId: ctx.agentId,
      lang,
      tone,
      archiveDir,
      workspaceDir,
      via: "query", audit,
      logger,
    });
  }

  let results = named;
  if (results.length === 0) {
    let vector;
    try {
      vector = await embedQuery(embeddings, query, ctx.agentId);
    } catch (error) {
      return wikiFailure("wiki.search_error", error, { lang, tone, logger });
    }
    results = await searchByKind(db.table, vector, "wiki", 5, 0.25, requestNow, logger, ctx, originGate);
  }
  if (results.length === 0) return notFound();

  const list = results
    .map(({ entry }, index) => `[${index + 1}] id:${entry.id}\n    ${inlineText(entry.text || entry.summary, 80)}`)
    .join("\n");
  return withWithheld(originGate, t(named.length ? "wiki.delete_ambiguous" : "wiki.delete_similar", { lang, tone, vars: { query: inlineText(query), list } }), { lang, tone, found: true });
}

// ─── Main dispatcher ──────────────────────────────────────────────────────────

async function withDbLease(pool, agentId, fn) {
  if (typeof pool?.withDb === "function") return pool.withDb(agentId, fn);
  return fn(pool.getDb(agentId));
}

function canonicalAuditWorkspace(ctx, suppliedWorkspaceDir) {
  const workspaceDir = suppliedWorkspaceDir === undefined
    ? ctx?.workspaceDir
    : suppliedWorkspaceDir;
  if (
    typeof workspaceDir !== "string"
    || !workspaceDir
    || workspaceDir !== ctx?.workspaceDir
  ) {
    return "";
  }
  try {
    const auditDir = join(workspaceDir, ".adaptive-learning");
    resolveInside(workspaceDir, ".adaptive-learning");
    resolveInside(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
    if (!isWritableDirectory(workspaceDir)) return "";
    if (!isAbsentOrWritableDirectory(auditDir)) return "";
    if (!isAbsentOrWritableRegularFile(join(auditDir, "destructive-ops.jsonl"))) return "";
    return workspaceDir;
  } catch {
    return "";
  }
}

function isWritableDirectory(path) {
  const stat = statSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o222) === 0) return false;
  accessSync(path, fsConstants.W_OK | fsConstants.X_OK);
  return true;
}

function isAbsentOrWritableDirectory(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o222) === 0) return false;
    accessSync(path, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

function isAbsentOrWritableRegularFile(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o222) === 0) return false;
    accessSync(path, fsConstants.W_OK);
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

/**
 * Runs the Wiki command using a canonical request context supplied by the caller.
 * @param {object} commandCtx OpenClaw command context.
 * @param {object} deps Wiki command dependencies.
 * @returns {Promise<{text: string}>} Rendered command response.
 */
export async function runWikiCommand(
  commandCtx,
  {
    pool,
    embeddings,
    reranker,
    callLlm,
    cfg,
    api,
    llmCfg,
    archiveDir,
    ctx: suppliedCtx,
    memoryCtx: legacyCtx,
    now: suppliedNow,
    workspaceDir: suppliedWorkspaceDir,
    workspaceAliases,
    originGate = null,
  },
) {
  const parsed = parseWikiCommandInput(commandCtx?.args);
  const { lang, tone } = resolveLocaleFromCtx(commandCtx);
  if (!parsed.ready) {
    return {
      text: t(parsed.responseKey, {
        lang,
        tone,
        vars: parsed.responseVars,
      }),
    };
  }

  const memoryCtx = suppliedCtx
    || legacyCtx
    || resolveMemoryRequestContext(commandCtx, { workspaceAliases });
  const denied = checkWikiAuth(memoryCtx, cfg, {
    destructive: parsed.destructive,
    chatKind: memoryCtx.chatKind,
    localeCtx: commandCtx,
  });
  if (denied) return denied;

  const requestNow = typeof suppliedNow === "number" && Number.isFinite(suppliedNow)
    ? suppliedNow
    : Date.now();
  const logger = api?.logger;

  if (parsed.action === "add") {
    if (!memoryCtx.workspaceIdentity) {
      return {
        text: t("wiki.no_workspace", { lang, tone }),
      };
    }
    try {
      return await withDbLease(pool, memoryCtx.agentId, async (db) => {
        await db.init();
        return wikiAdd(parsed, {
          db,
          embeddings,
          ctx: memoryCtx,
          lang,
          tone,
          requestNow,
          logger,
          mergePolicy: resolveMergePolicy(cfg?.merging),
          originGate,
        });
      });
    } catch (error) {
      return wikiFailure("wiki.search_error", error, { lang, tone, logger });
    }
  }

  if (parsed.action === "delete") {
    const workspaceDir = canonicalAuditWorkspace(memoryCtx, suppliedWorkspaceDir);
    try {
      return await withDbLease(pool, memoryCtx.agentId, async (db) => {
        await db.init();
        return wikiDelete(parsed.rest, {
          db,
          embeddings,
          ctx: memoryCtx,
          lang,
          tone,
          archiveDir,
          workspaceDir,
          requestNow,
          logger,
          originGate,
        });
      });
    } catch (error) {
      return wikiFailure("wiki.search_error", error, { lang, tone, logger });
    }
  }

  try {
    return await withDbLease(pool, memoryCtx.agentId, async (db) => {
      await db.init();
      return wikiSearch(parsed.args, {
        db,
        embeddings,
        reranker,
        callLlm,
        llmCfg,
        lang,
        tone,
        logger,
        ctx: memoryCtx,
        requestNow,
        originGate,
      });
    });
  } catch (error) {
    return wikiFailure("wiki.search_error", error, { lang, tone, logger });
  }
}
