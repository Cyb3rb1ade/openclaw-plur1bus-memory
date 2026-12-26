/**
 * engine/config/live-config.js — the engine's one host-neutral re-read of its
 * own config at run time.
 *
 * The engine reads its config once, from createEngine's `config` argument
 * and re-reads only the paths in HOST_REREAD_PATHS for the re-embedding
 * switch probe, experience levels and knowledge_update settings. The schema
 * still describes the initial construction-time read.
 *
 * Hosts differ in what `config()` returns: OpenClaw returns the whole host
 * config with the engine's config under its plugin entry (and may expose a
 * fresher `runtime.config.current()`); a harness-style host without a runtime
 * returns the engine config itself.
 */

import { getProcessSingleton } from "../../lib/process-singleton.js";
import { agentConfigValue, knowledgeFallbackModels } from "../../lib/featureModels.js";
import { resolveKnowledgeBudget } from "../../lib/knowledge-update-budget.js";

/** The engine's entry key in an OpenClaw-style host config. */
export const PLUGIN_CONFIG_KEY = "memory-lancedb-namespaced";

/** Config paths the engine may re-read from the host at run time. */
export const HOST_REREAD_PATHS = Object.freeze(["reembedding.activeGeneration", "experience", "schicht15.knowledgeMaxTokens", "schicht15.knowledgeFallbackModels", "schicht15.agents"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The engine's own config as the host sees it now:
 * `host.runtime?.config?.current?.() || host.config()`, then
 * `.plugins.entries[PLUGIN_CONFIG_KEY].config` when that is an object;
 * otherwise, only when `host.runtime` is null (a harness-style host whose
 * config() IS the engine config), the object itself; otherwise null. Never throws.
 *
 * @param {object} host
 * @returns {Record<string, unknown> | null}
 */
export function livePluginConfig(host) {
  try {
    const current = host?.runtime?.config?.current?.() || host?.config?.();
    const entryConfig = current?.plugins?.entries?.[PLUGIN_CONFIG_KEY]?.config;
    if (isPlainObject(entryConfig)) return entryConfig;
    if (host?.runtime == null && isPlainObject(current)) return current;
    return null;
  } catch {
    return null;
  }
}

/**
 * Read one HOST_REREAD_PATHS path from livePluginConfig(host). A path not in
 * the list throws TypeError; a missing value is undefined.
 *
 * @param {object} host
 * @param {string} path
 * @returns {unknown}
 */
export function readLiveConfigValue(host, path) {
  if (!HOST_REREAD_PATHS.includes(path)) {
    throw new TypeError("config path is not a host re-read path");
  }
  let value = livePluginConfig(host);
  for (const segment of path.split(".")) {
    if (!isPlainObject(value) || !Object.hasOwn(value, segment)) return undefined;
    value = value[segment];
  }
  return value;
}

// Like experience.*, afterWrite "none" can leave runtime.config.current()
// behind the file. Share only the changed numeric leaf across registrations.
const pendingBudgets = () => getProcessSingleton("plur1bus.knowledge.budgets.v1", () => new Map());

/**
 * Publish a committed dashboard change until the host snapshot catches up.
 * @param {string} agentId
 * @param {number|undefined} before Host value before the write.
 * @param {number|undefined} written Undefined removes the override.
 */
export function publishKnowledgeBudget(agentId, before, written) {
  if (before === written) pendingBudgets().delete(agentId);
  else pendingBudgets().set(agentId, { before, written });
}

/**
 * Read one consistent budget and fallback list for a run or dashboard row. A host change to
 * the same leaf supersedes our overlay, including a change made externally.
 * @param {object} host
 * @param {string} agentId
 * @param {object} fallback Construction-time promotion settings.
 * @returns {{cap: number, source: string, fallbackModels: string[]}}
 */
export function liveKnowledgeBudget(host, agentId, fallback) {
  const raw = livePluginConfig(host);
  const settings = raw == null || (host.runtime == null && !Object.hasOwn(raw, "schicht15"))
    ? fallback : raw.schicht15;
  const fallbackModels = knowledgeFallbackModels(settings, agentId);
  const pending = pendingBudgets().get(agentId);
  if (pending) {
    if (raw == null || agentConfigValue(settings?.agents, agentId)?.knowledgeMaxTokens === pending.before) {
      const budget = pending.written === undefined
        ? resolveKnowledgeBudget(settings, undefined, host.logger)
        : { cap: pending.written, source: "agent" };
      return { ...budget, fallbackModels };
    }
    pendingBudgets().delete(agentId);
  }
  return { ...resolveKnowledgeBudget(settings, agentId, host.logger), fallbackModels };
}
