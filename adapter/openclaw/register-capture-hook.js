/**
 * adapter/openclaw/register-capture-hook.js
 *
 * Registers auto-capture on agent_end with the plugin's 60 000 ms envelope
 * (index.js:11305). The work itself is queued inside runtimeScheduler with its
 * own AbortSignal; a custom reminder endpoint extends both budgets for serial
 * decisions. The harness awaits a CaptureHandle instead (ADR-002). Also
 * registers the before_compaction checkpoint: the host reports a compaction
 * boundary and it lands in the checkpoint store (engine/checkpoint/checkpoint-store.js)
 * that reactivation recall's compactedAt gate falls back to.
 */

import { createCaptureTranscriptSources } from "./capture-transcript-sources.js";
import { createTurnCapture } from "../../engine/capture/capture-turn.js";
import { reminderCaptureJobTimeoutMs } from "../../engine/capture/reminder-capture.js";
import { DEFAULT_CAPTURE_TIMEOUT_MS } from "../../lib/runtime-scheduler.js";

/**
 * @param {Record<string, any>} ctx Registration context: the engine's capture
 *   view plus `api`, and `captureTurn` — the engine's one capture handler
 *   (createTurnCapture binds the light-dream job owner, so it is built once).
 * @returns {void}
 */
export function registerCaptureHook(ctx) {
  const handler = ctx.captureTurn ?? createTurnCapture(ctx);
  const captureTimeoutMs = ctx.runtimeScheduler?.config?.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  const cfg = ctx.cfg ?? {};
  const configuredBudget = reminderCaptureJobTimeoutMs(cfg, captureTimeoutMs);
  // The host hook envelope is registered once. Reserve enough for a later
  // dashboard switch while the capture queue still budgets each turn separately.
  const liveBudget = ctx.liveReminderSelection
    ? reminderCaptureJobTimeoutMs({ reminders: { ...cfg.reminders, decider: "local" } }, captureTimeoutMs)
    : captureTimeoutMs;
  const jobTimeoutMs = Math.max(configuredBudget, liveBudget);
  let onCapture = handler;
  // Restricted registration exposes a throwing runtime proxy. The reader checks
  // the session API only when an admitted capture actually asks for provenance.
  if ("runtime" in ctx.api) {
    const resolveTranscriptSources = createCaptureTranscriptSources({ api: ctx.api });
    onCapture = (event, hookCtx, opts) => handler(event, hookCtx, { ...opts, resolveTranscriptSources });
  }
  const hookTimeoutMs = Math.max(
    DEFAULT_CAPTURE_TIMEOUT_MS,
    jobTimeoutMs > captureTimeoutMs || jobTimeoutMs > DEFAULT_CAPTURE_TIMEOUT_MS
      ? jobTimeoutMs + 5_000
      : DEFAULT_CAPTURE_TIMEOUT_MS,
  );
  ctx.api.on("agent_end", onCapture, { timeoutMs: hookTimeoutMs });

  if (ctx.checkpointStore) {
    ctx.api.on("before_compaction", (event, hookCtx) => {
      ctx.checkpointStore.checkpoint(hookCtx?.agentId || "default", "compaction", {
        sessionKey: hookCtx?.sessionKey ?? event?.sessionKey ?? "",
      });
    });
  }
}
