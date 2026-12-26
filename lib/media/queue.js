/**
 * lib/media/queue.js: durable job queue of the media intake (spec v2 5.2 and 8.2 package B1-6).
 *
 * The `agent_end` hook only enqueues; the worker (B1-7) reads. One file per job (`<enqueuedAtMs>-<jobId>.json`, mode 0600) under
 * `<baseDbPath>/.media-queue/<agentId>/` (a dot directory, skipped by the text inventory like `.post-turn-queue/`). A job holds
 * references and metadata, never bytes and never message text.
 *
 * Idempotence: `event.messages` is the full session history on every hook, so a medium is offered again and again. Each accepted
 * job leaves a marker file in `seen/<jobId>`; a marker means "taken once", also after the worker finished or dropped the job.
 * The queue refuses new jobs at the cap instead of dropping old ones (a dropped job would keep its marker and the medium would be
 * lost); a refused job leaves no marker, so a later hook offers it again.
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()` in `engine/capture/media-intake.js`).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeTmpOnErrorSync } from "../atomic-file.js";
import { securePath } from "../platform.js";
import { safeDebug, safeWarn } from "../safe-logging.js";
import { resolveInside, safeAgentId } from "../sql-safety.js";

/** Directory below `baseDbPath` that holds the queues. */
export const MEDIA_QUEUE_DIR = ".media-queue";
/** Default cap of waiting jobs per agent and kind (like `POST_TURN_QUEUE_CAP`). */
export const MEDIA_QUEUE_CAP = 200;
const JOB_FILE = /^(\d{13})-([0-9a-f]{32})\.json$/;
const JOB_ID = /^[0-9a-f]{32}$/;
const SEEN_DIR = "seen";
const DELETED_DIR = "deleted";
/** Directory below an agent's queue with the images that wait for a description (`engine/jobs/media-describe.js`). */
export const DESCRIBE_DIR = "describe";
const ROW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Deterministic job id of one medium: the same message and array index always give the same id.
 * @param {string} agentId
 * @param {string} messageKey `sourceMessageId`, or the fallback key of the intake when the host gave none.
 * @param {number} index Position in the message's `media` array.
 * @returns {string} 32 hex characters.
 */
export function mediaJobId(agentId, messageKey, index) {
  return createHash("sha256").update(JSON.stringify(["plur1bus-media-job-v1", agentId, messageKey, index])).digest("hex").slice(0, 32);
}

function queueDir(baseDbPath, agentId, { create = true } = {}) {
  const id = safeAgentId(agentId);
  const root = join(baseDbPath, MEDIA_QUEUE_DIR);
  if (!create && !existsSync(root)) return null;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = resolveInside(root, id);
  if (!create && !existsSync(dir)) return null;
  mkdirSync(join(dir, SEEN_DIR), { recursive: true, mode: 0o700 });
  return dir;
}

function jobFiles(dir) {
  return readdirSync(dir).filter((name) => JOB_FILE.test(name)).sort();
}

const kindOf = (kind) => (kind === "audio" ? "audio" : "image");

/** The cap counts each kind on its own: images that wait for an endpoint must not turn voice messages away, and the other way round. */
function isQueueFull(dir, kind, cap) {
  const names = jobFiles(dir);
  if (names.length < cap) return false;
  let waiting = 0;
  for (const name of names) {
    try {
      if (kindOf(JSON.parse(readFileSync(join(dir, name), "utf8"))?.kind) !== kindOf(kind)) continue;
    } catch (error) {
      safeDebug(null, "media-queue.kind", error); // an unreadable job counts for both kinds
    }
    if (++waiting >= cap) return true;
  }
  return false;
}

/** Path of a waiting job, or null for an unknown one (creates nothing). */
function jobPathOf(baseDbPath, agentId, jobId) {
  const dir = queueDir(baseDbPath, agentId, { create: false });
  const name = dir && JOB_ID.test(jobId) ? jobFiles(dir).find((file) => file.endsWith(`-${jobId}.json`)) : null;
  return name ? join(dir, name) : null;
}

/** Whether a job file still holds the job of its name. After a power loss it can be empty or hold other valid JSON, such as `null`. */
function holdsJob(text, jobId) {
  try {
    return JSON.parse(text)?.id === jobId;
  } catch {
    return false; // the answer, not a failure
  }
}

function writeJobFile(path, job) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, JSON.stringify(job), { encoding: "utf8", mode: 0o600 });
    securePath(tmp, { mode: 0o600 });
    renameSync(tmp, path);
  });
}

/** Refusals at the cap since this process started, per `<baseDbPath>\0<agentId>` (in memory: the status needs the current period, not a history). */
const FULL_COUNTS = new Map();

/**
 * Number of jobs the queue refused at the cap (`full`) since this process started; the cap is `capture.queueCap`.
 * Those media were not taken: the status shows the count so an administrator restarts promptly after a switch.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @returns {number}
 */
export function countMediaQueueFull(baseDbPath, agentId) {
  return FULL_COUNTS.get(`${baseDbPath}\0${agentId}`) ?? 0;
}

/**
 * Enqueue one job atomically. Does nothing for an id that was taken before.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {{id: string}} job Serialisable job (`id` from `mediaJobId`).
 * @param {{cap?: number, now?: number, logger?: object}} [options]
 * @returns {{status: "queued"|"duplicate"|"full", id: string}}
 */
export function enqueueMediaJob(baseDbPath, agentId, job, { cap = MEDIA_QUEUE_CAP, now = Date.now(), logger = null } = {}) {
  if (!job || !JOB_ID.test(job.id)) throw new TypeError("media job needs a 32 hex id");
  const dir = queueDir(baseDbPath, agentId);
  const marker = join(dir, SEEN_DIR, job.id);
  if (existsSync(marker)) return { status: "duplicate", id: job.id };
  if (isQueueFull(dir, job.kind, cap)) {
    safeWarn(logger, "media-queue", "queue is full, medium not taken", { agentId, cap });
    const key = `${baseDbPath}\0${agentId}`;
    FULL_COUNTS.set(key, (FULL_COUNTS.get(key) ?? 0) + 1);
    return { status: "full", id: job.id };
  }
  // The job file comes first: a crash between the two steps leaves a job without a marker (the worker resolves a duplicate through the
  // row), never a marker without a job (the medium would be lost until the marker is pruned).
  const jobPath = join(dir, `${String(now).padStart(13, "0")}-${job.id}.json`);
  writeJobFile(jobPath, { ...job, agentId, enqueuedAt: now, attempts: 0 });
  try {
    writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    rmSync(jobPath, { force: true });
    if (error?.code === "EEXIST") return { status: "duplicate", id: job.id };
    throw error;
  }
  return { status: "queued", id: job.id };
}

/**
 * Record that the row of a medium was deleted for good (hard delete or retention). The tombstone is an empty file named by the row id;
 * `pruneMediaSeen` never touches it. The worker refuses to embed a medium whose row id is tombstoned, so a deleted medium does not
 * come back when its seen marker is gone and the host still holds the file and the message.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} rowId Row id (UUID).
 * @returns {boolean} True when the tombstone exists afterwards.
 */
export function markMediaRowDeleted(baseDbPath, agentId, rowId) {
  if (!ROW_ID.test(String(rowId))) return false;
  const dir = queueDir(baseDbPath, agentId);
  mkdirSync(join(dir, DELETED_DIR), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, DELETED_DIR, rowId), "", { flag: "a", mode: 0o600 });
  return true;
}

/**
 * Record that the medium of one job id was deleted for good: intake checks it before it enqueues, so a deleted medium that is offered again
 * (after its seen marker was pruned) never becomes a job. The name is the 32-hex job id, so it cannot clash with a row id.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} jobId `mediaJobId(agentId, messageKey, index)`.
 * @returns {boolean} True when the marker exists afterwards.
 */
export function markMediaJobDeleted(baseDbPath, agentId, jobId) {
  if (!JOB_ID.test(String(jobId))) return false;
  const dir = queueDir(baseDbPath, agentId);
  mkdirSync(join(dir, DELETED_DIR), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, DELETED_DIR, jobId), "", { flag: "a", mode: 0o600 });
  return true;
}

/**
 * Whether the medium of a job id was deleted for good. Creates nothing.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} jobId
 * @returns {boolean}
 */
export function isMediaJobDeleted(baseDbPath, agentId, jobId) {
  try {
    const dir = queueDir(baseDbPath, agentId, { create: false });
    return Boolean(dir) && JOB_ID.test(String(jobId)) && existsSync(join(dir, DELETED_DIR, jobId));
  } catch (error) {
    safeDebug(null, "media-queue.job-deleted", error);
    return false;
  }
}

/** The name of a message in the place of a job id: no medium has a position that is not a number. */
const messageMark = (agentId, sourceMessageId) => mediaJobId(agentId, sourceMessageId, "message");

/**
 * Record that a source message was forgotten: intake then takes none of its media any more, also one it had to refuse so far (queue full) or never saw.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} sourceMessageId
 * @returns {boolean} True when the marker exists afterwards.
 */
export function markMediaMessageForgotten(baseDbPath, agentId, sourceMessageId) {
  return markMediaJobDeleted(baseDbPath, agentId, messageMark(agentId, sourceMessageId));
}

/**
 * Whether the source message of a medium was forgotten. Creates nothing.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} sourceMessageId
 * @returns {boolean}
 */
export function isMediaMessageForgotten(baseDbPath, agentId, sourceMessageId) {
  return Boolean(sourceMessageId) && isMediaJobDeleted(baseDbPath, agentId, messageMark(agentId, sourceMessageId));
}

/**
 * Whether the row of a medium was deleted for good. Creates nothing.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} rowId
 * @returns {boolean}
 */
export function isMediaRowDeleted(baseDbPath, agentId, rowId) {
  try {
    const dir = queueDir(baseDbPath, agentId, { create: false });
    return Boolean(dir) && ROW_ID.test(String(rowId)) && existsSync(join(dir, DELETED_DIR, rowId));
  } catch (error) {
    safeDebug(null, "media-queue.deleted", error);
    return false;
  }
}

/**
 * Remove leftovers of a crashed job write older than `olderThanMs`: `*.tmp`, and a job file whose content was lost. No worker pass can take such a
 * job; its seen marker goes with it, so the medium can be offered again. A description todo needs no content but its name, so only its `*.tmp` goes.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {{olderThanMs?: number, now?: number}} [options]
 * @returns {number} Files removed.
 */
export function sweepMediaQueueTemp(baseDbPath, agentId, { olderThanMs = 3_600_000, now = Date.now() } = {}) {
  const dir = queueDir(baseDbPath, agentId, { create: false });
  if (!dir) return 0;
  let removed = 0;
  const describing = join(dir, DESCRIBE_DIR);
  const names = [...readdirSync(dir), ...(existsSync(describing) ? readdirSync(describing).map((name) => join(DESCRIBE_DIR, name)) : [])];
  for (const name of names) {
    const jobId = JOB_FILE.exec(name)?.[2];
    if (!jobId && !/\.tmp$/.test(name)) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs <= olderThanMs) continue;
      if (jobId) {
        if (holdsJob(readFileSync(path, "utf8"), jobId)) continue;
        rmSync(join(dir, SEEN_DIR, jobId), { force: true });
      }
      rmSync(path, { force: true });
      removed += 1;
    } catch (error) {
      safeDebug(null, "media-queue.sweep", error);
    }
  }
  return removed;
}

/**
 * Whether a medium was taken before (marker exists). Creates nothing.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} jobId
 * @returns {boolean}
 */
export function isMediaSeen(baseDbPath, agentId, jobId) {
  try {
    const dir = queueDir(baseDbPath, agentId, { create: false });
    return Boolean(dir) && JOB_ID.test(jobId) && existsSync(join(dir, SEEN_DIR, jobId));
  } catch (error) {
    safeDebug(null, "media-queue.seen", error);
    return false;
  }
}

/**
 * Number of waiting jobs of one agent; 0 without a queue (creates nothing).
 * @param {string} baseDbPath
 * @param {string} agentId
 * @returns {number}
 */
export function countMediaJobs(baseDbPath, agentId) {
  try {
    const dir = queueDir(baseDbPath, agentId, { create: false });
    return dir ? jobFiles(dir).length : 0;
  } catch (error) {
    safeDebug(null, "media-queue.count", error);
    return 0;
  }
}

/**
 * Waiting jobs of one agent, oldest first. Unreadable files are skipped.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {{limit?: number, logger?: object}} [options]
 * @returns {object[]} Jobs with their `file` name.
 */
export function listMediaJobs(baseDbPath, agentId, { limit = 50, logger = null } = {}) {
  const dir = queueDir(baseDbPath, agentId, { create: false });
  if (!dir) return [];
  const jobs = [];
  for (const name of jobFiles(dir)) {
    if (jobs.length >= limit) break;
    try {
      const job = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!job || typeof job !== "object") throw new TypeError("job file without a job");
      jobs.push({ ...job, file: name });
    } catch (error) {
      safeWarn(logger, "media-queue", error, { op: "parse", agentId });
    }
  }
  return jobs;
}

/**
 * Remove a finished or dropped job. Its seen marker stays, so the medium is not offered again.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} jobId
 * @returns {boolean} True when a file was removed.
 */
export function removeMediaJob(baseDbPath, agentId, jobId) {
  const path = jobPathOf(baseDbPath, agentId, jobId);
  if (!path) return false;
  unlinkSync(path);
  return true;
}

/**
 * Whether a failure fits a medium the endpoint cannot process as well as an endpoint that is down or not set up: no answer, or an HTTP error.
 * After such a failure the next try starts with the fixed probe sample; only when the endpoint takes that one does a further failure
 * count against the medium. The code is kept as `lastFailure` of the job, so this also holds after a restart.
 * @param {string} code Closed code of the instance runtime.
 * @returns {boolean}
 */
export function isAmbiguousMediaFailure(code) {
  return code === "timeout" || code === "transport" || /^http-\d+$/.test(String(code));
}

/**
 * Remember the last failure of a job without counting an attempt.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} jobId
 * @param {string} reason Closed code.
 * @returns {boolean} False for an unknown job.
 */
export function noteMediaJobFailure(baseDbPath, agentId, jobId, reason) {
  const path = jobPathOf(baseDbPath, agentId, jobId);
  if (!path) return false;
  writeJobFile(path, { ...JSON.parse(readFileSync(path, "utf8")), lastFailure: String(reason).slice(0, 200) });
  return true;
}

/**
 * Count a failed attempt of a job; drops it at `maxAttempts`.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} jobId
 * @param {{maxAttempts?: number, reason?: string}} [options]
 * @returns {{attempts: number, dropped: boolean}|null} Null for an unknown job.
 */
export function recordMediaJobAttempt(baseDbPath, agentId, jobId, { maxAttempts = 3, reason = "" } = {}) {
  const path = jobPathOf(baseDbPath, agentId, jobId);
  if (!path) return null;
  const job = JSON.parse(readFileSync(path, "utf8"));
  const attempts = (Number(job.attempts) || 0) + 1;
  if (attempts >= maxAttempts) {
    unlinkSync(path);
    return { attempts, dropped: true };
  }
  writeJobFile(path, { ...job, attempts, lastFailure: String(reason).slice(0, 200) });
  return { attempts, dropped: false };
}

/**
 * Delete seen markers older than `olderThanMs`. A medium whose marker is gone may be offered again; the worker then finds its row.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {{olderThanMs?: number, now?: number}} [options]
 * @returns {number} Markers deleted.
 */
export function pruneMediaSeen(baseDbPath, agentId, { olderThanMs = 30 * 86_400_000, now = Date.now() } = {}) {
  const dir = queueDir(baseDbPath, agentId, { create: false });
  if (!dir) return 0;
  let removed = 0;
  for (const name of readdirSync(join(dir, SEEN_DIR))) {
    if (!JOB_ID.test(name)) continue;
    const path = join(dir, SEEN_DIR, name);
    if (now - statSync(path).mtimeMs > olderThanMs) {
      rmSync(path, { force: true });
      removed += 1;
    }
  }
  return removed;
}

/**
 * Give waiting jobs their attempts back (administrator action `media retry`): the counter and the last failure are cleared, the job
 * file stays where it is. Jobs that were dropped at `maxAttempts` are gone and not restored; their medium is offered again only after
 * its seen marker was pruned.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @returns {number} Jobs that were reset (only those with attempts above zero count).
 */
export function resetMediaJobAttempts(baseDbPath, agentId) {
  const dir = queueDir(baseDbPath, agentId, { create: false });
  if (!dir) return 0;
  let reset = 0;
  for (const name of jobFiles(dir)) {
    const path = join(dir, name);
    try {
      const job = JSON.parse(readFileSync(path, "utf8"));
      if (!(Number(job.attempts) > 0)) continue;
      const { attempts: _attempts, lastFailure: _lastFailure, ...rest } = job;
      writeJobFile(path, rest);
      reset += 1;
    } catch (error) {
      safeWarn(null, "media-queue", error, { op: "reset", agentId });
    }
  }
  return reset;
}

/**
 * Remove every waiting job of one agent (administrator action `media queue clear`). The seen markers stay, so the media are not offered again
 * by the next hook.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @returns {number} Jobs removed.
 */
export function clearMediaJobs(baseDbPath, agentId) {
  const dir = queueDir(baseDbPath, agentId, { create: false });
  if (!dir) return 0;
  let removed = 0;
  for (const name of jobFiles(dir)) {
    try {
      unlinkSync(join(dir, name));
      removed += 1;
    } catch (error) {
      safeWarn(null, "media-queue", error, { op: "clear", agentId });
    }
  }
  return removed;
}

/**
 * Agents that have a queue directory (a dot directory is skipped).
 * @param {string} baseDbPath
 * @returns {string[]} Valid agent ids.
 */
export function listMediaQueueAgents(baseDbPath) {
  const root = join(baseDbPath, MEDIA_QUEUE_DIR);
  if (!existsSync(root)) return [];
  const ids = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    try {
      ids.push(safeAgentId(entry.name));
    } catch (error) {
      safeDebug(null, "media-queue.agent-dir", error);
    }
  }
  return ids;
}
