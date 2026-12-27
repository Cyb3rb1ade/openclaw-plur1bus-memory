import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { withLineFeeds } from "./memory-merge-safety.js";
import { withMirrorRemoval } from "./obsidian/removed-mirrors.js";

const held = new AsyncLocalStorage();
const tails = new Map();

/**
 * Serialize mutations of the same memory across engine and command handles.
 * Reserve all keys together, retaining them through late native completion.
 * @param {string[]} keys Registry root and card ID per key
 * @param {Function} run protected operation
 * @returns {Promise<unknown>}
 */
export async function withMemoryWriteLock(keys, run) {
  const parent = held.getStore();
  const ids = [...new Set(keys)].filter(id => !parent?.has(id));
  if (!ids.length) return run();
  const previous = ids.map(id => tails.get(id)).filter(Boolean);
  const { promise, resolve } = Promise.withResolvers();
  for (const id of ids) tails.set(id, promise);
  const owned = new Set([...(parent || []), ...ids]);
  function release() {
    owned.clear();
    for (const id of ids) if (tails.get(id) === promise) tails.delete(id);
    resolve();
  }
  if (previous.length) await Promise.all(previous);
  try {
    const value = await held.run(owned, run);
    release();
    return value;
  } catch (error) {
    // The caller still receives the timeout immediately.
    const seen = new Set();
    function settle(err) {
      if (!err?.settlement?.then || seen.has(err.settlement)) return release();
      seen.add(err.settlement);
      err.settlement.then(release, settle);
    }
    settle(error);
    throw error;
  }
}

// Acquire last, after all card locks and lookups. Keep the final GC
// revision check and mutation ordered against concurrent reductions.
// `removedIds` names the memories the mutation ends (or reads them), so that
// their mirror notes leave the vault too.
export function withInventoryWrite(root, agentId, run, removedIds) {
  return withMemoryWriteLock([`${root}:inventory:${agentId}`],
    removedIds ? () => withMirrorRemoval(root, agentId, removedIds, run) : run);
}

const inserts = new Map();
const preparing = new Map();

/** Retain a completed insert while another caller may still be using an older search snapshot. */
export async function withStorePreparation(key, work) {
  if (!key) return work();
  preparing.set(key, (preparing.get(key) || 0) + 1);
  try {
    return await work();
  } finally {
    const count = preparing.get(key) - 1;
    if (count) preparing.set(key, count);
    else {
      preparing.delete(key);
      const pending = inserts.get(key);
      if (pending) {
        const release = () => {
          if (!preparing.has(key) && inserts.get(key) === pending) inserts.delete(key);
        };
        const clearRejected = () => {
          if (inserts.get(key) === pending) inserts.delete(key);
        };
        pending.then(release, clearRejected);
      }
    }
  }
}

/** Scope concurrent ordinary inserts to the same writer, principal and requested content. */
export function storeRequestKey(root, route, ctx, ownership, params) {
  return createHash("sha256").update(JSON.stringify([root, route, ctx.agentId, ctx.userPrincipal, ctx.conversationPrincipal,
    ctx.sessionKey, ownership, params.scope, withLineFeeds(params.text), params.ttl, params.category, params.importance, params.origin,
    params.sourceUrl, params.evidenceQuote, params.validFrom, params.validUntil])).digest("hex");
}

/** Return a concurrent insert, including a late native commit, until its finalizer finishes. */
export function pendingInsert(key) {
  return inserts.get(key);
}

/** Run post-commit work exactly once even if the initiating caller already timed out. */
export async function insertMemoryOnce(key, db, entry, finish) {
  if (key && inserts.has(key)) return inserts.get(key);
  const pending = Promise.withResolvers();
  if (key) inserts.set(key, pending.promise);
  const release = () => { if (key && !preparing.has(key) && inserts.get(key) === pending.promise) inserts.delete(key); };
  const clearRejected = () => { if (key && inserts.get(key) === pending.promise) inserts.delete(key); };
  pending.promise.then(release, clearRejected);
  function complete() {
    finish();
    return entry.id;
  }
  try {
    await db.store(entry);
    pending.resolve(complete());
    return entry.id;
  } catch (error) {
    if (error?.settlement && error.label === "MemoryDB.store") {
      error.settlement = error.settlement.then(complete);
      pending.resolve(error.settlement);
    } else {
      if (key && inserts.get(key) === pending.promise) inserts.delete(key);
      pending.reject(error);
    }
    throw error;
  }
}
