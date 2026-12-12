import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:net";
import { availableParallelism, setPriority as osSetPriority } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { raceAbort } from "../../lib/abort.js";
import { hostLoopbackFetch } from "../../lib/host-network.js";
import { decisionError } from "../../lib/local-decision/download.js";
import { resolveInside } from "../../lib/sql-safety.js";
import { liteRtModelId } from "../../lib/local-inference/litert-model-name.js";
import { parseModels } from "../../lib/local-inference/probe-adapters.js";

const HOST = "127.0.0.1";
const PREPARATION_TIMEOUT_MS = 10 * 60_000;
const RETRY_WINDOW_MS = 10 * 60_000;
const MAX_RESTARTS = 3;
const SERVER_ENV = ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"];
const PRIORITY = 10;

/** The managed slots, in the order they are listed. */
export const INSTANCE_SLOTS = Object.freeze(["chat", "embedding", "media", "vision"]);

/**
 * Thread counts of the slots that are meant to run. Without an explicit count the chat slot uses
 * min(4, cores - 2) and the embedding slot 2; every slot gets at least one thread and the sum never
 * exceeds max(1, cores - 2) once the minimum of one per slot allows it.
 * The media (LiteRT-LM) and vision slots have no default of their own: the caller starts them only with an explicit count
 * (here 1 when asked without one, so that the budget never sees a missing value).
 * @param {{threads?: number, slots: string[], cores?: number}} input slots are the slots that should run.
 * @returns {Record<string, number>} Threads by slot name (only the requested slots).
 */
export function instanceThreads({ threads, slots, cores = availableParallelism() } = {}) {
  const budget = Math.max(1, cores - 2);
  const explicit = Number.isInteger(threads) && threads > 0 && threads <= 1024 ? threads : null;
  const want = { chat: explicit ?? Math.max(1, Math.min(4, budget)), embedding: explicit ?? 2, media: explicit ?? 1, vision: explicit ?? 1 };
  const out = Object.fromEntries(slots.map(slot => [slot, Math.max(1, Math.min(want[slot], budget))]));
  const total = () => Object.values(out).reduce((sum, value) => sum + value, 0);
  while (total() > budget) {
    const widest = Object.keys(out).filter(slot => out[slot] > 1).sort((a, b) => out[b] - out[a])[0];
    if (!widest) break;
    out[widest]--;
  }
  return out;
}

/**
 * Readiness of a LiteRT-LM server: its model list names the slot's model id. The list shows the id only, so the backend
 * suffix of the request name ("<id>,cpu") is left out of the comparison. A list that cannot be read counts as ready (HTTP 200 was the signal before).
 * @param {Response} response Answer of GET /v1/models.
 * @param {string|undefined} model Request model name of the slot.
 * @param {AbortSignal} signal Probe signal.
 * @returns {Promise<boolean>} False only when a readable, non-empty list does not contain the id.
 */
async function litertServesModel(response, model, signal) {
  if (!model) return true;
  let ids = null;
  try { ids = parseModels(await raceAbort(response.json(), signal)); }
  catch { return !signal.aborted; }
  return !ids || ids.length === 0 || ids.includes(liteRtModelId(model));
}

function freePort(signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const server = createServer();
    server.once("error", reject);
    server.listen({ host: HOST, port: 0, exclusive: true }, () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function childEnvironment(executable) {
  const env = Object.fromEntries(SERVER_ENV.filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]));
  if (process.platform === "linux") env.LD_LIBRARY_PATH = dirname(executable);
  return env;
}

const LITERT_PATH = "/usr/bin:/bin";
const LITERT_SYSTEM_ENV = ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE"];

/** Environment of the LiteRT-LM child: its own HOME and caches, a fixed PATH, the thread count, no keys and no LD_LIBRARY_PATH. */
function litertEnvironment(spec, prepared) {
  const env = Object.fromEntries(LITERT_SYSTEM_ENV.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  return { ...env, HOME: prepared.home, XDG_CACHE_HOME: prepared.home, TMPDIR: prepared.tmp ?? prepared.home, PATH: LITERT_PATH,
    OMP_NUM_THREADS: String(spec.threads) };
}

function serverArguments(spec, { gguf, mmproj, port, keyFile }) {
  const args = ["-m", gguf, "--host", HOST, "--port", String(port), "-t", String(spec.threads), "-b", "8192", "-ub", "8192",
    "--api-key-file", keyFile, "--no-webui", "--no-slots"];
  if (spec.slot === "vision") {
    // Measured with b12971 (spike 5): the image projector, the chat template and no reasoning. The chat slot's -b/-ub/--no-slots are not used here.
    return ["-m", gguf, "--mmproj", mmproj, "--host", HOST, "--port", String(port), "-t", String(spec.threads),
      "--api-key-file", keyFile, "--no-webui", "--jinja", "--reasoning-budget", "0"];
  }
  if (spec.slot === "embedding") {
    args.push("--embeddings", "--pooling", spec.embedding?.pooling ?? "mean");
    if (Number.isInteger(spec.embedding?.tokenCap)) args.push("-c", String(spec.embedding.tokenCap));
  }
  return args;
}

/**
 * Own up to one server process per slot: llama-server for chat, embedding and vision, litert-lm serve for media. Each endpoint supplies the address and the
 * per-start Bearer key once the health and the authenticated model probes pass. Nothing starts without
 * select(slot, spec) and nothing is selected without the stored target state of the slot.
 * @param {{logger?: object, spawnImpl?: Function, getPort?: Function, fetchImpl?: Function, now?: () => number,
 *   restartDelay?: number, probeInterval?: number, startupTimeout?: number,
 *   setPriority?: (pid: number, priority: number) => void}} [options]
 * @returns {{select: Function, snapshot: Function, restart: Function, endpoint: Function, tryEndpoint: Function,
 *   beginWork: Function, busy: Function, stop: Function, stopSlot: Function, list: Function, onChange: Function}}
 */
export function createInstanceSupervisor({
  logger, spawnImpl = spawn, getPort = freePort, fetchImpl = hostLoopbackFetch,
  now = Date.now, restartDelay = 1_000, probeInterval = 250, startupTimeout = 60_000, setPriority = osSetPriority,
  fileExists = existsSync, platform = process.platform,
} = {}) {
  const selected = new Map();
  const retiring = new Map();
  const working = new Map();
  const listeners = new Set();

  function emit() {
    for (const listener of [...listeners]) {
      try { listener(); }
      catch { logger?.warn?.("plur1bus local inference: listener_failed"); }
    }
  }

  function setState(session, state) {
    if (session.state === state) return;
    session.state = state;
    emit();
  }

  function retry(session, code) {
    if (session.controller.signal.aborted) return;
    session.endpoint = null;
    session.errorCode = code;
    session.restartTimes = session.restartTimes.filter(at => now() - at < RETRY_WINDOW_MS);
    if (session.restartTimes.length >= MAX_RESTARTS || code === "artifact_invalid") {
      setState(session, "failed");
      return;
    }
    setState(session, "restarting");
    const pause = restartDelay * 2 ** session.restartTimes.length;
    session.timer = setTimeout(() => {
      if (session.controller.signal.aborted) return;
      session.restartTimes.push(now());
      start(session);
    }, pause);
    session.timer.unref?.();
  }

  async function stopChild(child) {
    if (!child || child.done) return;
    child.process.kill("SIGTERM");
    const killer = setTimeout(() => {
      if (!child.done) {
        try { child.process.kill("SIGKILL"); }
        catch { logger?.warn?.("plur1bus local inference: runtime_kill_failed"); }
      }
    }, 3_000);
    try { await child.closed; } finally { clearTimeout(killer); }
  }

  async function launch(session) {
    const signal = session.controller.signal;
    const { slot } = session;
    let child;
    let healthy = false;
    let keyFile;
    const removeKeyFile = () => {
      if (!keyFile) return;
      try {
        rmSync(keyFile, { force: true });
        keyFile = undefined;
      } catch {
        logger?.warn?.(`plur1bus local inference: key_file_cleanup_failed slot=${slot}`);
      }
    };
    try {
      await retiring.get(slot);
      signal.throwIfAborted();
      const preparation = AbortSignal.any([signal, AbortSignal.timeout(PREPARATION_TIMEOUT_MS)]);
      const prepared = await session.spec.prepare(preparation);
      const { executable, gguf, mmproj } = prepared;
      const litert = session.spec.backend === "litert-lm";
      preparation.throwIfAborted();
      const startup = AbortSignal.any([signal, AbortSignal.timeout(startupTimeout)]);
      // The LiteRT-LM server has no authentication, so it gets no key and only ever listens on 127.0.0.1.
      const apiKey = litert ? "" : randomBytes(32).toString("hex");
      if (!litert) {
        const file = resolveInside(dirname(gguf), `.llama-key-${randomUUID()}`);
        const handle = await open(file, "wx", 0o600);
        keyFile = file;
        try { await handle.writeFile(apiKey + "\n"); } finally { await handle.close(); }
      }
      const port = await raceAbort(getPort(startup), startup);
      startup.throwIfAborted();
      const address = `http://${HOST}:${port}`;
      let command = executable;
      let commandArgs;
      let spawnOptions;
      if (litert) {
        const { createLitertOutputFilter } = await import("../../lib/local-inference/litert-output.js");
        session.outputs = { stdout: createLitertOutputFilter(), stderr: createLitertOutputFilter() };
        commandArgs = ["serve", "--host", HOST, "--port", String(port)];
        // Lowest priority: ionice (class idle) and an optional CPU list wrap the server; both exec into it, so the pid stays the server's.
        const wrappers = [];
        if (platform === "linux" && fileExists("/usr/bin/ionice")) wrappers.push(["/usr/bin/ionice", "-c3"]);
        if (platform === "linux" && session.spec.cpuList && fileExists("/usr/bin/taskset")) wrappers.push(["/usr/bin/taskset", "-c", session.spec.cpuList]);
        if (wrappers.length) {
          command = wrappers[0][0];
          commandArgs = [...wrappers[0].slice(1), ...wrappers.slice(1).flat(), executable, ...commandArgs];
        }
        spawnOptions = { cwd: prepared.home, env: litertEnvironment(session.spec, prepared), stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true };
      } else {
        commandArgs = serverArguments(session.spec, { gguf, mmproj, port, keyFile });
        spawnOptions = { cwd: dirname(executable), env: childEnvironment(executable), stdio: "ignore", shell: false, windowsHide: true };
      }
      const subprocess = spawnImpl(command, commandArgs, spawnOptions);
      if (litert) {
        // The pipes are always read (an unread pipe blocks the child) and only through the filter.
        for (const name of ["stdout", "stderr"]) {
          const stream = subprocess[name];
          stream?.on?.("data", chunk => session.outputs[name].write(chunk));
          stream?.on?.("end", () => session.outputs[name].end());
          stream?.on?.("error", () => session.outputs[name].end());
        }
      }
      child = { process: subprocess, done: false };
      session.child = child;
      if (Number.isInteger(subprocess.pid)) {
        try { setPriority(subprocess.pid, PRIORITY); }
        catch { logger?.debug?.(`plur1bus local inference: set_priority_failed slot=${slot}`); }
      }
      const childSignal = new AbortController();
      const exitKill = () => {
        try { if (!child.done) subprocess.kill("SIGKILL"); }
        catch { logger?.warn?.("plur1bus local inference: runtime_kill_failed"); }
        finally { removeKeyFile(); }
      };
      process.once("exit", exitKill);
      let exitError = false;
      subprocess.once("error", () => { exitError = true; });
      child.closed = new Promise(resolve => subprocess.once("close", code => {
        child.done = true;
        childSignal.abort();
        removeKeyFile();
        process.removeListener("exit", exitKill);
        resolve();
        if (signal.aborted) return;
        logger?.warn?.(`plur1bus local inference: ${exitError ? "spawn_failed" : "runtime_exit"} slot=${slot} code=${Number.isInteger(code) ? code : "-"}`);
        if (healthy) retry(session, "runtime_exit");
      }));
      const waiting = AbortSignal.any([startup, childSignal.signal]);
      while (!waiting.aborted) {
        try {
          const probe = AbortSignal.any([waiting, AbortSignal.timeout(1_000)]);
          const options = { redirect: "error", signal: probe };
          if (litert) {
            // LiteRT-LM has no /health and no Bearer: a 200 on the model list is the readiness signal.
            const models = await raceAbort(fetchImpl(address + "/v1/models", options), probe);
            if (models.status === 200 && !probe.aborted && await litertServesModel(models, session.spec.model, probe)) {
              healthy = true;
              session.endpoint = { address, apiKey: "" };
              session.errorCode = null;
              setState(session, "running");
              return;
            }
          } else {
            const response = await raceAbort(fetchImpl(address + "/health", options), probe);
            if (response.ok && (await raceAbort(response.json(), probe))?.status === "ok") {
              probe.throwIfAborted();
              const models = await raceAbort(fetchImpl(address + "/v1/models", {
                ...options, headers: { Authorization: `Bearer ${apiKey}` },
              }), probe);
              if (models.status === 200 && !probe.aborted) {
                healthy = true;
                session.endpoint = { address, apiKey };
                session.errorCode = null;
                setState(session, "running");
                return;
              }
            }
          }
        } catch {
          if (waiting.aborted) break;
        }
        try { await delay(probeInterval, undefined, { signal: waiting }); }
        catch (error) { if (!waiting.aborted) throw error; }
      }
      throw decisionError(child.done ? "runtime_exit" : "health_timeout");
    } catch (error) {
      try { await stopChild(child); } finally { removeKeyFile(); }
      if (signal.aborted) return;
      const code = ["runtime_exit", "health_timeout", "artifact_invalid"].includes(error?.code)
        ? error.code : "runtime_start_failed";
      logger?.warn?.(`plur1bus local inference: ${code} slot=${slot}`);
      retry(session, code);
    }
  }

  function start(session) {
    setState(session, "starting");
    session.launch = launch(session);
  }

  /**
   * Make `spec` the one process of `slot`; null stops it. The same key keeps the running process.
   * @param {"chat"|"embedding"|"media"|"vision"} slot Slot name.
   * @param {{key: string, backend?: "litert-lm", cpuList?: string|null, model?: string, profileId?: string|null, artifactSha256?: string|null, threads: number,
   *   embedding?: {pooling?: string, tokenCap?: number|null}, prepare: (signal: AbortSignal) => Promise<{executable: string, gguf?: string, mmproj?: string, home?: string, tmp?: string}>}|null} spec
   */
  function select(slot, spec) {
    if (!INSTANCE_SLOTS.includes(slot)) throw decisionError("invalid_model");
    const previous = selected.get(slot) ?? null;
    if ((spec?.key ?? null) === (previous?.spec.key ?? null)) return;
    if (previous) {
      selected.delete(slot);
      clearTimeout(previous.timer);
      previous.controller.abort();
      const pending = retiring.get(slot) ?? Promise.resolve();
      retiring.set(slot, (async () => {
        await pending;
        // A running process has finished launch; a starting one handles its
        // abort and settles first. Either way, wait for the OS close event.
        await previous.launch;
        await stopChild(previous.child);
      })());
    }
    if (spec) {
      const session = { slot, spec: { ...spec, slot }, controller: new AbortController(), restartTimes: [], endpoint: null,
        errorCode: null, state: "idle" };
      selected.set(slot, session);
      start(session);
    }
    emit();
  }

  // The LiteRT-LM slot adds error classes and line counts of its output, never any text of it.
  const outputCounts = (session) => {
    if (!session.outputs) return null;
    const total = { lines: 0, inference_error: 0, traceback: 0, overlong: 0 };
    for (const filter of Object.values(session.outputs)) {
      for (const [key, value] of Object.entries(filter.counts())) total[key] += value;
    }
    return total;
  };
  const view = session => ({ slot: session.slot, model: session.spec.model ?? null, profileId: session.spec.profileId ?? null,
    artifactSha256: session.spec.artifactSha256 ?? null, state: session.state, errorCode: session.errorCode,
    ...(session.outputs ? { output: outputCounts(session) } : {}) });

  return {
    select,
    /** Restart a slot that gave up (state failed). @returns {boolean} True when a start was issued. */
    restart(slot) {
      const session = selected.get(slot);
      if (session?.state !== "failed") return false;
      session.restartTimes = [];
      session.errorCode = null;
      start(session);
      return true;
    },
    /** @returns {Record<string, {slot: string, model: string|null, profileId: string|null, state: string, errorCode: string|null}>} */
    snapshot() {
      return Object.fromEntries(INSTANCE_SLOTS.map(slot => {
        const session = selected.get(slot);
        return [slot, session ? view(session) : { slot, model: null, profileId: null, artifactSha256: null, state: "idle", errorCode: null }];
      }));
    },
    /**
     * The slots with a selection, in the shape the runtime reads as `slots.list`.
     * @returns {Array<{slot: string, state: string, endpoint: {address: string, apiKey: string}|null, model: string|null,
     *   profileId: string|null, artifactSha256: string|null, errorCode: string|null}>}
     */
    list() {
      return INSTANCE_SLOTS.filter(slot => selected.has(slot)).map(slot => {
        const session = selected.get(slot);
        return { ...view(session), endpoint: session.state === "running" ? session.endpoint : null };
      });
    },
    /** Subscribe to state changes. @returns {() => void} Unsubscribe. */
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * The running endpoint of a slot, without waiting. Null while the server starts, restarts, has
     * failed, is not selected, or is busy.
     * @param {string} slot Slot name.
     * @returns {{address: string, apiKey: string}|null}
     */
    tryEndpoint(slot) {
      const session = selected.get(slot);
      if (!session || session.state !== "running" || (working.get(slot) ?? 0) > 0) return null;
      return session.endpoint;
    },
    /** Whether a request is in flight on the slot's server. */
    busy: slot => (working.get(slot) ?? 0) > 0,
    /**
     * Mark one request as in flight on a slot.
     * @returns {() => void} Release function; calling it twice is harmless.
     */
    beginWork(slot) {
      working.set(slot, (working.get(slot) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        working.set(slot, Math.max(0, (working.get(slot) ?? 1) - 1));
      };
    },
    /** The endpoint once the slot has started (waits for a start in progress), or null. */
    async endpoint(slot, signal) {
      const session = selected.get(slot);
      if (!session || signal?.aborted) return null;
      if (session.state === "starting") await raceAbort(session.launch, signal);
      return selected.get(slot) === session && !signal?.aborted ? session.endpoint : null;
    },
    /** Stop one slot's process and wait for its exit. */
    async stopSlot(slot) {
      select(slot, null);
      await retiring.get(slot);
    },
    async stop() {
      for (const slot of INSTANCE_SLOTS) select(slot, null);
      await Promise.all([...retiring.values()]);
    },
  };
}
