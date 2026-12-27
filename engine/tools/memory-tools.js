/**
 * engine/tools/memory-tools.js
 *
 * The model-facing memory tools — `memory_recall`, `memory_search`,
 * `memory_expand`, `memory_store`, `memory_forget` and `knowledge_update` (was
 * index.js:7672-8514, the body of the factory the OpenClaw host is
 * handed by `registerTool`).
 *
 * Pure engine: the factory never touches the OpenClaw plugin surface. Its only host
 * contact is the per-call tool context OpenClaw passes in, which arrives as
 * the arrow's `toolCtx` parameter (`workspaceDir`, `workspaceKey`, the agent
 * binding) and is handed straight to `resolveToolMemoryRequestContext`.
 * Everything else is destructured once, at construction time, from the engine
 * context.
 *
 * The destructive-op gate (`security.allowModelDestructiveMemoryOps`)
 * controls access to model-facing mutations.
 */

import { synthesisSensitivity } from "../../lib/memory-merge-safety.js";
import { classifySensitivityByRules } from "../../lib/sensitivity.js";
import { canUseForAutomation, isConfirmedValue, isReviewMemory, isSuppressedType } from "../../lib/critical-review.js";
import { buildContextPolicy, chatContextFromSessionKey, contextAllows, effectiveSensitivity, isSubagentCompletionTurn, originRelation, resolveContextWeightingConfig, verifyOwnerDirectChat } from "../../lib/recall-context.js";
import { createHash, randomUUID } from "node:crypto";
import { diff } from "node:util";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { applyAuthoritativeSupersession, recordRenderedSupersession } from "../../lib/supersession-recall.js";
import { hasLinkMark } from "../../lib/relevant-memory-context.js";
import { CRITICAL_TYPES, checkAccess } from "../../lib/acl-middleware.js";
import { categorizeMemoryWithReason, MEMORY_CATEGORIES, MEMORY_ORIGINS, MEMORY_SCOPES } from "../../lib/categorize.js";
import { serializeEmotionalValence } from "../../lib/emotion.js";
import { decideEpistemicStatusForCapture } from "../../lib/epistemic-capture.js";
import { readSourceMemoryIds, stripFrontmatter, withFrontmatter } from "../../lib/frontmatter.js";
import { memoryDay } from "../../lib/db-adapter.js";
import { validateMemoryText, validateSearchQuery } from "../../lib/input-limits.js";
import { checkMaxPromotions, prepareKnowledgeCommit, finishKnowledgeCommit } from "../../lib/jobs/schicht15-tracker.js";
import { DEFAULT_MEMORY_DISPLAY_CHARS } from "../../lib/inject-budget.js";
import { selectQueryMatchedExcerpt } from "../../lib/knowledge-lexical.js";
import { isUserBoundKnowledgeSource, selectStalePendingKeys } from "../../lib/knowledge-pending-prune.js";
import {
  assessKnowledgeResult,
  assessCompactionResult,
  fitKnowledgeBatchSize,
  dropIncompleteTail,
  knowledgeCompactionLimits,
  knowledgeEntryLine,
  planKnowledgeBatch,
  resolveKnowledgeUpdateMaxTokens,
  verifyIntegratedMemories,
} from "../../lib/knowledge-update-budget.js";
import { liveKnowledgeBudget } from "../config/live-config.js";
import { alreadyPromoted, markKnowledgePendingVerifyFailures } from "../knowledge/knowledge-pending.js";
import { completeKnowledgeUpdate } from "../knowledge/knowledge-completion.js";
import { applyDynamicsDefaults, createRetrievalLedgerEntry } from "../../lib/memory-dynamics.js";
import { computeMemoryImportance, shouldPromoteMemory } from "../../lib/memory-fact-quality.js";
import { hasMeaningfulDifference, validateMergedTextPreservesFacts } from "../../lib/memory-merge-safety.js";
import { resolveToolMemoryRequestContext } from "../../lib/memory-request-context.js";
import { addTraceStoreDecision, createRecallDecisionTrace, summarizeTrace, textPreview } from "../../lib/recall-decision-trace.js";
import { createRecallPhaseTimer } from "../../lib/recall-phase-timer.js";
import { isCurrentMemoryRow, isRecallEntryLive, keepRowOfId } from "../../lib/recall-pipeline.js";
import { tryAcquireOwnedLock } from "../../lib/registry-lock.js";
import { withAccessReadDbs } from "../../lib/shared-memory.js";
import { resolveInside, safeUuid, safeUuidList, selectSafeUuids } from "../../lib/sql-safety.js";
import { archiveCard, linkedMediaNote, linkedMediaPreviewNote, namesCard } from "../../lib/telegram-commands/memory-edit.js";
import { findOwnSharedCopies, sharedCopiesNote } from "../../lib/telegram-commands/memory-query.js";
import { generateSummary as libGenerateSummary, sliceUtf16Safe } from "../../lib/text-utils.js";
import { withMemoryWriteLock, storeRequestKey, withStorePreparation, insertMemoryOnce, pendingInsert } from "../../lib/memory-write-lock.js";
import { findBlockingTombstoneForCapture } from "../../lib/tombstone.js";
import { combineValidTimeForMerge, hasDisjointValidityWindows, normalizeCapturedTimestamp, normalizeCapturedValidityWindow, validateValidTimeInputFields } from "../../lib/valid-time.js";
import { guardWorkspaceTools } from "../../lib/workspace-policy-guard.js";
import { describeError, describeText } from "../../lib/log-redact.js";
import { prepareEmbeddingText } from "../../lib/embedding-text.js";
import { writeFileAtomicSync } from "../../lib/atomic-file.js";
import { withTimeout, waitForTimeoutSettlement } from "../../lib/with-timeout.js";
import { quoteReviewText } from "./model-review.js";
import { createMemoryExpandTool } from "./memory-expand.js";
import { formatToolMemoryBody, formatToolMemoryHeader, toolQuoteOwners } from "./memory-tool-output.js";
import { decisionFilterFor } from "../../lib/decision-recall-filter.js";

// Bind the preview to the actual record, including confidentiality and scope.
// Access statistics can legitimately change during human review.
function forgetRevision(row) {
  const values = [
    row.id, row.text, row.summary, row.createdAt, row.updatedAt, row.status, row.epistemicStatus, row.type, row.confirmed,
    row.agentId, row.storedBy, row.scope, row.workspaceId, row.workspaceKey, row.ownerUserId,
    row.origin, row.sessionKey, row.sensitivity, row.validFrom, row.validUntil, row.expiresAt, row.previousVersion,
  ];
  return createHash("sha256").update(JSON.stringify(values, (_k, v) => typeof v === "bigint" ? String(v) : v)).digest("hex");
}

function ownerContext(ctx, memoryCtx) {
  return {
    agentId: memoryCtx.agentId, sessionKey: memoryCtx.sessionKey, memoryCtx,
    owners: ctx.cfg?.recall?.contextWeighting?.owners,
    hostConfig: typeof ctx.host.config === "function" ? ctx.host.config() : null,
  };
}

function forgetAccess(ctx, memoryCtx, forgetBackgroundTurn = false) {
  const owner = ownerContext(ctx, memoryCtx);
  const args = { ...owner, sensitivityStore: ctx.sensitivityStore, backgroundTurn: forgetBackgroundTurn };
  const activePolicy = buildContextPolicy({ ...args, contextWeightingCfg: ctx.contextWeightingCfg })
    || buildContextPolicy({ ...args, contextWeightingCfg: resolveContextWeightingConfig({ enabled: true }) });
  const forgetPolicy = activePolicy ? { ...activePolicy, enqueueClassification: null } : null;
  const forgetOwnerDirect = forgetPolicy && verifyOwnerDirectChat({ ...owner, backgroundTurn: forgetBackgroundTurn }) === true;
  const callerIsGroupOrChannel = memoryCtx.chatKind === "group"
    || memoryCtx.chatKind === "channel"
    || forgetPolicy?.request?.kind === "group"
    || forgetPolicy?.request?.kind === "channel";
  const cardAllowedForForget = (card) => {
    if (!card || (card.status !== "deleted" && (!isReviewMemory(card) || !isCurrentMemoryRow(card)))) return false;
    if (!checkAccess(memoryCtx, card).allowed) return false;
    const cardChat = chatContextFromSessionKey(card.sessionKey);
    const cardOrigin = String(card.origin || "").trim().toLowerCase();
    if (callerIsGroupOrChannel && (cardChat.kind === "direct" || (!cardChat.chatKey && cardOrigin === "dm"))) {
      return false;
    }
    if (forgetPolicy) {
      const relation = originRelation(card, forgetPolicy.request);
      if (relation === "sameChat") return true;
      // Foreign-chat records require both recall confidentiality clearance
      // and a verified owner direct chat; groups/channels/non-owners and
      // foreign private DMs are never cross-deletable.
      if (callerIsGroupOrChannel || !forgetOwnerDirect || relation === "foreignDirect") {
        return false;
      }
      return contextAllows(card, forgetPolicy);
    }
    // Sessionless caller context fails closed on chat-bound and legacy DM records.
    if (cardChat.chatKey || cardOrigin === "dm") return false;
    return true;
  };
  return { forgetPolicy, cardAllowedForForget };
}

/** Filter deterministic exclusions before limiting the search in either store path. */
export async function selectStoreMergeCandidate(db, vector, low, high, page, visible, ctx, text, trace, logger) {
  let rejected;
  const eligible = hit => {
    if (!visible(hit, ctx, true)) return false;
    const reason = hasDisjointValidityWindows(hit.entry, ctx.storeTarget) ? "disjoint validity windows"
      : hasMeaningfulDifference(hit.entry.text, text) ? "meaningful difference" : "";
    if (reason && !rejected) {
      rejected = { entry: hit.entry, reason };
      addTraceStoreDecision(trace, { action: "merge_candidate", memoryId: hit.entry.id, reason: "candidate checked" });
      addTraceStoreDecision(trace, { action: "merge_aborted", memoryId: hit.entry.id, reason });
    }
    return !reason;
  };
  const best = await db.findMergeCandidate(vector, low, high, eligible, page);
  if (best && eligible(best)) return best;
  if (rejected?.reason === "meaningful difference") {
    logger.warn("[memory-merge-safety] merge candidate has meaningful difference; storing separately: new "
      + describeText(text) + " vs existing " + describeText(rejected.entry.text));
  }
  return null;
}

async function commitForget(ctx, memoryCtx, db, selected, via, policy, allowed, authorize) {
  const id = safeUuid(selected.id);
  const expected = forgetRevision(selected);
  try {
    return await withMemoryWriteLock([db.writeKey?.(id) || id], async () => {
      const card = await db.getById(id);
      if (!allowed(card) || forgetRevision(card) !== expected
          || (authorize && isSuppressedType(card.type, ctx.cfg.criticalPush?.hideTypes))) throw new Error("Memory changed");
      authorize?.();
      return forgetLocked(ctx, memoryCtx, db, card, via, policy);
    });
  } catch (error) {
    // The delete can still land after its timeout, or stand without its audit line; the media go with it then. A delete that failed is logged where it
    // settles. Not awaited: the store lease of the caller is still held here.
    const media = () => forgetLinkedMediaOf(ctx, memoryCtx, selected);
    if (error?.committed) void media();
    error?.tombstoneSettlement?.then(media, (late) => (late?.committed ? media() : undefined));
    throw error;
  }
}

/** The media of the forgotten message, as `/forget` deletes them: outside the write lock and the store lease. Never rejects. */
async function forgetLinkedMediaOf(ctx, { agentId, workspaceDir, userPrincipal }, card) {
  return ctx.forgetLinkedMedia?.({ card, agentId, workspaceDir, decidedBy: { actor: userPrincipal || "memory_forget" } });
}

/** What the reply says about shared copies that outlive the forgotten memory. Never stops the forget. */
async function sharedCopiesLeft(ctx, memoryCtx, db, id, locale) {
  if (!ctx.sharedMemoryPool) return "";
  let copies = null;
  try {
    copies = await findOwnSharedCopies({
      sharedPool: ctx.sharedMemoryPool, agent: memoryCtx.agentId, id, readRow: (previous) => db.getById(previous), ctx: { ...memoryCtx, logger: ctx.host.logger },
    });
  } catch (error) {
    ctx.host.logger.warn(`memory-lancedb-namespaced: shared copies not checked agent=${memoryCtx.agentId} memory=${id}: ${describeError(error)}`);
  }
  return sharedCopiesNote(copies, "forget", locale);
}

const joinNotes = (...notes) => notes.filter(Boolean).join("\n");

async function forgetLocked(ctx, memoryCtx, db, card, via, policy) {
  const { agentId, workspaceDir } = memoryCtx;
  const deleted = card.status === "deleted";
  const archivePath = deleted ? "" : archiveCard(card, agentId);
  const outcome = await ctx.tombstoneMemoryWithAudit({
    db, card, agentId, workspaceDir, baseDbPath: ctx.baseDbPath,
    source: "memory_forget", via, archivePath,
    actorPrincipal: memoryCtx.userPrincipal || "", chatKind: policy?.request?.kind || memoryCtx.chatKind || "unknown",
  });
  if (outcome?.notFound) throw new Error("Memory unavailable");
  if (via === "id") return `Memory ${card.id} forgotten (tombstoned).`;
  return deleted ? `Forgotten (audit recovered for ${card.id}).` : `Forgotten: ${card.id} (tombstoned).`;
}

/** The table order changes with every update of a row, even one that no source depends on. */
const knowledgeSourceHash = texts => knowledgeDigest(texts.toSorted((a, b) => (a.id < b.id ? -1 : 1)));

async function loadKnowledgeSources(ctx, memoryCtx, workspaceKey, db, agentPending) {
  const { host } = ctx;
  const { agentId, workspaceDir } = memoryCtx;
  const pendingIds = agentPending.map(p => p.memoryId);
  if (!pendingIds.length) return { texts: [], staleKeys: [] };
  try {
    if (await db.init() === false) return { texts: [], staleKeys: [], unavailable: true };
    const byId = new Map(), queriedIds = [];
    for (let i = 0; i < pendingIds.length; i += 100) {
      const chunk = pendingIds.slice(i, i + 100);
      const inList = safeUuidList(chunk, 100);
      if (inList === null) continue;
      const pendingQuery = db.table.query().where(`id IN (${inList})`).toArray();
      const found = typeof db._read === "function"
        ? await db._read(pendingQuery, `knowledge_update.pending:${agentId}`)
        : await withTimeout(pendingQuery, 30_000, `knowledge_update.pending:${agentId}`);
      for (const row of found) keepRowOfId(byId, row);
      queriedIds.push(...selectSafeUuids(chunk, 100));
    }
    const rows = [...byId.values()];
    const keyById = new Map(agentPending.map(p => [p.memoryId, p.key]));
    const staleKeys = selectStalePendingKeys({ pending: agentPending, rows, queriedIds, sensitivityStore: ctx.sensitivityStore });
    const stale = new Set(staleKeys);
    const now = Date.now();
    // Only a memory whose verdict was lost is confidential here and not stale: it stays queued until it is judged again.
    const withheld = new Set(rows.filter(r => keyById.has(r.id) && !stale.has(keyById.get(r.id))
      && effectiveSensitivity(r, (...args) => ctx.sensitivityStore?.lookup(...args)).sensitivity === "confidential").map(r => r.id));
    for (const row of rows) if (withheld.has(row.id)) ctx.sensitivityStore?.enqueue(row, agentId);
    const texts = rows
      .filter(r => keyById.has(r.id) && !stale.has(keyById.get(r.id)) && !withheld.has(r.id)
        && canUseForAutomation(r) && !isSuppressedType(r.type, ctx.cfg?.criticalPush?.hideTypes)
        && isRecallEntryLive(r, now) && checkAccess(memoryCtx, r).allowed)
      .map(r => ({ id: r.id, text: r.text, category: r.category || "fact", scope: r.scope || "agent-private", importance: r.importance ?? 0.5, pendingKey: keyById.get(r.id), revision: forgetRevision(r) }))
      .filter(m => {
        if (!alreadyPromoted(workspaceDir, workspaceKey, agentId, m.id, m)) return true;
        // A retry or interrupted cleanup can leave an already integrated
        // row pending. Include it in the existing locked cleanup, even alone.
        staleKeys.push(m.pendingKey);
        return false;
      });
    return { texts, staleKeys };
  } catch (err) {
    await waitForTimeoutSettlement(err);
    host.logger.warn(`memory-lancedb-namespaced: knowledge_update DB fetch failed (agent=${agentId})`);
    return { texts: [], staleKeys: [], unavailable: true };
  }
}

async function commitKnowledge(ctx, memoryCtx, draft, needsApproval) {
  const { host, removeKnowledgePending } = ctx;
  const { workspaceDir, agentId } = memoryCtx;
  const { verified, missing, staleKeys, finalContent, runStartedAt } = draft;
  const memDir = resolveInside(workspaceDir, "memory");
  const knowledgePath = resolveInside(workspaceDir, "memory", "KNOWLEDGE.md");
  // Atomic write
  if (!existsSync(memDir)) mkdirSync(memDir, { recursive: true });
  const before = knowledgeDigest(draft.initialFile);
  const after = knowledgeDigest(finalContent);
  if (knowledgeDigest(existsSync(knowledgePath) ? readFileSync(knowledgePath, "utf8") : null) !== before) {
    throw new Error("Knowledge file changed");
  }
  await prepareKnowledgeCommit(workspaceDir, workspaceDir, agentId, verified, runStartedAt, before, after);
  try {
    // The intent can wait behind another run-state writer. Recheck after it settles.
    if (knowledgeDigest(existsSync(knowledgePath) ? readFileSync(knowledgePath, "utf8") : null) !== before) {
      throw new Error("Knowledge file changed");
    }
    writeFileAtomicSync(knowledgePath, finalContent);
  } catch (err) {
    const currentDigest = knowledgeDigest(existsSync(knowledgePath) ? readFileSync(knowledgePath, "utf8") : null);
    if (currentDigest !== after) {
      await finishKnowledgeCommit(workspaceDir, workspaceDir, agentId, before, { at: runStartedAt, before, after });
    }
    throw err;
  }
  if (knowledgeDigest(readFileSync(knowledgePath, "utf8")) !== after) throw new Error("Knowledge publication changed");
  await finishKnowledgeCommit(workspaceDir, workspaceDir, agentId, after);

  // Pending cleanup: under the KNOWLEDGE lock, briefly re-lock pending,
  // re-read current state, and subtract only successfully integrated keys.
  removeKnowledgePending(workspaceDir, [...(needsApproval ? staleKeys : []), ...verified.map(m => m.pendingKey).filter(Boolean)]);

  // Cards the body does not show stay queued; after three misses they
  // leave the queue unstamped so one undigestible card cannot cost
  // tokens every night.
  let droppedCount = 0;
  if (!needsApproval && missing.length > 0) {
    const { dropped } = markKnowledgePendingVerifyFailures(workspaceDir, missing.map(m => m.pendingKey).filter(Boolean));
    droppedCount = dropped.length;
    // Ids only (no texts), so a dropped card stays findable.
    const droppedIds = missing.filter(m => dropped.includes(m.pendingKey)).map(m => m.id);
    if (droppedIds.length > 0) host.logger.warn(`memory-lancedb-namespaced: knowledge_update — nach wiederholten Fehlversuchen aus der Warteschlange genommen, nicht uebernommen: ${droppedIds.join(", ")}`);
  }

  const lineCount = finalContent.split("\n").length;
  host.logger.info(`memory-lancedb-namespaced: knowledge_update erfolgreich (agent=${agentId}, promoted=${verified.length})`);
  if (!needsApproval && missing.length > 0) {
    host.logger.warn(`memory-lancedb-namespaced: knowledge_update — ${missing.length} Erinnerungen nicht im Koerper gefunden (agent=${agentId}), ${droppedCount} nach wiederholten Fehlversuchen entfernt`);
  }
  const missingNote = missing.length > 0 ? `, ${missing.length} not found in body (kept pending)` : "";
  return `KNOWLEDGE.md updated (${verified.length} memories integrated${missingNote}, ${lineCount} lines total).`;
}

// Show exactly the changed lines of a long document without repeating every
// unrelated fact. Limit line counts before running the diff algorithm.
function knowledgePreview(draft, de) {
  const before = draft.initialFile ?? "";
  const after = draft.finalContent;
  const lines = [de
    ? `KNOWLEDGE.md ersetzen, ${draft.verified.length} Erinnerungen übernehmen und ${draft.staleKeys.length} veraltete Einträge aus der Warteschlange entfernen.`
    : `Replace KNOWLEDGE.md, promote ${draft.verified.length} memories and remove ${draft.staleKeys.length} stale queue entries.`];
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  if (before.length + after.length > 1200 && oldLines.length + newLines.length <= 3000) {
    let oldNo = 0;
    let newNo = 0;
    for (const [change, value] of diff(newLines, oldLines)) {
      if (change <= 0) oldNo++;
      if (change >= 0) newNo++;
      if (change) lines.push(`${change > 0 ? "+" + newNo : "-" + oldNo} ${quoteReviewText(value)}`);
    }
  } else {
    lines.push((de ? "Bisher " : "Before ") + quoteReviewText(before));
    lines.push((de ? "Neu " : "After ") + quoteReviewText(after));
  }
  return lines.join("\n");
}

// Persist the proposed file and source fingerprints only. The prior file
// and the source cards for the diff come from a fresh authorized read.
function knowledgeDigest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Revalidate and preview, or commit exactly the reviewed change. The live
 * command registration owns all capabilities, even if the tool's registration
 * has already closed. The shared proposal holds data only.
 * @param {object} ctx Live engine tool context.
 * @param {object} memoryCtx Verified command context.
 * @param {object} draft Proposal snapshot.
 * @param {Function|null} authorize One-use, fail-closed approval audit before mutation.
 * @param {boolean} de Render the human response in German.
 * @returns {Promise<string|null>} Preview, outcome, or null if no longer valid.
 */
export async function reviewModelOperation(ctx, memoryCtx, draft, authorize, de = false) {
  const { agentId, workspaceDir } = memoryCtx;
  const { pool } = ctx;
  if (draft.tool === "memory_forget") {
    const locale = { lang: de ? "de" : "en" };
    let forgotten = null;
    let previewed = null;
    const reply = await pool[authorize ? "withWriteDb" : "withAuthoritativeReadDb"](agentId, async (db) => {
      if (await db.init() === false) return null;
      const current = await db.getById(safeUuid(draft.memoryId));
      const { forgetPolicy, cardAllowedForForget } = forgetAccess(ctx, memoryCtx);
      if (!cardAllowedForForget(current) || forgetRevision(current) !== draft.revision
          || isSuppressedType(current.type, ctx.cfg.criticalPush?.hideTypes)) return null;
      if (!authorize) {
        const text = current.text?.trim() ? current.text : current.summary;
        if (current.status === "deleted") return de
          ? `Löschprotokoll für ${draft.memoryId} ergänzen.` : `Repair the deletion audit for ${draft.memoryId}.`;
        const title = de ? `Erinnerung ${draft.memoryId} archivieren und ausblenden. Der Text kann erneut gespeichert werden.`
          : `Archive and hide memory ${draft.memoryId}. The text may be stored again.`;
        previewed = current;
        // The preview is shown as a code block, where the backticks would stay visible.
        return text ? joinNotes(title, quoteReviewText(text), (await sharedCopiesLeft(ctx, memoryCtx, db, current.id, locale)).replaceAll("`", "")) : null;
      }
      const result = await commitForget(ctx, memoryCtx, db, current, draft.via, forgetPolicy, cardAllowedForForget, authorize);
      forgotten = current;
      const done = !de ? result : current.status === "deleted" ? "Löschprotokoll ergänzt." : "Erinnerung archiviert und ausgeblendet.";
      return joinNotes(done, await sharedCopiesLeft(ctx, memoryCtx, db, current.id, locale));
    });
    // Outside the lease of the store, which the look at the other memories of the message takes again.
    if (previewed && reply) return joinNotes(reply, linkedMediaPreviewNote(await ctx.previewLinkedMedia?.({ card: previewed, agentId }), locale).replaceAll("`", ""));
    return forgotten ? joinNotes(reply, linkedMediaNote(await forgetLinkedMediaOf(ctx, memoryCtx, forgotten), locale)) : reply;
  }
  if (draft.tool !== "knowledge_update" || !ctx.schicht15Enabled || !ctx.schicht15LlmCfg
      || verifyOwnerDirectChat(ownerContext(ctx, memoryCtx)) !== true) return null;
  return pool.withAuthoritativeReadDb(agentId, async (reader) => {
    const lock = tryAcquireOwnedLock(resolveInside(workspaceDir, ".adaptive-learning", ctx.KNOWLEDGE_LOCK_FILE), { staleMs: 15 * 60 * 1000 });
    if (!lock) throw new Error("Knowledge review busy");
    try {
      const latest = ctx.readKnowledgePendingSnapshot(workspaceDir, { readOnly: true }).pending.filter(p => p.sourceAgent === agentId);
      if (knowledgeDigest(latest) !== draft.pendingHash) return null;
      return await withMemoryWriteLock(latest.map(p => reader.writeKey?.(p.memoryId) || p.memoryId), async () => {
        const fresh = await loadKnowledgeSources(ctx, memoryCtx, workspaceDir, reader, latest);
        if (fresh.unavailable) throw new Error("Knowledge sources unavailable");
        const path = resolveInside(workspaceDir, "memory", "KNOWLEDGE.md");
        const initialFile = existsSync(path) ? readFileSync(path, "utf8") : null;
        if (JSON.stringify(fresh.staleKeys.toSorted()) !== JSON.stringify(draft.staleKeys.toSorted())
            || knowledgeSourceHash(fresh.texts) !== draft.sourceHash
            || knowledgeDigest(initialFile) !== draft.fileHash) return null;
        const verified = draft.verifiedIds.map(id => fresh.texts.find(row => row.id === id));
        if (verified.some(row => !row)) return null;
        draft = { ...draft, verified, initialFile, missing: Array(draft.missingCount) };
        if (!authorize) return knowledgePreview(draft, de);
        const max = ctx.experienceGate?.value(agentId, "schicht15.maxPromotionsPerRun", ctx.schicht15MaxPromotions) ?? ctx.schicht15MaxPromotions;
        const limit = checkMaxPromotions(workspaceDir, workspaceDir, agentId, max);
        if (max > 0 && (!limit.allowed || limit.current + draft.verified.length > max)) return null;
        authorize();
        await finishKnowledgeCommit(workspaceDir, workspaceDir, agentId, knowledgeDigest(initialFile));
        const result = await commitKnowledge(ctx, memoryCtx, draft, true);
        return de ? `KNOWLEDGE.md aktualisiert und ${draft.verified.length} Erinnerungen übernommen.` : result;
      });
    } finally {
      lock.release();
    }
  });
}

/**
 * Build the OpenClaw tool factory from an already-resolved engine context.
 * The returned function is what the host's `registerTool` invokes once per agent
 * tool context; the OpenClaw registration itself lives in
 * `adapter/openclaw/register-tools.js`.
 *
 * @param {Record<string, any>} ctx Engine context; see the destructuring below.
 * @returns {(toolCtx: Record<string, any>) => object[]} The per-context tool list factory.
 */
export function createMemoryTools(ctx) {
  const {
    KNOWLEDGE_LOCK_FILE,
    TTL_MAP,
    adaptiveBudgetCfg,
    appendConflictLog,
    appendCurationLog,
    baseDbPath,
    callLlm,
    callMergeCheck,
    candidateTopK,
    candidateVisibleForStore,
    canonicalEnabled,
    canonicalMaxItems,
    canonicalMinScore,
    cfg,
    classifyEmotionForStore,
    dbg,
    dedupEnabled,
    dedupJaccard,
    duplicateThreshold,
    durableMergeEpistemicMetadata,
    durableMergeLineage,
    durableMergeWriteKey,
    embeddingCleanTextCfg,
    embeddings,
    emotionIntensityHalfLifeFactor,
    emotionalPool,
    epistemicCutoffBoot,
    findSafeDuplicateForValidity,
    flashbulbEncodingEnabled,
    forgetThreshold,
    formatKnownValidityLabel,
    generateSummary,
    getNeoStore,
    createOwnerBoundNeoStore,
    scheduleUserLedger,
    halfLifeOverrides,
    host,
    makeQuerySummarizer,
    maxPromptMemories,
    memoryWorkspaceAliases,
    mergingAutoApply,
    mergingEnabled,
    mergingLlmCfg,
    mergingThreshold,
    namespaceLayout,
    normalizeBoundedRecallInteger,
    normalizedLlmErrorClass,
    pool,
    queryRefinerEnabled,
    readKnowledgePendingSnapshot,
    recallMinScore,
    recallQueryLlmCfg,
    rerankCandidates,
    reranker,
    rerankerCfg,
    resolveRuntimeRecallBudget,
    resolveStoreScopeAccess,
    runMergedNamespaceRecall,
    runtimeScheduler,
    schicht15Enabled,
    schicht15LlmCfg,
    schicht15MaxPromotions,
    schicht15MinImportance,
    sharedMemoryPool,
    softBudgetFallback,
    softBudgetMs,
    summaryMaxWords,
    traceCfg,
    traceEnabled,
    trackKnowledgePending,
    withDurableMerge,
    workspacePolicyGuard,
    // 7.21.2: Herkunftsgewichtung (optional, ältere Kontexte ohne sie).
    contextWeightingCfg = null,
    sensitivityStore = null,
  } = ctx;
  const experienceGate = ctx.experienceGate ?? null;
  const decisionFilter = ctx.decisionFilter ?? null;

  return (toolCtx) => {
    const memoryCtx = resolveToolMemoryRequestContext(toolCtx, { workspaceAliases: memoryWorkspaceAliases });
    const agentId = memoryCtx.agentId;
    const ownerChatContext = () => ownerContext(ctx, memoryCtx);
    const requestContextPolicy = () => buildContextPolicy({
      ...ownerChatContext(),
      contextWeightingCfg,
      sensitivityStore,
      memoryCtx,
      // Only explicit turn provenance can exempt a senderless owner DM.
      backgroundTurn: !toolCtx?.requesterSenderId && !toolCtx?.nativeChannelId && isSubagentCompletionTurn(toolCtx),
    });
    const modelDestructiveToolsAllowed = () => (cfg.security?.allowModelDestructiveMemoryOps !== false);
    const requireReview = cfg.security?.requireModelDestructiveConfirmation !== false;
    const propose = (options) => ctx.modelReview?.propose({ memoryCtx, ...options }, ctx.reviewButtons?.pushModel)
      ?? { content: [{ type: "text", text: "Human review unavailable. No change made." }] };
    const blockModelDestructiveTool = (toolName) => ({
      content: [{
        type: "text",
        text: `${toolName} is disabled unless security.allowModelDestructiveMemoryOps=true because model-facing tool calls do not carry a user-bound authorization context.`,
      }],
    });

    const recallTool = {
        name: "memory_recall",
        label: "Memory Recall",
        description: "Search through long-term memories. Use when you need context about user preferences, past decisions, or previously discussed topics.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "What to search for in memory" },
            limit: { type: "number", description: "Max results (default 5)" },
            full_text: { type: "boolean", description: "Return full text instead of summary (default false)" },
            validAt: { type: "string", description: "Optional: restrict recall to facts valid at this specific point in time (ISO date, e.g. '2025-06-01') when the user asks about a dated state explicitly ('where did he work in 2025', 'what was true as of last year'). Requires an actual date or a date you can resolve with certainty from context; omit it rather than guessing for vague phrases such as 'a while ago'. When omitted, recall is not Valid-Time-filtered: historical rows may be returned and known validity bounds are labeled in the output." },
          },
          required: ["query"],
        },
        async execute(_toolCallId, params) {
          try {
            const validTimeValidation = validateValidTimeInputFields(params, ["validAt"]);
            if (!validTimeValidation.ok) {
              return { content: [{ type: "text", text: `Memory recall rejected: ${validTimeValidation.error}` }] };
            }
            return await withAccessReadDbs(
              pool,
              sharedMemoryPool,
              agentId,
              { ...memoryCtx, logger: host.logger },
              async (readDbs) => {
            const limit = normalizeBoundedRecallInteger(params.limit, maxPromptMemories, 1, 100);
            const recallBudget = resolveRuntimeRecallBudget(params.query, limit, adaptiveBudgetCfg);
            const assocCfg = cfg?.continuityEngine?.associativeRecall || {};
            const initializedReadDbs = [];
            for (const entry of readDbs) {
              const initialized = await entry.db.init();
              if (initialized !== false && entry.db.table) initializedReadDbs.push(entry);
            }
            readDbs = initializedReadDbs;
            // v5.4.0 — Graph-Edges für assoziativen Spread laden
            let graphEdges = [];
            try {
              const neoStore = getNeoStore(toolCtx, {});
              graphEdges = neoStore.readGraphEdges(5_000, memoryCtx);
            } catch (_e) { dbg(_e); }
            // v1.9.0 — komplette Pipeline aus shared module
            const trace = traceEnabled
              ? createRecallDecisionTrace({
                  query: params.query,
                  mode: "recall",
                  maxTextPreviewChars: traceCfg.maxTextPreviewChars ?? 160,
                  maxCandidates: traceCfg.maxCandidates ?? 50,
                })
              : undefined;
            const phaseTimer = createRecallPhaseTimer({
              softBudgetMs,
              hardTimeoutMs: runtimeScheduler.config.recallTimeoutMs,
              logger: host.logger,
            });
            const _recallBaseParams = {
              query: params.query,
              timeZone: cfg.timezone,
              // Phase 2 — Bi-Temporal Memory (§5d). Caller-supplied only,
              // never inferred/defaulted to "now" — an unparseable or
              // omitted value normalizes to 0, mapped to null so the
              // pipeline applies zero temporal filtering by default.
              validAt: (() => {
                const v = normalizeCapturedTimestamp(params.validAt);
                return v === 0 ? null : v;
              })(),
              phaseTimer,
              softBudgetFallback,
              embeddings,
              workspaceDir: toolCtx?.workspaceDir,
              topN: limit,
              budget: recallBudget,
              adaptiveBudget: adaptiveBudgetCfg,
              recallMinScore,
              dedupEnabled,
              dedupJaccard,
              canonicalEnabled,
              canonicalMinScore,
              canonicalMaxItems,
              reranker,
              rerankCandidates,
              candidateTopK,
              rerankerTimeoutMs: rerankerCfg.timeoutMs ?? 5000,
              rerankerFallbackOnError: rerankerCfg.fallbackOnError !== false,
              rerankerGroupHeader: rerankerCfg.groupHeader,
              summaryMaxWords,
              querySummarizer: makeQuerySummarizer(
                (experienceGate ? experienceGate.enabled(agentId, "merging", mergingEnabled) : mergingEnabled) ? recallQueryLlmCfg : null,
                host.logger,
                agentId,
                { agentId },
              ),
              logger: host.logger,
              emotionalState: emotionalPool.get(agentId),
              graphEdges,
              associativeEnabled: true,
              graphConfig: {
                graphHydrationRelevanceThreshold: assocCfg.graphHydrationRelevanceThreshold ?? 0.25,
                graphIndex: { enabled: assocCfg.graphIndex?.enabled !== false },
              },
              workspaceKey: toolCtx?.workspaceKey || toolCtx?.workspaceDir || null,
              agentId,
              memoryCtx,
              queryRefinerEnabled,
              // 7.26.0: Erlebnis-Stufe wirkt auch auf den manuellen Abruf.
              experienceGate,
              // 7.26.2: nur mit recall.decisionFilter.tool=true (Standard false).
              decisionFilter: decisionFilterFor({ recallCfg: cfg.recall, experienceGate, agentId, runtime: decisionFilter, surface: "tool" }),
              decisionTrace: trace,
              // 7.21.2: dieselbe Herkunftsgewichtung wie der Auto-Recall, wenn
              // das Werkzeug in einem erkennbaren Chat aufgerufen wird.
              contextPolicy: requestContextPolicy(),
              scopeDisambiguation: cfg.recall?.scopeDisambiguation,
              createOwnerBoundNeoStore,
              scheduleUserLedger,
              retrievalLogger: (ledgerInfo) => {
                try {
                  const neoStore = getNeoStore(toolCtx, {});
                  neoStore.appendRetrievalLedger([createRetrievalLedgerEntry({
                    ...ledgerInfo,
                    sessionId: memoryCtx?.sessionId || memoryCtx?.sessionKey,
                    timestamp: Date.now(),
                  })]);
                } catch (_e) { dbg(_e); }
              },
            };
            const { canonical: canonicalHits, memories: ordered, trace: returnedTrace, degraded } = await runMergedNamespaceRecall(
              readDbs,
              _recallBaseParams,
              trace,
              phaseTimer,
              { strictReadErrors: namespaceLayout.recallReadNamespaces.length > 1 },
            );
            const omitted = degraded?.reason === "embedding-unavailable"
              ? "Memory recall incomplete: an embedding provider did not answer in time, so some memories were not searched." : "";
            if (ordered.length === 0 && canonicalHits.length === 0) {
              return { content: [{ type: "text", text: omitted ? `${omitted} Nothing found in the rest; this does not mean that no memory exists.` : "No relevant memories found." }] };
            }

            const fullText = params.full_text === true;
            const lines = omitted ? [omitted] : [];
            for (const c of canonicalHits) {
              const head = sliceUtf16Safe(c.heading.replace(/\s+/g, " "), 0, 80);
              const body = fullText ? c.text.trim() : c.excerpt ?? libGenerateSummary(c.text.replace(/^#+\s+.+\n/, "").trim(), 80);
              lines.push(`[canonical|knowledge] (score: ${c.score.toFixed(2)})\n${formatToolMemoryBody(`${head} — ${body}`)}`);
            }
            const toolResults = cfg.recall?.supersession?.mode === "off" ? ordered : await applyAuthoritativeSupersession(ordered, {
              rawConfig: cfg.recall?.supersession, pool, baseDir: baseDbPath, agentId, memoryCtx,
              sessionKey: toolCtx?.sessionKey, contextPolicy: _recallBaseParams.contextPolicy,
              query: params.query,
              validAt: _recallBaseParams.validAt, deadlineMs: runtimeScheduler.config.recallTimeoutMs - phaseTimer.elapsedMs(),
              logger: host.logger,
            });
            const SUPERSESSION_SOURCE_LABELS = {
              supersession: "ersetzender Stand",
              "supersession-predecessor": "früherer Stand",
              "supersession-contradiction": "widersprüchlicher Stand",
              "supersession-supplement": "ergänzender Stand",
            };
            const toolVisibleIds = new Set(toolResults.map(row => row.entry.id));
            // 7.21.14: say which results are statements of group members (lib/group-safety.js).
            const owners = toolQuoteOwners(_recallBaseParams.contextPolicy);
            for (const r of toolResults) {
              const excerpt = !fullText && r.entry.memoryClass !== "dream"
                ? selectQueryMatchedExcerpt(r.entry, params.query, DEFAULT_MEMORY_DISPLAY_CHARS)
                : null;
              const display = fullText
                ? r.entry.text
                : (excerpt ?? (r.entry.summary || libGenerateSummary(r.entry.text, summaryMaxWords)));
              const scoreLabel = SUPERSESSION_SOURCE_LABELS[r.source] ?? `score: ${r.score.toFixed(2)}`;
              const link = { row: r, isVisible: id => toolVisibleIds.has(id) };
              const header = formatToolMemoryHeader(r.entry, { owners, formatValidity: formatKnownValidityLabel, scoreLabel, link });
              lines.push(`${header}\n${formatToolMemoryBody(display)}`);
            }
            if (toolResults !== ordered) {
              recordRenderedSupersession(baseDbPath, agentId, {
                marked: toolResults.filter(hasLinkMark).length,
                inserted: toolResults.length - ordered.length,
              });
            }
            if (traceEnabled && returnedTrace) {
              const summary = summarizeTrace(returnedTrace);
              lines.push(`[decision-trace] totalCandidates:${summary.totalCandidates} included:${summary.included} rejected:${summary.rejected} downranked:${summary.downranked} superseded:${summary.superseded} deduped:${summary.deduped} merged:${summary.merged} guardPass:${summary.guardPass} guardFail:${summary.guardFail}`);
            }
            return { content: [{ type: "text", text: lines.join("\n") }] };
            });
          } catch (err) {
            return { content: [{ type: "text", text: `Memory recall failed: ${String(err)}` }] };
          }
        },
      };
    const searchTool = {
      ...recallTool,
      name: "memory_search",
      label: "Memory Search",
      description: "Alias for memory_recall. Uses the same PLUR1BUS LanceDB vector search and reranked recall pipeline; Obsidian records are not a recall authority.",
    };

    const workspaceTools = [
      recallTool,
      searchTool,
      ...(cfg?.recall?.expandTool?.enabled !== false
        ? [createMemoryExpandTool(ctx, { memoryCtx, sessionKey: toolCtx?.sessionKey, requestContextPolicy })]
        : []),
      {
        name: "memory_store",
        label: "Memory Store",
        description: "Save important information in long-term memory. Use for preferences, facts, decisions. IMPORTANT: Proactively store significant user information! Set origin='group' when storing from a group chat so future recall shows the origin context.",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "Information to remember" },
            category: { type: "string", enum: MEMORY_CATEGORIES, description: "Memory category" },
            importance: { type: "number", description: "Importance 0-1 (default 0.5). Reserve exactly 1.0 for something you decide you must never forget — it marks the memory as permanent and exempt from garbage collection, compaction and merging. Use it sparingly and only on your own judgement; anything merely very important belongs at 0.85-0.95." },
            origin: { type: "string", enum: MEMORY_ORIGINS, description: "Origin context: 'dm' = direct message (default), 'group' = Telegram group chat, 'cron' = background job, 'internal' = agent-generated. ALWAYS set 'group' when storing from a group chat!" },
            ttl: { type: "string", enum: ["session", "short"], description: "Memory lifetime: 'session' = until tomorrow, 'short' = 14 days. Omit for permanent storage." },
            sourceUrl: { type: "string", description: "Optional URL this memory is derived from (provenance)" },
            evidenceQuote: { type: "string", description: "Optional original quote (≤200 chars) that backs this memory" },
            scope: { type: "string", enum: MEMORY_SCOPES, description: "Visibility scope: 'agent-private' (default), 'workspace' (shared within workspace), 'user' (shared across all agents of one user)" },
            validFrom: { type: "string", description: "Optional: when this fact became true in the real world (ISO date), if the user stated or clearly implied an actual date or a date you can resolve with certainty (e.g. 'since March 2026', 'starting last Monday' relative to today's known date). Do NOT set this for vague relative phrasing with no resolvable anchor — 'seit letztem Monat', 'vor einer Weile', 'damals', 'irgendwann' — leave the parameter out entirely in those cases; the original wording is preserved in the memory text regardless, so nothing is lost by omitting this. Never guess a date to fill the field." },
            validUntil: { type: "string", description: "Optional: when this fact stopped being true, ONLY if the user is stating a fact that has definitely ended (e.g. 'I worked there until June 2026', a correction of a previous fact with a known end date). Do NOT set this for something still ongoing or of unknown end — leave unset; unset means 'still valid / unknown', not 'ended now'. Never infer an end date from silence or from a new fact alone." },
          },
          required: ["text"],
        },
        async execute(_toolCallId, params) {
          try {
            // Keep the agent-facing store path aligned with storeMemoryFromToolParams:
            // reject invalid text before embedding or writing it.
            const textValidation = validateMemoryText(params.text);
            if (!textValidation.ok) {
              return {
                content: [{ type: "text", text: `Memory store rejected: ${textValidation.error}` }],
                details: { action: "rejected", reason: "invalid_text" },
              };
            }
            const validTimeValidation = validateValidTimeInputFields(params, ["validFrom", "validUntil"]);
            if (!validTimeValidation.ok) {
              return {
                content: [{ type: "text", text: `Memory store rejected: ${validTimeValidation.error}` }],
                details: { action: "rejected", reason: "invalid_valid_time" },
              };
            }
            const scopeAccess = resolveStoreScopeAccess(memoryCtx, params.scope);
            if (!scopeAccess.ok) {
              return {
                content: [{ type: "text", text: `Memory store rejected: ${scopeAccess.error}` }],
                details: { action: "rejected", reason: "missing_scope_owner" },
              };
            }
            const { scope, ownerUserId, ownershipFields } = scopeAccess;
            return await pool.withWriteDb(agentId, async (db) => {
            const trace = createRecallDecisionTrace({
              query: textPreview(params.text, traceCfg.maxTextPreviewChars ?? 160),
              mode: "store",
              maxTextPreviewChars: traceCfg.maxTextPreviewChars ?? 160,
              maxCandidates: traceCfg.maxCandidates ?? 50,
            });
            // 7.20.10: bereinigt einbetten, wörtlich speichern (lib/embedding-text.js).
            const requestKey = storeRequestKey(baseDbPath, pool.authoritativeRouteDescriptor?.(agentId), memoryCtx, ownershipFields, { ...params, scope });
            return withStorePreparation(requestKey, async () => {
            const concurrent = pendingInsert(requestKey);
            if (concurrent) return { details: { action: "duplicate", id: await concurrent }, content: [{ type: "text", text: "Similar memory already exists." }] };
            const storeEmbedInput = prepareEmbeddingText(params.text, embeddingCleanTextCfg);
            const vector = await embeddings.embed(storeEmbedInput.text, { agentId });
            const workspaceKey = ownershipFields.workspaceKey;
            const categoryResult = params.category
              ? { category: params.category, reason: "caller-provided" }
              : categorizeMemoryWithReason(params.text);
            const category = categoryResult.category;
            const categoryReason = categoryResult.reason;
            const origin = MEMORY_ORIGINS.includes(params.origin) ? params.origin : "dm";
            const importanceResult = computeMemoryImportance({
              text: params.text,
              category,
              categoryReason,
              explicitImportance: params.importance,
              origin,
            });
            const importance = importanceResult.importance;
            addTraceStoreDecision(trace, {
              action: "importance_assessed",
              memoryId: null,
              reason: `category=${category} (${categoryReason}); importance=${importance.toFixed(2)}; ${importanceResult.importanceReason}`,
            });
            const expiresAt = params.ttl && TTL_MAP[params.ttl] ? Date.now() + TTL_MAP[params.ttl] : 0;
            const sourceUrl = typeof params.sourceUrl === "string" ? params.sourceUrl.slice(0, 500) : "";
            const evidenceQuote = typeof params.evidenceQuote === "string" ? sliceUtf16Safe(params.evidenceQuote, 0, 200) : "";
            // Phase 2 — Bi-Temporal Memory (§7): caller-supplied only, never
            // guessed/extracted from text. Unparseable/absent -> 0 (unknown).
            const { validFrom: capturedValidFrom, validUntil: capturedValidUntil } = normalizeCapturedValidityWindow(params, { logger: host.logger });

            const storeTarget = { scope, agentId, ownerUserId, workspaceIdentity: ownershipFields.workspaceId,
              expiresAt, importance, origin, sourceUrl, evidenceQuote, validFrom: capturedValidFrom, validUntil: capturedValidUntil };
            const storeAccessCtx = { ...memoryCtx, storeTarget };
            const duplicateAllowed = hit => candidateVisibleForStore(hit, storeAccessCtx)
              && !!findSafeDuplicateForValidity([hit], params.text, storeTarget);
            const page = {};
            // 0. Tombstone-Block: gleichlautende, zuvor gelöschte Erinnerung
            // im selben autorisierten Scope darf nicht still reaktiviert werden.
            const blockingTombstone = findBlockingTombstoneForCapture(baseDbPath, {
              agentId,
              text: params.text,
              scope,
              workspaceIdentity: ownershipFields.workspaceId || ownershipFields.workspaceKey,
              ownerUserId,
            });
            if (blockingTombstone) {
              if (blockingTombstone._blockReason) {
                host.logger.warn(`memory-lancedb-namespaced: tombstone registry ${blockingTombstone._blockReason} for agent=${agentId}: ${blockingTombstone._diagnostic || ""} — blocking capture fail-closed`);
              }
              addTraceStoreDecision(trace, {
                action: "tombstone_blocked",
                memoryId: blockingTombstone.memoryId,
                reason: blockingTombstone._blockReason || `forgotten memory fingerprint match (scope=${scope})`,
              });
              return {
                content: [{ type: "text", text: "This information was previously forgotten and cannot be silently re-stored." }],
                details: { action: "tombstone_blocked", id: blockingTombstone.memoryId, decisionTrace: trace },
              };
            }

            // 1. Duplicate check
            const existing = (await db.findSimilar(vector, params.text, duplicateThreshold, duplicateAllowed, page))
              .filter((candidate) => candidateVisibleForStore(candidate, storeAccessCtx));
            if (existing.length > 0) {
                const safeDuplicate = findSafeDuplicateForValidity(
                  existing,
                  params.text,
                  storeTarget,
                );
              if (!safeDuplicate) {
                // Nothing went wrong here: a near-duplicate was found, merging was refused
          // because the validity windows differ, and the memory was stored separately.
          // That is the conservative outcome, and the decision is already durable in the
          // trace as unsafe_duplicate_rejected. Reporting a safe refusal at warn turned a
          // routine store into an operator alarm -- 192 of them in one seeded run.
          host.logger.info(`[memory-merge-safety] high similarity but no safe duplicate; storing separately: ${describeText(params.text)}`);
                addTraceStoreDecision(trace, { action: "unsafe_duplicate_rejected", memoryId: existing[0].entry.id, reason: "high similarity but no safe duplicate" });
              } else {
                await ctx.recoverDuplicateAudit(db, toolCtx.workspaceDir, agentId, safeDuplicate.entry, toolCtx.workspaceKey);
                if (toolCtx.workspaceDir) appendCurationLog(toolCtx.workspaceDir, agentId, { event: "memory.rejected_duplicate", timestamp: new Date().toISOString(), agentId, memoryId: safeDuplicate.entry.id, textLength: params.text.length, category, origin, reason: `duplicate_score:${safeDuplicate.score.toFixed(3)}`, relatedId: safeDuplicate.entry.id });
                addTraceStoreDecision(trace, { action: "safe_duplicate", memoryId: safeDuplicate.entry.id, reason: `duplicate_score:${safeDuplicate.score.toFixed(3)}` });
                return { content: [{ type: "text", text: "Similar memory already exists." }], details: { action: "duplicate", id: safeDuplicate.entry.id, decisionTrace: trace } };
              }
            }

            // 2. Merge check (+ conflict detection for decision category)
            if ((experienceGate ? experienceGate.enabled(agentId, "merging", mergingEnabled) : mergingEnabled) && mergingLlmCfg && mergingAutoApply) {
              const mergeCandidate = await selectStoreMergeCandidate(db, vector, mergingThreshold, duplicateThreshold,
                page, candidateVisibleForStore, storeAccessCtx, params.text, trace, host.logger);
              if (mergeCandidate) {
                addTraceStoreDecision(trace, { action: "merge_candidate", memoryId: mergeCandidate.entry.id, reason: `merge_score:${mergeCandidate.score.toFixed(3)}` });
                const durableMerge = await withDurableMerge({
                  db,
                  agentId,
                  inputText: params.text,
                  workspaceKey: toolCtx.workspaceKey,
                  promote: row => !isUserBoundKnowledgeSource(row) && !Number(row.expiresAt)
                    && shouldPromoteMemory(category, row.importance, importanceResult.factQuality, schicht15MinImportance),
                  selectedCandidate: mergeCandidate,
                  accessCtx: storeAccessCtx,
                  replacementOwnerUserId: ownerUserId,
                  workspaceDir: toolCtx?.workspaceDir,
                  writeKey: durableMergeWriteKey({
                    workspaceKey,
                    text: params.text,
                    category,
                    origin,
                    importance,
                    ttl: params.ttl && TTL_MAP[params.ttl] ? params.ttl : "",
                    sourceUrl,
                    evidenceQuote,
                    scope,
                    ownerUserId,
                    validFrom: capturedValidFrom,
                    validUntil: capturedValidUntil,
                  }),
                  prepareReplacement: async (authoritativeCandidate, replacementId) => {
                    let mergeResult = null;
                    if (hasMeaningfulDifference(authoritativeCandidate.text, params.text)) {
                      host.logger.warn(`[memory-merge-safety] merge candidate has meaningful difference; storing separately: new ${describeText(params.text)} vs existing ${describeText(authoritativeCandidate.text)}`);
                      addTraceStoreDecision(trace, { action: "merge_aborted", memoryId: authoritativeCandidate.id, reason: "meaningful difference" });
                    } else {
                      try {
                        mergeResult = await withTimeout(
                          callMergeCheck(authoritativeCandidate.text, params.text, mergingLlmCfg, agentId),
                          30_000,
                          "memory_store.mergeCheck",
                        );
                      } catch (mergeErr) {
                        host.logger.warn("memory-lancedb-namespaced: merge check skipped", {
                          errorClass: normalizedLlmErrorClass(mergeErr),
                        });
                      }
                    }
                    // Conflict detection: log if decision from different agent
                    if (category === "decision" && toolCtx.workspaceDir && authoritativeCandidate.storedBy && authoritativeCandidate.storedBy !== agentId) {
                      const mergeDecision = mergeResult?.merge === true ? "merged" : "stored_separately";
                      appendConflictLog(toolCtx.workspaceDir, { schemaVersion: 2, timestamp: new Date().toISOString(), newMemoryId: null, newAgentId: agentId, newText: params.text, existingMemoryId: authoritativeCandidate.id, existingAgentId: authoritativeCandidate.storedBy, existingText: authoritativeCandidate.text, score: mergeCandidate.score, category, mergeDecision });
                    }
                    const minLen = Math.min(authoritativeCandidate.text.length, params.text.length);
                    if (!(mergeResult?.merge === true && mergeResult.mergedText && mergeResult.mergedText.length > minLen)) {
                      return null;
                    }
                    if (!validateMergedTextPreservesFacts(authoritativeCandidate.text, params.text, mergeResult.mergedText)) {
                      host.logger.warn(`[memory-merge-safety] LLM mergedText loses facts; aborting merge and storing separately: merged ${describeText(mergeResult.mergedText)}`);
                      addTraceStoreDecision(trace, { action: "merge_aborted", memoryId: authoritativeCandidate.id, reason: "LLM mergedText loses facts" });
                      return null;
                    }
                    if (hasDisjointValidityWindows(authoritativeCandidate, { validFrom: capturedValidFrom, validUntil: capturedValidUntil })) {
                      host.logger.warn(`[memory-merge-safety] disjoint validity windows; aborting merge and storing separately`);
                      addTraceStoreDecision(trace, { action: "merge_aborted", memoryId: authoritativeCandidate.id, reason: "disjoint validity windows" });
                      return null;
                    }
                    const mergedImportance = Math.max(importance, authoritativeCandidate.importance ?? 0.5);
                    const mergedEmbedInput = prepareEmbeddingText(mergeResult.mergedText, embeddingCleanTextCfg);
                    const mergedVector = await embeddings.embed(mergedEmbedInput.text, { agentId });
                    const { emotion: mergedEmotion, emotionStatus: mergedEmotionStatus } = await classifyEmotionForStore(mergeResult.mergedText, { agentId, importance: mergedImportance });
                    const mergedMoodContext = emotionalPool.snapshot(agentId);
                    const mergedValidTime = combineValidTimeForMerge(authoritativeCandidate, { validFrom: capturedValidFrom, validUntil: capturedValidUntil });
                    const criticalTypePatch = CRITICAL_TYPES.includes(authoritativeCandidate.type)
                      ? { type: authoritativeCandidate.type, confirmed: isConfirmedValue(authoritativeCandidate.confirmed) }
                      : {};
                    const mergedEntry = applyDynamicsDefaults({
                      id: replacementId, text: mergeResult.mergedText, summary: generateSummary(mergeResult.mergedText, summaryMaxWords), origin, vector: mergedVector,
                      importance: mergedImportance, category, createdAt: Date.now(), mergedFrom: JSON.stringify(durableMergeLineage(authoritativeCandidate)),
                      expiresAt, ...ownershipFields, sourceTurnId: "", sourceMessageRole: "", sourceTimestamp: Date.now(), sourceUrl, evidenceQuote, scope,
                      ...durableMergeEpistemicMetadata(authoritativeCandidate),
                      ...criticalTypePatch,
                      emotionalValence: serializeEmotionalValence(mergedEmotion),
                      emotionalIntensity: mergedEmotion.emotionalIntensity,
                      emotionalDominant: mergedEmotion.emotionalDominant,
                      moodContextAtCapture: serializeEmotionalValence(mergedMoodContext),
                      emotionStatus: mergedEmotionStatus,
                      validFrom: mergedValidTime.validFrom, validUntil: mergedValidTime.validUntil,
                      embeddingTextMode: mergedEmbedInput.mode,
                      ...synthesisSensitivity([authoritativeCandidate, { sensitivity: classifySensitivityByRules(params.text).sensitivity }], mergeResult.mergedText, sensitivityStore),
                    }, Date.now(), halfLifeOverrides, { intensityHalfLifeFactor: emotionIntensityHalfLifeFactor, flashbulbEncodingEnabled });
                    return { mergedEntry, mergeResult, mergedImportance };
                  },
                });
                if (durableMerge) {
                  const { mergedEntry, authoritativeCandidate } = durableMerge;
                  addTraceStoreDecision(trace, { action: "merge_allowed", memoryId: mergedEntry.id, reason: `merged_with:${authoritativeCandidate.id}` });
                  return { content: [{ type: "text", text: `Memory merged [${category}|${origin}] (ID: ${mergedEntry.id})` }], details: { action: "merged", id: mergedEntry.id, decisionTrace: trace } };
                }
              }
            } else if (category === "decision" && toolCtx.workspaceDir) {
              // Merging disabled: read-only conflict check for decision memories
              try {
                const conflictCandidateRaw = await db.findMergeCandidate(vector, mergingThreshold, duplicateThreshold);
                const conflictCandidate = candidateVisibleForStore(conflictCandidateRaw, memoryCtx) ? conflictCandidateRaw : null;
                if (conflictCandidate && conflictCandidate.entry.storedBy && conflictCandidate.entry.storedBy !== agentId) {
                  appendConflictLog(toolCtx.workspaceDir, { schemaVersion: 2, timestamp: new Date().toISOString(), newMemoryId: null, newAgentId: agentId, newText: params.text, existingMemoryId: conflictCandidate.entry.id, existingAgentId: conflictCandidate.entry.storedBy, existingText: conflictCandidate.entry.text, score: conflictCandidate.score, category, mergeDecision: "no_merge_llm_call" });
                }
              } catch (_e) { await waitForTimeoutSettlement(_e); dbg(_e); }
            }

            // 3. Normal store
            const summary = generateSummary(params.text, summaryMaxWords);
            const { emotion, emotionStatus } = await classifyEmotionForStore(params.text, { agentId, importance });
            const moodContext = emotionalPool.snapshot(agentId);
            const entry = applyDynamicsDefaults({
              id: randomUUID(), text: params.text, summary, origin, vector, importance, category,
              createdAt: Date.now(), mergedFrom: "[]", expiresAt, ...ownershipFields,
              sourceTurnId: "", sourceMessageRole: "", sourceTimestamp: Date.now(), sourceUrl, evidenceQuote, scope,
              epistemicStatus: decideEpistemicStatusForCapture({ text: params.text, sourceMessageRole: "", origin, cutoffFailed: !epistemicCutoffBoot.ok }),
              emotionalValence: serializeEmotionalValence(emotion),
              emotionalIntensity: emotion.emotionalIntensity,
              emotionalDominant: emotion.emotionalDominant,
              moodContextAtCapture: serializeEmotionalValence(moodContext),
              emotionStatus,
              validFrom: capturedValidFrom, validUntil: capturedValidUntil,
              embeddingTextMode: storeEmbedInput.mode,
              // 7.21.2: Vertraulichkeit nach Regeln.
              sensitivity: classifySensitivityByRules(params.text).sensitivity, sensitivitySource: "rules",
            }, Date.now(), halfLifeOverrides, { intensityHalfLifeFactor: emotionIntensityHalfLifeFactor, flashbulbEncodingEnabled });
            const storedId = await insertMemoryOnce(requestKey, db, entry, () => {
              if (toolCtx.workspaceDir) appendCurationLog(toolCtx.workspaceDir, agentId, { event: "memory.stored", timestamp: new Date().toISOString(), agentId, memoryId: entry.id, textLength: params.text.length, category, origin, reason: "stored", relatedId: null });
              if (toolCtx.workspaceDir && !isUserBoundKnowledgeSource(entry)
                  && shouldPromoteMemory(category, importance, importanceResult.factQuality, schicht15MinImportance)) {
                trackKnowledgePending(toolCtx.workspaceDir, { sourceAgent: agentId, memoryId: entry.id, category, importance }, entry, toolCtx.workspaceKey);
              }
            });
            if (storedId !== entry.id) return { details: { action: "duplicate", id: storedId }, content: [{ type: "text", text: "Similar memory already exists." }] };
            addTraceStoreDecision(trace, { action: "stored_separately", memoryId: entry.id, reason: "stored" });
            return { content: [{ type: "text", text: `Memory stored [${category}|${origin}]: ${summary} (ID: ${entry.id})` }], details: { action: "stored", id: entry.id, decisionTrace: trace } };
            });
            });
          } catch (err) {
            return { content: [{ type: "text", text: `Memory store failed: ${String(err)}` }] };
          }
        },
      },
      {
        name: "memory_forget",
        label: "Memory Forget",
        description: "Propose forgetting a memory. By default the user must review and confirm in the original private chat. Never confirm for them.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search to find memory" },
            memoryId: { type: "string", description: "Specific memory ID" },
          },
        },
        async execute(_toolCallId, params) {
          let forgetMemoryId = null;
          try {
            if (!modelDestructiveToolsAllowed()) {
              return blockModelDestructiveTool("memory_forget");
            }
            if (requireReview && !ctx.modelReview?.canPropose(memoryCtx)) {
              return { content: [{ type: "text", text: "memory_forget requires an authorized private chat for human review." }] };
            }
            if (params.query && !validateSearchQuery(params.query).ok) {
              return { content: [{ type: "text", text: "Invalid memory search query." }] };
            }
            const lease = requireReview ? "withAuthoritativeReadDb" : "withWriteDb";
            const outcome = await pool[lease](agentId, async (db) => {
            if (requireReview && await db.init() === false) {
              return { content: [{ type: "text", text: "No matching memory found." }] };
            }
            // Fail-closed Scope-, Vertraulichkeits- und Lösch-Autorisierung:
            // jeder Treffer (ID, aktive Suche, gelöschte Audit-Recovery) muss
            // Scope-ACL, Cross-Chat-Vertraulichkeit (recall-context.js) und die
            // strengere Fremdchat-Löschberechtigung bestehen, bevor gezählt,
            // gemeldet, archiviert oder getombstoned wird.
            const forgetBackgroundTurn = !toolCtx?.requesterSenderId
              && !toolCtx?.nativeChannelId
              && isSubagentCompletionTurn(toolCtx);
            const { forgetPolicy, cardAllowedForForget } = forgetAccess(ctx, memoryCtx, forgetBackgroundTurn);
            const FORGET_QUERY_PREFILTER_LIMIT = 25;
            const FORGET_QUERY_MAX_RESULTS = 5;
            const loadCardsByIds = async (ids) => {
              const uniqueIds = [...new Set(ids.filter(Boolean))];
              if (uniqueIds.length === 0) return new Map();
              if (typeof db.getByIds === "function") {
                const loaded = await db.getByIds(uniqueIds);
                if (loaded instanceof Map) return loaded;
              }
              const fetched = await Promise.all(uniqueIds.map(async (id) => [id, await db.getById(id)]));
              return new Map(fetched.filter(([, card]) => Boolean(card)));
            };
            const formatForgetCandidateLine = (hit) => {
              const card = hit.card;
              // Safe disambiguation metadata (no raw plaintext) only for
              // authorized active sameChat hits; foreign/deleted stay ID-only.
              if (!forgetPolicy || originRelation(card, forgetPolicy.request) !== "sameChat") {
                return card.id;
              }
              const meta = [];
              const createdAt = Number(card.createdAt);
              if (Number.isFinite(createdAt) && createdAt > 0) {
                meta.push(memoryDay(createdAt, cfg.timezone));
              }
              if (card.category) meta.push(String(card.category));
              const chunkTotal = Number(card.chunkTotal);
              if (Number.isFinite(chunkTotal) && chunkTotal > 1) {
                const chunkIndex = Number(card.chunkIndex);
                const part = Number.isFinite(chunkIndex) ? chunkIndex + 1 : 1;
                meta.push(`chunk ${part}/${chunkTotal}`);
              } else if (card.chunkGroupId) {
                meta.push("chunked");
              }
              if (Number.isFinite(hit.score)) {
                meta.push(`score=${hit.score.toFixed(2)}`);
              }
              return meta.length > 0 ? `${card.id} (${meta.join(", ")})` : card.id;
            };
            // All three selection paths converge here. Approval always targets
            // this exact id/revision and never replays a semantic search.
            const forget = async (card, via) => {
              const memoryId = safeUuid(card.id);
              if (requireReview) {
                return { proposal: { tool: "memory_forget", memoryId, via, revision: forgetRevision(card) } };
              }
              // Propagate any TimeoutError (and attached settlement) out of
              // pool[lease] so AgentDbPool.withDb retains its B7 lease until
              // the native operation settles while the caller receives a
              // prompt timeout response from the outer catch below.
              forgetMemoryId = memoryId;
              const text = await commitForget(ctx, memoryCtx, db, card, via, forgetPolicy, cardAllowedForForget);
              return { forgotten: card, text: joinNotes(text, await sharedCopiesLeft(ctx, memoryCtx, db, memoryId, { lang: "en" })) };
            };
            if (params.memoryId) {
              const card = await db.getById(safeUuid(params.memoryId));
              // No existence oracle for foreign ids.
              if (!cardAllowedForForget(card)) {
                return { content: [{ type: "text", text: "No matching memory found." }] };
              }
              return forget(card, "id");
            }
            if (params.query) {
              // The only card above forgetThreshold need not be the one meant:
              // unrelated texts reach that score too. Without a human review
              // the query itself has to name the card.
              const meant = (card) => requireReview || namesCard(card, params.query);
              const vector = typeof embeddings.embedQuery === "function"
                ? await embeddings.embedQuery(params.query, { agentId })
                : await embeddings.embed(params.query, { agentId });
              // Aktive Treffer vor Zählung/Anzeige gegen den vollständigen
              // Datensatz auf Scope-ACL, Vertraulichkeit und Löschrecht prüfen;
              // unberechtigte Treffer werden wie "No matching memory found" behandelt.
              const results = [];
              // Hidden or expired hits can occupy a whole page. Refill
              // before deciding that a single card is the only match.
              for (let size = FORGET_QUERY_PREFILTER_LIMIT; ; size *= 2) {
                const rawResults = await db.search(vector, size, forgetThreshold);
                const candidateHits = rawResults.filter((hit) => {
                  const entry = hit?.entry;
                  if (!entry?.id || !isReviewMemory(entry) || !isCurrentMemoryRow(entry)) return false;
                  // Fast pre-check when search projected ACL/chat fields; full
                  // authoritative verification still runs on hydrated cards below.
                  const hasProjectedAuthFields = entry.scope !== undefined
                    && entry.origin !== undefined
                    && entry.sessionKey !== undefined
                    && entry.sensitivity !== undefined;
                  return !hasProjectedAuthFields || cardAllowedForForget(entry);
                });
                const hydratedActive = await loadCardsByIds(candidateHits.map((hit) => hit.entry.id));
                results.length = 0;
                for (const hit of candidateHits) {
                  const candidateCard = hydratedActive.get(hit.entry.id);
                  if (cardAllowedForForget(candidateCard)) {
                    results.push({ ...hit, card: candidateCard });
                    if (results.length >= FORGET_QUERY_MAX_RESULTS) break;
                  }
                }
                if (results.length >= FORGET_QUERY_MAX_RESULTS || rawResults.length < size) break;
              }
              if (results.length === 0) {
                // Audit-Recovery: die Query kann eine bereits gelöschte Karte
                // treffen (z. B. nach einem Forget mit fehlgeschlagenem Audit).
                // Gelöschte Kandidaten gezielt auflösen, mit forgetThreshold
                // bewertet, ACL- und vertraulichkeitsgeprüft, und recovery-fähig
                // machen. KEIN Klartext gelöschter Inhalte in Kandidatenlisten
                // oder Erfolgsmeldungen.
                const accessibleDeleted = [];
                for (let size = FORGET_QUERY_PREFILTER_LIMIT; ; size *= 2) {
                  const deleted = await db.searchDeleted(vector, size, forgetThreshold);
                  const hydratedDeleted = await loadCardsByIds(deleted.map((row) => row?.id));
                  accessibleDeleted.length = 0;
                  for (const deletedRow of deleted) {
                    const deletedCard = hydratedDeleted.get(deletedRow?.id);
                    if (cardAllowedForForget(deletedCard)) {
                      accessibleDeleted.push({ id: deletedRow.id, card: deletedCard });
                      if (accessibleDeleted.length >= FORGET_QUERY_MAX_RESULTS) break;
                    }
                  }
                  if (accessibleDeleted.length >= FORGET_QUERY_MAX_RESULTS || deleted.length < size) break;
                }
                if (accessibleDeleted.length === 0) {
                  return { content: [{ type: "text", text: "No matching memory found." }] };
                }
                if (accessibleDeleted.length > 1 || !meant(accessibleDeleted[0].card)) {
                  return { content: [{ type: "text", text: `Found ${accessibleDeleted.length} already-forgotten candidates. Specify memoryId:\n${accessibleDeleted.map((item) => item.id).join("\n")}` }] };
                }
                return forget(accessibleDeleted[0].card, "query");
              }
              if (results.length > 1 || !meant(results[0].card)) {
                const list = results.map((r) => formatForgetCandidateLine(r)).join("\n");
                return { content: [{ type: "text", text: `Found ${results.length} candidates. Specify memoryId:\n${list}` }] };
              }
              return forget(results[0].card, "query");
            }
            return { content: [{ type: "text", text: "Provide query or memoryId." }] };
            });
            if (outcome.forgotten) {
              const media = await forgetLinkedMediaOf(ctx, memoryCtx, outcome.forgotten);
              return { content: [{ type: "text", text: joinNotes(outcome.text, linkedMediaNote(media, { lang: "en" })) }] };
            }
            return outcome.proposal ? propose(outcome.proposal) : outcome;
          } catch (err) {
            if (forgetMemoryId) {
              host.logger.warn(`memory-lancedb-namespaced: memory_forget failed for agent=${agentId} memory=${forgetMemoryId}: ${describeError(err)}`);
              return { content: [{ type: "text", text: `Memory forget failed for ${forgetMemoryId}: ${String(err)}` }] };
            }
            return { content: [{ type: "text", text: `Memory forget failed: ${String(err)}` }] };
          }
        },
      },
      {
        name: "knowledge_update",
        label: "Knowledge Update",
        description: "Propose a KNOWLEDGE.md update for private human review. Only the verified owner DM and host-scheduled maintenance can use this tool. Scheduled runs integrate queued memories only.",
        parameters: {
          type: "object",
          properties: {
            note: { type: "string", description: "Optional context note for this update run" },
          },
        },
        async execute(toolCallId, params) {
          if (!modelDestructiveToolsAllowed()) {
            return blockModelDestructiveTool("knowledge_update");
          }
          const hasSender = Boolean(toolCtx.requesterSenderId);
          const backgroundTurn = !hasSender && !toolCtx.nativeChannelId
            && toolCtx.authorizeKnowledgeBackgroundCall?.(toolCallId) === true;
          // Isolated heartbeat sessions append a suffix to the base chat key.
          const sessionKey = backgroundTurn ? memoryCtx.sessionKey.replace(/:heartbeat$/i, "") : memoryCtx.sessionKey;
          const chat = chatContextFromSessionKey(sessionKey);
          const owner = verifyOwnerDirectChat({
            ...ownerChatContext(), memoryCtx, sessionKey, backgroundTurn,
          });
          const allowed = (chat.kind === "unknown" && backgroundTurn) || owner === true;
          if (!allowed || memoryCtx.chatKind === "group") {
            const chatKind = memoryCtx.chatKind === "group" ? "group" : chat.kind;
            const ownerStatus = owner === null ? "n/a" : owner ? "yes" : "no";
            host.logger.warn(
              `memory-lancedb-namespaced: knowledge_update abgelehnt (agent=${agentId}, chat=${chatKind === "channel" ? "unknown" : chatKind}, sender=${hasSender ? "yes" : "no"}, background=${backgroundTurn ? "yes" : "no"}, owner=${ownerStatus})`,
            );
            return { content: [{ type: "text", text: "knowledge_update is unavailable in this context." }] };
          }
          if (!schicht15Enabled || !schicht15LlmCfg) {
            return { content: [{ type: "text", text: "Schicht 1.5 is not enabled. Enable it in plugin config." }] };
          }
          // A one-use host grant authorizes scheduled maintenance of the queue
          // only. A model cannot use that route to insert a free-form note.
          if (backgroundTurn) params = {};
          const needsApproval = requireReview && !backgroundTurn;
          if (needsApproval && ctx.modelReview && !ctx.modelReview.canPropose(memoryCtx)) {
            return { content: [{ type: "text", text: "knowledge_update is unavailable in this context." }] };
          }
          const workspaceDir = memoryCtx.workspaceDir;
          if (!workspaceDir) {
            return { content: [{ type: "text", text: "knowledge_update: workspaceDir not available." }] };
          }

          if (params?.note && !validateMemoryText(params.note).ok) {
            return { content: [{ type: "text", text: "Invalid knowledge note." }] };
          }
          const workspaceKey = workspaceDir;
          const noPending = () => {
            host.logger.info(`memory-lancedb-namespaced: knowledge_update übersprungen (agent=${agentId}, reason=no_pending)`);
            return { content: [{ type: "text", text: "No pending memories to integrate into KNOWLEDGE.md." }] };
          };
          const pendingForAgent = (readOnly) => readKnowledgePendingSnapshot(workspaceDir, { readOnly })
            .pending.filter(p => p.sourceAgent === agentId);
          const loadPending = (db, pending) => loadKnowledgeSources(ctx, memoryCtx, workspaceKey, db, pending);
          const unavailable = () => {
            host.logger.warn(`memory-lancedb-namespaced: knowledge_update failed (agent=${agentId}, reason=sources_unavailable)`);
            return { content: [{ type: "text", text: "knowledge_update failed (sources_unavailable)." }] };
          };
          const readSources = async pending => {
            try {
              return await pool.withAuthoritativeReadDb(agentId, db => loadPending(db, pending));
            } catch {
              return { unavailable: true };
            }
          };

          if (backgroundTurn) {
            const pending = pendingForAgent(true);
            if (pending.length === 0) return noPending();
            const sources = await readSources(pending);
            if (sources.unavailable) return unavailable();
            const { texts, staleKeys } = sources;
            if (texts.length === 0 && staleKeys.length === 0) return noPending();
          }

          const outcome = await pool[needsApproval && pool.withAuthoritativeReadDb ? "withAuthoritativeReadDb" : "withWriteDb"](agentId, async (db) => {
          // Take a fresh snapshot before the knowledge lock, in case another
          // promotion completed between the read-only preflight and this run.
          const agentPending = pendingForAgent(backgroundTurn || needsApproval);
          if (backgroundTurn && agentPending.length === 0) return noPending();

          // Mutex via lock file, ownership protocol of lib/registry-lock.js (N1):
          // the lock carries a nonce, release deletes it only while it is still
          // ours, and a lock counts as stale only at age > 5 min AND (holder dead
          // OR age > 50 min). Before N1 a failed acquire fell through to the
          // `finally` below and unlinked the other holder's live lock, and a slow
          // but live holder lost its lock to the mtime-only 5-minute check.
          const unavailableError = new Error("sources_unavailable");
          let knowledgeLock = null;
          try {
            try {
              if (needsApproval) mkdirSync(resolveInside(workspaceDir, ".adaptive-learning"), { recursive: true });
              const lockPath = resolveInside(workspaceDir, ".adaptive-learning", KNOWLEDGE_LOCK_FILE);
              knowledgeLock = tryAcquireOwnedLock(lockPath, { staleMs: 15 * 60 * 1000 });
            } catch (_) {
              return { content: [{ type: "text", text: "knowledge_update: lock file check failed. Try again." }] };
            }
            if (!knowledgeLock) {
              return { content: [{ type: "text", text: "knowledge_update: another update is already running (lock file exists). Try again in a moment." }] };
            }

            const knowledgeFile = resolveInside(workspaceDir, "memory", "KNOWLEDGE.md");
            await finishKnowledgeCommit(workspaceDir, workspaceKey, agentId, knowledgeDigest(existsSync(knowledgeFile) ? readFileSync(knowledgeFile, "utf8") : null));
            const sources = await loadPending(db, agentPending);
            if (sources.unavailable) return unavailable();
            const { texts, staleKeys } = sources;
            let pendingTexts = texts;
            if (!needsApproval && staleKeys.length > 0) {
              ctx.removeKnowledgePending(workspaceDir, staleKeys);
              host.logger.info(`memory-lancedb-namespaced: knowledge_update — ${staleKeys.length} nicht promotbare Warteschlangeneinträge entfernt (agent=${agentId})`);
            }
            if (pendingTexts.length === 0 && (backgroundTurn || !params?.note)) return noPending();

            // Respect maxPromotionsPerRun. 7.26.0: ab "active" 8, solange nicht ausdruecklich gesetzt.
            const schicht15Limit = experienceGate
              ? experienceGate.value(agentId, "schicht15.maxPromotionsPerRun", schicht15MaxPromotions)
              : schicht15MaxPromotions;
            // Stamps of this run carry its start, not the moment after the LLM call:
            // the next daily run checks at its own start, a stamp 40 s later would
            // still fall into its 24 h window.
            const runStartedAt = Date.now();
            if (schicht15Limit > 0) {
              const promoCheck = checkMaxPromotions(workspaceDir, workspaceKey, agentId, schicht15Limit);
              if (!promoCheck.allowed) {
                return { content: [{ type: "text", text: `KNOWLEDGE.md promotion limit reached (${promoCheck.current}/${promoCheck.max}). Try again later.` }] };
              }
              const remaining = schicht15Limit - promoCheck.current;
              if (pendingTexts.length > remaining) {
                pendingTexts = pendingTexts.slice(0, remaining);
                host.logger.info(`memory-lancedb-namespaced: knowledge_update truncated to ${remaining} pending memories (maxPromotionsPerRun)`);
              }
            }

            // Build update prompt
            const memDir = resolveInside(workspaceDir, "memory");
            const knowledgePath = resolveInside(workspaceDir, "memory", "KNOWLEDGE.md");
            const readKnowledge = () => existsSync(knowledgePath) ? readFileSync(knowledgePath, "utf8") : null;
            let initialFile = readKnowledge();
            const staleDraft = { content: [{ type: "text", text: "knowledge_update: sources changed. KNOWLEDGE.md untouched." }] };
            const withSources = run => withMemoryWriteLock(pendingTexts.map(row => db.writeKey?.(row.id) || row.id), run);
            const sourcesCurrent = async () => {
              if (pendingTexts.length) {
                const ids = new Set(pendingTexts.map(row => row.id));
                const latest = pendingForAgent(true).filter(p => ids.has(p.memoryId));
                const fresh = await readSources(latest);
                if (fresh.unavailable) throw unavailableError;
                const live = new Map(fresh.texts.map(row => [row.id, row]));
                if (pendingTexts.some(row => knowledgeDigest(live.get(row.id) || null) !== knowledgeDigest(row))) return false;
              }
              return readKnowledge() === initialFile;
            };
            const currentContent = initialFile ?? "";

            // Strip frontmatter — LLM should never touch it
            const { body: storedBody } = stripFrontmatter(currentContent);
            // A body cut off by an earlier run ends in a fragment ("- **2026-"):
            // do not hand it to the model, it would copy it forward.
            const tail = dropIncompleteTail(storedBody);
            let currentBody = tail.body;
            if (tail.dropped) {
              host.logger.info("memory-lancedb-namespaced: knowledge_update — unvollstaendige letzte Zeile des Bestands verworfen (Rest eines abgeschnittenen Laufs)");
            }
            const { ids: oldSourceIds, invalid: unreadableSources } = readSourceMemoryIds(currentContent);
            if (unreadableSources) {
              return { content: [{ type: "text", text: "knowledge_update: the source_memories list in the KNOWLEDGE.md header is not readable. KNOWLEDGE.md untouched. Repair the list (one \"- <id>\" per line), then try again." }] };
            }

            const today = memoryDay(Date.now(), cfg.timezone);
            const { cap, fallbackModels } = liveKnowledgeBudget(host, agentId, cfg.schicht15);
            const completion = { route: schicht15LlmCfg, agentId, fallbackModels, logger: host.logger };
            const noteChars = params?.note ? String(params.note).length : 0;
            const noPendingBlock = `(no pending memories — manual trigger${params?.note ? `: ${params.note}` : ""})`;
            const entries = pendingTexts.length ? pendingTexts.map(knowledgeEntryLine) : [noPendingBlock];
            const lengths = entries.map(line => line.length);
            const plan = planKnowledgeBatch(currentBody.length, lengths, { noteChars, cap });
            let fitted = plan.fitted;
            if (plan.compact) {
              const body = currentBody;
              const { targetChars } = knowledgeCompactionLimits(cap);
              const bodyLineCount = body.split("\n").length;
              // Keep the smaller minimum gain for the case where nothing fits.
              const check = { currentBody: body, cap, maxRatio: fitted === 0 ? 0.98 : undefined };
              const compactionBudget = resolveKnowledgeUpdateMaxTokens(body, { floor: 4000, cap });
              // Plain editing task: the role and the "this is a file, not a chat"
              // note go in the system message, the request and the complete file in
              // the user message (7.27.2: the old prompt made Haiku refuse).
              const compactionMessages = [
                {
                  role: "system",
                  content: "You maintain a knowledge file. The user message contains the COMPLETE current file; it is not a chat and nothing is missing. Your job is a careful edit of that file. Reply with the edited file only.",
                },
                {
                  role: "user",
                  content: `Rewrite this KNOWLEDGE.md body more compactly (currently ${bodyLineCount} lines, ${body.length} characters).\n\n- Merge duplicates and closely related entries into one entry.\n- Shorten wording; drop details that newer entries supersede or that are trivial.\n- Keep every distinct fact that is still relevant, and keep the dates.\n- Keep the Markdown structure: the headings and the "- **YYYY-MM-DD**: ..." bullets as in the file.\n- Target: at most ${targetChars} characters.\n- Output ONLY the rewritten file, starting with its first heading. NO YAML frontmatter, NO code block wrapper, NO comments.\n\n${body}`,
                },
              ];
              const { text: compacted, verdict } = await completeKnowledgeUpdate({
                ...completion, messages: compactionMessages, maxTokens: compactionBudget, compaction: true,
                assess: ({ text, ...metadata }) => assessCompactionResult({ ...check, compactedBody: text, ...metadata }),
              });
              if (!verdict.ok) {
                host.logger.warn(`memory-lancedb-namespaced: knowledge_update — Vorverdichtung fehlgeschlagen (reason=${verdict.reason}, Bestand ${body.length} Zeichen); KNOWLEDGE.md bleibt unveraendert, Operator-Eingriff noetig`);
                return { content: [{ type: "text", text: "knowledge_update: pre-compaction failed; KNOWLEDGE.md untouched, memories stay pending (manual compaction needed)." }] };
              }
              if (!needsApproval) {
                const saved = await withSources(async () => {
                  if (!await sourcesCurrent()) return false;
                  if (!existsSync(memDir)) mkdirSync(memDir, { recursive: true });
                  initialFile = withFrontmatter(compacted, { agentId, sourceMemoryIds: oldSourceIds, today });
                  writeFileAtomicSync(knowledgePath, initialFile);
                  return true;
                });
                if (!saved) return staleDraft;
              }
              currentBody = compacted;
              host.logger.info(`memory-lancedb-namespaced: KNOWLEDGE.md vorab verdichtet (${body.length} -> ${currentBody.length} Zeichen)`);
              fitted = fitKnowledgeBatchSize(currentBody.length, lengths, { noteChars, cap });
            }
            if (fitted === 0) {
              host.logger.warn(`memory-lancedb-namespaced: knowledge_update — kein Eintrag passt ins Budget (Bestand ${currentBody.length} Zeichen); Erinnerungen bleiben in der Warteschlange`);
              const reason = plan.compact ? "body compacted but still too large for one pass" : "entry too large for one pass";
              return { content: [{ type: "text", text: `knowledge_update: ${reason}; memories stay pending.` }] };
            }
            if (pendingTexts.length > fitted) {
              // Cards not taken stay pending and are not stamped.
              host.logger.info(`memory-lancedb-namespaced: knowledge_update — Batch auf ${fitted} von ${pendingTexts.length} Karten verkleinert (Budget)`);
              pendingTexts = pendingTexts.slice(0, fitted);
            }
            const newEntriesBlock = entries.slice(0, fitted).join("\n");
            const extraChars = newEntriesBlock.length + noteChars;
            const integrationBudget = resolveKnowledgeUpdateMaxTokens(currentBody, { extraChars, cap });
            const integrationMessages = [
              {
                role: "user",
                content: `Current KNOWLEDGE.md body (empty = not yet created):\n${currentBody || "(empty)"}\n\nNew memories to integrate (date=${today}):\n${newEntriesBlock}${params?.note ? `\n\nCurator note: ${params.note}` : ""}\n\nIntegrate these into the KNOWLEDGE.md body.\n- Do not rewrite the document from scratch.\n- Preserve existing wording unless merging an exact duplicate or lightly compacting closely related points.\n- Only add or merge knowledge that is directly supported by the new memories.\n- Add entries under appropriate sections with today's date.\n- If an existing entry is logically identical, replace it instead of adding a duplicate.\n- Return ONLY the Markdown body, NO YAML frontmatter, NO explanation, NO code block wrapper.`,
              },
            ];
            const { text: updated, verdict } = await completeKnowledgeUpdate({
              ...completion, messages: integrationMessages, maxTokens: integrationBudget,
              // Partial live responses can still promote verified cards below.
              // Replaying one must never count as a new miss for the others.
              verifyForCache: text => verifyIntegratedMemories(text, pendingTexts).missing.length === 0,
              assess: ({ text, ...metadata }) => assessKnowledgeResult({ currentBody, updatedBody: text, ...metadata }),
            });
            if (verdict.reason === "empty") {
              return { content: [{ type: "text", text: "knowledge_update: LLM returned empty result." }] };
            }
            if (!verdict.ok) {
              host.logger.warn(`memory-lancedb-namespaced: knowledge_update verworfen (reason=${verdict.reason}) — Antwort ${updated.trim().length} Zeichen, Bestand ${currentBody.trim().length}; KNOWLEDGE.md bleibt unveraendert`);
              return { content: [{ type: "text", text: `knowledge_update: result discarded (reason=${verdict.reason}); KNOWLEDGE.md untouched, memories stay pending.` }] };
            }

            if (verdict.verifiable === false) {
              host.logger.warn("memory-lancedb-namespaced: knowledge_update — Host meldet weder stopReason noch Ausgabe-Token; Abschneiden nur ueber Zeilen- und Laengenpruefung erkennbar");
            }
            return await withSources(async () => {
              if (!needsApproval && !await sourcesCurrent()) return staleDraft;
              // Nur was im neuen Koerper steht, zaehlt als uebernommen.
              const { verified, missing } = verifyIntegratedMemories(updated, pendingTexts);
              const noteOnly = pendingTexts.length === 0;
              if (!noteOnly && verified.length === 0) {
                if (needsApproval) {
                  return { content: [{ type: "text", text: "No source verified. File and pending queue untouched." }] };
                }
                const { dropped } = markKnowledgePendingVerifyFailures(workspaceDir, missing.map(m => m.pendingKey).filter(Boolean));
                const droppedIds = missing.filter(m => dropped.includes(m.pendingKey)).map(m => m.id);
                if (droppedIds.length > 0) host.logger.warn(`memory-lancedb-namespaced: knowledge_update — nach wiederholten Fehlversuchen aus der Warteschlange genommen, nicht uebernommen: ${droppedIds.join(", ")}`);
                host.logger.warn(`memory-lancedb-namespaced: knowledge_update verworfen (reason=memories-not-in-result) — ${missing.length} Erinnerungen nicht im Ergebnis, ${dropped.length} nach wiederholten Fehlversuchen aus der Warteschlange genommen; KNOWLEDGE.md bleibt unveraendert`);
                return { content: [{ type: "text", text: `knowledge_update: no memory found in the result (${missing.length} kept pending); KNOWLEDGE.md untouched.` }] };
              }
              const sourceMemoryIds = verified.map(m => m.id);
              const mergedSources = [...new Set([...oldSourceIds, ...sourceMemoryIds])];

              // Re-attach frontmatter (last_verified updated, source_memories merged)
              const finalContent = withFrontmatter(updated, { agentId, sourceMemoryIds: mergedSources, today });

              const draft = { workspaceKey, initialFile, verified, missing, staleKeys, finalContent, runStartedAt };
              if (!needsApproval) {
                const text = await commitKnowledge(ctx, memoryCtx, draft, false);
                return { content: [{ type: "text", text }] };
              }
              return { proposal: {
                tool: "knowledge_update", workspaceKey, staleKeys, finalContent, runStartedAt,
                verifiedIds: sourceMemoryIds, missingCount: missing.length,
                fileHash: knowledgeDigest(initialFile), pendingHash: knowledgeDigest(agentPending), sourceHash: knowledgeSourceHash(texts),
              } };
            });
          } catch (err) {
            await waitForTimeoutSettlement(err);
            if (err === unavailableError) return unavailable();
            // Die Ursache stand bisher nur im strukturierten Teil, der nicht
            // serialisiert wird — im Log blieb eine Meldung ohne Aussage, und
            // der Agent gab sie so an den Nutzer weiter. Am 09.09.2026 hat das
            // die Suche nach dem eigentlichen Fehler mehrfach in die Irre
            // gefuehrt. Klasse und Meldung gehoeren in die Zeile.
            // Nur die Klasse, niemals die Meldung: Provider-Fehler tragen
            // Prompt-Fragmente und Zugangsdaten, und genau das sichert
            // "Schicht 1.5 sanitizes provider failures in responses and logs"
            // zu. Die Klasse stand bisher nur im strukturierten Teil des
            // Log-Aufrufs, der nicht serialisiert wird — im Log blieb eine
            // Zeile ohne Aussage, und die Sammelformel "provider or file
            // operation unavailable" warf zwei verschiedene Ursachen
            // zusammen. Am 09.09.2026 hat das die Fehlersuche mehrfach in
            // die Irre gefuehrt.
            const errorClass = normalizedLlmErrorClass(err);
            host.logger.warn(`memory-lancedb-namespaced: knowledge_update failed (class=${errorClass})`);
            return { content: [{ type: "text", text: `knowledge_update failed (${errorClass}).` }] };
          } finally {
            // Release lock — only our own (a refused acquire holds nothing).
            try { knowledgeLock?.release(); } catch (_e) { dbg(_e); }
          }
          });
          return outcome.proposal ? propose(outcome.proposal) : outcome;
        },
      },
    ];
    return guardWorkspaceTools(workspaceTools, workspacePolicyGuard.decision(memoryCtx));
  };
}
