import { createReviewQuestions } from "../adapter/openclaw/review-questions.js";
import { test } from "node:test";
import { execFileSyncBounded } from "./helpers/run-sync.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { createReviewButtons } from "../engine/commands/review-buttons.js";
import { createModelReview } from "../engine/tools/model-review.js";
import { runMergeReview } from "../engine/commands/merge-review.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { deriveDeliveryFromChannelConfig } from "../lib/setup/feature-cron-plan.js";
import { compactionProposalId } from "../lib/jobs/memory-compaction.js";
import { dashboardSetting } from "../lib/dashboard-settings.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DAY = 86_400_000;
const agentId = "reviewer";
const senderId = "42";
const accountId = "one";
const sessionKey = "agent:reviewer:telegram:one:direct:42";

function fixture({ count = 1, hints = 0, long = false, review = {}, fail = false } = {}) {
  const baseDbPath = makeTempDir("owner-review-");
  const c = resolveMemoryRequestContext({
    agentId, sessionKey, channel: "telegram", accountId, userId: senderId, chatId: senderId,
    workspaceDir: baseDbPath, chatKind: "private", conversationPrincipal: "proved",
  });
  const messages = [], warnings = [], actions = [], rows = [];
  const aclBindings = { scope: "agent-private", agentId, ownerUserId: "", workspaceIdentity: "" };
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const pair = ["Alpha", "Alpha"].map(text => ({
      id: randomUUID(), text: text + i + (long ? "x".repeat(900) : ""), status: "active",
      agentId, storedBy: agentId, scope: "agent-private", epistemicStatus: "trusted",
      origin: "dm", sourceMessageRole: "user", vector: [1, 0], category: "fact", createdAt: now,
    }));
    rows.push(...pair);
    actions.push({
      ...(i < hints ? { type: "mark_redundant" } : { type: "delete", reason: "identical_duplicate" }),
      id: pair[0].id, targetId: pair[1].id, aclBindings,
      expectedRows: pair.map(row => ({
        id: row.id, status: row.status, aclBindings, epistemicStatus: row.epistemicStatus,
        textHash: createHash("sha256").update(row.text).digest("hex"),
      })),
    });
  }
  const ids = new Set(actions.map(compactionProposalId));
  const ownerDir = join(baseDbPath, "agent-private");
  mkdirSync(join(ownerDir, ".adaptive-learning"), { recursive: true });
  writeFileSync(join(ownerDir, ".adaptive-learning", "merge-proposals.jsonl"),
    JSON.stringify({ proposedAt: now, actions, status: "pending" }) + "\n");
  const table = {
    async update({ where, values }) { Object.assign(rows.find(row => where.includes(row.id)), values); return { rowsUpdated: 1 }; },
    query() { return { where(sql) { return { toArray: async () => rows.filter(row => sql.includes(row.id)) }; } }; },
  };
  const cfg = { language: "de", review, recall: { contextWeighting: { owners: { [agentId]: ["telegram:42"] } } } };
  let writes = 0;
  const ctx = {
    cfg, baseDbPath, workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    createOwnerBoundNeoStore: p => ({ paths: { workspaceDir: join(baseDbPath, p.scope) } }),
    pool: { withDb: (_, fn) => fn({ init: async () => true, table }) },
    createPartitionScopedDb: db => db,
    host: {
      logger: { warn: line => warnings.push(line) },
      capabilities: { reviewTransport: { owner: async () => ({
        memoryCtx: c,
        async send(message) {
          if (fail) throw new Error("private provider text");
          messages.push(message);
        },
      }) } },
    },
  };
  const restart = () => {
    ctx.modelReview = createModelReview({ cfg, baseDbPath, review: async (_, draft, authorize) => {
      if (!authorize) return long ? "y".repeat(1600) : "private preview";
      if (ctx.beforeAuthorization) await ctx.beforeAuthorization();
      if (ctx.readFailure) throw new Error("temporary read failure");
      authorize();
      writes++;
      return "done";
    } });
    return createReviewButtons(ctx);
  };
  const buttons = restart();
  const tap = (message, index = 0, overrides = {}) => {
    const data = message.buttons[0][index].callback_data;
    assert.ok(Buffer.byteLength(data) <= 64);
    assert.match(data, /^plurr:[pr]:[0-9a-f]{48}$/);
    return restart().click({ payload: data.slice(6), senderId, chatId: senderId, accountId, ...overrides });
  };
  const propose = () => ctx.modelReview.propose({
    memoryCtx: c, tool: "memory_forget", memoryId: actions[0].id, revision: "v1",
  }, buttons.pushModel);
  const audit = () => readFileSync(join(baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8");
  return { actions, rows, buttons, messages, tap, c, ids, restart, ctx, propose, warnings, audit, now, ownerDir, writes: () => writes };
}

test("only concrete positive Telegram peers qualify, never an allowlist or group", () => {
  const match = { channel: "telegram", accountId };
  const account = { allowFrom: ["42"] };
  const config = { channels: { telegram: { accounts: { one: account } } }, bindings: [{ agentId, match }] };
  const target = () => deriveDeliveryFromChannelConfig(agentId, config, { directOnly: true })?.to;
  assert.equal(target(), undefined);
  account.defaultTo = "telegram:42";
  assert.equal(target(), "42");
  for (const bad of ["group:42", "-42", "42:topic:8", "@other", "0"]) {
    account.defaultTo = bad;
    assert.equal(target(), undefined);
  }
  match.peer = { kind: "group", id: "-42" };
  assert.equal(target(), undefined);
  match.peer = { kind: "direct", id: "77" };
  assert.equal(target(), "77");
  for (const id of ["review.mergePush", "review.modelButtons"]) assert.equal(dashboardSetting(id).defaultValue, true);
});

test("review DMs use the explicit Telegram bot alongside unrelated channels and a wildcard", () => {
  const match = { channel: "telegram", accountId: "default" };
  const bindings = [
    { agentId, match: { channel: "discord", accountId: "default" } },
    { agentId, match: { channel: "telegram", accountId: "*" } },
  ];
  const accounts = { default: { defaultTo: "42" }, other: { defaultTo: "43" } };
  const config = { channels: { telegram: { accounts } }, bindings };
  const target = () => deriveDeliveryFromChannelConfig(agentId, config, { directOnly: true });
  assert.equal(target(), null);
  bindings.push({ agentId, match });
  assert.deepEqual(target(), { channel: "telegram", accountId: "default", to: "42" });
  assert.equal(deriveDeliveryFromChannelConfig(agentId, config), null);
  bindings.push({ agentId, match: { channel: "telegram", accountId: "other" } });
  assert.equal(target(), null);
  bindings.pop();
  bindings.push({ agentId, match: { ...match, peer: { kind: "direct", id: "43" } } });
  assert.equal(target(), null);
});

test("model cards survive restarts, expose no command, and require the bound peer and the final page", async () => {
  const f = fixture({ long: true });
  const reply = await f.propose();
  assert.match(reply.content[0].text, /Bestätigungskarte/);
  assert.doesNotMatch(JSON.stringify(reply), /review-op|plurr|yyyy/);
  assert.deepEqual(await f.propose(), reply);
  assert.equal(f.messages.length, 1);
  const [first] = f.messages;
  assert.equal(first.buttons[0][0].text, "Weiter");
  for (const fields of [{ senderId: "7" }, { chatId: "7" }, { accountId: "other" }, { payload: "confirm fake" }]) {
    assert.equal(await f.tap(first, 0, fields), null);
  }
  await f.tap(first);
  await f.tap(first);
  assert.equal(f.messages.length, 2);
  assert.equal(f.writes(), 0);
  assert.equal(f.messages[1].buttons[0][0].text, "✅ Bestätigen");
  const dir = join(f.ctx.baseDbPath, "_reviews");
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, agentId + ".pending.json")).mode & 0o777, 0o600);
  }
  await Promise.all([f.tap(f.messages[1]), f.tap(f.messages[1])]);
  assert.equal(f.writes(), 1);
  assert.equal(readFileSync(join(dir, agentId + ".pending.json"), "utf8"), "[]");
});

for (const stage of ["queue", "model", "merge"]) test("a failed read permits one retry after restart: " + stage, async () => {
  const f = fixture();
  if (stage === "merge") await f.buttons.pushMerges(agentId, f.ids);
  else await f.propose();
  const [card] = f.messages;
  const path = join(f.ctx.baseDbPath, "_reviews", agentId + ".pending.json");
  const before = stage === "queue" && readFileSync(path);
  const withDb = f.ctx.pool.withDb;
  if (stage === "queue") writeFileSync(path, "{");
  if (stage === "model") f.ctx.readFailure = true;
  if (stage === "merge") f.ctx.pool.withDb = () => { throw new Error("read failure"); };
  await f.tap(card);
  assert.equal(f.writes(), 0);
  assert.equal(f.rows[0].status, "active");
  if (before) writeFileSync(path, before);
  f.ctx.readFailure = false;
  f.ctx.pool.withDb = withDb;
  const replies = await Promise.all([f.tap(card), f.tap(card)]);
  assert.equal(replies.filter(reply => /Angenommen|done/.test(reply.text)).length, 1);
  assert.match((await f.tap(card)).text, /Abgelaufen/);
  if (stage === "merge") assert.equal(f.rows[0].status, "archived");
  else assert.equal(f.writes(), 1);
});

test("another process cannot claim a page while its continuation is being sent", async () => {
  const f = fixture({ long: true });
  await f.propose();
  const [first] = f.messages;
  const started = Promise.withResolvers(), receipt = Promise.withResolvers();
  f.ctx.host.capabilities.reviewTransport.owner = () => ({ memoryCtx: f.c, send(m) {
    started.resolve(m);
    return receipt.promise;
  } });
  const click = f.tap(first);
  await started.promise;
  try {
    const event = { payload: first.buttons[0][0].callback_data.slice(6), senderId, chatId: senderId, accountId };
    execFileSyncBounded(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { createReviewButtons } from "./engine/commands/review-buttons.js";
      const route = { memoryCtx: ${JSON.stringify(f.c)} };
      const buttons = createReviewButtons({
        cfg: { language: "de" }, baseDbPath: ${JSON.stringify(f.ctx.baseDbPath)},
        host: { capabilities: { reviewTransport: { owner: () => route } } },
        workspacePolicyGuard: { decision: () => ({ allowed: true }) },
        modelReview: { run() { assert.fail("duplicate dispatch"); } },
      });
      assert.equal((await buttons.click(${JSON.stringify(event)})).retry, true);
    `], { stdio: "inherit" });
  } finally {
    receipt.resolve(true);
    await click;
  }
  assert.match((await f.tap(first)).text, /Abgelaufen/);
});

test("a typed rejection during the button read wins before authorization", async () => {
  const f = fixture();
  await f.propose();
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  f.ctx.beforeAuthorization = () => { started.resolve(); return resume.promise; };
  const click = f.tap(f.messages[0]);
  await started.promise;
  const [entry] = JSON.parse(readFileSync(join(f.ctx.baseDbPath, "_reviews", agentId + ".pending.json")));
  const reply = await f.ctx.modelReview.run(f.c, ["reject", entry.id]);
  resume.resolve();
  await click;
  assert.match(reply.text, /rejected/);
  assert.equal(f.writes(), 0);
  assert.doesNotMatch(f.audit(), /approved/);
});

for (const ok of [true, false]) test("a timed-out page remains reserved until delivery settles, ok=" + ok, async t => {
  const f = fixture({ long: true });
  await f.propose();
  const started = Promise.withResolvers(), receipt = Promise.withResolvers();
  let deliveries = 0;
  f.ctx.host.capabilities.reviewTransport.owner = () => ({ memoryCtx: f.c, send(m) {
    deliveries++;
    started.resolve(m);
    return receipt.promise;
  } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const click = f.tap(f.messages[0]);
  const next = await started.promise;
  t.mock.timers.tick(5000);
  await assert.rejects(click, { code: "ETIMEOUT" });
  assert.equal((await f.tap(f.messages[0])).retry, true);
  assert.equal(deliveries, 1);
  receipt.resolve(ok);
  await new Promise(resolve => setImmediate(resolve));
  f.ctx.host.capabilities.reviewTransport.owner = () => ({ memoryCtx: f.c, send(m) { f.messages.push(m); } });
  await f.tap(f.messages[0]);
  assert.equal(f.messages.length, ok ? 1 : 2);
  await f.tap(ok ? next : f.messages[1]);
  assert.equal(f.writes(), 1);
});

test("V2-21/N15-2-12/N15-5-2 non-rejectable resumption card omits No hint and preserves ticket on Nein", async () => {
  const f = fixture();
  const [id] = f.ids;
  const { reviewPage } = await runMergeReview(f.ctx, f.c, ["preview", id], "en", {});
  const result = await runMergeReview(f.ctx, f.c, ["accept", reviewPage.pending.nonce], "en", reviewPage);
  assert.match(result.text, /Accepted/);
  const path = join(f.ownerDir, "merge-reviews", id + ".jsonl");
  writeFileSync(path, readFileSync(path, "utf8").split("\n")[0] + "\n");
  await f.buttons.pushMerges(agentId, f.ids);
  assert.deepEqual(f.messages[0].buttons[0].map(b => b.text), ["✅ Übernehmen"]);

  // Question channel (Discord / non-Telegram) with canReject: false:
  const fq = fixture();
  const { dispatch, messages: qMessages, c: dc } = privateTurn(fq, "discord");
  const [qid] = fq.ids;
  const qPage = (await runMergeReview(fq.ctx, dc, ["preview", qid], "en", {})).reviewPage;
  assert.match((await runMergeReview(fq.ctx, dc, ["accept", qPage.pending.nonce], "en", qPage)).text, /Accepted/);
  const qPath = join(fq.ownerDir, "merge-reviews", qid + ".jsonl");
  writeFileSync(qPath, readFileSync(qPath, "utf8").split("\n")[0] + "\n");
  await fq.buttons.pushMerges(agentId, fq.ids, dc);
  await dispatch("hello");
  assert.equal(qMessages.length, 1);
  assert.doesNotMatch(qMessages[0].text, /Nein verwirft den Vorschlag|No rejects the proposal/);
  assert.deepEqual(qMessages[0].presentation.blocks[0].buttons.map(b => b.label), ["Ja"]);
  const ref = qMessages[0].text.match(/\[PLUR1BUS ([a-f0-9]{16})\]/)[1];
  // Sending "No" must return retry: true (ticket kept alive) so a subsequent "Yes" still completes.
  await dispatch("Nein " + ref);
  assert.match(qMessages.at(-1).text, /nicht mehr verworfen|no longer be rejected/i);
  await dispatch("Ja " + ref);
  assert.match(qMessages.at(-1).text, /Angenommen|Accepted/);
});

test("merge pages are one-use, a replay cannot reopen the proposal", async () => {
  const f = fixture({ long: true });
  await f.buttons.pushMerges(agentId, f.ids);
  const [first] = f.messages;
  assert.match(first.text, /Alpha0/);
  assert.equal(first.buttons[0][0].text, "Weiter");
  await f.tap(first);
  await f.tap(first);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].buttons[0][0].text, "✅ Übernehmen");
  assert.match((await f.tap(f.messages[1])).text, /Angenommen/);
  assert.match((await runMergeReview(f.ctx, f.c, ["list"])).text, /No pending/);
});

test("five individual cards, six in one summary, review sequentially or reject only the listed ids", async () => {
  for (const count of [5, 6]) {
    const f = fixture({ count });
    await f.buttons.pushMerges(agentId, f.ids);
    await f.restart().pushMerges(agentId, f.ids);
    assert.equal(f.messages.length, count === 5 ? 5 : 1);
    if (count === 5) continue;
    assert.match(f.messages[0].text, /6 Merge-Vorschläge offen/);
    assert.deepEqual(f.messages[0].buttons[0].map(b => b.text), ["Einzeln durchsehen", "Alle verwerfen"]);
    await f.tap(f.messages[0]);
    assert.match(f.messages[1].text, /Alpha0/);
    await f.tap(f.messages[1], 1);
    assert.match(f.messages[2].text, /Alpha1/);
  }
  const f = fixture({ count: 6 });
  await f.buttons.pushMerges(agentId, f.ids);
  assert.match((await f.tap(f.messages[0], 1)).text, /6 Vorschläge verworfen/);
  assert.match((await runMergeReview(f.ctx, f.c, ["list"])).text, /No pending/);
  await f.restart().pushMerges(agentId, f.ids);
  assert.equal(f.messages.length, 1);
});

for (const sweep of [true, false]) test("24 h expiry never executes either operation, sweep=" + sweep, async t => {
  const f = fixture();
  await f.propose();
  await f.buttons.pushMerges(agentId, f.ids);
  t.mock.method(Date, "now", () => f.now + DAY + 1000);
  if (sweep) await f.restart().expire(f.c);
  assert.equal(f.messages.length, 2);
  for (const message of f.messages) assert.match((await f.tap(message)).text, /Abgelaufen/);
  assert.equal(f.writes(), 0);
  assert.match(f.audit(), /model.review.expired/);
  assert.match(f.audit(), /compaction.review.expired/);
  assert.doesNotMatch(f.audit(), /Alpha|private preview/);
  assert.match(readFileSync(join(f.ownerDir, "merge-reviews", [...f.ids][0] + ".jsonl"), "utf8"), /expired/);
  assert.match(readFileSync(join(f.ctx.baseDbPath, "_reviews", agentId + ".receipts.jsonl"), "utf8"), /expired/);
  await f.restart().pushMerges(agentId, f.ids);
  assert.equal(f.messages.length, 2);
});

test("disabled or failed pushes preserve typed review and expiry without leaking provider errors", async t => {
  const off = fixture({ review: { modelButtons: false, mergePush: false } });
  const failed = fixture({ fail: true });
  for (const f of [off, failed]) {
    const result = await f.propose();
    assert.match(result.content[0].text, /review-op/);
    await f.buttons.pushMerges(agentId, f.ids);
    assert.equal(f.messages.length, 0);
    assert.match((await runMergeReview(f.ctx, f.c, ["list"])).text, /Archive duplicate/);
    assert.doesNotMatch(JSON.stringify(f.warnings), /private provider text/);
  }
  assert.ok(failed.warnings.length);
  t.mock.method(Date, "now", () => failed.now + 2 * DAY);
  for (const f of [off, failed]) {
    await f.buttons.expire(f.c);
    assert.equal(f.writes(), 0);
    assert.match(f.audit(), /model.review.expired/);
    assert.match(f.audit(), /compaction.review.expired/);
  }
});

test("a senderless job expires a user partition without transport or access to a memory DB", async t => {
  const f = fixture({ review: { mergePush: false, modelButtons: false } });
  const { ctx, c, now, actions } = f;
  ctx.neoRoot = join(ctx.baseDbPath, "neo");
  ctx.host.capabilities = {};
  ctx.pool = null;
  ctx.createOwnerBoundNeoStore = p => createNeoStore(ctx.neoRoot, "acl-owner-v1:" + p.scope + ":" + p.agentId + ":" + p.key);
  const partition = buildRemPartitions(c).find(p => p.scope === "user");
  const userDir = ctx.createOwnerBoundNeoStore(partition).paths.workspaceDir;
  mkdirSync(join(userDir, ".adaptive-learning"), { recursive: true });
  const action = actions[0];
  Object.assign(action.aclBindings, { scope: "user", ownerUserId: c.userPrincipal });
  writeFileSync(join(userDir, ".adaptive-learning", "merge-proposals.jsonl"),
    JSON.stringify({ actions, status: "pending", proposedAt: now }) + "\n");
  const id = compactionProposalId(action);
  const cron = resolveMemoryRequestContext({ agentId, channel: "cron", workspaceDir: c.workspaceDir });
  t.mock.method(Date, "now", () => now + DAY);
  await f.restart().expire(cron);
  await f.restart().expire(cron);
  assert.match(readFileSync(join(userDir, "merge-reviews", id + ".jsonl"), "utf8"), /expired/);
  assert.equal(f.audit().split(id).length, 2);
});

test("a different DM inside an agent-private partition never enters the push", async () => {
  const f = fixture();
  for (const row of f.rows) row.sessionKey = "agent:reviewer:telegram:one:direct:77";
  await f.buttons.pushMerges(agentId, f.ids);
  assert.equal(f.messages.length, 0);
});

test("a typed approval expires at the exact deadline even after a last-millisecond preview", async t => {
  const f = fixture();
  const response = await f.ctx.modelReview.propose({
    memoryCtx: f.c, tool: "memory_forget", memoryId: f.actions[0].id, revision: "v2",
  });
  const id = response.content[0].text.split(" ").at(-1);
  const cutoff = JSON.parse(readFileSync(join(f.ctx.baseDbPath, "_reviews", agentId + ".pending.json"), "utf8"))[0].expiresAt;
  let now = cutoff - 1;
  t.mock.method(Date, "now", () => now);
  const preview = await f.ctx.modelReview.run(f.c, [id]);
  const nonce = preview.text.match(/confirm ([a-f0-9-]+)/)[1];
  now = cutoff;
  assert.match((await f.ctx.modelReview.run(f.c, ["confirm", nonce])).text, /expired/);
  assert.equal(f.writes(), 0);
  assert.match(f.audit(), /model.review.expired/);
});

test("button rejection invalidates the independent typed approval token too", async () => {
  const f = fixture();
  await f.propose();
  const id = f.messages[0].text.match(/[a-f0-9-]{36}/)[0];
  const preview = await f.ctx.modelReview.run(f.c, [id]);
  const nonce = preview.text.match(/confirm ([a-f0-9-]+)/)[1];
  assert.match((await f.tap(f.messages[0], 1)).text, /abgelehnt/);
  assert.match((await f.ctx.modelReview.run(f.c, ["confirm", nonce])).text, /unavailable/);
  await f.tap(f.messages[0]);
  assert.equal(f.writes(), 0);
});

function privateTurn(f, channel, { session = "direct", withId = false, allowed = false, accountId = "default", kinds = [] } = {}) {
  const sessionKey = session === "main" ? "agent:reviewer:main" : "agent:reviewer:" + channel + ":" + accountId + ":direct:42";
  const c = resolveMemoryRequestContext({
    agentId, channel, accountId, sessionKey, userId: senderId, chatId: senderId, chatKind: "private",
    workspaceDir: f.c.workspaceDir, conversationPrincipal: "proved",
  });
  const api = { config: {
    channels: { [channel]: { accounts: { [accountId]: { defaultTo: senderId, ...(allowed ? { allowFrom: [senderId] } : {}) } } } },
    bindings: [{ agentId, match: { channel, accountId } }],
  } };
  if (channel === "discord") {
    delete f.ctx.cfg.recall;
    for (const row of f.rows) row.sessionKey = sessionKey;
  }
  // The owner list may spell the agent differently from the host.
  if (channel === "webchat") f.ctx.cfg.recall = { contextWeighting: { owners: { [agentId.toUpperCase()]: ["webchat:42"] } } };
  const host = { runtime: { agent: { resolveAgentWorkspaceDir: () => c.workspaceDir } }, logger: f.ctx.host.logger };
  const transport = createReviewQuestions({ api, host, cfg: f.ctx.cfg, reviewButtons: f.buttons,
    resolveRegisteredMemoryContext: async () => c });
  f.ctx.host.capabilities.reviewTransport = transport;
  const messages = [];
  const send = m => { messages.push(m); return withId ? { messageId: "card-" + messages.length } : true; };
  const hook = { dispatchKind: "agent", dispatcher: {
    sendBlockReply(m) { kinds.push("block"); return send(m); },
    sendFinalReply(m) { kinds.push("final"); return send(m); }, getQueuedCounts: () => ({ final: messages.length }),
  } };
  const dispatch = (body, patch = {}) => transport.dispatch({
    ctx: { ChatType: "direct", Provider: channel, AccountId: accountId, SenderId: senderId, CommandAuthorized: true,
      ...(channel === "webchat" ? { ApprovalReviewerDeviceId: "bound", GatewayClientScopes: ["operator.admin"] } : {}),
      RawBody: body, ...patch },
    runId: "turn", sessionKey, sendPolicy: "allow",
  }, hook);
  return { c, api, dispatch, transport, messages, hook };
}

test("plain replies need the exact private page. Model text, groups and stale pages cannot confirm", async () => {
  const f = fixture({ long: true });
  const { dispatch, messages, c, transport } = privateTurn(f, "discord");
  await dispatch("hello");
  const reply = await f.ctx.modelReview.propose({ memoryCtx: c, tool: "memory_forget",
    memoryId: f.actions[0].id, revision: "v1" }, f.buttons.pushModel);
  assert.match(reply.content[0].text, /Bestätigungskarte/);
  const first = messages[0];
  const buttons = first.presentation.blocks[0].buttons;
  assert.deepEqual(buttons.map(b => b.label), ["Ja", "Nein"]);
  assert.match(first.text, /Nächste Seite/);
  const cmd = buttons[0].action.command;
  for (const patch of [{ SenderId: "7" }, { ChatType: "group" }, { InputProvenance: { kind: "inter_session" } },
    { SenderIsBot: true }, { CommandAuthorized: false }, { AccountId: "other" }]) {
    assert.equal(await dispatch(cmd, patch), undefined);
  }
  assert.equal(await dispatch("Ja"), undefined);
  assert.equal(f.writes(), 0);
  assert.equal((await dispatch(cmd)).handled, true);
  assert.equal(f.writes(), 0);
  const page = messages.at(-1);
  assert.match(page.text, /bestätigen/);
  await dispatch(cmd);
  assert.equal(f.writes(), 0);
  const quote = { ReplyToId: "reply", ReplyToBody: page.text };
  await dispatch("Ja", quote);
  await dispatch("Ja", quote);
  assert.equal(f.writes(), 1);
  transport.finish("turn");
  assert.equal(transport.active(c), null);
});

for (const channel of ["webchat", "discord"]) test(channel + " without private block delivery consumes no merge or model proposal", async () => {
  const f = fixture();
  const { dispatch, messages, c, api } = privateTurn(f, channel, { session: channel === "webchat" ? "main" : "direct" });
  if (channel === "discord") api.config.channels.discord.streaming = { mode: "progress", block: { enabled: true } };
  await f.buttons.pushMerges(agentId, f.ids, f.c);
  await dispatch("hello");
  const reply = await f.ctx.modelReview.propose({ memoryCtx: c, tool: "memory_forget",
    memoryId: f.actions[0].id, revision: "v1" }, f.buttons.pushModel);
  assert.equal(messages.length, 0);
  assert.match(reply.content[0].text, /review-op/);
  assert.equal(existsSync(join(f.ownerDir, "merge-reviews", [...f.ids][0] + ".push")), false);
  assert.equal(f.writes(), 0);
  if (channel === "discord") {
    api.config.channels.discord.streaming.mode = "off";
    await dispatch("hello");
    assert.equal(messages.length, 1);
  }
});

test("fallback queues cannot move between workspaces or send a second copy after a restart", async () => {
  const f = fixture();
  const { dispatch, messages } = privateTurn(f, "discord");
  await f.buttons.pushMerges(agentId, f.ids, { ...f.c, workspaceIdentity: "another" });
  await dispatch("hello");
  assert.equal(messages.length, 0);
  await f.buttons.pushMerges(agentId, f.ids, f.c);
  await dispatch("hello");
  await dispatch("hello again");
  assert.equal(messages.length, 1);
  const route = f.ctx.host.capabilities.reviewTransport.active;
  assert.equal(typeof route, "function");
  const next = privateTurn({ ...f, buttons: f.restart() }, "discord");
  await next.dispatch("hello again");
  assert.equal(next.messages.length, 0);
});

test("similarity notes never trigger a question or count toward a summary", async () => {
  const only = fixture({ hints: 6, count: 6 });
  await only.buttons.pushMerges(agentId, only.ids);
  assert.equal(only.messages.length, 0);
  const mixed = fixture({ hints: 5, count: 6 });
  await mixed.buttons.pushMerges(agentId, mixed.ids);
  assert.equal(mixed.messages.length, 1);
  assert.equal(mixed.messages[0].text.match(/ · Nutzer · /g)?.length, 2);
  assert.match(mixed.messages[0].text, /Alpha5/);
});

test("the app does not pick up a legacy waiting ticket for a similarity note", async () => {
  const f = fixture({ hints: 1 });
  const { dispatch, messages } = privateTurn(f, "webchat", { session: "main" });
  await f.buttons.pushMerges(agentId, f.ids, f.c);
  await dispatch("hello");
  assert.equal(messages.length, 0);
});

for (const model of [true, false]) test((model ? "review-op" : "merge") + " binds quoted answers to the sent message and uses a neutral expiry", async () => {
  const f = fixture();
  const { dispatch, messages, c } = privateTurn(f, "discord", { withId: true, allowed: true });
  if (!model) await f.buttons.pushMerges(agentId, f.ids, f.c);
  await dispatch("hello");
  if (model) await f.ctx.modelReview.propose({ memoryCtx: c, tool: "memory_forget",
    memoryId: f.actions[0].id, revision: "v1" }, f.buttons.pushModel);
  const ReplyToBody = messages[0].text;
  await dispatch("Nein", { ReplyToId: "copy", ReplyToBody });
  await dispatch("Nein", { ReplyToId: "card-1", ReplyToBody });
  assert.match(messages.at(-1).text, /abgelehnt/i);
  await dispatch("Nein", { ReplyToId: "card-1", ReplyToBody });
  assert.match(messages.at(-1).text, /Abgelaufen/);
  assert.doesNotMatch(messages.at(-1).text, /neueste Review/);
});

for (const model of [true, false]) test((model ? "review-op" : "merge") + " still accepts an authorized Discord DM without allowFrom when morning buttons are off", async () => {
  const f = fixture();
  f.ctx.cfg.review.morningButtons = false;
  const { dispatch, messages, c } = privateTurn(f, "discord");
  if (!model) await f.buttons.pushMerges(agentId, f.ids, f.c);
  await dispatch("hello");
  if (model) await f.ctx.modelReview.propose({ memoryCtx: c, tool: "memory_forget",
    memoryId: f.actions[0].id, revision: "v1" }, f.buttons.pushModel);
  assert.equal(messages.length, 1);
  const no = messages[0].presentation.blocks[0].buttons[1].action.command;
  assert.equal((await dispatch(no)).handled, true);
  assert.match(messages.at(-1).text, /abgelehnt/i);
});

for (const model of [true, false]) test((model ? "review-op" : "merge") + " matches the v7.29.3 private dispatcher with morning buttons off", async () => {
  // v7.29.3 sends pages as blocks, accepts a quoted card by reference and
  // returns a final result on rejection. No outbound allowFrom is required.
  for (const accountId of ["work-", "auto", "last", "default"]) {
    const f = fixture({ review: { morningButtons: false }, long: true });
    const kinds = [];
    const { dispatch, messages, c } = privateTurn(f, "discord", { accountId, withId: true, kinds });
    if (!model) await f.buttons.pushMerges(agentId, f.ids, f.c);
    // A morning reference is ordinary input to the 7.29.3 dispatcher.
    await dispatch("Ja m0123456789abcdef");
    if (model) await f.ctx.modelReview.propose({ memoryCtx: c, tool: "memory_forget",
      memoryId: f.actions[0].id, revision: "v1" }, f.buttons.pushModel);
    assert.deepEqual(kinds, ["block"], accountId);
    assert.match(messages[0].text, /Nächste Seite/);
    const next = await dispatch("Ja", { ReplyToId: "quote", ReplyToBody: messages[0].text + "\n[PLUR1BUS m0123456789abcdef]" });
    assert.equal(next.queuedFinal, true);
    assert.deepEqual(kinds, ["block", "block"]);
    assert.equal(await dispatch("Ja m0123456789abcdef"), undefined);
    const result = await dispatch(messages[1].presentation.blocks[0].buttons[1].action.command);
    assert.deepEqual(result.queuedFinal, { messageId: "card-3" });
    assert.deepEqual(kinds, ["block", "block", "final"]);
    assert.match(messages[2].text, /abgelehnt/i);
  }
});

test("buttons off ignores morning references with merge and model handlers active", async () => {
  const { buttons, c } = fixture({ review: { morningButtons: false } });
  for (const action of ["p", "r"]) {
    assert.equal(await buttons.click({ payload: action + ":m" + "a".repeat(48) }), null);
    assert.ok((await buttons.click({ payload: action + ":" + "a".repeat(48) })).text);
  }
  assert.equal(await buttons.question({ memoryCtx: { ...c, channel: "discord" } }, { ref: "m" + "a".repeat(16), yes: true }), null);
});

test("manual list, preview and rejection exclude other DMs in the same partition", async () => {
  for (const account of ["one", "group"]) {
    const f = fixture();
    const [id] = f.ids;
    const run = async (...args) => (await runMergeReview(f.ctx, f.c, args)).text;
    for (const row of f.rows) row.sessionKey = "agent:reviewer:telegram:" + account + ":direct:77";
    assert.doesNotMatch(await run("list"), new RegExp(id));
    assert.doesNotMatch(await run("preview", id), /Alpha|merges accept/);
    assert.doesNotMatch(await run("reject", id), /Rejected/);
    for (const row of f.rows) row.sessionKey = sessionKey;
    assert.match(await run("preview", id), /Alpha/);
  }
});

test("merge summary filters before reserving markers and rechecks every rejection", async () => {
  const f = fixture({ count: 8 });
  const ids = [...f.ids];
  const foreign = index => { for (const row of f.rows.slice(index * 2, index * 2 + 2)) row.sessionKey = "agent:reviewer:telegram:one:dm:77"; };
  foreign(6);
  foreign(7);
  await f.buttons.pushMerges(agentId, f.ids);
  assert.match(f.messages[0].text, /6/);
  const review = id => join(f.ownerDir, "merge-reviews", id);
  assert.throws(() => statSync(review(ids[6] + ".push")), { code: "ENOENT" });
  foreign(0);
  await f.tap(f.messages[0], 1);
  assert.throws(() => statSync(review(ids[0] + ".jsonl")), { code: "ENOENT" });
  assert.match(readFileSync(review(ids[1] + ".jsonl"), "utf8"), /rejected/);
});

test("Telegram model ticket can be consumed before receipt and never reappears", async () => {
  const f = fixture();
  let card, result;
  f.ctx.host.capabilities.reviewTransport.owner = () => ({ memoryCtx: f.c, async send(message) {
    card = message;
    result = await f.tap(card);
    return { messageId: "late" };
  } });
  await f.propose();
  assert.equal(f.writes(), 1, result?.text);
  assert.match((await f.tap(card)).text, /Abgelaufen/);
  assert.equal(f.writes(), 1);
});

for (const ok of [true, false]) test("Telegram merge ticket follows late delivery, ok=" + ok, async t => {
  const f = fixture();
  const started = Promise.withResolvers(), receipt = Promise.withResolvers();
  f.ctx.host.capabilities.reviewTransport.owner = () => ({ memoryCtx: f.c, send(m) { started.resolve(m); return receipt.promise; } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delivery = f.buttons.pushMerges(agentId, f.ids);
  const card = await started.promise;
  t.mock.timers.tick(5000);
  await delivery;
  receipt.resolve(ok);
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await f.tap(card, 1)).text, ok ? /abgelehnt/i : /Abgelaufen/);
});

test("broken tickets neither block another agent's pickup nor stop expiry", async t => {
  const f = fixture();
  const { dispatch, messages } = privateTurn(f, "discord");
  await f.buttons.pushMerges(agentId, f.ids, f.c);
  const dir = join(f.ctx.baseDbPath, "_reviews", "buttons");
  const broken = join(dir, "0".repeat(64) + ".json");
  writeFileSync(broken, '{"agentId":"foreign-private"');
  await dispatch("hello");
  assert.equal(messages.length, 1);
  t.mock.method(Date, "now", () => f.now + DAY * 2);
  await f.buttons.expire(f.c);
  assert.deepEqual(readdirSync(dir), ["0".repeat(64) + ".json"]);
  assert.ok(f.warnings.length >= 2);
  assert.doesNotMatch(f.warnings.join(" "), /foreign-private/);
});

test("Telegram cards require inline buttons in the effective private bot account", async () => {
  for (const capabilities of [{ inlineButtons: "group" }, { inlineButtons: "off" }, ["other"]]) {
    const f = fixture();
    const telegram = { capabilities: { inlineButtons: "all" }, accounts: { one: { capabilities } } };
    const { owner } = f.ctx.host.capabilities.reviewTransport;
    const transport = createReviewQuestions({ api: { config: { channels: { telegram } } }, cfg: f.ctx.cfg, host: f.ctx.host });
    f.ctx.host.capabilities.reviewTransport = { ...transport, owner };
    await f.buttons.pushMerges(agentId, f.ids);
    assert.equal(f.messages.length, 0);
    assert.equal(existsSync(join(f.ownerDir, "merge-reviews", [...f.ids][0] + ".push")), false);
    assert.match((await f.propose()).content[0].text, /review-op/);
    telegram.accounts.one.capabilities = { inlineButtons: "dm" };
    await f.buttons.pushMerges(agentId, f.ids);
    assert.equal(f.messages.length, 1);
  }
});

test("legacy DM merge list, preview, confirmation and bulk rejection require the proved owner each time", async () => {
  const f = fixture({ count: 6 });
  const [id] = f.ids;
  const owners = f.ctx.cfg.recall.contextWeighting.owners;
  const run = (...args) => runMergeReview(f.ctx, f.c, args);
  const nonce = (await run("preview", id)).text.match(/merges accept (\S+)/)[1];
  owners[agentId] = ["telegram:77"];
  assert.match((await run("list")).text, /No pending/);
  assert.doesNotMatch((await run("preview", id)).text, /Alpha/);
  assert.doesNotMatch((await run("accept", nonce)).text, /Accepted/);
  assert.doesNotMatch((await run("reject", id)).text, /Rejected/);
  await f.buttons.pushMerges(agentId, f.ids);
  assert.equal(f.messages.length, 0);
  assert.equal(existsSync(join(f.ownerDir, "merge-reviews", id + ".push")), false);
  owners[agentId] = ["telegram:42"];
  await f.buttons.pushMerges(agentId, f.ids);
  delete owners[agentId];
  await f.tap(f.messages[0], 1);
  assert.equal(existsSync(join(f.ownerDir, "merge-reviews", id + ".jsonl")), false);
  f.ctx.host.config = () => ({ channels: { telegram: { accounts: { one: { allowFrom: ["42"] } } } } });
  assert.match((await run("preview", id)).text, /Alpha/);
  for (const row of f.rows) row.origin = "unknown";
  assert.match((await run("list")).text, /No pending/);
});

test("empty account capabilities inherit the Telegram channel restriction", () => {
  for (const inlineButtons of ["off", "group"]) {
    const telegram = { capabilities: { inlineButtons }, accounts: { Work: { capabilities: [] } } };
    const transport = createReviewQuestions({ api: { config: { channels: { telegram } } } });
    const target = { channel: "telegram", accountId: "work" };
    assert.equal(transport.supportsCards(target, true), false);
    telegram.accounts.Work.capabilities = ["inlineButtons"];
    assert.equal(transport.supportsCards(target, true), true);
  }
});

for (const morningButtons of [false, true]) {
  for (const outcome of ["deliveredNotVisible", "cancelled", "failedBeforeSend", "failedAfterSend", "delivered"]) {
    test("Discord merge and model delivery " + outcome + ", morningButtons=" + morningButtons, async () => {
      const f = fixture({ review: { morningButtons } });
      const { hook, c, messages, dispatch } = privateTurn(f, "discord");
      const counts = { delivered: 1 }; // A visible unrelated block was already sent.
      let settled = 0;
      const dispatcher = hook.dispatcher;
      dispatcher.supportsSettledReceipt = true;
      dispatcher.getQueuedCounts = () => ({ block: 1 + messages.length });
      dispatcher.waitForIdle = async () => {
        if (settled < messages.length) {
          counts[outcome] = (counts[outcome] ?? 0) + 1;
          settled++;
        }
        return { counts: { block: { ...counts } } };
      };
      await f.buttons.pushMerges(agentId, f.ids, f.c);
      await dispatch("hello");
      const marker = join(f.ownerDir, "merge-reviews", [...f.ids][0] + ".push");
      const visible = outcome === "delivered";
      const reserved = visible || outcome === "failedAfterSend";
      assert.equal(existsSync(marker), reserved);
      assert.equal(f.warnings.filter(line => line.includes("discord_not_sent")).length, reserved ? 0 : 1);
      const response = await f.ctx.modelReview.propose({ memoryCtx: c, tool: "memory_forget",
        memoryId: f.actions[0].id, revision: "v1" }, f.buttons.pushModel);
      assert.equal(/review-op/.test(response.content[0].text), !visible);
      const [entry] = JSON.parse(readFileSync(join(f.ctx.baseDbPath, "_reviews", agentId + ".pending.json")));
      assert.equal(Boolean(entry.sent), visible);
      assert.equal(settled, 2);
      await dispatch("hello");
      assert.equal(messages.length, reserved ? 2 : 3);
    });
  }
}

for (const replaced of [false, true]) test("late negative Discord receipt releases only the original merge reservation, replaced=" + replaced, async t => {
  const f = fixture();
  const { dispatch, hook, messages } = privateTurn(f, "discord");
  const receipt = Promise.withResolvers(), started = Promise.withResolvers();
  Object.assign(hook.dispatcher, { supportsSettledReceipt: true, getQueuedCounts: () => ({ block: messages.length }),
    waitForIdle() { started.resolve(); return receipt.promise; } });
  await f.buttons.pushMerges(agentId, f.ids, f.c);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = dispatch("hello");
  await started.promise;
  t.mock.timers.tick(5000);
  await first;
  await dispatch("hello");
  assert.equal(messages.length, 1);
  const marker = join(f.ownerDir, "merge-reviews", [...f.ids][0] + ".push");
  if (replaced) writeFileSync(marker, "replacement");
  receipt.resolve({ counts: { block: { cancelled: 1 } } });
  await new Promise(resolve => setImmediate(resolve));
  if (replaced) assert.equal(readFileSync(marker, "utf8"), "replacement");
  else assert.equal(existsSync(marker), false);
});

test("V1-3 inbound Discord uses the unique normalized account defaultTo for private dialogues", async () => {
  const f = fixture({ review: { morningButtons: false } });
  const { api, dispatch, transport, c } = privateTurn(f, "discord", { accountId: "work" });
  const discord = api.config.channels.discord;
  discord.defaultTo = "42";
  discord.accounts = { Work: { defaultTo: "77" } };
  await dispatch("hello");
  assert.equal(transport.active(c), null);
  discord.accounts.Work.defaultTo = "42";
  api.config.bindings[0].match.accountId = "Work";
  await dispatch("hello");
  assert.ok(transport.active(c));
  transport.finish("turn");
  discord.accounts.work = { defaultTo: "42" };
  await dispatch("hello");
  assert.equal(transport.active(c), null);
  f.ctx.cfg.recall = { contextWeighting: { owners: { [agentId]: ["discord:42"] } } };
  await dispatch("hello");
  assert.equal(transport.active(c), null);
});

test("N52-1-3 incoming Discord review dialogs recognize explicit direct default recipients", async () => {
  for (const recipient of ["discord:user:42", "<@42>", "discord:user:43", "channel:42"]) {
    const f = fixture({ review: { morningButtons: false } });
    const { api, dispatch, transport, c } = privateTurn(f, "discord", { accountId: "work" });
    api.config.channels.discord.accounts.work.defaultTo = recipient;
    await dispatch("hello");
    assert.equal(Boolean(transport.active(c)), ["discord:user:42", "<@42>"].includes(recipient), recipient);
    transport.finish("turn");
  }
});

test("N60-G-9 a review reference that cannot be written leaves no temp file", async () => {
  const f = fixture();
  const write = fs.writeFileSync;
  let failed = 0;
  try {
    fs.writeFileSync = (path, data, options) => {
      if (!/\.tmp$/.test(String(path))) return write(path, data, options);
      write(path, data.slice(0, 10), options);
      failed++;
      throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    };
    syncBuiltinESMExports();
    await f.propose().catch(() => {});
  } finally {
    fs.writeFileSync = write;
    syncBuiltinESMExports();
  }
  assert.ok(failed > 0);
  assert.deepEqual(readdirSync(f.ctx.baseDbPath, { recursive: true }).filter(name => /\.tmp$/.test(String(name))), []);
});
