/**
 * adapter/openclaw/register-tools.js
 *
 * Hands the engine's tool factory to OpenClaw with the discovery metadata
 * needed for the host's tool allowlists.
 */

import { createMemoryTools } from "../../engine/tools/memory-tools.js";
import { createMemoryHostRuntime, hostWorkspaceDir } from "../../lib/setup/memory-host-runtime.js";
import { withAccessReadDbs } from "../../lib/shared-memory.js";
import { resolveMemoryRequestContext } from "../../lib/memory-request-context.js";
import { createRecallPhaseTimer } from "../../lib/recall-phase-timer.js";
import { resolveRuntimeRecallBudget, runMergedNamespaceRecall } from "../../engine/recall/namespace-recall.js";
import { createDreamingStatusProvider, readLightDreamRun } from "../../lib/dreaming/dreaming-status-provider.js";
import { listPluginPublicArtifacts } from "../../lib/setup/feature-cron-plugin-runtime.js";

const MAX_BACKGROUND_AUTHORIZATIONS = 512;

function sessionIdentity(ctx) {
  const fields = [ctx?.agentId, ctx?.sessionKey, ctx?.sessionId];
  return fields.every((field) => typeof field === "string" && field.length > 0) ? JSON.stringify(fields) : "";
}

function rememberBackgroundAuthorization(entries, key, value) {
  entries.set(key, value);
  if (entries.size > MAX_BACKGROUND_AUTHORIZATIONS) entries.delete(entries.keys().next().value);
}

function registerKnowledgeBackgroundAuthorization(api, logger) {
  const runs = new Map();
  const calls = new Map();
  const logMissingGrant = (reason) => {
    logger?.debug?.(`memory-lancedb-namespaced: knowledge_update Hintergrundfreigabe fehlt (reason=${reason})`);
  };
  // The host gives the agent hook the actual trigger, while the tool factory
  // only sees session and requester data. A session key can also be the
  // destination of an inter-session message. Bind the trigger to the run and
  // authorize only the specific tool call observed in that run.
  api.on?.("before_agent_reply", (_event, ctx) => {
    const identity = sessionIdentity(ctx);
    if (!identity || !ctx?.runId || ctx.senderId) return;
    if (ctx.trigger !== "cron" && ctx.trigger !== "heartbeat") return;
    rememberBackgroundAuthorization(runs, ctx.runId, identity);
  }, { eligibleTriggers: ["cron", "heartbeat"] });
  api.on?.("before_tool_call", (event, ctx) => {
    if (event.toolName !== "knowledge_update") return;
    const identity = sessionIdentity(ctx);
    if (!identity || !event.toolCallId) return logMissingGrant("identity_missing");
    const key = JSON.stringify([identity, event.toolCallId]);
    calls.delete(key);
    if (ctx.requester?.senderId) return logMissingGrant("has_sender");
    const runIdentity = runs.get(ctx.runId);
    if (!runIdentity) return logMissingGrant("no_run_trigger");
    if (runIdentity !== identity) return logMissingGrant("identity_mismatch");
    rememberBackgroundAuthorization(calls, key, ctx.runId);
  }, { matcher: ["knowledge_update"] });
  api.on?.("agent_end", (event, ctx) => {
    // A failed attempt can fall back to another model under the same run ID.
    if (event.success !== false) runs.delete(ctx?.runId);
  });
  return (ctx, toolCallId) => {
    const identity = sessionIdentity(ctx);
    if (!identity || !toolCallId) return false;
    const key = JSON.stringify([identity, toolCallId]);
    const runId = calls.get(key);
    calls.delete(key);
    return runs.get(runId) === identity;
  };
}

/**
 * @param {object} ctx Registration context: the engine's tool view plus
 *   `api` and the optional engine `toolFactory`.
 * @returns {void}
 */
export function registerMemoryTools(ctx) {
  const names = ["memory_recall", "memory_search", "memory_store", "memory_forget", "knowledge_update"];
  // OpenClaw treats contracts.tools as the set of permitted names. Advertise
  // the same subset here that the context-bound factory actually returns.
  if (ctx.cfg?.recall?.expandTool?.enabled !== false) names.push("memory_expand");
  const factory = ctx.toolFactory ?? createMemoryTools(ctx);
  const authorizeBackground = registerKnowledgeBackgroundAuthorization(ctx.api, ctx.host?.logger);
  ctx.api.registerTool((toolCtx) => factory({
    ...toolCtx,
    authorizeKnowledgeBackgroundCall: (toolCallId) => authorizeBackground(toolCtx, toolCallId),
  }), {
    names,
  });
}

/**
 * Hand OpenClaw the memory-slot runtime (was index.js register()'s first
 * registration). The runtime's dependencies are closures over the engine's
 * objects, resolved when the host actually calls.
 *
 * @param {object} internals EngineInternals (engine/internals.js).
 * @param {object} api OpenClaw plugin API.
 * @returns {void}
 */
export function registerMemoryCapability(internals, api) {
  const {
    adaptiveBudgetCfg,
    baseDbPath,
    candidateTopK,
    canonicalMaxItems,
    canonicalMinScore,
    cfg,
    controlHealth,
    dedupEnabled,
    dedupJaccard,
    embeddings,
    host,
    memoryDbAdapter,
    model,
    normalizedEmbeddingCfg,
    pool,
    recallMinScore,
    rerankCandidates,
    reranker,
    rerankerCfg,
    runtimeScheduler,
    sharedMemoryPool,
    softBudgetFallback,
    softBudgetMs,
    summaryMaxWords,
  } = internals;
  if (typeof api.registerMemoryCapability === "function") {
    // 7.16.3/7.16.5 (ported from index.js in the #186 merge): the dreaming
    // provider needs the gateway's cron service, which only arrives with
    // gateway_start. The feature-cron hook is conditional on featureCronSetup,
    // so this capture stands on its own.
    let gatewayCronGetter = null;
    if (typeof api.on === "function") {
      api.on("gateway_start", (_event, gatewayContext) => {
        if (typeof gatewayContext?.getCron === "function") {
          gatewayCronGetter = () => gatewayContext.getCron();
        }
      });
    }
    const dreamingStatusProvider = createDreamingStatusProvider({
      getPluginConfig: () => cfg,
      experienceGate: internals.experienceGate,
      getCron: () => gatewayCronGetter?.(),
      readLastLightRun: (agentId) => readLightDreamRun({ baseDbPath, agentId }),
      logger: host.logger,
    });
    // The host asks the memory-slot owner for a runtime; without it the
    // Memory page reports "memory plugin unavailable". Everything the
    // runtime touches is built by createEngine() before this runs, and the
    // dependencies are closures that resolve when the host actually calls.
    const hostConfig = () => host.runtime?.config?.current?.() ?? api.config ?? {};
    const memoryHostRuntime = createMemoryHostRuntime({
      logger: host.logger,
      hostConfig,
      workspaceDirOf: (forAgentId) => hostWorkspaceDir(host, hostConfig(), forAgentId),
      dbPath: () => baseDbPath,
      provider: () => ({
        provider: normalizedEmbeddingCfg.provider,
        model: normalizedEmbeddingCfg.model || model,
      }),
      embed: (text) => embeddings.embed(text),
      cardCount: async (forAgentId) => {
        const snapshot = await controlHealth.snapshot();
        const entry = snapshot?.cards?.byAgent?.find((item) => item.id === forAgentId);
        return Number.isSafeInteger(entry?.cards) ? entry.cards : null;
      },
      readCard: ({ agentId: forAgentId, cardId }) => memoryDbAdapter.getCard(forAgentId, cardId),
      // Host-originated searches carry no session, workspace identity or
      // user principal, so this reads the agent's private partition only.
      recall: async ({ agentId: forAgentId, query, limit, signal }) => {
        const memoryCtx = resolveMemoryRequestContext({ agentId: forAgentId });
        return withAccessReadDbs(pool, sharedMemoryPool, forAgentId, { ...memoryCtx, logger: host.logger }, async (readDbs) => {
          const initialized = [];
          for (const entry of readDbs) {
            const ok = await entry.db.init();
            if (ok !== false && entry.db.table) initialized.push(entry);
          }
          if (initialized.length === 0) return [];
          const phaseTimer = createRecallPhaseTimer({
            softBudgetMs,
            hardTimeoutMs: runtimeScheduler.config.recallTimeoutMs,
            logger: host.logger,
          });
          const { memories } = await runMergedNamespaceRecall(initialized, {
            query,
            timeZone: cfg.timezone,
            embeddings,
            topN: limit,
            budget: resolveRuntimeRecallBudget(query, limit, adaptiveBudgetCfg),
            adaptiveBudget: adaptiveBudgetCfg,
            recallMinScore,
            dedupEnabled,
            dedupJaccard,
            canonicalEnabled: false,
            canonicalMinScore,
            canonicalMaxItems,
            reranker,
            rerankCandidates,
            candidateTopK,
            rerankerTimeoutMs: rerankerCfg.timeoutMs ?? 5000,
            rerankerFallbackOnError: rerankerCfg.fallbackOnError !== false,
            rerankerGroupHeader: rerankerCfg.groupHeader,
            summaryMaxWords,
            logger: host.logger,
            agentId: forAgentId,
            memoryCtx,
            workspaceKey: null,
            phaseTimer,
            softBudgetFallback,
            queryRefinerEnabled: false,
            associativeEnabled: false,
            ...(signal ? { signal } : {}),
          }, undefined, phaseTimer, { strictReadErrors: false });
          return memories;
        });
      },
    });
    api.registerMemoryCapability({
      deterministicRecallToolName: "memory_recall",
      supportsPrivateTranscriptRecall: false,
      runtime: memoryHostRuntime,
      // Companion plugins (the bundled memory wiki) enumerate our workspaces
      // through this seam instead of reading our layout. Without it their
      // bridge reports zero workspaces and every file-level index toggle
      // stays dark, however many notes are on disk.
      publicArtifacts: {
        listArtifacts: (params) => listPluginPublicArtifacts(params),
      },
      // Optional seam (openclaw/openclaw#155860): the per-agent sleep plan
      // PLUR1BUS actually runs. Hosts without the seam ignore it.
      dreaming: dreamingStatusProvider,
    });
  } else {
    host.logger.info(
      "memory-lancedb-namespaced: OpenClaw registerMemoryCapability API unavailable; legacy tool and hook surfaces remain active.",
    );
  }
}
