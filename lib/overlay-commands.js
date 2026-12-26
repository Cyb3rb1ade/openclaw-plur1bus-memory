// lib/overlay-commands.js
import { InterpretationOverlayStore } from "./interpretation-overlay.js";
import { ContradictionDetector } from "./contradiction-detector.js";
import { MemoryDoctor } from "./memory-doctor.js";
import { codeBlock, inlineText, t } from "./i18n.js";
import { sliceUtf16Safe } from "./text-utils.js";

/** Overlays quote stored text: fenced, or the chat client drops Markdown characters from it. */
function formatJson(value) {
  return codeBlock(JSON.stringify(value, null, 2));
}

function isValidUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Runs the `plur1bus memory` overlay audit subcommands.
 *
 * @param {object} params
 * @param {string} params.subCommand — "overlays" | "overlay" | "disable-overlay" | "contradictions" | "supersede-overlay" | "doctor"
 * @param {string|null} params.id
 * @param {string[]} [params.extraArgs]
 * @param {string} params.workspaceDir
 * @param {{memoryCtx: object, readableIds: Function, sessionKey?: string, contextPolicy?: object|null}} params.access Authenticated context, live memory lookup and the origin rules of this chat.
 * @param {Function} params.callLlm — existing index.js LLM helper `(messages, llmCfg) => response`
 * @param {object} params.overlayAuditLlmCfg
 * @param {object} [params.doctorCfg]
 * @param {{lang?: string, tone?: string}} [params.locale] Language of the replies, English by default.
 * @returns {Promise<{text: string}>}
 */
export async function runOverlayAuditCommand({ subCommand, id = null, extraArgs = [], workspaceDir, callLlm, overlayAuditLlmCfg, doctorCfg, access, locale = {} }) {
  const say = (key, vars) => t(key, { ...locale, vars });
  const usage = (command) => say("command.usage", { command });
  if (!workspaceDir) {
    if (subCommand === "disable-overlay") {
      return { ok: false, text: say("overlay.no_workspace") };
    }
    return { text: say("overlay.no_workspace") };
  }

  // Missing access must not select the low-level, unfiltered file reader.
  const store = new InterpretationOverlayStore(workspaceDir, access || {});

  if (subCommand === "overlays") {
    const all = await store.loadAllOverlays([], {
      includeProvisional: true,
      includeSuperseded: true,
      maxAgeDays: 90,
    });
    const summary = all.map((o) => ({
      id: o.id,
      targetMemoryId: o.targetMemoryId,
      shiftType: o.shiftType,
      status: o.status || "active",
      supersededBy: o.supersededBy || null,
      description: sliceUtf16Safe(o.shiftDescription, 0, 80),
    }));
    return { text: formatJson({ count: summary.length, overlays: summary }) };
  }

  if (subCommand === "overlay") {
    if (!id) {
      return { text: usage("/plur1bus memory overlay <id>") };
    }
    if (!isValidUuid(id)) {
      return { text: say("overlay.invalid_id", { id: inlineText(id) }) };
    }
    const lineage = await store.getLineage(id, 90);
    if (!lineage.current) {
      return { text: say("overlay.not_found", { id }) };
    }
    return { text: formatJson(lineage) };
  }

  if (subCommand === "disable-overlay") {
    if (!id) {
      return { ok: false, text: usage("/plur1bus memory disable-overlay <id>") };
    }
    if (!isValidUuid(id)) {
      return { ok: false, text: say("overlay.invalid_id", { id: inlineText(id) }) };
    }
    const ok = await store.disableOverlay(id, "operator command");
    return ok
      ? { ok: true, text: say("overlay.disabled", { id }) }
      : { ok: false, text: say("overlay.disable_failed", { id }) };
  }

  if (subCommand === "contradictions") {
    if (!callLlm || !overlayAuditLlmCfg) {
      return { text: say("overlay.no_llm") };
    }
    const detector = new ContradictionDetector({
      llm: (messages) => callLlm(messages, overlayAuditLlmCfg),
      workspaceDir,
    });
    const memoryIds = id ? [id] : [];
    const overlays = await store.loadAllOverlays(memoryIds, {
      includeProvisional: false,
      includeSuperseded: false,
      includeDisabled: false,
      maxAgeDays: 90,
    });
    const contradictions = await detector.findAndPersistContradictions(overlays);
    return { text: formatJson({ scanned: overlays.length, contradictions }) };
  }

  if (subCommand === "supersede-overlay") {
    if (!id) {
      return { ok: false, text: usage("/plur1bus memory supersede-overlay <oldId> <newDescription>") };
    }
    if (!isValidUuid(id)) {
      return { ok: false, text: say("overlay.invalid_id", { id: inlineText(id) }) };
    }
    const newDescription = Array.isArray(extraArgs) ? extraArgs.join(" ").trim() : "";
    if (!newDescription) {
      return { ok: false, text: usage("/plur1bus memory supersede-overlay <oldId> <newDescription>") };
    }
    const ok = await store.supersedeOverlay(id, newDescription, "operator command");
    return { ok, text: ok ? say("overlay.superseded", { id }) : say("overlay.supersede_failed", { id }) };
  }

  if (subCommand === "doctor") {
    if (!doctorCfg?.enabled) {
      return { text: say("overlay.doctor_disabled") };
    }
    const doctor = new MemoryDoctor({ workspaceDir, store, maxAgeDays: doctorCfg.maxAgeDays ?? 90 });
    if (id === "memory") {
      if (!extraArgs?.[0]) {
        return { text: usage("/plur1bus memory doctor memory <memoryId>") };
      }
      const report = await doctor.diagnoseMemory(extraArgs[0]);
      return { text: formatJson(report) };
    }
    if (id === "overlay") {
      if (!extraArgs?.[0]) {
        return { text: usage("/plur1bus memory doctor overlay <overlayId>") };
      }
      if (!isValidUuid(extraArgs[0])) {
        return { text: say("overlay.invalid_id", { id: inlineText(extraArgs[0]) }) };
      }
      const report = await doctor.diagnoseOverlay(extraArgs[0]);
      return { text: formatJson(report) };
    }
    const summary = await doctor.summarize();
    return { text: formatJson(summary) };
  }

  return { text: say("overlay.unknown", { sub: subCommand }) };
}
