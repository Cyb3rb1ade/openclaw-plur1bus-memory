/**
 * adapter/openclaw/turn-principal.js — the OpenClaw side of PR-06.
 *
 * The hook-identity resolution (reply_dispatch ticket + six-step proof in
 * resolveHostHookMemoryContext) and the cron string matching that index.js
 * used to do both live here now; the engine receives their results as an
 * explicit memory context / AgentContext.
 */

import { resolveHostHookPrincipal, resolveMemoryRequestContext } from "../../lib/memory-request-context.js";
import { isOperatorCommand } from "../../lib/command-origin.js";
import { isBackgroundTurn, shouldSkipAutoRecallForInternalTurn } from "../../lib/runtime-scheduler.js";

/**
 * Was engine/recall/assemble-prompt-context.js:165-192.
 * @param {{host: object, hostRoutingLoader: () => Promise<object>, getMemoryTurnRoutes: () => Promise<object|null>, memoryWorkspaceAliases: object, memoryAccountTopology: object, provedTurnPrincipals?: object|null}} ctx
 *   `provedTurnPrincipals` (7.21.1): memo that receives every proved principal.
 * @returns {(event: object, hookCtx: object) => Promise<{memoryCtx: object, trust: "proved"|"inferred"}>}
 */
export function createTurnPrincipalResolver({ host, hostRoutingLoader, getMemoryTurnRoutes, memoryWorkspaceAliases, memoryAccountTopology, provedTurnPrincipals = null }) {
  return async function resolveTurnPrincipal(event, hookCtx) {
    const routingCapability = await hostRoutingLoader();
    const turnRoutes = await getMemoryTurnRoutes();
    if (turnRoutes) {
      const resolved = await resolveHostHookPrincipal({
        ...hookCtx,
        runId: hookCtx?.runId ?? event?.runId,
        sessionKey: hookCtx?.sessionKey ?? event?.sessionKey,
        sessionId: hookCtx?.sessionId ?? event?.sessionId,
      }, {
        getSessionEntry: async ({ agentId, sessionKey, readConsistency }) => {
          const sessionApi = host.runtime?.agent?.session;
          if (typeof sessionApi?.getSessionEntryAsync === "function") {
            return await sessionApi.getSessionEntryAsync({ agentId, sessionKey, readConsistency });
          }
          return sessionApi?.getSessionEntry?.({ agentId, sessionKey, readConsistency });
        },
        workspaceAliases: memoryWorkspaceAliases,
        accountTopology: memoryAccountTopology,
        turnRoutes,
        routingCapability,
        logger: host.logger,
      });
      // 7.21.1: the capture of this turn binds its light dream to this user
      // only if the recall proved it (adapter/openclaw/proved-turn-principals.js).
      provedTurnPrincipals?.record(event, hookCtx, resolved);
      return resolved;
    }
    return {
      trust: "inferred",
      memoryCtx: resolveMemoryRequestContext({
        agentId: hookCtx?.agentId,
        workspaceDir: hookCtx?.workspaceDir,
        channel: hookCtx?.messageProvider,
        chatId: hookCtx?.chatId,
        sessionKey: hookCtx?.sessionKey ?? event?.sessionKey,
        sessionId: hookCtx?.sessionId ?? event?.sessionId,
      }, { workspaceAliases: memoryWorkspaceAliases }),
    };
  };
}

/** Was index.js:6930-6936 (isCronCommandContext). */
export function agentContextFromCommand(commandCtx) {
  const channel = String(commandCtx?.channel || "").toLowerCase();
  const origin = String(commandCtx?.origin || commandCtx?.source || commandCtx?.kind || "").toLowerCase();
  const sessionKey = String(commandCtx?.sessionKey || "").toLowerCase();
  const cron = channel === "cron"
    || origin === "cron"
    || /^agent:[^:]+:cron(?::|$)/.test(sessionKey);
  if (cron) return { origin: "cron", background: true };
  // An operator or Gateway call keeps the owner's rights but not their name.
  return { origin: "user", background: false, ...(isOperatorCommand(commandCtx) ? { operator: true } : {}) };
}

/**
 * The recall/capture turn classification, as an AgentContext.
 *
 * Fix round 1 (security review): `isBackgroundTurn`/
 * `shouldSkipAutoRecallForInternalTurn` match on prompt-text substrings the
 * hook payload itself carries (e.g. a `[cron:` marker in the prompt) — that
 * is host-observed evidence, not a proof of origin the way
 * `agentContextFromCommand`'s literal `channel === "cron"` is. Only
 * `agentContextFromCommand` may report `origin: "cron"` (it runs a
 * `checkAuth` bypass on that value); a hook-derived background/internal turn
 * degrades to `"system"` instead, which still skips auto-recall/-capture but
 * never widens a command's authorization gate.
 */
export function agentContextFromHook(event, hookCtx) {
  const background = isBackgroundTurn(event, hookCtx);
  const internal = shouldSkipAutoRecallForInternalTurn(event, hookCtx);
  return { origin: internal ? "system" : "user", background };
}
