import { TimeoutError } from "../lib/with-timeout.js";
import { it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createReviewButtons } from "../engine/commands/review-buttons.js";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { DAILY_CONSOLIDATION_RATE_LIMIT_MS, runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { runMemoryCompaction } from "../lib/jobs/memory-compaction.js";
import { isDestructiveAction } from "../lib/command-origin.js";
import { isAuthorized } from "../lib/security.js";
import { appendTombstoneToRegistry, buildTombstone } from "../lib/tombstone.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { prepareWin32SharedBase } from "./helpers/win32-shared-owner.js";
import { resetProcessSingleton } from "../lib/process-singleton.js";
import { acquireJobLock, releaseJobLock } from "../lib/job-lock.js";

const MERGED = "The nightly export starts at midnight UTC.";
const NOW = Date.now();
const parseId = text => text.match(/^([a-f0-9]{24}) ·/m)?.[1];
const audit = ctx => JSON.parse(readFileSync(join(ctx.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8"));
const accept = text => text.match(/merges accept ([a-f0-9-]{36})/)?.[1];

async function fixture(t, { scope = "agent-private", same = false, disjoint = false, daily = false,
  extra = {}, second = {}, blocked = false, noMerge = false, signal, callLlm, mergedText = MERGED } = {}) {
  const baseDbPath = join(makeTempDir("merge-review-"), "db");
  t.after(() => resetProcessSingleton("plur1bus.merge-review.v1"));
  const workspaceDir = makeTempDir("merge-chat-");
  const owner = { isAuthorizedSender: true,
    agentId: "agent-a", channel: "telegram", accountId: "one", sessionKey: "agent:agent-a:telegram:direct:101",
    chatId: "101", userId: "101", chatKind: "private", conversationPrincipal: "verified-dm", workspaceDir,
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
    validFrom: disjoint ? 25 : 15, validUntil: same && !disjoint ? 20 : 30, ...second };
  await db.store(a);
  await db.store(b);
  const createOwnerBoundNeoStore = p => ({ aclBindings: p, paths: { workspaceDir: join(baseDbPath, "neo", p.key) } });
  const neoStore = createOwnerBoundNeoStore(partition);
  const outputDir = scope === "workspace" ? workspaceDir : neoStore.paths.workspaceDir;
  const logger = { warn() {}, info() {} };
  const opts = {
    requestContext: memoryCtx, aclPartition: partition, workspaceDir, logger, neoStore,
    signal, callLlm: callLlm ?? (async () => JSON.stringify({ merge: true, reason: "same event", mergedText })),
  };
  const newProposalIds = new Set();
  opts.newProposalIds = newProposalIds;
  const result = daily
    ? (await runConsolidation(db, owner.agentId, { ...opts, compactionLlmCfg: {} })).compaction
    : await runMemoryCompaction(db, {
      ...opts, autoApply: false, llmCfg: {}, proposalSink: { outputDir, aclBindings: partition },
    });
  if (noMerge) {
    assert.equal(result.plannedMerged, 0, JSON.stringify(result));
    assert.equal(await db.table.countRows("status = 'active'"), 2);
    return;
  }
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
  const cfg = { recall: { contextWeighting: { owners: { "agent-a": ["telegram:101"] } } }, security: { allowedUserIds: ["101", "102"] } };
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
  assert.doesNotMatch(await command("accept " + nonce, { userId: "102" }), /^Accepted/);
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
  assert.match(await command("list", { userId: "102" }), /No pending/);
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
  const readsAfterList = reads();
  const op = "preview " + id;
  for (const ctx of [{ userId: "intruder" }, { origin: "system" }, { background: true }, { chatKind: "group" },
    { channel: "cron" }, { conversationPrincipal: "" }, { isAuthorizedSender: false }]) {
    assert.doesNotMatch(await command(op, ctx), /nightly|merges accept/);
  }
  assert.doesNotMatch(await command(op, {}, { agentContext: { origin: "subagent", background: false } }), /nightly|merges accept/);
  assert.equal(reads(), readsAfterList);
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
  const peer = buttons ? "42" : "43";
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
      recall: { contextWeighting: { owners: { [agentId]: ["telegram:" + peer] } } },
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

const dm = { sessionKey: "agent:agent-a:telegram:one:direct:101", origin: "dm", sensitivity: "confidential" };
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
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const run = () => runConsolidation(db, "agent-a", { ...opts, compactionLlmCfg: {} });
  assert.equal((await run()).reason, "rate_limited", "private runs also enforce the interval");
  const rerun = async () => {
    now += DAILY_CONSOLIDATION_RATE_LIMIT_MS;
    return (await run()).compaction;
  };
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

it("shows both intervals and retains identical sources with only partially overlapping validity", async t => {
  const { command, db } = await fixture(t, { same: true, second: { validUntil: 30 } });
  const preview = await command("preview " + parseId(await command()));
  assert.match(preview, /\[10, 20\)/);
  assert.match(preview, /\[15, 30\)/);
  assert.match(preview, /Record similarity/);
  assert.match(await command("accept " + accept(preview)), /^Accepted/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
});

it("does not plan a merge across different retention deadlines", async t => {
  const { command, db } = await fixture(t, { second: { expiresAt: NOW + 86400000 } });
  const preview = await command("preview " + parseId(await command()));
  assert.match(preview, /Record similarity/);
  assert.match(await command("accept " + accept(preview)), /^Accepted/);
  assert.equal(await db.table.countRows("status = 'active'"), 2);
});

for (const late of [true, false]) it("reserves the synthesis ID across " + (late ? "a late add" : "a lost acknowledgement"), async t => {
  const { command, db, ctx, a, outputDir } = await fixture(t, { extra: { sensitivity: "banal", sensitivitySource: "rules" } });
  ctx.sensitivityStore = { lookup: id => id === a.id ? { sensitivity: "confidential" } : null };
  const id = parseId(await command());
  const approve = async () => command("accept " + accept(await command("preview " + id)));
  const store = db.store.bind(db);
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const writes = [];
  db.store = async row => {
    writes.push(row.id);
    started.resolve();
    if (late) throw new TimeoutError("MemoryDB.store", 1, gate.promise.then(() => store(row)));
    await store(row);
    throw new Error("acknowledgement lost");
  };
  const result = approve();
  await Promise.race([started.promise, result]);
  try {
    const first = readFileSync(join(outputDir, "merge-reviews", id + ".jsonl"), "utf8").split("\n")[0];
    assert.equal(JSON.parse(first).mergedId, writes[0]);
    if (late) assert.doesNotMatch(await approve(), /^Accepted/);
  } finally { gate.resolve(); }
  if (late) assert.match(await result, /^Accepted/);
  else {
    assert.match(await result, /Could not apply/);
    assert.doesNotMatch(await command("list", { conversationPrincipal: "other-dm" }), new RegExp(id));
    const sidecar = ctx.sensitivityStore;
    ctx.sensitivityStore = { lookup: () => null };
    assert.doesNotMatch(await command("preview " + id), /nightly|merges accept/);
    ctx.sensitivityStore = sidecar;
    assert.match(await approve(), /^Accepted/);
  }
  assert.equal(writes.length, 1);
  assert.equal((await db.getById(writes[0])).sensitivity, "confidential");
  assert.equal(await db.table.countRows("status = 'active'"), 1);
});

it("U2-16 finishes an interrupted archive without repeating writes, aliases or outcome audit", async t => {
  const { command, db, outputDir, ctx } = await fixture(t);
  const id = parseId(await command());
  const approve = async () => command("accept " + accept(await command("preview " + id)));
  assert.match(await approve(), /^Accepted/);
  const file = join(outputDir, "merge-reviews", id + ".jsonl");
  const aliases = join(outputDir, ".adaptive-learning", "memory-aliases.jsonl");
  const first = readFileSync(file, "utf8").split("\n")[0];
  const alias = readFileSync(aliases, "utf8").split("\n")[0];
  writeFileSync(file, first + "\n");
  writeFileSync(aliases, alias + "\n");
  const embed = t.mock.method(ctx.embeddings, "embed", assert.fail);
  const store = t.mock.method(db, "store", assert.fail);
  const preview = await command("preview " + id);
  assert.doesNotMatch(preview, /merges reject/);
  assert.match(await command("accept " + accept(preview)), /^Accepted/);
  assert.equal(embed.mock.callCount() + store.mock.callCount(), 0);
  assert.equal(audit(ctx).result, "applied");
  assert.equal(readFileSync(aliases, "utf8").trim().split("\n").length, 2);
  assert.equal(await db.table.countRows(), 3);
  assert.match(readFileSync(file, "utf8"), /accepted/);
});

for (const [kind, options] of [["merge", {}], ["duplicate", { same: true }]]) it(`N58-F-1 a cut-off alias line does not block finishing a ${kind}`, async t => {
  const { command, outputDir } = await fixture(t, options);
  const id = parseId(await command());
  const approve = async () => command("accept " + accept(await command("preview " + id)));
  assert.match(await approve(), /^Accepted/);
  const file = join(outputDir, "merge-reviews", id + ".jsonl");
  const aliases = join(outputDir, ".adaptive-learning", "memory-aliases.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").split("\n")[0] + "\n");
  const written = readFileSync(aliases, "utf8").trim().split("\n").map(line => JSON.parse(line).oldId);
  const fragment = readFileSync(aliases, "utf8").slice(0, 130);
  writeFileSync(aliases, fragment);
  t.mock.method(console, "warn", () => {});
  assert.match(await approve(), /^Accepted/);
  const [first, ...rest] = readFileSync(aliases, "utf8").trim().split("\n");
  assert.equal(first, fragment);
  assert.deepEqual(rest.map(line => JSON.parse(line).oldId), written);
});

it("N58-F-1 a cut-off proposal line does not swallow the next batch", async t => {
  const { command, db, journal, opts, outputDir } = await fixture(t);
  const id = parseId(await command());
  writeFileSync(journal, readFileSync(journal, "utf8").slice(0, 130));
  assert.equal(parseId(await command()), undefined);
  await runMemoryCompaction(db, { ...opts, autoApply: false, llmCfg: {}, proposalSink: { outputDir, aclBindings: opts.aclPartition } });
  assert.equal(parseId(await command()), id);
});

for (const committed of [false, true]) it("U2-19 rejects a failed claim only without a replacement, committed=" + committed, async t => {
  const { command, db } = await fixture(t);
  const id = parseId(await command());
  const store = db.store.bind(db);
  db.store = async row => {
    if (committed) await store(row);
    throw new Error("interrupted");
  };
  assert.match(await command("accept " + accept(await command("preview " + id))), /Could not apply/);
  assert.equal((await command("preview " + id)).includes("merges reject"), !committed);
  assert.equal((await command()).includes("merges reject"), !committed);
  assert.equal((await command("reject " + id)).startsWith("Rejected"), !committed);
  assert.equal((await command()).includes(id), committed);
});

it("V1-1 binds legacy DM review to the proved bot even in a per-channel session", async t => {
  const { ctx, command } = await fixture(t);
  const id = parseId(await command());
  delete ctx.cfg.recall;
  const accounts = { One: { allowFrom: ["101", "102"] } };
  ctx.host.config = () => ({ channels: { telegram: { accounts, allowFrom: ["101"] } } });
  assert.equal(parseId(await command()), undefined);
  assert.doesNotMatch(await command("preview " + id), /nightly/);
  accounts.One.allowFrom = ["101"];
  assert.equal(parseId(await command()), id);
  accounts.one = { allowFrom: ["101"] };
  assert.equal(parseId(await command()), undefined);
});

for (const kind of ["group", "channel"]) it("V1-2 " + kind + " reviews require the owner and both effective sensitivity levels", async t => {
  const extra = { ...group, speakerId: "103", sessionKey: "agent:agent-a:telegram:" + kind + ":-100" };
  const { ctx, command, a } = await fixture(t, { extra });
  const id = parseId(await command());
  assert.ok(id);
  const other = { userId: "102", chatId: "102", sessionKey: "agent:agent-a:telegram:direct:102" };
  assert.equal(parseId(await command("list", other)), undefined);
  assert.doesNotMatch(await command("preview " + id, other), /nightly/);
  assert.doesNotMatch(await command("reject " + id, other), /^Rejected/);
  assert.match(await command("preview " + id), /nightly/);
  ctx.sensitivityStore = { lookup: key => key === a.id ? { sensitivity: "confidential" } : null };
  assert.equal(parseId(await command()), undefined);
  assert.doesNotMatch(await command("preview " + id), /nightly/);
  assert.doesNotMatch(await command("reject " + id), /^Rejected/);
});

it("V1-2 unclassified group originals stay private even for the DM owner", async t => {
  const { command } = await fixture(t, { extra: { ...group, speakerId: "103", sensitivity: "" } });
  assert.equal(parseId(await command()), undefined);
});

for (const during of [true, false]) it("V2-2: classification changes at insert, during=" + during, async t => {
  const { command, db, ctx, a } = await fixture(t, { extra: { sensitivity: "banal", sensitivitySource: "rules" } });
  let changed = false;
  ctx.sensitivityStore = { lookup: id => changed && id === a.id ? { sensitivity: "confidential" } : null };
  const store = db.store.bind(db);
  let replacement;
  db.store = async (row, options) => {
    replacement = row.id;
    if (!during) changed = true;
    await store(row, options);
    changed = true;
  };
  const id = parseId(await command());
  assert.doesNotMatch(await command("accept " + accept(await command("preview " + id))), /^Accepted/);
  assert.ok(replacement);
  const saved = await db.getById(replacement);
  if (during) assert.equal(saved.sensitivity, "confidential");
  else assert.equal(saved, null);
  assert.equal((await db.getById(a.id)).status, "active");
});

it("V2-14/V2-21: resume only the missing duplicate alias and audit with no reject option", async t => {
  const { command, db, ctx, memoryCtx, outputDir } = await fixture(t, { same: true });
  const { runMergeReview } = await import("../engine/commands/merge-review.js");
  const id = parseId(await command());
  assert.match(await command("accept " + accept(await command("preview " + id))), /^Accepted/);
  const file = join(outputDir, "merge-reviews", id + ".jsonl");
  const aliases = join(outputDir, ".adaptive-learning", "memory-aliases.jsonl");
  const first = readFileSync(file, "utf8").split("\n")[0];
  writeFileSync(file, first + "\n");
  writeFileSync(aliases, "");
  writeFileSync(join(ctx.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "");
  const page = await runMergeReview(ctx, memoryCtx, ["preview", id], "en", {});
  assert.equal(page.reviewPage?.canReject, false);
  assert.match(await command("accept " + accept(await command("preview " + id))), /^Accepted/);
  assert.equal(audit(ctx).result, "applied");
  assert.equal(JSON.parse(readFileSync(aliases, "utf8")).reason, "duplicate");
  assert.equal(await db.table.countRows("status = 'active'"), 1);
});

it("N15-1-5 inspectForChat matches uppercase Slack user and account ids case-insensitively", async t => {
  const slack = { sessionKey: "agent:agent-a:slack:work:direct:u012ab3cd", origin: "dm" };
  const { command, ctx } = await fixture(t, { extra: slack });
  ctx.cfg.security.allowedUserIds.push("U012AB3CD");
  const slackCaller = {
    channel: "Slack",
    accountId: "WORK",
    userId: "U012AB3CD",
    chatId: "U012AB3CD",
    sessionKey: "agent:agent-a:slack:work:direct:u012ab3cd",
  };
  const id = parseId(await command("list", slackCaller));
  assert.ok(id);
  assert.match(await command("preview " + id, slackCaller), /nightly/);
});

it("N15-2-1 compaction duplicate archiving refuses to lose sidecar confidentiality or suppressed critical types", async t => {
  const baseDbPath = join(makeTempDir("n15-2-1-"), "db");
  const workspaceDir = makeTempDir("n15-2-1-ws-");
  const owner = {
    isAuthorizedSender: true, agentId: "agent-a", channel: "telegram", accountId: "one",
    sessionKey: "agent:agent-a:telegram:direct:101", chatId: "101", userId: "101",
    chatKind: "private", conversationPrincipal: "verified-dm", workspaceDir,
  };
  const memoryCtx = resolveMemoryRequestContext(owner);
  const partition = buildRemPartitions(memoryCtx).find(p => p.scope === "agent-private");
  const db = new MemoryDB(join(baseDbPath, "agent-a"), 2);
  t.after(() => db.shutdown());
  const base = {
    sourceMessageRole: "user", summary: "Secret", vector: [1, 0], category: "fact",
    agentId: owner.agentId, storedBy: owner.agentId, scope: "agent-private",
    workspaceId: partition.workspaceIdentity, workspaceKey: partition.workspaceIdentity,
    ownerUserId: partition.ownerUserId, status: "active", epistemicStatus: "trusted",
    epistemicStatusUpdatedAt: NOW - 5000, sessionKey: owner.sessionKey, origin: "dm",
    sensitivity: "personal", sensitivitySource: "rules",
  };
  const keepSidecar = { ...base, id: randomUUID(), text: "Vault passphrase note", createdAt: NOW };
  const dupSidecar = { ...base, id: randomUUID(), text: "Vault passphrase note", createdAt: NOW - 1000 };
  const keepCrit = { ...base, id: randomUUID(), text: "Router password entry", type: "memory", createdAt: NOW };
  const dupCrit = { ...base, id: randomUUID(), text: "Router password entry", type: "zugang_passwort", confirmed: 1, createdAt: NOW - 1000 };
  for (const row of [keepSidecar, dupSidecar, keepCrit, dupCrit]) await db.store(row);
  const sensitivityStore = { lookup: (id) => (id === dupSidecar.id ? { sensitivity: "confidential", source: "llm" } : null) };
  const res = await runMemoryCompaction(db, {
    requestContext: memoryCtx, aclPartition: partition, workspaceDir, autoApply: true,
    sensitivityStore, logger: { info() {}, warn() {} },
  });
  assert.equal(res.deleted, 0);
  assert.equal((await db.getById(dupSidecar.id)).status, "active");
  assert.equal((await db.getById(dupCrit.id)).status, "active");

  // Also verify manual merge-review rejects a previously persisted delete once a sidecar verdict arrives.
  const { command, ctx, b } = await fixture(t, { same: true, extra: { sensitivity: "personal", sensitivitySource: "rules" } });
  const id = parseId(await command());
  assert.ok(id);
  ctx.sensitivityStore = { lookup: (key) => (key === b.id ? { sensitivity: "confidential", source: "llm" } : null) };
  assert.equal(parseId(await command()), undefined);
  assert.doesNotMatch(await command("preview " + id), /nightly/);
});

it("N16-2-1/N16-2-4 compaction refuses unclassified keep over confidential dup and projects mergedFrom", async t => {
  const baseDbPath = join(makeTempDir("n16-2-1-"), "db");
  const workspaceDir = makeTempDir("n16-2-1-ws-");
  const owner = {
    isAuthorizedSender: true, agentId: "agent-a", channel: "telegram", accountId: "one",
    sessionKey: "agent:agent-a:telegram:direct:101", chatId: "101", userId: "101",
    chatKind: "private", conversationPrincipal: "verified-dm", workspaceDir,
  };
  const memoryCtx = resolveMemoryRequestContext(owner);
  const partition = buildRemPartitions(memoryCtx).find(p => p.scope === "agent-private");
  const db = new MemoryDB(join(baseDbPath, "agent-a"), 2);
  t.after(() => db.shutdown());
  const base = {
    sourceMessageRole: "user", summary: "Secret", vector: [1, 0], category: "fact",
    agentId: owner.agentId, storedBy: owner.agentId, scope: "agent-private",
    workspaceId: partition.workspaceIdentity, workspaceKey: partition.workspaceIdentity,
    ownerUserId: partition.ownerUserId, status: "active", epistemicStatus: "trusted",
    epistemicStatusUpdatedAt: NOW - 5000, sessionKey: owner.sessionKey, origin: "dm",
  };
  // N16-2-1: legacy unclassified keep ("") must NOT archive sidecar-confidential dup
  const keepLegacy = { ...base, id: randomUUID(), text: "Legacy unclassified note", sensitivity: "", sensitivitySource: "", createdAt: NOW };
  const dupConf = { ...base, id: randomUUID(), text: "Legacy unclassified note", sensitivity: "", sensitivitySource: "", createdAt: NOW - 1000 };
  // N16-2-4: mergedFrom parent sidecar confidentiality must be projected so generateCompactionActions emits mark_redundant without errors
  const parentId = randomUUID();
  const keepPersonal = { ...base, id: randomUUID(), text: "Inherited confidential note", sensitivity: "personal", sensitivitySource: "rules", mergedFrom: "[]", createdAt: NOW };
  const dupInherited = { ...base, id: randomUUID(), text: "Inherited confidential note", sensitivity: "personal", sensitivitySource: "rules", mergedFrom: JSON.stringify([parentId]), createdAt: NOW - 1000 };
  for (const row of [keepLegacy, dupConf, keepPersonal, dupInherited]) await db.store(row);
  const sensitivityStore = {
    lookup: (id) => (id === dupConf.id || id === parentId ? { sensitivity: "confidential", source: "llm" } : null),
  };
  const res = await runMemoryCompaction(db, {
    baseDbPath, requestContext: memoryCtx, aclPartition: partition, workspaceDir, autoApply: true,
    proposalSink: { outputDir: workspaceDir, aclBindings: partition },
    sensitivityStore, logger: { info() {}, warn() {} },
  });
  assert.equal(res.deleted, 0);
  assert.equal(res.plannedDeleted, 0);
  assert.equal(res.proposalsPersisted, 2);
  assert.equal(res.errors, 0, "projected mergedFrom avoids auto_archive_revalidation_failed error");
  assert.equal((await db.getById(dupConf.id)).status, "active");
  assert.equal((await db.getById(dupInherited.id)).status, "active");
});

it("N17-2-5 compaction merge preserves older critical type, blocks conflicting critical types, and preview shows row types", async t => {
  // 1) Older critical row ("person", confirmed) merged into newer non-critical row ("fakt") keeps critical type + confirmed
  const { command, db } = await fixture(t, {
    extra: { type: "fakt", confirmed: false },
    second: { type: "person", confirmed: true },
  });
  const id = parseId(await command());
  assert.ok(id);
  const preview = await command("preview " + id);
  assert.match(preview, /type fakt/i);
  assert.match(preview, /type person/i);
  const nonce = /merges accept (\S+)/.exec(preview)[1];
  assert.match(await command("accept " + nonce), /Accepted/);
  const rows = await db.table.query().toArray();
  const merged = rows.find(r => r.status === "active" && r.text === MERGED);
  assert.ok(merged, "merged card stored");
  assert.equal(merged.type, "person");
  assert.equal(merged.confirmed, true);

  // 2) Two different CRITICAL_TYPES ("person" vs "geld_konto") route to mark_redundant, never merge
  const baseDbPath = join(makeTempDir("n17-2-5-"), "db");
  const workspaceDir = makeTempDir("n17-2-5-ws-");
  const owner = {
    isAuthorizedSender: true, agentId: "agent-a", channel: "telegram", accountId: "one",
    sessionKey: "agent:agent-a:telegram:direct:101", chatId: "101", userId: "101",
    chatKind: "private", conversationPrincipal: "verified-dm", workspaceDir,
  };
  const memoryCtx = resolveMemoryRequestContext(owner);
  const partition = buildRemPartitions(memoryCtx).find(p => p.scope === "agent-private");
  const conflictDb = new MemoryDB(join(baseDbPath, "agent-a"), 2);
  t.after(() => conflictDb.shutdown());
  const base = {
    sourceMessageRole: "user", summary: "Critical", vector: [1, 0], category: "fact",
    agentId: owner.agentId, storedBy: owner.agentId, scope: "agent-private",
    workspaceId: partition.workspaceIdentity, workspaceKey: partition.workspaceIdentity,
    ownerUserId: partition.ownerUserId, status: "active", epistemicStatus: "trusted",
    epistemicStatusUpdatedAt: NOW - 5000, sessionKey: owner.sessionKey, origin: "dm",
    sensitivity: "personal", sensitivitySource: "rules", confirmed: true,
  };
  const r1 = { ...base, id: randomUUID(), text: "Max Mustermann has an account", type: "person", createdAt: NOW };
  const r2 = { ...base, id: randomUUID(), text: "Max Mustermann has an account since spring", type: "geld_konto", createdAt: NOW - 1000 };
  await conflictDb.store(r1);
  await conflictDb.store(r2);
  let llmCalls = 0;
  const compRes = await runMemoryCompaction(conflictDb, {
    baseDbPath, requestContext: memoryCtx, aclPartition: partition, workspaceDir, autoApply: false,
    llmCfg: { model: "m" },
    callLlm: async () => { llmCalls += 1; return JSON.stringify({ merge: true, mergedText: r2.text + " Extra." }); },
    proposalSink: { outputDir: workspaceDir, aclBindings: partition },
    logger: { info() {}, warn() {} },
  });
  assert.equal(llmCalls, 0, "conflicting critical types must not be sent to LLM merge");
  assert.equal(compRes.merged, 0);
  const proposals = readFileSync(join(workspaceDir, ".adaptive-learning", "merge-proposals.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].actions.length, 1);
  assert.equal(proposals[0].actions[0].type, "mark_redundant");
  assert.equal(proposals[0].actions[0].reason, "conflicting_critical_types");
});

it("N18-2-1: preserves Int64 confirmed=1/1n across MemoryDB.store, buildUpdateEntry, and compaction merge", async (t) => {
  const { buildUpdateEntry } = await import("../lib/safe-update.js");
  const { isConfirmedValue } = await import("../lib/critical-review.js");
  const lancedb = await import("@lancedb/lancedb");

  // 1) buildUpdateEntry preserves Int64 BigInt/numeric confirmed
  const updBigInt = buildUpdateEntry(
    { id: randomUUID(), type: "person", confirmed: 1n, text: "old", summary: "old", category: "fact", vector: [1, 0], createdAt: NOW },
    "new text",
    [1, 0],
    {},
  );
  assert.equal(updBigInt.confirmed, true);

  // 2) MemoryDB.normalizeEntryForTable preserves confirmed=1n on Bool tables and writes 1 on Int64 tables
  const boolDb = new MemoryDB(join(makeTempDir("n18-2-1-bool-"), "agent-a"), 2);
  t.after(() => boolDb.shutdown());
  await boolDb.init();
  assert.equal(boolDb.confirmedIsNumeric, false);
  const normBool = boolDb.normalizeEntryForTable({ id: randomUUID(), text: "x", type: "person", confirmed: 1n, vector: [1, 0] });
  assert.equal(normBool.confirmed, true);

  // 3) Real LanceDB table with Int64 confirmed column (as migrated by db-adapter):
  // compaction merge where target is ALREADY a confirmed critical card (confirmed: 1n) succeeds and stays confirmed
  const intDir = makeTempDir("n18-2-1-int64-");
  const agentDbDir = join(intDir, "db", "agent-a");
  const workspaceDir = makeTempDir("n18-2-1-ws-");
  const owner = {
    isAuthorizedSender: true, agentId: "agent-a", channel: "telegram", accountId: "one",
    sessionKey: "agent:agent-a:telegram:direct:101", chatId: "101", userId: "101",
    chatKind: "private", conversationPrincipal: "verified-dm", workspaceDir,
  };
  const memoryCtx = resolveMemoryRequestContext(owner);
  const partition = buildRemPartitions(memoryCtx).find((p) => p.scope === "agent-private");
  const conn = await lancedb.connect(agentDbDir);
  const seed = await conn.createTable("memories", [{
    id: "__seed__", text: "", vector: [0, 0], agentId: "", workspaceId: "",
    importance: 0, category: "other", createdAt: 0,
  }]);
  await seed.addColumns([{ name: "confirmed", valueSql: "0" }]);
  await seed.delete('id = "__seed__"');
  await seed.close();
  await conn.close();

  const intDb = new MemoryDB(agentDbDir, 2);
  t.after(() => intDb.shutdown());
  await intDb.init();
  assert.equal(intDb.confirmedIsNumeric, true);
  const base = {
    sourceMessageRole: "user", summary: "Critical", vector: [1, 0], category: "fact",
    agentId: owner.agentId, storedBy: owner.agentId, scope: "agent-private",
    workspaceId: partition.workspaceIdentity, workspaceKey: partition.workspaceIdentity,
    ownerUserId: partition.ownerUserId, status: "active", epistemicStatus: "trusted",
    epistemicStatusUpdatedAt: NOW - 5000, sessionKey: owner.sessionKey, origin: "dm",
    sensitivity: "personal", sensitivitySource: "rules",
  };
  const targetId = randomUUID();
  const otherId = randomUUID();
  await intDb.store({ ...base, id: targetId, text: "The nightly export", type: "person", confirmed: 1n, createdAt: NOW });
  await intDb.store({ ...base, id: otherId, text: "The nightly export starts at midnight", type: "fakt", confirmed: 0n, createdAt: NOW - 1000 });
  const storedTarget = await intDb.getById(targetId);
  assert.equal(isConfirmedValue(storedTarget.confirmed), true);

  const { applyReviewedCompaction, inspectCompactionProposal } = await import("../lib/jobs/memory-compaction.js");
  const compRes = await runMemoryCompaction(intDb, {
    baseDbPath: join(intDir, "db"), requestContext: memoryCtx, aclPartition: partition, workspaceDir, autoApply: false,
    llmCfg: { model: "m" },
    callLlm: async () => JSON.stringify({ merge: true, reason: "same event", mergedText: MERGED }),
    proposalSink: { outputDir: workspaceDir, aclBindings: partition },
    logger: { info() {}, warn() {} },
  });
  assert.equal(compRes.proposalsPersisted, 1);
  const proposals = readFileSync(join(workspaceDir, ".adaptive-learning", "merge-proposals.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(proposals.length, 1);
  const action = proposals[0].actions[0];
  assert.equal(action.type, "merge");
  const inspected = await inspectCompactionProposal(intDb.table, action, {
    baseDbPath: join(intDir, "db"),
    requestContext: memoryCtx,
    partition,
    logger: { info() {}, warn() {} },
  });
  assert.ok(inspected?.fingerprint, "proposal inspected cleanly");
  const applied = await applyReviewedCompaction(intDb, action, {
    baseDbPath: join(intDir, "db"),
    requestContext: memoryCtx,
    partition,
    outputDir: workspaceDir,
    fingerprint: inspected.fingerprint,
    preparedVector: [1, 0],
    mergedId: randomUUID(),
    logger: { info() {}, warn() {} },
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const rows = await intDb.table.query().toArray();
  const merged = rows.find((r) => r.status === "active" && r.text === MERGED);
  assert.ok(merged, "merged critical row persisted on Int64 confirmed table");
  assert.equal(merged.type, "person");
  assert.equal(isConfirmedValue(merged.confirmed), true);
});

it("N32-2-2 checks the unabridged pair and keeps a deadline after character 2000", async t => {
  let prompt;
  await fixture(t, { noMerge: true, second: { text: MERGED + " Detail".repeat(300) + ". Abgabe am 15." },
    callLlm: async messages => {
      prompt = messages[0].content;
      return JSON.stringify({ merge: true, reason: "same event", mergedText: MERGED });
    } });
  assert.match(prompt, /Abgabe am 15\./);
});

it("N32-2-4 aborts a running comparison and waits for it to settle", async t => {
  const parent = new AbortController();
  let settled = false;
  await fixture(t, { noMerge: true, signal: parent.signal, callLlm: async (_, cfg) => {
    parent.abort();
    await new Promise(resolve => setImmediate(resolve));
    settled = cfg.callContext.signal.aborted;
    return null;
  } });
  assert.equal(settled, true);
});

it("N58-G-5 an emptied list page does not claim that no proposal is open", async t => {
  const { command } = await fixture(t);
  const id = parseId(await command());
  assert.ok(id);
  const beyond = await command("list 2");
  assert.doesNotMatch(beyond, /No pending/);
  assert.match(beyond, /No proposals left on this page\.\n\/plur1bus curation merges list$/);
  assert.match(await command("reject " + id), /^Rejected/);
  assert.match(await command("list 2"), /No pending/);
});

for (const [kind, cut] of [["empty", () => ""], ["half-written", line => line.slice(0, 40)]]) {
  it(`N59-F-1 ${kind} first receipt line never started a merge and leaves the proposal open`, async t => {
    const { command, db, outputDir } = await fixture(t);
    const id = parseId(await command());
    const file = join(outputDir, "merge-reviews", id + ".jsonl");
    const claim = JSON.stringify({ mergedId: randomUUID(), status: "applying", actor: "x", id, type: "merge", at: NOW });
    writeFileSync(file, cut(claim));
    assert.equal(parseId(await command()), id);
    const nonces = [accept(await command("preview " + id)), accept(await command("preview " + id))];
    const replies = await Promise.all(nonces.map(nonce => command("accept " + nonce)));
    assert.equal(replies.filter(reply => /^Accepted/.test(reply)).length, 1, JSON.stringify(replies));
    assert.equal(await db.table.countRows("status = 'active'"), 1);
    assert.equal(await db.table.countRows(), 3);
    assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line).status), ["applying", "accepted"]);
  });
}

it("N59-F-1 an unfinished receipt can be rejected, a finished unreadable one stays blocked", async t => {
  const { command, outputDir } = await fixture(t);
  const id = parseId(await command());
  const file = join(outputDir, "merge-reviews", id + ".jsonl");
  for (const text of ["not json\n", "{\"id\":\"" + id + "\"}\n", "\n"]) {
    writeFileSync(file, text);
    assert.match(await command(), /No pending/);
    assert.doesNotMatch(await command("reject " + id), /^Rejected/);
    assert.equal(readFileSync(file, "utf8"), text);
  }
  writeFileSync(file, "{\"status\":\"rej");
  assert.match(await command("reject " + id), /^Rejected/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).status, "rejected");
  assert.match(await command(), /No pending/);
});

it("N59-F-1 a cut-off outcome line keeps a failed merge open and the next outcome readable", async t => {
  const { command, db, outputDir } = await fixture(t);
  const id = parseId(await command());
  const approve = async () => command("accept " + accept(await command("preview " + id)));
  const store = t.mock.method(db, "store", async () => { throw new Error("disk full"); });
  assert.match(await approve(), /Could not apply/);
  store.mock.restore();
  const file = join(outputDir, "merge-reviews", id + ".jsonl");
  const torn = readFileSync(file, "utf8").split("\n")[0] + "\n{\"status\":\"fai";
  writeFileSync(file, torn);
  assert.equal(parseId(await command()), id);
  assert.match(await approve(), /^Accepted/);
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.slice(0, 2).join("\n"), torn);
  assert.equal(JSON.parse(lines[2]).status, "accepted");
  assert.equal(await db.table.countRows("status = 'active'"), 1);
  assert.match(await command(), /No pending/);
});

it("N59-F-1 a cut-off success line repeats neither the write nor the outcome audit", async t => {
  const { command, db, outputDir, ctx } = await fixture(t);
  const id = parseId(await command());
  const approve = async () => command("accept " + accept(await command("preview " + id)));
  assert.match(await approve(), /^Accepted/);
  const file = join(outputDir, "merge-reviews", id + ".jsonl");
  writeFileSync(file, readFileSync(file, "utf8").split("\n")[0] + "\n{\"status\":\"acc");
  const store = t.mock.method(db, "store", assert.fail);
  assert.match(await approve(), /^Accepted/);
  assert.equal(store.mock.callCount(), 0);
  assert.equal(audit(ctx).result, "applied");
  assert.equal(await db.table.countRows(), 3);
});

it("N59-F-1 expiry waits for a decision that holds the review lock", async t => {
  const { command, ctx, outputDir } = await fixture(t);
  const id = parseId(await command());
  const file = join(outputDir, "merge-reviews", id + ".jsonl");
  const now = Date.now() + 2 * 86_400_000;
  t.mock.method(Date, "now", () => now);
  // By its real path, like the command takes it: this process knows its own locks by their path.
  const lock = acquireJobLock(join(realpathSync(outputDir), "merge-reviews", "review.lock"));
  try {
    assert.match(await command(), /No pending/);
    assert.equal(existsSync(file), false);
  } finally { releaseJobLock(lock); }
  assert.match(await command(), /No pending/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).status, "expired");
  assert.equal(audit(ctx).event, "compaction.review.expired");
});
