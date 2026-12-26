import { describeError, describeSessionKey, describeText, shortHash } from "./log-redact.js";
import { describeRemPartitionRun } from "./dreaming/rem-dream.js";
import { t } from "./i18n.js";

const SILENT_REPLY = Object.freeze({ text: "NO_REPLY" });

/**
 * Convert an Afterthought job result into a direct OpenClaw cron reply.
 *
 * @param {object|null|undefined} result
 * @returns {{text: string}}
 */
export function formatAfterthoughtCronReply(result) {
  if (result?.reason === "error" || result?.error) {
    throw new Error("PLUR1BUS afterthought failed");
  }
  if (typeof result?.text === "string" && result.text.trim().length > 0) {
    return { text: result.text };
  }
  return SILENT_REPLY;
}

/**
 * Hinweis auf Karten, die ein Klassifizierer-Lauf nicht verarbeiten konnte.
 *
 * @param {object|null|undefined} result
 * @param {boolean} [besidePushedCards=true] - ob gleichzeitig Karten gemeldet werden
 * @param {{lang?: string}} [opts]
 * @returns {string} leer, wenn nichts scheiterte
 */
export function classifierPartialFailureWarning(result, besidePushedCards = true, { lang = "de" } = {}) {
  const errorCount = Number(result?.errors) > 0 ? Number(result.errors) : 0;
  if (errorCount === 0) return "";
  const more = besidePushedCards ? t("critical.partial_failure_more", { lang }) : "";
  return t(errorCount === 1 ? "critical.partial_failure_one" : "critical.partial_failure_other", { lang, vars: { count: errorCount, more } });
}

/**
 * Convert a Critical Push classifier result into a direct OpenClaw cron reply.
 *
 * Only messages left after button delivery reach the private text adapter.
 * Never use this reply as operational status or CLI output.
 *
 * @param {object|null|undefined} result
 * @param {{lang?: string}} [opts]
 * @returns {{text: string}}
 */
export function formatClassifierCronReply(result, { lang = "de" } = {}) {
  if (result?.error) {
    throw new Error("PLUR1BUS classify-recent failed");
  }
  const messages = Array.isArray(result?.pushMessages)
    ? result.pushMessages
      .filter((message) => typeof message?.text === "string" && message.text.trim().length > 0)
    : [];
  const errorCount = Number(result?.errors) > 0 ? Number(result.errors) : 0;
  const succeeded = Number(result?.classified ?? result?.processed) > 0;
  const partialFailureWarning = classifierPartialFailureWarning(result, messages.length > 0, { lang });

  if (messages.length > 0) {
    const text = [
      messages.map((message) => message.text).join("\n\n"),
      partialFailureWarning,
    ].filter(Boolean).join("\n\n");
    return { text };
  }
  if (errorCount > 0) {
    // Hart scheitern nur beim Totalausfall. Vorher warf jeder Teilfehler, sobald
    // zufaellig keine Push-Karte anfiel — derselbe Teilfehler war mit Push-Karte
    // bloss eine Warnung. Ein Lauf mit 2 von 3 Fehlern galt damit als
    // Katastrophe, einer mit 1 von 16 als Warnung.
    if (!succeeded) {
      throw new Error("PLUR1BUS classify-recent failed");
    }
    return { text: partialFailureWarning };
  }
  return SILENT_REPLY;
}

/** Convert the workspace path to an opaque identifier before status projection. */
export function summarizeConsolidateReply(result) {
  const prune = result.hookStorePrune;
  if (typeof prune?.workspace !== "string") return result;
  return { ...result, hookStorePrune: { ...prune, workspace: shortHash(prune.workspace) } };
}

/** Summarize REM partitions without their raw keys or narratives. */
export function summarizeRemReply(remRuns, primaryResult) {
  const report = primaryResult?.report || primaryResult || {};
  return {
    job: "rem-dream",
    partitions: remRuns.map((run) => describeRemPartitionRun(run)),
    ...(report.skipped !== undefined ? { skipped: Boolean(report.skipped) } : {}),
    ...(typeof report.reason === "string" && report.reason ? { reason: report.reason } : {}),
    ...(typeof report.runKey === "string" && report.runKey ? { runKeyHash: shortHash(report.runKey) } : {}),
    ...(typeof report.weekOf === "string" && report.weekOf ? { weekOf: report.weekOf } : {}),
    ...(typeof report.memoriesProcessed === "number" ? { memoriesProcessed: report.memoriesProcessed } : {}),
    ...(typeof report.patternsFound === "number" ? { patternsFound: report.patternsFound } : {}),
    ...(typeof report.clustersFound === "number" ? { clustersFound: report.clustersFound } : {}),
    ...(typeof report.new === "number" ? { new: report.new } : {}),
    ...(typeof report.stronger === "number" ? { stronger: report.stronger } : {}),
    ...(typeof report.weaker === "number" ? { weaker: report.weaker } : {}),
    ...(typeof report.disappeared === "number" ? { disappeared: report.disappeared } : {}),
    ...(typeof report.durationMs === "number" ? { durationMs: report.durationMs } : {}),
    ...(typeof report.narrative === "string" ? { narrativeWritten: report.narrative.length > 0, narrativeLen: report.narrative.length } : {}),
    ...(typeof report.dreamMemoryId === "string" && report.dreamMemoryId ? { dreamMemoryId: report.dreamMemoryId } : {}),
    ...(typeof report.errorCode === "string" && report.errorCode ? { errorCode: report.errorCode } : {}),
    ...(report.error ? { error: describeError(report.error) } : {}),
  };
}

/** Prepare the documented job fields before status projection. */
export function summarizeSkillMinerReply(skillRuns, aggregated) {
  const safePushMessages = Array.isArray(aggregated?.pushMessages)
    ? aggregated.pushMessages.map((msg) => ({
        ...(msg?.proposalId || msg?.id ? { proposalId: String(msg.proposalId || msg.id) } : {}),
        ...(typeof msg?.category === "string" ? { category: msg.category } : {}),
        ...(typeof msg?.confidence === "number" ? { confidence: msg.confidence } : {}),
        ...(typeof msg?.evidenceCount === "number" ? { evidenceCount: msg.evidenceCount } : {}),
      }))
    : [];
  return {
    job: "skill-miner",
    partitions: skillRuns.map((run) => ({
      scope: run.scope,
      failed: run.failed === true,
      skipped: run.failed === true ? false : run.result?.skipped ?? false,
      ...(run.failed === true
        ? { reason: "partition_failed" }
        : (run.result?.reason ? { reason: run.result.reason } : {})),
    })),
    ...aggregated,
    pushMessages: safePushMessages,
    aclBindings: aggregated?.aclBindings ?? null,
  };
}

const BENEFIT_BACKFILL_REASON_CODES = new Set(["empty_reply", "persist_failed", "llm_failed", "not_found"]);

/** Prepare the documented job fields before status projection. */
export function summarizeBenefitBackfillReply(result) {
  const safeItems = Array.isArray(result?.items)
    ? result.items.map((item) => ({
        ...(item?.id ? { id: String(item.id) } : {}),
        ...(item?.ok !== undefined ? { ok: Boolean(item.ok) } : {}),
        ...(item?.dryRun !== undefined ? { dryRun: Boolean(item.dryRun) } : {}),
        ...(typeof item?.reason === "string" && item.reason
          ? { reason: BENEFIT_BACKFILL_REASON_CODES.has(item.reason) ? item.reason : describeText(item.reason) }
          : {}),
      }))
    : [];
  return {
    job: "skill-benefit-backfill",
    ...result,
    items: safeItems,
  };
}

/** Prepare the documented job fields before status projection. */
export function summarizeMetaReflectReply(result) {
  return {
    job: "meta-reflect",
    ok: Boolean(result?.ok),
    ...(result?.skipped !== undefined ? { skipped: Boolean(result.skipped) } : {}),
    ...(result?.reason ? { reason: result.reason } : {}),
    ...(result?.sessionId ? { session: describeSessionKey(result.sessionId) } : {}),
    ...(result?.classification ? { classification: result.classification } : {}),
    ...(result?.metrics ? { metrics: result.metrics } : {}),
    gapCount: Array.isArray(result?.gaps) ? result.gaps.length : null,
  };
}
