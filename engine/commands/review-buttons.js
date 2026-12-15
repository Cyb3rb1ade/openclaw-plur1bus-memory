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
const workspaceKey = c => hash([c.agentId, c.workspaceIdentity, c.workspaceDir]);
const routeKey = c => hash([c.agentId, c.channel, c.accountId, c.userId, c.chatId,
  c.userPrincipal, c.workspaceIdentity, c.workspaceDir, c.sessionKey, c.conversationPrincipal]);

/** Create an engine-local dispatcher. The adapter supplies the verified DM and sender. */
export function createReviewButtons(ctx) {
  const { cfg, baseDbPath, host, modelReview } = ctx;
  const language = cfg.language === "en" ? "en" : "de";
  const enabled = model => model ? cfg.review?.modelButtons !== false : cfg.review?.mergePush !== false;
  const warn = agentId => host.logger.warn(`plur1bus review[${agentId}]: delivery or review failed`);

  function allowed(c, agentId) {
    return c?.agentId === agentId && c.chatKind === "private" && c.conversationPrincipal
      && c.workspaceIdentity && c.workspaceDir && c.userPrincipal && c.chatId === c.userId && c.accountId
      && ctx.workspacePolicyGuard.decision(c).allowed
      && isAuthorized(c, cfg, { destructive: true, chatKind: "private" }).authorized;
  }

  async function owner(agentId, sessionKey) {
    const route = await withTimeout(host.capabilities?.reviewTransport?.owner?.(safeAgentId(agentId), sessionKey), 3000, "review route");
    const c = route?.memoryCtx;
    if (!allowed(c, agentId) || c.channel !== "telegram") return null;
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
    const question = c.channel !== "telegram";
    const nonce = randomBytes(question ? 8 : 24).toString("hex");
    const path = resolveInside(tickets(), hash(nonce) + ".json");
    const ticket = { ...state, question, agentId: c.agentId, sessionKey: c.sessionKey, binding: routeKey(c) };
    writeFileSync(path, JSON.stringify(ticket), { mode: 0o600, flag: "wx", flush: true });
    const button = (text, choice, style) => ({
      text, callback_data: REVIEW_NAMESPACE + ":" + choice + ":" + nonce, style,
    });
    const primary = ids ? t("review.start", { lang }) : next ? t("review.next", { lang })
      : model ? t("review.confirm", { lang }) : t("review.accept", { lang });
    const reject = ids ? t("review.all", { lang }) : t("review.reject", { lang });
    try {
      if (question) {
        const yes = t("review.yes", { lang });
        const no = t("review.no", { lang });
        const prompt = next ? t("review.readNext", { lang }) : t("review.apply", { lang });
        const questionText = t("review.question", { lang, vars: { ref: nonce } });
        const action = (label, verb) => ({
          label, action: { type: "command", command: "/plur1bus " + verb + " " + nonce },
        });
        await withTimeout(route.send({
          text: [text, prompt, questionText, t("review.hint", { lang })].join("\n\n"),
          presentation: { blocks: [{ type: "buttons", buttons: [action(yes, "yes"), action(no, "no")] }] },
        }), 5000, "review question");
        return true;
      }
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
      const route = original.channel === "telegram" ? await owner(original.agentId, original.sessionKey)
        : host.capabilities?.reviewTransport?.active?.(original);
      if (route && !allowed(route.memoryCtx, original.agentId)) return false;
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

  async function pushMerges(agentId, fresh, origin) {
    if (!enabled(false) || !fresh.size) return;
    try {
      const route = await owner(agentId);
      if (origin && (!origin.workspaceIdentity || !origin.workspaceDir || origin.agentId !== agentId
          || (route && workspaceKey(origin) !== workspaceKey(route.memoryCtx)))) return;
      if (!route) {
        if (!origin) return;
        // Only ids, never the source text or a guessed recipient. An authenticated
        // direct turn can pick up its own partition despite a gateway restart.
        const token = randomBytes(24).toString("hex");
        writeFileSync(resolveInside(tickets(), hash(token) + ".json"),
          JSON.stringify({ agentId, workspace: workspaceKey(origin), waiting: [...fresh], expiresAt: Date.now() + 86_400_000 }),
          { mode: 0o600, flag: "wx", flush: true });
        return;
      }
      const items = [];
      for await (const item of pendingProposals(ctx, route.memoryCtx)) {
        if (!fresh.has(item.id) || item.action.type === "mark_redundant") continue;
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

  // This entry point only accepts the longer Telegram callback nonce.
  async function click({ payload, senderId, chatId, accountId }) {
    const match = /^([pr]):([a-f0-9]{48})$/.exec(payload);
    if (!match) return null;
    return redeem(match, { senderId, chatId, accountId });
  }

  // A text answer needs a fresh authenticated inbound turn and the reference
  // of exactly one page. No implicit "latest" decision and no bulk acceptance.
  async function question(route, answer) {
    const c = route.memoryCtx;
    if (c.channel === "telegram" || !allowed(c, c.agentId)) return null;
    if (answer) {
      if (!/^[a-f0-9]{16}$/.test(answer.ref) || typeof answer.yes !== "boolean") return null;
      return redeem([null, answer.yes ? "p" : "r", answer.ref], { ...c, senderId: c.userId }, route);
    }
    if (!enabled(false) || !existsSync(baseDbPath) || !existsSync(resolveInside(baseDbPath, "_reviews", "buttons"))) return null;
    const dir = tickets();
    const waiting = new Set();
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const ticket = JSON.parse(readFileSync(resolveInside(dir, name), "utf8"));
      if (ticket.agentId !== c.agentId || ticket.workspace !== workspaceKey(c) || !ticket.waiting || ticket.expiresAt <= Date.now()) continue;
      for (const id of ticket.waiting) waiting.add(id);
    }
    if (!waiting.size) return null;
    for await (const item of pendingProposals(ctx, c)) {
      if (!waiting.has(item.id) || item.action.type === "mark_redundant") continue;
      const marker = resolveInside(item.reviews, item.id + ".push");
      if (existsSync(marker)) continue;
      const result = await runMergeReview(ctx, c, ["preview", item.id], language, {});
      if (!result.reviewPage) continue;
      writeFileSync(marker, String(Date.now()), { mode: 0o600, flag: "wx", flush: true });
      await send(route, result.text, { ...result.reviewPage, lang: language });
      break;
    }
    return null;
  }

  async function redeem(match, { senderId, chatId, accountId }, incoming) {
    const expired = { text: t("review.expired", { lang: language }) };
    const path = resolveInside(tickets(), hash(match[2]) + ".json");
    if (!existsSync(path)) return expired;
    const state = JSON.parse(readFileSync(path, "utf8"));
    const { agentId, sessionKey, binding, lang, id, ids, next, model, remaining } = state;
    if (Boolean(incoming) !== Boolean(state.question) || state.waiting) return null;
    const route = incoming || await owner(agentId, sessionKey);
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
  return { pushModel, pushMerges, click, question, expire };
}
