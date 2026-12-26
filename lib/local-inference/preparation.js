/**
 * lib/local-inference/preparation.js: install, adopt, track and remove the files of the managed local slots.
 *
 * Layout below `{stateRoot}/_local-inference/`: `_runtime/` holds the pinned llama.cpp archive and its
 * unpacked tree once (both slots share it), `<modelId>/` (chat) and `emb-<profileId>/` (embedding) hold
 * `state.json` and the GGUF. Directories are 0o700, files 0o600, links are never followed.
 *
 * Everything starts from an explicit administrator action: nothing here runs on its own. Only pinned
 * hashes are accepted: the runtime and the chat models are the pins of the local Decision model; an
 * embedding model only enters through `installFile` with the SHA-256 of the administrator's profile.
 * A download that already exists under `_local-decision/<id>/` is hash-checked and linked (copied if
 * linking fails) instead of fetched a second time.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, link, lstat, mkdir, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { securePath } from "../platform.js";
import { atomicJsonUpdate } from "../atomic-json.js";
import { decisionError, downloadPinnedArtifact } from "../local-decision/download.js";
import { assertPinnedModelLicenseAccepted, inspectArtifact } from "../providers/local-model-artifacts.js";
import { appendDestructiveOpLog, resolveInside } from "../sql-safety.js";
import { chatModel, DECISION_DIR, embeddingCatalogBySha, INSTANCE_DIR, visionCatalogModel } from "./artifacts.js";

const STATES = new Set(["downloading", "validating", "ready", "failed", "interrupted"]);
const FILE_ERRORS = new Set(["size_mismatch", "sha256_mismatch", "unsafe_redirect", "download_http",
  "download_idle_timeout", "unsafe_archive", "unsafe_artifact", "artifact_invalid"]);
const ERROR_CODES = new Set([...FILE_ERRORS, "download_failed", "download_timeout", "state_invalid"]);
const SHA256_RE = /^[a-f0-9]{64}$/;
const MODEL_FILE = "model.gguf";
const RUNTIME_DIR = "_runtime";
const MMPROJ_FILE = "mmproj.gguf";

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

function regularFile(path, size) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && (size === undefined || stat.size === size);
  } catch {
    return false;
  }
}

/**
 * Prepare and track the artifacts of the managed local slots.
 * @param {{stateRoot: string, runtime: object|null, extract: Function, download?: Function, verify?: Function,
 *   now?: () => number, logger?: object, models?: (id: string) => object|null, fetchImpl?: Function}} options runtime is the pinned
 *   llama.cpp artifact for this host (null: unsupported platform); extract(archive, target, server, {signal}) unpacks it.
 * @returns {{status: Function, install: Function, installFile: Function, prepare: Function, cancel: Function,
 *   remove: Function, audit: Function, installedCount: Function, stop: Function}}
 */
export function createInstancePreparation({
  stateRoot, runtime, extract, download = downloadPinnedArtifact, verify = inspectArtifact, now = Date.now, logger,
  models = chatModel, fetchImpl,
} = {}) {
  const root = () => ownChild(stateRoot, INSTANCE_DIR);
  const shared = () => ownChild(root(), RUNTIME_DIR);
  const jobs = new Map();
  const unwritten = new Map();
  let extractTail = Promise.resolve();

  /** Resolve a slot reference to the pinned thing it names. */
  function targetOf(ref) {
    if (ref?.slot === "chat") {
      const model = typeof ref.model === "string" ? models(ref.model) : null;
      if (!model) throw decisionError("invalid_model");
      return { kind: "chat", id: model.id, model: model.model, file: model.file, size: model.size, sha256: model.sha256,
        commercialUse: model.commercialUse, license: model.license, source: model };
    }
    if (ref?.slot === "embedding") {
      const profile = ref.profile;
      if (!profile || typeof profile.id !== "string" || !SHA256_RE.test(profile.artifactSha256 ?? "")) throw decisionError("invalid_model");
      // A profile whose hash names a catalog entry downloads from the pin; any other hash only takes an administrator's own file.
      const pin = embeddingCatalogBySha(profile.artifactSha256);
      if (pin) {
        return { kind: "embedding", id: `emb-${profile.id}`, model: profile.model, file: MODEL_FILE, size: pin.size, sha256: pin.sha256,
          commercialUse: pin.licenseAcknowledgement ? false : pin.commercialUse, license: pin.license, source: pin, ackSource: pin };
      }
      return { kind: "embedding", id: `emb-${profile.id}`, model: profile.model, file: MODEL_FILE, size: null,
        sha256: profile.artifactSha256, commercialUse: true, license: null, source: null };
    }
    if (ref?.slot === "vision") {
      const model = visionCatalogModel(ref.model);
      const projector = visionCatalogModel(ref.mmproj);
      if (!model || model.kind !== "model" || !projector || projector.kind !== "mmproj") throw decisionError("invalid_model");
      return { kind: "vision", id: `vision-${model.id}`, model: model.model, file: MODEL_FILE, size: model.size, sha256: model.sha256,
        commercialUse: model.commercialUse, license: model.license, source: model,
        extras: [{ file: MMPROJ_FILE, pin: projector }], extrasSize: projector.size, extrasHash: projector.sha256 };
    }
    throw decisionError("invalid_model");
  }

  function location(target) {
    const dir = ownChild(root(), target.id);
    const common = shared();
    return {
      dir, state: ownChild(dir, "state.json"), gguf: ownChild(dir, target.file), mmproj: target.extras ? ownChild(dir, MMPROJ_FILE) : null,
      archive: ownChild(common, runtime.file), binary: ownChild(common, "runtime"),
      marker: ownChild(common, `.extracted-${runtime.sha256.slice(0, 16)}`), common,
    };
  }

  function read(target, paths) {
    try {
      const row = JSON.parse(readFileSync(paths.state, "utf8"));
      const modelSize = target.size ?? row.modelSize;
      const extrasSize = target.extrasSize ?? 0;
      if (row.schemaVersion !== 1 || row.modelHash !== target.sha256 || row.runtimeHash !== runtime.sha256
        || (target.extrasHash ?? undefined) !== row.extrasHash
        || !STATES.has(row.state) || !Number.isSafeInteger(row.bytesCompleted) || row.bytesCompleted < 0
        || !(target.size !== null || (Number.isSafeInteger(row.modelSize) && row.modelSize > 0))
        || row.bytesCompleted > runtime.size + modelSize + extrasSize) return null;
      return {
        state: row.state, bytesCompleted: row.bytesCompleted, modelSize,
        acceptedAt: row.license === target.license && typeof row.acceptedAt === "string" && Number.isFinite(Date.parse(row.acceptedAt))
          ? new Date(row.acceptedAt).toISOString() : null,
        errorCode: ERROR_CODES.has(row.errorCode) ? row.errorCode : null,
        origin: ["download", "adopted", "file"].includes(row.origin) ? row.origin : null,
      };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      return { state: "failed", bytesCompleted: 0, modelSize: target.size ?? 0, acceptedAt: null, errorCode: "state_invalid", origin: null };
    }
  }

  function write(target, paths, row) {
    return atomicJsonUpdate(paths.state, () => ({
      schemaVersion: 1, modelHash: target.sha256, runtimeHash: runtime.sha256, modelSize: row.modelSize ?? target.size,
      ...(target.extrasHash ? { extrasHash: target.extrasHash } : {}), license: target.license, updatedAt: new Date(now()).toISOString(), ...row,
    }), { mode: 0o600, replaceInvalid: true });
  }

  /**
   * State of one slot's files. Never touches the network.
   * @param {{slot: "chat", model: string}|{slot: "embedding", profile: object}} ref What the slot would run.
   * @returns {{state: string, bytesCompleted: number, bytesTotal: number, acceptedAt: string|null, errorCode: string|null,
   *   origin: string|null, id: string}} state is missing, unsupported, downloading, validating, ready, failed or interrupted.
   * @throws {Error} invalid_model for an unknown reference.
   */
  function status(ref) {
    const target = targetOf(ref);
    const base = { id: target.id, state: runtime ? "missing" : "unsupported", bytesCompleted: 0,
      bytesTotal: (target.size ?? 0) + (target.extrasSize ?? 0) + (runtime?.size ?? 0), acceptedAt: null, errorCode: null, origin: null };
    if (!runtime) return base;
    try {
      const paths = location(target);
      const row = jobs.get(target.id)?.row ?? unwritten.get(target.id) ?? read(target, paths);
      if (!row) return base;
      const snapshot = { ...base, ...row, bytesTotal: (row.modelSize ?? target.size ?? 0) + (target.extrasSize ?? 0) + runtime.size };
      delete snapshot.modelSize;
      if (snapshot.state === "ready" && (!regularFile(paths.archive, runtime.size) || !regularFile(paths.gguf, row.modelSize ?? target.size)
        || (paths.mmproj && !regularFile(paths.mmproj, target.extrasSize))
        || (target.commercialUse === false && !snapshot.acceptedAt))) {
        return { ...snapshot, state: "failed", errorCode: "artifact_invalid" };
      }
      if (!jobs.has(target.id) && ["downloading", "validating"].includes(snapshot.state)) snapshot.state = "interrupted";
      return snapshot;
    } catch {
      return { ...base, state: "failed", errorCode: "state_invalid" };
    }
  }

  async function ensureDirs(paths) {
    await mkdir(paths.common, { recursive: true, mode: 0o700 });
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") securePath(root(), { mode: 0o700 });
    if (process.platform !== "win32") securePath(paths.common, { mode: 0o700 });
    if (process.platform !== "win32") securePath(paths.dir, { mode: 0o700 });
  }

  /** Link (else copy) a verified file from the Decision download into the target, or report false. */
  async function adopt(source, destination, pin, signal) {
    try {
      const stat = await lstat(source);
      if (!stat.isFile() || stat.size !== pin.size) return false;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    if (!(await verify(source, pin, { signal })).ok) return false;
    await rm(destination, { force: true });
    try {
      await link(source, destination);
      return true;
    } catch (error) {
      // Linking fails across file systems and on some platforms; copying is the documented fallback.
      logger?.debug?.(`plur1bus local inference: adopt_link_failed ${error?.code ?? ""}`.trim());
      const partial = `${destination}.${randomUUID().slice(0, 8)}.part`;
      try {
        await copyFile(source, partial);
        if (!(await verify(partial, pin, { signal })).ok) return false;
        await rename(partial, destination);
        return true;
      } finally {
        await rm(partial, { force: true });
      }
    }
  }

  function decisionSource(dirName, file) {
    try {
      const dir = ownChild(ownChild(stateRoot, DECISION_DIR), dirName);
      const path = ownChild(dir, file);
      return lstatSync(path).isFile() ? path : null;
    } catch {
      return null;
    }
  }

  async function ensureRuntime(paths, signal, onProgress) {
    if (regularFile(paths.archive, runtime.size) && (await verify(paths.archive, runtime, { signal })).ok) {
      await onProgress(runtime.size);
      return "present";
    }
    await rm(paths.archive, { force: true });
    for (const dirName of ["d1-2b", "kev-4b"]) {
      const source = decisionSource(dirName, runtime.file);
      if (source && await adopt(source, paths.archive, runtime, signal)) {
        await onProgress(runtime.size);
        return "adopted";
      }
    }
    await download(runtime, paths.archive, { signal, onProgress, fetchImpl });
    return "download";
  }

  async function ensureCatalogFile(pin, destination, signal, onProgress) {
    if (regularFile(destination, pin.size) && (await verify(destination, pin, { signal })).ok) {
      await onProgress(pin.size);
      return "adopted";
    }
    await rm(destination, { force: true });
    const source = decisionSource(pin.id, pin.file);
    if (source && await adopt(source, destination, pin, signal)) {
      await onProgress(pin.size);
      return "adopted";
    }
    await download(pin, destination, { signal, onProgress, fetchImpl });
    return "download";
  }

  /** The model of a catalog target, then its extra files (the vision projector), one progress range after the other. */
  async function ensureCatalogModel(target, paths, signal, progressFrom) {
    const origin = await ensureCatalogFile(target.source, paths.gguf, signal, progressFrom(0));
    if (target.extras) await ensureCatalogFile(target.extras[0].pin, paths.mmproj, signal, progressFrom(target.size));
    return origin;
  }

  async function unpack(paths, signal) {
    const run = extractTail.then(async () => {
      if (regularFile(paths.marker)) {
        try {
          const executable = runtime.server.split("/").reduce(ownChild, paths.binary);
          if (regularFile(executable)) return;
        } catch (error) {
          logger?.debug?.(`plur1bus local inference: unpack_marker_unusable ${error?.code ?? ""}`.trim());
        }
      }
      await extract(paths.archive, paths.binary, runtime.server, { signal });
      await atomicJsonUpdate(paths.marker, () => ({ runtimeHash: runtime.sha256 }), { mode: 0o600, replaceInvalid: true });
    });
    // The caller sees the error through `run`; the chain only has to keep going for the next unpack.
    extractTail = run.catch(error => logger?.debug?.(`plur1bus local inference: unpack_failed ${error?.code ?? ""}`.trim()));
    await run;
  }

  /** The one download/install job at a time. `work(ctx)` does the model part and returns the origin. */
  function startJob(ref, target, previous, work) {
    const controller = new AbortController();
    const row = { state: "downloading", bytesCompleted: 0, errorCode: null, modelSize: target.size ?? undefined, origin: null,
      acceptedAt: previous.acceptedAt || (target.commercialUse === false ? new Date(now()).toISOString() : null) };
    const job = { controller, row };
    unwritten.delete(target.id);
    jobs.set(target.id, job);
    job.done = (async () => {
      const { signal } = controller;
      const paths = location(target);
      let persisted = -Infinity;
      const progress = offset => async (bytes) => {
        row.bytesCompleted = offset + bytes;
        if (now() - persisted >= 500) {
          await write(target, paths, row);
          persisted = now();
        }
      };
      try {
        await ensureDirs(paths);
        await write(target, paths, row);
        await ensureRuntime(paths, signal, progress(0));
        row.origin = await work({ paths, signal, progress: progress(runtime.size), progressFrom: offset => progress(runtime.size + offset), row });
        row.state = "validating";
        row.bytesCompleted = runtime.size + (row.modelSize ?? target.size) + (target.extrasSize ?? 0);
        await write(target, paths, row);
        await unpack(paths, signal);
        signal.throwIfAborted();
        row.state = "ready";
        await write(target, paths, row);
      } catch (error) {
        row.state = signal.aborted ? "interrupted" : "failed";
        row.errorCode = signal.aborted ? null : FILE_ERRORS.has(error?.code) ? error.code
          : error?.name === "TimeoutError" ? "download_timeout" : "download_failed";
        try { await write(target, paths, row); }
        catch {
          unwritten.set(target.id, { ...row, acceptedAt: previous.acceptedAt });
          logger?.warn?.("plur1bus local inference: preparation_state_write_failed");
        }
      } finally {
        jobs.delete(target.id);
      }
      return status(ref);
    })();
    return job;
  }

  function begin(ref) {
    if (!runtime) throw decisionError("unsupported_platform");
    const target = targetOf(ref);
    return { target, existing: jobs.get(target.id) };
  }

  /**
   * Append an entry to the destructive-operations log of the instance state directory (created 0o700, never through a link).
   * @param {object} entry Audit entry without secrets.
   * @returns {Promise<boolean>} True when written.
   */
  async function audit(entry) {
    try {
      await mkdir(root(), { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") securePath(root(), { mode: 0o700 });
      return appendDestructiveOpLog(root(), entry);
    } catch {
      logger?.warn?.("plur1bus local inference: audit_log_unavailable");
      return false;
    }
  }

  return {
    status,
    /**
     * Install a pinned model: adopt it from the Decision download after a hash check, else download it. Chat models come from
     * the Decision catalog, an embedding profile whose `artifactSha256` names a catalog entry downloads that entry, and the vision slot
     * takes its model and projector from the vision catalog. The pinned llama.cpp runtime is fetched or adopted the same way.
     * Needs an explicit administrator call.
     * @param {{slot: "chat"|"embedding"|"vision", model?: string, mmproj?: string, profile?: object, acceptLicense?: boolean}} request
     * @returns {Promise<{done: Promise<object>}>} Job handle; done resolves to the final status.
     * @throws {Error} invalid_model, unsupported_platform, artifact_not_pinned (embedding without a catalog pin),
     *   non_commercial_license_acknowledgement_required (also the Gemma terms), download_busy.
     */
    async install({ slot, model, mmproj, profile, acceptLicense } = {}) {
      const ref = slot === "embedding" ? { slot, profile } : slot === "vision" ? { slot, model, mmproj } : { slot: "chat", model };
      if (slot === "embedding" && !embeddingCatalogBySha(profile?.artifactSha256)) throw decisionError("artifact_not_pinned");
      const { target, existing } = begin(ref);
      if (existing) return existing;
      const previous = status(ref);
      // A Gemma entry has commercialUse true but needs the acknowledgement: the existing licence check sees it as a gated model.
      assertPinnedModelLicenseAccepted(target.ackSource ? { ...target.source, commercialUse: false } : target.source,
        acceptLicense === true || Boolean(previous.acceptedAt));
      if (previous.state === "ready") return { done: Promise.resolve(previous) };
      if (jobs.size) throw decisionError("download_busy");
      return startJob(ref, target, previous, async ({ paths, signal, progressFrom }) => ensureCatalogModel(target, paths, signal, progressFrom));
    },
    /**
     * Copy a GGUF file the administrator names into the embedding slot. Never downloads. The file must be a regular
     * file (not a link) and its SHA-256 must equal both the stated hash and the profile's artifactSha256.
     * @param {{profile: object, file: string, sha256: string}} request profile is a normalized embedding profile.
     * @returns {Promise<{done: Promise<object>}>}
     * @throws {Error} invalid_model, unsupported_platform, unsafe_artifact, sha256_mismatch, download_busy.
     */
    async installFile({ profile, file, sha256, acceptLicense } = {}) {
      const { target, existing } = begin({ slot: "embedding", profile });
      if (typeof file !== "string" || !isAbsolute(file) || file.includes("\0")) throw decisionError("unsafe_artifact");
      const stated = typeof sha256 === "string" ? sha256.trim().toLowerCase() : "";
      if (!SHA256_RE.test(stated) || stated !== target.sha256) throw decisionError("sha256_mismatch");
      let stat;
      try {
        stat = await lstat(file);
      } catch {
        throw decisionError("unsafe_artifact");
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) throw decisionError("unsafe_artifact");
      if (existing) return existing;
      const previous = status({ slot: "embedding", profile });
      if (target.ackSource) assertPinnedModelLicenseAccepted({ ...target.source, commercialUse: false }, acceptLicense === true || Boolean(previous.acceptedAt));
      if (previous.state === "ready") return { done: Promise.resolve(previous) };
      if (jobs.size) throw decisionError("download_busy");
      return startJob({ slot: "embedding", profile }, target, previous, async ({ paths, signal, row }) => {
        row.modelSize = stat.size;
        const partial = `${paths.gguf}.${randomUUID().slice(0, 8)}.part`;
        try {
          await rm(paths.gguf, { force: true });
          await copyFile(file, partial);
          if (process.platform !== "win32") securePath(partial, { mode: 0o600 });
          const checked = await verify(partial, { size: stat.size, sha256: target.sha256 }, { signal });
          if (!checked.ok) throw decisionError(checked.reason === "size" ? "size_mismatch" : "sha256_mismatch");
          await rename(partial, paths.gguf);
        } finally {
          await rm(partial, { force: true });
        }
        return "file";
      });
    },
    /**
     * Verify the installed files again and return what the supervisor starts. Unpacks the runtime only when it is missing.
     * @param {{slot: string, model?: string, profile?: object}} ref What the slot runs.
     * @param {AbortSignal} [signal]
     * @returns {Promise<{executable: string, gguf: string, mmproj?: string}>} mmproj only for the vision slot.
     * @throws {Error} artifact_invalid when a file is missing or no longer matches its hash (the file is removed).
     */
    async prepare(ref, signal) {
      const target = targetOf(ref);
      const current = status(ref);
      if (current.state !== "ready") throw decisionError("artifact_invalid");
      const paths = location(target);
      const gguf = { size: current.bytesTotal - runtime.size - (target.extrasSize ?? 0), sha256: target.sha256 };
      const checks = [[paths.archive, runtime], [paths.gguf, gguf]];
      if (paths.mmproj) checks.push([paths.mmproj, target.extras[0].pin]);
      for (const [file, pin] of checks) {
        if ((await verify(file, pin, { signal })).ok) continue;
        await rm(file, { force: true });
        await write(target, paths, { state: "failed", bytesCompleted: 0, acceptedAt: current.acceptedAt, errorCode: "artifact_invalid",
          modelSize: gguf.size });
        throw decisionError("artifact_invalid");
      }
      await unpack(paths, signal);
      const executable = runtime.server.split("/").reduce(ownChild, paths.binary);
      return { executable, gguf: paths.gguf, ...(paths.mmproj ? { mmproj: paths.mmproj } : {}) };
    },
    /** Abort a running install job and wait for it. */
    async cancel(ref) {
      const job = jobs.get(targetOf(ref).id);
      if (!job) return false;
      job.controller.abort();
      await job.done;
      return true;
    },
    /**
     * Delete the files of one slot's model (the shared runtime stays) and log it.
     * @param {{slot: string, model?: string, profile?: object}} ref
     */
    async remove(ref) {
      const target = targetOf(ref);
      const job = jobs.get(target.id);
      if (job) {
        job.controller.abort();
        await job.done;
      }
      await rm(ownChild(root(), target.id), { recursive: true, force: true });
      unwritten.delete(target.id);
      return audit({ event: "inference.model_removed", slot: target.kind, model: target.id, timestamp: new Date(now()).toISOString() });
    },
    audit,
    /** Number of slot model directories on disk; a cheap check for "anything installed". */
    installedCount() {
      try {
        return readdirSync(root(), { withFileTypes: true }).filter(entry => entry.isDirectory() && !/^[._]/.test(entry.name)).length;
      } catch {
        return 0;
      }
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
