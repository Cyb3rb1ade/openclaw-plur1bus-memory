/**
 * Private, client-neutral review questions. Keep only the dispatcher of a
 * verified inbound turn. No history, model output or last-used chat routing.
 */
import { createHash } from "node:crypto";
import { validateInput } from "../../lib/input-limits.js";
import { resolveMemoryRequestContext } from "../../lib/memory-request-context.js";
import { isAuthorized } from "../../lib/security.js";
import { t } from "../../lib/i18n.js";

function parseAnswer(input) {
  const raw = input.RawBody ?? input.CommandBody ?? input.Body;
  if (typeof raw !== "string" || !validateInput(raw, { required: true, name: "review", maxLength: 80 }).ok) return null;
  const match = /^(?:\/plur1bus )?(ja|nein|yes|no)(?: ([a-f0-9]{16}))?$/i.exec(raw.trim());
  if (!match) return null;
  let ref = match[2]?.toLowerCase();
  if (!ref) {
    if (!(input.ReplyToIdFull || input.ReplyToId) || input.ReplyToIsExternal || typeof input.ReplyToBody !== "string") return null;
    const refs = [...input.ReplyToBody.matchAll(/\[PLUR1BUS ([a-f0-9]{16})\]/g)];
    if (refs.length !== 1) return null;
    ref = refs[0][1];
  }
  return { ref, yes: /^(ja|yes)$/i.test(match[1]) };
}

function provedPeer(config, cfg, agentId, channel, accountId, sender) {
  const owners = cfg.recall?.contextWeighting?.owners?.[agentId];
  if (owners) return Array.isArray(owners) && owners.includes(channel + ":" + sender);
  if (channel === "webchat") return false;
  if (!Array.isArray(config?.bindings)) return false;
  const bindings = config.bindings.filter(b => b?.type !== "acp" && b?.agentId === agentId
    && b.match?.channel === channel && (b.match.accountId || "default") === accountId);
  const channelCfg = config.channels?.[channel];
  const account = channelCfg?.accounts?.[accountId];
  if (!bindings.length || !channelCfg || channelCfg.enabled === false || account?.enabled === false) return false;
  return bindings.every(({ match }) => {
    if (match.peer) return match.peer.kind === "direct" && String(match.peer.id) === sender;
    const target = account?.defaultTo ?? channelCfg.defaultTo;
    return [sender, channel + ":" + sender, "user:" + sender].includes(String(target ?? ""));
  });
}

/** Bind a question to a proved delivery turn and keep ordinary messages out of the decision path. */
export function createReviewQuestions({ api, host, cfg, reviewButtons, memoryWorkspaceAliases, resolveRegisteredMemoryContext }) {
  const turns = new Map();
  const key = c => JSON.stringify([c.agentId, c.sessionKey, c.userPrincipal, c.workspaceIdentity, c.workspaceDir]);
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
    if (!input || !channel || channel === "telegram" || hook?.dispatchKind !== "agent" || !hook.dispatcher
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
    const app = channel === "webchat";
    const senderId = String(input.SenderId || (app && input.ApprovalReviewerDeviceId) || "");
    if (!agentId || !/^[a-z0-9_.+@-]{1,128}$/i.test(senderId) || !/^[a-z0-9_-]+$/i.test(accountId)
        || !/^[a-z][a-z0-9_-]+$/.test(channel) || !provedPeer(api.config, cfg, agentId, channel, accountId, senderId)) return;
    if (app) {
      if (!Array.isArray(input.GatewayClientScopes) || !input.GatewayClientScopes.includes("operator.admin")
          || !input.ApprovalReviewerDeviceId || !["agent:" + agentId + ":main", "agent:" + agentId + ":webchat:" + accountId + ":direct:" + senderId].includes(sessionKey)
          || /:(group|channel|cron|subagent|heartbeat|thread|topic)(:|$)/i.test(sessionKey)) return;
    } else if (input.GatewayClientScopes || ![channel + ":" + accountId, channel].some(prefix =>
      ["direct", "dm"].some(kind => sessionKey === ["agent", agentId, prefix, kind, senderId].join(":")))) return;
    const answer = parseAnswer(input);
    try {
      const target = channel + ":direct:" + senderId;
      const memoryCtx = app ? resolveMemoryRequestContext({
        agentId, channel, accountId, userId: senderId, chatId: senderId, chatKind: "private", sessionKey,
        workspaceDir: await host.runtime.agent.resolveAgentWorkspaceDir(api.config, agentId),
        conversationPrincipal: "app:" + createHash("sha256").update(JSON.stringify([
          sessionKey, senderId, input.ApprovalReviewerDeviceId, input.SessionId,
        ])).digest("hex"),
      }, { workspaceAliases: memoryWorkspaceAliases, requireUser: true, requireWorkspace: true })
        : await resolveRegisteredMemoryContext({
          agentId, sessionKey, channel, accountId, senderId, config: api.config, from: target, to: target,
        }, { requireWorkspace: true, requireUser: true });
      if (memoryCtx.chatKind !== "private" || memoryCtx.agentId !== agentId || memoryCtx.userId !== senderId
          || memoryCtx.chatId !== senderId || memoryCtx.accountId !== accountId || memoryCtx.channel !== channel
          || !isAuthorized(memoryCtx, cfg, { destructive: true, chatKind: "private" }).authorized) return;
      const route = {
        memoryCtx,
        async send(payload) {
          if (hook.abortSignal?.aborted || !hook.dispatcher.sendBlockReply(payload)) throw new Error("review delivery unavailable");
        },
      };
      if (!answer && event.runId) {
        if (turns.size >= 64) turns.delete(turns.keys().next().value);
        turns.set(key(memoryCtx), { route, runId: event.runId, signal: hook.abortSignal, expiresAt: Date.now() + 600_000 });
      }
      const result = await reviewButtons.question(route, answer);
      if (!answer) return;
      const lang = cfg.language === "en" ? "en" : "de";
      const queuedFinal = result?.text ? hook.dispatcher.sendFinalReply({ text: result.text })
        : result ? true : hook.dispatcher.sendFinalReply({ text: t("review.expired", { lang }) });
      hook.recordProcessed?.("completed", { reason: "review" });
      hook.markIdle?.("review");
      return { handled: true, queuedFinal, counts: hook.dispatcher.getQueuedCounts() };
    } catch {
      host.logger.warn("plur1bus review: private question unavailable");
      if (answer) return { handled: true, queuedFinal: false, counts: hook.dispatcher.getQueuedCounts() };
    }
  }
  return { dispatch, active, finish };
}
