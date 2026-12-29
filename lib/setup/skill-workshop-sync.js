/**
 * lib/setup/skill-workshop-sync.js
 *
 * 7.27.0: Optional read-side sync with the OpenClaw Skill Workshop
 * (`skillMiner.hostSync.enabled`, default off). It reads the change feed and the
 * Workshop list, keeps what it saw in a per-agent sidecar next to the skill
 * ledger, and derives from it: who changed which skill (curator, review, agent,
 * user, PLUR1BUS), which skills are archived, which drafts did not come from the
 * Skill Miner, and whether a ledger proposal still has its skill in the host.
 *
 * Rules that hold everywhere in this file:
 * - Without `enabled === true` nothing here calls the host, ever.
 * - The sidecar is metadata only. The skill ledger (`skill-proposals.jsonl`) is
 *   never written; `hostState` and `host_archived` are display values.
 * - The feed is one call (`limit: 500`, no `beforeMs`). New rows are found by
 *   comparing ids against the ids seen last time, not by a time boundary: the
 *   host stamps `createdAtMs` before it writes the row, so a late row can sort
 *   below the newest one we saw.
 * - Text that comes from the host (skill names, summaries, draft content) is
 *   untrusted: control characters are dropped and length is bounded.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { writeTextFsync } from "../fsync-atomic.js";
import { readProposals } from "../jobs/skill-miner/proposal-writer.js";
import { describeError } from "../log-redact.js";
import { resolveInside, safeAgentId } from "../sql-safety.js";

export const SYNC_SIDECAR_FILE = "skill-workshop-sync.json";
const SIDECAR_DIR = ".adaptive-learning";
const SIDECAR_VERSION = 1;
const MAX_EVENTS = 200;
const MAX_OWN_CHANGE_IDS = 200;
const MAX_SEEN_CHANGE_IDS = 500;
const MAX_SKILLS = 1000;
const MAX_DRAFTS = 100;
const MAX_EXCERPTS_PER_REFRESH = 10;
const TEXT_MAX = 300;
const EXCERPT_MAX = 1200;
const FEED_LIMIT = 500;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MIN_REFRESH_MS = 300_000;
/** Prefix the Skill Miner writes into `.reason` of its drafts while the sync is on. */
export const PLUR1BUS_DRAFT_PREFIX = "PLUR1BUS skill miner:";

const ORIGINS = new Set(["curator", "review", "agent", "user", "plur1bus"]);
const HOST_MODES = new Set(["off", "propose", "auto"]);
const ERROR_CODES = new Set(["host_unreachable", "scope_missing", "sync_unavailable", "bad_response"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;
const CONTROL_CHARS_KEEP_NEWLINE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g;

const finiteMs = (value) => (Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0);

/**
 * Untrusted host text: control characters become a space, the result is trimmed and bounded.
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function cleanHostText(value, max = TEXT_MAX) {
  if (typeof value !== "string") return "";
  return value.replace(CONTROL_CHARS, " ").trim().slice(0, max);
}

/**
 * Draft excerpt: like `cleanHostText`, but line breaks and tabs stay.
 * @param {unknown} value
 * @returns {string}
 */
function cleanExcerpt(value) {
  if (typeof value !== "string") return "";
  return value.replace(CONTROL_CHARS_KEEP_NEWLINE, " ").slice(0, EXCERPT_MAX);
}

/**
 * Empty sidecar state of one agent.
 * @param {string} agentId
 * @returns {object}
 */
export function emptySyncState(agentId) {
  return {
    version: SIDECAR_VERSION,
    agentId,
    lastSyncAt: 0,
    lastOkAt: 0,
    lastError: null,
    hostMode: "",
    hostDraftCount: 0,
    lastChangeId: "",
    lastChangeAtMs: 0,
    seenChangeIds: [],
    gap: null,
    events: [],
    ownChangeIds: {},
    skills: {},
    drafts: [],
  };
}

function sidecarPath(ledgerDir) {
  return resolveInside(ledgerDir, SIDECAR_DIR, SYNC_SIDECAR_FILE);
}

function normalizeState(raw, agentId) {
  const base = emptySyncState(agentId);
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.version !== SIDECAR_VERSION) return base;
  const list = (value) => (Array.isArray(value) ? value : []);
  const state = {
    ...base,
    lastSyncAt: finiteMs(raw.lastSyncAt),
    lastOkAt: finiteMs(raw.lastOkAt),
    lastError: raw.lastError && ERROR_CODES.has(raw.lastError.code)
      ? { code: raw.lastError.code, at: finiteMs(raw.lastError.at) }
      : null,
    hostMode: HOST_MODES.has(raw.hostMode) ? raw.hostMode : "",
    hostDraftCount: Number.isSafeInteger(raw.hostDraftCount) && raw.hostDraftCount >= 0 ? raw.hostDraftCount : 0,
    lastChangeId: cleanHostText(raw.lastChangeId, 120),
    lastChangeAtMs: finiteMs(raw.lastChangeAtMs),
    seenChangeIds: list(raw.seenChangeIds).filter((id) => typeof id === "string" && id).slice(0, MAX_SEEN_CHANGE_IDS),
    gap: raw.gap && (raw.gap.kind === "gap" || raw.gap.kind === "feed_reset")
      ? { at: finiteMs(raw.gap.at), kind: raw.gap.kind }
      : null,
    events: list(raw.events).map(normalizeEvent).filter(Boolean).slice(0, MAX_EVENTS),
    skills: {},
    drafts: list(raw.drafts).map(normalizeDraft).filter(Boolean).slice(0, MAX_DRAFTS),
  };
  if (raw.ownChangeIds && typeof raw.ownChangeIds === "object" && !Array.isArray(raw.ownChangeIds)) {
    for (const [id, entry] of Object.entries(raw.ownChangeIds).slice(-MAX_OWN_CHANGE_IDS)) {
      if (!id || id.length > 120 || id === "__proto__") continue;
      state.ownChangeIds[id] = { op: cleanHostText(entry?.op, 40), at: finiteMs(entry?.at) };
    }
  }
  if (raw.skills && typeof raw.skills === "object" && !Array.isArray(raw.skills)) {
    for (const [name, entry] of Object.entries(raw.skills).slice(0, MAX_SKILLS)) {
      if (!name || name.length > 255 || name === "__proto__") continue;
      if (entry?.state !== "live" && entry?.state !== "archived") continue;
      state.skills[name] = {
        state: entry.state,
        ...(finiteMs(entry.updatedAtMs) ? { updatedAtMs: finiteMs(entry.updatedAtMs) } : {}),
        ...(finiteMs(entry.lastUsedAtMs) ? { lastUsedAtMs: finiteMs(entry.lastUsedAtMs) } : {}),
        versions: Number.isSafeInteger(entry.versions) && entry.versions >= 0 ? entry.versions : 0,
        ...(ORIGINS.has(entry.archivedBy) ? { archivedBy: entry.archivedBy } : {}),
        ...(finiteMs(entry.archivedAtMs) ? { archivedAtMs: finiteMs(entry.archivedAtMs) } : {}),
      };
    }
  }
  return state;
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) return null;
  return {
    id: cleanHostText(raw.id, 120),
    skillName: cleanHostText(raw.skillName, 255),
    action: cleanHostText(raw.action, 40),
    actor: cleanHostText(raw.actor, 40),
    origin: ORIGINS.has(raw.origin) ? raw.origin : "user",
    summary: cleanHostText(raw.summary),
    createdAtMs: finiteMs(raw.createdAtMs),
    ...(typeof raw.versionId === "string" && raw.versionId ? { versionId: cleanHostText(raw.versionId, 120) } : {}),
  };
}

function normalizeDraft(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) return null;
  const kind = raw.kind === "plur1bus" || raw.kind === "orphan" ? raw.kind : "foreign";
  return {
    id: cleanHostText(raw.id, 160),
    skillName: cleanHostText(raw.skillName, 255),
    summary: cleanHostText(raw.summary),
    createdAtMs: finiteMs(raw.createdAtMs),
    kind,
    ...(typeof raw.rev === "string" && /^[a-f0-9]{64}$/.test(raw.rev) ? { rev: raw.rev } : {}),
    ...(Number.isSafeInteger(raw.bytes) && raw.bytes >= 0 ? { bytes: raw.bytes } : {}),
    ...(typeof raw.excerpt === "string" ? { excerpt: cleanExcerpt(raw.excerpt) } : {}),
    ...(typeof raw.staleAgainstLive === "boolean" ? { staleAgainstLive: raw.staleAgainstLive } : {}),
  };
}

/**
 * Read the sidecar of one ledger directory. A missing file is the empty state; a broken one is reset
 * (and said so through `reset: true`), never thrown.
 * @param {string} ledgerDir
 * @param {{agentId?: string, logger?: object}} [options]
 * @returns {{state: object, reset: boolean}}
 */
export function readSyncState(ledgerDir, { agentId = "", logger } = {}) {
  const empty = emptySyncState(agentId);
  let path;
  try {
    path = sidecarPath(ledgerDir);
  } catch {
    return { state: empty, reset: false };
  }
  if (!existsSync(path)) return { state: empty, reset: false };
  try {
    return { state: normalizeState(JSON.parse(readFileSync(path, "utf8")), agentId), reset: false };
  } catch (error) {
    logger?.warn?.(`skill-workshop-sync[${agentId}]: sidecar_reset (${describeError(error)})`);
    return { state: empty, reset: true };
  }
}

/**
 * Write the sidecar atomically (0600 file in a 0700 directory).
 * @param {string} ledgerDir
 * @param {object} state
 * @returns {void}
 */
export function writeSyncState(ledgerDir, state) {
  const normalized = normalizeState(state, state?.agentId || "");
  normalized.agentId = state?.agentId || "";
  // The proposals ledger creates this directory on its first write as well; an agent whose ledger directory
  // does not exist yet must still get a sidecar instead of a failed refresh.
  mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
  writeTextFsync(sidecarPath(ledgerDir), `${JSON.stringify(normalized)}\n`, { mode: 0o600 });
}

/**
 * Origin of one feed row. `curator`, `review` and `agent` are the host's own actors. A `user` row is
 * PLUR1BUS only with proof: its id is one of ours (the sidecar's own actions or a ledger binding) or
 * the summary carries the PLUR1BUS marker; the marker is a display hint and never grants anything.
 * @param {{id?: string, actor?: string, summary?: string}} change
 * @param {{ownChangeIds?: object|Set<string>, ledgerChangeIds?: Set<string>}} [context]
 * @returns {"curator"|"review"|"agent"|"user"|"plur1bus"}
 */
export function classifyChange(change, { ownChangeIds, ledgerChangeIds } = {}) {
  const actor = change?.actor;
  if (actor === "curator" || actor === "review" || actor === "agent") return actor;
  const id = typeof change?.id === "string" ? change.id : "";
  const own = ownChangeIds instanceof Set ? ownChangeIds.has(id) : Boolean(ownChangeIds && Object.hasOwn(ownChangeIds, id));
  if (id && (own || ledgerChangeIds?.has?.(id))) return "plur1bus";
  const summary = typeof change?.summary === "string" ? change.summary : "";
  if (/^(archived: )?PLUR1BUS\b/.test(summary)) return "plur1bus";
  return "user";
}

/**
 * Ledger change ids that prove a row is ours.
 * @param {object[]} proposals
 * @returns {Set<string>}
 */
function ledgerChangeIdsOf(proposals) {
  const ids = new Set();
  for (const proposal of Array.isArray(proposals) ? proposals : []) {
    const binding = proposal?.openClawWorkshop;
    for (const id of [binding?.changeId, binding?.retireChangeId]) {
      if (typeof id === "string" && id) ids.add(id);
    }
  }
  return ids;
}

/**
 * Where the host stands for each ledger proposal, without touching the ledger.
 * `live`, `archived`, `missing` (neither live nor archived), `unknown` (no sync result yet), `n/a`
 * (skill lives in the old workspace path) or "" (a new skill that is only a draft).
 * @param {object[]} proposals Ledger rows.
 * @param {{available?: boolean, skills?: Record<string, {state: string}>}} hostState Sidecar view.
 * @returns {Map<string, "live"|"archived"|"missing"|"unknown"|"n/a"|"">}
 */
export function reconcileLedger(proposals, hostState) {
  const result = new Map();
  const skills = hostState?.skills && typeof hostState.skills === "object" ? hostState.skills : {};
  for (const proposal of Array.isArray(proposals) ? proposals : []) {
    if (typeof proposal?.id !== "string") continue;
    const status = proposal.status;
    const skillPath = typeof proposal.activation?.skillPath === "string" ? proposal.activation.skillPath : "";
    const isUpdate = proposal.openClawWorkshop?.operation === "update" || Boolean(proposal.updateOf);
    let applicable;
    if (status === "active" || status === "activation_partial") {
      applicable = /[\\/]workshop-skills[\\/]/.test(skillPath) ? true : skillPath ? "n/a" : true;
    } else if (status === "pending_review" && isUpdate) {
      applicable = true;
    } else {
      result.set(proposal.id, "");
      continue;
    }
    if (applicable === "n/a") {
      result.set(proposal.id, "n/a");
      continue;
    }
    if (hostState?.available !== true) {
      result.set(proposal.id, "unknown");
      continue;
    }
    const entry = Object.hasOwn(skills, proposal.skillName) ? skills[proposal.skillName] : null;
    result.set(proposal.id, entry?.state === "live" ? "live" : entry?.state === "archived" ? "archived" : "missing");
  }
  return result;
}

function errorCodeOf(error) {
  const message = String(error?.message || "");
  if (error?.code === "workshop_bad_response") return "bad_response";
  if (/capability unavailable/i.test(message)) return "sync_unavailable";
  if (/scope/i.test(message)) return "scope_missing";
  return "host_unreachable";
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

const DISABLED = Object.freeze({ enabled: false });

function disabledSync() {
  const none = async () => DISABLED;
  return {
    enabled: false,
    refresh: none,
    refreshAll: async () => [],
    read: () => null,
    hostArchivedNames: () => new Set(),
    hostDraftCount: () => 0,
    reconcile: () => null,
    ownAction: () => DISABLED,
    runExclusive: async (_agentId, fn) => fn(),
  };
}

/**
 * Build the sync. With `enabled !== true` (or without a client that has the read methods) every method
 * answers at once and the client is never called.
 * @param {{client?: object, resolveLedgerDir: (agentId: string) => string|null, listAgents?: () => string[], enabled?: boolean, minRefreshMs?: number, logger?: object, now?: () => number, readLedger?: (dir: string, agentId: string) => object[]}} deps
 * @returns {{enabled: boolean, refresh: Function, refreshAll: Function, read: Function, hostArchivedNames: Function, hostDraftCount: Function, ownAction: Function, runExclusive: Function}}
 */
export function createSkillWorkshopSync({
  client,
  resolveLedgerDir,
  listAgents = () => [],
  enabled = false,
  minRefreshMs = DEFAULT_MIN_REFRESH_MS,
  logger,
  now = Date.now,
  readLedger = readProposals,
} = {}) {
  if (enabled !== true) return disabledSync();
  const canRead = () => typeof client?.workshopState === "function" && typeof client?.listChanges === "function";
  const throttleMs = Number.isFinite(minRefreshMs) && minRefreshMs >= 0 ? minRefreshMs : DEFAULT_MIN_REFRESH_MS;
  const queues = new Map();
  const inflight = new Map();

  const ledgerFor = (agentId) => {
    const id = safeAgentId(agentId);
    const dir = resolveLedgerDir(id);
    return { id, dir: typeof dir === "string" && dir ? dir : null };
  };
  /** `dir` holds the sidecar; `readLedger` may add the agent's other ledgers. */
  const proposalsOf = (dir, agentId) => {
    try { return readLedger(dir, agentId); } catch { return []; }
  };
  const boundDraftIdsOf = (ledger) => new Set(
    ledger.map((proposal) => proposal?.openClawWorkshop?.proposalId).filter((id) => typeof id === "string"),
  );

  /** Serialise work of one agent (own writes against refreshes). */
  const runExclusive = (agentId, fn) => {
    const previous = queues.get(agentId) || Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(agentId, tail);
    tail.then(() => { if (queues.get(agentId) === tail) queues.delete(agentId); });
    return run;
  };

  /** Origin is derived: rows stored as `user` move to `plur1bus` as soon as an id proves them ours. */
  const reevaluateOrigins = (state, ledgerIds) => {
    let changed = false;
    for (const event of state.events) {
      if (event.origin !== "user") continue;
      const origin = classifyChange({ id: event.id, actor: event.actor, summary: event.summary }, { ownChangeIds: state.ownChangeIds, ledgerChangeIds: ledgerIds });
      if (origin !== event.origin) { event.origin = origin; changed = true; }
    }
    return changed;
  };

  const readDraftDetails = async (agentId, draft, timeoutMs) => {
    const content = await client.readDraftContent({ agentId, name: draft.skillName, draftId: draft.id, timeoutMs });
    return { rev: sha256(content), bytes: Buffer.byteLength(content, "utf8"), excerpt: cleanExcerpt(content) };
  };

  const doRefresh = async (agentId, ledgerDir, { timeoutMs, reason }) => {
    const startedAt = now();
    let rows;
    let hostState;
    let fetchError = null;
    try {
      rows = await client.listChanges({ agentId, timeoutMs });
      hostState = await client.workshopState({ agentId, timeoutMs });
    } catch (error) {
      fetchError = error;
    }
    // From here on everything is synchronous: read, merge, write in one tick, so a concurrent own action cannot be lost.
    const { state } = readSyncState(ledgerDir, { agentId, logger });
    state.agentId = agentId;
    state.lastSyncAt = startedAt;
    const ledger = proposalsOf(ledgerDir, agentId);
    const ledgerIds = ledgerChangeIdsOf(ledger);
    if (fetchError) {
      const code = errorCodeOf(fetchError);
      state.lastError = { code, at: startedAt };
      logger?.warn?.(`skill-workshop-sync[${agentId}]: ${code} (${describeError(fetchError)})${reason ? ` [${reason}]` : ""}`);
      reevaluateOrigins(state, ledgerIds);
      writeSyncState(ledgerDir, state);
      return { enabled: true, ok: false, error: code, state };
    }
    state.lastError = null;
    state.lastOkAt = startedAt;

    // 1. Feed: new rows are the ones whose id was not seen last time, wherever they sit.
    const feed = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row.id === "string" && row.id);
    const seen = new Set(state.seenChangeIds);
    let feedUnreliable = false;
    if (seen.size > 0 && !feed.some((row) => seen.has(row.id))) {
      const kind = feed.length >= FEED_LIMIT ? "gap" : "feed_reset";
      state.gap = { at: startedAt, kind };
      feedUnreliable = true;
      logger?.warn?.(`skill-workshop-sync[${agentId}]: change feed ${kind}: no known change id in ${feed.length} rows`);
    } else if (state.gap && seen.size > 0) {
      // A round with a known overlap proves the feed is continuous again: the earlier break is history.
      state.gap = null;
    }
    const known = new Set(state.events.map((event) => event.id));
    const fresh = [];
    for (const row of feed) {
      if (seen.has(row.id) || known.has(row.id)) continue;
      known.add(row.id);
      fresh.push(normalizeEvent({
        id: row.id,
        skillName: row.skillName,
        action: row.action,
        actor: row.actor,
        origin: classifyChange(row, { ownChangeIds: state.ownChangeIds, ledgerChangeIds: ledgerIds }),
        summary: row.summary,
        createdAtMs: row.createdAtMs,
        versionId: row.versionId,
      }));
    }
    state.events = [...fresh.filter(Boolean), ...state.events]
      .sort((left, right) => right.createdAtMs - left.createdAtMs)
      .slice(0, MAX_EVENTS);
    state.seenChangeIds = feed.map((row) => row.id).slice(0, MAX_SEEN_CHANGE_IDS);
    if (feed[0]) {
      state.lastChangeId = cleanHostText(feed[0].id, 120);
      state.lastChangeAtMs = finiteMs(feed[0].createdAtMs);
    }
    reevaluateOrigins(state, ledgerIds);

    // 2. Skills: live and archived, with who archived them.
    const lastArchive = new Map();
    for (const row of feed) {
      if (row.action === "archive" && typeof row.skillName === "string" && !lastArchive.has(row.skillName)) lastArchive.set(row.skillName, row);
    }
    const skills = {};
    for (const entry of hostState.live.slice(0, MAX_SKILLS)) {
      skills[entry.name] = {
        state: "live",
        ...(entry.updatedAtMs ? { updatedAtMs: entry.updatedAtMs } : {}),
        ...(entry.lastUsedAtMs ? { lastUsedAtMs: entry.lastUsedAtMs } : {}),
        versions: 0,
      };
    }
    for (const entry of hostState.archived) {
      if (Object.keys(skills).length >= MAX_SKILLS) break;
      const archiveRow = lastArchive.get(entry.name);
      skills[entry.name] = {
        state: "archived",
        versions: entry.versions.length,
        ...(archiveRow
          ? {
              archivedBy: classifyChange(archiveRow, { ownChangeIds: state.ownChangeIds, ledgerChangeIds: ledgerIds }),
              archivedAtMs: finiteMs(archiveRow.createdAtMs),
            }
          : entry.versions[0]?.createdAtMs ? { archivedAtMs: entry.versions[0].createdAtMs } : {}),
      };
    }
    state.skills = skills;
    state.hostMode = HOST_MODES.has(hostState.mode) ? hostState.mode : "";

    // 3. Drafts: bound to a ledger proposal = ours, our marker without a binding = orphan, the rest = foreign.
    const boundIds = boundDraftIdsOf(ledger);
    const previous = new Map(state.drafts.map((draft) => [draft.id, draft]));
    const lastChangeBySkill = new Map();
    for (const row of feed) {
      if (row.action !== "archive" && typeof row.skillName === "string" && !lastChangeBySkill.has(row.skillName)) {
        lastChangeBySkill.set(row.skillName, finiteMs(row.createdAtMs));
      }
    }
    state.hostDraftCount = hostState.drafts.length;
    const drafts = [];
    const toRead = [];
    for (const raw of hostState.drafts.slice(0, MAX_DRAFTS)) {
      const kind = boundIds.has(raw.id)
        ? "plur1bus"
        : raw.summary.startsWith(PLUR1BUS_DRAFT_PREFIX) ? "orphan" : "foreign";
      const draft = { id: raw.id, skillName: raw.skillName, summary: raw.summary, createdAtMs: raw.createdAtMs, kind };
      const before = previous.get(raw.id);
      if (kind !== "plur1bus" && before && before.createdAtMs === raw.createdAtMs && before.rev) {
        draft.rev = before.rev;
        if (before.bytes !== undefined) draft.bytes = before.bytes;
        if (before.excerpt !== undefined) draft.excerpt = before.excerpt;
      } else if (kind !== "plur1bus") {
        toRead.push(draft);
      }
      drafts.push(draft);
    }
    state.drafts = drafts;
    writeSyncState(ledgerDir, state);
    return { enabled: true, ok: true, state, pending: { draftsToRead: toRead, lastChangeBySkill, feedUnreliable, hostState } };
  };

  const finishDrafts = async (agentId, ledgerDir, round, timeoutMs) => {
    const { draftsToRead, lastChangeBySkill, feedUnreliable, hostState } = round.pending;
    const details = new Map();
    for (const draft of draftsToRead.slice(0, MAX_EXCERPTS_PER_REFRESH)) {
      try {
        details.set(draft.id, await readDraftDetails(agentId, draft, timeoutMs));
      } catch (error) {
        logger?.debug?.(`skill-workshop-sync[${agentId}]: draft ${draft.id} unreadable (${describeError(error)})`);
      }
    }
    const liveByName = new Map(hostState.live.map((entry) => [entry.name, entry]));
    const { state } = readSyncState(ledgerDir, { agentId, logger });
    state.agentId = agentId;
    for (const draft of state.drafts) {
      const detail = details.get(draft.id);
      if (detail) Object.assign(draft, detail);
      if (draft.kind === "plur1bus") continue;
      const live = liveByName.get(draft.skillName);
      // Fail-closed: without a reliable feed a live target counts as changed since the draft.
      draft.staleAgainstLive = Boolean(live) && (
        feedUnreliable
        || Math.max(lastChangeBySkill.get(draft.skillName) || 0, live.updatedAtMs || 0) > draft.createdAtMs
      );
    }
    writeSyncState(ledgerDir, state);
    return state;
  };

  const refreshNow = async (agentId, ledgerDir, options) => {
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    const round = await doRefresh(agentId, ledgerDir, { timeoutMs, reason: options.reason });
    if (!round.ok) return { enabled: true, ok: false, error: round.error, state: round.state };
    const state = await finishDrafts(agentId, ledgerDir, round, timeoutMs);
    return { enabled: true, ok: true, state };
  };

  const syncApi = {
    enabled: true,

    /**
     * One sync round of one agent: feed, list, drafts. Throttled by `minRefreshMs` unless `force`;
     * concurrent calls share one round. Host failures end up in `lastError`, never as a throw.
     * `held: true` means the caller already owns the agent's queue (see `runExclusive`).
     * @param {string} agentId
     * @param {{force?: boolean, timeoutMs?: number, reason?: string, held?: boolean}} [options]
     * @returns {Promise<{enabled: boolean, ok?: boolean, throttled?: boolean, error?: string, state?: object}>}
     */
    async refresh(agentId, options = {}) {
      if (!canRead()) return { enabled: true, ok: false, error: "sync_unavailable" };
      let ledger;
      try { ledger = ledgerFor(agentId); } catch { return { enabled: true, ok: false, error: "sync_unavailable" }; }
      if (!ledger.dir) return { enabled: true, ok: false, error: "sync_unavailable" };
      const { id, dir } = ledger;
      if (options.held === true) return refreshNow(id, dir, options);
      if (inflight.has(id)) return inflight.get(id);
      const stored = readSyncState(dir, { agentId: id, logger }).state;
      if (options.force !== true && stored.lastSyncAt > 0 && now() - stored.lastSyncAt < throttleMs) {
        return { enabled: true, ok: stored.lastError === null, throttled: true, state: stored };
      }
      const round = runExclusive(id, () => refreshNow(id, dir, options)).catch((error) => {
        logger?.warn?.(`skill-workshop-sync[${id}]: refresh failed (${describeError(error)})`);
        return { enabled: true, ok: false, error: "host_unreachable" };
      });
      inflight.set(id, round);
      round.then(() => { if (inflight.get(id) === round) inflight.delete(id); });
      return round;
    },

    /**
     * Refresh every agent `listAgents` names.
     * @param {{force?: boolean, timeoutMs?: number, reason?: string}} [options]
     * @returns {Promise<object[]>}
     */
    async refreshAll(options = {}) {
      const results = [];
      for (const agentId of listAgents()) results.push(await syncApi.refresh(agentId, options));
      return results;
    },

    /**
     * Sidecar view of one agent (synchronous, no host call). Origins are re-derived on the way out.
     * @param {string} agentId
     * @returns {object|null} `null` when there is no ledger directory or no sidecar yet.
     */
    read(agentId) {
      let ledger;
      try { ledger = ledgerFor(agentId); } catch { return null; }
      if (!ledger.dir) return null;
      const { state } = readSyncState(ledger.dir, { agentId: ledger.id, logger });
      if (state.lastSyncAt === 0 && state.events.length === 0 && state.drafts.length === 0) return null;
      const proposals = proposalsOf(ledger.dir, ledger.id);
      reevaluateOrigins(state, ledgerChangeIdsOf(proposals));
      // A stored round may predate the binding, or a version that did not read every ledger.
      const boundIds = boundDraftIdsOf(proposals);
      for (const draft of state.drafts) if (boundIds.has(draft.id)) draft.kind = "plur1bus";
      return state;
    },

    /**
     * Host state of ledger proposals from the last sidecar (no host call), see `reconcileLedger`.
     * @param {string} agentId
     * @param {object[]} proposals
     * @returns {Map<string, string>}
     */
    reconcile(agentId, proposals) {
      const state = syncApi.read(agentId);
      return reconcileLedger(proposals, { available: Boolean(state && state.lastOkAt > 0), skills: state?.skills || {} });
    },

    /**
     * Names of archived skills as of the last good sync (empty without a sync result).
     * @param {string} agentId
     * @returns {Set<string>}
     */
    hostArchivedNames(agentId) {
      const state = syncApi.read(agentId);
      if (!state || state.lastOkAt === 0) return new Set();
      return new Set(Object.entries(state.skills).filter(([, entry]) => entry.state === "archived").map(([name]) => name));
    },

    /**
     * Drafts the host held at the last good sync.
     * @param {string} agentId
     * @returns {number}
     */
    hostDraftCount(agentId) {
      const state = syncApi.read(agentId);
      return state && state.lastOkAt > 0 ? state.hostDraftCount : 0;
    },

    /**
     * Remember that a host change is ours (called by the write actions right after the host answered).
     * @param {string} agentId
     * @param {{op: string, changeIds?: Array<string|undefined>}} entry
     * @returns {{enabled: boolean, recorded?: number}}
     */
    ownAction(agentId, { op, changeIds = [] } = {}) {
      let ledger;
      try { ledger = ledgerFor(agentId); } catch { return { enabled: true, recorded: 0 }; }
      if (!ledger.dir) return { enabled: true, recorded: 0 };
      const ids = changeIds.filter((id) => typeof id === "string" && id && id.length <= 120);
      if (ids.length === 0) return { enabled: true, recorded: 0 };
      // The host change already happened; failing to remember it must not abort the action that follows (approval after a restore).
      try {
        const { state } = readSyncState(ledger.dir, { agentId: ledger.id, logger });
        state.agentId = ledger.id;
        const at = now();
        for (const id of ids) state.ownChangeIds[id] = { op: cleanHostText(op, 40), at };
        const keys = Object.keys(state.ownChangeIds);
        for (const key of keys.slice(0, Math.max(0, keys.length - MAX_OWN_CHANGE_IDS))) delete state.ownChangeIds[key];
        reevaluateOrigins(state, ledgerChangeIdsOf(proposalsOf(ledger.dir, ledger.id)));
        writeSyncState(ledger.dir, state);
      } catch (error) {
        logger?.warn?.(`skill-workshop-sync: could not remember own change ids of ${op} (${describeError(error)})`);
        return { enabled: true, recorded: 0 };
      }
      return { enabled: true, recorded: ids.length };
    },

    runExclusive,
  };
  return syncApi;
}
