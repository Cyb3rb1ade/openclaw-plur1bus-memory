/**
 * lib/jobs/apply-conflict-resolution.js — confirm-gated safeUpdate apply.
 */

import { validateMergedTextPreservesFacts } from "../memory-merge-safety.js";
import { readConflictEvidence, validConflictConfidence } from "./conflict-evidence.js";
import { join } from "node:path";
import { readJsonl } from "../jsonl-utils.js";
import { safeUpdate } from "../safe-update.js";
import { describeError } from "../log-redact.js";
import { waitForTimeoutSettlement } from "../with-timeout.js";

const MAX_LOG_SIZE_MB = 50;

/**
 * @param {object} db
 * @param {object} conflict
 * @param {{confirm?: boolean, vector?: number[], neoStore?: object, logger?: object, agentId?: string, requestContext?: object}} [opts]
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function applyConflictViaSafeUpdate(db, conflict, opts = {}) {
  if (opts.confirm !== true) return { ok: false, reason: "confirm_required" };
  const id = conflict?.existingMemoryId || conflict?.newMemoryId;
  const text = conflict?.mergedText || conflict?.resolutionText;
  const vector = opts.vector || conflict?.vector;
  if (!id || !text || !vector) return { ok: false, reason: "incomplete_patch" };
  try {
    await safeUpdate(
      db,
      id,
      { text, vector },
      { updateSource: "conflict-resolver", updateEvidence: String(conflict?.reason || "conflict apply") },
      {
        neoStore: opts.neoStore,
        logger: opts.logger,
        agentId: opts.agentId,
        requestContext: opts.requestContext,
        verifyRow: opts.verifyRow,
      },
    );
    return { ok: true };
  } catch (error) {
    await waitForTimeoutSettlement(error);
    if (error?.code === "acl_denied" || error?.code === "not_found") {
      return { ok: false, reason: "not_found" };
    }
    const message = String(error?.message || error);
    if (message.includes("Semantic drift too high")) {
      return { ok: false, reason: "review_only" };
    }
    return { ok: false, reason: describeError(error) };
  }
}

/**
 * @param {string} workspaceDir
 * @param {string} memoryId
 * @returns {object|null}
 */
export function findResolvableConflict(workspaceDir, memoryId) {
  if (!workspaceDir || !memoryId) return null;
  const path = join(workspaceDir, ".adaptive-learning", "conflict-resolved.jsonl");
  const rows = readJsonl(path, {
    maxBytes: MAX_LOG_SIZE_MB * 1024 * 1024,
    onSkip: () => {},
  });
  const match = [...rows].reverse().find((row) =>
    row?.recommendation === "apply_via_safe_reconsolidation"
    && (row?.original?.existingMemoryId === memoryId || row?.original?.newMemoryId === memoryId),
  ) || null;
  const entry = readConflictEvidence(workspaceDir, match);
  // Older inline recommendations did not always carry a score.
  for (const candidate of [match, entry]) {
    if (candidate && Object.hasOwn(candidate, "confidence")
        && (!validConflictConfidence(candidate.confidence) || candidate.confidence < 0.9)) return null;
  }
  return entry;
}

/**
 * @param {object} entry
 * @returns {string}
 */
export function resolutionApplyId(entry) {
  return entry?.original?.existingMemoryId || entry?.original?.newMemoryId || "";
}

/**
 * @param {object} entry
 * @returns {string}
 */
export function resolutionApplyText(entry) {
  if (!entry) return "";
  // Keep the live card, never copy an old preview back over it.
  if (entry.resolution === "keep_a") return "";
  const input = entry.original;
  if (input?.schemaVersion !== 2 && [input?.existingText, input?.newText].some(text => text?.length === 200)) return "";
  if (!entry.fullInput && [input?.existingText, input?.newText].some(text => text?.length > 500)) return "";
  if (entry.resolution === "merge" && !validateMergedTextPreservesFacts(
    input?.existingText, input?.newText, entry.mergedText || input?.mergedText,
  )) return "";
  if (entry.resolution === "keep_b") return String(entry.original?.newText || "");
  return String(entry.mergedText || entry.original?.mergedText || "");
}
