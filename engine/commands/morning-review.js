import { existsSync, readFileSync } from "node:fs";
import { acquireJobLock, releaseJobLock } from "../../lib/job-lock.js";
import { writeFileAtomicSync } from "../../lib/atomic-file.js";
import { t } from "../../lib/i18n.js";
import { resolveInside } from "../../lib/sql-safety.js";
import { TimeoutError, withTimeout } from "../../lib/with-timeout.js";
import { quoteReviewText, reviewPages } from "../tools/model-review.js";

const CARD_TYPE_KEYS = Object.freeze({
  __proto__: null,
  note_import_candidate: "review.type_note_import_candidate",
  memory_promotion: "review.type_memory_promotion",
  memory_demotion: "review.type_memory_demotion",
  tombstone: "review.type_tombstone",
  task_suggestion: "review.type_task_suggestion",
  knowledge_update: "review.type_knowledge_update",
  conflict_resolution: "review.type_conflict_resolution",
  stale_review: "review.type_stale_review",
  project_hub_update: "review.type_project_hub_update",
  vault_hygiene: "review.type_vault_hygiene",
});

const CARD_CATEGORY_KEYS = Object.freeze({
  __proto__: null,
  fact: "review.category_fact",
  decision: "review.category_decision",
  preference: "review.category_preference",
  entity: "review.category_entity",
  knowledge: "review.category_knowledge",
  episode: "review.category_episode",
  other: "review.category_other",
});

const CARD_SCOPE_KEYS = Object.freeze({
  __proto__: null,
  "agent-private": "review.scope_agent_private",
  agent_private: "review.scope_agent_private",
  workspace: "review.scope_workspace",
  workspace_shared: "review.scope_workspace",
  user: "review.scope_user",
  global_user: "review.scope_user",
});

function cardMetaLabel(map, value, lang) {
  if (!value) return "";
  const key = map[value];
  return key ? t(key, { lang }) : value;
}

function pageFor({ item, source }, page, lang) {
  const payload = item.applyPreview.payload;
  const evidence = [...new Set([...item.evidence, payload.evidenceQuote])]
    .filter(value => value && value !== payload.text && !source?.includes(value));
  const lines = [
    t("review.cardTitle", { lang }),
    quoteReviewText(payload.text),
    [
      cardMetaLabel(CARD_TYPE_KEYS, item.type, lang),
      cardMetaLabel(CARD_CATEGORY_KEYS, payload.category, lang),
      cardMetaLabel(CARD_SCOPE_KEYS, payload.scope, lang),
    ].filter(Boolean).map(quoteReviewText).join(" · "),
    ...[item.target, item.action, item.reason].filter(Boolean).map(quoteReviewText),
    ...(item.adversarialReview.status === "warning" ? ["⚠️ " + quoteReviewText(item.adversarialReview.reason)] : []),
    ...evidence.map(quoteReviewText),
    ...(source && source !== payload.text ? [t("review.cardSource", { lang }), quoteReviewText(source)] : []),
  ];
  const pages = reviewPages(lines.join("\n"));
  if (!pages[page]) throw new Error("Invalid morning review page");
  const risk = t("review.risk", { lang, vars: { parts: t(`review.risk_${item.risk}`, { lang }) } });
  return { text: risk + " · " + (page + 1) + "/" + pages.length + "\n" + pages[page],
    next: page + 1 < pages.length ? page + 1 : null };
}

/** Bind morning offers and continuations to the same private transport as merge cards. */
export function createMorningReview({ ctx, owner, allowed, supportsCards, send, tickets, hash, warn, live }) {
  const enabled = c => ctx.cfg.review?.morningButtons !== false
    && supportsCards(c, true);
  // chat.send broadcasts to the session. The host excludes Webchat from /plur1bus.
  const verified = route => route.memoryCtx.channel !== "webchat" && route.morningOwner !== false;
  const peer = c => hash([c.agentId, c.workspaceIdentity, c.workspaceDir, c.channel, c.accountId,
    c.userId, c.chatId, c.userPrincipal]);
  const waiting = c => resolveInside(tickets(), "morning-" + peer(c) + ".json");

  // Keep only the latest reference until a verified private turn.
  function deferMorning(c, morning, lang) {
    if (live(c, morning)) {
      const offer = { morning, lang, agentId: c.agentId, expiresAt: morning.expiresAt };
      writeFileAtomicSync(waiting(c), JSON.stringify(offer), { mode: 0o600 });
    }
    return false;
  }

  async function pushMorning(c, text, morning, lang) {
    if (!enabled(c) || c.channel === "webchat") return false;
    try {
      if (!allowed(c, c.agentId)) return false;
      const telegram = c.channel === "telegram";
      const route = telegram ? await owner(c.agentId, c.sessionKey) : ctx.host.capabilities?.reviewTransport?.active?.(c);
      if (!route && !telegram) return deferMorning(c, morning, lang);
      if (!route || !verified(route) || !allowed(route.memoryCtx, c.agentId) || peer(c) !== peer(route.memoryCtx)) {
        warn(c.agentId);
        return false;
      }
      return await send(route, text, { morning, lang, summary: true });
    } catch (error) {
      if (c.channel === "telegram" && error instanceof TimeoutError && error.label === "review delivery" && error.settlement) {
        // Only a confirmed failure warrants the fallback summary. Bound the
        // total wait to 30 seconds even if the provider never settles.
        try {
          return await withTimeout(error.settlement, 25_000, "morning receipt");
        } catch (late) {
          warn(c.agentId);
          return late instanceof TimeoutError && late.label === "morning receipt";
        }
      }
      warn(c.agentId);
      return false;
    }
  }

  async function pickup(route) {
    if (!enabled(route.memoryCtx) || !verified(route) || !existsSync(ctx.baseDbPath)
        || !existsSync(resolveInside(ctx.baseDbPath, "_reviews", "buttons"))) return false;
    const c = route.memoryCtx;
    const path = waiting(c);
    if (!existsSync(path)) return false;
    const offer = readFileSync(path, "utf8");
    const lock = acquireJobLock(resolveInside(tickets(), hash([path, offer]) + ".lock"));
    let settlement;
    try {
      const { morning, lang } = JSON.parse(offer);
      const { morningResult } = await ctx.runMorningAction(c, { ...morning, action: "summary" }, lang);
      if (!morningResult?.morning || !existsSync(path) || readFileSync(path, "utf8") !== offer) return false;
      return await send(route, morningResult.text, { morning: morningResult.morning, lang, summary: true }, { path, offer });
    } catch (error) {
      if (error instanceof TimeoutError) settlement = error.settlement;
      throw error;
    } finally {
      // The timeout ends the caller's wait, not the underlying delivery.
      const release = () => releaseJobLock(lock);
      if (settlement) settlement.then(release, release);
      else release();
    }
  }

  async function redeemMorning(route, state, reject) {
    const { morning, lang, summary, next } = state;
    const stale = { text: t("review.morningStale", { lang }) };
    if (!enabled(route.memoryCtx) || !verified(route)) return { ...stale, retry: true };
    let action;
    if (summary && state.question && morning.hasLowRisk === false) {
      action = reject ? "skip" : "view";
    } else if (summary) {
      action = reject ? "view" : "quick";
    } else {
      action = reject ? "reject" : next ? "view" : "accept";
    }
    const c = route.memoryCtx;
    let result;
    try {
      ({ morningResult: result } = await ctx.runMorningAction(c, { ...morning, action }, lang));
      // A failed protected read also looks stale. Leave retirement to the
      // authoritative sweep, which requires positive evidence of expiry.
      if (!result || result.stale) return { ...stale, retry: true };
      if (result.item) {
        const page = pageFor(result, action === "view" && next ? next : 0, lang);
        const sent = await send(route, page.text, { morning: result.morning, next: page.next, lang });
        if (sent === false) throw new Error("Morning review card unavailable");
      }
      return result.text ? { text: result.text } : {};
    } catch (error) {
      warn(c.agentId);
      // A timed-out delivery can still publish its card.
      if (!result?.text) {
        const delivery = result?.item && error instanceof TimeoutError ? error.settlement : null;
        return { text: t("review.failed", { lang }), retry: true, delivery };
      }
      const hint = t("review.morningDeliveryFailed", { lang, vars: { bundleId: morning.bundleId } });
      return { text: result.text + "\n" + hint };
    }
  }
  return { pushMorning, pickup, redeemMorning };
}
