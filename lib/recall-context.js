/**
 * lib/recall-context.js — weighting recall hits by where they come from
 * (7.21.2, recall.contextWeighting).
 *
 * A memory from the chat the agent is answering in counts fully. Memories
 * from elsewhere (a direct chat shown in a group, group A in group B, group
 * knowledge in a direct chat, entries of unknown origin) are multiplied down,
 * not cut by a threshold: a very strong hit still makes it, weak ones do not.
 * At most `maxForeignPerBlock` foreign memories per block. Confidential
 * memories (lib/sensitivity.js) never leave their own chat; an unclassified
 * foreign memory counts as confidential. Only what is injected into a chat's
 * prompt (and the memory tools) is weighted; dreaming, skill mining,
 * consolidation and promotion still see everything.
 *
 * "The same chat" is the whole group or the whole direct chat (threads and
 * forum topics do not split it). Pure functions, never throw.
 */

import { chatContextFromSessionKey, directRunParent, hostAccountId, sessionChatRoute, unresolvedChatRoute } from "./chat-route.js";
export { chatContextFromSessionKey };
import { classifySensitivityByRules, COLUMN_VERDICT_TEXT_MAX, normalizeSensitivity, normalizeSensitivitySource, SENSITIVITY_LEVELS, UNMARKED_VERDICT_TEXT_MAX } from "./sensitivity.js";
import { isSuspectGroupInstruction, ownerIdSet } from "./group-safety.js";
import { groupSpeakerBody, readAddressedToAgent } from "./group-speaker-context.js";
import { agentOwners, isHostAgent } from "./featureModels.js";

/** Default multipliers per origin relation. */
export const CONTEXT_WEIGHT_DEFAULTS = Object.freeze({
  sameChat: 1,
  groupInDirect: 0.85,
  otherGroup: 0.5,
  unknown: 0.5,
  foreignDirect: 0.35,
});
export const CONTEXT_MAX_FOREIGN_DEFAULT = 5;
const UNADDRESSED_GROUP_DEFAULT = 0.8;

/**
 * Resolve recall.contextWeighting.
 *
 * @param {object|boolean|undefined} raw
 * @returns {{enabled: boolean, weights: typeof CONTEXT_WEIGHT_DEFAULTS, unaddressedGroup: number, maxForeignPerBlock: number, groupSafety: boolean, groupSafetyStrict: boolean}}
 */
export function resolveContextWeightingConfig(raw) {
  if (raw === false) return { enabled: false, weights: CONTEXT_WEIGHT_DEFAULTS, unaddressedGroup: 1, maxForeignPerBlock: CONTEXT_MAX_FOREIGN_DEFAULT, groupSafety: false, groupSafetyStrict: false };
  const cfg = raw && typeof raw === "object" ? raw : {};
  const weights = { ...CONTEXT_WEIGHT_DEFAULTS };
  for (const key of Object.keys(CONTEXT_WEIGHT_DEFAULTS)) {
    const value = Number(cfg.weights?.[key]);
    if (Number.isFinite(value) && value >= 0 && value <= 1) weights[key] = value;
  }
  const max = Number(cfg.maxForeignPerBlock);
  const unaddressed = cfg.unaddressedGroup;
  return {
    enabled: cfg.enabled !== false,
    weights: Object.freeze(weights),
    unaddressedGroup: Number.isFinite(unaddressed) && unaddressed >= 0 && unaddressed <= 1
      ? unaddressed : UNADDRESSED_GROUP_DEFAULT,
    maxForeignPerBlock: Number.isInteger(max) && max >= 0 && max <= 100 ? max : CONTEXT_MAX_FOREIGN_DEFAULT,
    // 7.21.14: statements of group members who are not the owner are marked
    // as quotations in the block (lib/group-safety.js).
    groupSafety: cfg.groupSafety !== false,
    // Opt-in: also withhold records that read like instructions to the
    // assistant. Word patterns miss rephrasings and match everyday sentences.
    groupSafetyStrict: cfg.groupSafety !== false && cfg.groupSafetyStrict === true,
  };
}

/**
 * Extra recall multiplier for a group user message with a negative address verdict.
 * @param {object} entry Memory row or recall projection.
 * @param {object} [config] Resolved context weighting settings.
 * @returns {number} Multiplier in [0, 1].
 */
export function groupAddressingWeight(entry, config) {
  if (!config?.enabled || readAddressedToAgent(entry?.addressedToAgent) !== false || entry.sourceMessageRole === "assistant") return 1;
  const { kind } = chatContextFromSessionKey(entry.sessionKey);
  if (kind === "direct" || (entry.origin !== "group" && kind !== "group" && kind !== "channel")) return 1;
  return config.unaddressedGroup ?? UNADDRESSED_GROUP_DEFAULT;
}

/** A direct key without a provider proves no chat, yet it names the person. */
function namesOtherPeer(sessionKey, request) {
  if (request?.kind !== "direct" || !request.chatKey) return false;
  const { peerKind, peerId } = sessionChatRoute(sessionKey);
  return peerKind === "direct" && Boolean(peerId) && !request.chatKey.endsWith(`:direct:${peerId}`);
}

/**
 * Where a memory comes from, relative to the requesting chat.
 *
 * @param {{sessionKey?: string, origin?: string}} entry
 * @param {{kind: string, chatKey: string, ownerDirect?: boolean}} request
 *   `ownerDirect`: a direct chat with the agent's owner whose sender is
 *   proved; legacy rows (origin "dm", no sessionKey) count as this chat.
 * @returns {"sameChat"|"groupInDirect"|"otherGroup"|"foreignDirect"|"unknown"}
 */
export function originRelation(entry, request) {
  const own = chatContextFromSessionKey(entry?.sessionKey);
  const origin = String(entry?.origin || "").toLowerCase();
  if (own.chatKey) {
    if (request?.chatKey && own.chatKey === request.chatKey) return "sameChat";
    if (own.kind === "direct") return "foreignDirect";
    return request?.kind === "direct" ? "groupInDirect" : "otherGroup";
  }
  // Ohne sessionKey (Altbestand vor 7.20.10, Neo): nur die Herkunftsspalte.
  // A key that names an unreadable chat proves another chat. A session
  // without a chat (main, webchat, cron) does not.
  if (origin === "dm" && (unresolvedChatRoute(entry?.sessionKey) || namesOtherPeer(entry?.sessionKey, request))) return "foreignDirect";
  if (origin === "dm" && request?.kind === "direct" && request?.ownerDirect === true) return "sameChat";
  if (origin === "dm" && (request?.kind === "group" || request?.kind === "channel")) return "foreignDirect";
  if (origin === "group" && request?.kind === "direct") return "groupInDirect";
  return "unknown";
}

/** Holds the stored records a joined entry was made of. A symbol, because no database row and no JSON can carry one. */
export const MERGED_RECORDS = Symbol("plur1bus.mergedRecords");

/** The whole text a verdict has to cover, without the group header. "" when the entry carries none. */
export function sensitivityText(entry) {
  return groupSpeakerBody({ ...entry, text: String(entry?.text || entry?.statement || "") });
}

/** Whether a model that reads `max` characters saw all of `text`. An entry without its text proves nothing. */
const sawWholeText = (text, max) => text !== "" && text.length <= max;

/** The strictest level of the joined records, classified only if each of them is, by a model only if each of them was. */
function joinedSensitivity(records, lookup) {
  const verdicts = records.map((record) => effectiveSensitivity(record, lookup));
  const confidential = verdicts.filter(({ sensitivity }) => sensitivity === "confidential");
  if (confidential.length > 0) return confidential.find(({ lost, partial }) => !lost && !partial) ?? confidential[0];
  const partial = verdicts.some((verdict) => verdict.partial) ? { partial: true } : {};
  if (verdicts.some(({ sensitivity }) => !sensitivity)) return { sensitivity: "", source: "", ...partial };
  return {
    sensitivity: SENSITIVITY_LEVELS[Math.max(...verdicts.map(({ sensitivity }) => SENSITIVITY_LEVELS.indexOf(sensitivity)))],
    source: verdicts.every(({ source }) => source === "llm") ? "llm" : "rules",
    ...partial,
  };
}

/**
 * The effective sensitivity of a memory: an LLM verdict (sidecar or column)
 * wins over the rules; nothing = "" (not classified). Of two LLM verdicts
 * "confidential" wins, whichever came first. A verdict milder than
 * "confidential" that covers only the start of the text does not count. The
 * entry therefore has to carry its full text. An entry joined from several
 * records (MERGED_RECORDS) is as sensitive as the strictest of them.
 *
 * @param {object} entry
 * @param {(id: string, coveredUntil?: number) => ({sensitivity?: string, source?: string, lost?: true, order?: number, full?: boolean}|null)} [lookup] sidecar verdicts
 * @returns {{sensitivity: string, source: string, lost?: true, partial?: true}} `lost`: the verdict was damaged on disk,
 *   or the row was made from a memory whose verdict was missing (synthesisSensitivity),
 *   `partial`: a verdict about the start of the text was left out, the memory has to be judged again
 */
export function effectiveSensitivity(entry, lookup = null) {
  if (entry?.[MERGED_RECORDS]) return joinedSensitivity(entry[MERGED_RECORDS], lookup);
  const side = typeof lookup === "function" && entry?.id ? lookup(String(entry.id)) : null;
  const level = normalizeSensitivity(entry?.sensitivity);
  const source = level ? normalizeSensitivitySource(entry?.sensitivitySource) || "rules" : "";
  // The two models never see each other's answer, so the order of the answers proves nothing.
  if (level === "confidential" && source === "llm") return { sensitivity: level, source };
  // A verdict arriving during or after the insert still protects a
  // synthesis, including after restart. Only "confidential" is inherited; a
  // milder parent verdict is no LLM classification of the replacement itself.
  // The same holds for a shared copy and its original (sourceMemoryId).
  const merged = Boolean(entry?.mergedFrom && entry.mergedFrom !== "[]");
  if (lookup && (merged || entry?.sourceMemoryId)) {
    let parents = [];
    if (merged) { try { parents = JSON.parse(entry.mergedFrom); } catch { parents = null; } }
    // The text contains the parents. Its own verdict replaces one that was
    // lost before it, because the parents never come up again themselves.
    const verdicts = Array.isArray(parents) && [entry.sourceMemoryId, ...parents]
      .filter(id => id && typeof id === "string" && !id.startsWith("valid-time:")).map(id => lookup(id, side?.order))
      .filter(verdict => verdict?.sensitivity === "confidential");
    if (!verdicts) return { sensitivity: "confidential", source: "rules" };
    if (verdicts.some(verdict => !verdict.lost)) return { sensitivity: "confidential", source: "llm" };
    if (verdicts.length) return { sensitivity: "confidential", source: "rules", lost: true };
  }
  const sideLevel = normalizeSensitivity(side?.sensitivity);
  if (sideLevel === "confidential" || (sideLevel && (side.full === true || sawWholeText(sensitivityText(entry), UNMARKED_VERDICT_TEXT_MAX)))) {
    return { sensitivity: sideLevel, source: normalizeSensitivitySource(side?.source) || "llm", ...(side.lost ? { lost: true } : {}) };
  }
  const partial = sideLevel ? { partial: true } : {};
  if (source === "llm" && level !== "confidential") {
    const text = String(entry.text || entry.statement || "");
    // The verdict replaced the one of the rules in the row, so ask them again.
    if (!sawWholeText(text, COLUMN_VERDICT_TEXT_MAX)) return { ...(text ? { sensitivity: classifySensitivityByRules(text).sensitivity, source: "rules" } : { sensitivity: "", source: "" }), partial: true };
  }
  // Assumed when the row was written, by no model and no rule. Only a verdict of its own ends that.
  if (level === "confidential" && entry.sensitivitySource === "") return { sensitivity: level, source, lost: true };
  return { sensitivity: level, source, ...partial };
}

/**
 * Apply origin weighting, the confidentiality filter and the foreign cap to
 * a ranked list. Returns the new list (stable within equal scores) and the
 * counters for log and trace.
 *
 * @param {Array<{entry: object, score?: number, rerankScore?: number, weightedScore?: number}>} results
 * @param {object} args
 * @param {{kind: string, chatKey: string, ownerDirect?: boolean}} args.request
 * @param {ReturnType<typeof resolveContextWeightingConfig>} args.config
 * @param {(id: string) => object|null} [args.sensitivityLookup]
 * @param {(entry: object) => void} [args.enqueueClassification] called for a
 *   foreign candidate in a group that has no LLM verdict yet (not shown now)
 * @param {number} [args.limit] apply the foreign cap within the first `limit` places
 * @returns {{results: Array, counts: {same: number, foreignPassed: number, downweighted: number, filteredConfidential: number, filteredSuspect: number, queued: number, capped: number}}}
 */
export function applyContextWeighting(results, { request, config, sensitivityLookup = null, enqueueClassification = null, limit = Infinity } = {}) {
  const counts = { same: 0, foreignPassed: 0, downweighted: 0, filteredConfidential: 0, filteredSuspect: 0, queued: 0, capped: 0 };
  if (!config?.enabled || !Array.isArray(results) || results.length === 0 || !request) return { results: results || [], counts };
  const inGroup = request.kind === "group" || request.kind === "channel";
  const ownerIds = config.groupSafetyStrict === true ? ownerIdSet(request.ownerPeerIds) : null;
  // Withheld only until it is judged (again). A level the rules gave is enough outside groups.
  const awaitsVerdict = ({ sensitivity, source, lost, partial }) => (!sensitivity || sensitivity === "confidential"
    ? lost || partial || (inGroup && !sensitivity)
    : inGroup && source !== "llm");
  // A joined text belongs to no stored memory: ask about the records it was made of.
  const toJudge = (entry) => entry?.[MERGED_RECORDS]?.filter((record) => {
    try { return awaitsVerdict(effectiveSensitivity(record, sensitivityLookup)); }
    catch { return true; }
  }) ?? [entry];
  const queue = (entry) => {
    if (typeof enqueueClassification !== "function") return;
    for (const waiting of toJudge(entry)) {
      try { enqueueClassification(waiting); counts.queued++; } catch { /* best-effort */ }
    }
  };
  const weighed = [];
  for (const [position, r] of results.entries()) {
    // 7.21.14, groupSafetyStrict only: a group message of someone who is not
    // the owner and reads like an instruction to the assistant is withheld.
    if (ownerIds && isSuspectGroupInstruction(r?.entry, ownerIds)) { counts.filteredSuspect++; continue; }
    const relation = originRelation(r?.entry, request);
    const addressWeight = groupAddressingWeight(r?.entry, config)
      * (relation === "sameChat" ? (config.weights?.sameChat ?? 1) : 1);
    const base = Number.isFinite(r?.weightedScore) ? r.weightedScore : Number.isFinite(r?.rerankScore) ? r.rerankScore : r?.score;
    if (relation === "sameChat") {
      counts.same++;
      if (addressWeight < 1) counts.downweighted++;
      const item = { ...r, contextRelation: relation, contextWeight: addressWeight };
      if (addressWeight < 1 && Number.isFinite(base)) item.weightedScore = base * addressWeight;
      weighed.push({ r: item, position, foreign: false });
      continue;
    }
    let verdict;
    try { verdict = effectiveSensitivity(r?.entry, sensitivityLookup); }
    catch {
      // The file is unreadable. Then nothing can be queued either.
      counts.filteredConfidential++;
      queue(r?.entry);
      continue;
    }
    const { sensitivity } = verdict;
    // Unklassifiziert und fremd zählt als vertraulich.
    if (!sensitivity || sensitivity === "confidential") {
      counts.filteredConfidential++;
      if (awaitsVerdict(verdict)) queue(r.entry);
      continue;
    }
    // In Gruppen: fremd ohne LLM-Urteil beim ersten Mal nicht zeigen, sondern einstufen lassen.
    if (awaitsVerdict(verdict)) {
      counts.filteredConfidential++;
      queue(r.entry);
      continue;
    }
    const weight = (config.weights[relation] ?? config.weights.unknown) * addressWeight;
    if (weight < 1) counts.downweighted++;
    weighed.push({
      r: { ...r, contextRelation: relation, contextWeight: weight, weightedScore: Number.isFinite(base) ? base * weight : base },
      position,
      foreign: true,
    });
  }
  const score = (item) => {
    const v = item.r.weightedScore ?? item.r.rerankScore ?? item.r.score;
    return Number.isFinite(v) ? v : Number.NEGATIVE_INFINITY;
  };
  weighed.sort((a, b) => (score(b) - score(a)) || (a.position - b.position));
  const out = [];
  let foreignTaken = 0;
  for (const item of weighed) {
    if (item.foreign && out.length < limit) {
      if (foreignTaken >= config.maxForeignPerBlock) { counts.capped++; continue; }
      foreignTaken++;
      counts.foreignPassed++;
    }
    out.push(item.r);
  }
  return { results: out, counts };
}

/**
 * The withholding half of the origin rules as a check on single rows. The
 * recall asks it together with the ACL, so a withheld row is gone before
 * anything is ranked, merged or cut, and can neither take a place nor suppress
 * a row that may be shown. Weights and the foreign limit need the ranked list
 * (applyContextWeighting).
 *
 * @param {object|null} policy buildContextPolicy result
 * @returns {{withholds: (entry: object) => boolean, admits: (entry: object) => boolean, queueClassification: (limit: number) => void, counts: {filteredConfidential: number, filteredSuspect: number, queued: number}}|null}
 *   `admits` is the check for rows that passed every other one: it also counts
 *   each withheld row once and remembers those without a verdict.
 *   `queueClassification` queues the first `limit` of these.
 */
export function createOriginGate(policy) {
  if (!policy?.config?.enabled || !policy.request) return null;
  const counts = { filteredConfidential: 0, filteredSuspect: 0, queued: 0 };
  const seen = new Set();
  const waiting = [];
  const config = { ...policy.config, maxForeignPerBlock: Infinity };
  const judge = (entry, enqueueClassification = null) => applyContextWeighting([{ entry, score: 1 }], { ...policy, config, enqueueClassification });
  return {
    counts,
    withholds: (entry) => judge(entry).results.length === 0,
    admits(entry) {
      const found = judge(entry, (unjudged) => { if (!seen.has(unjudged?.id)) waiting.push(unjudged); });
      if (found.results.length > 0) return true;
      if (!seen.has(entry?.id)) {
        seen.add(entry?.id);
        counts.filteredConfidential += found.counts.filteredConfidential;
        counts.filteredSuspect += found.counts.filteredSuspect;
      }
      return false;
    },
    queueClassification(limit) {
      if (typeof policy.enqueueClassification !== "function") return;
      for (const entry of waiting.splice(0).slice(0, limit)) {
        try { policy.enqueueClassification(entry); counts.queued++; } catch { /* best-effort */ }
      }
    },
  };
}

const PHONE = /^\+\d+$/;
const DIGITS = /^\d+$/;
/**
 * How the channels of the host (2026.12.18) name a person. Every field is optional, and a channel without
 * an entry (buzz, qa-channel) follows the general rule: `allowFrom`, the bare id or `<channel>:<id>`, and the
 * peer of a direct chat is the person.
 * - `layers`: whose settings count for an account, the first one first, unless it is the account (`own`) and then the
 *   channel. `shared` is `accounts.default`. The list of the wrong layer would make the wrong person the owner.
 * - `allow`: where the allowlist for direct chats stands, unless in `allowFrom`. `at` reads the layers.
 * - `prefix`, `mention`: spellings the host accepts besides the bare id. `canon` turns the rest into the id it sends.
 * - `id`: what an id looks like. Anything else is a name, which others can take, so it matches nobody.
 * - `group`: a group or room, which names nobody.
 * - `alsoNamedBy`: a shorter id that names the same sender.
 * - `peerOf`, `room`: the direct peer is not the person but this part of the sender id, or a room.
 * - `sent`: the peer, which session keys write in lower case, as the sender id of the host. "" if that is open.
 */
const OWNER_CHANNELS = {
  __proto__: null,
  clickclack: { prefix: /^(?:(?:clickclack|cc):)?(?:dm:)?/ },
  discord: { prefix: /^(?:discord|user):/, mention: /^<@!?(\d+)>$/, id: DIGITS },
  feishu: { prefix: /^(?:(?:feishu|lark):)*(?:(?:user|dm|open_id):)?/, group: /^oc_/, sent: (id) => /^ou_[0-9a-f]+$/.test(id) ? id : "" },
  googlechat: {
    prefix: /^(?:(?:googlechat|google-chat|gchat):)?(?:user:)?(?:users\/)?/, canon: (id) => `users/${id}`,
    id: /^users\/[^@/]+$/, group: /^spaces\//, room: /^spaces\//,
    layers: ({ own, shared, channel }) => [own, channel, shared],
  },
  imessage: { prefix: /^(?:(?:imessage|sms|auto):)+/, canon: phoneId },
  irc: {
    prefix: /^(?:irc:)?(?:user:)?/, id: /^[^\s:!@]+(?:![^\s@]+)?@\S+$/, group: /^[#&]/,
    alsoNamedBy: (id) => id.replace(/![^@]*/, ""), peerOf: (id) => id.split(/[!@]/)[0],
  },
  line: { prefix: /^line:(?:user:)?/, group: /^[cr][0-9a-f]{32}$/, sent: (id) => id.replace(/^u/, "U") },
  matrix: { allow: (at) => at((c) => c?.dm?.allowFrom), prefix: /^(?:matrix|user):/, id: /^@[^:]+:./ },
  mattermost: { prefix: /^(?:mattermost|user):/, sent: (id) => id },
  msteams: { prefix: /^(?:(?:msteams|teams):)?(?:user:)?/, sent: (id) => /^[0-9a-f-]{16,}$/.test(id) ? id : "" },
  "nextcloud-talk": { prefix: /^(?:(?:nextcloud-talk|nc-talk|nc):)?/, canon: (id) => id.includes("/") ? id : `users/${id}` },
  nostr: { layers: ({ channel }) => [channel], id: /^[0-9a-f]{64}$/, sent: (id) => id },
  signal: { canon: (id) => SIGNAL_UUID.test(id) ? `uuid:${id}` : phoneId(id), id: /^(?:\+\d+|uuid:.+)$/, sent: (id) => id },
  slack: {
    prefix: /^(?:slack|user):/, mention: /^<@([a-z0-9_]+)>$/, id: /^(?:team:[^:]+:user:)?[ubw][a-z0-9]+$/,
    // Enterprise sessions name the workspace. The host accepts a bare user id in each of them, a qualified one only in its own.
    alsoNamedBy: (id) => id.replace(/^team:[^:]+:user:/, ""), sent: (id) => id.replace(/^team:[^:]+:user:/, "").toUpperCase(),
  },
  sms: {
    // Only the default account reads the environment.
    allow: (at, { account }) => commaList(at((c) => c?.allowFrom) ?? (account === "default" ? process.env.SMS_ALLOWED_USERS : null)),
    prefix: /^(?:sms|twilio-sms):/, canon: phoneId, id: PHONE,
  },
  "synology-chat": { allow: (at) => commaList(at((c) => c?.allowedUserIds) ?? process.env.SYNOLOGY_ALLOWED_USER_IDS), id: DIGITS },
  telegram: {
    // `*` at the account opens nothing as long as the channel names somebody.
    allow: (at, { own, channel }) => {
      const isOpen = (entry) => String(entry).trim() === "*";
      const some = (list, test) => Array.isArray(list) && list.some(test);
      if (!some(own?.allowFrom, isOpen) || !some(channel?.allowFrom, (entry) => String(entry).trim() && !isOpen(entry))) return at((c) => c?.allowFrom);
      const named = own.allowFrom.filter((entry) => !isOpen(entry));
      return named.length > 0 ? named : channel.allowFrom;
    },
    prefix: /^(?:telegram|tg):/, id: DIGITS,
  },
  // The owner may always write and is not repeated in the allowlist.
  tlon: {
    layers: ({ account, own, channel }) => account === "default" ? [channel] : [own, channel],
    allow: (at) => { const ship = at((c) => c?.ownerShip); return ship ? [ship] : at((c) => c?.dmAllowlist); },
    canon: (id) => id.startsWith("~") ? id : `~${id}`,
  },
  // Accounts inherit nothing. The default account stands on the channel if a user name does.
  twitch: { layers: ({ account, own, channel }) => [account === "default" && channel?.username ? channel : own], id: DIGITS },
  whatsapp: {
    layers: ({ own, shared, channel }) => [own, shared, channel],
    canon: (id) => phoneId(/^(\d+)(?:(?::\d+)?@s\.whatsapp\.net|@c\.us)$/.exec(id)?.[1] ?? id), id: PHONE,
    group: /@(?:g\.us|newsletter|broadcast)$/,
  },
  x: { id: DIGITS },
  zalo: { prefix: /^(?:zalo|zl):/ },
  zalouser: { prefix: /^(?:zalouser|zlu):/ },
};
const SIGNAL_UUID = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32})$/;
/** Someone the operator named without an id. Never equal to a person, so nobody passes for the owner. */
const UNMATCHED_OWNER = "?";

function commaList(ids) {
  return typeof ids === "string" ? ids.split(",").filter((id) => id.trim()) : ids;
}

function phoneId(id) {
  return /^\+?[\d .()-]*\d[\d .()-]*$/.test(id) ? `+${id.replace(/\D/g, "")}` : id;
}

/**
 * An owner entry (`allowFrom`, `recall.contextWeighting.owners`), a sender or a session peer as the person id of this channel.
 *
 * @param {string} provider Channel of the chat.
 * @param {unknown} entry
 * @returns {string} "" if it names no single person here: a wildcard, an access group, a group, or an id of another
 *   channel. "?" if it names someone by a name this channel does not vouch for.
 */
export function ownerPeerId(provider, entry) {
  const channel = OWNER_CHANNELS[provider] ?? {};
  const text = String(entry ?? "").trim().toLowerCase();
  let id = channel.mention?.exec(text)?.[1] ?? text.replace(channel.prefix ?? "", "");
  if (id === text && id.startsWith(`${provider}:`)) id = id.slice(provider.length + 1);
  id = id.trim();
  if (!id || id === "*" || channel.group?.test(id)) return "";
  id = channel.canon?.(id) ?? id;
  // Only what the host writes as a direct peer of this channel can name a person there.
  const named = sessionChatRoute(`agent:main:${provider}:direct:${id}`).peerId === id;
  if (channel.id?.test(id) && (named || channel.peerOf)) return id;
  if (!named) return "";
  return channel.id ? UNMATCHED_OWNER : id;
}

/** Whether an owner entry, as ownerPeerId returns it, is this person. */
function isOwnerPeer(provider, owner, person) {
  const id = ownerPeerId(provider, person);
  if (!owner || !id || id === UNMATCHED_OWNER) return false;
  return owner === id || owner === OWNER_CHANNELS[provider]?.alsoNamedBy?.(id);
}

/**
 * The sender id behind a direct peer, spelled as the host sends it with a message.
 *
 * @param {string} provider
 * @param {string} peerId From sessionChatRoute, in lower case.
 * @returns {string} "" if the spelling is not certain.
 */
export function directSenderId(provider, peerId) {
  return OWNER_CHANNELS[provider]?.sent?.(peerId) ?? (/[a-z]/.test(peerId) ? "" : peerId);
}

/**
 * Whether a configured owner list names a person on this channel.
 *
 * @param {unknown} owners List from `recall.contextWeighting.owners` (see agentOwners); anything but a list names nobody.
 * @param {string} provider Channel of the chat.
 * @param {string} person Sender id, or the peer of a direct chat.
 * @returns {boolean}
 */
export function ownersNamePeer(owners, provider, person) {
  return Array.isArray(owners) && owners.some((value) => isOwnerPeer(provider, ownerPeerId(provider, value), person));
}

function resolveSingleAccountOwner(channel, provider, rawAccount) {
  const account = hostAccountId(rawAccount || "default");
  if (!account || channel?.enabled === false) return "";
  const keysOf = (id) => Object.keys(channel?.accounts ?? {}).filter((key) => hostAccountId(key) === id);
  const matches = keysOf(account);
  if (matches.length > 1 || (provider === "discord" && matches.length && matches[0].trim().toLowerCase() !== account)) return "";
  // `own` can be missing: the host also runs accounts named only by a binding, `defaultAccount` or the environment.
  const own = matches.length ? channel.accounts[matches[0]] : null;
  const shared = channel?.accounts?.default ?? channel?.accounts?.[keysOf("default")[0] ?? "default"];
  const source = { account, own, shared, channel };
  const table = OWNER_CHANNELS[provider];
  const layers = table?.layers?.(source) ?? [own, channel];
  if (own?.enabled === false && layers.includes(own)) return "";
  const at = (read) => layers.reduce((found, cfg) => found ?? read(cfg), null);
  const allow = table?.allow ? table.allow(at, source) : at((c) => c?.allowFrom);
  if (!Array.isArray(allow) || allow.length !== 1) return "";
  return ownerPeerId(provider, allow[0]);
}

/**
 * The person a direct chat is with: the proved sender, if the host writes this session key for them. Without a
 * proved sender (a turn without an inbound message) the peer, unless `session.identityLinks` uses it for others.
 *
 * @returns {string} "" if the key and the sender do not belong together, or nobody is named.
 */
function directChatPerson({ provider, peerId }, { channel, userId }, hostConfig) {
  const table = OWNER_CHANNELS[provider];
  const linked = Object.entries(hostConfig?.session?.identityLinks ?? {})
    .flatMap(([name, ids]) => name.trim().toLowerCase() === peerId && Array.isArray(ids) ? ids : []);
  if (!userId) {
    const others = linked.map((id) => ownerPeerId(provider, id)).filter((id) => id && id !== ownerPeerId(provider, peerId));
    return others.length > 0 ? "" : peerId;
  }
  if (channel && channel.toLowerCase() !== provider) return "";
  const raw = String(userId).trim().toLowerCase();
  const sender = ownerPeerId(provider, raw);
  if (raw === peerId || isOwnerPeer(provider, sender, peerId)) return peerId;
  const isPeerOfSender = (peer) => isOwnerPeer(provider, sender, peer) || table?.peerOf?.(raw) === peer || table?.room?.test(peer);
  const names = [peerId, ...linked.map((id) => String(id ?? "").trim().toLowerCase().replace(`${provider}:`, ""))];
  return names.some(isPeerOfSender) ? userId : "";
}

/**
 * Whether a direct chat is with the agent's owner, for the legacy rule
 * (origin "dm" without sessionKey counts as this chat). Needs a proved sender
 * (`userPrincipal`), whose id decides if the host named it (`userId`). The owner comes from `recall.contextWeighting.owners`
 * (`{ "<agentId>": ["telegram:55500111", ...] }`) or, without that, from the
 * host's channel account allowlist when it names exactly one person.
 * 7.21.3: a background turn without an inbound message (heartbeat, cron,
 * subagent completion) in the owner's direct chat counts too, without a
 * proved sender; its reply goes to that chat only (user decision 25.11.).
 *
 * @param {{sessionKey?: string, channel?: string, accountId?: string, userId?: string, userPrincipal?: string, agentId?: string, owners?: object|null, hostConfig?: object|null, backgroundTurn?: boolean}} args
 *   `channel`, `userId`: only from a context that proved them, never from a hook's raw `senderId`.
 * @returns {boolean}
 */
export function isOwnerDirectChat({ sessionKey, channel: senderChannel, accountId, userId, userPrincipal, agentId, owners = null, hostConfig = null, backgroundTurn = false } = {}) {
  const provedSender = typeof userPrincipal === "string" && userPrincipal !== "";
  if (!provedSender && backgroundTurn !== true) return false;
  const chat = sessionChatRoute(sessionKey);
  if (chat.kind !== "direct") return false;
  const { provider, accountId: sessionAccount } = chat;
  const person = directChatPerson(chat, provedSender && !backgroundTurn ? { channel: senderChannel, userId } : {}, hostConfig);
  if (!person) return false;
  const configured = agentOwners(owners, agentId);
  if (Array.isArray(configured)) return ownersNamePeer(configured, provider, person);
  const channel = hostConfig?.channels?.[provider];
  if (!sessionAccount && !accountId && Object.keys(channel?.accounts ?? {}).some(key => hostAccountId(key) !== "default")) return false;
  return isOwnerPeer(provider, resolveSingleAccountOwner(channel, provider, sessionAccount || accountId || "default"), person);
}

/**
 * Check ownership only for a direct chat with its proved sender, or a separately
 * authorized senderless background turn. A configured main session can be shared.
 * @param {object} args Includes the resolved memory context and owner configuration.
 * @returns {boolean|null} Null if the chat or sender does not establish a direct peer.
 */
export function verifyOwnerDirectChat({ memoryCtx, sessionKey, agentId, owners, hostConfig, backgroundTurn = false }) {
  const chat = sessionChatRoute(sessionKey);
  if (chat.kind !== "direct" || ["group", "channel"].includes(memoryCtx?.chatKind)) return null;
  const configuredMainKey = hostConfig?.session?.mainKey;
  const mainKey = typeof configuredMainKey === "string" && configuredMainKey.trim() || "main";
  const mainSessionKey = `agent:${agentId}:${mainKey}`;
  if (chat.chatKey === chatContextFromSessionKey(mainSessionKey).chatKey) return null;
  const { channel, accountId, userId, userPrincipal } = memoryCtx ?? {};
  const senderInChat = Boolean(userPrincipal && userId && channel)
    && (!chat.accountId || accountId?.toLowerCase() === chat.accountId)
    && directChatPerson(chat, { channel, userId }, hostConfig) !== "";
  if (!senderInChat && !backgroundTurn) return null;
  return isOwnerDirectChat({ sessionKey, channel, accountId, userId, userPrincipal, agentId, owners, hostConfig, backgroundTurn });
}

/**
 * 7.21.14: The ids of the agent's owner on the channel of this chat, for the
 * group safety marks. Same sources as isOwnerDirectChat: the configured
 * `recall.contextWeighting.owners`, else the single entry of the channel
 * account's allowlist, as peer ids of this channel. Empty when no owner can be named.
 *
 * @param {{sessionKey?: string, accountId?: string, agentId?: string, owners?: object|null, hostConfig?: object|null}} args
 * @returns {string[]}
 */
export function ownerPeerIdsFor({ sessionKey, accountId, agentId, owners = null, hostConfig = null } = {}) {
  const configured = agentOwners(owners, agentId);
  const chat = sessionChatRoute(sessionKey);
  const { provider } = chat;
  // Without a channel no entry can be told to be of this chat, so no speaker counts as the owner.
  if (Array.isArray(configured)) return provider ? configured.map((value) => ownerPeerId(provider, value)).filter(Boolean) : [];
  if (!chat.chatKey || !provider) return [];
  const channel = hostConfig?.channels?.[provider];
  if (channel?.enabled === false) return [];
  const hasNamedAccounts = Object.keys(channel?.accounts ?? {}).some((key) => hostAccountId(key) !== "default");
  if (chat.kind === "direct") {
    const sessionAccount = chat.accountId;
    if (!sessionAccount && !accountId && hasNamedAccounts) return [];
    const owner = resolveSingleAccountOwner(channel, provider, sessionAccount || accountId || "default");
    return owner ? [owner] : [];
  }
  // A group key does not name its bot account. Prefer the proved account when
  // present; otherwise use the accounts the host binds to this agent on this channel.
  const rawAccount = typeof accountId === "string" && accountId.trim() ? accountId.trim() : "";
  if (rawAccount) {
    const owner = resolveSingleAccountOwner(channel, provider, rawAccount);
    return owner ? [owner] : [];
  }
  const providerBindings = (Array.isArray(hostConfig?.bindings) ? hostConfig.bindings : [])
    .filter((binding) => binding?.match?.channel === provider
      && typeof binding.match.accountId === "string" && binding.match.accountId.trim() !== "" && binding.match.accountId.trim() !== "*");
  const accounts = providerBindings
    .filter((binding) => isHostAgent(binding?.agentId, agentId))
    .map((binding) => binding.match.accountId);
  const out = new Set();
  for (const account of accounts) {
    const owner = resolveSingleAccountOwner(channel, provider, account);
    if (owner) out.add(owner);
  }
  if (out.size === 0 && accounts.length === 0 && !hasNamedAccounts && providerBindings.length === 0) {
    const owner = resolveSingleAccountOwner(channel, provider, "default");
    if (owner) out.add(owner);
  }
  return [...out];
}

const SUBAGENT_COMPLETION_TOOLS = new Set(["subagent_announce", "subagent_settle"]);

/**
 * 7.21.3: Whether the host marks this turn as a subagent completion
 * (`inputProvenance.kind` "inter_session" from subagent_announce or
 * subagent_settle). sessions_send stays out: its replies can go to the
 * sending session.
 *
 * @param {object} [event]
 * @param {object} [hookCtx]
 * @returns {boolean}
 */
export function isSubagentCompletionTurn(event = {}, hookCtx = {}) {
  const provenance = hookCtx?.inputProvenance || event?.inputProvenance;
  if (!provenance || typeof provenance !== "object") return false;
  const kind = String(provenance.kind ?? "").trim().toLowerCase();
  const tool = String(provenance.sourceTool ?? "").trim().toLowerCase();
  return kind === "inter_session" && SUBAGENT_COMPLETION_TOOLS.has(tool);
}

// Neo-Altbestand ohne sessionKey wird wie LanceDB-Altbestand mit
// Herkunft "dm" behandelt: im DM mit dem Besitzer derselbe Chat, in
// Gruppen fremde DM (stärkste Abwertung, LLM-Urteil nötig).
export function neoContextEntry(item = {}) {
  return {
    id: item.id,
    sessionKey: item.origin?.sessionKey || item.sessionKey || "",
    origin: typeof item.origin?.addressedToAgent === "boolean" ? "group"
      : item.origin?.sessionKey || item.sessionKey ? "" : "dm",
    addressedToAgent: item.origin?.addressedToAgent ?? item.addressedToAgent,
    sourceMessageRole: item.origin?.role,
    text: item.statement || item.content || "",
    sensitivity: item.sensitivity,
    sensitivitySource: item.sensitivitySource,
  };
}

/**
 * The origin weight of one Neo item, for ranking before the lane caps. It
 * never queues a classification: only selected items do.
 *
 * @param {object} item
 * @param {object} policy same as applyContextWeighting
 * @returns {{weight: number, foreign: boolean}|null} null when the item must not be shown
 */
export function neoContextWeight(item, policy) {
  const { results } = applyContextWeighting([{ entry: neoContextEntry(item), score: 1 }], { ...policy, enqueueClassification: null });
  if (results.length === 0) return null;
  return { weight: results[0].contextWeight ?? 1, foreign: (results[0].contextRelation ?? "sameChat") !== "sameChat" };
}

/**
 * Whether the origin rules hold a Neo item back for good: no new
 * classification could release it.
 *
 * @param {object} item
 * @param {object} policy same as applyContextWeighting
 * @returns {boolean}
 */
export function isNeoItemWithheld(item, policy) {
  const { results, counts } = applyContextWeighting([{ entry: neoContextEntry(item), score: 1 }], { ...policy, enqueueClassification: () => {} });
  return results.length === 0 && counts.queued === 0;
}

/**
 * Weight and gate rows of the Neo lanes like the memory block: confidential
 * or unclassified foreign items drop out, foreign scores are multiplied,
 * at most `maxForeignPerBlock` foreign items stay.
 *
 * @param {Record<string, Array<{item: object, score?: number}>>} lanes
 * @param {object} args same as applyContextWeighting
 * @returns {{lanes: Record<string, Array>, counts: object}}
 */
export function applyContextWeightingToNeoLanes(lanes, args) {
  const flat = [];
  for (const [lane, rows] of Object.entries(lanes || {})) {
    for (const row of rows || []) {
      flat.push({
        lane,
        row,
        entry: neoContextEntry(row?.item || {}),
        score: Number.isFinite(row?.score) ? row.score : 0,
      });
    }
  }
  const { results, counts } = applyContextWeighting(flat, { ...args, limit: Infinity });
  const out = {};
  for (const lane of Object.keys(lanes || {})) out[lane] = [];
  for (const r of results) {
    const weight = Number.isFinite(r.contextWeight) ? r.contextWeight : 1;
    out[r.lane].push(weight === 1 ? r.row : { ...r.row, score: (Number.isFinite(r.row?.score) ? r.row.score : 0) * weight });
  }
  return { lanes: out, counts };
}

/**
 * 7.21.2: The context policy of one recall, or null when weighting is off or
 * the requesting chat is not known (CLI, webchat, engine without session).
 * A heartbeat or active-memory session of a direct chat reads by the rules for
 * direct chats, with owner rights only for a proved sender in a thread. Any
 * other key that names no readable chat gets the rules for groups.
 *
 * @param {object} args `backgroundTurn` (7.21.3): turn without an inbound
 *   message, see isOwnerDirectChat.
 * @returns {{request: object, config: object, sensitivityLookup: Function, enqueueClassification: Function}|null}
 */
export function buildContextPolicy({ contextWeightingCfg, sensitivityStore, sessionKey, memoryCtx, agentId, owners, hostConfig, backgroundTurn = false, sharedChat = false }) {
  if (!contextWeightingCfg?.enabled) return null;
  const chat = chatContextFromSessionKey(sessionKey);
  let parentKey = "";
  let threadId = "";
  if (chat.kind === "unknown") {
    if (!sharedChat && !unresolvedChatRoute(sessionKey)) return null;
    // Use group restrictions without granting same-chat access to any row.
    chat.kind = "group";
    parentKey = sharedChat ? "" : directRunParent(sessionKey);
    if (parentKey) {
      const parent = sessionChatRoute(parentKey);
      if (!parent.chatKey) return null;
      // Behind a thread the suffix is one more part of the thread, so the chat stays the same.
      // Otherwise the run is another direct chat and sees what any direct chat may see.
      ({ threadId } = parent);
      chat.kind = "direct";
      if (threadId) chat.chatKey = parent.chatKey;
    }
  }
  return {
    request: {
      ...chat,
      ownerDirect: isOwnerDirectChat({
        sessionKey: threadId ? parentKey : sessionKey, channel: memoryCtx?.channel, accountId: memoryCtx?.accountId, userId: memoryCtx?.userId,
        userPrincipal: memoryCtx?.userPrincipal, agentId, owners, hostConfig, backgroundTurn: backgroundTurn && !parentKey,
      }),
      backgroundTurn: backgroundTurn === true,
      ownerPeerIds: ownerPeerIdsFor({ sessionKey: parentKey || sessionKey, accountId: memoryCtx?.accountId, agentId, owners, hostConfig }),
    },
    config: contextWeightingCfg,
    sensitivityLookup: sensitivityStore ? (...args) => sensitivityStore.lookup(...args) : null,
    enqueueClassification: sensitivityStore ? (entry) => sensitivityStore.enqueue(entry, agentId) : null,
  };
}

/**
 * The same policy for a chat command that shows memories (/memory, /wiki, the
 * candidate lists of /forget and /correct). Everyone in a group reads the
 * answer, so there it holds for every sender, the owner included. In a direct
 * chat it holds only if an owner is known and the proved sender is someone
 * else. An operator sees everything.
 *
 * @param {object} args Arguments of buildContextPolicy without the session key, plus:
 * @param {object} args.memoryCtx Host-resolved context of the command.
 * @param {boolean} [args.operator] The command came through the operator path or a cron.
 * @returns {object|null} null: nothing is withheld.
 */
export function buildCommandContextPolicy({ memoryCtx, operator = false, ...args }) {
  if (operator) return null;
  const { agentId, channel, accountId, userId, userPrincipal, sessionKey, chatKind } = memoryCtx ?? {};
  if (chatKind !== "private") return buildContextPolicy({ ...args, memoryCtx, agentId, sessionKey, sharedChat: chatKind === "group" });
  if (!userPrincipal) return null;
  // Direct chats can share the main session, whose key names no chat.
  const peer = OWNER_CHANNELS[channel?.toLowerCase()]?.peerOf?.(String(userId)) ?? userId;
  const directKey = chatContextFromSessionKey(sessionKey).chatKey ? sessionKey : ["agent", agentId, channel, accountId, "direct", peer].join(":");
  const identity = { sessionKey: directKey, accountId, agentId, owners: args.owners, hostConfig: args.hostConfig };
  if (ownerPeerIdsFor(identity).length === 0 || isOwnerDirectChat({ ...identity, channel, userId, userPrincipal })) return null;
  return buildContextPolicy({ ...args, memoryCtx, agentId, sessionKey: directKey });
}

/** As many places as memory_recall ranks, so one command cannot fill the queue. */
const COMMAND_QUEUE_LIMIT = 40;

/**
 * The origin gate of one chat command, over projected memory rows in the order
 * of the search.
 *
 * @param {object} args See buildCommandContextPolicy.
 * @returns {{admits: (entry: object) => boolean, bestWithheld: () => boolean, withheld: () => number}|null}
 *   `bestWithheld`: a withheld row ranked above every shown one. `withheld` ends
 *   the search: it queues rows without a verdict and returns how many were held back.
 */
export function createCommandOriginGate(args) {
  const gate = createOriginGate(buildCommandContextPolicy(args));
  if (!gate) return null;
  let first;
  return {
    admits(entry) {
      const shown = gate.admits(entry);
      first ??= shown;
      return shown;
    },
    bestWithheld: () => first === false,
    withheld() {
      gate.queueClassification(COMMAND_QUEUE_LIMIT);
      return gate.counts.filteredConfidential + gate.counts.filteredSuspect;
    },
  };
}

/**
 * Whether a single memory may appear in this chat (CRR, Semantic Lens): same
 * chat, or foreign but classified as not confidential (in groups: by an LLM).
 *
 * @param {object} memory
 * @param {object} policy buildContextPolicy result
 * @returns {boolean}
 */
export function contextAllows(memory, policy) {
  const { results } = applyContextWeighting([{ entry: memory, score: 1 }], { ...policy, config: { ...policy.config, maxForeignPerBlock: Infinity } });
  return results.length === 1;
}
