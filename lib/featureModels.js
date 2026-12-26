import { hostAccountId } from "./chat-route.js";
import { validateInput } from "./input-limits.js";

const AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/** LLM tasks, their dashboard cards, and existing feature-local fallback config. */
export const FEATURE_MODEL_DEFINITIONS = Object.freeze([
  ["merging", "merging", "Merge decisions", ["merging"]],
  ["capture-summary", "capture", "Capture summary", []],
  ["recall-query-summary", "recall", "Query summary", []],
  ["memory-compaction", "daily-consolidation", "Memory compaction", []],
  ["conflict-resolution", "daily-consolidation", "Conflict resolution", []],
  ["rem-pattern-analysis", "rem", "Pattern analysis", []],
  ["conversation-insights", "neo", "Conversation insights", []],
  ["dream-narrative", "rem", "Dream narrative", []],
  ["dream-echo", "dream-echo", "Dream echo", []],
  ["episode-extraction", "capture", "Episode extraction", []],
  ["afterthought", "afterthought", "Afterthought", ["afterthought"]],
  ["persona-voice", "persona-voice", "Persona voice", ["personaVoice"]],
  ["wiki", "obsidian", "Wiki answer synthesis", []],
  ["continuity-overlay", "continuity", "Continuity overlay", ["continuityEngine", "overlays"]],
  ["overlay-audit-contradiction", "continuity", "Overlay contradiction audit", []],
  ["memory-text-contradiction", "contradiction", "Memory contradiction check", []],
  ["emotionT3", "emotion-t3", "Emotion analysis", ["emotion", "t3"]],
  ["emotion-encoding", "emotion-t3", "Memory importance / encoding", ["emotion", "t3"]],
  ["schicht15", "knowledge-promotion", "Knowledge promotion", ["schicht15"]],
  ["skillMiner", "skill-miner", "Skill extraction", ["skillMiner"]],
  ["criticalPush", "critical-push", "Critical classification", ["criticalPush"]],
].map(([id, card, label, path]) => Object.freeze({ id, card, label, path: Object.freeze(path) })));

const FEATURE_IDS = new Set(FEATURE_MODEL_DEFINITIONS.map(({ id }) => id));
/** Pseudo task: the agent's default for every task without its own choice. */
export const AGENT_DEFAULT_KEY = "*";
const record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const own = (value, key) => Object.hasOwn(record(value), key) ? value[key] : undefined;
/** Return a display-safe model reference. @param {unknown} value @returns {string|null} */
export const modelId = (value) => typeof value === "string" && MODEL_RE.test(value) ? value : null;
const agentId = (value) => typeof value === "string" && AGENT_RE.test(value) && !UNSAFE_KEYS.has(value) ? value : null;
const primary = (model) => typeof model === "string" ? model : record(model).primary;
const MODEL_ORDER = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const PROVIDER_LABELS = Object.freeze({ __proto__: null, anthropic: "Anthropic", openai: "OpenAI", google: "Google", "google-gemini-cli": "Google Gemini CLI", nvidia: "NVIDIA", xai: "xAI", moonshot: "Moonshot", "kimi-coding": "Kimi Coding", "copilot-proxy": "Copilot Proxy", perplexity: "Perplexity", deepseek: "DeepSeek" });

/**
 * Group safe model choices by provider, with natural ordering inside each group.
 * @param {Array<object>} models Already authorized model options.
 * @returns {Array<object>} Provider labels and sorted model choices.
 */
export function groupModelChoices(models = []) {
  const groups = new Map();
  for (const model of models) {
    if (!modelId(model?.id) || !model.id.includes("/")) continue;
    const provider = model.id.slice(0, model.id.indexOf("/"));
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(model);
  }
  return [...groups].sort(([a], [b]) => MODEL_ORDER.compare(a, b)).map(([provider, choices]) => ({
    provider, label: PROVIDER_LABELS[provider] || provider,
    models: [...choices].sort((a, b) => MODEL_ORDER.compare(a.catalogName || a.label || a.id, b.catalogName || b.label || b.id) || MODEL_ORDER.compare(a.id, b.id)),
  }));
}

function describeModel(hostConfig, choice) {
  const slash = choice.id.indexOf("/");
  const provider = choice.id.slice(0, slash);
  const shortId = choice.id.slice(slash + 1);
  const definition = record(record(hostConfig.models).providers)[provider]?.models;
  const rawName = Array.isArray(definition) ? definition.find((model) => model?.id === shortId)?.name : null;
  const catalogName = typeof rawName === "string" && rawName.trim() ? rawName.trim().slice(0, 160) : shortId;
  return { ...choice, provider, catalogName, ...(choice.label !== choice.id ? { alias: choice.label } : {}) };
}

/**
 * Every agent the host knows, in config order. OpenClaw keeps them under
 * `agents.entries` (an object keyed by id, or an array); `agents.list` is the
 * legacy array and is only consulted when `entries` is absent. Without
 * either, the host runs the implicit `main` agent.
 * @param {object} hostConfig OpenClaw config.
 * @returns {Array<object>} Raw agent records before validation and deduplication.
 */
export function hostAgentEntries(hostConfig = {}) {
  const agents = record(hostConfig?.agents);
  const entries = agents.entries;
  const listed = Array.isArray(entries) ? entries
    : entries && typeof entries === "object" ? Object.entries(entries).map(([id, value]) => ({ ...record(value), id }))
      : Array.isArray(agents.list) ? agents.list : [];
  return listed.length ? listed : [{ id: "main" }];
}

/**
 * `normalizeAgentId` of the host: session keys, hook contexts and store
 * folders carry this form, whatever spelling the config uses.
 * @param {string} name Agent name as configured.
 * @returns {string}
 */
export function hostAgentId(name) {
  const id = name.trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) return id;
  return id.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "main";
}

const isNamed = (agent) => typeof agent?.id === "string" && agent.id.trim() !== "";

/**
 * The raw record of one agent.
 * @param {object} hostConfig OpenClaw config.
 * @param {string} id Agent id of the running host.
 * @returns {object|undefined}
 */
export function findHostAgent(hostConfig, id) {
  if (typeof id !== "string") return undefined;
  const wanted = hostAgentId(id);
  return hostAgentEntries(hostConfig).find((agent) => isNamed(agent) && hostAgentId(agent.id) === wanted);
}

/**
 * The record of one agent as an object of this config, for writers. Unlike
 * `findHostAgent`, never a copy and never the implicit `main`.
 * @param {object} hostConfig OpenClaw config, or its draft.
 * @param {string} id Agent id of the running host.
 * @returns {{key: string, record: object}|null} `key` is the configured spelling.
 */
export function hostAgentRecord(hostConfig, id) {
  const found = findHostAgent(hostConfig, id);
  if (!found) return null;
  const { entries, list } = record(hostConfig?.agents);
  const target = [entries, list].some((rows) => Array.isArray(rows) && rows.includes(found)) ? found : own(entries, found.id);
  return target && typeof target === "object" && !Array.isArray(target) ? { key: found.id, record: target } : null;
}

// Without a usable character ("*", "???") the host falls back to `main`. In
// the settings of this plugin such a name means nobody.
const isAgentName = (value) => typeof value === "string" && /[a-z0-9_]/i.test(value);

/**
 * The host id behind an agent name from a config. Anything that names no
 * agent comes back unchanged, so it still matches nobody.
 * @param {unknown} name Agent name as configured.
 * @returns {unknown}
 */
export function configAgentId(name) {
  return isAgentName(name) ? hostAgentId(name) : name;
}

/**
 * Whether a configured agent name means this agent.
 * @param {unknown} name Agent name as configured, for example in a binding.
 * @param {string} id Agent id of the running host.
 * @returns {boolean}
 */
export function isHostAgent(name, id) {
  return typeof name === "string" && name !== "" && (name === id || configAgentId(name) === id);
}

const agentConfigKeys = (map, id) => Object.keys(record(map)).filter((key) => isHostAgent(key, id));

/**
 * The key a per-agent setting is stored under. The host's own spelling wins;
 * several other spellings of one id are a conflict and count as no entry.
 * @param {object} map Settings by agent, such as `chatModels`.
 * @param {string} id Agent id of the running host.
 * @returns {string|undefined}
 */
export function agentConfigKey(map, id) {
  const keys = agentConfigKeys(map, id);
  return keys.includes(id) ? id : keys.length === 1 ? keys[0] : undefined;
}

/**
 * One agent's value in a map of per-agent settings.
 * @param {object} map Settings by agent.
 * @param {string} id Agent id of the running host.
 * @returns {unknown} undefined without an entry.
 */
export function agentConfigValue(map, id) {
  const key = agentConfigKey(map, id);
  return key === undefined ? undefined : map[key];
}

/**
 * The host ids a map of per-agent settings has entries for. Keys the
 * configuration schema would refuse are left out.
 * @param {object} map Settings by agent.
 * @returns {string[]}
 */
export function agentConfigIds(map) {
  return [...new Set(Object.keys(record(map)).filter(agentId).map(configAgentId))].filter((id) => agentConfigKey(map, id) !== undefined);
}

/**
 * The owner list configured for an agent (`recall.contextWeighting.owners`).
 * It decides on access: the host refuses two spellings of one agent id, so
 * such a pair names nobody, whatever the lists say.
 * @param {object} owners Owner ids by agent.
 * @param {string} id Agent id of the running host.
 * @returns {unknown} The configured value, [] on a conflict, undefined without an entry.
 */
export function agentOwners(owners, id) {
  const keys = agentConfigKeys(owners, id);
  return keys.length > 1 ? [] : keys.length ? owners[keys[0]] : undefined;
}

/**
 * The configured agents under the ids the host runs them with.
 * @param {object} [hostConfig] OpenClaw config.
 * @returns {Array<object>} Copies of the agent records; `id` is the host id.
 */
export function knownAgents(hostConfig = {}) {
  const seen = new Set();
  return hostAgentEntries(hostConfig).filter(isNamed).map((agent) => ({ ...agent, id: hostAgentId(agent.id) })).filter((agent) => {
    if (!agentId(agent.id) || seen.has(agent.id)) return false;
    seen.add(agent.id);
    return true;
  });
}

/**
 * Agents with a channel binding. Names that are no plain ids are left out.
 * @param {object} [hostConfig] OpenClaw config.
 * @returns {Set<string>} Agent ids of the running host.
 */
export function boundAgentIds(hostConfig = {}) {
  const bindings = Array.isArray(hostConfig?.bindings) ? hostConfig.bindings : [];
  return new Set(bindings.map((binding) => binding?.agentId).filter(agentId).map(hostAgentId).filter(agentId));
}

// Fields of a channel that make the host run the bot account `default` beside
// the listed ones, as in the account lists of its channel plugins.
const DEFAULT_ACCOUNT_FIELDS = Object.freeze({
  __proto__: null, buzz: [["relayUrl"], ["privateKey"]], clickclack: [["baseUrl", "workspace", "token"]], discord: [["token"]],
  feishu: [["appId", "appSecret"]], googlechat: [["serviceAccount"], ["serviceAccountFile"]], imessage: [["cliPath"], ["dbPath"]],
  irc: [["host", "nick"]], line: [["channelAccessToken"], ["tokenFile"]],
  matrix: [["homeserver", "accessToken"], ["homeserver", "userId", "password"]], mattermost: [["baseUrl", "botToken"]],
  "nextcloud-talk": [["baseUrl", "botSecret"], ["baseUrl", "botSecretFile"]], nostr: [["privateKey"]],
  qqbot: [["appId"], ["clientSecret"], ["clientSecretFile"]], signal: [["account"]], slack: [["appToken"], ["botToken"], ["signingSecret"]],
  "synology-chat": [["token"]], telegram: [["botToken"], ["tokenFile"]], tlon: [["ship"]], twitch: [["username"], ["accessToken"], ["channel"]],
  whatsapp: [["authDir"]], x: [["userId"], ["clientId"], ["refreshToken"]], zalo: [["botToken"], ["tokenFile"]], zalouser: [["profile"]],
});
const DEFAULT_ACCOUNT_ENV = Object.freeze({
  __proto__: null, buzz: ["BUZZ_RELAY_URL", "BUZZ_PRIVATE_KEY"], discord: ["DISCORD_BOT_TOKEN"], "synology-chat": ["SYNOLOGY_CHAT_TOKEN"],
  telegram: ["TELEGRAM_BOT_TOKEN"], zalo: ["ZALO_BOT_TOKEN"], zalouser: ["ZALOUSER_PROFILE", "ZCA_PROFILE"],
});
// Without these fields such a channel has no bot at all. The others can keep their login outside the config.
const NEEDS_CREDENTIALS = new Set(["buzz", "discord", "nostr", "synology-chat", "telegram", "tlon", "twitch"]);

const text = (value) => typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
const isSet = (value) => typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null;

/** The bot accounts of one channel section that the host starts. */
function runningAccounts(channelId, section, env) {
  const accounts = new Map(Object.entries(record(section.accounts))
    .map(([name, account]) => [hostAccountId(name) ?? "default", record(account).enabled !== false]));
  const configured = (DEFAULT_ACCOUNT_FIELDS[channelId] ?? []).some((fields) => fields.every((field) => isSet(section[field])))
    || (DEFAULT_ACCOUNT_ENV[channelId] ?? []).some((name) => isSet(env[name]));
  if (!accounts.has("default") && (configured || (accounts.size === 0 && !NEEDS_CREDENTIALS.has(channelId)))) accounts.set("default", true);
  return [...accounts].filter(([, enabled]) => enabled).map(([id]) => id);
}

/** Whether bindings take every message of a bot account, so that none is left for the default agent. */
function isFullyBound(bindings, channelId, accountId) {
  const kinds = new Set();
  for (const binding of bindings) {
    const match = record(binding?.match);
    if (binding?.type === "acp" || text(match.channel).toLowerCase() !== channelId) continue;
    const account = text(match.accountId);
    if (account !== "*" && (hostAccountId(account) ?? "default") !== accountId) continue;
    if (text(match.guildId) || text(match.teamId) || (Array.isArray(match.roles) && match.roles.length > 0)) continue;
    if (!match.peer) return true;
    if (text(match.peer.id) === "*") kinds.add(text(match.peer.kind).toLowerCase());
  }
  return (kinds.has("direct") || kinds.has("dm")) && (kinds.has("group") || kinds.has("channel"));
}

/**
 * The agent the host falls back to when nothing names one; `agents list` calls it the default.
 * @param {object} [hostConfig] OpenClaw config.
 * @returns {string|null} null when several agents leave the choice open.
 */
export function fallbackAgentId(hostConfig = {}) {
  const agents = record(hostConfig?.agents);
  const ids = configuredAgentIds(hostConfig);
  const system = text(agents.defaults?.systemAgent?.agentId);
  const marked = hostAgentEntries(hostConfig).filter((agent) => isNamed(agent) && agent.default === true);
  const chosen = agents.ownership === "explicit" ? system && hostAgentId(system) : marked.length === 1 ? hostAgentId(marked[0].id) : null;
  return ids.includes(chosen) ? chosen : ids.length === 1 ? ids[0] : null;
}

/**
 * The agent that receives messages of a configured channel without a binding of
 * its own (`resolveAgentRoute` of the host, `matchedBy: "default"`).
 * @param {object} [hostConfig] OpenClaw config.
 * @param {Record<string, string|undefined>} [env] Environment, which can hold the token of a default account.
 * @returns {string|null} null when bindings take every message, or no channel is on.
 */
export function unboundChannelAgentId(hostConfig = {}, env = process.env) {
  const bindings = Array.isArray(hostConfig?.bindings) ? hostConfig.bindings : [];
  const plugins = record(hostConfig?.plugins);
  if (plugins.enabled === false) return null;
  const receives = Object.entries(record(hostConfig?.channels)).some(([name, section]) => {
    const channelId = name.trim().toLowerCase();
    if (["defaults", "modelbychannel"].includes(channelId) || Object.keys(record(section)).length === 0 || section.enabled === false
      || record(plugins.entries)[channelId]?.enabled === false || (Array.isArray(plugins.deny) && plugins.deny.includes(channelId))) return false;
    return runningAccounts(channelId, section, env).some((accountId) => !isFullyBound(bindings, channelId, accountId));
  });
  return receives ? fallbackAgentId(hostConfig) : null;
}

/**
 * Agents that people reach through a channel: those with a binding, and the one
 * the host gives the remaining messages to.
 * @param {object} [hostConfig] OpenClaw config.
 * @returns {Set<string>} Agent ids of the running host.
 */
export function channelAgentIds(hostConfig = {}) {
  const ids = boundAgentIds(hostConfig);
  const unbound = unboundChannelAgentId(hostConfig);
  return unbound ? ids.add(unbound) : ids;
}

/**
 * List every configured agent, including those without a dashboard model column.
 * @param {object} [hostConfig] OpenClaw config.
 * @returns {string[]} Agent ids of the running host.
 */
export function configuredAgentIds(hostConfig) {
  return [...new Set(hostAgentEntries(hostConfig).filter(isNamed).map((agent) => hostAgentId(agent.id)))].filter(agentId);
}

/**
 * Which agents get a column in the dashboard matrix. An explicit
 * `llmRouter.dashboardAgents` wins; otherwise the standing agents (those with
 * a heartbeat) plus any agent that already has an override, so a saved choice
 * never disappears from view. If that still yields nothing, every known agent.
 * A host with 32 entries — one primary agent and its sub-agents — would
 * otherwise render 32 columns nobody asked for.
 * @param {object} hostConfig OpenClaw config.
 * @param {object} config PLUR1BUS config.
 * @returns {Set<string>} Agent ids to show.
 */
export function dashboardAgentIds(hostConfig = {}, config = {}) {
  const known = knownAgents(hostConfig);
  const ids = new Set(known.map((agent) => agent.id));
  const explicit = Array.isArray(config?.llmRouter?.dashboardAgents)
    ? config.llmRouter.dashboardAgents.map(configAgentId).filter((id) => ids.has(id)) : [];
  if (explicit.length) return new Set(explicit);
  const bound = channelAgentIds(hostConfig);
  const standing = known
    .filter((agent) => bound.has(agent.id) || agent.heartbeat === true || (agent.heartbeat && typeof agent.heartbeat === "object"))
    .map((agent) => agent.id);
  const overridden = agentConfigIds(config?.llmRouter?.agentModels).filter((id) => ids.has(id));
  const chosen = new Set([...standing, ...overridden]);
  return chosen.size ? new Set(known.map((agent) => agent.id).filter((id) => chosen.has(id))) : ids;
}

/**
 * List explicitly configured models, inheriting defaults and agent-local aliases.
 * @param {object} hostConfig OpenClaw config, never returned to the browser.
 * @returns {Array<object>} Agent IDs, names, default models and safe model choices.
 */
export function configuredAgentModels(hostConfig = {}) {
  const defaults = record(record(hostConfig.agents).defaults);
  return knownAgents(hostConfig).map((agent) => {
    const choices = new Map();
    const aliases = new Map();
    for (const models of [defaults.models, agent.models]) {
      for (const [id, metadata] of Object.entries(record(models))) {
        if (!modelId(id) || !id.includes("/")) continue; // Only concrete provider/model refs.
        const alias = record(metadata).alias;
        const previousLabel = choices.get(id)?.label;
        if (Object.hasOwn(record(metadata), "alias")) {
          if (previousLabel && aliases.get(previousLabel.toLowerCase()) === id) aliases.delete(previousLabel.toLowerCase());
          const label = typeof alias === "string" && alias.trim() ? alias.trim().slice(0, 160) : id;
          choices.set(id, { id, label });
          if (label !== id) aliases.set(label.toLowerCase(), id);
        } else {
          choices.set(id, { id, label: previousLabel || id });
        }
      }
    }
    const resolveModel = (value) => {
      const id = modelId(value);
      return id?.includes("/") ? id : typeof value === "string" ? aliases.get(value.trim().toLowerCase()) || null : null;
    };
    const defaultModel = resolveModel(primary(agent.model)) || resolveModel(primary(defaults.model));
    const fallbacks = record(agent.model).fallbacks ?? record(defaults.model).fallbacks;
    for (const value of [defaultModel, ...(Array.isArray(fallbacks) ? fallbacks : [])]) {
      const id = resolveModel(value);
      if (id && !choices.has(id)) choices.set(id, { id, label: id });
    }
    return { id: agent.id, label: typeof agent.name === "string" ? agent.name.slice(0, 160) : agent.id, defaultModel, models: [...choices.values()].map((choice) => describeModel(hostConfig, choice)) };
  });
}

/**
 * Select the ordered host models for knowledge_update. An explicit empty
 * agent list disables global fallbacks, also on a live config re-read.
 * @param {object} settings The schicht15 block.
 * @param {string} id Agent id.
 * @returns {string[]}
 */
export function knowledgeFallbackModels(settings, id) {
  const agent = agentConfigValue(settings?.agents, id);
  const list = own(agent, "knowledgeFallbackModels") ?? settings?.knowledgeFallbackModels;
  return Array.isArray(list) ? [...new Set(list.filter(modelId))] : [];
}

/**
 * Collect immutable per-agent overrides for one runtime route.
 * @param {object} config PLUR1BUS config.
 * @param {string} feature Registered LLM task.
 * @returns {Readonly<object>} Agent-to-model map.
 */
export function featureModelOverrides(config, feature) {
  if (!FEATURE_IDS.has(feature)) return Object.freeze({});
  // A task choice beats the agent default; the agent default beats every
  // route the config file would otherwise pick, exactly like a task choice.
  // Routes look the agent up by the id it runs under. The configured spelling
  // stays for hosts that keep it.
  const map = record(config?.llmRouter?.agentModels);
  return Object.freeze(Object.fromEntries([...new Set([...Object.keys(map), ...agentConfigIds(map)])]
    .map((id) => [id, agentConfigValue(map, id)])
    .map(([id, models]) => [id, agentId(id) ? modelId(own(models, feature)) || modelId(own(models, AGENT_DEFAULT_KEY)) : null])
    .filter(([, model]) => model)));
}

/**
 * Project model controls without credentials, endpoints or arbitrary host metadata.
 * @param {object} config PLUR1BUS config.
 * @param {object} hostConfig OpenClaw config.
 * @returns {object} Safe agent-specific feature choices and inherited routes.
 */
export function projectFeatureModels(config = {}, hostConfig = {}) {
  const policy = record(hostConfig.plugins?.entries?.["memory-lancedb-namespaced"]?.llm);
  const shown = dashboardAgentIds(hostConfig, config);
  const explicit = Array.isArray(config?.llmRouter?.dashboardAgents) && config.llmRouter.dashboardAgents.length > 0;
  return { selection: explicit ? "configured" : "standing", agents: configuredAgentModels(hostConfig).filter((agent) => shown.has(agent.id)).map((agent) => {
    const overrides = record(agentConfigValue(config.llmRouter?.agentModels, agent.id));
    const agentDefault = modelId(own(overrides, AGENT_DEFAULT_KEY)) || "";
    return {
      ...agent,
      agentDefault,
      models: agent.models.map((model) => ({ ...model, requiresPermission: policy.allowModelOverride !== true
        || [policy.allowedModels, policy.allowedCompletionModels].some((list) => Array.isArray(list) && !list.includes("*") && !list.includes(model.id)) })),
      features: FEATURE_MODEL_DEFINITIONS.map((definition) => {
        const local = definition.path.length ? record(definition.path.reduce((value, key) => own(value, key), config)) : {};
        const direct = Boolean(local.baseUrl || local.apiKey || Object.keys(record(local.headers)).length);
        // What runs without a task choice: the agent default if there is one,
        // otherwise the route the config file would pick on its own.
        const configured = modelId(local.model) || (direct ? null : modelId(config.llmRouter?.defaultModel) || agent.defaultModel);
        return {
          id: definition.id, card: definition.card, label: definition.label,
          model: modelId(own(overrides, definition.id)) || "",
          inheritedModel: agentDefault || configured,
          direct,
        };
      }),
    };
  }) };
}

/**
 * Validate untrusted dashboard input without truncation or implicit coercion.
 * @param {object} request Agent, feature and model (empty resets the override).
 * @returns {boolean} Whether the request has a supported shape.
 */
export function validFeatureModelRequest(request = {}) {
  return [[request.agentId, 64, true], [request.feature, 64, true], [request.model, 256, false]]
    .every(([value, maxLength, required]) => typeof value === "string" && validateInput(value, { maxLength, required, name: "model selection" }).ok)
    && Boolean(agentId(request.agentId)) && (FEATURE_IDS.has(request.feature) || request.feature === AGENT_DEFAULT_KEY)
    && (request.model === "" || Boolean(modelId(request.model)));
}

/**
 * Let the plugin use one more model: set allowModelOverride and append the
 * model to existing restrictive lists. Other trust bits are preserved, and a
 * wildcard list is left alone. Mutates the draft entry in place.
 * @param {object} entry Draft `plugins.entries.<id>`.
 * @param {string} model Concrete provider/model id.
 */
export function grantModelPermission(entry, model) {
  const policy = record(entry.llm);
  const nextPolicy = { ...policy, allowModelOverride: true };
  for (const key of ["allowedModels", "allowedCompletionModels"]) {
    const list = policy[key];
    if (list !== undefined && !Array.isArray(list)) throw new Error("Invalid plugin model permissions");
    if (Array.isArray(list) && !list.includes("*") && !list.includes(model)) nextPolicy[key] = [...list, model];
  }
  if (policy.allowModelOverride !== true && policy.allowedModels === undefined) nextPolicy.allowedModels = [model];
  entry.llm = nextPolicy;
}

/**
 * Every concrete model any known agent may use — the catalogue behind the
 * host-wide default model.
 * @param {object} hostConfig OpenClaw config.
 * @returns {Set<string>} Model ids.
 */
export function catalogModelIds(hostConfig = {}) {
  return new Set(configuredAgentModels(hostConfig).flatMap((agent) => agent.models.map((model) => model.id)));
}

/**
 * Persist an agent's model choice through OpenClaw's serialized config writer.
 * @param {object} options Host API and optional plugin ID.
 * @returns {Function} Async, revalidated model selection writer.
 */
export function createFeatureModelMutator({ api, pluginId = "memory-lancedb-namespaced" } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") throw new Error("OpenClaw config mutation is unavailable");
  return async (request) => {
    if (!validFeatureModelRequest(request)) throw new Error("Invalid feature model selection");
    return mutateConfigFile({ afterWrite: { mode: "auto" }, mutate(draft) {
      const { feature, model } = request;
      const id = hostAgentId(request.agentId);
      const agent = configuredAgentModels(draft).find((entry) => entry.id === id);
      if (!agent || (model && !agent.models.some((entry) => entry.id === model))) throw new Error("Model is no longer configured for this agent");
      const entry = draft?.plugins?.entries?.[pluginId];
      if (!entry || typeof entry !== "object") throw new Error("Active PLUR1BUS config entry is unavailable");
      const config = record(entry.config);
      const router = record(config.llmRouter);
      const agentModels = { ...record(router.agentModels) };
      const key = agentConfigKey(agentModels, id) ?? id;
      const models = { ...record(own(agentModels, key)) };
      if (model) models[feature] = model;
      else delete models[feature];
      if (Object.keys(models).length) agentModels[key] = models;
      else delete agentModels[key];
      // Only an explicit non-default selection grants permission, never a
      // config read, upgrade or reset.
      if (model) grantModelPermission(entry, model);
      entry.config = { ...config, llmRouter: { ...router, agentModels } };
      return { agentId: id, feature, model };
    } });
  };
}
