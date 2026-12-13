import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { registerMemoryTools } from "../adapter/openclaw/register-tools.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { readKnowledgePending, trackKnowledgePending } from "../engine/knowledge/knowledge-pending.js";
import { createMemoryTools } from "../engine/tools/memory-tools.js";
import { createStubHost } from "../lib/host-services.js";
import { channelIdentityUserPrincipal, resolveToolMemoryRequestContext } from "../lib/memory-request-context.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "curator";
const owner = {
  agentId,
  sessionKey: "agent:curator:telegram:default:direct:42",
  messageChannel: "telegram",
  agentAccountId: "default",
  requesterSenderId: "42",
  nativeChannelId: "42",
};
const principal = channelIdentityUserPrincipal("telegram", "42");
const cron = {
  agentId,
  sessionKey: "agent:curator:cron:nightly-job:run:nightly-run",
  sessionId: "nightly-run",
};
const privateText = "We decided to publish the deployment guide every Thursday.";
const workspaceText = "We decided to review the release checklist every Friday.";

function fixture(t, { merging = false, mainKey, direct = false } = {}) {
  const stateDir = makeTempDir("knowledge-acl-state-");
  const workspaceDir = makeTempDir("knowledge-acl-ws-");
  const calls = [];
  const warnings = [];
  const debugLogs = [];
  const infoLogs = [];
  const host = createStubHost({
    stateDir,
    logger: {
      warn: (line) => warnings.push(line),
      debug: (line) => debugLogs.push(line),
      info: (line) => infoLogs.push(line),
    },
    config: () => ({ channels: { telegram: { allowFrom: ["42"] } }, session: { mainKey } }),
    runtime: { llm: {
      async complete(params) {
        calls.push(params);
        // A complete answer shows the new memories in the body (the tool checks that).
        const prompt = params.messages[0].content;
        const cards = [...prompt.matchAll(/^- category=[^\n]*?: (.+)$/gm)].map((m) => m[1]);
        return { text: ["# Knowledge", "", "- A curated decision.", ...cards.map((c) => `- ${c}`)].join("\n"), stopReason: "stop", model: "test", provider: "test" };
      },
    } },
  });
  const engine = createEngine(host, {
    ...(direct ? { security: { requireModelDestructiveConfirmation: false } } : {}),
    baseDbPath: join(stateDir, "db"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false,
    autoRecall: false,
    neo: { enabled: false },
    gc: { enabled: false },
    obsidianBridge: { enabled: false },
    dreaming: { enabled: false },
    skillMiner: { enabled: false },
    merging: { enabled: merging, autoApply: merging },
    schicht15: { enabled: true },
  }, { internals: { embeddings: hashEmbedder() } });
  t.after(() => engine.close());

  const internals = internalsOf(engine);
  const rows = new Map();
  let selected = null;
  let dbLeases = 0;
  const db = {
    init: async () => true,
    table: { query: () => ({ where: (where) => ({
      toArray: async () => [...rows.values()].filter((row) => where.includes(`'${row.id}'`)),
    }) }) },
    findSimilar: async () => [],
    findMergeCandidate: async () => selected && { entry: selected, score: 0.8 },
    getById: async (id) => rows.get(id),
    store: async (row) => rows.set(row.id, row),
  };
  t.mock.method(internals.pool, "withWriteDb", async (requestedAgent, fn) => {
    assert.equal(requestedAgent, agentId);
    dbLeases++;
    return fn(db);
  });

  t.mock.method(internals.pool, "withAuthoritativeReadDb", async (_agent, fn) => fn(db));

  const hooks = new Map();
  let factory;
  registerMemoryTools({
    ...internals.toolContext,
    toolFactory: createMemoryTools(internals.toolContext),
    api: {
      on: (name, handler) => hooks.set(name, handler),
      registerTool: (registered) => { factory = registered; },
    },
  });
  const tool = (name, ctx = owner) => factory({ ...ctx, workspaceDir }).find((item) => item.name === name);
  const queue = () => readKnowledgePending(workspaceDir).pending.map((entry) => entry.memoryId);
  const queuePath = join(workspaceDir, ".adaptive-learning", "knowledge-pending.json");
  const knowledgePath = join(workspaceDir, "memory", "KNOWLEDGE.md");
  const workspaceIdentity = resolveToolMemoryRequestContext({ ...owner, workspaceDir }).workspaceIdentity;
  const seed = (fields, { pending = true, missing = false } = {}) => {
    const row = { id: randomUUID(), agentId, text: privateText, scope: "agent-private", ...fields };
    if (!missing) rows.set(row.id, row);
    if (pending) trackKnowledgePending(workspaceDir, { memoryId: row.id, sourceAgent: agentId });
    return row.id;
  };
  return {
    calls, warnings, debugLogs, infoLogs, db, rows, seed, tool, queue, queuePath, knowledgePath, workspaceIdentity, workspaceDir,
    dbLeases: () => dbLeases,
    select: (id) => { selected = rows.get(id); },
    store: (path, params) => path === "memory_store"
      ? tool("memory_store").execute("store", params)
      : internals.storeMemoryFromToolParams({ ...owner, workspaceDir }, params),
    async promote(ctx = owner, { trigger, callId = "promote", toolContext = ctx, toolHookFields, note } = {}) {
      const runContext = { ...ctx, trigger, runId: "run-id", workspaceDir };
      if (trigger) await hooks.get("before_agent_reply")?.({}, runContext);
      await hooks.get("before_tool_call")?.(
        { toolName: "knowledge_update", toolCallId: callId },
        { ...runContext, ...toolHookFields },
      );
      return tool("knowledge_update", toolContext).execute(callId, { note });
    },
  };
}

for (const path of ["memory_store", "storeMemoryFromToolParams"]) {
  test(`${path} queues agent-private and workspace memories but excludes user scope`, async (t) => {
    const f = fixture(t);
    const results = [];
    for (const scope of ["user", "agent-private", "workspace"]) {
      const result = await f.store(path, { text: privateText, category: "decision", importance: 0.95, scope });
      assert.equal(result.details?.action, "stored", JSON.stringify(result));
      assert.equal(f.rows.get(result.details.id).scope, scope);
      results.push(result.details.id);
    }
    assert.deepEqual(new Set(f.queue()), new Set(results.slice(1)));
  });

  for (const scope of ["user", undefined, "agent-private"]) {
    test(`${path} stores separately when a merge would drop the user binding (${scope ?? "legacy"})`, async (t) => {
      const f = fixture(t, { merging: true });
      const source = f.seed({ scope, ownerUserId: principal }, { pending: false });
      f.select(source);
      const result = await f.store(path, {
        text: privateText, category: "decision", importance: 0.95, scope: "agent-private",
      });
      assert.equal(result.details?.action, "stored", JSON.stringify(result));
      assert.deepEqual(f.calls, []);
      assert.equal(f.rows.get(source).ownerUserId, principal);
      assert.deepEqual(f.queue(), [result.details.id]);
    });
  }
}

for (const [label, ctx, trigger] of [
  ["proved owner DM", owner, undefined],
  ["isolated nightly agentTurn cron", cron, "cron"],
  ["senderless heartbeat in the main session", { ...cron, sessionKey: "agent:curator:main" }, "heartbeat"],
  ["isolated heartbeat in the owner DM", { ...cron, sessionKey: `${owner.sessionKey}:heartbeat` }, "heartbeat"],
]) {
  test(`${label} promotes agent-private and workspace sources`, async (t) => {
    const f = fixture(t, { direct: !trigger });
    f.seed({ text: privateText });
    f.seed({ text: workspaceText, scope: "workspace", workspaceId: f.workspaceIdentity });
    const result = await f.promote(ctx, { trigger });
    assert.match(result.content[0].text, /2 memories integrated/);
    assert.deepEqual(f.warnings, []);
    assert.deepEqual(f.infoLogs.filter((line) => line.includes("knowledge_update")), [
      "memory-lancedb-namespaced: knowledge_update erfolgreich (agent=curator, promoted=2)",
    ]);
    if (trigger) {
      assert.deepEqual(f.debugLogs.filter((line) => line.includes("knowledge_update")), []);
    }
    assert.equal(f.calls.length, 1);
    const prompt = JSON.stringify(f.calls[0].messages);
    assert.ok(prompt.includes(privateText));
    assert.ok(prompt.includes(workspaceText));
    assert.match(readFileSync(f.knowledgePath, "utf8"), /A curated decision/);
    assert.deepEqual(f.queue(), []);
  });
}

for (const [label, ctx, trigger, logFields] of [
  ["group", { ...owner, sessionKey: "agent:curator:telegram:group:-1" }, undefined, "chat=group, sender=yes, background=no, owner=n/a"],
  ["foreign DM", { ...owner, sessionKey: "agent:curator:telegram:default:direct:43", requesterSenderId: "43" }, undefined, "chat=direct, sender=yes, background=no, owner=no"],
  ["owner session with a different sender", { ...owner, requesterSenderId: "43" }, undefined, "chat=direct, sender=yes, background=no, owner=n/a"],
  ["unproved sender in an unknown chat", { ...owner, sessionKey: "agent:curator:main", agentAccountId: undefined }, undefined, "chat=unknown, sender=yes, background=no, owner=n/a"],
  ["unproved sender in owner DM", { ...owner, agentAccountId: undefined }, undefined, "chat=direct, sender=yes, background=no, owner=n/a"],
  ["inbound turn in a cron session", { ...cron, nativeChannelId: "42" }, "cron", "chat=unknown, sender=no, background=no, owner=n/a"],
  ["heartbeat in a group session", { ...cron, sessionKey: "agent:curator:telegram:group:-1:heartbeat" }, "heartbeat", "chat=group, sender=no, background=yes, owner=n/a"],
  ["inter-session turn targeting a cron key", cron, "user", "chat=unknown, sender=no, background=no, owner=n/a"],
  ["inter-session turn targeting an owner DM", { ...owner, requesterSenderId: undefined, nativeChannelId: undefined }, "user", "chat=direct, sender=no, background=no, owner=n/a"],
  ["senderless call without host turn evidence", cron, undefined, "chat=unknown, sender=no, background=no, owner=n/a"],
]) {
  test(`${label} is denied before reading the queue`, async (t) => {
    const f = fixture(t);
    f.seed({});
    const queueBefore = readFileSync(f.queuePath, "utf8");
    const result = await f.promote(ctx, { trigger });
    assert.equal(result.content[0].text, "knowledge_update is unavailable in this context.");
    assert.deepEqual(f.warnings, [
      `memory-lancedb-namespaced: knowledge_update abgelehnt (agent=curator, ${logFields})`,
    ]);
    assert.equal(f.dbLeases(), 0);
    assert.equal(f.calls.length, 0);
    assert.equal(readFileSync(f.queuePath, "utf8"), queueBefore);
    assert.equal(existsSync(f.knowledgePath), false);
  });
}

for (const [reason, trigger, toolHookFields] of [
  ["no_run_trigger", "user", {}],
  ["identity_missing", "cron", { sessionId: undefined }],
  ["identity_mismatch", "cron", { sessionId: "different-session" }],
  ["has_sender", "cron", { requester: { senderId: "unexpected-sender" } }],
]) {
  test(`before_tool_call logs ${reason} when it cannot grant background access`, async (t) => {
    const f = fixture(t);
    const result = await f.promote(cron, { trigger, toolHookFields });
    assert.equal(result.content[0].text, "knowledge_update is unavailable in this context.");
    assert.deepEqual(f.debugLogs.filter((line) => line.includes("knowledge_update")), [
      `memory-lancedb-namespaced: knowledge_update Hintergrundfreigabe fehlt (reason=${reason})`,
    ]);
  });
}

test("a background grant belongs to the tool call and is consumed once", async (t) => {
  const f = fixture(t);
  f.seed({});
  const otherSession = { ...cron, sessionId: "other-session" };
  const denied = await f.promote(cron, { trigger: "cron", toolContext: otherSession });
  assert.match(denied.content[0].text, /unavailable in this context/);
  const allowed = await f.tool("knowledge_update", cron).execute("promote", {});
  assert.match(allowed.content[0].text, /1 memories integrated/);
  const reused = await f.tool("knowledge_update", cron).execute("promote", {});
  assert.match(reused.content[0].text, /unavailable in this context/);
  assert.equal(f.calls.length, 1);
});

test("scheduled approval excludes model notes, pending reviews and disputed sources", async (t) => {
  const f = fixture(t);
  f.seed({});
  const pending = f.seed({ type: "person", confirmed: false, text: "Pending source." });
  const disputed = f.seed({ status: "conflict", text: "Contradictory source." });
  const result = await f.promote(cron, { trigger: "cron", note: "Unapproved model note." });
  assert.match(result.content[0].text, /1 memories integrated/);
  assert.equal(f.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(f.calls[0]), /Unapproved model note|Pending source|Contradictory source/);
  assert.deepEqual(new Set(f.queue()), new Set([pending, disputed]));
});

test("a configured main session can carry group messages and does not prove a direct chat", async (t) => {
  const f = fixture(t, { mainKey: "telegram:default:direct:42" });
  f.seed({});
  const queueBefore = readFileSync(f.queuePath, "utf8");
  const result = await f.promote({ ...owner, nativeChannelId: "-1" });
  assert.equal(result.content[0].text, "knowledge_update is unavailable in this context.");
  assert.equal(f.dbLeases(), 0);
  assert.equal(f.calls.length, 0);
  assert.equal(readFileSync(f.queuePath, "utf8"), queueBefore);
});

test("prunes a mixed old queue and excludes ACL-denied and inactive sources from the prompt", async (t) => {
  const f = fixture(t, { direct: true });
  f.seed({});
  const excluded = [
    { text: "User scoped decision.", scope: "user", ownerUserId: principal },
    { text: "Old owner bound decision.", scope: undefined, ownerUserId: principal },
    { text: "Migrated owner bound decision.", scope: "agent-private", ownerUserId: principal },
    { text: "Supposedly missing decision." },
    { text: "Invalidated decision.", epistemicStatus: "invalidated" },
    { text: "Stored confidential decision.", sensitivity: "confidential" },
    { text: "Ich war beim Facharzt, die Diagnose ist Diabetes.", sensitivity: "banal" },
    { text: "Decision from another workspace.", scope: "workspace", workspaceId: "other-workspace" },
    { text: "Another agent's private decision.", agentId: "other-agent" },
    { text: "Archived decision.", status: "archived" },
    { text: "Expired decision.", expiresAt: BigInt(Date.now() - 1000) },
  ];
  const ids = excluded.map((row, i) => f.seed(row, { missing: i === 3 }));
  const result = await f.promote();
  assert.match(result.content[0].text, /1 memories integrated/);
  assert.equal(f.calls.length, 1);
  const prompt = JSON.stringify(f.calls[0].messages);
  assert.ok(prompt.includes(privateText));
  for (const row of excluded) assert.ok(!prompt.includes(row.text), row.text);
  const knowledge = readFileSync(f.knowledgePath, "utf8");
  for (const id of ids) assert.ok(!knowledge.includes(id), id);
  assert.deepEqual(new Set(f.queue()), new Set(ids.slice(7)));
});

for (const note of [undefined, "Wöchentliche Wartung"]) {
  test(`empty scheduled knowledge_update skips without writes (note=${Boolean(note)})`, async (t) => {
    const f = fixture(t);
    const before = readdirSync(f.workspaceDir, { recursive: true });
    const result = await f.promote(cron, { trigger: "cron", note });
    assert.equal(result.content[0].text, "No pending memories to integrate into KNOWLEDGE.md.");
    assert.equal(f.calls.length, 0);
    assert.equal(f.dbLeases(), 0);
    assert.deepEqual(readdirSync(f.workspaceDir, { recursive: true }), before);
    assert.deepEqual(f.infoLogs.filter((line) => line.includes("knowledge_update")), [
      "memory-lancedb-namespaced: knowledge_update übersprungen (agent=curator, reason=no_pending)",
    ]);
  });
}

test("scheduled knowledge_update prunes a stale-only queue without curating the note", async (t) => {
  const f = fixture(t);
  f.seed({}, { missing: true });
  f.seed({ ownerUserId: principal });
  f.seed({ sensitivity: "confidential" });
  f.seed({ epistemicStatus: "invalidated" });
  const knowledgeBefore = "# Knowledge\n\n- An existing decision.\n";
  mkdirSync(dirname(f.knowledgePath), { recursive: true });
  writeFileSync(f.knowledgePath, knowledgeBefore);

  const result = await f.promote(cron, { trigger: "cron", note: "Wöchentliche Wartung" });

  assert.equal(result.content[0].text, "No pending memories to integrate into KNOWLEDGE.md.");
  assert.deepEqual(f.queue(), []);
  assert.equal(f.calls.length, 0);
  assert.equal(readFileSync(f.knowledgePath, "utf8"), knowledgeBefore);
  assert.deepEqual(f.infoLogs.filter((line) => line.includes("knowledge_update")), [
    "memory-lancedb-namespaced: knowledge_update — 4 nicht promotbare Warteschlangeneinträge entfernt (agent=curator)",
    "memory-lancedb-namespaced: knowledge_update übersprungen (agent=curator, reason=no_pending)",
  ]);
});

test("scheduled knowledge_update with only unreadable entries leaves the queue untouched", async (t) => {
  const f = fixture(t);
  f.seed({ scope: "workspace", workspaceId: "other-workspace" });
  const queueBefore = readFileSync(f.queuePath, "utf8");
  const result = await f.promote(cron, { trigger: "cron", note: "Wöchentliche Wartung" });
  assert.equal(result.content[0].text, "No pending memories to integrate into KNOWLEDGE.md.");
  assert.equal(f.calls.length, 0);
  assert.equal(f.dbLeases(), 0);
  assert.equal(readFileSync(f.queuePath, "utf8"), queueBefore);
  assert.equal(existsSync(f.knowledgePath), false);
});

test("the proved owner can curate with a note and an empty queue", async (t) => {
  const f = fixture(t, { direct: true });
  const result = await f.promote(owner, { note: "Wöchentliche Wartung" });
  assert.match(result.content[0].text, /0 memories integrated/);
  assert.equal(f.calls.length, 1);
  assert.equal(existsSync(f.knowledgePath), true);
});
