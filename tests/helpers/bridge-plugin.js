// The registered OpenClaw plugin with an Obsidian bridge, for tests that walk through chat and service together.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as routing from "openclaw/plugin-sdk/routing";

import plugin, { MemoryDB } from "../../index.js";
import { LocalTransformersEmbeddingProvider } from "../../lib/providers/embedding-local-transformers.js";

const noop = () => {};

/** The registered plugin with a bridge that writes, and a chat for each agent. `folderOf` is what the host answers, `workspaces` are the vault entries, `bridge` further settings of the bridge, `api` further members of the plugin API. */
export async function startPlugin(t, { baseDbPath, vault, agents, folderOf, cards = [], workspaces = agents.map((id) => ({ workspaceId: id, agentId: id, path: vault })), neo = {}, bridge = {}, logger = {}, api = {} }) {
  const vector = Array.from({ length: 384 }, (_, index) => Number(index === 0));
  const provider = LocalTransformersEmbeddingProvider.prototype;
  const { embedPassage, embedQuery, embedBatch } = provider;
  provider.embedPassage = provider.embedQuery = async () => [...vector];
  provider.embedBatch = async (texts) => texts.map(() => [...vector]);
  t.after(() => Object.assign(provider, { embedPassage, embedQuery, embedBatch }));
  for (const [id, text, scope = {}] of cards) {
    const db = new MemoryDB(join(baseDbPath, id), 384);
    await db.init();
    await db.store({ id: randomUUID(), type: "memory", vector, text, summary: text, category: "fact", importance: 0.5,
      createdAt: 1_700_000_000_000, scope: "agent-private", agentId: id, storedBy: id, status: "active", ...scope });
    await db.shutdown();
  }
  const [commands, services, stops, gateway] = [[], [], [], {}];
  const hostConfig = {
    commands: { ownerAllowFrom: ["telegram:42"] }, channels: { telegram: { allowFrom: ["42"] } }, agents: { list: agents.map((id) => ({ id })) },
    bindings: agents.map((agentId) => ({ agentId, match: { channel: "telegram", accountId: "default" } })),
  };
  plugin.register({
    pluginConfig: {
      baseDbPath, language: "de", embedding: { provider: "local-transformers", local: { dimensions: 384 } }, autoCapture: false, autoRecall: false,
      neo: { enabled: true, ...neo }, gc: { enabled: false }, featureCronSetup: { auto: false }, dailyConsolidation: { enabled: false },
      skillMiner: { enabled: false }, dreaming: { enabled: false }, emotion: { t3: { enabled: false } },
      obsidianBridge: { enabled: true, watch: true, mode: "apply", dryRun: false, allowWrite: true, workspaces,
        graphLinks: { includeSemantic: true, semanticDiscovery: { enabled: true } }, ...bridge },
    },
    config: hostConfig, logger: { info: noop, warn: noop, error: noop, debug: noop, ...logger },
    runtime: { agent: { resolveAgentWorkspaceDir: (_, id) => folderOf(id), session: { getSessionEntry: async () => null } }, config: { current: () => hostConfig } },
    resolvePath: (value) => value, registerTool: noop, registerCommand: (command) => commands.push(command),
    registerGatewayMethod: (name, handler) => { gateway[name] = handler; },
    registerService: (service) => services.push(service), on: (event, handler) => { if (event === "gateway_stop") stops.push(handler); }, ...api,
  }, { importRouting: async () => routing });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const service of services) await service.stop?.();
    for (const handler of stops) await handler({}, {});
  };
  t.after(stop);
  const say = async (agentId, args, command = "plur1bus", extra = {}) => (await commands.find(({ name }) => name === command).handler({
    args, agentId, senderId: "42", channel: "telegram", accountId: "default", from: "telegram:42", to: "telegram:42", config: hostConfig, isAuthorizedSender: true,
    getCurrentConversationBinding: () => null, workspaceDir: await folderOf(agentId), sessionId: "s", sessionKey: `agent:${agentId}:telegram:default:direct:42`, runtimeContext: {}, ...extra,
  })).text;
  /** The vault question, answered in the chat. */
  const confirm = async (agentId) => {
    const { nonce } = JSON.parse(await say(agentId, "obsidian vault-confirm prepare"));
    assert.equal(JSON.parse(await say(agentId, `obsidian vault-confirm confirm ${nonce}`)).applied, true);
  };
  const cron = { channel: "cron", origin: "cron", source: "cron" };
  return {
    stop, say, confirm, gateway, bridge: services.find(({ id }) => id === "plur1bus-obsidian-bridge"),
    discoverLinks: async (agentId) => JSON.parse(await say(agentId, "internal discover-semantic-links", "plur1bus", cron)),
  };
}

/** The mirrored cards in a vault, as text. */
export const mirrorNotes = (vault) => {
  const folder = join(vault, "plur1bus/memories");
  return existsSync(folder) ? readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8")) : [];
};
