import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createMinimalMaintenance } from "../engine/recall/minimal-maintenance.js";
import { createPromptContextAssembler } from "../engine/recall/assemble-prompt-context.js";
import { createStubHost } from "../lib/host-services.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { deliverReminderNudge } from "../lib/reminder-delivery.js";
import { addPendingReminder, readPendingReminders } from "../lib/reminder-pending.js";
import { saveReminder } from "../lib/reminder-store.js";
import { createBackgroundMemoryScheduler } from "../lib/runtime-scheduler.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";

const agentId = "main";
const ownerDm = "agent:main:telegram:default:direct:42";
const otherDm = "agent:main:telegram:default:direct:43";
const groupA = "agent:main:telegram:group:-1";
const groupB = "agent:main:telegram:group:-2";
const main = "agent:main:main";
const dueAt = Date.now() - 5_000;
const owners = { main: ["telegram:42"] };
const userTurn = { origin: "user", background: false };
const prompt = "What should I do next?";
const log = { info() {}, warn() {}, debug() {} };

test("the prompt assembler caches blockless recall values unchanged", async (t) => {
  const runtimeScheduler = createBackgroundMemoryScheduler({ config: { pressureGateEnabled: false }, logger: log });
  const runRecall = t.mock.method(runtimeScheduler, "runRecall");
  const value = { prependContext: "Maintenance context" };
  const assemble = createPromptContextAssembler({
    host: { logger: log },
    runtimeScheduler,
    runMinimalBeforePromptMaintenance: async () => value,
  });

  await assemble({ trigger: "cron", prompt: "Nightly maintenance" }, { agentId }, {
    signal: new AbortController().signal,
  });

  const scheduled = await runRecall.mock.calls[0].result;
  assert.equal(scheduled.ok, true);
  assert.equal(scheduled.value, value);
  assert.equal(runtimeScheduler.status().recall.cacheSize, 1);
});

function readSqlStrings(sql) {
  // Match LanceDB's literal syntax: doubled quotes and literal backslashes.
  return [...sql.matchAll(/'((?:[^']|'')*)'/g)].map(([, value]) => value.replace(/''/g, "'"));
}

function filterSql(rows, where) {
  if (where.startsWith("id IN")) {
    const ids = readSqlStrings(where);
    return rows.filter((row) => ids.includes(row.id));
  }
  const workspaceClause = /workspaceKey (?:= |IN \()('(?:[^']|'')*'(?:, '(?:[^']|'')*')*)/.exec(where)?.[1];
  const workspaceKeys = workspaceClause ? readSqlStrings(workspaceClause) : null;
  const session = readSqlStrings(/sessionKey = ('(?:[^']|'')*')/.exec(where)?.[1] || "")[0];
  const key = /reminderKey = '([^']*)'/.exec(where)?.[1];
  return rows.filter((row) =>
    (!where.includes("memoryKind = 'reminder'") || row.memoryKind === "reminder")
    && (!workspaceKeys || (workspaceKeys.includes(row.workspaceKey) && row.storedBy === agentId))
    && (!key || row.reminderKey === key)
    && (!where.includes("remindAt <=") || (row.remindAt > 0 && row.remindAt <= Date.now()
      && (["scheduled", "due"].includes(row.reminderStatus)
        || (where.includes("reminderStatus IN ('dispatched', 'failed')") && ["dispatched", "failed"].includes(row.reminderStatus)))))
    && (!session || row.sessionKey === session || row.sessionKey?.startsWith(session + ":")
      || (!row.sessionKey && where.includes("sessionKey IS NULL"))),
  );
}

function fixture({ workspaceDir = makeTempDir("z11-reminder-origin-"), workspaceKey = workspaceDir } = {}) {
  const pendingPath = join(workspaceDir, ".adaptive-learning", "reminders",
    workspaceKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64), agentId, "pending-reminders.json");
  const rows = [];
  const writes = [];
  const queries = [];
  let onQuery = () => {};
  const db = {
    init: async () => true,
    search: async () => [],
    store: async (row) => rows.push(row),
    table: {
      query() {
        let where = "";
        let limit = Infinity;
        let offset = 0;
        return {
          where(value) { where = value; return this; },
          limit(value) { limit = value; return this; },
          offset(value) { offset = value; return this; },
          async toArray() {
            queries.push(where);
            onQuery(where);
            return filterSql(rows, where).slice(offset, offset + limit);
          },
        };
      },
      vectorSearch: () => ({ limit: () => ({ toArray: async () => [] }) }),
      countRows: async (where = "") => filterSql(rows, where).length,
      async update({ where, values }) {
        const id = /id = '([^']+)'/.exec(where)[1];
        const row = rows.find((row) => row.id === id);
        const expected = /reminderStatus = '([^']+)'/.exec(where)?.[1];
        if (!row || (expected && row.reminderStatus !== expected)) return { rowsUpdated: 0 };
        writes.push(id);
        Object.assign(row, values);
        return { rowsUpdated: 1 };
      },
    },
  };
  const lease = async (_agentId, fn) => fn(db);
  const pool = {
    withDb: lease, withWriteDb: lease, withAuthoritativeReadDb: lease,
    withReadDbs: async (_agentId, fn) => fn([{ namespace: null, db }]),
  };
  const resolve = (sessionKey, userId, chatKind) => resolveMemoryRequestContext({
    agentId, workspaceDir, userId, sessionKey, chatKind, channel: "telegram", accountId: "default",
  });
  const seed = (sessionKey, fields = {}) => {
    const row = {
      id: randomUUID(), text: "Review the delivery schedule", agentId, storedBy: agentId, workspaceKey,
      memoryKind: "reminder", remindAt: dueAt, remindedAt: 0, reminderStatus: "scheduled", sessionKey, ...fields,
    };
    rows.push(row);
    return row;
  };
  const queue = (row) => addPendingReminder(workspaceDir, workspaceKey, agentId, row);
  const args = (sessionKey, userId, extra = {}) => ({
    event: { prompt }, hookCtx: { agentId, workspaceDir, sessionKey },
    hasInbound: true, memoryCtx: resolve(sessionKey, userId), workspaceDir, workspaceKey,
    agentId, owners, logger: log, ...extra,
  });
  return { workspaceDir, pendingPath, rows, writes, db, pool, queries, resolve, seed, queue, args,
    onQuery: (fn) => { onQuery = fn; },
    pendingBytes: () => readFile(pendingPath),
    pending: async () => (await readPendingReminders(workspaceDir, workspaceKey, agentId)).pending || {},
    deliver: (sessionKey, userId, extra) => deliverReminderNudge(db, args(sessionKey, userId, extra)),
  };
}

for (const [label, origin, destination, user] of [
  ["direct to group", ownerDm, groupA, "42"],
  ["direct to another person's direct chat", otherDm, ownerDm, "42"],
  ["group to another group", groupA, groupB, "42"],
  ["group to itself", groupA, groupA, "42"],
]) {
  for (const queued of [false, true]) {
    test(`${label} withholds reminder through ${queued ? "pending" : "DB"} delivery`, async () => {
      const f = fixture();
      const row = f.seed(origin, { reminderStatus: queued ? "pending" : "scheduled" });
      await f.queue(queued ? row : { id: randomUUID(), text: "future", remindAt: Date.now() + 60_000 });
      const before = await f.pendingBytes();
      assert.equal(await f.deliver(destination, user), "");
      assert.deepEqual(f.writes, []);
      assert.equal(row.reminderStatus, queued ? "pending" : "scheduled");
      assert.equal(row.remindedAt, 0);
      assert.deepEqual(await f.pendingBytes(), before);
    });
  }
}

for (const [label, origin, destination, persistedKey] of [
  ["DM thread", ownerDm + ":thread:7", ownerDm + ":thread:8", ownerDm],
  ["DM heartbeat key normalization", ownerDm + ":heartbeat", ownerDm + ":thread:8", ownerDm],
  ["DM thread with heartbeat suffix", ownerDm + ":thread:7:heartbeat", ownerDm, ownerDm],
  ["main session", main, main, main],
]) {
  test(`saveReminder and delivery agree on ${label}`, async () => {
    const f = fixture();
    const row = await saveReminder(f.db, {
      text: "Check the delivery", remindAt: dueAt, agentId, workspaceKey: f.workspaceDir,
      sessionKey: origin, origin: "dm", ownerUserId: f.resolve(origin, "42").userPrincipal,
    });
    assert.equal(row.sessionKey, persistedKey);
    assert.equal(row.origin, "dm");
    assert.equal(row.ownerUserId, f.resolve(origin, "42").userPrincipal);
    assert.match(await f.deliver(destination, "42"), /Check the delivery/);
    assert.equal(row.reminderStatus, "presented");
    assert.ok(row.remindedAt >= dueAt);
  });
}

test("reminder dedupe binds the same text and time to its chat and proved sender", async () => {
  const f = fixture();
  const opts = { agentId, workspaceKey: f.workspaceDir, text: "Check the delivery", remindAt: dueAt, origin: "dm" };
  const ownerUserId = f.resolve(ownerDm, "42").userPrincipal;
  const first = await saveReminder(f.db, { ...opts, sessionKey: ownerDm, ownerUserId });
  const same = await saveReminder(f.db, { ...opts, sessionKey: ownerDm + ":thread:7", ownerUserId });
  const otherSender = await saveReminder(f.db, { ...opts, sessionKey: ownerDm, ownerUserId: f.resolve(ownerDm, "43").userPrincipal });
  const otherChat = await saveReminder(f.db, { ...opts, sessionKey: otherDm, ownerUserId });
  assert.equal(same.id, first.id);
  assert.equal(new Set([first.id, otherSender.id, otherChat.id]).size, 3);
});

test("in a shared session two different proofs prevent delivery, with proof optional on the receiving turn", async () => {
  const f = fixture();
  const ownerUserId = f.resolve(main, "42").userPrincipal;
  const row = f.seed(main, { ownerUserId });
  assert.equal(await f.deliver(main, "43"), "");
  assert.equal(row.reminderStatus, "scheduled");
  assert.match(await f.deliver(main, "42"), /Review the delivery schedule/);
  const unproved = f.seed(main, { ownerUserId, text: "Second reminder for this session" });
  assert.match(await f.deliver(main), /Second reminder for this session/);
  assert.equal(unproved.reminderStatus, "presented");
});

test("legacy rows and orphaned queue entries need the proved peer of the owner's DM", async () => {
  const f = fixture();
  const row = f.seed("", { text: "Legacy row" });
  const orphan = { id: randomUUID(), text: "Legacy orphan", remindAt: dueAt };
  await f.queue(orphan);
  for (const [sessionKey, userId, extra] of [
    [otherDm, "43"], [main, "42"], [groupA, "42"], [ownerDm, undefined], [ownerDm, "43"],
    [ownerDm, "42", { hostConfig: { session: { mainKey: "telegram:default:direct:42" } } }],
    [ownerDm, "42", { owners: {} }],
    [ownerDm, "42", { memoryCtx: f.resolve(ownerDm, "42", "group") }],
  ]) assert.equal(await f.deliver(sessionKey, userId, extra), "");
  assert.deepEqual(f.writes, []);
  assert.ok((await f.pending())[orphan.id]);
  const result = await f.deliver(ownerDm + ":thread:7", "42");
  assert.match(result, /Legacy row/);
  assert.match(result, /Legacy orphan/);
  assert.deepEqual(f.writes, [row.id]);
  assert.deepEqual(await f.pending(), {});
});

test("queued DB rows supply origin and only queued delivered IDs are removed", async () => {
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "pending" });
  const foreign = f.seed(otherDm, { reminderStatus: "pending", text: "Private to 43" });
  await f.queue(row);
  await f.queue(foreign);
  const result = await f.deliver(ownerDm, "42");
  assert.match(result, /Review the delivery schedule/);
  assert.doesNotMatch(result, /Private to 43/);
  assert.equal(row.reminderStatus, "presented");
  assert.equal(foreign.reminderStatus, "pending");
  assert.equal(foreign.remindedAt, 0);
  assert.deepEqual(Object.keys(await f.pending()), [foreign.id]);
});

test("a queued nudge preserves a failed dispatch's scheduled external retry", async () => {
  const f = fixture();
  const nextDispatchAttemptAt = Date.now() + 60_000;
  const row = f.seed(ownerDm, { reminderStatus: "failed", nextDispatchAttemptAt });
  await f.queue(row);
  assert.match(await f.deliver(ownerDm, "42"), /Review the delivery schedule/);
  assert.equal(row.reminderStatus, "failed");
  assert.equal(row.nextDispatchAttemptAt, nextDispatchAttemptAt);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(await f.pending(), {});
});

test("delivery logs only counts, at info no more than once an hour for the agent", async (t) => {
  const f = fixture();
  f.seed(otherDm, { text: "Never log this text" });
  const info = [];
  const debug = [];
  const logger = { info: (line) => info.push(line), debug: (line) => debug.push(line) };
  const hour = 60 * 60 * 1000;
  let now = Date.now() + hour;
  t.mock.method(Date, "now", () => now);
  await f.deliver(ownerDm, "42", { logger });
  await f.deliver(ownerDm, "42", { logger });
  now += hour;
  await f.deliver(ownerDm, "42", { logger });
  const expected = "plur1bus-reminder: agent=main withheld=1 delivered=0";
  assert.deepEqual(info, [expected, expected]);
  assert.deepEqual(debug, [expected]);
});

test("more than 50 foreign rows, including with another proof in the same session, leave room for a visible due row", async () => {
  const f = fixture();
  const foreignUser = f.resolve(ownerDm, "43").userPrincipal;
  for (let i = 0; i < 55; i++) {
    f.seed(otherDm);
    f.seed(ownerDm, { ownerUserId: foreignUser });
  }
  const visible = f.seed(ownerDm, { text: "Visible reminder after all the others" });
  assert.match(await f.deliver(ownerDm, "42"), /Visible reminder after all the others/);
  assert.deepEqual(f.writes, [visible.id]);
  assert.ok(f.queries.some((where) => where.includes(`sessionKey = '${ownerDm}'`)));
});

test("the read-only path pages an old table without sessionKey and does not migrate it", async () => {
  const f = fixture();
  f.db.schemaFieldNames = new Set(["id", "memoryKind", "workspaceKey", "remindAt"]);
  for (let i = 0; i < 101; i++) f.seed(undefined, { status: "archived" });
  const row = f.seed(undefined);
  assert.equal(await f.deliver(otherDm, "43"), "");
  assert.match(await f.deliver(ownerDm, "42"), /Review the delivery schedule/);
  assert.deepEqual(f.writes, [row.id]);
  assert.ok(f.queries.every((where) => !where.includes("sessionKey")));
});

test("cancellation during the reminder read leaves the table and queue untouched", async () => {
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "pending" });
  await f.queue(row);
  const before = await f.pendingBytes();
  const controller = new AbortController();
  f.onQuery((where) => { if (where.startsWith("id IN")) controller.abort(); });
  await assert.rejects(() => f.deliver(ownerDm, "42", { signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(f.writes, []);
  assert.equal(row.reminderStatus, "pending");
  assert.equal(row.remindedAt, 0);
  assert.deepEqual(await f.pendingBytes(), before);
});

function reminderCommands(f, workspace = { workspaceDir: f.workspaceDir }) {
  const command = createPlur1busCommandRunner({
    host: { logger: log }, pool: f.pool, cfg: { recall: { contextWeighting: { owners, enabled: false } } },
    checkArgsLength: () => null, checkAuth: (_ctx, _options, commandCtx) => commandCtx.denied ? { text: "Denied" } : null,
    getNeoStore: () => ({}), resolveCommandLocale: () => ({ lang: "en" }),
    parsePlur1busArgs: ({ args }) => args.split(" "),
    knownPlur1busActions: new Set(["reminders"]),
    obsidianActionNames: new Set(),
    isDestructiveAction: (_action, sub) => sub === "cancel",
    isSensitiveChatRead: () => false,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) },
  });
  return (sub, sessionKey = ownerDm, user = "42", denied) => command({
    ...workspace, args: `reminders ${sub}`, denied,
  }, [], {
    memoryCtx: f.resolve(sessionKey, user),
  });
}

test("reminders list and cancel respect the delivery ACL and the destructive command check", async () => {
  const f = fixture();
  const future = Date.now() + 60_000;
  const a = f.seed(ownerDm, { text: "Owner-only future reminder", remindAt: BigInt(future) });
  const b = f.seed(otherDm, { text: "Other user's future reminder", remindAt: future });
  const legacy = f.seed("", { text: "Legacy reminder", remindAt: future });
  const notReminder = f.seed(ownerDm, { memoryKind: "memory" });
  const run = reminderCommands(f);
  const listed = await run("list", ownerDm, "42");
  assert.match(listed.text, /Owner-only future reminder/);
  assert.match(listed.text, /Legacy reminder/);
  assert.doesNotMatch(listed.text, /Other user's/);
  assert.match((await run("list", groupA, "42")).text, /No open reminders/);
  assert.doesNotMatch((await run("list", otherDm, "43")).text, /Legacy reminder/);
  const unknown = await run(`cancel ${randomUUID()}`, ownerDm, "42");
  for (const id of [b.id, notReminder.id]) assert.deepEqual(await run(`cancel ${id}`, ownerDm, "42"), unknown);
  assert.deepEqual(await run(`cancel ${a.id}`, groupA, "42"), unknown);
  assert.deepEqual(await run(`cancel ${a.id}`, ownerDm, "42", true), { text: "Denied" });
  assert.deepEqual(f.writes, []);
  assert.match((await run(`cancel ${a.id}`, ownerDm, "42")).text, /cancelled/);
  assert.equal(a.reminderStatus, "cancelled");
  assert.equal(b.reminderStatus, "scheduled");
  assert.equal(legacy.reminderStatus, "scheduled");
  assert.deepEqual(f.writes, [a.id]);
});

test("reminders list and cancel accept raw and resolved workspace keys", async (t) => {
  const target = makeTempDir("z11-reminder-target-");
  const workspaceDir = join(makeTempDir("z11-reminder-link-"), "workspace");
  try {
    await symlink(target, workspaceDir, "dir");
  } catch (error) {
    if (["EACCES", "EPERM", "ENOSYS", "ENOTSUP"].includes(error.code)) {
      t.skip(`Directory symlinks unavailable (${error.code})`);
      return;
    }
    throw error;
  }
  const f = fixture({ workspaceDir });
  const canonicalDir = realpathSync(workspaceDir);
  assert.notEqual(canonicalDir, workspaceDir);
  assert.equal(f.resolve(ownerDm, "42").workspaceDir, canonicalDir);

  const workspaceKey = "explicit-workspace-key";
  const run = reminderCommands(f, { workspaceDir, workspaceKey });
  const visible = [
    f.seed(ownerDm, { text: "Raw workspace path", workspaceKey: workspaceDir }),
    f.seed(ownerDm, { text: "Resolved workspace path", workspaceKey: canonicalDir }),
    f.seed(ownerDm, { text: "Explicit workspace key", workspaceKey }),
  ];
  const foreign = f.seed(ownerDm, { text: "Unrelated workspace", workspaceKey: "unrelated" });
  const listed = (await run("list")).text;
  for (const row of visible) assert.ok(listed.includes(row.text), listed);
  assert.ok(!listed.includes(foreign.text));
  assert.doesNotMatch((await run(`cancel ${foreign.id}`)).text, /cancelled/);
  for (const row of visible) {
    assert.match((await run(`cancel ${row.id}`)).text, /cancelled/);
    assert.equal(row.reminderStatus, "cancelled");
  }
  assert.deepEqual(f.writes, visible.map((row) => row.id));
});

test("a workspace key with backslashes and a quote survives reminder storage, delivery and commands", async () => {
  const workspaceKey = String.raw`C:\Users\O'Connor\Workspace`;
  const f = fixture({ workspaceKey });
  const opts = {
    agentId, workspaceKey, sessionKey: ownerDm, ownerUserId: f.resolve(ownerDm, "42").userPrincipal,
    text: "Check the Windows workspace", remindAt: dueAt,
  };
  const row = await saveReminder(f.db, opts);
  assert.equal(row.workspaceKey, workspaceKey);
  assert.equal((await saveReminder(f.db, opts)).id, row.id);
  assert.match(await f.deliver(ownerDm, "42"), /Check the Windows workspace/);
  assert.equal(row.reminderStatus, "presented");

  const queued = await saveReminder(f.db, { ...opts, text: "Queued Windows reminder", initialStatus: "pending" });
  await f.queue(queued);
  assert.match(await f.deliver(ownerDm, "42"), /Queued Windows reminder/);
  assert.equal(queued.reminderStatus, "presented");
  assert.deepEqual(await f.pending(), {});

  const run = reminderCommands(f, { workspaceDir: f.workspaceDir, workspaceKey });
  assert.match((await run("list all")).text, /Check the Windows workspace/);
  assert.match((await run(`cancel ${row.id}`)).text, /cancelled/);
  assert.equal(row.reminderStatus, "cancelled");
});

function engineFixture(t, f, config = {}) {
  const stateDir = makeTempDir("z11-reminder-state-");
  const host = createStubHost({ stateDir, logger: log, workspaceDir: async () => f.workspaceDir });
  const engine = createEngine(host, {
    baseDbPath: join(stateDir, "db"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: true, autoRecall: true, neo: { enabled: false }, gc: { enabled: false },
    merging: { enabled: false }, schicht15: { enabled: false }, obsidianBridge: { enabled: false },
    dreaming: { enabled: false }, skillMiner: { enabled: false },
    recall: { contextWeighting: { enabled: false, owners } },
    ...config,
  }, { internals: { embeddings: hashEmbedder() } });
  t.after(() => engine.close());
  const internals = internalsOf(engine);
  t.mock.method(internals.pool, "withDb", f.pool.withDb);
  t.mock.method(internals.pool, "withWriteDb", f.pool.withWriteDb);
  t.mock.method(internals.pool, "withAuthoritativeReadDb", f.pool.withAuthoritativeReadDb);
  t.mock.method(internals.pool, "withReadDbs", f.pool.withReadDbs);
  return { internals, host, stateDir };
}

test("capture saves the inbound DM origin and proved principal, and rejects groups, channels and internal turns", async (t) => {
  const f = fixture();
  const { internals } = engineFixture(t, f);
  const capture = internals.getCaptureTurn();
  const messages = [
    { role: "user", content: "Check the older delivery in 20 minutes." },
    { role: "assistant", content: "Understood." },
    { role: "user", content: "Check the latest delivery in 30 minutes." },
  ];
  const run = (sessionKey, hook = {}, options = {}, provenance) => capture(
    { success: true, turnId: randomUUID(), messages, inputProvenance: provenance },
    { agentId, workspaceDir: f.workspaceDir, sessionKey, senderId: "43", ...hook },
    { incognitoClassified: true, ...options },
  );
  for (const [sessionKey, hook, options, provenance] of [
    [groupA],
    ["agent:main:discord:channel:50"],
    [main, { chatType: "channel" }],
    [main, {}, { memoryCtx: f.resolve(main, "42", "group") }],
    ["agent:main:cron:nightly", { trigger: "cron" }],
    [ownerDm + ":heartbeat", { trigger: "heartbeat" }],
    [main, {}, {}, { kind: "inter_session", sourceTool: "subagent_announce" }],
  ]) {
    await run(sessionKey, hook, options, provenance);
  }
  assert.equal(f.rows.filter((row) => row.memoryKind === "reminder").length, 0);
  const principal = f.resolve(ownerDm, "42").userPrincipal;
  await run(ownerDm + ":thread:7", {}, { provedUserPrincipal: principal });
  const reminders = f.rows.filter((row) => row.memoryKind === "reminder");
  assert.equal(reminders.length, 1);
  assert.match(reminders[0].text, /latest delivery/);
  assert.equal(reminders[0].sessionKey, ownerDm);
  assert.equal(reminders[0].origin, "dm");
  assert.equal(reminders[0].ownerUserId, principal);
  await run(otherDm, { accountId: "default", channel: "telegram" });
  const unproved = f.rows.filter((row) => row.memoryKind === "reminder").find((row) => row.sessionKey === otherDm);
  assert.equal(unproved?.ownerUserId, "");
});

test("full and minimal prompt recall independently exclude internal turns and deliver legacy to the proved owner with weighting disabled", async (t) => {
  const f = fixture();
  const { internals, host, stateDir } = engineFixture(t, f);
  const full = createPromptContextAssembler(internals.recallContext);
  const minimal = createMinimalMaintenance({
    ...internals.recallContext, host, stateDir, owners,
    resolveTurnPrincipal: async (_event, hookCtx) => ({ memoryCtx: f.resolve(hookCtx.sessionKey, "42") }),
  });
  const row = f.seed("", { reminderStatus: "pending" });
  await f.queue(row);
  const before = await f.pendingBytes();
  const blocks = [];
  for (const [sessionKey, trigger, inputProvenance] of [
    ["agent:main:cron:nightly", "cron"],
    [ownerDm + ":heartbeat", "heartbeat"],
    [ownerDm, undefined, { kind: "inter_session", sourceTool: "subagent_announce" }],
  ]) {
    // The explicit recall command goes through the internal-turn carve-out.
    const event = { prompt: "/recall upcoming tasks", messages: [] };
    const hook = { agentId, workspaceDir: f.workspaceDir, sessionKey, trigger, inputProvenance };
    const memoryCtx = f.resolve(sessionKey, "42");
    blocks.push(...(await minimal(event, hook)).blocks);
    for (const opts of [{}, { agentContext: userTurn }]) {
      blocks.push(...(await full(event, hook, { ...opts, memoryCtx, signal: AbortSignal.timeout(10_000) })).blocks);
    }
  }
  assert.ok(!blocks.some((block) => block.name === "reminder" && block.text));
  assert.deepEqual(f.writes, []);
  assert.equal(row.reminderStatus, "pending");
  assert.equal(row.remindedAt, 0);
  assert.deepEqual(await f.pendingBytes(), before);

  const hook = { agentId, workspaceDir: f.workspaceDir, sessionKey: ownerDm };
  const event = { prompt, messages: [] };
  const noInbound = await minimal({ prompt: "", messages: [{ role: "user", content: prompt }] }, hook);
  assert.ok(!noInbound.blocks.some((block) => block.name === "reminder" && block.text));
  const ownerRecall = await full(event, hook, { memoryCtx: f.resolve(ownerDm, "42"), signal: AbortSignal.timeout(10_000) });
  assert.match(ownerRecall.blocks.find((block) => block.name === "reminder")?.text || "", /Review the delivery schedule/, JSON.stringify(ownerRecall.degraded));
  const abort = new AbortController();
  const interrupted = createPromptContextAssembler({
    ...internals.recallContext,
    embeddings: {
      ...internals.recallContext.embeddings,
      async embedQuery() {
        abort.abort();
        throw abort.signal.reason;
      },
    },
  });
  const cached = await interrupted(event, hook, { memoryCtx: f.resolve(ownerDm, "42"), signal: abort.signal });
  assert.equal(cached.degraded?.reason, "aborted");
  assert.ok(cached.blocks.length > 0, "the timeout fallback used the cached result");
  assert.ok(!cached.blocks.some((block) => block.name === "reminder" && block.text), "cached results cannot repeat a delivered reminder");

  const second = f.seed("", { text: "Another legacy reminder" });
  const ownerMinimal = await minimal(event, hook);
  assert.match(ownerMinimal.blocks.find((block) => block.name === "reminder")?.text || "", /Another legacy reminder/);
  assert.deepEqual(f.writes, [row.id, second.id]);
});

test("list defaults to open entries, and list all adds delivered entries under the same visibility gate", async () => {
  const f = fixture();
  const open = ["scheduled", "due", "failed", "pending_confirmation", "pending", "dispatching"];
  for (const status of [...open, "dispatched", "presented", "cancelled", "acknowledged"]) {
    f.seed(ownerDm, { reminderStatus: status, text: `Fixture row ${status}` });
  }
  f.seed(otherDm, { reminderStatus: "presented", text: "Another chat's delivered reminder" });
  f.seed(ownerDm, { reminderStatus: "dispatched", text: "Another sender's delivered reminder",
    ownerUserId: f.resolve(otherDm, "43").userPrincipal });
  const run = reminderCommands(f);
  const openList = (await run("list", ownerDm, "42")).text;
  for (const status of open) {
    const label = status === "pending_confirmation" ? "awaiting answer" : status;
    assert.ok(openList.includes(`[${label}]`), label);
  }
  assert.doesNotMatch(openList, /\[(dispatched|presented|cancelled|acknowledged)\]/);
  const all = (await run("list all", ownerDm, "42")).text;
  assert.match(all, /\[dispatched\]/);
  assert.match(all, /\[presented\]/);
  assert.doesNotMatch(all, /Another |\[(cancelled|acknowledged)\]/);
  assert.match((await run("help", ownerDm, "42")).text, /reminders list all/);
});

test("short prompts surface a bound Telegram delivery once without running embedding recall", async (t) => {
  const f = fixture();
  const { internals } = engineFixture(t, f, { timezone: "Europe/Berlin" });
  const embedQuery = t.mock.fn(() => { throw new Error("Unexpected recall embedding"); });
  const assemble = createPromptContextAssembler({ ...internals.recallContext, embeddings: { embedQuery } });
  const row = f.seed(ownerDm, { reminderStatus: "dispatched", reminderDeliveryChannel: "telegram",
    dispatchedAt: BigInt(Date.parse("2026-03-29T23:30:00Z")), text: "Check <the meter>" });
  const ordinary = f.seed(ownerDm, { text: "Read the note" });
  const forSession = sessionKey => assemble({ prompt: "OK", messages: [] },
    { agentId, workspaceDir: f.workspaceDir, sessionKey },
    { memoryCtx: f.resolve(sessionKey, "42"), signal: AbortSignal.timeout(60_000) });
  assert.ok(!(await forSession(otherDm)).blocks.some(block => block.name === "reminder" && block.text));
  const result = await forSession(ownerDm + ":thread:7");
  const reminder = result.blocks.find(block => block.name === "reminder").text;
  assert.match(reminder, /Read the note/);
  assert.match(reminder, /already been delivered via Telegram/);
  assert.match(reminder, /Mar 30, 2026, 1:30 AM/);
  assert.match(reminder, /Check &lt;the meter&gt;/);
  assert.doesNotMatch(reminder.split("already been delivered")[0], /the meter/);
  assert.equal(row.reminderStatus, "presented");
  assert.equal(ordinary.reminderStatus, "presented");
  assert.ok(!(await forSession(ownerDm)).blocks.some(block => block.name === "reminder" && block.text));
  assert.equal(embedQuery.mock.callCount(), 0);
});

test("a prompt waits for a planned Telegram dispatch and takes over after the final failure", async () => {
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "failed", reminderDeliveryChannel: "telegram",
    dispatchCount: 1, nextDispatchAttemptAt: Date.now() + 120_000 });
  assert.equal(await f.deliver(ownerDm, "42", { canDispatch: () => true }), "");
  row.dispatchCount = 3;
  row.nextDispatchAttemptAt = 0;
  assert.match(await f.deliver(ownerDm, "42", { canDispatch: () => true }), /Review the delivery schedule/);
  assert.equal(row.reminderStatus, "presented");
});
