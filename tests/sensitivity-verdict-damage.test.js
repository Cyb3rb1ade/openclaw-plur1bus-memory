// A defective line in _sensitivity/verdicts.jsonl costs its own verdict, not
// all of them, and a lost verdict never lets a memory pass on the rules' level.
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyContextWeighting, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { selectStalePendingKeys } from "../lib/knowledge-pending-prune.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const line = (id, sensitivity) => JSON.stringify({ id, sensitivity, at: 1 });
const complete = async messages => JSON.stringify(Object.fromEntries([...messages[1].content.matchAll(/\[([^\]]+)\]/g)].map(match => [match[1], "banal"])));

function setup(text) {
  const baseDir = makeTempDir();
  const file = join(baseDir, "_sensitivity", "verdicts.jsonl");
  mkdirSync(join(baseDir, "_sensitivity"), { recursive: true });
  writeFileSync(file, text);
  const warnings = [];
  const open = () => createSensitivityStore({ baseDir, logger: { warn: message => warnings.push(message), info() {} } });
  return { file, warnings, open, store: open() };
}
/** Whether a direct chat shows a memory from another direct chat that the rules call banal. */
function shown(store, id) {
  const entry = { id, sessionKey: "agent:main:telegram:direct:1", origin: "dm", sensitivity: "banal", sensitivitySource: "rules" };
  const { results } = applyContextWeighting([{ entry, score: 1 }], {
    request: { kind: "direct", chatKey: "telegram:direct:2" }, config: resolveContextWeightingConfig({ enabled: true }),
    sensitivityLookup: key => store.lookup(key),
  });
  return results.length === 1;
}

for (const [name, damage] of [
  ["torn after the ID", '{"id":"bbbb-1","sensi'],
  ["torn inside the level", '{"id":"bbbb-1","sensitivity":"confid'],
  ["torn inside the ID", '{"id":"bbbb'],
  ["unknown level", '{"id":"bbbb-1","sensitivity":"secret","at":1}'],
  ["glued to the next verdict", `{"id":"bbbb-1","sensi${line("dddd-1", "banal")}`],
]) {
  test(`only the named memory loses its verdict: ${name}`, () => {
    const { store, warnings } = setup([line("aaaa-1", "banal"), damage, line("cccc-1", "confidential")].join("\n") + "\n");
    assert.equal(store.lookup("aaaa-1").sensitivity, "banal");
    assert.equal(store.lookup("cccc-1").sensitivity, "confidential");
    assert.equal(store.lookup("never-judged"), null);
    assert.deepEqual([shown(store, "aaaa-1"), shown(store, "never-judged")], [true, true]);
    assert.equal(shown(store, "bbbb-1"), false, "the row's rule level must not replace the lost verdict");
    assert.equal(store.enqueue({ id: "bbbb-1", text: "to be judged again" }), true);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /bbbb/);
  });
}

test("a lost verdict is queued for a new one when the memory comes up again", async () => {
  const { store } = setup(`${line("bbbb-1", "confidential")}\n{"id":"cccc-1","sensi\n`);
  const recall = id => applyContextWeighting([{ entry: { id, text: "text", sessionKey: "agent:main:telegram:direct:1", origin: "dm", sensitivity: "banal" }, score: 1 }], {
    request: { kind: "direct", chatKey: "telegram:direct:2" }, config: resolveContextWeightingConfig({ enabled: true }),
    sensitivityLookup: key => store.lookup(key), enqueueClassification: entry => store.enqueue(entry, "main"),
  }).results.length;
  assert.deepEqual([recall("bbbb-1"), recall("cccc-1")], [0, 0]);
  assert.equal((await store.processBatch({ complete })).classified, 1, "a real confidential verdict is not judged again");
  assert.deepEqual([recall("bbbb-1"), recall("cccc-1")], [0, 1]);
});

test("a complete verdict in a torn line is kept, and an append torn before the ID is ignored", () => {
  const { store } = setup(`${line("aaaa-1", "banal")}\n{"id":"bbbb-1","sensitivity":"personal","a\n{"id\n`);
  assert.equal(store.lookup("bbbb-1").sensitivity, "personal");
  assert.equal(store.lookup("never-judged"), null);
});

test("damage without a memory ID withholds the unjudged memories only, until the file is repaired", () => {
  const { store, file, warnings } = setup(`${line("aaaa-1", "banal")}\n\0\0\0\0\n`);
  assert.equal(store.lookup("aaaa-1").sensitivity, "banal");
  assert.deepEqual(store.lookup("never-judged"), { sensitivity: "confidential", source: "rules", lost: true, unnamed: true });
  assert.deepEqual([shown(store, "aaaa-1"), shown(store, "never-judged")], [true, false]);
  assert.match(warnings[0], /1 without a memory ID/);
  writeFileSync(file, `${line("aaaa-1", "banal")}\n`);
  assert.equal(store.lookup("never-judged"), null, "no restart needed");
});

test("a new verdict after a torn line gets its own line and ends the loss", async () => {
  const { store, file, open } = setup(`${line("aaaa-1", "banal")}\n{"id":"bbbb-1","sensi`);
  assert.equal(store.lookup("bbbb-1").sensitivity, "confidential");
  store.enqueue({ id: "bbbb-1", text: "text" });
  assert.equal((await store.processBatch({ complete })).classified, 1);
  assert.equal(store.lookup("bbbb-1").sensitivity, "banal");
  assert.equal(open().lookup("bbbb-1").sensitivity, "banal");
  assert.equal(JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)).id, "bbbb-1");
});

test("a half line of an append in progress is read again once it is complete", () => {
  const whole = line("bbbb-1", "banal");
  const { store, file } = setup(`${line("aaaa-1", "banal")}\n${whole.slice(0, 20)}`);
  assert.equal(store.lookup("bbbb-1").sensitivity, "confidential");
  appendFileSync(file, `${whole.slice(20)}\n`);
  assert.equal(store.lookup("bbbb-1").sensitivity, "banal");
});

test("a file that cannot be read at all still withholds everything", () => {
  const baseDir = makeTempDir();
  mkdirSync(join(baseDir, "_sensitivity", "verdicts.jsonl"), { recursive: true });
  const store = createSensitivityStore({ baseDir });
  assert.throws(() => store.lookup("aaaa-1"), /unavailable/);
  assert.equal(shown(store, "aaaa-1"), false);
});

/** Recall a memory in another direct chat, queue what is withheld, and judge the queue. */
async function recallAndJudge(store, entry) {
  const recall = () => applyContextWeighting([{ entry: { text: "text", sessionKey: "agent:main:telegram:direct:1", origin: "dm", sensitivity: "banal", ...entry }, score: 1 }], {
    request: { kind: "direct", chatKey: "telegram:direct:2" }, config: resolveContextWeightingConfig({ enabled: true }),
    sensitivityLookup: (...args) => store.lookup(...args), enqueueClassification: item => store.enqueue(item, "main"),
  }).results.length;
  const before = recall();
  const { classified } = await store.processBatch({ complete });
  return { before, classified, after: recall() };
}
const once = { before: 0, classified: 1, after: 1 };

test("damage without a memory ID ends for a memory as soon as it is judged", async () => {
  const { store, open } = setup(`${line("aaaa-1", "banal")}\n\0\0\0\0\n`);
  assert.deepEqual(await recallAndJudge(store, { id: "new-1" }), once);
  assert.deepEqual(await recallAndJudge(store, { id: "merged-1", mergedFrom: '["old-1"]' }), once);
  assert.deepEqual(await recallAndJudge(open(), { id: "merged-1", mergedFrom: '["old-1"]' }), { before: 1, classified: 0, after: 1 }, "also after a restart");
});

test("a merged memory is judged again when the verdict of a parent is lost", async () => {
  const child = { id: "merged-1", mergedFrom: '["old-1","valid-time:0:0"]' };
  const damage = '{"id":"old-1","sensi';
  assert.deepEqual(await recallAndJudge(setup(damage).store, child), once);
  // Its own verdict from before the loss relied on the parent's.
  assert.deepEqual(await recallAndJudge(setup(`${line("merged-1", "banal")}\n${damage}\n`).store, child), once);
  assert.deepEqual(await recallAndJudge(setup(`${damage}\n${line("merged-1", "banal")}\n`).store, child), { before: 1, classified: 0, after: 1 });
  // A readable verdict of another parent keeps its priority.
  const two = { ...child, mergedFrom: '["old-1","old-2"]' };
  assert.deepEqual(await recallAndJudge(setup(`${line("old-2", "confidential")}\n${damage}\n`).store, two), { before: 0, classified: 0, after: 0 });
});

test("a lost verdict does not drop a pending promotion", () => {
  const { store } = setup(`${line("bbbb-1", "confidential")}\n{"id":"cccc-1","sensi\n`);
  const ids = ["bbbb-1", "cccc-1"];
  assert.deepEqual(selectStalePendingKeys({
    pending: ids.map(id => ({ key: id, memoryId: id })), queriedIds: ids, sensitivityStore: store,
    rows: ids.map(id => ({ id, text: "The office opens at nine", status: "active", sensitivity: "banal" })),
  }), ["bbbb-1"]);
});
