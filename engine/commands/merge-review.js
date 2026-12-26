import { sessionChatRoute } from "../../lib/chat-route.js";
/**
 * /plur1bus curation merges — owner-scoped review of daily compaction.
 * The router checks the human origin, destructive permission and workspace
 * policy before entering here. Neither a file path nor a partition is input.
 */
import { withMemoryWriteLock } from "../../lib/memory-write-lock.js";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { codeBlock, t } from "../../lib/i18n.js";
import { USER_PRINCIPAL_PATTERN } from "../../lib/memory-request-context.js";
import { buildRemPartition, buildRemPartitions } from "../../lib/dreaming/rem-dream.js";
import { applyReviewedCompaction, compactionProposalId, inspectCompactionProposal, isCompactionProposalFor, readCompactionProposals } from "../../lib/jobs/memory-compaction.js";
import { chatContextFromSessionKey, originRelation, verifyOwnerDirectChat } from "../../lib/recall-context.js";
import { isSuppressedType } from "../../lib/critical-review.js";
import { acquireJobLock, releaseJobLock } from "../../lib/job-lock.js";
import { waitForTimeoutSettlement } from "../../lib/with-timeout.js";
import { ensurePrivateDir } from "../../lib/private-fs.js";
import { writeFileAtomicSync } from "../../lib/atomic-file.js";
import { getProcessSingleton } from "../../lib/process-singleton.js";
import { appendDestructiveOpLog, appendJsonlLines, readLoggedEvents, resolveInside, safeAgentId } from "../../lib/sql-safety.js";
import { createConfirmation } from "../../lib/security.js";
import { completePendingConfirmation, rememberPendingConfirmation, resolveConfirmationIdentity } from "./command-helpers.js";
import { quoteReviewText, reviewPages } from "../tools/model-review.js";

const COMMAND = "/plur1bus curation merges";
const PAGE_SIZE = 10;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// OpenClaw can register a fresh engine per message. Only short-lived
// confirmation metadata survives a registration, never a store handle.
function confirmations() {
  return getProcessSingleton("plur1bus.merge-review.v1", () => ({
    confirmationStore: new Map(), confirmationIndex: new Map(),
  }));
}

// The journal remains the dedupe record even after a terminal receipt.
// The caller holds the review lock.
function expireLocked(ctx, item) {
  if (hasReceipt(item.receipt)) return;
  claim(item, "system", "expired");
  appendDestructiveOpLog(ctx.baseDbPath, {
    event: "compaction.review.expired", timestamp: new Date().toISOString(),
    agentId: item.partition.agentId, proposalId: item.id, result: "expired",
  });
}

function expire(ctx, item) {
  if (hasReceipt(item.receipt)) return;
  let lock;
  try {
    lock = acquireJobLock(resolveInside(item.reviews, "review.lock"));
  } catch (error) {
    if (!String(error?.message).startsWith("lock held")) throw error;
    return; // A decision is being recorded. The next scan settles the rest.
  }
  try {
    expireLocked(ctx, item);
  } finally {
    releaseJobLock(lock);
  }
}

// A scheduled run has no user principal. Discover journals for expiry only.
// The prefix narrows the search. Recompute the exact partition directory
// before writing a receipt. Never use these bindings to preview or approve.
async function* userJournals(ctx, agentId) {
  if (!ctx.neoRoot || !existsSync(ctx.neoRoot)) return;
  const root = resolveInside(ctx.neoRoot, "workspaces");
  if (!existsSync(root)) return;
  const prefix = ("acl-owner-v1_user_" + safeAgentId(agentId) + "_").slice(0, 80);
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !dir.name.startsWith(prefix)) continue;
    const ownerDir = resolveInside(root, dir.name);
    const journal = resolveInside(ownerDir, ".adaptive-learning", "merge-proposals.jsonl");
    if (!existsSync(journal)) continue;
    for await (const { aclBindings: acl } of readCompactionProposals(journal)) {
      if (acl?.scope !== "user" || acl.agentId !== agentId || acl.workspaceIdentity || !USER_PRINCIPAL_PATTERN.test(acl.ownerUserId)) continue;
      const partition = buildRemPartition(acl, { agentId, userPrincipal: acl.ownerUserId });
      const expected = ctx.createOwnerBoundNeoStore(partition).paths.workspaceDir;
      if (existsSync(expected) && resolveInside(expected, ".adaptive-learning", "merge-proposals.jsonl") === journal) {
        yield partition;
        break;
      }
    }
  }
}

/** Settle elapsed proposals without a transport, active user session or DB. */
export async function expireMergeReviews(ctx, memoryCtx) {
  const partitions = buildRemPartitions(memoryCtx);
  for await (const partition of userJournals(ctx, memoryCtx.agentId)) {
    if (!partitions.some(p => p.key === partition.key)) partitions.push(partition);
  }
  for await (const _ of scanProposals(ctx, memoryCtx, partitions)) { /* expiry is checked during the scan */ }
}

/** Read the owner's journal and settle elapsed entries without opening a DB. */
export async function* pendingProposals(ctx, memoryCtx, wanted) {
  yield* scanProposals(ctx, memoryCtx, buildRemPartitions(memoryCtx), wanted);
}

async function* scanProposals(ctx, memoryCtx, partitions, wanted) {
  const seen = new Set();
  for (const partition of partitions) {
    const ownerDir = ctx.createOwnerBoundNeoStore(partition).paths.workspaceDir;
    // Mirror runInternalJob('consolidate-daily'). Prior workspace proposals
    // already live in the host-resolved workspace, including across upgrades.
    const outputDir = partition.scope === "workspace" && memoryCtx.workspaceDir ? memoryCtx.workspaceDir : ownerDir;
    if (!existsSync(outputDir)) continue;
    const journal = resolveInside(outputDir, ".adaptive-learning", "merge-proposals.jsonl");
    if (!existsSync(journal)) continue;
    if (!existsSync(ownerDir)) ensurePrivateDir(ownerDir);
    const reviews = resolveInside(ownerDir, "merge-reviews");
    if (!existsSync(reviews)) ensurePrivateDir(reviews);
    for await (const action of readCompactionProposals(journal)) {
      if (!isCompactionProposalFor(action, partition)) continue;
      const id = compactionProposalId(action);
      if ((wanted && wanted !== id) || seen.has(id)) continue;
      seen.add(id);
      const receipt = resolveInside(reviews, id + ".jsonl");
      const retry = readClaim(receipt, id);
      if (hasReceipt(receipt) && (!retry || retry.actor !== memoryCtx.userPrincipal || retry.type !== action.type)) continue;
      const expiresAt = Number.isSafeInteger(action.proposedAt) ? action.proposedAt + 86_400_000 : 0;
      const item = { action, id, partition, outputDir, reviews, receipt, expiresAt, retry };
      if (Date.now() >= expiresAt) expire(ctx, item);
      else yield item;
    }
  }
}

function withPartition(ctx, memoryCtx, partition, work) {
  async function run(rawDb) {
    if (await rawDb.init() === false || !rawDb.table) throw new Error("partition unavailable");
    const db = ctx.createPartitionScopedDb(rawDb, partition, memoryCtx);
    return work(db);
  }
  if (partition.scope === "user") return ctx.sharedMemoryPool.withUserDb(memoryCtx, run);
  if (partition.scope === "workspace") return ctx.sharedMemoryPool.withWorkspaceDb(memoryCtx, run);
  return ctx.pool.withDb(memoryCtx.agentId, run);
}

function describe(type, de) {
  if (type === "merge") return de ? "Beide Originale archivieren und eine neue Erinnerung anlegen" : "Archive both originals and create a new memory";
  if (type === "delete") return de ? "Duplikat A archivieren und B behalten" : "Archive duplicate A and keep B";
  if (type === "mark_conflict") return de ? "Konflikt vermerken, beide behalten" : "Record conflict, keep both";
  return de ? "Ähnlichkeit vermerken, beide behalten" : "Record similarity, keep both";
}

/** Show the exact input and output. A long preview issues only a one-use
 * continuation token until the reviewer reaches its final page. */
function preview(memoryCtx, item, current, page, binding, de, button) {
  const { action, id, partition } = item;
  const body = [
    describe(action.type, de),
    ...current.rows.map((row, i) => {
      const { kind } = chatContextFromSessionKey(row.sessionKey);
      const level = current.levels[i] || (de ? "nicht eingestuft" : "unclassified");
      const author = row.sourceMessageRole === "user" ? (de ? "Nutzer" : "User")
        : row.sourceMessageRole === "assistant" ? (de ? "Agent" : "Assistant")
          : (de ? "Unbekannt" : "Unknown");
      const validity = `[${Number(row.validFrom || 0) || "−∞"}, ${Number(row.validUntil || 0) || "∞"})`;
      const typeLabel = row.type ? (de ? `Typ ${row.type}` : `type ${row.type}`) : "";
      return [(i ? "B " : "A ") + row.id, author, kind, level, ...(typeLabel ? [typeLabel] : []), validity].join(" · ") + "\n" + quoteReviewText(row.text);
    }),
    ...(action.type === "merge" ? [(de ? "Neue Erinnerung\n" : "New memory\n") + quoteReviewText(action.mergedText)] : []),
  ].join("\n\n");
  const pages = reviewPages(body);
  if (!pages[page]) throw new Error("invalid review page");
  const verb = page + 1 === pages.length ? "accept" : "more";
  const pending = createConfirmation({
    ...resolveConfirmationIdentity(memoryCtx), command: "merges-" + verb + "-" + binding, targetId: action.id,
  });
  pending.payload = { id, fingerprint: current.fingerprint, page: page + 1 };
  const header = [memoryCtx.agentId, partition.scope, id, (page + 1) + "/" + pages.length].join(" · ");
  if (button) {
    pending.expiresAt = item.expiresAt;
    return {
      text: [header, pages[page]].join("\n"),
      reviewPage: { id, canReject: current.canReject, expiresAt: item.expiresAt, next: verb === "more" ? page + 1 : null, pending },
    };
  }
  const { confirmationStore, confirmationIndex } = confirmations();
  rememberPendingConfirmation(confirmationStore, confirmationIndex, pending);
  return { text: [
    header,
    codeBlock(pages[page]), "", COMMAND + " " + verb + " " + pending.nonce,
    ...(current.canReject ? [COMMAND + " reject " + id] : []),
  ].join("\n") };
}

// The first line is durable before the database changes. A file without a
// line end (full disk, crash) therefore proves that nothing was started.
function hasReceipt(path) {
  return existsSync(path) && readFileSync(path, "utf8").includes("\n");
}

// A fail-closed durable claim survives restarts, competing previews and a
// crash between database and receipt writes. No card text enters the audit.
function readClaim(path, id) {
  if (!hasReceipt(path)) return null;
  const [head, ...rest] = readFileSync(path, "utf8").split("\n").filter(line => line.trim());
  let first;
  try {
    first = JSON.parse(head);
  } catch {
    // An unreadable claim blocks only its own proposal.
    return null;
  }
  let phase = first?.status;
  for (const line of rest) {
    // A cut-off outcome leaves the claim at its last known phase. The retry
    // still checks the live rows and the replacement before it changes them.
    try { phase = JSON.parse(line)?.status; } catch { continue; }
  }
  return first?.id === id && first.status === "applying" && (first.type === "delete" || (first.type === "merge" && first.mergedId))
    && ["applying", "failed", "archived"].includes(phase) ? { ...first, phase } : null;
}

// Only the holder of the review lock writes a first line, so replacing an
// unfinished file cannot drop another reviewer's decision.
function claim(item, actor, status, reservation = {}) {
  if (hasReceipt(item.receipt)) throw Object.assign(new Error("proposal is already decided"), { code: "EEXIST" });
  const line = JSON.stringify({ ...reservation, status, actor, id: item.id, type: item.action.type, at: Date.now() }) + "\n";
  writeFileAtomicSync(item.receipt, line, { mode: 0o600 });
}

export function reviewBinding(ctx, memoryCtx) {
  return digest([ctx.baseDbPath, ctx.cfg?.reembedding?.activeGeneration, ctx.cfg?.neo?.statePath,
    memoryCtx.agentId, memoryCtx.userPrincipal, memoryCtx.workspaceIdentity,
    memoryCtx.workspaceDir, memoryCtx.sessionKey, memoryCtx.conversationPrincipal]);
}

function inspectionOptions(ctx, memoryCtx, item, db) {
  return {
    partition: item.partition, requestContext: memoryCtx, logger: ctx.host.logger, baseDbPath: ctx.baseDbPath,
    recoveringDelete: item.retry?.type === "delete", recoveryId: item.retry?.mergedId, outputDir: item.outputDir,
    sensitivityStore: ctx.sensitivityStore || db.sensitivityStore,
    hideTypes: ctx.cfg?.criticalPush?.hideTypes,
  };
}

// A partition can contain several peers. Authorize the live rows even
// for legacy journal snapshots, which need not carry a chat binding.
async function inspectForChat(ctx, memoryCtx, item, db, opts = inspectionOptions(ctx, memoryCtx, item, db)) {
  if (item.retry && item.retry.binding !== reviewBinding(ctx, memoryCtx)) return null;
  const current = await inspectCompactionProposal(db.table, item.action, opts);
  if (!current || (item.retry && item.retry.fingerprint !== current.fingerprint) || current.rows.some((row, index) => {
    if (isSuppressedType(row.type, ctx.cfg?.criticalPush?.hideTypes)) return true;
    const chat = sessionChatRoute(row.sessionKey);
    if (chat.kind !== "direct") {
      if (chat.kind === "unknown" && row.sessionKey) return true;
      const ownerDirect = verifyOwnerDirectChat({
        memoryCtx, agentId: memoryCtx.agentId, sessionKey: memoryCtx.sessionKey,
        owners: ctx.cfg?.recall?.contextWeighting?.owners,
        hostConfig: ctx.host.config?.(),
      });
      if (chat.kind === "unknown") return originRelation(row, { kind: "direct", ownerDirect }) !== "sameChat";
      // Even the owner may only review classified, non-confidential group sources in a DM.
      return !ownerDirect || !current.levels[index] || current.levels[index] === "confidential";
    }
    const { provider, accountId: account, peerId } = chat;
    return provider !== memoryCtx.channel?.toLowerCase()
      || (account && account !== memoryCtx.accountId?.toLowerCase())
      || peerId !== memoryCtx.userId?.toLowerCase();
  })) return null;
  if (item.retry?.phase === "archived" && !current.archived) return null;
  current.canReject = !item.retry || (item.retry.phase === "failed" && !current.replacement && !current.archived);
  return current;
}

/** Check both live originals before listing, reserving or rejecting a proposal. */
export async function canReviewMerge(ctx, memoryCtx, item) {
  return withPartition(ctx, memoryCtx, item.partition, async db =>
    Boolean(await inspectForChat(ctx, memoryCtx, item, db)));
}

/** Reject only the ids covered by this review. A summary scans the journal once. */
export async function rejectMergeProposals(ctx, memoryCtx, ids) {
  const targets = new Set(ids);
  let count = 0;
  for await (const item of pendingProposals(ctx, memoryCtx)) {
    if (!targets.has(item.id)) continue;
    const lock = acquireJobLock(resolveInside(item.reviews, "review.lock"));
    try {
      if (hasReceipt(item.receipt)) {
        const retry = readClaim(item.receipt, item.id);
        if (!retry || retry.phase !== "failed" || retry.actor !== memoryCtx.userPrincipal) continue;
        const rejected = await withPartition(ctx, memoryCtx, item.partition, db =>
          withMemoryWriteLock([item.action.id, item.action.targetId, retry.mergedId].filter(Boolean).map(id => db.writeKey?.(id) || id), async () => {
            const current = await inspectForChat(ctx, memoryCtx, { ...item, retry }, db);
            if (!current?.canReject || Date.now() >= item.expiresAt) return false;
            appendJsonlLines(item.receipt, [{ status: "rejected", actor: retry.actor, at: Date.now() }], { flush: true });
            return true;
          }));
        if (rejected) count++;
        continue;
      }
      if (!await canReviewMerge(ctx, memoryCtx, item)) continue;
      if (Date.now() >= item.expiresAt) {
        expireLocked(ctx, item);
        continue;
      }
      claim(item, memoryCtx.userPrincipal, "rejected");
      count++;
      if (count === targets.size) break;
    } catch (err) {
      await waitForTimeoutSettlement(err);
      throw err;
    } finally {
      releaseJobLock(lock);
    }
  }
  return count;
}

export function isPrivateReviewer(memoryCtx) {
  return memoryCtx?.chatKind === "private" && Boolean(memoryCtx.userPrincipal && memoryCtx.userId
    && memoryCtx.conversationPrincipal && memoryCtx.agentId) && memoryCtx.trust !== "inferred";
}

/** A host-authenticated, private chat invocation after the router's auth gates. */
export async function runMergeReview(ctx, memoryCtx, args, lang = "en", button = null) {
  const de = lang === "de";
  let claimed = false;
  const unavailable = { ...(button && { retry: true }), text: de ? "Vorschlag nicht verfügbar oder Freigabe abgelaufen." : "Proposal unavailable or confirmation expired." };
  if (!isPrivateReviewer(memoryCtx)) return unavailable;
  const [verb = "list", input] = args;
  if (args.length > 2 || !["list", "preview", "more", "accept", "reject"].includes(verb)) {
    return { text: COMMAND + " list [page] | preview <id> | more <token> | accept <token> | reject <id>" };
  }
  const binding = reviewBinding(ctx, memoryCtx);
  let lock;
  try {
    if (verb === "list") {
      const page = Number(input ?? 1);
      if (!Number.isSafeInteger(page) || page < 1) return unavailable;
      const lines = [];
      let index = 0;
      for await (const item of pendingProposals(ctx, memoryCtx)) {
        const current = await withPartition(ctx, memoryCtx, item.partition, db => inspectForChat(ctx, memoryCtx, item, db));
        if (!current) continue;
        const { id, action, partition } = item;
        if (++index <= (page - 1) * PAGE_SIZE) continue;
        if (index > page * PAGE_SIZE) {
          lines.push(COMMAND + " list " + (page + 1));
          break;
        }
        lines.push(id + " · " + partition.scope + " · " + describe(action.type, de)
          + (current.canReject ? " · " + COMMAND + " reject " + id : ""));
      }
      // Reviewed proposals shorten the list below a page that was offered before.
      if (!lines.length && index) return { text: (de ? "Auf dieser Seite stehen keine Vorschläge mehr." : "No proposals left on this page.") + "\n" + COMMAND + " list" };
      if (!lines.length) return { text: de ? "Keine offenen Vorschläge." : "No pending proposals." };
      return { text: [...lines, "", COMMAND + " preview <id>"].join("\n") };
    }
    let payload;
    if (verb === "accept" || verb === "more") {
      // Button tokens are held only in the authenticated one-shot ticket.
      const state = button ? { confirmationStore: new Map(), confirmationIndex: new Map() } : confirmations();
      if (button) rememberPendingConfirmation(state.confirmationStore, state.confirmationIndex, button.pending);
      const { pending } = completePendingConfirmation({
        ...state,
        expectedCommand: "merges-" + verb + "-" + binding, memoryCtx, nonce: input,
      });
      if (!pending?.payload) return unavailable;
      payload = pending.payload;
    }
    const id = payload?.id || input;
    if (!/^[a-f0-9]{24}$/.test(id)) return unavailable;
    if (verb === "reject") {
      if (!await rejectMergeProposals(ctx, memoryCtx, [id])) return unavailable;
      return { text: de ? "Abgelehnt. Beide Erinnerungen bleiben unverändert." : "Rejected. Both memories are unchanged." };
    }
    for await (const item of pendingProposals(ctx, memoryCtx, id)) {
      const { partition, action, reviews, receipt } = item;
      if (button && action.type === "mark_redundant") return unavailable;
      if (verb === "accept") {
        ensurePrivateDir(reviews);
        lock = acquireJobLock(resolveInside(reviews, "review.lock"));
        if (hasReceipt(receipt) && (!item.retry || !readClaim(receipt, id))) return unavailable;
      }
      const settle = lock ? expireLocked : expire;
      return await withPartition(ctx, memoryCtx, partition, async db => {
        const opts = inspectionOptions(ctx, memoryCtx, item, db);
        const current = await inspectForChat(ctx, memoryCtx, item, db, opts);
        if (!current || (payload && payload.fingerprint !== current.fingerprint)) return unavailable;
        if (Date.now() >= item.expiresAt) {
          settle(ctx, item);
          return { text: t("review.expired", { lang }) };
        }
        if (verb !== "accept") return preview(memoryCtx, item, current, payload?.page || 0, binding, de, button);
        if (action.type === "merge" && !current.archived) {
          const vector = await ctx.embeddings.embed(action.mergedText, { agentId: memoryCtx.agentId });
          if (!vector?.length || vector.length !== current.rows[0].vector?.length
            || !Array.from(vector).every(Number.isFinite)) return unavailable;
          opts.preparedVector = vector;
        }
        if (Date.now() >= item.expiresAt) {
          settle(ctx, item);
          return { text: t("review.expired", { lang }) };
        }
        if (db.readOnly) return unavailable;
        db.writeGate?.("compaction-review");
        if (action.type === "merge") opts.mergedId = item.retry?.mergedId || randomUUID();
        if (!item.retry) claim(item, memoryCtx.userPrincipal, "applying",
          { mergedId: opts.mergedId, fingerprint: current.fingerprint, binding });
        claimed = true;
        let result;
        let audited = true;
        try {
          result = await applyReviewedCompaction(db, action, { ...opts, fingerprint: current.fingerprint });
        } finally {
          // Even a partially applied merge may already have archived a source.
          if (action.type === "merge" || action.type === "delete") {
            const auditPath = resolveInside(ctx.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl");
            const recorded = current.archived && result?.ok && existsSync(auditPath)
              && readLoggedEvents(auditPath, id).some(event => event.event === "compaction.review"
                && event.proposalId === id && event.mergedId === opts.mergedId
                && event.actorPrincipal === memoryCtx.userPrincipal && event.result === "applied");
            audited = recorded || appendDestructiveOpLog(ctx.baseDbPath, {
              event: "compaction.review", timestamp: new Date().toISOString(),
              actorPrincipal: memoryCtx.userPrincipal, agentId: memoryCtx.agentId, scope: partition.scope,
              proposalId: id, action: action.type, sourceIds: [action.id, action.targetId],
              mergedId: result?.mergedId || opts.mergedId, result: result?.ok ? "applied" : "failed",
            });
          }
          ctx.runtimeScheduler?.invalidateRecallCache?.();
        }
        appendJsonlLines(receipt, [{
          status: result.ok ? (audited ? "accepted" : "archived") : "failed", at: Date.now(), error: result.error,
        }], { flush: true });
        if (!audited) return { text: de
          ? "Ergebnis konnte nicht protokolliert werden. Bitte den Status prüfen."
          : "Outcome audit unavailable. Check the proposal status." };
        if (!result.ok) return { text: de ? "Zusammenführung fehlgeschlagen. Bitte den Status prüfen." : "Could not apply proposal. Check its status." };
        if (action.type === "merge") return { text: de
          ? "Angenommen. Die neue Erinnerung ist gespeichert und beide Originale sind archiviert."
          : "Accepted. The new memory was saved and both originals were archived." };
        if (action.type === "delete") return { text: de
          ? "Angenommen. Duplikat A ist archiviert. B bleibt aktiv."
          : "Accepted. Duplicate A was archived. B remains active." };
        return { text: de ? "Angenommen. Beide Erinnerungen bleiben unverändert." : "Accepted. Both memories are unchanged." };
      });
    }
    return unavailable;
  } catch (err) {
    await waitForTimeoutSettlement(err);
    return { ...(button && !claimed && { retry: true }), text: de ? "Prüfung nicht abgeschlossen. Bitte den Status prüfen." : "Review incomplete. Check its status." };
  } finally {
    releaseJobLock(lock);
  }
}
