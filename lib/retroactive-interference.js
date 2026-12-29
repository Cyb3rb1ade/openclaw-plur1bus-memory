import { computeDecayedStrength, isCoreMemory } from "./memory-dynamics.js";
import { hasDisjointValidityWindows } from "./valid-time.js";
import { waitForTimeoutSettlement } from "./with-timeout.js";
import { describeError } from "./log-redact.js";

const CONFLICT_CUE_RE = /\b(?:instead|now|changed|switched|replaced|updated|no longer|not anymore|moved to|new|statt|jetzt|geändert|gewechselt|ersetzt|nicht mehr|neu)\b/iu;

function ownershipCompatible(a, b) {
  const scopeA = a?.scope || "";
  const scopeB = b?.scope || "";
  if ((scopeA || scopeB) && scopeA && scopeB && scopeA !== scopeB) return false;
  const agentA = a?.agentId || a?.storedBy || "";
  const agentB = b?.agentId || b?.storedBy || "";
  if ((agentA || agentB) && agentA && agentB && agentA !== agentB) return false;
  const ownerA = a?.ownerUserId || "";
  const ownerB = b?.ownerUserId || "";
  if ((ownerA || ownerB) && ownerA !== ownerB) return false;
  const wsA = a?.workspaceId || a?.workspaceKey || "";
  const wsB = b?.workspaceId || b?.workspaceKey || "";
  if ((wsA || wsB) && wsA !== wsB) return false;
  return true;
}

function isSameMessageSibling(a, b) {
  if (a?.sourceMessageId && b?.sourceMessageId && a.sourceMessageId === b.sourceMessageId) return true;
  if (a?.chunkGroupId && b?.chunkGroupId && a.chunkGroupId === b.chunkGroupId) return true;
  return false;
}

function hasTextualConflictSignal(newEntry, candidate) {
  const textA = typeof newEntry?.text === "string" ? newEntry.text.trim() : "";
  const textB = typeof candidate?.text === "string" ? candidate.text.trim() : "";
  // Keep text-less test fixtures working while gating real textual rows.
  if (!textA || !textB) return true;
  if (textA.toLowerCase() === textB.toLowerCase()) return false;
  // Require at least one shared meaningful topic token (>= 4 chars) before weakening
  const tokensA = new Set((textA.toLowerCase().match(/[\p{L}]{4,}/gu) || []));
  const tokensB = new Set((textB.toLowerCase().match(/[\p{L}]{4,}/gu) || []));
  let shared = 0;
  for (const t of tokensA) if (tokensB.has(t)) { shared++; break; }
  if (shared === 0) return false;
  if (CONFLICT_CUE_RE.test(textA)) return true;
  const numsA = new Set(textA.match(/\b\d+(?:[.:/-]\d+)*\b/g) || []);
  const numsB = new Set(textB.match(/\b\d+(?:[.:/-]\d+)*\b/g) || []);
  if (numsA.size > 0 && numsB.size > 0) {
    for (const n of numsA) if (!numsB.has(n)) return true;
  }
  return false;
}

/**
 * Weakens older similar non-core memories after a new memory is stored.
 * Enforces ownership compatibility, valid-time overlap, non-sibling checks,
 * and textual conflict/update signals when texts are available.
 *
 * @param {Object} db - Memory DB adapter with search() and update()
 * @param {Object} newEntry - Newly stored memory entry
 * @param {Object} opts - Runtime options
 * @returns {Promise<{ok: boolean, affected: number, skipped?: boolean, reason?: string, error?: string}>}
 */
export async function applyRetroactiveInterference(db, newEntry, opts = {}) {
  const { threshold = 0.65, multiplier = 0.9, maxAffected = 5, requireConflict = true } = opts;

  if (opts.enabled === false) {
    return { ok: true, affected: 0, skipped: true, reason: "disabled" };
  }
  if (!db || typeof db.search !== "function" || typeof db.update !== "function") {
    return { ok: true, affected: 0, skipped: true, reason: "missing_db" };
  }
  if (!newEntry?.id || !newEntry?.vector) {
    return { ok: true, affected: 0, skipped: true, reason: "missing_entry" };
  }

  try {
    const candidates = await db.search(newEntry.vector, maxAffected + 1, threshold);
    const now = Date.now();
    let affected = 0;

    for (const { entry: candidate } of Array.isArray(candidates) ? candidates : []) {
      if (affected >= maxAffected) break;
      if (!candidate?.id || candidate.id === newEntry.id) continue;
      if (isCoreMemory(candidate)) continue;
      if (!ownershipCompatible(newEntry, candidate)) continue;
      if (isSameMessageSibling(newEntry, candidate)) continue;
      if (hasDisjointValidityWindows(newEntry, candidate)) continue;
      if (requireConflict && !hasTextualConflictSignal(newEntry, candidate)) continue;

      const decayed = computeDecayedStrength(candidate, now);
      const next = Math.max(0.01, decayed * multiplier);
      await db.update(candidate.id, { memoryStrength: next, lastDynamicsAt: now });
      affected++;
    }

    return { ok: true, affected };
  } catch (err) {
    await waitForTimeoutSettlement(err);
    opts.logger?.warn?.(`[retroactive-interference] failed: ${describeError(err)}`);
    return { ok: false, affected: 0, error: String(err?.message ?? err) };
  }
}
