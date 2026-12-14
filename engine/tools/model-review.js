/**
 * OpenClaw can register a different engine for every turn. A tool receives
 * only a dispatch notice or the opaque id for manual review. Text and button
 * approvals use separate nonces issued on the last page of the preview.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { writeFileAtomicSync } from "../../lib/atomic-file.js";
import { acquireJobLock, releaseJobLock } from "../../lib/job-lock.js";
import { ensurePrivateDir } from "../../lib/private-fs.js";
import { t } from "../../lib/i18n.js";
import { createConfirmation, isAuthorized, validateConfirmation } from "../../lib/security.js";
import { appendDestructiveOpLog, resolveInside, safeAgentId } from "../../lib/sql-safety.js";
import { chatContextFromSessionKey } from "../../lib/recall-context.js";
import { resolveConfirmationIdentity } from "../commands/command-helpers.js";

const COMMAND = "review-op";
const MAX_PENDING = 32;
const MAX_PER_ACTOR = 8;
const MAX_AGE = 24 * 60 * 60_000;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const toolReply = (text) => ({ content: [{ type: "text", text }] });

// The tool often has no conversationPrincipal or chatId. Its host-bound
// session key includes the peer and thread. The command must match it exactly
// and additionally prove the persisted conversation for the nonce exchange.
function binding(ctx, cfg) {
  const { userPrincipal, userId, agentId, workspaceDir, workspaceIdentity, sessionKey } = ctx;
  // An app main session carries no DM address in the session key. It
  // needs its own named sender, explicit owner mapping and private ACL.
  // Only the device-bound inbound adapter can issue the answer ticket.
  if (ctx.channel === "webchat" && sessionKey === "agent:" + agentId + ":main" && userPrincipal
      && workspaceDir && workspaceIdentity && ctx.chatKind === "private" && ctx.chatId === userId
      && cfg.recall?.contextWeighting?.owners?.[agentId]?.includes("webchat:" + userId)
      && isAuthorized(ctx, cfg, { destructive: true, chatKind: "private" }).authorized) {
    return digest([userPrincipal, agentId, workspaceDir, workspaceIdentity, sessionKey, userId]);
  }
  const chat = chatContextFromSessionKey(sessionKey);
  if (chat.kind !== "direct" || ctx.chatKind === "group" || !userPrincipal || !workspaceDir || !workspaceIdentity
      || !sessionKey.startsWith(`agent:${agentId}:`)) return "";
  const [channel, account, , ...peer] = chat.chatKey.split(":");
  const chatId = ctx.chatId || peer.join(":");
  if (channel !== ctx.channel.toLowerCase() || (account && account !== ctx.accountId.toLowerCase())
      || chatId.toLowerCase() !== peer.join(":") || userId?.toLowerCase() !== peer.join(":")) return "";
  if (!isAuthorized({ ...ctx, chatId }, cfg, { destructive: true, chatKind: "private" }).authorized) return "";
  return digest([userPrincipal, agentId, workspaceDir, workspaceIdentity, sessionKey, chatId]);
}

/** Quote untrusted text, including line breaks, bidi controls and embedded slash commands. */
export function quoteReviewText(text) {
  return JSON.stringify(String(text)).replace(/[\u200b-\u200f\u2028-\u202e\u2066-\u2069/<>`\[\]]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/**
 * Build the proposal queue shared by the tool factory and human command router.
 * @param {object} deps Engine configuration, audit root, active database and review handler.
 * @returns {object} Bounded proposal queue and its command handler.
 */
export function createModelReview({ cfg, baseDbPath, activeRoot, review }) {
  const store = digest([baseDbPath, activeRoot]);
  let closed = false;
  const enabled = () => !closed && cfg.security?.allowModelDestructiveMemoryOps !== false;
  const audit = (entry, result) => appendDestructiveOpLog(baseDbPath, {
    event: result === "expired" ? "model.review.expired" : "model.review", timestamp: new Date().toISOString(), result,
    proposalId: entry.id, tool: entry.tool, agentId: entry.agentId,
    actorPrincipal: entry.actorPrincipal, ...(entry.memoryId ? { memoryId: entry.memoryId } : {}),
  });
  // Never hold the file lock over a DB read, provider call or delivery.
  // Removing the draft durably before commit also serializes button vs text.
  function transaction(agentId, work) {
    if (!existsSync(baseDbPath)) mkdirSync(baseDbPath, { recursive: true, mode: 0o700 });
    const dir = resolveInside(baseDbPath, "_reviews");
    ensurePrivateDir(dir);
    const lock = acquireJobLock(resolveInside(dir, "queue.lock"));
    try {
      const file = resolveInside(dir, safeAgentId(agentId) + ".pending.json");
      const before = existsSync(file) ? readFileSync(file, "utf8") : "[]";
      const records = JSON.parse(before);
      const expired = records.filter(e => e.expiresAt <= Date.now());
      for (const entry of expired) {
        finish(entry, "expired");
        records.splice(records.indexOf(entry), 1);
      }
      const result = work(records, expired, dir);
      const after = JSON.stringify(records);
      if (before !== after) writeFileAtomicSync(file, after, { mode: 0o600 });
      return result;
    } finally {
      releaseJobLock(lock);
    }
  }

  function finish(entry, status) {
    const dir = resolveInside(baseDbPath, "_reviews");
    appendFileSync(resolveInside(dir, safeAgentId(entry.agentId) + ".receipts.jsonl"),
      JSON.stringify({ id: entry.id, status, at: Date.now() }) + "\n", { mode: 0o600, flush: true });
    return audit(entry, status);
  }

  const proposed = entry => toolReply(`No change made. Ask the user to review this ${entry.tool} proposal within 24 hours in this private chat:\n/plur1bus review-op ${entry.id}`);
  const sent = () => toolReply(t("review.sent", { lang: cfg.language === "en" ? "en" : "de" }));
  async function deliver(push, memoryCtx, entry) {
    try {
      if (!await push(memoryCtx, entry.id)) return proposed(entry);
      transaction(entry.agentId, records => {
        const current = records.find(e => e.id === entry.id);
        if (current) current.sent = true;
      });
      return sent();
    } catch {
      return proposed(entry);
    }
  }

  function propose({ memoryCtx, ...draft }, push) {
    const { tool, memoryId } = draft;
    const identity = binding(memoryCtx, cfg);
    if (!enabled() || !identity) return toolReply(`${tool} requires an authorized private chat for human review.`);
    const key = digest(tool === "memory_forget"
      ? [tool, memoryId, draft.revision] : { ...draft, runStartedAt: undefined });
    const agentId = memoryCtx.agentId;
    try {
      const result = transaction(agentId, (records, expired, dir) => {
        const mine = records.filter(e => e.actorPrincipal === memoryCtx.userPrincipal);
        const prior = mine.find(e => e.store === store && e.identity === identity && e.key === key);
        if (prior) return { entry: prior, retry: true };
        let total = records.length;
        for (const name of readdirSync(dir)) {
          if (!name.endsWith(".pending.json") || name === agentId + ".pending.json") continue;
          total += JSON.parse(readFileSync(resolveInside(dir, name), "utf8")).filter(e => e.expiresAt > Date.now()).length;
        }
        if (mine.length >= MAX_PER_ACTOR || total >= MAX_PENDING) {
          return toolReply("Review queue full. Try again after earlier proposals expire.");
        }
        const entry = {
          id: randomUUID(), key, tool, memoryId, identity, agentId,
          actorPrincipal: memoryCtx.userPrincipal, expiresAt: Date.now() + MAX_AGE,
          store, draft, lastPage: 0,
        };
        if (!audit(entry, "proposed")) return toolReply("Review audit unavailable. No change made.");
        records.push(entry);
        return { entry };
      });
      if (!result.entry) return result;
      if (push && cfg.review?.modelButtons !== false) {
        if (result.entry.sent) return sent();
        if (!result.retry) return deliver(push, memoryCtx, result.entry);
      }
      return proposed(result.entry);
    } catch {
      return toolReply("Review storage unavailable. No change made.");
    }
  }

  async function run(memoryCtx, args, lang = "en", button = null) {
    const de = lang === "de";
    const unavailable = () => ({ text: de
      ? "Freigabe nicht verfügbar. Nutze den ursprünglichen Direktchat und einen gültigen Vorschlag."
      : "Review unavailable. Use the original private chat and a current proposal." });
    const expiredReply = () => ({ text: t("review.expired", { lang }) });
    if (!enabled() || memoryCtx.chatKind !== "private" || !memoryCtx.conversationPrincipal) return unavailable();
    const [action, id] = args;
    const confirm = action === "confirm";
    const reject = action === "reject";
    if (args.length > 2 || ((confirm || reject) && !id)) return unavailable();
    const identity = binding(memoryCtx, cfg);
    if (!identity) return unavailable();
    const matches = e => e.store === store && e.identity === identity &&
      (confirm ? (button ? e.buttonToken : e.token)?.nonce === id : e.id === (reject ? id : action));
    const selected = transaction(memoryCtx.agentId, (records, expired) => {
      const entry = records.find(matches);
      if (!entry) return { reply: expired.some(matches) ? expiredReply() : unavailable() };
      if (!button && entry.conversation && entry.conversation !== memoryCtx.conversationPrincipal) return { reply: unavailable() };
      if (confirm) {
        const token = button ? entry.buttonToken : entry.token;
        const tokens = new Map([[`${id}:${entry.id}`, token]]);
        if (token.command !== COMMAND || token.targetId !== entry.id ||
            !validateConfirmation(token.callbackData, tokens, resolveConfirmationIdentity(memoryCtx)).valid) return { reply: unavailable() };
      }
      if (reject || confirm) records.splice(records.indexOf(entry), 1);
      return { entry };
    });
    if (selected.reply) return selected.reply;
    const { entry } = selected;
    if (reject) {
      if (!finish(entry, "rejected")) return { text: de ? "Vorschlag verworfen. Protokoll nicht verfügbar." : "Proposal discarded. Audit unavailable." };
      return { text: de ? "Vorschlag abgelehnt. Nichts geändert." : "Proposal rejected. No change made." };
    }
    if (confirm) {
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
          return { text: finish(entry, "applied") ? text : `${text} ${warning}` };
        }
        finish(entry, "stale");
        return { text: de ? "Der Vorschlag ist veraltet oder nicht verfügbar. Fordere einen neuen an." : "Proposal is stale or unavailable. Request a new proposal." };
      } catch {
        if (!authorized && entry.expiresAt <= Date.now()) {
          finish(entry, "expired");
          return expiredReply();
        }
        finish(entry, "failed");
        return { text: de ? "Vorgang fehlgeschlagen. Prüfe vor einem neuen Versuch den aktuellen Stand." : "Could not complete the operation. Check its status before retrying." };
      }
    }

    const page = id === undefined ? 1 : Number(id);
    if (!Number.isSafeInteger(page) || page < 1 || (!button && page > entry.lastPage + 1)) return unavailable();
    let preview;
    try {
      preview = await review(memoryCtx, entry.draft, null, button ? de : entry.germanPreview ?? de);
    } catch {
      return unavailable();
    }
    const pages = preview?.match(/[\s\S]{1,1400}/gu);
    if (!pages?.[page - 1]) return unavailable();
    return transaction(memoryCtx.agentId, (records, expired) => {
      const live = records.find(matches);
      if (!live) return expired.some(matches) ? expiredReply() : unavailable();
      const lines = [`${entry.tool} · ${entry.agentId} · ${page}/${pages.length}`, pages[page - 1]];
      if (button) {
        lines[0] += " · " + entry.id;
        const next = page < pages.length ? page + 1 : null;
        if (!next) {
          live.buttonToken = createConfirmation({ ...resolveConfirmationIdentity(memoryCtx), command: COMMAND, targetId: entry.id });
          live.buttonToken.expiresAt = entry.expiresAt;
        }
        return {
          text: lines.join("\n"),
          reviewPage: { id: entry.id, expiresAt: entry.expiresAt, next, nonce: live.buttonToken?.nonce },
        };
      }
      if (live.conversation && live.conversation !== memoryCtx.conversationPrincipal) return unavailable();
      live.conversation = memoryCtx.conversationPrincipal;
      live.germanPreview ??= de;
      live.lastPage = Math.max(live.lastPage, page);
      lines.push("");
      if (page < pages.length) {
        lines.push(`/plur1bus review-op ${entry.id} ${page + 1}`);
      } else {
        live.token ??= createConfirmation({ ...resolveConfirmationIdentity(memoryCtx), command: COMMAND, targetId: entry.id });
        live.token.expiresAt = entry.expiresAt;
        lines.push(`/plur1bus review-op confirm ${live.token.nonce}`);
      }
      lines.push(`/plur1bus review-op reject ${entry.id}`);
      return { text: lines.join("\n") };
    });
  }
  return {
    propose,
    async run(...args) {
      try {
        return await run(...args);
      } catch {
        return { text: t("review.failed", { lang: args[2] }) };
      }
    },
    expire(agentId) {
      if (!existsSync(baseDbPath) || !existsSync(resolveInside(baseDbPath, "_reviews"))) return 0;
      return transaction(agentId, (_, expired) => expired.length);
    },
    canPropose: memoryCtx => enabled() && Boolean(binding(memoryCtx, cfg)),
    close() { closed = true; },
  };
}
