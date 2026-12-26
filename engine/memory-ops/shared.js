/**
 * engine/memory-ops/shared.js — E2 Task 4 (spec decision D31): shared copies.
 *
 * A shared copy is a row in a workspace or user pool that `share` wrote from
 * an agent's private card (lib/shared-memory.js storeSharedMemory: it carries
 * `sourceAgentId` and `sourceMemoryId`). Only the sharing agent changes it:
 *   - retract (forget): archive-first, then a soft delete of the pool row —
 *     the same `status: "deleted"`, `epistemicStatus: "invalidated"` patch
 *     db-adapter's tombstoneCard writes — plus a destructive-op audit line.
 *     Deliberately no tombstone in lib/tombstone.js's registry: it would
 *     block re-capture of the content, and the original stays live. A removal
 *     note without a block keeps the copy closed after a store restore.
 *   - refresh (correct): correct the private original (archive-first, like
 *     E1's correct), share the corrected original to the same scope, then
 *     retract the old copy.
 * Every other agent changes a shared copy through a proposal (Tasks 5, 6).
 */

import { archiveCard, correctCard, shareCard } from "../../lib/telegram-commands/memory-edit.js";
import { findMemoryAcrossAccessPools, projectMemoryQueryCard } from "../../lib/telegram-commands/memory-query.js";
import { isReviewMemory } from "../../lib/critical-review.js";
import { isRecallEntryLive } from "../../lib/recall-pipeline.js";
import { mutationAudit, safeUuid } from "../../lib/sql-safety.js";
import { withMemoryWriteLock } from "../../lib/memory-write-lock.js";
import { recordRemoval } from "../../lib/tombstone.js";
import { describeError } from "../../lib/log-redact.js";
import { TimeoutError } from "../../lib/with-timeout.js";
import { isMemoryOpError, memoryOpError } from "./errors.js";

const ORIGINAL_NOT_LIVE = "the original of this shared copy is no longer live; retract it instead";

/**
 * The same liveness gate `show` applies (engine/memory-ops/read.js): a
 * non-"active" status other than "deleted" (superseded, archived, …), an
 * invalidated epistemic status, an expired TTL, or a Valid-Time window that
 * excludes "now" are all indistinguishable "not-found" (fix round 1, E1-R7,
 * anti-oracle). `forget`'s own idempotency/crash-backfill path needs a
 * `status === "deleted"` card to keep reaching `forgetCard`, so that one
 * status is the caller's job to special-case, not this helper's.
 * @param {object} card A stored or projected memory row.
 * @returns {boolean}
 */
export function isLive(card) {
  return isReviewMemory(card) && isRecallEntryLive(projectMemoryQueryCard(card), Date.now());
}

/**
 * @param {{sourceAgentId?: string}} card A projected shared-pool card.
 * @param {string} agentId
 * @returns {boolean} true when `agentId` is the agent that shared this copy.
 */
export function isSharer(card, agentId) {
  return typeof card?.sourceAgentId === "string" && card.sourceAgentId !== "" && card.sourceAgentId === agentId;
}

/**
 * @param {{opsContext: object, pool: object, sharedMemoryPool: object, memoryDbAdapter: object, embeddings: object, baseDbPath: string, applyCorrection: Function, logger?: object, shareCopy?: Function, findAcrossPools?: Function}} deps
 *   `shareCopy` has shareCard's signature and defaults to it; it is the seam
 *   tests use to make the re-share step of a refresh fail. `findAcrossPools`
 *   has findMemoryAcrossAccessPools's signature and defaults to it; it is the
 *   seam tests use to make the shared-copy lookup fail.
 * @returns {{findSharedRow: Function, retractSharedRow: Function, refreshShare: Function}}
 */
export function createSharedMemoryOps({ opsContext, pool, sharedMemoryPool, memoryDbAdapter, embeddings, baseDbPath, applyCorrection, logger, shareCopy = shareCard, findAcrossPools = findMemoryAcrossAccessPools }) {
  /**
   * The live, ACL-visible workspace/user copy with this id, or null. A failed
   * lookup is logged and throws `storage`: it is no evidence of absence, and
   * it answers every id alike.
   * @returns {Promise<{card: object, sourceKind: string} | null>}
   */
  async function findSharedRow({ agentId, memoryCtx, id }) {
    try {
      return await findAcrossPools({
        privatePool: pool,
        sharedPool: sharedMemoryPool,
        agent: agentId,
        id,
        ctx: memoryCtx,
        now: Date.now(),
        sourceKinds: ["workspace", "user"],
        strict: true,
      });
    } catch (err) {
      logger?.warn?.(`memory-ops.shared: shared-pool lookup failed for agent '${agentId}'/'${id}': ${describeError(err)}`);
      throw memoryOpError("storage", "memory read failed");
    }
  }

  function retractAudit(archiveDir, workspaceDir, memoryCtx, safeId) {
    return mutationAudit(archiveDir, workspaceDir, memoryCtx, "memory-ops.shared.retract", safeId);
  }

  function resumeRetractAudit({ memoryCtx, workspaceDir, archiveDir, id }) {
    const safe = safeUuid(id);
    return retractAudit(archiveDir, workspaceDir, memoryCtx, safe).resume();
  }

  /**
   * Archives, then soft-deletes one shared copy in the pool it lives in.
   * The caller has already checked isSharer. `replacedBy` names the copy that
   * takes over in a refresh.
   * @returns {Promise<{id: string, archived: true, tombstoneId: null, alreadyForgotten: boolean}>}
   */
  async function retractSharedRow({ agentId, memoryCtx, workspaceDir, archiveDir, card, reason, replacedBy = "", decidedBy }) {
    const safe = safeUuid(card.id);
    const audit = retractAudit(archiveDir, workspaceDir, memoryCtx, safe);
    const resumed = audit.resume();
    if (resumed) {
      if (!resumed.ok) throw memoryOpError("storage", "audit failed");
      return { id: safe, archived: true, tombstoneId: null, alreadyForgotten: true };
    }
    const scope = card.scope;
    const lease = scope === "workspace" ? sharedMemoryPool?.withWorkspaceDb : scope === "user" ? sharedMemoryPool?.withUserDb : null;
    if (typeof lease !== "function") {
      logger?.warn?.(`memory-ops.shared.retract: no shared pool for scope '${scope}' (agent '${agentId}'/'${safe}')`);
      throw memoryOpError("storage", "memory write failed");
    }

    try {
      archiveCard(card, agentId, archiveDir);
    } catch (err) {
      logger?.warn?.(`memory-ops.shared.retract: archive failed for agent '${agentId}'/'${safe}': ${describeError(err)}`);
      throw memoryOpError("storage", "archive failed");
    }

    const noteRemoval = (restored) => {
      if (baseDbPath) recordRemoval(baseDbPath, agentId, { memoryId: safe, source: "share-retract", shared: true, replacedBy, restored });
    };
    // Before the delete: a retry no longer finds a deleted copy to note.
    try {
      noteRemoval(false);
    } catch (err) {
      logger?.warn?.(`memory-ops.shared.retract: removal note failed for agent '${agentId}'/'${safe}': ${describeError(err)}`);
      throw memoryOpError("storage", "memory write failed");
    }

    let alreadyForgotten;
    try {
      alreadyForgotten = await lease.call(sharedMemoryPool, memoryCtx, async (db) => {
        if (!db) throw new Error("shared pool unavailable");
        await db.init();
        opsContext.assertOpen?.();
        if (typeof db.table?.checkoutLatest === "function") await db.table.checkoutLatest();
        if (typeof db.tombstone === "function") {
          let outcome;
          try {
            outcome = await db.tombstone(safe);
          } catch (err) {
            if (!(err instanceof TimeoutError) || !err.settlement || typeof err.settlement.then !== "function") throw err;
            if (!err.label?.startsWith("MemoryDB.tombstone:")) {
              await err.settlement.catch((settleErr) => {
                logger?.debug?.(`memory-ops.shared.retract: pre-write timeout settlement failed: ${describeError(settleErr)}`);
              });
              throw err;
            }
            outcome = await err.settlement;
          }
          if (outcome?.notFound) throw memoryOpError("not-found", "memory not found");
          if (outcome?.alreadyTombstoned) return true;
          if (!outcome?.ok) throw memoryOpError("storage", "memory write failed");
          return false;
        }
        return withMemoryWriteLock([db.writeKey?.(safe) || safe], async () => {
          db._assertWritable?.("tombstone");
          const where = `id = "${safe}"`;
          const rows = await db.table.query().where(where).limit(2).toArray();
          // The row vanished between findSharedRow and this lease: same anti-oracle answer as an unknown id.
          if (rows.length === 0) throw memoryOpError("not-found", "memory not found");
          if (rows.length > 1) throw memoryOpError("storage", "ambiguous memory id");
          if (String(rows[0].status || "") === "deleted") return true;
          const updated = await db.table.update({ where, values: { status: "deleted", epistemicStatus: "invalidated" } });
          if (updated?.rowsUpdated !== undefined && Number(updated.rowsUpdated) !== 1) {
            throw memoryOpError("storage", "memory write failed");
          }
          return false;
        });
      });
    } catch (err) {
      try {
        if (!err?.uncertain) noteRemoval(true);
      } catch (noteErr) {
        logger?.warn?.(`memory-ops.shared.retract: removal note not withdrawn for agent '${agentId}'/'${safe}': ${describeError(noteErr)}`);
      }
      if (isMemoryOpError(err)) throw err;
      logger?.warn?.(`memory-ops.shared.retract: soft delete failed for agent '${agentId}'/'${safe}': ${describeError(err)}`);
      throw memoryOpError("storage", "memory write failed");
    }

    if (!alreadyForgotten) {
      const auditOk = audit.finish({
        op: "share-retract",
        id: safe,
        scope,
        sourceMemoryId: card.sourceMemoryId || "",
        actor: decidedBy.actor,
        at: new Date().toISOString(),
        ...(reason ? { reason } : {}),
      });
      if (!auditOk) throw memoryOpError("storage", "audit failed");
    }
    return { id: safe, archived: true, tombstoneId: null, alreadyForgotten };
  }

  /**
   * Refreshes a shared copy (the sharer's `correct`), in this order:
   *   1. correct the private original through the same archive-first path
   *      E1's `correct` uses (correctCard: archive, safeUpdate via
   *      applyCorrection, `memory.updated` audit line) — ruling R7;
   *   2. share the corrected original to the same scope (the content was
   *      already shared with approval; the sharer's refresh renews it);
   *   3. retract the old copy.
   * Sharing before retracting means a failure leaves at worst two copies,
   * never none; the retract can always be repeated. A failure after step 1
   * throws `storage` with a fixed message and `detail` naming the ids left
   * behind: `{ sourceId, sharedId }` where sharedId is the copy that is
   * still live (the old one if step 2 failed, the new one if step 3
   * failed), plus `staleSharedId` (the old copy) when step 3 failed.
   * @returns {Promise<{sourceId: string, sharedId: string, retractedId: string}>}
   */
  async function refreshShare({ agentId, memoryCtx, workspaceDir, archiveDir, card, newText, reason, decidedBy }) {
    let original = null;
    if (card.sourceMemoryId) {
      try {
        original = await memoryDbAdapter.getCard(agentId, safeUuid(card.sourceMemoryId), { ctx: memoryCtx });
      } catch (err) {
        logger?.warn?.(`memory-ops.shared.refresh: getCard failed for agent '${agentId}'/'${card.sourceMemoryId}': ${describeError(err)}`);
        throw memoryOpError("storage", "memory write failed");
      }
    }
    const auditOnly = original?.status === "superseded";
    if (!original || (!auditOnly && !isLive(original))) {
      throw memoryOpError("conflict", ORIGINAL_NOT_LIVE, { reason: "original-not-live" });
    }

    opsContext.assertOpen?.();
    const corrected = await correctCard(memoryDbAdapter, agentId, original.id, newText, {
      sharedId: card.id, auditOnly,
      lang: "en",
      workspaceDir,
      logger,
      ctx: memoryCtx,
      baseDbPath,
      archiveDir,
      ...decidedBy,
      reason: reason || "MemoryOps.correct",
      updateMemory: ({ id: targetId, newContent, card: stored }) => applyCorrection({ agentId, memoryCtx, workspaceDir, id: targetId, newContent, card: stored, decidedBy }),
    });
    if (!corrected.ok) {
      if (corrected.committed) throw memoryOpError("storage", corrected.error,
        { committed: "true", sourceId: corrected.newId, sharedId: card.id });
      // Same mapping as write.js's correct; a not-found here means the
      // original died between the liveness check and correctCard.
      if (corrected.code === "conflict") throw memoryOpError("conflict", "memory update conflicts with an existing tombstone");
      if (corrected.code === "not-found") throw memoryOpError("conflict", ORIGINAL_NOT_LIVE, { reason: "original-not-live" });
      throw memoryOpError("storage", "memory write failed");
    }
    const newId = corrected.newId ?? corrected.id;

    let shared;
    try {
      shared = await shareCopy(pool, sharedMemoryPool, embeddings, agentId, newId, {
        targetScope: card.scope,
        allowSensitiveShare: true,
        ctx: memoryCtx,
        logger,
      });
    } catch (err) {
      shared = { ok: false, error: describeError(err) };
    }
    if (!shared?.ok) {
      const failure = shared?.code ? `code=${shared.code}` : (shared?.error ? describeError(shared.error) : "unknown");
      logger?.warn?.(`memory-ops.shared.refresh: re-share failed for agent '${agentId}' (corrected original '${newId}', old copy '${card.id}' still live): ${failure}`);
      throw memoryOpError("storage", "share refresh failed after correcting the original", { sourceId: newId, sharedId: card.id });
    }

    try {
      await retractSharedRow({ agentId, memoryCtx, workspaceDir, archiveDir, card, reason, replacedBy: shared.sharedId, decidedBy });
    } catch (err) {
      logger?.warn?.(`memory-ops.shared.refresh: retracting old copy '${card.id}' failed for agent '${agentId}' (new copy '${shared.sharedId}'): ${describeError(err)}`);
      throw memoryOpError("storage", "share refresh failed to retract the previous copy", { sourceId: newId, sharedId: shared.sharedId, staleSharedId: card.id });
    }
    return { sourceId: newId, sharedId: shared.sharedId, retractedId: card.id };
  }

  return { findSharedRow, retractSharedRow, resumeRetractAudit, refreshShare };
}
