import { cronOutput, privateCron } from "../job-output.js";
import { validateFeatureCronRequest } from "../feature-cron-decoder.js";
export { parseFeatureCronRunnerArgs, validateFeatureCronRequest } from "../feature-cron-decoder.js";
import { parseSessionRoute } from "../chat-route.js";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { runtimeIfUsable } from "../runtime-shutdown.js";
import { describeError } from "../log-redact.js";
import { safeAgentId } from "../sql-safety.js";
import { manifestFromEntry, openclawHostOnPath } from "./openclaw-package.js";
import { boundTelegramAccountId, criticalTelegramAccount, findFeatureCronDelivery, findMorningCardDelivery, matchingFeatureCronJobs, telegramAccountId, telegramReviewOwner } from "./feature-cron-plan.js";
import { OBSIDIAN_REVIEW_FEATURES, featureCronCommand, isShippedNativeFeatureCommandPayload, reviewDeliveryMarker } from "./feature-cron-native.js";
import { commandLineNeedsAdminScope } from "../command-origin.js";

export const FEATURE_CRON_GATEWAY_METHOD = "plur1bus.feature.run";
export const FEATURE_CRON_CLI_COMMAND = "plur1bus-feature-cron";
// Operator-Pfad fuer Chat-Kommandos: Die 26 Kommandos waren nur ueber einen
// angebundenen Kanal erreichbar (ein Cron mit --message geht ans Modell,
// `openclaw message` sendet nur als Bot). Am 09.09.2026 musste ein Mensch
// jeden Befehl per Telegram tippen, um ihn zu pruefen. Dieser RPC fuehrt ein
// ganzes Kommando im Gateway aus, gebunden an eine benannte Direktsitzung.
export const PLUGIN_COMMAND_GATEWAY_METHOD = "plur1bus.command.run";
export const PLUGIN_COMMAND_CLI_COMMAND = "plur1bus-command";
const PLUGIN_COMMAND_MAX_CHARS = 100_000;

const FEATURE_CRON_TIMEOUT_MS = 540_000;
const FEATURE_CRON_RELOAD_DELAYS_MS = Object.freeze([5000, 10000, 15000]);
const FEATURE_CRON_RELOAD_MESSAGE = "PluginInstanceUnavailableError: Plugin memory-lancedb-namespaced was reloaded or disabled; use its current tools.";
// Features whose run may end in the Skill Workshop's operator.admin client
// (skill-miner auto-apply). The cron runner asks for admin for them; a run
// whose Gateway client holds only operator.write still creates proposals but
// never applies one (engine/jobs/internal-job-bodies.js).
const ADMIN_PREFERRED_FEATURES = new Set(["skill-miner"]);
const SCOPE_REFUSAL_RE = /scope|operator\.admin|forbidden|not authorized|unauthorized|permission/i;

/**
 * The operator scopes of the Gateway client of one request. A host that does
 * not hand the client over yields `[]`, which is never admin.
 * @param {object} [client] The handler option `client`.
 * @returns {string[]}
 */
export function gatewayClientScopesOf(client) {
  const scopes = client?.connect?.scopes;
  return Array.isArray(scopes) ? scopes.filter((scope) => typeof scope === "string") : [];
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Validate the command handler result before it crosses the cron stdout boundary. */
export function validateFeatureCronReplyPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.text !== "string") {
    throw new Error("PLUR1BUS feature cron handler returned an invalid ReplyPayload");
  }
  return value;
}

/**
 * Direct chat session a review cron reports to, derived from the job's own
 * delivery target. The review runs as if the chat owner had typed the command
 * there, so allowedUserIds, the vault confirmation and the reply language
 * apply exactly as in the chat.
 *
 * @param {string} agentId
 * @param {{channel: string, to: string, accountId?: string} | null} delivery
 * @param {object} [config]
 * @returns {string | null}
 */
export function reviewCronSessionKey(agentId, delivery, config) {
  if (!delivery || typeof delivery.channel !== "string" || typeof delivery.to !== "string") return null;
  const channel = delivery.channel.trim().toLowerCase();
  const peer = delivery.to.trim();
  if (!channel || !peer || /[:\s]/.test(peer)) return null;
  if (delivery.threadId !== undefined && delivery.threadId !== null
      && (typeof delivery.threadId !== "string" || delivery.threadId.trim() !== "")) {
    return null;
  }
  // Telegram direct chats always have positive numeric user IDs; reject
  // negative group/channel IDs, @handles, and non-numeric peers.
  if (channel === "telegram" && !/^[1-9]\d{0,15}$/.test(peer)) return null;
  const accountId = (typeof delivery.accountId === "string" && delivery.accountId.trim())
    || (channel === "telegram" ? telegramReviewOwner(agentId, config)?.accountId ?? boundTelegramAccountId(agentId, config) : null)
    || "default";
  const account = channel === "telegram" ? telegramAccountId(accountId) : accountId;
  return account ? ["agent", agentId, channel, account, "direct", peer].join(":") : null;
}

// OpenClaw uses the job session (including a thread's base), then the
// agent main session if there is no entry. Only the matching channel can
// supply an account. Never inherit a session recipient.
async function reviewSessionAccount(job, agentId, config, morning, channel) {
  const session = morning?.session?.();
  if (!session) throw new Error("Unresolved review session");
  const mainKey = config?.session?.mainKey?.trim().toLowerCase() || "main";
  const prefix = "agent:" + agentId.toLowerCase() + ":";
  const main = prefix + mainKey;
  const target = job.sessionTarget?.trim();
  const persistent = /^session:/i.test(target);
  const raw = persistent ? target.slice(8).trim() : job.sessionKey?.trim();
  if ((persistent && !raw) || raw?.includes("\0")) throw new Error("Unresolved review session");
  // Parse both scoped and relative keys with the host's session parser,
  // which folds Agent: and preserves case-sensitive provider peer ids.
  const scoped = raw && (/^agent:/i.test(raw) ? raw : prefix + raw);
  const routing = scoped && await morning.routing?.();
  let key = main;
  if (scoped) {
    if (routing) {
      const parsed = routing.parseAgentSessionKey(scoped);
      if (!parsed) throw new Error("Unresolved review session");
      key = "agent:" + parsed.agentId + ":" + parsed.rest;
    } else key = scoped.toLowerCase();
  }
  if ([main, prefix + "main", "agent:main:main", "agent:main:" + mainKey].includes(key)) {
    key = raw && config?.session?.scope === "global" ? "global" : main;
  } else if (!key.startsWith(prefix)) throw new Error("Unresolved review session");

  const storePath = session.resolveStorePath?.(config?.session?.store, { agentId });
  if (config?.session?.store && !storePath) throw new Error("Unresolved session store");
  const read = session.getSessionEntryAsync ?? session.getSessionEntry;
  const entryFor = sessionKey => read.call(session, { agentId, sessionKey, storePath, readConsistency: "latest" });
  const contextOf = entry => entry?.delivery?.kind === "external" ? entry.delivery.context : undefined;
  let entry = await entryFor(key);
  const base = parseSessionRoute(key)?.baseSessionKey ?? key;
  const routable = value => contextOf(value)?.channel && contextOf(value)?.to;
  if (base !== key && !routable(entry)) {
    const parent = await entryFor(base);
    if (routable(parent)) entry = parent;
  }
  if (!entry && key !== main) entry = await entryFor(main);
  const context = contextOf(entry);
  return context?.channel === channel ? context.accountId : undefined;
}

async function privateDelivery(matches, agentId, config, morning, pluginConfig, allowDeferred, silent) {
  const resolved = [];
  for (const job of matches) {
    if (job.agentId !== agentId) return null;
    const delivery = job.delivery;
    const channel = delivery?.channel?.trim().toLowerCase();
    if (delivery?.mode !== "announce" && !(silent && delivery?.mode === "none")) return null;
    if (!allowDeferred && channel !== "telegram") return null;
    let accountId = delivery.accountId;
    if (["telegram", "discord"].includes(channel) && accountId == null) {
      accountId = await reviewSessionAccount(job, agentId, config, morning, channel);
    }
    // A silent job retains its explicit target for authorization only.
    resolved.push({ delivery: { ...delivery, mode: "announce", accountId } });
  }
  const implicitDefault = resolved.some(job => job.delivery.channel?.trim().toLowerCase() === "discord")
    && Boolean(process.env.DISCORD_BOT_TOKEN?.trim());
  return findMorningCardDelivery(resolved, agentId, morning?.prove, config, implicitDefault, pluginConfig);
}

// Only completed checks can supply an owner-facing failure summary.
const PREPARED_FAILURES = {
  "morning-review": ["maintenance_failed", "auto_apply_failed"],
  "evening-review": ["evening_write_failed"],
};

function reviewFailureCode(code) {
  return ["review_disabled", "workspace_disabled", "migration_switching", "unauthorized", ...Object.values(PREPARED_FAILURES).flat()].includes(code) ? code : "review_failed";
}

async function runReviewFeatureCron({ agentId, feature, config, pluginConfig, context, runOperatorCommand, sendReview, morning, logger, gatewayClientScopes = [] }) {
  if (typeof runOperatorCommand !== "function") {
    throw new Error("PLUR1BUS review cron needs the operator command path");
  }
  if (typeof context?.cron?.list !== "function") {
    throw new Error("PLUR1BUS review cron cannot read its delivery target");
  }
  const jobs = await context.cron.list({ includeDisabled: true });
  const review = feature === "morning-review" && morning && morning.enabled !== false;
  const bridge = pluginConfig?.obsidianBridge;
  const mode = (feature === "evening-review" && bridge?.eveningReview?.delivery) || bridge?.morningReview?.delivery;
  const matches = matchingFeatureCronJobs(Array.isArray(jobs) ? jobs : [], agentId, feature).map(job => {
    // Only the generated opt-in follows a later switch to announce. Keep
    // host output suppressed and never edit a host job during a review.
    if (job.delivery?.mode !== "none" || mode !== "announce" || job.agentId !== agentId
        || job.description !== reviewDeliveryMarker({ agentId, feature, channel: job.delivery.channel, to: job.delivery.to })
        || !isShippedNativeFeatureCommandPayload(job.payload, { agentId, feature, command: featureCronCommand(feature) })) return job;
    return { ...job, delivery: { ...job.delivery, mode: "announce" } };
  });
  let delivery = findFeatureCronDelivery(matches, agentId, feature);
  // An unmarked no-deliver job may still prepare its own review silently.
  const silent = mode === "silent" || matches.every(job => job.delivery?.mode === "none");
  // A conflict between existing Telegram command targets must stay fatal.
  const conflict = !delivery && matches.some(job => findFeatureCronDelivery([job], agentId, feature));
  // An omitted bot is not a different bot. Resolve the job sessions
  // before comparing, but never combine silent and announcing jobs.
  const mixedAccounts = conflict && matches.some(job => job.delivery?.accountId == null)
    && matches.some(job => job.delivery?.accountId != null)
    && matches.every(job => findFeatureCronDelivery([job], agentId, feature)?.channel === "telegram");
  let card;
  if (!conflict || mixedAccounts) {
    try {
      card = await privateDelivery(matches, agentId, config, morning, pluginConfig, review, silent);
      if (mixedAccounts && card?.channel === "telegram") delivery = card;
    } catch {
      card = null;
    }
  }
  if (!card) logger?.warn?.(`plur1bus review[${agentId}]: review_delivery_unresolved`);
  const deferred = !delivery && review && card && card.channel !== "telegram";
  const app = deferred && card.channel === "webchat";
  const target = deferred || (silent && !delivery) ? card : delivery;
  const sessionKey = reviewCronSessionKey(agentId, target, config);
  if (!app && !sessionKey) {
    throw Object.assign(new Error("Review needs a direct chat delivery target"), { code: "review_target_missing" });
  }
  const run = () => runOperatorCommand({
    agentId, sessionKey, command: featureCronCommand(feature), gatewayClientScopes,
    ...(feature === "evening-review" ? { scheduledReview: true } : {}),
    ...(feature === "morning-review" && (silent || !review || !card) ? { skipMorningCard: true } : {}),
  });
  // Only Telegram had a review announcement in 7.29.3. A deferred question
  // must never add a vault summary to the job's outbound channel.
  const quiet = { text: "NO_REPLY" };
  let reply;
  try {
    reply = validateFeatureCronReplyPayload(await (app ? morning.prepareApp(agentId, card) : run()));
  } catch {
    return { ...quiet, reviewRun: { ok: false, code: "review_failed" } };
  }
  if (reply.policyDenied) return { ...quiet, reviewRun: { ok: false, code: "mutation_policy_denied" }, policyDenied: reply.policyDenied };
  const reviewRun = reply.reviewRun?.ok === true && reply.ok !== false
    ? { ok: true } : { ok: false, code: reviewFailureCode(reply.reviewRun?.code) };
  const outcome = { ...quiet, reviewRun };
  if (!reviewRun.ok && !PREPARED_FAILURES[feature].includes(reviewRun.code)) return outcome;
  try {
    if (!silent && card?.channel === "telegram" && reply.text !== "NO_REPLY") {
      const sent = await sendReview({ accountId: card.accountId, to: card.to, text: reply.text });
      if (sent === false || sent?.ok === false || sent?.sent === false || sent?.outcome === "not_sent") throw new Error();
    }
    return outcome;
  } catch {
    // The host records stdout and failures. Never propagate provider or vault text.
    throw new Error("PLUR1BUS review command or private delivery failed");
  }
}

class DeliveryNotStarted extends Error {}

/** Create the public Gateway RPC handler used by model-free feature crons. */
export function createFeatureCronGatewayHandler({ runFeatureCommand, runOperatorCommand = null, sendReview, morning, config, pluginConfig, logger, resolveWorkspaceDir } = {}) {
  if (typeof runFeatureCommand !== "function") {
    throw new Error("runFeatureCommand is required");
  }
  return async ({ params, respond, context, client }) => {
    let refundUnsent;
    let transportStarted = false;
    try {
      const { agentId, feature } = validateFeatureCronRequest(params);
      const gatewayClientScopes = gatewayClientScopesOf(client);
      if (OBSIDIAN_REVIEW_FEATURES.includes(feature)) {
        const reply = validateFeatureCronReplyPayload(await runReviewFeatureCron({
          agentId,
          feature,
          config,
          pluginConfig,
          context,
          runOperatorCommand,
          sendReview,
          morning,
          logger,
          gatewayClientScopes,
        }));
        respond(true, { reply: cronOutput(feature, reply) });
        return;
      }
      // Ohne workspaceDir uebersprang sich afterthought bei jedem Lauf still
      // ("missing_workspace", der Cron meldete trotzdem ok) und persona-evolve
      // warf "The path argument must be of type string. Received undefined".
      // Der Chat-Pfad liefert das Verzeichnis aus dem Kommandokontext; dieser
      // RPC-Pfad hat nur die agentId und muss es selbst aufloesen.
      let workspaceDir;
      if (typeof resolveWorkspaceDir === "function") {
        try {
          const resolved = await resolveWorkspaceDir(config, agentId);
          if (typeof resolved === "string" && resolved) workspaceDir = resolved;
        } catch (error) {
          logger?.warn?.(`memory-lancedb-namespaced: feature cron workspace unresolved for agent=${agentId}: ${describeError(error)}`);
        }
      }
      if (!workspaceDir) {
        logger?.warn?.(`memory-lancedb-namespaced: feature cron ${feature} runs without a workspace dir for agent=${agentId}; workspace-bound features will skip`);
      }
      // Resolve both delivery modes from the same job list on partial sends.
      let deliveryTarget;
      const lookup = async () => {
        if (typeof context?.cron?.list !== "function") return null;
        const jobs = await context.cron.list({ includeDisabled: true });
        return findFeatureCronDelivery(jobs, agentId, feature, { criticalText: true, config });
      };
      const deliverPrivate = async text => {
        try {
          const target = deliveryTarget === undefined ? await lookup() : deliveryTarget;
          if (!target || typeof sendReview !== "function") return { sent: false };
          if (target.channel === "telegram" && !target.accountId) {
            target.accountId = criticalTelegramAccount(agentId, config, target.to);
            if (!target.accountId) return { sent: false };
          }
          transportStarted = true;
          const sent = await sendReview({ ...target, text });
          if (sent?.uncertain) return { sent: false, uncertain: true };
          if (sent === false || sent?.ok === false || sent?.sent === false || sent?.outcome === "not_sent") {
            transportStarted = false;
            return { sent: false };
          }
          return { sent: true };
        } catch (error) {
          if (error instanceof DeliveryNotStarted) transportStarted = false;
          return { sent: false, uncertain: transportStarted };
        }
      };
      const reply = validateFeatureCronReplyPayload(await runFeatureCommand({
        ...(privateCron(feature) ? { deliverPrivate } : {}),
        args: `internal ${feature}`,
        ...(feature === "classify-recent" ? { onCriticalUnsent: release => { refundUnsent = release; } } : {}),
        agentId,
        channel: "cron",
        origin: "cron",
        source: "cron",
        // What the calling Gateway client may do; a run needing the plugin's
        // Skill Workshop admin client checks it (mayUseSkillWorkshopAdmin).
        gatewayClientScopes,
        sessionKey: `agent:${agentId}:cron:plur1bus-${feature}`,
        config,
        ...(workspaceDir ? { workspaceDir } : {}),
        // 7.16.10: Das Zustellziel dieses Crons, gelesen aus dem eigenen Job
        // über den Cron-Dienst des Gateways; der Critical Push sendet damit
        // seine Knopf-Nachrichten an denselben Chat wie bisher den Text.
        resolveCronDelivery: async () => {
          try {
            deliveryTarget = await lookup();
            return deliveryTarget?.channel === "telegram" ? { ...deliveryTarget } : null;
          } catch {
            deliveryTarget = null;
            logger?.warn?.(`memory-lancedb-namespaced: feature cron delivery lookup failed for agent=${agentId}`);
            return null;
          }
        },
      }));
      if (privateCron(feature)) {
        if (reply.policyDenied || reply.ok === false) throw new Error("Private job failed");
        // A legacy command handler may still return its undelivered text.
        if (reply.text !== "NO_REPLY" && !(await deliverPrivate(reply.text)).sent) throw new Error("Private delivery failed");
      }
      respond(true, { reply: cronOutput(feature, reply) });
    } catch (error) {
      if (params?.feature === "classify-recent") {
        // An exception during transport leaves the delivery outcome unknown.
        if (!transportStarted || error instanceof DeliveryNotStarted) {
          try { refundUnsent?.(); } catch { logger?.warn?.("plur1bus critical: refund_failed"); }
        }
        logger?.warn?.("plur1bus critical: classifier_rpc_failed");
        respond(false, undefined, { code: "plur1bus_feature_cron_error", message: "PLUR1BUS classify-recent failed" });
        return;
      }
      const review = OBSIDIAN_REVIEW_FEATURES.includes(params?.feature);
      const message = !review ? "PLUR1BUS feature cron failed" : error?.code === "review_target_missing"
        ? "Review needs a direct chat delivery target" : "PLUR1BUS review failed";
      logger?.warn?.(review ? "plur1bus review: review_rpc_failed" : "memory-lancedb-namespaced: feature cron RPC failed");
      respond(false, undefined, {
        code: "plur1bus_feature_cron_error",
        message,
      });
    }
  };
}

function findOpenClawPackageManifest({
  entryPath = process.argv[1],
  pathValue = process.env.PATH,
  platform = process.platform,
} = {}) {
  const entryManifest = manifestFromEntry(entryPath);
  if (entryManifest) return entryManifest;
  const host = openclawHostOnPath({ pathValue, platform });
  if (host) return host.manifestPath;
  throw new Error(
    "could not resolve the active OpenClaw package from its process entrypoint or executable PATH; "
      + "the public openclaw/plugin-sdk/gateway-runtime capability is unavailable",
  );
}

/**
 * Load OpenClaw's public Gateway CLI SDK from the active host package.
 *
 * @param {{packageManifestPath?: string, entryPath?: string, pathValue?: string, platform?: string}} [options]
 * @returns {Promise<object>}
 */
export async function loadOpenClawGatewayRuntime(options = {}) {
  return loadOpenClawPluginSdkRuntime("gateway-runtime", options);
}

/** Load one allowlisted public Plugin SDK subpath from the active OpenClaw host package. */
export async function loadOpenClawPluginSdkRuntime(subpath, options = {}) {
  // memory-host-events: the host's public event log, used by the dream diary
  // bridge to report a completed dream the way memory-core does.
  // memory-host-core: the facade that enumerates public memory artifacts, so a
  // companion plugin can read MEMORY.md, the daily notes and the event log
  // without reaching into our private layout.
  // model-session-runtime: the host's own session model-override helper, so the
  // chat-model switch releases session pins exactly as the host would.
  if (!new Set(["gateway-runtime", "secret-input-runtime", "memory-host-events", "memory-host-core", "model-session-runtime", "session-store-runtime", "session-transcript-runtime"]).has(subpath)) {
    throw new Error("unsupported OpenClaw Plugin SDK runtime capability");
  }
  const manifestPath = options.packageManifestPath
    ? realpathSync(options.packageManifestPath)
    : findOpenClawPackageManifest(options);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest?.name !== "openclaw") {
    throw new Error("resolved package does not provide the requested OpenClaw Plugin SDK capability");
  }
  const hostRequire = createRequire(manifestPath);
  const runtimePath = hostRequire.resolve(`openclaw/plugin-sdk/${subpath}`);
  return import(pathToFileURL(runtimePath).href);
}

/**
 * Lists the public memory artifacts of every configured workspace.
 *
 * The host facade owns the definition of "public" — MEMORY.md, the markdown
 * notes under memory/, dream reports and the materialized event log. Filtering
 * here would make our answer disagree with the host's own view, so this only
 * carries the call across. `importHostCore` exists for tests; leaving it
 * undefined takes the ordinary SDK path.
 */
export async function listPluginPublicArtifacts(params, { importHostCore } = {}) {
  const host = await (importHostCore ?? (() => loadOpenClawPluginSdkRuntime("memory-host-core")))();
  if (typeof host?.listMemoryHostPublicArtifacts !== "function") {
    throw new Error("memory-host-core facade does not provide listMemoryHostPublicArtifacts");
  }
  return await host.listMemoryHostPublicArtifacts(params);
}

// The Gateway logs rejected requests. Return failures explicitly without stdout
// or stderr: the cron host can deliver both streams, even after recovery.
async function requestFeatureCron(callGateway, request, scopes = ["operator.write"]) {
  try {
    const response = await callGateway(
      FEATURE_CRON_GATEWAY_METHOD,
      { timeout: String(FEATURE_CRON_TIMEOUT_MS), json: true },
      request,
      { progress: false, scopes },
    );
    return { ok: true, response };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Execute a feature cron; retry only the host's pre-handler retired-instance rejection.
 * @param {{agentId: string, feature: string, callGateway: Function, write?: Function, wait?: Function}} options
 * @returns {Promise<object>} Validated ReplyPayload; only its text reaches stdout.
 */
export async function executeFeatureCronCli({
  agentId,
  feature,
  callGateway,
  write = (chunk) => process.stdout.write(chunk),
  wait = sleep,
}) {
  const request = validateFeatureCronRequest({ agentId, feature });
  const quiet = privateCron(feature) && feature !== "afterthought";
  if (quiet) write("NO_REPLY\n");
  if (typeof callGateway !== "function") throw new Error("Gateway RPC capability unavailable");
  let response;
  let scopes = ADMIN_PREFERRED_FEATURES.has(feature) ? ["operator.admin"] : ["operator.write"];
  for (let attempt = 0; ; attempt++) {
    // Each CLI RPC creates a fresh host connection and resolves the currently
    // registered handler; never invoke a captured plugin callback again.
    const result = await requestFeatureCron(callGateway, request, scopes);
    if (result.ok) { response = result.response; break; }
    const error = result.error;
    // The connection may refuse the admin scope: run again as operator.write
    // (the run then applies no skill) instead of failing the whole cron.
    if (scopes[0] === "operator.admin" && SCOPE_REFUSAL_RE.test(errorMessage(error)) && error?.gatewayCode !== "UNAVAILABLE") {
      scopes = ["operator.write"];
      attempt -= 1;
      continue;
    }
    const staleInstance = error instanceof Error
      && error.name === "GatewayClientRequestError"
      && error.gatewayCode === "UNAVAILABLE"
      && error.message === FEATURE_CRON_RELOAD_MESSAGE;
    if (!staleInstance || attempt >= FEATURE_CRON_RELOAD_DELAYS_MS.length) throw error;
    await wait(FEATURE_CRON_RELOAD_DELAYS_MS[attempt]);
  }
  const reply = cronOutput(feature, validateFeatureCronReplyPayload(response?.reply));
  if (!quiet) write(`${reply.text}\n`);
  // 7.18.22: Ein abgelehntes Review schrieb nichts, der Cron meldete trotzdem ok.
  // Der Exit-Code macht die Ablehnung auch ohne Nachricht auf stdout sichtbar.
  if (reply.policyDenied) {
    const gates = Array.isArray(reply.policyDenied.deniedGates) ? reply.policyDenied.deniedGates.join(", ") : "";
    throw new Error(`${feature} denied by mutation policy${gates ? ` (${gates})` : ""}`);
  }
  if (OBSIDIAN_REVIEW_FEATURES.includes(feature) && reply.reviewRun?.ok !== true) {
    const code = reviewFailureCode(reply.reviewRun?.code);
    throw Object.assign(new Error(`${feature} failed (${code})`), { code });
  }
  return reply;
}

/** Shared CLI boundary. Print NO_REPLY before loading the SDK and keep review failures off stderr. */
export async function runFeatureCronCli({ agentId, feature, loadGatewayRuntime = loadOpenClawGatewayRuntime, write }) {
  let runtime;
  try {
    return await executeFeatureCronCli({
      agentId, feature, write,
      async callGateway(...args) {
        runtime ??= await loadGatewayRuntime();
        return runtime.callGatewayFromCli(...args);
      },
    });
  } catch (error) {
    if (!privateCron(feature)) throw new Error("PLUR1BUS feature cron failed");
    process.exitCode = 1;
  }
}

/** Validate the complete untrusted Gateway request for one operator-run chat command. */
const PLUGIN_COMMAND_LOCALE_RE = /^[a-z]{2}(?:-[A-Za-z]{2})?$/;

export function validatePluginCommandRequest(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("invalid PLUR1BUS command request");
  }
  const keys = Object.keys(params).sort();
  // 7.12.24: `locale` ist optional (Operator-Pfad ohne Chatverlauf); sonst
  // bleibt der Feldsatz absichtlich streng.
  const expected = keys.includes("locale")
    ? ["agentId", "command", "locale", "sessionKey"]
    : ["agentId", "command", "sessionKey"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new Error("invalid PLUR1BUS command request fields");
  }
  let locale;
  if (keys.includes("locale")) {
    locale = typeof params.locale === "string" ? params.locale.trim() : "";
    if (!PLUGIN_COMMAND_LOCALE_RE.test(locale)) throw new Error("invalid PLUR1BUS command locale");
  }
  const agentId = safeAgentId(params.agentId);
  const sessionKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
  if (!sessionKey || sessionKey.length > 512) throw new Error("invalid PLUR1BUS command session");
  const command = typeof params.command === "string" ? params.command.trim() : "";
  if (!command.startsWith("/") || command.length > PLUGIN_COMMAND_MAX_CHARS) {
    throw new Error("invalid PLUR1BUS command");
  }
  return locale ? { agentId, sessionKey, command, locale } : { agentId, sessionKey, command };
}

function createPluginCommandGatewayHandler({ runOperatorCommand, logger } = {}) {
  if (typeof runOperatorCommand !== "function") throw new Error("runOperatorCommand is required");
  return async ({ params, respond, client }) => {
    try {
      const request = validatePluginCommandRequest(params);
      // The command runs as the owner of the named direct chat; what the
      // Gateway client itself may do travels along so that a call with less
      // than operator.admin never reaches the Skill Workshop admin client.
      const reply = validateFeatureCronReplyPayload(await runOperatorCommand({
        ...request,
        gatewayClientScopes: gatewayClientScopesOf(client),
      }));
      respond(true, { reply });
    } catch (error) {
      const message = errorMessage(error);
      logger?.warn?.(`memory-lancedb-namespaced: operator command RPC failed: ${describeError(error)}`);
      respond(false, undefined, { code: "plur1bus_command_error", message });
    }
  };
}

/** Execute one chat command as operator through the plugin Gateway RPC and print only ReplyPayload.text. */
export async function executePluginCommandCli({
  agentId,
  sessionKey,
  command,
  locale,
  callGateway,
  write = (chunk) => process.stdout.write(chunk),
}) {
  const request = validatePluginCommandRequest({ agentId, sessionKey, command, ...(locale ? { locale } : {}) });
  if (typeof callGateway !== "function") throw new Error("Gateway RPC capability unavailable");
  const response = await callGateway(
    PLUGIN_COMMAND_GATEWAY_METHOD,
    { timeout: String(FEATURE_CRON_TIMEOUT_MS), json: true },
    request,
    // Skill approval ends in the plugin's operator.admin client: ask for admin
    // only for those commands; the server checks the scopes it really sees.
    { progress: false, scopes: [commandLineNeedsAdminScope(request.command) ? "operator.admin" : "operator.write"] },
  );
  const reply = validateFeatureCronReplyPayload(response?.reply);
  write(`${reply.text}\n`);
  return reply;
}

/** Register the Beta-era public RPC and CLI surfaces for model-free feature crons. */
export function registerFeatureCronNativeDispatch({
  api,
  runFeatureCommand,
  runOperatorCommand = null,
  morning,
  pluginConfig = api?.pluginConfig,
  loadGatewayRuntime = loadOpenClawGatewayRuntime,
  write,
}) {
  if (typeof api?.registerGatewayMethod !== "function") {
    throw new Error("OpenClaw registerGatewayMethod capability unavailable");
  }
  if (typeof api?.registerCli !== "function") {
    throw new Error("OpenClaw registerCli capability unavailable");
  }

  api.registerGatewayMethod(
    FEATURE_CRON_GATEWAY_METHOD,
    createFeatureCronGatewayHandler({
      runFeatureCommand,
      runOperatorCommand,
      morning,
      pluginConfig,
      config: api.config,
      async sendReview({ channel = "telegram", accountId, to, text, threadId }) {
        let adapter;
        try {
          adapter = await api.runtime.channel.outbound.loadAdapter(channel);
          if (typeof adapter?.sendPayload !== "function" && typeof adapter?.sendText !== "function") throw new Error();
        } catch {
          throw new DeliveryNotStarted("Review adapter unavailable");
        }
        const args = { cfg: api.config, accountId, to, text, ...(threadId ? { threadId } : {}) };
        const sent = typeof adapter.sendPayload === "function"
          ? await adapter.sendPayload({ ...args, payload: { text } }) : await adapter.sendText(args);
        if (sent === false || sent?.ok === false || sent?.sent === false || sent?.outcome === "not_sent") return false;
        if (!sent) throw new Error("Review delivery failed");
      },
      logger: api.logger,
      resolveWorkspaceDir: (cfg, agentId) => runtimeIfUsable(api)?.agent?.resolveAgentWorkspaceDir?.(cfg, agentId),
    }),
    { scope: "operator.write" },
  );
  if (typeof runOperatorCommand === "function") {
    api.registerGatewayMethod(
      PLUGIN_COMMAND_GATEWAY_METHOD,
      createPluginCommandGatewayHandler({ runOperatorCommand, logger: api.logger }),
      { scope: "operator.write" },
    );
    api.registerCli(
      ({ program }) => {
        program
          .command(PLUGIN_COMMAND_CLI_COMMAND)
          .description("Run one PLUR1BUS chat command as operator, bound to a direct chat session")
          .requiredOption("--agent <id>", "PLUR1BUS agent id")
          .requiredOption("--session <key>", "direct chat session key (agent:<id>:<channel>:<account>:direct:<peer>)")
          .option("--locale <code>", "reply language, e.g. de or en (default: plugin config `language`)")
          .argument("<command...>", "the command line, e.g. /memory diese Woche")
          .action(async (commandParts, options) => {
            const gatewayRuntime = await loadGatewayRuntime();
            await executePluginCommandCli({
              agentId: options.agent,
              sessionKey: options.session,
              command: commandParts.join(" "),
              ...(options.locale ? { locale: options.locale } : {}),
              callGateway: gatewayRuntime.callGatewayFromCli,
              ...(write ? { write } : {}),
            });
          });
      },
      {
        descriptors: [{
          name: PLUGIN_COMMAND_CLI_COMMAND,
          description: "Run one PLUR1BUS chat command as operator, bound to a direct chat session",
          hasSubcommands: false,
          machineOutput: () => true,
        }],
      },
    );
  }
  api.registerCli(
    ({ program }) => {
      program
        .command(FEATURE_CRON_CLI_COMMAND)
        .description("Run one PLUR1BUS feature cron without an agent/model turn")
        .requiredOption("--agent <id>", "PLUR1BUS agent id")
        .requiredOption("--feature <name>", "PLUR1BUS feature cron name")
        .action(async (options) => {
          await runFeatureCronCli({ agentId: options.agent, feature: options.feature, loadGatewayRuntime, write });
        });
    },
    {
      descriptors: [{
        name: FEATURE_CRON_CLI_COMMAND,
        description: "Run one PLUR1BUS feature cron without an agent/model turn",
        hasSubcommands: false,
        machineOutput: () => true,
      }],
    },
  );
}
