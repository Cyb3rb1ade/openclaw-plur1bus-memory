import { lstatSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { securePath } from "../platform.js";
import { join } from "node:path";
import { atomicJsonUpdate } from "../atomic-json.js";
import { assertPinnedModelLicenseAccepted, inspectArtifact } from "../providers/local-model-artifacts.js";
import { appendDestructiveOpLog, resolveInside } from "../sql-safety.js";
import { localDecisionModel } from "./artifacts.js";
import { decisionError, downloadPinnedArtifact } from "./download.js";

const STATES = new Set(["downloading", "validating", "ready", "failed", "interrupted"]);
const FILE_ERRORS = new Set(["size_mismatch", "sha256_mismatch", "unsafe_redirect", "download_http",
  "download_idle_timeout", "unsafe_archive", "unsafe_artifact", "artifact_invalid"]);
const ERROR_CODES = new Set([...FILE_ERRORS, "download_failed", "download_timeout", "state_invalid"]);

// Never follow links in the plugin-owned tree, including dangling links.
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

function expectedFile(path, artifact) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size === artifact.size;
  } catch {
    return false;
  }
}

/** Prepare and track pinned local Decision artifacts under the plugin state directory. */
export function createDecisionPreparation({
  stateRoot, runtime, extract, download = downloadPinnedArtifact, verify = inspectArtifact, now = Date.now, logger,
} = {}) {
  const root = () => ownChild(stateRoot, "_local-decision");
  const jobs = new Map();
  const unwritten = new Map();

  function location(model) {
    const dir = ownChild(root(), model.id);
    return {
      dir, state: ownChild(dir, "state.json"), archive: ownChild(dir, runtime.file),
      gguf: ownChild(dir, model.file), binary: ownChild(dir, "runtime"),
    };
  }

  function read(model, paths) {
    try {
      const row = JSON.parse(readFileSync(paths.state, "utf8"));
      if (row.schemaVersion !== 1 || row.modelHash !== model.sha256 || row.runtimeHash !== runtime.sha256
        || !STATES.has(row.state) || !Number.isSafeInteger(row.bytesCompleted) || row.bytesCompleted < 0
        || row.bytesCompleted > runtime.size + model.size) return null;
      return {
        state: row.state, bytesCompleted: row.bytesCompleted,
        acceptedAt: row.license === model.license && typeof row.acceptedAt === "string" && Number.isFinite(Date.parse(row.acceptedAt))
          ? new Date(row.acceptedAt).toISOString() : null,
        errorCode: ERROR_CODES.has(row.errorCode) ? row.errorCode : null,
      };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      return { state: "failed", bytesCompleted: 0, acceptedAt: null, errorCode: "state_invalid" };
    }
  }

  function write(model, paths, row) {
    return atomicJsonUpdate(paths.state, () => ({
      schemaVersion: 1, modelHash: model.sha256, runtimeHash: runtime.sha256,
      license: model.license, updatedAt: new Date(now()).toISOString(), ...row,
    }), { mode: 0o600, replaceInvalid: true });
  }

  function status(id) {
    const model = localDecisionModel(id);
    if (!model) throw decisionError("invalid_model");
    const bytesTotal = model.size + (runtime?.size ?? 0);
    const base = { state: runtime ? "missing" : "unsupported", bytesCompleted: 0, bytesTotal, acceptedAt: null, errorCode: null };
    if (!runtime) return base;
    try {
      const paths = location(model);
      const row = jobs.get(id)?.row ?? unwritten.get(id) ?? read(model, paths);
      if (!row) return base;
      const snapshot = { ...base, ...row };
      if (snapshot.state === "ready" && (!expectedFile(paths.archive, runtime) || !expectedFile(paths.gguf, model)
        || (model.commercialUse === false && !snapshot.acceptedAt))) {
        return { ...snapshot, state: "failed", errorCode: "artifact_invalid" };
      }
      if (!jobs.has(id) && ["downloading", "validating"].includes(snapshot.state)) snapshot.state = "interrupted";
      return snapshot;
    } catch {
      return { ...base, state: "failed", errorCode: "state_invalid" };
    }
  }

  async function begin(id, acceptLicense, onReady) {
    if (!runtime) throw decisionError("unsupported_platform");
    const model = localDecisionModel(id);
    if (!model) throw decisionError("invalid_model");
    const existing = jobs.get(id);
    if (existing) return existing;
    const paths = location(model);
    const previous = status(id);
    assertPinnedModelLicenseAccepted(model, acceptLicense === true || Boolean(previous.acceptedAt));
    if (previous.state === "ready") return { done: Promise.resolve(previous) };
    if (jobs.size) throw decisionError("download_busy");

    const controller = new AbortController();
    const row = { state: "downloading", bytesCompleted: 0, errorCode: null,
      acceptedAt: previous.acceptedAt || (model.commercialUse === false ? new Date(now()).toISOString() : null) };
    const job = { controller, row };
    unwritten.delete(id);
    jobs.set(id, job);
    job.done = run();
    return job;

    async function run() {
      const { signal } = controller;
      let persisted = -Infinity;
      const progress = offset => async bytes => {
        row.bytesCompleted = offset + bytes;
        if (now() - persisted >= 500) {
          await write(model, paths, row);
          persisted = now();
        }
      };
      try {
        await mkdir(paths.dir, { recursive: true, mode: 0o700 });
        securePath(root(), { mode: 0o700 });
        securePath(paths.dir, { mode: 0o700 });
        await write(model, paths, row);
        await download(runtime, paths.archive, { signal, onProgress: progress(0) });
        await download(model, paths.gguf, { signal, onProgress: progress(runtime.size) });
        row.state = "validating";
        row.bytesCompleted = runtime.size + model.size;
        await write(model, paths, row);
        await extract(paths.archive, paths.binary, runtime.server, { signal });
        signal.throwIfAborted();
        row.state = "ready";
        await write(model, paths, row);
        onReady?.();
      } catch (error) {
        row.state = signal.aborted ? "interrupted" : "failed";
        row.errorCode = signal.aborted ? null : FILE_ERRORS.has(error?.code) ? error.code
          : error?.name === "TimeoutError" ? "download_timeout" : "download_failed";
        try { await write(model, paths, row); }
        catch {
          unwritten.set(id, { ...row, acceptedAt: previous.acceptedAt });
          logger?.warn?.("plur1bus local decision: preparation_state_write_failed");
        }
      } finally {
        jobs.delete(id);
      }
      return status(id);
    }
  }

  async function prepare(id, signal) {
    if (status(id).state !== "ready") throw decisionError("artifact_invalid");
    const model = localDecisionModel(id);
    const paths = location(model);
    for (const [file, pin] of [[paths.archive, runtime], [paths.gguf, model]]) {
      if ((await verify(file, pin, { signal })).ok) continue;
      await rm(file, { force: true });
      const row = status(id);
      await write(model, paths, { state: "failed", bytesCompleted: 0, acceptedAt: row.acceptedAt, errorCode: "artifact_invalid" });
      throw decisionError("artifact_invalid");
    }
    await extract(paths.archive, paths.binary, runtime.server, { signal });
    const executable = runtime.server.split("/").reduce(ownChild, paths.binary);
    return { executable, gguf: paths.gguf };
  }

  async function cancel(id) {
    const job = jobs.get(id);
    if (!job) return;
    job.controller.abort();
    await job.done;
  }

  return {
    status,
    download: begin,
    prepare,
    cancel,
    async remove(id) {
      if (!localDecisionModel(id)) throw decisionError("invalid_model");
      await cancel(id);
      const directory = ownChild(root(), id);
      await rm(directory, { recursive: true, force: true });
      unwritten.delete(id);
      if (expectedDirectory(root())) appendDestructiveOpLog(root(), {
        event: "reminder.local_model_removed", model: id, timestamp: new Date(now()).toISOString(),
      });
    },
    async stop() { await Promise.all([...jobs.keys()].map(cancel)); },
  };
}

function expectedDirectory(path) {
  try { return lstatSync(path).isDirectory(); }
  catch { return false; }
}
