import { createHash } from "node:crypto";
import { MESSAGE_CONTRACT_MIGRATIONS, REQUIRED_FEATURE_CRONS } from "../feature-cron-specs.js";
import { safeAgentId } from "../sql-safety.js";
import { decodeFeatureCron, FEATURE_CRON_RUNNER_PATH, featureCronCommand, OBSIDIAN_REVIEW_FEATURES } from "../feature-cron-decoder.js";

export { FEATURE_CRON_RUNNER_PATH, featureCronCommand, OBSIDIAN_REVIEW_FEATURES };
export { stableFeatureCronRunnerPath, isFeatureNodeExecutable } from "../feature-cron-decoder.js";

/** Bind a generated silent job's plugin-controlled delivery to its original target. */
export function reviewDeliveryMarker({ agentId, feature, channel, to }) {
  const identity = JSON.stringify([agentId, feature, channel, String(to)]);
  return "plur1bus:review-delivery:v1:" + createHash("sha256").update(identity).digest("hex");
}

const NATIVE_FEATURES = new Set([...REQUIRED_FEATURE_CRONS.map(spec => spec.feature), ...OBSIDIAN_REVIEW_FEATURES]);

function validateFeature(feature) {
  if (typeof feature !== "string" || !NATIVE_FEATURES.has(feature)) {
    throw new Error("unknown PLUR1BUS feature cron");
  }
  return feature;
}

function validateFeatureCommand(feature, command) {
  if (command !== featureCronCommand(feature)) {
    throw new Error(`unexpected PLUR1BUS feature cron command for ${feature}`);
  }
  return command;
}

/** Build the exact model-free package runner argv for one shipped feature cron. */
export function buildNativeFeatureCommandArgv({ agentId, feature, command }) {
  const safeAgent = safeAgentId(agentId);
  const safeFeature = validateFeature(feature);
  validateFeatureCommand(safeFeature, command);
  return [
    process.execPath,
    FEATURE_CRON_RUNNER_PATH,
    "--agent",
    safeAgent,
    "--feature",
    safeFeature,
  ];
}

function nativeParams(spec, fallbackAgentId) {
  const agentId = spec?.agentId ?? spec?.agent ?? fallbackAgentId;
  return {
    agentId,
    feature: spec?.feature,
    command: spec?.command ?? spec?.message,
  };
}

const NATIVE_COMMAND_KEYS = new Set(["kind", "argv", "timeoutSeconds", "outputMaxBytes", "toolsAllow", "toolsAllowIsDefault"]);
const SHIPPED_AGENT_TURN_KEYS = new Set(["kind", "message", "timeoutSeconds", "toolsAllow", "toolsAllowIsDefault"]);

function hasAllowedDefaultToolsAllow(payload) {
  if ("toolsAllow" in payload && payload.toolsAllow !== undefined) {
    if (!Array.isArray(payload.toolsAllow) || payload.toolsAllow.length !== 1 || payload.toolsAllow[0] !== "*") {
      return false;
    }
  }
  if ("toolsAllowIsDefault" in payload && payload.toolsAllowIsDefault !== undefined) {
    if (payload.toolsAllowIsDefault !== true) return false;
  }
  return true;
}

function hasValidNativeCommandExtras(payload) {
  if (Object.keys(payload).some(key => payload[key] !== undefined && !NATIVE_COMMAND_KEYS.has(key))) return false;
  if ("outputMaxBytes" in payload && payload.outputMaxBytes !== undefined) {
    if (typeof payload.outputMaxBytes !== "number" || !Number.isFinite(payload.outputMaxBytes) || payload.outputMaxBytes <= 0) {
      return false;
    }
  }
  return hasAllowedDefaultToolsAllow(payload);
}

/** Return true only for the byte-exact native payload PLUR1BUS itself generates. */
export function isNativeFeatureCommandPayload(payload, spec) {
  if (payload?.kind !== "command" || !Array.isArray(payload.argv)) return false;
  if (!hasValidNativeCommandExtras(payload)) return false;
  try {
    return JSON.stringify(payload.argv) === JSON.stringify(
      buildNativeFeatureCommandArgv(nativeParams(spec, spec?.agentId)),
    );
  } catch {
    return false;
  }
}

/** Only original, unwrapped package arguments can authorize path replacement. */
export function isShippedNativeFeatureCommandPayload(payload, spec) {
  if (payload?.kind !== "command" || !hasValidNativeCommandExtras(payload)) return false;
  const decoded = decodeFeatureCron({ payload });
  const params = nativeParams(spec, spec?.agentId);
  return decoded.shippedShape === true && NATIVE_FEATURES.has(decoded.feature)
    && decoded.agentId === params.agentId && decoded.feature === params.feature && decoded.command === params.command;
}

export const CRON_SAFETY_DISABLED_SUFFIX = " [plur1bus:host-dispatch-unavailable]";

// Until 7.29.3 install-memory-system.sh wrote these two jobs itself, as agent
// turns that the model cannot carry out. Without their names they stay that way.
const INSTALLER_JOB_NAMES = Object.freeze({
  "discover-semantic-links": "plur1bus-semantic-discover-daily",
  "rem-dream": "plur1bus-rem-dream-daily",
});

/** Whether install-memory-system.sh gave this name to a job it wrote itself. */
export function isInstallerJobName(name, feature) {
  return Object.hasOwn(INSTALLER_JOB_NAMES, feature) && INSTALLER_JOB_NAMES[feature] === name;
}

// A scoped plan may already have the agent suffix. Always start with the
// shipped base name and accept exactly zero or one matching suffix.
export function isShippedFeatureName(name, feature, agentId) {
  const shipped = REQUIRED_FEATURE_CRONS.find(item => item.feature === feature);
  return Boolean(shipped && (name === shipped.name || isInstallerJobName(name, feature) || (agentId && name === shipped.name + " " + agentId)));
}

/** Only shipped commands or complete historical contracts authorize automatic edits. */
export function hasShippedFeaturePayload(job, spec) {
  const params = nativeParams(spec, job?.agentId);
  if (!job?.agentId || job.agentId !== params.agentId || params.command !== featureCronCommand(params.feature)) return false;
  const name = job.name?.endsWith(CRON_SAFETY_DISABLED_SUFFIX) ? job.name.slice(0, -CRON_SAFETY_DISABLED_SUFFIX.length) : job.name;
  if (!isShippedFeatureName(name, params.feature, params.agentId)) return false;
  const payload = job.payload;
  if (payload?.kind === "command") return isShippedNativeFeatureCommandPayload(payload, params);
  if (!hasShippedAgentTurnShape(payload)) return false;
  return payload.message === params.command || MESSAGE_CONTRACT_MIGRATIONS.some(
    ({ find, replace }) => payload.message === find && params.command === replace);
}

/** Plan an idempotent agentTurn or stale-runner migration for one owned job. */
export function planNativeFeaturePayloadMigration(job, spec) {
  if (typeof job?.id !== "string" || job.id.length === 0) return null;
  const params = nativeParams(spec, job.agentId);
  if (!hasShippedFeaturePayload(job, spec)) return null;
  if (job.payload?.kind === "command" && isNativeFeatureCommandPayload(job.payload, params)) return null;
  const commandArgv = buildNativeFeatureCommandArgv(params);
  return {
    id: job.id,
    name: job.name ?? "",
    commandArgv,
    ...(job.payload?.kind === "command" ? {
      preserveLimits: true, timeoutSeconds: job.payload.timeoutSeconds, outputMaxBytes: job.payload.outputMaxBytes,
    } : {}),
  };
}

/** Extract the exact registered command from a PLUR1BUS native payload. */
export function commandFromNativeFeaturePayload(payload, agentId) {
  const decoded = decodeFeatureCron({ payload });
  return decoded.shippedShape && decoded.agentId === agentId && NATIVE_FEATURES.has(decoded.feature)
    && hasValidNativeCommandExtras(payload) ? decoded.command : "";
}

/** Check legacy options before replacing a stored message with a native command. */
export function hasShippedAgentTurnShape(payload) {
  return !!payload && (payload.kind === undefined || payload.kind === "agentTurn")
    && Object.keys(payload).every(key => payload[key] === undefined || SHIPPED_AGENT_TURN_KEYS.has(key))
    && hasAllowedDefaultToolsAllow(payload);
}
