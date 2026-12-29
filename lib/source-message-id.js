import { parseSessionRoute } from "./chat-route.js";
import { createHash } from "node:crypto";
import { captureSourceFromProvenance } from "./categorize.js";
import { normalizeMemorySessionKey } from "./query-echo.js";

function idPart(value) {
  const text = Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === "string" && /^[\p{L}\p{N}@._:+/-]{1,512}$/u.test(text) ? text : "";
}

function sourceKey(...parts) {
  return "msg-" + createHash("sha256").update(JSON.stringify(["plur1bus-source-message-v1", ...parts])).digest("hex");
}

/** Check an opaque PLUR1BUS original-message key.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSourceMessageId(value) {
  return typeof value === "string" && /^msg-[a-f0-9]{64}$/.test(value) && value.length === 68;
}

/** A session usable for matching messages without a transport ID must name the peer. */
export function hasCapturePeer(session, agentId, channel) {
  const route = parseSessionRoute(session);
  return Boolean(route?.provider && route.peerId && route.agentId === agentId && (!channel || channel === route.provider));
}

/** Resolve all provenance carriers before assigning a local message ID or capture origin.
 * @param {object} message Host transcript message.
 * @param {string} [sessionKey] Current session, when known.
 * @returns {"inter_session"|"subagent"|null}
 */
export function foreignCaptureSource(message, sessionKey = "") {
  const session = normalizeMemorySessionKey(sessionKey);
  let source = null;
  for (const provenance of [message.provenance, message.inputProvenance, message.__openclaw?.provenance]) {
    const kind = captureSourceFromProvenance(provenance);
    if (kind === "subagent") return kind;
    const sourceSession = normalizeMemorySessionKey(provenance?.sourceSessionKey);
    if (kind || (sourceSession && session && sourceSession !== session)) source = "inter_session";
  }
  return source;
}

/**
 * Bind a captured host message to its transport conversation or to a physical transcript entry.
 * Text, reply targets, run IDs and positions in a replay cannot identify an original.
 * @param {object} message A single host transcript message, before content extraction.
 * @param {{agentId:string,sessionKey?:string,transcriptSessionId?:string,transcriptEntryId?:string}} context
 *   Transcript IDs must be supplied by a reader of the host's transcript envelopes.
 * @returns {string} Opaque ID, or an empty string when provenance is unknown.
 */
export function sourceMessageIdForCapture(message, {agentId, sessionKey, transcriptSessionId, transcriptEntryId} = {}) {
  if (typeof agentId !== "string" || !idPart(agentId) || !message || !["user", "assistant"].includes(message.role)) return "";
  const session = normalizeMemorySessionKey(sessionKey);
  const meta = message.__openclaw;
  const origin = meta?.requesterOrigin ?? meta?.requester_origin;
  const ownSession = normalizeMemorySessionKey(origin?.sessionKey ?? origin?.session_key);
  if (ownSession && session && ownSession !== session) return "";
  if (foreignCaptureSource(message, session)) return "";

  const transport = meta?.transport;
  const messageId = idPart(transport?.messageId ?? transport?.message_id);
  if (messageId) {
    // The host derives this opaque ref from channel, account, peer and thread.
    const conversation = transport.conversationRef;
    if (typeof conversation === "string" && /^conv_[a-f0-9]{32}$/.test(conversation)) {
      return sourceKey("transport-conversation", agentId, conversation, messageId);
    }
    // A generic main session may collect messages from several real chats.
    // Only a session with an explicit transport peer is a usable scope.
    const peerSession = ownSession || session;
    if (hasCapturePeer(peerSession, agentId, transport.channel)) {
      return sourceKey("transport-session", agentId, peerSession, messageId);
    }
  }
  const fileId = idPart(transcriptSessionId);
  const entryId = idPart(transcriptEntryId);
  return fileId && entryId ? sourceKey("transcript", agentId, fileId, entryId) : "";
}

/**
 * Manual stores cannot prove authorship of a captured message, even when
 * a legacy capture only has a turn or message reference.
 * @param {object} row Candidate memory.
 * @returns {boolean} Whether the row has message provenance.
 */
export function hasMessageProvenance(row) {
  return !!(row.sourceMessageRole || row.sourceMessageId || row.sourceTurnId || row.chunkGroupId);
}
