/**
 * lib/jobs/proactive-check.js — Hintergrund-Job für proaktive Nudges.
 *
 * Läuft täglich, liest Turn-Journal, erkennt Patterns und speichert Nudges.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomicSync } from "../atomic-file.js";
import { describeError } from "../log-redact.js";
import { detectPatterns } from "../pattern-detector.js";
import { readAgentTurns } from "../meta-cognition.js";
import { generateProactiveNudge, shouldShowNudge } from "../proactive-nudge.js";

const NUDGE_FILE = "proactive-nudges.json";
const COOLDOWN_FILE = "proactive-nudge-cooldowns.json";
const PATTERNS_FILE = "patterns.jsonl";
const MAX_NUDGE_TURN_IDS = 20;
const DEFAULT_MAX_PATTERN_LOG_ENTRIES = 5000;
const DEFAULT_MAX_COOLDOWN_ENTRIES = 5000;

function normalizeMaxEntries(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.floor(parsed));
}

function readJsonStrict(path, fallback, label, logger) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, value: fallback };
    logger?.warn?.(`proactive-check: failed to read ${label} (${describeError(error)})`);
    return { ok: false, error };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected JSON object");
    }
    return { ok: true, value: parsed };
  } catch (error) {
    logger?.warn?.(`proactive-check: corrupt ${label} (${describeError(error)})`);
    return { ok: false, error };
  }
}

function writeJsonAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomicSync(path, JSON.stringify(data, null, 2));
}

function writeTextAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomicSync(path, data);
}

function appendJsonl(path, lines, options = {}) {
  if (!Array.isArray(lines) || lines.length === 0) return;
  const maxEntries = normalizeMaxEntries(options.maxEntries, DEFAULT_MAX_PATTERN_LOG_ENTRIES);
  const serialized = lines.map((l) => JSON.stringify(l));
  const existing = existsSync(path)
    ? readFileSync(path, "utf8").split("\n").filter(Boolean)
    : [];
  const bounded = existing.concat(serialized).slice(-maxEntries);
  writeTextAtomic(path, `${bounded.join("\n")}\n`);
}

function cooldownTime(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pruneCooldowns(cooldowns, maxEntries) {
  const limit = normalizeMaxEntries(maxEntries, DEFAULT_MAX_COOLDOWN_ENTRIES);
  return Object.fromEntries(
    Object.entries(cooldowns || {})
      .sort(([, left], [, right]) => cooldownTime(right) - cooldownTime(left))
      .slice(0, limit),
  );
}

function utcDateString(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function countSameUtcDayNudges(entries, now) {
  const targetDay = utcDateString(now);
  if (!targetDay || !Array.isArray(entries)) return 0;
  let count = 0;
  for (const entry of entries) {
    if (utcDateString(entry?.generatedAt) === targetDay) {
      count++;
    }
  }
  return count;
}

/**
 * When a topic was last shown. A cluster is named after its most central message, which changes with a single new one, so the topic
 * is also known by the messages it shares with a nudge: at least half of the smaller side, since a stray message may join any cluster.
 * @returns {number|null}
 */
function lastShownAt(pattern, cooldown, nudges) {
  const turnIds = new Set(pattern.turnIds);
  const shown = nudges.filter(({ turnIds: known }) => Array.isArray(known) && known.length > 0 && turnIds.size > 0
    && 2 * known.filter(id => turnIds.has(id)).length >= Math.min(known.length, turnIds.size)).map(({ generatedAt }) => Date.parse(generatedAt));
  return [cooldown, ...shown].filter(Boolean).reduce((latest, at) => Math.max(latest, at), 0) || null;
}

/**
 * Führt den täglichen proaktiven Check aus.
 *
 * @param {Object} store — Neo-Arch Store mit readTurns()
 * @param {string} agentId
 * @param {Object} opts
 * @param {string} opts.workspaceDir
 * @param {string} opts.workspaceKey
 * @param {number} [opts.now=Date.now()]
 * @param {Object} [opts.logger]
 * @param {(text:string) => Promise<number[]>|number[]} [opts.embedFn] — Text → Embedding
 * @param {string|null} [opts.timeZone] — IANA-Zone der Ruhezeiten, ohne Angabe die Systemzeit
 * @param {number} [opts.threshold=0.6] — Nudge-Score-Threshold
 * @param {number} [opts.maxPatternLogEntries=5000] — Max retained pattern JSONL rows
 * @param {number} [opts.maxCooldownEntries=5000] — Max retained cooldown keys
 * @returns {Promise<{ok:boolean, nudgesGenerated:number, patternsFound:number}>}
 */
export async function runProactiveCheck(store, agentId, opts = {}) {
  const {
    workspaceDir,
    workspaceKey,
    now = Date.now(),
    logger = { info: () => {}, warn: () => {} },
    embedFn = null,
    timeZone = null,
    threshold = 0.6,
    maxPatternLogEntries = DEFAULT_MAX_PATTERN_LOG_ENTRIES,
    maxCooldownEntries = DEFAULT_MAX_COOLDOWN_ENTRIES,
  } = opts;

  if (!agentId) return { ok: false, nudgesGenerated: 0, patternsFound: 0, reason: "missing_agent" };
  if (!workspaceDir) {
    return { ok: false, nudgesGenerated: 0, patternsFound: 0, reason: "missing_workspace" };
  }

  const adaptiveDir = join(workspaceDir, ".adaptive-learning");
  mkdirSync(adaptiveDir, { recursive: true });

  const turns = readAgentTurns(store, agentId, workspaceKey, 500);
  if (!Array.isArray(turns) || turns.length === 0) {
    return { ok: true, nudgesGenerated: 0, patternsFound: 0, reason: "no_turns" };
  }

  const detectOpts = { now };
  if (embedFn) {
    detectOpts.embedFn = embedFn;
    detectOpts.embeddingThreshold = 0.82;
  }
  const patterns = await detectPatterns(turns, detectOpts);
  if (patterns.length === 0) {
    return { ok: true, nudgesGenerated: 0, patternsFound: 0, reason: "no_patterns" };
  }

  const cooldownPath = join(adaptiveDir, COOLDOWN_FILE);
  const cooldownRead = readJsonStrict(cooldownPath, {}, "cooldown state", logger);
  if (!cooldownRead.ok) {
    return { ok: false, nudgesGenerated: 0, patternsFound: patterns.length, reason: "corrupt_state" };
  }
  const cooldowns = cooldownRead.value;
  const nudgePath = join(adaptiveDir, NUDGE_FILE);
  const nudgeRead = readJsonStrict(nudgePath, { nudges: [] }, "nudge state", logger);
  if (!nudgeRead.ok || (nudgeRead.value.nudges !== undefined && !Array.isArray(nudgeRead.value.nudges))) {
    if (nudgeRead.ok) {
      logger?.warn?.("proactive-check: corrupt nudge state (nudges is not an array)");
    }
    return { ok: false, nudgesGenerated: 0, patternsFound: patterns.length, reason: "corrupt_state" };
  }
  const existing = nudgeRead.value;

  // Persistiere Cluster als JSONL
  const patternsPath = join(adaptiveDir, PATTERNS_FILE);
  appendJsonl(
    patternsPath,
    patterns.map((p) => ({
      agentId,
      workspaceKey,
      clusterId: p.clusterId || `pattern-${p.keyword?.slice(0, 20).replace(/\s+/g, "-")}-${now}`,
      turnIds: p.turnIds || [],
      representative: p.keyword,
      score: p.score,
      occurrences: p.occurrences,
      createdAt: new Date(now).toISOString(),
    })),
    { maxEntries: maxPatternLogEntries },
  );

  const nudges = [];
  let generated = 0;
  const ownNudges = (existing.nudges || []).filter(entry => entry?.agentId === agentId && entry.workspaceKey === workspaceKey);
  let shownToday = countSameUtcDayNudges(ownNudges, now);

  for (const pattern of patterns) {
    // The cluster id carries the time of the run, so a key from it never matched again: no cooldown and no quiet hours.
    const cooldownKey = JSON.stringify([agentId, workspaceKey, pattern.keyword || pattern.clusterId]);
    const lastShown = lastShownAt(pattern, cooldowns[cooldownKey], ownNudges);
    if (!shouldShowNudge(pattern, lastShown, now, { shownToday, timeZone })) continue;

    const nudge = generateProactiveNudge({ now }, [pattern], { threshold });
    if (!nudge) continue;

    nudges.push({
      id: `nudge-${agentId}-${pattern.clusterId || pattern.keyword}-${now}`,
      agentId,
      workspaceKey,
      keyword: pattern.keyword,
      ...(pattern.turnIds && { turnIds: pattern.turnIds.filter(id => id !== "unknown").slice(-MAX_NUDGE_TURN_IDS) }),
      text: nudge.text,
      score: nudge.score,
      generatedAt: new Date(now).toISOString(),
    });

    cooldowns[cooldownKey] = now;
    generated++;
    shownToday++;
  }

  if (generated > 0 || Object.keys(cooldowns).length > 0) {
    existing.nudges = (existing.nudges || []).concat(nudges).slice(-100); // bounded
    const boundedCooldowns = pruneCooldowns(cooldowns, maxCooldownEntries);
    writeJsonAtomic(nudgePath, existing);
    writeJsonAtomic(cooldownPath, boundedCooldowns);
  }

  logger.info?.(`proactive-check[${agentId}]: ${generated} nudge(s) generated from ${patterns.length} pattern(s)`);

  return {
    ok: true,
    nudgesGenerated: generated,
    patternsFound: patterns.length,
  };
}
