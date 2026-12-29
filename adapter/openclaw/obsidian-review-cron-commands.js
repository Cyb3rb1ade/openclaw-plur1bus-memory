/**
 * adapter/openclaw/obsidian-review-cron-commands.js — OpenClaw `cron add`
 * command strings for Obsidian morning/evening reviews.
 *
 * These builders import native feature-cron argv (`openclaw cron add`).
 * The engine's control-room handler takes them through context so engine/**
 * never reaches lib/setup/feature-cron-native.js.
 */
import { isReviewDeviceId, telegramReviewTarget } from "../../lib/setup/feature-cron-plan.js";
import { buildNativeFeatureCommandArgv, featureCronCommand, reviewDeliveryMarker } from "../../lib/setup/feature-cron-native.js";
import {
  normalizeObsidianControlRoomConfig,
  selectCommandWorkspaces,
  workspaceDisplayName,
} from "../../lib/obsidian-control-room.js";

function shellArg(value) {
  return `"${String(value || "").replace(/(["\\$`])/g, "\\$1")}"`;
}

function targetProblem({ channel, to, feature }, morningButtons) {
  if (channel === "telegram" && telegramReviewTarget({ channel, to, mode: "announce" })) return "";
  if (channel === "discord" || channel === "webchat") {
    if (feature !== "morning-review") return "Abend-Reviews benötigen ein privates Telegram-Ziel.";
    if (!morningButtons) return "Discord und Webchat benötigen review.morningButtons für die Vorbereitung.";
    if (channel === "webchat" ? isReviewDeviceId(to) : /^(?:(?:discord:)?user:|discord:|@)[1-9]\d*$|^<@!?[1-9]\d*>$/i.test(to)) return "";
    if (channel === "discord") return "Privates Discord-Ziel mit --to user:<Benutzer-ID> angeben.";
  }
  return "Privates Ziel mit --channel und --to angeben, z. B. --channel telegram --to <Benutzer-ID>.";
}

function cronCommandFromSpec(spec) {
  const commandArgv = buildNativeFeatureCommandArgv({
    agentId: spec.agentId,
    feature: spec.feature,
    command: featureCronCommand(spec.feature),
  });
  const parts = [
    "openclaw cron add",
    `--name ${shellArg(spec.name)}`,
    `--agent ${shellArg(spec.agentId)}`,
    `--cron ${shellArg(spec.cron)}`,
    `--tz ${shellArg(spec.timezone)}`,
    "--exact",
    `--session ${spec.session}`,
    `--command-argv ${shellArg(JSON.stringify(commandArgv))}`,
    `--timeout-seconds ${spec.timeoutSeconds}`,
    "--output-max-bytes 65536",
  ];
  if (spec.channel) parts.push(`--channel ${shellArg(spec.channel)}`);
  if (spec.to) parts.push(`--to ${shellArg(spec.to)}`);
  if (spec.delivery === "silent") parts.push(`--description ${shellArg(reviewDeliveryMarker(spec))}`);
  parts.push(spec.delivery === "announce" ? "--announce" : "--no-deliver");
  return parts.map((part, index) => `${index === 0 ? part : `  ${part}`}${index < parts.length - 1 ? " \\" : ""}`).join("\n");
}

/**
 * Print the `openclaw cron add` command for the morning review of one agent.
 *
 * @param {object} [rawConfig]
 * @param {{agentId?: string, channel: string, to: string, morningButtons?: boolean}} options
 * @returns {string}
 */
export function printMorningReviewCronCommand(rawConfig = {}, options = {}) {
  const cfg = normalizeObsidianControlRoomConfig(rawConfig);
  const spec = {
    channel: options.channel, to: options.to,
    name: "PLUR1BUS Morning Review",
    agentId: options.agentId || "main",
    feature: "morning-review",
    cron: cfg.morningReview.cron,
    timezone: cfg.morningReview.timezone,
    session: cfg.morningReview.session,
    delivery: cfg.morningReview.delivery,
    timeoutSeconds: 900,
  };
  const problem = targetProblem(spec, options.morningButtons ?? rawConfig.review?.morningButtons !== false);
  if (problem) throw new Error(problem);
  return cronCommandFromSpec(spec);
}

/**
 * @param {object} [rawConfig]
 * @param {object} [options]
 * @returns {{ok: boolean, workspaces: number, jobs: object[], skipped: object[]}}
 */
export function buildWorkspaceReviewCronJobs(rawConfig = {}, options = {}) {
  const cfg = normalizeObsidianControlRoomConfig(rawConfig);
  const workspaces = options.workspaces
    || selectCommandWorkspaces(rawConfig, options.commandPlan, options.context || {});
  const includeMorning = options.includeMorning !== false;
  const includeEvening = options.includeEvening !== false;
  const channel = options.channel || "";
  const to = options.to || "";
  const jobs = [], skipped = [];
  const morningButtons = options.morningButtons ?? rawConfig.review?.morningButtons !== false;
  function add(spec) {
    const reason = targetProblem(spec, morningButtons);
    if (reason) skipped.push({ agentId: spec.agentId, feature: spec.feature, reason });
    else jobs.push({ ...spec, command: cronCommandFromSpec(spec) });
  }

  for (const workspace of workspaces) {
    const label = workspaceDisplayName(workspace);
    if (includeMorning) {
      const spec = {
        type: "morning",
        name: `PLUR1BUS Morning Review - ${label}`,
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
        cron: cfg.morningReview.cron,
        timezone: cfg.morningReview.timezone,
        session: cfg.morningReview.session,
        delivery: cfg.morningReview.delivery,
        channel,
        to,
        timeoutSeconds: 900,
        feature: "morning-review",
        message: "/plur1bus obsidian morning-review",
      };
      add(spec);
    }
    if (includeEvening) {
      const spec = {
        type: "evening_deep",
        name: `PLUR1BUS Evening Deep Review - ${label}`,
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
        cron: cfg.eveningReview.cron,
        timezone: cfg.eveningReview.timezone,
        session: cfg.eveningReview.session,
        delivery: cfg.eveningReview.delivery,
        channel,
        to,
        timeoutSeconds: 1200,
        feature: "evening-review",
        message: "/plur1bus obsidian evening-review",
      };
      add(spec);
    }
  }
  return { ok: jobs.length > 0, workspaces: workspaces.length, jobs, skipped };
}
