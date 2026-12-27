import { hasGroupSessionHint } from "./chat-route.js";
import { captureSourceFromProvenance } from "./categorize.js";
import { normalizeMemorySessionKey } from "./query-echo.js";
import { chatContextFromSessionKey, isSubagentCompletionTurn, verifyOwnerDirectChat } from "./recall-context.js";
import { classifyCaptureSource, shouldSkipAutoCaptureForInternalTurn } from "./runtime-scheduler.js";
import { resolveChatKind } from "./security.js";

/**
 * Canonical session key persisted on reminders and used for comparison.
 * Chat keys keep the agent and account but identify the whole chat.
 * @param {unknown} value Host session key.
 * @returns {string}
 */
export function normalizeReminderSessionKey(value) {
  const key = normalizeMemorySessionKey(value).replace(/(?::heartbeat)+$/i, "");
  const { chatKey } = chatContextFromSessionKey(key);
  if (!chatKey) return key;
  const agentPrefix = key.match(/^agent:[^:]+:/i)?.[0] || "";
  return agentPrefix.toLowerCase() + chatKey;
}

/**
 * Check whether this turn can originate or receive reminders.
 * @param {object} args Host event and context, with the resolved chat kind when available.
 * @returns {string} Canonical session key, or an empty string for ineligible turns.
 */
export function reminderTurnSession({ event = {}, hookCtx = {}, memoryCtx, agentContext, hasInbound }) {
  if (!hasInbound || agentContext?.background || (agentContext && agentContext.origin !== "user")) return "";
  const sessionKey = hookCtx?.sessionKey || event?.sessionKey || memoryCtx?.sessionKey;
  const turnCtx = { ...hookCtx, sessionKey };
  if (shouldSkipAutoCaptureForInternalTurn(event, turnCtx) || isSubagentCompletionTurn(event, turnCtx)
      || classifyCaptureSource(event, turnCtx)) return "";
  const inbound = event.messages?.findLast?.((message) => message?.role === "user");
  if (captureSourceFromProvenance(inbound?.provenance || inbound?.inputProvenance)) return "";
  const chatKinds = [memoryCtx?.chatKind, hookCtx?.chatKind, event?.chatKind, hookCtx?.channelContext?.chat?.kind];
  if (chatKinds.some((kind) => kind === "group" || kind === "supergroup" || kind === "channel")
      || resolveChatKind(event) === "group" || resolveChatKind(hookCtx) === "group"
      || resolveChatKind(hookCtx?.channelContext) === "group"
      || hasGroupSessionHint(sessionKey)) return "";
  return normalizeReminderSessionKey(sessionKey);
}

/**
 * Resolve the common visibility criteria for a user turn or chat command.
 * @param {object} args Turn data, agent ID and owner configuration.
 * @returns {object|null}
 */
export function reminderVisibility(args) {
  const sessionKey = reminderTurnSession(args);
  if (!sessionKey) return null;
  const { memoryCtx, agentId, owners, hostConfig } = args;
  const requestKey = args.hookCtx?.sessionKey || args.event?.sessionKey || memoryCtx?.sessionKey;
  return {
    sessionKey,
    userPrincipal: memoryCtx?.userPrincipal || "",
    includeLegacy: verifyOwnerDirectChat({ memoryCtx, sessionKey: requestKey, agentId, owners, hostConfig }) === true,
  };
}

/**
 * Authorize a persisted reminder or an orphaned pending entry.
 * @param {object} row Reminder with its persisted session and principal.
 * @param {object|null} visibility Criteria for the current turn.
 * @returns {boolean}
 */
export function isReminderVisible(row, visibility) {
  if (!row || !visibility) return false;
  if (!row.sessionKey) return visibility.includeLegacy;
  return normalizeReminderSessionKey(row.sessionKey) === visibility.sessionKey
    && (!row.ownerUserId || !visibility.userPrincipal || row.ownerUserId === visibility.userPrincipal);
}
