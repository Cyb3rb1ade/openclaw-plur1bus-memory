/**
 * lib/jobs/schicht15-tracker.js — Schicht 1.5 KNOWLEDGE.md Promotion Tracking.
 *
 * Verhindert Doppel-Promotion derselben Memory in KNOWLEDGE.md.
 * Tracks promotedKnowledgeIds pro workspace+agent in run-state.json.
 */

import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { describeErrorForLog } from "../safe-logging.js";
import { writeFileAtomicSync } from "../atomic-file.js";

function readJson(path, fallback = {}) {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) { console.warn(`[schicht15-tracker] readJson failed: ${describeErrorForLog(err)}`); }
  return fallback;
}

function writeJsonAtomic(path, value) {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileAtomicSync(path, JSON.stringify(value, null, 2) + "\n");
}

function getPromotedKey(workspaceKey, agentId) {
  return `schicht15:${workspaceKey || "default"}:${agentId || "all"}`;
}

export function readPromotedKnowledgeIds(workspaceDir, workspaceKey, agentId) {
  const statePath = join(workspaceDir, "run-state.json");
  const state = readJson(statePath, {});
  const key = getPromotedKey(workspaceKey, agentId);
  return state.promotedKnowledge?.[key] || { ids: [], hashes: [], count: 0, lastRunAt: 0 };
}

export function recordKnowledgePromotion(workspaceDir, workspaceKey, agentId, memoryId, contentHash, opts = {}) {
  // `at`: stamp for the whole run (its start), not the moment after the LLM call.
  const stamp = Number.isFinite(opts?.at) && opts.at > 0 ? opts.at : Date.now();
  const statePath = join(workspaceDir, "run-state.json");
  const state = readJson(statePath, {});
  state.promotedKnowledge = state.promotedKnowledge || {};
  const key = getPromotedKey(workspaceKey, agentId);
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
  writeJsonAtomic(statePath, state);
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
