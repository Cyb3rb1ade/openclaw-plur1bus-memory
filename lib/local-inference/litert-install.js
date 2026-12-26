/**
 * lib/local-inference/litert-install.js: install, track and prepare the managed LiteRT-LM slot `media` (spec v2 7.3).
 *
 * Layout below `{stateRoot}/_local-inference/_litert/`: `venv/`, `home/` (HOME and XDG_CACHE_HOME of the server), `dl/` (downloads and
 * wheels), `tmp/`, `pip-cache/`, `requirements.lock` (the hash-checked copy pip reads) and `state.json`. Directories are 0o700,
 * files 0o600, links are never followed. Nothing here runs on its own: every function is an explicit administrator action and the module is
 * only loaded behind one. No network call happens except the pinned model download and, as its own confirmed action, `pip download`.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { securePath } from "../platform.js";
import { atomicJsonUpdate } from "../atomic-json.js";
import { decisionError, downloadPinnedArtifact } from "../local-decision/download.js";
import { inspectArtifact } from "../providers/local-model-artifacts.js";
import { appendDestructiveOpLog, resolveInside } from "../sql-safety.js";
import { INSTANCE_DIR, litertCatalogModel } from "./artifacts.js";

/** SHA-256 of the checked-in lock file. The installation refuses any other content. */
export const LITERT_LOCK_SHA256 = "ab630399833ef78f257b8e3bf42bd309767c42270941393a3086554279d90e54";
/** The lock file shipped with the plugin. */
export const LITERT_LOCK_FILE = new URL("./litert/litert-lm-0.20.1-cp312-linux-x86_64.requirements.txt", import.meta.url);
const LITERT_DIR = "_litert";
const PYTHON_CHECK = "import sys,platform,os,json;print(json.dumps({'v':list(sys.version_info[:2]),'m':platform.machine(),"
  + "'s':platform.system(),'g':os.confstr('CS_GNU_LIBC_VERSION') if hasattr(os,'confstr') else ''}))";
const SYSTEM_PATH = "/usr/bin:/bin";
const STEP_TIMEOUT_MS = 30 * 60_000;
const STATES = new Set(["downloading", "validating", "ready", "failed", "interrupted"]);
const ERROR_CODES = new Set(["size_mismatch", "sha256_mismatch", "unsafe_redirect", "download_http", "download_idle_timeout", "unsafe_artifact",
  "artifact_invalid", "download_failed", "download_timeout", "state_invalid", "unsupported_platform", "python_unsupported", "python_missing",
  "venv_failed", "wheels_missing", "pip_failed", "pip_check_failed", "import_failed", "lock_mismatch"]);

const sha256Of = bytes => createHash("sha256").update(bytes).digest("hex");

function ownChild(parent, name) {
  const candidate = join(parent, name);
  try {
    if (lstatSync(candidate).isSymbolicLink()) throw decisionError("unsafe_artifact");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    return resolveInside(parent, name);
  } catch (error) {
    if (error.code === "ENOENT") return candidate;
    throw error;
  }
}

function regularFile(path, size) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && (size === undefined || stat.size === size);
  } catch {
    return false;
  }
}

function runFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, shell: false, windowsHide: true, maxBuffer: 1 << 20, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout });
    });
  });
}

/**
 * Whether a `confstr` glibc string like "glibc 2.39" reaches 2.28.
 * @param {string} value Output of os.confstr('CS_GNU_LIBC_VERSION').
 * @returns {boolean}
 */
export function glibcAtLeast(value, minimum = [2, 28]) {
  const match = /^glibc (\d+)\.(\d+)/.exec(String(value ?? ""));
  if (!match) return false;
  const found = [Number(match[1]), Number(match[2])];
  return found[0] > minimum[0] || (found[0] === minimum[0] && found[1] >= minimum[1]);
}

/**
 * Create the LiteRT-LM installer and tracker.
 * @param {{stateRoot: string, platform?: string, arch?: string, run?: Function, download?: Function, verify?: Function,
 *   readLock?: () => Buffer, fileExists?: (path: string) => boolean, models?: (id: string) => object|null, pathEnv?: string, now?: () => number, logger?: object, fetchImpl?: Function}} options `run(file, args, {env, cwd, signal})`
 *   resolves `{stdout}` or rejects; tests inject a fake. `readLock` returns the lock file's bytes; `fileExists` answers whether a python candidate is a file (tests inject it).
 * @returns {{status: Function, install: Function, prepare: Function, remove: Function, cancel: Function, stop: Function, detectPython: Function}}
 */
export function createLitertInstall({
  stateRoot, platform = process.platform, arch = process.arch, run = runFile, download = downloadPinnedArtifact, verify = inspectArtifact,
  readLock = () => readFileSync(LITERT_LOCK_FILE), pathEnv = process.env.PATH ?? "", now = Date.now, logger, fetchImpl, models = litertCatalogModel, fileExists = path => regularFile(path) || isLinkToFile(path),
} = {}) {
  const root = () => ownChild(ownChild(stateRoot, INSTANCE_DIR), LITERT_DIR);
  const paths = () => {
    const base = root();
    const home = ownChild(base, "home");
    return { base, venv: ownChild(base, "venv"), home, dl: ownChild(base, "dl"), tmp: ownChild(base, "tmp"), pipCache: ownChild(base, "pip-cache"),
      lock: ownChild(base, "requirements.lock"), state: ownChild(base, "state.json") };
  };
  const venvBin = (p, name) => join(p.venv, platform === "win32" ? "Scripts" : "bin", name);
  const modelFile = (p, alias) => join(p.home, ".litert-lm", "models", alias, "model.litertlm");
  const jobs = new Map();
  const unwritten = new Map();

  function readState() {
    try {
      const row = JSON.parse(readFileSync(paths().state, "utf8"));
      if (row.schemaVersion !== 1 || typeof row.models !== "object" || row.models === null) return null;
      return row;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      return { schemaVersion: 1, invalid: true, models: {} };
    }
  }

  function modelRow(id) {
    const live = jobs.get(id)?.row ?? unwritten.get(id);
    if (live) return live;
    const state = readState();
    if (state?.invalid) return { state: "failed", errorCode: "state_invalid", bytesCompleted: 0 };
    const row = state?.models?.[id];
    if (!row || !STATES.has(row.state)) return null;
    return { state: row.state, bytesCompleted: Number.isSafeInteger(row.bytesCompleted) ? row.bytesCompleted : 0,
      errorCode: ERROR_CODES.has(row.errorCode) ? row.errorCode : null, lockSha256: row.lockSha256 };
  }

  /**
   * State of one LiteRT-LM model. Never touches the network.
   * @param {string} id Catalog id.
   * @returns {{id: string, state: string, bytesCompleted: number, bytesTotal: number, acceptedAt: null, errorCode: string|null, origin: null}}
   *   state is missing, unsupported, downloading, validating, ready, failed or interrupted.
   * @throws {Error} invalid_model for an unknown id.
   */
  function status(id) {
    const model = models(id);
    if (!model) throw decisionError("invalid_model");
    const base = { id, state: litertSupported() ? "missing" : "unsupported", bytesCompleted: 0, bytesTotal: model.size, acceptedAt: null,
      errorCode: null, origin: null };
    if (!litertSupported()) return base;
    try {
      const row = modelRow(id);
      if (!row) return base;
      const out = { ...base, state: row.state, bytesCompleted: row.bytesCompleted, errorCode: row.errorCode };
      if (out.state === "ready") {
        const p = paths();
        if (row.lockSha256 !== LITERT_LOCK_SHA256 || !environmentIntact(p) || !regularFile(modelFile(p, model.alias), model.size)) {
          return { ...out, state: "failed", errorCode: "artifact_invalid" };
        }
      }
      if (!jobs.has(id) && ["downloading", "validating"].includes(out.state)) out.state = "interrupted";
      return out;
    } catch {
      return { ...base, state: "failed", errorCode: "state_invalid" };
    }
  }

  function litertSupported() {
    return platform === "linux" && arch === "x64";
  }

  /**
   * Find a CPython 3.12 on Linux x86_64 with glibc 2.28 or newer.
   * @param {{python?: string|null, signal?: AbortSignal}} [options] python is the administrator's `local.litert.python`.
   * @returns {Promise<string>} Absolute path of the interpreter.
   * @throws {Error} unsupported_platform, python_missing, python_unsupported.
   */
  async function detectPython({ python, signal } = {}) {
    if (!litertSupported()) throw decisionError("unsupported_platform");
    const candidates = python ? [python] : ["/usr/bin/python3.12", "/usr/local/bin/python3.12",
      ...pathEnv.split(delimiter).filter(dir => isAbsolute(dir)).map(dir => join(dir, "python3.12"))];
    let found = false;
    for (const candidate of [...new Set(candidates)]) {
      if (!isAbsolute(candidate) || !fileExists(candidate)) continue;
      found = true;
      try {
        const { stdout } = await run(candidate, ["-I", "-c", PYTHON_CHECK], { env: { PATH: SYSTEM_PATH }, signal });
        const info = JSON.parse(stdout);
        if (info.v?.[0] === 3 && info.v?.[1] === 12 && info.s === "Linux" && info.m === "x86_64" && glibcAtLeast(info.g)) return candidate;
      } catch (error) {
        logger?.debug?.(`plur1bus local inference: python_check_failed ${error?.code ?? ""}`.trim());
      }
    }
    throw decisionError(found ? "python_unsupported" : "python_missing");
  }

  function isLinkToFile(path) {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  }

  function toolEnv(p) {
    return { PATH: SYSTEM_PATH, HOME: p.home, XDG_CACHE_HOME: p.home, TMPDIR: p.tmp, PIP_CONFIG_FILE: "/dev/null", PIP_NO_INPUT: "1",
      PIP_DISABLE_PIP_VERSION_CHECK: "1", PIP_CACHE_DIR: p.pipCache };
  }

  async function ensureDirs(p) {
    for (const dir of [p.base, p.home, p.dl, p.tmp, p.pipCache]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") securePath(dir, { mode: 0o700 });
    }
  }

  const updateState = (p, edit) => atomicJsonUpdate(p.state, ({ env, models: rows }) => ({ schemaVersion: 1, env, models: { ...rows }, ...edit({ ...rows }) }),
    { mode: 0o600, replaceInvalid: true });

  async function writeModel(id, row) {
    await updateState(paths(), (rows) => ({
      models: { ...rows, [id]: { ...row, lockSha256: LITERT_LOCK_SHA256, updatedAt: new Date(now()).toISOString() } },
    }));
  }

  /** The venv links to the system's python: after an upgrade of the system that link can be dead while the scripts are still there. */
  function environmentIntact(p) {
    return regularFile(venvBin(p, "litert-lm")) && existsSync(venvBin(p, "python"));
  }

  async function environmentReady(p) {
    const state = readState();
    return Boolean(state?.env?.lockSha256 === LITERT_LOCK_SHA256 && environmentIntact(p) && regularFile(p.lock));
  }

  async function buildEnvironment(p, { python, wheelDir, allowWheelDownload, signal, progress }) {
    // The lock is hashed first and pip reads the hashed bytes from the state folder, never the repo file (no time-of-check gap).
    const lock = readLock();
    if (sha256Of(lock) !== LITERT_LOCK_SHA256) throw decisionError("lock_mismatch");
    await writeFile(p.lock, lock, { mode: 0o600 });
    if (process.platform !== "win32") securePath(p.lock, { mode: 0o600 });
    const interpreter = await detectPython({ python, signal });
    const env = toolEnv(p);
    const step = (file, args) => run(file, args, { env, cwd: p.base, signal: AbortSignal.any([signal, AbortSignal.timeout(STEP_TIMEOUT_MS)]) });
    try {
      await step(interpreter, ["-I", "-m", "venv", p.venv]);
    } catch (error) {
      if (signal.aborted) throw error;
      throw decisionError("venv_failed");
    }
    await progress();
    const pip = ["-I", "-m", "pip"];
    let wheels = wheelDir;
    if (!wheels) {
      if (allowWheelDownload !== true) throw decisionError("wheels_missing");
      wheels = ownChild(p.dl, "wheels");
      await mkdir(wheels, { recursive: true, mode: 0o700 });
      try {
        await step(venvBin(p, "python"), [...pip, "download", "--require-hashes", "--only-binary", ":all:", "--no-deps", "-d", wheels, "-r", p.lock]);
      } catch (error) {
        if (signal.aborted) throw error;
        throw decisionError("pip_failed");
      }
    }
    try {
      await step(venvBin(p, "python"), [...pip, "install", "--require-hashes", "--only-binary", ":all:", "--no-deps", "--no-index",
        "--find-links", wheels, "-r", p.lock]);
    } catch (error) {
      if (signal.aborted) throw error;
      throw decisionError("pip_failed");
    }
    try {
      await step(venvBin(p, "python"), [...pip, "check"]);
    } catch (error) {
      if (signal.aborted) throw error;
      throw decisionError("pip_check_failed");
    }
    await updateState(p, () => ({ env: { lockSha256: LITERT_LOCK_SHA256, python: "3.12", updatedAt: new Date(now()).toISOString() } }));
    if (allowWheelDownload === true && !wheelDir) await rm(wheels, { recursive: true, force: true });
  }

  /**
   * Install the environment (when missing) and one pinned `.litertlm` model into the state folder. Only an explicit administrator call.
   * @param {{model: string, python?: string|null, wheelDir?: string|null, allowWheelDownload?: boolean}} request allowWheelDownload is the
   *   separate confirmation of the `pip download` step (egress to the package hosts); without a wheelDir and without it nothing is fetched.
   * @returns {Promise<{done: Promise<object>}>} Job handle; done resolves to the final status.
   * @throws {Error} invalid_model, unsupported_platform, download_busy.
   */
  async function install({ model: id, python, wheelDir, allowWheelDownload } = {}) {
    const model = models(id);
    if (model?.purpose !== "embedding") throw decisionError("invalid_model");
    if (!litertSupported()) throw decisionError("unsupported_platform");
    if (jobs.has(id)) return jobs.get(id);
    if (jobs.size) throw decisionError("download_busy");
    const previous = status(id);
    if (previous.state === "ready") return { done: Promise.resolve(previous) };
    const controller = new AbortController();
    const row = { state: "downloading", bytesCompleted: 0, errorCode: null };
    const job = { controller, row };
    jobs.set(id, job);
    unwritten.delete(id);
    job.done = (async () => {
      const { signal } = controller;
      const p = paths();
      const persist = () => writeModel(id, row);
      try {
        await ensureDirs(p);
        await persist();
        if (!(await environmentReady(p))) {
          // A rebuild that stops halfway must not count as the environment the old entry describes.
          await updateState(p, () => ({ env: undefined }));
          await rm(p.venv, { recursive: true, force: true });
          await buildEnvironment(p, { python, wheelDir, allowWheelDownload, signal, progress: persist });
        }
        const source = ownChild(p.dl, model.file);
        await download(model, source, { signal, fetchImpl, onProgress: async (bytes) => { row.bytesCompleted = bytes; } });
        row.state = "validating";
        row.bytesCompleted = model.size;
        await persist();
        try {
          await run(venvBin(p, "litert-lm"), ["import", source, model.alias], { env: toolEnv(p), cwd: p.base,
            signal: AbortSignal.any([signal, AbortSignal.timeout(STEP_TIMEOUT_MS)]) });
        } catch (error) {
          if (signal.aborted) throw error;
          throw decisionError("import_failed");
        }
        const imported = await verify(modelFile(p, model.alias), { size: model.size, sha256: model.sha256 }, { signal });
        if (!imported.ok) {
          await rm(ownChild(join(p.home, ".litert-lm", "models"), model.alias), { recursive: true, force: true });
          throw decisionError(imported.reason === "size" ? "size_mismatch" : "sha256_mismatch");
        }
        await rm(source, { force: true });
        row.state = "ready";
        await persist();
      } catch (error) {
        row.state = signal.aborted ? "interrupted" : "failed";
        row.errorCode = signal.aborted ? null : ERROR_CODES.has(error?.code) ? error.code : error?.name === "TimeoutError" ? "download_timeout" : "download_failed";
        try { await persist(); }
        catch {
          unwritten.set(id, { ...row });
          logger?.warn?.("plur1bus local inference: litert_state_write_failed");
        }
      } finally {
        jobs.delete(id);
      }
      return status(id);
    })();
    return job;
  }

  /**
   * Verify the installed model again and return what the supervisor starts.
   * @param {string} id Catalog id.
   * @param {AbortSignal} [signal]
   * @returns {Promise<{executable: string, home: string, tmp: string, alias: string, requestModel: string}>}
   * @throws {Error} artifact_invalid when the environment or the model file is missing or no longer matches its hash.
   */
  async function prepare(id, signal) {
    const model = models(id);
    if (model?.purpose !== "embedding" || status(id).state !== "ready") throw decisionError("artifact_invalid");
    const p = paths();
    const checked = await verify(modelFile(p, model.alias), { size: model.size, sha256: model.sha256 }, { signal });
    if (!checked.ok) {
      await rm(ownChild(join(p.home, ".litert-lm", "models"), model.alias), { recursive: true, force: true });
      await writeModel(id, { state: "failed", bytesCompleted: 0, errorCode: "artifact_invalid" });
      throw decisionError("artifact_invalid");
    }
    return { executable: venvBin(p, "litert-lm"), home: p.home, tmp: p.tmp, alias: model.alias, requestModel: model.requestModel };
  }

  async function audit(entry) {
    try {
      await mkdir(root(), { recursive: true, mode: 0o700 });
      return appendDestructiveOpLog(root(), entry);
    } catch {
      logger?.warn?.("plur1bus local inference: audit_log_unavailable");
      return false;
    }
  }

  return {
    status, install, prepare, detectPython,
    /** Abort a running install job and wait for it. @returns {Promise<boolean>} True when a job was running. */
    async cancel(id) {
      const job = jobs.get(id);
      if (!job) return false;
      job.controller.abort();
      await job.done;
      return true;
    },
    /** Delete one model's imported files and state row (the environment stays) and log it. */
    async remove(id) {
      const model = models(id);
      if (!model) throw decisionError("invalid_model");
      const job = jobs.get(id);
      if (job) {
        job.controller.abort();
        await job.done;
      }
      const p = paths();
      await rm(ownChild(join(p.home, ".litert-lm", "models"), model.alias), { recursive: true, force: true });
      await updateState(p, ({ [id]: _removed, ...rest }) => ({ models: rest }));
      unwritten.delete(id);
      return audit({ event: "inference.model_removed", slot: "media", model: id, timestamp: new Date(now()).toISOString() });
    },
    /** Abort all running jobs (gateway stop). */
    async stop() {
      await Promise.all([...jobs.values()].map(async (job) => {
        job.controller.abort();
        await job.done;
      }));
    },
  };
}
