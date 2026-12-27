import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import plugin from "../index.js";
import {
  checkAccess,
  filterMemoriesByAcl,
  resolveOwnershipBindings,
  validateOwnershipTuple,
} from "../lib/acl-middleware.js";
import {
  resolveHostCommandMemoryContext,
  resolveMemoryRequestContext,
} from "../lib/memory-request-context.js";
import { isAuthorized } from "../lib/security.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { readRuntimeSources } from "./helpers/runtime-sources.js";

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

const aliases = Object.freeze({
  paths: Object.freeze([]),
  aliases: Object.freeze([
    { alias: "workspace-a", workspaceKey: "canonical-a" },
    { alias: "legacy-a", workspaceKey: "canonical-a" },
    { alias: "workspace-b", workspaceKey: "canonical-b" },
  ]),
});

describe("B13 strict ownership ACL adapters", () => {
  it("fails closed for unbound and conflicting private/workspace rows", () => {
    assert.equal(checkAccess({ agentId: "agent-a" }, { scope: "agent-private" }).allowed, false);
    assert.equal(checkAccess({ workspaceIdentity: "workspace:v1:ws-a", workspaceAliases: aliases }, { scope: "workspace" }).allowed, false);
    assert.equal(checkAccess({ agentId: "agent-a" }, { scope: "agent-private", agentId: "agent-a", storedBy: "agent-b" }).allowed, false);
    assert.equal(checkAccess(
      { workspaceIdentity: "workspace:v1:canonical-a", workspaceAliases: aliases },
      { scope: "workspace", workspaceId: "workspace-a", workspaceKey: "workspace-b" },
    ).allowed, false);
  });

  it("authorizes only canonical principals, never raw user ids", () => {
    const ctx = resolveMemoryRequestContext({ agentId: "agent-a", channel: "telegram", accountId: "one", userId: "42" });
    assert.equal(checkAccess(ctx, { scope: "user", ownerUserId: ctx.userPrincipal }).allowed, true);
    assert.equal(checkAccess({ ...ctx, userPrincipal: "", userId: ctx.userId }, { scope: "user", ownerUserId: ctx.userId }).allowed, false);
    assert.equal(checkAccess(ctx, { scope: "user", ownerUserId: "42" }).allowed, false);
  });

  it("requires one valid requester agent before authorizing every scope", () => {
    const full = resolveMemoryRequestContext({
      agentId: "agent-a",
      workspaceId: "workspace-a",
      channel: "telegram",
      accountId: "one",
      userId: "42",
    }, { workspaceAliases: aliases });
    const rows = [
      { scope: "agent-private", agentId: "agent-a", storedBy: "agent-a" },
      { scope: "workspace", workspaceId: "workspace-a", workspaceKey: "legacy-a" },
      { scope: "user", ownerUserId: full.userPrincipal },
    ];
    for (const row of rows) {
      assert.equal(checkAccess({ ...full, agentId: "" }, row).allowed, false);
      assert.equal(checkAccess({ ...full, agentId: "../bad" }, row).allowed, false);
    }
  });

  it("canonicalizes legacy workspace aliases independently", () => {
    const ctx = resolveMemoryRequestContext({ agentId: "agent-a", workspaceId: "workspace-a" }, { workspaceAliases: aliases });
    assert.equal(checkAccess(ctx, { scope: "workspace", workspaceKey: "workspace-a" }).allowed, true);
    assert.equal(checkAccess(ctx, { scope: "workspace", workspaceId: "workspace-a", workspaceKey: "legacy-a" }).allowed, true);
    assert.deepEqual(resolveOwnershipBindings({ workspaceKey: "unmapped" }, aliases).workspaceIdentity, "workspace:v1:unmapped");
    assert.equal(validateOwnershipTuple({ workspaceId: "workspace-a", workspaceKey: "workspace-b" }, aliases).ok, false);
  });

  it("authorizes bound legacy rows through storedBy and workspaceKey fallbacks", () => {
    const ctx = resolveMemoryRequestContext({
      agentId: "agent-a",
      workspaceId: "workspace-a",
    }, { workspaceAliases: aliases });

    assert.deepEqual(checkAccess(ctx, {
      scope: "agent-private",
      storedBy: "agent-a",
    }), { allowed: true });
    assert.deepEqual(checkAccess(ctx, {
      scope: "workspace",
      workspaceKey: "legacy-a",
    }), { allowed: true });
  });

  it("denies unbound legacy rows instead of inferring requester ownership", () => {
    const ctx = resolveMemoryRequestContext({
      agentId: "agent-a",
      workspaceId: "workspace-a",
    }, { workspaceAliases: aliases });

    assert.deepEqual(checkAccess(ctx, {
      scope: "agent-private",
      storedBy: "",
    }), { allowed: false, reason: "acl.agent_private.missing_owner" });
    assert.deepEqual(checkAccess(ctx, {
      scope: "workspace",
      workspaceKey: "",
    }), { allowed: false, reason: "acl.workspace.missing_workspace" });
  });

  it("applies the request workspace grammar and suffix limits to stored ACL bindings", () => {
    const maxKey = `workspace:v1:${"k".repeat(128)}`;
    const maxDir = `workspace-dir:v1:${"d".repeat(1024)}`;
    for (const workspaceIdentity of [maxKey, maxDir]) {
      const ctx = resolveMemoryRequestContext({ agentId: "agent-a", workspaceId: workspaceIdentity });
      assert.equal(checkAccess(ctx, {
        scope: "workspace",
        workspaceId: workspaceIdentity,
        workspaceKey: workspaceIdentity,
      }).allowed, true);
    }
    const ctx = { agentId: "agent-a", workspaceIdentity: maxKey, workspaceAliases: aliases };
    for (const invalid of [
      "workspace:v1:workspace:v1:nested",
      "workspace:v1:workspace-dir:v1:nested",
      "workspace-dir:v1:workspace:v1:nested",
      "workspace-dir:v1:workspace-dir:v1:nested",
      `workspace:v1:${"k".repeat(129)}`,
      `workspace-dir:v1:${"d".repeat(1025)}`,
      "workspace:v1:",
      "workspace-dir:v1:",
      "workspace:v2:value",
      "workspace-dir:v2:value",
    ]) {
      const result = checkAccess(ctx, { scope: "workspace", workspaceId: invalid, workspaceKey: invalid });
      assert.equal(result.allowed, false, invalid);
      assert.equal(result.reason, "acl.workspace.invalid_binding", invalid);
    }
    for (const invalid of [{}, false, true, 0, NaN, Infinity]) {
      assert.equal(validateOwnershipTuple({ workspaceId: invalid }, aliases).ok, false, String(invalid));
    }
    const canonicalKey = "workspace:v1:x";
    const remappingAliases = Object.freeze({
      paths: Object.freeze([]),
      aliases: Object.freeze([{ alias: canonicalKey, workspaceKey: "other" }]),
    });
    assert.equal(resolveMemoryRequestContext({ agentId: "agent-a", workspaceId: canonicalKey }, {
      workspaceAliases: remappingAliases,
    }).workspaceIdentity, canonicalKey, "canonical principals must bypass legacy aliases");
  });

  it("authorizes registered destructive commands from the frozen official host context", async (t) => {
    const workspaceDir = makeTempDir("plur1bus-b13-command-auth-ws-");
    t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
    const officialCtx = {
      args: "",
      agentId: "agent-a",
      senderId: "owner-user",
      channel: "telegram",
      accountId: "default",
      sessionKey: "agent:agent-a:main",
      from: "telegram:owner-chat",
      to: "telegram:owner-chat",
      getCurrentConversationBinding: () => null,
    };
    const resolve = (ctx) => resolveHostCommandMemoryContext(ctx, {
      resolveAgentWorkspaceDir: async () => workspaceDir,
      routingLoader: async () => routingCapability,
      requireConversation: true,
    });
    const memoryCtx = await resolve(officialCtx);
    assert.equal(Object.isFrozen(memoryCtx), true);
    assert.deepEqual({ userId: memoryCtx.userId, chatId: memoryCtx.chatId, chatKind: memoryCtx.chatKind }, {
      userId: "owner-user", chatId: "owner-chat", chatKind: "private",
    });
    assert.equal(isAuthorized(memoryCtx, {}, { destructive: true, chatKind: memoryCtx.chatKind }).authorized, true);
    assert.equal(isAuthorized(memoryCtx, {
      security: { allowedUserIds: ["owner-user"], allowedChatIds: ["owner-chat"] },
    }, { destructive: true, chatKind: memoryCtx.chatKind }).authorized, true);
    assert.equal(isAuthorized(memoryCtx, {
      security: { allowedUserIds: ["owner-user"], allowedChatIds: ["other-chat"] },
    }, { destructive: true, chatKind: memoryCtx.chatKind }).authorized, false);

    const adversarial = await resolve({ ...officialCtx, userId: "attacker", chatId: "attacker-chat", chatType: "group" });
    assert.deepEqual({ userId: adversarial.userId, chatId: adversarial.chatId, chatKind: adversarial.chatKind }, {
      userId: "owner-user", chatId: "owner-chat", chatKind: "private",
    });
    const group = await resolve({
      ...officialCtx,
      sessionKey: "agent:agent-a:telegram:group:owner-chat",
      from: "telegram:group:owner-chat",
      to: "telegram:group:owner-chat",
    });
    assert.equal(isAuthorized(group, {}, { destructive: true, chatKind: group.chatKind }).authorized, false);

    let workspaceReads = 0;
    await assert.rejects(() => resolveHostCommandMemoryContext({ ...officialCtx, agentId: undefined }, {
      resolveAgentWorkspaceDir: async () => { workspaceReads++; return workspaceDir; },
      routingLoader: async () => routingCapability,
      requireConversation: true,
    }), /agentId is required/);
    assert.equal(workspaceReads, 0);

    // PR-03g (engine-extraction M1a) moved the chat-command registration —
    // with `checkAuth`, its `isAuthorized` call site and the six command
    // bodies — out of index.js into adapter/openclaw/register-commands.js.
    // Every anchor below left index.js entirely (1 -> 0, and 6 -> 0 for the
    // destructive checkAuth call sites), so the guard follows them there
    // rather than asserting against a file that no longer holds them.
    const commandsSource = readRuntimeSources().adapter.commands;
    assert.match(commandsSource, /const auth = isAuthorized\(memoryCtx, cfg, \{ \.\.\.opts, chatKind: memoryCtx\.chatKind \}\)/);
    assert.match(commandsSource, /const checkAuth = async \(memoryCtx, opts = \{\}, localeCtx = null\) =>/);
    assert.match(commandsSource, /checkAuth\(memoryCtx, \{ destructive: true, chatKind: memoryCtx\.chatKind \}, commandCtx\)/);
    assert.match(commandsSource, /const runStatusCommand = async \(commandCtx, suppliedMemoryCtx = null\)/);
  });

  it("rejects malformed snapshots and unknown/internal scopes", () => {
    const ctx = { agentId: "agent-a", workspaceIdentity: "workspace:v1:canonical-a", workspaceAliases: {} };
    assert.equal(checkAccess(ctx, { scope: "workspace", workspaceKey: "workspace-a" }).allowed, false);
    assert.equal(checkAccess(ctx, { scope: "workspace_shared", workspaceKey: "workspace-a" }).reason, "acl.unknown_scope");
  });

  it("filters each scope using the same immutable ownership context", () => {
    const ctx = resolveMemoryRequestContext({
      agentId: "agent-a", workspaceId: "workspace-a", channel: "telegram", accountId: "one", userId: "42",
    }, { workspaceAliases: aliases });
    const rows = [
      { id: "private", scope: "agent-private", agentId: "agent-a", storedBy: "agent-a" },
      { id: "workspace", scope: "workspace", workspaceId: "workspace-a", workspaceKey: "legacy-a" },
      { id: "user", scope: "user", ownerUserId: ctx.userPrincipal },
      { id: "foreign", scope: "agent-private", agentId: "agent-b", storedBy: "agent-b" },
    ];
    assert.deepEqual(filterMemoriesByAcl(ctx, rows).map((row) => row.id), ["private", "workspace", "user"]);
  });

  it("registers the passive identity bridge only for autoRecall and never message_received", async (t) => {
    const makeApi = (autoRecall) => {
      const baseDbPath = makeTempDir(`plur1bus-b13-register-${autoRecall}-`);
      t.after(() => rmSync(baseDbPath, { recursive: true, force: true }));
      const hooks = [];
      const api = {
        pluginConfig: {
          baseDbPath,
          embedding: { provider: "local-transformers", local: { dimensions: 384 } },
          merging: { enabled: false },
          emotion: { t3: { enabled: false } },
          obsidianBridge: { enabled: false },
          autoCapture: false,
          autoRecall,
          replyOutcomeTracking: { enabled: false },
          neo: { enabled: false },
          schicht15: { enabled: false },
          gc: { enabled: false },
          featureCronSetup: { auto: false },
        },
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        resolvePath: (value) => value,
        registerCommand() {},
        registerTool() {},
        registerService() {},
        on(name, handler, options) { hooks.push({ name, handler, options }); },
      };
      plugin.register(api);
      return hooks;
    };

    const disabled = makeApi(false);
    assert.equal(disabled.some((hook) => hook.name === "reply_dispatch"), false);
    const enabled = makeApi(true);
    const dispatch = enabled.filter((hook) => hook.name === "reply_dispatch");
    assert.equal(dispatch.length, 1);
    assert.equal(dispatch[0].options.priority, Number.MIN_SAFE_INTEGER);
    const sideEffects = { processed: 0, idle: 0, dispatched: 0 };
    const result = await dispatch[0].handler({ ctx: {} }, {
      recordProcessed() { sideEffects.processed++; },
      markIdle() { sideEffects.idle++; },
      dispatcher: { dispatch() { sideEffects.dispatched++; } },
    });
    assert.equal(result, undefined);
    assert.deepEqual(sideEffects, { processed: 0, idle: 0, dispatched: 0 });
    assert.ok(enabled.some((hook) => hook.name === "before_prompt_build"));
    assert.ok(enabled.some((hook) => hook.name === "agent_end"));
    // Task 13b: registrations live in adapter/openclaw/plugin.js and the
    // register-* modules now, so the ban covers every runtime source.
    for (const source of readRuntimeSources().all) {
      assert.doesNotMatch(source, /api\.on\(["']message_received["']/);
    }
  });

  it("threads the canonical context through every current ACL adapter family", () => {
    const sources = Object.fromEntries([
      "db-adapter.js",
      "wiki-command.js",
      "telegram-commands/memory-edit.js",
      "telegram-commands/memory-query.js",
      "recall-pipeline.js",
    ].map((path) => [path, readFileSync(new URL(`../lib/${path}`, import.meta.url), "utf8")]));
    assert.match(sources["db-adapter.js"], /checkAccess\(searchOpts\.ctx, card\)/);
    assert.match(sources["wiki-command.js"], /checkAccess\(ctx, result\?\.entry \|\| result\)/);
    assert.match(sources["telegram-commands/memory-edit.js"], /checkAccess\(opts\.ctx, card\)/);
    assert.match(sources["telegram-commands/memory-query.js"], /filterMemoriesByAcl\(ctx, live\)/);
    assert.match(sources["recall-pipeline.js"], /checkAccess\(aclCtx, r\.entry\)/);

    const { engine, adapter } = readRuntimeSources();
    // PR-03g: the two registered command handlers that resolve the canonical
    // context now live in the adapter (2 -> 0 in index.js); the store call
    // site below moved with register()'s construction half into
    // engine/create-engine.js (Task 13b) and stays pinned there.
    const commandsSource = adapter.commands;
    assert.match(commandsSource, /const memoryCtx = await resolveRegisteredMemoryContext\(commandCtx\)/);
    for (const source of [engine.createEngine, engine.memoryTools]) {
      assert.match(source, /const storeAccessCtx = \{ \.\.\.memoryCtx, storeTarget \}/);
    }
    // PR-03h: the model-facing recall call site moved with the tool factory
    // into engine/tools/memory-tools.js (index.js 1 -> 0); the bridge store
    // call site above stays in index.js and stays pinned to it.
    const memoryToolsSource = engine.memoryTools;
    assert.match(memoryToolsSource, /memoryCtx,\s*queryRefinerEnabled,(?:\s*\/\/[^\n]*|\s*experienceGate,|\s*decisionFilter:[^\n]*,)*\s*decisionTrace:/);
    // Step 9 part 1 moved MemoryDB (the store-side checkAccess call sites)
    // into engine/store/memory-db.js, so the legacy-shape ban covers every
    // runtime source, not index.js alone.
    for (const source of readRuntimeSources().all) {
      assert.doesNotMatch(source, /checkAccess\(\{\s*agentId,\s*workspaceId/);
    }
  });
});
