import { lstat, open, rename, rm } from "node:fs/promises";
import { raceAbort } from "../abort.js";
import { hostFetch } from "../host-network.js";
import { inspectArtifact } from "../providers/local-model-artifacts.js";

const REDIRECT = new Set([301, 302, 303, 307, 308]);
const IDLE_TIMEOUT_MS = 60_000;

/** Report a preparation error without exposing URLs, local paths or server output. */
export function decisionError(code) {
  return Object.assign(new Error(code), { code });
}

async function readWithIdleTimeout(read, signal) {
  const idle = AbortSignal.timeout(IDLE_TIMEOUT_MS);
  try {
    return await raceAbort(read(), AbortSignal.any([signal, idle]));
  } catch (error) {
    if (!signal.aborted && idle.aborted) throw decisionError("download_idle_timeout");
    throw error;
  }
}

async function fetchArtifact(url, headers, fetchImpl, signal) {
  let target = URL.parse(url);
  for (let hop = 0; hop <= 8; hop++) {
    if (target?.protocol !== "https:" || target.username || target.password) throw decisionError("unsafe_redirect");
    const response = await readWithIdleTimeout(() => fetchImpl(target.href, { redirect: "manual", headers, signal }), signal);
    if (!REDIRECT.has(response.status)) return response;
    const location = response.headers.get("location");
    await readWithIdleTimeout(() => response.body?.cancel(), signal);
    target = location ? URL.parse(location, target) : null;
  }
  throw decisionError("unsafe_redirect");
}

async function fileSize(path) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile()) throw decisionError("unsafe_artifact");
    return stat.size;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function verifyAndPublish(partial, path, artifact, signal) {
  const inspected = await inspectArtifact(partial, artifact, { signal });
  if (!inspected.ok) throw decisionError(inspected.reason === "sha256" ? "sha256_mismatch" : "size_mismatch");
  await rename(partial, path);
}

/**
 * Stream one pinned artifact into a private directory. Preserve partial data on
 * abort/transport errors (including idle timeouts), and publish only after
 * verifying the complete file.
 */
export async function downloadPinnedArtifact(artifact, path, {
  fetchImpl = hostFetch, signal, onProgress = () => {},
} = {}) {
  const transport = new AbortController();
  const deadlines = [transport.signal, AbortSignal.timeout(2 * 60 * 60_000)];
  if (signal) deadlines.push(signal);
  signal = AbortSignal.any(deadlines);
  signal.throwIfAborted();
  const partial = path + ".part";
  if (await fileSize(path) !== null) {
    if ((await inspectArtifact(path, artifact, { signal })).ok) {
      await onProgress(artifact.size);
      return;
    }
    await rm(path);
  }

  let reader;
  try {
    let size = await fileSize(partial) ?? 0;
    if (size === artifact.size) {
      await verifyAndPublish(partial, path, artifact, signal);
      await onProgress(size);
      return;
    }
    if (size > artifact.size) throw decisionError("size_mismatch");
    const headers = { "Accept-Encoding": "identity", ...(size ? { Range: "bytes=" + size + "-" } : {}) };
    const response = await fetchArtifact(artifact.url, headers, fetchImpl, signal);
    reader = response.body?.getReader();
    if (size && response.status === 416) throw decisionError("size_mismatch");
    if (response.status === 200) size = 0;
    else if (!size || response.status !== 206) throw decisionError("download_http");
    else if (response.headers.get("content-range") !== `bytes ${size}-${artifact.size - 1}/${artifact.size}`) {
      throw decisionError("size_mismatch");
    }

    const length = response.headers.get("content-length");
    if (length !== null && Number(length) !== artifact.size - size) throw decisionError("size_mismatch");
    if (!reader) throw decisionError("download_http");

    const handle = await open(partial, size ? "a" : "w", 0o600);
    try {
      await onProgress(size);
      while (true) {
        signal.throwIfAborted();
        const { done, value } = await readWithIdleTimeout(() => reader.read(), signal);
        if (done) break;
        if (size + value.byteLength > artifact.size) throw decisionError("size_mismatch");
        await handle.writeFile(value);
        size += value.byteLength;
        await onProgress(size);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await verifyAndPublish(partial, path, artifact, signal);
  } catch (error) {
    if (error.code === "size_mismatch" || error.code === "sha256_mismatch") await rm(partial, { force: true });
    throw error;
  } finally {
    transport.abort();
    if (reader) {
      // Releasing the download slot cannot depend on the stream settling its cancellation.
      reader.cancel().catch(() => { /* the transport is already aborted */ });
      reader.releaseLock();
    }
  }
}
