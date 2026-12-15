import { it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createReviewButtons } from "../engine/commands/review-buttons.js";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { runMemoryCompaction } from "../lib/jobs/memory-compaction.js";
import { isDestructiveAction } from "../lib/command-origin.js";
import { isAuthorized } from "../lib/security.js";
import { appendTombstoneToRegistry, buildTombstone } from "../lib/tombstone.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { prepareWin32SharedBase } from "./helpers/win32-shared-owner.js";
import { resetProcessSingleton } from "../lib/process-singleton.js";

const MERGED = "The nightly export starts at midnight UTC.";
const NOW = Date.now();
const parseId = text => text.match(/^([a-f0-9]{24}) ·/m)?.[1];
const audit = ctx => JSON.parse(readFileSync(join(ctx.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8"));
const accept = text => text.match(/merges accept ([a-f0-9-]{36})/)?.[1];

async function fixture(t, { scope = "agent-private", same = false, disjoint = false, daily = false,
  extra = {}, second = {}, blocked = false, mergedText = MERGED } = {}) {
  const baseDbPath = join(makeTempDir("merge-review-"), "db");
  t.after(() => resetProcessSingleton("plur1bus.merge-review.v1"));
  const workspaceDir = makeTempDir("merge-chat-");
  const owner = { isAuthorizedSender: true,
    agentId: "agent-a", channel: "telegram", accountId: "one", sessionKey: "agent:agent-a:telegram:direct:u1",
    chatId: "u1", userId: "u1", chatKind: "private", conversationPrincipal: "verified-dm", workspaceDir,
  };
  const memoryCtx = resolveMemoryRequestContext(owner);
  const partition = buildRemPartitions(memoryCtx).find(p => p.scope === scope);
  const db = new MemoryDB(join(baseDbPath, "agent-a"), 2);
  t.after(() => db.shutdown());
  const row = {
    sourceMessageRole: "user", text: "The nightly export", summary: "Export", vector: [1, 0], category: "fact",
    agentId: owner.agentId, storedBy: owner.agentId, scope, workspaceId: partition.workspaceIdentity,
    workspaceKey: partition.workspaceIdentity, ownerUserId: partition.ownerUserId, status: "active",
    epistemicStatus: "trusted", epistemicStatusUpdatedAt: NOW - 5000, ...extra,
  };
  const a = { ...row, id: randomUUID(), createdAt: NOW, validFrom: 10, validUntil: 20 };
  const b = { ...row, id: randomUUID(), text: same ? row.text : row.text + " starts at midnight", createdAt: NOW - 1000,
    validFrom: disjoint ? 25 : 15, validUntil: 30, ...second };
  await db.store(a);
  await db.store(b);
  const createOwnerBoundNeoStore = p => ({ aclBindings: p, paths: { workspaceDir: join(baseDbPath, "neo", p.key) } });
  const neoStore = createOwnerBoundNeoStore(partition);
  const outputDir = scope === "workspace" ? workspaceDir : neoStore.paths.workspaceDir;
  const logger = { warn() {}, info() {} };
  const opts = {
    requestContext: memoryCtx, aclPartition: partition, workspaceDir, logger, neoStore,
    callLlm: async () => JSON.stringify({ merge: true, reason: "same event", mergedText }),
  };
  const newProposalIds = new Set();
  opts.newProposalIds = newProposalIds;
  const result = daily
    ? (await runConsolidation(db, owner.agentId, { ...opts, compactionLlmCfg: {} })).compaction
    : await runMemoryCompaction(db, {
      ...opts, autoApply: false, llmCfg: {}, proposalSink: { outputDir, aclBindings: partition },
    });
  if (blocked) {
    assert.equal(result.planned, 0, JSON.stringify(result));
    assert.equal(await db.table.countRows("status = 'active'"), 2);
    return;
  }
  assert.equal(result.proposalsPersisted, 1, JSON.stringify(result));
  const journal = join(outputDir, ".adaptive-learning", "merge-proposals.jsonl");
  const entry = JSON.parse(readFileSync(journal, "utf8"));
  let reads = 0;
  const withDb = async (arg, fn) => { reads++; return fn(db); };
  const cfg = { security: { allowedUserIds: ["u1", "u2"] } };
  const ctx = {
    host: { logger }, cfg, baseDbPath, knownPlur1busActions: new Set(["curation"]), obsidianActionNames: new Set(),
    checkArgsLength: () => null, parsePlur1busArgs: c => c.args.split(" "), isDestructiveAction,
    resolveCommandLocale: () => ({ lang: "en" }), resolveDenialLocale: () => ({ lang: "en" }),
    workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    checkAuth: (c, opts) => isAuthorized(c, cfg, opts).authorized ? null : { text: "unauthorized" },
    resolveRegisteredMemoryContext: c => resolveMemoryRequestContext(c),
    pool: { withDb }, sharedMemoryPool: { withWorkspaceDb: withDb, withUserDb: withDb },
    createPartitionScopedDb: raw => raw, createOwnerBoundNeoStore, embeddings: { embed: async () => [0, 1] },
  };
  const runner = createPlur1busCommandRunner(ctx);
  const command = async (args = "list", overrides = {}, opts = {}) =>
    (await runner({ ...owner, ...overrides, args: "curation merges " + args }, [], opts)).text;
  return { newProposalIds, a, b, db, ctx, memoryCtx, journal, entry, outputDir, command, opts, reads: () => reads };
}

it("daily private proposals become reviewable, then a confirmed merge creates one replacement before archiving both sources", async t => {
  const { command, a, b, db, ctx, journal, memoryCtx, outputDir } = await fixture(t, { daily: true });
  let invalidations = 0;
  ctx.runtimeScheduler = { invalidateRecallCache() { invalidations++; } };
  assert.equal(existsSync(join(memoryCtx.workspaceDir, ".adaptive-learning", "merge-proposals.jsonl")), false);
  appendFileSync(journal, "bad line\n" + readFileSync(journal, "utf8"));
  const list = await command();
  const id = parseId(list);
  assert.ok(id, list);
  assert.equal(list.match(/[a-f0-9]{24} ·/g).length, 1);
  assert.doesNotMatch(list, /nightly/);
  assert.doesNotMatch(await command("accept " + id), /^Accepted/);
  const preview = await command("preview " + id);
  assert.equal(preview.match(/ · User · /g)?.length, 2);
  for (const value of [a.text, b.text, MERGED]) assert.ok(preview.includes(value), preview);
  const nonce = accept(preview);
  assert.ok(nonce, preview);
  assert.equal(await db.table.countRows(), 2);
  const second = accept(await command("preview " + id));
  assert.doesNotMatch(await command("accept " + nonce, { userId: "u2" }), /^Accepted/);
  assert.doesNotMatch(await command("accept " + nonce, { agentId: "agent-b" }), /^Accepted/);
  assert.doesNotMatch(await command("accept " + nonce, { conversationPrincipal: "other-dm" }), /^Accepted/);
  assert.equal(invalidations, 0);
  const decisions = await Promise.all([command("accept " + nonce), command("accept " + second)]);
  assert.equal(invalidations, 1);
  assert.equal(decisions.filter(reply => reply.startsWith("Accepted.")).length, 1, JSON.stringify(decisions));
  assert.equal((await db.getById(a.id)).status, "archived");
  assert.equal((await db.getById(b.id)).status, "archived");
  const active = await db.table.query().where("status = 'active'").toArray();
  assert.equal(active.length, 1);
  assert.equal(active[0].text, MERGED);
  const event = audit(ctx);
  assert.equal(event.event, "compaction.review");
  assert.equal(event.actorPrincipal, memoryCtx.userPrincipal);
  assert.deepEqual(event.sourceIds, [a.id, b.id]);
  assert.equal(event.mergedId, active[0].id);
  assert.equal(event.result, "applied");
  assert.doesNotMatch(JSON.stringify(event), /nightly/);
  assert.equal(Number(active[0].validFrom), 10);
  assert.equal(Number(active[0].validUntil), 30);
  assert.deepEqual(Array.from(active[0].vector), [0, 1]);
  assert.equal(active[0].sourceMessageRole, "");
  assert.deepEqual(JSON.parse(active[0].mergedFrom), [a.id, b.id]);
  const aliases = readFileSync(join(outputDir, ".adaptive-learning", "memory-aliases.jsonl"), "utf8");
  assert.equal(aliases.trim().split("\n").length, 2);
  const receipt = readFileSync(join(outputDir, "merge-reviews", id + ".jsonl"), "utf8");
  assert.match(receipt, /accepted/);
  assert.doesNotMatch(receipt, /nightly/);
  assert.doesNotMatch(await command("accept " + nonce), /^Accepted/);
  resetProcessSingleton("plur1bus.merge-review.v1");
  assert.match(await command(), /No pending/);
});

it("explicit rejection takes the proposal out of circulation even when an approval token exists", async t => {
  const { command, a, b, db, journal } = await fixture(t, { scope: "user" });
  const id = parseId(await command());
  assert.ok(id);
  assert.match(await command("list", { userId: "u2" }), /No pending/);
  const nonce = accept(await command("preview " + id));
  assert.match(await command("reject " + id), /^Rejected/);
  appendFileSync(journal, readFileSync(journal, "utf8"));
  assert.doesNotMatch(await command("accept " + nonce), /^Accepted/);
  assert.match(await command(), /No pending/);
  assert.equal((await db.getById(a.id)).status, "active");
  assert.equal((await db.getById(b.id)).status, "active");
});

it("shared workspace proposals remain agent-scoped, a confirmed duplicate aliases and archives only the older card", async t => {
  const { command, a, b, db, reads, ctx } = await fixture(t, { scope: "workspace", same: true });
  const id = parseId(await command());
  assert.ok(id);
  assert.match(await command("list", { agentId: "agent-b" }), /No pending/);
  const op = "preview " + id;
  for (const ctx of [{ userId: "intruder" }, { origin: "system" }, { background: true }, { chatKind: "group" },
    { channel: "cron" }, { conversationPrincipal: "" }, { isAuthorizedSender: false }]) {
    assert.doesNotMatch(await command(op, ctx), /nightly|merges accept/);
  }
  assert.doesNotMatch(await command(op, {}, { agentContext: { origin: "subagent", background: false } }), /nightly|merges accept/);
  assert.equal(reads(), 0);
  const preview = await command(op);
  assert.match(preview, /Archive duplicate/);
  assert.match(await command("accept " + accept(preview)), /^Accepted/);
  assert.equal((await db.getById(a.id)).status, "active");
  assert.equal((await db.getById(b.id)).status, "archived");
  assert.equal(audit(ctx).action, "delete");
  assert.equal(audit(ctx).scope, "workspace");
  assert.deepEqual(audit(ctx).sourceIds, [b.id, a.id]);
  assert.equal(await db.table.countRows(), 2);
});

it("disjoint historical facts can only be acknowledged, never merged or archived", async t => {
  const { command, db, newProposalIds } = await fixture(t, { disjoint: true });
  assert.equal(newProposalIds.size, 0);
  const preview = await command("preview " + parseId(await command()));
  assert.match(preview, /keep both/);
  assert.doesNotMatch(preview, /New memory/);
  assert.match(await command("accept " + accept(preview)), /^Accepted/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
});

it("a changed validity window, a protected source or a substituted proposal is never applied", async t => {
  const { command, a, db, entry, journal } = await fixture(t);
  const id = parseId(await command());
  const nonce = accept(await command("preview " + id));
  entry.actions[0].mergedText = "unexpected replacement";
  writeFileSync(journal, JSON.stringify(entry) + "\n");
  assert.doesNotMatch(await command("accept " + nonce), /^Accepted/);
  assert.equal(await db.table.countRows(), 2);
  const newId = parseId(await command());
  const token = accept(await command("preview " + newId));
  await db.table.update({ where: "id = '" + a.id + "'", values: { validFrom: 9 } });
  assert.doesNotMatch(await command("accept " + token), /^Accepted/);
  assert.doesNotMatch(await command("preview " + newId), /nightly|merges accept/);
  await db.table.update({ where: "id = '" + a.id + "'", values: { validFrom: 10, neverForget: 1 } });
  assert.doesNotMatch(await command("preview " + newId), /nightly|merges accept/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
});

it("rechecks current evidence after embedding and before the replacement write", async t => {
  const { command, b, db, ctx } = await fixture(t);
  const nonce = accept(await command("preview " + parseId(await command())));
  ctx.embeddings.embed = async () => {
    await db.table.update({ where: "id = '" + b.id + "'", values: { type: "person", confirmed: false } });
    return [0, 1];
  };
  assert.doesNotMatch(await command("accept " + nonce), /^Accepted/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
  assert.equal(await db.table.countRows(), 2);
});

it("tombstones prevent resurrecting forgotten content, preserving both originals and emitting no aliases", async t => {
  const { command, a, db, ctx, outputDir } = await fixture(t);
  const nonce = accept(await command("preview " + parseId(await command())));
  const tombstone = buildTombstone({ card: { ...a, text: MERGED }, agentId: a.agentId, actor: "user", sourceOp: "forget" });
  appendTombstoneToRegistry(ctx.baseDbPath, a.agentId, { ...tombstone, status: "committed" });
  let embeds = 0;
  ctx.embeddings.embed = async () => { embeds++; return [0, 1]; };
  assert.doesNotMatch(await command("accept " + nonce), /^Accepted/);
  assert.equal(embeds, 0);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
  assert.equal(await db.table.countRows(), 2);
  assert.equal(existsSync(join(outputDir, ".adaptive-learning", "memory-aliases.jsonl")), false);
});

it("withholds credentials and keeps long previews bound to the last page", async t => {
  const secret = await fixture(t, { extra: { type: "zugang_passwort", confirmed: true } });
  assert.equal(secret.entry.actions[0].type, "mark_redundant");
  assert.equal(secret.entry.actions[0].mergedText, undefined);
  assert.doesNotMatch(await secret.command("preview " + parseId(await secret.command())), /nightly|merges accept/);
  const { command } = await fixture(t, { mergedText: MERGED + "x".repeat(1650) });
  const first = await command("preview " + parseId(await command()));
  assert.doesNotMatch(first, /merges accept/);
  const next = first.match(/merges more ([0-9a-f-]{36})/)?.[1];
  assert.ok(next, first);
  assert.doesNotMatch(await command("accept " + next), /^Accepted/);
  const last = await command("more " + next);
  assert.ok(accept(last), last);
  assert.doesNotMatch(await command("more " + next), /merges accept/);
});

it("old snapshots can be reviewed and failures to save a replacement leave the originals and aliases untouched", async t => {
  const { command, db, journal, entry, outputDir } = await fixture(t);
  for (const row of entry.actions[0].expectedRows) {
    delete row.evidenceHash;
    row.epistemicStatusUpdatedAt = Number(row.epistemicStatusUpdatedAt);
  }
  writeFileSync(journal, JSON.stringify(entry) + "\n");
  const preview = await command("preview " + parseId(await command()));
  assert.ok(accept(preview), preview);
  let attempts = 0;
  db.store = async () => { attempts++; throw new Error("write unavailable"); };
  assert.match(await command("accept " + accept(preview)), /Could not apply/);
  assert.equal(attempts, 1);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
  assert.equal(existsSync(join(outputDir, ".adaptive-learning", "memory-aliases.jsonl")), false);
});

it("tokens expire and do not cross storage generations", async t => {
  const { command, ctx, db } = await fixture(t, { same: true });
  const token = accept(await command("preview " + parseId(await command())));
  assert.ok(token);
  ctx.cfg.reembedding = { activeGeneration: "other" };
  assert.doesNotMatch(await command("accept " + token), /^Accepted/);
  delete ctx.cfg.reembedding;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 11 * 60_000);
  assert.doesNotMatch(await command("accept " + token), /^Accepted/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
});

it("requires a verified replacement before archiving the sources", async t => {
  const { command, db, outputDir } = await fixture(t);
  const token = accept(await command("preview " + parseId(await command())));
  db.store = async () => {}; // A successful call alone does not prove a durable write.
  assert.match(await command("accept " + token), /Could not apply/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
  assert.equal(existsSync(join(outputDir, ".adaptive-learning", "memory-aliases.jsonl")), false);
});

for (const buttons of [false, true]) it("registered daily proposals confirm under the scoped DB guard, buttons=" + buttons, async t => {
  const sent = [];
  const handlers = new Map();
  const peer = buttons ? "42" : "owner";
  const { default: plugin } = await import("../index.js");
  const baseDbPath = prepareWin32SharedBase(makeTempDir("merge-host-db-"));
  const workspaceDir = makeTempDir("merge-host-ws-");
  const commands = [];
  const stops = [];
  const agentId = "agent-a";
  const db = new MemoryDB(join(baseDbPath, agentId), 384);
  const row = { sourceMessageRole: "user", text: "Duplicate report", vector: Array(384).fill(0.05), agentId, storedBy: agentId, scope: "agent-private" };
  await db.store({ ...row, id: randomUUID(), createdAt: NOW });
  await db.store({ ...row, id: randomUUID(), createdAt: NOW - 1000 });
  await db.shutdown();
  const routing = {
    parseAgentSessionKey(key) {
      const match = /^agent:([^:]+):(.+)$/.exec(key);
      return match ? { agentId: match[1], rest: match[2] } : null;
    },
    parseThreadSessionSuffix: key => ({ baseSessionKey: key, threadId: "" }),
    normalizeOptionalAccountId: key => key?.toLowerCase(),
    normalizeMessageChannel: key => key?.toLowerCase(),
  };
  plugin.register({
    config: {
      bindings: [{ agentId, match: { channel: "telegram", accountId: "default" } }],
      channels: { telegram: { accounts: { default: { defaultTo: "42" } } } },
    },
    registerInteractiveHandler({ channel, namespace, handler }) {
      // The gateway keeps the first registration for each channel and namespace.
      if (channel === "telegram" && !handlers.has(namespace)) handlers.set(namespace, handler);
    },
    pluginConfig: {
      review: { mergePush: buttons },
      baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      merging: { enabled: false }, neo: { enabled: false }, autoCapture: false, autoRecall: false,
      obsidianBridge: { enabled: false }, security: { allowedUserIds: [peer] },
    },
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    runtime: { agent: { resolveAgentWorkspaceDir: async () => workspaceDir },
      channel: { outbound: { loadAdapter: async () => ({ sendPayload: async msg => sent.push(msg) }) } } },
    resolvePath: path => path, registerCommand: c => commands.push(c),
    registerTool() {}, registerService() {}, on(event, fn) { if (event === "gateway_stop") stops.push(fn); },
  }, { importRouting: async () => routing });
  t.after(async () => { for (const fn of stops) await fn(); });
  const { handler } = commands.find(c => c.name === "plur1bus");
  const command = async args => (await handler({
    agentId, senderId: peer, channel: "telegram", accountId: "default", isAuthorizedSender: true,
    sessionKey: "agent:agent-a:telegram:direct:" + peer, from: "telegram:direct:" + peer, to: "telegram:direct:" + peer,
    getCurrentConversationBinding: () => null, args: "curation merges " + args,
  })).text;
  const run = await handler({ agentId, channel: "cron", args: "internal consolidate-daily" });
  const list = await command("list");
  const id = parseId(list);
  assert.ok(id, JSON.stringify({ run, list }));
  const preview = await command("preview " + id);
  assert.match(preview, /Duplicate report/);
  assert.equal(sent.length, buttons ? 1 : 0);
  let reply;
  if (buttons) {
    assert.match(sent[0].text, /Duplicate report/);
    const data = sent[0].payload.channelData.telegram.buttons[0][0].callback_data;
    const [namespace, ...parts] = data.split(":");
    const payload = parts.join(":");
    assert.equal(namespace, "plurr");
    const click = handlers.get(namespace);
    const reminder = handlers.get("plurq");
    assert.equal(typeof reminder, "function");
    assert.notEqual(click, reminder);
    assert.deepEqual(await reminder({ callback: { payload } }), { handled: false });
    // Old reminder buttons use plurr, too. Even a well-formed old callback
    // must reach reminder authorization, never a review action.
    const ref = Buffer.from(randomUUID().replaceAll("-", ""), "hex").toString("base64url");
    for (const code of ["y", "n", "h", "t"]) {
      const event = { isGroup: true, callback: { payload: code + ":" + agentId + ":" + ref } };
      assert.deepEqual(await click(event), { handled: true });
      assert.deepEqual(await reminder(event), { handled: true });
    }
    assert.deepEqual(await click({ callback: { payload: "n:bad" } }), { handled: false });
    await click({ auth: { isAuthorizedSender: true }, isGroup: false, senderId: peer, conversationId: peer,
      accountId: "default", callback: { payload }, respond: { editMessage: async m => { reply = m.text; } } });
  } else reply = await command("accept " + accept(preview));
  assert.match(reply, /Accepted|Angenommen/);
  assert.doesNotMatch(await command("list"), new RegExp(id));
});

const dm = { sessionKey: "agent:agent-a:telegram:one:direct:u1", origin: "dm", sensitivity: "confidential" };
const group = { sessionKey: "agent:agent-a:telegram:one:group:-100", origin: "group", sensitivity: "banal" };
for (const [label, other] of Object.entries({
  group, missing: { sessionKey: "" }, peer: { sessionKey: dm.sessionKey + "2" }, origin: { origin: "group" },
})) {
  it("compaction refuses mixed chat bindings before proposing a merge: " + label, async t => {
    await fixture(t, { extra: { ...dm, ...other }, second: dm, blocked: true });
  });
}

it("a legacy proposal cannot be accepted after the private target becomes a group row", async t => {
  const { command, db, a, entry, journal } = await fixture(t, { extra: dm });
  for (const row of entry.actions[0].expectedRows) delete row.contextHash;
  writeFileSync(journal, JSON.stringify(entry) + "\n");
  const id = parseId(await command());
  const nonce = accept(await command("preview " + id));
  assert.ok(nonce);
  await db.table.update({ where: "id = '" + a.id + "'", values: group });
  assert.doesNotMatch(await command("accept " + nonce), /^Accepted/);
  assert.doesNotMatch(await command("preview " + id), /merges accept/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
});

it("threads of one DM share a chat and the stricter sensitivity survives the review", async t => {
  const { command, db } = await fixture(t, { extra: { ...dm, sensitivity: "personal" },
    second: { ...dm, sessionKey: dm.sessionKey + ":thread:7" } });
  const preview = await command("preview " + parseId(await command()));
  assert.match(preview, /direct · personal/);
  assert.match(preview, /direct · confidential/);
  assert.match(await command("accept " + accept(preview)), /^Accepted/);
  const [active] = await db.table.query().where("status = 'active'").toArray();
  assert.equal(active.sensitivity, "confidential");
  assert.equal(active.sessionKey, dm.sessionKey);
});

it("nightly compaction writes each proposal once across multiple runs and retains changed results", async t => {
  const { db, opts, journal, command } = await fixture(t, { daily: true });
  const rerun = async () => (await runConsolidation(db, "agent-a", { ...opts, compactionLlmCfg: {} })).compaction;
  const first = readFileSync(journal, "utf8");
  const repeat = await rerun();
  assert.equal(repeat.proposalsPersisted, 0);
  assert.equal(repeat.errors, 0);
  assert.match(await command("reject " + parseId(await command())), /^Rejected/);
  assert.equal((await rerun()).proposalsPersisted, 0);
  assert.equal(readFileSync(journal, "utf8"), first);
  opts.callLlm = async () => JSON.stringify({ merge: true, mergedText: MERGED + " Revised." });
  assert.equal((await rerun()).proposalsPersisted, 1);
  assert.equal(readFileSync(journal, "utf8").trim().split("\n").length, 2);
});

it("similar wording alone is advisory and does not establish a contradiction", async t => {
  const { entry, command, db } = await fixture(t, { second: { text: "Exports run every night." } });
  assert.equal(entry.actions[0].type, "mark_redundant");
  assert.equal(entry.actions[0].reason, "semantic_similarity");
  const preview = await command("preview " + parseId(await command()));
  assert.match(preview, /Record similarity, keep both/);
  assert.match(await command("accept " + accept(preview)), /^Accepted/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
});

it("a pushed merge reveals both sources and exact output, then uses the normal audit and receipt", async t => {
  const { ctx, command, a, b, memoryCtx, db, outputDir } = await fixture(t, { daily: true });
  const id = parseId(await command());
  let card;
  ctx.host.capabilities = { reviewTransport: { owner: async () => ({ memoryCtx, send: m => { card = m; } }) } };
  await createReviewButtons(ctx).pushMerges(memoryCtx.agentId, new Set([id]));
  for (const text of [a.text, b.text, MERGED]) assert.ok(card.text.includes(JSON.stringify(text)));
  assert.doesNotMatch(card.text, /merges accept/);
  const payload = card.buttons[0][0].callback_data.slice(6);
  resetProcessSingleton("plur1bus.merge-review.v1");
  const reply = await createReviewButtons(ctx).click({
    payload, senderId: memoryCtx.userId, chatId: memoryCtx.chatId, accountId: memoryCtx.accountId,
  });
  assert.match(reply.text, /Angenommen/);
  assert.equal((await db.getById(a.id)).status, "archived");
  assert.equal((await db.getById(b.id)).status, "archived");
  assert.equal((await db.getById(audit(ctx).mergedId)).text, MERGED);
  assert.match(readFileSync(join(outputDir, "merge-reviews", id + ".jsonl"), "utf8"), /accepted/);
});

it("expiry while preparing a merge prevents the first write and a repeat on the following run", async t => {
  const { ctx, command, entry, db, opts, journal } = await fixture(t, { daily: true });
  const id = parseId(await command());
  const nonce = accept(await command("preview " + id));
  const before = readFileSync(journal, "utf8");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  ctx.embeddings.embed = async () => {
    now = entry.proposedAt + 86_400_000;
    return [0, 1];
  };
  assert.match(await command("accept " + nonce), /expired/);
  assert.equal(audit(ctx).event, "compaction.review.expired");
  assert.equal(await db.table.countRows("status = 'active'"), 2);
  assert.equal((await runConsolidation(db, "agent-a", { ...opts, compactionLlmCfg: {} })).compaction.proposalsPersisted, 0);
  assert.equal(readFileSync(journal, "utf8"), before);
});

for (const [left, right] of [["assistant", "assistant"], ["assistant", "user"], ["user", "assistant"],
  ["", "user"], ["", ""], ["system", "system"]]) {
  it("compaction isolates message authors " + JSON.stringify([left, right]), async t => {
    const opts = { extra: { sourceMessageRole: left }, second: { sourceMessageRole: right }, blocked: true };
    await fixture(t, opts);
    if (left !== "assistant" || right !== "assistant") await fixture(t, { ...opts, same: true });
    else await fixture(t, { ...opts, second: { text: "the nightly export" } });
  });
}

it("only literal duplicates of agent messages are reviewable and both sources are labelled", async t => {
  const { command, db, newProposalIds } = await fixture(t, { same: true, extra: { sourceMessageRole: "assistant" } });
  const id = parseId(await command());
  assert.ok(newProposalIds.has(id));
  const preview = await command("preview " + id);
  assert.equal(preview.match(/ · Assistant · /g)?.length, 2);
  assert.match(await command("accept " + accept(preview)), /^Accepted/);
  assert.equal(await db.table.countRows("status = 'active'"), 1);
});

it("a pre-upgrade merge cannot be applied or previewed after a source becomes an assistant message", async t => {
  const { command, db, a, entry, journal } = await fixture(t);
  for (const row of entry.actions[0].expectedRows) delete row.sourceMessageRole;
  writeFileSync(journal, JSON.stringify(entry) + "\n");
  const id = parseId(await command());
  const token = accept(await command("preview " + id));
  assert.ok(token);
  await db.table.update({ where: "id = '" + a.id + "'", values: { sourceMessageRole: "assistant" } });
  assert.doesNotMatch(await command("preview " + id), /nightly/);
  assert.doesNotMatch(await command("accept " + token), /^Accepted/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
});
