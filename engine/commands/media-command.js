/**
 * engine/commands/media-command.js: the `media` branch of `/plur1bus` (spec v2 5.4 and 10, package B1-7).
 *
 * `/plur1bus media status` shows counters only (never content). `media run` runs one worker pass for the calling agent and
 * `media reconcile <since-ms> [until-ms]` runs the optional reconcile pass over an explicit window; both are administrator
 * actions, checked by the caller (`engine/commands/plur1bus-command.js`: human turn plus `checkAuth` destructive). The branch is
 * not a job: `JOB_TABLE` and the job registry stay as they are (V2-14).
 *
 * Loaded only by a dynamic `import()` behind `cfg.mediaSpace.enabled === true`.
 */

import { t } from "../../lib/i18n.js";

/**
 * Run a media subcommand.
 * @param {object} input
 * @param {"status"|"run"|"reconcile"|string} input.sub Subcommand (lower case).
 * @param {string[]} input.tokens All command tokens (`media`, sub, arguments).
 * @param {{lang?: string, tone?: string}} input.locale Locale of the caller.
 * @param {object|null} input.worker Media worker (`engine/jobs/media-embed.js`), or null while none runs.
 * @param {string} input.agentId Calling agent.
 * @param {(value: unknown) => {text: string}} input.formatJsonCommandResult Formatter of the runner.
 * @returns {Promise<{text: string}>}
 */
export async function runMediaCommand({ sub, tokens, locale, worker, agentId, formatJsonCommandResult }) {
  if (!["status", "run", "reconcile"].includes(sub)) return { text: t("media.command.usage", locale) };
  if (!worker) return { text: t("media.command.no_worker", locale) };
  if (sub === "status") return formatJsonCommandResult({ media: worker.status() });
  if (sub === "run") {
    const summary = await worker.runOnce({ agentId });
    const mine = summary.agents?.find((entry) => entry.agentId === agentId);
    return { text: t("media.command.run_done", { ...locale, vars: { status: summary.status, embedded: mine?.embedded ?? 0, deferred: mine?.deferred ?? "-" } }) };
  }
  const sinceMs = Number(tokens[2]);
  const untilMs = tokens[3] === undefined ? undefined : Number(tokens[3]);
  if (!Number.isFinite(sinceMs) || sinceMs <= 0 || (untilMs !== undefined && !Number.isFinite(untilMs))) return { text: t("media.command.window_required", locale) };
  const result = await worker.reconcile({ agentId, sinceMs, untilMs });
  return { text: t("media.command.reconcile_done", { ...locale, vars: { status: result.status, examined: result.examined ?? 0, withMedia: result.withMedia ?? 0 } }) };
}
