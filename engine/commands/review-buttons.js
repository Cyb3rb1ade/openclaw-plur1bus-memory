/**
 * Durable one-shot references for private review cards. Only the server
 * chooses the two allowed transitions. Neither callback carries a command,
 * an approval token, or any of the material being reviewed.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { t } from "../../lib/i18n.js";
import { ensurePrivateDir } from "../../lib/private-fs.js";
import { resolveInside, safeAgentId } from "../../lib/sql-safety.js";
import { withTimeout } from "../../lib/with-timeout.js";
import { isAuthorized } from "../../lib/security.js";
import { expireMergeReviews, pendingProposals, rejectMergeProposals, runMergeReview } from "./merge-review.js";

/** Telegram interactive namespace for private reviews. */
export const REVIEW_NAMESPACE = "plurr";
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const routeKey = c => hash([c.agentId, c.channel, c.accountId, c.userId, c.chatId,
  c.userPrincipal, c.workspaceIdentity, c.workspaceDir, c.sessionKey, c.conversationPrincipal]);

/** Create an engine-local dispatcher. The adapter supplies the verified DM and sender. */
export function createReviewButtons(ctx) {
  const { cfg, baseDbPath, host, modelReview } = ctx;
  const language = cfg.language === "en" ? "en" : "de";
  const enabled = model => model ? cfg.review?.modelButtons !== false : cfg.review?.mergePush !== false;
  const warn = agentId => host.logger.warn(`plur1bus review[${agentId}]: delivery or review failed`);

  async function owner(agentId, sessionKey) {
    const route = await withTimeout(host.capabilities?.reviewTransport?.owner?.(safeAgentId(agentId), sessionKey), 3000, "review route");
    const c = route?.memoryCtx;
    if (!c || c.agentId !== agentId || c.chatKind !== "private" || !c.conversationPrincipal ||
        !c.userPrincipal || c.channel !== "telegram" || c.chatId !== c.userId || !c.accountId ||
        !ctx.workspacePolicyGuard.decision(c).allowed ||
        !isAuthorized(c, cfg, { destructive: true, chatKind: "private" }).authorized) return null;
    return route;
  }

  function tickets() {
    const dir = resolveInside(baseDbPath, "_reviews");
    ensurePrivateDir(dir);
    const buttons = resolveInside(dir, "buttons");
    ensurePrivateDir(buttons);
    return buttons;
  }

  async function send(route, text, state) {
    const { memoryCtx: c } = route;
    const { lang, model, ids, next, expiresAt } = state;
    if (Date.now() >= expiresAt) return false;
    const nonce = randomBytes(24).toString("hex");
    const path = resolveInside(tickets(), hash(nonce) + ".json");
    const ticket = { ...state, agentId: c.agentId, sessionKey: c.sessionKey, binding: routeKey(c) };
    writeFileSync(path, JSON.stringify(ticket), { mode: 0o600, flag: "wx", flush: true });
    const button = (text, choice, style) => ({
      text, callback_data: REVIEW_NAMESPACE + ":" + choice + ":" + nonce, style,
    });
    const primary = ids ? t("review.start", { lang }) : next ? t("review.next", { lang })
      : model ? t("review.confirm", { lang }) : t("review.accept", { lang });
    const reject = ids ? t("review.all", { lang }) : t("review.reject", { lang });
    try {
      await withTimeout(route.send({
        text: text + "\n\n" + t("review.hint", { lang }),
        buttons: [[button(primary, "p", "success"), button(reject, "r", "danger")]],
      }), 5000, "review delivery");
      return true;
    } catch (error) {
      if (existsSync(path)) unlinkSync(path);
      throw error;
    }
  }

  async function pushModel(original, id) {
    if (!enabled(true)) return false;
    try {
      const route = await owner(original.agentId, original.sessionKey);
      if (!route || route.memoryCtx.userPrincipal !== original.userPrincipal) return false;
      const result = await modelReview.run(route.memoryCtx, [id], language, {});
      if (!result.reviewPage) return false;
      return await send(route, result.text, { ...result.reviewPage, model: true, lang: language });
    } catch {
      warn(original.agentId);
      return false;
    }
  }

  async function showNext(route, ids, lang) {
    const remaining = [...ids];
    while (remaining.length) {
      const id = remaining.shift();
      const result = await runMergeReview(ctx, route.memoryCtx, ["preview", id], lang, {});
      if (result.reviewPage) return send(route, result.text, { ...result.reviewPage, remaining, lang });
    }
    return false;
  }

  async function pushMerges(agentId, fresh) {
    if (!enabled(false) || !fresh.size) return;
    try {
      const route = await owner(agentId);
      if (!route) return;
      const items = [];
      for await (const item of pendingProposals(ctx, route.memoryCtx)) {
        if (!fresh.has(item.id)) continue;
        // Reserve before sending. Even a crash after a successful Telegram
        // request must not result in a second notification.
        const marker = resolveInside(item.reviews, item.id + ".push");
        if (existsSync(marker)) continue;
        writeFileSync(marker, String(Date.now()), { mode: 0o600, flag: "wx", flush: true });
        items.push(item);
      }
      if (items.length > 5) {
        const ids = items.map(item => item.id);
        const expiresAt = Math.max(...items.map(item => item.expiresAt));
        await send(route, t("review.summary", { lang: language, vars: { count: ids.length } }),
          { ids, expiresAt, lang: language });
      } else {
        for (const { id } of items) {
          try { await showNext(route, [id], language); } catch { warn(agentId); }
        }
      }
    } catch {
      warn(agentId);
    }
  }

  async function sweep(c) {
    try { modelReview.expire(c.agentId); } catch { warn(c.agentId); }
    try { await expireMergeReviews(ctx, c); } catch { warn(c.agentId); }
  }

  async function expire(memoryCtx) {
    try {
      await sweep(memoryCtx);
      if (!existsSync(baseDbPath) || !existsSync(resolveInside(baseDbPath, "_reviews", "buttons"))) return;
      const dir = tickets();
      for (const name of readdirSync(dir)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const path = resolveInside(dir, name);
        const ticket = JSON.parse(readFileSync(path, "utf8"));
        if (ticket.agentId === memoryCtx.agentId && ticket.expiresAt <= Date.now()) unlinkSync(path);
      }
    } catch {
      warn(memoryCtx.agentId);
    }
  }

  // This method is wired only to the host's interactive callback, never
  // to a model tool, a chat-command argument, or Engine.runCommand.
  async function click({ payload, senderId, chatId, accountId }) {
    const match = /^([pr]):([a-f0-9]{48})$/.exec(payload);
    if (!match) return null;
    const expired = { text: t("review.expired", { lang: language }) };
    const path = resolveInside(tickets(), hash(match[2]) + ".json");
    if (!existsSync(path)) return expired;
    const state = JSON.parse(readFileSync(path, "utf8"));
    const { agentId, sessionKey, binding, lang, id, ids, next, model, remaining } = state;
    const route = await owner(agentId, sessionKey);
    const c = route?.memoryCtx;
    if (!c || c.userId !== senderId || c.chatId !== chatId || c.accountId !== accountId || routeKey(c) !== binding) return null;
    // unlink is the cross-process one-use claim. A concurrent loser never dispatches.
    try { unlinkSync(path); } catch (error) {
      if (error.code === "ENOENT") return expired;
      throw error;
    }
    if (state.expiresAt <= Date.now()) {
      await sweep(c);
      return expired;
    }
    if (!enabled(model)) return expired;
    const reject = match[1] === "r";
    if (ids) {
      if (!reject) return await showNext(route, ids, lang) ? {} : expired;
      const count = await rejectMergeProposals(ctx, c, ids);
      return { text: t("review.rejected", { lang, vars: { count } }) };
    }
    let result;
    if (model) {
      const args = reject ? ["reject", id] : next ? [id, String(next)] : ["confirm", state.nonce];
      result = await modelReview.run(c, args, lang, state);
    } else {
      const args = reject ? ["reject", id] : [next ? "more" : "accept", state.pending.nonce];
      result = await runMergeReview(ctx, c, args, lang, state);
    }
    if (result.reviewPage) {
      return await send(route, result.text, { ...result.reviewPage, model, remaining, lang }) ? {} : expired;
    }
    if (remaining?.length) {
      // The decision already completed. A failed next card must not hide it.
      try { await showNext(route, remaining, lang); } catch { warn(agentId); }
    }
    return { text: result.text };
  }
  return { pushModel, pushMerges, click, expire };
}
