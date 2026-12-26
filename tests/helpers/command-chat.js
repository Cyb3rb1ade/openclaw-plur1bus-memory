// The registered plugin with a real store, driven through its chat commands.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { LocalTransformersEmbeddingProvider } from "../../lib/providers/embedding-local-transformers.js";
import { makeTempDir } from "./temp-dir.js";

export const AGENT = "main";
export const OWNER = "7";
export const DIRECT_KEY = `agent:${AGENT}:telegram:default:direct:${OWNER}`;
const DIM = 384;

/** Words decide the place, so a text is closest to itself. */
function wordVector(text) {
  const vector = Array(DIM).fill(0.01);
  for (const word of String(text).toLowerCase().split(/\W+/)) {
    let hash = 7;
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) % DIM;
    vector[hash] += 1;
  }
  const norm = Math.hypot(...vector);
  return vector.map((value) => value / norm);
}

const routing = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return value?.trim().toLowerCase() || undefined; },
  normalizeMessageChannel(value) { return value?.trim().toLowerCase() || undefined; },
  isIncognitoSessionKey() { return false; },
});

/**
 * @param {object} t test context, shuts the plugin down
 * @param {{cards?: object[], config?: object, hostConfig?: object, hostApi?: object}} [options] `cards` are rows of the
 *   agent's own table; `hostConfig` replaces the one that names OWNER as the owner; `hostApi` adds registration functions of the host.
 * @returns {Promise<{run: Function, press: Function, card: Function, api: object, tools: Function[], baseDbPath: string, workspaceDir: string}>}
 *   `run(line, ctx)` answers one command; `ctx.group: true` sends it from a group, `ctx.senderId` names the sender.
 */
export async function startCommandChat(t, { cards = [], config = {}, hostConfig = {}, hostApi = {} } = {}) {
  const root = makeTempDir("command-chat-");
  const baseDbPath = join(root, "base");
  const workspaceDir = join(root, "ws");
  mkdirSync(baseDbPath);
  mkdirSync(workspaceDir);
  const provider = LocalTransformersEmbeddingProvider.prototype;
  const { embedPassage, embedQuery, embedBatch } = provider;
  provider.embedPassage = provider.embedQuery = async (text) => wordVector(text);
  provider.embedBatch = async (texts) => texts.map(wordVector);
  t.after(() => Object.assign(provider, { embedPassage, embedQuery, embedBatch }));

  const plugin = await import(`../../index.js?command-chat=${Math.random()}`);
  const table = async (fn) => {
    const db = new plugin.MemoryDB(join(baseDbPath, AGENT), DIM);
    try { return await fn(db); } finally { await db.shutdown(); }
  };
  await table(async (db) => {
    for (const card of cards) {
      await db.store({
        type: "memory", vector: wordVector(card.text), category: "fact", createdAt: Date.now(), storedBy: AGENT, agentId: AGENT,
        origin: "dm", trustLevel: "untrusted", status: "active", sourceMessageRole: "user", ...card,
      });
    }
  });

  const commands = [];
  const hooks = [];
  const services = [];
  const handlers = [];
  const tools = [];
  const log = () => {};
  const api = {
    pluginConfig: {
      baseDbPath, language: "de", autoCapture: false, autoRecall: false,
      embedding: { provider: "local-transformers", local: { dimensions: DIM } },
      neo: { enabled: true, workspaces: [{ workspaceKey: AGENT, path: workspaceDir }] }, obsidianBridge: { enabled: false }, featureCronSetup: { auto: false },
      gc: { enabled: false }, emotion: { t3: { enabled: false } }, ...config,
    },
    config: {
      workspaceDir, commands: { ownerAllowFrom: [`telegram:${OWNER}`] },
      channels: { telegram: { allowFrom: [OWNER] } },
      bindings: [{ agentId: AGENT, match: { channel: "telegram", accountId: "default" } }], ...hostConfig,
    },
    logger: { debug: log, info: log, warn: log, error: log },
    runtime: {
      // Without a model /wiki prints the entries themselves.
      llm: { async complete() { throw new Error("no model in this test"); } },
      agent: { async resolveAgentWorkspaceDir() { return workspaceDir; }, session: { async getSessionEntry() { return null; } } },
      config: { current: () => api.config },
    },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerTool(tool) { tools.push(tool); },
    registerInteractiveHandler(entry) { handlers.push(entry); },
    registerService(service) { services.push(service); },
    on(name, handler) { hooks.push([name, handler]); },
    ...hostApi,
  };
  plugin.default.register(api, { importRouting: async () => routing });
  t.after(async () => {
    for (const [name, handler] of hooks) if (name === "gateway_stop") await handler({}, {});
    for (const service of services) await service?.stop?.();
  });

  const run = async (line, { group = false, senderId = OWNER, ...extra } = {}) => {
    const [, name, args] = /^\/(\S+)\s*([\s\S]*)$/.exec(line);
    const peer = group ? "group:-100" : `default:direct:${senderId}`;
    const reply = await commands.find((command) => command.name === name).handler({
      senderId, channel: "telegram", channelId: "telegram", isAuthorizedSender: true, agentId: AGENT, accountId: "default",
      sessionKey: `agent:${AGENT}:telegram:${peer}`, sessionId: "s", args, commandBody: line, config: api.config, workspaceDir,
      from: group ? "telegram:group:-100" : `telegram:${senderId}`, to: group ? "telegram:-100" : `telegram:${senderId}`,
      getCurrentConversationBinding: async () => null, runtimeContext: {}, ...extra,
    });
    return typeof reply === "string" ? reply : reply?.text ?? JSON.stringify(reply);
  };
  return { run, api, handlers, hooks, services, tools, baseDbPath, workspaceDir, card: (id) => table((db) => db.getById(id)) };
}
