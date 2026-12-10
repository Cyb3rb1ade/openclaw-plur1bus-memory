import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:net";
import { availableParallelism, setPriority as osSetPriority } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { raceAbort } from "../../lib/abort.js";
import { hostLoopbackFetch } from "../../lib/host-network.js";
import { decisionError } from "../../lib/local-decision/download.js";
import { resolveInside } from "../../lib/sql-safety.js";

const HOST = "127.0.0.1";
const PREPARATION_TIMEOUT_MS = 10 * 60_000;
const RETRY_WINDOW_MS = 10 * 60_000;
const MAX_RESTARTS = 3;
const SERVER_ENV = ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"];
const PRIORITY = 10;

/** The managed slots, in the order they are listed. */
export const INSTANCE_SLOTS = Object.freeze(["chat", "embedding"]);

/**
 * Thread counts of the slots that are meant to run. Without an explicit count the chat slot uses
 * min(4, cores - 2) and the embedding slot 2; every slot gets at least one thread and the sum never
 * exceeds max(1, cores - 2) once the minimum of one per slot allows it.
 * @param {{threads?: number, slots: string[], cores?: number}} input slots are the slots that should run.
 * @returns {Record<string, number>} Threads by slot name (only the requested slots).
 */
export function instanceThreads({ threads, slots, cores = availableParallelism() } = {}) {
  const budget = Math.max(1, cores - 2);
  const explicit = Number.isInteger(threads) && threads > 0 && threads <= 1024 ? threads : null;
  const want = { chat: explicit ?? Math.max(1, Math.min(4, budget)), embedding: explicit ?? 2 };
  const out = Object.fromEntries(slots.map(slot => [slot, Math.max(1, Math.min(want[slot], budget))]));
  const total = () => Object.values(out).reduce((sum, value) => sum + value, 0);
  while (total() > budget) {
    const widest = Object.keys(out).filter(slot => out[slot] > 1).sort((a, b) => out[b] - out[a])[0];
    if (!widest) break;
    out[widest]--;
  }
  return out;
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

function serverArguments(spec, { gguf, port, keyFile }) {
  const args = ["-m", gguf, "--host", HOST, "--port", String(port), "-t", String(spec.threads), "-b", "8192", "-ub", "8192",
    "--api-key-file", keyFile, "--no-webui", "--no-slots"];
  if (spec.slot === "embedding") {
    args.push("--embeddings", "--pooling", spec.embedding?.pooling ?? "mean");
    if (Number.isInteger(spec.embedding?.tokenCap)) args.push("-c", String(spec.embedding.tokenCap));
  }
  return args;
}

/**
 * Own up to one llama-server per slot (chat, embedding). Each endpoint supplies the address and the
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
      const { executable, gguf } = await session.spec.prepare(preparation);
      preparation.throwIfAborted();
      const startup = AbortSignal.any([signal, AbortSignal.timeout(startupTimeout)]);
      const apiKey = randomBytes(32).toString("hex");
      const file = resolveInside(dirname(gguf), `.llama-key-${randomUUID()}`);
      const handle = await open(file, "wx", 0o600);
      keyFile = file;
      try { await handle.writeFile(apiKey + "\n"); } finally { await handle.close(); }
      const port = await raceAbort(getPort(startup), startup);
      startup.throwIfAborted();
      const address = `http://${HOST}:${port}`;
      const subprocess = spawnImpl(executable, serverArguments(session.spec, { gguf, port, keyFile }), {
        cwd: dirname(executable), env: childEnvironment(executable), stdio: "ignore", shell: false, windowsHide: true,
      });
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
   * @param {"chat"|"embedding"} slot Slot name.
   * @param {{key: string, model?: string, profileId?: string|null, artifactSha256?: string|null, threads: number,
   *   embedding?: {pooling?: string, tokenCap?: number|null}, prepare: (signal: AbortSignal) => Promise<{executable: string, gguf: string}>}|null} spec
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

  const view = session => ({ slot: session.slot, model: session.spec.model ?? null, profileId: session.spec.profileId ?? null,
    artifactSha256: session.spec.artifactSha256 ?? null, state: session.state, errorCode: session.errorCode });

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
