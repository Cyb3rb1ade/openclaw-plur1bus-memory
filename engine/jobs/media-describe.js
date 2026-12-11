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
import { classifySensitivityByRules } from "../../lib/sensitivity.js";
import { securePath } from "../../lib/platform.js";
import { safeDebug, safeWarn } from "../../lib/safe-logging.js";
import { resolveInside, safeAgentId, safeUuid } from "../../lib/sql-safety.js";
import { MEDIA_QUEUE_DIR } from "../../lib/media/queue.js";

/** Longest description that is stored (characters). The measured value is still open (spec 5.5); until then a fixed, small bound. */
export const DESCRIPTION_MAX_CHARS = 600;
/** Hard cap of waiting todos per agent. A todo refused at the cap is counted and logged, never dropped silently. */
export const DESCRIBE_TODO_CAP = 10_000;
/** Attempts a description gets before the todo is dropped. */
export const DESCRIBE_MAX_ATTEMPTS = 3;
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
  const dir = join(agentDir, "describe");
  if (!existsSync(dir)) {
    if (!create) return null;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function writeAtomic(path, value) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  securePath(tmp, { mode: 0o600 });
  renameSync(tmp, path);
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
 * Waiting todos of one agent, oldest first. Unreadable files are skipped and logged.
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
    try {
      todos.push(JSON.parse(readFileSync(join(dir, name), "utf8")));
    } catch (error) {
      safeWarn(logger, "media-describe.todo", error, { agentId });
    }
  }
  return todos.sort((a, b) => (a.enqueuedAt ?? 0) - (b.enqueuedAt ?? 0)).slice(0, limit);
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

function removeTodo(baseDbPath, agentId, rowId) {
  const dir = describeDir(baseDbPath, agentId, { create: false });
  if (!dir || !ROW_ID.test(rowId)) return;
  try {
    unlinkSync(join(dir, `${rowId}.json`));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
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

/** Failure codes of the instance runtime that mean no request reached an endpoint (the hourly stamp is refunded). */
const DESCRIBE_NOT_SENT_CODES = new Set(["no-candidate", "no-runtime", "busy", "aborted", "shutdown", "credential-rejected", "no-credential",
  "capability-missing", "url-policy", "unavailable"]);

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
  return clean.length > DESCRIPTION_MAX_CHARS ? `${clean.slice(0, DESCRIPTION_MAX_CHARS - 1).trimEnd()}…` : clean;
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
export async function runDescribePass({ agentId, baseDbPath, space, runtime, config, gate = null, signal, now = Date.now, logger = null, counters = {} }) {
  const bump = (name) => { counters[name] = (counters[name] ?? 0) + 1; };
  if (!config?.describe?.enabled) return { status: "disabled" };
  const maxPerHour = config.describe.maxPerHour;
  if (!Number.isSafeInteger(maxPerHour) || maxPerHour < 1) return { status: "disabled", reason: "no_limit" };
  const [todo] = listDescribeTodos(baseDbPath, agentId, { limit: 1, logger });
  if (!todo) return { status: "idle" };
  const current = now();
  const window = readWindow(baseDbPath, agentId, current);
  if (window.stamps.length >= maxPerHour) { bump("describeRateLimited"); return { status: "rate_limited", rowId: todo.rowId }; }
  if (!runtime || typeof runtime.requestJson !== "function") return { status: "deferred", rowId: todo.rowId, reason: "no_runtime" };
  try {
    gate?.("media-describe");
  } catch (error) {
    if (error?.code === "migration_switching") return { status: "deferred", rowId: todo.rowId, reason: "maintenance" };
    throw error;
  }

  let row;
  try {
    row = await space.store.getRow(agentId, safeUuid(todo.rowId));
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith("media_identity")) return { status: "deferred", rowId: todo.rowId, reason: "no_identity" };
    // An undecided or damaged room register waits like the embedding path does (no warning per pass, no attempt booked).
    if (typeof error?.code === "string" && error.code.startsWith("media_register")) return { status: "deferred", rowId: todo.rowId, reason: "register" };
    throw error;
  }
  const drop = (reason) => { removeTodo(baseDbPath, agentId, todo.rowId); bump(`describeDropped_${reason}`); return { status: "dropped", rowId: todo.rowId, reason }; };
  if (!row) return drop("row_gone");
  if (row.modality !== "image") return drop("not_image");
  if (row.text) return drop("has_text");
  if (row.blobState !== "ok" || !row.blobPath) return drop("no_blob");
  let bytes;
  try {
    bytes = space.readBlob(agentId, row);
  } catch (error) {
    safeWarn(logger, "media-describe.blob", error, { agentId });
    return drop("blob_unreadable");
  }
  if (!bytes) return drop("blob_missing");

  // The request counts against the hourly cap whether it succeeds or not: a failing endpoint must not be hammered.
  writeAtomic(window.path, { stamps: [...window.stamps, current] });
  const mime = /\.png$/i.test(row.blobPath) ? "image/png" : "image/jpeg";
  const result = await runtime.requestJson("imageDescription", {
    need: "vision", path: "/v1/chat/completions", cls: "background", signal, failureKey: `describe:${todo.rowId}`, timeoutMs: DESCRIBE_TIMEOUT_MS, maxBytes: DESCRIBE_MAX_RESPONSE_BYTES,
    body: ({ model }) => describeRequestBody({ model, bytes, mime }),
    validate: (response) => readDescription(response) !== "",
  });
  if (!result?.ok) {
    const code = String(result?.code ?? "no-candidate");
    bump("describeFailed");
    // No request left the process: the stamp is given back, so a slot that is still starting does not use up the hour.
    if (DESCRIBE_NOT_SENT_CODES.has(code)) writeAtomic(window.path, { stamps: window.stamps });
    if (["no-candidate", "busy", "aborted", "timeout", "transport", "credential-rejected", "no-credential"].includes(code)) {
      return { status: "deferred", rowId: todo.rowId, reason: code };
    }
    bumpTodo(baseDbPath, agentId, todo, code);
    return { status: "failed", rowId: todo.rowId, reason: code };
  }
  const text = readDescription(result.body);
  if (!text) { bumpTodo(baseDbPath, agentId, todo, "empty"); return { status: "failed", rowId: todo.rowId, reason: "empty" }; }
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
    bumpTodo(baseDbPath, agentId, todo, "write");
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
  rmSync(dir, { recursive: true, force: true });
  return count;
}
