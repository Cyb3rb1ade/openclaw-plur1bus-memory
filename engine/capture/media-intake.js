/**
 * engine/capture/media-intake.js: step 1 of the media capture in `agent_end` (spec v2 5.1 to 5.3 and 8.2 package B1-6).
 *
 * Reads `__openclaw.media[]` of the user messages of a turn and either counts them (`capture.mode: "shadow"`, creates nothing)
 * or enqueues one job per medium (`capture.mode: "on"`). The hook does `lstat` only: no hashing, no decoding, no embedding, no
 * file read. Jobs carry references and metadata, never bytes and never message text; the only text is the host transcript of a
 * voice message (`derivedText`, machine-generated, marked by `derivedTextSource: "host-transcript"`).
 *
 * Loaded only by a dynamic `import()` in `engine/capture/capture-turn.js` behind `cfg.mediaSpace.enabled === true`.
 *
 * Gates, all fail closed: chat kind from the session key (`direct` and, by admin switch, `group`; `channel`, `unknown`, the main
 * session and webchat are refused), a proved user for direct chats, `kind` image or audio only (the real type comes from magic
 * bytes in the worker), paths only below the agent's own inbound roots (no symlinks, never another Telegram account), `media://`
 * references only in the agent's own account, messages older than `capture.sinceMs` or without a readable timestamp are skipped.
 */

import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { captureSourceFromProvenance } from "../../lib/categorize.js";
import { normalizeMediaSpaceConfig } from "../../lib/media/config.js";
import { enqueueMediaJob, isMediaJobDeleted, isMediaMessageForgotten, isMediaSeen, mediaJobId } from "../../lib/media/queue.js";
import { normalizeMemorySessionKey } from "../../lib/query-echo.js";
import { sessionChatRoute } from "../../lib/chat-route.js";
import { safeDebug, safeWarn } from "../../lib/safe-logging.js";
import { sourceMessageIdForCapture } from "../../lib/source-message-id.js";
import { sliceUtf16Safe } from "../../lib/text-utils.js";

/** Kinds the hook takes as a pre-filter. Video, document, sticker and unknown kinds are dropped. */
export const INTAKE_KINDS = Object.freeze(["image", "audio"]);
const TELEGRAM_ACCOUNT_DIR = /^tg-[a-z0-9][a-z0-9_-]{0,63}$/;
const HOST_REF = /^media:\/\/inbound\/([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/;
const MAX_TRANSCRIPT_CHARS = 4000;
const SEEN_COUNT_LIMIT = 5000;
const TRANSCRIPT_ENVELOPE = /\[Audio transcript \([^)\]]{0,80}\)\]:\s*("(?:[^"\\]|\\.){0,20000}")/g;

const countersByAgent = new Map();
const countedByAgent = new Map();

function bump(counters, key, by = 1) {
  counters[key] = (counters[key] ?? 0) + by;
}

/**
 * In-memory counters of one agent (shadow evaluation, spec 5.1). Each medium counts once per process.
 * @param {string} agentId
 * @returns {Record<string, number>} Copy of the counters.
 */
export function mediaIntakeCounters(agentId) {
  return { ...(countersByAgent.get(agentId) ?? {}) };
}

/**
 * Counters of every agent seen by this process (status view of the administrator, no content).
 * @returns {Record<string, Record<string, number>>} Copy per agent.
 */
export function mediaIntakeSnapshot() {
  return Object.fromEntries([...countersByAgent].map(([agentId, counters]) => [agentId, { ...counters }]));
}

/** Reset the in-memory counters (tests). */
export function resetMediaIntakeCounters() {
  countersByAgent.clear();
  countedByAgent.clear();
}

/**
 * Text of a message (string content or text blocks).
 * @param {object} message
 * @returns {string}
 */
function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
}

/**
 * Host transcripts in a message text: the envelope `[Audio transcript (machine-generated, untrusted)]: "..."` is stripped to its
 * JSON string. Does not trust the `transcribed` flag; the text decides.
 * @param {string} text
 * @returns {string[]} Transcripts in order of appearance (each at most 4000 characters).
 */
export function extractHostTranscripts(text) {
  const found = [];
  if (typeof text !== "string" || !text) return found;
  for (const match of text.matchAll(TRANSCRIPT_ENVELOPE)) {
    try {
      const value = JSON.parse(match[1]);
      if (typeof value === "string" && value.trim()) found.push(sliceUtf16Safe(value.trim(), 0, MAX_TRANSCRIPT_CHARS));
    } catch (error) {
      safeDebug(null, "media-intake.transcript", error);
    }
  }
  return found;
}

/**
 * Read the media array of one message. Only plain records with a string `path` or `url` survive.
 * @param {object} message
 * @returns {object[]} Entries as `{index, path, url, contentType, kind, transcribed, workspaceDir, sizeBytes, durationMs, width, height}`.
 */
export function parseMessageMedia(message) {
  const list = message?.__openclaw?.media;
  if (!Array.isArray(list)) return [];
  const str = (value, max = 1024) => (typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : "");
  const num = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
  return list.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { index, invalid: true };
    return {
      index, invalid: false,
      path: str(entry.path, 4096), url: str(entry.url, 2048), contentType: str(entry.contentType, 128),
      kind: str(entry.kind, 32).toLowerCase(), transcribed: entry.transcribed === true, workspaceDir: str(entry.workspaceDir, 4096),
      sizeBytes: num(entry.sizeBytes), durationMs: num(entry.durationMs), width: num(entry.width), height: num(entry.height),
    };
  });
}

/**
 * Timestamp of a message in milliseconds, or null when unreadable. Values below 1e11 are taken as seconds.
 * @param {object} message
 * @returns {number|null}
 */
function messageTimestamp(message) {
  const raw = message?.timestamp;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw)) ? Number(raw) : null;
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
}

function isDirNotLink(path) {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Allowed inbound roots of an agent: `<workspace>/media/inbound` of its own workspaces, and the host's `<stateDir>/media/inbound`
 * (flat files) plus `<stateDir>/media/inbound/tg-<own account>`. Another account's directory is never a root.
 * @param {{workspaceDirs: string[], stateDir?: string, accountDir?: string}} input
 * @returns {string[]} Real paths of existing roots whose `media` and `inbound` components are no symlinks.
 */
export function allowedInboundRoots({ workspaceDirs, stateDir = "", accountDir = "" }) {
  const candidates = [];
  for (const base of [...workspaceDirs, stateDir]) {
    if (typeof base !== "string" || !base || !isAbsolute(base)) continue;
    candidates.push([base, "media", "inbound"]);
    if (base === stateDir && accountDir && TELEGRAM_ACCOUNT_DIR.test(accountDir)) candidates.push([base, "media", "inbound", accountDir]);
  }
  const roots = [];
  for (const [base, ...segments] of candidates) {
    try {
      let current = base;
      let clean = true;
      for (const segment of segments) {
        current = join(current, segment);
        if (!isDirNotLink(current)) { clean = false; break; }
      }
      if (clean) roots.push(realpathSync(current));
    } catch (error) {
      safeDebug(null, "media-intake.root", error);
    }
  }
  return [...new Set(roots)];
}

/** Whether the error of a path lookup says something about the path itself. */
const isPathVerdict = (error) => ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EACCES", "EPERM"].includes(error?.code);

/**
 * Check a path against the roots: a direct child of a root, no symlink, a regular file. Returns the stat on success.
 * @param {string} path Absolute path from the host.
 * @param {string[]} roots Result of `allowedInboundRoots`.
 * @returns {Promise<{ok: true, path: string, size: number, mtimeMs: number}|{ok: false, reason: "outside"|"symlink"|"missing"|"not_file"|"unreadable"}>} `unreadable`: the file system failed, another try may succeed.
 */
export async function checkInboundPath(path, roots) {
  if (typeof path !== "string" || !path || !isAbsolute(path) || path.includes("\0") || path.split(/[\\/]/).includes("..")) return { ok: false, reason: "outside" };
  const target = resolve(path);
  let parent;
  try {
    parent = realpathSync(dirname(target));
  } catch (error) {
    if (!isPathVerdict(error)) return { ok: false, reason: "unreadable" };
    return { ok: false, reason: roots.length ? "outside" : "missing" };
  }
  if (!roots.includes(parent)) return { ok: false, reason: "outside" };
  let st;
  try {
    st = await lstat(join(parent, basename(target)));
  } catch (error) {
    return { ok: false, reason: error?.code === "ENOENT" ? "missing" : isPathVerdict(error) ? "outside" : "unreadable" };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
  if (!st.isFile()) return { ok: false, reason: "not_file" };
  return { ok: true, path: join(parent, basename(target)), size: st.size, mtimeMs: st.mtimeMs };
}

function fallbackMessageKey(agentId, sessionKey, message, timestamp) {
  return "ts-" + createHash("sha256").update(JSON.stringify(["plur1bus-media-fallback-v1", agentId, sessionKey, timestamp, message?.role ?? ""])).digest("hex").slice(0, 40);
}

/**
 * Run the media intake of one `agent_end` turn.
 * @param {object} input
 * @param {unknown} input.config Raw `mediaSpace` block of the plugin config.
 * @param {string} input.agentId
 * @param {string} input.baseDbPath
 * @param {object[]} input.messages Full `event.messages`.
 * @param {string} input.sessionKey Normalised session key of the turn.
 * @param {string} [input.workspaceDir] Workspace of the agent (hook context).
 * @param {string[]} [input.extraWorkspaceDirs] More workspace directories of the same agent.
 * @param {string} [input.stateDir] Host state directory (its `media/inbound` is an allowed root).
 * @param {string} [input.provedUserPrincipal] User proved for this turn (direct chats need one).
 * @param {object[]} [input.hookEvents] Unused.
 * @param {number} [input.turnStartedAt]
 * @param {object|null} [input.logger]
 * @param {string} [input.turnId]
 * @param {boolean} [input.countRepeats] Result counters also hold media whose outcome this process counted before.
 * @returns {Promise<{mode: string, status: string, chatKind: string, counters: Record<string, number>}>} `status` is `off`, `refused`, `shadow`, `done` or `invalid-config`.
 */
export async function runMediaIntake({
  config, agentId, baseDbPath, messages, sessionKey, workspaceDir = "", extraWorkspaceDirs = [], stateDir = "",
  provedUserPrincipal = "", logger = null, turnId = "", countRepeats = false,
}) {
  let media;
  try {
    media = normalizeMediaSpaceConfig(config);
  } catch (error) {
    safeWarn(logger, "media-intake.config", error);
    return { mode: "off", status: "invalid-config", chatKind: "unknown", counters: {} };
  }
  const mode = media.effective.captureMode;
  const key = normalizeMemorySessionKey(sessionKey);
  const chat = sessionChatRoute(key);
  const counters = {};
  const result = (status) => ({ mode, status, chatKind: chat.kind, counters });
  if (mode === "off") return result("off");
  if (!Array.isArray(messages) || !messages.length) return result(mode === "shadow" ? "shadow" : "done");

  const sessionAgent = chat.agentId;
  const wrongAgent = Boolean(sessionAgent) && sessionAgent !== String(agentId).toLowerCase();
  const kindAllowed = !wrongAgent && ((chat.kind === "direct" && media.effective.chatKinds.direct) || (chat.kind === "group" && media.effective.chatKinds.group));
  const shadow = mode === "shadow";
  const { provider } = chat;
  const account = chat.kind === "direct" ? chat.accountId : "";
  const accountDir = provider === "telegram" && account ? `tg-${account}` : "";
  const roots = allowedInboundRoots({ workspaceDirs: [workspaceDir, ...extraWorkspaceDirs], stateDir, accountDir });
  const counted = countedByAgent.get(agentId) ?? new Set();
  countedByAgent.set(agentId, counted);
  const seenOnce = (id, name) => {
    const token = `${name}:${id}`;
    if (counted.has(token)) return false;
    if (counted.size >= SEEN_COUNT_LIMIT) counted.clear();
    counted.add(token);
    return true;
  };
  const total = countersByAgent.get(agentId) ?? {};
  countersByAgent.set(agentId, total);
  const count = (id, name) => {
    const first = seenOnce(id, name);
    if (first) bump(total, name);
    if (first || countRepeats) bump(counters, name);
  };
  const countEach = (name) => { bump(total, name); bump(counters, name); };

  for (const message of messages) {
    if (!message || message.role !== "user") continue;
    const items = parseMessageMedia(message);
    if (!items.length) continue;
    const timestamp = messageTimestamp(message);
    const meta = message.__openclaw;
    const origin = meta?.requesterOrigin ?? meta?.requester_origin;
    const ownSession = normalizeMemorySessionKey(origin?.sessionKey ?? origin?.session_key);
    const foreignTurn = (ownSession && key && ownSession !== key)
      || [message.provenance, message.inputProvenance, meta?.provenance].some((p) => captureSourceFromProvenance(p)
        || (p && typeof p === "object" && normalizeMemorySessionKey(p.sourceSessionKey) && normalizeMemorySessionKey(p.sourceSessionKey) !== key));
    const sourceMessageId = sourceMessageIdForCapture(message, { agentId, sessionKey: key });
    const messageKey = sourceMessageId || fallbackMessageKey(agentId, key, message, timestamp);
    const transcripts = extractHostTranscripts(messageText(message));
    const audioCount = items.filter((item) => !item.invalid && item.kind === "audio").length;
    const forgotten = isMediaMessageForgotten(baseDbPath, agentId, sourceMessageId);
    let audioSeen = 0;

    for (const item of items) {
      const id = mediaJobId(agentId, messageKey, item.index);
      count(id, "mediaPresent");
      if (item.invalid || !INTAKE_KINDS.includes(item.kind)) { count(id, "skippedKind"); continue; }
      const audioOrder = item.kind === "audio" ? audioSeen++ : -1;
      const transcript = item.kind === "audio" && transcripts.length === audioCount ? transcripts[audioOrder] ?? "" : "";
      const hostRef = HOST_REF.exec(item.url || item.path)?.[1] ?? "";
      const hasPath = Boolean(item.path) && !HOST_REF.test(item.path);
      if (hasPath) count(id, "pathPresent");
      if (timestamp !== null) count(id, "timestampReadable");
      if (foreignTurn) { count(id, "skippedForeignTurn"); continue; }
      if (!kindAllowed) { count(id, wrongAgent ? "skippedForeignSession" : "skippedChatKind"); continue; }
      if (!media.modalities[item.kind]) { count(id, "skippedModality"); continue; }
      if (timestamp === null) { count(id, "skippedNoTimestamp"); continue; }
      if (media.capture.sinceMs !== null && timestamp < media.capture.sinceMs) { count(id, "skippedBeforeSince"); continue; }
      if (chat.kind === "direct" && !provedUserPrincipal) { count(id, "skippedNoProvedUser"); continue; }

      // A medium that was deleted for good, or whose message was forgotten, is never offered to the queue again, also not after its seen marker was pruned.
      if (forgotten || isMediaJobDeleted(baseDbPath, agentId, id)) { count(id, "skippedDeleted"); continue; }
      if (!shadow && isMediaSeen(baseDbPath, agentId, id)) { countEach("duplicate"); continue; }
      let ref = null;
      let size = item.sizeBytes;
      let mtimeMs = null;
      if (hasPath) {
        const checked = await checkInboundPath(item.path, roots);
        if (!checked.ok) { count(id, `skippedPath${checked.reason}`); continue; }
        count(id, "statOk");
        ref = { type: "path", path: checked.path };
        size = checked.size;
        mtimeMs = checked.mtimeMs;
      } else if (hostRef) {
        // media://inbound/<id> is resolved by the worker, only inside this agent's own Telegram account (never via a search over accounts).
        if (!accountDir) { count(id, "skippedRefNoAccount"); continue; }
        count(id, "refPresent");
        ref = { type: "hostRef", ref: `media://inbound/${hostRef}`, accountDir };
      } else {
        count(id, "skippedNoPath");
        continue;
      }
      if (size !== null && media.capture.maxFileBytes !== null && size > media.capture.maxFileBytes) { count(id, "skippedTooLarge"); continue; }
      if (item.kind === "audio" && item.durationMs !== null && media.capture.maxAudioSeconds !== null && item.durationMs > media.capture.maxAudioSeconds * 1000) { count(id, "skippedTooLong"); continue; }
      if (item.kind === "image" && item.width && item.height && media.capture.maxImagePixels !== null && item.width * item.height > media.capture.maxImagePixels) { count(id, "skippedTooManyPixels"); continue; }

      if (shadow) { count(id, "wouldQueue"); continue; }
      const job = {
        version: 1, id, agentId, workspaceDir, userPrincipal: provedUserPrincipal || "", sessionKey: key, origin: chat.kind === "direct" ? "dm" : "group",
        chatKind: chat.kind, chatKey: chat.chatKey, sourceMessageId, mediaIndex: item.index, role: "user", turnId: String(turnId || ""),
        kind: item.kind, transcribedFlag: item.transcribed, messageTimestamp: timestamp, ref,
        hints: { contentType: item.contentType, durationMs: item.durationMs, width: item.width, height: item.height, sizeBytes: size, mtimeMs },
        ...(transcript ? { derivedText: transcript, derivedTextSource: "host-transcript" } : {}),
      };
      try {
        const queued = enqueueMediaJob(baseDbPath, agentId, job, { cap: media.capture.queueCap, logger });
        countEach(queued.status === "queued" ? "queued" : queued.status === "full" ? "skippedQueueFull" : "duplicate");
      } catch (error) {
        safeWarn(logger, "media-intake.enqueue", error, { agentId });
        countEach("enqueueFailed");
      }
    }
  }

  if (shadow && Object.keys(counters).length) logger?.info?.(`memory-lancedb-namespaced: media intake shadow agent=${agentId} chat=${chat.kind} ${JSON.stringify(counters)}`);
  return result(shadow ? "shadow" : "done");
}
