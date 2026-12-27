/** Mirror routing.normalizeOptionalAccountId in the synchronous cron planner. */
export function hostAccountId(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  // Valid ids, including those ending in a dash, bypass slug conversion.
  const id = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw) ? raw
    : raw.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return id && !["__proto__", "constructor", "prototype"].includes(id) ? id : null;
}

export const PEER_KINDS = Object.freeze(["direct", "dm", "group", "channel"]);
const isDirect = kind => kind === "direct" || kind === "dm";
const isGroup = kind => kind === "group" || kind === "channel";

// Peers with colons of their own, in the forms the host's channels write into session keys.
// Bound to the channel: any other extra segment may be a suffix that names a different session.
const MATRIX_SERVER = String.raw`(?!(?:heartbeat|active-memory)(?::|$))(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d+)?$`;
const TARGET_PEERS = { direct: /^dm:[^:]+$/i, group: /^(?:channel|group|thread):[^:]+$/i };
const COLON_PEERS = {
  // An account "direct" before a plain peer must not become a peer "direct:<name>".
  a2a: { direct: /^(?!(?:direct|dm):)[^:]+:(?!heartbeat$)[^:]+$/i },
  buzz: { group: /^buzz:[^:]+$/i },
  clickclack: TARGET_PEERS,
  feishu: { direct: /^comment-doc:[^:]+:[^:]+$/i, group: /^[^:]+(?::topic:[^:]+)?:sender:[^:]+$/i },
  matrix: { direct: new RegExp("^@[^:]+:" + MATRIX_SERVER, "i"), group: new RegExp("^[!#][^:]+:" + MATRIX_SERVER, "i") },
  msteams: { direct: /^\d+:[^:@]+$/, group: /^\d+:[^:]+@thread\.[a-z0-9]+$/i },
  "qa-channel": TARGET_PEERS,
  signal: { direct: /^uuid:[^:]+$/i },
  slack: { direct: /^team:[^:]+:user:[^:]+$/i, group: /^team:[^:]+:channel:[^:]+$/i },
  tlon: { group: /^club:[^:]+$/i },
};
// dmScope=per-peer drops the channel. Only peers that name their own form are readable then.
const PER_PEER_CHANNELS = ["matrix", "signal", "slack", "clickclack", "qa-channel"];

/** Index at which a peer with colons starts, or 0. A target such as "dm:<id>" may look like account and kind. */
function colonPeerStart(parts, host) {
  if (isDirect(parts[0])) {
    const peer = parts.slice(1).join(":");
    return PER_PEER_CHANNELS.some(channel => COLON_PEERS[channel].direct.test(peer)) ? 1 : 0;
  }
  const forms = COLON_PEERS[parts[0].toLowerCase()];
  for (const kindAt of forms ? [2, 1] : []) {
    const kind = parts[kindAt];
    const form = isDirect(kind) ? forms.direct : isGroup(kind) && !(host && kindAt === 2) ? forms.group : null;
    if (form?.test(parts.slice(kindAt + 1).join(":"))) return kindAt + 1;
  }
  return 0;
}

const isTopic = marker => marker === "topic" || marker === "direct-topic";

function route(provider, accountId, rawKind, peerId, threadId = "", inferredNonDirect = false) {
  if (peerId !== peerId.trim()) return null;
  const peerKind = rawKind === "dm" ? "direct" : rawKind;
  if (provider === "telegram" && peerKind === "direct" && /^-\d+$/.test(peerId)) return null;
  return { provider, accountId, rawKind, peerKind, peerId, threadId, inferredNonDirect };
}

/** A compound Telegram DM thread is scoped to the same peer. */
export function canonicalTelegramDirectThread(provider, kind, peerId, threadId, label = "threadId") {
  if (provider !== "telegram" || kind !== "direct" || !threadId?.includes(":")) return threadId;
  const [parent, thread, extra] = threadId.split(":");
  if (parent !== peerId || !thread || extra !== undefined) throw new Error("conflicting " + label);
  return thread;
}

/**
 * Decode a session without rewriting the original key or peer spelling.
 * Host routes use SDK framing and account/channel normalization. Read-only
 * views also understand stored group keys and accountless chat projections.
 */
export function parseSessionRoute(key, host = null) {
  if (typeof key !== "string" || !key || /[\u0000-\u001f\u007f]/.test(key)) return null;
  const scoped = /^agent:([^:]+):(.+)$/i.exec(key);
  const parsed = host ? host.parseAgentSessionKey(key) : { agentId: scoped?.[1] ?? "", rest: scoped?.[2] ?? key };
  if (!parsed?.rest || (host && !parsed.agentId)) return null;
  const { agentId, rest } = parsed;
  const parts = rest.split(":");
  // An account named "thread" precedes a complete DM. Never send that
  // account segment to the host's lastIndexOf-based suffix parser.
  const accountDm = isDirect(parts[2]) && parts.length >= 4;
  const storedGroup = !host && parts.length >= 4 && ["group", "channel", "supergroup"].includes(parts[2]);
  const threadAt = parts.lastIndexOf("thread", parts.length - 2);
  const hasThread = threadAt > 0 && threadAt < parts.length - 1 && !((accountDm || storedGroup) && threadAt === 1);
  let threadId = "";
  if (hasThread) {
    const suffix = parts.splice(threadAt);
    if (suffix.some(part => !part)) return null;
    threadId = suffix.slice(1).join(":");
    if (host) {
      const split = host.parseThreadSessionSuffix(rest);
      if (split?.baseSessionKey !== parts.join(":") || split.threadId !== threadId) return null;
    }
  }
  let topic = "", marker = "";
  if (parts.length >= 5 && isTopic(parts.at(-2))) {
    topic = parts.pop();
    marker = parts.pop();
    if (!topic) return null;
  }
  const peerAt = colonPeerStart(parts, host);
  if (peerAt) parts.splice(peerAt, parts.length, parts.slice(peerAt).join(":"));
  if (parts.some((part, i) => !part && (host || !accountDm || i !== 1))) return null;
  let provider = "", accountId = "", rawKind = "", peerId = "";
  if (parts.length === 1 && parts[0] === "main") {
    // The host may supply the direct peer separately under dmScope=main.
  } else if (parts.length === 2 && isDirect(parts[0])) {
    [rawKind, peerId] = parts;
  } else {
    if (parts.length < 3 || isDirect(parts[0])) return null;
    provider = host ? host.normalizeMessageChannel(parts[0]) : parts[0];
    const topicForm = provider === "telegram" || (provider === "feishu" && marker === "topic" && parts.at(-2) === "group");
    if (!provider || (topic && !topicForm)) return null;
    if (parts.length === 4 && (accountDm || storedGroup)) {
      accountId = host ? host.normalizeOptionalAccountId(parts[1]) : parts[1];
      if (host && !accountId) return null;
      [, , rawKind, peerId] = parts;
    } else if (parts.length === 3 && (PEER_KINDS.includes(parts[1]) || (!host && parts[1] === "supergroup"))) {
      [, rawKind, peerId] = parts;
    } else return null;
  }
  if (provider === "telegram" && isDirect(rawKind) && /^-\d+$/.test(peerId) && host) throw new Error("invalid Telegram direct peer");
  try { threadId = canonicalTelegramDirectThread(provider, isDirect(rawKind) ? "direct" : rawKind, peerId, threadId); }
  catch (error) { if (host) throw error; return null; }
  if (topic && threadId && topic !== threadId) return null;
  const facts = route(provider, accountId, rawKind, peerId, topic || threadId);
  if (!facts) return null;
  const suffix = rest.slice(parts.join(":").length);
  return { ...facts, agentId, rest, suffix, baseSessionKey: key.slice(0, key.length - suffix.length) };
}

/** Lowercase comparison view. Missing or malformed routes never prove a direct chat. */
export function sessionChatRoute(sessionKey) {
  const parsed = parseSessionRoute(typeof sessionKey === "string" ? sessionKey.trim().toLowerCase() : "");
  const { provider, accountId, peerKind, peerId } = parsed ?? {};
  if (!provider || !PEER_KINDS.includes(peerKind)) return { ...parsed, kind: "unknown", chatKey: "" };
  const chatKey = peerKind === "direct" ? [provider, accountId, "direct", peerId].join(":") : [provider, peerKind, peerId].join(":");
  return { ...parsed, kind: peerKind, chatKey };
}

/** An unresolved chat must never inherit the privileges of a chatless session. */
export function unresolvedChatRoute(sessionKey) {
  if (typeof sessionKey !== "string" || !/(?:^|:)(?:direct|dm|group|supergroup|channel)(?::|$)/i.test(sessionKey)) return false;
  const route = sessionChatRoute(sessionKey);
  // A valid per-peer DM has no provider to bind. It cannot prove a chat,
  // but it must not be reclassified as a malformed group either.
  return !route.chatKey && !(!route.provider && route.peerKind === "direct");
}

/**
 * The direct chat a host run with a session of its own reads for: "<chat>:heartbeat" or
 * "<chat>:active-memory:<hash>". Only for the origin rules, the run proves neither that chat nor a sender.
 * @param {string} sessionKey
 * @returns {string} Session key of the direct chat, "" for a run of a group and any other suffix.
 */
export function directRunParent(sessionKey) {
  const parent = String(sessionKey ?? "").trim().replace(/(?::heartbeat|:active-memory:[0-9a-f]{12})+$/i, "");
  return sessionChatRoute(parent).peerKind === "direct" ? parent : "";
}

/** Preserve the public two-field projection used by recall and stored chat keys. */
export function chatContextFromSessionKey(sessionKey) {
  const { kind, chatKey } = sessionChatRoute(sessionKey);
  return { kind, chatKey };
}

/** Decode a target in its actual input syntax. Outbound aliases never establish inbound proof. */
export function parseDeliveryRoute(value, { provider = "", source = "command", normalize = text => text, concrete = text => text, strict = false } = {}) {
  if (typeof value !== "string" || !value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (source === "outbound" && provider === "discord") {
    const match = /^(?:(?:discord:)?user:|discord:|@)([0-9]+)$/i.exec(value) ?? /^<@!?(\d+)>$/.exec(value);
    return match ? route(provider, "", "direct", match[1]) : null;
  }
  if (source === "outbound" && provider === "telegram") {
    if (/\s/.test(value)) return null;
    let target = value.replace(/^(?:telegram|tg):/i, "");
    const group = /^group:/i.test(target);
    target = concrete(target.replace(/^group:/i, ""));
    if (!target) return null;
    const url = /^(?:(?:https?:\/\/)?(?:www\.)?)t\.me\/([a-z0-9_]{5,})(?:\/\d+)?$/i.exec(target);
    if (url) {
      if (!concrete(url[1])) return null;
      target = "@" + url[1];
    }
    const numeric = /^(-?\d+)(?:(?::(?:direct-topic|topic):|:)(\d+))?$/i.exec(target);
    if (!numeric) {
      if (!/^@?[a-z0-9_]{5,}$/i.test(target)) return null;
      const to = target.startsWith("@") ? target : "@" + target;
      return { ...route(provider, "", group ? "group" : "", to), to };
    }
    const [, id, threadId] = numeric;
    if (threadId && (!/^[1-9]\d*$/.test(threadId) || !Number.isSafeInteger(Number(threadId)))) return null;
    const negative = id.startsWith("-");
    if (/^-?0+$/.test(id) || (group && !negative)) return null;
    return { ...route(provider, "", negative ? "group" : "direct", id, threadId, negative && !group), to: target };
  }
  const parts = value.split(":");
  if (parts.some(part => !part)) return null;
  if (source === "callback") {
    if (provider === "telegram") {
      if (!/^[1-9]\d*$/.test(parts[0]) || !(parts.length === 1 ||
          (parts.length === 3 && isTopic(parts[1]) && /^\d+$/.test(parts[2])))) return null;
      return route(provider, "", "direct", parts[0], parts[2]);
    }
    if (parts.length !== 2 || !(isDirect(parts[0]) || (provider === "discord" && parts[0] === "user"))) return null;
    return route(provider, "", "direct", parts[1]);
  }
  if (source === "delivery" && parts.length === 1) {
    const negative = provider === "telegram" && /^-\d+$/.test(value);
    return route(provider, "", negative ? "group" : "", value, "", negative);
  }
  if (provider === "discord" && parts.length === 2 && ["channel", "user"].includes(parts[0])) {
    return route(provider, "", parts[0] === "user" ? "direct" : "channel", parts[1]);
  }
  const channel = normalize(parts.shift());
  if (!channel || (provider && channel !== provider)) return null;
  let threadId = "";
  if (channel === "telegram" && parts.length >= 3 && isTopic(parts.at(-2))) {
    threadId = parts.pop();
    parts.pop();
  }
  if (parts.length === 2 && PEER_KINDS.includes(parts[0])) {
    const target = route(channel, "", parts[0], parts[1], threadId);
    if (!target && strict) throw new Error("invalid Telegram direct peer");
    return target;
  }
  if (parts.length !== 1) return null;
  const negative = channel === "telegram" && /^-\d+$/.test(parts[0]);
  const kind = negative || (threadId && !/^\d+$/.test(parts[0])) ? "group" : "direct";
  return route(channel, "", kind, parts[0], threadId, negative);
}

/** The host folds the case of a peer in session keys. */
export const samePeer = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * The chat of a Slack or Mattermost command. From is "slack:U1", "slack:group:G1" or "slack:channel:C1",
 * To is "user:U1" or "channel:C1". Slack Enterprise writes "team:T1:channel:C1" as the peer, in both or
 * only in To. The To of a Slack slash command is "slash:<sender>". Null for any other form.
 * @returns {{provider: string, peerKind: string, peerId: string}|null}
 */
export function parseCommandRoute(provider, from, to) {
  if (!["slack", "mattermost"].includes(provider) || typeof from !== "string" || typeof to !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(from + to)) return null;
  const [, marker, peer = ""] = new RegExp(`^${provider}:(?:(channel|group):)?(.+)$`, "i").exec(from) ?? [];
  const target = marker ? "channel" : "user";
  const team = provider === "slack" ? `(?:team:[^:\\s]+:${target}:)?` : "";
  const idOf = text => new RegExp(`^${team}([^:\\s]+)$`, "i").exec(text)?.[1] ?? "";
  const id = idOf(peer);
  if (!id) return null;
  const chat = { provider, peerKind: marker?.toLowerCase() ?? "direct", peerId: peer };
  if (provider === "slack" && /^slash:/i.test(to)) return chat;
  const toPeer = /^team:/i.test(to) ? to : new RegExp(`^${target}:([^:]+)$`, "i").exec(to)?.[1] ?? "";
  if (!samePeer(idOf(toPeer), id) || (peer !== id && !samePeer(toPeer, peer))) return null;
  return { ...chat, peerId: toPeer === to ? to : peer };
}

/** Unknown keys with group markers can veto a direct action, never authorize one. */
export function hasGroupSessionHint(sessionKey) {
  const { peerKind } = sessionChatRoute(sessionKey);
  if (peerKind) return ["channel", "group", "supergroup"].includes(peerKind);
  return /:(?:group|channel|supergroup):/i.test(sessionKey || "");
}
