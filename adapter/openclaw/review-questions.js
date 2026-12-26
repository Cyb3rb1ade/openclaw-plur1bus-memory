/**
 * Private, client-neutral review questions. Keep only the dispatcher of a
 * verified inbound turn. No history, model output or last-used chat routing.
 */
import { discordAccountId, discordReviewAccount, discordReviewRecipient, telegramDirectInlineButtonsEnabled } from "../../lib/setup/feature-cron-plan.js";
import { agentOwners, isHostAgent } from "../../lib/featureModels.js";
import { validateInput } from "../../lib/input-limits.js";
import { samePeer } from "../../lib/chat-route.js";
import { ownersNamePeer } from "../../lib/recall-context.js";
import { isAuthorized } from "../../lib/security.js";
import { t } from "../../lib/i18n.js";

function parseAnswer(input, morningEnabled) {
  const raw = input.RawBody ?? input.CommandBody ?? input.Body;
  if (typeof raw !== "string" || !validateInput(raw, { required: true, name: "review", maxLength: 80 }).ok) return null;
  const match = /^(?:\/plur1bus )?(ja|nein|yes|no)(?: (m?[a-f0-9]{16}))?$/i.exec(raw.trim());
  if (!match || (!morningEnabled && /^m/i.test(match[2]))) return null;
  let ref = match[2]?.toLowerCase();
  if (!ref) {
    if (!(input.ReplyToIdFull || input.ReplyToId) || input.ReplyToIsExternal || typeof input.ReplyToBody !== "string") return null;
    const refs = [...input.ReplyToBody.matchAll(/\[PLUR1BUS (m?[a-f0-9]{16})\]/g)]
      .filter(([, id]) => morningEnabled || !id.startsWith("m"));
    if (refs.length !== 1) return null;
    ref = refs[0][1];
  }
  return { ref, replyTo: match[2] ? undefined : String(input.ReplyToIdFull || input.ReplyToId), yes: /^(ja|yes)$/i.test(match[1]) };
}

/** Check a direct review peer against the owner's mapping or exact host account binding. */
export function provedReviewPeer(config, cfg, agentId, channel, accountId, sender, { inbound = false } = {}) {
  const discord = channel === "discord";
  const channelCfg = config?.channels?.[channel];
  const account = discord ? discordReviewAccount(config, accountId) : channelCfg?.accounts?.[accountId];
  if (discord && channelCfg && !account) return false;
  const owners = agentOwners(cfg.recall?.contextWeighting?.owners, agentId);
  if (owners) return ownersNamePeer(owners, channel, sender);
  if (channel === "webchat") return false;
  if (!Array.isArray(config?.bindings)) return false;
  const bindings = config.bindings.filter(b => {
    if (b?.type === "acp" || !b?.match || !isHostAgent(b.agentId, agentId)) return false;
    const account = b.match.accountId || "default";
    if (discord) return b.match.channel?.trim().toLowerCase() === channel && discordAccountId(account) === accountId;
    return b.match.channel === channel && account === accountId;
  });
  if (!bindings.length || !channelCfg || channelCfg.enabled === false || account?.enabled === false) return false;
  return bindings.every(({ match }) => {
    if (match.peer) return match.peer.kind === "direct" && String(match.peer.id) === sender;
    const target = account?.defaultTo ?? channelCfg.defaultTo;
    // A verified inbound DM already proves the peer kind. A bare defaultTo
    // remains valid for existing private dialogues, never for outbound routing.
    if (discord) {
      const recipient = discordReviewRecipient(config, accountId, target);
      if (!inbound || recipient) return recipient === sender;
    }
    return [sender, channel + ":" + sender, "user:" + sender].includes(String(target ?? ""));
  });
}

/** Bind a question to a proved delivery turn and keep ordinary messages out of the decision path. */
export function createReviewQuestions({ api, host, cfg, reviewButtons, memoryWorkspaceAliases, resolveRegisteredMemoryContext }) {
  const turns = new Map();
  const key = c => JSON.stringify([c.agentId, c.sessionKey, c.userPrincipal, c.workspaceIdentity, c.workspaceDir]);
  let warnedLink = false;
  function supportsCards({ channel, accountId, userId }, morning = false) {
    if (channel === "webchat") return false;
    if (channel === "telegram") return telegramDirectInlineButtonsEnabled(api.config, accountId);
    if (channel !== "discord") return !morning;
    const streaming = discordReviewAccount(api.config, accountId)?.streaming ?? api.config?.channels?.discord?.streaming;
    if (String(streaming?.mode).trim().toLowerCase() === "progress") return false;
    // Linked session aliases cannot prove the actual sender to the command
    // resolver. Do not leave an offer it can never redeem.
    if (morning && Object.entries(api.config?.session?.identityLinks ?? {}).some(([alias, ids]) =>
      alias.trim().toLowerCase() !== userId && Array.isArray(ids)
        && ids.some(id => [userId, "discord:" + userId].includes(String(id).trim().toLowerCase())))) {
      if (!warnedLink) host.logger.warn("plur1bus review: discord_identityLinks_unsupported");
      warnedLink = true;
      return false;
    }
    return true;
  }
  function active(c) {
    const turn = turns.get(key(c));
    if (turn && turn.expiresAt > Date.now() && !turn.signal?.aborted) return turn.route;
    return null;
  }
  function finish(runId) {
    if (runId) for (const [k, turn] of turns) if (turn.runId === runId) turns.delete(k);
  }
  async function dispatch(event, hook) {
    const input = event?.ctx;
    const channel = input?.Provider;
    if (!input || !channel || channel === "webchat" || channel === "telegram" || hook?.dispatchKind !== "agent" || !hook.dispatcher
        || event.isTailDispatch || event.suppressUserDelivery || event.sendPolicy !== "allow" || event.shouldRouteToOriginating
        || input.ChatType !== "direct" || input.CommandAuthorized !== true || input.MessageThreadId
        || input.InputProvenance && input.InputProvenance.kind !== "external_user"
        || input.SenderIsBot || input.IsHeartbeat || input.IsInternal || input.IsFromMe
        || (input.OriginatingChannel && input.OriginatingChannel !== channel)
        || (input.Surface && input.Surface !== channel)) return;
    const sessionKey = event.sessionKey || input.SessionKey;
    if (input.SessionKey && input.SessionKey !== sessionKey) return;
    const agentId = /^agent:([a-z0-9_-]+):/i.exec(sessionKey)?.[1];
    const accountId = input.AccountId || "default";
    const morningEnabled = cfg.review?.morningButtons !== false;
    const senderId = String(input.SenderId || "");
    if (!agentId || !accountId || !/^[a-z0-9_.+@-]{1,128}$/i.test(senderId) || !/^[a-z0-9_-]+$/i.test(accountId)
        || !/^[a-z][a-z0-9_-]+$/.test(channel)) return;
    const inbound = provedReviewPeer(api.config, cfg, agentId, channel, accountId, senderId, { inbound: true });
    const morningOwner = morningEnabled && channel === "discord"
      && provedReviewPeer(api.config, cfg, agentId, channel, accountId, senderId);
    if (!inbound && !morningOwner) return;
    if (input.GatewayClientScopes || ![channel + ":" + accountId, channel].some(prefix =>
      ["direct", "dm"].some(kind => samePeer(sessionKey, ["agent", agentId, prefix, kind, senderId].join(":"))))) return;
    const answer = parseAnswer(input, morningEnabled);
    if (answer && !answer.ref.startsWith("m") && !inbound) return;
    try {
      // parseCommandRoute knows Slack's own forms, which keep the case of the ID.
      const slack = channel === "slack";
      const from = slack ? "slack:" + senderId : channel + ":direct:" + senderId;
      const memoryCtx = await resolveRegisteredMemoryContext({
          agentId, sessionKey, channel, accountId, senderId, config: api.config, from, to: slack ? "user:" + senderId : from,
        }, { requireWorkspace: true, requireUser: true });
      if (memoryCtx.chatKind !== "private" || memoryCtx.agentId !== agentId || memoryCtx.userId !== senderId
          || memoryCtx.chatId !== senderId || memoryCtx.accountId !== accountId || memoryCtx.channel !== channel
          || !isAuthorized(memoryCtx, cfg, { destructive: true, chatKind: "private" }).authorized) return;
      const route = {
        morningOwner,
        morningOnly: !inbound,
        memoryCtx,
        async send(payload) {
          const rejected = () => {
            if (channel === "discord") host.logger.warn(`plur1bus review[${agentId}]: discord_not_sent`);
            return false;
          };
          const dispatcher = hook.dispatcher;
          const settle = channel === "discord" && dispatcher.supportsSettledReceipt;
          // Counts cover the whole turn. Exclude earlier blocks and only
          // attribute a mixed outcome when this is the sole new block.
          const prior = settle && dispatcher.getQueuedCounts().block
            ? (await dispatcher.waitForIdle())?.counts?.block : null;
          if (hook.abortSignal?.aborted) return false;
          const receipt = await dispatcher.sendBlockReply(payload);
          if (!receipt || receipt.ok === false || receipt.outcome === "not_sent") return rejected();
          if (settle) {
            const counts = (await dispatcher.waitForIdle())?.counts?.block;
            const queued = dispatcher.getQueuedCounts().block;
            const delta = key => (counts?.[key] ?? 0) - (prior?.[key] ?? 0);
            const invisible = delta("deliveredNotVisible") + delta("cancelled") + delta("failedBeforeSend");
            const earlier = Object.values(prior ?? {}).reduce((sum, n) => sum + n, 0);
            const added = queued - earlier;
            if (added > 0 && invisible === added) return rejected();
            if (!(added > 0 && delta("delivered") === added)) {
              // A failed finalization can leave an actionable card visible.
              return { ...(typeof receipt === "string" ? { messageId: receipt } : receipt), outcome: "uncertain" };
            }
          }
          return receipt;
        },
      };
      if (!answer && event.runId && inbound) {
        if (turns.size >= 64) turns.delete(turns.keys().next().value);
        turns.set(key(memoryCtx), { route, runId: event.runId, signal: hook.abortSignal, expiresAt: Date.now() + 600_000 });
      }
      const result = await reviewButtons.question(route, answer);
      if (!answer) return;
      const lang = cfg.language === "en" ? "en" : "de";
      const text = result ? result.text : t("review.expired", { lang });
      const queuedFinal = morningEnabled
        ? Boolean(text && await hook.dispatcher.sendFinalReply({ text }))
        : result && !text ? true : hook.dispatcher.sendFinalReply({ text });
      hook.recordProcessed?.("completed", { reason: "review" });
      hook.markIdle?.("review");
      return { handled: true, queuedFinal, counts: hook.dispatcher.getQueuedCounts() };
    } catch {
      host.logger.warn("plur1bus review: private question unavailable");
      if (answer) return { handled: true, queuedFinal: false, counts: hook.dispatcher.getQueuedCounts() };
    }
  }
  return { dispatch, active, finish, supportsCards };
}
