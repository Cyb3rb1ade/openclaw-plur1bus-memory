/**
 * OpenClaw can register a different engine for every turn. A tool receives only an opaque
 * proposal id. The private command issues a separate, human-only nonce after
 * showing the proposed change. Nothing here is registered as a model tool.
 */
import { createHash, randomUUID } from "node:crypto";
import { getProcessSingleton } from "../../lib/process-singleton.js";
import { createConfirmation, isAuthorized } from "../../lib/security.js";
import { appendDestructiveOpLog } from "../../lib/sql-safety.js";
import { chatContextFromSessionKey } from "../../lib/recall-context.js";
import { completePendingConfirmation, rememberPendingConfirmation, resolveConfirmationIdentity } from "../commands/command-helpers.js";

const COMMAND = "review-op";
const MAX_PENDING = 32;
const MAX_PER_ACTOR = 8;
const MAX_AGE = 10 * 60_000;
const toolReply = (text) => ({ content: [{ type: "text", text }] });

// The tool often has no conversationPrincipal or chatId. Its host-bound
// session key includes the peer and thread. The command must match it exactly
// and additionally prove the persisted conversation for the nonce exchange.
function binding(ctx, cfg) {
  const { userPrincipal, userId, agentId, workspaceDir, workspaceIdentity, sessionKey } = ctx;
  const chat = chatContextFromSessionKey(sessionKey);
  if (chat.kind !== "direct" || ctx.chatKind === "group" || !userPrincipal || !workspaceDir || !workspaceIdentity
      || !sessionKey.startsWith(`agent:${agentId}:`)) return "";
  const [channel, account, , ...peer] = chat.chatKey.split(":");
  const chatId = ctx.chatId || peer.join(":");
  if (channel !== ctx.channel.toLowerCase() || (account && account !== ctx.accountId.toLowerCase())
      || chatId.toLowerCase() !== peer.join(":") || userId?.toLowerCase() !== peer.join(":")) return "";
  if (!isAuthorized({ ...ctx, chatId }, cfg, { destructive: true, chatKind: "private" }).authorized) return "";
  return JSON.stringify([userPrincipal, agentId, workspaceDir, workspaceIdentity, sessionKey, chatId]);
}

/** Quote untrusted text, including line breaks, bidi controls and embedded slash commands. */
export function quoteReviewText(text) {
  return JSON.stringify(String(text)).replace(/[\u200b-\u200f\u2028-\u202e\u2066-\u2069/<>`\[\]]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

// Proposals may outlive the registration that created them. Keep only
// snapshots and confirmation data here, never a database lease or callback.
function registry() {
  return getProcessSingleton("plur1bus.model-review.v1", () => ({
    records: new Map(), confirmationStore: new Map(), confirmationIndex: new Map(),
  }));
}

function remove(entry) {
  const { records, confirmationStore, confirmationIndex } = registry();
  clearTimeout(entry.timer);
  records.delete(entry.id);
  if (entry.nonce) {
    confirmationStore.delete(`${entry.nonce}:${entry.id}`);
    confirmationIndex.delete(entry.nonce);
  }
}

/**
 * Build the proposal queue shared by the tool factory and human command router.
 * @param {object} deps Engine configuration, audit root, active database and review handler.
 * @returns {object} Bounded proposal queue and its command handler.
 */
export function createModelReview({ cfg, baseDbPath, activeRoot, review }) {
  const { records, confirmationStore, confirmationIndex } = registry();
  const store = JSON.stringify([baseDbPath, activeRoot]);
  let closed = false;
  const enabled = () => !closed && cfg.security?.allowModelDestructiveMemoryOps !== false;
  const audit = (entry, result) => appendDestructiveOpLog(baseDbPath, {
    event: "model.review", timestamp: new Date().toISOString(), result,
    proposalId: entry.id, tool: entry.tool, agentId: entry.agentId,
    actorPrincipal: entry.actorPrincipal, ...(entry.memoryId ? { memoryId: entry.memoryId } : {}),
  });
  // Each operation reloads its source on both preview and commit. It must
  // call authorize() synchronously after revalidation and before any write.
  const proposed = entry => toolReply(`No change made. Ask the user to review this ${entry.tool} proposal within 10 minutes in this private chat:\n/plur1bus review-op ${entry.id}`);
  function propose({ memoryCtx, ...draft }) {
    const { tool, memoryId } = draft;
    const identity = binding(memoryCtx, cfg);
    if (!enabled() || !identity) return toolReply(`${tool} requires an authorized private chat for human review.`);
    const key = createHash("sha256").update(JSON.stringify(tool === "memory_forget"
      ? [tool, memoryId, draft.revision] : { ...draft, runStartedAt: undefined })).digest("hex");
    let pending = 0;
    for (const entry of records.values()) {
      if (entry.expiresAt <= Date.now()) { remove(entry); continue; }
      if (entry.agentId !== memoryCtx.agentId || entry.actorPrincipal !== memoryCtx.userPrincipal) continue;
      pending++;
      // A retry never extends the original expiry or crosses a chat or generation.
      if (entry.store === store && entry.identity === identity && entry.key === key) return proposed(entry);
    }
    if (pending >= MAX_PER_ACTOR || records.size >= MAX_PENDING) {
      return toolReply("Review queue full. Try again after earlier proposals expire.");
    }
    const entry = {
      id: randomUUID(), key, tool, memoryId, identity, agentId: memoryCtx.agentId,
      actorPrincipal: memoryCtx.userPrincipal, expiresAt: Date.now() + MAX_AGE,
      store, draft, lastPage: 0,
    };
    if (!audit(entry, "proposed")) return toolReply("Review audit unavailable. No change made.");
    entry.timer = setTimeout(remove, MAX_AGE, entry);
    entry.timer.unref();
    records.set(entry.id, entry);
    return proposed(entry);
  }

  async function run(memoryCtx, args, lang = "en") {
    const de = lang === "de";
    const unavailable = () => ({ text: de
      ? "Freigabe nicht verfügbar. Nutze den ursprünglichen Direktchat und einen gültigen Vorschlag."
      : "Review unavailable. Use the original private chat and a current proposal." });
    if (!enabled() || memoryCtx.chatKind !== "private" || !memoryCtx.conversationPrincipal) return unavailable();
    const [action, id] = args;
    const confirm = action === "confirm";
    const reject = action === "reject";
    if (args.length > 2 || ((confirm || reject) && !id)) return unavailable();
    const pending = confirm && confirmationStore.get(confirmationIndex.get(id));
    const entry = records.get(confirm ? pending?.targetId : reject ? id : action);
    if (!entry || entry.store !== store || entry.identity !== binding(memoryCtx, cfg) || entry.expiresAt <= Date.now()
        || (entry.conversation && entry.conversation !== memoryCtx.conversationPrincipal)) return unavailable();
    if (reject) {
      remove(entry);
      if (!audit(entry, "rejected")) return { text: de ? "Vorschlag verworfen. Protokoll nicht verfügbar." : "Proposal discarded. Audit unavailable." };
      return { text: de ? "Vorschlag abgelehnt. Nichts geändert." : "Proposal rejected. No change made." };
    }
    if (confirm) {
      if (entry.nonce !== id || !completePendingConfirmation({
        confirmationStore, confirmationIndex, expectedCommand: COMMAND, memoryCtx, nonce: id,
      }).pending) return unavailable();
      remove(entry); // Consume before the first await, including on failure.
      let authorized = false;
      try {
        const text = await review(memoryCtx, entry.draft, () => {
          if (authorized || !enabled() || entry.expiresAt <= Date.now() || !audit(entry, "approved")) {
            throw new Error("review authorization unavailable");
          }
          authorized = true;
        }, de);
        if (authorized && text) {
          const warning = de ? "Ergebnis konnte nicht protokolliert werden." : "Outcome audit unavailable.";
          return { text: audit(entry, "applied") ? text : `${text} ${warning}` };
        }
        audit(entry, "stale");
        return { text: de ? "Der Vorschlag ist veraltet oder nicht verfügbar. Fordere einen neuen an." : "Proposal is stale or unavailable. Request a new proposal." };
      } catch {
        audit(entry, "failed");
        return { text: de ? "Vorgang fehlgeschlagen. Prüfe vor einem neuen Versuch den aktuellen Stand." : "Could not complete the operation. Check its status before retrying." };
      }
    }

    const page = id === undefined ? 1 : Number(id);
    if (!Number.isSafeInteger(page) || page < 1 || page > entry.lastPage + 1) return unavailable();
    entry.conversation = memoryCtx.conversationPrincipal;
    entry.germanPreview ??= de; // The page boundaries must not move when a locale changes.
    let preview;
    try {
      preview = await review(memoryCtx, entry.draft, null, entry.germanPreview);
    } catch {
      return unavailable();
    }
    if (!preview || !records.has(entry.id) || entry.expiresAt <= Date.now()) return unavailable();
    // Unicode mode never splits a surrogate pair between messages.
    const pages = preview.match(/[\s\S]{1,1400}/gu);
    if (!pages?.[page - 1]) return unavailable();
    entry.lastPage = Math.max(entry.lastPage, page);
    const lines = [`${entry.tool} · ${entry.agentId} · ${page}/${pages.length}`, pages[page - 1], ""];
    if (page < pages.length) {
      lines.push(`/plur1bus review-op ${entry.id} ${page + 1}`);
    } else {
      if (!entry.nonce) {
        const token = createConfirmation({ ...resolveConfirmationIdentity(memoryCtx), command: COMMAND, targetId: entry.id });
        token.expiresAt = entry.expiresAt;
        rememberPendingConfirmation(confirmationStore, confirmationIndex, token);
        entry.nonce = token.nonce;
      }
      lines.push(`/plur1bus review-op confirm ${entry.nonce}`);
    }
    lines.push(`/plur1bus review-op reject ${entry.id}`);
    return { text: lines.join("\n") };
  }
  return {
    propose, run,
    canPropose: memoryCtx => enabled() && Boolean(binding(memoryCtx, cfg)),
    close() { closed = true; },
  };
}
