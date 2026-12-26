/**
 * adapter/openclaw/register-turn-route.js
 *
 * OpenClaw-only: the `reply_dispatch` observer that mints the turn-route
 * ticket the six-step identity chain later claims
 * (lib/memory-request-context.js:1377-1393), and the `agent_end` cleanup that
 * drops the run. The harness supplies a proved principal instead and registers
 * neither (engine-extraction.md §a.1).
 */

import { describeSessionKey } from "../../lib/log-redact.js";
import { normalizeMemorySessionKey } from "../../lib/query-echo.js";

const REPLY_DISPATCH_OPTIONS = { priority: Number.MIN_SAFE_INTEGER, eligibleDispatchKinds: ["agent", "acp"] };

/**
 * Keep group address evidence from dispatch until capture can join it by
 * original session and message ID. The bounded cache holds no message text.
 * @returns {{observe: (event: object) => void, forSession: (sessionKey: string) => (messageId: string) => object|undefined}}
 */
export function createGroupAddressFacts() {
  const inboundFacts = new Map();
  function observe(event) {
    const inbound = event?.ctx;
    const chatType = inbound?.ChatType ?? event?.originatingChatType;
    const sessionKey = normalizeMemorySessionKey(event?.sessionKey || inbound?.SessionKey);
    const messageId = inbound?.MessageSidFull ?? inbound?.MessageSid;
    if (event?.isTailDispatch || !sessionKey || !messageId || !["group", "supergroup", "channel"].includes(chatType)) return;

    const username = value => typeof value === "string" ? value.trim().replace(/^@/u, "").toLowerCase() : "";
    const botUsername = username(inbound.BotUsername);
    const replyIds = [inbound.ReplyToIdFull, inbound.ReplyToId].filter(Boolean).map(String);
    const reply = inbound.ReplyChain?.[0];
    const namedReply = typeof inbound.ReplyToSender === "string" && inbound.ReplyToSender.startsWith("@");
    const replyToAgent = Boolean(inbound.ReplyToIsExternal !== true && botUsername && replyIds.length && (
      (replyIds.includes(String(reply?.messageId)) && username(reply?.senderUsername) === botUsername)
      || (namedReply && username(inbound.ReplyToSender) === botUsername)
    ));
    inboundFacts.set(JSON.stringify([sessionKey, String(messageId)]), {
      isGroup: true,
      botUsername,
      wasMentioned: inbound.WasMentioned === true || inbound.ExplicitlyMentionedBot === true,
      replyToAgent,
    });
    if (inboundFacts.size > 2048) inboundFacts.delete(inboundFacts.keys().next().value);
  }
  function forSession(value) {
    const sessionKey = normalizeMemorySessionKey(value);
    return messageId => (messageId === undefined || messageId === null || messageId === ""
      ? undefined
      : inboundFacts.get(JSON.stringify([sessionKey, String(messageId)])));
  }
  return { observe, forSession };
}

/**
 * Observe dispatch for capture-only installations, without claiming the turn.
 * @param {object} api OpenClaw registration interface.
 * @param {(event: object) => void} observe Capture evidence observer.
 * @returns {void}
 */
export function registerGroupAddressObserver(api, observe) {
  api.on("reply_dispatch", observe, REPLY_DISPATCH_OPTIONS);
}

/**
 * @param {{api: object, host: object, autoRecall: boolean,
 *          getMemoryTurnRoutes: (() => Promise<object|null>)|null,
 *          turnRouteState: {initPromise?: Promise<object|null>}|null,
 *          observeGroupAddress?: (event: object) => void}} ctx Registration context.
 * @returns {void}
 */
export function registerTurnRouteHooks(ctx) {
  const { api, host, autoRecall, getMemoryTurnRoutes, turnRouteState, observeGroupAddress } = ctx;

  // 7.12.35: Registrierung und jeden Aufruf sichtbar machen — auf 7.12.34
  // erschien fuer Bernds Turns (10.09.2026 14:27–15:04) keine einzige
  // Handler-Zeile, `pending=0`; statisch war im Host kein Gate zu finden.
  let replyDispatchInvocations = 0;
  const replyDispatchRegistration = api.on("reply_dispatch", async (event, hookCtx) => {
    if (ctx.reviewTransport?.dispatch) {
      const decision = await ctx.reviewTransport.dispatch(event, hookCtx);
      if (decision?.handled) return decision;
    }
    observeGroupAddress?.(event);
    if (!getMemoryTurnRoutes) return;
    replyDispatchInvocations += 1;
    host.logger.info(`memory-turn-routes: reply_dispatch handler invoked #${replyDispatchInvocations} dispatchKind=${String(hookCtx?.dispatchKind || "")} hasCtx=${Boolean(event?.ctx)} sessionKey=${describeSessionKey(event?.sessionKey || event?.ctx?.SessionKey || "")}`);
    const turnRoutes = await getMemoryTurnRoutes();
    turnRoutes?.observeReplyDispatch(event);
    // 7.12.33: Ausgang der Beobachtung (Debug); die Fallback-Warnung des
    // Prompt-Hooks traegt denselben Grund als `ticket=`.
    try {
      const sessionKey = event?.sessionKey || event?.ctx?.SessionKey || "";
      const observed = turnRoutes?.lastObserve?.(sessionKey) || "none";
      const line = `memory-turn-routes: dispatch observe:${observed} session=${describeSessionKey(sessionKey)} runId=${String(event?.runId || event?.ctx?.RunId || "").slice(0, 40)} eventKeys=${Object.keys(event || {}).filter((k) => k !== "ctx").slice(0, 24).join(",")} ctxKeys=${Object.keys(event?.ctx || {}).filter((k) => /^(CommandTurn|CommandSource|CommandBody|Body|BodyForAgent|RawBody|SenderId|ChatId|Provider|Surface|AccountId|OriginatingTo|OriginatingChannel|OriginatingAccountId|SessionKey|RunId|isTailDispatch|MessageThreadId)$/.test(k)).join(",")}`;
      // 7.12.34: Nicht-Kommando-Ausstiege sichtbar machen (Info), Rest Debug.
      if (/^(registered|slash_command|command_turn:|command_source|is_command|tail_dispatch)/.test(observed)) host.logger.debug(line);
      else host.logger.info(line);
    } catch (_) { /* best-effort */ }
    return undefined;
  }, REPLY_DISPATCH_OPTIONS);
  host.logger.info(`memory-turn-routes: reply_dispatch hook registered result=${replyDispatchRegistration === undefined ? "undefined" : typeof replyDispatchRegistration} autoRecall=${autoRecall}`);

  api.on("agent_end", async (event, hookCtx) => {
    ctx.reviewTransport?.finish?.(hookCtx?.runId ?? event?.runId);
    if (!turnRouteState?.initPromise) return;
    const turnRoutes = await turnRouteState.initPromise;
    const runId = hookCtx?.runId ?? event?.runId;
    if (runId !== undefined && runId !== null) turnRoutes?.clearRun(runId);
  });
}
