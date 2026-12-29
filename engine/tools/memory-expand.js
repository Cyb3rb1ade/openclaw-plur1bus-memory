import { sessionChatRoute } from "../../lib/chat-route.js";
import { checkAccess } from "../../lib/acl-middleware.js";
import { GROUP_SPEAKER_FIELDS, groupSpeakerBody } from "../../lib/group-speaker-context.js";
import { validateInput } from "../../lib/input-limits.js";
import { planChunks } from "../../lib/memory-chunking.js";
import { keepNewestRow, ROW_VERSION_FIELDS, rowVersionDifference } from "../../lib/memory-columns.js";
import { applyContextWeighting, chatContextFromSessionKey, originRelation } from "../../lib/recall-context.js";
import { chunkGroupKey, isRecallEntryLive, isSameMessage, projectRecallEntry, rowsOfOtherMessages, uniqueCoveringWhole } from "../../lib/recall-pipeline.js";
import { sameCaptureTurn, sameMessageBoundary } from "../../lib/recall-turn-merge.js";
import { normalizeMemorySessionKey } from "../../lib/query-echo.js";
import { safeDebug } from "../../lib/safe-logging.js";
import { safeTimestamp, safeUuid, selectSafeUuids, sqlString } from "../../lib/sql-safety.js";
import { applyAuthoritativeSupersession } from "../../lib/supersession-recall.js";
import { chatPredicate } from "../../lib/supersession-scan.js";
import { withAccessReadDbs } from "../../lib/shared-memory.js";
import { hasDisjointValidityWindows } from "../../lib/valid-time.js";
import { normalizeBoundedRecallInteger } from "../recall/namespace-recall.js";
import { formatToolMemoryBody, formatToolMemoryHeader, toolQuoteOwners } from "./memory-tool-output.js";

const MODES = ["full", "neighbors"];
const MAX_OUTPUT_CHARS = 12_000;
const MAX_TURN_ROWS = 100;
const MAX_NEIGHBOR_ROWS = 100;
const MAX_RELATED_MS = 2000;
const DAY_MS = 86_400_000;
const OUTPUT_TRUNCATED = "[output truncated]";
const REPLACEMENT_RESERVE = 80;
const NOT_FOUND = "No relevant memories found.";
const COMPLETE = "[memory_expand] Complete. No more text for this record.";
const CHAT_ROLES = new Set(["user", "assistant"]);
const RELATED_COLUMNS = [
  "id", "text", "scope", "storedBy", "agentId", "workspaceId", "workspaceKey", "ownerUserId",
  "status", "expiresAt", "epistemicStatus", "memoryClass", "memoryKind", "validFrom", "validUntil",
  "origin", "category", "sessionKey", "sourceTurnId", "sourceMessageRole", "chunkGroupId",
  "sensitivity", "sensitivitySource", "embeddingTextMode", "sourceMessageId", "sourceAgentId", "sourceMemoryId",
  "shareIdempotencyKey", "shareProvenance", "versionNumber", "previousVersion", "supersededBy", "updateSource",
  "updateEvidence", "importanceStatus", "mergedFrom", "addressedToAgent", ...ROW_VERSION_FIELDS, ...GROUP_SPEAKER_FIELDS,
];

const textResult = text => ({ content: [{ type: "text", text }] });
const sessionOf = entry => normalizeMemorySessionKey(entry.sessionKey).toLowerCase();
const timeOf = entry => Number.isSafeInteger(entry.createdAt) && entry.createdAt > 0 && entry.createdAt <= 1e15 ? entry.createdAt : 0;
const compare = (a, b) => timeOf(a) - timeOf(b) || a.id.localeCompare(b.id);

function sameRoom(a, b) {
  const left = sessionOf(a);
  const right = sessionOf(b);
  const { suffix } = sessionChatRoute(left);
  const threadA = a.threadId || "";
  const threadB = b.threadId || "";
  return Boolean(right) && left.split(":", 2).join(":") === right.split(":", 2).join(":")
    && chatContextFromSessionKey(left).chatKey === chatContextFromSessionKey(right).chatKey
    && suffix === sessionChatRoute(right).suffix
    && (threadA === threadB || Boolean(suffix && (!threadA || !threadB)));
}

function readRelated(table, columns, predicate) {
  const active = columns.has("status") ? " AND (status IS NULL OR status = 'active')" : "";
  return table.query().where(`(${predicate})${active}`).select(RELATED_COLUMNS.filter(name => columns.has(name))).withRowId();
}

function relatedTimeoutMs(deadline) {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new DOMException("Related memory lookup timed out", "TimeoutError");
  return remaining;
}

async function expandTurn(anchor, table, columns, projectAllowed, deadline) {
  const turn = anchor.sourceTurnId;
  const group = chunkGroupKey(anchor);
  const messageId = anchor.sourceMessageId;
  const predicates = [];
  if (messageId) {
    if (columns.has("sourceMessageId")) predicates.push(`sourceMessageId = ${sqlString(messageId)}`);
  } else {
    if (turn && columns.has("sourceTurnId")) predicates.push(`sourceTurnId = ${sqlString(turn)}`);
    if (group && columns.has("chunkGroupId")) predicates.push(`chunkGroupId = ${sqlString(group)}`);
  }
  if (!predicates.length) return { entries: [anchor], focus: anchor };
  const session = sessionOf(anchor);
  const sessionFilter = columns.has("sessionKey")
    ? ` AND coalesce(lower(trim(sessionKey)), '') = ${sqlString(session)}` : "";
  const related = new Map([[anchor.id, anchor]]);
  let clipped = false;
  const query = readRelated(table, columns, `(${predicates.join(" OR ")})${sessionFilter}`);
  for await (const batch of query.execute({ timeoutMs: relatedTimeoutMs(deadline) })) {
    for (const raw of batch) {
      relatedTimeoutMs(deadline);
      const entry = projectAllowed(raw);
      if (!entry || sessionOf(entry) !== session || entry.storedBy !== anchor.storedBy || entry.agentId !== anchor.agentId) continue;
      if (messageId) {
        if (!sameMessageBoundary(anchor, entry)) continue;
      } else {
        if (entry.sourceMessageId || entry.invalidSourceMessageId) continue;
        if (!(turn && entry.sourceTurnId === turn) && !(group && chunkGroupKey(entry) === group)) continue;
        // A legacy turn can also contain the response. It is displayed as a separate row.
        if (!sameMessageBoundary({ ...anchor, sourceMessageRole: entry.sourceMessageRole }, entry)) continue;
      }
      // The anchor is already the version to show; only its place in the table is new.
      if (entry.id !== anchor.id) keepNewestRow(related, entry, () => true);
      else if (!rowVersionDifference(entry, anchor)) anchor.rowOrder = entry.rowOrder;
      if (related.size > MAX_TURN_ROWS) { clipped = true; break; }
    }
    if (clipped) break;
  }
  const inOrder = [...related.values()].sort((a, b) => timeOf(a) - timeOf(b)
    || (a.rowOrder < b.rowOrder ? -1 : a.rowOrder > b.rowOrder ? 1 : compare(a, b)));
  const wholes = inOrder.filter(entry => !chunkGroupKey(entry));
  const matches = new Map();
  // A truncated enumeration cannot prove that the covering whole is unique.
  if (!clipped) {
    for (const entry of inOrder) {
      if (chunkGroupKey(entry)) matches.set(entry.id, uniqueCoveringWhole(entry, wholes));
    }
  }
  if (!messageId && !group && ![...matches.values()].some(whole => whole?.id === anchor.id)) return { entries: [anchor], focus: anchor };
  const focus = matches.get(anchor.id) ?? anchor;
  // An ID can survive edits. A unique covering text is citable without a turn, while siblings need a shared capture.
  if (messageId && !turn) return { entries: [focus], focus, clipped };
  const entries = [];
  for (const entry of inOrder) {
    if (messageId && entry.id !== focus.id && !sameCaptureTurn(anchor, entry)) continue;
    if (matches.get(entry.id)) continue;
    if (entry.id !== focus.id && entry.text === focus.text && entry.sourceMessageRole === focus.sourceMessageRole
      && chunkGroupKey(entry) === chunkGroupKey(focus) && !hasDisjointValidityWindows(entry, focus)) continue;
    if (entries.some(kept => kept.text === entry.text && kept.sourceMessageRole === entry.sourceMessageRole
      && chunkGroupKey(kept) === chunkGroupKey(entry) && !hasDisjointValidityWindows(kept, entry))) continue;
    entries.push(entry);
  }
  return { entries, focus, clipped };
}

/** Nearest messages on each side, one row each (see rowsOfOtherMessages). */
function nearestMessages(rows, anchor, limit) {
  const shown = rowsOfOtherMessages(rows, anchor).sort(compare);
  const before = shown.filter(row => compare(row, anchor) < 0).slice(-limit);
  const after = shown.filter(row => compare(row, anchor) > 0).slice(0, limit);
  return { before, after };
}

async function expandNeighbors(anchor, limit, table, columns, projectAllowed, deadline, logger) {
  const session = sessionOf(anchor);
  if (!session) return { entries: [anchor], focus: anchor, note: "This memory has no stored session key. Only the selected record is available." };
  if (!chatContextFromSessionKey(session).chatKey || !timeOf(anchor)
    || !["sessionKey", "createdAt", "sourceMessageRole"].every(column => columns.has(column))) {
    return { entries: [anchor], focus: anchor, note: "This memory has no usable chat or capture time for a neighbor lookup." };
  }
  const where = `${chatPredicate(session, sessionChatRoute(session).suffix)}
    AND sourceMessageRole IN ('user', 'assistant') AND id != ${sqlString(safeUuid(anchor.id))}`;
  function timeWindow(days) {
    const from = safeTimestamp(Math.max(1, timeOf(anchor) - days * DAY_MS));
    const to = safeTimestamp(Math.min(1e15, timeOf(anchor) + days * DAY_MS));
    return `createdAt BETWEEN ${from} AND ${to}`;
  }
  // Originals and parts are kept apart, so that many parts cannot displace the original.
  const kept = [[], [], [], []];
  const select = () => nearestMessages(kept.flat(), anchor, limit);
  async function scan(window) {
    const timeoutMs = relatedTimeoutMs(deadline);
    const query = readRelated(table, columns, `${where} AND ${window}`);
    // LanceDB's plain query is unordered. Keep only the nearest rows per side.
    for await (const batch of query.execute({ timeoutMs })) {
      for (const raw of batch) {
        relatedTimeoutMs(deadline);
        const entry = projectAllowed(raw);
        if (!entry || entry.id === anchor.id || !sameRoom(anchor, entry)
          || !CHAT_ROLES.has(entry.sourceMessageRole) || !timeOf(entry) || isSameMessage(anchor, entry)) continue;
        const earlier = compare(entry, anchor) < 0;
        const side = kept[(chunkGroupKey(entry) ? 2 : 0) + (earlier ? 0 : 1)];
        const twins = kept.find(rows => rows.some(row => row.id === entry.id));
        if (twins) {
          const at = twins.findIndex(row => row.id === entry.id);
          if (!(rowVersionDifference(entry, twins[at])?.order > 0)) continue;
          twins.splice(at, 1);
        }
        side.push(entry);
        side.sort(compare);
        if (side.length > MAX_NEIGHBOR_ROWS) side.splice(earlier ? 0 : -1, 1);
      }
    }
  }
  let note;
  try {
    const near = timeWindow(3);
    await scan(near);
    const { before, after } = select();
    if (before.length < limit || after.length < limit) await scan(`${timeWindow(30)} AND NOT (${near})`);
  } catch (error) {
    if (error?.name !== "TimeoutError" && performance.now() < deadline && !/timed?\s*out|timeout/i.test(error?.message ?? "")) throw error;
    safeDebug(logger, "memory-expand.neighbors-timeout", error);
    note = "Neighbor lookup timed out. Showing partial results.";
  }
  const { before, after } = select();
  return { entries: [...before, anchor, ...after], focus: anchor, note };
}

function canExpandTurn(anchor) {
  // Capture stamps the group on parts only. A whole row can have stored parts
  // if the same planner used by both capture modes can split its message body.
  return sameMessageBoundary(anchor, anchor) && Boolean(anchor.sourceMessageId || chunkGroupKey(anchor)
    || (anchor.sourceTurnId && planChunks(groupSpeakerBody(anchor)).parts.length >= 2));
}

function continuation(id, offset) {
  return `[memory_expand] More text is available. Call memory_expand with mode=full, id=${id}, offset=${offset}.`;
}

function fitBody(text, offset, limit, budget) {
  // Offsets address the original text in Unicode code points, before escaping.
  const chars = Array.from(text);
  const from = Math.min(offset, chars.length);
  const render = end => formatToolMemoryBody(chars.slice(from, end).join(""));
  let low = from;
  let high = Math.min(chars.length, from + limit);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (render(mid).length <= budget) low = mid;
    else high = mid - 1;
  }
  // A CRLF is one displayed line break. Keep both characters in the same page.
  if (low > from && chars[low - 1] === "\r" && chars[low] === "\n") low--;
  return { body: render(low), end: low, more: low < chars.length };
}

async function renderExpansion(selection, options) {
  const { entries, focus, note } = selection;
  const { offset, mode, cfg, formatKnownValidityLabel, source, pool, baseDbPath, memoryCtx, sessionKey, contextPolicy, logger } = options;
  const headerOpts = { owners: toolQuoteOwners(contextPolicy), formatValidity: formatKnownValidityLabel };
  const perRow = normalizeBoundedRecallInteger(cfg?.recall?.fullTextMaxChars, 2000, 400, 8000);
  const checkLinks = cfg?.recall?.supersession?.mode === "on" && !source.optional;
  const reserve = checkLinks ? REPLACEMENT_RESERVE : 0;
  const status = note ? `[memory_expand] ${note}` : "";
  let budget = MAX_OUTPUT_CHARS - (status ? status.length + 1 : 0) - OUTPUT_TRUNCATED.length - 1;
  const full = mode === "full";
  if (full) budget -= Math.max(COMPLETE.length, continuation(focus.id, Number.MAX_SAFE_INTEGER).length) + 1;
  const targetHeader = formatToolMemoryHeader(focus, { ...headerOpts, truncated: !full });
  const target = fitBody(focus.text, offset, full ? Infinity : perRow, budget - reserve - targetHeader.length - 1);
  budget -= targetHeader.length + target.body.length + reserve + 2;
  let clipped = selection.clipped;
  const isForeign = entry => contextPolicy && originRelation(entry, contextPolicy.request) !== "sameChat";
  let foreignLeft = (contextPolicy?.config.maxForeignPerBlock ?? Infinity) - Number(Boolean(isForeign(focus)));
  const shown = [];
  for (const entry of entries) {
    if (entry.id === focus.id) {
      shown.push({ entry, body: target.body, truncated: !full && target.more });
      continue;
    }
    if (full && target.more) { clipped = true; continue; }
    if (isForeign(entry) && foreignLeft <= 0) continue;
    const preview = fitBody(entry.text, 0, perRow, Infinity);
    const header = formatToolMemoryHeader(entry, { ...headerOpts, truncated: preview.more });
    const cost = header.length + preview.body.length + reserve + 2;
    if (cost > budget) { clipped = true; continue; }
    budget -= cost;
    if (isForeign(entry)) foreignLeft--;
    shown.push({ entry, body: preview.body, truncated: preview.more });
  }
  const marked = checkLinks ? await applyAuthoritativeSupersession(
    shown.map(line => ({ entry: line.entry, namespace: source.namespace })),
    { visibleOnly: true, rawConfig: cfg.recall.supersession, pool, baseDir: baseDbPath,
      agentId: memoryCtx.agentId, memoryCtx, sessionKey, contextPolicy, logger },
  ) : [];
  const visibleIds = new Set(shown.map(line => line.entry.id));
  const output = shown.map(({ entry, body, truncated }, i) => {
    const link = marked[i] && { row: marked[i], isVisible: id => visibleIds.has(id) };
    const header = formatToolMemoryHeader(entry, { ...headerOpts, truncated, link });
    return `${header}\n${body}`;
  });
  if (status) output.push(status);
  if (clipped) output.push(OUTPUT_TRUNCATED);
  if (full) output.push(target.more ? continuation(focus.id, target.end) : COMPLETE);
  return textResult(output.join("\n"));
}

/**
 * Build a request-bound, read-only tool for expanding a stored memory by UUID.
 * @param {object} ctx Engine tool dependencies.
 * @param {object} request Canonical memory context, session and recall policy factory.
 * @returns {object} Model-facing tool.
 */
export function createMemoryExpandTool(ctx, { memoryCtx, sessionKey, requestContextPolicy }) {
  const { pool, sharedMemoryPool, host } = ctx;
  const logger = host.logger;
  return {
    name: "memory_expand",
    label: "Expand Memory",
    description: "Read a stored memory by its record ID. Use full to show its text and follow any continuation with the indicated ID and offset. Use neighbors to see messages around it in the same chat and topic.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory record UUID from the memory block, memory_recall or memory_search." },
        mode: { type: "string", enum: MODES, description: "full (default), or neighbors in the same chat and topic." },
        limit: { type: "integer", minimum: 1, maximum: 5, description: "Neighbors per direction (default 2)." },
        offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Full mode only. Continue at this Unicode character offset in the supplied record ID. Use the ID and offset from the previous result." },
      },
      required: ["id"],
    },
    async execute(_toolCallId, params = {}) {
      const mode = params?.mode === undefined ? "full" : params.mode;
      const limit = params?.limit === undefined ? 2 : params.limit;
      const offset = params?.offset;
      const idInput = params?.id;
      if (typeof idInput !== "string" || !validateInput(idInput, { name: "id", maxLength: 36, required: true }).ok) {
        return textResult("Memory expand rejected: id must be a UUID.");
      }
      let id;
      try {
        id = safeUuid(idInput);
      } catch {
        return textResult("Memory expand rejected: id must be a UUID.");
      }
      if (typeof mode !== "string" || !validateInput(mode, { name: "mode", maxLength: 9, required: true }).ok || !MODES.includes(mode)) {
        return textResult("Memory expand rejected: mode must be full or neighbors.");
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > 5) {
        return textResult("Memory expand rejected: limit must be an integer from 1 to 5.");
      }
      if (offset !== undefined && (mode !== "full" || !Number.isSafeInteger(offset) || offset < 0)) {
        return textResult("Memory expand rejected: offset must be a non-negative integer and is available only in full mode.");
      }

      try {
        const policy = requestContextPolicy();
        const contextPolicy = policy ? { ...policy, enqueueClassification: null } : null;
        const now = Date.now();
        function projectAllowed(row) {
          if (!row || !selectSafeUuids([row.id]).length || !checkAccess(memoryCtx, row).allowed) return null;
          const entry = projectRecallEntry(row);
          if (typeof entry.text !== "string" || !entry.text.trim() || !isRecallEntryLive(entry, now)) return null;
          if (contextPolicy && applyContextWeighting([{ entry }], contextPolicy).results.length === 0) return null;
          return { ...entry, rowOrder: row._rowid };
        }

        return await withAccessReadDbs(pool, sharedMemoryPool, memoryCtx.agentId, { ...memoryCtx, logger }, async sources => {
          for (const source of sources) {
            let raw;
            try {
              if (await source.db.init() === false || !source.db.table) continue;
              raw = (await source.db.getByIds([id])).get(id);
            } catch (error) {
              safeDebug(logger, "memory-expand.lookup", error);
              continue;
            }
            const anchor = raw?.id === id ? projectAllowed(raw) : null;
            if (!anchor) continue;

            let selection = { entries: [anchor], focus: anchor };
            if (mode === "neighbors" || (offset === undefined && canExpandTurn(anchor))) {
              try {
                const deadline = performance.now() + MAX_RELATED_MS;
                const table = source.db.table;
                const columns = source.db.schemaFieldNames ?? new Set((await table.schema()).fields.map(field => field.name));
                selection = mode === "full"
                  ? await expandTurn(anchor, table, columns, projectAllowed, deadline)
                  : await expandNeighbors(anchor, limit, table, columns, projectAllowed, deadline, logger);
              } catch (error) {
                safeDebug(logger, "memory-expand.related", error);
                selection.note = "Related memory lookup unavailable. Only the selected record is shown.";
              }
            }
            return renderExpansion(selection, { ...ctx, source, memoryCtx, sessionKey, contextPolicy, mode, offset: offset ?? 0, logger });
          }
          return textResult(NOT_FOUND);
        }, { readOnly: true });
      } catch (error) {
        safeDebug(logger, "memory-expand", error);
        return textResult(NOT_FOUND);
      }
    },
  };
}
