/**
 * Vector-space marker for the Neo vector sidecar (7.27.0).
 *
 * A Neo workspace keeps its candidate vectors in `vectors.<n>.f32` plus
 * `vector-index.json`. Those vectors live in the embedding space that was
 * active when they were written. After a re-embedding switch a query vector from
 * the new space must never be compared with them: a target with the same
 * dimension count would score without any error. The marker file
 * `vector-space.json` names the space the sidecar belongs to. Readers compare it
 * with the space the running engine registered for the Neo root.
 *
 * Without a registered space, or without a marker file, nothing changes (the
 * 7.26.1 behaviour): unstamped sidecars are served as before.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { safeDebug } from "./safe-logging.js";

export const NEO_VECTOR_SPACE_FILE = "vector-space.json";

// resolved Neo root -> space id (the fingerprint id of the active embedding).
const registered = new Map();
// marker path -> { mtimeNs, size, value }
const markerCache = new Map();

/** Neo root of a workspace directory (`<root>/workspaces/<name>`). */
export function neoRootOfWorkspaceDir(workspaceDir) {
  return resolve(dirname(dirname(workspaceDir)));
}

/**
 * Register the embedding space the running engine queries with for one Neo root.
 * The engine calls this when it is created; a replacement engine overwrites it.
 * @param {string} neoRoot Neo state root.
 * @param {string|null} spaceId Fingerprint id of the active embedding, or null to unregister.
 */
export function setNeoVectorSpace(neoRoot, spaceId) {
  if (typeof neoRoot !== "string" || !neoRoot) return;
  const key = resolve(neoRoot);
  if (typeof spaceId === "string" && spaceId) registered.set(key, spaceId);
  else registered.delete(key);
}

/** @returns {string|null} The registered space id of a Neo root. */
export function getNeoVectorSpace(neoRoot) {
  return registered.get(resolve(neoRoot)) ?? null;
}

/** Path of the marker file of one Neo workspace directory. */
export function neoVectorSpaceMarkerPath(workspaceDir) {
  return join(workspaceDir, NEO_VECTOR_SPACE_FILE);
}

/**
 * Read the marker of a workspace directory.
 * @returns {{space: string, generation?: string|null, at?: number}|null} Null when none or unreadable.
 */
export function readNeoVectorSpaceMarker(workspaceDir) {
  const path = neoVectorSpaceMarkerPath(workspaceDir);
  let stat;
  try { stat = statSync(path, { bigint: true }); } catch (error) {
    if (error?.code !== "ENOENT") safeDebug(null, "neo-vector-space.marker-stat", error);
    markerCache.delete(path);
    return null;
  }
  const cached = markerCache.get(path);
  if (cached && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size) return cached.value;
  let value = null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed.space === "string" && parsed.space) value = parsed;
  } catch (error) {
    safeDebug(null, "neo-vector-space.marker-parse", error);
    value = null;
  }
  markerCache.set(path, { mtimeNs: stat.mtimeNs, size: stat.size, value });
  return value;
}

/** Write the marker atomically. */
export function writeNeoVectorSpaceMarker(workspaceDir, marker) {
  if (!marker || typeof marker.space !== "string" || !marker.space) throw new Error("vector space marker needs a space id");
  const path = neoVectorSpaceMarkerPath(workspaceDir);
  mkdirSync(workspaceDir, { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(marker, null, 2), "utf8");
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  markerCache.delete(path);
}

/** Remove the marker (the sidecar counts as unstamped again). */
export function removeNeoVectorSpaceMarker(workspaceDir) {
  const path = neoVectorSpaceMarkerPath(workspaceDir);
  if (existsSync(path)) rmSync(path, { force: true });
  markerCache.delete(path);
}

/**
 * True when the workspace sidecar belongs to another space than the one the engine queries with.
 * False when no space is registered or no marker exists.
 * @param {string} workspaceDir Neo workspace directory.
 */
export function neoVectorSpaceMismatch(workspaceDir) {
  if (registered.size === 0) return false;
  const expected = registered.get(neoRootOfWorkspaceDir(workspaceDir));
  if (!expected) return false;
  const marker = readNeoVectorSpaceMarker(workspaceDir);
  return marker !== null && marker.space !== expected;
}
