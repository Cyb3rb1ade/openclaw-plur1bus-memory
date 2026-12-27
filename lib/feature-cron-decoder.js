import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { REQUIRED_FEATURE_CRONS } from "./feature-cron-specs.js";
import { isSafeAgentId, safeAgentId } from "./sql-safety.js";

const PLUGIN_ID = "memory-lancedb-namespaced";
const CAPTURE_SEGMENT = `${sep}tmp${sep}plugin-captures${sep}`;

/**
 * Scheduled jobs outlive temporary plugin captures. Prefer the installed
 * runner in the same state directory when it exists.
 * @param {string} loadedPath Runner path relative to the loaded module.
 * @param {(path: string) => boolean} [exists]
 * @returns {string}
 */
export function stableFeatureCronRunnerPath(loadedPath, exists = existsSync) {
  const index = loadedPath.indexOf(CAPTURE_SEGMENT);
  if (index < 0) return loadedPath;
  const stateDir = loadedPath.slice(0, index);
  const installed = join(stateDir, "extensions", PLUGIN_ID, "scripts", "run-feature-cron.mjs");
  return exists(installed) ? installed : loadedPath;
}

export const FEATURE_CRON_RUNNER_PATH = stableFeatureCronRunnerPath(
  fileURLToPath(new URL("../scripts/run-feature-cron.mjs", import.meta.url)),
);

/** Review features that run an Obsidian chat command instead of `/plur1bus internal …`. */
export const OBSIDIAN_REVIEW_FEATURES = Object.freeze(["morning-review", "evening-review"]);

/**
 * Registered command line a native feature cron stands for.
 *
 * @param {string} feature
 * @returns {string}
 */
export function featureCronCommand(feature) {
  return OBSIDIAN_REVIEW_FEATURES.includes(feature)
    ? `/plur1bus obsidian ${feature}`
    : `/plur1bus internal ${feature}`;
}

const FEATURE_CRON_NAMES = new Set([
  ...REQUIRED_FEATURE_CRONS.map(spec => spec.feature), ...OBSIDIAN_REVIEW_FEATURES,
  "reminder-dispatch", "feedback-report", "proactive-check", "meta-reflect",
]);

/** Validate the complete untrusted Gateway request for one feature cron. */
export function validateFeatureCronRequest(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("invalid PLUR1BUS feature cron request");
  }
  const keys = Object.keys(params).sort();
  if (keys.length !== 2 || keys[0] !== "agentId" || keys[1] !== "feature") {
    throw new Error("invalid PLUR1BUS feature cron request fields");
  }
  const agentId = safeAgentId(params.agentId);
  if (typeof params.feature !== "string" || !FEATURE_CRON_NAMES.has(params.feature)) {
    throw new Error("unknown PLUR1BUS feature cron");
  }
  return { agentId, feature: params.feature };
}

/** Parse the exact package-runner argument shape without accepting carrier commands. */
export function parseFeatureCronRunnerArgs(argv) {
  if (!Array.isArray(argv) || argv.length !== 4) {
    throw new Error("invalid PLUR1BUS feature cron runner arguments");
  }
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    const key = flag === "--agent" ? "agentId" : flag === "--feature" ? "feature" : null;
    if (!key || Object.hasOwn(values, key) || typeof value !== "string" || value.length === 0) {
      throw new Error("invalid PLUR1BUS feature cron runner arguments");
    }
    values[key] = value;
  }
  if (!Object.hasOwn(values, "agentId") || !Object.hasOwn(values, "feature")) {
    throw new Error("invalid PLUR1BUS feature cron runner arguments");
  }
  return validateFeatureCronRequest(values);
}

/** Recognize supported Node binary names across host platforms. */
export function isFeatureNodeExecutable(binary) {
  return binary === process.execPath || /(?:^|[\\/])node(?:js|\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(binary);
}

const hostCliName = /(?:^|[\\/])openclaw(?:\.cmd|\.exe|\.mjs|\.js)?$/i;

// Only literal, whole words or wholly quoted arguments. No expansion.
function literalShellArguments(raw) {
  // "C:/" and "RUNNER~1" of a Windows path are literal, any other ~ may stand for a folder.
  if (!/^[\p{L}\p{M}\p{N}_./:~=@+ '"\t-]+$/u.test(raw) || /(?:^|[^\p{L}\p{N}])~/u.test(raw)) return null;
  const word = /(?:"([^"]+)"|'([^']+)'|([^ '"\t]+))(?:[ \t]+|$)/y;
  const argv = [];
  const text = raw.trim();
  while (word.lastIndex < text.length) {
    const match = word.exec(text);
    if (!match) return null;
    argv.push(match[1] ?? match[2] ?? match[3]);
  }
  return argv;
}

// Recognize only execution-preserving options with unambiguous arity.
// Keep the original payload for all ownership and migration checks.
function withoutNodeOptions(argv) {
  if (!isFeatureNodeExecutable(argv[0])) return argv;
  let index = 1;
  while (/^--(?:no-warnings|trace-warnings|enable-source-maps|no-deprecation|trace-deprecation|trace-uncaught|use-strict|preserve-symlinks|preserve-symlinks-main|max-old-space-size=\d+)$/.test(argv[index])) index++;
  if (argv[index] === "--") index++;
  if (argv[index + 1] === "plur1bus-feature-cron" && /(?:^|[\\/])openclaw\.m?js$/i.test(argv[index])) {
    return argv.slice(index);
  }
  return index === 1 ? argv : [argv[0], ...argv.slice(index)];
}

const runnerName = /(?:^|[\\/])run-feature-cron\.mjs$/;
const shippedPath = /(?:^|[\\/])scripts[\\/]run-feature-cron\.mjs$/;

function runnerPath(script, cwd) {
  if (!script || script.startsWith("-")) return null;
  const absolute = isAbsolute(script) || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(script);
  if (absolute && shippedPath.test(script)) return "shipped";
  const fallback = runnerName.test(script) && (absolute || script === "run-feature-cron.mjs") ? "basename" : null;
  const file = isAbsolute(script) ? script : typeof cwd === "string" && isAbsolute(cwd) ? join(cwd, script) : null;
  if (file) {
    try {
      if (realpathSync(file) === realpathSync(FEATURE_CRON_RUNNER_PATH)) return "linked";
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function cliOptions(args) {
  return args.flatMap(arg => /^--(?:agent|feature)=/.test(arg) ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg]);
}

// Only a hint for manual inspection. Never use these fields for execution or delivery.
function diagnostic(args) {
  const tokens = cliOptions(args);
  const pairs = [];
  for (const flag of ["--agent", "--feature"]) {
    const index = tokens.indexOf(flag);
    if (index < 0 || tokens.lastIndexOf(flag) !== index) return null;
    pairs.push(flag, tokens[index + 1]);
  }
  try {
    const request = parseFeatureCronRunnerArgs(pairs);
    return { ...request, command: featureCronCommand(request.feature) };
  } catch {
    return null;
  }
}

/**
 * Decode a stored invocation without granting permission to edit or deliver it.
 * @param {object} job Host job with the original payload.
 * @returns {object} Invocation facts, or a status without executable fields.
 */
export function decodeFeatureCron(job) {
  const payload = job?.payload;
  const foreign = { status: "foreign" };
  const ambiguous = { status: "ambiguous" };
  if (payload?.kind !== "command") {
    const message = payload?.message;
    if (typeof message !== "string") return foreign;
    const command = message.split(/\r?\n/, 1)[0].trim();
    const feature = [...FEATURE_CRON_NAMES].find(name => featureCronCommand(name) === command);
    return { status: "legacy", kind: "message", command, feature, agentId: job?.agentId };
  }
  let argv = payload.argv;
  if (!Array.isArray(argv) || !argv.every(part => typeof part === "string")) return { status: "invalid" };
  const shell = /(?:^|\/)(?:ba)?sh$/.test(argv[0]) && ["-lc", "-c"].includes(argv[1]);
  const named = shell && /plur1bus-feature-cron|run-feature-cron\.mjs/.test(argv[2]);
  if (shell) {
    const words = argv.length === 3 && literalShellArguments(argv[2]);
    if (!words) return named ? ambiguous : foreign;
    argv = words;
  }
  argv = withoutNodeOptions(argv);
  const cli = hostCliName.test(argv[0]) && argv[1] === "plur1bus-feature-cron";
  const path = !cli && isFeatureNodeExecutable(argv[0]) ? runnerPath(argv[1], payload.cwd) : null;
  if (!cli && !path) {
    if (isFeatureNodeExecutable(argv[0]) && runnerName.test(argv[1])) return { status: "invalid" };
    return named ? ambiguous : foreign;
  }
  const args = argv.slice(2);
  const kind = cli ? "cli" : "package";
  try {
    const request = parseFeatureCronRunnerArgs(cli ? cliOptions(args) : args);
    const shippedShape = path === "shipped" && argv === payload.argv && args[0] === "--agent";
    return { status: "runnable", kind, path, shell, shippedShape, ...request, command: featureCronCommand(request.feature) };
  } catch {
    if (cli) {
      const pairs = cliOptions(args);
      // Repeated flags are never evidence of a destination. Limit the
      // veto to identities this literal invocation can actually name.
      const values = flag => pairs.flatMap((part, i) => part === flag ? [pairs[i + 1]] : []);
      const agents = values("--agent").filter(isSafeAgentId);
      const features = values("--feature").filter(name => FEATURE_CRON_NAMES.has(name));
      if (agents.length && features.length) return { ...ambiguous, agents, features };
    }
    return { status: "invalid", kind, path, diagnostic: cli ? null : diagnostic(args) };
  }
}
