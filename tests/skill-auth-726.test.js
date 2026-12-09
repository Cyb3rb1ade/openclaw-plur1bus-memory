import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { makeTempDir } from "./helpers/temp-dir.js";
import { registerChatCommands } from "../adapter/openclaw/register-commands.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { applyEpistemicStatusToLanceDb } from "../engine/store/memory-db.js";
import { CORRECTION_PREVIEW_CHARS } from "../engine/runtime/constants.js";
import { makeQuerySummarizer } from "../engine/runtime/env-config.js";
import {
  completePendingConfirmation, parseConfirmationCommand, rememberPendingConfirmation, resolveConfirmationIdentity,
} from "../engine/commands/command-helpers.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";

const VECTOR_DIM = 384;
const PROPOSAL_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) {
    return { baseSessionKey: value, threadId: "" };
  },
  normalizeOptionalAccountId(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
  normalizeMessageChannel(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
});

function createApi(baseDbPath, security) {
  const commands = [];
  return {
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
      autoCapture: false,
      autoRecall: false,
      neo: { enabled: false },
      merging: { enabled: false },
      skillMiner: { enabled: true },
      ...(security ? { security } : {}),
      obsidianBridge: { enabled: false },
      featureCronSetup: { auto: false },
      gc: { enabled: false },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    runtime: { llm: null, agent: { async resolveAgentWorkspaceDir(config) { return config?.workspaceDir || baseDbPath; } } },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerTool() {},
    registerService() {},
    on() {},
    _commands: commands,
  };
}

async function setup(t, security, label) {
  const baseDbPath = makeTempDir("skill-auth-db-");
  const workspaceDir = makeTempDir("skill-auth-ws-");
  t.after(() => {
    rmSync(baseDbPath, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });
  mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
  writeFileSync(join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
    id: PROPOSAL_ID,
    skillName: "verify-weekly-releases",
    skillTitle: "Verify Weekly Releases",
    description: "Use the checklist",
    instructions: "Run it",
    examples: ["verify"],
    status: "pending_review",
    evidence: { memoryIds: [], score: 4, llmConfidence: 0.9, grade: "unreviewed-legacy" },
  })}\n`);
  const modulePath = pathToFileURL(join(process.cwd(), "index.js")).href;
  const pluginModule = await import(`${modulePath}?skill-auth-726=${label}-${Date.now()}`);
  const api = createApi(baseDbPath, security);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const handler = api._commands.find((command) => command.name === "plur1bus").handler;
  const skillPath = join(workspaceDir, "skills", "verify-weekly-releases", "SKILL.md");
  const dm = (userId, chat = "12345") => ({
    agentId: "agent-a",
    channel: "telegram",
    accountId: "default",
    from: `telegram:${chat}`,
    to: `telegram:${chat}`,
    senderId: userId,
    userId,
    chatId: `telegram:${chat}`,
    sessionKey: `agent:agent-a:telegram:direct:${chat}`,
    config: { workspaceDir },
    workspaceDir,
  });
  const group = (userId, chat = "-100777") => ({
    agentId: "agent-a",
    channel: "telegram",
    accountId: "default",
    from: `telegram:group:${chat}`,
    to: `telegram:group:${chat}`,
    senderId: userId,
    userId,
    chatId: `telegram:${chat}`,
    chatType: "group",
    isGroup: true,
    sessionKey: `agent:agent-a:telegram:group:${chat}`,
    config: { workspaceDir },
    workspaceDir,
  });
  return { handler, skillPath, dm, group };
}

const nonceOf = (reply) => reply.text.match(/skills confirm ([0-9a-f-]{36})/i)?.[1];

test("skills approve/reject/confirm: a user outside allowedUserIds activates nothing", async (t) => {
  const { handler, skillPath, dm } = await setup(t, { allowedUserIds: ["owner-a"] }, "stranger");
  for (const args of [`skills approve ${PROPOSAL_ID}`, `SKILLS Approve ${PROPOSAL_ID}`, `skills reject ${PROPOSAL_ID}`, "skills confirm 11111111-1111-4111-8111-111111111111"]) {
    const reply = await handler({ ...dm("stranger"), args });
    assert.doesNotMatch(reply.text, /approved|bestätigt|rejected|abgelehnt/i, args);
  }
  assert.equal(existsSync(skillPath), false);
});

test("skills confirm: a nonce issued to the owner is useless to another user, chat or sender spoof", async (t) => {
  const { handler, skillPath, dm, group } = await setup(t, { allowedUserIds: ["owner-a", "owner-b"] }, "nonce-bound");
  const review = await handler({ ...dm("owner-a"), args: "skills review" });
  const nonce = nonceOf(review);
  assert.ok(nonce, review.text);
  // another allowed user in his own DM, and the same user in a group chat
  for (const ctx of [dm("owner-b", "99999"), dm("owner-b"), group("owner-a")]) {
    const reply = await handler({ ...ctx, args: `skills confirm ${nonce}` });
    assert.doesNotMatch(reply.text, /approved|bestätigt|geschrieben/i);
    assert.equal(existsSync(skillPath), false);
  }
  const ok = await handler({ ...dm("owner-a"), args: `skills confirm ${nonce}` });
  assert.match(ok.text, /approved|bestätigt|geschrieben|partial/i);
  assert.equal(existsSync(skillPath), true);
});

test("without a whitelist skills approve/confirm work only in a private 1:1 chat", async (t) => {
  const { handler, skillPath, dm, group } = await setup(t, undefined, "nowhitelist");
  const review = await handler({ ...group("member-x"), args: "skills review" });
  const groupNonce = nonceOf(review);
  for (const args of [`skills approve ${PROPOSAL_ID}`, `skills confirm ${groupNonce || "11111111-1111-4111-8111-111111111111"}`, `skills reject ${PROPOSAL_ID}`]) {
    const reply = await handler({ ...group("member-x"), args });
    assert.doesNotMatch(reply.text, /approved|bestätigt|geschrieben|rejected|abgelehnt/i, args);
  }
  assert.equal(existsSync(skillPath), false);
  const ok = await handler({ ...dm("owner-a"), args: `skills approve ${PROPOSAL_ID}` });
  assert.match(ok.text, /approved|bestätigt|geschrieben|partial/i);
  assert.equal(existsSync(skillPath), true);
});

test("a cron or background origin can never activate a skill, even with the owner's user id", async (t) => {
  const { handler, skillPath, dm } = await setup(t, { allowedUserIds: ["owner-a"] }, "cron");
  const cronCtx = { ...dm("owner-a"), channel: "cron", origin: "cron", sessionKey: "agent:agent-a:cron:job" };
  for (const args of [`skills approve ${PROPOSAL_ID}`, `skills reject ${PROPOSAL_ID}`]) {
    let reply;
    try { reply = await handler({ ...cronCtx, args }); } catch { reply = { text: "threw" }; }
    assert.doesNotMatch(reply.text, /approved|bestätigt|geschrieben|rejected|abgelehnt/i, args);
  }
  assert.equal(existsSync(skillPath), false);
});

function flatEmbedder() {
  const vector = () => Array.from({ length: VECTOR_DIM }, (_, i) => (i === 0 ? 1 : 0));
  const one = async () => vector();
  return { embed: one, embedQuery: one, embedPassage: one, embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
}

async function engineHarness(t) {
  const tmpRoot = makeTempDir("skill-auth-engine-");
  const workspaceDir = join(tmpRoot, "workspace");
  mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
  writeFileSync(join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
    id: PROPOSAL_ID,
    skillName: "verify-weekly-releases",
    skillTitle: "Verify Weekly Releases",
    description: "Use the checklist",
    instructions: "Run it",
    examples: ["verify"],
    status: "pending_review",
    evidence: { memoryIds: [], score: 4, llmConfidence: 0.9, grade: "unreviewed-legacy" },
  })}\n`);
  const host = createStubHost({
    stateDir: join(tmpRoot, "state"),
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    workspaceDir: async () => workspaceDir,
    runtime: { agent: { resolveAgentWorkspaceDir: async () => workspaceDir } },
    routing: async () => routingCapability,
  });
  const engine = createEngine(host, {
    baseDbPath: join(tmpRoot, "lancedb-namespaced"),
    embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
    autoCapture: false, autoRecall: false,
    neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  }, { internals: { embeddings: flatEmbedder() } });
  prepareEngineSharedBase(engine);
  const internals = internalsOf(engine);
  const api = { config: {}, registerCommand() {} };
  const bodies = registerChatCommands({
    ...internals,
    CORRECTION_PREVIEW_CHARS,
    api,
    applyEpistemicStatusToLanceDb,
    completePendingConfirmation,
    engineMemory: engine.memory,
    host,
    makeQuerySummarizer,
    parseConfirmationCommand,
    registerPluginCommand: () => {},
    registeredShareCard: null,
    rememberPendingConfirmation,
    resolveConfirmationIdentity,
    runOperatorCommand: async () => ({ text: "" }),
    runPlur1busCommand: async () => ({ text: "" }),
  });
  Object.assign(internals.commandBodies, bodies);
  t.after(async () => {
    await engine.close({ budgetMs: 5_000 });
    rmSync(tmpRoot, { recursive: true, force: true });
  });
  const principal = { agentId: "agent-a", channel: "telegram", accountId: "account-a", chat: { id: "chat-a", kind: "direct" }, trust: "proved" };
  return { engine, principal, skillPath: join(workspaceDir, "skills", "verify-weekly-releases", "SKILL.md") };
}

test("Engine.runCommand: a subagent or background origin cannot approve or reject a skill, a user turn can", async (t) => {
  const { engine, principal, skillPath } = await engineHarness(t);
  const refusals = [];
  for (const agent of [{ origin: "subagent", background: false }, { origin: "user", background: true }, { origin: "system", background: true }]) {
    for (const verb of ["approve", "reject"]) {
      refusals.push(await engine.runCommand("plur1bus", `skills ${verb} ${PROPOSAL_ID}`, principal, agent));
    }
  }
  for (const reply of refusals) assert.match(reply.text, /^🔒/, reply.text);
  assert.equal(existsSync(skillPath), false);
  const ok = await engine.runCommand("plur1bus", `skills approve ${PROPOSAL_ID}`, principal, { origin: "user", background: false });
  assert.match(ok.text, /approved|bestätigt|geschrieben|partial/i);
  assert.equal(existsSync(skillPath), true);
});
