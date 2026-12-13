/**
 * /plur1bus curation merges — owner-scoped review of daily compaction.
 * The router checks the human origin, destructive permission and workspace
 * policy before entering here. Neither a file path nor a partition is input.
 */
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { buildRemPartitions } from "../../lib/dreaming/rem-dream.js";
import { applyReviewedCompaction, inspectCompactionProposal, isCompactionProposalFor } from "../../lib/jobs/memory-compaction.js";
import { chatContextFromSessionKey, effectiveSensitivity } from "../../lib/recall-context.js";
import { isSuppressedType } from "../../lib/critical-review.js";
import { acquireJobLock, releaseJobLock } from "../../lib/job-lock.js";
import { ensurePrivateDir } from "../../lib/private-fs.js";
import { getProcessSingleton } from "../../lib/process-singleton.js";
import { appendDestructiveOpLog, resolveInside } from "../../lib/sql-safety.js";
import { createConfirmation } from "../../lib/security.js";
import { completePendingConfirmation, rememberPendingConfirmation, resolveConfirmationIdentity } from "./command-helpers.js";
import { quoteReviewText } from "../tools/model-review.js";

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

// The same action may occur every night. Ignore the batch date and model's
// explanation, but bind the decision to both snapshots and the exact result.
function proposalId(action) {
  return digest([action.type, action.id, action.targetId, action.aclBindings, action.expectedRows, action.mergedText]).slice(0, 24);
}

async function* pendingProposals(ctx, memoryCtx, wanted) {
  const seen = new Set();
  for (const partition of buildRemPartitions(memoryCtx)) {
    const ownerDir = ctx.createOwnerBoundNeoStore(partition).paths.workspaceDir;
    // Mirror runInternalJob('consolidate-daily'). Prior workspace proposals
    // already live in the host-resolved workspace, including across upgrades.
    const outputDir = partition.scope === "workspace" && memoryCtx.workspaceDir ? memoryCtx.workspaceDir : ownerDir;
    if (!existsSync(outputDir)) continue;
    const journal = resolveInside(outputDir, ".adaptive-learning", "merge-proposals.jsonl");
    if (!existsSync(journal)) continue;
    const reviews = existsSync(ownerDir) ? resolveInside(ownerDir, "merge-reviews") : join(ownerDir, "merge-reviews");
    const input = createReadStream(journal, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let batch;
        try { batch = JSON.parse(line); } catch { continue; }
        if (batch?.status !== "pending" || !Array.isArray(batch.actions)) continue;
        for (const action of batch.actions) {
          if (!isCompactionProposalFor(action, partition)) continue;
          const id = proposalId(action);
          if ((wanted && wanted !== id) || seen.has(id)) continue;
          seen.add(id);
          const receipt = join(reviews, id + ".jsonl");
          if (!existsSync(receipt)) yield { action, id, partition, outputDir, reviews, receipt };
        }
      }
    } finally {
      lines.close();
      input.destroy();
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
function preview(memoryCtx, item, current, page, binding, de) {
  const { action, id, partition } = item;
  const body = [
    describe(action.type, de),
    ...current.rows.map((row, i) => {
      const { kind } = chatContextFromSessionKey(row.sessionKey);
      const level = effectiveSensitivity(row).sensitivity || (de ? "nicht eingestuft" : "unclassified");
      return [(i ? "B " : "A ") + row.id, kind, level].join(" · ") + "\n" + quoteReviewText(row.text);
    }),
    ...(action.type === "merge" ? [(de ? "Neue Erinnerung\n" : "New memory\n") + quoteReviewText(action.mergedText)] : []),
  ].join("\n\n");
  const pages = body.match(/[\s\S]{1,1400}/gu);
  const verb = page + 1 === pages.length ? "accept" : "more";
  const pending = createConfirmation({
    ...resolveConfirmationIdentity(memoryCtx), command: "merges-" + verb + "-" + binding, targetId: action.id,
  });
  pending.payload = { id, fingerprint: current.fingerprint, page: page + 1 };
  const { confirmationStore, confirmationIndex } = confirmations();
  rememberPendingConfirmation(confirmationStore, confirmationIndex, pending);
  return { text: [
    [memoryCtx.agentId, partition.scope, id, (page + 1) + "/" + pages.length].join(" · "),
    pages[page], "", COMMAND + " " + verb + " " + pending.nonce, COMMAND + " reject " + id,
  ].join("\n") };
}

// A fail-closed durable claim survives restarts, competing previews and a
// crash between database and receipt writes. No card text enters the audit.
function claim(item, actor, status) {
  const line = JSON.stringify({ status, actor, id: item.id, type: item.action.type, at: Date.now() }) + "\n";
  writeFileSync(item.receipt, line, { flag: "wx", mode: 0o600, flush: true });
}

/** A host-authenticated, private chat invocation after the router's auth gates. */
export async function runMergeReview(ctx, memoryCtx, args, lang = "en") {
  const de = lang === "de";
  const unavailable = { text: de ? "Vorschlag nicht verfügbar oder Freigabe abgelaufen." : "Proposal unavailable or confirmation expired." };
  if (memoryCtx?.chatKind !== "private" || !memoryCtx.userPrincipal || !memoryCtx.userId
    || !memoryCtx.conversationPrincipal || !memoryCtx.agentId || memoryCtx.trust === "inferred") return unavailable;
  const [verb = "list", input] = args;
  if (args.length > 2 || !["list", "preview", "more", "accept", "reject"].includes(verb)) {
    return { text: COMMAND + " list [page] | preview <id> | more <token> | accept <token> | reject <id>" };
  }
  const binding = digest([ctx.baseDbPath, ctx.cfg?.reembedding?.activeGeneration, ctx.cfg?.neo?.statePath,
    memoryCtx.agentId, memoryCtx.userPrincipal, memoryCtx.workspaceIdentity,
    memoryCtx.workspaceDir, memoryCtx.sessionKey, memoryCtx.conversationPrincipal]);
  let lock;
  try {
    if (verb === "list") {
      const page = Number(input ?? 1);
      if (!Number.isSafeInteger(page) || page < 1) return unavailable;
      const lines = [];
      let index = 0;
      for await (const { id, action, partition } of pendingProposals(ctx, memoryCtx)) {
        if (++index <= (page - 1) * PAGE_SIZE) continue;
        if (index > page * PAGE_SIZE) {
          lines.push(COMMAND + " list " + (page + 1));
          break;
        }
        lines.push(id + " · " + partition.scope + " · " + describe(action.type, de));
      }
      if (!lines.length) return { text: de ? "Keine offenen Vorschläge." : "No pending proposals." };
      return { text: [...lines, "", COMMAND + " preview <id>", COMMAND + " reject <id>"].join("\n") };
    }
    let payload;
    if (verb === "accept" || verb === "more") {
      const { pending } = completePendingConfirmation({
        ...confirmations(),
        expectedCommand: "merges-" + verb + "-" + binding, memoryCtx, nonce: input,
      });
      if (!pending?.payload) return unavailable;
      payload = pending.payload;
    }
    const id = payload?.id || input;
    if (!/^[a-f0-9]{24}$/.test(id)) return unavailable;
    for await (const item of pendingProposals(ctx, memoryCtx, id)) {
      const { partition, action, outputDir, reviews, receipt } = item;
      if (verb === "accept" || verb === "reject") {
        ensurePrivateDir(reviews);
        lock = acquireJobLock(join(reviews, "review.lock"));
        if (existsSync(receipt)) return unavailable;
      }
      if (verb === "reject") {
        claim(item, memoryCtx.userPrincipal, "rejected");
        return { text: de ? "Abgelehnt. Beide Erinnerungen bleiben unverändert." : "Rejected. Both memories are unchanged." };
      }
      return await withPartition(ctx, memoryCtx, partition, async db => {
        const opts = { partition, requestContext: memoryCtx, logger: ctx.host.logger, outputDir, baseDbPath: ctx.baseDbPath };
        const current = await inspectCompactionProposal(db.table, action, opts);
        if (!current || (payload && payload.fingerprint !== current.fingerprint)
          || current.rows.some(row => isSuppressedType(row.type, ctx.cfg?.criticalPush?.hideTypes))) return unavailable;
        if (verb !== "accept") return preview(memoryCtx, item, current, payload?.page || 0, binding, de);
        if (action.type === "merge") {
          const vector = await ctx.embeddings.embed(action.mergedText, { agentId: memoryCtx.agentId });
          if (!vector?.length || vector.length !== current.rows[0].vector?.length
            || !Array.from(vector).every(Number.isFinite)) return unavailable;
          opts.preparedVector = vector;
        }
        if (db.readOnly) return unavailable;
        db.writeGate?.("compaction-review");
        claim(item, memoryCtx.userPrincipal, "applying");
        let result;
        let audited = true;
        try {
          result = await applyReviewedCompaction(db, action, { ...opts, fingerprint: current.fingerprint });
        } finally {
          // Even a partially applied merge may already have archived a source.
          if (action.type === "merge" || action.type === "delete") {
            audited = appendDestructiveOpLog(ctx.baseDbPath, {
              event: "compaction.review", timestamp: new Date().toISOString(),
              actorPrincipal: memoryCtx.userPrincipal, agentId: memoryCtx.agentId, scope: partition.scope,
              proposalId: id, action: action.type, sourceIds: [action.id, action.targetId],
              mergedId: result?.mergedId, result: result?.ok ? "applied" : "failed",
            });
          }
          ctx.runtimeScheduler?.invalidateRecallCache?.();
        }
        appendFileSync(receipt, JSON.stringify({
          status: result.ok ? "accepted" : "failed", at: Date.now(), error: result.error,
        }) + "\n", { flush: true });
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
  } catch {
    return { text: de ? "Prüfung nicht abgeschlossen. Bitte den Status prüfen." : "Review incomplete. Check its status." };
  } finally {
    releaseJobLock(lock);
  }
}
