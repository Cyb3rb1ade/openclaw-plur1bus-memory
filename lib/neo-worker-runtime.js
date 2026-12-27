import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { getProcessSingleton, resetProcessSingleton } from "./process-singleton.js";
import { describeError } from "./log-redact.js";
import { releaseNeoLocksOfThread } from "./neo-arch.js";

const PLUGIN_ID = "memory-lancedb-namespaced";
const CAPTURE_SEGMENT = `${sep}tmp${sep}plugin-captures${sep}`;

/**
 * Worker script location that outlives the plugin generation that loaded this module.
 *
 * OpenClaw loads plugins from capture copies under `<state>/tmp/plugin-captures/…`
 * and removes copies of superseded generations. A runtime created by an earlier
 * generation would then spawn its worker from a deleted file (MODULE_NOT_FOUND on
 * OpenClaw 2026.11.5). Under a capture copy, use the installed extension instead,
 * like the feature-cron runner path.
 * @param {string} loadedPath Runner path next to this module.
 * @param {(path: string) => boolean} [exists]
 * @returns {string}
 */
export function stableNeoWorkerRunnerPath(loadedPath, exists = existsSync) {
  const index = loadedPath.indexOf(CAPTURE_SEGMENT);
  if (index < 0) return loadedPath;
  const installed = join(loadedPath.slice(0, index), "extensions", PLUGIN_ID, "lib", "neo-worker-runner.js");
  return exists(installed) ? installed : loadedPath;
}

function neoWorkerRunnerUrl() {
  const loaded = fileURLToPath(new URL("./neo-worker-runner.js", import.meta.url));
  return pathToFileURL(stableNeoWorkerRunnerPath(loaded));
}

function makeWorkerError(error) {
  if (error instanceof Error) return error;
  const err = new Error(error?.message || String(error || "Neo worker failed"));
  err.name = error?.name || "Error";
  if (error?.stack) err.stack = error.stack;
  if (error?.code) err.code = error.code;
  return err;
}

function safeWarn(logger, message) {
  try {
    logger?.warn?.(message);
  } catch (_) {
    // Logging must never make Neo worker failure handling worse.
  }
}

function cloneJobOptions(jobOptions = {}) {
  const { logger: _logger, signal: _signal, ...rest } = jobOptions || {};
  return rest;
}

/**
 * Creates a long-lived Worker Thread runtime for Neo agent_end capture/drain jobs.
 *
 * @param {object} options Runtime options.
 * @param {object} [options.logger] Optional host logger; never sent to the worker.
 * @returns {{runNeoAgentEnd: Function, close: Function}} Neo worker runtime.
 */
export const SHARED_NEO_WORKER_KEY = "plur1bus.neoWorkerRuntime.v1";

/**
 * 7.12.36: Ein Worker-Thread je Prozess. Jede Plugin-Instanz startete sonst
 * ihren eigenen (5 WorkerThreads bei 4 Instanzen, 10.09.2026); eine
 * geschlossene Laufzeit wird ersetzt.
 */
export function getSharedNeoWorkerRuntime(options = {}) {
  const existing = getProcessSingleton(SHARED_NEO_WORKER_KEY, () => createNeoWorkerRuntime(options));
  if (typeof existing.isClosed === "function" && existing.isClosed()) {
    resetProcessSingleton(SHARED_NEO_WORKER_KEY);
    return getProcessSingleton(SHARED_NEO_WORKER_KEY, () => createNeoWorkerRuntime(options));
  }
  return existing;
}

// E5 Task 5 / 7.25.4: leases held on each shared runtime. A WeakMap keyed by
// the runtime, so a runtime replaced after a direct close() takes its count
// with it. The map itself is process-wide (Symbol.for): OpenClaw loads the
// plugin from separate module copies, and a per-module map let the copy that
// retired first close the runtime another copy still held (7.25.1 live,
// 08.12.2026: "worker warm-up skipped", every Neo capture "runtime is closed").
export const NEO_WORKER_LEASES_KEY = "plur1bus.neoWorkerRuntime.leases.v1";
const neoWorkerLeaseCounts = () => getProcessSingleton(NEO_WORKER_LEASES_KEY, () => new WeakMap());

function adjustLeaseCount(runtime, delta) {
  const counts = neoWorkerLeaseCounts();
  const next = Math.max(0, (counts.get(runtime) ?? 0) + delta);
  if (next === 0) counts.delete(runtime);
  else counts.set(runtime, next);
  return next;
}

/**
 * Retains the shared runtime (creating it, or replacing a closed one, like
 * getSharedNeoWorkerRuntime). release() is idempotent per lease; the last
 * release in the whole process closes the runtime and resets the singleton if
 * it still points to it. A runtime closed directly (the OpenClaw adapter's
 * gateway_stop) makes later release() calls a no-op.
 *
 * `runtime` is the runtime held at acquire time. `healingRuntime` is a facade
 * with the same job API that follows the lease: when the held runtime was
 * closed by someone else (a retiring plugin copy, gateway_stop of an older
 * registration) and the lease is still open, the next call takes a fresh shared
 * runtime, moves the lease count to it and warns once. A released lease never
 * heals, so shutdown still lets the process exit.
 *
 * @param {object} [options] Runtime options, as for getSharedNeoWorkerRuntime.
 * @returns {{runtime: ReturnType<typeof createNeoWorkerRuntime>, healingRuntime: object, current: () => ReturnType<typeof createNeoWorkerRuntime>, release: () => Promise<void>}} The lease.
 */
export function acquireSharedNeoWorkerRuntime(options = {}) {
  const initial = getSharedNeoWorkerRuntime(options);
  let held = initial;
  adjustLeaseCount(held, 1);
  let released = false;
  let warned = false;

  const current = () => {
    if (released || !held.isClosed()) return held;
    const fresh = getSharedNeoWorkerRuntime(options);
    if (fresh === held) return held;
    adjustLeaseCount(held, -1);
    adjustLeaseCount(fresh, 1);
    held = fresh;
    if (!warned) {
      warned = true;
      safeWarn(options.logger, "plur1bus-neo: Neo worker runtime was closed while this plugin instance still held it; took a new one");
    }
    return held;
  };

  const release = async () => {
    if (released) return;
    released = true;
    const runtime = held;
    if (adjustLeaseCount(runtime, -1) > 0) return;
    if (runtime.isClosed()) return;
    // Only the runtime the singleton still points to is reset; an orphan
    // nobody leases any more is closed all the same.
    if (globalThis[Symbol.for(SHARED_NEO_WORKER_KEY)] === runtime) resetProcessSingleton(SHARED_NEO_WORKER_KEY);
    await runtime.close();
  };

  const healingRuntime = {
    runNeoAgentEnd: (event, ctx, jobOptions) => current().runNeoAgentEnd(event, ctx, jobOptions),
    warmUp: () => current().warmUp(),
    // 7.25.4: closing through the facade (gateway_stop of one plugin
    // registration) gives up this lease only; the shared runtime closes with
    // the last lease, so a retiring registration no longer stops the worker
    // another registration still uses, and nothing heals during shutdown.
    close: release,
    isClosed: () => held.isClosed(),
    current,
  };

  return {
    runtime: initial,
    healingRuntime,
    current,
    release,
  };
}

export function createNeoWorkerRuntime(options = {}) {
  const logger = options.logger;
  const maxQueue = Math.max(0, Number.isFinite(options.maxQueue) ? Number(options.maxQueue) : 100);
  const maxPending = Math.max(1, Number.isFinite(options.maxPending) ? Number(options.maxPending) : maxQueue + 1);
  const maxJobAgeMs = Math.max(1, Number.isFinite(options.maxJobAgeMs) ? Number(options.maxJobAgeMs) : 60_000);
  const pending = new Map();
  const workerRoots = new WeakMap(); // worker -> Neo roots its jobs wrote to
  const queued = [];
  let worker = null;
  let lastSpawn = null;
  let activeJob = null;
  let nextId = 1;
  let closed = false;

  const cleanupJob = (job) => {
    if (job?.signal && job?.abortHandler) {
      job.signal.removeEventListener?.("abort", job.abortHandler);
    }
    if (job?.deadlineTimer) clearTimeout(job.deadlineTimer);
  };

  const rejectQueued = (error) => {
    const err = makeWorkerError(error);
    while (queued.length > 0) {
      const job = queued.shift();
      cleanupJob(job);
      job.reject(err);
    }
  };

  const finishActiveJob = (job, error, value) => {
    if (activeJob === job) activeJob = null;
    pending.delete(job.id);
    cleanupJob(job);
    if (error) job.reject(makeWorkerError(error));
    else job.resolve(value);
    queueMicrotask(processNext);
  };

  const resetWorker = (currentWorker, error) => {
    if (worker !== currentWorker) return;
    worker = null;
    if (error && activeJob) finishActiveJob(activeJob, error);
  };

  const terminateWorker = async (reason) => {
    const currentWorker = worker;
    const job = activeJob;
    worker = null;
    if (job) finishActiveJob(job, reason);
    if (currentWorker) {
      try {
        await currentWorker.terminate();
      } catch (error) {
        safeWarn(logger, `plur1bus-neo: worker termination failed: ${describeError(error)}`);
      }
    }
  };

  const ensureWorker = () => {
    if (closed) throw new Error("Neo worker runtime is closed");
    if (worker) return worker;

    const spawnStartedAt = Date.now();
    const currentWorker = new Worker(neoWorkerRunnerUrl());
    const { threadId } = currentWorker; // -1 once the thread has ended
    worker = currentWorker;
    workerRoots.set(currentWorker, new Set());
    lastSpawn = { startedAt: spawnStartedAt, onlineAt: null };
    currentWorker.once("online", () => {
      if (lastSpawn && lastSpawn.startedAt === spawnStartedAt) lastSpawn.onlineAt = Date.now();
    });

    currentWorker.on("message", (message = {}) => {
      const entry = pending.get(message.id);
      if (!entry) {
        safeWarn(logger, `plur1bus-neo: received unknown worker response id=${message.id}`);
        return;
      }
      pending.delete(message.id);
      if (message.ok) {
        entry.resolve(message.result);
      } else {
        entry.reject(makeWorkerError(message.error));
      }
    });

    currentWorker.once("error", (error) => {
      safeWarn(logger, `plur1bus-neo: worker error: ${describeError(error)}`);
      resetWorker(currentWorker, error);
    });

    currentWorker.once("exit", (code) => {
      // Ended in the middle of a write (budget, deadline, crash), the thread
      // cannot release its lock, and every later write would wait for it.
      for (const rootDir of workerRoots.get(currentWorker)) {
        try {
          const released = releaseNeoLocksOfThread(rootDir, threadId);
          if (released) safeWarn(logger, `plur1bus-neo: released ${released} write lock(s) of an ended worker`);
        } catch (error) {
          safeWarn(logger, `plur1bus-neo: write locks of an ended worker not checked: ${describeError(error)}`);
        }
      }
      if (worker !== currentWorker) return;
      const error = new Error(`Neo worker exited with code ${code}`);
      safeWarn(logger, `plur1bus-neo: ${describeError(error)}`);
      resetWorker(currentWorker, error);
    });

    return currentWorker;
  };

  const postActiveJob = (job) => {
    let currentWorker;
    const hadWorker = Boolean(worker);
    try {
      currentWorker = ensureWorker();
    } catch (error) {
      finishActiveJob(job, error);
      return;
    }
    const postedAt = Date.now();

    pending.set(job.id, {
      resolve: (value) => {
        // 7.12.24: Wartezeit in der Queue, Worker-Start und Umlauf sichtbar
        // machen — die Worker-Phasen allein erklaerten die 8–18 s nach
        // Gateway-Neustarts nicht.
        if (value && typeof value === "object") {
          const doneAt = Date.now();
          value.timings = {
            ...(value.timings || {}),
            queueWaitMs: Math.max(0, postedAt - job.enqueuedAt),
            spawnMs: hadWorker ? 0 : Math.max(0, (lastSpawn?.onlineAt || doneAt) - (lastSpawn?.startedAt || postedAt)),
            roundTripMs: Math.max(0, doneAt - postedAt),
          };
        }
        finishActiveJob(job, null, value);
      },
      reject: (error) => finishActiveJob(job, error),
    });
    try {
      job.deadlineTimer = setTimeout(() => {
        if (activeJob === job) void terminateWorker(Object.assign(new Error("Neo worker job deadline exceeded"), { code: "NEO_WORKER_DEADLINE" }));
      }, Math.max(1, job.deadlineAt - Date.now()));
      job.deadlineTimer.unref?.();
      if (job.jobOptions?.rootDir) workerRoots.get(currentWorker).add(job.jobOptions.rootDir);
      currentWorker.postMessage({
        id: job.id,
        type: "neoAgentEnd",
        event: job.event || {},
        ctx: job.ctx || {},
        jobOptions: cloneJobOptions(job.jobOptions),
      });
    } catch (error) {
      pending.delete(job.id);
      finishActiveJob(job, error);
    }
  };

  function processNext() {
    if (closed || activeJob || queued.length === 0) return;
    const job = queued.shift();
    if (Date.now() >= job.deadlineAt) {
      cleanupJob(job);
      job.reject(Object.assign(new Error("Neo worker job expired before execution"), { code: "NEO_WORKER_DEADLINE" }));
      queueMicrotask(processNext);
      return;
    }
    if (job.signal?.aborted) {
      cleanupJob(job);
      job.reject(new Error("Neo worker job aborted"));
      queueMicrotask(processNext);
      return;
    }
    activeJob = job;
    postActiveJob(job);
  }

  return {
    runNeoAgentEnd(event, ctx, jobOptions = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error("Neo worker runtime is closed"));
          return;
        }
        if (queued.length + (activeJob ? 1 : 0) >= maxPending || queued.length >= maxQueue) {
          reject(Object.assign(new Error("Neo worker queue backpressure"), { code: "NEO_WORKER_BACKPRESSURE" }));
          return;
        }
        const signal = jobOptions?.signal;
        let abortHandler = null;
        const cleanup = () => {
          if (signal && abortHandler) signal.removeEventListener?.("abort", abortHandler);
        };
        const resolveAndCleanup = (value) => {
          cleanup();
          resolve(value);
        };
        const rejectAndCleanup = (error) => {
          cleanup();
          reject(error);
        };
        if (signal?.aborted) {
          rejectAndCleanup(new Error("Neo worker job aborted"));
          return;
        }
        const job = {
          id,
          enqueuedAt: Date.now(),
          event,
          ctx,
          jobOptions,
          signal,
          resolve: resolveAndCleanup,
          reject: rejectAndCleanup,
          abortHandler: null,
          deadlineAt: Date.now() + Math.max(1, Number.isFinite(jobOptions.maxJobAgeMs) ? Number(jobOptions.maxJobAgeMs) : maxJobAgeMs),
        };
        if (signal) {
          abortHandler = () => {
            const queuedIndex = queued.indexOf(job);
            if (queuedIndex >= 0) {
              queued.splice(queuedIndex, 1);
              rejectAndCleanup(new Error("Neo worker job aborted"));
              return;
            }
            if (activeJob === job) {
              void terminateWorker(new Error("Neo worker terminated after job abort"));
            }
          };
          job.abortHandler = abortHandler;
          signal.addEventListener?.("abort", abortHandler, { once: true });
        }
        queued.push(job);
        processNext();
      });
    },

    /**
     * 7.12.24: Worker-Thread vorab starten (Gateway-Start), damit der erste
     * agent_end nach einem Neustart nicht auf Thread-Start und Modul-Laden
     * wartet. Fehler sind unkritisch, der naechste Job startet ihn erneut.
     * @returns {boolean} true, wenn ein Worker existiert
     */
    warmUp() {
      if (closed) return false;
      try {
        ensureWorker();
        return true;
      } catch (error) {
        safeWarn(logger, `plur1bus-neo: worker warm-up failed: ${describeError(error)}`);
        return false;
      }
    },

    async close() {
      closed = true;
      rejectQueued(new Error("Neo worker runtime is closed"));
      await terminateWorker(new Error("Neo worker runtime is closed"));
    },
    isClosed() {
      return closed;
    },
  };
}
