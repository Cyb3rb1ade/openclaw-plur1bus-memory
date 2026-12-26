import { captureSourceFromProvenance } from "./categorize.js";
import { sessionChatRoute } from "./chat-route.js";
import { normalizeMemorySessionKey } from "./query-echo.js";

/** String columns for descriptive group message attribution. */
export const GROUP_SPEAKER_FIELDS = Object.freeze([
  "speakerName", "speakerId", "speakerKind", "groupTitle", "threadId", "replyToId",
]);

function label(value, maxLength) {
  if (typeof value !== "string") return "";
  const clean = Array.from(value.slice(0, 512).normalize("NFKC")
    .replace(/[^\p{L}\p{M}\p{N}@._-]+/gu, " ").trim())
    .slice(0, maxLength).join("").trimEnd();
  return /[\p{L}\p{N}]/u.test(clean) ? clean : "";
}

function identifier(value) {
  const text = Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  return /^[\p{L}\p{N}@._:+/-]{1,160}$/u.test(text) ? text : "";
}

function first(normalize, ...values) {
  for (const value of values) {
    const result = normalize(value);
    if (result) return result;
  }
  return "";
}

function kind(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return normalized === "human" || normalized === "bot" ? normalized : "";
}

function requesterOrigin(meta) {
  return meta.requesterOrigin ?? meta.requester_origin ?? {};
}

function requesterSessionKey(origin) {
  return normalizeMemorySessionKey(origin.sessionKey ?? origin.session_key);
}

function hasForeignProvenance(message, sessionKey) {
  return [message.provenance, message.inputProvenance, message.__openclaw?.provenance].some((provenance) => {
    const sourceKey = normalizeMemorySessionKey(provenance?.sourceSessionKey);
    return captureSourceFromProvenance(provenance) || (sourceKey && sourceKey !== sessionKey);
  });
}

function messageTransport(message) {
  const meta = message.__openclaw ?? message;
  const transport = meta.transport ?? {};
  return {
    messageId: first(identifier, transport.messageId, transport.message_id, meta.messageId, meta.message_id),
    replyToId: first(identifier, transport.replyToId, transport.reply_to_id, meta.replyToId, meta.reply_to_id,
      requesterOrigin(meta).replyToId),
    conversationRef: identifier(transport.conversationRef),
  };
}

function messageText(message) {
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";
  return message.content.filter(block => block?.type === "text" && typeof block.text === "string")
    .map(block => block.text).join("\n").trim();
}

function mentionPattern(value, prefix = "") {
  if (typeof value !== "string" || !value.trim()) return null;
  const escaped = value.trim().normalize("NFKC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = "\\p{L}\\p{M}\\p{N}_";
  const boundary = prefix ? word : word + "@";
  const start = prefix ? `(?:^\\s*/[${word}]+|^|[^${boundary}])` : `(?:^|[^${boundary}])`;
  const end = prefix ? `(?![${word}])` : `(?![${boundary}]|-[${word}])`;
  return new RegExp(`${start}${prefix || "@?"}${escaped}${end}`, "iu");
}

function knownGroupMessage(message, sessionKey, chatType, hints) {
  const meta = message.__openclaw ?? message;
  const origin = requesterOrigin(meta);
  const ownSession = requesterSessionKey(origin);
  if ((ownSession && sessionKey && ownSession !== sessionKey) || hasForeignProvenance(message, sessionKey)) return false;
  const kind = String(origin.chatType ?? origin.chat_type ?? meta.chatType ?? meta.chat_type
    ?? origin.chat?.type ?? meta.chat?.type ?? meta.channelContext?.chat?.type ?? "").trim().toLowerCase();
  const group = value => ["group", "supergroup", "channel"].includes(value);
  const direct = value => ["direct", "dm", "private"].includes(value);
  const targetSession = ownSession || sessionKey;
  const sessionKind = sessionChatRoute(targetSession).peerKind;
  if (direct(kind) || direct(chatType) || direct(sessionKind)) return false;
  return group(kind) || hints?.isGroup === true || group(chatType) || group(sessionKind);
}

/**
 * Classify original group messages before text rewriting or chunking.
 * @param {object[]} messages Transcript in chronological order.
 * @param {object} context Host session, agent names and optional per-message dispatch evidence.
 * @returns {Map<object, boolean>} Only messages with established group origin.
 */
export function groupAddressingByMessage(messages, { sessionKey = "", chatType = "", names = [], hostFacts, runStartedAt = 0 } = {}) {
  const addressing = new Map();
  const assistantIds = new Map();
  const namePatterns = names.map(name => mentionPattern(name)).filter(Boolean);
  const lastUser = messages.findLastIndex(message => message?.role === "user");
  const currentInbound = messages[lastUser];
  const inboundId = currentInbound && messageTransport(currentInbound).messageId;
  const answered = messages.slice(lastUser + 1).some(message => {
    if (message?.role !== "assistant" || message.display === false) return false;
    // The host can include history in agent_end. Do not treat an old answer
    // as part of this run. Allow for the host's delay in dispatching the hook.
    if (runStartedAt && Number.isFinite(message.timestamp) && message.timestamp < runStartedAt - 1_000) return false;
    const text = messageText(message);
    const { replyToId } = messageTransport(message);
    return text && !/^(?:NO_REPLY|HEARTBEAT_OK)$/iu.test(text) && (!replyToId || replyToId === inboundId);
  });
  for (const message of messages) {
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    const meta = message.__openclaw ?? message;
    const origin = requesterOrigin(meta);
    const { messageId, replyToId, conversationRef } = messageTransport(message);
    const hints = messageId ? hostFacts?.(messageId) : undefined;
    if (!knownGroupMessage(message, sessionKey, chatType, hints)) continue;
    if (message.role === "assistant") {
      if (messageId) assistantIds.set(messageId, conversationRef);
      addressing.set(message, true);
      continue;
    }
    const username = first(identifier, hints?.botUsername, meta.botUsername, meta.bot_username, meta.BotUsername,
      meta.transport?.botUsername, origin.botUsername);
    const usernamePattern = mentionPattern(username.replace(/^@/u, ""), "@");
    const text = messageText(message).normalize("NFKC");
    const mentioned = [meta, origin, meta.transport, hints].some(source =>
      source?.wasMentioned === true || source?.WasMentioned === true || source?.was_mentioned === true
      || source?.explicitlyMentionedBot === true || source?.ExplicitlyMentionedBot === true);
    const assistantConversation = assistantIds.get(replyToId);
    const repliesToAssistant = assistantConversation !== undefined
      && (!conversationRef || !assistantConversation || conversationRef === assistantConversation);
    addressing.set(message, mentioned || (message === currentInbound && answered)
      || hints?.replyToAgent === true || repliesToAssistant
      || usernamePattern?.test(text) === true || namePatterns.some(pattern => pattern.test(text)));
  }
  return addressing;
}


/**
 * Find the latest available title and thread in the exact capture session.
 * @param {object[]} messages Hook messages in transcript order.
 * @param {string} sessionKey Normalized capture session key.
 * @returns {{groupTitle: string, threadId: string}|null} Location fields supplied by matching messages.
 */
export function extractGroupSessionLocation(messages, sessionKey) {
  if (!sessionKey) return null;
  const location = { groupTitle: "", threadId: "" };
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    if (requesterSessionKey(requesterOrigin(message.__openclaw ?? message)) !== sessionKey
      || hasForeignProvenance(message, sessionKey)) continue;
    const fields = extractGroupSpeakerContext(message);
    if (!fields) continue;
    location.groupTitle ||= fields.groupTitle;
    location.threadId ||= fields.threadId;
    if (location.groupTitle && location.threadId) break;
  }
  return location.groupTitle || location.threadId ? location : null;
}

/**
 * Read message attribution and fill missing location fields from the same session.
 * @param {object} message Host user or assistant message.
 * @param {{id?: string, name?: string}} [agent] Agent identity for assistant messages.
 * @param {{sessionKey?: string, sessionLocation?: {groupTitle: string, threadId: string}|null}} [context] Location from this hook event.
 * @returns {object|null} Attribution fields, or null for a message explicitly from a direct chat.
 */
export function extractGroupSpeakerContext(message, agent = {}, { sessionKey, sessionLocation } = {}) {
  const meta = message.__openclaw ?? message;
  const origin = requesterOrigin(meta);
  const identity = meta.senderIdentity ?? meta.sender_identity ?? {};
  const sender = meta.sender ?? meta.from ?? meta.channelContext?.sender ?? {};
  const chat = origin.chat ?? meta.chat ?? meta.channelContext?.chat ?? {};
  const transport = meta.transport ?? {};
  const chatType = origin.chatType ?? origin.chat_type ?? meta.chatType ?? meta.chat_type ?? chat.type;
  if (["direct", "dm", "private"].includes(typeof chatType === "string" ? chatType.trim().toLowerCase() : "")) return null;

  const speakerLabel = (value) => label(value, 60);
  const assistant = message.role === "assistant";
  const fields = {
    speakerName: assistant ? speakerLabel(agent.name) : first(speakerLabel,
      meta.senderName, meta.sender_name, origin.senderName, origin.sender_name, sender.displayName, sender.name,
      meta.senderUsername, meta.sender_username, origin.senderUsername, origin.sender_username, sender.username, sender.handle),
    speakerId: assistant ? identifier(agent.id) : first(identifier,
      meta.senderId, meta.sender_id, origin.senderId, origin.sender_id, identity.id, sender.id,
      meta.userId, meta.user_id, meta.fromId, meta.from_id),
    speakerKind: assistant ? "bot" : first(kind, identity.senderKind, identity.sender_kind, meta.senderKind, meta.sender_kind, sender.kind),
    groupTitle: first((value) => label(value, 80), origin.groupChannel, origin.groupTitle, origin.group_title,
      meta.groupChannel, meta.groupTitle, meta.group_title, chat.title),
    threadId: first(identifier, transport.threadId, transport.thread_id, origin.messageThreadId, origin.message_thread_id,
      origin.threadId, origin.topicId, meta.threadId, meta.thread_id, meta.topicId, meta.topic_id),
    replyToId: messageTransport(message).replyToId,
  };
  if (sessionLocation && (!fields.groupTitle || !fields.threadId)) {
    const originKey = requesterSessionKey(origin);
    if ((!originKey || originKey === sessionKey) && !hasForeignProvenance(message, sessionKey)) {
      fields.groupTitle ||= sessionLocation.groupTitle;
      fields.threadId ||= sessionLocation.threadId;
    }
  }
  return fields;
}

/**
 * Decode the LanceDB text column and accept the native value used during capture.
 * @param {unknown} value Stored or in-memory address verdict.
 * @returns {boolean|null} The verdict, or null when it is unknown.
 */
export function readAddressedToAgent(value) {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return null;
}

/**
 * Read attribution without requiring the columns to exist on an older table.
 * @param {object} [row] Memory row or card.
 * @returns {object} Descriptive group fields, empty when absent.
 */
export function groupSpeakerFields(row) {
  return Object.fromEntries(GROUP_SPEAKER_FIELDS.map((field) => [field, row?.[field] ?? ""]));
}

/**
 * Format a prefix from sanitized group attribution. IDs stay in the row.
 * @param {object} row Memory row or capture attribution.
 * @returns {string} Prefix including the delimiter, or empty when no label is available.
 */
export function groupSpeakerPrefix(row) {
  const name = label(row?.speakerName, 60) || (row?.sourceMessageRole === "assistant" && row?.speakerKind === "bot" ? "Assistant" : "");
  const title = label(row?.groupTitle, 80);
  if (name && title) return `${name} in „${title}“: `;
  if (name) return `„${name}“: `;
  return title ? `In „${title}“: ` : "";
}

/**
 * Locate the end of a generated prefix in a row marked with a group embedding mode.
 * @param {string} text Stored group text.
 * @returns {number} Offset of the body, or 0 when the prefix is not in the generated format.
 */
export function groupSpeakerPrefixLength(text) {
  const delimiter = text.indexOf(": ");
  if (delimiter <= 0 || delimiter > 300) return 0;
  const prefix = text.slice(0, delimiter + 2);
  const match = /^(.*)„([^“]+)“: $/u.exec(prefix);
  if (!match) return 0;
  const [, lead, quoted] = match;
  let fields;
  if (!lead) fields = { speakerName: quoted };
  else if (lead === "In ") fields = { groupTitle: quoted };
  else if (lead.endsWith(" in ")) fields = { speakerName: lead.slice(0, -4), groupTitle: quoted };
  return fields && groupSpeakerPrefix(fields) === prefix ? prefix.length : 0;
}

function hasGroupEmbeddingMode(row) {
  return ["raw-group", "clean-v2-group", "clean-v2-group-nospeaker",
    "clean-v2-group-contextual", "clean-v2-group-contextual-nospeaker"].includes(row?.embeddingTextMode);
}

/**
 * Partition duplicate and merge checks by descriptive group source.
 * @param {object} row Memory row or capture attribution with its origin and role.
 * @returns {string} Group source key, or an empty string for unattributed rows.
 */
export function groupSpeakerKey(row) {
  if (row?.origin !== "group") return "";
  if (!GROUP_SPEAKER_FIELDS.some((field) => row[field])) {
    return hasGroupEmbeddingMode(row) && row.id ? JSON.stringify(["unknown", row.id]) : "";
  }
  const speaker = row.speakerId ? ["id", row.speakerId] : ["name", row.speakerName || ""];
  return JSON.stringify([row.sourceMessageRole || "", speaker, row.sessionKey || row.groupTitle || "", row.threadId || ""]);
}

/**
 * Compare the content of attributed chunks independently of their repeated header.
 * @param {object} row Memory row or projected recall entry.
 * @param {{allowEmbeddingModeFallback?: boolean}} [options] Whether a group embedding mode can identify a header without attribution labels.
 * @returns {string} Text with a matching group prefix removed.
 */
export function groupSpeakerBody(row, { allowEmbeddingModeFallback = true } = {}) {
  const text = typeof row?.text === "string" ? row.text : "";
  if (row?.origin !== "group") return text;
  const prefix = groupSpeakerPrefix(row);
  if (prefix) return text.startsWith(prefix) ? text.slice(prefix.length) : text;
  return allowEmbeddingModeFallback && hasGroupEmbeddingMode(row) ? text.slice(groupSpeakerPrefixLength(text)) : text;
}
