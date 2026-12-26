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
  const row = f.seed(ownerDm, { reminderStatus: "failed", dispatchedAt: -3, nextDispatchAttemptAt });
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

function reminderCommands(f, workspace = { workspaceDir: f.workspaceDir }, baseDbPath) {
  const command = createPlur1busCommandRunner({
    baseDbPath, host: { logger: log }, pool: f.pool, cfg: { timezone: "Europe/Berlin", recall: { contextWeighting: { owners, enabled: false } } },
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

for (const accountId of ["group", "channel"]) test("capture extracts private reminders on Telegram bot " + accountId, async t => {
  const f = fixture();
  const { internals } = engineFixture(t, f);
  const sessionKey = "agent:main:telegram:" + accountId + ":direct:42";
  const principal = resolveMemoryRequestContext({
    agentId, channel: "telegram", accountId, sessionKey, userId: "42", chatKind: "private",
  }).userPrincipal;
  await internals.getCaptureTurn()({
    success: true, turnId: randomUUID(), messages: [{ role: "user", content: "Check the latest delivery in 30 minutes." }],
  }, { agentId, workspaceDir: f.workspaceDir, sessionKey, channel: "telegram", accountId, senderId: "42" },
  { incognitoClassified: true, provedUserPrincipal: principal });
  const reminders = f.rows.filter(row => row.memoryKind === "reminder");
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].origin, "dm");
  assert.equal(reminders[0].sessionKey, sessionKey);
  assert.equal(reminders[0].ownerUserId, principal);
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
  const row = f.seed(ownerDm, { reminderStatus: "failed", dispatchedAt: -3, reminderDeliveryChannel: "telegram",
    dispatchCount: 1, nextDispatchAttemptAt: Date.now() + 120_000 });
  assert.equal(await f.deliver(ownerDm, "42", { canDispatch: () => true }), "");
  row.dispatchCount = 3;
  row.nextDispatchAttemptAt = 0;
  assert.match(await f.deliver(ownerDm, "42", { canDispatch: () => true }), /Review the delivery schedule/);
  assert.equal(row.reminderStatus, "presented");
});

for (const local of [false, true]) test("N34-2-4 a due external retry survives chat once, local=" + local, async t => {
  const { runReminderDispatch } = await import("../lib/jobs/reminder-dispatch.js");
  const { MemoryDB } = await import("../engine/store/memory-db.js");
  const f = fixture();
  const db = new MemoryDB(join(f.workspaceDir, "db"), 2);
  t.after(() => db.shutdown());
  const row = f.seed(ownerDm, { reminderStatus: "failed", dispatchedAt: -3, nextDispatchAttemptAt: Date.now() - 1,
    vector: [1, 0], category: "fact", status: "active" });
  await db.store(row);
  await f.queue(row);
  const deliver = () => deliverReminderNudge(db, f.args(ownerDm, "42"));
  assert.match(await deliver(), /Review the delivery schedule/);
  assert.equal((await db.getById(row.id)).reminderStatus, "failed");
  assert.equal(await deliver(), "");
  let calls = 0;
  const result = await runReminderDispatch(db, agentId, { workspaceDir: f.workspaceDir, workspaceKey: f.workspaceDir,
    deliveryMode: local ? "pending_only" : "host_callback", callApi: async () => ++calls });
  assert.equal(result.failed, 0);
  assert.equal(calls, local ? 0 : 1);
  assert.equal((await db.getById(row.id)).reminderStatus, local ? "presented" : "dispatched");
  assert.equal(await deliver(), "");
  assert.deepEqual(await f.pending(), {});
});

test("N34-2-7 reminder list errors differ from a successful empty read", async () => {
  const f = fixture();
  const run = reminderCommands(f);
  assert.match((await run("list")).text, /No open reminders/);
  f.onQuery(() => { throw new Error("offline"); });
  for (const args of ["list", "list all"]) assert.match((await run(args)).text, /Could not load reminders/);
  f.pool.withAuthoritativeReadDb = async () => { throw new Error("offline"); };
  assert.match((await run("list")).text, /Could not load reminders/);
});

for (const late of [false, true]) test("N34-2-8 remove only the cancelled occurrence, late=" + late, async () => {
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "pending" });
  const other = f.seed(otherDm, { reminderStatus: "pending" });
  await f.queue(row);
  await f.queue(other);
  if (late) {
    const update = f.db.table.update;
    f.db.table.update = spec => { throw new TimeoutError("MemoryDB.reminder.cancel", 1, update(spec)); };
  }
  assert.match((await reminderCommands(f)("cancel " + row.id)).text, /cancelled/);
  assert.deepEqual(Object.keys(await f.pending()), [other.id]);
  await f.queue(row);
  assert.equal(await f.deliver(ownerDm, "42"), "");
  assert.deepEqual(Object.keys(await f.pending()), [other.id]);
});

test("N35-2-2 inbound chat cannot consume the external attempt before its outcome", async t => {
  const { runReminderDispatch } = await import("../lib/jobs/reminder-dispatch.js");
  const { MemoryDB } = await import("../engine/store/memory-db.js");
  const f = fixture();
  const db = new MemoryDB(join(f.workspaceDir, "db"), 2);
  t.after(() => db.shutdown());
  const row = f.seed(ownerDm, { vector: [1, 0], category: "fact", status: "active" });
  await db.store(row);
  const deliver = () => deliverReminderNudge(db, f.args(ownerDm, "42"));
  let during;
  const result = await runReminderDispatch(db, agentId, { workspaceDir: f.workspaceDir, workspaceKey: f.workspaceDir,
    deliveryMode: "host_callback", callApi: async () => { during = await deliver(); return false; } });
  assert.equal(during, "");
  assert.equal(result.failed, 1);
  const failed = await db.getById(row.id);
  assert.equal(failed.reminderStatus, "failed");
  assert.ok(Number(failed.nextDispatchAttemptAt) > Date.now());
  assert.match(await deliver(), /Review the delivery schedule/);
  assert.equal(await deliver(), "");
});

test("N35-2-6 reminder pages sort before limiting, with stable IDs for ties", async () => {
  const f = fixture();
  const run = reminderCommands(f);
  const now = Date.now();
  const later = Array.from({ length: 205 }, (_, i) =>
    f.seed(ownerDm, { text: "Later-" + i, remindAt: now + 86400000 }));
  const next = f.seed(ownerDm, { text: "Soon", remindAt: now + 1000 });
  f.seed(otherDm, { text: "Other", remindAt: now });
  later.sort((a, b) => a.id.localeCompare(b.id));
  for (const view of ["list", "list all"]) {
    const first = (await run(view)).text;
    assert.ok(first.includes(next.id));
    assert.ok(first.includes(later[8].id) && !first.includes(later[9].id));
    assert.ok(first.includes("/plur1bus reminders " + view + " 2"));
    assert.doesNotMatch(first, /Other/);
    const second = (await run(view + " 2")).text;
    assert.ok(second.includes(later[9].id) && !second.includes(later[8].id));
    const last = (await run(view + " 21")).text;
    assert.ok(last.includes(later.at(-1).id));
    assert.ok(!last.includes(view + " 22"));
  }
});

for (const late of [false, true]) for (const cancel of [false, true]) test("N36-2-3 interrupted presentation, late=" + late + " cancelled=" + cancel, async () => {
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const f = fixture();
  const controller = new AbortController();
  const row = f.seed(ownerDm, { reminderStatus: late ? "pending" : "scheduled" });
  if (late) await f.queue(row);
  const update = f.db.table.update;
  let once = true;
  f.db.table.update = spec => {
    if (!once) return update(spec);
    once = false;
    const commit = update(spec).then(result => {
      controller.abort();
      if (cancel) row.reminderStatus = "cancelled";
      return result;
    });
    if (late) throw new TimeoutError("MemoryDB.reminder.present", 1, commit);
    return commit;
  };
  await assert.rejects(f.deliver(ownerDm, "42", { signal: controller.signal, withWriteDb: fn => fn(f.db) }), /abort/i);
  assert.equal(row.reminderStatus, cancel ? "cancelled" : late ? "pending" : "scheduled");
  const next = await f.deliver(ownerDm, "42");
  if (cancel) assert.equal(next, "");
  else assert.match(next, /Review the delivery schedule/);
  assert.equal(await f.deliver(ownerDm, "42"), "");
  assert.equal(Object.keys(await f.pending()).length, 0);
});

test("N36-2-6 retry failed pending removal only for the presented occurrence", async () => {
  const { rename, mkdir } = await import("node:fs/promises");
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "pending" });
  const changed = f.seed(ownerDm, { reminderStatus: "presented" });
  await f.queue(row);
  await f.queue({ ...changed, remindAt: changed.remindAt + 1 });
  const update = f.db.table.update;
  f.db.table.update = async spec => {
    await rename(f.pendingPath, f.pendingPath + ".saved");
    await mkdir(f.pendingPath);
    return update(spec);
  };
  assert.match(await f.deliver(ownerDm, "42"), /Review the delivery schedule/);
  assert.equal(row.reminderStatus, "presented");
  await rename(f.pendingPath, f.pendingPath + ".blocked");
  await rename(f.pendingPath + ".saved", f.pendingPath);
  assert.equal(await f.deliver(ownerDm, "42"), "");
  assert.deepEqual(Object.keys(await f.pending()), [changed.id]);
});

test("N36-2-3 a real store can reverse its confirmed presentation and retry exactly once", async t => {
  const { MemoryDB } = await import("../engine/store/memory-db.js");
  const f = fixture();
  const db = new MemoryDB(join(f.workspaceDir, "db"), 2);
  t.after(() => db.shutdown());
  const row = f.seed(ownerDm, { vector: [1, 0], category: "fact", status: "active" });
  await db.store(row);
  const controller = new AbortController();
  const args = f.args(ownerDm, "42", { signal: controller.signal, async withWriteDb(fn) {
    await fn(db);
    controller.abort();
  } });
  await assert.rejects(deliverReminderNudge(db, args), /abort/i);
  assert.equal((await db.getById(row.id)).reminderStatus, "scheduled");
  assert.match(await deliverReminderNudge(db, f.args(ownerDm, "42")), /Review the delivery schedule/);
  assert.equal(await deliverReminderNudge(db, f.args(ownerDm, "42")), "");
});

test("N37-2-4 only the recall removing the failed external occurrence can show it", async () => {
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "failed", dispatchedAt: -3, nextDispatchAttemptAt: Date.now() + 60000 });
  await f.queue(row);
  const query = f.db.table.query;
  let waiting = 0;
  const gate = Promise.withResolvers();
  f.db.table.query = () => {
    const q = query();
    const where = q.where;
    q.where = sql => {
      if (sql.startsWith("id IN")) {
        const read = q.toArray;
        q.toArray = async () => {
          if (++waiting === 2) gate.resolve();
          await gate.promise;
          return read();
        };
      }
      return where.call(q, sql);
    };
    return q;
  };
  const replies = await Promise.all([f.deliver(ownerDm, "42"), f.deliver(ownerDm, "42")]);
  assert.equal(waiting, 2);
  assert.equal(replies.filter(Boolean).length, 1);
  assert.equal(row.reminderStatus, "failed");
  assert.deepEqual(await f.pending(), {});
});

test("N37-2-4 a failed local claim leaves the external retry and nudge pending", async () => {
  const { renameSync, mkdirSync } = await import("node:fs");
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "failed", dispatchedAt: -3, nextDispatchAttemptAt: Date.now() + 60000 });
  await f.queue(row);
  f.onQuery(sql => {
    if (!sql.startsWith("id IN")) return;
    renameSync(f.pendingPath, f.pendingPath + ".saved");
    mkdirSync(f.pendingPath);
    f.onQuery(() => {});
  });
  assert.equal(await f.deliver(ownerDm, "42"), "");
  renameSync(f.pendingPath, f.pendingPath + ".blocked");
  renameSync(f.pendingPath + ".saved", f.pendingPath);
  assert.match(await f.deliver(ownerDm, "42"), /Review the delivery schedule/);
  assert.equal(row.reminderStatus, "failed");
  assert.equal(await f.deliver(ownerDm, "42"), "");
});

for (const active of [true, false]) test("N38-2-5 an earlier recall cannot claim a renewed retry, active=" + active, async t => {
  const { trackReminderSend } = await import("../lib/reminder-store.js");
  const f = fixture();
  const a = f.seed(ownerDm, { text: "Retry A", reminderStatus: "failed", dispatchedAt: -3, nextDispatchAttemptAt: Date.now() + 60000 });
  f.seed(ownerDm, { text: "Due B" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await f.queue(a);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const recall = f.deliver(ownerDm, "42", { withWriteDb: async fn => {
    started.resolve();
    await resume.promise;
    return fn(f.db);
  } });
  await started.promise;
  await f.queue(a);
  const release = active ? trackReminderSend(a.id) : null;
  try {
    resume.resolve();
    const block = await recall;
    assert.match(block, /Due B/);
    assert.doesNotMatch(block, /Retry A/);
    assert.ok((await f.pending())[a.id]);
  } finally { release?.(); }
  assert.match(await f.deliver(ownerDm, "42"), /Retry A/);
});

test("N40-2-2 explain that cancellation cannot recall an in-flight message", async () => {
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "dispatching", reminderDeliveryChannel: "telegram", dispatchedAt: 0 });
  const result = await reminderCommands(f)("cancel " + row.id);
  assert.match(result.text, /cancelled/);
  assert.match(result.text, /may still arrive/);
});

test("N41-2-6 cancellation includes an external transport already in flight", async () => {
  const { trackReminderSend } = await import("../lib/reminder-store.js");
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "pending", dispatchedAt: Date.now() });
  const release = trackReminderSend(row.id);
  try {
    const reply = await reminderCommands(f)("cancel " + row.id);
    assert.match(reply.text, /may still arrive/);
  } finally { release(); }
});

test("N42-2-6 recovering the cancellation audit also restores the in-flight warning", async () => {
  const { mkdir, rmdir } = await import("node:fs/promises");
  const f = fixture();
  const cmd = reminderCommands(f, undefined, makeTempDir("audit-retry-"));
  const file = join(f.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
  await mkdir(file, { recursive: true });
  const row = f.seed(ownerDm, { reminderStatus: "dispatching", reminderDeliveryChannel: "telegram", dispatchedAt: 0 });
  assert.match((await cmd("cancel " + row.id)).text, /audit_missing/);
  await rmdir(file);
  assert.match((await cmd("cancel " + row.id)).text, /may still arrive/);
});

test("N50-2-11 reminders list uses the confirmation time zone", async () => {
  const f = fixture();
  f.seed(ownerDm, { text: "Berlin appointment", remindAt: Date.parse("2099-01-15T08:00:00Z") });
  const result = await reminderCommands(f)("list", ownerDm, "42");
  assert.match(result.text, /2099-01-15 09:00/);
});

test("A7 cancellation of a legacy external start warns even after restart", async () => {
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "pending", dispatchedAt: 123 });
  assert.match((await reminderCommands(f)("cancel " + row.id)).text, /may still arrive/);
});

for (const ongoing of [false, true]) test("A7 cancellation rechecks a late lost race, ongoing=" + ongoing, async () => {
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "pending", dispatchedAt: -1 });
  const update = f.db.table.update;
  let writes = 0;
  f.db.table.update = spec => {
    if (++writes === 1) {
      row.dispatchedAt = -2;
      throw new TimeoutError("MemoryDB.reminder.cancel", 1, Promise.resolve({ rowsUpdated: 0 }));
    }
    return ongoing ? Promise.resolve({ rowsUpdated: 0 }) : update(spec);
  };
  const result = await reminderCommands(f)("cancel " + row.id);
  assert.match(result.text, ongoing ? /conflict/ : /may still arrive/);
  assert.equal(row.reminderStatus, ongoing ? "pending" : "cancelled");
  assert.equal(writes, 2);
});

test("A7 abort after queue removal restores the local hint with its external receipt", async () => {
  const { recordPendingReceipt } = await import("../lib/reminder-pending.js");
  const { readFileSync } = await import("node:fs");
  const f = fixture();
  const row = f.seed(ownerDm, { reminderStatus: "pending", dispatchedAt: -2 });
  await f.queue(row);
  await recordPendingReceipt(f.workspaceDir, row.workspaceKey, agentId, row.id, 123, dueAt);
  const signal = { get aborted() { return Boolean(JSON.parse(readFileSync(f.pendingPath, "utf8")).presented?.[row.id]); } };
  await assert.rejects(f.deliver(ownerDm, "42", { signal }), /abort/i);
  assert.equal((await f.pending())[row.id].dispatchedAt, 123);
  assert.match(await f.deliver(ownerDm, "42"), /Review the delivery schedule/);
  assert.equal(await f.deliver(ownerDm, "42"), "");
});
