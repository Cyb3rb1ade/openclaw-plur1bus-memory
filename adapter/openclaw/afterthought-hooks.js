import { retryReflectionLock } from "../../lib/afterthought-reflection.js";
import { isBackgroundTurn } from "../../lib/runtime-scheduler.js";
import { isInternalOutcome } from "../../lib/persona-voice.js";
import { safeAgentId } from "../../lib/sql-safety.js";
import { validateInput } from "../../lib/input-limits.js";
import { safeWarn } from "../../lib/safe-logging.js";

function userText(event) {
  if (typeof event?.prompt === "string") return event.prompt;
  const message = [...(Array.isArray(event?.messages) ? event.messages : [])].reverse().find((item) => item?.role === "user");
  if (typeof message?.content === "string") return message.content;
  return Array.isArray(message?.content) ? message.content.filter((part) => part?.type === "text").map((part) => part.text || "").join("\n") : "";
}

/**
 * Observe only eligible interactive turns; never store the conversation itself.
 * @param {{experienceGate?: object, api: object, observe: Function, enabled?: boolean, classifyIncognito: Function, isAllowed?: Function, resolveSession?: Function, phases?: string[]}} options
 * @returns {void}
 */
export function registerAfterthoughtActivityHooks({ api, observe, enabled = true, classifyIncognito, isAllowed = () => true, resolveSession = null, phases = ["start", "end"], experienceGate = null } = {}) {
  if (!enabled || typeof api?.on !== "function") return;
  const observeTurn = async (phase, event = {}, ctx = {}) => {
    try {
      const sessionKey = ctx.sessionKey ?? event.sessionKey;
      if (!ctx.workspaceDir || !sessionKey || !ctx.agentId || !isAllowed(event, ctx)) return;
      // 7.26.0 Erlebnis-Stufe: ohne "alive" keine Nachgedanken fuer diesen Agenten.
      if (experienceGate && !experienceGate.enabled(ctx.agentId, "afterthought", true)) return;
      const prompt = userText(event);
      if (isBackgroundTurn(event, ctx) || isInternalOutcome({ ...ctx, ...event, sessionKey, userPrompt: prompt })) return;
      let effectivePhase = phase;
      if (phase === "end") {
        if (event.success === false) {
          // Reset busy without arming reflection when a turn fails/aborts.
          effectivePhase = "cancel";
        } else if (!prompt) {
          return;
        }
      }
      if (typeof classifyIncognito !== "function" || await classifyIncognito(sessionKey)) return;
      safeAgentId(ctx.agentId);
      if (!validateInput(sessionKey, { name: "sessionKey", maxLength: 1024, required: true }).ok) return;
      const sessionId = ctx.sessionId ?? event.sessionId ?? (typeof resolveSession === "function" ? (await resolveSession({ agentId: ctx.agentId, sessionKey }))?.sessionId : null);
      if (!sessionId) return;
      await retryReflectionLock(() => observe(ctx.workspaceDir, { sessionKey, sessionId, phase: effectivePhase, runId: ctx.runId ?? event.runId }));
    } catch (error) {
      safeWarn(api.logger, "afterthought.activity", error);
    }
  };
  if (phases.includes("start")) api.on("before_prompt_build", (event, ctx) => observeTurn("start", event, ctx), { priority: 1000 });
  if (phases.includes("end")) api.on("agent_end", (event, ctx) => observeTurn("end", event, ctx));
}
