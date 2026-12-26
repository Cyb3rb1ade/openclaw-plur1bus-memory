/**
 * Durable one-shot references for private review cards. Only the server
 * chooses the two allowed transitions. Neither callback carries a command,
 * an approval token, or any of the material being reviewed.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { removeTmpOnErrorSync, uniqueTmpPath } from "../../lib/atomic-file.js";
import { tryAcquireOwnedLock } from "../../lib/registry-lock.js";
import { codeBlock, t } from "../../lib/i18n.js";
import { ensurePrivateDir } from "../../lib/private-fs.js";
import { resolveInside, safeAgentId } from "../../lib/sql-safety.js";
import { TimeoutError, withTimeout } from "../../lib/with-timeout.js";
import { isAuthorized } from "../../lib/security.js";
import { morningReferenceLive } from "../../lib/obsidian-review-authority.js";
import { createMorningReview } from "./morning-review.js";
import { canReviewMerge, expireMergeReviews, pendingProposals, rejectMergeProposals, runMergeReview } from "./merge-review.js";

/** Telegram interactive namespace for private reviews. */
export const REVIEW_NAMESPACE = "plurr";
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const workspaceKey = c => hash([c.agentId, c.workspaceIdentity, c.workspaceDir]);
const routeKey = c => hash([c.agentId, c.channel, c.accountId, c.userId, c.chatId,
  c.userPrincipal, c.workspaceIdentity, c.workspaceDir, c.sessionKey, c.conversationPrincipal]);

// A complete file becomes visible in one step. link never replaces an
// existing reference, even if a different process wins publication.
function publishTicket(path, ticket) {
  const temp = uniqueTmpPath(path);
  const data = JSON.stringify(ticket);
  removeTmpOnErrorSync(temp, () => writeFileSync(temp, data, { mode: 0o600, flag: "wx", flush: true }));
  try { linkSync(temp, path); } finally { unlinkSync(temp); }
  return data;
}

/** Create an engine-local dispatcher. The adapter supplies the verified DM and sender. */
export function createReviewButtons(ctx) {
  const { cfg, baseDbPath, host, modelReview } = ctx;
  const language = cfg.language === "en" ? "en" : "de";
  const enabled = model => model ? cfg.review?.modelButtons !== false : cfg.review?.mergePush !== false;
  const warn = agentId => host.logger.warn(`plur1bus review[${agentId}]: delivery or review failed`);

  function supportsCards(c, morning = false) {
    return c.channel !== "webchat" && (!morning || ["telegram", "discord"].includes(c.channel))
      && host.capabilities?.reviewTransport?.supportsCards?.(c, morning) !== false;
  }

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

  const live = (c, morning) => morningReferenceLive(baseDbPath, c, morning, cfg.obsidianBridge?.staleBundleMaxAgeDays);
  const { pushMorning, pickup, redeemMorning } = createMorningReview({ ctx, owner, allowed, supportsCards, send, tickets, hash, warn, live });

  async function send(route, text, state, waiting) {
    const { memoryCtx: c } = route;
    if (!supportsCards(c, Boolean(state.morning))) return false;
    const { lang, model, ids, next, expiresAt, summary } = state;
    const individualOnly = summary && !state.morning.hasLowRisk;
    let hint = t(state.morning ? "review.morningOpen" : "review.hint", { lang });
    if (state.morning && c.channel === "discord") hint += "\n" + t("review.morningDiscord", { lang });
    const deadline = state.morning?.expiresAt ?? expiresAt;
    if (state.morning ? !live(c, state.morning) : Date.now() >= deadline) return false;
    const question = c.channel !== "telegram";
    const nonce = (state.morning ? "m" : "") + randomBytes(question ? 8 : 24).toString("hex");
    const path = resolveInside(tickets(), hash(nonce) + ".json");
    const ticket = { ...state, expiresAt: deadline, question, agentId: c.agentId, sessionKey: c.sessionKey, binding: routeKey(c) };
    const button = (text, choice, style) => ({
      text, callback_data: REVIEW_NAMESPACE + ":" + choice + ":" + nonce, style,
    });
    const primary = summary ? t("review.morningLow", { lang }) : ids ? t("review.start", { lang }) : next ? t("review.next", { lang })
      : model ? t("review.confirm", { lang }) : t("review.accept", { lang });
    const reject = summary ? "📋 " + t("review.start", { lang }) : ids ? t("review.all", { lang }) : t("review.reject", { lang });
    // A page repeats the material under review. Summaries are our own Markdown.
    const verbatim = !summary && !ids;
    let payload;
    if (question) {
      const yes = t("review.yes", { lang });
      const no = t("review.no", { lang });
      const prompt = summary ? t(individualOnly ? "review.morningIndividual" : "review.morningChoice", { lang })
        : next ? t(state.canReject === false ? "review.readNextYes" : "review.readNext", { lang })
        : t(state.canReject === false ? "review.applyYes" : "review.apply", { lang });
      const questionText = t(state.canReject === false ? "review.questionYes" : "review.question", { lang, vars: { ref: nonce } });
      const action = (label, verb) => ({
        label, action: { type: "command", command: "/plur1bus " + verb + " " + nonce },
      });
      payload = {
        text: [verbatim ? codeBlock(text) : text, prompt, questionText, hint].join("\n\n"),
        presentation: { blocks: [{ type: "buttons", buttons: [action(yes, "yes"), ...(state.canReject === false ? [] : [action(no, "no")])] }] },
      };
    } else {
      const buttons = summary ? [[button(reject, "r", "primary")]]
        : [[button(primary, "p", "success"), ...(state.canReject === false ? [] : [button(reject, "r", "danger")])]];
      if (summary && !individualOnly) buttons.unshift([button(primary, "p", "success")]);
      payload = { text: text + "\n\n" + hint, buttons, ...(verbatim && { verbatim }) };
    }
    if (!question) {
      // Telegram can deliver the callback before sendPayload resolves.
      // Settle even after timeout. Never re-create a claimed reference.
      const reserved = publishTicket(path, ticket);
      async function deliver() {
        let sent = false;
        try {
          const receipt = await route.send(payload, { morning: Boolean(state.morning) });
          sent = receipt !== false && receipt?.ok !== false && receipt?.outcome !== "not_sent";
          return sent;
        } finally {
          if (!sent) {
            try {
              if (readFileSync(path, "utf8") === reserved) unlinkSync(path);
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
          }
        }
      }
      return withTimeout(deliver(), 5000, "review delivery");
    }
    function publish(receipt) {
      if (receipt === false || receipt?.ok === false || receipt?.outcome === "not_sent") return false;
      // Publish once with the receipt, never update a potentially consumed ticket.
      const id = typeof receipt === "string" ? receipt : receipt?.messageId ?? receipt?.message_id ?? receipt?.id;
      if ((typeof id === "string" && id) || Number.isSafeInteger(id)) ticket.messageId = String(id);
      if (state.morning && !live(c, state.morning)) return false;
      if (waiting && (!existsSync(waiting.path) || readFileSync(waiting.path, "utf8") !== waiting.offer)) return false;
      if (receipt?.outcome === "uncertain") ticket.deliveryUncertain = true;
      publishTicket(path, ticket);
      if (waiting) unlinkSync(waiting.path);
      return ticket.deliveryUncertain ? "uncertain" : true;
    }
    const delivery = Promise.resolve(route.send(payload, { morning: Boolean(state.morning) }));
    // Bound the caller's wait, but still publish a late visible receipt.
    return withTimeout(delivery.then(publish), 5000, "review delivery");
  }

  async function pushModel(original, id) {
    if (!enabled(true)) return false;
    try {
      const route = original.channel === "telegram" ? await owner(original.agentId, original.sessionKey)
        : host.capabilities?.reviewTransport?.active?.(original);
      if (route && (!supportsCards(route.memoryCtx) || !allowed(route.memoryCtx, original.agentId))) return false;
      if (!route || route.memoryCtx.userPrincipal !== original.userPrincipal) return false;
      const result = await modelReview.run(route.memoryCtx, [id], language, {});
      if (!result.reviewPage) return false;
      // Keep the typed model command available unless visibility was confirmed.
      return await send(route, result.text, { ...result.reviewPage, model: true, lang: language }) === true;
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
        publishTicket(resolveInside(tickets(), hash(token) + ".json"),
          { agentId, workspace: workspaceKey(origin), waiting: [...fresh], expiresAt: Date.now() + 86_400_000 });
        return;
      }
      if (!supportsCards(route.memoryCtx)) return;
      const items = [];
      for await (const item of pendingProposals(ctx, route.memoryCtx)) {
        if (!fresh.has(item.id) || item.action.type === "mark_redundant") continue;
        // Reserve before sending. Even a crash after a successful Telegram
        // request must not result in a second notification.
        const marker = resolveInside(item.reviews, item.id + ".push");
        if (existsSync(marker) || !await canReviewMerge(ctx, route.memoryCtx, item)) continue;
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

  function scanTickets(agentId, visit) {
    const dir = tickets();
    for (const name of readdirSync(dir)) {
      if (!/^(?:morning-)?[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const path = resolveInside(dir, name);
        const ticket = JSON.parse(readFileSync(path, "utf8"));
        if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) throw new Error("invalid ticket");
        if (!ticket.agentId || ticket.agentId === agentId) visit(ticket, path);
      } catch (error) {
        if (error.code !== "ENOENT") warn(agentId);
      }
    }
  }

  async function expire(memoryCtx) {
    try {
      await sweep(memoryCtx);
      if (!existsSync(baseDbPath) || !existsSync(resolveInside(baseDbPath, "_reviews", "buttons"))) return;
      scanTickets(memoryCtx.agentId, (ticket, path) => {
        const expired = ticket.morning
          ? live(memoryCtx, ticket.morning) === false
          : ticket.agentId === memoryCtx.agentId && ticket.expiresAt <= Date.now();
        if (expired) unlinkSync(path);
      });
    } catch {
      warn(memoryCtx.agentId);
    }
  }

  // This entry point only accepts the longer Telegram callback nonce.
  async function click({ payload, senderId, chatId, accountId }) {
    const match = /^([pr]):(m?[a-f0-9]{48})$/.exec(payload);
    if (!match) return null;
    return redeem(match, { senderId, chatId, accountId });
  }

  // A text answer needs a fresh authenticated inbound turn and the reference
  // of exactly one page. No implicit "latest" decision and no bulk acceptance.
  async function question(route, answer) {
    const c = route.memoryCtx;
    if (c.channel === "telegram" || !supportsCards(c) || !allowed(c, c.agentId)) return null;
    if (answer) {
      if (!/^m?[a-f0-9]{16}$/.test(answer.ref) || typeof answer.yes !== "boolean") return null;
      return redeem([null, answer.yes ? "p" : "r", answer.ref], { ...c, senderId: c.userId, replyTo: answer.replyTo }, route);
    }
    if (await pickup(route) || route.morningOnly) return null;
    if (!enabled(false) || !existsSync(baseDbPath) || !existsSync(resolveInside(baseDbPath, "_reviews", "buttons"))) return null;
    const waiting = new Set();
    scanTickets(c.agentId, ticket => {
      if (ticket.agentId !== c.agentId || ticket.workspace !== workspaceKey(c)
          || !Array.isArray(ticket.waiting) || ticket.expiresAt <= Date.now()) return;
      for (const id of ticket.waiting) waiting.add(id);
    });
    if (!waiting.size) return null;
    for await (const item of pendingProposals(ctx, c)) {
      if (!waiting.has(item.id) || item.action.type === "mark_redundant") continue;
      const marker = resolveInside(item.reviews, item.id + ".push");
      if (existsSync(marker)) continue;
      const result = await runMergeReview(ctx, c, ["preview", item.id], language, {});
      if (!result.reviewPage) continue;
      const reservation = randomBytes(24).toString("hex");
      writeFileSync(marker, reservation, { mode: 0o600, flag: "wx", flush: true });
      const settle = sent => {
        if (sent !== false) return;
        try {
          if (readFileSync(marker, "utf8") === reservation) unlinkSync(marker);
        } catch (error) {
          if (error.code !== "ENOENT") warn(c.agentId);
        }
      };
      try {
        settle(await send(route, result.text, { ...result.reviewPage, lang: language }));
      } catch (error) {
        if (error instanceof TimeoutError) error.settlement?.then(settle, () => warn(c.agentId));
        throw error;
      }
      break;
    }
    return null;
  }

  async function redeem(match, { senderId, chatId, accountId, replyTo }, incoming) {
    if (match[2].startsWith("m") && cfg.review?.morningButtons === false) return null;
    const expired = { text: t("review.expired", { lang: language }) };
    const path = resolveInside(tickets(), hash(match[2]) + ".json");
    if (!existsSync(path)) return match[2].startsWith("m")
      ? { text: t("review.morningStale", { lang: language }) } : expired;
    const original = readFileSync(path, "utf8");
    const state = JSON.parse(original);
    const { agentId, sessionKey, binding, lang } = state;
    if (Boolean(incoming) !== Boolean(state.question) || state.waiting) return null;
    if (cfg.review?.morningButtons !== false && replyTo !== undefined && state.messageId && state.messageId !== replyTo) return null;
    const route = incoming || await owner(agentId, sessionKey);
    const c = route?.memoryCtx;
    if (!c || c.userId !== senderId || c.chatId !== chatId || c.accountId !== accountId || routeKey(c) !== binding) return null;
    const spent = state.morning ? { text: t("review.morningStale", { lang }) } : expired;
    // The route lookup yielded. Reserve across processes and recheck the exact
    // ticket under the lock, including for two engines handling the same turn.
    const lock = tryAcquireOwnedLock(resolveInside(tickets(), hash(match[2]) + ".lock"), { staleMs: 600_000 });
    if (!lock) return { text: t("review.failed", { lang }), retry: true };
    function finish(consume) {
      try {
        // The bundle itself may already have retired its tickets.
        if (consume && readFileSync(path, "utf8") === original) unlinkSync(path);
      } catch (error) {
        if (error.code !== "ENOENT") warn(agentId);
      } finally {
        lock.release();
      }
    }
    let consume = false, settlement;
    try {
      if (!existsSync(path) || readFileSync(path, "utf8") !== original) return spent;
      const { retry, delivery, ...reply } = await dispatch(route, state, match[1] === "r", expired);
      settlement = delivery;
      consume = !retry;
      return retry ? { ...reply, retry: true } : reply;
    } catch (error) {
      // Any delivery can publish its continuation after timeout.
      if (error instanceof TimeoutError && error.label === "review delivery") settlement = error.settlement;
      throw error;
    } finally {
      if (settlement) settlement.then(sent => finish(sent === true || sent === "uncertain"), () => finish(false));
      else finish(consume);
    }
  }

  async function dispatch(route, state, reject, expired) {
    const { memoryCtx: c } = route;
    const { agentId, lang, id, ids, next, model, remaining } = state;
    if (state.morning) return redeemMorning(route, state, reject);
    if (state.expiresAt <= Date.now()) {
      await sweep(c);
      return expired;
    }
    if (!enabled(model)) return expired;
    if (ids) {
      if (!reject) return await showNext(route, ids, lang) ? {} : { ...expired, retry: true };
      const count = await rejectMergeProposals(ctx, c, ids);
      return { text: t("review.rejected", { lang, vars: { count } }), retry: !count };
    }
    if (reject && state.canReject === false) {
      return { text: t("review.cannotReject", { lang }), retry: true };
    }
    let result;
    if (model) {
      const args = reject ? ["reject", id] : next ? [id, String(next)] : ["confirm", state.nonce];
      result = await modelReview.run(c, args, lang, state);
    } else {
      const args = reject ? ["reject", id] : [next ? "more" : "accept", state.pending.nonce];
      result = await runMergeReview(ctx, c, args, lang, state);
    }
    if (result.retry) return result;
    if (result.reviewPage) {
      return await send(route, result.text, { ...result.reviewPage, model, remaining, lang }) ? {} : { ...expired, retry: true };
    }
    if (remaining?.length) {
      // The decision already completed. A failed next card must not hide it.
      try { await showNext(route, remaining, lang); } catch { warn(agentId); }
    }
    return { text: result.text };
  }
  return { pushModel, pushMerges, pushMorning, click, question, expire };
}
