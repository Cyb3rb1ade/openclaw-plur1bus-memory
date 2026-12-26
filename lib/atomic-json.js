/**
 * lib/atomic-json.js — Atomic read-modify-write for JSON files with
 * per-file Promise-Queue (mutex).
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { tryAcquireOwnedLock } from "./registry-lock.js";
import { writeFileAtomic } from "./atomic-file.js";

const fileQueues = new Map();

const invalidState = () => Object.assign(new Error("Invalid JSON state"), { code: "invalid_json_state" });

function parseObject(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { throw invalidState(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidState();
  return value;
}

/** Synchronous writers run immediately on an idle file or join its existing queue. */
export function serializeJsonWrite(path, write) {
  if (!fileQueues.has(path)) return write();
  return enqueue(path, write);
}

function enqueue(filePath, work) {
  const prev = fileQueues.get(filePath) || Promise.resolve();
  const next = prev.then(work, work);
  fileQueues.set(filePath, next);
  const release = () => { if (fileQueues.get(filePath) === next) fileQueues.delete(filePath); };
  next.then(release, release);
  return next;
}

/**
 * Apply an atomic JSON read-modify-write behind a per-file async queue.
 * @param {string} filePath JSON file path to update.
 * @param {(data: object) => object|Promise<object>} updater Function that returns the updated JSON value.
 * @param {{mode?: number, replaceInvalid?: boolean}} [options] Mode of the replacement file. `replaceInvalid`: start from `{}` when the
 *   file holds no JSON object; only for a state that can be derived again.
 * @returns {Promise<object>} The updated JSON value.
 */
export async function atomicJsonUpdate(filePath, updater, { mode, replaceInvalid = false } = {}) {
  return enqueue(filePath, async () => {
    const shared = basename(filePath) === "run-state.json";
    const lock = shared && tryAcquireOwnedLock(filePath + ".lock");
    if (shared && !lock) throw new Error("Run state busy");
    try {
      let data;
      try { data = parseObject(await readFile(filePath, "utf8")); }
      catch (error) {
        if (error.code !== "ENOENT" && !(replaceInvalid && error.code === "invalid_json_state")) throw error;
        data = {};
      }
      const updated = await updater(data);
      await writeFileAtomic(filePath, JSON.stringify(updated), { mode, fsync: shared });
      return updated;
    } finally {
      if (lock) lock.release();
    }
  });
}
