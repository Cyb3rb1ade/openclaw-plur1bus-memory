/**
 * A /forget whose process ended before it reported its outcome: what a restore
 * does with its card (N65-A-1, N65-A-2), and what `repair-tombstones.mjs` makes
 * of it when the deletion registry is lost (N65-A-3).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { IDS, POSIX_ONLY, TOOLS, installation, put, readTable, reembedding, script, writeGeneration, writeTable } from "./helpers/snapshot-installation.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { appendTombstoneToRegistry, backfillCommittedTombstone, buildTombstone, readRemovals, readTombstonesFromRegistry, recordRemoval, recoverForgetIntents, tombstoneRegistryDir } from "../lib/tombstone.js";

const ok = (result) => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout + result.stderr;
};
const NAMED = /never reported its outcome/;

/** `route` is where the card lies, `dir` its folder below the home directory. */
const LAYOUTS = {
  flat: { base: "store", config: {}, route: { generation: "", namespace: "" }, dir: "store/main" },
  "a namespace": { base: "store", config: { namespaces: { activeWriteNamespace: "team" } }, route: { generation: "", namespace: "team" }, dir: "store/team/main" },
  "a generation": { base: "store", config: { namespaces: { activeWriteNamespace: "team" }, reembedding: reembedding("g1") },
    route: { generation: "g1", namespace: "team" }, dir: "store/generations/g1/team/main" },
  "a namespace next to the store": { base: "pool/team", config: { namespaces: { activeWriteNamespace: "team", legacyReadOnlyNamespaces: ["old"], crossNamespaceRecall: true } },
    route: { generation: "", namespace: "old" }, dir: "pool/old/main" },
};

async function scene(start, { base, config, route, dir }) {
  const host = installation((home) => ({ baseDbPath: join(home, base), ...config }));
  const store = join(host.home, base);
  const cards = join(host.home, dir);
  await writeTable(cards, "own");
  put(join(store, "marker"), "saved");
  if (route?.generation) writeGeneration(store, route.generation);
  const snapshot = start(host, () => store);
  const handle = snapshot.create();
  /** The record a crash leaves behind. Records up to 7.29.3 name no place. */
  const intend = (more = {}) => appendTombstoneToRegistry(store, "main", {
    ...buildTombstone({ card: { id: IDS.own, text: "forgotten own", scope: "agent-private" }, agentId: "main", actor: "user", refs: route ? { route } : {}, ...more }), status: "attempted",
  });
  return { host, store, cards, snapshot, handle, intend };
}

async function deleteRow(cards) {
  const db = await lancedb.connect(cards);
  const table = await db.openTable("memories");
  await table.update({ where: `id = "${IDS.own}"`, values: { status: "deleted" } });
  table.close();
  db.close();
}

const LOST = {
  "is lost with its folder": ({ cards }) => rmSync(dirname(cards), { recursive: true }),
  "has no folder of the agent": ({ cards }) => rmSync(cards, { recursive: true }),
  "has no table": ({ cards }) => rmSync(join(cards, "memories.lance"), { recursive: true }),
  "is damaged": ({ cards }) => rmSync(join(cards, "memories.lance", "_versions"), { recursive: true }),
};

for (const [tool, start] of Object.entries(TOOLS)) describe(tool, () => {
  const skip = tool === "shell" && POSIX_ONLY;
  // Both tools decide with the same function, the shell script only names another place.
  // So the cases of a lost store run once with it.

  for (const [name, layout] of Object.entries(LAYOUTS)) {
    it(`N65-A-2 the replaced store decides about an unfinished /forget in ${name}`, { skip }, async () => {
      const now = await scene(start, layout);
      now.intend();
      assert.doesNotMatch(ok(now.snapshot.restore(now.handle)), NAMED);
      assert.deepEqual(await readTable(now.cards), { forgotten: "active", kept: "active" });

      await deleteRow(now.cards);
      assert.doesNotMatch(ok(now.snapshot.restore(now.handle)), NAMED);
      assert.deepEqual(await readTable(now.cards), { forgotten: "deleted", kept: "active" });
    });
    // The flat store follows below. The generation of the configuration must be there, so its folder stays.
    if (tool === "node" && name !== "flat") it(`N65-A-1 the card stays deleted and is named when its table in ${name} is lost`, { skip }, async () => {
      const now = await scene(start, layout);
      now.intend();
      LOST["has no folder of the agent"](now);
      assert.match(ok(now.snapshot.restore(now.handle)), new RegExp(`/forget of ${IDS.own} \\(main\\) never reported its outcome`));
      assert.deepEqual(await readTable(now.cards), { forgotten: "deleted", kept: "active" });
    });
  }

  for (const [name, lose] of Object.entries(LOST).slice(0, tool === "shell" ? 1 : undefined)) it(`N65-A-1 the card stays deleted and is named when the previous store ${name}`, { skip }, async () => {
    const now = await scene(start, LAYOUTS.flat);
    now.intend();
    lose(now);
    assert.match(ok(now.snapshot.restore(now.handle)), NAMED);
    assert.deepEqual(await readTable(now.cards), { forgotten: "deleted", kept: "active" });
  });

  if (tool === "node") it("N65-A-1 a record of 7.29.3 without a place is looked up in every generation and namespace", { skip }, async () => {
    const now = await scene(start, LAYOUTS["a generation"]);
    now.intend({ refs: {} });
    assert.doesNotMatch(ok(now.snapshot.restore(now.handle)), NAMED);
    assert.deepEqual(await readTable(now.cards), { forgotten: "active", kept: "active" });
    await deleteRow(now.cards);
    assert.doesNotMatch(ok(now.snapshot.restore(now.handle)), NAMED);
    assert.deepEqual(await readTable(now.cards), { forgotten: "deleted", kept: "active" });
  });

  it("N65-A-1 on a new machine the snapshot shows that an earlier /forget deleted nothing", { skip }, async () => {
    const now = await scene(start, LAYOUTS["a namespace"]);
    now.intend({ deletedAt: new Date(Date.now() - 3_600_000).toISOString() });
    // The registry comes from the snapshot, and there is no store yet.
    const handle = tool === "shell" ? await secondLater(now.snapshot) : now.snapshot.create();
    rmSync(now.store, { recursive: true });
    rmSync(tombstoneRegistryDir(now.store), { recursive: true });
    const output = ok(now.snapshot.restore(handle));
    assert.match(output, /main\.jsonl/);
    assert.doesNotMatch(output, NAMED);
    assert.deepEqual(await readTable(now.cards), { forgotten: "active", kept: "active" });
  });

  it("N65-A-3 the snapshot adds the records that a rebuilt registry lacks", { skip }, async () => {
    const now = await scene(start, LAYOUTS.flat);
    recordRemoval(now.store, "main", { memoryId: IDS.own, source: "memory_forget" });
    const handle = tool === "shell" ? await secondLater(now.snapshot) : now.snapshot.create();
    const notes = join(tombstoneRegistryDir(now.store), "main.removals.log");
    const [saved] = readFileSync(notes, "utf8").split("\n");
    rmSync(notes);
    recordRemoval(now.store, "main", { memoryId: IDS.shared, source: "wiki.delete" });
    const [rebuilt] = readFileSync(notes, "utf8").split("\n");
    ok(now.snapshot.restore(handle));
    assert.equal(readFileSync(notes, "utf8"), `${saved}\n${rebuilt}\n`);
    assert.deepEqual(await readTable(now.cards), { forgotten: "deleted", kept: "active" });
    ok(now.snapshot.restore(handle));
    assert.equal(readFileSync(notes, "utf8"), `${saved}\n${rebuilt}\n`, "nothing is added twice");
  });
});

/** `backup-snapshot.sh` names a snapshot after the second it starts in. */
async function secondLater(snapshot) {
  for (;;) {
    const result = snapshot.tryCreate();
    if (result.status === 0) return { id: /^Snapshot: +(.+)$/m.exec(result.stdout)[1] };
    assert.match(result.stderr, /File exists/);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

for (const layout of ["flat", "a namespace next to the store"]) it(`N65-A-2 an interrupted shell restore still knows the first store, ${layout}`, { skip: POSIX_ONLY }, async () => {
  const now = await scene(TOOLS.shell, LAYOUTS[layout]);
  now.intend();
  await deleteRow(now.cards);
  const hook = join(now.host.home, "hook.sh");
  writeFileSync(hook, `set -T\ntrap 'if [[ "$BASH_COMMAND" == RECORDS=* || "$BASH_COMMAND" == "for record in"* || "$BASH_COMMAND" == REAPPLY_OUTPUT=* ]]; then kill -9 $$; fi' DEBUG\n`);
  const killed = spawnSyncBounded("bash", [script("restore-snapshot.sh"), "--confirm", now.handle.id], { encoding: "utf8", env: { ...now.host.env, BASH_ENV: hook } });
  assert.equal(killed.signal, "SIGKILL", killed.stdout + killed.stderr);
  assert.deepEqual(await readTable(now.cards), { forgotten: "active", kept: "active" }, "the store is the one of the snapshot already");
  assert.doesNotMatch(ok(now.snapshot.restore(now.handle)), NAMED);
  assert.deepEqual(await readTable(now.cards), { forgotten: "deleted", kept: "active" });
});

it("N65-A-2 the snapshot of the interrupted run may be gone", { skip: POSIX_ONLY }, async () => {
  const now = await scene(TOOLS.shell, LAYOUTS.flat);
  const other = await secondLater(now.snapshot);
  now.intend();
  await deleteRow(now.cards);
  const hook = join(now.host.home, "hook.sh");
  writeFileSync(hook, `set -T\ntrap 'if [[ "$BASH_COMMAND" == RECORDS=* ]]; then kill -9 $$; fi' DEBUG\n`);
  assert.equal(spawnSyncBounded("bash", [script("restore-snapshot.sh"), "--confirm", other.id], { encoding: "utf8", env: { ...now.host.env, BASH_ENV: hook } }).signal, "SIGKILL");
  renameSync(other.id, join(now.host.home, "moved"));
  assert.doesNotMatch(ok(now.snapshot.restore(now.handle)), NAMED);
  assert.deepEqual(await readTable(now.cards), { forgotten: "deleted", kept: "active" });
});

/** A forgotten card with its archive, and a registry that is lost afterwards. */
function lostRegistry() {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const store = join(host.home, "store");
  const log = join(host.state, ".adaptive-learning", "destructive-ops.jsonl");
  const archive = (agent, card) => {
    const path = join(host.state, "memory", "_archive", agent, `2026-${card.id}.json`);
    put(path, JSON.stringify(card));
    return path;
  };
  const events = (...list) => put(log, list.map((event) => `${JSON.stringify({ event: "memory.deleted", source: "telegram_forget", ...event })}\n`).join(""));
  const repair = (...args) => {
    const result = spawnSyncBounded(process.execPath, [script("repair-tombstones.mjs"), ...args], { encoding: "utf8", env: host.env });
    return { ...result, report: JSON.parse(result.stdout) };
  };
  return { host, store, log, archive, events, repair };
}
const card = { id: IDS.own, text: "forgotten own", scope: "agent-private", status: "deleted" };

it("N65-A-3 a recovered /forget names its archive, and the registry can be rebuilt from the log", async () => {
  const { host, store, log, archive, repair } = lostRegistry();
  const archiveRef = archive("main", card);
  const copied = { ...card, canonicalOriginId: IDS.family };
  writeFileSync(archiveRef, JSON.stringify(copied));
  appendTombstoneToRegistry(store, "main", { ...buildTombstone({ card: copied, agentId: "main", archiveRef }), status: "attempted" });
  await recoverForgetIntents(store, "main", { getById: async () => copied }, () => host.state);
  const [event] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual([event.result, event.archivePath, event.canonicalOriginId], ["recovered", archiveRef, IDS.family]);

  const [before] = readTombstonesFromRegistry(store, "main");
  rmSync(tombstoneRegistryDir(store), { recursive: true });
  const { status, report, stderr } = repair("--apply");
  assert.equal(status, 0, stderr);
  assert.equal(report.reconstructed, 1);
  const [after] = readTombstonesFromRegistry(store, "main");
  assert.deepEqual([after.status, after.contentFingerprint, after.canonicalOriginId], ["committed", before.contentFingerprint, IDS.family]);
});

it("N65-A-3 a second /forget after a crash finds the archive of the first", () => {
  const { store } = lostRegistry();
  appendTombstoneToRegistry(store, "main", { ...buildTombstone({ card, agentId: "main", archiveRef: "/archive/own.json" }), status: "attempted" });
  const { tombstone } = backfillCommittedTombstone(store, card, { agentId: "main", archiveRef: "" });
  assert.equal(tombstone.archiveRef, "/archive/own.json");
});

it("N65-A-3 a deletion without an archive on record does not keep the others from being rebuilt", async () => {
  const { host, store, archive, events, repair } = lostRegistry();
  const other = { ...card, id: IDS.family, text: "another card" };
  const twice = { ...card, id: IDS.shared, text: "forgotten twice" };
  await writeTable(join(store, "main"), "own");
  const snapshot = TOOLS.node(host, () => store);
  const handle = snapshot.create();
  events(
    { agentId: "main", memoryId: card.id, result: "recovered" },
    { agentId: "other", memoryId: other.id, result: "committed", archivePath: archive("other", other) },
    // The event without the path comes first, the later one proves the content.
    { agentId: "main", memoryId: twice.id, result: "already_tombstoned", archivePath: "" },
    { agentId: "main", memoryId: twice.id, result: "committed", archivePath: archive("main", twice) },
  );
  const check = ({ status, report, stderr }, reconstructed) => {
    assert.equal(status, 2, stderr);
    assert.match(stderr, /not complete/);
    assert.equal(report.reconstructed, reconstructed);
    assert.deepEqual(report.withoutArchive, [{ memoryId: card.id, agentId: "main" }]);
  };
  check(repair(), 3);
  assert.throws(() => readdirSync(tombstoneRegistryDir(store)), { code: "ENOENT" }, "a dry run writes nothing");
  check(repair("--apply"), 3);
  check(repair("--apply"), 0);
  assert.deepEqual(readTombstonesFromRegistry(store, "other").map((entry) => entry.memoryId), [other.id]);
  assert.deepEqual(readTombstonesFromRegistry(store, "main").map((entry) => entry.memoryId), [twice.id]);
  assert.deepEqual(readRemovals(store, "main").removals.map((note) => note.memoryId), [card.id]);

  ok(snapshot.restore(handle));
  assert.deepEqual(await readTable(join(store, "main")), { forgotten: "deleted", kept: "active" });
});

it("N65-A-3 a damaged source still stops the repair", () => {
  const { store, archive, events, repair, log } = lostRegistry();
  events({ agentId: "main", memoryId: card.id, result: "recovered" }, { agentId: "main", memoryId: IDS.family, result: "committed", archivePath: archive("main", { ...card, id: IDS.family }) });
  writeFileSync(log, "{broken\n", { flag: "a" });
  assert.equal(repair("--apply").status, 1);
  assert.throws(() => readdirSync(tombstoneRegistryDir(store)), { code: "ENOENT" });
});
