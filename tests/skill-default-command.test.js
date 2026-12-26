/**
 * 7.27.0 (S-5): `/plur1bus setup skills [status|revert]`. Two steps like every config change by chat: the command only
 * previews and keeps a nonce bound to user and chat, `/plur1bus skills confirm <nonce>` writes through the one shared mutator.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { applyFeatureProfile, recommendedProfile, safeProfile } from "../lib/setup/feature-profiles.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "agent-a";
const PLUGIN = "memory-lancedb-namespaced";
const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
  normalizeMessageChannel(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
});
const clone = (value) => JSON.parse(JSON.stringify(value));

async function harness(t, { security = { allowedUserIds: ["12345"] }, hostConfig = null } = {}) {
  const baseDbPath = makeTempDir("skill-default-cmd-db-");
  const workspaceDir = makeTempDir("skill-default-cmd-ws-");
  t.after(() => {
    rmSync(baseDbPath, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });
  const state = { config: hostConfig ?? { plugins: { entries: { [PLUGIN]: { enabled: true, config: { skillMiner: { enabled: true } } } } }, workspaceDir }, writes: [] };
  const commands = [];
  const pluginModule = await import(`../index.js?skill-default=${Math.random().toString(36).slice(2)}`);
  const api = {
    pluginConfig: {
      baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false, autoRecall: false, neo: { enabled: false }, merging: { enabled: false },
      skillMiner: { enabled: true }, security, obsidianBridge: { enabled: false }, featureCronSetup: { auto: false }, gc: { enabled: false },
    },
    config: state.config,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    runtime: {
      llm: null,
      agent: { async resolveAgentWorkspaceDir() { return workspaceDir; } },
      config: {
        current: () => state.config,
        mutateConfigFile: async (params) => {
          state.writes.push({ afterWrite: params.afterWrite });
          const draft = clone(state.config);
          params.mutate(draft);
          state.config = draft;
          return { followUp: { mode: "restart", reason: params.afterWrite.reason, requiresRestart: true } };
        },
      },
    },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerGatewayMethod() {}, registerCli() {}, registerTool() {}, registerService() {}, on() {},
  };
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const handler = commands.find((command) => command.name === "plur1bus").handler;
  const ctx = (args, extra = {}) => ({
    args, agentId: AGENT, channel: "telegram", accountId: "default", from: "telegram:12345", to: "telegram:12345",
    senderId: "12345", userId: "12345", chatId: "telegram:12345", sessionKey: "agent:agent-a:telegram:direct:12345",
    config: { workspaceDir }, workspaceDir, ...extra,
  });
  return { handler, ctx, state, baseDbPath };
}
const nonceOf = (reply) => reply.text.match(/skills confirm ([0-9a-f-]{36})/i)?.[1];

test("T-B14: the command previews and writes nothing", async (t) => {
  const h = await harness(t);
  const reply = await h.handler(h.ctx("setup skills"));
  assert.ok(nonceOf(reply), "a nonce is offered");
  assert.equal(h.state.writes.length, 0);
  assert.match(reply.text, /propose/);
  assert.match(reply.text, /skillMiner\.hostSync\.enabled/);
  assert.match(reply.text, /few minutes|einige Minuten/);
  assert.doesNotMatch(reply.text, /80 s/);
  assert.match(reply.text, /revert/);
});

test("T-B14: the right confirmation writes both keys once through the shared mutator", async (t) => {
  const h = await harness(t);
  const nonce = nonceOf(await h.handler(h.ctx("setup skills")));
  const done = await h.handler(h.ctx(`skills confirm ${nonce}`));
  assert.equal(h.state.writes.length, 1);
  assert.equal(h.state.writes[0].afterWrite.mode, "restart");
  assert.equal(h.state.config.plugins.entries["skill-workshop"].config.autonomous.mode, "propose");
  assert.equal(h.state.config.plugins.entries[PLUGIN].config.skillMiner.hostSync.enabled, true);
  assert.match(done.text, /few minutes|einige Minuten/);
  assert.doesNotMatch(done.text, /80 s/);
  const again = await h.handler(h.ctx(`skills confirm ${nonce}`));
  assert.equal(h.state.writes.length, 1, "a nonce works once");
  assert.ok(again.text);
});

test("N56-F-1 the audit names the operator, not the chat's owner, for a call through the operator path", async (t) => {
  for (const [extra, actor] of [[{}, "telegram:12345"], [{ origin: "operator", source: "cli", gatewayClientScopes: ["operator.admin"] }, "operator"]]) {
    const h = await harness(t);
    await h.handler(h.ctx(`skills confirm ${nonceOf(await h.handler(h.ctx("setup skills", extra)))}`, extra));
    assert.equal(h.state.writes.length, 1);
    const audit = readFileSync(join(h.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(audit.at(-1).op, "skill.default.apply");
    assert.equal(audit.at(-1).actor, actor);
  }
});

test("T-B14: a wrong user, a wrong chat and an unknown nonce write nothing", async (t) => {
  const h = await harness(t, { security: { allowedUserIds: ["12345", "67890"] } });
  const nonce = nonceOf(await h.handler(h.ctx("setup skills")));
  await h.handler(h.ctx(`skills confirm ${nonce}`, { senderId: "67890", userId: "67890" }));
  await h.handler(h.ctx(`skills confirm ${nonce}`, { chatId: "telegram:999", from: "telegram:999", to: "telegram:999", sessionKey: "agent:agent-a:telegram:direct:999" }));
  await h.handler(h.ctx("skills confirm 00000000-0000-4000-8000-000000000000"));
  assert.equal(h.state.writes.length, 0);
  await h.handler(h.ctx(`skills confirm ${nonce}`));
  assert.equal(h.state.writes.length, 1, "the real owner can still confirm");
});

test("T-B14: a user outside the allow list, a group without a list and a blocked config command are refused", async (t) => {
  const outsider = await harness(t);
  const denied = await outsider.handler(outsider.ctx("setup skills", { senderId: "55555", userId: "55555" }));
  assert.equal(nonceOf(denied), undefined);

  const open = await harness(t, { security: {} });
  const group = await open.handler(open.ctx("setup skills", { sessionKey: "agent:agent-a:telegram:group:-100123", chatId: "telegram:-100123", from: "telegram:group:-100123", to: "telegram:group:-100123", chatType: "group", isGroup: true }));
  assert.equal(nonceOf(group), undefined);

  const blocked = await harness(t, { security: { allowedUserIds: ["12345"], allowChatConfigCommands: false } });
  const reply = await blocked.handler(blocked.ctx("setup skills"));
  assert.equal(nonceOf(reply), undefined);
  for (const h of [outsider, open, blocked]) assert.equal(h.state.writes.length, 0);
});

test("T-B14: a cron or background origin is refused", async (t) => {
  const h = await harness(t);
  const reply = await h.handler(h.ctx("setup skills", { channel: "cron", origin: "cron" }));
  assert.equal(nonceOf(reply), undefined);
  assert.equal(h.state.writes.length, 0);
});

test("T-B14: status shows the state and writes nothing; a finished default says so", async (t) => {
  const h = await harness(t);
  const status = await h.handler(h.ctx("setup skills status"));
  assert.match(status.text, /auto/);
  assert.match(status.text, /not set|nicht gesetzt/);
  assert.equal(nonceOf(status), undefined);
  assert.equal(h.state.writes.length, 0);
  const nonce = nonceOf(await h.handler(h.ctx("setup skills")));
  await h.handler(h.ctx(`skills confirm ${nonce}`));
  const after = await h.handler(h.ctx("setup skills status"));
  assert.match(after.text, /propose/);
  const preview = await h.handler(h.ctx("setup skills"));
  assert.equal(nonceOf(preview), undefined, "nothing left to change");
});

test("T-B15: revert deletes both keys and the preview says so", async (t) => {
  const h = await harness(t);
  await h.handler(h.ctx(`skills confirm ${nonceOf(await h.handler(h.ctx("setup skills")))}`));
  const preview = await h.handler(h.ctx("setup skills revert"));
  assert.match(preview.text, /delete|remov|lösch|entfern/i);
  assert.equal(h.state.writes.length, 1);
  await h.handler(h.ctx(`skills confirm ${nonceOf(preview)}`));
  assert.equal(h.state.writes.length, 2);
  assert.equal(h.state.config.plugins.entries["skill-workshop"], undefined);
  assert.equal(Object.hasOwn(h.state.config.plugins.entries[PLUGIN].config.skillMiner, "hostSync"), false);
  assert.equal(JSON.stringify(h.state.config).includes('"auto"'), false, "no explicit auto or false is written");
});

test("T-B15: the profiles never touch the Skill Workshop entry", () => {
  for (const profile of [recommendedProfile(), safeProfile()]) {
    const merged = applyFeatureProfile({ plugins: { entries: { [PLUGIN]: { config: {} } } } }, profile);
    assert.equal(merged.plugins.entries["skill-workshop"], undefined);
    assert.notEqual(merged.plugins.entries[PLUGIN].config.skillMiner?.hostSync?.enabled, true);
  }
});

test("T-B14: German replies exist", async (t) => {
  const h = await harness(t);
  const reply = await h.handler(h.ctx("setup skills", { lang: "de" }));
  assert.ok(nonceOf(reply));
});

test("T-B2/T-B14: /plur1bus status and skills host carry one mode line with the source", async (t) => {
  const h = await harness(t);
  const status = await h.handler(h.ctx("status"));
  assert.match(status.text, /Skill Workshop mode: auto \(not set, host default\)/);
  const host = await h.handler(h.ctx("skills host"));
  assert.match(host.text, /Skill Workshop mode: auto \(not set, host default\)/);
  assert.equal(h.state.writes.length, 0);
  const state = await h.handler(h.ctx("setup skills status", { lang: "de" }));
  assert.match(state.text, /Skill-Workshop-Modus: auto \(nicht gesetzt/);
});
