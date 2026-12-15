import { createReviewQuestions } from "../adapter/openclaw/review-questions.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
      sourceMessageRole: "user", vector: [1, 0], category: "fact", createdAt: now,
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
  const cfg = { language: "de", review };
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

function privateTurn(f, channel, { session = "direct" } = {}) {
  const accountId = "default";
  const sessionKey = session === "main" ? "agent:reviewer:main" : "agent:reviewer:" + channel + ":default:direct:42";
  const c = resolveMemoryRequestContext({
    agentId, channel, accountId, sessionKey, userId: senderId, chatId: senderId, chatKind: "private",
    workspaceDir: f.c.workspaceDir, conversationPrincipal: "proved",
  });
  const api = { config: {
    channels: { [channel]: { accounts: { default: { defaultTo: senderId } } } },
    bindings: [{ agentId, match: { channel, accountId } }],
  } };
  if (channel === "webchat") f.ctx.cfg.recall = { contextWeighting: { owners: { [agentId]: ["webchat:42"] } } };
  const host = { runtime: { agent: { resolveAgentWorkspaceDir: () => c.workspaceDir } }, logger: f.ctx.host.logger };
  const transport = createReviewQuestions({ api, host, cfg: f.ctx.cfg, reviewButtons: f.buttons,
    resolveRegisteredMemoryContext: async () => c });
  f.ctx.host.capabilities.reviewTransport = transport;
  const messages = [];
  const send = m => { messages.push(m); return true; };
  const hook = { dispatchKind: "agent", dispatcher: {
    sendBlockReply: send, sendFinalReply: send, getQueuedCounts: () => ({ final: messages.length }),
  } };
  const dispatch = (body, patch = {}) => transport.dispatch({
    ctx: { ChatType: "direct", Provider: channel, AccountId: accountId, SenderId: senderId, CommandAuthorized: true,
      ...(channel === "webchat" ? { ApprovalReviewerDeviceId: "bound", GatewayClientScopes: ["operator.admin"] } : {}),
      RawBody: body, ...patch },
    runId: "turn", sessionKey, sendPolicy: "allow",
  }, hook);
  return { c, api, dispatch, transport, messages };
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

test("app fallback defers a merge to the authorized workspace, binds the device, and supports a typed No", async () => {
  const f = fixture();
  const { dispatch, messages } = privateTurn(f, "webchat", { session: "main" });
  await f.buttons.pushMerges(agentId, f.ids, f.c);
  for (const patch of [{ GatewayClientScopes: ["operator.read"] }, { ApprovalReviewerDeviceId: "" },
    { SenderId: "7" }, { ChatType: "group" }]) await dispatch("hello", patch);
  assert.equal(messages.length, 0);
  await dispatch("hello");
  assert.equal(messages.length, 1);
  const ref = messages[0].text.match(/\[PLUR1BUS ([a-f0-9]{16})\]/)[1];
  await dispatch("Nein " + ref, { ApprovalReviewerDeviceId: "different" });
  const receipt = join(f.ownerDir, "merge-reviews", [...f.ids][0] + ".jsonl");
  assert.throws(() => readFileSync(receipt), { code: "ENOENT" });
  await dispatch("Nein " + ref);
  assert.match(readFileSync(receipt, "utf8"), /rejected/);
  await dispatch("hello");
  assert.equal(messages.length, 3);
  assert.equal(f.writes(), 0);
});

test("an app review in the main session needs a mapped owner and a live authenticated device", async () => {
  const f = fixture();
  const { dispatch, messages, c } = privateTurn(f, "webchat", { session: "main" });
  await dispatch("hello");
  await f.ctx.modelReview.propose({ memoryCtx: c, tool: "memory_forget",
    memoryId: f.actions[0].id, revision: "v1" }, f.buttons.pushModel);
  const cmd = messages[0].presentation.blocks[0].buttons[0].action.command;
  await dispatch(cmd, { ApprovalReviewerDeviceId: "different" });
  assert.equal(f.writes(), 0);
  await dispatch(cmd);
  assert.equal(f.writes(), 1);
  f.ctx.cfg.recall.contextWeighting.owners = {};
  assert.equal(f.ctx.modelReview.canPropose(c), false);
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
