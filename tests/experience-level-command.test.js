import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { resetExperienceOverlay } from "../lib/setup/experience-overlay.js";
import { resolveExperienceLevel } from "../lib/setup/experience-levels.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { bindHostPaths, resetHostPaths } from "../lib/host-paths.js";
import {
  featureLevelNote, levelButtonData, normalizeLevelName, parseLevelArgs, parseLevelButtonPayload,
  renderLevelOverview, renderLevelPreview, resolveLevelTarget,
} from "../lib/telegram-commands/experience-level.js";

const PLUGIN_ID = "memory-lancedb-namespaced";
const NONCE = "11111111-1111-4111-8111-111111111111";

// ---------------------------------------------------------------- reine Teile

test("parseLevelArgs: overview, set, reset, scopes, confirm and invalid input", () => {
  assert.deepEqual(parseLevelArgs([]), { kind: "overview" });
  assert.deepEqual(parseLevelArgs(["status"]), { kind: "overview" });
  assert.deepEqual(parseLevelArgs(["accurate"]), { kind: "set", level: "accurate", scope: { type: "chat" } });
  assert.deepEqual(parseLevelArgs(["Alive"]), { kind: "set", level: "alive", scope: { type: "chat" } });
  assert.deepEqual(parseLevelArgs(["aware", "agent", "bob"]), { kind: "set", level: "aware", scope: { type: "agent", agentId: "bob" } });
  assert.deepEqual(parseLevelArgs(["agent", "bob", "aware"]), { kind: "set", level: "aware", scope: { type: "agent", agentId: "bob" } });
  assert.deepEqual(parseLevelArgs(["accurate", "default"]), { kind: "set", level: "accurate", scope: { type: "default" } });
  assert.deepEqual(parseLevelArgs(["accurate", "global"]), { kind: "set", level: "accurate", scope: { type: "global" } });
  for (const old of ["leicht", "genau", "mitdenkend", "komplett", "light", "precise", "thoughtful", "complete"]) {
    assert.notEqual(parseLevelArgs([old]).kind, "set", `${old} ist keine Stufe mehr`);
  }
  assert.deepEqual(parseLevelArgs(["reset"]), { kind: "reset", scope: { type: "chat" } });
  assert.deepEqual(parseLevelArgs(["reset", "agent", "bob"]), { kind: "reset", scope: { type: "agent", agentId: "bob" } });
  assert.deepEqual(parseLevelArgs(["confirm", NONCE.toUpperCase()]), { kind: "confirm", nonce: NONCE });
  assert.equal(parseLevelArgs(["confirm", "nope"]).kind, "invalid");
  assert.equal(parseLevelArgs(["bogus"]).kind, "invalid");
  assert.equal(parseLevelArgs(["accurate", "agent"]).kind, "invalid");
  // reservierte oder unsichere Agenten-IDs duerfen nie eine Agentenzeile werden
  for (const id of ["default", "global", "GLOBAL", "__proto__", "../x", "a b"]) {
    const parsed = parseLevelArgs(["accurate", "agent", id]);
    assert.equal(parsed.kind, "invalid", id);
  }
  assert.equal(normalizeLevelName("ACTIVE"), "active");
  assert.equal(normalizeLevelName("x"), null);
});

test("resolveLevelTarget never maps a chat agent called default/global onto a shared row", () => {
  assert.deepEqual(resolveLevelTarget({ type: "chat" }, "main"), { scope: "main", agentId: "main", type: "chat" });
  assert.equal(resolveLevelTarget({ type: "chat" }, "default").error, "reserved_agent");
  assert.equal(resolveLevelTarget({ type: "chat" }, "global").error, "reserved_agent");
  assert.deepEqual(resolveLevelTarget({ type: "default" }, "main").scope, "default");
  assert.deepEqual(resolveLevelTarget({ type: "global" }, "main").scope, "global");
});

test("button payload fits Telegram's 64 bytes and round-trips", () => {
  const yes = levelButtonData("y", NONCE);
  assert.ok(Buffer.byteLength(yes) <= 64);
  assert.deepEqual(parseLevelButtonPayload(yes.slice("plurl:".length)), { accept: true, nonce: NONCE });
  assert.equal(parseLevelButtonPayload("x:abc"), null);
  assert.equal(parseLevelButtonPayload(`y:${"g".repeat(32)}`), null);
});

test("overview and preview render both languages", () => {
  const raw = { experience: { agents: { main: "accurate" } } };
  for (const lang of ["de", "en"]) {
    const text = renderLevelOverview({ raw, effective: raw, agentId: "main", agents: ["main", "bob"], lang });
    assert.match(text, /aware/);
    assert.match(text, /alive/);
    assert.match(text, /bob/);
  }
  const unchosen = renderLevelOverview({ raw: {}, effective: {}, agentId: "main", lang: "de" });
  assert.match(unchosen, /Ungewählt/);
  const target = resolveLevelTarget({ type: "chat" }, "main");
  const preview = renderLevelPreview({ raw: {}, effective: {}, target, level: "aware", agentId: "main", lang: "en" });
  assert.match(preview, /Preview/);
  const reset = renderLevelPreview({ raw, effective: raw, target, level: "", agentId: "main", lang: "en" });
  assert.match(reset, /remove the choice/);
});

test("featureLevelNote: names a deviation or a feature above the level, matched by config path", () => {
  const path = (...p) => ["plugins", "entries", PLUGIN_ID, "config", ...p];
  const raw = { experience: { agents: { main: "aware" } } };
  // reranker gehoert erst ab "accurate": enable hat keine Wirkung
  assert.match(featureLevelNote({ raw, agentId: "main", configPath: path("reranker", "enabled"), enable: true, lang: "en" }), /not part of level Aware/);
  // autoRecall gehoert zu aware: disable weicht ab
  assert.match(featureLevelNote({ raw, agentId: "main", configPath: path("autoRecall"), enable: false, lang: "de" }), /Weicht von Stufe Aware ab/);
  // passt zur Stufe: kein Hinweis
  assert.equal(featureLevelNote({ raw, agentId: "main", configPath: path("autoRecall"), enable: true }), "");
  // anderer Agent ohne Stufe: kein Hinweis
  assert.equal(featureLevelNote({ raw, agentId: "other", configPath: path("autoRecall"), enable: false }), "");
  // unbekannter Pfad
  assert.equal(featureLevelNote({ raw, agentId: "main", configPath: path("embeddingCacheEnabled"), enable: false }), "");
});

// ---------------------------------------------------------------- Plugin

const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) {
    const idx = value.lastIndexOf(":thread:");
    return idx >= 0 ? { baseSessionKey: value.slice(0, idx), threadId: value.slice(idx + 8) } : { baseSessionKey: value, threadId: "" };
  },
  normalizeOptionalAccountId(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
  normalizeMessageChannel(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
});

async function setup(t, { security, extraConfig = {} } = {}) {
  resetExperienceOverlay(); // the overlay is process-wide; every test starts from a fresh host
  const baseDbPath = makeTempDir("level-cmd-db-");
  const workspaceDir = makeTempDir("level-cmd-ws-");
  t.after(() => {
    resetHostPaths();
    rmSync(baseDbPath, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });
  const pluginConfig = {
    baseDbPath,
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false,
    neo: { enabled: false }, merging: { enabled: false }, skillMiner: { enabled: false },
    obsidianBridge: { enabled: false }, featureCronSetup: { auto: false }, gc: { enabled: false },
    ...(security ? { security } : {}),
    ...extraConfig,
  };
  const doc = {
    plugins: { entries: { [PLUGIN_ID]: { config: structuredClone(pluginConfig) } } },
    agents: { list: [{ id: "agent-a" }, { id: "agent-b" }] },
    bindings: [{ agentId: "agent-a", match: { channel: "telegram", accountId: "acct" } }],
  };
  const writes = [];
  const commands = [];
  const interactive = [];
  const api = {
    pluginConfig,
    config: doc,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    runtime: {
      llm: null,
      agent: { async resolveAgentWorkspaceDir() { return workspaceDir; } },
      config: {
        current: () => doc,
        async mutateConfigFile({ mutate }) {
          const draft = structuredClone(doc);
          mutate(draft);
          doc.plugins = draft.plugins;
          writes.push(structuredClone(draft.plugins.entries[PLUGIN_ID].config));
        },
      },
    },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerInteractiveHandler(handler) { interactive.push(handler); },
    registerTool() {},
    registerService() {},
    on() {},
  };
  const modulePath = pathToFileURL(join(process.cwd(), "index.js")).href;
  const pluginModule = await import(`${modulePath}?level-cmd=${Date.now()}-${Math.random()}`);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const handler = commands.find((c) => c.name === "plur1bus").handler;
  const alias = commands.find((c) => c.name === "level")?.handler;
  const live = () => doc.plugins.entries[PLUGIN_ID].config;
  const dm = (userId, chat = "12345") => ({
    agentId: "agent-a", channel: "telegram", accountId: "acct", lang: "en",
    from: `telegram:${chat}`, to: `telegram:${chat}`, senderId: userId, userId, chatId: `telegram:${chat}`,
    sessionKey: `agent:agent-a:telegram:acct:direct:${chat}`, config: { workspaceDir }, workspaceDir,
  });
  const group = (userId, chat = "-100777") => ({
    agentId: "agent-a", channel: "telegram", accountId: "acct", lang: "en",
    from: `telegram:group:${chat}`, to: `telegram:group:${chat}`, senderId: userId, userId, chatId: `telegram:${chat}`,
    chatType: "group", isGroup: true, sessionKey: `agent:agent-a:telegram:group:${chat}`, config: { workspaceDir }, workspaceDir,
  });
  return { handler, alias, live, writes, dm, group, api, doc, baseDbPath, interactive, commands, workspaceDir };
}

const nonceOf = (reply) => /level confirm ([0-9a-f-]{36})/i.exec(reply.text)?.[1];
const run = (h, ctx, args) => h({ ...ctx, args });

test("overview works without arguments and writes nothing", async (t) => {
  const { handler, writes, dm } = await setup(t);
  const reply = await run(handler, dm("owner"), "level");
  assert.match(reply.text, /Aware/);
  assert.match(reply.text, /Alive/);
  assert.match(reply.text, /Not chosen|no level has been chosen/i);
  assert.equal(writes.length, 0);
});

test("N56-A-20 the overview lists an agent once, under the id the host runs", async (t) => {
  const { handler, dm } = await setup(t, { extraConfig: { experience: { agents: { "Agent-B": "alive", Extra: "alive" } } } });
  const { text } = await run(handler, dm("owner"), "level");
  assert.equal(text.split("agent-b").length, 2, text);
  assert.match(text, /extra/);
  assert.doesNotMatch(text, /Agent-B|Extra/);
});

test("alias /level reaches the same router", async (t) => {
  const { alias, dm } = await setup(t);
  assert.equal(typeof alias, "function");
  const reply = await run(alias, dm("owner"), "");
  assert.match(reply.text, /Aware/);
});

test("set: preview first, nothing written until confirmed; then only experience.* changes, audit written", async (t) => {
  const { handler, live, writes, dm, baseDbPath } = await setup(t);
  const before = structuredClone(live());
  const preview = await run(handler, dm("owner"), "level accurate");
  const nonce = nonceOf(preview);
  assert.ok(nonce, preview.text);
  assert.match(preview.text, /Preview/);
  assert.equal(preview.channelData.telegram.buttons[0].length, 2);
  assert.equal(writes.length, 0);
  const done = await run(handler, dm("owner"), `level confirm ${nonce}`);
  assert.match(done.text, /✅/);
  assert.equal(writes.length, 1);
  assert.deepEqual(live().experience, { agents: { "agent-a": "accurate" } });
  const { experience: _e, setupProfile, featuresConfirmedAt, ...rest } = live();
  assert.deepEqual(rest, before, "no single switch changed");
  assert.equal(setupProfile, "custom", "the choice marks the setup as custom when it was empty");
  assert.ok(Date.parse(featuresConfirmedAt) > 0);
  const audit = readFileSync(join(baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(audit.at(-1).type, "experience.set");
  assert.equal(audit.at(-1).level, "accurate");
  // Replay of the same nonce fails and writes nothing
  const replay = await run(handler, dm("owner"), `level confirm ${nonce}`);
  assert.doesNotMatch(replay.text, /✅/);
  assert.equal(writes.length, 1);
  // The overview now shows the choice
  const overview = (await run(handler, dm("owner"), "level")).text;
  // The written row is the agent's own (source "agent"), not the global or default row.
  assert.deepEqual(resolveExperienceLevel(live(), "agent-a"), { level: "accurate", source: "agent" });
  assert.equal(live().experience.agents["agent-a"], "accurate");
  assert.equal(live().experience.level, undefined, "no global level was written");
  // This fixture switches capture, recall and Neo off, so the chosen level is only partly effective.
  assert.match(overview, /^Level for agent-a: Custom selection \(nearest level Accurate, 3 deviations\)$/m);
  assert.match(overview, /^Deviations: Capture conversations, Recall memories, Neo layer$/m);
  assert.match(overview, /^Config rows .*default: none · global: none$/m);
  assert.doesNotMatch(overview, /agent-a: Not chosen/);
  // Same choice again is a no-op without confirmation
  assert.match((await run(handler, dm("owner"), "level accurate")).text, /Nothing to change/);
});

test("N56-F-1 the audit names the operator, not the chat's owner, for a level set through the operator path", async (t) => {
  for (const [extra, actor] of [[{}, "telegram:owner"], [{ origin: "operator", source: "cli", gatewayClientScopes: [] }, "operator"]]) {
    const { handler, live, dm, baseDbPath } = await setup(t);
    const ctx = { ...dm("owner"), ...extra };
    await run(handler, ctx, `level confirm ${nonceOf(await run(handler, ctx, "level accurate"))}`);
    assert.equal(live().experience.agents["agent-a"], "accurate");
    const audit = readFileSync(join(baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(audit.at(-1).actor, actor);
  }
});

test("reset removes the row; reset without a row writes nothing", async (t) => {
  const { handler, live, writes, dm } = await setup(t, { extraConfig: { experience: { agents: { "agent-a": "aware" } } } });
  const preview = await run(handler, dm("owner"), "level reset");
  await run(handler, dm("owner"), `level confirm ${nonceOf(preview)}`);
  assert.equal("experience" in live(), false);
  assert.equal(writes.length, 1);
  assert.match((await run(handler, dm("owner"), "level reset")).text, /Nothing to remove/);
  assert.equal(writes.length, 1);
});

test("scopes: default and global rows, unknown and reserved agents", async (t) => {
  const { handler, live, dm } = await setup(t);
  const d = await run(handler, dm("owner"), "level aware default");
  await run(handler, dm("owner"), `level confirm ${nonceOf(d)}`);
  const g = await run(handler, dm("owner"), "level alive global");
  await run(handler, dm("owner"), `level confirm ${nonceOf(g)}`);
  const other = await run(handler, dm("owner"), "level accurate agent agent-b");
  await run(handler, dm("owner"), `level confirm ${nonceOf(other)}`);
  assert.deepEqual(live().experience, { level: "alive", agents: { default: "aware", "agent-b": "accurate" } });
  assert.match((await run(handler, dm("owner"), "level accurate agent nobody")).text, /not known/);
  assert.match((await run(handler, dm("owner"), "level accurate agent default")).text, /not an agent id/);
});

test("authorization: stranger, whitelist group, no-whitelist group, blocked config commands", async (t) => {
  {
    const { handler, writes, dm, group } = await setup(t, { security: { allowedUserIds: ["owner"] } });
    const stranger = await run(handler, dm("stranger"), "level accurate");
    assert.match(stranger.text, /^🔒/);
    assert.equal(nonceOf(stranger), undefined);
    const inGroup = await run(handler, group("owner"), "level accurate");
    assert.match(inGroup.text, /private chat/);
    assert.match(inGroup.text, /dashboard/i);
    assert.equal(nonceOf(inGroup), undefined);
    // the overview in a group shows only the current agent
    const groupOverview = await run(handler, group("owner"), "level");
    assert.match(groupOverview.text, /only the current agent/);
    assert.equal(writes.length, 0);
  }
  {
    const { handler, writes, dm, group } = await setup(t);
    assert.match((await run(handler, group("member"), "level accurate")).text, /private chat/);
    const ok = await run(handler, dm("owner"), "level accurate");
    assert.ok(nonceOf(ok));
    assert.equal(writes.length, 0);
  }
  {
    const { handler, dm } = await setup(t, { security: { allowedUserIds: ["owner"], allowChatConfigCommands: false } });
    const blocked = await run(handler, dm("owner"), "level accurate");
    assert.equal(nonceOf(blocked), undefined);
  }
});

test("a nonce is bound to user and chat; a group or cron turn cannot redeem it", async (t) => {
  const { handler, live, writes, dm, group } = await setup(t, { security: { allowedUserIds: ["owner", "other"] } });
  const nonce = nonceOf(await run(handler, dm("owner"), "level accurate"));
  for (const ctx of [dm("other"), dm("owner", "99999"), group("owner"), { ...dm("owner"), channel: "cron", origin: "cron", sessionKey: "agent:agent-a:cron:job" }]) {
    let reply;
    try { reply = await run(handler, ctx, `level confirm ${nonce}`); } catch { reply = { text: "threw" }; }
    assert.doesNotMatch(reply.text, /✅/);
  }
  assert.equal(writes.length, 0);
  assert.equal("experience" in live(), false);
  assert.match((await run(handler, dm("owner"), `level confirm ${nonce}`)).text, /✅/);
});

test("a cron turn cannot even start a change", async (t) => {
  const { handler, writes, dm } = await setup(t, { security: { allowedUserIds: ["owner"] } });
  const cron = { ...dm("owner"), channel: "cron", origin: "cron", sessionKey: "agent:agent-a:cron:job" };
  let reply;
  try { reply = await run(handler, cron, "level accurate"); } catch { reply = { text: "threw" }; }
  assert.equal(nonceOf(reply), undefined);
  assert.equal(writes.length, 0);
});

test("cancel consumes the nonce and writes nothing", async (t) => {
  const { handler, writes, dm } = await setup(t);
  const nonce = nonceOf(await run(handler, dm("owner"), "level accurate"));
  assert.match((await run(handler, dm("owner"), `level cancel ${nonce}`)).text, /Cancelled/);
  assert.doesNotMatch((await run(handler, dm("owner"), `level confirm ${nonce}`)).text, /✅/);
  assert.equal(writes.length, 0);
});

test("buttons: click confirms, a click by another sender or in a group is refused", async (t) => {
  const { handler, live, writes, dm, interactive } = await setup(t);
  const levelHandler = interactive.find((h) => h.namespace === "plurl");
  assert.ok(levelHandler, "interactive handler registered");
  // In a Telegram DM the sender id is the chat id; the click carries the same tuple.
  const reply = await run(handler, dm("12345"), "level active");
  const nonce = nonceOf(reply);
  const yes = reply.channelData.telegram.buttons[0][0].callback_data;
  assert.equal(yes, levelButtonData("y", nonce));
  const edits = [];
  const click = (extra = {}) => levelHandler.handler({
    callback: { payload: yes.slice("plurl:".length), messageText: "preview" },
    senderId: "12345", conversationId: "12345", accountId: "acct", isGroup: false,
    auth: { isAuthorizedSender: true },
    respond: { editMessage: async (m) => { edits.push(m.text); }, clearButtons: async () => {}, reply: async (m) => { edits.push(m.text); } },
    ...extra,
  });
  assert.deepEqual(await click({ isGroup: true }), { handled: true });
  assert.deepEqual(await click({ auth: { isAuthorizedSender: false } }), { handled: true });
  assert.deepEqual(await click({ conversationId: "999" }), { handled: true });
  assert.deepEqual(await click({ accountId: "other" }), { handled: true });
  assert.equal(writes.length, 0);
  const okClick = await click();
  assert.deepEqual(okClick, { handled: true });
  assert.equal(writes.length, 1);
  assert.deepEqual(live().experience, { agents: { "agent-a": "active" } });
  assert.match(edits.at(-1), /✅/);
});

test("N17-1-1: level inline buttons work under main/per-peer/per-channel-peer dmScope and Telegram DM topics", async (t) => {
  const { handler, live, writes, dm, interactive } = await setup(t);
  const levelHandler = interactive.find((h) => h.namespace === "plurl");
  assert.ok(levelHandler);

  const scopes = [
    { name: "main", sessionKey: "agent:agent-a:main", level: "aware" },
    { name: "per-peer", sessionKey: "agent:agent-a:direct:12345", level: "accurate" },
    { name: "per-channel-peer", sessionKey: "agent:agent-a:telegram:direct:12345", level: "active" },
  ];
  for (const s of scopes) {
    const preview = await run(handler, { ...dm("12345"), sessionKey: s.sessionKey }, `level ${s.level}`);
    const nonce = nonceOf(preview);
    assert.ok(nonce, `${s.name}: nonce`);
    const yes = preview.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data;
    assert.equal(yes, levelButtonData("y", nonce));
    const edits = [];
    const res = await levelHandler.handler({
      callback: { payload: yes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
      senderId: "12345", conversationId: "12345", accountId: "acct", isGroup: false,
      auth: { isAuthorizedSender: true },
      respond: { editMessage: async (m) => { edits.push(m.text); }, clearButtons: async () => {}, reply: async (m) => { edits.push(m.text); } },
    });
    assert.deepEqual(res, { handled: true });
    assert.match(edits.at(-1), /✅/, `${s.name}: ${edits.at(-1)}`);
    assert.equal(live().experience.agents["agent-a"], s.level);
  }

  // Telegram DM topic: direct-topic:<topicId> must confirm matching topic and reject mismatched topic
  const topicPreview = await run(handler, {
    ...dm("12345"),
    sessionKey: "agent:agent-a:telegram:acct:direct:12345:thread:12345:77",
    messageThreadId: "77",
  }, "level alive");
  const topicNonce = nonceOf(topicPreview);
  const topicYes = topicPreview.channelData.telegram.buttons[0][0].callback_data;
  const topicEdits = [];
  const beforeWrites = writes.length;
  // Wrong topic is silently refused without stripping buttons or mutating state
  await levelHandler.handler({
    callback: { payload: topicYes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
    senderId: "12345", conversationId: "12345:direct-topic:99", parentConversationId: "12345", threadId: "99",
    accountId: "acct", isGroup: false, auth: { isAuthorizedSender: true },
    respond: { editMessage: async (m) => { topicEdits.push(m.text); }, clearButtons: async () => { topicEdits.push("cleared"); }, reply: async (m) => { topicEdits.push(m.text); } },
  });
  assert.equal(writes.length, beforeWrites);
  assert.equal(topicEdits.length, 0);

  // Matching DM topic confirms cleanly
  await levelHandler.handler({
    callback: { payload: topicYes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
    senderId: "12345", conversationId: "12345:direct-topic:77", parentConversationId: "12345", threadId: "77",
    accountId: "acct", isGroup: false, auth: { isAuthorizedSender: true },
    respond: { editMessage: async (m) => { topicEdits.push(m.text); }, clearButtons: async () => {}, reply: async (m) => { topicEdits.push(m.text); } },
  });
  assert.equal(writes.length, beforeWrites + 1);
  assert.equal(live().experience.agents["agent-a"], "alive");
  assert.match(topicEdits.at(-1), /✅/);

  // N18-1-1: Telegram DM topics under dmScope "main" and "per-peer" also work end-to-end
  for (const [scopeName, sk, nextLevel, messageThreadId = "77"] of [
    ["main+topic", "agent:agent-a:main:thread:12345:77", "aware"],
    ["per-peer+topic", "agent:agent-a:direct:12345:thread:12345:77", "active"],
    ["main implicit", "agent:agent-a:main:thread:12345:77", "aware", null],
    ["per-peer implicit", "agent:agent-a:direct:12345:thread:12345:77", "active", null],
  ]) {
    const preview = await run(handler, { ...dm("12345"), sessionKey: sk, messageThreadId }, `level ${nextLevel}`);
    assert.ok(nonceOf(preview), `${scopeName}: nonce`);
    const yes = preview.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data;
    assert.ok(yes, `${scopeName}: button`);
    const edits = [];
    const before = writes.length;
    await levelHandler.handler({
      callback: { payload: yes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
      senderId: "12345", conversationId: "12345:direct-topic:88", parentConversationId: "12345", threadId: "88",
      accountId: "acct", isGroup: false, auth: { isAuthorizedSender: true },
      respond: { editMessage: async (m) => { edits.push(m.text); }, clearButtons: async () => { edits.push("cleared"); }, reply: async (m) => { edits.push(m.text); } },
    });
    assert.equal(writes.length, before, `${scopeName}: mismatched topic refused`);
    assert.equal(edits.length, 0);
    await levelHandler.handler({
      callback: { payload: yes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
      senderId: "12345", conversationId: "12345:direct-topic:77", parentConversationId: "12345", threadId: "77",
      accountId: "acct", isGroup: false, auth: { isAuthorizedSender: true },
      respond: { editMessage: async (m) => { edits.push(m.text); }, clearButtons: async () => {}, reply: async (m) => { edits.push(m.text); } },
    });
    assert.equal(writes.length, before + 1, `${scopeName}: matching topic applies`);
    assert.equal(live().experience.agents["agent-a"], nextLevel);
    assert.match(edits.at(-1), /✅/, scopeName);
  }
});

test("N18-1-2: /plur1bus level buttons work when the Telegram bot account is named 'thread'", async (t) => {
  const { handler, live, writes, dm, doc, interactive } = await setup(t);
  doc.bindings = [{ agentId: "agent-a", match: { channel: "telegram", accountId: "thread" } }];
  doc.channels = { telegram: { accounts: { thread: { capabilities: { inlineButtons: "dm" } } } } };
  const levelHandler = interactive.find((h) => h.namespace === "plurl");
  assert.ok(levelHandler);

  // Regular DM (no topic) on account "thread": peerId 12345 must not be misparsed as chatThreadId
  const preview = await run(handler, {
    ...dm("12345"),
    accountId: "thread",
    sessionKey: "agent:agent-a:telegram:thread:direct:12345",
  }, "level active");
  const yes = preview.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data;
  assert.ok(yes, "buttons attached on account 'thread'");
  const edits = [];
  await levelHandler.handler({
    callback: { payload: yes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
    senderId: "12345", conversationId: "12345", accountId: "thread", isGroup: false,
    auth: { isAuthorizedSender: true },
    respond: { editMessage: async (m) => { edits.push(m.text); }, clearButtons: async () => {}, reply: async (m) => { edits.push(m.text); } },
  });
  assert.equal(writes.length, 1);
  assert.equal(live().experience.agents["agent-a"], "active");
  assert.match(edits.at(-1), /✅/);

  // DM topic (:thread:<peer>:<topic>) on account "thread" without explicit messageThreadId still captures topic 7
  const topicPreview = await run(handler, {
    ...dm("12345"),
    accountId: "thread",
    sessionKey: "agent:agent-a:telegram:thread:direct:12345:thread:12345:7",
  }, "level alive");
  const topicYes = topicPreview.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data;
  assert.ok(topicYes);
  const topicEdits = [];
  await levelHandler.handler({
    callback: { payload: topicYes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
    senderId: "12345", conversationId: "12345:direct-topic:7", parentConversationId: "12345", threadId: "7",
    accountId: "thread", isGroup: false, auth: { isAuthorizedSender: true },
    respond: { editMessage: async (m) => { topicEdits.push(m.text); }, clearButtons: async () => {}, reply: async (m) => { topicEdits.push(m.text); } },
  });
  assert.equal(writes.length, 2);
  assert.equal(live().experience.agents["agent-a"], "alive");
  assert.match(topicEdits.at(-1), /✅/);

  // N23-1-2: :direct-topic:<n> in from without explicit messageThreadId must populate chatThreadId
  const directTopicMain = await run(handler, {
    ...dm("12345"),
    accountId: "thread",
    from: "telegram:12345:direct-topic:12",
    to: "telegram:12345:direct-topic:12",
    sessionKey: "agent:agent-a:main",
  }, "level accurate");
  const directTopicMainYes = directTopicMain.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data;
  assert.ok(directTopicMainYes);
  const directTopicMainEdits = [];
  await levelHandler.handler({
    callback: { payload: directTopicMainYes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
    senderId: "12345", conversationId: "12345:direct-topic:12", parentConversationId: "12345", threadId: "12",
    accountId: "thread", isGroup: false, auth: { isAuthorizedSender: true },
    respond: { editMessage: async (m) => { directTopicMainEdits.push(m.text); }, clearButtons: async () => {}, reply: async (m) => { directTopicMainEdits.push(m.text); } },
  });
  assert.equal(writes.length, 3);
  assert.equal(live().experience.agents["agent-a"], "accurate");
  assert.match(directTopicMainEdits.at(-1), /✅/);
});

test("N16-1-3: /plur1bus level omits Telegram inline buttons when disabled or unbound", async (t) => {
  const { handler, dm, doc } = await setup(t);
  doc.channels = { telegram: { capabilities: { inlineButtons: "off" } } };
  const offReply = await run(handler, dm("owner"), "level accurate");
  assert.ok(nonceOf(offReply), "text confirm fallback stays present");
  assert.equal(offReply.channelData, undefined);

  doc.channels = { telegram: { capabilities: { inlineButtons: "group" } } };
  const groupOnlyReply = await run(handler, dm("owner"), "level active");
  assert.equal(groupOnlyReply.channelData, undefined);

  doc.channels = { telegram: { capabilities: { inlineButtons: "dm" } } };
  doc.bindings = [];
  const unboundReply = await run(handler, dm("owner"), "level aware");
  assert.ok(nonceOf(unboundReply));
  assert.equal(unboundReply.channelData, undefined);
});

test("/enable and /disable name a deviation from the chosen level", async (t) => {
  const { handler, dm, workspaceDir } = await setup(t, { extraConfig: { experience: { agents: { "agent-a": "aware" } } } });
  const configPath = join(workspaceDir, "openclaw.json");
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ plugins: { entries: { [PLUGIN_ID]: { config: {} } } } }));
  bindHostPaths({ configPathOverride: () => configPath });
  const enabled = await run(handler, dm("owner"), "enable reranker");
  assert.match(enabled.text, /not part of level Aware/);
  const disabled = await run(handler, dm("owner"), "disable autoRecall");
  assert.match(disabled.text, /Deviates from level Aware/);
  assert.equal(existsSync(configPath), true);
});

test("/state names the level and the unchosen banner", async (t) => {
  const { handler, dm } = await setup(t);
  const reply = await run(handler, dm("owner"), "state");
  assert.match(reply.text, /Experience: unchosen/i);
  assert.equal((reply.text.match(/unchosen/gi) || []).length, 1, "the hint appears once");
});

// ---------------------------------------------------------------- Engine.runCommand

test("Engine.runCommand: subagent, background and system origins cannot start a change, a user turn can", async (t) => {
  const { createEngine } = await import("../engine/create-engine.js");
  const { internalsOf } = await import("../engine/internals.js");
  const { createStubHost } = await import("../lib/host-services.js");
  const { registerChatCommands } = await import("../adapter/openclaw/register-commands.js");
  const { applyEpistemicStatusToLanceDb } = await import("../engine/store/memory-db.js");
  const { CORRECTION_PREVIEW_CHARS } = await import("../engine/runtime/constants.js");
  const { makeQuerySummarizer } = await import("../engine/runtime/env-config.js");
  const { completePendingConfirmation, parseConfirmationCommand, rememberPendingConfirmation, resolveConfirmationIdentity } = await import("../engine/commands/command-helpers.js");
  const { prepareEngineSharedBase } = await import("./helpers/win32-shared-owner.js");
  const tmpRoot = makeTempDir("level-engine-");
  const workspaceDir = join(tmpRoot, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const doc = { plugins: { entries: { [PLUGIN_ID]: { config: {} } } } };
  const writes = [];
  const runtime = {
    agent: { resolveAgentWorkspaceDir: async () => workspaceDir },
    config: { current: () => doc, async mutateConfigFile({ mutate }) { mutate(doc); writes.push(1); } },
  };
  const host = createStubHost({
    stateDir: join(tmpRoot, "state"),
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    workspaceDir: async () => workspaceDir,
    runtime: { agent: runtime.agent },
    routing: async () => routingCapability,
  });
  const engine = createEngine(host, {
    baseDbPath: join(tmpRoot, "lancedb-namespaced"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  }, { internals: { embeddings: { embed: async () => [], embedQuery: async () => [], embedPassage: async () => [], embedBatch: async () => [], shutdown: async () => {} } } });
  prepareEngineSharedBase(engine);
  const internals = internalsOf(engine);
  const bodies = registerChatCommands({
    ...internals, CORRECTION_PREVIEW_CHARS, api: { config: {}, runtime, registerCommand() {} }, applyEpistemicStatusToLanceDb,
    completePendingConfirmation, engineMemory: engine.memory, host, makeQuerySummarizer, parseConfirmationCommand,
    registerPluginCommand: () => {}, registeredShareCard: null, rememberPendingConfirmation, resolveConfirmationIdentity,
    runOperatorCommand: async () => ({ text: "" }), runPlur1busCommand: async () => ({ text: "" }),
  });
  Object.assign(internals.commandBodies, bodies);
  t.after(async () => {
    await engine.close({ budgetMs: 5_000 });
    rmSync(tmpRoot, { recursive: true, force: true });
  });
  const principal = { agentId: "agent-a", channel: "telegram", accountId: "account-a", chat: { id: "chat-a", kind: "direct" }, trust: "proved" };
  for (const agent of [{ origin: "subagent", background: false }, { origin: "user", background: true }, { origin: "system", background: true }]) {
    const reply = await engine.runCommand("plur1bus", "level accurate", principal, agent);
    assert.match(reply.text, /^🔒/, reply.text);
    assert.equal(nonceOf(reply), undefined);
  }
  const ok = await engine.runCommand("plur1bus", "level accurate", principal, { origin: "user", background: false });
  assert.ok(nonceOf(ok), ok.text);
  assert.equal(writes.length, 0);
});

test("preview of alive says that the Skill Workshop cannot be checked", async (t) => {
  const { handler, dm } = await setup(t, { extraConfig: { skillMiner: { enabled: true } } });
  const alive = await run(handler, dm("owner"), "level alive");
  assert.match(alive.text, /Cannot be checked: Skills: it is not known whether OpenClaw's Skill Workshop is available/);
  assert.doesNotMatch(alive.text, /Stays off despite the level: [^\n]*Skill Workshop/);
  const accurate = await run(handler, dm("owner"), "level accurate");
  assert.doesNotMatch(accurate.text, /Cannot be checked/);
});

test("i18n: the short help names the four levels and no retired level word", async () => {
  const { t } = await import("../lib/i18n.js");
  for (const lang of ["de", "en"]) {
    const help = t("plur1bus.help_quick", { lang });
    assert.match(help, /aware, accurate, active (oder|or) alive/, lang);
    assert.doesNotMatch(help, /leicht|mitdenkend|komplett|Full Experience/, lang);
  }
});

test("N24-1-2: handleLevelButton enforces isGroup===false and positive chatId, and runLevelCommand reads in-band topics from commandCtx.to", async (t) => {
  const { handler, live, writes, dm, interactive } = await setup(t);
  const levelHandler = interactive.find((h) => h.namespace === "plurl");
  assert.ok(levelHandler);

  // 1. In-band topic on commandCtx.to (under dmScope: main, no messageThreadId, plain from)
  const preview = await run(handler, {
    ...dm("12345"),
    sessionKey: "agent:agent-a:main",
    from: "telegram:12345",
    to: "telegram:12345:direct-topic:12",
  }, "level active");
  const nonce = nonceOf(preview);
  assert.ok(nonce);
  const yes = preview.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data;
  assert.equal(yes, levelButtonData("y", nonce));

  const edits = [];
  const beforeWrites = writes.length;
  const tap = (extra = {}) => levelHandler.handler({
    callback: { payload: yes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
    senderId: "12345",
    conversationId: "12345:direct-topic:12",
    parentConversationId: "12345",
    threadId: "12",
    accountId: "acct",
    isGroup: false,
    auth: { isAuthorizedSender: true },
    respond: {
      editMessage: async (m) => { edits.push(m.text); },
      clearButtons: async () => { edits.push("cleared"); },
      reply: async (m) => { edits.push(m.text); },
    },
    ...extra,
  });

  // Fail closed when isGroup is missing/undefined or chatId is not a positive integer
  await tap({ isGroup: undefined });
  await tap({ senderId: "0", conversationId: "0:direct-topic:12", parentConversationId: "0", callback: { payload: yes.slice("plurl:".length), messageText: "preview", chatId: "0" } });
  await tap({ senderId: "owner", conversationId: "owner:direct-topic:12", parentConversationId: "owner", callback: { payload: yes.slice("plurl:".length), messageText: "preview", chatId: "owner" } });
  // Wrong topic must also refuse
  await tap({ conversationId: "12345:direct-topic:99", threadId: "99" });
  assert.equal(writes.length, beforeWrites);
  assert.equal(edits.length, 0);

  // Matching topic 12 confirms cleanly
  await tap();
  assert.equal(writes.length, beforeWrites + 1);
  assert.equal(live().experience.agents["agent-a"], "active");
  assert.match(edits.at(-1), /✅/);

  // slash:-prefixed commandCtx.to must never leak a topic id
  const slashPreview = await run(handler, {
    ...dm("12345"),
    sessionKey: "agent:agent-a:main",
    from: "telegram:12345",
    to: "slash:12345:topic:55",
  }, "level aware");
  const slashYes = slashPreview.channelData?.telegram?.buttons?.[0]?.[0]?.callback_data;
  assert.ok(slashYes);
  const slashEdits = [];
  await levelHandler.handler({
    callback: { payload: slashYes.slice("plurl:".length), messageText: "preview", chatId: "12345" },
    senderId: "12345",
    conversationId: "12345",
    accountId: "acct",
    isGroup: false,
    auth: { isAuthorizedSender: true },
    respond: { editMessage: async (m) => { slashEdits.push(m.text); }, clearButtons: async () => {}, reply: async (m) => { slashEdits.push(m.text); } },
  });
  assert.equal(live().experience.agents["agent-a"], "aware");
  assert.match(slashEdits.at(-1), /✅/);
});

test("N29-1-3 level confirmation does not echo the host failure", async t => {
  const { api, handler, dm } = await setup(t);
  api.runtime.config.mutateConfigFile = async () => { throw new Error("host-private"); };
  const nonce = nonceOf(await run(handler, dm("owner"), "level accurate"));
  const reply = await run(handler, dm("owner"), "level confirm " + nonce);
  assert.match(reply.text, /Level change unconfirmed/);
  assert.doesNotMatch(reply.text, /host-private/);
});
