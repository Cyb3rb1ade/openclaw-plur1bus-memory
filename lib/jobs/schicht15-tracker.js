/**
 * lib/jobs/schicht15-tracker.js — Schicht 1.5 KNOWLEDGE.md Promotion Tracking.
 *
 * Verhindert Doppel-Promotion derselben Memory in KNOWLEDGE.md.
 * Tracks promotedKnowledgeIds pro workspace+agent in run-state.json.
 */

import { readFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { describeErrorForLog } from "../safe-logging.js";
import { writeFileAtomicSync } from "../atomic-file.js";
import { withRegistryLock } from "../registry-lock.js";
import { serializeJsonWrite } from "../atomic-json.js";

function isMap(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validPromotion(entry) {
  return isMap(entry) && Array.isArray(entry.ids) && Array.isArray(entry.hashes)
    && (entry.promotedAt === undefined || isMap(entry.promotedAt));
}

function readState(path, key) {
  try {
    const state = JSON.parse(readFileSync(path, "utf8"));
    const promoted = state?.promotedKnowledge;
    const entry = promoted?.[key];
    if (!isMap(state) || (promoted !== undefined && !isMap(promoted))
        || (entry !== undefined && !validPromotion(entry))) {
      throw new Error("invalid promotion state");
    }
    return state;
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    console.warn(`[schicht15-tracker] readJson failed: ${describeErrorForLog(err)}`);
    throw new Error("promotion state unavailable");
  }
}

function changeState(dir, key, update) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "run-state.json");
  return serializeJsonWrite(path, () => withRegistryLock(path + ".lock", () => {
    const state = readState(path, key);
    update(state);
    writeFileAtomicSync(path, JSON.stringify(state));
  }));
}

function getPromotedKey(workspaceKey, agentId) {
  return `schicht15:${workspaceKey || "default"}:${agentId || "all"}`;
}

/** Read deduplication data, refusing unreadable or corrupt state. */
export function readPromotedKnowledgeIds(workspaceDir, workspaceKey, agentId) {
  const statePath = join(workspaceDir, "run-state.json");
  const key = getPromotedKey(workspaceKey, agentId);
  const state = readState(statePath, key);
  const current = state.promotedKnowledge?.[key] || { ids: [], hashes: [], count: 0, lastRunAt: 0 };
  // The directory owns one KNOWLEDGE.md and run-state.json. As in
  // knowledge-align, include historical host keys for this agent only.
  // Explicit key-only reads still address exactly one namespace.
  if (workspaceKey !== workspaceDir || !agentId) return current;
  const aliases = Object.entries(state.promotedKnowledge || {}).filter(([name]) =>
    name !== key && name.startsWith("schicht15:") && name.endsWith(":" + agentId));
  if (!aliases.length) return current;
  const ids = new Set(current.ids), hashes = new Set(current.hashes);
  const promotedAt = new Map(Object.entries(current.promotedAt || {}));
  let lastRunAt = current.lastRunAt || 0;
  for (const [, entry] of aliases) {
    if (!validPromotion(entry)) throw new Error("promotion state unavailable");
    for (const id of entry.ids) ids.add(id);
    for (const hash of entry.hashes) hashes.add(hash);
    for (const [id, at] of Object.entries(entry.promotedAt || {})) {
      if (Number.isFinite(at) && at > (promotedAt.get(id) || 0)) promotedAt.set(id, at);
    }
    lastRunAt = Math.max(lastRunAt, entry.lastRunAt || 0);
  }
  return { ids: [...ids], hashes: [...hashes], count: ids.size, promotedAt: Object.fromEntries(promotedAt), lastRunAt };
}

/** Append a promotion only to a valid or missing state file. */
export function recordKnowledgePromotion(workspaceDir, workspaceKey, agentId, memoryId, contentHash, opts = {}) {
  // `at`: stamp for the whole run (its start), not the moment after the LLM call.
  const stamp = Number.isFinite(opts?.at) && opts.at > 0 ? opts.at : Date.now();
  const key = getPromotedKey(workspaceKey, agentId);
  return changeState(workspaceDir, key, state => stampPromotion(state, key, memoryId, contentHash, stamp));
}

function stampPromotion(state, key, memoryId, contentHash, stamp) {
  state.promotedKnowledge ??= {};
  const existing = state.promotedKnowledge[key] || { ids: [], hashes: [], count: 0, lastRunAt: 0 };
  if (!existing.ids.includes(memoryId)) {
    existing.ids.push(memoryId);
  }
  if (contentHash && !existing.hashes.includes(contentHash)) {
    existing.hashes.push(contentHash);
  }
  // Timestamp per promotion: the rate limit below counts a time window, the
  // id/hash lists above stay lifetime dedup.
  existing.promotedAt = existing.promotedAt && typeof existing.promotedAt === "object" ? existing.promotedAt : {};
  existing.promotedAt[memoryId] = stamp;
  existing.count = existing.ids.length;
  existing.lastRunAt = stamp;
  state.promotedKnowledge[key] = existing;
}

/** Write a content-free intent before publishing KNOWLEDGE.md under its lock. */
export function prepareKnowledgeCommit(dir, workspace, agent, verified, at, before, after) {
  const key = getPromotedKey(workspace, agent);
  return changeState(dir, key, state => {
    if (state.knowledgeCommit) throw new Error("Knowledge commit outstanding");
    state.knowledgeCommit = { key, at, before, after, entries: verified.map(row => [row.id, computeContentHash(row)]) };
  });
}

/** Resume an interrupted publication only against its exact file fingerprint. */
export function finishKnowledgeCommit(dir, workspace, agent, digest, cancel = null) {
  const key = getPromotedKey(workspace, agent);
  const workspacePrefix = `schicht15:${workspace || "default"}:`;
  const pending = readState(join(dir, "run-state.json"), key).knowledgeCommit;
  if (!pending) return;
  const targetKey = typeof pending.key === "string" && pending.key.startsWith(workspacePrefix) ? pending.key : key;
  return changeState(dir, targetKey, state => {
    const intent = state.knowledgeCommit;
    if (!intent) return;
    if (typeof intent.key !== "string" || !intent.key.startsWith(workspacePrefix)
        || ![intent.before, intent.after].includes(digest)) {
      throw new Error("Knowledge commit conflict");
    }
    if (cancel) {
      if (intent.key !== key || intent.at !== cancel.at || intent.before !== cancel.before || intent.after !== cancel.after) {
        throw new Error("Knowledge commit conflict");
      }
      delete state.knowledgeCommit;
      return;
    }
    const existing = state.promotedKnowledge?.[intent.key];
    if (existing !== undefined && !validPromotion(existing)) {
      throw new Error("invalid promotion state");
    }
    if (digest === intent.after) {
      for (const [id, hash] of intent.entries) stampPromotion(state, intent.key, id, hash, intent.at);
    }
    delete state.knowledgeCommit;
  });
}

export function isKnowledgePromoted(workspaceDir, workspaceKey, agentId, memoryId, contentHash) {
  const promoted = readPromotedKnowledgeIds(workspaceDir, workspaceKey, agentId);
  if (memoryId && promoted.ids.includes(memoryId)) return true;
  if (contentHash && promoted.hashes.includes(contentHash)) return true;
  return false;
}

/** Window the promotion rate limit counts over (24 h). */
export const PROMOTION_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Tolerance for the default window (90 min). A daily cron starts a few
 * milliseconds earlier or later each night, a delayed run (restart) or a spring
 * DST change makes two local-time runs 23 h apart, and older stamps were written after the LLM call
 * (tens of seconds after the start), so "yesterday's run" fell inside "today's
 * 24 h" and the limit effectively applied per 48 h. A run a day later is free;
 * a second run within the same day still sees the first one.
 */
export const PROMOTION_WINDOW_GRACE_MS = 90 * 60 * 1000;

/**
 * Rate limit for KNOWLEDGE.md promotions. Until 7.12.2 this compared the
 * lifetime number of promoted ids against `maxPromotionsPerRun`, so a
 * workspace that had ever promoted `max` cards was blocked forever (live:
 * "7/3" since 2026-06-27). Now only promotions inside the window count;
 * entries recorded before timestamps existed do not count at all.
 *
 * @param {string} workspaceDir
 * @param {string} workspaceKey
 * @param {string} agentId
 * @param {number} maxPromotionsPerRun
 * @param {{windowMs?: number, now?: number}} [opts]
 * @returns {{allowed: boolean, current: number, max?: number, windowMs?: number}}
 */
export function checkMaxPromotions(workspaceDir, workspaceKey, agentId, maxPromotionsPerRun, opts = {}) {
  if (!maxPromotionsPerRun || maxPromotionsPerRun <= 0) return { allowed: true, current: 0 };
  const explicitWindow = Number.isFinite(opts.windowMs) && opts.windowMs > 0;
  const windowMs = explicitWindow ? opts.windowMs : PROMOTION_WINDOW_MS;
  const effectiveWindowMs = explicitWindow ? windowMs : windowMs - PROMOTION_WINDOW_GRACE_MS;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const promoted = readPromotedKnowledgeIds(workspaceDir, workspaceKey, agentId);
  const stamps = promoted.promotedAt && typeof promoted.promotedAt === "object" ? Object.values(promoted.promotedAt) : [];
  const current = stamps.filter((at) => Number.isFinite(at) && at > now - effectiveWindowMs && at <= now).length;
  return { allowed: current < maxPromotionsPerRun, current, max: maxPromotionsPerRun, windowMs };
}

function normalizeHashText(text) {
  if (!text || typeof text !== "string") return null;
  const normalized = text.replace(/\r\n/g, "\n").replace(/\s+$/gm, "").trim();
  if (normalized.length === 0) return null;
  return normalized;
}

/**
 * Compute a stable SHA-256 hash from memory content and promotion metadata.
 *
 * @param {string|object} input - Memory text or memory-like object
 * @returns {string|null} Hex digest, or null for empty/invalid text
 */
export function computeContentHash(input) {
  const normalized = normalizeHashText(typeof input === "string" ? input : input?.text);
  if (!normalized) return null;
  if (typeof input === "string") {
    return createHash("sha256").update(normalized, "utf8").digest("hex");
  }
  const payload = {
    text: normalized,
    category: String(input.category || ""),
    scope: String(input.scope || ""),
    importance: Number.isFinite(Number(input.importance)) ? Number(input.importance) : null,
  };
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}
