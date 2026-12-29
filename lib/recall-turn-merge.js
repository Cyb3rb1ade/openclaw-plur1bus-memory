import { groupSpeakerBody, groupSpeakerKey, groupSpeakerPrefix, readAddressedToAgent } from "./group-speaker-context.js";
import { MERGED_RECORDS } from "./recall-context.js";
import { isSourceMessageId } from "./source-message-id.js";

const ROLE_PREFIX_RE = /^\s*(User|Assistant):\s*/i;
// Canonical phase-2 rollback written by scripts/importance-backfill.mjs (importance-v2).
const ROLLBACK_KEYS = Object.freeze([
  "previousImportance", "previousHalfLifeDays", "previousEmotionalValence", "previousEmotionalDominant", "at",
]);
const ROLLBACK_KEY_ORDER = ROLLBACK_KEYS.join("|");
const EMOTION_DIMENSIONS = Object.freeze([
  "joy", "trust", "anticipation", "sadness", "disgust", "anger", "fear", "surprise",
]);
const MAX_ROLLBACK_CHARS = 640;

function numberOrNull(value, min, max) {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max);
}

function historicalValence(value) {
  if (value === null || value === "") return true;
  if (typeof value !== "string" || value.length > 150) return false;
  let prior = -1;
  for (const item of value.split(",")) {
    const match = /^([a-z]+):(0\.\d{2}|1\.00)$/.exec(item);
    if (!match) return false;
    const index = EMOTION_DIMENSIONS.indexOf(match[1]);
    if (index <= prior) return false;
    prior = index;
  }
  return true;
}

function hasMergeLineage(entry) {
  const raw = entry?.mergedFrom;
  return Boolean(raw) && raw !== "[]";
}

/**
 * Whether a row is still the original text after a typed weight-maintenance update.
 * Only the canonical importance-v2 rollback qualifies. Content revisions do not.
 * @param {object} entry recall row or projection
 * @param {number} [now=Date.now()] upper bound for the recorded rollback time
 * @returns {boolean} true when the row is a text-preserving maintenance update
 */
export function isTextPreservingMaintenanceUpdate(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") return false;
  if (Number(entry.versionNumber ?? 1) !== 1 || entry.previousVersion || entry.supersededBy) return false;
  if (entry.status && entry.status !== "active") return false;
  if (hasMergeLineage(entry)) return false;
  if (entry.importanceStatus !== "final" || entry.updateSource !== "importance-v2") return false;
  if (entry.origin !== "dm" && entry.origin !== "group") return false;
  const evidence = entry.updateEvidence;
  if (typeof evidence !== "string" || evidence.length === 0 || evidence.length > MAX_ROLLBACK_CHARS) return false;
  let parsed;
  try { parsed = JSON.parse(evidence); } catch { return false; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (Object.keys(parsed).join("|") !== ROLLBACK_KEY_ORDER || JSON.stringify(parsed) !== evidence) return false;
  const createdAt = Number(entry.createdAt);
  const dominant = parsed.previousEmotionalDominant;
  return numberOrNull(parsed.previousImportance, 0, 1)
    && numberOrNull(parsed.previousHalfLifeDays, 0, 1e6)
    && historicalValence(parsed.previousEmotionalValence)
    && (dominant === null || dominant === "" || dominant === "neutral" || EMOTION_DIMENSIONS.includes(dominant))
    && Number.isSafeInteger(parsed.at)
    && createdAt > 0
    && parsed.at >= createdAt
    && parsed.at <= now;
}

function roleOf(entry) {
  const role = String(entry?.sourceMessageRole || "").toLowerCase();
  if (role) return role;
  return ROLE_PREFIX_RE.exec(String(entry?.text || ""))?.[1]?.toLowerCase() || "";
}

// A new content version and its predecessor are independently citable sources.
// Native captures may already carry the "auto-capture" marker at version one.
// updateSource and updateEvidence stay out of the key: a weight-only refresh
// must not split two text-unchanged parts of the same original message.
function messageBoundaryKey(entry) {
  if (!entry || entry.invalidSourceMessageId === true) return null;
  const messageId = entry.sourceMessageId ?? "";
  if (messageId !== "" && !isSourceMessageId(messageId)) return null;
  if (Number(entry.versionNumber ?? 1) !== 1 || entry.previousVersion || entry.supersededBy
    || (entry.status && entry.status !== "active")) return null;
  const marked = entry.updateEvidence || (entry.updateSource && entry.updateSource !== "auto-capture");
  if (marked && !isTextPreservingMaintenanceUpdate(entry)) return null;

  const role = roleOf(entry);
  const speaker = groupSpeakerKey(entry);
  const fields = [
    messageId, entry.scope, entry.ownerUserId, entry.storedBy, entry.agentId,
    entry.workspaceId, entry.workspaceKey, entry.sourceAgentId, entry.sourceMemoryId, entry.shareIdempotencyKey,
    entry.shareProvenance === "{}" ? "" : entry.shareProvenance, entry.origin, entry.sessionKey,
    speaker, speaker && groupSpeakerPrefix(entry), entry.speakerKind, entry.threadId, entry.replyToId,
    readAddressedToAgent(entry.addressedToAgent), entry.sensitivity, entry.sensitivitySource, entry.epistemicStatus,
    String(entry.validFrom || ""), String(entry.validUntil || ""), String(entry.expiresAt || ""),
  ].map(value => value ?? "");
  // Preserve the public key for legacy rows carrying only a turn and role.
  if (fields.every(value => value === "") && !role.startsWith("[")) return role;
  return JSON.stringify([role, ...fields]);
}

// Blank or absent is legacy. An explicit malformed turn cannot establish a relationship.
function captureTurnId(entry) {
  const turn = entry?.sourceTurnId ?? "";
  if (typeof turn !== "string" || turn.includes("\u0000")) return null;
  return turn.trim() ? turn : "";
}

/**
 * Check whether both rows belong to the same recorded capture.
 * @param {object} a first recall entry
 * @param {object} b second recall entry
 * @returns {boolean} whether both entries have the same nonempty capture turn ID
 */
export function sameCaptureTurn(a, b) {
  const turn = captureTurnId(a);
  return Boolean(turn) && turn === captureTurnId(b);
}

/**
 * Check source-message identity and the access, attribution and validity of two original rows.
 * A missing capture turn permits a candidate match. The caller must still establish its relationship.
 * @param {object} a first recall entry
 * @param {object} b second recall entry
 * @returns {boolean} whether the two entries may participate in the same source relationship
 */
export function sameMessageBoundary(a, b) {
  if ((a?.sourceMessageId ?? "") !== (b?.sourceMessageId ?? "")) return false;
  const aTurn = captureTurnId(a);
  const bTurn = captureTurnId(b);
  if (aTurn === null || bTurn === null || (aTurn && bTurn && aTurn !== bTurn)) return false;
  const key = messageBoundaryKey(a);
  return key !== null && key === messageBoundaryKey(b);
}

/**
 * Group records from the same capture turn, message, role and provenance boundary.
 * @param {object} entry projected recall entry
 * @returns {string} grouping key, or "" when the row is not mergeable
 */
export function turnPartKey(entry) {
  if (String(entry?.chunkGroupId || "").trim() || entry?.memoryClass === "dream") return "";
  // A transport message can be edited and captured again under the same message ID.
  const turn = captureTurnId(entry);
  if (!turn) return "";
  const boundary = messageBoundaryKey(entry);
  return boundary === null ? "" : `${turn}\u0000${boundary}`;
}

function normalizedText(text) {
  return String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function joinedTurnEntry(members) {
  const parts = members.map(({ entry }) => ({
    entry,
    body: groupSpeakerBody(entry),
    time: typeof entry.createdAt === "bigint" ? Number(entry.createdAt) : entry.createdAt,
  }));
  const times = new Set(parts.map(part => part.time));
  if (times.size !== parts.length || parts.some(({ time }) => !Number.isSafeInteger(time) || time <= 0)) {
    // A capture can stamp every text block at once. Only a stored original can establish the order then.
    const whole = parts.reduce((a, b) => a.body.length >= b.body.length ? a : b);
    return parts.every(({ body }) => body && whole.body.includes(body)) ? whole.entry : null;
  }

  parts.sort((a, b) => a.time - b.time);
  const head = members[0].entry;
  const prefix = groupSpeakerKey(head) ? groupSpeakerPrefix(head) : "";
  const texts = [];
  const summaries = [];
  for (const { entry, body } of parts) {
    const norm = normalizedText(body);
    if (!norm) continue;
    if (texts.some(existing => normalizedText(existing).includes(norm))) continue;
    for (let i = texts.length - 1; i >= 0; i--) {
      if (norm.includes(normalizedText(texts[i]))) { texts.splice(i, 1); summaries.splice(i, 1); }
    }
    texts.push(body);
    summaries.push(groupSpeakerBody({ ...entry, text: entry.summary }));
  }
  return {
    ...head,
    text: prefix + texts.join("\n\n"),
    // Without a summary the renderer summarizes the joined text.
    summary: summaries.every(Boolean) ? prefix + summaries.join(" … ") : "",
  };
}

/**
 * Join compatible records of a single capture in the order of their distinct stored times.
 * When the order is unknown, only a stored record covering every body can represent the group.
 * The joined entry keeps the full records (MERGED_RECORDS): its text belongs to none of their IDs alone.
 * @param {Array<{entry: object, score?: number}>} results ranked list
 * @param {{logger?: object}} [opts]
 * @returns {{results: Array, merged: number}} new list and number of records folded in
 */
export function mergeTurnParts(results, { logger } = {}) {
  if (!Array.isArray(results) || results.length < 2) return { results: results || [], merged: 0 };
  const groups = new Map();
  for (const result of results) {
    const key = turnPartKey(result?.entry);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(result);
  }
  const absorbed = new Set();
  const replacement = new Map();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const entry = joinedTurnEntry(members);
    if (!entry) continue;
    const head = members[0];
    for (const member of members.slice(1)) absorbed.add(member);
    replacement.set(head, {
      ...head,
      entry: {
        ...entry,
        mergedTurnPartIds: members.map(member => member.entry.id),
        [MERGED_RECORDS]: members.flatMap(member => member.entry[MERGED_RECORDS] ?? [member.entry]),
      },
    });
  }
  if (absorbed.size === 0) return { results, merged: 0 };
  const out = [];
  for (const result of results) {
    if (absorbed.has(result)) continue;
    out.push(replacement.get(result) ?? result);
  }
  try { logger?.info?.(`recall-pipeline: merged ${absorbed.size} record(s) into their turn (recall.mergeTurnParts)`); } catch (_) { /* best-effort */ }
  return { results: out, merged: absorbed.size };
}
