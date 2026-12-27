import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import plugin, { MemoryDB } from "../index.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { readKnowledgePending, trackKnowledgePending } from "../engine/knowledge/knowledge-pending.js";
import { tryAcquireOwnedLock } from "../lib/registry-lock.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { createStubHost } from "../lib/host-services.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "reviewer";
const sessionKey = "agent:reviewer:telegram:default:direct:42";
const owner = { agentId, sessionKey, messageChannel: "telegram", agentAccountId: "default", requesterSenderId: "42" };
const routing = {
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix: baseSessionKey => ({ baseSessionKey, threadId: "" }),
  normalizeOptionalAccountId: id => id?.toLowerCase(),
  normalizeMessageChannel: channel => channel?.toLowerCase(),
};

function fixture(t, { knowledge } = {}) {
  const root = makeTempDir("model-review-");
  const prior = process.env.OPENCLAW_HOME;
  process.env.OPENCLAW_HOME = root;
  t.after(() => {
    if (prior === undefined) delete process.env.OPENCLAW_HOME;
    else process.env.OPENCLAW_HOME = prior;
  });
  const baseDbPath = join(root, "db");
  const workspaceDir = join(root, "workspace");
  mkdirSync(workspaceDir);
  const config = {
    baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false },
    obsidianBridge: { enabled: false }, merging: { enabled: false }, dreaming: { enabled: false },
    featureCronSetup: { auto: false }, skillMiner: { enabled: false }, schicht15: { enabled: true },
  };
  const hostConfig = { channels: { telegram: { allowFrom: ["42"] } } };
  const calls = [];
  const llm = {
    async complete(params) {
      calls.push(params);
      const cards = [...params.messages[0].content.matchAll(/^- category=[^\n]*?: (.+)$/gm)].map(m => m[1]);
      return { text: knowledge ?? ["# Knowledge", "", "- The reviewed update.", ...cards.map(c => `- ${c}`)].join("\n"), stopReason: "stop", model: "test", provider: "test" };
    },
  };
  const embeddings = hashEmbedder();
  const engine = createEngine(createStubHost({
    stateDir: root, config: () => hostConfig, runtime: { llm }, workspaceDir: async () => workspaceDir,
  }), config, { internals: { embeddings } });
  t.after(() => engine.close());
  const internals = internalsOf(engine);
  const tool = (name, params, fields = {}) => internals.getToolFactory()({ ...owner, workspaceDir, ...fields })
    .find(item => item.name === name).execute("model", params);
  const sent = [];
  let click, tools;
  function register(overrides = {}) {
    let command;
    const noop = () => {};
    plugin.register({
      pluginConfig: { ...config, ...overrides }, config: hostConfig,
      runtime: { llm, channel: { outbound: { loadAdapter: async () => ({ sendPayload: async m => sent.push(m) }) } }, agent: { resolveAgentWorkspaceDir: async settings => settings?.workspaceDir || workspaceDir } },
      logger: { info: noop, warn: noop, error: noop, debug: noop }, resolvePath: value => value,
      registerTool(factory, opts) { if (opts?.names?.includes("memory_forget")) tools = factory; },
      registerInteractiveHandler(spec) { if (spec.namespace === "plurr") click = spec.handler; },
      registerService: noop, on: noop,
      registerCommand(spec) { if (spec.name === "plur1bus") command = spec.handler; },
    }, { importRouting: async () => routing });
    return async (args, fields = {}) => (await command({
      agentId, sessionKey, sessionId: "one", channel: "telegram", accountId: "default",
      from: "telegram:direct:42", senderId: "42", isAuthorizedSender: true, config: {}, lang: "en",
      args: `review-op ${args}`, ...fields,
    })).text;
  }
  const db = new MemoryDB(join(baseDbPath, agentId), 384);
  t.after(() => db.shutdown());
  const seed = async (text, extra = {}) => {
    const id = randomUUID();
    await db.store({
      id, text, summary: text, agentId, origin: "dm", sessionKey, storedBy: agentId,
      vector: await embeddings.embed(text), importance: 0.7, category: "fact", createdAt: Date.now(),
      status: "active", scope: "agent-private", workspaceKey: workspaceDir, ...extra,
    });
    return id;
  };
  const auditPath = join(baseDbPath, ".adaptive-learning", "destructive-ops.jsonl");
  return {
    engine, workspaceDir, baseDbPath, db, seed, tool, register, run: register(), calls, auditPath,
    sent, hostConfig,
    hostTool: (name, args) => tools({ ...owner, workspaceDir }).find(t => t.name === name).execute("host", args),
    tap: async (index, fields = {}) => {
      const payload = sent[index].payload.channelData.telegram.buttons[0][0].callback_data.slice(6);
      let result = "";
      await click({
        auth: { isAuthorizedSender: true }, senderId: "42", conversationId: "42", isGroup: false,
        accountId: "default", callback: { payload, chatId: "42" },
        respond: { editMessage: async m => { result = m.text; } }, ...fields,
      });
      return result;
    },
    knowledgePath: join(workspaceDir, "memory", "KNOWLEDGE.md"),
    audit: () => readFileSync(auditPath, "utf8").trim().split("\n").map(line => JSON.parse(line)),
  };
}

function token(result, prefix = "") {
  const text = result.content?.[0]?.text ?? result;
  const match = new RegExp(`/plur1bus review-op ${prefix}([0-9a-f-]{36})`).exec(text);
  assert.ok(match, text);
  return match[1];
}

test("dashboard skill evidence promotion uses the engine audit when the workspace is absent", async t => {
  const f = fixture(t);
  const memoryId = await f.seed("Evidence for a skill", { epistemicStatus: "observed", workspaceKey: "" });
  const deps = internalsOf(f.engine).skillActivationDeps(agentId, {
    memoryCtx: resolveMemoryRequestContext({ agentId }),
    actor: "dashboard", actorTier: "system:skill-workshop",
  });
  const observed = await deps.loadEvidenceRecord(memoryId);
  const result = await deps.applyEpistemicStatus(memoryId, "corroborated", observed);
  assert.equal(result.ok, true, result.reason);
  assert.equal((await f.db.getById(memoryId)).epistemicStatus, "corroborated");
  assert.deepEqual(f.audit().map(row => [row.operation, row.memoryId]), [["trust_transition", memoryId]]);
});

test("stale skill evidence cannot demote an intervening human promotion to trusted", async t => {
  const f = fixture(t);
  const memoryId = await f.seed("Evidence for a skill", { epistemicStatus: "observed", workspaceKey: "" });
  const deps = internalsOf(f.engine).skillActivationDeps(agentId, {
    memoryCtx: resolveMemoryRequestContext({ agentId }),
    actor: "dashboard", actorTier: "system:skill-workshop",
  });
  const observed = await deps.loadEvidenceRecord(memoryId);
  await f.db.update(memoryId, { epistemicStatus: "trusted" });
  assert.deepEqual(await deps.applyEpistemicStatus(memoryId, "corroborated", observed), { ok: false, reason: "stale" });
  assert.equal((await f.db.getById(memoryId)).epistemicStatus, "trusted");
  assert.equal(existsSync(f.auditPath), false);
});

for (const outcome of ["applied", "failed"]) {
  test(`review waits for a verified late deletion before recording ${outcome}`, async t => {
    const f = fixture(t);
    const memoryId = await f.seed("Delayed review decision");
    const proposal = token(await f.tool("memory_forget", { memoryId }));
    const nonce = token(await f.run(proposal), "confirm ");
    const gate = Promise.withResolvers();
    const original = MemoryDB.prototype.tombstone;
    let timeout;
    t.mock.method(MemoryDB.prototype, "tombstone", async function(id) {
      const settlement = gate.promise.then(() => {
        if (outcome === "failed") throw new Error("write failed");
        return original.call(this, id);
      });
      timeout = new TimeoutError("MemoryDB.tombstone:" + id, 1, settlement);
      throw timeout;
    });
    const path = join(f.baseDbPath, "_reviews", agentId + ".receipts.jsonl");
    try {
      assert.match(await f.run("confirm " + nonce), /pending/);
      assert.match(await f.run("confirm " + nonce), /unavailable/);
      assert.equal(existsSync(path), false);
      assert.deepEqual(f.audit().map(row => row.result), ["proposed", "approved"]);
    } finally {
      gate.resolve();
      await Promise.allSettled([timeout?.settlement]);
    }
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual([receipt.id, receipt.status], [proposal, outcome]);
    assert.deepEqual(f.audit().map(row => row.result), ["proposed", "approved", outcome]);
    assert.equal((await f.db.getById(memoryId)).status, outcome === "applied" ? "deleted" : "active");
    const audit = JSON.parse(readFileSync(join(f.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl"), "utf8"));
    assert.equal(audit.result, outcome === "applied" ? "committed" : "failed");
  });
}

test("a model obtains no nonce or plaintext, only human preview in the same private route enables one deletion", async t => {
  const f = fixture(t);
  const secret = "Private garden meeting on Friday";
  const memoryId = await f.seed(secret);
  const mismatch = await f.tool("memory_forget", { memoryId }, { requesterSenderId: "7" });
  assert.match(mismatch.content[0].text, /requires an authorized private chat/);
  const result = await f.tool("memory_forget", { memoryId, confirm: true });
  const proposalId = token(result);
  assert.doesNotMatch(JSON.stringify(result), /garden meeting|confirm /);
  assert.equal((await f.db.getById(memoryId)).status, "active");
  await f.engine.close(); // The tool turn can retire before the gateway handles the command.
  assert.match(await f.run(`confirm ${proposalId}`), /unavailable/);
  for (const fields of [
    { senderId: "7" }, { sessionKey: "agent:reviewer:telegram:default:direct:43", from: "telegram:direct:43", senderId: "43" },
    { accountId: "work", sessionKey: "agent:reviewer:telegram:work:direct:42" },
    { config: { workspaceDir: makeTempDir("other-ws-") } },
    { agentId: "other", sessionKey: "agent:other:telegram:default:direct:42" },
    { origin: "subagent" }, { origin: "operator" }, { background: true }, { isAuthorizedSender: false },
    { isAuthorizedSender: undefined }, { inputProvenance: { kind: "inter_session" } },
    { inputProvenance: { kind: "internal_system" } }, { source: "subagent" }, { source: "assistant" }, { source: "model" }, { message: { role: "assistant" } },
    { message: { from: { is_bot: true } } }, { gatewayClientScopes: ["operator.admin"] },
  ]) {
    assert.doesNotMatch(await f.run(proposalId, fields), /garden meeting|review-op confirm/);
  }
  assert.match(await f.register({ baseDbPath: makeTempDir("other-db-") })(proposalId), /unavailable/);
  const preview = await f.run(proposalId);
  assert.match(preview, /Private garden meeting on Friday/);
  const nonce = token(preview, "confirm ");
  assert.notEqual(proposalId, nonce);
  assert.match(await f.run(`confirm ${nonce}`, { sessionId: "two" }), /unavailable/);
  assert.match(await f.register({ security: { allowModelDestructiveMemoryOps: false } })(`confirm ${nonce}`), /unavailable/);
  assert.equal((await f.db.getById(memoryId)).status, "active");
  const confirm = f.register();
  const outcomes = await Promise.all([confirm(`confirm ${nonce}`), confirm(`confirm ${nonce}`)]);
  assert.equal(outcomes.filter(text => /forgotten/.test(text)).length, 1, JSON.stringify(outcomes));
  assert.equal((await f.db.getById(memoryId)).status, "deleted");
  assert.deepEqual(f.audit().map(row => row.result), ["proposed", "approved", "applied"]);
  assert.ok(!JSON.stringify(f.audit()).includes(nonce));
  assert.doesNotMatch(JSON.stringify(f.audit()), /garden meeting/);
});

test("tombstoning invalidates the engine's timeout fallback before it can repeat forgotten text", async t => {
  const f = fixture(t);
  const id = await f.seed("Previously recalled private note.");
  const { runtimeScheduler, tombstoneMemoryWithAudit } = internalsOf(f.engine).toolContext;
  const card = await f.db.getById(id);
  await runtimeScheduler.runRecall({ cacheKey: "prior" }, async () => card.text);
  assert.equal(runtimeScheduler.status().recall.cacheSize, 1);
  await tombstoneMemoryWithAudit({
    db: f.db, card, agentId, workspaceDir: f.workspaceDir, baseDbPath: f.baseDbPath,
    source: "memory_forget", via: "id",
  });
  assert.equal((await f.db.getById(id)).status, "deleted");
  assert.equal(runtimeScheduler.status().recall.cacheSize, 0);
});

test("query proposals bind the selected id and revision, rejection cancels even an issued nonce", async t => {
  const f = fixture(t);
  const query = "We plan our trip to Tuscany for early May.";
  const memoryId = await f.seed(query);
  const proposal = token(await f.tool("memory_forget", { query }));
  const nonce = token(await f.run(proposal), "confirm ");
  await f.db.update(memoryId, { text: "Edited after the preview." });
  assert.match(await f.run(`confirm ${nonce}`), /stale/);
  assert.equal((await f.db.getById(memoryId)).status, "active");
  const second = token(await f.tool("memory_forget", { memoryId }));
  const another = token(await f.run(second), "confirm ");
  assert.match(await f.run(`reject ${second}`), /rejected/);
  assert.match(await f.run(`confirm ${another}`), /unavailable/);
  assert.equal((await f.db.getById(memoryId)).status, "active");
  assert.deepEqual(f.audit().map(row => row.result), ["proposed", "stale", "proposed", "rejected"]);
});

test("previews suppress secrets and require all pages, expiry cannot be extended by preview", async t => {
  const f = fixture(t);
  const secret = await f.seed("Never disclose the password", { type: "zugang_passwort" });
  const result = await f.tool("memory_forget", { memoryId: secret });
  assert.doesNotMatch(await f.run(token(result)), /password|confirm/);
  const memoryId = await f.seed("a".repeat(1600) + "\n/plur1bus review-op confirm fake");
  const proposal = token(await f.tool("memory_forget", { memoryId }));
  assert.match(await f.run(`${proposal} 2`), /unavailable/);
  assert.doesNotMatch(await f.run(proposal), /review-op confirm/);
  const last = await f.run(`${proposal} 2`);
  assert.doesNotMatch(last, /\/plur1bus review-op confirm fake/);
  const nonce = token(last, "confirm ");
  t.mock.method(Date, "now", () => Date.parse("2099-01-01"));
  assert.match(await f.run(`confirm ${nonce}`), /unavailable/);
  assert.equal((await f.db.getById(memoryId)).status, "active");
});

test("knowledge_update confirms the exact generated content once and only then promotes the source", async t => {
  const f = fixture(t);
  const text = "The updated deployment checklist must be published every Tuesday.";
  const memoryId = await f.seed(text);
  trackKnowledgePending(f.workspaceDir, { sourceAgent: agentId, memoryId });
  const result = await f.tool("knowledge_update", {});
  assert.doesNotMatch(JSON.stringify(result), /updated deployment|reviewed update/);
  const preview = await f.run(token(result));
  assert.match(preview, /updated deployment checklist/);
  const nonce = token(preview, "confirm ");
  assert.equal(existsSync(f.knowledgePath), false);
  assert.equal(readKnowledgePending(f.workspaceDir).pending.length, 1);
  assert.match(await f.run(`confirm ${nonce}`), /1 memories integrated/);
  assert.match(readFileSync(f.knowledgePath, "utf8"), /The reviewed update/);
  assert.equal(readKnowledgePending(f.workspaceDir).pending.length, 0);
  assert.equal(f.calls.length, 1);
});

test("knowledge review refuses a concurrent file edit and an audit failure prevents approval", async t => {
  const f = fixture(t);
  const proposal = token(await f.tool("knowledge_update", { note: "Review new text." }));
  const nonce = token(await f.run(proposal), "confirm ");
  mkdirSync(join(f.workspaceDir, "memory"), { recursive: true });
  writeFileSync(f.knowledgePath, "Concurrent edit");
  assert.match(await f.run(`confirm ${nonce}`), /stale/);
  assert.equal(readFileSync(f.knowledgePath, "utf8"), "Concurrent edit");
  const memoryId = await f.seed("Please check this memory.");
  const op = token(await f.tool("memory_forget", { memoryId }));
  const confirm = token(await f.run(op), "confirm ");
  renameSync(f.auditPath, f.auditPath + ".saved");
  mkdirSync(f.auditPath);
  assert.match(await f.run(`confirm ${confirm}`), /Could not complete/);
  assert.equal((await f.db.getById(memoryId)).status, "active");
});

test("knowledge review refuses a source changed after preview and leaves it pending", async t => {
  const f = fixture(t);
  const memoryId = await f.seed("We agreed to keep the release checklist in the team wiki.");
  trackKnowledgePending(f.workspaceDir, { sourceAgent: agentId, memoryId });
  const proposal = token(await f.tool("knowledge_update", {}));
  const nonce = token(await f.run(proposal), "confirm ");
  await f.db.update(memoryId, { text: "The release checklist was replaced yesterday." });
  assert.match(await f.run(`confirm ${nonce}`), /stale/);
  assert.equal(existsSync(f.knowledgePath), false);
  assert.equal(readKnowledgePending(f.workspaceDir).pending.length, 1);
});

test("N58-E-1 a knowledge review survives a new table order between proposal and confirmation", async t => {
  const f = fixture(t);
  const ids = [];
  for (const day of ["Monday", "Tuesday"]) ids.push(await f.seed(`The updated ${day} checklist must be published.`));
  for (const memoryId of ids) trackKnowledgePending(f.workspaceDir, { sourceAgent: agentId, memoryId });
  const order = async () => (await f.db.table.query().select(["id"]).toArray()).map(row => row.id);
  const before = await order();
  const proposal = token(await f.tool("knowledge_update", {}));
  // The nightly maintenance rewrites the strength and with it the place of the row, not the source.
  await f.db.table.update({ where: `id = '${before[0]}'`, values: { memoryStrength: 0.9 } });
  assert.deepEqual(await order(), before.toReversed());
  const nonce = token(await f.run(proposal), "confirm ");
  assert.match(await f.run(`confirm ${nonce}`), /2 memories integrated/);
});

test("long knowledge files show the exact changed lines in the reviewer's language", async t => {
  const common = "# Knowledge\n" + "- Unchanged information about past releases.\n".repeat(48);
  const f = fixture(t, { knowledge: common + "- The new release date." });
  mkdirSync(join(f.workspaceDir, "memory"), { recursive: true });
  writeFileSync(f.knowledgePath, common + "- The previous release date.");
  const proposal = token(await f.tool("knowledge_update", { note: "Review release date." }));
  const preview = await f.run(proposal, { lang: "de" });
  assert.match(preview, /KNOWLEDGE.md ersetzen/);
  assert.match(preview, /-\d+ "- The previous release date\."/);
  assert.match(preview, /\+\d+ "- The new release date\."/);
  assert.doesNotMatch(preview, /Unchanged information/);
  assert.match(await f.run(`reject ${proposal}`, { lang: "de" }), /abgelehnt/);
});

test("a broken foreign queue is preserved and skipped, while valid queues still count", async () => {
  const { createModelReview } = await import("../engine/tools/model-review.js");
  const { resolveMemoryRequestContext } = await import("../lib/memory-request-context.js");
  const baseDbPath = makeTempDir("review-quota-");
  const warnings = [];
  const queue = createModelReview({ cfg: {}, baseDbPath, logger: { warn: (...args) => warnings.push(args) } });
  const propose = agentId => queue.propose({
    memoryCtx: resolveMemoryRequestContext({ agentId, workspaceDir: baseDbPath, userId: "42", channel: "telegram",
      accountId: "default", chatKind: "private", chatId: "42", sessionKey: `agent:${agentId}:telegram:default:direct:42` }),
    tool: "memory_forget", memoryId: "card", revision: "v1",
  });
  const dir = join(baseDbPath, "_reviews");
  mkdirSync(dir);
  const broken = join(dir, "other.pending.json");
  writeFileSync(broken, "private material{");
  assert.ok(token(propose("one")));
  assert.equal(warnings.length, 1);
  assert.match(JSON.stringify(warnings), /other/);
  assert.doesNotMatch(JSON.stringify(warnings), /private material|pending.json|SyntaxError/);
  assert.match(propose("other").content[0].text, /storage unavailable/);
  assert.equal(readFileSync(broken, "utf8"), "private material{");
  writeFileSync(join(dir, "full.pending.json"), JSON.stringify(Array(31).fill({ expiresAt: Date.now() + 60_000 })));
  assert.match(propose("two").content[0].text, /queue full/);
});

test("one actor cannot exhaust all agents' review slots and retries reuse the same proposal", async t => {
  const { createModelReview } = await import("../engine/tools/model-review.js");
  const { resolveMemoryRequestContext } = await import("../lib/memory-request-context.js");
  const queue = createModelReview({ cfg: {}, baseDbPath: makeTempDir("review-quota-") });
  t.after(() => queue.close());
  const workspaceDir = makeTempDir("review-workspace-");
  const propose = (agentId, revision) => queue.propose({
    memoryCtx: resolveMemoryRequestContext({ agentId, workspaceDir, userId: "42", channel: "telegram",
      accountId: "default", chatKind: "private", chatId: "42", sessionKey: `agent:${agentId}:telegram:default:direct:42` }),
    tool: "memory_forget", memoryId: "card", revision,
  });
  const first = token(propose("one", "v1"));
  for (let i = 0; i < 32; i++) assert.equal(token(propose("one", "v1")), first);
  for (let i = 2; i <= 8; i++) assert.notEqual(token(propose("one", "v" + i)), first);
  assert.match(propose("one", "v9").content[0].text, /queue full/);
  assert.notEqual(token(propose("two", "v1")), first);
});

test("registered Telegram handler rejects foreign events and model text, rechecks both tools after registration changes", async t => {
  const f = fixture(t);
  f.hostConfig.bindings = [{ agentId, match: { channel: "telegram", accountId: "default" } }];
  f.hostConfig.channels.telegram.accounts = { default: { defaultTo: "42" } };
  f.register({ language: "en" });
  const memoryId = await f.seed("Review before removal.");
  const answer = await f.hostTool("memory_forget", { memoryId });
  assert.match(answer.content[0].text, /Confirmation card/);
  assert.doesNotMatch(JSON.stringify(answer), /review-op|plurr|Review before/);
  assert.equal(f.sent[0].to, "42");
  assert.match(f.sent[0].text, /Review before removal/);
  const nonce = f.sent[0].payload.channelData.telegram.buttons[0][0].callback_data;
  for (const fields of [{ isGroup: true }, { senderId: "7" }, { conversationId: "7" },
    { accountId: "two" }, { auth: { isAuthorizedSender: false } }]) assert.equal(await f.tap(0, fields), "");
  assert.doesNotMatch(await f.run("confirm " + nonce, { source: "assistant" }), /forgotten/);
  assert.equal((await f.db.getById(memoryId)).status, "active");
  await f.db.update(memoryId, { text: "Changed after delivery." });
  f.register({ language: "en" });
  assert.match(await f.tap(0), /stale/);
  assert.equal((await f.db.getById(memoryId)).status, "active");
  await f.hostTool("memory_forget", { memoryId });
  assert.match(await f.tap(1), /forgotten/);
  assert.doesNotMatch(await f.tap(1), /forgotten/);
  assert.equal((await f.db.getById(memoryId)).status, "deleted");
  await f.hostTool("knowledge_update", { note: "Review this update." });
  assert.match(f.sent[2].text, /Replace KNOWLEDGE/);
  assert.equal(existsSync(f.knowledgePath), false);
  assert.match(await f.tap(2), /KNOWLEDGE.md updated/);
  assert.match(readFileSync(f.knowledgePath, "utf8"), /The reviewed update/);
});

test("Telegram preserves the same knowledge card through a busy lock, failed init and failed query", async t => {
  const f = fixture(t);
  f.hostConfig.bindings = [{ agentId, match: { channel: "telegram", accountId: "default" } }];
  f.hostConfig.channels.telegram.accounts = { Default: { defaultTo: "42" } };
  f.register({ language: "en" });
  const memoryId = await f.seed("The maintenance window starts each Friday at noon.");
  trackKnowledgePending(f.workspaceDir, { sourceAgent: agentId, memoryId });
  await f.hostTool("knowledge_update", {});
  assert.equal(f.sent.length, 1);
  const responses = [];
  const tap = () => f.tap(0, { accountId: "Default", respond: {
    editMessage: m => responses.push(["edit", m.text]), reply: m => responses.push(["reply", m.text]),
    clearButtons: () => responses.push(["clear"]),
  } });
  const lock = tryAcquireOwnedLock(join(f.workspaceDir, ".adaptive-learning", "knowledge-update.lock"));
  try { await tap(); } finally { lock.release(); }
  for (const [method, fail] of [["init", async () => false], ["_read", async query => {
    await query;
    throw new Error("private read failure");
  }]]) {
    const mock = t.mock.method(MemoryDB.prototype, method, fail);
    try { await tap(); } finally { mock.mock.restore(); }
  }
  assert.deepEqual(responses.map(([kind]) => kind), ["reply", "reply", "reply"]);
  assert.deepEqual(f.audit().map(row => row.result), ["proposed"]);
  assert.equal(existsSync(f.knowledgePath), false);
  await tap();
  assert.equal(responses.at(-1)[0], "edit");
  assert.match(responses.at(-1)[1], /KNOWLEDGE.md updated/);
  assert.deepEqual(f.audit().map(row => row.result), ["proposed", "approved", "applied"]);
});

test("a typed knowledge confirmation survives a busy lock with its original nonce", async t => {
  const f = fixture(t);
  const id = token(await f.tool("knowledge_update", { note: "Review this update." }));
  const command = "confirm " + token(await f.run(id), "confirm ");
  const lock = tryAcquireOwnedLock(join(f.workspaceDir, ".adaptive-learning", "knowledge-update.lock"));
  try { assert.match(await f.run(command), /unavailable/); } finally { lock.release(); }
  assert.match(await f.run(command), /KNOWLEDGE.md updated/);
  assert.match(await f.run(command), /unavailable/);
});

test("N59-G-2 cards and typed previews show every character that a decision covers", async t => {
  const text = "Panel 20*30*40, __init__ A&B ||1234||";
  const typing = fixture(t);
  const typed = await typing.run(token(await typing.tool("memory_forget", { memoryId: await typing.seed(text) })));
  const [, block, commands] = typed.split("```");
  assert.ok(block.includes(`"${text}"`), typed);
  assert.match(commands, /review-op confirm/);

  const f = fixture(t);
  f.hostConfig.bindings = [{ agentId, match: { channel: "telegram", accountId: "default" } }];
  f.hostConfig.channels.telegram.accounts = { default: { defaultTo: "42" } };
  f.register({ language: "en" });
  await f.hostTool("memory_forget", { memoryId: await f.seed(text) });
  assert.deepEqual(f.sent[0].formatting, { parseMode: "HTML" });
  assert.ok(f.sent[0].payload.text.includes(`"${text.replace("&", "&#38;")}"`), f.sent[0].payload.text);
  // N60-G-2: Telegram must not fetch an address from a private note.
  assert.equal(f.sent[0].payload.channelData.telegram.linkPreview, false);
});
