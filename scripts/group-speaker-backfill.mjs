#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, renameSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { zstdDecompressSync } from "node:zlib";

import { captureMessageItems } from "../engine/capture/capture-turn.js";
import { writeFileAtomic } from "../lib/atomic-file.js";
import { captureSourceFromProvenance } from "../lib/categorize.js";
import { prepareEmbeddingText, resolveEmbeddingCleanTextConfig } from "../lib/embedding-text.js";
import {
  GROUP_SPEAKER_FIELDS, extractGroupSpeakerContext, groupSpeakerBody, groupSpeakerKey, groupSpeakerPrefix,
} from "../lib/group-speaker-context.js";
import { findHostAgent, hostAgentId } from "../lib/featureModels.js";
import { releaseJobLock } from "../lib/job-lock.js";
import { describeErrorForLog } from "../lib/safe-logging.js";
import { resolvePromotionDbRoot } from "../lib/promoted-memory-reindex.js";
import { openclawStateDir } from "../lib/store-location.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { normalizeMemorySessionKey } from "../lib/query-echo.js";
import { chatContextFromSessionKey } from "../lib/recall-context.js";
import { isRecallEntryLive } from "../lib/recall-pipeline.js";
import { isContentFreeHostEnvelope } from "../lib/recall-quality.js";
import { isInjectedContextText } from "../lib/neo-arch.js";
import { stripMediaOutputIdToken } from "../lib/speaker-segment-schema.js";
import { appendDestructiveOpLog, resolveInside, safeAgentId, safeUuid, safeUuidList } from "../lib/sql-safety.js";
import { generateSummary } from "../lib/text-utils.js";
import { defaultCreateEmbedder } from "./reembed-clean.mjs";
import { HostSqliteSnapshotError, withHostSqliteSnapshot } from "./lib/host-sqlite-snapshot.mjs";
import {
  assertGatewayStopped, assertSnapshotMatches, BackfillError, checkSearchQueries, FTS_CHECK_LIMITS, maintainTable,
  acquireMemoryBackfillDeployLock, acquireMemoryBackfillLock, mergeDataWithFullSchema, probeTerm, readConfig, selectAgents, verifiedSnapshotPath,
} from "./lib/memory-backfill.mjs";
import { detectGatewayRunning } from "./lib/gateway-process.mjs";
import { isMain } from "./lib/is-main.mjs";

const SCRIPT = "group-speaker-backfill";
const TABLE = "memories";
const VERIFY_TABLE_FLAG = "--verify-table-queries";
const RESTORE_INSTRUCTION = "Tabelle vor Gateway-Start aus dem Snapshot wiederherstellen";
const execFileAsync = promisify(execFile);
const ANCHOR_LENGTH = 40;
const EXAMPLE_LIMIT = 5;
const MAX_EVENT_BYTES = 32 * 1024 * 1024;
const MS_PER_MINUTE = 60_000;
const UPDATE_FIELDS = ["id", "text", "summary", "vector", "embeddingTextMode", ...GROUP_SPEAKER_FIELDS];
// 7.25.3: Der neue Vektor entsteht ohne Kontextkopf; Spalten nur, wenn die Tabelle sie hat.
const CONTEXT_FIELDS = ["embeddingContextHeader", "embeddingContextVersion"];
const READ_FIELDS = [
  ...UPDATE_FIELDS.filter((field) => field !== "vector"), "origin", "sourceMessageRole", "sourceTurnId",
  "sessionKey", "chunkGroupId", "createdAt", "sourceTimestamp", "status", "expiresAt",
];
const CLASSES = ["alreadyAttributed", "ambiguous", "noEvent", "noSender", "noSenderName", "noGroupEvidence",
  "outsideWindow", "ambiguousUnresolved", "tooShort", "inactive", "chunkBlocked", "invalidId", "unsupportedRole"];
const USAGE = `node scripts/${SCRIPT}.mjs (--agent <id> | --all) [--json]
  [--openclaw-home <dir>] [--agents-dir <dir>] [--base <dir>]
  [--window-minutes <n>] [--limit <n>] [--dry-run | --apply --snapshot <dir>]
  [--ambiguity-before-minutes <n>] [--ambiguity-after-minutes <n>]
  [--embedding-api-key-env <name>]`;

function parseArgs(argv) {
  const options = { agents: [], windowMinutes: 20, ambiguityBeforeMinutes: 1440, ambiguityAfterMinutes: 20, limit: Infinity };
  const pathFlags = { "--openclaw-home": "home", "--agents-dir": "agentsDir", "--base": "base", "--snapshot": "snapshot" };
  const timeFlags = {
    "--window-minutes": "windowMinutes",
    "--ambiguity-before-minutes": "ambiguityBeforeMinutes",
    "--ambiguity-after-minutes": "ambiguityAfterMinutes",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const arg = argv[++i];
      if (!arg || arg.startsWith("--")) throw new BackfillError(`${flag} needs a value`);
      return arg;
    };
    if (Object.hasOwn(pathFlags, flag)) options[pathFlags[flag]] = resolve(value());
    else if (flag === "--agent") options.agents.push(hostAgentId(safeAgentId(value())));
    else if (flag === "--all") options.all = true;
    else if (flag === "--json") options.json = true;
    else if (flag === "--apply") options.apply = true;
    else if (flag === "--dry-run") options.dryRun = true;
    else if (flag === "--embedding-api-key-env") {
      options.embeddingApiKeyEnv = value();
      if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(options.embeddingApiKeyEnv)) {
        throw new BackfillError("--embedding-api-key-env needs a valid environment variable name");
      }
    } else if (flag === "--limit") {
      const n = Number(value());
      if (!Number.isSafeInteger(n) || n <= 0) throw new BackfillError("--limit needs a positive integer");
      options.limit = n;
    } else if (Object.hasOwn(timeFlags, flag)) {
      const n = Number(value());
      if (!Number.isSafeInteger(n * MS_PER_MINUTE) || n < 0 || (flag === "--window-minutes" && n === 0)) {
        throw new BackfillError(`${flag} needs a valid duration in minutes`);
      }
      options[timeFlags[flag]] = n;
    } else {
      throw new BackfillError("unknown argument");
    }
  }
  if (Boolean(options.all) === Boolean(options.agents.length)) throw new BackfillError("select --agent <id> or --all");
  if (options.apply && options.dryRun) throw new BackfillError("--dry-run and --apply cannot be combined");
  if (options.apply && !options.snapshot) throw new BackfillError("--apply requires --snapshot <dir>");
  return options;
}

function sha256(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex");
}

function normalizeText(text) {
  return typeof text === "string" ? text.replace(/\s+/gu, " ").trim() : "";
}

function milliseconds(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function rowTimestamp(row) {
  return milliseconds(row.createdAt) || milliseconds(row.sourceTimestamp);
}

function routeId(value) {
  const text = Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  return /^[\p{L}\p{N}@._:+/-]{1,160}$/u.test(text) ? text : "";
}

function groupRoute(channel, peer, thread) {
  const peerId = routeId(peer);
  if (!channel || !peerId || (thread && !routeId(thread))) return null;
  const suffix = peerId.match(/:(?:topic|thread):([^:]+)$/);
  const chatId = (suffix ? peerId.slice(0, suffix.index) : peerId).toLowerCase();
  const threadId = routeId(thread) || suffix?.[1] || "";
  if (!chatId || (suffix && suffix[1] !== threadId)) return null;
  return { chatId, threadId, location: JSON.stringify([`${channel.toLowerCase()}:group:${chatId}`, threadId]) };
}

function eventGroupRoute(meta, fields, sessionKey, agentId) {
  const origin = meta.requesterOrigin ?? meta.requester_origin ?? {};
  if (sessionKey) {
    const chat = chatContextFromSessionKey(sessionKey);
    if (!sessionKey.startsWith(`agent:${agentId}:`) || chat.kind !== "group") return null;
    const [, channel, peer] = /^([^:]+):group:(.+)$/.exec(chat.chatKey);
    const topic = sessionKey.match(/:(?:topic|thread):([^:]+)$/)?.[1] || "";
    if (topic && fields.threadId && topic !== fields.threadId) return null;
    return groupRoute(channel, peer, topic || fields.threadId);
  }
  const channel = meta.transport?.channel ?? meta.senderIdentity?.pluginId;
  return groupRoute(routeId(channel), origin.conversationId || origin.groupId, fields.threadId);
}

function hasColumns(db, table, columns) {
  const names = new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(({ name }) => name));
  return columns.every((name) => names.has(name));
}

function readSessionGroups(db, agentId) {
  if (!hasColumns(db, "session_conversations", ["session_id", "conversation_id", "role"])
    || !hasColumns(db, "conversations", ["conversation_id", "channel", "kind", "peer_id", "thread_id"])) return null;

  const hasSessionKeys = hasColumns(db, "session_windows", ["session_id", "session_key"]);
  const sessions = new Map();
  // Related or participant links cannot prove a group. They can contradict it.
  const rows = db.prepare(`WITH unique_groups AS (
    SELECT sc.session_id
    FROM session_conversations sc LEFT JOIN conversations c USING (conversation_id)
    GROUP BY sc.session_id
    HAVING COUNT(DISTINCT CASE WHEN sc.role = 'primary' THEN sc.conversation_id END) = 1
      AND COUNT(DISTINCT CASE WHEN c.kind = 'group' THEN sc.conversation_id END) = 1
      AND SUM(CASE WHEN c.kind IS NULL OR c.kind = 'direct' THEN 1 ELSE 0 END) = 0
  )
  SELECT sc.session_id, c.channel, c.peer_id, c.thread_id, ${hasSessionKeys ? "sw.session_key" : "NULL AS session_key"}
  FROM unique_groups ug JOIN session_conversations sc USING (session_id)
  JOIN conversations c USING (conversation_id)
  ${hasSessionKeys ? "LEFT JOIN session_windows sw USING (session_id)" : ""}
  WHERE sc.role = 'primary' AND c.kind = 'group'`);
  for (const row of rows.iterate()) {
    const route = groupRoute(routeId(row.channel).toLowerCase(), row.peer_id, row.thread_id);
    const sessionKey = normalizeMemorySessionKey(row.session_key);
    if (!route || (sessionKey && !sessionKey.startsWith(`agent:${agentId}:`))) continue;
    const chat = chatContextFromSessionKey(sessionKey);
    if (["direct", "channel"].includes(chat.kind)) continue;
    const topic = sessionKey.match(/:(?:topic|thread):([^:]+)$/)?.[1];
    if (topic && route.threadId && topic !== route.threadId) continue;
    sessions.set(row.session_id, { route, sessionKey });
  }
  return sessions;
}

function wholeMessageText(content) {
  const blocks = Array.isArray(content) ? content.filter((block) => block?.type === "text").map((block) => block.text) : [content];
  return normalizeText(blocks.filter((text) => typeof text === "string").map(stripMediaOutputIdToken).join(" "));
}

function transcriptEvent(event, record, agentId, maxChars, sessionGroups) {
  const message = event?.message;
  if (event?.type !== "message" || !message) return null;
  const meta = message.__openclaw;
  const origin = meta?.requesterOrigin ?? meta?.requester_origin;
  const chatType = String(origin?.chatType ?? origin?.chat_type ?? meta?.chatType ?? meta?.chat_type
    ?? origin?.chat?.type ?? meta?.chat?.type ?? meta?.channelContext?.chat?.type ?? "").trim().toLowerCase();
  const group = chatType === "group";
  const eventKey = normalizeMemorySessionKey(origin?.sessionKey ?? origin?.session_key);
  const session = !chatType ? sessionGroups?.get(record.session_id) : null;
  const sessionKey = eventKey || session?.sessionKey || "";
  const fields = meta && extractGroupSpeakerContext(message);
  const eventRoute = group && fields && eventGroupRoute(meta, fields, eventKey, agentId);
  const sessionRoute = session && fields && (!eventKey || eventKey === session.sessionKey)
    && (!fields.threadId || fields.threadId === session.route.threadId) && session.route;
  const route = eventRoute || sessionRoute;
  const hasSender = Boolean(fields?.speakerId);
  const seq = Number(record.seq);
  const usableRef = typeof record.session_id === "string" && record.session_id && record.seq != null && Number.isSafeInteger(seq);
  const foreign = [message.provenance, message.inputProvenance].some((provenance) => {
    const sourceKey = normalizeMemorySessionKey(provenance?.sourceSessionKey);
    return captureSourceFromProvenance(provenance) || (sourceKey && sourceKey !== sessionKey);
  });
  const usableMessage = message.role === "user" && usableRef && !foreign;
  const items = usableMessage
    ? captureMessageItems(message)
      .filter((item) => !item.messageSource && !isInjectedContextText(item.text) && !isContentFreeHostEnvelope(item.text))
      .map(({ text }) => ({ text: normalizeText(text), oversized: text.length > maxChars }))
      .filter(({ text }) => text)
    : [];
  const wholeText = usableMessage && typeof message.content === "string" && items.length === 1 ? items[0].text
    : usableMessage ? wholeMessageText(message.content) : "";
  return {
    ref: { session: record.session_id, seq },
    time: milliseconds(record.created_at),
    sessionKey,
    group,
    hasSender,
    possibleGroup: group || !chatType,
    fields,
    route,
    method: eventRoute ? "byEvent" : sessionRoute ? "bySession" : "",
    items,
    wholeText: wholeText && !isInjectedContextText(wholeText) && !isContentFreeHostEnvelope(wholeText) ? wholeText : "",
  };
}

function compareTranscriptEvents(a, b) {
  return b.time - a.time || a.ref.session.localeCompare(b.ref.session) || b.ref.seq - a.ref.seq;
}

function readTranscriptEvents(db, stats, agentId, maxChars) {
  const events = [];
  const sessionGroups = readSessionGroups(db, agentId);
  stats.sessionConversations = sessionGroups ? "available" : "unavailable";
  const titles = new Map();
  const columns = new Set(db.prepare("PRAGMA table_info(transcript_events)").all().map(({ name }) => name));
  const optional = ["event_zstd", "message_role"].map((name) => columns.has(name) ? name : `NULL AS ${name}`);
  const statement = db.prepare(`SELECT session_id, seq, created_at, event_json, ${optional.join(", ")}
    FROM transcript_events`);
  for (const record of statement.iterate()) {
    stats.events++;
    const compressed = record.event_json == null && record.event_zstd != null;
    if (compressed) stats.compressed++;
    if (!compressed && record.event_json == null) {
      if (record.message_role === "user") stats.unreadable++;
      continue;
    }
    let parsed;
    try {
      const json = compressed
        ? zstdDecompressSync(record.event_zstd, { maxOutputLength: MAX_EVENT_BYTES }).toString("utf8")
        : record.event_json;
      parsed = JSON.parse(json);
    } catch {
      if (!record.message_role || record.message_role === "user") stats.unreadable++;
      continue;
    }
    if (record.message_role && parsed?.message?.role && record.message_role !== parsed.message.role) {
      if ([record.message_role, parsed.message.role].includes("user")) stats.unreadable++;
      continue;
    }
    const event = transcriptEvent(parsed, record, agentId, maxChars, sessionGroups);
    if (!event) continue;
    const meta = parsed.message.__openclaw;
    const origin = meta?.requesterOrigin ?? meta?.requester_origin;
    const chatId = routeId(origin?.conversationId).toLowerCase();
    const groupChannel = origin?.groupChannel;
    const previous = titles.get(chatId);
    if (sessionGroups && chatId && groupChannel && event.time && typeof event.ref.session === "string"
      && (!previous || compareTranscriptEvents(event, previous.event) < 0)) {
      const title = extractGroupSpeakerContext({ requesterOrigin: { groupChannel } }).groupTitle;
      if (title) titles.set(chatId, { title, event: { time: event.time, ref: event.ref } });
    }
    if (event.group) stats.group++;
    if (event.group && event.hasSender) stats.withSender++;
    if (event.items.length || event.wholeText) events.push(event);
  }
  for (const event of events) {
    if (!event.route) continue;
    event.fields.threadId = event.route.threadId;
    if (sessionGroups) event.fields.groupTitle = titles.get(event.route.chatId)?.title || "";
    event.location = event.route.location;
    if (event.hasSender && event.fields.speakerName) {
      event.identity = JSON.stringify([event.fields.speakerId, event.location]);
    }
  }
  events.sort(compareTranscriptEvents);
  return { stats, events };
}

async function readTranscript(agentsDir, agentId, maxChars) {
  const stats = { events: 0, compressed: 0, group: 0, withSender: 0, unreadable: 0, missing: false,
    sessionConversations: "unavailable", readMode: "missing" };
  if (!existsSync(agentsDir)) return { stats: { ...stats, missing: true }, events: [] };
  const path = resolveInside(agentsDir, agentId, "agent", "openclaw-agent.sqlite");
  if (!existsSync(path)) return { stats: { ...stats, missing: true }, events: [] };
  return withHostSqliteSnapshot(path, agentId, (db, mode) => {
    stats.readMode = mode;
    return readTranscriptEvents(db, stats, agentId, maxChars);
  }, { tempPrefix: "group-speaker-transcript-" });
}

function createTextMatcher(needle) {
  const chars = Array.from(needle);
  let anchors;
  return (event, allowAnchor) => {
    let anchor = false;
    for (const { text, oversized } of event.items) {
      if (!oversized && text.includes(needle)) return "literal";
      if (!oversized || anchor || chars.length < ANCHOR_LENGTH) continue;
      anchor = text.includes(needle);
      if (anchor || !allowAnchor) continue;
      anchors ??= [...new Set(chars.slice(ANCHOR_LENGTH - 1).map((_, i) => chars.slice(i, i + ANCHOR_LENGTH).join("")))];
      anchor = anchors.some((fragment) => text.includes(fragment));
    }
    return anchor ? "anchor" : "";
  };
}

function findUserEvidence(row, events, { windowMs, ambiguityBeforeMs, ambiguityAfterMs }) {
  const needle = normalizeText(groupSpeakerBody(row));
  if (!needle) return { state: "noEvent" };
  const timestamp = rowTimestamp(row);
  const sessionKey = normalizeMemorySessionKey(row.sessionKey);
  if (row.sessionKey && !sessionKey) return { state: "noEvent" };
  const short = Array.from(needle).length < ANCHOR_LENGTH;
  const matchText = short ? (event) => event.wholeText === needle ? "literal" : "" : createTextMatcher(needle);
  const matches = [];
  const competitors = [];
  let outsideWindow, noSender, noSenderName, noGroupEvidence, tooShort;
  for (const event of events) {
    const delta = timestamp - event.time;
    const inWindow = timestamp && event.time && delta >= 0 && delta <= windowMs;
    const inAmbiguityWindow = inWindow || (timestamp && event.time && delta >= -ambiguityAfterMs && delta <= ambiguityBeforeMs);
    const canNominate = event.possibleGroup && (!sessionKey || !event.sessionKey || sessionKey === event.sessionKey);
    if (!canNominate && !inAmbiguityWindow) continue;
    const match = matchText(event, inWindow || inAmbiguityWindow);
    if (match && inAmbiguityWindow) competitors.push(event);
    if (!canNominate) continue;
    if (!match) {
      if (short && inWindow && (event.wholeText.includes(needle) || event.items.some(({ text }) => text.includes(needle)))) {
        tooShort ??= event;
      }
      continue;
    }
    if (!inWindow) outsideWindow ??= event;
    else if (!event.hasSender) noSender ??= event;
    else if (!event.route || (sessionKey && !event.sessionKey)) noGroupEvidence ??= event;
    else if (!event.identity) noSenderName ??= event;
    else matches.push({ event, match });
  }
  if (matches.length) {
    const event = matches[0].event;
    if (matches.length > 1 && matches.some((m) => m.match === "anchor" || m.event.identity !== event.identity)) {
      return { state: "ambiguous", event };
    }
    const competitor = competitors.find((other) => other.identity !== event.identity);
    if (competitor) return { state: "ambiguousUnresolved", event: competitor };
    return { state: "eligible", event, events: matches.map((m) => m.event) };
  }
  if (noSenderName) return { state: "noSenderName", event: noSenderName };
  if (noGroupEvidence) return { state: "noGroupEvidence", event: noGroupEvidence };
  if (noSender) return { state: "noSender", event: noSender };
  if (outsideWindow) return { state: "outsideWindow", event: outsideWindow };
  if (tooShort) return { state: "tooShort", event: tooShort };
  // Summaries with only a literal anchor can also miss the time window.
  const staleAnchor = !short && events.find((event) => event.possibleGroup && (!sessionKey || sessionKey === event.sessionKey)
    && (!timestamp || !event.time || timestamp < event.time || timestamp - event.time > windowMs)
    && matchText(event, true) === "anchor");
  if (staleAnchor) return { state: "outsideWindow", event: staleAnchor };
  return { state: "noEvent" };
}

function userFields(event, matches) {
  const fields = { ...event.fields };
  // The repeated text can prove the speaker without proving which reply it was.
  if (matches.some((match) => match.fields.replyToId !== fields.replyToId)) fields.replyToId = "";
  return fields;
}

function assistantEvidence(row, eventSet, agent) {
  const partners = [...(eventSet ?? [])];
  if (!partners.length) return { state: "noTurnPartner" };
  const sessionKey = normalizeMemorySessionKey(row.sessionKey);
  const events = partners
    .filter((event) => !row.sessionKey || (sessionKey && sessionKey === event.sessionKey))
    .sort((a, b) => b.time - a.time);
  const [event] = events;
  if (!event) return { state: "noEvent" };
  if (events.some((other) => other.location !== event.location)) return { state: "ambiguous", event };
  const { groupTitle, threadId } = event.fields;
  const fields = extractGroupSpeakerContext({ role: "assistant" }, agent, { sessionLocation: { groupTitle, threadId } });
  return { state: "eligible", event, events, fields };
}

function validId(id) {
  try {
    safeUuid(id);
    return true;
  } catch {
    return false;
  }
}

function roleOf(row) {
  if (row.sourceMessageRole === "user" || row.sourceMessageRole === "assistant") return row.sourceMessageRole;
  return row.sourceMessageRole ? "other" : "missing";
}

function isAttributed(row) {
  return Boolean(groupSpeakerKey(row));
}

function isLive(row, now) {
  return isRecallEntryLive({ status: row.status || "active", expiresAt: row.expiresAt }, now);
}

function matchingChunks(parts, evidence, getFields) {
  const relevant = parts.filter((row) => evidence.get(row)?.state === "eligible");
  if (!relevant.length) return;
  const [first] = relevant;
  const firstEvidence = evidence.get(first);
  const common = firstEvidence.events.filter((event) => parts.every((row) =>
    roleOf(row) === roleOf(first) && row.sourceTurnId === first.sourceTurnId && evidence.get(row)?.events?.includes(event)));
  if (relevant.length !== parts.length || !common.length) {
    for (const row of relevant) evidence.get(row).state = "chunkBlocked";
    return;
  }
  for (const row of relevant) {
    evidence.set(row, { state: "eligible", event: common[0], events: common, fields: getFields(row, common) });
  }
}

function planRows(rows, events, agent, options) {
  const windows = {
    windowMs: options.windowMinutes * MS_PER_MINUTE,
    ambiguityBeforeMs: options.ambiguityBeforeMinutes * MS_PER_MINUTE,
    ambiguityAfterMs: options.ambiguityAfterMinutes * MS_PER_MINUTE,
  };
  const now = Date.now();
  const evidence = new Map();
  const chunks = new Map();
  const ids = new Map();
  for (const row of rows) {
    ids.set(row.id, (ids.get(row.id) || 0) + 1);
    if (!row.chunkGroupId) continue;
    if (!chunks.has(row.chunkGroupId)) chunks.set(row.chunkGroupId, []);
    chunks.get(row.chunkGroupId).push(row);
  }
  const groupRows = rows.filter((row) => row.origin === "group")
    .sort((a, b) => rowTimestamp(a) - rowTimestamp(b) || String(a.id).localeCompare(String(b.id)));
  const byTurn = new Map();
  for (const row of groupRows) {
    const role = roleOf(row);
    if (!isLive(row, now)) evidence.set(row, { state: "inactive" });
    else if (isAttributed(row)) evidence.set(row, { state: "alreadyAttributed" });
    else if (role !== "user" && role !== "assistant") evidence.set(row, { state: "unsupportedRole" });
    else if (!validId(row.id) || ids.get(row.id) !== 1) evidence.set(row, { state: "invalidId" });
    else if (role === "user") evidence.set(row, findUserEvidence(row, events, windows));
  }

  for (const parts of chunks.values()) matchingChunks(parts, evidence, (_row, common) => userFields(common[0], common));
  for (const row of groupRows) {
    if (roleOf(row) !== "user" || !row.sourceTurnId) continue;
    const current = evidence.get(row);
    let proof = current;
    // A previous limited run may have applied the user row already.
    if (current.state === "alreadyAttributed" && row.speakerId) {
      proof = findUserEvidence(row, events, windows);
      if (proof.event?.fields?.speakerId !== row.speakerId || (row.threadId && proof.event.fields.threadId !== row.threadId)) continue;
      current.event = proof.event;
    }
    if (proof.state !== "eligible") continue;
    if (!byTurn.has(row.sourceTurnId)) byTurn.set(row.sourceTurnId, new Set());
    for (const event of proof.events) byTurn.get(row.sourceTurnId).add(event);
  }

  for (const row of groupRows) {
    if (roleOf(row) === "assistant" && !evidence.has(row)) {
      evidence.set(row, assistantEvidence(row, row.sourceTurnId && byTurn.get(row.sourceTurnId), agent));
    }
  }
  for (const parts of chunks.values()) {
    if (!parts.some((row) => roleOf(row) === "assistant")) continue;
    matchingChunks(parts, evidence, (row, common) => assistantEvidence(row, common, agent).fields);
  }

  const counts = Object.fromEntries(["user", "assistant", "missing", "other"].map((role) =>
    [role, { total: 0, eligible: { byEvent: 0, bySession: 0 }, ...Object.fromEntries(CLASSES.map((key) => [key, 0])) }]));
  counts.assistant.noTurnPartner = 0;
  const examples = Object.fromEntries(["eligible", "noTurnPartner", ...CLASSES].map((key) => [key, []]));
  const selected = [];
  const selectedChunks = new Set();
  for (const row of groupRows) {
    const result = evidence.get(row);
    const { state, event } = result;
    const fields = result.fields || (event?.fields && userFields(event, result.events || [event]));
    const header = state === "eligible" ? groupSpeakerPrefix({ ...row, ...fields })
      : state === "alreadyAttributed" ? groupSpeakerPrefix(row) : "";
    const roleCounts = counts[roleOf(row)];
    roleCounts.total++;
    if (state === "eligible") roleCounts.eligible[event.method]++;
    else roleCounts[state]++;
    if (examples[state].length < EXAMPLE_LIMIT) {
      examples[state].push({ id: validId(row.id) ? row.id : sha256(row.id), event: event?.ref ?? null, header: header || null });
    }
    if (state !== "eligible" || selectedChunks.has(row.chunkGroupId)) continue;
    const parts = row.chunkGroupId ? chunks.get(row.chunkGroupId) : [row];
    if (selected.length + parts.length > options.limit) continue;
    if (row.chunkGroupId) selectedChunks.add(row.chunkGroupId);
    for (const part of parts) {
      const found = evidence.get(part);
      const attribution = found.fields || userFields(found.event, found.events);
      selected.push({ row: part, event: found.event, fields: attribution,
        header: groupSpeakerPrefix({ ...part, ...attribution }) });
    }
  }
  return { counts, examples, selected };
}

function rowAuditHash(row) {
  return sha256(JSON.stringify([row.text, row.summary, row.embeddingTextMode, ...GROUP_SPEAKER_FIELDS.map((field) => row[field])]));
}

function auditEntry(update, runId, embeddingModel) {
  return {
    id: update.row.id,
    event: update.event.ref,
    method: update.event.method,
    speakerIdHash: sha256(update.fields.speakerId),
    header: update.header,
    textHashBefore: sha256(update.row.text),
    textHashAfter: sha256(update.patch.text),
    rowHashBefore: rowAuditHash(update.row),
    rowHashAfter: rowAuditHash(update.patch),
    embeddingModel,
    runId,
  };
}

function finishAudit(pending, dir, file, runId, suffix = "") {
  const finalPath = resolveInside(dir, `${file}.${safeUuid(runId)}${suffix}.jsonl`);
  renameSync(pending, finalPath);
  return finalPath;
}

async function checkTableQueries(agentDir, headId, bodyId) {
  const lance = await import("@lancedb/lancedb");
  const dir = resolveInside(dirname(agentDir), basename(agentDir));
  resolveInside(dir, `${TABLE}.lance`);
  const db = await lance.connect(dir);
  try {
    const table = await db.openTable(TABLE);
    try {
      const ids = [...new Set([headId, bodyId].map(safeUuid))];
      const rows = await table.query().where(`id IN (${safeUuidList(ids)})`).toArray();
      const head = rows.find((row) => row.id === headId);
      const body = rows.find((row) => row.id === bodyId);
      if (!head || !body) throw new BackfillError("sample row is missing");
      const header = groupSpeakerPrefix(head);
      if (!header || !head.text.startsWith(header)) throw new BackfillError("sample row lacks its heading");
      const terms = [probeTerm(header), probeTerm(groupSpeakerBody(body))].filter(Boolean);
      await checkSearchQueries(table, terms, head.vector);
    } finally {
      await table.close();
    }
  } finally {
    await db.close();
  }
}

async function verifyTableQueries(context, entries) {
  // A text without a word the index holds, such as emoji only, cannot be searched for.
  const head = entries.find(({ header }) => probeTerm(header));
  const body = entries.find((entry) => probeTerm(entry.body));
  const [headId, bodyId] = [head, body].map((sample) => (sample ?? entries[0]).id);
  try {
    await execFileAsync(process.execPath, [fileURLToPath(import.meta.url), VERIFY_TABLE_FLAG, context.agentDir,
      safeUuid(headId), safeUuid(bodyId)], { timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
  } catch (error) {
    throw new BackfillError(`query check for ${context.agent} failed (${error.signal ?? error.code ?? "error"}). ${RESTORE_INSTRUCTION}`);
  }
  return { ftsLimits: head || body ? FTS_CHECK_LIMITS : [], vector: true };
}

async function recoverAudit(context, rows, audit) {
  if (!existsSync(audit.pending)) return null;
  let entries;
  try {
    entries = readFileSync(audit.pending, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  } catch {
    throw new BackfillError("pending audit is unreadable; inspect it before resuming");
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const allMatch = (hashField) => entries.every((entry) => {
    const row = byId.get(entry.id);
    return row && entry.runId === entries[0].runId && rowAuditHash(row) === entry[hashField];
  });
  assertGatewayStopped(context.checkGateway);
  if (allMatch("rowHashAfter")) {
    const ftsIndex = await maintainTable(context);
    const queryCheck = await verifyTableQueries(context, entries.map(({ id, header }) => ({
      id, header, body: groupSpeakerBody(byId.get(id)),
    })));
    return { ftsIndex, queryCheck, auditPath: finishAudit(audit.pending, audit.dir, audit.file, entries[0].runId) };
  }
  if (allMatch("rowHashBefore")) {
    finishAudit(audit.pending, audit.dir, audit.file, entries[0].runId, ".aborted");
    return null;
  }
  throw new BackfillError("pending audit does not match the store; inspect it and the snapshot before resuming");
}

async function embedUpdates(context, selected) {
  const { schema, db, pluginConfig, options, createEmbedder, embeddingIdentityPresent } = context;
  const cleanConfig = resolveEmbeddingCleanTextConfig(pluginConfig.embedding?.cleanText);
  const contextColumns = CONTEXT_FIELDS.every((field) => schema.fields.some(({ name }) => name === field));
  // LanceDB int64 columns verlangen BigInt in Arrow-Vektoren.
  const versionType = String(schema.fields.find(({ name }) => name === "embeddingContextVersion")?.type ?? "");
  const noContextVersion = versionType.includes("64") ? 0n : 0;
  const updates = selected.map((entry) => {
    const text = entry.header + entry.row.text;
    const input = prepareEmbeddingText(text, cleanConfig, Boolean(entry.header));
    const patch = {
      id: safeUuid(entry.row.id),
      text,
      summary: entry.header + (entry.row.summary || generateSummary(entry.row.text, pluginConfig.summaryMaxWords ?? 150)),
      embeddingTextMode: input.mode,
      ...(contextColumns ? { embeddingContextHeader: "", embeddingContextVersion: noContextVersion } : {}),
      ...entry.fields,
    };
    return { ...entry, patch, embeddingText: input.text };
  });
  const dimensions = schema.fields.find((field) => field.name === "vector")?.type?.listSize;
  const embedder = await createEmbedder(pluginConfig, options);
  try {
    if (!dimensions || embedder.dimensions !== dimensions) {
      throw new BackfillError("configured embedding dimensions do not match the LanceDB table");
    }
    if (embeddingIdentityPresent) {
      const identityTable = await db.openTable("_embedding_identity");
      try {
        const [record, extra] = await identityTable.query().limit(2).toArray();
        if (!record || extra || !embedder.identity || identityId(JSON.parse(record.identity)) !== identityId(embedder.identity)) {
          throw new BackfillError("configured embedding identity does not match the LanceDB table");
        }
      } finally {
        await identityTable.close();
      }
    }
    for (let i = 0; i < updates.length; i += 64) {
      assertGatewayStopped(context.checkGateway);
      const batch = updates.slice(i, i + 64);
      const now = Date.now();
      if (batch.some(({ row }) => !isLive(row, now))) throw new BackfillError("selected rows expired during apply; retry the backfill");
      const vectors = await embedder.embedBatch(batch.map(({ embeddingText }) => embeddingText));
      if (!Array.isArray(vectors) || vectors.length !== batch.length) throw new BackfillError("embedder returned an incomplete batch");
      for (let j = 0; j < batch.length; j++) {
        const vector = Array.from(vectors[j] ?? []);
        if (vector.length !== dimensions || !vector.every((n) => typeof n === "number" && Number.isFinite(Math.fround(n)))) {
          throw new BackfillError("embedder returned an invalid vector");
        }
        batch[j].patch.vector = vector;
      }
    }
  } finally {
    await embedder.shutdown?.();
  }
  return updates;
}

async function applyRows(context, selected, audit) {
  const { table, schema, version, checkGateway, embeddingModel } = context;
  const updates = await embedUpdates(context, selected);
  const data = await mergeDataWithFullSchema(table, schema, updates.map(({ patch }) => patch),
    [...UPDATE_FIELDS, ...CONTEXT_FIELDS.filter((field) => schema.fields.some(({ name }) => name === field))]
      .filter((field) => field !== "id"));
  assertGatewayStopped(checkGateway);
  if (await table.version() !== version) throw new BackfillError("LanceDB table changed during planning; take a fresh snapshot and retry");
  const runId = randomUUID();
  await writeFileAtomic(audit.pending, updates.map((update) => JSON.stringify(auditEntry(update, runId, embeddingModel))).join("\n") + "\n",
    { mode: 0o600 });
  if (!appendDestructiveOpLog(audit.parent, {
    source: SCRIPT, agentId: audit.agent, runId, result: "started", rows: selected.length,
    embeddingModel, snapshot: context.options.snapshot, timestamp: new Date().toISOString(),
  })) throw new BackfillError("destructive-ops audit could not be written");
  assertGatewayStopped(checkGateway);
  if (await table.version() !== version) throw new BackfillError("LanceDB table changed before the write");
  // One transaction per agent commits every selected chunk group as a unit.
  const result = await table.mergeInsert("id").whenMatchedUpdateAll().execute(data);
  if (result.numUpdatedRows !== updates.length || result.numInsertedRows || result.numDeletedRows) {
    throw new BackfillError("unexpected LanceDB merge counts; inspect the pending audit");
  }
  const ftsIndex = await maintainTable(context);
  const queryCheck = await verifyTableQueries(context, updates.map(({ row, header }) => ({
    id: row.id, header, body: row.text,
  })));
  const auditPath = finishAudit(audit.pending, audit.dir, audit.file, runId);
  return { written: updates.length, ftsIndex, queryCheck, auditPath };
}

function auditPaths(options, agent, parent, dir) {
  const file = `${SCRIPT}.${agent}.${sha256(options.base).slice(0, 12)}`;
  return { file, parent, dir, agent, pending: resolveInside(dir, `${file}.pending.jsonl`) };
}

async function runAgent({ agent, lance, options, hostConfig, pluginConfig, checkGateway, createEmbedder, audit }) {
  const agentDir = resolveInside(options.base, safeAgentId(agent));
  if (!existsSync(agentDir) || !existsSync(resolveInside(agentDir, `${TABLE}.lance`))) {
    throw new BackfillError(`no memories table for agent ${agent}`);
  }
  const db = await lance.connect(agentDir, { readConsistencyInterval: 0 });
  try {
    const table = await db.openTable(TABLE);
    try {
      const version = await table.version();
      if (!options.apply) await table.checkout(version);
      const schema = await table.schema();
      const names = new Set(schema.fields.map(({ name }) => name));
      if (options.apply && !UPDATE_FIELDS.every((field) => names.has(field))) {
        throw new BackfillError(`memories table for ${agent} lacks the 7.21.11 columns; migrate it before taking a snapshot`);
      }
      const cols = READ_FIELDS.filter((field) => names.has(field));
      const rows = await table.query().select(cols).toArray();
      const { stats, events } = await readTranscript(options.agentsDir, agent, pluginConfig.captureMaxChars || 15_000);
      const configured = findHostAgent(hostConfig, agent);
      const speakerAgent = { id: agent, name: configured?.name || configured?.identity?.name };
      const { counts, examples, selected } = planRows(rows, events, speakerAgent, options);
      const embeddingModel = typeof pluginConfig.embedding?.model === "string" ? pluginConfig.embedding.model : null;
      const embeddingIdentityPresent = (await db.tableNames()).includes("_embedding_identity");
      const report = { agent, rows: rows.length, counts, transcript: stats, examples, selected: selected.length, written: 0,
        embeddingModel, embeddingIdentityPresent };
      if (options.apply) {
        const context = { agent, agentDir, table, version, db, schema, Index: lance.Index, checkGateway, createEmbedder,
          pluginConfig, options, embeddingModel, embeddingIdentityPresent };
        const recovered = await recoverAudit(context, rows, audit);
        if (recovered) {
          report.recoveredAudit = recovered.auditPath;
          report.ftsIndex = recovered.ftsIndex;
          report.queryCheck = recovered.queryCheck;
          // Optimization may have changed the pinned version.
          context.version = await table.version();
        }
        if (selected.length) {
          if (stats.unreadable) throw new BackfillError(`transcript for ${agent} has unreadable events; review the dry run`);
          Object.assign(report, await applyRows(context, selected, audit));
        }
      }
      return report;
    } finally {
      await table.close();
    }
  } finally {
    await db.close();
  }
}

function printReport(stdout, report, json) {
  if (json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  stdout.write(`${report.mode}, ${report.windowMinutes} min, ambiguity -${report.ambiguityBeforeMinutes}/+${report.ambiguityAfterMinutes} min\n`);
  if (report.deployLock) stdout.write(`Deploy lock ${JSON.stringify(report.deployLock)}\n`);
  for (const agent of report.agents) {
    stdout.write(`${agent.agent}: ${agent.rows} rows, ${agent.selected} selected, ${agent.written} written\n`);
    stdout.write(`  embedding model ${JSON.stringify(agent.embeddingModel)}, store identity ${agent.embeddingIdentityPresent ? "present" : "missing"}\n`);
    for (const [role, counts] of Object.entries(agent.counts)) stdout.write(`  ${role} ${JSON.stringify(counts)}\n`);
    stdout.write(`  transcript ${JSON.stringify(agent.transcript)}\n`);
    for (const [state, examples] of Object.entries(agent.examples)) {
      if (examples.length) stdout.write(`  ${state} ${JSON.stringify(examples)}\n`);
    }
    if (agent.recoveredAudit) stdout.write(`  recovered audit ${agent.recoveredAudit}\n`);
    if (agent.queryCheck) stdout.write(`  query check ${JSON.stringify(agent.queryCheck)}\n`);
    if (agent.auditPath) stdout.write(`  audit ${agent.auditPath}\n`);
  }
}

/**
 * Run the offline backfill CLI and return its exit code.
 * @param {string[]} argv
 * @param {{stdout?: object, stderr?: object, checkGateway?: Function, createEmbedder?: Function}} [runtime]
 * @returns {Promise<number>}
 */
export async function runCli(argv, runtime = {}) {
  const { stdout = process.stdout, stderr = process.stderr, checkGateway = detectGatewayRunning,
    createEmbedder = defaultCreateEmbedder } = runtime;
  if (argv.length === 1 && argv[0] === "--help") {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`${SCRIPT}: ${error instanceof BackfillError ? error.message : "invalid arguments"}\n${USAGE}\n`);
    return 2;
  }
  let lock, deployLock;
  try {
    if (options.apply) {
      assertGatewayStopped(checkGateway);
      if (!existsSync(options.snapshot)) throw new BackfillError("--snapshot directory does not exist");
    }
    options.home = resolve(options.home || openclawStateDir());
    const hostConfig = existsSync(options.home) || options.apply ? readConfig(options.home, options.apply, { allowInclude: Boolean(options.base) && !options.apply }) : {};
    const pluginConfig = hostConfig?.plugins?.entries?.["memory-lancedb-namespaced"]?.config ?? {};
    options.agentsDir ??= join(options.home, "agents");
    options.base ??= resolvePromotionDbRoot(pluginConfig, options.home);
    if (!existsSync(options.base)) throw new BackfillError("LanceDB base directory does not exist");
    options.base = resolveInside(dirname(options.base), basename(options.base));
    const agents = selectAgents(options, stderr);
    if (!agents.length) throw new BackfillError("no per-agent memories tables found");
    let parent, dir;
    if (options.apply) {
      const snapshotPath = await verifiedSnapshotPath(options);
      deployLock = acquireMemoryBackfillDeployLock(options.home);
      assertGatewayStopped(checkGateway);
      parent = dirname(options.base);
      dir = resolveInside(parent, ".adaptive-learning");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      resolveInside(dir, "destructive-ops.jsonl");
      lock = acquireMemoryBackfillLock(dir, sha256(options.base).slice(0, 12));
      await assertSnapshotMatches(options, snapshotPath);
    }
    const lance = await import("@lancedb/lancedb");
    const { windowMinutes, ambiguityBeforeMinutes, ambiguityAfterMinutes } = options;
    const report = { mode: options.apply ? "apply" : "dry-run", windowMinutes, ambiguityBeforeMinutes, ambiguityAfterMinutes,
      rows: 0, agents: [] };
    const limit = options.limit;
    for (const agent of agents) {
      const audit = options.apply ? auditPaths(options, agent, parent, dir) : null;
      const result = await runAgent({ agent, lance, options, hostConfig, pluginConfig, checkGateway, createEmbedder, audit });
      report.agents.push(result);
      report.rows += result.rows;
      options.limit -= result.selected;
    }
    report.limit = Number.isFinite(limit) ? limit : null;
    if (deployLock) report.deployLock = deployLock.report;
    printReport(stdout, report, options.json);
    return 0;
  } catch (error) {
    stderr.write(`${SCRIPT}: ${error instanceof BackfillError || error instanceof HostSqliteSnapshotError ? error.message : describeErrorForLog(error)}\n`);
    return 1;
  } finally {
    try {
      if (lock) releaseJobLock(lock);
    } finally {
      deployLock?.release?.();
    }
  }
}

if (isMain(import.meta.url)) {
  const [flag, ...args] = process.argv.slice(2);
  if (flag === VERIFY_TABLE_FLAG) {
    try {
      await checkTableQueries(...args);
    } catch (error) {
      process.stderr.write(`${SCRIPT}: ${error instanceof BackfillError || error instanceof HostSqliteSnapshotError ? error.message : describeErrorForLog(error)}\n`);
      process.exitCode = 1;
    }
  } else {
    process.exitCode = await runCli(process.argv.slice(2));
  }
}
