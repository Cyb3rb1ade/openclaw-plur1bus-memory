/**
 * Canonical, immutable identity context for every memory data boundary.
 * Host routing support is injected by the host (HostServices.routing).
 */

import { canonicalPath, expandHome, uniqueWorkspaceAgentAliases, workspaceEntryAgent, workspaceEntryPath } from "./obsidian/safe-paths.js";
import { PEER_KINDS, canonicalTelegramDirectThread, parseCommandRoute, parseSessionRoute, parseDeliveryRoute, samePeer, unresolvedChatRoute } from "./chat-route.js";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { channelAgentIds, configAgentId } from "./featureModels.js";
import { INPUT_LIMITS, validateInput } from "./input-limits.js";
import { safeAgentId } from "./sql-safety.js";
import { safeWarn } from "./safe-logging.js";
import { describeError } from "./log-redact.js";
import { getProcessSingleton } from "./process-singleton.js";

// Closed set of static diagnostic messages thrown inside this module. Any
// unexpected host/filesystem/SQLite error falls back to describeError() so raw
// paths or host payloads never reach info/warn logs or turn-route diagnostics.
const SAFE_ROUTE_DIAGNOSTIC_REASONS = new Set([
  "non_user_trigger",
  "hook_agent",
  "thread_missing",
  "session_reader",
  "session_id",
  "provider",
  "account",
  "target",
  "thread",
  "ticket",
  "invalid Telegram direct peer",
  "incomplete dispatch session",
  "incomplete dispatch agent",
  "conflicting dispatch agent",
  "incomplete dispatch provider",
  "incomplete dispatch account",
  "incomplete dispatch sender",
  "incomplete dispatch target",
  "invalid canonical agent session key",
  "unsupported one-part session route",
  "unsupported canonical session route grammar",
  "unsupported canonical session route",
  "missing canonical session account",
  "missing canonical session peer",
  "unsupported telegram session topic grammar",
  "unsupported conversation provider",
  "malformed conversation target",
  "conflicting conversation provider",
  "unsupported conversation target grammar",
  "invalid headless agent session key",
  "conflicting threadId",
  "conflicting chatId",
  "conflicting peerKind",
  "conflicting accountId",
  "conflicting provider",
  "conflicting sender",
  "conflicting session thread",
  "conflicting entry provider",
  "conflicting entry account",
  "conflicting entry target",
  "conflicting entry peer kind",
  "conflicting hook session thread",
  "conflicting entry target thread",
  "conflicting entry thread",
  "conflicting current thread",
  "conflicting hook sender",
  "conflicting hook chat",
  "conflicting workspace identity",
  "conflicting workspace path declaration",
  "conflicting workspace alias declaration",
]);

function safeRouteErrorReason(error) {
  const msg = typeof error?.message === "string" ? error.message : "";
  if (SAFE_ROUTE_DIAGNOSTIC_REASONS.has(msg)) return msg;
  return describeError(error);
}

export const EMPTY_WORKSPACE_ALIASES = Object.freeze({
  paths: Object.freeze([]),
  aliases: Object.freeze([]),
});
const ROUTING_EXPORTS = Object.freeze([
  "parseAgentSessionKey",
  "parseThreadSessionSuffix",
  "normalizeOptionalAccountId",
  "normalizeMessageChannel",
]);
// Grammar words no route provider may claim (fix round 1): the peer-kind
// vocabulary the session-key/target parser reserves (:511, :579), plus the
// other route-shaped keywords elsewhere in this module — "main" (the default
// workspace alias, WORKSPACE_KEY_PREFIX), "cron" (the non-user trigger and
// isCronCommandContext's channel value) and "webchat" (the headless-route
// marker in resolveHostHookPrincipal). A provider named one of these would be
// indistinguishable from that grammar at a call site that switches on it.
const RESERVED_ROUTE_PROVIDER_NAMES = new Set([...PEER_KINDS, "main", "cron", "webchat"]);
// Channel vocabulary is a registry (spec 3.4): seeded with the four providers
// PLUR1BUS has always accepted, extensible by a host through
// Engine.channels.register(). One set per process, like the turn-route registry.
const SUPPORTED_ROUTE_PROVIDERS = getProcessSingleton(
  "plur1bus.memory-request-context.route-providers",
  () => new Set(["telegram", "discord", "slack", "mattermost"]),
);

/** Add a provider name to the accepted conversation-provider vocabulary. */
export function registerRouteProvider(name) {
  const normalized = validatedIdentity(name, INPUT_LIMITS.CHANNEL_ID, "channel", { required: true }).toLowerCase();
  if (RESERVED_ROUTE_PROVIDER_NAMES.has(normalized)) {
    throw new Error(`"${normalized}" is a reserved name and cannot be registered as a channel`);
  }
  SUPPORTED_ROUTE_PROVIDERS.add(normalized);
  return normalized;
}

/** The accepted conversation-provider vocabulary, in insertion order. */
export function listRouteProviders() {
  return [...SUPPORTED_ROUTE_PROVIDERS];
}

const COMMAND_BODY_LIMIT = INPUT_LIMITS.COMMAND_ARGS;
const WORKSPACE_KEY_PREFIX = "workspace:v1:";
const WORKSPACE_DIR_PREFIX = "workspace-dir:v1:";
const WORKSPACE_TARGET_LIMIT = WORKSPACE_DIR_PREFIX.length + INPUT_LIMITS.SESSION_KEY;

/** Hash an identity deterministically without exposing it in path names. */
export function stableIdentityHash(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

/** On-disk / ACL user principal: capture v1 or rebind target v2 (contract 1.12.0). */
export const USER_PRINCIPAL_PATTERN = /^user:v[12]:[0-9a-f]{64}$/;

/**
 * Live capture owner: `user:v1:` + sha256(JSON.stringify([channel, accountId, userId])).
 * `identityKey` is the channel user id (the third tuple member).
 * @param {string} channel
 * @param {string} identityKey
 * @param {string} [accountId="default"]
 * @returns {string}
 */
export function channelIdentityUserPrincipal(channel, identityKey, accountId = "default") {
  return `user:v1:${stableIdentityHash(JSON.stringify([channel, accountId, identityKey]))}`;
}

/**
 * Harness user principal: `user:v2:` + sha256(toUser).
 * @param {string} toUser
 * @returns {string}
 */
export function harnessUserPrincipal(toUser) {
  return `user:v2:${stableIdentityHash(String(toUser))}`;
}

/** Return the safe, fixed-size physical key for a workspace pool. */
export function workspacePoolKey(workspaceIdentity) {
  return `w-${stableIdentityHash(workspaceIdentity).slice(0, 62)}`;
}

/** Return the safe, fixed-size physical key for a user pool. */
export function userPoolKey(userPrincipal) {
  return `u-${stableIdentityHash(userPrincipal).slice(0, 62)}`;
}

/** Strictly validate an identity without coercing objects or booleans. */
export function validatedIdentity(value, maxLength, name, { required = false, allowNumber = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`${name} is required`);
    return "";
  }
  let canonical;
  if (typeof value === "string") canonical = value.trim();
  else if (allowNumber && typeof value === "number" && Number.isSafeInteger(value) && Number.isFinite(value)) canonical = String(value);
  else throw new Error(allowNumber ? `${name} must be a string or finite safe integer` : `${name} must be a string`);
  if (required && !canonical) throw new Error(`${name} is required`);
  const result = validateInput(canonical, { maxLength, name, required });
  if (!result.ok) throw new Error(result.error);
  return result.value ?? canonical;
}

export function normalizeChatKind(value) {
  if (value === "private") return "private";
  if (value === "group") return "group";
  return "unknown";
}

function extractRawIdentity(ctx, kind) {
  if (kind === "user") return ctx?.userId ?? ctx?.senderId;
  if (kind === "chat") return ctx?.chatId;
  return undefined;
}

/**
 * Canonicalize one workspace identity using the shared prefix and suffix grammar.
 * @param {unknown} value Raw legacy or canonical workspace identity.
 * @param {string} name Validation label used in errors.
 * @returns {string} A canonical workspace principal.
 */
export function normalizeWorkspaceTarget(value, name = "workspace alias target") {
  const target = validatedIdentity(value, WORKSPACE_TARGET_LIMIT, name, { required: true });
  for (const [prefix, limit] of [
    [WORKSPACE_KEY_PREFIX, INPUT_LIMITS.AGENT_ID],
    [WORKSPACE_DIR_PREFIX, INPUT_LIMITS.SESSION_KEY],
  ]) {
    if (!target.startsWith(prefix)) continue;
    const suffix = validatedIdentity(target.slice(prefix.length), limit, name, { required: true });
    if (suffix.startsWith(WORKSPACE_KEY_PREFIX) || suffix.startsWith(WORKSPACE_DIR_PREFIX)) {
      throw new Error(`invalid ${name}`);
    }
    return `${prefix}${suffix}`;
  }
  if (target.startsWith("workspace:") || target.startsWith("workspace-dir:")) {
    throw new Error(`invalid ${name}`);
  }
  return `${WORKSPACE_KEY_PREFIX}${validatedIdentity(target, INPUT_LIMITS.AGENT_ID, name, { required: true })}`;
}

function neoWorkspaceAliasLookupKeys(value) {
  const raw = String(value);
  const sanitized = (raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "default").slice(0, 120);
  return [...new Set([raw, sanitized.toLowerCase(), raw.toLowerCase()])];
}

const workspaceUnavailable = (cause) => Object.assign(
  new Error("configured workspace directory is unavailable", { cause }), { code: "workspace_unavailable" });

function normalizeWorkspacePath(value) {
  const path = validatedIdentity(value, INPUT_LIMITS.SESSION_KEY, "workspace path", { required: true });
  try {
    return realpathSync(path);
  } catch (error) {
    // The system error carries the path in its message.
    throw error?.syscall ? workspaceUnavailable(error) : error;
  }
}

/**
 * A configured directory can be missing, for example on an unmounted drive.
 * It keeps its spelling then and is marked, so that only its own agent is
 * refused. Every use of the snapshot resolves it again, so it applies as soon
 * as it is back.
 */
function resolveAliasPath(value, requirePaths) {
  const path = validatedIdentity(value, INPUT_LIMITS.SESSION_KEY, "workspace path", { required: true });
  try {
    return { path: realpathSync(path) };
  } catch (error) {
    if (requirePaths || !error?.syscall) throw error;
    return { path: resolve(path), unavailable: true };
  }
}

/**
 * Normalize and deeply freeze a trusted workspace alias snapshot.
 * @param {object} [source]
 * @param {object} [options]
 * @param {boolean} [options.requirePaths] Throw when a configured directory is missing.
 */
export function normalizeAndFreezeWorkspaceAliases(source = EMPTY_WORKSPACE_ALIASES, { requirePaths = false } = {}) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("invalid workspace alias snapshot");
  }
  if (!Array.isArray(source.paths) || !Array.isArray(source.aliases)) {
    throw new Error("invalid workspace alias snapshot");
  }
  const paths = new Map();
  const unavailable = new Set();
  const agentless = new Set();
  const aliases = new Map();
  for (const entry of source.paths) {
    if (!entry || typeof entry !== "object") throw new Error("invalid workspace alias snapshot");
    const resolved = resolveAliasPath(entry.path, requirePaths);
    const { path } = resolved;
    if (resolved.unavailable) unavailable.add(path);
    if (entry.agentless) agentless.add(path);
    const target = normalizeWorkspaceTarget(entry.workspaceKey);
    if (paths.has(path) && paths.get(path) !== target) throw new Error("conflicting workspace path declaration");
    paths.set(path, target);
  }
  for (const entry of source.aliases) {
    if (!entry || typeof entry !== "object") throw new Error("invalid workspace alias snapshot");
    const alias = validatedIdentity(entry.alias, INPUT_LIMITS.AGENT_ID, "workspace alias", { required: true });
    const target = normalizeWorkspaceTarget(entry.workspaceKey);
    for (const lookupKey of neoWorkspaceAliasLookupKeys(alias)) {
      if (aliases.has(lookupKey) && aliases.get(lookupKey) !== target) {
        throw new Error("conflicting workspace alias declaration");
      }
      aliases.set(lookupKey, target);
    }
  }
  return Object.freeze({
    paths: Object.freeze([...paths].map(([path, workspaceKey]) => Object.freeze({
      path, workspaceKey, ...(unavailable.has(path) && { unavailable: true }), ...(agentless.has(path) && { agentless: true }),
    }))),
    aliases: Object.freeze([...aliases].map(([alias, workspaceKey]) => Object.freeze({ alias, workspaceKey }))),
  });
}

function workspaceMaps(snapshot) {
  return {
    paths: new Map(snapshot.paths.map((entry) => [entry.path, entry.workspaceKey])),
    aliases: new Map(snapshot.aliases.map((entry) => [entry.alias, entry.workspaceKey])),
  };
}

function lookupWorkspaceAlias(aliases, value) {
  for (const lookupKey of neoWorkspaceAliasLookupKeys(value)) {
    const target = aliases.get(lookupKey);
    if (target) return target;
  }
  return "";
}

/** Canonicalize all present workspace facts and reject disagreement. */
export function resolveCanonicalWorkspacePrincipal(bindings, workspaceAliases = EMPTY_WORKSPACE_ALIASES) {
  const snapshot = normalizeAndFreezeWorkspaceAliases(workspaceAliases);
  const maps = workspaceMaps(snapshot);
  const principals = [];
  for (const raw of [bindings?.explicitId, bindings?.explicitKey]) {
    if (raw === undefined || raw === null || raw === "") continue;
    const validated = validatedIdentity(raw, WORKSPACE_TARGET_LIMIT, "workspace identity", { required: true });
    const canonical = validated.startsWith(WORKSPACE_KEY_PREFIX) || validated.startsWith(WORKSPACE_DIR_PREFIX);
    principals.push(canonical
      ? normalizeWorkspaceTarget(validated, "workspace identity")
      : lookupWorkspaceAlias(maps.aliases, validated) || normalizeWorkspaceTarget(validated, "workspace identity"));
  }
  if (bindings?.canonicalDir) {
    principals.push(maps.paths.get(bindings.canonicalDir) || `workspace-dir:v1:${bindings.canonicalDir}`);
  }
  const unique = [...new Set(principals)];
  if (unique.length > 1) throw new Error("conflicting workspace identity");
  return unique[0] || "";
}

/**
 * Readable, path-free labels for the shared workspace pools an alias snapshot
 * describes. The dashboard counts shared cards per pool key (`w-<hash>`),
 * which tells an operator nothing; this maps each key to the alias that names
 * it (`main`) and each pre-alias directory identity of the same workspace to
 * `<alias>.dir`. Labels satisfy the public id contract and never carry a path.
 *
 * @param {object} snapshot Normalized workspace alias snapshot.
 * @returns {Array<{poolKey: string, label: string, identity: string}>}
 */
export function describeWorkspacePoolLabels(snapshot = EMPTY_WORKSPACE_ALIASES) {
  const normalized = normalizeAndFreezeWorkspaceAliases(snapshot);
  const labelByKey = new Map();
  for (const entry of normalized.aliases) {
    const current = labelByKey.get(entry.workspaceKey);
    if (!current || entry.alias.length < current.length || (entry.alias.length === current.length && entry.alias < current)) {
      labelByKey.set(entry.workspaceKey, entry.alias);
    }
  }
  const out = [];
  const seen = new Set();
  const push = (identity, label) => {
    if (!/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/.test(label)) return;
    const poolKey = workspacePoolKey(identity);
    if (seen.has(poolKey)) return;
    seen.add(poolKey);
    out.push(Object.freeze({ poolKey, label, identity }));
  };
  for (const [identity, label] of labelByKey) push(identity, label);
  for (const entry of normalized.paths) {
    const label = labelByKey.get(entry.workspaceKey);
    if (label) push(`${WORKSPACE_DIR_PREFIX}${entry.path}`, `${label}.dir`);
  }
  return Object.freeze(out);
}

/**
 * Readable, id-free labels for the shared user pools the host configuration
 * implies. A user principal hashes channel, account and user id; the config
 * names the allowed direct-message users per channel account (`allowFrom`)
 * and binds accounts to agents, so each such user has a predictable pool.
 * The label names the agent, channel and account (`main.telegram.default`),
 * numbered when an account admits several users; the user id itself never
 * appears. Ambiguous or wildcard bindings yield the channel and account only.
 *
 * @param {object} hostConfig Host configuration with `channels` and `bindings`.
 * @returns {Array<{poolKey: string, label: string}>}
 */
/**
 * Agents people reach through a channel are the primary agents (Bernd,
 * Bernhardine, Heisenberg); subagents never are. Sorted, unique.
 */
export function describePrimaryAgentIds(hostConfig = {}) {
  return Object.freeze([...channelAgentIds(hostConfig)].toSorted((left, right) => left.localeCompare(right)));
}

export function describeUserPoolLabels(hostConfig = {}) {
  const out = [];
  const seen = new Set();
  const agentFor = (channel, accountId) => {
    const agents = new Set();
    for (const binding of Array.isArray(hostConfig?.bindings) ? hostConfig.bindings : []) {
      if (binding?.match?.channel !== channel) continue;
      const account = binding?.match?.accountId;
      if (account === accountId && typeof binding?.agentId === "string" && binding.agentId) agents.add(configAgentId(binding.agentId));
    }
    return agents.size === 1 ? [...agents][0] : "";
  };
  for (const [channel, channelCfg] of Object.entries(hostConfig?.channels || {})) {
    if (!channelCfg || typeof channelCfg !== "object") continue;
    for (const [accountId, accountCfg] of Object.entries(channelCfg.accounts || {})) {
      const allowed = Array.isArray(accountCfg?.allowFrom) ? accountCfg.allowFrom : [];
      const users = allowed
        .map((value) => (typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value))
        .filter((value) => typeof value === "string" && /^[A-Za-z0-9_.:@-]{1,128}$/.test(value));
      if (users.length === 0) continue;
      const agentId = agentFor(channel, accountId);
      const base = [agentId, channel, accountId].filter(Boolean).join(".");
      users.forEach((userId, index) => {
        let ctx;
        try {
          ctx = resolveMemoryRequestContext({ agentId: agentId || "default", channel, accountId, userId, chatId: userId });
        } catch {
          return;
        }
        if (!ctx.userPrincipal) return;
        const label = users.length > 1 ? `${base}.${index + 1}` : base;
        if (!/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/.test(label)) return;
        const poolKey = userPoolKey(ctx.userPrincipal);
        if (seen.has(poolKey)) return;
        seen.add(poolKey);
        out.push(Object.freeze({ poolKey, label }));
      });
    }
  }
  return Object.freeze(out);
}

/**
 * The directory of this agent may be the one that cannot be resolved just now,
 * under another spelling. Its rows must not get a second identity meanwhile.
 * While the missing entry names no agent, that holds for every agent that is
 * not known to belong to another, present entry.
 */
function assertOwnWorkspaceAvailable(agentId, canonicalDir, snapshot) {
  if (!canonicalDir || snapshot.paths.some((entry) => entry.path === canonicalDir)) return;
  const missing = snapshot.paths.filter((entry) => entry.unavailable);
  if (missing.length === 0) return;
  const own = lookupWorkspaceAlias(workspaceMaps(snapshot).aliases, agentId);
  if (own && missing.some((entry) => entry.workspaceKey === own)) throw workspaceUnavailable();
  const placed = own && snapshot.paths.some((entry) => entry.workspaceKey === own);
  if (!placed && missing.some((entry) => entry.agentless)) throw workspaceUnavailable();
}

/** Build the immutable memory request context used by ACL and storage. */
export function resolveMemoryRequestContext(commandCtx, {
  requireWorkspace = false,
  requireUser = false,
  workspaceAliases = EMPTY_WORKSPACE_ALIASES,
} = {}) {
  const normalizedWorkspaceAliases = normalizeAndFreezeWorkspaceAliases(workspaceAliases);
  const rawAgentId = validatedIdentity(commandCtx?.agentId, INPUT_LIMITS.AGENT_ID, "agentId", { required: true });
  const agentId = safeAgentId(rawAgentId);
  const explicitId = validatedIdentity(commandCtx?.workspaceId, WORKSPACE_TARGET_LIMIT, "workspaceId");
  const explicitKey = validatedIdentity(commandCtx?.workspaceKey, WORKSPACE_TARGET_LIMIT, "workspaceKey");
  const canonicalDir = commandCtx?.workspaceDir ? normalizeWorkspacePath(commandCtx.workspaceDir) : "";
  assertOwnWorkspaceAvailable(rawAgentId, canonicalDir, normalizedWorkspaceAliases);
  const workspaceIdentity = resolveCanonicalWorkspacePrincipal(
    { explicitId, explicitKey, canonicalDir },
    normalizedWorkspaceAliases,
  );
  const userId = validatedIdentity(extractRawIdentity(commandCtx, "user"), INPUT_LIMITS.USER_ID, "userId", { allowNumber: true });
  const channel = validatedIdentity(commandCtx?.channel ?? commandCtx?.provider, INPUT_LIMITS.CHANNEL_ID, "channel");
  const accountId = validatedIdentity(commandCtx?.accountId ?? commandCtx?.account_id, INPUT_LIMITS.ACCOUNT_ID, "accountId");
  const userPrincipal = userId && channel && accountId
    ? `user:v1:${stableIdentityHash(JSON.stringify([channel, accountId, userId]))}`
    : "";
  if (requireWorkspace && !workspaceIdentity) throw new Error("memory context requires a bound workspace");
  if (requireUser && !userPrincipal) throw new Error("memory context requires a channel/account-bound authenticated user");
  return Object.freeze({
    agentId,
    workspaceId: workspaceIdentity,
    workspaceIdentity,
    userId,
    userPrincipal,
    channel,
    accountId,
    chatId: validatedIdentity(extractRawIdentity(commandCtx, "chat"), INPUT_LIMITS.CHAT_ID, "chatId", { allowNumber: true }),
    conversationPrincipal: validatedIdentity(commandCtx?.conversationPrincipal, INPUT_LIMITS.PRINCIPAL, "conversationPrincipal"),
    chatKind: normalizeChatKind(commandCtx?.chatKind),
    ...(commandCtx?.threadId ? { threadId: validatedIdentity(commandCtx.threadId, INPUT_LIMITS.THREAD_ID, "threadId", { allowNumber: true }) } : {}),
    sessionKey: validatedIdentity(commandCtx?.sessionKey, INPUT_LIMITS.SESSION_KEY, "sessionKey"),
    sessionId: validatedIdentity(commandCtx?.sessionId, INPUT_LIMITS.SESSION_ID, "sessionId"),
    workspaceDir: canonicalDir,
    workspaceAliases: normalizedWorkspaceAliases,
  });
}

function resolveRoutingCapability(module) {
  return module?.default && typeof module.default === "object" ? { ...module.default, ...module } : module;
}

function validateRoutingCapability(module) {
  const capability = resolveRoutingCapability(module);
  if (!capability || ROUTING_EXPORTS.some((name) => typeof capability[name] !== "function")) {
    throw new Error("OpenClaw routing capability is missing required public exports");
  }
  return Object.freeze(Object.fromEntries(ROUTING_EXPORTS.map((name) => [name, capability[name]])));
}

function validateIncognitoSessionClassifier(module) {
  const capability = resolveRoutingCapability(module);
  if (!capability || typeof capability.isIncognitoSessionKey !== "function") {
    throw new Error("OpenClaw routing capability is missing the public incognito session classifier");
  }
  return capability.isIncognitoSessionKey;
}

/** Routing is a host capability (HostServices.routing, contract 1.3.0); without one there is none. */
async function missingHostRouting() {
  throw new Error("host routing capability not provided");
}

/** Create a memoized lazy loader for the public OpenClaw routing SDK. */
export function createHostRoutingLoader({ importRouting = missingHostRouting, logger = null } = {}) {
  let loadPromise = null;
  return async function loadHostRouting() {
    if (!loadPromise) {
      loadPromise = Promise.resolve()
        .then(importRouting)
        .then(validateRoutingCapability)
        .catch((error) => {
          safeWarn(logger, "memory-request-context.routing", error);
          throw error;
        });
    }
    return loadPromise;
  };
}

/**
 * Create a memoized classifier backed by OpenClaw's public routing SDK.
 * @param {{importRouting?: () => Promise<object>, logger?: object|null}} [options] Host import and logger dependencies.
 * @returns {(sessionKey: string) => Promise<boolean>} Incognito session classifier.
 */
export function createHostIncognitoSessionClassifier({
  importRouting = missingHostRouting,
  logger = null,
} = {}) {
  let loadPromise = null;
  return async function classifyHostIncognitoSession(sessionKey) {
    if (!loadPromise) {
      // Do not cache the rejection: a failed load would otherwise keep every
      // later turn unclassifiable, which fails closed and disables durable
      // capture for the whole gateway lifetime. Clear it so a retry can heal.
      const attempt = Promise.resolve()
        .then(importRouting)
        .then(validateIncognitoSessionClassifier)
        .catch((error) => {
          if (loadPromise === attempt) loadPromise = null;
          safeWarn(logger, "memory-request-context.incognito-routing", error);
          throw error;
        });
      loadPromise = attempt;
    }
    const classify = await loadPromise;
    const result = classify(sessionKey);
    if (typeof result !== "boolean") {
      throw new Error("OpenClaw incognito session classifier returned a non-boolean result");
    }
    return result;
  };
}

/** The workspace id of a configured entry, as written. */
export const workspaceEntryKey = (value) =>
  value.workspaceKey ?? value.workspace_id ?? value.workspaceId ?? value.id ?? value.key ?? value.name;

/** Every folder a configured entry names, as written. */
export const workspaceEntryPaths = (value) => [
  value.path, value.workspacePath, value.workspaceDir, value.vaultPath, value.dir, value.workspace,
  ...(Array.isArray(value.paths) ? value.paths : []),
].filter(Boolean);

/**
 * Folders that several agents have as their vault, each under a workspace id
 * of its own. Such a folder says nothing about whose workspace it is, so
 * neither it nor its name may stand for one of them. Any other disagreement
 * about a folder is left to the conflict check: an entry without an agent, one
 * agent with two ids, or a folder that is more than the vault of an entry.
 * @param {unknown} workspaces `obsidianBridge.workspaces`.
 * @returns {Map<string, string[]>} Canonical folder and the workspace ids that name it.
 */
export function sharedVaults(workspaces) {
  const uses = new Map();
  for (const entry of Array.isArray(workspaces) ? workspaces.flat(Infinity) : []) {
    if (!entry || typeof entry !== "object") continue;
    const vault = canonicalPath(workspaceEntryPath(entry));
    const agent = workspaceEntryAgent(entry);
    const key = workspaceEntryKey(entry);
    for (const path of new Set(workspaceEntryPaths(entry).map(canonicalPath))) {
      if (!path) continue;
      const use = uses.get(path) ?? { agents: new Map(), keys: new Set(), clear: true };
      uses.set(path, use);
      try {
        const target = key ? normalizeWorkspaceTarget(key) : "";
        if (target) use.keys.add(target);
        if (path !== vault || !/[a-z0-9_]/i.test(agent) || (use.agents.get(agent) ?? target) !== target) use.clear = false;
        use.agents.set(agent, target);
      } catch {
        use.clear = false; // building the aliases reports the invalid id
      }
    }
  }
  return new Map([...uses].filter(([, use]) => use.clear && use.keys.size > 1).map(([path, use]) => [path, [...use.keys]]));
}

/**
 * @param {unknown} workspaces `obsidianBridge.workspaces`.
 * @returns {(path: unknown) => boolean} Whether a configured path is one of {@link sharedVaults}.
 */
export function sharedVaultTest(workspaces) {
  const shared = sharedVaults(workspaces);
  return (path) => shared.size > 0 && shared.has(canonicalPath(path));
}

function collectRawWorkspaceEntries(cfg) {
  const agents = [];
  const entries = [];
  const visit = (value, isSharedVault = () => false) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, isSharedVault);
      return;
    }
    if (!value || typeof value !== "object") return;
    const key = workspaceEntryKey(value);
    if (key) {
      for (const rawPath of workspaceEntryPaths(value)) {
        const path = typeof rawPath === "string" ? expandHome(rawPath) : rawPath;
        if (!path || isSharedVault(path)) continue;
        entries.push({ type: "path", value: path, key });
        const pathAlias = typeof path === "string" && path.trim() ? basename(path.trim()) : "";
        if (pathAlias) entries.push({ type: "alias", value: pathAlias, key });
      }
      for (const agent of [value.agent_id, value.agentId, value.agent].filter(Boolean)) {
        agents.push([agent, key]);
        // An agent named in two entries gets no alias, but both entries stay its own.
        entries.push({ type: "agent", key });
      }
      for (const alias of [
        value.alias, value.label,
        value.workspace_id, value.workspaceId, value.id, value.name,
        ...(Array.isArray(value.aliases) ? value.aliases : []),
        ...(Array.isArray(value.legacyKeys) ? value.legacyKeys : []),
      ].filter(Boolean)) {
        entries.push({ type: "alias", value: alias, key });
      }
    }
  };
  visit(cfg?.obsidianBridge?.workspaces, sharedVaultTest(cfg?.obsidianBridge?.workspaces));
  visit(cfg?.neo?.workspaces);
  for (const [value, key] of uniqueWorkspaceAgentAliases(agents)) entries.push({ type: "alias", value, key });
  const addAliasSource = (source) => {
    if (Array.isArray(source)) {
      for (const entry of source) {
        if (!entry || typeof entry !== "object") continue;
        const key = entry.workspaceKey ?? entry.workspace_id ?? entry.workspaceId ?? entry.target ?? entry.id;
        for (const alias of [entry.alias, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].filter(Boolean)) {
          entries.push({ type: "alias", value: alias, key });
        }
      }
      return;
    }
    for (const [alias, key] of Object.entries(source || {})) entries.push({ type: "alias", value: alias, key });
  };
  addAliasSource(cfg?.workspaceAliases);
  addAliasSource(cfg?.neo?.workspaceAliases);
  return entries;
}

/** Build a conflict-checked trusted workspace snapshot once at registration. */
export function buildMemoryWorkspaceAliases(cfg = {}, precomputedNeoAliases = EMPTY_WORKSPACE_ALIASES) {
  const paths = [];
  const aliases = [];
  const named = new Set();
  for (const entry of collectRawWorkspaceEntries(cfg)) {
    if (entry.type === "agent") named.add(normalizeWorkspaceTarget(entry.key));
    else if (entry.type === "path") paths.push({ path: entry.value, workspaceKey: entry.key });
    else aliases.push({ alias: entry.value, workspaceKey: entry.key });
  }
  for (const entry of precomputedNeoAliases?.paths || []) paths.push(entry);
  for (const entry of precomputedNeoAliases?.aliases || []) aliases.push(entry);
  return normalizeAndFreezeWorkspaceAliases({
    paths: paths.map(entry => ({ ...entry, agentless: !named.has(normalizeWorkspaceTarget(entry.workspaceKey)) })), aliases,
  });
}

function normalizeProvider(value, routingCapability) {
  const raw = validatedIdentity(value, INPUT_LIMITS.CHANNEL_ID, "channel");
  if (!raw) return "";
  const provider = routingCapability.normalizeMessageChannel(raw);
  if (!provider) return "";
  const normalized = validatedIdentity(provider, INPUT_LIMITS.CHANNEL_ID, "channel", { required: true });
  if (!SUPPORTED_ROUTE_PROVIDERS.has(normalized)) throw new Error("unsupported conversation provider");
  return normalized;
}

function normalizeAccount(value, routingCapability) {
  const raw = validatedIdentity(value, INPUT_LIMITS.ACCOUNT_ID, "accountId");
  if (!raw) return "";
  const account = routingCapability.normalizeOptionalAccountId(raw);
  return account ? validatedIdentity(account, INPUT_LIMITS.ACCOUNT_ID, "accountId", { required: true }) : "";
}

function checkedRouteFields(route) {
  return {
    ...route,
    peerId: validatedIdentity(route.peerId, INPUT_LIMITS.CHAT_ID, "chatId", { required: true, allowNumber: true }),
    threadId: validatedIdentity(route.threadId, INPUT_LIMITS.THREAD_ID, "threadId", { required: Boolean(route.threadId), allowNumber: true }),
  };
}

function checkedTarget(value, provider, capability, source = "command") {
  if (!value) return null;
  const raw = validatedIdentity(value, INPUT_LIMITS.SESSION_KEY, "conversation target", { required: true });
  const target = parseDeliveryRoute(raw, { provider, source, strict: true, normalize: name => normalizeProvider(name, capability) });
  if (!target) throw new Error("unsupported conversation target grammar");
  const checked = checkedRouteFields(target);
  if (checked.provider === "telegram" && checked.peerKind === "direct" && /^-\d+$/.test(checked.peerId)) {
    throw new Error("invalid Telegram direct peer");
  }
  return checked;
}

function assertSamePeerKind(label, entries) {
  const explicitValues = [];
  let hasInferredNonDirect = false;
  for (const entry of entries) {
    if (!entry) continue;
    if (typeof entry === "string") {
      if (entry) explicitValues.push(entry);
    } else if (entry.inferredNonDirect) {
      hasInferredNonDirect = true;
    } else if (entry.peerKind) {
      explicitValues.push(entry.peerKind);
    }
  }
  const explicit = assertSame(label, explicitValues);
  if (hasInferredNonDirect) {
    if (explicit === "direct") throw new Error(`conflicting ${label}`);
    return explicit || "group";
  }
  return explicit;
}

function parseSessionFacts(sessionKey, routingCapability) {
  const raw = validatedIdentity(sessionKey, INPUT_LIMITS.SESSION_KEY, "sessionKey", { required: true });
  const parsed = parseSessionRoute(raw, {
    parseAgentSessionKey: key => routingCapability.parseAgentSessionKey(key),
    parseThreadSessionSuffix: rest => routingCapability.parseThreadSessionSuffix(rest),
    normalizeMessageChannel: channel => normalizeProvider(channel, routingCapability),
    normalizeOptionalAccountId: account => normalizeAccount(account, routingCapability),
  });
  if (!parsed) throw new Error("unsupported canonical session route grammar");
  const agentId = safeAgentId(validatedIdentity(parsed.agentId, INPUT_LIMITS.AGENT_ID, "session agentId", { required: true }));
  const route = parsed.peerKind ? checkedRouteFields(parsed) : null;
  return {
    agentId,
    rest: parsed.rest,
    sessionKey: "agent:" + agentId + ":" + parsed.rest,
    route,
    accountId: parsed.accountId,
    threadId: route?.threadId || validatedIdentity(parsed.threadId, INPUT_LIMITS.THREAD_ID, "threadId"),
  };
}

function assertSame(label, values) {
  const present = [...new Set(values.filter(Boolean))];
  if (present.length > 1) throw new Error(`conflicting ${label}`);
  return present[0] || "";
}

/** Decode and cross-check a host command route using only public SDK functions. */
export function resolveHostCommandRouteFacts(commandCtx, routingCapability) {
  const capability = validateRoutingCapability(routingCapability);
  const agentId = safeAgentId(validatedIdentity(commandCtx?.agentId, INPUT_LIMITS.AGENT_ID, "agentId", { required: true }));
  const session = parseSessionFacts(commandCtx?.sessionKey, capability);
  if (session.agentId !== agentId) throw new Error("conflicting command and session agentId");
  const channel = normalizeProvider(commandCtx?.channel, capability);
  const route = parseCommandRoute(channel, commandCtx?.from, commandCtx?.to);
  const from = route ? checkedRouteFields(route) : checkedTarget(commandCtx?.from, channel, capability);
  const rawTo = route || (typeof commandCtx?.to === "string" && /^slash:/i.test(commandCtx.to)) ? null : commandCtx?.to;
  const to = rawTo ? checkedTarget(rawTo, channel, capability) : null;
  if (!from) throw new Error("unsupported or missing inbound conversation route");
  const provider = assertSame("conversation provider", [channel, from.provider, to?.provider, session.route?.provider]);
  const peerKind = assertSamePeerKind("conversation peer kind", [from, to, session.route?.peerKind]);
  const parentPeerId = validatedIdentity(commandCtx?.threadParentId, INPUT_LIMITS.CHAT_ID, "threadParentId", { allowNumber: true });
  const sessionPeerId = route && session.route && samePeer(session.route.peerId, from.peerId) ? from.peerId : session.route?.peerId;
  const routePeerId = assertSame("conversation peer", [from.peerId, to?.peerId, sessionPeerId, parentPeerId]);
  if (provider === "telegram" && peerKind === "direct" && /^-\d+$/.test(routePeerId)) {
    throw new Error("invalid Telegram direct peer");
  }
  const explicitThreadId = validatedIdentity(commandCtx?.messageThreadId, INPUT_LIMITS.THREAD_ID, "threadId", { allowNumber: true });
  const sessionThreadId = canonicalTelegramDirectThread(provider, peerKind, routePeerId, session.threadId, "conversation thread");
  const threadId = assertSame("conversation thread", [explicitThreadId, from.threadId, to?.threadId, sessionThreadId]);
  const accountId = assertSame("conversation account", [
    normalizeAccount(commandCtx?.accountId, capability),
    session.accountId,
  ]);
  return Object.freeze({
    agentId,
    sessionKey: session.sessionKey,
    channel: provider,
    accountId,
    peerKind,
    parentPeerId: parentPeerId || routePeerId,
    conversationId: threadId || routePeerId,
    threadId,
    chatKind: peerKind === "direct" ? "private" : "group",
  });
}

function conversationPrincipalFor(facts, sessionId) {
  const present = Boolean(sessionId);
  const payload = [
    "plur1bus-confirmation", 1, facts.agentId, facts.sessionKey,
    ["sessionId", present, sessionId || ""], facts.channel, facts.accountId,
    facts.peerKind, facts.parentPeerId, facts.conversationId,
    ["threadId", Boolean(facts.threadId), facts.threadId || ""],
  ];
  return `conversation:v1:${stableIdentityHash(JSON.stringify(payload))}`;
}

/** Resolve an official PluginCommandContext into a canonical memory context. */
export async function resolveHostCommandMemoryContext(commandCtx, {
  resolveAgentWorkspaceDir,
  workspaceAliases = EMPTY_WORKSPACE_ALIASES,
  routingLoader = createHostRoutingLoader(),
  requireWorkspace = false,
  requireUser = false,
  requireConversation = false,
  resolveSessionEntry = null,
} = {}) {
  const routingCapability = await routingLoader();
  const facts = resolveHostCommandRouteFacts(commandCtx, routingCapability);
  let binding = null;
  if (typeof commandCtx?.getCurrentConversationBinding === "function") binding = await commandCtx.getCurrentConversationBinding();
  if (binding) {
    const bindingChannel = normalizeProvider(binding.channel, routingCapability);
    const bindingAccount = normalizeAccount(binding.accountId, routingCapability);
    const bindingConversation = validatedIdentity(binding.conversationId, INPUT_LIMITS.CHAT_ID, "binding conversationId", { required: true, allowNumber: true });
    const bindingParent = validatedIdentity(binding.parentConversationId, INPUT_LIMITS.CHAT_ID, "binding parentConversationId", { allowNumber: true });
    const bindingThread = validatedIdentity(binding.threadId, INPUT_LIMITS.THREAD_ID, "binding threadId", { allowNumber: true });
    if (!bindingChannel || !bindingAccount) throw new Error("incomplete conversation binding");
    assertSame("binding channel", [facts.channel, bindingChannel]);
    assertSame("binding account", [facts.accountId, bindingAccount]);
    assertSame("binding conversation", [facts.conversationId, bindingConversation]);
    assertSame("binding parent conversation", [facts.parentPeerId, bindingParent]);
    assertSame("binding thread", [facts.threadId, bindingThread]);
  }
  if (requireConversation && (!facts.channel || !facts.accountId || !facts.parentPeerId || !facts.conversationId)) {
    throw new Error("memory context requires a verified conversation");
  }
  if (typeof resolveAgentWorkspaceDir !== "function") throw new Error("resolveAgentWorkspaceDir capability is required");
  const workspaceDir = await resolveAgentWorkspaceDir(commandCtx?.config, facts.agentId);
  // Only a sessionId the host has persisted is conversation identity. The
  // Telegram command path hands over `entry?.sessionId || randomUUID()`: while
  // a chat has no persisted session, every command carries a fresh random id.
  // A two-step confirmation is two commands, so binding that value made the
  // conversation principal differ between prepare and confirm and confirm
  // answered binding_mismatch. When a session lookup is wired, use what the
  // store holds and treat an absent entry as "no session"; without a lookup,
  // keep trusting the call, which is what hosts and suites without a store
  // rely on -- and what keeps a genuinely wrong session refused.
  // The lookup answers { available, entry }. "Capability missing" and "entry
  // missing" are different situations: a host without a session store keeps
  // today's behaviour, a host whose store has no entry for this chat is exactly
  // the case where the call's sessionId is a per-command random.
  let sessionId = validatedIdentity(commandCtx?.sessionId, INPUT_LIMITS.SESSION_ID, "sessionId");
  if (typeof resolveSessionEntry === "function") {
    const lookup = await resolveSessionEntry({ agentId: facts.agentId, sessionKey: facts.sessionKey });
    if (lookup?.available === true) {
      sessionId = validatedIdentity(lookup.entry?.sessionId, INPUT_LIMITS.SESSION_ID, "persisted sessionId");
    }
  }
  return resolveMemoryRequestContext({
    agentId: facts.agentId,
    workspaceDir,
    senderId: commandCtx?.senderId,
    channel: facts.channel,
    accountId: facts.accountId,
    chatId: facts.parentPeerId,
    chatKind: facts.chatKind,
    threadId: facts.threadId,
    sessionKey: facts.sessionKey,
    sessionId,
    conversationPrincipal: facts.channel && facts.accountId
      ? conversationPrincipalFor(facts, sessionId)
      : "",
  }, { workspaceAliases, requireWorkspace, requireUser });
}

/**
 * Describe the top-level direct conversation a canonical session key names, or
 * null when the key is not a provider-bound direct chat without a topic/thread
 * suffix (main, heartbeat, cron, group, or threaded/topic routes). Only public
 * routing functions are used; nothing is guessed.
 */
export function describeDirectSessionRoute(sessionKey, routingCapability) {
  const capability = validateRoutingCapability(routingCapability);
  let facts;
  try {
    facts = parseSessionFacts(sessionKey, capability);
  } catch {
    return null;
  }
  const route = facts.route;
  if (!route || route.peerKind !== "direct" || !route.provider || !facts.accountId || !route.peerId || facts.threadId) return null;
  return Object.freeze({
    agentId: facts.agentId,
    sessionKey: facts.sessionKey,
    channel: route.provider,
    accountId: facts.accountId,
    peerId: route.peerId,
  });
}

/**
 * Resolve the memory context an operator names by session key. A direct chat
 * session yields the same identity-bound context the chat command path
 * builds for that conversation (user, channel, account, conversation
 * principal), so identity-bound steps such as the vault confirmation can be
 * driven from the CLI for exactly that conversation. Any other session kind
 * yields the plain agent/workspace context it always did.
 */
export async function resolveSessionOwnerMemoryContext({
  sessionKey,
  agentId: suppliedAgentId,
  config,
  routingLoader = createHostRoutingLoader(),
  resolveAgentWorkspaceDir,
  workspaceAliases = EMPTY_WORKSPACE_ALIASES,
  resolveSessionEntry = null,
  requireWorkspace = true,
} = {}) {
  const routingCapability = await routingLoader();
  const direct = describeDirectSessionRoute(sessionKey, routingCapability);
  if (direct) {
    return resolveHostCommandMemoryContext({
      agentId: direct.agentId,
      sessionKey: direct.sessionKey,
      channel: direct.channel,
      accountId: direct.accountId,
      from: `${direct.channel}:${direct.peerId}`,
      senderId: direct.peerId,
      config,
    }, {
      resolveAgentWorkspaceDir,
      workspaceAliases,
      routingLoader: async () => routingCapability,
      requireWorkspace,
      resolveSessionEntry,
    });
  }
  const parsed = routingCapability.parseAgentSessionKey(sessionKey);
  const agentId = safeAgentId(parsed?.agentId || suppliedAgentId || "");
  if (typeof resolveAgentWorkspaceDir !== "function") throw new Error("resolveAgentWorkspaceDir capability is required");
  const workspaceDir = await resolveAgentWorkspaceDir(config, agentId);
  return resolveMemoryRequestContext({ agentId, sessionKey, workspaceDir }, { requireWorkspace, workspaceAliases });
}

/** Resolve trusted agent-tool identity fields into the same frozen contract. */
export function resolveToolMemoryRequestContext(toolCtx, options = {}) {
  const delivery = toolCtx?.deliveryContext && typeof toolCtx.deliveryContext === "object" ? toolCtx.deliveryContext : {};
  const provider = assertSame("provider", [toolCtx?.messageChannel, delivery.channel]);
  const target = parseDeliveryRoute(delivery.to, { provider, source: "delivery" });
  const chatId = assertSame("chatId", [toolCtx?.chatId, delivery.chatId, target?.peerId].map(value =>
    validatedIdentity(value, INPUT_LIMITS.CHAT_ID, "chatId", { allowNumber: true })));
  const sessionKey = toolCtx?.sessionKey;
  const restricted = unresolvedChatRoute(sessionKey) && unresolvedChatRoute(sessionKey.replace(/:heartbeat$/i, ""));
  return resolveMemoryRequestContext({
    agentId: toolCtx?.agentId,
    workspaceDir: toolCtx?.workspaceDir,
    sessionKey: toolCtx?.sessionKey,
    userId: toolCtx?.requesterSenderId,
    channel: toolCtx?.messageChannel,
    accountId: toolCtx?.agentAccountId,
    chatId,
    chatKind: restricted ? "group" : toolCtx?.chatKind,
  }, options);
}

function deepFreezeTopology(providers) {
  const frozenProviders = {};
  for (const [provider, data] of Object.entries(providers)) {
    frozenProviders[provider] = Object.freeze({ accounts: Object.freeze([...data.accounts].sort()), ambiguous: data.ambiguous });
  }
  return Object.freeze({ providers: Object.freeze(frozenProviders) });
}

/** Build a conservative account snapshot; implicit default always exists. */
export function buildMemoryAccountTopology(cfg = {}) {
  const providers = {};
  for (const [provider, channelCfg] of Object.entries(cfg?.channels || {})) {
    if (!channelCfg || typeof channelCfg !== "object") continue;
    const accounts = new Set(["default"]);
    let ambiguous = false;
    for (const account of Object.keys(channelCfg.accounts || {})) accounts.add(account);
    if (channelCfg.defaultAccount) accounts.add(String(channelCfg.defaultAccount));
    for (const binding of cfg?.bindings || []) {
      if (binding?.match?.channel !== provider) continue;
      const account = binding?.match?.accountId;
      if (!account || account === "*") ambiguous = true;
      else accounts.add(String(account));
    }
    if (accounts.size !== 1) ambiguous = true;
    providers[provider] = { accounts, ambiguous };
  }
  return deepFreezeTopology(providers);
}

function rawString(event, names, limit, label) {
  const values = [];
  for (const name of names) {
    const value = event?.[name];
    if (value !== undefined && value !== null && value !== "") {
      values.push(validatedIdentity(value, limit, label, { allowNumber: ["senderId", "chatId", "threadId"].includes(label) }));
    }
  }
  return assertSame(label, values);
}

function strictPresentAliases(entries, normalize, label) {
  const values = [];
  for (const [container, key] of entries) {
    if (!container || !Object.prototype.hasOwnProperty.call(container, key)) continue;
    if (container[key] === undefined || container[key] === null) continue;
    const value = normalize(container[key]);
    if (!value) throw new Error(`empty ${label}`);
    values.push(value);
  }
  return assertSame(label, values);
}

function dispatchBodyForCommandCheck(raw) {
  for (const key of ["CommandBody", "BodyForCommands", "BodyForAgent", "Body", "RawBody", "Transcript"]) {
    const value = raw?.[key];
    if (typeof value === "string" && value.trim()) return value.slice(0, COMMAND_BODY_LIMIT).trimStart();
  }
  return "";
}

export const SHARED_TURN_ROUTES_KEY = "plur1bus.memoryTurnRoutes.v1";

/**
 * 7.12.36: Ein Register je Prozess statt je Plugin-Instanz. Der Host legt je
 * Agenten-Lauf eine neue Instanz an; Dispatch-Beobachtung (Gateway-Instanz)
 * und Prompt-Hook (Lauf-Instanz) muessen dasselbe Register sehen.
 * @param {object} options wie createMemoryTurnRouteRegistry; nur der erste Aufruf im Prozess wirkt.
 */
export function getSharedMemoryTurnRouteRegistry(options = {}) {
  return getProcessSingleton(SHARED_TURN_ROUTES_KEY, () => createMemoryTurnRouteRegistry(options));
}

/** Create a bounded, TTL-protected join registry for reply dispatch and prompt hooks. */
export function createMemoryTurnRouteRegistry({
  routingCapability,
  maxPending = 1000,
  maxClaimed = 1000,
  maxTainted = 1000,
  ttlMs = 60_000,
  now = Date.now,
  logger = null,
} = {}) {
  for (const [name, value] of Object.entries({ maxPending, maxClaimed, maxTainted, ttlMs })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer`);
  }
  if (typeof now !== "function") throw new Error("now must be a function");
  const capability = validateRoutingCapability(routingCapability);
  const pending = [];
  const runIndex = new Map();
  const claimed = new Map();
  const retiredRuns = new Map();
  const tainted = new Map();
  // 7.26.0: which plugin registrations (owners) hold a ticket. The registry is
  // shared by every registration in the process (7.12.36), so a registration
  // that retires must give up its own entries only; clear() stays the
  // process-wide reset. A ticket without owners (observed without an owner
  // view) belongs to nobody and is only ever removed by TTL or clear().
  const ticketOwners = new WeakMap();
  let sequence = 0;
  let globalTaintUntil = 0;

  const removeSessionState = (sessionKey, { removeClaims = true } = {}) => {
    for (let index = pending.length - 1; index >= 0; index--) {
      if (pending[index].sessionKey !== sessionKey) continue;
      const [removed] = pending.splice(index, 1);
      if (removed.runId) runIndex.delete(removed.runId);
    }
    for (const [runId, ticket] of runIndex) if (ticket.sessionKey === sessionKey) runIndex.delete(runId);
    if (removeClaims) {
      for (const [runId, ticket] of claimed) if (ticket.sessionKey === sessionKey) claimed.delete(runId);
      for (const [runId, ticket] of retiredRuns) if (ticket.sessionKey === sessionKey) retiredRuns.delete(runId);
    }
  };
  const taintAndClearSession = (sessionKey) => {
    if (!sessionKey) return;
    removeSessionState(sessionKey);
    const expiry = now() + ttlMs;
    if (!tainted.has(sessionKey) && tainted.size >= maxTainted) {
      globalTaintUntil = Math.max(globalTaintUntil, expiry);
      pending.splice(0);
      runIndex.clear();
      claimed.clear();
      return;
    }
    tainted.set(sessionKey, expiry);
  };
  const ticketIdentity = (ticket) => JSON.stringify({
    runId: ticket.runId,
    agentId: ticket.agentId,
    sessionKey: ticket.sessionKey,
    provider: ticket.provider,
    accountId: ticket.accountId,
    chatId: ticket.chatId,
    peerKind: ticket.peerKind,
    threadId: ticket.threadId,
    senderProof: ticket.senderProof,
  });
  const retireClaimedRun = (runId, ticket) => {
    claimed.delete(runId);
    const tombstone = Object.freeze({ sessionKey: ticket.sessionKey, expiresAt: now() + ttlMs });
    if (!retiredRuns.has(runId) && retiredRuns.size >= maxClaimed) {
      globalTaintUntil = Math.max(
        globalTaintUntil,
        tombstone.expiresAt,
        ...[...retiredRuns.values()].map((record) => record.expiresAt),
      );
      pending.splice(0);
      runIndex.clear();
      claimed.clear();
      retiredRuns.clear();
      return false;
    }
    retiredRuns.set(runId, tombstone);
    return true;
  };
  const prune = () => {
    const current = now();
    if (!(globalTaintUntil > current)) globalTaintUntil = 0;
    for (const [key, expiry] of tainted) if (!(expiry > current)) tainted.delete(key);
    for (const [runId, ticket] of retiredRuns) if (!(ticket.expiresAt > current)) retiredRuns.delete(runId);
    // 7.12.39: Ein abgelaufenes, nie beanspruchtes Ticket wird still verworfen
    // statt die Session zu sperren. Entsteht regulaer, wenn eine zweite
    // Nachricht waehrend eines laufenden Turns eintrifft: der Host baut dafuer
    // keinen eigenen Prompt, das Ticket bleibt liegen. Der Taint bei Ablauf
    // schuetzte nichts (ein abgelaufenes Ticket ist ohnehin nie beanspruchbar,
    // `ticket_expired`), sperrte aber die naechsten Turns fuer weitere ttlMs
    // ohne user-Scope (Bernd 10.09.2026 19:32/19:33). Reihenfolge- und
    // Identitaetskonflikte tainten weiterhin.
    for (let index = pending.length - 1; index >= 0; index--) {
      const ticket = pending[index];
      if (ticket.expiresAt > current) continue;
      pending.splice(index, 1);
      if (ticket.runId) runIndex.delete(ticket.runId);
      noteOutcome(ticket.sessionKey, "observe", "expired_unclaimed");
    }
    for (const [runId, ticket] of [...claimed]) {
      if (!(ticket.expiresAt > current) && !retireClaimedRun(runId, ticket)) return;
    }
  };
  const evictPending = () => {
    while (pending.length > maxPending) {
      taintAndClearSession(pending[0].sessionKey);
    }
  };
  const evictClaimed = () => {
    while (claimed.size > maxClaimed) {
      const [runId, ticket] = claimed.entries().next().value;
      if (!retireClaimedRun(runId, ticket)) return false;
    }
    return true;
  };

  // 7.12.33: letzter Ausgang je Session (Beobachtung und Anspruch), fuer die
  // Fallback-Warnung des Prompt-Hooks. Begrenzt wie die anderen Register.
  // 7.12.34: Beobachtung und Anspruch getrennt merken — der Anspruch
  // ueberschrieb sonst den Grund der Beobachtung (Bernd 10.09.2026 14:27:
  // `claim:no_ticket … pending=0`, ohne dass sichtbar war, warum kein Ticket
  // entstand).
  const outcomes = new Map();
  function noteOutcome(sessionKey, stage, reason) {
    const key = typeof sessionKey === "string" && sessionKey ? sessionKey : "?";
    const entry = outcomes.get(key) || {};
    entry[stage] = { reason: String(reason).slice(0, 80), at: now() };
    outcomes.delete(key);
    outcomes.set(key, entry);
    if (outcomes.size > maxPending) outcomes.delete(outcomes.keys().next().value);
  }
  function explain(sessionKey) {
    const entry = outcomes.get(String(sessionKey || ""));
    if (!entry) return "none";
    const parts = [];
    for (const stage of ["observe", "claim"]) {
      if (entry[stage]) parts.push(`${stage}:${entry[stage].reason}`);
    }
    return parts.join("|") || "none";
  }
  function lastObserve(sessionKey) {
    return outcomes.get(String(sessionKey || ""))?.observe?.reason || "";
  }

  const addOwner = (ticket, owner) => {
    if (owner === undefined || owner === null || !ticket) return;
    const set = ticketOwners.get(ticket);
    if (set) set.add(owner);
    else ticketOwners.set(ticket, new Set([owner]));
  };

  function observeReplyDispatch(event = {}, { owner } = {}) {
    prune();
    const raw = event?.ctx && typeof event.ctx === "object" ? event.ctx : event;
    // 7.12.33: jeder stille Ausstieg hinterlaesst einen Grund (explain()), den
    // der Prompt-Hook in seine Fallback-Warnung schreibt. Bis dahin war
    // `reason=ticket` nicht weiter aufloesbar (Bernd, 10.09.2026 13:30).
    const noteKey = [event?.sessionKey, raw?.SessionKey, raw?.sessionKey].find((value) => typeof value === "string" && value.trim()) || "";
    const skip = (reason) => { noteOutcome(noteKey, "observe", reason); return undefined; };
    if (event.isTailDispatch === true || raw.isTailDispatch === true || event.isTail === true || raw.tail === true) return skip("tail_dispatch");
    if (raw.CommandTurn !== undefined) {
      if (!raw.CommandTurn || typeof raw.CommandTurn !== "object") return skip("command_turn_invalid");
      if (raw.CommandTurn.kind !== "normal" || raw.CommandTurn.source !== "message") return skip(`command_turn:${raw.CommandTurn.kind}/${raw.CommandTurn.source}`);
      if (raw.CommandTurn.body !== undefined && raw.CommandTurn.body !== raw.CommandBody) return skip("command_turn_body_mismatch");
      if (raw.CommandSource !== undefined) return skip("command_source_present");
    } else if (raw.CommandSource === "native" || raw.CommandSource === "text") {
      return skip(`command_source:${raw.CommandSource}`);
    }
    if (event.isCommand === true || raw.isCommand === true || event.nativeCommand === true) return skip("is_command");
    // 7.12.32: Der Text dient nur der Frage "ist das ein /Kommando?". Bis 7.12.31
    // musste CommandBody vorhanden und kuerzer als 4000 Zeichen sein — Foto
    // ohne Bildunterschrift (leerer CommandBody) und lange Sprachnachrichten
    // (Transkript) bekamen deshalb kein Ticket, der Prompt-Hook fiel mit
    // reason=ticket auf den unauthentifizierten Kontext zurueck (Eva,
    // 09./10.09.2026, jede Sprach- und Bildnachricht). Jetzt gilt der erste
    // vorhandene Text, ohne Laengenpflicht. Ganz ohne Text (auch kein Body,
    // kein Transkript) bleibt es wie bisher kein beobachteter Nutzer-Turn.
    const body = dispatchBodyForCommandCheck(raw);
    if (!body) {
      safeWarn(logger, "memory-turn-routes.command-body", "empty_dispatch_body", { reason: "empty" });
      return skip("empty_body");
    }
    if (body.startsWith("/")) return skip("slash_command");
    const sessionCandidates = [event?.sessionKey, raw?.SessionKey, raw?.sessionKey]
      .filter((value) => typeof value === "string" && value.trim());
    try {
      const eventSession = rawString(event, ["sessionKey"], INPUT_LIMITS.SESSION_KEY, "sessionKey");
      const rawSession = rawString(raw, ["SessionKey", "sessionKey"], INPUT_LIMITS.SESSION_KEY, "sessionKey");
      if (!eventSession || !rawSession) throw new Error("incomplete dispatch session");
      const sessionKey = assertSame("sessionKey", [eventSession, rawSession]);
      const session = parseSessionFacts(sessionKey, capability);
      const agentId = rawString(raw, ["agentId", "AgentId"], INPUT_LIMITS.AGENT_ID, "agentId");
      if (!agentId) throw new Error("incomplete dispatch agent");
      if (safeAgentId(agentId) !== session.agentId) throw new Error("conflicting dispatch agent");
      const runId = assertSame("runId", [
        rawString(event, ["runId", "RunId"], INPUT_LIMITS.SESSION_ID, "runId"),
        rawString(raw, ["runId", "RunId"], INPUT_LIMITS.SESSION_ID, "runId"),
      ]);
      const rawProvider = rawString(raw, ["Provider", "Surface", "OriginatingChannel"], INPUT_LIMITS.CHANNEL_ID, "provider");
      const eventProvider = rawString(event, ["originatingChannel"], INPUT_LIMITS.CHANNEL_ID, "provider");
      if (!rawProvider || !eventProvider) throw new Error("incomplete dispatch provider");
      const provider = normalizeProvider(assertSame("provider", [
        rawProvider,
        eventProvider,
        session.route?.provider,
      ]), capability);
      const rawAccount = rawString(raw, ["AccountId", "OriginatingAccountId"], INPUT_LIMITS.ACCOUNT_ID, "accountId");
      const eventAccount = rawString(event, ["originatingAccountId"], INPUT_LIMITS.ACCOUNT_ID, "accountId");
      if (!rawAccount || !eventAccount) throw new Error("incomplete dispatch account");
      const accountId = normalizeAccount(assertSame("accountId", [
        rawAccount,
        eventAccount,
        session.accountId,
      ]), capability);
      const rawSender = rawString(raw, ["SenderId"], INPUT_LIMITS.USER_ID, "senderId");
      if (!rawSender) throw new Error("incomplete dispatch sender");
      const sender = assertSame("senderId", [
        rawSender,
        rawString(raw?.ChannelContext?.sender, ["id"], INPUT_LIMITS.USER_ID, "senderId"),
      ]);
      const rawChat = assertSame("chatId", [
        rawString(raw, ["ChatId"], INPUT_LIMITS.CHAT_ID, "chatId"),
        rawString(raw?.ChannelContext?.chat, ["id"], INPUT_LIMITS.CHAT_ID, "chatId"),
      ]);
      const eventTargetValue = rawString(event, ["originatingTo"], INPUT_LIMITS.SESSION_KEY, "originatingTo");
      const rawTargetValue = rawString(raw, ["OriginatingTo"], INPUT_LIMITS.SESSION_KEY, "originatingTo");
      if (!eventTargetValue || !rawTargetValue) throw new Error("incomplete dispatch target");
      const eventTarget = checkedTarget(eventTargetValue, provider, capability, "delivery");
      const rawTarget = checkedTarget(rawTargetValue, provider, capability, "delivery");
      const chatId = assertSame("chatId", [rawChat, eventTarget?.peerId, rawTarget?.peerId, session.route?.peerId]);
      const peerKind = assertSamePeerKind("peerKind", [eventTarget, rawTarget, session.route?.peerKind]);
      if (provider === "telegram" && peerKind === "direct" && /^-\d+$/.test(chatId)) {
        throw new Error("invalid Telegram direct peer");
      }
      const sessionThreadId = canonicalTelegramDirectThread(provider, peerKind, chatId, session.threadId);
      const threadId = assertSame("threadId", [
        rawString(event, ["originatingThreadId"], INPUT_LIMITS.THREAD_ID, "threadId"),
        rawString(raw, ["MessageThreadId", "OriginatingThreadId", "TransportThreadId"], INPUT_LIMITS.THREAD_ID, "threadId"),
        eventTarget?.threadId,
        rawTarget?.threadId,
        sessionThreadId,
      ]);
      if (!provider || !accountId || !sender || !chatId) return skip("incomplete_identity");
      const ticket = Object.freeze({
        id: ++sequence,
        runId,
        agentId: session.agentId,
        sessionKey: session.sessionKey,
        provider,
        accountId,
        chatId,
        peerKind,
        threadId,
        senderProof: stableIdentityHash(sender),
        expiresAt: now() + ttlMs,
      });
      if (runId && runIndex.has(runId)) {
        const prior = runIndex.get(runId);
        if (ticketIdentity(prior) !== ticketIdentity(ticket)) {
          taintAndClearSession(prior.sessionKey);
          taintAndClearSession(ticket.sessionKey);
        } else {
          // The same dispatch seen by a second registration: it co-owns the
          // ticket, so the first one retiring does not take it away.
          addOwner(prior, owner);
        }
        return skip("run_already_pending");
      }
      if (runId && claimed.has(runId)) {
        const prior = claimed.get(runId);
        if (ticketIdentity(prior) !== ticketIdentity(ticket)) {
          taintAndClearSession(prior.sessionKey);
          taintAndClearSession(ticket.sessionKey);
        } else {
          addOwner(prior, owner);
        }
        return skip("run_already_claimed");
      }
      if (runId && retiredRuns.has(runId)) return skip("run_retired");
      if (globalTaintUntil > now() || tainted.has(ticket.sessionKey)) return skip("session_tainted");
      pending.push(ticket);
      addOwner(ticket, owner);
      if (runId) runIndex.set(runId, ticket);
      evictPending();
      noteOutcome(ticket.sessionKey, "observe", `registered:${runId ? "run" : "session"}`);
    } catch (error) {
      for (const rawSessionKey of sessionCandidates) {
        try {
          taintAndClearSession(parseSessionFacts(rawSessionKey, capability).sessionKey);
        } catch (parseError) {
          safeWarn(logger, "memory-turn-routes.session", "invalid_dispatch_session", { reason: parseError?.name || "invalid" });
        }
      }
      safeWarn(logger, "memory-turn-routes.dispatch", "invalid_dispatch_identity", { reason: error?.name || "invalid" });
      return skip(`invalid_identity:${safeRouteErrorReason(error)}`);
    }
    return undefined;
  }

  function claimForPrompt(hookCtx, proofMode, verifyTicket, { owner } = {}) {
    prune();
    const runId = validatedIdentity(hookCtx?.runId, INPUT_LIMITS.SESSION_ID, "runId", { required: true });
    const session = parseSessionFacts(hookCtx?.sessionKey, capability);
    const deny = (reason) => { noteOutcome(session.sessionKey, "claim", reason); return null; };
    if (globalTaintUntil > now()) return deny("global_taint");
    if (tainted.has(session.sessionKey)) return deny("session_tainted");
    if (retiredRuns.has(runId)) return deny("run_retired");
    if (claimed.has(runId)) {
      const prior = claimed.get(runId);
      if (prior.sessionKey !== session.sessionKey || typeof verifyTicket !== "function" || verifyTicket(prior) !== true) {
        taintAndClearSession(prior.sessionKey);
        if (prior.sessionKey !== session.sessionKey) taintAndClearSession(session.sessionKey);
        return deny("prior_claim_mismatch");
      }
      addOwner(prior, owner);
      return prior;
    }
    const head = pending.find((item) => item.sessionKey === session.sessionKey);
    let ticket = proofMode === "turn-run" ? runIndex.get(runId) : head;
    if (!ticket) return deny(`no_ticket:${proofMode}:pending=${pending.length}`);
    if (!(ticket.expiresAt > now())) return deny("ticket_expired");
    if (ticket.sessionKey !== session.sessionKey || ticket !== head) {
      taintAndClearSession(session.sessionKey);
      if (ticket.sessionKey !== session.sessionKey) taintAndClearSession(ticket.sessionKey);
      return deny(ticket.sessionKey !== session.sessionKey ? "ticket_session_mismatch" : "ticket_not_head");
    }
    if (typeof verifyTicket !== "function" || verifyTicket(ticket) !== true) {
      taintAndClearSession(session.sessionKey);
      return deny("ticket_verify_failed");
    }
    const index = pending.indexOf(ticket);
    if (index < 0) {
      taintAndClearSession(session.sessionKey);
      return deny("ticket_vanished");
    }
    pending.splice(index, 1);
    if (ticket.runId) runIndex.delete(ticket.runId);
    const claimedSessionId = validatedIdentity(hookCtx?.sessionId, INPUT_LIMITS.SESSION_ID, "sessionId", { required: true });
    const record = Object.freeze({ ...ticket, claimedRunId: runId, claimedSessionId });
    // The claimed record keeps the ticket's owners and gains the claimer.
    const inherited = ticketOwners.get(ticket);
    if (inherited) ticketOwners.set(record, new Set(inherited));
    addOwner(record, owner);
    claimed.set(runId, record);
    if (!evictClaimed()) return deny("claimed_overflow");
    noteOutcome(session.sessionKey, "claim", "claimed");
    return record;
  }

  const registry = Object.freeze({
    observeReplyDispatch,
    claimForPrompt,
    explain,
    lastObserve,
    clearRun(runId) {
      const key = String(runId);
      const pendingTicket = runIndex.get(key);
      if (pendingTicket) {
        const index = pending.indexOf(pendingTicket);
        if (index >= 0) pending.splice(index, 1);
        runIndex.delete(key);
      }
      const claimedTicket = claimed.get(key);
      if (claimedTicket) retireClaimedRun(key, claimedTicket);
    },
    clearSession(sessionKey) {
      removeSessionState(sessionKey);
      tainted.delete(sessionKey);
    },
    /**
     * Give up one registration's share: it stops owning any ticket; tickets
     * nobody else owns are removed (pending ones dropped, claimed ones retired
     * like clearRun). Taint is never touched here: it protects sessions
     * regardless of which registration noticed the conflict.
     * @param {unknown} owner The owner token the registration's view used.
     * @returns {number} Number of tickets removed.
     */
    releaseOwner(owner) {
      if (owner === undefined || owner === null) return 0;
      let removed = 0;
      for (let index = pending.length - 1; index >= 0; index--) {
        const ticket = pending[index];
        const set = ticketOwners.get(ticket);
        if (!set?.delete(owner) || set.size > 0) continue;
        pending.splice(index, 1);
        if (ticket.runId && runIndex.get(ticket.runId) === ticket) runIndex.delete(ticket.runId);
        removed += 1;
      }
      for (const [runId, ticket] of [...claimed]) {
        const set = ticketOwners.get(ticket);
        if (!set?.delete(owner) || set.size > 0) continue;
        retireClaimedRun(runId, ticket);
        removed += 1;
      }
      return removed;
    },
    /**
     * A view of this registry for one plugin registration: observe and claim
     * record the owner, releaseOwner() on close removes only that owner's
     * entries. Everything else is the shared registry itself.
     * @param {unknown} owner Opaque, unique token of the registration.
     * @returns {object} The owner view; `release()` gives up the owner's share.
     */
    forOwner(owner) {
      if (owner === undefined || owner === null) throw new TypeError("owner is required");
      return Object.freeze({
        observeReplyDispatch: (event) => registry.observeReplyDispatch(event, { owner }),
        claimForPrompt: (hookCtx, proofMode, verifyTicket) => registry.claimForPrompt(hookCtx, proofMode, verifyTicket, { owner }),
        explain: registry.explain,
        lastObserve: registry.lastObserve,
        clearRun: registry.clearRun,
        clearSession: registry.clearSession,
        clear: registry.clear,
        pendingCount: registry.pendingCount,
        stateCounts: registry.stateCounts,
        release: () => registry.releaseOwner(owner),
      });
    },
    clear() { pending.length = 0; runIndex.clear(); claimed.clear(); retiredRuns.clear(); tainted.clear(); globalTaintUntil = 0; },
    pendingCount() { prune(); return pending.length; },
    stateCounts() { prune(); return Object.freeze({ pending: pending.length, runIndex: runIndex.size, claimed: claimed.size, retired: retiredRuns.size, tainted: tainted.size, globalTaint: globalTaintUntil > now() }); },
  });
  return registry;
}

function safeHookBase(hookCtx, workspaceAliases) {
  return resolveMemoryRequestContext({
    agentId: hookCtx?.agentId,
    workspaceDir: hookCtx?.workspaceDir,
    channel: hookCtx?.messageProvider,
    chatId: hookCtx?.chatId,
    sessionKey: hookCtx?.sessionKey,
    sessionId: hookCtx?.sessionId,
  }, { workspaceAliases });
}

/** Resolve authenticated prompt-hook identity through a verified dispatch ticket. */
// 7.12.30: OpenClaw 2026.9 traegt Kanal, Konto, Ziel und Thread eines
// Session-Eintrags unter `entry.delivery` ({route, context, origin}); die
// Felder `deliveryContext`/`origin`/`lastChannel`/`lastAccountId`/`lastTo`/
// `lastThreadId` von 2026.7/8 fehlen dort. Der Hook-Kontext fiel deshalb in
// JEDEM DM-Turn mit `provider` auf den unauthentifizierten Basis-Kontext
// zurueck (kein User-Principal, user-Scope-Erinnerungen wie Traeume nie
// erinnert). Beide Formen werden gleichwertig gelesen; Widersprueche zwischen
// vorhandenen Aliassen bleiben ein Fehler.
function sessionEntryDeliveryView(entry) {
  const asObject = (value) => (value && typeof value === "object" ? value : null);
  const delivery = asObject(entry?.delivery);
  const context = asObject(delivery?.context);
  const origin = asObject(delivery?.origin);
  const route = asObject(delivery?.route);
  const routeTarget = asObject(route?.target);
  const routeThread = asObject(route?.thread);
  return {
    providerAliases: [
      [asObject(entry?.deliveryContext), "channel"], [asObject(entry?.origin), "provider"], [asObject(entry), "lastChannel"],
      [context, "channel"], [origin, "provider"], [route, "channel"],
    ],
    accountAliases: [
      [asObject(entry?.deliveryContext), "accountId"], [asObject(entry?.origin), "accountId"], [asObject(entry), "lastAccountId"],
      [context, "accountId"], [origin, "accountId"], [route, "accountId"],
    ],
    targets: [entry?.deliveryContext?.to, entry?.origin?.to, entry?.lastTo, context?.to, origin?.to, routeTarget?.to],
    threads: [entry?.deliveryContext?.threadId, entry?.origin?.threadId, entry?.lastThreadId, context?.threadId, origin?.threadId, routeThread?.id],
  };
}

export async function resolveHostHookPrincipal(hookCtx, {
  getSessionEntry,
  workspaceAliases = EMPTY_WORKSPACE_ALIASES,
  accountTopology = Object.freeze({ providers: Object.freeze({}) }),
  turnRoutes,
  routingCapability,
  logger = null,
} = {}) {
  const capability = validateRoutingCapability(routingCapability);
  const base = safeHookBase(hookCtx, workspaceAliases);
  // 7.12.30: Diagnose fuer den Fallback — bis dahin stand im Log nur
  // `{"reason":"provider"}`, ohne Werte und ohne Dauer.
  const startedAt = Date.now();
  const diag = { step: "start", provider: "", entryProvider: "", entryAccount: "", sessionEntryMs: 0, ticket: "" };
  try {
    if (["cron", "heartbeat", "background", "manual"].includes(String(hookCtx?.trigger || "").toLowerCase())) {
      throw new Error("non_user_trigger");
    }
    const parsedAgentSession = capability.parseAgentSessionKey(base.sessionKey);
    const boundTransportIdentityPresent = [
      hookCtx?.accountId,
      hookCtx?.senderId,
      hookCtx?.channelContext?.sender?.id,
      hookCtx?.channelContext?.accountId,
      hookCtx?.channelContext?.chat?.id,
    ].some((value) => value !== undefined && value !== null && value !== "");
    const channelRouteIds = [hookCtx?.messageProvider, hookCtx?.channel]
      .filter((value) => value !== undefined && value !== null && value !== "")
      .map((value) => validatedIdentity(value, INPUT_LIMITS.CHANNEL_ID, "channel", { required: true }));
    const derivedHeadlessRouteIds = [hookCtx?.channelId, hookCtx?.chatId]
      .filter((value) => value !== undefined && value !== null && value !== "")
      .map((value) => validatedIdentity(value, INPUT_LIMITS.CHAT_ID, "chatId", { required: true, allowNumber: true }));
    const internalWebchatRoute = channelRouteIds.length > 0
      && channelRouteIds.every((value) => value.toLowerCase() === "webchat")
      && derivedHeadlessRouteIds.every((value) => value.toLowerCase() === "webchat");
    const transportFreeRoute = channelRouteIds.length === 0
      && derivedHeadlessRouteIds.every((value) => value === parsedAgentSession?.rest);
    const officialHeadlessRoute = !boundTransportIdentityPresent
      && parsedAgentSession?.agentId
      && parsedAgentSession?.rest
      && (internalWebchatRoute || transportFreeRoute);
    const hasTransportIdentity = boundTransportIdentityPresent
      || (!officialHeadlessRoute && (channelRouteIds.length > 0 || derivedHeadlessRouteIds.length > 0));
    if (!hasTransportIdentity) {
      validatedIdentity(hookCtx?.runId, INPUT_LIMITS.SESSION_ID, "runId", { required: true });
      validatedIdentity(hookCtx?.sessionId, INPUT_LIMITS.SESSION_ID, "sessionId", { required: true });
      if (!parsedAgentSession?.agentId || !parsedAgentSession?.rest
        || safeAgentId(parsedAgentSession.agentId) !== base.agentId) {
        throw new Error("invalid headless agent session key");
      }
      return { trust: "inferred", memoryCtx: resolveMemoryRequestContext({
        agentId: base.agentId,
        workspaceDir: base.workspaceDir,
        sessionKey: base.sessionKey,
        sessionId: base.sessionId,
      }, { workspaceAliases }) };
    }
    diag.step = "hook";
    const runId = validatedIdentity(hookCtx?.runId, INPUT_LIMITS.SESSION_ID, "runId", { required: true });
    const sessionId = validatedIdentity(hookCtx?.sessionId, INPUT_LIMITS.SESSION_ID, "sessionId", { required: true });
    const session = parseSessionFacts(base.sessionKey, capability);
    if (session.agentId !== base.agentId) throw new Error("hook_agent");
    const senderId = validatedIdentity(hookCtx?.senderId, INPUT_LIMITS.USER_ID, "senderId", { required: true, allowNumber: true });
    const nestedSender = validatedIdentity(hookCtx?.channelContext?.sender?.id, INPUT_LIMITS.USER_ID, "senderId", { allowNumber: true });
    if (nestedSender) assertSame("hook sender", [senderId, nestedSender]);
    const chatId = validatedIdentity(hookCtx?.chatId, INPUT_LIMITS.CHAT_ID, "chatId", { required: true, allowNumber: true });
    const nestedChat = validatedIdentity(hookCtx?.channelContext?.chat?.id, INPUT_LIMITS.CHAT_ID, "chatId", { allowNumber: true });
    if (nestedChat) assertSame("hook chat", [chatId, nestedChat]);
    const explicitHookThread = validatedIdentity(hookCtx?.messageThreadId, INPUT_LIMITS.THREAD_ID, "threadId", { allowNumber: true });
    if (session.route && session.route.peerKind !== "direct" && session.threadId && !explicitHookThread) {
      throw new Error("thread_missing");
    }
    if (typeof getSessionEntry !== "function") throw new Error("session_reader");
    diag.step = "session_entry";
    // Der Host liest den Eintrag synchron aus der Agenten-SQLite (gemessen
    // 10–90 ms; die 15-s-Timeouts vom 09./10.09.2026 kamen aus dem davor
    // laufenden Reply-Outcome-Handler). Die Dauer wird trotzdem gemessen und
    // ab 1 s gemeldet; ein Timeout laesst sich einem synchronen Aufruf nicht
    // ueberstuelpen.
    const entryStartedAt = Date.now();
    const entry = await getSessionEntry({ agentId: session.agentId, sessionKey: session.sessionKey, readConsistency: "latest" });
    diag.sessionEntryMs = Date.now() - entryStartedAt;
    if (diag.sessionEntryMs >= 1000) {
      try { logger?.warn?.(`memory-request-context: session entry read took ${diag.sessionEntryMs} ms (agent=${session.agentId})`); } catch (_) { /* best-effort */ }
    }
    diag.step = "entry";
    if (!entry || validatedIdentity(entry.sessionId, INPUT_LIMITS.SESSION_ID, "entry sessionId", { required: true }) !== sessionId) throw new Error("session_id");
    // 7.12.30: Liefert der Host kein messageProvider, gilt der Provider des
    // kanonischen Session-Keys (host-verifiziert; die Ticket-Pruefung unten
    // vergleicht ihn ohnehin gegen den Dispatch).
    const provider = normalizeProvider(base.channel, capability) || session.route?.provider || "";
    diag.provider = provider;
    const view = sessionEntryDeliveryView(entry);
    const entryProvider = strictPresentAliases(view.providerAliases, (value) => normalizeProvider(value, capability), "entry provider");
    diag.entryProvider = entryProvider;
    if (!provider || provider !== entryProvider) throw new Error("provider");
    const entryAccount = strictPresentAliases(view.accountAliases, (value) => normalizeAccount(value, capability), "entry account");
    diag.entryAccount = entryAccount;
    if (!entryAccount) throw new Error("account");
    diag.step = "target";
    const entryTargets = view.targets
      .filter((target) => target !== undefined && target !== null)
      .map((target) => checkedTarget(target, provider, capability, "delivery"));
    if (!entryTargets.length || assertSame("entry target", entryTargets.map((target) => target.peerId)) !== chatId) throw new Error("target");
    const entryPeerKind = assertSamePeerKind("entry peer kind", [...entryTargets, session.route?.peerKind]);
    const entryChatTypes = [entry?.chatType, entry?.origin?.chatType, entry?.delivery?.origin?.chatType]
      .filter((value) => typeof value === "string" && value.trim())
      .map((value) => value.trim().toLowerCase());
    const entryAllowsDirect = entryChatTypes.length === 0
      || entryChatTypes.every((value) => value === "direct" || value === "dm");
    // 7.21.2 / 7.29.5: Only in direct chats (one peer, thread scopes only their
    // own conversation) may an omitted hook messageThreadId inherit the host
    // session thread; under dmScope: "main" the session route is null, so we
    // verify the Telegram direct peer against the persisted session entry.
    const telegramDirectMain = !session.route
      && provider === "telegram"
      && entryPeerKind === "direct"
      && /^\d+$/.test(String(chatId))
      && entryAllowsDirect;
    const directSession = session.route?.peerKind === "direct" || telegramDirectMain;
    if (session.threadId && !explicitHookThread && !directSession) throw new Error("thread_missing");
    const sessionThread = canonicalTelegramDirectThread(
      provider,
      directSession ? "direct" : (session.route?.peerKind || entryPeerKind),
      chatId,
      session.threadId,
    );
    const hookThread = explicitHookThread
      ? assertSame("hook session thread", [explicitHookThread, sessionThread])
      : sessionThread;
    const targetThread = assertSame("entry target thread", entryTargets.map((target) => target.threadId));
    const entryThread = assertSame("entry thread", [
      ...view.threads.map((value) => validatedIdentity(value, INPUT_LIMITS.THREAD_ID, "threadId", { allowNumber: true })),
      targetThread,
    ]);
    diag.step = "ticket";
    if (assertSame("current thread", [hookThread, entryThread]) !== hookThread) throw new Error("thread");
    if ((hookThread && !entryThread) || (entryThread && !hookThread)) throw new Error("thread_missing");
    const topology = accountTopology?.providers?.[provider];
    const proofMode = session.accountId && session.accountId === entryAccount
      ? "account-session"
      : topology && topology.ambiguous === false && topology.accounts?.length === 1 && topology.accounts[0] === entryAccount
        ? "single-account"
        : "turn-run";
    const claimed = turnRoutes?.claimForPrompt(hookCtx, proofMode, (ticket) => (
      ticket.agentId === base.agentId
      && ticket.sessionKey === base.sessionKey
      && ticket.provider === provider
      && ticket.accountId === entryAccount
      && ticket.chatId === chatId
      && (!entryPeerKind || !ticket.peerKind || ticket.peerKind === entryPeerKind)
      && ticket.threadId === hookThread
      && ticket.senderProof === stableIdentityHash(senderId)
      && (!ticket.claimedSessionId || ticket.claimedSessionId === sessionId)
      && (!ticket.runId || ticket.runId === runId)
      && (proofMode !== "turn-run" || Boolean(ticket.runId))
    ));
    if (!claimed) {
      diag.ticket = typeof turnRoutes?.explain === "function" ? turnRoutes.explain(session.sessionKey) : "n/a";
      throw new Error("ticket");
    }
    return { trust: "proved", memoryCtx: resolveMemoryRequestContext({
      agentId: base.agentId,
      workspaceDir: base.workspaceDir,
      sessionKey: base.sessionKey,
      sessionId: base.sessionId,
      chatId: base.chatId,
      chatKind: base.chatKind,
      userId: senderId,
      channel: claimed.provider,
      accountId: claimed.accountId,
    }, { workspaceAliases }) };
  } catch (error) {
    safeWarn(logger, "memory-request-context.hook", error, {
      reason: safeRouteErrorReason(error),
      step: diag.step,
      provider: diag.provider,
      entryProvider: diag.entryProvider,
      entryAccount: diag.entryAccount,
      ticket: diag.ticket,
      sessionEntryMs: diag.sessionEntryMs,
      ms: Date.now() - startedAt,
    });
    return { trust: "inferred", memoryCtx: base };
  }
}

/** Resolve a hook's memory context; `trust` is dropped (see resolveHostHookPrincipal). */
export async function resolveHostHookMemoryContext(hookCtx, options = {}) {
  return (await resolveHostHookPrincipal(hookCtx, options)).memoryCtx;
}
