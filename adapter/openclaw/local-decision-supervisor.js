import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:net";
import { availableParallelism } from "node:os";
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

/** Use at most four available cores by default and leave two for the host. */
export function decisionThreads(threads, cores = availableParallelism()) {
  return Number.isInteger(threads) && threads > 0 && threads <= 1024 ? threads : Math.max(1, Math.min(4, cores - 2));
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

/**
 * Own at most one llama-server. Its endpoint supplies the address and the
 * per-start Bearer key after health and authenticated model probes pass.
 */
export function createDecisionSupervisor({
  logger, spawnImpl = spawn, getPort = freePort, fetchImpl = hostLoopbackFetch,
  now = Date.now, restartDelay = 1_000, probeInterval = 250, startupTimeout = 60_000,
} = {}) {
  let selected = null;
  let retiring = Promise.resolve();
  // Requests in flight on the managed server. The server answers one request
  // at a time, so a caller that must not wait (the recall filter) skips it.
  let working = 0;

  function retry(session, code) {
    if (session.controller.signal.aborted) return;
    session.endpoint = null;
    session.errorCode = code;
    session.restartTimes = session.restartTimes.filter(at => now() - at < RETRY_WINDOW_MS);
    if (session.restartTimes.length >= MAX_RESTARTS || code === "artifact_invalid") {
      session.state = "failed";
      return;
    }
    session.state = "restarting";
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
        catch { logger?.warn?.("plur1bus local decision: runtime_kill_failed"); }
      }
    }, 3_000);
    try { await child.closed; } finally { clearTimeout(killer); }
  }

  async function launch(session) {
    const signal = session.controller.signal;
    let child;
    let healthy = false;
    let keyFile;
    const removeKeyFile = () => {
      if (!keyFile) return;
      try {
        rmSync(keyFile, { force: true });
        keyFile = undefined;
      } catch {
        logger?.warn?.("plur1bus local decision: key_file_cleanup_failed");
      }
    };
    try {
      await retiring;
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
      const subprocess = spawnImpl(executable, ["-m", gguf, "--host", HOST, "--port", String(port),
        "-t", String(session.spec.threads), "-b", "8192", "-ub", "8192",
        "--api-key-file", keyFile, "--no-webui", "--no-slots"], {
        cwd: dirname(executable), env: childEnvironment(executable), stdio: "ignore", shell: false, windowsHide: true,
      });
      child = { process: subprocess, done: false };
      session.child = child;
      const childSignal = new AbortController();
      const exitKill = () => {
        try { if (!child.done) subprocess.kill("SIGKILL"); }
        catch { logger?.warn?.("plur1bus local decision: runtime_kill_failed"); }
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
        logger?.warn?.(`plur1bus local decision: ${exitError ? "spawn_failed" : "runtime_exit"} code=${Number.isInteger(code) ? code : "-"}`);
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
              session.state = "running";
              session.errorCode = null;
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
      logger?.warn?.(`plur1bus local decision: ${code}`);
      retry(session, code);
    }
  }

  function start(session) {
    session.state = "starting";
    session.launch = launch(session);
  }

  function select(spec) {
    if ((spec?.key ?? null) === (selected?.spec.key ?? null)) return;
    if (selected) {
      const previous = selected;
      selected = null;
      clearTimeout(previous.timer);
      previous.controller.abort();
      const pending = retiring;
      retiring = (async () => {
        await pending;
        // A running process has finished launch; a starting one handles its
        // abort and settles first. Either way, wait for the OS close event.
        await previous.launch;
        await stopChild(previous.child);
      })();
    }
    if (spec) {
      selected = { spec, controller: new AbortController(), restartTimes: [], endpoint: null, errorCode: null };
      start(selected);
    }
  }

  return {
    select,
    restart() {
      if (selected?.state !== "failed") return false;
      selected.restartTimes = [];
      selected.errorCode = null;
      start(selected);
      return true;
    },
    snapshot: () => selected ? { model: selected.spec.model, state: selected.state, errorCode: selected.errorCode }
      : { model: null, state: "idle", errorCode: null },
    /**
     * The running endpoint, without waiting. Null while the server starts,
     * restarts, has failed, belongs to another selection, or is busy.
     * @param {string} key Selection key.
     * @returns {{address: string, apiKey: string}|null}
     */
    tryEndpoint(key) {
      const session = selected;
      if (!session || session.spec.key !== key || session.state !== "running" || working > 0) return null;
      return session.endpoint;
    },
    /** Whether a request is in flight on the managed server. */
    busy: () => working > 0,
    /**
     * Mark one request as in flight.
     * @returns {() => void} Release function; calling it twice is harmless.
     */
    beginWork() {
      working++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        working--;
      };
    },
    async endpoint(key, signal) {
      const session = selected;
      if (!session || session.spec.key !== key || signal?.aborted) return null;
      if (session.state === "starting") await raceAbort(session.launch, signal);
      return session === selected && !signal?.aborted ? session.endpoint : null;
    },
    async stop() { select(null); await retiring; },
  };
}
