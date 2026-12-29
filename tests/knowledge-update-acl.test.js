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
import { computeContentHash, recordKnowledgePromotion } from "../lib/jobs/schicht15-tracker.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { realPath } from "../lib/store-location.js";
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

function fixture(t, { merging = false, mainKey, direct = false, onComplete } = {}) {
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
        onComplete?.();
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
    baseDbPath: join(stateDir, "db"), sensitivityStore: internals.sensitivityStore, calls, warnings, debugLogs, infoLogs, db, rows, seed, tool, queue, queuePath, knowledgePath, workspaceIdentity, workspaceDir,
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
  ["heartbeat with conflicting group topics", { ...cron, sessionKey: "agent:curator:telegram:group:-1:topic:7:thread:8:heartbeat" }, "heartbeat", "chat=group, sender=no, background=yes, owner=n/a"],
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
  assert.deepEqual(new Set(f.queue()), new Set(ids.slice(7, 9)));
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

for (const patch of [{ status: "deleted" }, { text: "Corrected" }, { scope: "user" }]) {
  test("T2-3 discards a nightly draft when its source changes " + JSON.stringify(patch), async t => {
    const f = fixture(t, { onComplete: () => Object.assign(f.rows.get(id), patch) });
    const id = f.seed({});
    const result = await f.promote(cron, { trigger: "cron" });
    assert.match(result.content[0].text, /sources changed/);
    assert.equal(existsSync(f.knowledgePath), false);
    assert.deepEqual(f.queue(), [id]);
  });
}

test("T2-4/T2-19 checks sidecar and lifecycle and reaches the second UUID page", async t => {
  const f = fixture(t);
  const good = f.seed({ text: workspaceText });
  const denied = f.seed({ sensitivity: "banal" });
  t.mock.method(f.sensitivityStore, "lookup", id => id === denied ? { sensitivity: "confidential" } : null);
  const waiting = f.seed({ status: "conflict" });
  const pending = Array.from({ length: 101 }, () => f.seed({ status: "archived" }, { pending: false }));
  const state = JSON.parse(readFileSync(f.queuePath, "utf8"));
  state.pending.unshift(...pending.map(memoryId => ({ sourceAgent: agentId, memoryId, importance: 1 })));
  writeFileSync(f.queuePath, JSON.stringify(state));
  const result = await f.promote(cron, { trigger: "cron" });
  assert.match(result.content[0].text, /1 memories integrated/);
  assert.ok(readFileSync(f.knowledgePath, "utf8").includes(good));
  assert.deepEqual(f.queue(), [waiting]);
});

test("N59-C-5 a memory whose verdict was lost stays out of KNOWLEDGE.md and queued until it is judged again", async t => {
  const f = fixture(t);
  const good = f.seed({ text: workspaceText });
  const lost = f.seed({ sensitivity: "personal", sensitivitySource: "rules" });
  let verdict = { sensitivity: "confidential", source: "rules", lost: true };
  const asked = [];
  t.mock.method(f.sensitivityStore, "lookup", id => id === lost ? verdict : null);
  t.mock.method(f.sensitivityStore, "enqueue", row => { asked.push(row.id); });
  const result = await f.promote(cron, { trigger: "cron" });
  assert.match(result.content[0].text, /1 memories integrated/);
  const text = readFileSync(f.knowledgePath, "utf8");
  assert.ok(text.includes(good));
  assert.ok(!text.includes(privateText), "nothing of it is written");
  assert.ok(!f.calls.some(call => call.messages[0].content.includes(privateText)), "nothing of it is sent");
  assert.deepEqual(f.queue(), [lost]);
  assert.ok(asked.includes(lost));
  verdict = { sensitivity: "banal", source: "llm", full: true };
  await f.promote(cron, { trigger: "cron", callId: "second" });
  assert.ok(readFileSync(f.knowledgePath, "utf8").includes(lost));
  assert.deepEqual(f.queue(), []);
});

test("N60-C-1/N60-C-3 memories whose verdict may be lost or is only assumed wait for one, the others are promoted", async t => {
  const f = fixture(t);
  const good = f.seed({ text: workspaceText });
  const unjudged = f.seed({ sensitivity: "personal", sensitivitySource: "rules" });
  const assumed = f.seed({ text: "We decided to archive the meeting notes every Monday.", sensitivity: "confidential", sensitivitySource: "" });
  mkdirSync(join(f.baseDbPath, "_sensitivity"), { recursive: true });
  writeFileSync(join(f.baseDbPath, "_sensitivity", "verdicts.jsonl"),
    `${JSON.stringify({ id: good, sensitivity: "banal", at: 1, full: true })}\n${"\0".repeat(40)}\n`);
  const result = await f.promote(cron, { trigger: "cron" });
  assert.match(result.content[0].text, /1 memories integrated/);
  assert.deepEqual(new Set(f.queue()), new Set([unjudged, assumed]));
  assert.ok(!f.calls.some(call => call.messages[0].content.includes(privateText)), "nothing of it is sent");
  const { classified } = await f.sensitivityStore.processBatch({
    complete: async messages => JSON.stringify(Object.fromEntries([...messages[1].content.matchAll(/\[([^\]]+)\]/g)].map(match => [match[1], "banal"]))),
  });
  assert.equal(classified, 2);
  await f.promote(cron, { trigger: "cron", callId: "second" });
  const text = readFileSync(f.knowledgePath, "utf8");
  assert.ok(text.includes(unjudged) && text.includes(assumed));
  assert.deepEqual(f.queue(), []);
});

test("T2-18 preserves corrupt queues and replays deferred additions after lock release", async t => {
  const f = fixture(t);
  const one = f.seed({});
  const original = readFileSync(f.queuePath);
  writeFileSync(f.queuePath, "{broken");
  const two = f.seed({});
  assert.equal(readFileSync(f.queuePath, "utf8"), "{broken");
  writeFileSync(f.queuePath, original);
  const { tryAcquireOwnedLock } = await import("../lib/registry-lock.js");
  const lock = tryAcquireOwnedLock(join(dirname(f.queuePath), "knowledge-pending.lock"));
  const three = f.seed({});
  lock.release();
  assert.deepEqual(new Set(f.queue()), new Set([one, two, three]));
  assert.equal(f.queue().length, 3);
});

for (const workspaceKey of [undefined, "host-workspace"]) test("U4-4 nightly cleanup removes promoted IDs and content hashes without a new integration, key=" + (workspaceKey || "directory"), async t => {
  const f = fixture(t);
  const id = f.seed({ category: "fact", importance: 0.5 });
  f.seed({ category: "fact", importance: 0.5 });
  recordKnowledgePromotion(f.workspaceDir, f.workspaceDir, agentId, id, computeContentHash(f.rows.get(id)));
  const result = await f.promote({ ...cron, workspaceKey }, { trigger: "cron" });
  assert.equal(result.content[0].text, "No pending memories to integrate into KNOWLEDGE.md.");
  assert.deepEqual(f.queue(), []);
  assert.equal(f.calls.length, 0);
  assert.equal(existsSync(f.knowledgePath), false);
});

test("U2-7/T2-3 holds the selected source through the final read and file write", async t => {
  const { withMemoryWriteLock } = await import("../lib/memory-write-lock.js");
  let final = false;
  const start = Promise.withResolvers();
  const f = fixture(t, { onComplete: () => { final = true; } });
  const id = f.seed({});
  const change = start.promise.then(() => withMemoryWriteLock([id], () => existsSync(f.knowledgePath)));
  const query = f.db.table.query;
  f.db.table.query = () => ({ where: where => ({ toArray: async () => {
    const rows = await query().where(where).toArray();
    if (final) start.resolve();
    return rows;
  } }) });
  await f.promote(cron, { trigger: "cron" });
  assert.equal(await change, true);
});

test("U2-14 ignores repeated promotions and prunes a leftover stamp by hash", async t => {
  const f = fixture(t);
  const id = f.seed({});
  await f.promote(cron, { trigger: "cron" });
  trackKnowledgePending(f.workspaceDir, { memoryId: id, sourceAgent: agentId }, f.rows.get(id));
  assert.deepEqual(f.queue(), []);
  f.seed({});
  await f.promote(cron, { trigger: "cron", callId: "again" });
  assert.deepEqual(f.queue(), []);
  assert.equal(f.calls.length, 1);
});

for (const path of ["memory_store", "storeMemoryFromToolParams"]) test(path + " U2-15 keeps finite TTL out of KNOWLEDGE", async t => {
  const f = fixture(t);
  const result = await f.store(path, { text: privateText, category: "decision", importance: .95, ttl: "short" });
  assert.equal(result.details.action, "stored");
  assert.deepEqual(f.queue(), []);
  f.seed({ expiresAt: BigInt(Date.now() + 100000) });
  await f.promote(cron, { trigger: "cron" });
  assert.deepEqual(f.queue(), []);
  assert.equal(f.calls.length, 0);
});

for (const path of ["memory_store", "storeMemoryFromToolParams"]) test(path + " U2-11 settles one insert, log and promotion", async t => {
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const f = fixture(t);
  const gate = Promise.withResolvers();
  let inserts = 0;
  f.db.store = async row => {
    inserts++;
    throw new TimeoutError("MemoryDB.store", 1, gate.promise.then(() => f.rows.set(row.id, row)));
  };
  const write = () => f.store(path, { text: privateText, category: "decision", importance: .95 });
  assert.match((await write()).content[0].text, /timed out/);
  const retry = write();
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const result = await retry;
  assert.equal(result.details.action, "duplicate");
  assert.equal(inserts, 1);
  assert.deepEqual(f.queue(), [result.details.id]);
  assert.equal(readFileSync(join(dirname(f.queuePath), "curation-log.jsonl"), "utf8").trim().split("\n").length, 1);
});

for (const stage of [1, 2, 3]) {
  test(`scheduled knowledge_update reports unavailable sources on read ${stage} and keeps pending entries`, async t => {
    const f = fixture(t);
    const id = f.seed({});
    let reads = 0;
    if (stage === 1) f.db.init = async () => false;
    f.db._read = async query => {
      if (++reads === stage) throw new Error("private-db-detail");
      return query;
    };
    const result = await f.promote(cron, { trigger: "cron" });
    assert.match(result.content[0].text, /failed.*sources_unavailable/);
    assert.doesNotMatch(JSON.stringify([result, f.warnings, f.infoLogs]), /private-db-detail|no_pending/);
    assert.deepEqual(f.queue(), [id]);
    assert.equal(f.calls.length, stage === 3 ? 1 : 0);
    assert.equal(existsSync(f.knowledgePath), false);
  });
}

test("nightly integration leaves the queue and damaged promotion state intact", async t => {
  const f = fixture(t);
  const id = f.seed({});
  const path = join(f.workspaceDir, "run-state.json");
  const raw = '{"otherJob":42,';
  writeFileSync(path, raw);
  const result = await f.promote(cron, { trigger: "cron" });
  assert.match(result.content[0].text, /sources_unavailable/);
  assert.deepEqual(f.queue(), [id]);
  assert.equal(f.calls.length, 0);
  assert.equal(existsSync(f.knowledgePath), false);
  assert.equal(readFileSync(path, "utf8"), raw);
});

test("V4-9 directory-only retries and nightly cleanup recognize historical host promotions", async t => {
  const f = fixture(t);
  const id = f.seed({ category: "fact", importance: 0.5 });
  const row = f.rows.get(id);
  const hash = computeContentHash(row);
  recordKnowledgePromotion(f.workspaceDir, "host:workspace", agentId, id, hash);
  trackKnowledgePending(f.workspaceDir, { memoryId: randomUUID(), sourceAgent: agentId }, row);
  assert.deepEqual(f.queue(), [id]);
  await f.promote(cron, { trigger: "cron" });
  assert.deepEqual(f.queue(), []);
  assert.equal(f.calls.length, 0);
  trackKnowledgePending(f.workspaceDir, { memoryId: id, sourceAgent: "other" }, row);
  assert.deepEqual(f.queue(), [id]);
});

test("V4-9 new promotions use the workspace directory even with a host key", async t => {
  const f = fixture(t);
  const id = f.seed({ category: "fact", importance: 0.5 });
  await f.promote({ ...cron, workspaceKey: "host:workspace" }, { trigger: "cron" });
  const state = JSON.parse(readFileSync(join(f.workspaceDir, "run-state.json"), "utf8"));
  assert.deepEqual(state.promotedKnowledge["schicht15:" + realPath(f.workspaceDir) + ":" + agentId]?.ids, [id]);
});

test("V2-17: resume a published batch and clean up without another model call", async t => {
  const { createHash } = await import("node:crypto");
  const { prepareKnowledgeCommit, readPromotedKnowledgeIds } = await import("../lib/jobs/schicht15-tracker.js");
  const f = fixture(t, { direct: true });
  const ids = [f.seed({}), f.seed({ text: workspaceText })];
  const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const body = privateText + "\n" + workspaceText;
  // The tool names the workspace without links, as every request context does.
  const workspace = realPath(f.workspaceDir);
  prepareKnowledgeCommit(workspace, workspace, agentId, [...f.rows.values()], Date.now(), digest(null), digest(body));
  mkdirSync(dirname(f.knowledgePath), { recursive: true });
  writeFileSync(f.knowledgePath, "changed");
  await f.promote();
  assert.deepEqual(new Set(f.queue()), new Set(ids));
  writeFileSync(f.knowledgePath, body);
  await f.promote();
  assert.deepEqual(f.queue(), []);
  assert.deepEqual(readPromotedKnowledgeIds(workspace, workspace, agentId).ids, ids);
  assert.equal(f.calls.length, 0);
});

test("N15-2-2 external KNOWLEDGE edit does not wedge commit intent, and needsApproval resumes published commits", async t => {
  const { createHash } = await import("node:crypto");
  const { prepareKnowledgeCommit, readPromotedKnowledgeIds } = await import("../lib/jobs/schicht15-tracker.js");
  let tamper = true;
  let f1;
  f1 = fixture(t, {
    direct: true,
    onComplete() {
      if (!tamper) return;
      tamper = false;
      mkdirSync(dirname(f1.knowledgePath), { recursive: true });
      writeFileSync(f1.knowledgePath, "# External edit\n");
    },
  });
  const id1 = f1.seed({});
  const first = await f1.promote();
  assert.match(first.content[0].text, /sources changed|Knowledge file changed/i);
  // Next run must NOT fail with "Knowledge commit conflict" — intent was never left wedged.
  const second = await f1.promote();
  assert.match(second.content[0].text, /KNOWLEDGE\.md updated/);
  assert.deepEqual(readPromotedKnowledgeIds(f1.workspaceDir, f1.workspaceDir, agentId).ids, [id1]);

  // needsApproval === true: an already-published knowledgeCommit is stamped before proposing.
  const f2 = fixture(t, { direct: false });
  const id2 = f2.seed({});
  const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const body = "# Knowledge\n\n- " + privateText;
  mkdirSync(dirname(f2.knowledgePath), { recursive: true });
  writeFileSync(f2.knowledgePath, body);
  const workspace = realPath(f2.workspaceDir);
  prepareKnowledgeCommit(workspace, workspace, agentId, [...f2.rows.values()], Date.now(), digest(null), digest(body));
  const res = await f2.promote();
  assert.equal(f2.calls.length, 0, "already-published batch must not be re-sent to the LLM in needsApproval mode");
  assert.deepEqual(readPromotedKnowledgeIds(workspace, workspace, agentId).ids, [id2]);
  assert.match(res.content[0].text, /nothing|no pending|already/i);
});

for (const path of ["memory_store", "storeMemoryFromToolParams"]) {
  test(path + " V2-7: a delayed search cannot repeat a completed insert", async t => {
    const f = fixture(t);
    const slow = Promise.withResolvers(), started = Promise.withResolvers();
    let searches = 0;
    f.db.findSimilar = async () => {
      if (++searches === 1) { started.resolve(); await slow.promise; }
      return [];
    };
    const store = () => f.store(path, { text: privateText, category: "decision", importance: .95 });
    const first = store();
    await started.promise;
    const second = await store();
    slow.resolve();
    assert.equal((await first).details.id, second.details.id);
    assert.equal(f.rows.size, 1);
  });
  for (const fields of [{ type: "zugang_passwort", confirmed: true }, { memoryKind: "wiki" }]) {
    test(path + " V2-4/V2-20 isolates " + JSON.stringify(fields), async t => {
      const f = fixture(t, { merging: true });
      const id = f.seed({ ...fields, sessionKey: owner.sessionKey, storedBy: agentId }, { pending: false });
      f.db.findSimilar = async () => [{ entry: f.rows.get(id), score: 1 }];
      f.select(id);
      const result = await f.store(path, { text: privateText, scope: "agent-private" });
      assert.equal(result.details.action, "stored");
      assert.equal(f.calls.length, 0);
    });
  }
}

test("N29-2-1 preserves a concurrent edit while the knowledge intent is queued", async t => {
  const { atomicJsonUpdate } = await import("../lib/atomic-json.js");
  let queued;
  const f = fixture(t, { direct: true, onComplete() {
    queued ??= atomicJsonUpdate(join(f.workspaceDir, "run-state.json"), async state => {
      mkdirSync(dirname(f.knowledgePath), { recursive: true });
      writeFileSync(f.knowledgePath, "User edit");
      return state;
    });
  } });
  const id = f.seed({});
  const result = await f.promote();
  await queued;
  assert.match(result.content[0].text, /knowledge_update failed/);
  assert.equal(readFileSync(f.knowledgePath, "utf8"), "User edit");
  assert.deepEqual(f.queue(), [id]);
  assert.equal(JSON.parse(readFileSync(join(f.workspaceDir, "run-state.json"))).knowledgeCommit, undefined);
  assert.match((await f.promote()).content[0].text, /KNOWLEDGE\.md updated/);
});

for (const path of ["memory_store", "storeMemoryFromToolParams"]) {
  test("N29-2-6 curation records lengths without text for " + path, async t => {
    const f = fixture(t);
    const result = await f.store(path, { text: privateText, category: "decision", importance: .95 });
    f.db.findSimilar = async () => [{ entry: f.rows.get(result.details.id), score: 1 }];
    await f.store(path, { text: privateText, category: "decision", importance: .95 });
    const raw = readFileSync(join(f.workspaceDir, ".adaptive-learning", "curation-log.jsonl"), "utf8");
    assert.ok(!raw.includes(privateText));
    const events = raw.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.event), ["memory.stored", "memory.rejected_duplicate"]);
    assert.ok(events.every(event => event.textLength === privateText.length));
  });
}

for (const [name, change] of [
  ["outdated text", { text: "We decided to publish the deployment guide every Monday.", updatedAt: 1 }],
  ["the same text", { memoryStrength: 0.5, updatedAt: 1 }],
]) {
  test(`N58-E-1 a queued id with a second row (${name}) is integrated once and holds nothing up`, async t => {
    const f = fixture(t);
    const other = "We decided to keep invoices for ten years in the archive.";
    const twin = f.seed({ text: privateText, createdAt: 2_000, updatedAt: 3_000 });
    f.seed({ text: other, createdAt: 2_001 });
    f.rows.set("older version", { ...f.rows.get(twin), ...change });
    const result = await f.promote(cron, { trigger: "cron" });
    assert.match(result.content[0].text, /2 memories integrated/);
    assert.deepEqual([f.calls.length, f.queue()], [1, []]);
    const lines = readFileSync(f.knowledgePath, "utf8").split("\n").filter(line => line.startsWith("- We decided"));
    assert.deepEqual(lines.sort(), [`- ${other}`, `- ${privateText}`].sort());
  });
}
