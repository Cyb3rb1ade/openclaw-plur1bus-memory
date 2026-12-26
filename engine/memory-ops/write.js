/**
 * engine/memory-ops/write.js — E1 Task 5: typed MemoryOps `forget` and `correct`.
 *
 * Both members are thin, typed wrappers over the same archive-first,
 * tombstone-backed primitives the legacy `/forget` and `/correct` telegram
 * commands use (`lib/telegram-commands/memory-edit.js`), reshaped into the
 * `MemoryForgetResult`/`MemoryCorrectResult` contract (contract 1.5.0). Both
 * are destructive: `opsContext.resolve(p, a, { destructive: true })` enforces
 * origin "user" + background false before either does anything.
 */

import { forgetCard, correctCard, shareCard } from "../../lib/telegram-commands/memory-edit.js";
import { safeUuid, mutationAudit } from "../../lib/sql-safety.js";
import { safeUpdate } from "../../lib/safe-update.js";
import { isReviewMemory } from "../../lib/critical-review.js";
import { isCurrentMemoryRow } from "../../lib/recall-pipeline.js";
import { groupSpeakerPrefix } from "../../lib/group-speaker-context.js";
import { cleanTextForEmbedding } from "../../lib/embedding-text.js";
import { updateFeedbackDynamics } from "../../lib/jobs/memory-dynamics-maintenance.js";
import { sanitizeMemoryTextForPrompt } from "../../lib/memory-context-sanitize.js";
import { CORRECTION_PREVIEW_CHARS } from "../runtime/constants.js";
import { isSourceMessageId } from "../../lib/source-message-id.js";
import { listPreviousVersions } from "../../lib/tombstone.js";
import { waitForTimeoutSettlement } from "../../lib/with-timeout.js";
import { describeError } from "../../lib/log-redact.js";
import { memoryOpError } from "./errors.js";
import { createSharedMemoryOps, isSharer, isLive } from "./shared.js";

// Exported so memory-ops/proposals.js (E2 Task 5) enforces the same text
// length limit on a proposal's newText that correct() enforces here.
export const MAX_CORRECT_TEXT_LENGTH = 8_000;

/** Whether a captured row only says that something was sent ("[User schickte image …]"): it describes the medium and carries nothing of its own. */
function isAttachmentStub(row) {
  const text = String(row?.text || "");
  const prefix = groupSpeakerPrefix(row);
  return text !== "" && cleanTextForEmbedding(prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text, { envelopesOnly: true }) === "";
}

/** English messages for each machine-readable failure code (log-safe; a raw error/reason string never reaches the thrown MemoryOpError's message — fix round 1, E1-R10). */
function messageForCode(code) {
  switch (code) {
    case "not-found": return "memory not found";
    case "storage": return "memory write failed";
    case "conflict": return "memory update conflicts with an existing tombstone";
    case "approval-required": return "sharing this memory requires explicit approval";
    case "EMBEDDER_UNAVAILABLE": return "embedding provider for the destination identity is unavailable";
    case "EMBEDDING_IDENTITY_MISMATCH": return "embedding identity differs; migration is required";
    case "unsupported": return "shared memory is not supported on this platform";
    default: return "memory operation failed";
  }
}

/**
 * @param {{opsContext: object, memoryDbAdapter: object, baseDbPath: string, pool: object, sharedMemoryPool: object, embeddings: object, getNeoStore?: Function, privateRetrievalStore?: Function, localCorrectionTarget?: Function, logger?: object, shareCopy?: Function, getMediaLifecycle?: (() => Promise<object>|null)|null, mediaSnapshots?: (() => {stateDir: string, snapshotsDir?: string}|null)|null}} deps
 *   `shareCopy` is a test seam for the re-share step of a shared-copy refresh (defaults to shareCard).
 *   `getMediaLifecycle` (7.27.0, only with `mediaSpace.enabled`) returns the media lifecycle of `lib/media/delete.js`: `forget` then also hard-deletes a
 *   media row by id and forgets the media of the same source message after a text forget. Without it `forget` is exactly as before.
 *   `mediaSnapshots` names where the snapshots live, so the result of a media delete can list the ones that still hold the medium.
 *   The returned `textMemories` is what that lifecycle asks before it deletes the media of a message.
 * @returns {{forget: Function, correct: Function, share: Function, forgetLinkedMedia: Function, previewLinkedMedia: Function, memoriesOfMessage: Function, textMemories: {messagesOf: Function, holdsMedia: Function}, shared: {findSharedRow: Function, retractSharedRow: Function, refreshShare: Function}}}
 */
export function createMemoryWrite({ opsContext, memoryDbAdapter, baseDbPath, pool, sharedMemoryPool, embeddings, getNeoStore, privateRetrievalStore, localCorrectionTarget, logger, shareCopy, getMediaLifecycle = null, mediaSnapshots = null }) {
  // Shared copies (E2 Task 4, D31): retract/refresh by the sharer. Consumed
  // here by forget/correct/share and by later tasks through `.shared`.
  const sharedOps = createSharedMemoryOps({ opsContext, pool, sharedMemoryPool, memoryDbAdapter, embeddings, baseDbPath, applyCorrection, logger, ...(shareCopy ? { shareCopy } : {}) });

  /**
   * The shared copy behind an id the caller's private pool does not hold as a
   * live card (E1 final review I3, ruling E1-R13; E2 Task 4, D31). When the id
   * is a live workspace/user copy the principal can reach, each op decides
   * what the sharer and everyone else may do with it. An id the principal
   * cannot see anywhere stays "not-found" (anti-oracle); a failed shared-pool
   * lookup is logged by findSharedRow and throws `storage`.
   * @returns {Promise<{card: object, sourceKind: string}>}
   */
  async function requireSharedRow(agentId, safeId, memoryCtx) {
    const found = await sharedOps.findSharedRow({ agentId, memoryCtx, id: safeId });
    if (!found) throw memoryOpError("not-found", messageForCode("not-found"));
    return found;
  }

  /**
   * The version write behind `correct` (E1 Task 8): the same safeUpdate path
   * the OpenClaw `/correct` command has always used, moved here so the
   * command can run through `Engine.memory.correct` without losing it —
   * a fresh summary from the new text, an evidence line naming the stored
   * before-text, the Neo reconsolidation event and graph-edge rewrite, and
   * retrieval reinforcement of the new version. `db-adapter.updateCard`
   * (the previous engine path) kept the stale summary and wrote none of that.
   * A tombstone refusal from the store comes back as a non-throwing
   * `tombstone_blocked` result, which correctCard maps to "conflict".
   * @returns {Promise<{ok: false, action: string} | {ok: true, newId: string}>}
   */
  async function applyCorrection({ agentId, memoryCtx, workspaceDir, id, newContent, card, decidedBy }) {
    return pool.withDb(agentId, async (rawDb) => {
      await rawDb.init();
      const prefix = card?.origin === "group" ? groupSpeakerPrefix(card) : "";
      const body = prefix && newContent.startsWith(prefix) ? newContent.slice(prefix.length) : newContent;
      const text = prefix + body;
      const vector = await embeddings.embed(text, { agentId });
      const neoStore = typeof getNeoStore === "function" ? getNeoStore({ agentId, workspaceDir }, {}) : undefined;
      const oldText = card?.text || card?.summary || "";
      const corrector = decidedBy.actorType === "operator" ? "Operator" : "User";
      let newId;
      try {
        ({ newId } = await safeUpdate(
          rawDb,
          id,
          { text, summary: prefix + body.split(/\r?\n/)[0].slice(0, 200), vector, ...(prefix ? { embeddingTextMode: "raw-group" } : {}) },
          {
            updateSource: "user_correction",
            updateEvidence: oldText
              ? `${corrector} corrected "${sanitizeMemoryTextForPrompt(oldText, CORRECTION_PREVIEW_CHARS)}" to "${newContent}"`
              : `${corrector} correction via /correct`,
            confidence: 1,
          },
          {
            neoStore,
            logger,
            // A correction is a confirmed user action whose confirmation shows
            // old and new text in full: high semantic drift is intended there,
            // and the gate would block legitimate large corrections. The drift
            // is still recorded as `semanticDrift` on the reconsolidation event.
            skipDriftGate: true,
            requestContext: memoryCtx,
            workspaceAliases: memoryCtx.workspaceAliases,
          },
        ));
      } catch (err) {
        if (err?.action === "tombstone_blocked" || err?.reason === "tombstone_blocked") {
          return { ok: false, action: "tombstone_blocked" };
        }
        throw err;
      }
      // newId === id on an idempotent skip; reinforcement is still valid.
      try {
        const store = privateRetrievalStore?.(agentId);
        const local = store && (card?.scope === "workspace" || card?.scope === "user")
          ? localCorrectionTarget(rawDb, memoryCtx, card.scope, store) : null;
        await updateFeedbackDynamics(local?.db ?? rawDb, newId, "positive", store, "correction:" + newId, local?.workspaceKey);
      } catch (err) {
        await waitForTimeoutSettlement(err);
        logger?.warn?.(`memory-ops.correct: reinforcement failed: ${describeError(err)}`);
      }
      return { ok: true, newId };
    });
  }

  /**
   * Hard-delete a medium by row id (spec v2 12.1). Returns null when the media space is off or holds no such row (the caller goes on as before).
   * @returns {Promise<{id: string, archived: true, tombstoneId: null, alreadyForgotten: false, media: object}|null>}
   */
  async function forgetMediaRow({ id, agentId, memoryCtx, workspaceDir, archiveDir, decidedBy }) {
    const lifecycle = typeof getMediaLifecycle === "function" ? await getMediaLifecycle() : null;
    if (!lifecycle) return null;
    let outcome;
    try {
      outcome = await lifecycle.deleteMedia({
        agentId, ids: [id], archiveDir, workspaceDir, ctx: memoryCtx, source: "forget", actor: decidedBy.actor,
        reason: "MemoryOps.forget", snapshots: mediaSnapshots?.() ?? null,
      });
    } catch (err) {
      logger?.warn?.(`memory-ops.forget: media delete failed for agent '${agentId}'/'${id}': ${describeError(err)}`);
      throw memoryOpError("storage", messageForCode("storage"));
    }
    const row = outcome.results[0];
    if (!row || row.state === "not_found") return null;
    if (!outcome.ok) throw memoryOpError("storage", "media row is not completely deleted; retry");
    return { id, archived: true, tombstoneId: null, alreadyForgotten: false, media: { snapshots: outcome.snapshots ?? null, blob: row.blob ?? "none" } };
  }

  /**
   * The source messages a memory comes from. A corrected or merged memory names none itself (buildUpdateEntry), so the rows it was made from are asked.
   * Throws when they cannot be read.
   */
  async function messagesOf(agentId, card) {
    if (isSourceMessageId(card.sourceMessageId)) return [card.sourceMessageId];
    const messages = new Set();
    let failure = null;
    await pool.withDb(agentId, (db) => listPreviousVersions(async (id) => {
      try {
        const [row] = (await db.getByIds([id])).values();
        if (isSourceMessageId(row?.sourceMessageId)) messages.add(row.sourceMessageId);
        return row;
      } catch (error) {
        failure ??= error;
        throw error;
      }
    }, card.id, logger));
    if (failure) throw failure;
    return [...messages];
  }

  /**
   * The live memories that come from a source message, also those that were corrected or merged since and name it no longer.
   * @returns {Promise<object[]>} Raw rows. Throws when they cannot be read.
   */
  async function memoriesOfMessage(agentId, sourceMessageId) {
    return await pool.withDb?.(agentId, async (db) => {
      const live = [];
      const seen = new Set();
      let ids = (await db.findCaptureRowsBySourceMessageId(sourceMessageId)).map((row) => row.id);
      while (ids.length > 0) {
        for (const id of ids) seen.add(id);
        const rows = [...(await db.getByIds(ids)).values()];
        live.push(...rows.filter((row) => isCurrentMemoryRow(row)));
        const replaced = rows.filter((row) => row.status === "superseded" || row.status === "archived").map((row) => safeUuid(row.id));
        if (replaced.length === 0) break;
        const where = replaced.map((id) => `previousVersion = '${id}' OR mergedFrom LIKE '%${id}%'`).join(" OR ");
        ids = (await db._read(db.table.query().where(where).select(["id"]).toArray(), "memory-ops.forget.rewrites")).map((row) => row.id).filter((id) => !seen.has(id));
      }
      return live;
    }) ?? [];
  }

  /**
   * Whether a live memory other than `exceptId` comes from this source message, such as a further part of a long caption. The medium belongs to it as
   * well, so it goes with the last of them. A row that only says that something was sent does not hold it.
   */
  const holdsMedia = async (agentId, sourceMessageId, exceptId = "") =>
    (await memoriesOfMessage(agentId, sourceMessageId)).some((row) => row.id !== exceptId && !isAttachmentStub(row));

  /**
   * What forgetting this memory would do to the media of its source messages, for the preview. Changes nothing and never rejects.
   * @returns {Promise<{deletes: boolean, kept?: string[], keptUnchecked?: true, unchecked?: true}|null>} null when there is no medium; the fields as in
   *   forgetLinkedMedia.
   */
  async function previewLinkedMedia({ card, agentId }) {
    if (typeof getMediaLifecycle !== "function" || !card || !isCurrentMemoryRow(card)) return null;
    const notChecked = (err) => logger?.warn?.(`memory-ops.forget: linked media not checked for agent '${agentId}': ${describeError(err)}`);
    try {
      const lifecycle = await getMediaLifecycle();
      if (!lifecycle) return null;
      const found = [];
      for (const sourceMessageId of await messagesOf(agentId, card)) {
        const held = await holdsMedia(agentId, sourceMessageId, card.id);
        const media = await lifecycle.mediaOfMessage({ agentId, sourceMessageId }).catch((err) => { notChecked(err); return null; });
        if (!media || media.ids.length + media.queued > 0) found.push({ held, media });
      }
      return found.length === 0 ? null : {
        deletes: found.some(({ held, media }) => !held && media), ...keptMedia(found), ...(found.some(({ held, media }) => !held && !media) ? { unchecked: true } : {}),
      };
    } catch (err) {
      notChecked(err);
      return { deletes: false, unchecked: true };
    }
  }

  /** The media that stay with another memory; `media` is null where they could not be looked up. */
  function keptMedia(outcomes) {
    const held = outcomes.filter((outcome) => outcome.held);
    const known = held.filter(({ media }) => media && media.ids.length + media.queued > 0);
    return { ...(known.length > 0 ? { kept: known.flatMap(({ media }) => media.ids) } : {}), ...(held.some(({ media }) => !media) ? { keptUnchecked: true } : {}) };
  }

  /**
   * Forget the media of the same source message after a text forget, for every way a text is forgotten (`/forget`, `memory_forget`). Runs after
   * the write lock of the text row is released. A failure never undoes or fails the text forget; it is reported, `retry` tells whether the
   * cleanup of the media space tries again, `unchecked` that there may be no medium at all.
   * @returns {Promise<{ok: boolean, deleted: number, taken?: string[], snapshots: object[]|null, retry?: true, unchecked?: true, kept?: string[], keptUnchecked?: true}|null>}
   *   null when there is no medium; `taken` lists the stored media that go with the text, also those a retry still has to finish; `kept` lists the media that stay with another memory of the message (empty while they wait in the queue),
   *   `keptUnchecked` says that such a medium would stay but could not be looked up.
   */
  async function forgetLinkedMedia({ card, agentId, workspaceDir, archiveDir, decidedBy }) {
    if (typeof getMediaLifecycle !== "function" || !card) return null;
    const failed = (err) => {
      logger?.warn?.(`memory-ops.forget: linked media delete failed for agent '${agentId}': ${describeError(err)}`);
      return { ok: false, results: [] };
    };
    const outcomes = [];
    try {
      const lifecycle = await getMediaLifecycle();
      if (!lifecycle) return null;
      const target = { agentId, archiveDir: archiveDir ?? opsContext.archiveDir(), workspaceDir, source: "forget-linked", actor: decidedBy.actor };
      const messages = await messagesOf(agentId, card).catch((err) => {
        failed(err);
        outcomes.push(lifecycle.deferLinked({ ...target, memoryId: card.id }));
        return [];
      });
      for (const sourceMessageId of messages) {
        outcomes.push(await lifecycle.deleteBySourceMessage({ ...target, sourceMessageId, reason: "MemoryOps.forget", snapshots: mediaSnapshots?.() ?? null }).catch(failed));
      }
    } catch (err) {
      outcomes.push(failed(err));
    }
    const open = outcomes.filter((outcome) => !outcome.ok);
    const deleted = outcomes.flatMap((outcome) => outcome.results).filter((row) => row.state === "deleted").length + outcomes.reduce((sum, outcome) => sum + (outcome.dropped ?? 0), 0);
    const kept = keptMedia(outcomes);
    const taken = outcomes.flatMap((outcome) => outcome.results.map((row) => row.id));
    if (open.length === 0 && Object.keys(kept).length === 0 && outcomes.every((outcome) => outcome.results.length + (outcome.dropped ?? 0) === 0)) return null;
    const snapshots = outcomes.flatMap((outcome) => (outcome.snapshots ? [outcome.snapshots] : []));
    return {
      ok: open.length === 0, deleted, snapshots: snapshots.length > 0 ? [...new Set(snapshots.flat())] : null, ...kept,
      ...(taken.length > 0 ? { taken } : {}),
      ...(open.length > 0 && open.every((outcome) => outcome.retry) ? { retry: true } : {}), ...(open.length > 0 && open.every((outcome) => outcome.unchecked) ? { unchecked: true } : {}),
    };
  }

  async function forget(id, p, a) {
    const { agentId, memoryCtx, workspaceDir, archiveDir, decidedBy } = await opsContext.resolve(p, a, { destructive: true });

    let safeId;
    try {
      safeId = safeUuid(id);
    } catch {
      throw memoryOpError("invalid-input", "id must be a valid memory id");
    }

    let card;
    try {
      // Same call show() makes: ACL-filtered (returns null for a denied card).
      card = await memoryDbAdapter.getCard(agentId, safeId, { ctx: memoryCtx });
    } catch (err) {
      logger?.warn?.(`memory-ops.forget: getCard failed for agent '${agentId}'/'${safeId}': ${describeError(err)}`);
      throw memoryOpError("storage", messageForCode("storage"));
    }
    // A "deleted" card must still reach forgetCard below (idempotency +
    // crash-backfill of a half-committed forget). A pending classification
    // blocks recall and sharing but must never prevent a human deletion.
    if (!card || (card.status !== "deleted" && (!isReviewMemory(card) || !isCurrentMemoryRow(card)))) {
      const pendingRetract = sharedOps.resumeRetractAudit({ memoryCtx, workspaceDir, archiveDir, id: safeId });
      if (pendingRetract) {
        if (!pendingRetract.ok) throw memoryOpError("storage", "audit failed");
        return { id: safeId, archived: true, tombstoneId: null, alreadyForgotten: true };
      }
      // Shared copy first, medium second: neither store holds up the other while it cannot be read.
      let unread = null;
      const shared = await sharedOps.findSharedRow({ agentId, memoryCtx, id: safeId }).catch((error) => { unread = error; return null; });
      if (!shared) {
        const mediaResult = card ? null : await forgetMediaRow({ id: safeId, agentId, memoryCtx, workspaceDir, archiveDir, decidedBy });
        if (mediaResult) return mediaResult;
        throw unread ?? memoryOpError("not-found", messageForCode("not-found"));
      }
      if (!isSharer(shared.card, agentId)) throw memoryOpError("denied", "only the sharing agent can retract a shared copy");
      opsContext.assertOpen?.();
      return sharedOps.retractSharedRow({ agentId, memoryCtx, workspaceDir, archiveDir, card: shared.card, reason: "MemoryOps.forget", decidedBy });
    }

    opsContext.assertOpen?.();
    const result = await forgetCard(memoryDbAdapter, agentId, safeId, {
      expectedCard: card,
      lang: "en",
      workspaceDir,
      logger,
      ctx: memoryCtx,
      baseDbPath,
      archiveDir,
      ...decidedBy,
      reason: "MemoryOps.forget",
    });

    // A delete that stands goes on to the media even when its audit line is missing: nothing else would come back for them.
    const linkedMedia = result.ok || result.committed ? await forgetLinkedMedia({ card, agentId, workspaceDir, archiveDir, decidedBy }) : null;
    if (!result.ok) {
      // `media delete --with-text` (lib/media/admin.js) reads `media` off the error: those media are gone although the call fails.
      if (result.committed) throw Object.assign(memoryOpError("storage", "Deletion committed. Audit missing.", { committed: "true" }), linkedMedia ? { media: linkedMedia } : {});
      throw memoryOpError(result.code ?? "storage", messageForCode(result.code ?? "storage"));
    }
    return {
      id: result.id ?? safeId,
      archived: !result.alreadyTombstoned,
      tombstoneId: result.tombstoneId ?? null,
      alreadyForgotten: Boolean(result.alreadyTombstoned),
      ...(linkedMedia ? { media: linkedMedia } : {}),
    };
  }

  async function correct(id, newText, p, a) {
    const { agentId, memoryCtx, workspaceDir, archiveDir, decidedBy } = await opsContext.resolve(p, a, { destructive: true });

    let safeId;
    try {
      safeId = safeUuid(id);
    } catch {
      throw memoryOpError("invalid-input", "id must be a valid memory id");
    }

    const trimmed = typeof newText === "string" ? newText.trim() : "";
    if (trimmed.length < 1 || trimmed.length > MAX_CORRECT_TEXT_LENGTH) {
      throw memoryOpError("invalid-input", `newText must be between 1 and ${MAX_CORRECT_TEXT_LENGTH} characters after trim`);
    }

    let card;
    try {
      // Same call show() makes: ACL-filtered (returns null for a denied card).
      card = await memoryDbAdapter.getCard(agentId, safeId, { ctx: memoryCtx });
    } catch (err) {
      logger?.warn?.(`memory-ops.correct: getCard failed for agent '${agentId}'/'${safeId}': ${describeError(err)}`);
      throw memoryOpError("storage", messageForCode("storage"));
    }
    if (card?.status === "superseded") {
      const retry = mutationAudit(archiveDir, workspaceDir, memoryCtx, "telegram_correct", [safeId, trimmed, ""]).resume();
      if (retry?.ok) return { id: retry.event.newId, archived: true };
      if (retry) throw memoryOpError("storage", "Correction committed. Audit missing.", { committed: "true" });
    }
    // /critical edit uses this authorized correction flow.
    if (!isCurrentMemoryRow(card)) {
      const shared = await requireSharedRow(agentId, safeId, memoryCtx);
      if (!isSharer(shared.card, agentId)) throw memoryOpError("denied", "shared copies are changed through a proposal (memory.propose)");
      opsContext.assertOpen?.();
      const { sharedId } = await sharedOps.refreshShare({ agentId, memoryCtx, workspaceDir, archiveDir, card: shared.card, newText: trimmed, reason: "MemoryOps.correct", decidedBy });
      return { id: sharedId, archived: true };
    }

    opsContext.assertOpen?.();
    const result = await correctCard(memoryDbAdapter, agentId, safeId, trimmed, {
      lang: "en",
      workspaceDir,
      logger,
      ctx: memoryCtx,
      baseDbPath,
      archiveDir,
      ...decidedBy,
      reason: "MemoryOps.correct",
      updateMemory: ({ id: targetId, newContent, card: stored }) => applyCorrection({ agentId, memoryCtx, workspaceDir, id: targetId, newContent, card: stored, decidedBy }),
    });

    if (!result.ok) {
      if (result.committed) throw memoryOpError("storage", result.error, { committed: "true", id: result.newId });
      throw memoryOpError(result.code ?? "storage", messageForCode(result.code ?? "storage"));
    }
    // fix round 1, E1-R8: MemoryCorrectResult.id is the id of the new, live
    // version (correctCard's version-chain update returns it additively as
    // `newId`), not the now-superseded id the caller passed in.
    return { id: result.newId ?? result.id ?? safeId, archived: true };
  }

  /**
   * @param {string} id
   * @param {"workspace"|"user"} target
   * @param {object} p Principal
   * @param {object} a AgentContext
   * @param {{allowSensitive?: boolean}} [opts]
   * @returns {Promise<{sourceId: string, sharedId: string, target: "workspace"|"user"}>} MemoryShareResult
   */
  async function share(id, target, p, a, { allowSensitive = false } = {}) {
    if (target !== "workspace" && target !== "user") {
      throw memoryOpError("invalid-input", "target must be \"workspace\" or \"user\"");
    }

    const { agentId, memoryCtx } = await opsContext.resolve(p, a, { destructive: true, target });

    // Mirrors the adapter's requireWorkspace/requireUser (E1 Task 6): the
    // resolved memory context must actually carry the identity `target`
    // names, not merely a proved principal (which opsContext.resolve already
    // enforced above via its own `target` check).
    if (target === "workspace" && !memoryCtx.workspaceIdentity) {
      throw memoryOpError("denied", "sharing to a workspace requires a workspace-bound principal");
    }
    if (target === "user" && !memoryCtx.userPrincipal) {
      throw memoryOpError("denied", "sharing to a user requires a channel/account-bound authenticated user");
    }

    // Platform property, not data-dependent: answers before any anti-oracle
    // lookup (getCard) or write, so an id that doesn't even exist still gets
    // "unsupported" rather than "not-found" (E4-R2/Task 6).
    const sharedMemorySupport = sharedMemoryPool.support();
    if (!sharedMemorySupport.supported) {
      throw memoryOpError("unsupported", messageForCode("unsupported"), { capability: "shared-memory", reason: sharedMemorySupport.reason });
    }

    let safeId;
    try {
      safeId = safeUuid(id);
    } catch {
      throw memoryOpError("invalid-input", "id must be a valid memory id");
    }

    let card;
    try {
      // Same call show()/forget()/correct() make: ACL-filtered (returns null
      // for a denied card), then the same liveness gate as show() — a
      // superseded/archived/invalidated/expired/already-forgotten source is
      // not-found, same anti-oracle answer shareCard's own "active"-only
      // check does not by itself provide (E1-R6/E1-R7).
      card = await memoryDbAdapter.getCard(agentId, safeId, { ctx: memoryCtx });
    } catch (err) {
      logger?.warn?.(`memory-ops.share: getCard failed for agent '${agentId}'/'${safeId}': ${describeError(err)}`);
      throw memoryOpError("storage", messageForCode("storage"));
    }
    if (!card || !isLive(card)) {
      await requireSharedRow(agentId, safeId, memoryCtx);
      throw memoryOpError("denied", "a shared copy cannot be shared again", { reason: "shared-copy" });
    }

    opsContext.assertOpen?.();
    const result = await shareCard(pool, sharedMemoryPool, embeddings, agentId, safeId, {
      targetScope: target,
      allowSensitiveShare: allowSensitive === true,
      ctx: memoryCtx,
      logger,
    });

    if (!result.ok) {
      throw memoryOpError(result.code ?? "storage", messageForCode(result.code ?? "storage"));
    }
    return { sourceId: safeId, sharedId: result.sharedId, target };
  }

  return { forget, correct, share, forgetLinkedMedia, previewLinkedMedia, memoriesOfMessage, textMemories: { messagesOf, holdsMedia }, shared: sharedOps };
}
