#!/usr/bin/env node
/**
 * scripts/lib/installer-config.mjs — tested installer helpers for PLUR1BUS config policy.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  PLUGIN_KEY,
  applyFeatureProfile,
  listCoreFeatures,
  recommendedProfile,
  safeProfile,
} from "../../lib/setup/feature-profiles.js";
import { resolveEffectiveConfig } from "../../lib/setup/config-contract.js";
import { readExistingTableDimension } from "../../lib/providers/dimension-guard.js";
import { DEFAULT_LOCAL_E5_MODEL, LEGACY_DEFAULT_MODEL, embeddingDimensionsForModel } from "../../lib/providers/dimensions.js";
import { normalizeEmbeddingConfig, normalizeRerankerConfig } from "../../lib/providers/config-normalize.js";
import { hostAgentId } from "../../lib/featureModels.js";
import { buildMemoryWorkspaceAliases, workspaceEntryKey, workspaceEntryPaths } from "../../lib/memory-request-context.js";
import { buildNeoWorkspaceAliases } from "../../lib/neo-arch.js";
import { canonicalPath, configuredPath, workspaceEntryAgent, workspaceEntryPath } from "../../lib/obsidian/safe-paths.js";
import { mediaSnapshotExclusions } from "../../lib/snapshot/store-snapshot.js";
import { configuredLiveData, configuredStoreRoot, configuredWriterRoot, hostEnvironment, readPluginConfigFile, resolveEnvReferences } from "../../lib/store-location.js";
import { sortAgentFolders } from "./agent-tables.mjs";
import { isMain } from "./is-main.mjs";

export const INSTALL_LOG_FILE = "plur1bus-install-log.jsonl";
export const INSTALL_LOG_KIND = "plur1bus_install";
export const INSTALL_LOG_SCHEMA_VERSION = 1;
/** Answer of a key prompt that leaves the stored credential, whatever its form, in place. */
export const KEEP_CREDENTIAL = "__plur1bus_keep_credential__";

const CREDENTIAL_KEYS = ["apiKey", "apiKeyRef", "apiKeyEnv"];

function clone(value) {
  return value == null || typeof value !== "object" ? value : structuredClone(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasObjectValue(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function effectivePlanInput(config) {
  const input = clone(config || {});
  if (isPlainObject(input.hooks)) delete input.hooks;
  return input;
}

function ensureRequiredConversationHookAccess(pluginEntry) {
  const hooks = isPlainObject(pluginEntry.hooks) ? pluginEntry.hooks : {};
  pluginEntry.hooks = {
    ...hooks,
    // Required for the fail-closed before_agent_reply cron admission barrier.
    // PLUR1BUS is already a trusted conversation-memory plugin; keeping an
    // explicit false here would remove the fail-closed admission barrier when
    // the required native OpenClaw capabilities are unavailable.
    allowConversationAccess: true,
  };
  return pluginEntry;
}

function getPath(obj, path) {
  let cur = obj;
  for (const part of path) {
    if (cur == null || typeof cur !== "object" || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function featureKeySet(items) {
  return new Set(items.map((feature) => feature.key));
}

function fillMissingHookDefaults(pluginEntry) {
  const hooks = isPlainObject(pluginEntry.hooks) ? pluginEntry.hooks : {};
  const timeouts = isPlainObject(hooks.timeouts) ? hooks.timeouts : {};
  pluginEntry.hooks = {
    allowPromptInjection: true,
    ...hooks,
    timeouts: {
      before_prompt_build: 90000,
      agent_end: 60000,
      ...timeouts,
    },
  };
  return ensureRequiredConversationHookAccess(pluginEntry);
}

/**
 * Apply installer feature policy and missing hook defaults to a memory plugin entry.
 * @param {object} pluginEntry - The generated or existing plugin entry.
 * @param {{mode?: "preserve"|"safe"|"recommended", confirmedAt?: string}} opts - Explicit feature policy.
 * @returns {object} A cloned plugin entry, unchanged for preserve mode.
 */
export function applyInstallerFeaturePolicy(pluginEntry = {}, opts = {}) {
  const mode = opts.mode || "preserve";
  if (!new Set(["preserve", "safe", "recommended"]).has(mode)) {
    throw new RangeError(`Feature policy mode must be preserve, safe, or recommended; received ${mode}`);
  }
  if (mode === "preserve") {
    return ensureRequiredConversationHookAccess(clone(pluginEntry || {}));
  }

  const document = {
    plugins: {
      entries: {
        [PLUGIN_KEY]: clone(pluginEntry || {}),
      },
    },
  };
  const profile = mode === "safe" ? safeProfile() : recommendedProfile();
  const applied = applyFeatureProfile(document, profile, { confirmedAt: opts.confirmedAt });
  return fillMissingHookDefaults(applied.plugins.entries[PLUGIN_KEY]);
}

/**
 * Summarize configured core feature state.
 * @param {object} config - Plugin config object.
 * @returns {{active: object[], disabled: object[], missing: object[]}} Feature state buckets.
 */
export function summarizeCoreFeatureState(config = {}) {
  const active = [];
  const disabled = [];
  const missing = [];

  for (const feature of listCoreFeatures()) {
    const value = getPath(config || {}, feature.path);
    if (value === undefined) missing.push(feature);
    else if (value === false) disabled.push(feature);
    else active.push(feature);
  }

  return { active, disabled, missing };
}

/**
 * Parse append-only PLUR1BUS installer log content.
 * @param {string} content - JSONL content from state/plur1bus-install-log.jsonl.
 * @returns {{events: object[], lastEvent: object|null, ignoredLines: number}} Parsed installer events.
 */
export function parseInstallLog(content = "") {
  const events = [];
  let ignoredLines = 0;

  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch (_err) {
      ignoredLines += 1;
      continue;
    }
    if (event?.kind !== INSTALL_LOG_KIND) {
      ignoredLines += 1;
      continue;
    }
    events.push(event);
  }

  return {
    events,
    lastEvent: events.length > 0 ? events[events.length - 1] : null,
    ignoredLines,
  };
}

/**
 * Detect whether an install should be treated as an update.
 * @param {{existingPluginEntry?: object|null, installLogContent?: string}} input - Existing config and log content.
 * @returns {{isUpdate: boolean, detectedBy: {config: boolean, log: boolean}, lastLogEvent: object|null, logEventCount: number, ignoredLogLines: number}} Detection result.
 */
export function detectExistingInstall(input = {}) {
  const parsed = parseInstallLog(input.installLogContent || "");
  const detectedBy = {
    config: hasObjectValue(input.existingPluginEntry),
    log: parsed.events.length > 0,
  };
  return {
    isUpdate: detectedBy.config || detectedBy.log,
    detectedBy,
    lastLogEvent: parsed.lastEvent,
    logEventCount: parsed.events.length,
    ignoredLogLines: parsed.ignoredLines,
  };
}

/**
 * Build a user-facing feature update plan before patching openclaw.json.
 * @param {{existingPluginConfig?: object|null, proposedPluginConfig?: object|null, installLogContent?: string, mode?: string}} input - Existing/proposed config and policy mode.
 * @returns {object} Feature state diff and update detection metadata.
 */
export function createFeatureUpdatePlan(input = {}) {
  const existingPluginConfig = input.existingPluginConfig || {};
  const proposedPluginConfig = input.proposedPluginConfig || {};
  const mode = input.mode || "preserve";
  const existingPluginEntry =
    Object.hasOwn(input, "existingPluginEntry")
      ? input.existingPluginEntry
      : (hasObjectValue(existingPluginConfig) ? { enabled: true, config: existingPluginConfig } : null);
  const detection = detectExistingInstall({
    existingPluginEntry,
    installLogContent: input.installLogContent || "",
  });

  const before = summarizeCoreFeatureState(existingPluginConfig);
  const afterConfig = mode === "preserve"
    ? resolveEffectiveConfig(effectivePlanInput(proposedPluginConfig))
    : resolveEffectiveConfig(applyInstallerFeaturePolicy(
      { enabled: true, config: proposedPluginConfig },
      { mode, confirmedAt: input.confirmedAt },
    ).config);
  const after = summarizeCoreFeatureState(afterConfig);

  const beforeMissing = featureKeySet(before.missing);
  const beforeDisabled = featureKeySet(before.disabled);

  const newlyActivated = after.active.filter((feature) => beforeMissing.has(feature.key));
  const preservedDisabled = after.disabled.filter((feature) => beforeDisabled.has(feature.key));
  const reactivated = after.active.filter((feature) => beforeDisabled.has(feature.key));
  const newlyDisabled = after.disabled.filter((feature) => !beforeDisabled.has(feature.key));

  return {
    isUpdate: detection.isUpdate,
    detectedBy: detection.detectedBy,
    logEventCount: detection.logEventCount,
    ignoredLogLines: detection.ignoredLogLines,
    mode,
    before,
    after,
    afterConfig,
    newlyActivated,
    preservedDisabled,
    reactivated,
    newlyDisabled,
  };
}

/**
 * Build a secret-free installer ledger event.
 * @param {object} input - Event metadata, before/after configs and optional reminder choice and status.
 * @returns {object} JSON-serializable append-only installer event.
 */
export function buildInstallLogEvent(input = {}) {
  const before = summarizeCoreFeatureState(input.beforeConfig || {});
  const after = summarizeCoreFeatureState(input.afterConfig || {});
  const plan = createFeatureUpdatePlan({
    existingPluginConfig: input.beforeConfig || {},
    proposedPluginConfig: input.afterConfig || {},
    mode: input.featureMode || "preserve",
  });

  const { choice, status } = input.reminderModel || {};
  const reminderModel = ["none", "jev", "parser", "d1-2b", "kev-4b"].includes(choice)
    && ["default", "configured", "skipped", "failed"].includes(status) ? { choice, status } : null;

  return {
    kind: INSTALL_LOG_KIND,
    schemaVersion: INSTALL_LOG_SCHEMA_VERSION,
    createdAt: input.createdAt || new Date().toISOString(),
    packageVersion: input.packageVersion || null,
    installMode: input.installMode || "install",
    featureMode: input.featureMode || "preserve",
    detectedBy: input.detectedBy || { config: false, log: false },
    ...(reminderModel ? { reminderModel } : {}),
    featureSummary: {
      active: after.active.map((feature) => feature.key),
      disabled: after.disabled.map((feature) => feature.key),
      missing: after.missing.map((feature) => feature.key),
    },
    changes: {
      newlyActivated: plan.newlyActivated.map((feature) => feature.key),
      preservedDisabled: plan.preservedDisabled.map((feature) => feature.key),
      reactivated: plan.reactivated.map((feature) => feature.key),
      previouslyMissing: before.missing.map((feature) => feature.key),
    },
    dataSafety: {
      memoryDataDeleted: false,
      configBackedUp: true,
      installLogAppendOnly: true,
    },
  };
}

const omit = (object, keys) => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
const endpointOf = (block) => String(block.baseUrl ?? "").trim().replace(/\/+$/, "") || "https://api.openai.com/v1";

/** Put a typed key into a block, or leave the credential it has. */
function withCredential(block, answer) {
  return answer === undefined || answer === KEEP_CREDENTIAL ? block : { ...omit(block, CREDENTIAL_KEYS), apiKey: answer };
}

/** Whether the dialog names the vector space that is already configured. */
function isSameEmbedding(existing, selected) {
  const local = selected.provider === "local-transformers";
  if (local !== (existing.provider === "local-transformers") || existing.provider === "local-inference") return false;
  const [before, after] = local ? [existing.local ?? {}, selected.local] : [existing, selected];
  const model = before.model ?? (local ? DEFAULT_LOCAL_E5_MODEL : LEGACY_DEFAULT_MODEL);
  const dimensions = before.dimensions ?? existing.dimensions ?? embeddingDimensionsForModel(model);
  return model === after.model
    && (dimensions == null || dimensions === after.dimensions)
    && (local ? !before.revision || before.revision === after.revision : endpointOf(before) === endpointOf(after));
}

function reconfigureEmbedding(existing, selected) {
  if (isSameEmbedding(existing, selected)) {
    const block = withCredential(existing, selected.apiKey);
    return selected.fallback ? { ...block, fallback: selected.fallback } : block;
  }
  const local = selected.provider === "local-transformers";
  // What describes the old vectors goes. Timeouts, caches and the routes of
  // single stores, which name their own provider, do not depend on it.
  const kept = omit(existing, ["provider", "instance", "model", "dimensions", "revision", "normalization", "dtype", "prefixScheme",
    "instruction", "local", "fallback", "baseUrl", ...(local ? CREDENTIAL_KEYS : []),
    ...(!local && endpointOf(existing) === endpointOf(selected) ? [] : ["encodingFormat"])]);
  const next = withCredential({ ...kept, ...omit(selected, ["apiKey"]) }, selected.apiKey);
  if (local) {
    const { cacheDir, maxBatchSize } = existing.local ?? {};
    next.local = { ...selected.local, ...(cacheDir ? { cacheDir } : {}), ...(maxBatchSize ? { maxBatchSize } : {}) };
  }
  return next;
}

/** The embedding as the plugin resolves it at its start. */
function effectiveEmbedding(config) {
  const embedding = isPlainObject(config?.embedding) ? config.embedding : {};
  // The folder of the model cache may name a variable that only the gateway has.
  return normalizeEmbeddingConfig({ ...embedding, local: { ...embedding.local, cacheDir: "/" } }, {
    mode: "existing",
    acceptNonCommercialLicense: config?.modelPreparation?.acceptNonCommercialLicense === true,
    localInference: config?.localInference,
  });
}

function reconfigureReranker(existing, selected) {
  // The dialog only turns it off. Its settings are there when it is wanted again.
  if (selected.enabled === false) return { ...existing, enabled: false };
  const answers = omit(selected, ["apiKey", "candidates", "local"]);
  const inferred = existing.provider ?? ((existing.apiKey || existing.apiKeyEnv || existing.apiKeyRef) ? "cohere" : undefined);
  const same = inferred === selected.provider;
  const kept = same ? existing : omit(existing, [...CREDENTIAL_KEYS, "provider", "baseUrl", "protocol", "model", "local"]);
  const next = withCredential({ ...kept, ...answers }, selected.apiKey);
  if (selected.local) {
    const { model, cacheDir } = selected.local;
    const local = same ? existing.local ?? {} : {};
    next.local = { cacheDir, ...((local.model ?? existing.model ?? model) === model ? local : omit(local, ["revision", "dtype"])), model };
    delete next.model;
  }
  return next;
}

function reconfigureObsidianBridge(existing, selected) {
  if (selected.enabled === false) return { ...existing, enabled: false };
  const previous = Array.isArray(existing.workspaces) ? existing.workspaces : [];
  // Like the bridge: an entry that names no agent belongs to the one its id spells.
  const agentOf = (entry) => workspaceEntryAgent(entry) || (entry?.workspace_id || entry?.workspaceId || entry?.id || entry?.name);
  const chosen = selected.workspaces.flatMap((workspace) => {
    const own = previous.filter((entry) => agentOf(entry) === agentOf(workspace));
    if (own.length === 0) return [workspace];
    // An agent may have entries for several vaults, each with rules of its own. The answer replaces one vault: the
    // chosen one if it is among them, else the first. The other entries stay as they are.
    const replaced = own.some((entry) => workspaceEntryPath(entry) === workspace.path) ? workspace.path : workspaceEntryPath(own[0]);
    return own.map((entry) => workspaceEntryPath(entry) === replaced
      ? { ...omit(entry, ["workspace", "workspaceDir", "workspacePath", "dir"]), path: workspace.path } : entry);
  });
  // The answer is about these agents only. Everyone else keeps their entries.
  const asked = new Set(selected.workspaces.map(agentOf));
  const workspaces = [...chosen, ...previous.filter((entry) => !asked.has(agentOf(entry)))];
  const vault = selected.workspaces[0]?.path;
  return { ...(vault && configuredPath(existing.vaultPath) !== vault ? omit(existing, ["vaultPath"]) : existing), enabled: true, workspaces };
}

const workspaceTables = (config) => {
  const neo = buildNeoWorkspaceAliases({ obsidianBridge: config.obsidianBridge, neo: config.neo });
  return buildMemoryWorkspaceAliases(config, neo);
};

/**
 * Cards, vault receipts and switches belong to a workspace id. A folder an
 * agent works in must not lose its id only because another vault was chosen,
 * or because several agents now share it. `neo.workspaces` keeps it.
 */
function keepWorkspaceIds(before, config, folders) {
  const named = (settings) => {
    try {
      return new Set(workspaceTables(settings).paths.map(({ path }) => path));
    } catch {
      return null; // It does not start: no id to keep before, and afterwards the final check says why.
    }
  };
  const [old, next] = [named(before), named(config)];
  if (!old || !next) return;
  const lost = new Set(folders.map(canonicalPath).filter((path) => path && old.has(path) && !next.has(path)));
  const kept = [...lost].flatMap((path) => {
    const entry = [before.obsidianBridge.workspaces].flat(Infinity)
      .find((candidate) => candidate && workspaceEntryKey(candidate) && workspaceEntryPaths(candidate).map(canonicalPath).includes(path));
    const agentId = workspaceEntryAgent(entry);
    return [{ workspaceKey: workspaceEntryKey(entry), ...(agentId ? { agentId } : {}), path }];
  });
  if (kept.length) config.neo = { ...config.neo, workspaces: [...(config.neo?.workspaces ?? []), ...kept] };
}

/**
 * Apply the answers of the installer dialog to an existing plugin entry. Only
 * what the dialog asks for changes, everything else stays, known or not.
 * @param {{existing: object, selected: object, keep?: string[], storeRoot?: string, folders?: string[]}} input - `selected` is the entry a new
 *   installation would get for the same answers, `keep` names the blocks (`embedding`, `reranker`, `obsidianBridge`) that were
 *   left as they are, `storeRoot` is the store in use, `folders` are the workspaces of the agents.
 * @returns {object} The new plugin entry.
 * @throws {Error} When the plugin would not start with the new embedding.
 */
export function reconfigurePluginEntry({ existing, selected, keep = [], storeRoot, folders = [] }) {
  const entry = clone(existing);
  const config = isPlainObject(entry.config) ? entry.config : (entry.config = {});
  const answers = clone(selected.config);
  if (storeRoot && !configuredPath(config.baseDbPath)) config.baseDbPath = storeRoot;

  if (!keep.includes("embedding")) {
    const before = isPlainObject(config.embedding) ? config.embedding : {};
    const same = isSameEmbedding(before, answers.embedding);
    config.embedding = reconfigureEmbedding(before, answers.embedding);
    if (!same) delete config.reembedding;
    const accepted = config.modelPreparation?.acceptNonCommercialLicense === true;
    if (answers.modelPreparation) {
      if (!same || !accepted) config.modelPreparation = answers.modelPreparation;
    } else if (!same && !(accepted && before.routes?.some?.((route) => route?.provider?.provider === "local-transformers"))) {
      // The acceptance also counts for the local models of the routes.
      delete config.modelPreparation;
    }
    effectiveEmbedding(config);
  }
  if (!keep.includes("reranker")) {
    config.reranker = reconfigureReranker(isPlainObject(config.reranker) ? config.reranker : {}, answers.reranker);
    normalizeRerankerConfig(config.reranker);
  }
  // Without a setting merging is on.
  const merging = isPlainObject(config.merging) ? config.merging : {};
  if ((merging.enabled !== false) !== answers.merging.enabled) config.merging = { ...merging, enabled: answers.merging.enabled };
  if (!keep.includes("obsidianBridge")) {
    config.obsidianBridge = isPlainObject(config.obsidianBridge)
      ? reconfigureObsidianBridge(config.obsidianBridge, answers.obsidianBridge)
      : answers.obsidianBridge;
    keepWorkspaceIds(existing.config ?? {}, config, folders);
  }
  return entry;
}

/**
 * Build the workspace assignment as the plugin does at its start. It refuses
 * to start when two settings contradict each other.
 * @param {object} [config] - Plugin config.
 * @returns {void}
 * @throws {Error} With the reason the plugin would give.
 */
export function assertWorkspacesStart(config = {}) {
  try {
    workspaceTables(config);
  } catch (error) {
    throw new Error(`${error.message}: check obsidianBridge.workspaces, neo.workspaces and workspaceAliases`, { cause: error });
  }
}

/**
 * Name the settings two plugin entries differ in and those they share, without any value.
 * @param {object|null} before - Plugin entry before.
 * @param {object|null} after - Plugin entry after.
 * @returns {{changed: string[], kept: string[]}} Names, those of a block as `block.name`.
 */
export function comparePluginEntries(before, after) {
  const settings = (entry) => ({ ...omit(entry ?? {}, ["config"]), ...(entry?.config ?? {}) });
  const [old, next] = [settings(before), settings(after)];
  const names = (...objects) => [...new Set(objects.flatMap((object) => Object.keys(object)))];
  const changed = [];
  const kept = [];
  for (const name of names(old, next)) {
    if (isDeepStrictEqual(old[name], next[name])) kept.push(name);
    else if (isPlainObject(old[name]) && isPlainObject(next[name])) {
      changed.push(...names(old[name], next[name]).filter((key) => !isDeepStrictEqual(old[name][key], next[name][key])).map((key) => `${name}.${key}`));
    } else changed.push(name);
  }
  return { changed: changed.sort(), kept: kept.sort() };
}

/**
 * Where the store of an installation is, what belongs to it elsewhere, and the vector width the plugin uses with its config.
 * @param {{stateDir: string, pluginConfig?: object|null}} input - Without `pluginConfig` the file in `stateDir` is read.
 * @returns {{storeRoot: string, writerRoot: string, snapshotRoot: string|null, dimensions: number|null, dimensionsProblem: string|null, activeGeneration: string|null, places: Array<{key: string, path: string}>, excluded: string[], problem: string|null}} Resolved locations.
 *   `places` are the folders outside `snapshotRoot` that belong to a snapshot, `excluded` the entries of the store that do not. `problem` says why they are unknown, `dimensionsProblem` why the plugin refuses the embedding.
 */
export function describeStore({ stateDir, pluginConfig } = {}) {
  const config = (pluginConfig === undefined ? readPluginConfigFile(stateDir) : pluginConfig) ?? undefined;
  const storeRoot = configuredStoreRoot(config, stateDir);
  const writerRoot = configuredWriterRoot(config, stateDir);
  // A folder around the snapshots cannot be swapped for one of them, unless they lie directly in it.
  const holdsSnapshots = (dir) => ![".snapshots", ".."].includes(relative(dir, resolve(stateDir, "memory", ".snapshots")).split(sep)[0]);
  const snapshotRoot = [storeRoot, writerRoot].find((dir) => !holdsSnapshots(dir)) ?? null;
  let live = { places: [] };
  let problem = null;
  try {
    live = configuredLiveData(config, stateDir);
    if (snapshotRoot !== storeRoot) throw new Error(`${storeRoot} contains the OpenClaw directory`);
  } catch (error) {
    live = { places: [] };
    problem = error.message;
  }
  let dimensions = null;
  let dimensionsProblem = null;
  try {
    dimensions = config?.reembedding?.activeGeneration ? config.reembedding.dimensions : effectiveEmbedding(config).dimensions;
  } catch (error) {
    dimensionsProblem = error.message;
  }
  return {
    storeRoot,
    writerRoot,
    snapshotRoot,
    activeGeneration: config?.reembedding?.activeGeneration || null,
    places: live.places,
    excluded: mediaSnapshotExclusions(config),
    problem,
    dimensions: Number.isSafeInteger(dimensions) && dimensions > 0 ? dimensions : null,
    dimensionsProblem,
  };
}

/**
 * The agents of a host config and the workspace OpenClaw gives each of them
 * (`resolveAgentWorkspaceDir` in the host).
 * @param {{stateDir: string, host?: object, environment?: object|null}} input - `environment` replaces this process and the host's `.env`, for another machine.
 * @returns {Array<{id: string, workspace: string|null, problem?: string, previous?: string, assumed?: boolean}>} `workspace` is null when it cannot be resolved here; `previous` is the folder older installers used instead.
 * @throws {Error} When OpenClaw would refuse the form of the list.
 */
export function describeAgents({ stateDir, host, environment } = {}) {
  const env = environment ?? { ...hostEnvironment(host ?? {}, stateDir), ...Object.fromEntries(Object.entries(process.env).filter(([, value]) => value)) };
  const agents = isPlainObject(host?.agents) ? host.agents : {};
  for (const [key, valid, form] of [["entries", isPlainObject, "an object with the agent ids as keys"], ["list", Array.isArray, "an array"]]) {
    if (agents[key] === undefined) continue;
    // Assuming main here would leave out every other agent.
    if (!valid(agents[key])) throw new Error(`agents.${key} in openclaw.json is not ${form}. OpenClaw does not accept this`);
    break;
  }
  // `entries` wins over the older `list`. The oldest configs hold the agents directly.
  const listed = isPlainObject(agents.entries) ? Object.entries(agents.entries)
    : Array.isArray(agents.list) ? agents.list.map((entry) => [entry?.id, entry])
      : Object.entries(agents).filter(([key]) => !["ownership", "defaults", "list", "entries"].includes(key));
  const roster = [];
  const names = new Map();
  for (const [name, entry] of listed) {
    if (typeof name !== "string" || !name || !isPlainObject(entry)) continue;
    const id = hostAgentId(name);
    if (names.has(id)) continue;
    names.set(id, name);
    roster.push([id, entry]);
  }
  const assumed = roster.length === 0;
  if (assumed) roster.push(["main", {}]);
  const marked = agents.ownership === "explicit" ? [] : roster.filter(([, entry]) => entry?.default === true);
  // In an unmarked `list` the first agent was the default. `openclaw doctor`
  // keeps its workspace when it moves the list to `entries`.
  const firstOwns = !isPlainObject(agents.entries) && Array.isArray(agents.list) && agents.ownership === undefined
    && roster.every(([, entry]) => (entry.default ?? false) === false);
  // Only the owner uses the shared folder itself.
  const owner = marked.length === 1 ? marked[0][0] : roster.length === 1 || firstOwns ? roster[0][0] : null;
  const shared = configuredPath(agents.defaults?.workspace);

  const absolute = (path) => {
    // The host resolves it against the working directory of the gateway.
    if (!isAbsolute(path)) throw new Error("The path is relative");
    return resolve(path);
  };
  const osHome = env.HOME || homedir();
  const home = (configuredPath(env.OPENCLAW_HOME) ?? osHome).replace(/^~(?=$|\/)/, () => osHome);
  const configured = (value) => absolute(resolveEnvReferences(value, env).trim().replace(/^~(?=$|\/)/, () => home));
  const inherited = (id) => {
    if (shared) return id === owner ? configured(shared) : join(configured(shared), id);
    if (id !== owner) return join(stateDir, `workspace-${id}`);
    const preset = configuredPath(env.OPENCLAW_WORKSPACE_DIR);
    return preset ? absolute(preset) : join(stateDir, "workspace");
  };

  const described = roster.map(([id, entry]) => {
    const own = configuredPath(entry?.workspace);
    // Older installers built the folder from the name as written.
    const name = names.get(id) ?? id;
    try {
      const workspace = own ? configured(own) : inherited(id);
      return { id, workspace, ...(own ? {} : { previous: join(stateDir, name === "main" ? "workspace" : `workspace-${name}`) }), ...(assumed ? { assumed } : {}) };
    } catch (error) {
      return { id, workspace: null, problem: error.message, ...(assumed ? { assumed } : {}) };
    }
  });
  const used = new Set(described.map((agent) => agent.workspace));
  for (const agent of described) if (used.has(agent.previous)) delete agent.previous;
  return described;
}

async function loadLanceDb(packageRoots) {
  let cause;
  for (const root of packageRoots) {
    try {
      const entry = createRequire(join(resolve(root), "package.json")).resolve("@lancedb/lancedb");
      return await import(pathToFileURL(entry).href);
    } catch (error) {
      cause = error;
    }
  }
  throw new Error(`LanceDB cannot be loaded (${cause?.code || cause?.name || "no location"})`);
}

/**
 * Read the vector width of every existing agent table.
 * @param {{writerRoot: string, packageRoots: string[]}} input - Store and folders that may hold the LanceDB package.
 * @returns {Promise<Array<{agent: string, status: string, dimension?: number, error?: string}>>} One entry per table; `unknown` was not read.
 */
export async function readStoreDimensions({ writerRoot, packageRoots = [] }) {
  if (!existsSync(writerRoot)) return [];
  const { agents } = sortAgentFolders(readdirSync(writerRoot).filter((name) => existsSync(join(writerRoot, name, "memories.lance"))));
  if (agents.length === 0) return [];
  let lancedb;
  try {
    lancedb = await loadLanceDb(packageRoots);
  } catch (error) {
    return agents.map((agent) => ({ agent, status: "unknown", error: error.message }));
  }
  const tables = [];
  for (const agent of agents) {
    const { status, dimension, error } = await readExistingTableDimension(join(writerRoot, agent), lancedb);
    tables.push({ agent, status, ...(dimension ? { dimension } : {}), ...(error ? { error } : {}) });
  }
  return tables;
}

function readJsonEnv(name, fallback = {}) {
  const raw = process.env[name];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${name} contains invalid JSON: ${err.message}`);
  }
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const command = process.argv[2];
  const input = process.argv[3] === "--stdin" ? JSON.parse(readFileSync(0, "utf8")) : readJsonEnv("PLUR1BUS_INSTALLER_INPUT", {});

  if (command === "complete-plugin-entry") {
    const entry = applyInstallerFeaturePolicy(input.pluginEntry || {}, {
      mode: input.mode || "preserve",
      confirmedAt: input.confirmedAt,
    });
    assertWorkspacesStart(entry.config ?? {});
    writeJson(entry);
    return;
  }
  if (command === "feature-plan") {
    writeJson(createFeatureUpdatePlan(input));
    return;
  }
  if (command === "install-event") {
    writeJson(buildInstallLogEvent(input));
    return;
  }
  if (command === "describe-store") {
    writeJson(describeStore(input));
    return;
  }
  if (command === "describe-agents") {
    writeJson(describeAgents(input));
    return;
  }
  if (command === "reconfigure-plugin-entry") {
    writeJson(reconfigurePluginEntry(input));
    return;
  }
  if (command === "compare-plugin-entries") {
    writeJson(comparePluginEntries(input.before, input.after));
    return;
  }
  if (command === "agent-folders") {
    writeJson(sortAgentFolders(input.names));
    return;
  }
  if (command === "store-dimensions") {
    writeJson(await readStoreDimensions(input));
    return;
  }

  console.error("Usage: PLUR1BUS_INSTALLER_INPUT=<json> node scripts/lib/installer-config.mjs <complete-plugin-entry|feature-plan|install-event|describe-store|describe-agents|reconfigure-plugin-entry|compare-plugin-entries|agent-folders|store-dimensions>");
  process.exitCode = 2;
}

if (isMain(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`installer-config: ${error.message}`);
    process.exitCode = 1;
  }
}
