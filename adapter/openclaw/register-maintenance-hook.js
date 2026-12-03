/**
 * adapter/openclaw/register-maintenance-hook.js
 *
 * Registers the auto-recall-off before_prompt_build branch. The OpenClaw hook
 * default of 15 000 ms applies (no timeoutMs was declared here before and none
 * is declared now — host-contract §a.1). The handler joins the engine's
 * RecallResult blocks through join-recall.js before handing OpenClaw its
 * `{ prependContext }` shape.
 */

import { createMinimalMaintenance } from "../../engine/recall/minimal-maintenance.js";
import { prependContextFromRecall } from "./join-recall.js";
import { createTurnPrincipalResolver } from "./turn-principal.js";

/**
 * @param {object} ctx Registration context: the engine context plus `api`.
 * @param {object} ctx.api OpenClaw plugin API (`api.on`).
 * @param {Function} [ctx.lightVoicePromptContext] register-voice-mode.js: a light
 *   Discord voice turn gets only the voice guidance (7.17.0).
 * @returns {void}
 */
export function registerMaintenanceHook(ctx) {
  const { lightVoicePromptContext = null, ...engineCtx } = ctx;
  const maintain = createMinimalMaintenance({ ...engineCtx, resolveTurnPrincipal: createTurnPrincipalResolver(engineCtx) });
  ctx.api.on("before_prompt_build", async (event, hookCtx) => {
    const light = lightVoicePromptContext ? lightVoicePromptContext(event, hookCtx) : null;
    if (light) return light;
    return prependContextFromRecall(await maintain(event, hookCtx));
  });
}
