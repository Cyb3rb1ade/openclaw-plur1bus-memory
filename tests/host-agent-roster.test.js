/**
 * N56-A-17: every reader of the agent roster takes `agents.entries` before the
 * old `agents.list` and finds an agent whatever spelling the config uses.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";

import { registerReminderDelivery } from "../adapter/openclaw/register-reminder-delivery.js";
import { scheduledSupersessionAgents } from "../engine/jobs/internal-job-bodies.js";
import { temperamentRowIds } from "../lib/agent-temperament.js";
import { projectChatModels } from "../lib/chat-model.js";
import { cronAgentIds, selectAgentsForCronSetup } from "../lib/feature-cron-specs.js";
import { configuredAgentIds, findHostAgent, hostAgentId, unboundChannelAgentId } from "../lib/featureModels.js";
import { describePrimaryAgentIds } from "../lib/memory-request-context.js";
import { wantsPostTurnWork } from "../lib/post-turn-queue.js";
import { discoverPromotionTargets } from "../lib/promoted-memory-reindex.js";
import { deriveDeliveryFromChannelConfig } from "../lib/setup/feature-cron-plan.js";
import { resolveAgentWorkspaceDir } from "../lib/setup/memory-host-runtime.js";
import { realPath } from "../lib/store-location.js";
import { loadSpeechConfig } from "../lib/telegramSpeech.js";
import { resolveAgentPaths } from "../scripts/knowledge-align.mjs";
import { agentWorkspaceDir } from "../scripts/reembed-clean.mjs";
import { makeTempDir } from "./helpers/temp-dir.js";

/** The shapes a config can have. A leftover `list` next to `entries` does not count. */
const shapes = (agents) => ({
  "entries by id": { entries: agents, list: [{ id: "stale", workspace: "/stale" }] },
  "entries as an array": { entries: Object.entries(agents).map(([id, agent]) => ({ ...agent, id })) },
  "the old list": { list: Object.entries(agents).map(([id, agent]) => ({ ...agent, id })) },
});

describe("N56-A-17 the agents of the host config", () => {
  it("the voice reads a config in a folder behind a link, but never a config that is a link", { skip: process.platform === "win32" && "the config must belong to a POSIX user" }, () => {
    const real = makeTempDir("agent-roster-disk-"), link = join(makeTempDir("agent-roster-linked-"), "state");
    symlinkSync(real, link);
    const path = join(link, "openclaw.json");
    writeFileSync(path, JSON.stringify({ agents: { entries: { main: { workspace: "/w/main" } } } }), { mode: 0o600 });
    assert.equal(loadSpeechConfig(path, "main").workspace, "/w/main");
    renameSync(path, join(real, "other.json"));
    symlinkSync(join(real, "other.json"), path);
    assert.throws(() => loadSpeechConfig(path, "main"), /unsafe_path/);
  });

  it("ids follow the rule of the host", () => {
    assert.deepEqual(["Main", " eva ", "Meine Agentin!", "--", "a".repeat(80), "constructor"].map(hostAgentId),
      ["main", "eva", "meine-agentin", "main", "a".repeat(64), "constructor"]);
    assert.deepEqual(configuredAgentIds({ agents: { entries: { Main: {}, main: {}, "Meine Agentin": {} } } }), ["main", "meine-agentin"]);
    assert.deepEqual([configuredAgentIds(null), configuredAgentIds({})], [["main"], ["main"]]);
    assert.equal(findHostAgent({ agents: { entries: { main: {} } } }, "constructor"), undefined);
    assert.equal(findHostAgent({ agents: { entries: { main: {} } } }, undefined), undefined);
  });

  for (const [name, agents] of Object.entries(shapes({ Main: { workspace: "/w/main" }, helper: { workspace: "/w/helper", default: true } }))) {
    it(`every reader understands ${name}`, async () => {
      const root = makeTempDir("agent-roster-");
      const dirs = (id) => join(root, id);
      const roster = JSON.parse(JSON.stringify(agents), (_key, value) => (typeof value === "string" && value.startsWith("/w/") ? dirs(value.slice(3)) : value));
      for (const id of ["main", "helper"]) {
        mkdirSync(dirs(id));
        writeFileSync(join(dirs(id), "MEMORY.md"), "# Memory\n");
      }
      const config = { agents: roster, bindings: [{ agentId: "Main" }, { agentId: "helper" }] };
      const path = join(root, "openclaw.json");
      writeFileSync(path, JSON.stringify(config), { mode: 0o600 });

      assert.deepEqual(configuredAgentIds(config), ["main", "helper"]);
      assert.deepEqual(scheduledSupersessionAgents({ config: () => config }).sort(), ["helper", "main"]);
      const sharing = { ...config, agents: JSON.parse(JSON.stringify(roster).replaceAll(JSON.stringify(dirs("helper")), JSON.stringify(dirs("main")))) };
      assert.deepEqual(scheduledSupersessionAgents({ config: () => sharing }).sort(), ["helper", "main"], "N58-B-4 a shared workspace");
      assert.equal(resolveAgentWorkspaceDir(config, "main"), dirs("main"));
      assert.equal(agentWorkspaceDir(config, "main", root), dirs("main"));
      assert.deepEqual(discoverPromotionTargets(config, root).map(({ agentId, workspaceDir }) => [agentId, workspaceDir]),
        [["helper", realPath(dirs("helper"))], ["main", realPath(dirs("main"))]]);
      const paths = () => resolveAgentPaths({ config: path, stateDir: root, base: root, agents: [], all: true });
      // The host refuses a config of this form. The scripts that read it without the host say so.
      if (Array.isArray(agents.entries)) assert.throws(paths, /agents\.entries in openclaw\.json is not an object/);
      else assert.deepEqual(paths().agents.map(({ agentId, workspaceDir }) => [agentId, workspaceDir]), [["main", dirs("main")], ["helper", dirs("helper")]]);

      const visited = [];
      const timers = [];
      const hooks = {};
      const delivery = registerReminderDelivery({
        api: { config, registerInteractiveHandler() {}, on: (hook, run) => { hooks[hook] = run; }, registerService() {} },
        host: { logger: { warn() {} } }, cfg: { reminders: { ask: { enabled: true } } }, baseDbPath: join(root, "db"),
        pool: { withAuthoritativeReadDb: async (agentId) => { visited.push(agentId); return []; } },
        schedule: (run) => { timers.push(run); return { unref() {} }; }, clear() {},
      });
      hooks.gateway_start();
      await Promise.all(timers.map((run) => run()));
      await delivery.stop();
      assert.ok(visited.includes("helper") && visited.includes("main") && !visited.includes("stale"), visited.join());
    });

    it(`the voice of an agent uses its workspace with ${name}`, { skip: process.platform === "win32" && "the config must belong to a POSIX user" }, () => {
      const path = join(makeTempDir("agent-roster-voice-"), "openclaw.json");
      writeFileSync(path, JSON.stringify({ agents }), { mode: 0o600 });
      assert.equal(loadSpeechConfig(path, "main").workspace, "/w/main");
    });

    it(`the bot of the default agent serves a binding without an account with ${name}`, () => {
      const config = {
        agents, channels: { telegram: { accounts: { one: { defaultTo: "42" }, two: { defaultTo: "43" } } } },
        bindings: [{ agentId: "helper", match: { channel: "telegram", accountId: "two" } }, { agentId: "main", match: { channel: "telegram" } }],
      };
      assert.deepEqual(deriveDeliveryFromChannelConfig("main", config), { channel: "telegram", to: "43", accountId: "two" });
    });
  }

  it("an agent called constructor has only the workspace of the config", () => {
    const root = makeTempDir("agent-roster-key-");
    const path = join(root, "openclaw.json");
    const paths = (agents) => {
      writeFileSync(path, JSON.stringify({ agents }));
      return resolveAgentPaths({ config: path, stateDir: root, base: root, agents: ["constructor"], all: false }).agents[0].workspaceDir;
    };
    assert.equal(paths({ list: [{ id: "constructor", workspace: join(root, "w") }] }), join(root, "w"));
    assert.throws(() => paths({ entries: { main: {} } }), /no workspace/);
  });
});

describe("N60-B-1 the agent that gets the messages without a binding", () => {
  const telegram = (accounts, rest = {}) => ({ telegram: { accounts, ...rest } });
  const bind = (agentId, match) => ({ agentId, match: { channel: "telegram", ...match } });
  const main = { list: [{ id: "main", default: true }, { id: "eva" }] };
  const eva = bind("eva", { accountId: "eva" });
  const bots = telegram({ default: {}, eva: {} });
  const cases = {
    "an unbound default account": [{ agents: main, channels: bots, bindings: [eva] }, "main"],
    "an explicit roster without a system agent": [{ agents: { ownership: "explicit", entries: { main: {}, eva: {} } }, channels: bots, bindings: [eva] }, null],
    "several agents and none marked": [{ agents: { list: [{ id: "main" }, { id: "eva" }] }, channels: bots, bindings: [eva] }, null],
    "a channel without a list of accounts": [{ agents: main, channels: telegram(undefined, { botToken: "t" }), bindings: [] }, "main"],
    "a channel that keeps its login elsewhere": [{ agents: main, channels: { whatsapp: { dmPolicy: "open" } }, bindings: [eva] }, "main"],
    "a token beside the listed accounts": [{ agents: main, channels: telegram({ eva: {} }, { botToken: "t" }), bindings: [eva] }, "main"],
    "an account bound for one chat only": [{ agents: main, channels: telegram({ eva: {} }), bindings: [bind("eva", { accountId: "eva", peer: { kind: "direct", id: "1" } })] }, "main"],
    "an account bound for direct chats only": [{ agents: main, channels: telegram({ eva: {} }), bindings: [bind("eva", { accountId: "eva", peer: { kind: "direct", id: "*" } })] }, "main"],
    "an ACP binding": [{ agents: main, channels: telegram({ eva: {} }), bindings: [{ ...eva, type: "acp" }] }, "main"],
    "every account bound": [{ agents: main, channels: bots, bindings: [eva, bind("eva", {})] }, null],
    "one binding for all accounts": [{ agents: main, channels: bots, bindings: [bind("eva", { accountId: "*" })] }, null],
    "every kind of chat bound": [{ agents: main, channels: telegram({ eva: {} }),
      bindings: ["direct", "group"].map((kind) => bind("eva", { accountId: "eva", peer: { kind, id: "*" } })) }, null],
  };
  const off = {
    "no channel": undefined,
    "defaults for channels only": { defaults: { groupPolicy: "open" } },
    "a channel that is off": telegram({ default: {} }, { enabled: false }),
    "an account that is off": telegram({ default: { enabled: false }, eva: {} }),
    "a channel without a bot": telegram(undefined, { dmPolicy: "open" }),
  };

  for (const [name, [config, expected]] of Object.entries(cases)) {
    it(`${name}: as the host routes`, () => {
      assert.equal(unboundChannelAgentId(config, {}), expected);
      const [[channel, { accounts }]] = Object.entries(config.channels);
      const direct = (accountId) => ["direct", "group"].map((kind) => {
        try { return resolveAgentRoute({ cfg: config, channel, accountId, peer: { kind, id: "777" } }); } catch { return null; }
      });
      const routes = [...new Set(["default", ...Object.keys(accounts ?? {})])]
        .filter((id) => accounts?.[id] || !accounts || config.channels[channel].botToken).flatMap(direct).filter((route) => route?.matchedBy === "default");
      if (expected) assert.deepEqual([...new Set(routes.map(({ agentId }) => agentId))], [expected]);
      else assert.deepEqual(routes, []);
    });
  }
  for (const [name, channels] of Object.entries(off)) {
    it(`${name}: nobody`, () => assert.equal(unboundChannelAgentId({ agents: main, channels, bindings: [eva] }, {}), null));
  }
  // The OpenClaw of the tests does not know this setting yet.
  it("the system agent of an explicit roster", () => {
    const agents = { ownership: "explicit", defaults: { systemAgent: { agentId: "Main" } }, entries: { main: {}, eva: { default: true } } };
    assert.equal(unboundChannelAgentId({ agents, channels: bots, bindings: [eva] }, {}), "main");
  });
  it("a plugin that is off, or a token in the environment", () => {
    const config = { agents: main, channels: bots, bindings: [eva] };
    for (const plugins of [{ enabled: false }, { deny: ["telegram"] }, { entries: { telegram: { enabled: false } } }]) {
      assert.equal(unboundChannelAgentId({ ...config, plugins }, {}), null);
    }
    const listed = { ...config, channels: telegram({ eva: {} }) };
    assert.equal(unboundChannelAgentId(listed, {}), null);
    assert.equal(unboundChannelAgentId(listed, { TELEGRAM_BOT_TOKEN: "t" }), "main");
  });

  it("gets its jobs, its queue and its place in the dashboard, and only then", () => {
    const run = { sessionKey: "agent:main:subagent:1" };
    const served = { agents: main, channels: bots, bindings: [eva] };
    const idle = { ...served, channels: telegram({ eva: {} }) };
    assert.deepEqual(cronAgentIds(served), ["main", "eva"]);
    assert.deepEqual(cronAgentIds(idle), ["eva"]);
    assert.deepEqual(scheduledSupersessionAgents({ config: () => served }), ["main", "eva"]);
    assert.deepEqual(scheduledSupersessionAgents({ config: () => idle }), ["eva"]);
    assert.deepEqual([served, idle].map((config) => wantsPostTurnWork(config, "main", {}, run)), [true, false]);
    assert.deepEqual([served, idle].map((config) => describePrimaryAgentIds(config)), [["eva", "main"], ["eva"]]);
    assert.deepEqual([served, idle].map((config) => projectChatModels({}, config).agents.map(({ id }) => id)), [["main", "eva"], ["eva"]]);
    assert.deepEqual([served, idle].map((config) => temperamentRowIds({}, config).includes("main")), [true, false]);
  });

  it("does not take over the shared workspace of a bound agent", () => {
    const agents = [{ id: "main", workspace: "/w", bindings: 0, isDefault: true }, { id: "eva", workspace: "/w", bindings: 1 }];
    assert.deepEqual(selectAgentsForCronSetup(agents, { unboundAgentId: "main" }).map(({ id }) => id), ["eva"]);
    assert.deepEqual(selectAgentsForCronSetup([{ ...agents[0], workspace: "/m" }, agents[1]], { unboundAgentId: "main" }).map(({ id }) => id), ["main", "eva"]);
  });
});
