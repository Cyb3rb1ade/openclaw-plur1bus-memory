/**
 * engine/recall/minimal-maintenance.js
 *
 * The auto-recall-off branch of before_prompt_build (was index.js:13329-13420).
 * It still records the Neo hook dispatch, runs throttled GC, and emits the
 * non-droppable time/temporal/reminder blocks plus the maintenance nudges.
 * Everything this module needs arrives in the context object. That does not
 * make `engine/**` as a whole host-neutral yet: other engine modules
 * (`assemble-prompt-context.js`, `plur1bus-command.js`) still read
 * `OPENCLAW_HOME`/`OPENCLAW_CONFIG_PATH` from `process.env` directly rather
 * than through `HostServices`. Those are faithful moves of existing
 * behaviour, not new coupling; closing that gap is owner-gated for a later PR.
 */

import { consumePlur1busStartNotice } from "../../lib/setup/feature-profiles.js";
import { deliverReminderNudge } from "../../lib/reminder-delivery.js";
import { reminderTurnSession } from "../../lib/reminder-visibility.js";
import { contextBlock, recallResult } from "./recall-result.js";
import { shouldSkipAutoRecallForInternalTurn } from "../../lib/runtime-scheduler.js";
import { recordActivity, formatTimeContext, getLastActivity } from "../../lib/session-time.js";
import { formatTemporalContinuityContext } from "../../lib/temporal-context.js";
import { describeError } from "../../lib/log-redact.js";

/**
 * @param {object} ctx Engine context.
 * @param {object} ctx.host `HostServices` (types/engine.d.ts).
 * @param {(event: object, hookCtx: object) => {allowed: boolean}} ctx.automaticWorkspacePolicyDecision
 * @param {(args: {workspaceDir: string, schicht15Enabled: boolean, lang: string, tone: string, logger: object}) => {knowledgeNudge: string, conflictNudge: string}} ctx.buildMaintenanceNudges
 *   Declared in `index.js` (a public export, Global Constraint 9) — passed in rather than imported.
 * @param {boolean} ctx.gcEnabled
 * @param {(hookCtx: object, event: object) => object} ctx.getNeoStore
 * @param {boolean} ctx.neoEnabled
 * @param {object} ctx.pool DB pool with read-only and writer leases.
 * @param {(args: {messages: object[]}) => {lang: string, tone: string}} ctx.resolveCommandLocaleRecall
 * @param {Function} [ctx.resolveTurnPrincipal] Resolve the proved principal for this turn.
 * @param {object} [ctx.owners] Context weighting owner configuration.
 * @param {boolean} ctx.schicht15Enabled
 * @param {string} ctx.stateDir The OpenClaw state dir (`host.stateDir`).
 * @param {boolean} ctx.temporalContextEnabled
 * @returns {(event: object, hookCtx: object, opts?: object) => Promise<object>} A RecallResult (engine/recall/recall-result.js).
 */
export function createMinimalMaintenance(ctx) {
  const {
    host,
    automaticWorkspacePolicyDecision,
    buildMaintenanceNudges,
    canDispatchReminder,
    remindersOnly = false,
    gcEnabled,
    getNeoStore,
    neoEnabled,
    pool,
    resolveCommandLocaleRecall,
    resolveTurnPrincipal,
    owners,
    schicht15Enabled,
    stateDir,
    temporalContextEnabled,
    timeZone,
  } = ctx;

  return async function minimalMaintenance(event, hookCtx, opts = {}) {
    const agentId = opts.memoryCtx?.agentId || hookCtx?.agentId || "default";
    if (!automaticWorkspacePolicyDecision(event, hookCtx).allowed) return recallResult();
    if (neoEnabled) {
      try {
        const neoStore = getNeoStore(hookCtx, event);
        neoStore.recordHook("before_prompt_build", {
          agentId: hookCtx?.agentId || "default",
          promptLength: event?.prompt?.length || 0,
          autoRecallDisabled: true,
        });
      } catch (neoErr) {
        host.logger.warn(`plur1bus-neo: before_prompt_build dispatch tracking failed: ${String(neoErr)}`);
      }
    }
    // GC: purge expired memories (non-blocking, throttled on hot path)
    if (gcEnabled) {
      pool.withDb(agentId, (db) => db.purgeExpiredThrottled(host.logger)).catch((gcErr) => {
        host.logger.warn(`memory-lancedb-namespaced: GC purge with auto-recall disabled failed: ${String(gcErr)}`);
      });
    }
    // P0-1: Interne/background Turns bekommen keine Nudges (kein Prompt-Overhead).
    if (shouldSkipAutoRecallForInternalTurn(event, hookCtx)) {
      return recallResult();
    }
    if (!hookCtx?.workspaceDir) return recallResult();
    const { lang, tone } = resolveCommandLocaleRecall({ messages: event?.messages || [] });
    const wsKey = hookCtx.workspaceDir;
    let reminderNudge = "";
    try {
      const turn = { event, hookCtx, agentContext: opts.agentContext, signal: opts.signal,
        hasInbound: typeof event?.prompt === "string" && Boolean(event.prompt.trim()) };
      if (reminderTurnSession(turn)) {
        const memoryCtx = opts.memoryCtx ?? (await resolveTurnPrincipal?.(event, hookCtx))?.memoryCtx;
        reminderNudge = await pool.withAuthoritativeReadDb(agentId, async (db) => {
          await db.init();
          return deliverReminderNudge(db, {
            ...turn, memoryCtx, agentId, workspaceDir: wsKey, workspaceKey: wsKey,
            owners, hostConfig: typeof host.config === "function" ? host.config() : null,
            lang, tone, timeZone, logger: host.logger, canDispatch: canDispatchReminder,
            withWriteDb: (markPresented) => pool.withDb(agentId, async (writer) => {
              await writer.init();
              await markPresented(writer);
            }),
          });
        });
      }
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      host.logger.warn("plur1bus-reminder: code=maintenance_prompt_failed");
    }
    if (remindersOnly) {
      return recallResult({ blocks: reminderNudge ? [contextBlock("reminder", reminderNudge, false)] : [] });
    }
    const pendingStartNotice = consumePlur1busStartNotice(stateDir);
    const startNoticeContext = pendingStartNotice
      ? `<plur1bus-start-notice>\n${pendingStartNotice}\n</plur1bus-start-notice>`
      : "";

    // Knowledge-update + conflict-review nudges (shared, localized helper;
    // conflict-log is read only once). #9 dedup + #11 i18n.
    const { knowledgeNudge: nudge, conflictNudge } = buildMaintenanceNudges({
      workspaceDir: hookCtx.workspaceDir,
      schicht15Enabled,
      lang,
      tone,
      logger: host.logger,
    });

    // --- Time Context & Reminder Nudge (auto-recall off) ---
    let timeContext = "";
    let temporalContinuityContext = "";
    try {
      const previousUserTurnAt = await getLastActivity(agentId, wsKey, wsKey);
      timeContext = await formatTimeContext(agentId, wsKey, wsKey, lang);
      if (temporalContextEnabled) {
        temporalContinuityContext = await formatTemporalContinuityContext(
          agentId, wsKey, wsKey, { enabled: true, lang, now: Date.now(), previousUserTurnAt },
        );
      }
      await recordActivity(agentId, wsKey, wsKey);
    } catch (error) {
      host.logger.warn(`plur1bus-reminder: time context failed: ${describeError(error)}`);
    }
    return recallResult({
      blocks: [
        contextBlock("start", startNoticeContext, true),
        contextBlock("memories", nudge + conflictNudge, true),
        contextBlock("time", timeContext, false),
        contextBlock("temporal", temporalContinuityContext, false),
        contextBlock("reminder", reminderNudge, false),
      ].filter((block) => block.text),
    });
  };
}
