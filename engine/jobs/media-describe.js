/**
 * engine/jobs/media-describe.js: the image description job of the media space (spec v2 5.5, decision B-14, option, default off).
 *
 * Not an entry of `JOB_TABLE` (V2-14): the media worker (`engine/jobs/media-embed.js`) calls it. The work list is durable: one file
 * per image row below `<baseDbPath>/.media-queue/<agentId>/describe/<rowId>.json` (a sub directory the job queue of `lib/media/queue.js`
 * never lists). A todo holds only the row id and bookkeeping, never bytes or text.
 *
 * One description per pass, background class, only for image rows without text whose blob copy is intact. The request goes to the
 * endpoint of the purpose `imageDescription` (need `vision`: a managed vision slot or an endpoint with its own description
 * acknowledgement) as a chat request with the image as data URI and without thinking. The answer is machine text: it is stored with
 * `derivedTextMachine: true` and `derivedTextSource: "image-description"`, classified by the sensitivity rules, and never copied into
 * the text space. The hourly cap (`describe.maxPerHour`) is kept in a file, so a reload or restart does not reset it.
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()` by the media worker).
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeTmpOnErrorSync } from "../../lib/atomic-file.js";
import { classifySensitivityByRules } from "../../lib/sensitivity.js";
import { securePath } from "../../lib/platform.js";
import { safeDebug, safeWarn } from "../../lib/safe-logging.js";
import { resolveInside, safeAgentId, safeUuid } from "../../lib/sql-safety.js";
import { DESCRIBE_DIR, MEDIA_QUEUE_DIR, isAmbiguousMediaFailure } from "../../lib/media/queue.js";
import { mediaProbeInput } from "../../lib/local-inference/media-probe.js";
import { sliceUtf16Safe } from "../../lib/text-utils.js";

/** Longest description that is stored (characters). The measured value is still open (spec 5.5); until then a fixed, small bound. */
export const DESCRIPTION_MAX_CHARS = 600;
/** Hard cap of waiting todos per agent. A todo refused at the cap is counted and logged, never dropped silently. */
export const DESCRIBE_TODO_CAP = 10_000;
/** Attempts a description gets before the todo is dropped. */
export const DESCRIBE_MAX_ATTEMPTS = 3;
/** Wait after a description could not be stored. */
export const DESCRIBE_RETRY_DELAY_MS = 5 * 60_000;
/** Finished descriptions kept in memory until they are stored, so none is paid for twice. */
const UNSTORED_CAP = 50;
const unstored = new Map();
/** Budget of one description request. A CPU run takes 34 to 43 s per image (measured). */
export const DESCRIBE_TIMEOUT_MS = 240_000;
/** Largest answer body of the vision endpoint. */
export const DESCRIBE_MAX_RESPONSE_BYTES = 1024 * 1024;
/** Prompt of the description: German, no guessing of names (landmarks were named wrongly in the spike). */
export const DESCRIBE_PROMPT = "Beschreibe dieses Bild sachlich auf Deutsch in zwei bis vier Sätzen: Was ist zu sehen, welche Personen, Tiere, Gegenstände, Texte und Farben. "
  + "Rate keine Eigennamen, Orte oder Wahrzeichen. Wenn du etwas nicht sicher erkennst, schreibe das. Antworte nur mit der Beschreibung.";

const HOUR_MS = 3_600_000;
const ROW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A todo file is `<rowId>.json`; `window.json` (the hourly cap) lives in the same directory. */
function isTodoFile(name) {
  return name.endsWith(".json") && ROW_ID.test(name.slice(0, -5));
}

function describeDir(baseDbPath, agentId, { create = true } = {}) {
  const id = safeAgentId(agentId);
  const root = join(baseDbPath, MEDIA_QUEUE_DIR);
  const agentDir = resolveInside(root, id);
  const dir = join(agentDir, DESCRIBE_DIR);
  if (!existsSync(dir)) {
    if (!create) return null;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function writeAtomic(path, value) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
    securePath(tmp, { mode: 0o600 });
    renameSync(tmp, path);
  });
}

/**
 * Remember an image row for description. Idempotent per row id.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {{rowId: string, workspaceDir?: string}} todo
 * @param {{now?: number, logger?: object|null}} [options]
 * @returns {{status: "queued"|"duplicate"|"full", rowId: string}}
 */
export function enqueueDescribeTodo(baseDbPath, agentId, { rowId, workspaceDir = "" }, { now = Date.now(), logger = null } = {}) {
  if (!ROW_ID.test(rowId)) throw new TypeError("describe todo needs a row id");
  const dir = describeDir(baseDbPath, agentId);
  const path = join(dir, `${rowId}.json`);
  if (existsSync(path)) return { status: "duplicate", rowId };
  if (readdirSync(dir).filter(isTodoFile).length >= DESCRIBE_TODO_CAP) {
    safeWarn(logger, "media-describe", "describe list is full, image not described", { agentId });
    return { status: "full", rowId };
  }
  writeAtomic(path, { version: 1, rowId, agentId, workspaceDir, enqueuedAt: now, attempts: 0 });
  return { status: "queued", rowId };
}

/**
 * Waiting todos of one agent: images without a failure first, so one bad image never keeps the others waiting, then oldest first.
 * The name of a file says which image waits, so one that lost its content in a crash still counts, as a first attempt.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {{limit?: number, logger?: object|null}} [options]
 * @returns {object[]}
 */
export function listDescribeTodos(baseDbPath, agentId, { limit = 50, logger = null } = {}) {
  const dir = describeDir(baseDbPath, agentId, { create: false });
  if (!dir) return [];
  const todos = [];
  for (const name of readdirSync(dir)) {
    if (!isTodoFile(name)) continue;
    let todo = null;
    try {
      todo = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      safeDebug(logger, "media-describe.todo", error, { agentId });
    }
    todos.push({ ...todo, rowId: name.slice(0, -5) });
  }
  return todos.sort((a, b) => Boolean(a.lastFailure) - Boolean(b.lastFailure) || (a.enqueuedAt ?? 0) - (b.enqueuedAt ?? 0)).slice(0, limit);
}

/**
 * Number of waiting todos; 0 without a list (creates nothing).
 * @param {string} baseDbPath
 * @param {string} agentId
 * @returns {number}
 */
export function countDescribeTodos(baseDbPath, agentId) {
  try {
    const dir = describeDir(baseDbPath, agentId, { create: false });
    return dir ? readdirSync(dir).filter(isTodoFile).length : 0;
  } catch (error) {
    safeDebug(null, "media-describe.count", error);
    return 0;
  }
}

const unstoredKey = (baseDbPath, agentId, rowId = "") => [baseDbPath, agentId, rowId].join("\n");

function keepUnstored(key, text) {
  unstored.delete(key);
  if (unstored.size >= UNSTORED_CAP) unstored.delete(unstored.keys().next().value);
  unstored.set(key, text);
}

function removeTodo(baseDbPath, agentId, rowId) {
  unstored.delete(unstoredKey(baseDbPath, agentId, rowId));
  const dir = describeDir(baseDbPath, agentId, { create: false });
  if (!dir || !ROW_ID.test(rowId)) return;
  try {
    unlinkSync(join(dir, `${rowId}.json`));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

/** Remember the last failure of a todo without counting an attempt. */
function noteTodoFailure(baseDbPath, agentId, todo, reason) {
  writeAtomic(join(describeDir(baseDbPath, agentId), `${todo.rowId}.json`), { ...todo, lastFailure: reason });
}

function bumpTodo(baseDbPath, agentId, todo, reason) {
  const attempts = (Number(todo.attempts) || 0) + 1;
  if (attempts >= DESCRIBE_MAX_ATTEMPTS) {
    removeTodo(baseDbPath, agentId, todo.rowId);
    return { attempts, dropped: true };
  }
  const dir = describeDir(baseDbPath, agentId);
  writeAtomic(join(dir, `${todo.rowId}.json`), { ...todo, attempts, lastFailure: String(reason).slice(0, 120) });
  return { attempts, dropped: false };
}

/**
 * Descriptions started within the last hour, from a file that survives restarts and reloads.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {number} now
 * @returns {{path: string, stamps: number[]}}
 */
function readWindow(baseDbPath, agentId, now) {
  const dir = describeDir(baseDbPath, agentId);
  const path = join(dir, "window.json");
  let stamps = [];
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(value?.stamps)) stamps = value.stamps.filter((stamp) => Number.isFinite(stamp) && now - stamp < HOUR_MS && stamp <= now + 60_000);
  } catch (error) {
    if (error?.code !== "ENOENT") safeDebug(null, "media-describe.window", error);
  }
  return { path, stamps };
}

/**
 * Descriptions started in the last hour.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {number} [now]
 * @returns {number}
 */
export function describedInLastHour(baseDbPath, agentId, now = Date.now()) {
  try {
    if (!describeDir(baseDbPath, agentId, { create: false })) return 0;
    return readWindow(baseDbPath, agentId, now).stamps.length;
  } catch (error) {
    safeDebug(null, "media-describe.window-count", error);
    return 0;
  }
}

/** Refusals of the blob store that another try does not change; any other read error may pass. */
const DAMAGED_BLOB_CODES = new Set(["media_blob_hash", "media_blob_path", "media_blob_symlink"]);

/** Failure codes of the instance runtime that mean no request reached an endpoint (the hourly stamp is refunded). */
const DESCRIBE_NOT_SENT_CODES = new Set(["no-candidate", "no-runtime", "busy", "aborted", "shutdown", "credential-rejected", "no-credential",
  "capability-missing", "url-policy", "egress-blocked", "dns", "unavailable"]);

/**
 * Request body of one description (chat request, image as data URI, thinking off for every host).
 * @param {{model?: string, bytes: Uint8Array, mime: string}} input
 * @returns {object}
 */
export function describeRequestBody({ model, bytes, mime }) {
  const url = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  return {
    ...(model ? { model } : {}),
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }, { type: "text", text: DESCRIBE_PROMPT }] }],
    max_tokens: 400,
    temperature: 0.2,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
  };
}

/**
 * Read the description from a chat answer: only `message.content`, never reasoning fields; cut to a fixed length.
 * @param {unknown} body Parsed answer.
 * @returns {string} The text, or "" for an answer without usable content.
 */
export function readDescription(body) {
  const content = body?.choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : "";
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > DESCRIPTION_MAX_CHARS ? `${sliceUtf16Safe(clean, 0, DESCRIPTION_MAX_CHARS - 1).trimEnd()}…` : clean;
}

/**
 * Ask the vision endpoint for one description.
 * @returns {Promise<{text: string}|{status: "deferred"|"failed", rowId: string, reason: string}>}
 */
async function describeImage({ agentId, baseDbPath, todo, row, bytes, runtime, window, current, signal, bump }) {
  // The request counts against the hourly cap whether it succeeds or not: a failing endpoint must not be hammered.
  writeAtomic(window.path, { stamps: [...window.stamps, current] });
  const ask = (request) => runtime.requestJson("imageDescription", {
    need: "vision", path: "/v1/chat/completions", cls: "background", signal, timeoutMs: DESCRIBE_TIMEOUT_MS, maxBytes: DESCRIBE_MAX_RESPONSE_BYTES, ...request,
  });
  const defer = (code) => {
    // No request left the process: the stamp is given back, so a slot that is still starting does not use up the hour.
    if (DESCRIBE_NOT_SENT_CODES.has(code)) writeAtomic(window.path, { stamps: window.stamps });
    return { status: "deferred", rowId: todo.rowId, reason: code };
  };
  // The last request for this image failed without telling whose fault it was: see first whether the endpoint works.
  const suspect = isAmbiguousMediaFailure(todo.lastFailure);
  if (suspect) {
    const sample = mediaProbeInput("image");
    const probe = await ask({
      failureKey: "describe:probe", body: ({ model }) => ({ ...describeRequestBody({ model, ...sample }), max_tokens: 1 }),
      validate: (response) => Array.isArray(response?.choices) && response.choices.length > 0,
    });
    if (!probe?.ok) { bump("describeFailed"); return defer(String(probe?.code ?? "no-candidate")); }
  }
  const mime = /\.png$/i.test(row.blobPath) ? "image/png" : "image/jpeg";
  const result = await ask({
    failureKey: `describe:${todo.rowId}`, body: ({ model }) => describeRequestBody({ model, bytes, mime }), validate: (response) => readDescription(response) !== "",
  });
  if (!result?.ok) {
    const code = String(result?.code ?? "no-candidate");
    bump("describeFailed");
    if (DESCRIBE_NOT_SENT_CODES.has(code)) return defer(code);
    if (isAmbiguousMediaFailure(code) && !suspect) {
      noteTodoFailure(baseDbPath, agentId, todo, code);
      return defer(code);
    }
    bumpTodo(baseDbPath, agentId, todo, code);
    return { status: "failed", rowId: todo.rowId, reason: code };
  }
  const text = readDescription(result.body);
  if (text) return { text };
  bumpTodo(baseDbPath, agentId, todo, "empty");
  return { status: "failed", rowId: todo.rowId, reason: "empty" };
}

/**
 * Run at most one description of one agent.
 * @param {object} options
 * @param {string} options.agentId
 * @param {string} options.baseDbPath
 * @param {object} options.space Media space (`lib/media/space.js`).
 * @param {{requestJson: Function}|null} options.runtime Instance runtime; null defers.
 * @param {{describe: {enabled: boolean, maxPerHour: number|null}}} options.config Normalised `mediaSpace` config.
 * @param {(operation: string) => void} [options.gate] Maintenance gate (throws while writes must wait).
 * @param {AbortSignal} [options.signal]
 * @param {() => number} [options.now]
 * @param {object|null} [options.logger]
 * @param {Record<string, number>} [options.counters] Counters to book into.
 * @returns {Promise<{status: "idle"|"disabled"|"rate_limited"|"described"|"dropped"|"deferred"|"failed", rowId?: string, reason?: string}>}
 */
export async function runDescribePass({ agentId, baseDbPath, space, runtime, config, gate = null, isOff = () => false, signal, now = Date.now, logger = null, counters = {} }) {
  const bump = (name) => { counters[name] = (counters[name] ?? 0) + 1; };
  if (!config?.describe?.enabled) return { status: "disabled" };
  const maxPerHour = config.describe.maxPerHour;
  if (!Number.isSafeInteger(maxPerHour) || maxPerHour < 1) return { status: "disabled", reason: "no_limit" };
  const todos = listDescribeTodos(baseDbPath, agentId, { limit: Infinity, logger });
  if (todos.length === 0) return { status: "idle" };
  const allowed = todos.filter((item) => !isOff(item));
  if (allowed.length === 0) return { status: "deferred", reason: "workspace_disabled" };
  const current = now();
  // A clock that was set back must not turn the wait into a long one.
  const todo = allowed.find((item) => !(item.notBefore > current && item.notBefore <= current + DESCRIBE_RETRY_DELAY_MS));
  if (!todo) return { status: "deferred", reason: "retry_wait" };
  const key = unstoredKey(baseDbPath, agentId, todo.rowId);
  const window = readWindow(baseDbPath, agentId, current);
  // A repeated try leaves the last place of the hour to an image that was not tried yet.
  if (!unstored.has(key) && window.stamps.length >= (todo.lastFailure && maxPerHour > 1 ? maxPerHour - 1 : maxPerHour)) { bump("describeRateLimited"); return { status: "rate_limited", rowId: todo.rowId }; }
  if (!unstored.has(key) && (!runtime || typeof runtime.requestJson !== "function")) return { status: "deferred", rowId: todo.rowId, reason: "no_runtime" };
  try {
    gate?.("media-describe");
  } catch (error) {
    if (error?.code === "migration_switching") return { status: "deferred", rowId: todo.rowId, reason: "maintenance" };
    throw error;
  }

  // Says nothing about the image: no attempt, but behind all others, and one warning per todo instead of one per pass.
  const later = (reason, error) => {
    (todo.lastFailure ? safeDebug : safeWarn)(logger, `media-describe.${reason}`, error, { agentId });
    noteTodoFailure(baseDbPath, agentId, { ...todo, enqueuedAt: current }, todo.lastFailure ?? reason);
    return { status: "failed", rowId: todo.rowId, reason };
  };
  const drop = (reason) => { removeTodo(baseDbPath, agentId, todo.rowId); bump(`describeDropped_${reason}`); return { status: "dropped", rowId: todo.rowId, reason }; };
  let row;
  try {
    row = await space.store.getRow(agentId, safeUuid(todo.rowId));
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith("media_identity")) return { status: "deferred", rowId: todo.rowId, reason: "no_identity" };
    // An undecided or damaged room register waits like the embedding path does (no warning per pass, no attempt booked).
    if (typeof error?.code === "string" && error.code.startsWith("media_register")) return { status: "deferred", rowId: todo.rowId, reason: "register" };
    if (error?.code === "PLUR1BUS_AMBIGUOUS_ID") {
      // The store would refuse the description as well.
      safeWarn(logger, "media-describe.row", error, { agentId });
      return drop("row_ambiguous");
    }
    return later("row_read", error);
  }
  if (!row) return drop("row_gone");
  if (row.modality !== "image") return drop("not_image");
  if (row.text) return drop("has_text");
  if (row.blobState !== "ok" || !row.blobPath) return drop("no_blob");
  let bytes;
  try {
    bytes = space.readBlob(agentId, row);
  } catch (error) {
    if (!DAMAGED_BLOB_CODES.has(error?.code)) return later("blob_read", error);
    safeWarn(logger, "media-describe.blob", error, { agentId });
    return drop("blob_unreadable");
  }
  if (!bytes) return drop("blob_missing");

  let text = unstored.get(key);
  if (!text) {
    const answer = await describeImage({ agentId, baseDbPath, todo, row, bytes, runtime, window, current, signal, bump });
    if (!answer.text) return answer;
    text = answer.text;
    keepUnstored(key, text);
  }
  const sensitivity = classifySensitivityByRules(text);
  try {
    gate?.("media-describe-write");
    await space.store.withWriteDb(agentId, (db) => db.update(todo.rowId, {
      text, summary: "", derivedTextSource: "image-description", derivedTextMachine: true,
      sensitivity: sensitivity.sensitivity, sensitivitySource: sensitivity.source, updatedAt: now(),
    }));
  } catch (error) {
    if (error?.code === "migration_switching") return { status: "deferred", rowId: todo.rowId, reason: "maintenance" };
    safeWarn(logger, "media-describe.write", error, { agentId });
    // Like a row that cannot be read, plus a wait: after a restart the description has to be paid for again.
    noteTodoFailure(baseDbPath, agentId, { ...todo, enqueuedAt: current, notBefore: current + DESCRIBE_RETRY_DELAY_MS }, "write");
    return { status: "failed", rowId: todo.rowId, reason: "write" };
  }
  removeTodo(baseDbPath, agentId, todo.rowId);
  bump("described");
  return { status: "described", rowId: todo.rowId };
}

/**
 * Remove all describe state of an agent (tests and `media queue clear`).
 * @param {string} baseDbPath
 * @param {string} agentId
 * @returns {number} Todos removed.
 */
export function clearDescribeTodos(baseDbPath, agentId) {
  const dir = describeDir(baseDbPath, agentId, { create: false });
  if (!dir) return 0;
  const count = countDescribeTodos(baseDbPath, agentId);
  for (const key of unstored.keys()) if (key.startsWith(unstoredKey(baseDbPath, agentId))) unstored.delete(key);
  rmSync(dir, { recursive: true, force: true });
  return count;
}
