// The registered plugin with captured hooks, for tests of the work after a turn.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { POST_TURN_QUEUE_DIR } from "../../lib/post-turn-queue.js";
import { LocalTransformersEmbeddingProvider } from "../../lib/providers/embedding-local-transformers.js";
import { makeTempDir } from "./temp-dir.js";

/** Queue files of one agent, oldest first. */
export function entryFiles(base, agentId = "main") {
  const dir = join(base, POST_TURN_QUEUE_DIR, agentId);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).sort() : [];
}

const VECTOR_DIM = 384;
const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
  normalizeMessageChannel(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
  isIncognitoSessionKey() { return false; },
});

function createApi(baseDbPath, configOverrides, runtimeLlm) {
  const commands = [];
  const hooks = new Map();
  const services = [];
  const logs = [];
  return {
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
      autoCapture: false,
      autoRecall: false,
      neo: { enabled: false },
      obsidianBridge: { enabled: false },
      featureCronSetup: { auto: false },
      gc: { enabled: false },
      ...configOverrides,
    },
    logger: {
      debug(...args) { logs.push(["debug", ...args]); },
      error(...args) { logs.push(["error", ...args]); },
      info(...args) { logs.push(["info", ...args]); },
      warn(...args) { logs.push(["warn", ...args]); },
    },
    runtime: {
      llm: runtimeLlm,
      agent: {
        async resolveAgentWorkspaceDir() { return baseDbPath; },
        session: { async getSessionEntry() { return null; } },
      },
    },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerTool() {},
    registerService(service) { services.push(service); },
    on(name, handler) {
      if (!hooks.has(name)) hooks.set(name, []);
      hooks.get(name).push(handler);
    },
    _commands: commands,
    _logs: logs,
    async _emit(name, event, ctx) {
      return Promise.all((hooks.get(name) || []).map((handler) => handler(event, ctx)));
    },
    async _shutdown() {
      await Promise.all((hooks.get("gateway_stop") || []).map((handler) => handler({}, {})));
      await Promise.all(services.map((service) => service?.stop?.()));
    },
  };
}

/**
 * Registers the plugin on a fresh or given base directory.
 * @param {object} t test context, shuts the plugin down
 * @param {object} [runtimeOverrides] keys below `runtime`
 * @param {{baseDbPath?: string, config?: object}} [options] an existing directory simulates a restart
 */
export async function startPlugin(t, runtimeOverrides = {}, { baseDbPath: existing, config = {} } = {}) {
  const baseDbPath = existing || makeTempDir("plur1bus-post-turn-e2e-");
  if (!existing) t.after(() => rmSync(baseDbPath, { recursive: true, force: true }));
  const originalEmbedPassage = LocalTransformersEmbeddingProvider.prototype.embedPassage;
  const originalEmbedBatch = LocalTransformersEmbeddingProvider.prototype.embedBatch;
  LocalTransformersEmbeddingProvider.prototype.embedPassage = async () => Array(VECTOR_DIM).fill(0.1);
  LocalTransformersEmbeddingProvider.prototype.embedBatch = async (texts) => texts.map(() => Array(VECTOR_DIM).fill(0.1));
  t.after(() => {
    LocalTransformersEmbeddingProvider.prototype.embedPassage = originalEmbedPassage;
    LocalTransformersEmbeddingProvider.prototype.embedBatch = originalEmbedBatch;
  });

  const purposes = [];
  const pluginModule = await import(`../../index.js?post-turn-queue=${Date.now()}-${Math.random()}`);
  const api = createApi(baseDbPath, {
    autoCapture: true,
    neo: { enabled: true },
    merging: { enabled: true },
    emotion: { t3: { enabled: false } },
    runtime: { captureTimeoutMs: 10_000, ...runtimeOverrides },
    ...config,
  }, {
    async complete(params) {
      purposes.push(params.purpose);
      await api._gate?.(params.purpose);
      return { text: "[]", provider: "test", model: "test", usage: {} };
    },
  });
  t.after(() => api._shutdown());
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  return { api, baseDbPath, agentId: "post-turn-agent", purposes };
}
