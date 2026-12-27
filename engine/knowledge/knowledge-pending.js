/**
 * engine/knowledge/knowledge-pending.js — the KNOWLEDGE.md pending-queue, lock and update helpers, and the curation log they append to.
 *
 * Moved verbatim from index.js (engine extraction, step 9 part 1); index.js
 * imports what the host registration still uses and re-exports the public names.
 */

import { computeContentHash, isKnowledgePromoted } from "../../lib/jobs/schicht15-tracker.js";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, unlinkSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readSourceMemoryIds, stripFrontmatter, withFrontmatter } from "../../lib/frontmatter.js";
import { LLM_RESULT_CACHE_PURPOSES } from "../../lib/llm-result-cache.js";
import { tryAcquireOwnedLock } from "../../lib/registry-lock.js";
import { dbg } from "../runtime/debug-log.js";
import { callLlm, withDeterministicLlmContext } from "../runtime/llm-calls.js";
import { writeFileAtomicSync } from "../../lib/atomic-file.js";
import { appendJsonlLines, resolveInside } from "../../lib/sql-safety.js";

// ============================================================================
// Curation-Log
// ============================================================================

function appendCurationLog(workspaceDir, agentId, entry) {
  try {
    const dir = join(workspaceDir, ".adaptive-learning");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendJsonlLines(join(dir, "curation-log.jsonl"), [entry]);
  } catch (err) { dbg(err); /* non-blocking */ }
}

// ============================================================================
// Schicht 1.5 — Pending-Tracking & knowledge_update
// ============================================================================

const KNOWLEDGE_PENDING_FILE = "knowledge-pending.json";
const KNOWLEDGE_PENDING_LOCK_FILE = "knowledge-pending.lock";
const KNOWLEDGE_LOCK_FILE    = "knowledge-update.lock";
const KNOWLEDGE_MD_FILE      = "memory/KNOWLEDGE.md";
const KNOWLEDGE_PENDING_CAP  = 200;

function pendingKey(sourceAgent, memoryId) {
  return `${sourceAgent}:${memoryId}`;
}

function normalizeKnowledgePending(raw) {
  const now = new Date().toISOString();
  const pending = [];
  if (Array.isArray(raw?.pending)) {
    for (const item of raw.pending) {
      if (!item?.memoryId || (!item.sourceAgent && item.reason !== "legacy-pending-id")) throw new Error("Invalid pending memory");
      pending.push({
        key: item.key || pendingKey(item.sourceAgent, item.memoryId),
        sourceAgent: item.sourceAgent,
        memoryId: item.memoryId,
        queuedAt: item.queuedAt || raw.lastStoreAt || now,
        reason: item.reason || "schicht15-store-pending",
        category: item.category || "fact",
        importance: Number(item.importance ?? 0.5),
        ...(Number(item.verifyFailures) > 0 ? { verifyFailures: Math.floor(Number(item.verifyFailures)) } : {}),
      });
    }
  }
  if (Array.isArray(raw?.pendingMemoryIds)) {
    for (const id of raw.pendingMemoryIds.filter(Boolean)) {
      pending.push({
        key: id,
        sourceAgent: null,
        memoryId: id,
        queuedAt: raw.lastStoreAt || now,
        reason: "legacy-pending-id",
        category: "fact",
        importance: 0.5,
      });
    }
  }
  const deduped = new Map();
  for (const item of pending) deduped.set(item.key, item);
  const sorted = [...deduped.values()].sort((a, b) => {
    const imp = (b.importance ?? 0) - (a.importance ?? 0);
    if (imp !== 0) return imp;
    return String(b.queuedAt || "").localeCompare(String(a.queuedAt || ""));
  });
  return {
    schema: 2,
    pending: sorted.slice(0, KNOWLEDGE_PENDING_CAP),
    pendingCount: Math.min(sorted.length, KNOWLEDGE_PENDING_CAP),
    pendingOverflowCount: Math.max(0, sorted.length - KNOWLEDGE_PENDING_CAP),
    lastStoreAt: raw?.lastStoreAt || null,
    lastUpdateAt: raw?.lastUpdateAt || null,
  };
}

// Eigentumsprotokoll wie lib/registry-lock.js (N1): Freigabe nur bei eigener
// Nonce, veraltet erst bei age > 60 s UND (Halter tot ODER age > 10 min).
// Früher: Existenz-Check + mtime-Alter + unbedingtes unlink — ein nach 60 s
// gebrochener Lock eines lebenden Halters und die Freigabe eines bereits
// übernommenen Locks löschten jeweils den Lock eines anderen.
const KNOWLEDGE_PENDING_LOCK_STALE_MS = 60 * 1000;

/** @returns {{release: () => void}} Handle; wirft, wenn der Lock belegt ist. */
function acquireKnowledgePendingLock(workspaceDir) {
  const dir = join(workspaceDir, ".adaptive-learning");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const handle = tryAcquireOwnedLock(join(dir, KNOWLEDGE_PENDING_LOCK_FILE), { staleMs: KNOWLEDGE_PENDING_LOCK_STALE_MS });
  if (!handle) throw new Error("knowledge pending lock held");
  return handle;
}

function releaseKnowledgePendingLock(handle) {
  try { handle?.release(); } catch (_e) { dbg(_e); }
}

const retryName = body => "knowledge-retry-" + createHash("sha256").update(body).digest("hex") + ".json";

function deferPending(workspaceDir, memory) {
  const dir = resolveInside(workspaceDir, ".adaptive-learning");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ sourceAgent: memory.sourceAgent, memoryId: memory.memoryId,
    category: memory.category, importance: memory.importance, reason: memory.reason, queuedAt: new Date().toISOString() });
  writeFileAtomicSync(resolveInside(dir, retryName(body)), body);
}

function readKnowledgePendingUnlocked(workspaceDir, { drain = false } = {}) {
  const dir = resolveInside(workspaceDir, ".adaptive-learning");
  let raw;
  try {
    raw = JSON.parse(readFileSync(resolveInside(workspaceDir, ".adaptive-learning", KNOWLEDGE_PENDING_FILE), "utf8"));
    if ((!Array.isArray(raw?.pending) && !Array.isArray(raw?.pendingMemoryIds))
        || (raw.pending != null && !Array.isArray(raw.pending))
        || (raw.pendingMemoryIds != null && !Array.isArray(raw.pendingMemoryIds))) throw new Error("Invalid pending queue");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    raw = {};
  }
  const state = normalizeKnowledgePending(raw);
  if (!existsSync(dir)) return state;
  const consumed = [];
  for (const name of readdirSync(dir).sort()) {
    if (!/^knowledge-retry-[a-f0-9]{64}\.json$/.test(name)) continue;
    const path = join(dir, name);
    if (!lstatSync(path).isFile()) continue;
    const body = readFileSync(path, "utf8");
    if (name !== retryName(body)) throw new Error("Invalid pending retry");
    const entry = JSON.parse(body);
    const key = pendingKey(entry.sourceAgent, entry.memoryId);
    if (!state.pending.some(item => item.key === key)) {
      if (state.pending.length >= KNOWLEDGE_PENDING_CAP) continue;
      state.pending.push({ ...entry, key });
      state.lastStoreAt = entry.queuedAt;
    }
    consumed.push({ path, name });
  }
  if (!consumed.length) return state;
  if (!drain) return normalizeKnowledgePending(state);
  const written = writeKnowledgePendingUnlocked(workspaceDir, state);
  for (const { path, name } of consumed) {
    if (lstatSync(path).isFile() && name === retryName(readFileSync(path, "utf8"))) unlinkSync(path);
  }
  return written;
}

function writeKnowledgePendingUnlocked(workspaceDir, state) {
  const dir = join(workspaceDir, ".adaptive-learning");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const p = join(dir, KNOWLEDGE_PENDING_FILE);
  const normalized = normalizeKnowledgePending(state);
  writeFileAtomicSync(p, JSON.stringify(normalized, null, 2));
  return normalized;
}

function readKnowledgePending(workspaceDir) {
  let pendingLock = null;
  try {
    pendingLock = acquireKnowledgePendingLock(workspaceDir);
    return readKnowledgePendingUnlocked(workspaceDir, { drain: true });
  } catch (error) {
    dbg(error);
    return { ...normalizeKnowledgePending({}), unavailable: true };
  } finally {
    releaseKnowledgePendingLock(pendingLock);
  }
}

/**
 * Read the pending queue. A read-only preflight sees a complete snapshot
 * from the atomic file writer without creating a directory or lock.
 * @param {string} workspaceDir
 * @param {{readOnly?: boolean}} [opts]
 * @returns {object}
 */
function readKnowledgePendingSnapshot(workspaceDir, { readOnly = false } = {}) {
  return readOnly ? readKnowledgePendingUnlocked(workspaceDir) : readKnowledgePending(workspaceDir);
}

/**
 * Check ID and content under the host key and the directory used by scheduled runs.
 * @param {string} workspaceDir
 * @param {string|undefined} workspaceKey
 * @param {string} agentId
 * @param {string} memoryId
 * @param {object} [row]
 * @returns {boolean}
 */
export function alreadyPromoted(workspaceDir, workspaceKey, agentId, memoryId, row) {
  const hash = computeContentHash(row);
  const key = workspaceKey || workspaceDir;
  return isKnowledgePromoted(workspaceDir, key, agentId, memoryId, hash)
    || (key !== workspaceDir && isKnowledgePromoted(workspaceDir, workspaceDir, agentId, memoryId, hash));
}

/** @returns {boolean} True if queued or promoted, false if deferred or time-limited. */
function trackKnowledgePending(workspaceDir, memory, row, workspaceKey = workspaceDir) {
  let pendingLock = null;
  try {
    if (!memory?.sourceAgent || !memory?.memoryId) return;
    if (Number(row?.expiresAt) > 0) return false;
    if (memory.reason !== "knowledge-align" && alreadyPromoted(workspaceDir, workspaceKey,
      memory.sourceAgent, memory.memoryId, row)) return true;
    pendingLock = acquireKnowledgePendingLock(workspaceDir);
    const state = readKnowledgePendingUnlocked(workspaceDir, { drain: true });
    if (state.pending.some(item => item.key === pendingKey(memory.sourceAgent, memory.memoryId))) return true;
    if (state.pending.length >= KNOWLEDGE_PENDING_CAP) {
      deferPending(workspaceDir, memory);
      return false;
    }
    const entry = {
      key: pendingKey(memory.sourceAgent, memory.memoryId),
      sourceAgent: memory.sourceAgent,
      memoryId: memory.memoryId,
      queuedAt: new Date().toISOString(),
      reason: memory.reason || "schicht15-store-pending",
      category: memory.category || "fact",
      importance: Number(memory.importance ?? 0.5),
    };
    state.pending.push(entry);
    state.lastStoreAt = entry.queuedAt;
    writeKnowledgePendingUnlocked(workspaceDir, state);
    return true;
  } catch (error) {
    dbg(error);
    deferPending(workspaceDir, memory);
    return false;
  }
  finally { releaseKnowledgePendingLock(pendingLock); }
}

function removeKnowledgePending(workspaceDir, removeKeys, removeLegacyIds = []) {
  let pendingLock = null;
  try {
    const keys = new Set(removeKeys || []);
    const legacy = new Set(removeLegacyIds || []);
    pendingLock = acquireKnowledgePendingLock(workspaceDir);
    const state = readKnowledgePendingUnlocked(workspaceDir, { drain: true });
    state.pending = state.pending.filter(item => !keys.has(item.key) && !(item.sourceAgent === null && legacy.has(item.memoryId)));
    state.lastUpdateAt = new Date().toISOString();
    writeKnowledgePendingUnlocked(workspaceDir, state);
  } catch (_e) { dbg(_e); }
  finally { releaseKnowledgePendingLock(pendingLock); }
}

/**
 * Count a miss for queue entries whose memory the updated body did not show.
 * Entries reaching `maxFailures` leave the queue (not promoted).
 *
 * @param {string} workspaceDir
 * @param {string[]} keys Pending keys that were not found in the body.
 * @param {number} [maxFailures]
 * @returns {{dropped: string[]}}
 */
function markKnowledgePendingVerifyFailures(workspaceDir, keys, maxFailures = 3) {
  const dropped = [];
  let pendingLock = null;
  try {
    const wanted = new Set(keys || []);
    if (wanted.size === 0) return { dropped };
    pendingLock = acquireKnowledgePendingLock(workspaceDir);
    const state = readKnowledgePendingUnlocked(workspaceDir, { drain: true });
    const kept = [];
    for (const item of state.pending) {
      if (!wanted.has(item.key)) { kept.push(item); continue; }
      const failures = (item.verifyFailures || 0) + 1;
      if (failures >= maxFailures) { dropped.push(item.key); continue; }
      kept.push({ ...item, verifyFailures: failures });
    }
    state.pending = kept;
    state.lastUpdateAt = new Date().toISOString();
    writeKnowledgePendingUnlocked(workspaceDir, state);
  } catch (_e) { dbg(_e); }
  finally { releaseKnowledgePendingLock(pendingLock); }
  return { dropped };
}

// ============================================================================
// Schicht 1.5 — KNOWLEDGE.md
// ============================================================================

/**
 * Integrate one memory into KNOWLEDGE.md with deterministic agent-scoped LLM calls.
 * @param {string} workspaceDir
 * @param {string} text
 * @param {string} category
 * @param {number} importance
 * @param {object} llmCfg
 * @param {object} logger
 * @param {string} agentId
 * @param {Array<string>} sourceMemoryIds
 * @returns {Promise<void>}
 */
async function updateKnowledgeMd(workspaceDir, text, category, importance, llmCfg, logger, agentId, sourceMemoryIds) {
  if (!workspaceDir || !llmCfg) return;
  const memDir = join(workspaceDir, "memory");
  const knowledgePath = join(memDir, "KNOWLEDGE.md");

  let currentContent = "";
  try {
    if (existsSync(knowledgePath)) currentContent = readFileSync(knowledgePath, "utf8");
  } catch (_e) { dbg(_e); }

  // Strip frontmatter before sending to LLM (LLM should not touch it)
  const { body: currentBody } = stripFrontmatter(currentContent);
  const storedSources = readSourceMemoryIds(currentContent);
  if (storedSources.invalid) {
    throw new Error("KNOWLEDGE.md has an unreadable source_memories list; file left unchanged");
  }
  const mergedSources = [...new Set([...storedSources.ids, ...(sourceMemoryIds || [])])];

  const today = new Date().toISOString().slice(0, 10);

  const updated = await callLlm([
    {
      role: "user",
      content: `Here is the current KNOWLEDGE.md body (empty = not yet created):\n${currentBody || "(empty)"}\n\nNew memory (category=${category}, importance=${importance.toFixed(1)}, date=${today}):\n${text}\n\nIntegrate this information into the KNOWLEDGE.md body.\n- Add a new entry under the appropriate section with today's date.\n- If an existing entry is logically identical, replace it instead of adding a duplicate.\n- Change NOTHING else.\n- Return ONLY the updated Markdown body, NO YAML frontmatter, NO code block wrapper.`,
    },
  ], withDeterministicLlmContext(
    llmCfg,
    agentId,
    LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE,
    // No temperature: providers like the Kimi coding endpoint allow exactly
    // one value per thinking mode and answer HTTP 400 for anything else.
    { maxTokens: 3000 },
    llmCfg?.callContext,
  ));

  if (!updated) return;

  let finalBody = updated;

  if (finalBody.split("\n").length > 200) {
    const compacted = await callLlm([
      {
        role: "user",
        content: `The following KNOWLEDGE.md body has grown too large (>200 lines). Consolidate it thematically — do NOT simply truncate.\n\nRules:\n1. Keep ALL unique facts and decisions — lose no information.\n2. Group thematically related entries under a shared point.\n3. Structure: Domain → Category → consolidated fact (Context-Tree style).\n4. If multiple entries describe the same concept from different angles, write one entry covering all aspects.\n5. Keep the date of the oldest merged entry.\n6. Target: max 150 lines, achieved only through real consolidation.\n7. Return ONLY the updated Markdown body, NO YAML frontmatter, NO code block wrapper.\n\n${finalBody}`,
      },
    ], withDeterministicLlmContext(
      llmCfg,
      agentId,
      LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE,
      // No temperature: providers like the Kimi coding endpoint allow exactly
      // one value per thinking mode and answer HTTP 400 for anything else.
      { maxTokens: 4000 },
      llmCfg?.callContext,
    ));

    const compactedLines = compacted?.split("\n").length ?? Infinity;
    if (compacted && compactedLines <= 150) {
      finalBody = compacted;
    } else {
      logger?.warn?.(`memory-lancedb-namespaced: KNOWLEDGE.md compaction skipped: result (${compactedLines} lines) not ≤150`);
    }
  }

  // Re-attach frontmatter
  const finalContent = withFrontmatter(finalBody, { agentId, sourceMemoryIds: mergedSources, today });

  if (!existsSync(memDir)) mkdirSync(memDir, { recursive: true });
  writeFileAtomicSync(knowledgePath, finalContent);
}

export { appendCurationLog, KNOWLEDGE_LOCK_FILE, readKnowledgePending, readKnowledgePendingSnapshot, trackKnowledgePending, removeKnowledgePending, markKnowledgePendingVerifyFailures };
