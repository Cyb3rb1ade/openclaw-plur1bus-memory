// N65-E-1, N65-E-4: the discovery command in a large workspace, and links to removed memories.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { runSemanticDiscoveryBatches } from "../engine/runtime/semantic-discovery.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { confirmSemanticDiscovery, prepareSemanticDiscovery } from "../lib/obsidian-semantic-discovery-flow.js";
import { computeContentHash } from "../lib/obsidian/link-index.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "agent-a", identity = "workspace:v1:team";
const memoryCtx = { agentId, userId: "42", conversationPrincipal: "telegram:42", workspaceIdentity: identity, workspaceId: identity, userPrincipal: "" };
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** Cards with neighbouring numbers are the most similar. */
const card = (n) => ({ id: uuid(n), type: "memory", vector: [Math.cos(n / 1000), Math.sin(n / 1000)], text: `secret ${n}`, summary: `summary ${n}`,
  agentId, storedBy: agentId, scope: "agent-private", status: "active", createdAt: n });
const policy = () => confirmedObsidianPolicy({ baseDbPath: makeTempDir("links-n65-db-"), agentId, workspaceIdentity: identity, command: ["semantic-discovery", "confirm"] });
const indexed = (record, similar, lastCheckedAt = "2026-01-01T00:00:00.000Z") => [record.id, { similar, contentHash: computeContentHash(record), firstDiscoveredAt: lastCheckedAt, lastCheckedAt }];

function vault(entries = []) {
  const vaultPath = makeTempDir("links-n65-");
  const file = join(vaultPath, ".plur1bus/link-index.json");
  mkdirSync(join(vaultPath, ".plur1bus"));
  writeFileSync(file, JSON.stringify({ version: "1", entries: Object.fromEntries(entries) }));
  return { config: { vaultPath, reviewRoot: "plur1bus" }, entries: () => JSON.parse(readFileSync(file, "utf8")).entries };
}

function command(f, cards) {
  const confirmationStore = new Map(), passes = [];
  const scan = async function* ({ batchSize, withVectors }) {
    passes.push(withVectors);
    for (let i = 0; i < cards.length; i += batchSize) yield cards.slice(i, i + batchSize).map((row) => ({ ...row, vector: withVectors ? row.vector : null }));
  };
  return {
    confirmationStore, passes,
    prepare: (options) => prepareSemanticDiscovery({ rawConfig: f.config, memoryCtx, scan, confirmationStore, ...options }),
    confirm: ({ callbackData }) => confirmSemanticDiscovery({ callbackData, confirmationStore, memoryCtx, rawConfig: f.config, policy: policy(), scan }),
  };
}

test("the plan holds no texts and vectors, and the neighbours come from shared passes", async () => {
  const f = vault(), cards = Array.from({ length: 1100 }, (_, n) => card(n));
  const { prepare, confirm, confirmationStore, passes } = command(f, cards);
  const prepared = await prepare();
  assert.deepEqual(passes, [true, true, true, true, true], "the cards, the first vectors, and one pass for 500 cards");
  assert.equal(prepared.plan.deferred, 0);
  // The fifth is 497 or 503, both equally far away.
  assert.deepEqual(prepared.plan.entries[uuid(500)].similar.slice(0, 4).sort(), [498, 499, 501, 502].map(uuid));
  assert.doesNotMatch(JSON.stringify([prepared, ...confirmationStore.values()]), /secret|vector/);
  const confirmed = await confirm(prepared);
  assert.deepEqual([confirmed.applied, confirmed.changed, confirmed.sourceIds.length], [true, 0, 1100]);
  assert.equal(passes.at(-1), false, "the check at the confirmation reads no vectors");
  assert.equal(Object.keys(f.entries()).length, 1100);
});

test("a preview that runs out of time takes the open cards first, and the next one goes on", async () => {
  const cards = Array.from({ length: 1200 }, (_, n) => card(n));
  // The cards from 700 on are not in the index, 0 names a removed neighbour, 1 has another text now.
  const old = cards.slice(0, 700).map((row, n) => indexed(row, [uuid(n || 9999)]));
  old[1][1].contentHash = "sha256:old";
  const f = vault([...old, [uuid(5000), { similar: [], contentHash: "sha256:gone" }]]);
  const { prepare, confirm } = command(f, cards);
  let now = 0;
  const limits = { budgetMs: 1, clock: () => now++ };
  const first = await prepare(limits);
  assert.deepEqual([first.plan.sourceIds.length, first.plan.deferred], [500, 700]);
  assert.ok(first.plan.sourceIds.every((id) => id >= uuid(700)));
  assert.equal((await confirm(first)).applied, true);
  assert.equal(Object.keys(f.entries()).length, 1200, "the entries of the other cards stay, that of a removed card goes");
  assert.equal(f.entries()[uuid(1)].contentHash, "sha256:old");
  const second = await prepare(limits);
  assert.ok(second.plan.entries[uuid(0)] && second.plan.entries[uuid(1)]);
  assert.ok(second.plan.sourceIds.every((id) => id < uuid(700)), "not the cards of the first preview again");
});

test("the confirmation writes nothing for cards that changed since the preview", async () => {
  const cards = [0, 1, 2, 3].map(card).concat([{ ...card(100), vector: [-1, 0] }, { ...card(101), vector: [0, -1] }]);
  const f = vault([indexed(card(0), [uuid(3)])]);
  const { prepare, confirm } = command(f, cards);
  const prepared = await prepare({});
  assert.equal(prepared.plan.sourceIds.length, 6);
  cards[4] = { ...cards[4], text: "edited" };
  cards.splice(3, 1);
  const confirmed = await confirm(prepared);
  assert.deepEqual([confirmed.applied, confirmed.changed], [true, 5]);
  assert.deepEqual(confirmed.sourceIds, [uuid(101)]);
  assert.deepEqual(Object.keys(f.entries()).sort(), [uuid(0), uuid(101)]);
  assert.deepEqual(f.entries()[uuid(0)].similar, [uuid(3)], "the nightly run sees the removed neighbour");
});

async function nights(t, cards, entries, limits = {}) {
  const f = vault(entries);
  const db = new MemoryDB(join(makeTempDir("links-n65-db-"), agentId), 2, quiet);
  t.after(() => db.shutdown());
  await db.init();
  await db.table.add(cards.map((row) => db.normalizeEntryForTable(row)));
  const run = (options = {}) => runSemanticDiscoveryBatches({
    db, semVaultCfg: { ...f.config, agentId, workspaceKey: identity, graphLinks: { semanticDiscovery: { maxLinksPerRecord: 2, ...limits } } },
    pool: {}, logger: quiet, defaultAgentId: agentId, mutationPolicy: policy(), exportLens: false, ...options,
  });
  return { ...f, db, run };
}

test("the nightly run searches again for memories whose neighbours are gone", async (t) => {
  const cards = [0, 1, 2, 3, 4].map(card), foreign = [uuid(900), { similar: [uuid(901)], contentHash: "sha256:b" }];
  const { run, db, entries } = await nights(t, cards, [foreign]);
  assert.equal((await run()).processed, 5);
  assert.deepEqual(entries()[uuid(0)].similar, [1, 2].map(uuid));
  for (const n of [1, 2]) await db.update(uuid(n), { status: "archived" });
  const second = await run();
  assert.deepEqual([second.processed, second.errors, second.deferred], [3, 0, 0]);
  assert.deepEqual(Object.keys(entries()).sort(), [0, 3, 4, 900].map(uuid), "own entries of removed memories go, those of others stay");
  assert.deepEqual(entries()[uuid(0)].similar, [3, 4].map(uuid));
  assert.deepEqual(entries()[uuid(900)], foreign[1]);
  const third = await run();
  assert.deepEqual([third.processed, third.unchanged], [0, 3]);
});

test("new memories come before the search for new neighbours, which spreads over several nights", async (t) => {
  const cards = [0, 1, 2, 3, 4, 5].map(card);
  // Every known memory names a removed one; 4 and 5 are new.
  const known = cards.slice(0, 4).map((row) => indexed(row, [uuid(77)]));
  const { run, entries } = await nights(t, cards, known, { maxPerRun: 3 });
  const stale = () => Object.values(entries()).filter(({ similar }) => similar.includes(uuid(77))).length;
  const first = await run();
  assert.deepEqual([first.processed, first.deferred, stale()], [3, 3, 3]);
  assert.ok(entries()[uuid(4)] && entries()[uuid(5)]);
  const left = [];
  for (let night = 0; night < 2; night++) {
    await run();
    left.push(stale());
  }
  assert.deepEqual(left, [0, 0]);
});

test("a run that stopped early removes and repeats nothing", async (t) => {
  const cards = [0, 1, 2, 3].map(card);
  const { run, db, entries } = await nights(t, cards, [indexed(cards[0], [uuid(3)]), indexed(cards[3], [uuid(0)])], { maxPerRun: 1, batchSize: 2 });
  await db.update(uuid(3), { status: "archived" });
  await run();
  assert.ok(entries()[uuid(3)]);
  assert.deepEqual(entries()[uuid(0)].similar, [uuid(3)]);
});

test("the search for new neighbours does not start when its two scans no longer fit", async (t) => {
  const cards = [0, 1, 2, 3].map(card);
  const { run, db, entries } = await nights(t, cards, cards.map((row, n) => indexed(row, [uuid(n === 3 ? 0 : 3)])));
  await db.update(uuid(3), { status: "archived" });
  let scans = 0;
  const scan = db.scanActiveBatches.bind(db);
  db.scanActiveBatches = async function* (options) { scans++; yield* scan(options); };
  // One scan takes 100 ms on this clock.
  const clock = () => scans * 100;
  const late = await run({ budgetMs: 299, clock });
  assert.deepEqual([scans, late.processed, late.deferred, late.deadlineHit], [1, 0, 3, true]);
  assert.equal(entries()[uuid(3)], undefined, "removing the entries of removed memories needs no scan");
  scans = 0;
  const inTime = await run({ budgetMs: 300, clock });
  assert.deepEqual([inTime.processed, inTime.deferred, inTime.deadlineHit], [3, 0, false]);
});

test("the nightly run writes the note of every card, and goes on in the next night when the time is up", async () => {
  const f = vault(), cards = Array.from({ length: 700 }, (_, n) => card(n));
  const db = { async *scanActiveBatches({ batchSize }) { for (let i = 0; i < cards.length; i += batchSize) yield cards.slice(i, i + batchSize).map((row) => ({ ...row })); } };
  const folder = join(f.config.vaultPath, "plur1bus/memories");
  const notes = () => existsSync(folder) ? readdirSync(folder).length : 0;
  // Every note that has to be written takes a unit of time, one that is there takes none.
  const night = (budgetMs) => {
    const before = notes();
    return runSemanticDiscoveryBatches({ db, pool: {}, logger: quiet, defaultAgentId: agentId, exportLens: false, budgetMs, clock: () => notes() - before,
      semVaultCfg: { ...f.config, agentId, workspaceKey: identity, graphLinks: { semanticDiscovery: { maxPerRun: 5000 } } }, mutationPolicy: policy() });
  };
  assert.equal((await night(1000)).deadlineHit, false);
  assert.deepEqual([notes(), Object.keys(f.entries()).length], [700, 700]);

  rmSync(folder, { recursive: true });
  const seen = [];
  for (let i = 0; i < 3; i++) seen.push([(await night(250)).deadlineHit, notes()]);
  assert.deepEqual(seen, [[true, 250], [true, 500], [false, 700]]);
});
