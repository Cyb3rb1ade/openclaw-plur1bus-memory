import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteText, atomicWriteTextAsync } from "./safe-paths.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";
import { embeddingSpaceStamp, isEmbeddingSpaceStale } from "../embedding-space.js";

const INDEX_PATH_REL = ".plur1bus/link-index.json";

export function computeContentHash(record) {
  const raw = (record.text || "") + "\x00" + (record.summary || "");
  return "sha256:" + createHash("sha256").update(raw, "utf8").digest("hex");
}

export function loadLinkIndex(vaultPath) {
  const indexPath = join(vaultPath, INDEX_PATH_REL);
  if (!existsSync(indexPath)) return { version: "1", entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(indexPath, "utf8"));
    if (!parsed.entries || typeof parsed.entries !== "object") return { version: "1", entries: {} };
    return staleAware(parsed);
  } catch {
    return { version: "1", entries: {} };
  }
}

/**
 * 7.27.0: an index built in another embedding space is not reused (its neighbour lists describe the old
 * space and unchanged-hash entries would be skipped): the caller starts from empty entries and rebuilds.
 */
function staleAware(parsed) {
  return isEmbeddingSpaceStale(parsed.embeddingSpace) ? { version: "1", entries: {}, staleEmbeddingSpace: true } : parsed;
}

/**
 * Asynchronous `loadLinkIndex`: the file read does not block the main thread
 * (the JSON parse itself still runs in one piece). Same fallbacks.
 *
 * @param {string} vaultPath
 * @returns {Promise<{version: string, entries: object}>}
 */
export async function loadLinkIndexAsync(vaultPath) {
  const indexPath = join(vaultPath, INDEX_PATH_REL);
  let text;
  try {
    text = await readFileAsync(indexPath, "utf8");
  } catch {
    return { version: "1", entries: {} };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed.entries || typeof parsed.entries !== "object") return { version: "1", entries: {} };
    return staleAware(parsed);
  } catch {
    return { version: "1", entries: {} };
  }
}

function stamped(index) {
  const { staleEmbeddingSpace: _stale, ...rest } = index;
  const stamp = embeddingSpaceStamp();
  return { ...rest, ...(stamp ? { embeddingSpace: stamp } : {}), generatedAt: new Date().toISOString() };
}

export function saveLinkIndex(vaultPath, index, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "semantic_index_write")
    || !mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { written: false, reason: "mutation_policy_denied" };
  }
  const indexPath = join(vaultPath, INDEX_PATH_REL);
  atomicWriteText(indexPath, JSON.stringify(stamped(index), null, 2));
  return { written: true, path: indexPath };
}

/**
 * Asynchronous `saveLinkIndex` (same policy gate and file format; the write is
 * temp-file-and-rename through `fs/promises`).
 *
 * @param {string} vaultPath
 * @param {object} index
 * @param {{mutationPolicy?: object}} [options]
 * @returns {Promise<{written: boolean, reason?: string, path?: string}>}
 */
export async function saveLinkIndexAsync(vaultPath, index, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "semantic_index_write")
    || !mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { written: false, reason: "mutation_policy_denied" };
  }
  const indexPath = join(vaultPath, INDEX_PATH_REL);
  await atomicWriteTextAsync(indexPath, JSON.stringify(stamped(index), null, 2));
  return { written: true, path: indexPath };
}

export function buildPriorityQueue(records, existingIndex) {
  const entries = (existingIndex && typeof existingIndex.entries === "object") ? existingIndex.entries : {};
  const withId = records.filter((r) => r.id);
  const neverProcessed = withId.filter((r) => !entries[r.id]);
  const processed = withId
    .filter((r) => entries[r.id])
    .sort((a, b) => {
      const ta = entries[a.id]?.lastCheckedAt || "0";
      const tb = entries[b.id]?.lastCheckedAt || "0";
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
  return [...neverProcessed, ...processed];
}
