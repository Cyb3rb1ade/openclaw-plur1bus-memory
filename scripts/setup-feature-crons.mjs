#!/usr/bin/env node
/**
 * setup-feature-crons.mjs — idempotent, best-effort setup of the PLUR1BUS
 * explicitly enabled PLUR1BUS feature crons for the current OpenClaw
 * installation.
 *
 * Runs as the invoking user. Before any cron mutation it verifies OpenClaw's
 * public native command and plugin CLI capabilities, then uses the `openclaw`
 * CLI over its local socket/token. Missing capabilities remain fail-closed by
 * disabling only active jobs with an exact PLUR1BUS direct-feature identity
 * and payload. OpenClaw runtime files are never modified.
 *
 * Contract: this script must NEVER fail an install. If the `openclaw` CLI
 * is missing or the gateway is unreachable, it prints a friendly note and
 * exits 0. Partial failures during `cron add` are reported as warnings and
 * also exit 0 — the setup self-heals on the next run (idempotent planning).
 *
 * Usage:
 *   node scripts/setup-feature-crons.mjs [--dry-run] [--agent <id>] [--account <acct>] [--json]
 */

import {
  CRON_SAFETY_DISABLED_SUFFIX,
  matchingFeatureCronJobs,
  planFeatureCrons,
  missingFeatureDelivery,
  planSafetyDisabledCronRecoveries,
  planObsidianReviewCronMigrations,
  planUnsafeDirectCronDisables,
  REQUIRED_FEATURE_CRONS,
  selectAgentsForCronSetup,
  selectEnabledFeatureCronSpecs,
  planUnplannedAgentTurnMigrations,
  pluginConfigured,
  telegramAccountId,
} from "../lib/setup/feature-cron-plan.js";
import { hasChannel } from "../lib/feature-cron-specs.js";
import { openclaw } from "./lib/openclaw-cli.mjs";
import { fallbackAgentId, hostAgentId, unboundChannelAgentId } from "../lib/featureModels.js";
import { validateInput } from "../lib/input-limits.js";
import { hasQueuedChat } from "../lib/post-turn-queue.js";
import { safeAgentId } from "../lib/sql-safety.js";
import { recordFeatureCronsSetup } from "../lib/feature-crons-hint.js";
import { configuredStoreRoot, openclawStateDir } from "../lib/store-location.js";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, join, resolve } from "node:path";
import {
  FEATURE_CRON_RUNNER_PATH,
  buildNativeFeatureCommandArgv,
  planNativeFeaturePayloadMigration,
} from "../lib/setup/feature-cron-native.js";
import { isMain } from "./lib/is-main.mjs";

/**
 * Budget for one capability probe. `openclaw plur1bus-feature-cron --help`
 * boots the whole host CLI including every plugin; on a production install
 * with large agent stores that took 11.6 s (measured 04.09.2026). The former
 * 5 s budget timed out every run, so setup always took the fail-closed
 * branch and safety-disabled the direct-feature jobs instead of planning.
 * Under OpenClaw 2026.9.7 the same probe takes 38–42 s (measured 01.10.2026),
 * so 30 s disabled afterthought/classify-recent on every gateway start. The
 * probe runs in the deferred bootstrap, off any request path.
 */
export const NATIVE_PROBE_TIMEOUT_MS = 120_000;
// 7.18.8: read-only CLI calls. Under OpenClaw 2026.9.7 `agents list` takes
// 11–13 s on an idle gateway and longer right after a start; the old 15 s made
// the bootstrap give up with planCreateCount=11. 7.18.10: config.get too, it
// ran past 30 s right after a start (reason=config-load-failed). Writes (cron add/edit) keep
// their short budget.
export const READ_TIMEOUT_MS = 60_000;

/**
 * Probe the two documented CLI surfaces required by native feature crons.
 *
 * @param {(args: string[], timeout?: number) => object} [openclawImpl]
 * @param {{timeoutMs?: number}} [options]
 * @returns {{ready: true, status: "native-command"}}
 */
export function probeNativeCronCommandDispatch(openclawImpl = openclaw, options = {}) {
  const timeoutMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : NATIVE_PROBE_TIMEOUT_MS;
  const cronHelp = openclawImpl(["cron", "add", "--help"], timeoutMs);
  const pluginHelp = openclawImpl(["plur1bus-feature-cron", "--help"], timeoutMs);
  const cronText = `${cronHelp?.stdout ?? ""}\n${cronHelp?.stderr ?? ""}`;
  const pluginText = `${pluginHelp?.stdout ?? ""}\n${pluginHelp?.stderr ?? ""}`;
  const ready = cronHelp?.ok === true
    && pluginHelp?.ok === true
    && existsSync(FEATURE_CRON_RUNNER_PATH)
    && ["--command-argv", "--timeout-seconds", "--output-max-bytes"].every((marker) => cronText.includes(marker))
    && ["plur1bus-feature-cron", "--agent", "--feature"].every((marker) => pluginText.includes(marker));
  if (!ready) throw new Error("native cron command capability unavailable");
  return { ready: true, status: "native-command" };
}

function parseArgs(argv) {
  const opts = { dryRun: false, agent: null, account: null, json: false, inputError: false };
  const readValue = (index) => {
    const value = argv[index + 1];
    if (typeof value !== "string" || value.length === 0 || value.startsWith("--")) {
      opts.inputError = true;
      return { value: null, nextIndex: index };
    }
    return { value, nextIndex: index + 1 };
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (seen.has(a)) opts.inputError = true;
    seen.add(a);
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--agent") {
      const parsed = readValue(i);
      opts.agent = parsed.value;
      i = parsed.nextIndex;
    } else if (a === "--account") {
      const parsed = readValue(i);
      opts.account = parsed.value;
      i = parsed.nextIndex;
    }
    else if (a === "--json") opts.json = true;
    else opts.inputError = true;
  }
  if (opts.agent !== null) {
    try {
      opts.agent = hostAgentId(safeAgentId(opts.agent));
    } catch (_error) {
      opts.inputError = true;
    }
  }
  if (opts.account !== null) {
    const validation = validateInput(opts.account, {
      maxLength: 128,
      name: "account ID",
      required: true,
      allowedPattern: /^[A-Za-z0-9_.:@ -]+$/,
    });
    if (!validation.ok || !telegramAccountId(opts.account)) {
      opts.inputError = true;
    }
  }
  return opts;
}

function scheduleArgs(schedule) {
  if (schedule.kind === "cron") return ["--cron", schedule.expr];
  if (schedule.kind === "every") return ["--every", `${Math.round(schedule.everyMs / 1000)}s`];
  return [];
}

/**
 * Build one fail-closed `cron add` invocation from a validated planner job.
 *
 * @param {object} job
 * @returns {string[]}
 */
export function buildAddArgs(job) {
  const args = ["cron", "add", "--name", job.name];
  const commandArgv = buildNativeFeatureCommandArgv({
    agentId: job.agent,
    feature: job.feature,
    command: job.command,
  });
  args.push(
    "--command-argv",
    JSON.stringify(commandArgv),
    "--timeout-seconds",
    "600",
    "--output-max-bytes",
    "65536",
  );
  args.push(...scheduleArgs(job.schedule));
  args.push("--session", "isolated");
  if (job.schedule?.kind === "cron" && typeof job.timezone === "string" && job.timezone.length > 0) {
    args.push("--tz", job.timezone);
  }
  if (job.description) args.push("--description", job.description);
  if (job.agent) args.push("--agent", job.agent);
  if (job.delivery) {
    args.push("--announce");
    if (job.delivery.channel) args.push("--channel", job.delivery.channel);
    if (job.delivery.to) args.push("--to", job.delivery.to);
    if (job.delivery.accountId) args.push("--account", job.delivery.accountId);
    if (job.delivery.threadId) args.push("--thread-id", String(job.delivery.threadId));
  } else {
    // Missing validated delivery always pins delivery off. Without this flag,
    // `openclaw cron add` defaults to announce -> channel "last".
    args.push("--no-deliver");
  }
  if (!job.enabled) args.push("--disabled");
  args.push("--json");
  return args;
}

/**
 * Build one `cron edit` invocation, including payload-kind migrations.
 *
 * @param {object} update
 * @returns {string[]}
 */
export function buildEditArgs(update) {
  const editArgs = ["cron", "edit", update.id];
  if (typeof update.rename === "string") editArgs.push("--name", update.rename);
  if (Array.isArray(update.commandArgv)) {
    editArgs.push("--command-argv", JSON.stringify(update.commandArgv));
    const timeout = update.preserveLimits ? update.timeoutSeconds : 600;
    const bytes = update.preserveLimits ? update.outputMaxBytes : 65536;
    if (Number.isFinite(timeout) && timeout > 0) editArgs.push("--timeout-seconds", String(timeout));
    if (Number.isFinite(bytes) && bytes > 0) editArgs.push("--output-max-bytes", String(bytes));
  } else if (typeof update.message === "string") {
    editArgs.push("--message", update.message);
  }
  if (update.schedule) editArgs.push(...scheduleArgs(update.schedule));
  if (update.schedule?.kind === "cron" && typeof update.timezone === "string" && update.timezone.length > 0) {
    editArgs.push("--tz", update.timezone);
  }
  if (update.enable) editArgs.push("--enable");
  if (update.disable) editArgs.push("--disable");
  if (update.noDeliver) editArgs.push("--no-deliver");
  return editArgs;
}

function writeOutput(stream, line) {
  stream.write(`${line}\n`);
}

/** Safety recoveries rename AND enable; a plain enable re-activates an owned job that was left disabled. */
function updateAction(update) {
  if (update?.enable && typeof update?.rename === "string") return "safety-recovery";
  if (update?.enable) return "enable";
  return "update";
}

function describeUpdateReason(update) {
  const action = updateAction(update);
  if (action === "safety-recovery") return "safety recovery";
  if (action === "enable") return "re-enable disabled owned job";
  if (update.reason === "duplicate-installer-job") return "disable old installer job, the same job runs under its current name";
  return "contract migration";
}

// A pending job makes every gateway start run the setup again. The queue of an
// agent without a channel is not worth that: its failed job waits for the next regular run.
function countPendingCreates(plan, queueAgentIds = new Set()) {
  if (!plan || !Array.isArray(plan.create)) return 0;
  const isQueueJob = (feature, agentId) => feature === "post-turn-refine" && queueAgentIds.has(agentId);
  const queueJobIds = new Set(plan.skip.filter(({ spec }) => isQueueJob(spec?.feature, spec?.agentId)).map(({ existingJob }) => existingJob?.id));
  // The result array follows the create and update loops below. A failed
  // edit and its missing delivery still represent only one pending job.
  let pending = 0;
  for (const [i, job] of plan.create.entries()) {
    if (isQueueJob(job.feature, job.agent)) continue;
    if (plan.results?.[i]?.ok === false || (job.needsDelivery && job.enabled === false)) pending++;
  }
  const ids = new Set();
  for (const { existingJob, reason, id, manualRecovery, scheduleConflict, missingAccount, missingDelivery } of plan.skip) {
    if (scheduleConflict) pending++;
    else if (manualRecovery && id) ids.add(id);
    if (reason !== "feature_manual_check" && existingJob?.id && (missingAccount || missingDelivery)) {
      ids.add(existingJob.id);
    }
  }
  for (const [i, update] of plan.update.entries()) {
    if (plan.results?.[plan.create.length + i]?.ok === false && !queueJobIds.has(update.id)) ids.add(update.id);
  }
  return pending + ids.size;
}

function mergeCronUpdates(updates, recoveries) {
  const merged = [];
  const indexes = new Map();
  for (const update of [...updates, ...recoveries]) {
    if (!update?.id) continue;
    const existingIndex = indexes.get(update.id);
    if (existingIndex === undefined) {
      indexes.set(update.id, merged.length);
      merged.push({ ...update });
      continue;
    }
    const existing = merged[existingIndex];
    const combined = { ...existing, ...update };
    // A disable always wins over an enable. Pinning delivery off (`noDeliver`)
    // no longer cancels an enable: a non-delivery feature job is re-enabled
    // AND pinned to no-deliver in the same edit. Delivery-required jobs with an
    // unsafe delivery carry `disable` from planDeliveryMigration anyway.
    if (existing.disable || update.disable) {
      delete combined.enable;
      delete combined.rename;
    }
    merged[existingIndex] = combined;
  }
  return merged;
}

function buildJsonResult({
  reason,
  message,
  configError = null,
  dryRun = false,
  plan = null,
  results = null,
  disabledJobs = null,
  wouldDisableJobs = null,
  failedDisables = null,
  lastPlanCreateCount = 0,
}) {
  return {
    ok: false,
    dryRun,
    skipped: true,
    reason,
    ...(message ? { message } : {}),
    ...(configError ? { configError } : {}),
    ...(plan ? { plan } : {}),
    ...(results ? { results } : {}),
    ...(disabledJobs ? { disabledJobs } : {}),
    ...(wouldDisableJobs ? { wouldDisableJobs } : {}),
    ...(failedDisables !== null ? { failedDisables } : {}),
    lastPlanCreateCount,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const PLUGIN_ID = "memory-lancedb-namespaced";
const CONFIG_PARTS = ["plugins", "agents", "bindings", "channels"];

/** One config call; it reports metadata only, never output. */
function readConfigJson(openclawImpl, args) {
  let result;
  try {
    result = openclawImpl(args, READ_TIMEOUT_MS);
  } catch (_error) {
    return { ok: false, error: { code: "config-call-failed" } };
  }
  if (!result?.ok) {
    const status = Number.isInteger(result?.status) ? result.status : undefined;
    // "Not set" is an answer: a new installation has neither bindings nor channels.
    if (/Config path is valid but unset:/.test(`${result?.stdout ?? ""}${result?.stderr ?? ""}`)) return { ok: true, value: undefined };
    return { ok: false, error: { code: "config-call-failed", ...(status === undefined ? {} : { status }) } };
  }
  try {
    return { ok: true, value: JSON.parse(result.stdout) };
  } catch (_error) {
    return { ok: false, error: { code: "config-json-invalid" } };
  }
}

function readConfigSnapshot(openclawImpl, flags = []) {
  const read = readConfigJson(openclawImpl, ["gateway", "call", "config.get", ...flags, "--json"]);
  if (!read.ok) return read;
  const snapshot = read.value;
  if (!isPlainObject(snapshot)) return { ok: false, error: { code: "config-snapshot-shape-invalid" } };
  if (snapshot.valid !== true) return { ok: false, error: { code: "config-snapshot-invalid" } };
  if (!isPlainObject(snapshot.sourceConfig) || !isPlainObject(snapshot.runtimeConfig)) {
    return { ok: false, error: { code: "config-snapshot-shape-invalid" } };
  }
  // A valid full snapshot always carries `parsed`. `raw` says nothing: the full one can lack it too.
  const restricted = snapshot.parsed === null && !snapshot.sourceConfig.plugins?.entries?.[PLUGIN_ID]?.config;
  return { ok: true, restricted, sourceConfig: snapshot.sourceConfig, runtimeConfig: snapshot.runtimeConfig };
}

/** Whether `value` holds nothing but the defaults of its JSON schema. */
function onlyDefaults(value, schema) {
  if (isDeepStrictEqual(value, schema?.default)) return true;
  return isPlainObject(value) && Object.entries(value).every(([key, child]) => onlyDefaults(child, schema?.properties?.[key]));
}

/**
 * `config get` fills in the plugin's defaults, also where the file has no
 * settings for it. Defaults alone never create jobs, so take them out again.
 */
function withoutDefaultSettings(plugins) {
  const entry = plugins?.entries?.[PLUGIN_ID];
  if (!isPlainObject(entry?.config)) return plugins;
  const { configSchema } = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  if (!onlyDefaults(entry.config, configSchema)) return plugins;
  const { config: _defaults, ...rest } = entry;
  return { ...plugins, entries: { ...plugins.entries, [PLUGIN_ID]: rest } };
}

/**
 * Load OpenClaw's redacted effective configuration snapshot through the
 * gateway. The gateway owns JSON5, include/env, path and default resolution.
 * Returned errors are deliberately metadata-only so configuration material can
 * never be reflected into install or chat output.
 *
 * OpenClaw 2026.12.3 and later give read access a fixed public subset without
 * plugin settings, bindings and channels. Then ask with `--admin` (2026.12.9
 * and later; `cron add` needs that access as well), and read the parts with
 * `config get` where that does not help.
 *
 * @param {(args: string[], timeout?: number) => object} openclawImpl
 * @returns {{ok: true, sourceConfig: object, runtimeConfig: object} | {ok: false, error: {code: string, status?: number}}}
 */
export function loadFeatureCronConfig(openclawImpl = openclaw) {
  const read = readConfigSnapshot(openclawImpl);
  if (!read.ok) return read;
  const { sourceConfig, runtimeConfig } = read;
  if (!read.restricted) return { ok: true, sourceConfig, runtimeConfig };

  const full = readConfigSnapshot(openclawImpl, ["--admin"]);
  if (full.ok && !full.restricted) return { ok: true, sourceConfig: full.sourceConfig, runtimeConfig: full.runtimeConfig };

  const parts = {};
  for (const name of CONFIG_PARTS) {
    const part = readConfigJson(openclawImpl, ["config", "get", name, "--json"]);
    if (!part.ok) return { ok: false, error: { code: "config-snapshot-restricted" } };
    parts[name] = part.value;
  }
  return {
    ok: true,
    sourceConfig: { ...sourceConfig, ...parts, plugins: withoutDefaultSettings(parts.plugins) },
    runtimeConfig: { ...runtimeConfig, ...parts },
  };
}

function parseListedJobs(stdout) {
  const parsed = JSON.parse(stdout);
  const jobs = Array.isArray(parsed) ? parsed : parsed?.jobs;
  if (!Array.isArray(jobs)) throw new Error("Missing cron job list");
  return jobs;
}

/**
 * Discover agents with a channel via `openclaw agents list --json` and reduce
 * them to the set that gets feature crons (see selectAgentsForCronSetup).
 *
 * @param {Function} openclawImpl
 * @param {object} hostConfig effective OpenClaw config: which agent gets the messages no binding takes
 * @param {Set<string>} reviewOwners receives every agent that gets jobs of its own
 * @param {Set<string>} others receives the remaining agents
 * @returns {Array<{id: string, isDefault: boolean}> | null}
 */
function discoverAgents(openclawImpl, hostConfig, reviewOwners, others) {
  const r = openclawImpl(["agents", "list", "--json"], READ_TIMEOUT_MS);
  if (!r.ok) return null;
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return null;
  }
  const agents = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.agents) ? parsed.agents : null;
  if (!agents) return null;
  const unboundAgentId = unboundChannelAgentId(hostConfig);
  const selected = selectAgentsForCronSetup(agents, { defaultAgentId: fallbackAgentId(hostConfig), unboundAgentId });
  // Review migrations and agent-specific jobs include all agents with a channel.
  for (const agent of agents) if (agent?.id && hasChannel(agent, unboundAgentId)) reviewOwners.add(agent.id);
  for (const agent of selected) reviewOwners.add(agent.id);
  for (const agent of agents) if (agent?.id && !reviewOwners.has(agent.id)) others.add(agent.id);
  // A new representative must not duplicate another agent's workspace job.
  for (const representative of selected) {
    const workspace = agents.find(agent => agent?.id === representative.id)?.workspace;
    if (workspace) representative.workspacePeers = agents
      .filter(agent => agent?.workspace === workspace && agent.id && agent.id !== representative.id)
      .map(agent => agent.id);
  }
  return selected.length > 0 ? selected : null;
}

function storeRootOf(configLoad) {
  const entry = config => config.plugins?.entries?.["memory-lancedb-namespaced"]?.config;
  return configuredStoreRoot(entry(configLoad.runtimeConfig) ?? entry(configLoad.sourceConfig), openclawStateDir());
}

/**
 * Record a run over all agents, so that /plur1bus status and doctor stop
 * asking for it. Without a store there is nothing to record it in yet.
 */
function recordRun(opts, configLoad, stderr, run) {
  if (opts.dryRun || opts.agent) return;
  try {
    const storeRoot = storeRootOf(configLoad);
    if (existsSync(storeRoot)) recordFeatureCronsSetup(storeRoot, run);
  } catch (error) {
    writeOutput(stderr, `[setup-feature-crons] run not recorded (${error?.code ?? error?.name}).`);
  }
}

/**
 * Agents without a channel get no feature crons, but someone can chat with
 * them in the Control UI or the app. Capture queues the light dreams and
 * episodes of those chats, because the host refuses plugin model calls once
 * the turn has ended. Only `post-turn-refine` works off that queue, so such an
 * agent gets this one job as soon as a chat waits.
 */
function agentsWithQueuedChats(agentIds, configLoad, stderr) {
  const logger = { warn: line => writeOutput(stderr, line) };
  if (agentIds.size === 0) return [];
  let storeRoot;
  try {
    storeRoot = storeRootOf(configLoad);
  } catch (error) {
    writeOutput(stderr, `[setup-feature-crons] store location unresolved (${error?.code ?? error?.name}) — queues of agents without a channel not checked.`);
    return [];
  }
  return [...agentIds].filter(id => hasQueuedChat(storeRoot, hostAgentId(id), { logger })).sort().map(id => ({ id, isDefault: false }));
}

/**
 * Run feature-cron setup with injectable I/O for tests.
 *
 * @param {{
 *   argv?: string[],
 *   openclawImpl?: (args: string[], timeout?: number) => {ok: boolean, stdout?: string, stderr?: string, status?: number|null, error?: Error|undefined},
 *   probeNativeCronCommandDispatchImpl?: (openclawImpl: Function) => object,
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream
 * }} [options]
 * @returns {Promise<number>}
 */
export async function runSetupFeatureCrons(options = {}) {
  const {
    argv = process.argv.slice(2),
    openclawImpl = openclaw,
    probeNativeCronCommandDispatchImpl = probeNativeCronCommandDispatch,
    stdout = process.stdout,
    stderr = process.stderr,
  } = options;
  const opts = parseArgs(argv);
  const pendingByDefault = REQUIRED_FEATURE_CRONS.length;
  try {
    const check = openclawImpl(["--version"], 5000);
    if (!check.ok) {
      if (opts.json) {
        writeOutput(
          stdout,
          JSON.stringify(
            buildJsonResult({
              dryRun: opts.dryRun,
              reason: "cli-unavailable",
              message: "openclaw CLI not found or gateway unreachable",
              lastPlanCreateCount: pendingByDefault,
            }),
            null,
            2,
          ),
        );
      } else {
        writeOutput(stdout, "[setup-feature-crons] openclaw CLI not found or gateway unreachable — skipping (best-effort, safe to ignore during install).");
      }
      return 0;
    }

    if (opts.inputError) {
      if (opts.json) {
        writeOutput(
          stdout,
          JSON.stringify(
            buildJsonResult({
              dryRun: opts.dryRun,
              reason: "invalid-arguments",
              message: "invalid or repeated argument or missing option value; no cron jobs changed",
              lastPlanCreateCount: pendingByDefault,
            }),
            null,
            2,
          ),
        );
      } else {
        writeOutput(stdout, "[setup-feature-crons] invalid or repeated argument or missing option value — no cron jobs changed.");
      }
      return 0;
    }

    if (opts.account && !opts.agent) {
      if (opts.json) {
        writeOutput(
          stdout,
          JSON.stringify(
            buildJsonResult({
              dryRun: opts.dryRun,
              reason: "agent-required",
              message: "--account requires --agent; no cron jobs changed",
              lastPlanCreateCount: pendingByDefault,
            }),
            null,
            2,
          ),
        );
      } else {
        writeOutput(stdout, "[setup-feature-crons] --account requires --agent — no cron jobs changed.");
      }
      return 0;
    }

    let nativeDispatchReady = true;
    let nativeDispatchError = null;
    try {
      const dispatch = probeNativeCronCommandDispatchImpl(openclawImpl);
      if (dispatch?.ready === false) throw new Error("cron direct dispatch unavailable");
    } catch (error) {
      nativeDispatchReady = false;
      nativeDispatchError = error instanceof Error ? error.message : String(error);
    }

    if (!nativeDispatchReady) {
      const list = openclawImpl(["cron", "list", "--json", "--all"], READ_TIMEOUT_MS);
      let existingJobs = null;
      if (list.ok) {
        try {
          existingJobs = parseListedJobs(list.stdout);
        } catch {
          existingJobs = null;
        }
      }

      if (!existingJobs) {
        const reason = list.ok ? "cron-list-parse-failed" : "cron-list-failed";
        const payload = buildJsonResult({
          dryRun: opts.dryRun,
          reason,
          message: "required native OpenClaw cron capabilities unavailable and cron state could not be inspected safely",
          configError: nativeDispatchError,
          lastPlanCreateCount: pendingByDefault,
        });
        if (opts.json) {
          writeOutput(stdout, JSON.stringify(payload, null, 2));
        } else {
          writeOutput(
            stdout,
            "[setup-feature-crons] required native OpenClaw cron capabilities unavailable and cron state could not be inspected — safety retry required.",
          );
        }
        return 0;
      }

      const skipped = [];
      const unsafeJobs = planUnsafeDirectCronDisables(existingJobs, { skipped });
      const results = [];
      if (!opts.dryRun) {
        for (const job of unsafeJobs) {
          const result = openclawImpl(
            ["cron", "edit", job.id, "--disable", "--name", job.safetyName],
            15000,
          );
          results.push({
            job: job.name,
            action: "disable",
            ok: result.ok,
            ...(result.ok ? {} : { reason: "cron_disable_failed", exitCode: Number.isInteger(result.status) ? result.status : null }),
          });
        }
      }
      const disabledJobs = opts.dryRun
        ? []
        : results.filter((result) => result.ok).map((result) => result.job);
      const failedDisables = results.filter(result => !result.ok).length;
      const message = opts.dryRun
        ? `required native OpenClaw cron capabilities unavailable — would disable ${unsafeJobs.length} exact direct job(s)`
        : `required native OpenClaw cron capabilities unavailable — safety-disabled ${disabledJobs.length} exact direct job(s), ${failedDisables} failed`;
      const payload = buildJsonResult({
        dryRun: opts.dryRun,
        reason: "native-command-capability-unavailable",
        message,
        configError: nativeDispatchError,
        disabledJobs,
        ...(skipped.length ? { plan: { skip: skipped } } : {}),
        wouldDisableJobs: opts.dryRun ? unsafeJobs.map((job) => job.name) : [],
        failedDisables,
        lastPlanCreateCount: pendingByDefault + skipped.length + (opts.dryRun ? unsafeJobs.length : failedDisables),
      });
      if (opts.json) {
        writeOutput(stdout, JSON.stringify(payload, null, 2));
      } else {
        for (const job of skipped) writeOutput(stdout, "  SKIP   " + job.id + "  (feature_manual_check)");
        writeOutput(
          stdout,
          `[setup-feature-crons] ${message}.`,
        );
      }
      return 0;
    }

    const configLoad = loadFeatureCronConfig(openclawImpl);
    if (!configLoad.ok) {
      if (opts.json) {
        writeOutput(
          stdout,
          JSON.stringify(
            buildJsonResult({
              dryRun: opts.dryRun,
              reason: "config-load-failed",
              message: "OpenClaw configuration snapshot unavailable or invalid",
              configError: configLoad.error,
              lastPlanCreateCount: pendingByDefault,
            }),
            null,
            2,
          ),
        );
      } else {
        writeOutput(
          stdout,
          `[setup-feature-crons] OpenClaw configuration snapshot unavailable or invalid (${configLoad.error.code}) — no cron jobs changed.`,
        );
      }
      return 0;
    }

    const enabledSpecs = selectEnabledFeatureCronSpecs(configLoad.sourceConfig);
    // A review-only installation still needs a successful inspection, and old
    // agent turns run even with every feature off.
    const pendingInspection = enabledSpecs.length || Number(pluginConfigured(configLoad.sourceConfig));
    if (pendingInspection === 0) {
      // Not a finished setup: once the plugin is on, the next gateway start has to
      // run it. So this keeps the marker as it is and reports pending work.
      const message = "PLUR1BUS is off or has no config under plugins.entries.memory-lancedb-namespaced — no cron jobs changed.";
      if (opts.json) {
        const emptyPlan = { create: [], skip: [], update: [] };
        writeOutput(stdout, JSON.stringify({
          dryRun: opts.dryRun, reason: "plugin-off-or-not-configured", message, plan: emptyPlan, lastPlanCreateCount: 1,
        }, null, 2));
      } else {
        writeOutput(stdout, `[setup-feature-crons] ${message}`);
      }
      return 0;
    }

    // --all ist Pflicht: ohne das Flag blendet die CLI disabled Jobs aus —
    // genau der delivery-sichere disabled-Default würde sonst bei jedem
    // Lauf erneut angelegt und stapelt Duplikate.
    const list = openclawImpl(["cron", "list", "--json", "--all"], READ_TIMEOUT_MS);
    if (!list.ok) {
      if (opts.json) {
        writeOutput(
          stdout,
          JSON.stringify(
            buildJsonResult({
              dryRun: opts.dryRun,
              reason: "cron-list-failed",
              message: "cron list unavailable",
              lastPlanCreateCount: pendingInspection,
            }),
            null,
            2,
          ),
        );
      } else {
        writeOutput(stdout, "[setup-feature-crons] `openclaw cron list --json` failed — skipping (best-effort, safe to ignore during install).");
      }
      return 0;
    }

    let existingJobs = [];
    try {
      existingJobs = parseListedJobs(list.stdout);
    } catch (err) {
      if (opts.json) {
        writeOutput(
          stdout,
          JSON.stringify(
            buildJsonResult({
              dryRun: opts.dryRun,
              reason: "cron-list-parse-failed",
              message: "cron list response was not valid JSON",
              lastPlanCreateCount: pendingInspection,
            }),
            null,
            2,
          ),
        );
      } else {
        writeOutput(stdout, "[setup-feature-crons] could not parse cron list JSON — skipping.");
      }
      return 0;
    }

    let plan;
    let queueAgents = [];
    const allAgentIds = new Set();
    const otherAgentIds = new Set();
    const agents = discoverAgents(openclawImpl, configLoad.runtimeConfig, allAgentIds, otherAgentIds);
    const plannedAgentIds = opts.agent ? new Set([opts.agent]) : allAgentIds;
    // Keep the full order for per-agent offsets even when planning just one agent.
    const deliveryAgents = [...(agents || [])];
    const represented = new Set(deliveryAgents.map(agent => agent.id));
    for (const id of [...allAgentIds].sort()) {
      if (!represented.has(id)) deliveryAgents.push({ id, isDefault: false });
    }
    if (opts.agent) {
      const scheduleIndex = agents?.findIndex(agent => agent.id === opts.agent) ?? -1;
      const deliveryIndex = deliveryAgents.findIndex(agent => agent.id === opts.agent);
      plan = planFeatureCrons(existingJobs, enabledSpecs, {
        agents: [{ id: opts.agent, isDefault: true, scheduleIndex }],
        deliveryAgents: [{ id: opts.agent, isDefault: true, scheduleIndex: deliveryIndex }],
        account: opts.account,
        channelConfig: configLoad.runtimeConfig,
      });
    } else {
      if (agents) {
        queueAgents = agentsWithQueuedChats(otherAgentIds, configLoad, stderr);
        plan = planFeatureCrons(existingJobs, enabledSpecs, { agents, deliveryAgents, queueAgents, channelConfig: configLoad.runtimeConfig });
      } else {
        if (opts.json) {
          writeOutput(
            stdout,
            JSON.stringify(
              buildJsonResult({
                dryRun: opts.dryRun,
                reason: "agent-discovery-failed",
                message: "bound-agent discovery unavailable; no cron jobs changed",
                lastPlanCreateCount: pendingInspection,
              }),
              null,
              2,
            ),
          );
        } else {
          writeOutput(stdout, "[setup-feature-crons] bound-agent discovery unavailable — no cron jobs changed.");
        }
        return 0;
      }
    }

    // Agents without a channel whose queue this run took care of, or that already have the job for it.
    const queueAgentIds = new Set(queueAgents.map(({ id }) => id));
    const postTurnAgents = [...otherAgentIds]
      .filter((id) => queueAgentIds.has(id) || matchingFeatureCronJobs(existingJobs, id, "post-turn-refine").length > 0).sort();
    const queueReport = postTurnAgents.length > 0 ? { postTurnAgents } : {};

    // Im --json-Modus darf stdout genau EIN JSON-Objekt enthalten: bei
    // dry-run/nichts-zu-tun dieses hier, sonst erst das Ergebnis-Objekt nach
    // den cron-add-Aufrufen (vorher wären es zwei konkatenierte Objekte, die
    // der /plur1bus-setup-crons-Parser nicht lesen kann).
    const skippedReviews = [];
    const nativePayloadMigrations = [
      ...plan.skip
        // A job kept for another agent of the workspace still has to find its runner.
        .filter(entry => entry.reason !== "feature_manual_check"
          || (entry.representativeChanged && entry.existingJob?.payload?.kind === "command"))
        .map((entry) => planNativeFeaturePayloadMigration(entry.existingJob, entry.spec))
        .filter(Boolean),
      ...planUnplannedAgentTurnMigrations(existingJobs.filter((job) => !opts.agent || job?.agentId === opts.agent), enabledSpecs),
      // Review-Jobs gehoeren nicht zum Pflichtsatz (sie brauchen ein
      // Zustellziel, das der Installer nicht kennt): nur bestehende umstellen.
      ...planObsidianReviewCronMigrations(existingJobs.filter((job) => plannedAgentIds.has(job?.agentId)), { skipped: skippedReviews }),
    ];
    const recoveries = planSafetyDisabledCronRecoveries(plan.skip);
    const updates = mergeCronUpdates(
      mergeCronUpdates(Array.isArray(plan.update) ? plan.update : [], nativePayloadMigrations),
      recoveries,
    );
    // A name or first line prevents duplicate creation but cannot authorize an edit.
    // Report only the id, never echo a custom instruction into setup output.
    const skip = plan.skip.map(entry => {
      if (entry.reason !== "feature_manual_check") {
        return entry.existingJob?.id && missingFeatureDelivery(entry.existingJob, entry.spec)
          ? { ...entry, missingDelivery: true } : entry;
      }
      const { id, enabled, name } = entry.existingJob;
      const manualRecovery = !entry.scheduleConflict && enabled === false && typeof name === "string" && name.endsWith(CRON_SAFETY_DISABLED_SUFFIX);
      return { reason: entry.reason, id, ...(manualRecovery ? { manualRecovery: true } : {}),
        ...(entry.scheduleConflict ? { scheduleConflict: true, agentId: entry.spec.agentId } : {}),
        ...(entry.representativeChanged ? { representativeChanged: true } : {}) };
    });
    plan = { ...plan, skip, update: updates, ...(skippedReviews.length ? { skippedReviews } : {}) };
    const nothingToDo = plan.create.length === 0 && updates.length === 0;

    if (opts.json) {
      if (opts.dryRun || nothingToDo) {
        writeOutput(stdout, JSON.stringify({ dryRun: opts.dryRun, plan, ...queueReport, lastPlanCreateCount: countPendingCreates(plan, queueAgentIds) }, null, 2));
      }
    } else {
      writeOutput(stdout, "[setup-feature-crons] plan:");
      for (const { id, reason } of skippedReviews) writeOutput(stdout, `  SKIP   ${id}  (${reason})`);
      for (const s of plan.skip) {
        if (s.reason === "feature_manual_check") {
          writeOutput(stdout, `  SKIP   ${s.id ?? s.agentId}  (${s.scheduleConflict ? "schedule conflict " + s.agentId : s.manualRecovery ? "manual recovery required" : s.reason})`);
          continue;
        }
        if (s.missingDelivery || s.missingAccount) {
          const id = s.existingJob?.id;
          const label = typeof id === "string" && /^[A-Za-z0-9._:-]+$/.test(id) ? id : s.spec.name;
          writeOutput(stdout, `  SKIP   ${label}  (${s.missingAccount ? "missing Telegram account" : "missing delivery target"})`);
          continue;
        }
        writeOutput(stdout, `  SKIP   ${s.spec.name}  (${s.reason}: "${s.existingJob?.name ?? ""}")`);
      }
      for (const c of plan.create) {
        writeOutput(stdout, `  ${opts.dryRun ? "WOULD-ADD" : "ADD"}  ${c.name}  enabled=${c.enabled}`);
        if (c.hint) writeOutput(stdout, `         hint: ${c.hint}`);
      }
      for (const u of updates) {
        const reason = describeUpdateReason(u);
        writeOutput(stdout, `  ${opts.dryRun ? "WOULD-UPDATE" : "UPDATE"}  ${u.name}  (${reason})`);
      }
      if (nothingToDo && !skip.some(entry => entry.manualRecovery || entry.scheduleConflict || entry.missingAccount || entry.missingDelivery)) {
        writeOutput(stdout, "  Nothing to do — all feature crons already present.");
      }
    }

    if (opts.dryRun || nothingToDo) {
      recordRun(opts, configLoad, stderr, { ...queueReport, lastPlanCreateCount: countPendingCreates(plan, queueAgentIds) });
      return 0;
    }

    const results = [];
    for (const job of plan.create) {
      const args = buildAddArgs(job);
      const r = openclawImpl(args, 15000);
      results.push({
        job: job.name,
        ok: r.ok,
        ...(r.ok ? {} : { reason: "cron_add_failed", exitCode: Number.isInteger(r.status) ? r.status : null }),
      });
      if (!opts.json) {
        if (r.ok) {
          writeOutput(stdout, `  ✓ created: ${job.name}`);
        } else {
          writeOutput(stdout, `  ⚠ failed to create: ${job.name} (exitCode=${Number.isInteger(r.status) ? r.status : "unknown"})`);
          writeOutput(stdout, "    (will retry automatically next run — safe to ignore)");
        }
      }
    }

    // Message-Contract-Migrationen (siehe MESSAGE_CONTRACT_MIGRATIONS):
    // bestehende Jobs mit bekanntem Alt-Contract bekommen die korrigierte
    // Message per `cron edit`. Fehlschläge zählen wie failed creates in
    // lastPlanCreateCount, damit der nächste Bootstrap-Lauf sie erneut
    // versucht.
    for (const u of updates) {
      const editArgs = buildEditArgs(u);
      const r = openclawImpl(editArgs, 15000);
      results.push({
        job: u.name,
        action: updateAction(u),
        ok: r.ok,
        ...(r.ok ? {} : { reason: "cron_edit_failed", exitCode: Number.isInteger(r.status) ? r.status : null }),
      });
      if (!opts.json) {
        const reason = describeUpdateReason(u);
        if (r.ok) {
          writeOutput(stdout, `  ✓ updated: ${u.name} (${reason})`);
        } else {
          writeOutput(stdout, `  ⚠ failed to update: ${u.name} (exitCode=${Number.isInteger(r.status) ? r.status : "unknown"})`);
          writeOutput(stdout, "    (will retry automatically next run — safe to ignore)");
        }
      }
    }

    const lastPlanCreateCount = countPendingCreates({ ...plan, results }, queueAgentIds);
    recordRun(opts, configLoad, stderr, { ...queueReport, lastPlanCreateCount });
    if (opts.json) {
      writeOutput(
        stdout,
        JSON.stringify({ dryRun: false, plan, results, ...queueReport, lastPlanCreateCount }, null, 2),
      );
    }

    // Best-effort contract: never fail the caller (npm install, ClawHub update).
    return 0;
  } catch (err) {
    if (opts.json) {
      writeOutput(
        stdout,
        JSON.stringify(
          buildJsonResult({
            dryRun: opts.dryRun,
            reason: "unexpected-error",
            message: "unexpected setup failure",
            lastPlanCreateCount: pendingByDefault,
          }),
          null,
          2,
        ),
      );
    } else {
      writeOutput(stdout, "[setup-feature-crons] unexpected error — skipping (best-effort).");
    }
    return 0;
  }
}

const SKIP_DEV_CHECKOUT_LINE = "[setup-feature-crons] skipped: development checkout";
const SKIP_CI_LINE = "[setup-feature-crons] skipped: CI environment (set PLUR1BUS_SETUP_CRONS=1 to run anyway)";

/** realpath, sonst der aufgelöste Pfad (Symlinks wie /tmp → /private/tmp auf macOS). */
function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Soll der npm-`postinstall` übersprungen werden? Nur dieser Pfad ist betroffen:
 * Gateway-Bootstrap und `/plur1bus setup crons` starten das Skript ohne
 * `npm_lifecycle_event=postinstall` und laufen unverändert.
 *
 * Dev-Checkout = `INIT_CWD` ist das Paket-Root (`npm ci` im Repo selbst, nicht als
 * Dependency) UND dort liegt `.git` (Verzeichnis oder Worktree-Datei). `INIT_CWD`
 * allein reicht nicht: ein Plugin-Installer, der das Paket entpackt und dort
 * `npm install` startet, hat ebenfalls INIT_CWD == Root, aber kein `.git`.
 * Das veröffentlichte Paket enthält kein `.git` (`files` in package.json).
 * `PLUR1BUS_SETUP_CRONS=1` erzwingt den Lauf (manuelle Tests des Owners).
 *
 * @param {{env?: object, packageRoot: string}} options
 * @returns {"development-checkout" | "ci" | null}
 */
export function postinstallSkipReason({ env = process.env, packageRoot }) {
  if (env.npm_lifecycle_event !== "postinstall") return null;
  if (env.PLUR1BUS_SETUP_CRONS === "1") return null;
  if (env.CI === "true" || env.CI === "1") return "ci";
  const initCwd = env.INIT_CWD;
  if (
    typeof initCwd === "string" && initCwd.length > 0
    && canonicalPath(initCwd) === canonicalPath(packageRoot)
    && existsSync(join(packageRoot, ".git"))
  ) {
    return "development-checkout";
  }
  return null;
}

if (isMain(import.meta.url)) {
  const packageRoot = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
  const skipReason = postinstallSkipReason({ packageRoot });
  if (skipReason) {
    // Kein `openclaw`-Aufruf: ein Dev-Checkout/CI darf keine echten Cron-Jobs verändern.
    process.stdout.write(`${skipReason === "ci" ? SKIP_CI_LINE : SKIP_DEV_CHECKOUT_LINE}\n`);
    process.exitCode = 0;
  } else {
    runSetupFeatureCrons().then((code) => {
      // exitCode, not exit(): stdout to a pipe is asynchronous, and exit() cut
      // the --json result off at 64 KiB. The bootstrap could not parse it and
      // reported planCreateCount=1 after every gateway start (02.10.2026).
      process.exitCode = code;
    });
  }
}
