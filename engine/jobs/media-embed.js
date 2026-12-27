/**
 * engine/jobs/media-embed.js: the media worker (spec v2 5.4, 8.2 package B1-7).
 *
 * Step 2 of the media capture: it reads the jobs the `agent_end` hook left in `<baseDbPath>/.media-queue/<agentId>/`, checks the file
 * again, finds the real type by magic bytes, hashes, prepares (ffmpeg only behind the admin switch), copies the blob, embeds in the
 * background class of the shared instance and writes the row. After an image row it records a describe todo when the optional
 * description is on (`engine/jobs/media-describe.js`).
 *
 * Not an entry of `JOB_TABLE` (V2-14): `/plur1bus media run` and the timer of `adapter/openclaw/register-media-worker.js` call it.
 *
 * Outcomes of a job (never mixed up, because a dropped job keeps its seen marker and the medium is lost):
 *   - done: row written, or the row exists already (`duplicate`).
 *   - rejected (terminal, job removed): wrong or unknown type, no decoder, over a limit, path outside the roots, store full.
 *   - deferred (no attempt counted, this agent's jobs of the same kind back off): instance unavailable, busy, maintenance gate closed, no
 *     media identity yet, and the first timeout, broken connection or HTTP error of a medium (`isAmbiguousMediaFailure`).
 *   - counted failure (bounded by `capture.maxAttempts`, default 3, with a delay): `blob_missing`, a host fault or a timeout in the
 *     preparation, a bad answer of the endpoint, and a further timeout, broken connection or HTTP error right after the endpoint embedded the probe sample.
 * The worker runs only while `capture.mode` is `on`: the blob limits are required then (spec 3.3) and a job is never taken in `shadow`.
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()` by `adapter/openclaw/register-media-worker.js` and the `media` command).
 */

import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allowedInboundRoots, checkInboundPath } from "../capture/media-intake.js";
import { normalizeMediaSpaceConfig } from "../../lib/media/config.js";
import { sha256Hex } from "../../lib/media/blob-store.js";
import {
  MEDIA_QUEUE_DIR, countMediaJobs, isAmbiguousMediaFailure, isMediaMessageForgotten, isMediaRowDeleted, listMediaJobs, markMediaJobDeleted, noteMediaJobFailure, pruneMediaSeen, recordMediaJobAttempt,
  removeMediaJob, sweepMediaQueueTemp,
} from "../../lib/media/queue.js";
import { sniffMediaType } from "../../lib/media/sniff.js";
import { prepareAudio, prepareImage } from "../../lib/media/transcode.js";
import { classifySensitivityByRules } from "../../lib/sensitivity.js";
import { sessionChatRoute } from "../../lib/chat-route.js";
import { safeDebug, safeWarn } from "../../lib/safe-logging.js";
import { resolveInside, safeAgentId } from "../../lib/sql-safety.js";
import { mediaRowId } from "../store/media-db.js";
import { countDescribeTodos, describedInLastHour, enqueueDescribeTodo, runDescribePass } from "./media-describe.js";

/** Jobs one pass takes per agent. */
export const MEDIA_JOBS_PER_PASS = 5;
/** Time one pass may use before it stops taking new jobs. */
export const MEDIA_PASS_BUDGET_MS = 120_000;
/** Delay before a job with a counted failure is tried again (in memory; a restart tries at once). */
export const MEDIA_RETRY_DELAY_MS = 5 * 60_000;
/** First and largest wait after a deferral, per agent and kind of medium. */
export const MEDIA_BACKOFF_MS = Object.freeze({ min: 30_000, max: 10 * 60_000 });
/** Time between two housekeeping runs of one agent (retention, archive expiry, orphan blobs, old seen markers). */
export const MEDIA_HOUSEKEEPING_MS = 6 * 3_600_000;
/** Interval of the worker timer without and with waiting work. */
export const MEDIA_TICK_MS = Object.freeze({ idle: 60_000, busy: 3_000, first: 10_000 });

const DEFERRED_CODES = new Set(["no-runtime", "no-candidate", "busy", "timeout", "transport", "aborted", "shutdown", "credential-rejected",
  "no-credential", "capability-missing", "url-policy", "egress-blocked", "dns", "unavailable"]);
const TERMINAL_CODES = new Set(["unsupported-format", "too-large", "invalid-input"]);
const MEDIA_KINDS = ["image", "audio"];

/**
 * Classify the failure code of the embedding provider.
 * @param {string} code Closed code of the instance runtime or the provider.
 * @returns {"deferred"|"rejected"|"counted"}
 */
export function classifyEmbedFailure(code) {
  if (DEFERRED_CODES.has(code) || isAmbiguousMediaFailure(code)) return "deferred";
  if (TERMINAL_CODES.has(code)) return "rejected";
  return "counted";
}

/** Counter name part of a reason or code: lower snake case (`no-candidate` becomes `no_candidate`). */
const part = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

const backoffKey = (agentId, kind) => `${agentId}\0${kind}`;

function bump(counters, name, by = 1) {
  counters[name] = (counters[name] ?? 0) + by;
}

/** Read a file with `O_NOFOLLOW` and refuse more than `maxBytes`. */
function readBounded(path, maxBytes) {
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: "not_file" };
    if (maxBytes !== null && st.size > maxBytes) return { error: "too_large" };
    const buffer = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const read = readSync(fd, buffer, offset, st.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return { buffer: offset === st.size ? buffer : buffer.subarray(0, offset) };
  } finally {
    closeSync(fd);
  }
}

function audioFormatOf(ext) {
  return ext === "mp3" || ext === "flac" ? ext : "wav";
}

/**
 * Create the media worker of one gateway generation.
 * @param {object} deps
 * @param {() => unknown} deps.getConfig Raw `mediaSpace` block (read on every pass, so a config change applies).
 * @param {() => Promise<object>} deps.getSpace Media space of the engine (`lib/media/space.js`).
 * @param {() => object|null} deps.getEmbedder Media embedding provider (`lib/providers/embedding-media-inference.js`), or null.
 * @param {() => object|null} [deps.getRuntime] Instance runtime for the image description.
 * @param {() => Promise<object|null>|object|null} [deps.getLifecycle] Media lifecycle (`lib/media/delete.js`) for the housekeeping.
 * @param {string} deps.baseDbPath
 * @param {string} [deps.stateDir] Host state directory (its `media/inbound` is an allowed root).
 * @param {() => string} [deps.archiveDir] Archive root of the housekeeping.
 * @param {(operation: string) => void} [deps.gate] Maintenance gate (throws `migration_switching` while a re-embedding holds it).
 * @param {() => boolean} [deps.allowFlac] Whether the depth probe confirmed FLAC.
 * @param {Function} [deps.execFile] Injected ffmpeg runner (tests).
 * @param {object} [deps.ffmpegOptions] Extra options for the preparation (tests: `wrappers`, `tempRoot`, `platform`).
 * @param {object|null} [deps.logger]
 * @param {() => number} [deps.now]
 * @param {typeof setTimeout} [deps.setTimer]
 * @param {typeof clearTimeout} [deps.clearTimer]
 * @param {(sessionKey: string) => string} [deps.provePrincipal] Proved user of an old session for the reconcile run (default none).
 * @param {(job: {agentId: string, workspaceDir: string, sessionKey?: string}) => boolean} [deps.isWorkspaceOff] Whether the workspace is switched off; its work waits.
 * @param {Function} [deps.readTranscriptEvents] Reader of the reconcile run (tests).
 * @returns {{runOnce: Function, retryNow: Function, start: Function, stop: Function, withPaused: Function, status: Function, rebind: Function, counters: Function, reconcile: Function}}
 */
export function createMediaWorker(initial) {
  let deps = { ...initial };
  const counters = {};
  const notBefore = new Map();
  const backoff = new Map();
  const paused = new Map();
  /** Work of the current pass per agent (jobs, description): what `withPaused` waits for. The housekeeping is not part of it. */
  const active = new Map();
  const lastHousekeeping = new Map();
  /** Agents whose waiting work belongs to switched-off workspaces only. */
  const allOff = new Set();
  let inflight = null;
  let timer = null;
  let started = false;
  let stopped = false;
  let abort = new AbortController();
  let lastRun = null;

  const now = () => (typeof deps.now === "function" ? deps.now() : Date.now());
  const setTimer = (...args) => (deps.setTimer ?? setTimeout)(...args);
  const clearTimer = (handle) => (deps.clearTimer ?? clearTimeout)(handle);

  function config() {
    return normalizeMediaSpaceConfig(deps.getConfig());
  }

  function agentIds() {
    const root = join(deps.baseDbPath, MEDIA_QUEUE_DIR);
    if (!existsSync(root)) return [];
    const ids = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      try {
        ids.push(safeAgentId(entry.name));
      } catch (error) {
        safeDebug(deps.logger, "media-worker.agent-dir", error);
      }
    }
    return ids;
  }

  function accountDirOf(job) {
    const { provider, accountId, kind } = sessionChatRoute(job.sessionKey);
    return kind === "direct" && provider === "telegram" && accountId ? `tg-${accountId}` : "";
  }

  /** Remember the workspace of an agent next to its queue, so the housekeeping can audit after a restart. */
  function rememberWorkspace(agentId, workspaceDir) {
    if (typeof workspaceDir !== "string" || !workspaceDir) return;
    try {
      const dir = resolveInside(join(deps.baseDbPath, MEDIA_QUEUE_DIR), agentId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, "workspace.json");
      let known = "";
      try { known = JSON.parse(readFileSync(file, "utf8"))?.workspaceDir ?? ""; } catch (error) { if (error?.code !== "ENOENT") safeDebug(deps.logger, "media-worker.workspace", error); }
      if (known !== workspaceDir) writeFileSync(file, JSON.stringify({ workspaceDir }), { mode: 0o600 });
    } catch (error) {
      safeWarn(deps.logger, "media-worker.workspace", error, { agentId });
    }
  }

  function knownWorkspace(agentId) {
    try {
      return JSON.parse(readFileSync(join(deps.baseDbPath, MEDIA_QUEUE_DIR, safeAgentId(agentId), "workspace.json"), "utf8"))?.workspaceDir ?? "";
    } catch (error) {
      if (error?.code !== "ENOENT") safeDebug(deps.logger, "media-worker.workspace-read", error);
      return "";
    }
  }

  /** Whether the work of a workspace waits because PLUR1BUS is switched off there. */
  function workspaceOff(agentId, { workspaceDir, sessionKey }) {
    return deps.isWorkspaceOff?.({ agentId, workspaceDir: workspaceDir || knownWorkspace(agentId), sessionKey }) === true;
  }

  /** Run `fn` as work of one agent that a pause waits for. */
  function track(agentId, fn) {
    const work = Promise.resolve().then(fn);
    const set = active.get(agentId) ?? new Set();
    set.add(work);
    active.set(agentId, set);
    const done = () => {
      set.delete(work);
      if (set.size === 0 && active.get(agentId) === set) active.delete(agentId);
    };
    work.then(done, done);
    return work;
  }

  function terminal(agentId, job, reason) {
    removeMediaJob(deps.baseDbPath, agentId, job.id);
    notBefore.delete(job.id);
    bump(counters, "rejected");
    bump(counters, `rejected_${part(reason)}`);
    return { state: "rejected", reason };
  }

  function countedFailure(agentId, job, reason, cfg) {
    const attempt = recordMediaJobAttempt(deps.baseDbPath, agentId, job.id, { maxAttempts: cfg.capture.maxAttempts ?? 3, reason });
    bump(counters, reason === "blob_missing" ? "blobMissing" : "failed");
    if (!attempt || attempt.dropped) {
      notBefore.delete(job.id);
      bump(counters, "dropped");
      bump(counters, `dropped_${part(reason)}`);
      return { state: "dropped", reason };
    }
    notBefore.set(job.id, now() + MEDIA_RETRY_DELAY_MS);
    return { state: "retry", reason };
  }

  function deferred(reason) {
    bump(counters, "deferred");
    bump(counters, `deferred_${part(reason)}`);
    return { state: "deferred", reason };
  }

  /** Resolve and read the file of a job again; every check of the hook is repeated. */
  function readJobFile(job, cfg) {
    const accountDir = accountDirOf(job);
    const roots = allowedInboundRoots({ workspaceDirs: [job.workspaceDir], stateDir: deps.stateDir ?? "", accountDir });
    let target = "";
    if (job.ref?.type === "path" && typeof job.ref.path === "string") {
      target = job.ref.path;
    } else if (job.ref?.type === "hostRef" && typeof job.ref.ref === "string") {
      const id = /^media:\/\/inbound\/([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/.exec(job.ref.ref)?.[1];
      // Only the agent's own Telegram account, never a search over accounts (Patch #29 would find foreign files).
      if (!id || !accountDir || job.ref.accountDir !== accountDir || !deps.stateDir) return { reject: "foreign_account" };
      target = join(deps.stateDir, "media", "inbound", accountDir, id);
    } else {
      return { reject: "bad_ref" };
    }
    return { roots, target };
  }

  async function processJob(agentId, job, cfg, signal) {
    if (!job || typeof job !== "object" || job.agentId !== agentId || !MEDIA_KINDS.includes(job.kind)) return terminal(agentId, { id: job?.id }, "bad_job");
    if (!cfg.modalities[job.kind]) return terminal(agentId, job, "modality_off");
    // Jobs queued before an administrator switched a chat kind off are not embedded afterwards.
    const chatKind = job.chatKind ?? sessionChatRoute(job.sessionKey).kind;
    if (!((chatKind === "direct" && cfg.effective.chatKinds.direct) || (chatKind === "group" && cfg.effective.chatKinds.group))) return terminal(agentId, job, "chat_kind_off");
    rememberWorkspace(agentId, job.workspaceDir);
    const located = readJobFile(job, cfg);
    if (located.reject) return terminal(agentId, job, located.reject);
    const checked = await checkInboundPath(located.target, located.roots);
    if (!checked.ok && checked.reason === "unreadable") return countedFailure(agentId, job, "read", cfg);
    if (!checked.ok) return checked.reason === "missing" ? countedFailure(agentId, job, "blob_missing", cfg) : terminal(agentId, job, `path_${checked.reason}`);
    const maxFileBytes = cfg.capture.maxFileBytes;
    if (maxFileBytes !== null && checked.size > maxFileBytes) return terminal(agentId, job, "too_large");
    let read;
    try {
      read = readBounded(checked.path, maxFileBytes);
    } catch (error) {
      if (error?.code === "ENOENT") return countedFailure(agentId, job, "blob_missing", cfg);
      if (error?.code === "ELOOP") return terminal(agentId, job, "path_symlink");
      safeWarn(deps.logger, "media-worker.read", error, { agentId });
      return countedFailure(agentId, job, "read", cfg);
    }
    if (read.error) return terminal(agentId, job, read.error);
    const original = read.buffer;

    // The sniffed type decides, never the kind of the host or a file name.
    const sniffed = sniffMediaType(original);
    if (!sniffed || sniffed.kind !== job.kind) return terminal(agentId, job, sniffed && sniffed.kind === "container" ? "format" : "type_mismatch");
    if (!cfg.modalities[sniffed.kind]) return terminal(agentId, job, "modality_off");
    const mediaSha256 = sha256Hex(original);
    // A job without a host message id gets a stand-in from the job id, so its row id stays deterministic.
    // The host's opaque ids are `msg-<64 hex>`; the stand-in has that shape, so the store keeps it.
    const sourceMessageId = job.sourceMessageId || `msg-${createHash("sha256").update(JSON.stringify(["plur1bus-media-job-v1", job.id])).digest("hex")}`;
    const index = Number.isSafeInteger(job.mediaIndex) && job.mediaIndex >= 0 ? job.mediaIndex : 0;
    const rowId = mediaRowId({ sourceMessageId, index, mediaSha256 });
    // Intake may have queued the medium while its message was being forgotten.
    if (isMediaMessageForgotten(deps.baseDbPath, agentId, job.sourceMessageId)) return terminal(agentId, job, "deleted");
    // A medium that was deleted for good is not taken again, also not after its seen marker was pruned.
    if (isMediaRowDeleted(deps.baseDbPath, agentId, rowId)) {
      // Remember the job id too (a deletion from before the intake check existed): intake then stops offering it.
      try {
        markMediaJobDeleted(deps.baseDbPath, agentId, job.id);
      } catch (error) {
        safeWarn(deps.logger, "media-worker.job-tombstone", error, { agentId });
      }
      return terminal(agentId, job, "deleted");
    }
    const space = await deps.getSpace();
    let existing;
    try {
      existing = await space.store.getRow(agentId, rowId);
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("media_identity")) return deferred("no_identity");
      // A damaged, missing or undecided room register (B1-13) is a wait, never a failed attempt: the queue keeps the job.
      if (typeof error?.code === "string" && error.code.startsWith("media_register")) return deferred("register");
      if (error?.code !== "PLUR1BUS_AMBIGUOUS_ID") throw error;
      existing = true; // Stored, even more than once.
    }
    if (existing) {
      removeMediaJob(deps.baseDbPath, agentId, job.id);
      bump(counters, "duplicate");
      return { state: "duplicate", rowId };
    }

    // A switching or sealed store refuses before the expensive preparation; the check before the embed call below stays (it can change meanwhile).
    try {
      deps.gate?.("media-embed");
    } catch (error) {
      if (error?.code === "migration_switching") return deferred("maintenance");
      throw error;
    }
    const limits = { maxFileBytes, maxAudioSeconds: cfg.capture.maxAudioSeconds, maxImagePixels: cfg.capture.maxImagePixels };
    const prepOptions = {
      ffmpeg: { enabled: cfg.transcode.ffmpeg, path: cfg.transcode.ffmpegPath }, limits, imageMaxEdgePx: cfg.blob.imageMaxEdgePx,
      allowFlac: deps.allowFlac?.() === true, logger: deps.logger, ...(deps.execFile ? { execFile: deps.execFile } : {}), ...deps.ffmpegOptions,
    };
    const prepared = sniffed.kind === "audio" ? await prepareAudio(original, prepOptions) : await prepareImage(original, prepOptions);
    // A full disk, a process that could not start or one that ran out of time on a busy machine is no verdict on the medium: try again
    // like a failed read or write. A medium that always hangs ends at `capture.maxAttempts`.
    if (!prepared.ok && (prepared.state === "failed" || prepared.reason === "timeout")) return countedFailure(agentId, job, `prepare_${prepared.reason}`, cfg);
    if (!prepared.ok) return terminal(agentId, job, prepared.state === "no_decoder" ? "no_decoder" : prepared.reason ?? "rejected");

    // The copy is the original for audio and the prepared image for images (spec 4.4, 9.4).
    const blobBytes = sniffed.kind === "audio" ? original : prepared.buffer;
    const blobExt = sniffed.kind === "audio" ? sniffed.ext : prepared.ext;
    const blobs = space.blobsFor(agentId);
    const maxStoreBytes = cfg.blob.maxStoreBytes;
    if (maxStoreBytes !== null && blobBytes.length <= (cfg.blob.maxBlobBytes ?? 0) && blobs.usageBytes() + blobBytes.length > maxStoreBytes) return terminal(agentId, job, "store_limit");

    try {
      deps.gate?.("media-embed");
    } catch (error) {
      if (error?.code === "migration_switching") return deferred("maintenance");
      throw error;
    }
    const embedder = deps.getEmbedder?.() ?? null;
    if (!embedder) return deferred("no_embedder");
    // The last request for this medium failed without telling whose fault it was: see first whether the endpoint works.
    const suspect = isAmbiguousMediaFailure(job.lastFailure);
    if (suspect) {
      const probe = await embedder.probeMedia({ modality: sniffed.kind, cls: "background", signal });
      if (!probe.ok) return deferred(String(probe.code));
    }
    const embedded = await embedder.embedMedia({
      modality: sniffed.kind, bytes: prepared.buffer, mime: prepared.mime, format: audioFormatOf(prepared.ext), cls: "background", signal,
    });
    if (!embedded.ok) {
      const code = String(embedded.code);
      const kind = classifyEmbedFailure(code);
      if (kind === "rejected") return terminal(agentId, job, code);
      if (kind === "counted" || (suspect && isAmbiguousMediaFailure(code))) return countedFailure(agentId, job, code, cfg);
      if (isAmbiguousMediaFailure(code)) noteMediaJobFailure(deps.baseDbPath, agentId, job.id, code);
      return deferred(code);
    }

    const text = typeof job.derivedText === "string" && job.derivedTextSource === "host-transcript" ? job.derivedText : "";
    const rules = text ? classifySensitivityByRules(text) : null;
    let written;
    try {
      written = await space.writeMedium(agentId, {
        blob: { bytes: blobBytes, ext: blobExt },
        row: {
          sourceMessageId, index, mediaSha256, modality: sniffed.kind, vector: embedded.vector,
          sessionKey: job.sessionKey, origin: job.origin, ownerUserId: job.userPrincipal || "", sourceTurnId: job.turnId || "",
          sourceMessageRole: job.role || "user", sourceTimestamp: job.messageTimestamp || 0, mime: prepared.mime, origBytes: original.length,
          durationMs: job.hints?.durationMs ?? 0, width: sniffed.width ?? job.hints?.width ?? 0, height: sniffed.height ?? job.hints?.height ?? 0,
          fingerprintId: embedder.fingerprintId ?? "", hostRef: job.ref?.type === "hostRef" ? job.ref.ref : "",
          ...(text ? { text, derivedTextSource: "host-transcript", derivedTextMachine: true, sensitivity: rules.sensitivity, sensitivitySource: rules.source } : {}),
        },
      });
    } catch (error) {
      if (error?.code === "migration_switching") return deferred("maintenance");
      if (typeof error?.code === "string" && error.code.startsWith("media_identity")) return deferred("no_identity");
      if (typeof error?.code === "string" && error.code.startsWith("media_register")) return deferred("register");
      if (error?.code === "media_limits_missing") return deferred("no_limits");
      safeWarn(deps.logger, "media-worker.write", error, { agentId });
      return countedFailure(agentId, job, "write", cfg);
    }
    removeMediaJob(deps.baseDbPath, agentId, job.id);
    notBefore.delete(job.id);
    bump(counters, "embedded");
    bump(counters, `embedded_${sniffed.kind}`);
    if (written.blobState && written.blobState !== "ok") bump(counters, `blob_${written.blobState}`);
    if (sniffed.kind === "image" && cfg.effective.describe) {
      try {
        enqueueDescribeTodo(deps.baseDbPath, agentId, { rowId: written.id, workspaceDir: job.workspaceDir }, { now: now(), logger: deps.logger });
      } catch (error) {
        safeWarn(deps.logger, "media-worker.describe-todo", error, { agentId });
      }
    }
    return { state: "embedded", rowId: written.id };
  }

  async function housekeeping(agentId, cfg) {
    const last = lastHousekeeping.get(agentId) ?? 0;
    if (now() - last < MEDIA_HOUSEKEEPING_MS) return null;
    const workspaceDir = knownWorkspace(agentId);
    const lifecycle = typeof deps.getLifecycle === "function" ? await deps.getLifecycle() : null;
    if (!lifecycle || !workspaceDir || typeof deps.archiveDir !== "function") return null;
    lastHousekeeping.set(agentId, now());
    try {
      pruneMediaSeen(deps.baseDbPath, agentId, { now: now() });
      sweepMediaQueueTemp(deps.baseDbPath, agentId, { now: now() });
      const outcome = await lifecycle.runCleanup({ agentId, archiveDir: deps.archiveDir(), workspaceDir });
      bump(counters, "housekeeping");
      return outcome;
    } catch (error) {
      safeWarn(deps.logger, "media-worker.housekeeping", error, { agentId });
      bump(counters, "housekeepingFailed");
      return null;
    }
  }

  async function passForAgent(agentId, cfg, { maxJobs, signal, budgetMs }) {
    const result = { agentId, processed: 0, embedded: 0, deferred: null };
    if (paused.has(agentId)) return { ...result, skipped: "paused" };
    // Per kind: an endpoint without a working audio embedding must not hold up the images.
    const waits = (kind) => now() < (backoff.get(backoffKey(agentId, kind))?.until ?? 0);
    const began = now();
    const list = (limit) => listMediaJobs(deps.baseDbPath, agentId, { limit, logger: deps.logger });
    const off = new Map();
    const isOff = (job) => {
      if (!off.has(job.workspaceDir)) off.set(job.workspaceDir, workspaceOff(agentId, job));
      return off.get(job.workspaceDir);
    };
    let queued = list(MEDIA_KINDS.some(waits) ? Infinity : 200);
    // Jobs of a switched-off workspace at the head must not hide the others.
    if (queued.length === 200 && queued.every(isOff)) queued = list(Infinity);
    const usable = queued.filter((job) => !isOff(job));
    if (queued.length > 0 && usable.length === 0) return { ...result, skipped: "workspace_disabled" };
    const jobs = usable.filter((job) => (notBefore.get(job.id) ?? 0) <= now());
    if (jobs.length > 0 && jobs.every((job) => waits(job.kind))) return { ...result, skipped: "backoff" };
    for (const job of jobs) {
      if (waits(job.kind)) continue;
      if (signal.aborted || stopped || paused.has(agentId) || result.processed >= maxJobs || now() - began > budgetMs) break;
      // Asked again: the workspace may have been switched off during the pass.
      if (workspaceOff(agentId, job)) continue;
      let outcome;
      try {
        outcome = await processJob(agentId, job, cfg, signal);
      } catch (error) {
        safeWarn(deps.logger, "media-worker.job", error, { agentId });
        outcome = countedFailure(agentId, job, "error", cfg);
      }
      result.processed += 1;
      if (outcome.state === "embedded") result.embedded += 1;
      const key = backoffKey(agentId, job.kind);
      if (outcome.state === "deferred") {
        const next = Math.min(MEDIA_BACKOFF_MS.max, (backoff.get(key)?.ms ?? MEDIA_BACKOFF_MS.min / 2) * 2);
        backoff.set(key, { ms: next, until: now() + next, reason: outcome.reason });
        result.deferred = outcome.reason;
      } else {
        backoff.delete(key);
      }
    }
    return result;
  }

  async function describeForAgent(agentId, cfg, signal) {
    if (!cfg.effective.describe || paused.has(agentId) || signal.aborted) return null;
    const space = await deps.getSpace();
    return runDescribePass({
      isOff: (todo) => workspaceOff(agentId, todo), agentId, baseDbPath: deps.baseDbPath, space, runtime: deps.getRuntime?.() ?? null, config: cfg, gate: deps.gate, signal,
      now: now, logger: deps.logger, counters,
    });
  }

  async function runPass({ agentId = null, maxJobs = MEDIA_JOBS_PER_PASS, budgetMs = MEDIA_PASS_BUDGET_MS } = {}) {
    const cfg = config();
    lastRun = now();
    const summary = { status: "ok", capture: cfg.effective.captureMode, agents: [], describe: [] };
    if (!cfg.enabled) return { ...summary, status: "disabled" };
    const ids = agentId ? [safeAgentId(agentId)] : agentIds();
    for (const id of ids) {
      if (stopped) break;
      try {
        if (cfg.effective.captureMode === "on") {
          const pass = await track(id, () => passForAgent(id, cfg, { maxJobs, signal: abort.signal, budgetMs }));
          summary.agents.push(pass);
          const described = await track(id, () => describeForAgent(id, cfg, abort.signal)).catch((error) => {
            safeWarn(deps.logger, "media-worker.describe", error, { agentId: id });
            return { status: "failed", reason: "error" };
          });
          const jobsOff = pass.skipped === "workspace_disabled" || countMediaJobs(deps.baseDbPath, id) === 0;
          const todosOff = described?.reason === "workspace_disabled" || countDescribeTodos(deps.baseDbPath, id) === 0;
          if (jobsOff && todosOff) allOff.add(id); else allOff.delete(id);
          if (described && described.status !== "idle" && described.status !== "disabled") summary.describe.push({ agentId: id, ...described });
        }
        await housekeeping(id, cfg);
      } catch (error) {
        // One agent's damaged queue must not hold up the agents after it.
        safeWarn(deps.logger, "media-worker.agent", error, { agentId: id });
        summary.status = "failed";
      }
    }
    if (cfg.effective.captureMode !== "on") summary.status = "capture_not_on";
    return summary;
  }

  function hasWaitingWork() {
    try {
      const { captureMode, describe } = config().effective;
      return captureMode === "on" && agentIds().some((id) => !allOff.has(id) && (countMediaJobs(deps.baseDbPath, id) > 0
        || (describe && countDescribeTodos(deps.baseDbPath, id) > 0)));
    } catch (error) {
      safeDebug(deps.logger, "media-worker.waiting", error);
      return false;
    }
  }

  function schedule(delay) {
    if (!started || stopped) return;
    clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      void runOnce().catch((error) => safeWarn(deps.logger, "media-worker.tick", error)).finally(() => schedule(hasWaitingWork() ? MEDIA_TICK_MS.busy : MEDIA_TICK_MS.idle));
    }, delay);
    timer?.unref?.();
  }

  /**
   * Run one pass now. Single flight: a second call while a pass runs returns the running pass.
   * @param {{agentId?: string|null, maxJobs?: number, budgetMs?: number}} [options]
   * @returns {Promise<object>} Summary of the pass.
   */
  function runOnce(options = {}) {
    if (stopped) return Promise.resolve({ status: "stopped", agents: [], describe: [] });
    inflight ??= runPass(options).finally(() => { inflight = null; });
    return inflight;
  }

  /**
   * Run one pass now for jobs that wait after a failure (administrator action `media retry`): the waiting times of the agent are dropped first.
   * A pass that already runs has chosen its jobs, so the new one follows it.
   * @param {{agentId?: string|null}} [options]
   * @returns {Promise<object>} Summary of the pass.
   */
  async function retryNow({ agentId = null } = {}) {
    if (inflight) {
      try { await inflight; } catch (error) { safeDebug(deps.logger, "media-worker.retry-wait", error); }
    }
    for (const id of agentId ? [safeAgentId(agentId)] : agentIds()) {
      for (const kind of MEDIA_KINDS) backoff.delete(backoffKey(id, kind));
      for (const job of listMediaJobs(deps.baseDbPath, id, { limit: Infinity, logger: deps.logger })) notBefore.delete(job.id);
    }
    return runOnce({ agentId });
  }

  return {
    runOnce,
    retryNow,
    /** Start the timer loop: exactly one unref'ed timer. Does nothing when started already. */
    start() {
      if (started && !stopped) return;
      started = true;
      stopped = false;
      abort = new AbortController();
      schedule(MEDIA_TICK_MS.first);
    },
    /** Stop the loop, abort the running request and wait for the running pass. Idempotent. */
    async stop() {
      stopped = true;
      started = false;
      clearTimer(timer);
      timer = null;
      abort.abort(new Error("media worker stopped"));
      try {
        await inflight;
      } catch (error) {
        safeDebug(deps.logger, "media-worker.stop", error);
      }
    },
    /**
     * Pause the worker for one agent while `fn` runs (a hard delete rewrites the media table; the worker must not write meanwhile).
     * @template T
     * @param {string} agentId
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    async withPaused(agentId, fn) {
      const id = safeAgentId(agentId);
      paused.set(id, (paused.get(id) ?? 0) + 1);
      try {
        // Waits for the jobs of this agent that run now, not for the whole pass: the housekeeping of a pass calls this too (a hard delete
        // of an expired row), and a wait for the pass would be a wait for itself.
        try { await Promise.allSettled([...(active.get(id) ?? [])]); } catch (error) { safeDebug(deps.logger, "media-worker.pause-wait", error); }
        return await fn();
      } finally {
        const left = (paused.get(id) ?? 1) - 1;
        if (left <= 0) paused.delete(id); else paused.set(id, left);
      }
    },
    /**
     * Run the reconcile pass of one agent (option `reconcile.enabled`, spec 5.7). Only on explicit call, never from the timer.
     * @param {{agentId: string, sinceMs: number, untilMs?: number, limit?: number, workspaceDir?: string}} input An explicit window is required.
     * @returns {Promise<object>} Result of `lib/media/reconcile.js`.
     */
    async reconcile({ agentId, sinceMs, untilMs, limit, workspaceDir }) {
      const { runReconcile } = await import("../../lib/media/reconcile.js");
      const id = safeAgentId(agentId);
      return runReconcile({
        config: deps.getConfig(), agentId: id, baseDbPath: deps.baseDbPath, stateDir: deps.stateDir ?? "", sinceMs, untilMs, limit,
        workspaceDir: workspaceDir || knownWorkspace(id), provePrincipal: deps.provePrincipal ?? (() => ""), logger: deps.logger, now,
        ...(deps.readTranscriptEvents ? { readEvents: deps.readTranscriptEvents } : {}),
      });
    },
    /** Swap the dependencies of a new gateway generation without a second timer. */
    rebind(next) {
      deps = { ...deps, ...next };
    },
    /** @returns {Record<string, number>} Copy of the counters. */
    counters: () => ({ ...counters }),
    /**
     * Status without content: counters, waiting jobs per agent, describe state.
     * @returns {object}
     */
    status() {
      let cfg = null;
      try { cfg = config(); } catch (error) { safeDebug(deps.logger, "media-worker.status-config", error); }
      const agents = [];
      try {
        for (const id of agentIds()) {
          const [wait] = MEDIA_KINDS.map((kind) => backoff.get(backoffKey(id, kind))).filter(Boolean).sort((a, b) => b.until - a.until);
          agents.push({
            agentId: id, queued: countMediaJobs(deps.baseDbPath, id), describeQueued: countDescribeTodos(deps.baseDbPath, id),
            describedLastHour: describedInLastHour(deps.baseDbPath, id, now()), paused: paused.has(id),
            ...(wait ? { backoffUntil: wait.until, backoffReason: wait.reason } : {}),
          });
        }
      } catch (error) {
        safeDebug(deps.logger, "media-worker.status", error);
      }
      return { running: started && !stopped, capture: cfg?.effective.captureMode ?? "off", lastRun, counters: { ...counters }, agents };
    },
  };
}
