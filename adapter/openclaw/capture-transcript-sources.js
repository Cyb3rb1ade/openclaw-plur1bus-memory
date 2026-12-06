import { createHash } from "node:crypto";
import { normalizeMemorySessionKey } from "../../lib/query-echo.js";
import { isSafeAgentId } from "../../lib/sql-safety.js";
import { sourceMessageIdForCapture } from "../../lib/source-message-id.js";
import { loadOpenClawPluginSdkRuntime } from "../../lib/setup/feature-cron-plugin-runtime.js";

// One active-branch page per admitted capture. Retain only revalidated cursors,
// native identifiers and message fingerprints. No message text survives the read.
const MAX_SESSIONS = 64;
const MAX_MESSAGES = 64;
const MAX_BYTES = 256 * 1024;
const MAX_CONTENT_CHARS = 64 * 1024;

function token(value) {
  return typeof value === "string" && value.length <= 512 && value.length > 0 && !/[^\p{L}\p{N}@._:+/-]/u.test(value) ? value : "";
}

function locator(message, entry = {}) {
  const meta = message.__openclaw;
  const runId = token(meta?.runId);
  const itemId = token(meta?.itemId);
  return {
    entryId: token(entry.entryId ?? meta?.id),
    idempotencyKey: token(entry.idempotencyKey ?? message.idempotencyKey ?? meta?.idempotencyKey),
    item: runId && itemId ? JSON.stringify([runId, itemId]) : "",
    runId,
  };
}

function contentDigest(content) {
  const blocks = typeof content === "string" ? [{type: "text", text: content}] : content;
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > 64) return "";
  const parts = [];
  let size = 0;
  for (const block of blocks) {
    const value = block?.type === "text" ? block.text : block?.type === "thinking" ? block.thinking : null;
    if (typeof value !== "string" || (size += value.length) > MAX_CONTENT_CHARS) return "";
    parts.push([block.type, value]);
  }
  return size ? createHash("sha256").update(JSON.stringify(parts)).digest("hex") : "";
}

function stamp(message) {
  return Number.isSafeInteger(message?.timestamp) && message.timestamp > 0 ? message.timestamp : 0;
}

function compare(message, loc, row, complete) {
  if (row.role !== message.role) return false;
  const time = stamp(message);
  if (time && row.time && time !== row.time) return false;
  if (loc.runId && row.runId && loc.runId !== row.runId) return false;
  let proven = false;
  for (const name of ["entryId", "idempotencyKey", "item"]) {
    if (!loc[name]) continue;
    if (row[name] !== loc[name]) return false;
    proven = true;
  }
  // An unlabelled message needs its original timestamp and an exact unique
  // body across the inspected active path, including any evicted prefix.
  return proven || (!row.rewritten && complete && time > 0 && time === row.time);
}

function matchMessages(messages, state, scope) {
  const index = new Map();
  const keys = ["entryId", "idempotencyKey", "item", "time"];
  for (const row of state.rows) {
    for (const name of keys) {
      if (!row[name]) continue;
      const key = JSON.stringify([row.role, name, row[name]]);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    }
  }
  const matches = new Map();
  const used = new Set();
  const ambiguous = new Set();
  for (const message of messages) {
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    const loc = locator(message);
    loc.time = stamp(message);
    const name = keys.find(key => loc[key]);
    if (!name) continue;
    const candidates = index.get(JSON.stringify([message.role, name, loc[name]]));
    if (!candidates) continue;
    const complete = loc.time > state.evictedThrough;
    const possible = candidates.filter(row => compare(message, loc, row, complete));
    if (!possible.length) continue;
    const digest = contentDigest(message.content);
    if (!digest) continue;
    const rows = possible.filter(row => row.digest === digest);
    for (const row of rows) {
      if (used.has(row.entryId) || rows.length > 1) ambiguous.add(row.entryId);
      used.add(row.entryId);
    }
    if (rows.length === 1) matches.set(message, rows[0]);
  }
  const result = new Map();
  for (const [message, row] of matches) {
    if (!row.source || ambiguous.has(row.entryId)) continue;
    const addressed = sourceMessageIdForCapture(message, {
      ...scope, transcriptSessionId: scope.sessionId, transcriptEntryId: row.entryId,
    });
    const transport = sourceMessageIdForCapture(message, scope);
    if (addressed && (!transport || !row.transport || transport === row.transport)) {
      result.set(message, transport || row.source);
    }
  }
  return result;
}

function discardWindow(state) {
  state.evictedThrough = Math.max(state.evictedThrough, ...state.rows.map(row => row.time));
  state.rows = [];
  state.cursor = undefined;
}

function appendPage(state, entries, scope) {
  for (const entry of entries) {
    const message = entry?.message;
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    if (entry.role !== message.role || !token(entry.entryId)) return false;
    if (state.rows.some(row => row.entryId === entry.entryId)) return false;
    if (entry.supersedesEntryId) {
      state.rows = state.rows.filter(row => row.entryId !== entry.supersedesEntryId);
    }
    const source = sourceMessageIdForCapture(message, {
      ...scope, transcriptSessionId: scope.sessionId, transcriptEntryId: entry.entryId,
    });
    state.rows.push({
      ...locator(message, entry), role: message.role, digest: contentDigest(message.content),
      time: stamp(message), rewritten: Boolean(entry.supersedesEntryId), source, transport: sourceMessageIdForCapture(message, scope),
    });
    if (state.rows.length > MAX_MESSAGES) {
      state.evictedThrough = Math.max(state.evictedThrough, state.rows.shift().time);
    }
  }
  return true;
}

/**
 * Resolve eligible hook messages against one bounded, generation-checked page from
 * the concrete host transcript. A cold long session catches up across later captures.
 * @param {{api:object, loadRuntime?:Function, timeoutMs?:number}} options
 * @returns {Function} (messages, hookContext) => Promise<Map<message, sourceMessageId>>
 */
export function createCaptureTranscriptSources({
  api, loadRuntime = () => loadOpenClawPluginSdkRuntime("session-transcript-runtime"), timeoutMs = 750,
}) {
  const sessions = new Map();
  let runtime;
  return async (messages, ctx = {}) => {
    const {agentId, sessionId, sessionKey} = ctx;
    const session = api?.runtime?.agent?.session;
    if (!isSafeAgentId(agentId) || !token(sessionId) || !/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u.test(sessionId)
      || normalizeMemorySessionKey(sessionKey) !== sessionKey
      || !sessionKey?.startsWith(`agent:${agentId}:`) || !Array.isArray(messages) || !messages.length
      || typeof session?.getSessionEntryAsync !== "function" || typeof session.resolveStorePath !== "function") return new Map();
    const key = JSON.stringify([agentId, sessionKey, sessionId]);
    let state = sessions.get(key);
    if (state?.busy) return new Map();
    if (!state) {
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = [...sessions].find(([, value]) => !value.busy);
        if (!oldest) return new Map();
        sessions.delete(oldest[0]);
      }
      state = {rows: [], evictedThrough: 0, cursor: undefined, busy: false};
    }
    sessions.delete(key);
    sessions.set(key, state);
    state.busy = true;
    let active = true;
    let timer;
    const read = async () => {
      try {
        ctx.assertMemoryAudienceCurrent?.();
        const storePath = session.resolveStorePath(api.config?.session?.store, {agentId});
        if (typeof storePath !== "string" || !storePath) return new Map();
        if (state.storePath && state.storePath !== storePath) discardWindow(state);
        state.storePath = storePath;
        const scope = {agentId, sessionId, sessionKey, storePath};
        const current = await session.getSessionEntryAsync({agentId, sessionKey, storePath, readConsistency: "latest"});
        if (!active || current?.sessionId !== sessionId || current.incognito || current.archivedAt) return new Map();
        runtime ??= loadRuntime();
        const sdk = await runtime;
        if (!active || typeof sdk?.readSessionTranscriptVisibleMessageDelta !== "function") return new Map();
        const page = await sdk.readSessionTranscriptVisibleMessageDelta({
          ...scope, ...(state.cursor ? {cursor: state.cursor} : {}),
          start: "transcript", maxMessages: MAX_MESSAGES, maxBytes: MAX_BYTES,
        });
        ctx.assertMemoryAudienceCurrent?.();
        if (!active) return new Map();
        // On a reset or restoration forget all old entry IDs. An otherwise indistinguishable
        // old hook replay cannot acquire a replacement row through a weak timestamp match.
        if (page?.kind === "reset" || page?.kind === "missing") {
          discardWindow(state);
          return new Map();
        }
        if (page?.kind === "unavailable") return new Map();
        if (page?.kind !== "page" || !Array.isArray(page.entries) || page.entries.length > MAX_MESSAGES
          || typeof page.cursor !== "string" || !page.cursor || typeof page.hasMore !== "boolean"
          || !appendPage(state, page.entries, scope)) {
          discardWindow(state);
          return new Map();
        }
        state.cursor = page.cursor;
        if (page.hasMore) return new Map();
        const rebound = await session.getSessionEntryAsync({agentId, sessionKey, storePath, readConsistency: "latest"});
        ctx.assertMemoryAudienceCurrent?.();
        if (!active || rebound?.sessionId !== sessionId || rebound.incognito || rebound.archivedAt
          || current.lifecycleRevision !== rebound.lifecycleRevision) return new Map();
        return matchMessages(messages, state, scope);
      } catch {
        // The host can report a stale physical read fence, or lack this SDK on an older version.
        discardWindow(state);
        runtime = undefined;
        return new Map();
      } finally {
        state.busy = false;
      }
    };
    try {
      const budget = new Promise(resolve => { timer = setTimeout(() => { active = false; resolve(new Map()); }, timeoutMs); });
      return await Promise.race([read(), budget]);
    } finally {
      clearTimeout(timer);
    }
  };
}
