import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const a = "msg-" + "a".repeat(64);
const b = "msg-" + "b".repeat(64);
const agent = "origin-fixture";
const session = "agent:origin-fixture:test:direct:fixture";
const row = (n, fields = {}) => ({
  id: "11111111-1111-4111-8111-" + String(n).padStart(12, "0"),
  text: "Technical capture fixture " + n, vector: [0.2, 0.4], category: "fact", importance: 0.5,
  createdAt: 1, origin: "dm", sourceTurnId: "turn", sourceMessageRole: "user", sessionKey: session,
  agentId: agent, storedBy: agent, ...fields,
});

test("fresh writes preserve verified IDs across a close/reopen, search and the archive card projection", async () => {
  const path = join(makeTempDir("plur-source-id-"), agent);
  const writer = new MemoryDB(path, 2);
  const record = row(1, { sourceMessageId: a });
  try {
    await writer.store(record);
    await writer.store(row(2));
    await writer.store(row(3, { sourceMessageId: "unverified-raw-ID" }));
  } finally {
    await writer.shutdown();
  }
  const reader = new MemoryDB(path, 2, null, { readOnly: true });
  try {
    assert.equal((await reader.getById(record.id)).sourceMessageId, a);
    for (const n of [2, 3]) assert.equal((await reader.getById(row(n).id)).sourceMessageId, "");
    const match = (await reader.search(record.vector, 4, 0)).find(result => result.entry.id === record.id).entry;
    assert.deepEqual([match.sourceMessageId, match.sessionKey, match.sourceMessageRole], [a, session, "user"]);
    const adapter = createDbAdapter({ getTable: async () => reader.table });
    assert.equal((await adapter.getCard(agent, record.id)).sourceMessageId, a);
  } finally {
    await reader.shutdown();
  }
});

test("opening a legacy table read-only leaves it untouched; two writable opens migrate once with unknown origin", async () => {
  const path = join(makeTempDir("plur-source-legacy-"), agent);
  const before = new MemoryDB(path, 2);
  const old = row(1);
  try {
    await before.store(old);
    if (before.schemaFieldNames.has("sourceMessageId")) await before.table.dropColumns(["sourceMessageId"]);
  } finally {
    await before.shutdown();
  }
  const readOnly = new MemoryDB(path, 2, null, {readOnly:true});
  try {
    const legacy = await readOnly.getById(old.id);
    assert.equal(legacy.sourceMessageId, undefined);
    assert(!readOnly.schemaFieldNames.has("sourceMessageId"));
  } finally {
    await readOnly.shutdown();
  }
  for (let n = 0; n < 2; n++) {
    const current = new MemoryDB(path, 2);
    try {
      assert.equal((await current.getById(old.id)).sourceMessageId, "");
      const fields = (await current.table.schema()).fields.filter(field => field.name === "sourceMessageId");
      assert.equal(fields.length, 1);
      assert.match(String(fields[0].type), /^(Large)?Utf8$/);
      if (n === 0) await current.store(row(2, {sourceMessageId:b}));
      assert.equal((await current.getById(row(2).id)).sourceMessageId, b);
    } finally {
      await current.shutdown();
    }
  }
});

test("exact lookup returns every sibling, excludes competing sources, uses a persisted scalar index and omits vectors", async () => {
  const path = join(makeTempDir("plur-source-lookup-"), agent);
  const db = new MemoryDB(path, 2);
  try {
    assert.deepEqual(await db.findCaptureRowsBySourceMessageId(a), []);
    for (let n = 1; n <= 12; n++) await db.store(row(n, {sourceMessageId:a, addressedToAgent:false}));
    await db.store(row(13, {sourceMessageId:b}));
    const [first, second] = await Promise.all([a, b].map(id => db.findCaptureRowsBySourceMessageId(id)));
    assert.deepEqual(first.map(result => result.id).sort(), Array.from({length:12}, (_, i) => row(i + 1).id));
    assert.deepEqual(second.map(result => result.id), [row(13).id]);
    assert.ok(first.every(hit => hit.sourceMessageId === a && hit.sourceMessageRole === "user" && hit.sessionKey === session && !("vector" in hit)));
    assert.ok(first.every(hit => hit.addressedToAgent === false));
    const indices = (await db.table.listIndices()).filter(index => index.columns.includes("sourceMessageId"));
    assert.equal(indices.length, 1);
    assert.equal(indices[0].indexType.toLowerCase(), "btree");
    assert.deepEqual(await db.findCaptureRowsBySourceMessageId(""), []);
    assert.deepEqual(await db.findCaptureRowsBySourceMessageId("turn"), []);
  } finally {
    await db.shutdown();
  }
});

test("V4-10 replay reads only matching suffixes, retaining late matches and literal punctuation", async () => {
  const db = new MemoryDB(join(makeTempDir("group-replay-"), agent), 2);
  const body = "Pat's 50%_plan \\file";
  try {
    await db.storeBatch(Array.from({ length: 300 }, (_, i) => row(i + 1, { origin: "group" })));
    await db.store(row(301, { origin: "group", text: "„Pat“: " + body, speakerName: "Pat" }));
    await db.store(row(302, { origin: "group", text: "Other body" }));
    const rows = await db.findCaptureReplayRows(session, "user", [body, "Other body"], true);
    assert.deepEqual(rows.map(item => item.id).sort(), [row(301).id, row(302).id]);
    const pages = [];
    await db.findCaptureReplayRows(session, "user", ["", body], true, page => pages.push(page.map(item => item.id)));
    assert.deepEqual(pages.map(page => page.length), [256, 46]);
    assert.equal(new Set(pages.flat()).size, 302);
  } finally {
    await db.shutdown();
  }
});
