import { groupSpeakerBody, groupSpeakerKey, groupSpeakerPrefix, readAddressedToAgent } from "./group-speaker-context.js";
import { isSourceMessageId } from "./source-message-id.js";

const ROLE_PREFIX_RE = /^\s*(User|Assistant):\s*/i;

function roleOf(entry) {
  const role = String(entry?.sourceMessageRole || "").toLowerCase();
  if (role) return role;
  return ROLE_PREFIX_RE.exec(String(entry?.text || ""))?.[1]?.toLowerCase() || "";
}

// A new content version and its predecessor are independently citable sources.
// Native captures may already carry the "auto-capture" marker at version one.
function messageBoundaryKey(entry) {
  if (!entry || entry.invalidSourceMessageId === true) return null;
  const messageId = entry.sourceMessageId ?? "";
  if (messageId !== "" && !isSourceMessageId(messageId)) return null;
  if (Number(entry.versionNumber ?? 1) !== 1 || entry.previousVersion || entry.supersededBy
    || (entry.status && entry.status !== "active") || entry.updateEvidence
    || (entry.updateSource && entry.updateSource !== "auto-capture")) return null;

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
      entry: { ...entry, mergedTurnPartIds: members.map(member => member.entry.id) },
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
