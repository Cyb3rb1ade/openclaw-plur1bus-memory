import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir as mkdirAsync, readFile as readFileAsync } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { tryAcquireOwnedLock } from "../registry-lock.js";
import { atomicWriteTextAsync, canonicalVaultTarget } from "./safe-paths.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";
import { embeddingSpaceStamp, isEmbeddingSpaceStale } from "../embedding-space.js";

const INDEX_PATH_REL = ".plur1bus/link-index.json";

export function computeContentHash(record) {
  const raw = (record.text || "") + "\x00" + (record.summary || "");
  return "sha256:" + createHash("sha256").update(raw, "utf8").digest("hex");
}

const emptyIndex = () => ({ version: "1", entries: Object.create(null) });

function parseIndex(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed.entries && typeof parsed.entries === "object" ? staleAware(parsed) : emptyIndex();
  } catch {
    return emptyIndex();
  }
}

export function loadLinkIndex(vaultPath) {
  const indexPath = canonicalVaultTarget(vaultPath, join(vaultPath, INDEX_PATH_REL));
  if (!indexPath || !existsSync(indexPath)) return emptyIndex();
  try {
    return parseIndex(readFileSync(indexPath, "utf8"));
  } catch {
    return emptyIndex();
  }
}

/**
 * 7.27.0: an index built in another embedding space is not reused (its neighbour lists describe the old
 * space and unchanged-hash entries would be skipped): the caller starts from empty entries and rebuilds.
 */
function staleAware(parsed) {
  return isEmbeddingSpaceStale(parsed.embeddingSpace) ? { version: "1", entries: Object.create(null), staleEmbeddingSpace: true }
    // IDs are arbitrary text: "constructor" must not find an inherited property.
    : { ...parsed, entries: Object.assign(Object.create(null), parsed.entries) };
}

/**
 * Asynchronous `loadLinkIndex`: the file read does not block the main thread
 * (the JSON parse itself still runs in one piece). Same fallbacks.
 *
 * @param {string} vaultPath
 * @returns {Promise<{version: string, entries: object}>}
 */
export async function loadLinkIndexAsync(vaultPath) {
  const indexPath = canonicalVaultTarget(vaultPath, join(vaultPath, INDEX_PATH_REL));
  if (!indexPath) return emptyIndex();
  try {
    return parseIndex(await readFileAsync(indexPath, "utf8"));
  } catch {
    return emptyIndex();
  }
}

function stamped(index) {
  const { staleEmbeddingSpace: _stale, ...rest } = index;
  const stamp = embeddingSpaceStamp();
  return { ...rest, ...(stamp ? { embeddingSpace: stamp } : {}), generatedAt: new Date().toISOString() };
}

async function lockIndex(indexPath) {
  await mkdirAsync(dirname(indexPath), { recursive: true });
  // Asynchronous waiting: the holder can be another run in this process.
  for (let attempt = 0; attempt < 600; attempt++) {
    const lock = tryAcquireOwnedLock(`${indexPath}.lock`);
    if (lock) return lock;
    await sleep(50);
  }
  return null;
}

/**
 * Change the entries of the link index. Agents can share a vault, and with it
 * this file: the current entries are read and written under one lock, so that
 * no run puts its older copy over what another one stored.
 *
 * @param {string} vaultPath
 * @param {(entries: Record<string, object>) => Record<string, object>|Promise<Record<string, object>>} change
 *   Gets the current entries and returns the new ones
 * @param {{mutationPolicy?: object}} [options]
 * @returns {Promise<{written: boolean, reason?: string, path?: string}>}
 */
export async function updateLinkIndex(vaultPath, change, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "semantic_index_write")
    || !mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { written: false, reason: "mutation_policy_denied" };
  }
  const indexPath = canonicalVaultTarget(vaultPath, join(vaultPath, INDEX_PATH_REL));
  if (!indexPath) return { written: false, reason: "symlink_blocked" };
  const lock = await lockIndex(indexPath);
  if (!lock) return { written: false, reason: "index_busy" };
  try {
    let index = emptyIndex();
    try {
      index = parseIndex(await readFileAsync(indexPath, "utf8"));
    } catch (error) {
      // Unread entries of others must not be replaced by nothing.
      if (error?.code !== "ENOENT") return { written: false, reason: "index_unreadable" };
    }
    const entries = await change(index.entries);
    await atomicWriteTextAsync(indexPath, JSON.stringify(stamped({ ...index, entries }), null, 2));
    return { written: true, path: indexPath };
  } finally {
    lock.release();
  }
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
