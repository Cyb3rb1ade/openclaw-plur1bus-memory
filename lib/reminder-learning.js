import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicJsonUpdate } from "./atomic-json.js";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./private-fs.js";
import { resolveInside, safeAgentId } from "./sql-safety.js";

const MAX_ENTRIES = 200;
const RETENTION_MS = 180 * 86_400_000;

function answerFile(baseDbPath, agentId) {
  return resolveInside(baseDbPath, "_reminder-decisions", `${encodeURIComponent(safeAgentId(agentId))}.answers.json`);
}

function retainedEntries(data, now) {
  if (!Array.isArray(data?.entries)) return [];
  return data.entries.filter(entry => /^[a-f0-9]{64}$/.test(entry?.key ?? "")
    && typeof entry.ownerUserId === "string" && typeof entry.text === "string"
    && (entry.kind === "plan" || entry.kind === "request") && (entry.answer === "yes" || entry.answer === "no")
    && Number.isFinite(entry.at) && entry.at > now - RETENTION_MS)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_ENTRIES);
}

async function readAnswerBook(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Read the retained responses for one proved owner in newest-first order.
 * @returns {Promise<object[]>}
 */
export async function readReminderAnswers(baseDbPath, agentId, ownerUserId, now = Date.now()) {
  if (!ownerUserId) return [];
  const data = await readAnswerBook(answerFile(baseDbPath, agentId));
  return retainedEntries(data, now).filter(entry => entry.ownerUserId === ownerUserId);
}

/**
 * Remove expired entries from an existing book even when the owner sends no new messages.
 * @returns {Promise<void>}
 */
export async function pruneReminderAnswers(baseDbPath, agentId, now = Date.now()) {
  const path = answerFile(baseDbPath, agentId);
  const data = await readAnswerBook(path);
  if (!data || retainedEntries(data, now).length === data.entries?.length) return;
  await atomicJsonUpdate(path, current => ({ entries: retainedEntries(current, now) }), { mode: PRIVATE_FILE_MODE });
}

/**
 * Append one button answer atomically, retaining up to 200 answers from the last 180 days.
 * @returns {Promise<void>}
 */
export async function recordReminderAnswer(baseDbPath, agentId, { key, ownerUserId, kind, answer, at, text }, now = Date.now()) {
  const path = answerFile(baseDbPath, agentId);
  await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
  await atomicJsonUpdate(path, data => {
    const entries = retainedEntries(data, now).filter(entry => entry.key !== key);
    entries.unshift({ key, ownerUserId, kind, answer, at, text: text.slice(0, 300) });
    return { entries: retainedEntries({ entries }, now) };
  }, { mode: PRIVATE_FILE_MODE });
}

function words(text) {
  return new Set(text.toLowerCase().normalize("NFC").match(/[\p{L}\p{N}]+/gu) ?? []);
}

/**
 * Rank examples by distinct shared words, breaking ties by the response time.
 * @returns {{text: string, decision: string}[]}
 */
export function selectReminderExamples(entries, text, count = 6) {
  const current = words(text);
  return entries.map(entry => ({
    entry,
    overlap: [...words(entry.text)].filter(word => current.has(word)).length,
  })).sort((a, b) => b.overlap - a.overlap || b.entry.at - a.entry.at)
    .slice(0, Math.min(6, count))
    .map(({ entry }) => ({ text: entry.text, decision: entry.answer === "yes" ? "reminder set" : "no reminder" }));
}

/**
 * Determine whether the newest plan responses meet the owner's mute threshold.
 * @returns {boolean}
 */
export function suppressReminderPlans(entries, count = 3) {
  if (count === 0) return false;
  const plans = entries.filter(entry => entry.kind === "plan").slice(0, count);
  return plans.length === count && plans.every(entry => entry.answer === "no");
}
