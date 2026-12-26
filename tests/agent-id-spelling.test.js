/**
 * N56-A-20: `Main` in the config is the agent the host runs as `main`. Every
 * binding, owner list and per-agent setting is read under the host's id, and a
 * write keeps the spelling it finds.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { recallPrewarmAgents } from "../adapter/openclaw/register-recall-prewarm.js";
import { registerReminderDelivery } from "../adapter/openclaw/register-reminder-delivery.js";
import { buildReminderQuestionPayload, registerReminderQuestions } from "../adapter/openclaw/register-reminder-questions.js";
import { provedReviewPeer } from "../adapter/openclaw/review-questions.js";
import { liveKnowledgeBudget, publishKnowledgeBudget } from "../engine/config/live-config.js";
import { createTemperamentMutator, projectAgentTemperaments, temperamentPendingIds } from "../lib/agent-temperament.js";
import { createChatModelMutator, isWorkspaceSubagent, projectChatModels, projectSubagentModels } from "../lib/chat-model.js";
import { createCompactionModelMutator, projectCompactionModels } from "../lib/conversation-compaction-model.js";
import { pendingChanges } from "../lib/dashboard-settings.js";
import { createEmotionalStatePool } from "../lib/emotional-state.js";
import {
  agentConfigKey, agentConfigValue, agentOwners, createFeatureModelMutator, dashboardAgentIds, featureModelOverrides,
  isHostAgent, knowledgeFallbackModels, projectFeatureModels,
} from "../lib/featureModels.js";
import { jevEmotionAgentIds } from "../lib/jevEmotionRuntime.js";
import { describePrimaryAgentIds } from "../lib/memory-request-context.js";
import { discoverObsidianWorkspaces, validateBridgeCard } from "../lib/obsidian-bridge.js";
import { getObsidianCapabilityPack } from "../lib/obsidian-control-room.js";
import { collectReviewTargets } from "../lib/obsidian/review-targets.js";
import { selectContextWorkspace } from "../lib/obsidian/safe-paths.js";
import { isOwnerDirectChat, ownerPeerIdsFor } from "../lib/recall-context.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { createKnowledgeBudgetMutator } from "../lib/setup/control-ui-write.js";
import { createExperienceMutator, resolveExperienceLevel } from "../lib/setup/experience-levels.js";
import { experienceScopeIds, projectExperienceCard } from "../lib/setup/experience-webui.js";
import { boundTelegramAccountId, deriveDeliveryFromChannelConfig, telegramReviewOwner } from "../lib/setup/feature-cron-plan.js";
import { applyTemperamentToRawConfig, renderTemperamentOverview } from "../lib/temperament-command.js";
import { resolveLevelTarget } from "../lib/telegram-commands/experience-level.js";

const PLUGIN = "memory-lancedb-namespaced";
const MODELS = { models: { "openai/a": {}, "openai/b": {} }, model: { primary: "openai/a" } };

/** The three shapes the agents of a host config can have. */
const shapes = (agents) => {
  const listed = Object.entries(agents).map(([id, agent]) => ({ ...agent, id }));
  return { "entries by id": { entries: agents }, "entries as an array": { entries: listed }, "the old list": { list: listed } };
};
const hostConfig = (agents = { entries: { Main: {}, Helper: {} } }, config = {}) => ({
  agents: { defaults: MODELS, ...agents },
  bindings: [{ agentId: "Main", match: { channel: "telegram", accountId: "bot", peer: { kind: "direct", id: "42" } } }],
  channels: { telegram: { accounts: { bot: { allowFrom: ["42"] }, other: { allowFrom: ["7"] } } } },
  plugins: { entries: { [PLUGIN]: { config } } },
});
/** The writer of the host over one config object. */
const writer = (host) => ({ runtime: { config: { current: () => host, async mutateConfigFile({ mutate }) { return mutate(host); } } } });
const pluginConfig = (host) => host.plugins.entries[PLUGIN].config;

describe("N56-A-20 bindings and owners", () => {
  it("a binding serves the agent the host routes it to, and no other", () => {
    const host = hostConfig();
    assert.equal(boundTelegramAccountId("main", host), "bot");
    assert.deepEqual(deriveDeliveryFromChannelConfig("main", host, { directOnly: true }), { channel: "telegram", to: "42", accountId: "bot" });
    assert.equal(provedReviewPeer(host, {}, "main", "telegram", "bot", "42"), true);
    assert.deepEqual(ownerPeerIdsFor({ sessionKey: "agent:main:telegram:group:-1", agentId: "main", hostConfig: host }), ["42"]);
    assert.deepEqual(describePrimaryAgentIds(host), ["main"]);

    assert.equal(boundTelegramAccountId("helper", host), null);
    assert.equal(deriveDeliveryFromChannelConfig("helper", host), null);
    assert.equal(provedReviewPeer(host, {}, "helper", "telegram", "bot", "42"), false);
    assert.equal(provedReviewPeer(host, {}, "main", "telegram", "bot", "7"), false);
    assert.deepEqual(ownerPeerIdsFor({ sessionKey: "agent:helper:telegram:group:-1", agentId: "helper", hostConfig: host }), []);
    for (const agentId of ["*", "???", "", " ", null, undefined, 5]) assert.equal(isHostAgent(agentId, "main"), false, String(agentId));
  });

  it("a reminder button finds an agent whose id is too long for the button", async () => {
    const agentId = "a".repeat(40);
    let handler;
    const api = { config: { bindings: [{ agentId: agentId.toUpperCase() }] }, registerInteractiveHandler: (entry) => { handler = entry.handler; } };
    registerReminderQuestions({ api, host: { logger: {} }, cfg: {}, pool: {}, baseDbPath: "/db", reminderDelivery: {} });
    const row = (storedBy) => ({ id: "0a4f6a0e-7f0b-4b52-9f0f-0d0b3a5a1c11", storedBy, text: "Reifen", remindAt: 0 });
    const press = (storedBy) => {
      const data = buildReminderQuestionPayload(row(storedBy), { lang: "de", timeZone: "UTC" }).channelData.telegram.buttons[0][0].callback_data;
      return handler({ callback: { payload: data.slice(6) } });
    };
    // Known, but this caller is not authorized. Another agent's button is not ours.
    assert.deepEqual([await press(agentId), await press("b".repeat(40))], [{ handled: true }, { handled: false }]);
  });

  it("reminders are delivered for every agent any setting names", async () => {
    const visited = new Set();
    const timers = [];
    const hooks = {};
    const delivery = registerReminderDelivery({
      api: { config: { bindings: [{ agentId: "Bound" }] }, registerInteractiveHandler() {}, on: (hook, run) => { hooks[hook] = run; }, registerService() {} },
      host: { logger: { warn() {} } }, baseDbPath: "/db",
      cfg: { reminders: { ask: { enabled: true } }, chatModels: { Chat: "openai/a" }, obsidianBridge: { workspaces: [{ agentId: "Notes" }, { agentId: "../evil" }, {}] } },
      pool: { withAuthoritativeReadDb: async (agentId) => { visited.add(agentId); return []; } },
      schedule: (run) => { timers.push(run); return { unref() {} }; }, clear() {},
    });
    hooks.gateway_start();
    await Promise.all(timers.map((run) => run()));
    await delivery.stop();
    assert.deepEqual([...visited].sort(), ["bound", "chat", "main", "notes"]);
  });

  it("two spellings of one agent count together, so a contradiction stays closed", () => {
    const host = hostConfig();
    host.bindings.push({ agentId: "MAIN", match: { channel: "telegram", accountId: "other", peer: { kind: "direct", id: "7" } } });
    assert.equal(boundTelegramAccountId("main", host), null);
    assert.equal(deriveDeliveryFromChannelConfig("main", host), null);
    assert.equal(provedReviewPeer(host, {}, "main", "telegram", "bot", "42"), true, "each account keeps its own peer");
    assert.equal(provedReviewPeer(host, {}, "main", "telegram", "bot", "7"), false);
  });

  it("an owner list applies to its host agent and closes on a conflict", () => {
    const host = hostConfig();
    const cfg = (owners) => ({ recall: { contextWeighting: { owners } } });
    const owner = (owners, agentId, id) => [
      isOwnerDirectChat({ sessionKey: `agent:${agentId}:telegram:bot:direct:${id}`, userPrincipal: "proved", agentId, owners, hostConfig: host }),
      provedReviewPeer(host, cfg(owners), agentId, "telegram", "bot", id),
    ];
    assert.deepEqual(owner({ Main: ["telegram:9"] }, "main", "9"), [true, true]);
    // The list goes before the allowlist and the binding, which name 42.
    assert.deepEqual(owner({ Main: ["telegram:9"] }, "main", "42"), [false, false]);
    assert.equal(telegramReviewOwner("main", host, cfg({ Main: ["telegram:9"] })), null);
    assert.equal(telegramReviewOwner("main", host, cfg({ Main: ["telegram:42"] }))?.accountId, "bot");
    assert.deepEqual(owner({ Main: ["telegram:9"] }, "helper", "9"), [false, false]);

    for (const owners of [{ main: ["telegram:42"], Main: ["telegram:9"] }, { MAIN: ["telegram:42"], Main: ["telegram:42"] }]) {
      for (const id of ["9", "42"]) assert.deepEqual(owner(owners, "main", id), [false, false], JSON.stringify(owners));
      assert.equal(telegramReviewOwner("main", host, cfg(owners)), null);
      assert.deepEqual(ownerPeerIdsFor({ sessionKey: "agent:main:telegram:group:-1", agentId: "main", owners, hostConfig: host }), []);
    }
    for (const name of ["*", "???", "-"]) assert.equal(agentOwners({ [name]: ["telegram:9"] }, "main"), undefined);
    assert.equal(agentOwners({}, "undefined"), undefined);
  });
});

describe("N56-A-20 settings by agent", () => {
  it("the host's spelling wins, one other spelling is found, several are a conflict", () => {
    assert.equal(agentConfigKey({ Main: 1, main: 2 }, "main"), "main");
    assert.equal(agentConfigKey({ Main: 1, helper: 2 }, "main"), "Main");
    assert.equal(agentConfigKey({ Main: 1, MAIN: 2 }, "main"), undefined);
    assert.equal(agentConfigValue({ "*": 1 }, "main"), undefined);
    assert.equal(agentConfigValue(undefined, "main"), undefined);
    assert.equal(agentConfigValue({}, "constructor"), undefined);
  });

  it("the runtime reads every per-agent setting", () => {
    const config = {
      chatModels: { Main: "openai/b" },
      llmRouter: { agentModels: { Main: { "*": "openai/b", merging: "openai/a" } } },
      schicht15: { agents: { Main: { knowledgeMaxTokens: 9000, knowledgeFallbackModels: ["openai/b"] } } },
      experience: { level: "aware", agents: { Main: "alive" } },
      emotion: { temperaments: { Main: { preset: "stoisch", sensitivity: 0.5, decayMultiplier: 0.6 } } },
      obsidianBridge: { agents: { defaultProfiles: { Main: "conservative" } } },
    };
    assert.equal(featureModelOverrides(config, "merging").main, "openai/a");
    assert.equal(featureModelOverrides(config, "schicht15").main, "openai/b");
    assert.deepEqual(knowledgeFallbackModels(config.schicht15, "main"), ["openai/b"]);
    assert.deepEqual(liveKnowledgeBudget({ config: () => hostConfig(undefined, config), runtime: {} }, "main", {}),
      { cap: 9000, source: "agent", fallbackModels: ["openai/b"] });
    assert.deepEqual(resolveExperienceLevel(config, "main"), { level: "alive", source: "agent" });
    assert.deepEqual(resolveExperienceLevel(config, "helper"), { level: "aware", source: "global" });
    assert.equal(createEmotionalStatePool({ temperaments: config.emotion.temperaments }).get("main").sensitivity, 0.5);
    assert.match(renderTemperamentOverview({ agentId: "main", temperamentsCfg: config.emotion.temperaments }), /für main: stoisch/);
    assert.equal(getObsidianCapabilityPack("main", config).defaultProfile, "conservative");
    assert.deepEqual(recallPrewarmAgents(config), ["main"]);
    assert.ok(jevEmotionAgentIds({ agents: { Coder: true } }).includes("coder"));
  });

  it("a saved budget counts until the host config carries it", () => {
    const stale = { runtime: {}, config: () => hostConfig(undefined, { schicht15: { agents: { Main: { knowledgeMaxTokens: 9000 } } } }) };
    publishKnowledgeBudget("main", 9000, 12000);
    assert.equal(liveKnowledgeBudget(stale, "main", {}).cap, 12000);
    publishKnowledgeBudget("main", 1, 1);
    assert.equal(liveKnowledgeBudget(stale, "main", {}).cap, 9000);
  });

  it("the shared row default is not the entry of an agent called Default", () => {
    assert.deepEqual(resolveExperienceLevel({ experience: { agents: { Default: "alive" } } }, "helper"), { level: null, source: "unset" });
    const pool = createEmotionalStatePool({ temperaments: { Default: { sensitivity: 0.5 } } });
    assert.notEqual(pool.get("helper").sensitivity, 0.5);
    assert.deepEqual(resolveLevelTarget({ type: "agent", agentId: "Global" }, "main"), { error: "reserved_agent", id: "Global" });
    assert.equal(resolveLevelTarget({ type: "agent", agentId: "Main" }, "helper").scope, "main");
  });
});

describe("N56-A-20 the dashboard", () => {
  for (const [name, agents] of Object.entries(shapes({ Main: { workspace: "/w" }, Helper: { workspace: "/w" } }))) {
    it(`shows and saves the choice of an agent with ${name}`, async () => {
      const config = {
        chatModels: { Main: "openai/b" },
        llmRouter: { agentModels: { Main: { merging: "openai/b" } } },
        schicht15: { agents: { Main: { knowledgeMaxTokens: 9000 } } },
        experience: { agents: { Main: "alive" } },
        emotion: { temperaments: { Main: { preset: "warm" } } },
      };
      const host = hostConfig(structuredClone(agents), config);
      const api = writer(host);
      const row = (rows) => rows.find(({ id }) => id === "main");

      assert.deepEqual([...dashboardAgentIds(host, config)], ["main"]);
      assert.deepEqual([...dashboardAgentIds(host, { llmRouter: { dashboardAgents: ["Helper"] } })], ["helper"]);
      assert.equal(row(projectFeatureModels(config, host).agents).features.find(({ id }) => id === "merging").model, "openai/b");
      assert.deepEqual(projectChatModels(config, host).agents.map(({ id, chosen }) => [id, chosen]), [["main", "openai/b"]]);
      assert.deepEqual(projectSubagentModels(config, host).workspaces.map(({ id, agents: subs }) => [id, subs.map((sub) => sub.id)]), [["main", ["helper"]]]);
      assert.equal(isWorkspaceSubagent(host, "helper"), true);
      assert.equal(row(projectAgentTemperaments(config, host).agents).chosen, "warm");
      assert.deepEqual(experienceScopeIds(config, host), ["global", "default", "main"]);
      assert.equal(row(projectExperienceCard({ rawConfig: config, config, hostConfig: host }).scopes).chosen, "alive");

      const before = structuredClone(config);
      await createFeatureModelMutator({ api })({ agentId: "main", feature: "merging", model: "openai/a" });
      await createChatModelMutator({ api, loadModelSession: async () => ({}) })({ agentId: "main", model: "openai/a" });
      await createCompactionModelMutator({ api })({ agentId: "main", model: "openai/b" });
      await createTemperamentMutator({ api, validate: resolveEffectiveConfig })({ agentId: "main", temperament: "stoisch" });
      await createExperienceMutator({ api, validate: () => {}, guarded: [] })({ scope: "main", level: "active" });
      await createKnowledgeBudgetMutator({ api, readHost: () => pluginConfig(host), onWritten() {} })({ agentId: "main", tokens: 12000 });
      const saved = pluginConfig(host);
      assert.deepEqual(saved.llmRouter.agentModels, { Main: { merging: "openai/a" } });
      assert.deepEqual(saved.chatModels, { Main: "openai/a" });
      assert.deepEqual(Object.keys(saved.emotion.temperaments), ["Main"]);
      assert.equal(saved.emotion.temperaments.Main.preset, "stoisch");
      assert.deepEqual(saved.experience.agents, { Main: "active" });
      assert.deepEqual(saved.schicht15.agents, { Main: { knowledgeMaxTokens: 12000 } });
      const roster = host.agents.entries ?? host.agents.list;
      const stored = Array.isArray(roster) ? roster.find(({ id }) => id === "Main") : roster.Main;
      assert.deepEqual([stored.model, stored.compaction], [{ primary: "openai/a" }, { model: "openai/b" }]);
      assert.equal(Object.keys(roster).length, 2, "no second record for the same agent");
      assert.equal(row(projectCompactionModels(host).agents).chosen, "openai/b");
      // The marks for saved but not yet running values carry the ids of the rows.
      assert.deepEqual([...pendingChanges(before, saved)].filter((id) => id.includes(":")).sort(), ["chat:main", "model:main.merging", "temperament:main"]);
      assert.deepEqual(temperamentPendingIds(before, before), []);

      await createFeatureModelMutator({ api })({ agentId: "main", feature: "merging", model: "" });
      await createChatModelMutator({ api, loadModelSession: async () => ({}) })({ agentId: "main", model: "" });
      await createTemperamentMutator({ api, validate: resolveEffectiveConfig })({ agentId: "main", temperament: "" });
      await createExperienceMutator({ api, validate: () => {}, guarded: [] })({ scope: "main", level: "" });
      await createKnowledgeBudgetMutator({ api, readHost: () => pluginConfig(host), onWritten() {} })({ agentId: "main", tokens: "inherit" });
      const reset = pluginConfig(host);
      assert.deepEqual([reset.llmRouter.agentModels, reset.chatModels, reset.emotion.temperaments, reset.experience?.agents, reset.schicht15.agents],
        [{}, undefined, undefined, undefined, undefined]);
    });
  }

  it("the chat command for the temperament keeps the spelling too", () => {
    const host = hostConfig(undefined, { emotion: { temperaments: { Main: { preset: "warm" } } } });
    const { merged } = applyTemperamentToRawConfig(host, PLUGIN, "main", "stoisch");
    assert.deepEqual(Object.entries(pluginConfig(merged).emotion.temperaments).map(([id, { preset }]) => [id, preset]), [["Main", "stoisch"]]);
    assert.equal(pluginConfig(host).emotion.temperaments.Main.preset, "warm");
  });
});

describe("N56-A-20 Obsidian workspaces", () => {
  const bridge = { workspaces: [{ workspace_id: "notes", agent_id: "Main", path: "/vaults/main" }, { workspace_id: "Helper", path: "/vaults/helper" }] };

  it("a workspace belongs to the agent the host runs", async () => {
    assert.deepEqual(discoverObsidianWorkspaces(bridge).map(({ agentId }) => agentId), ["main", "Helper"], "a workspace id is no agent name");
    for (const agentId of ["main", "Main"]) {
      assert.deepEqual(discoverObsidianWorkspaces(bridge, { agentId }).map(({ workspaceId }) => workspaceId), ["notes"]);
      assert.equal(selectContextWorkspace(bridge, { agentId })?.vaultPath, "/vaults/main");
    }
    assert.deepEqual(discoverObsidianWorkspaces(bridge, { agentId: "helper" }), []);
    assert.equal(selectContextWorkspace(bridge, { agentId: "other" }), null);

    const hosted = [];
    await collectReviewTargets(bridge, [], {
      reviewWorkspaceIdentity: async ({ agentId }) => { hosted.push(agentId); },
      reviewAgentIds: () => ["main", "helper"],
    });
    assert.deepEqual(hosted, ["helper"], "main has an entry of its own");
  });

  it("cards that carry the configured spelling stay valid", () => {
    const [workspace] = discoverObsidianWorkspaces(bridge);
    const card = (agent_id) => ({ kind: "decision", frontmatter: { plur1bus_type: "decision", workspace_id: "notes", agent_id, sync_status: "synced" } });
    for (const id of ["main", "Main"]) assert.deepEqual(validateBridgeCard(card(id), workspace).errors, []);
    assert.equal(validateBridgeCard(card("helper"), workspace).errors.length, 1);
  });
});
