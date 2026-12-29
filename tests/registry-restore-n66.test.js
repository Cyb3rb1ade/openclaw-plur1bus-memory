/**
 * Deletion records and a restore: which cards a recorded text closes (N66-A-1),
 * how the records of a snapshot join the live ones (N66-A-2), what the log
 * proves about a lost registry (N66-A-3, N66-A-D1), and a safety copy whose snapshot is
 * gone (N66-A-4).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { IDS, POSIX_ONLY, TOOLS, installation, put, readTable, script, writeTable } from "./helpers/snapshot-installation.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { repeatDeletions } from "../lib/snapshot/repeat-deletions.js";
import { addMissingRecords } from "../lib/snapshot/store-snapshot.js";
import { appendTombstoneToRegistry, buildTombstone, findBlockingTombstoneForCapture, isRegistryRecord, readRemovals, readTombstonesFromRegistry, recordRemoval, tombstoneRegistryDir } from "../lib/tombstone.js";

const NAMED = /never reported its outcome/;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const HOUR = 3_600_000;
const CARD = { id: IDS.own, text: "forgotten own", scope: "agent-private" };
const ok = (result) => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout + result.stderr;
};
const flat = () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const store = join(host.home, "store");
  return { host, store, cards: join(store, "main") };
};
/** `backup-snapshot.sh` names a snapshot after the second it starts in. */
async function create(snapshot) {
  for (;;) {
    const result = snapshot.tryCreate();
    if (result.status === 0) return { id: /^Snapshot: +(.+)$/m.exec(result.stdout)?.[1] ?? JSON.parse(result.stdout).result.id };
    assert.match(result.stderr, /File exists/);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("N66-A-1 a forgotten text closes only what was there when it was forgotten", () => {
  const id = (n) => `dddddddd-1111-4111-8111-${String(n).padStart(12, "0")}`;
  async function remaining(rows, deletedAt) {
    const store = join(makeTempDir("n66-text-"), "store");
    const dir = join(store, "main");
    mkdirSync(dir, { recursive: true });
    const db = await lancedb.connect(dir);
    const table = await db.createTable("memories", rows.map((row) => ({ text: CARD.text, scope: "agent-private", status: "active", vector: [1, 0], ...row })));
    appendTombstoneToRegistry(store, "main", { ...buildTombstone({ card: CARD, agentId: "main" }), deletedAt });
    const { ok: done } = await repeatDeletions({ baseDbPath: store, apply: true, locate: () => ({ roots: [store], shared: [] }) });
    assert.equal(done, true);
    await table.checkoutLatest();
    const left = (await table.query().toArray()).filter((row) => row.status === "active").map((row) => row.id).sort();
    table.close();
    db.close();
    return left;
  }

  it("compares the time of the row, a version and an imported card with their own", async () => {
    const at = (created, version = 0) => ({ createdAt: BigInt(created), versionCreatedAt: BigInt(version) });
    const rows = [
      { id: id(1), ...at(T0 + 1) },
      { id: id(2), ...at(T0 - HOUR, T0 + HOUR) },
      { id: id(3), ...at(T0) },
      { id: id(4), ...at(T0 - HOUR, T0 - 1) },
      { id: id(5), ...at(0) },
      // The ID named by the deletion is closed whenever the row was written.
      { id: IDS.own, ...at(T0 + HOUR) },
    ];
    assert.deepEqual(await remaining(rows, new Date(T0).toISOString()), [id(1), id(2)]);
    // `repair-tombstones.mjs` takes the number of a recovered /forget over.
    assert.deepEqual(await remaining(rows, T0), [id(1), id(2)]);
    assert.deepEqual(await remaining(rows, "not a date"), []);
  });

  it("closes a row of a table without these columns", async () => {
    assert.deepEqual(await remaining([{ id: id(1) }], new Date(T0).toISOString()), []);
  });

  for (const [tool, start] of Object.entries(TOOLS)) it(`${tool}: a card stored again on purpose survives the return of the old record`, { skip: tool === "shell" && POSIX_ONLY }, async () => {
    const { host, store, cards } = flat();
    await writeTable(cards, "own");
    const snapshot = start(host, () => store);
    appendTombstoneToRegistry(store, "main", buildTombstone({ card: CARD, agentId: "main", deletedAt: new Date(T0).toISOString() }));
    const first = await create(snapshot);
    // The registry is lost, and the rebuilt one has no proof of the content.
    rmSync(tombstoneRegistryDir(store), { recursive: true });
    recordRemoval(store, "main", { memoryId: IDS.own, source: "telegram_forget" });
    assert.equal(findBlockingTombstoneForCapture(store, { agentId: "main", text: CARD.text }), null);
    rmSync(cards, { recursive: true });
    mkdirSync(cards);
    const db = await lancedb.connect(cards);
    (await db.createTable("memories", [{ ...CARD, id: id(1), status: "active", createdAt: BigInt(T0 + HOUR), vector: [1, 0] }])).close();
    db.close();
    const second = await create(snapshot);
    ok(snapshot.restore(first));
    assert.deepEqual(await readTable(cards), { forgotten: "deleted", kept: "active" });
    ok(snapshot.restore(second));
    assert.deepEqual(await readTable(cards), { forgotten: "active" });
  });
});

describe("N66-A-2 records of a snapshot join the live ones by time", () => {
  const FILE = "main.removals.log";
  const note = (card, status, ms) => JSON.stringify({
    schemaVersion: 1, memoryId: card, agentId: "main", status, source: "memory_forget", at: new Date(ms).toISOString(), previousVersions: [],
  });
  /** What the live file holds afterwards. */
  async function join2(saved, live, isRecord = isRegistryRecord, name = FILE) {
    const root = makeTempDir("n66-merge-");
    const from = join(root, "saved");
    const to = join(root, "_tombstones");
    put(join(from, name), saved);
    if (live !== null) put(join(to, name), live);
    const result = await addMissingRecords({ from, to, isRecord });
    return { result, text: readFileSync(join(to, name), "utf8"), store: join(root, "store") };
  }
  const file = (lines) => lines.map((line) => `${line}\n`).join("");
  const last = (lines) => Object.fromEntries(lines.map((line) => JSON.parse(line)).map(({ memoryId, status }) => [memoryId, status]));

  for (const [tool, start] of Object.entries(TOOLS)) it(`${tool}: a withdrawn deletion stays withdrawn when the live registry is older`, { skip: tool === "shell" && POSIX_ONLY }, async () => {
    const { host, store, cards } = flat();
    await writeTable(cards, "own");
    recordRemoval(store, "main", { memoryId: IDS.own, source: "memory_unimport" });
    const notes = join(tombstoneRegistryDir(store), FILE);
    const older = readFileSync(notes, "utf8");
    recordRemoval(store, "main", { memoryId: IDS.own, source: "memory_import", restored: true });
    const whole = readFileSync(notes, "utf8");
    const snapshot = start(host, () => store);
    const handle = await create(snapshot);
    writeFileSync(notes, older);
    ok(snapshot.restore(handle));
    assert.equal(readFileSync(notes, "utf8"), whole);
    assert.deepEqual(await readTable(cards), { forgotten: "active", kept: "active" });
  });

  it("a complete, a shorter and a patchy registry end in the same state of every card", async () => {
    // A small generator, so that a failure can be repeated.
    let seed = 66;
    const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const cards = Object.values(IDS);
    for (let run = 0; run < 40; run += 1) {
      let ms = T0;
      const full = Array.from({ length: 1 + random(14) }, () => {
        // Often within the same millisecond, so that equal lines occur.
        ms += random(3) ? 0 : 5;
        return note(cards[random(3)], random(2) ? "removed" : "restored", ms);
      });
      const saved = full.slice(0, 1 + random(full.length));
      const cut = full.slice(0, random(full.length + 1));
      const jumped = full.map((line) => JSON.stringify({ ...JSON.parse(line), at: new Date(T0 + random(4)).toISOString() }));
      // A snapshot older than the live file: with equal lines nobody could tell which of them is missing.
      const unique = [...new Set(full)];
      const early = unique.slice(0, 1 + random(unique.length));
      for (const [kind, from, live, want] of [
        ["complete", saved, full, full],
        ["shorter", full, cut, full],
        ["patchy", full, full.filter(() => random(3)), full],
        ["patchy and newer", early, unique.filter((_line, index) => index >= early.length || random(3)), unique],
        ["clock set back", jumped, jumped.filter(() => random(3)), jumped],
      ]) {
        const { text } = await join2(file(from), file(live));
        const got = text.split("\n").filter(Boolean);
        assert.deepEqual(last(got), last(want), `run ${run}, ${kind}`);
        assert.deepEqual(got, want, `run ${run}, ${kind}`);
        assert.deepEqual((await join2(file(from), text)).result.restored, [], `run ${run}, ${kind}: nothing is added twice`);
      }
    }
  });

  it("keeps a line that stands in the file twice on purpose, and the order of each file", async () => {
    const [a, b] = [note(IDS.own, "removed", T0), note(IDS.own, "restored", T0)];
    assert.equal((await join2(file([a, b, a]), file([a, b]))).text, file([a, b, a]));
    const [late, early, between] = [note(IDS.own, "removed", T0 + 100), note(IDS.own, "restored", T0 + 50), note(IDS.family, "removed", T0 + 70)];
    assert.equal((await join2(file([late, early]), file([between]))).text, file([between, late, early]));
    const equal = note(IDS.family, "restored", T0);
    assert.equal((await join2(file([a]), file([equal]))).text, file([a, equal]), "the saved line goes first at the same time");
  });

  it("leaves a cut off last line to the reader", async () => {
    const [a, b] = [note(IDS.own, "removed", T0), note(IDS.family, "removed", T0 + 1)];
    const { text, store } = await join2(file([a]), `${b}\n{"schemaVersion":1,"mem`);
    assert.equal(text, `${a}\n${b}\n{"schemaVersion":1,"mem`);
    assert.deepEqual(readRemovals(store, "main").removals.map(({ memoryId }) => memoryId), [IDS.own, IDS.family]);
    // Without its newline a complete last line is a record.
    assert.equal((await join2(file([a]), b)).text, file([a, b]));
  });

  it("leaves out what the reader would refuse, and says how much", async () => {
    const good = note(IDS.own, "removed", T0);
    const future = JSON.stringify({ ...JSON.parse(good), schemaVersion: 2 });
    const foreign = JSON.stringify({ ...JSON.parse(good), agentId: "other" });
    for (const live of [null, file([note(IDS.family, "removed", T0 + 1)])]) {
      const { result, text } = await join2(`${file([future, good, foreign])}{"cut`, live);
      assert.deepEqual(result, { restored: [FILE], skipped: [{ name: FILE, lines: 3 }] });
      assert.equal(text, `${good}\n${live ?? ""}`);
    }
    const tombstone = JSON.stringify(buildTombstone({ card: CARD, agentId: "main" }));
    const { result, text } = await join2(file([JSON.stringify({ ...JSON.parse(tombstone), scope: "nobody" }), tombstone]), null, isRegistryRecord, "main.jsonl");
    assert.deepEqual([result.skipped, text], [[{ name: "main.jsonl", lines: 1 }], file([tombstone])]);
    // A damaged line the live file has already is no line of the snapshot.
    assert.deepEqual((await join2(file([future, good]), file([future, good]))).result, { restored: [], skipped: [] });
  });

  for (const [tool, start] of Object.entries(TOOLS)) it(`${tool}: a line that was removed by hand does not come back and block the restore`, { skip: tool === "shell" && POSIX_ONLY }, async () => {
    const { host, store, cards } = flat();
    await writeTable(cards, "own");
    appendTombstoneToRegistry(store, "main", buildTombstone({ card: CARD, agentId: "main", deletedAt: new Date(T0).toISOString() }));
    const registry = join(tombstoneRegistryDir(store), "main.jsonl");
    const clean = readFileSync(registry, "utf8");
    writeFileSync(registry, `${JSON.stringify({ ...JSON.parse(clean), schemaVersion: 2 })}\n${clean}`);
    const snapshot = start(host, () => store);
    const handle = await create(snapshot);
    writeFileSync(registry, clean);
    assert.match(ok(snapshot.restore(handle)), /1 damaged or unknown lines of main\.jsonl/);
    assert.equal(readFileSync(registry, "utf8"), clean);
    assert.deepEqual(await readTable(cards), { forgotten: "deleted", kept: "active" });
  });
});

describe("N66-A-3 a rebuilt registry uses the archive that another /forget of the card names", () => {
  function rebuild(change = () => {}, events = null) {
    const { host, store } = flat();
    const archive = join(host.state, "memory", "_archive", "main", `2026-${CARD.id}.json`);
    put(archive, JSON.stringify(CARD));
    change(archive);
    const at = (hours) => new Date(T0 + hours * HOUR).toISOString();
    const list = events ?? [
      { result: "failed", archivePath: archive, timestamp: at(0) },
      { result: "already_tombstoned", archivePath: "", canonicalOriginId: CARD.id, timestamp: at(1) },
    ];
    put(join(host.state, ".adaptive-learning", "destructive-ops.jsonl"), list.map((event) => `${JSON.stringify({
      event: "memory.deleted", source: "telegram_forget", agentId: "main", memoryId: CARD.id, ...event,
      ...(event.archivePath === "same" ? { archivePath: archive } : {}),
    })}\n`).join(""));
    const run = () => spawnSyncBounded(process.execPath, [script("repair-tombstones.mjs"), "--apply"], { encoding: "utf8", env: host.env });
    const result = run();
    return { store, run, status: result.status, report: JSON.parse(result.stdout), blocked: () => Boolean(findBlockingTombstoneForCapture(store, { agentId: "main", text: CARD.text })) };
  }

  for (const [name, events] of Object.entries({
    failed: [{ result: "failed", archivePath: "same" }, { result: "already_tombstoned", archivePath: "" }],
    uncertain: [{ result: "uncertain", archivePath: "same" }, { result: "committed", archivePath: "" }],
    "named later": [{ result: "recovered" }, { result: "failed", archivePath: "same" }],
  })) it(name, () => {
    const { status, report, store, blocked, run } = rebuild(undefined, events);
    assert.equal(status, 0);
    assert.deepEqual([report.reconstructed, report.withoutBlock, report.withoutArchive], [1, 0, []]);
    assert.equal(blocked(), true);
    assert.equal(run().status, 0);
    assert.equal(readTombstonesFromRegistry(store, "main").length, 1, "a second run adds nothing");
  });

  it("takes the time of the /forget that deleted the card", () => {
    assert.equal(readTombstonesFromRegistry(rebuild().store, "main")[0].deletedAt, new Date(T0).toISOString());
  });

  for (const [name, change] of Object.entries({
    "is gone": (path) => rmSync(path),
    "belongs to another card": (path) => writeFileSync(path, JSON.stringify({ ...CARD, id: IDS.family })),
    "is damaged": (path) => writeFileSync(path, "{"),
  })) it(`notes the deletion without a block when that archive ${name}`, () => {
    const { status, report, store, blocked } = rebuild(change);
    assert.equal(status, 2);
    assert.deepEqual(report.withoutArchive, [{ memoryId: CARD.id, agentId: "main" }]);
    assert.equal(blocked(), false);
    assert.deepEqual(readRemovals(store, "main").removals.map(({ memoryId }) => memoryId), [CARD.id]);
  });
});

describe("N66-A-D1 a rebuilt registry blocks the text when memory_forget and /forget deleted the same card", () => {
  const at = (hours) => new Date(T0 + hours * HOUR).toISOString();
  /** The names of the events stand for their archives. A missing file is an archive that is gone. */
  function rebuild(events, { files = ["memory_forget", "telegram_forget"], note = false } = {}) {
    const { host, store } = flat();
    const archive = (name) => join(host.state, "memory", "_archive", "main", `${name}-${CARD.id}.json`);
    for (const name of files) put(archive(name), JSON.stringify(CARD));
    put(join(host.state, ".adaptive-learning", "destructive-ops.jsonl"), events.map(([source, hours, archived, result = "committed"]) => `${JSON.stringify({
      event: "memory.deleted", source, agentId: "main", memoryId: CARD.id, canonicalOriginId: CARD.id, via: "id",
      archivePath: archived ? archive(source) : "", result, timestamp: at(hours),
    })}\n`).join(""));
    if (note) recordRemoval(store, "main", { memoryId: CARD.id, source: "memory_forget" });
    const run = () => spawnSyncBounded(process.execPath, [script("repair-tombstones.mjs"), "--apply"], { encoding: "utf8", env: host.env });
    const result = run();
    return { run, status: result.status, report: JSON.parse(result.stdout), tombstones: readTombstonesFromRegistry(store, "main"),
      notes: () => readRemovals(store, "main").removals.length, blocked: Boolean(findBlockingTombstoneForCapture(store, { agentId: "main", text: CARD.text })) };
  }

  for (const [name, events] of Object.entries({
    "the /forget names no archive": [["memory_forget", 0, true], ["telegram_forget", 1, false]],
    "the /forget names its archive": [["memory_forget", 0, true], ["telegram_forget", 1, true]],
    "the /forget stands first in the log": [["telegram_forget", 1, false], ["memory_forget", 0, true]],
  })) it(name, () => {
    const result = rebuild(events);
    assert.equal(result.status, 0);
    assert.deepEqual([result.report.reconstructed, result.report.withoutBlock, result.report.withoutArchive], [1, 0, []]);
    assert.equal(result.blocked, true);
    assert.equal(result.notes(), 0, "the block replaces the note");
    assert.deepEqual(result.tombstones.map(({ deletedAt }) => deletedAt), [at(1)], "forgotten since the /forget");
    const again = result.run();
    assert.equal(again.status, 0);
    assert.equal(JSON.parse(again.stdout).reconstructed, 0, "a second run adds nothing");
  });

  it("a note that an earlier run left does not stand in for the block", () => {
    const { status, blocked } = rebuild([["memory_forget", 0, true], ["telegram_forget", 1, false]], { note: true });
    assert.deepEqual([status, blocked], [0, true]);
  });

  it("falls back to the archive of memory_forget when the one of another /forget is gone", () => {
    const { status, blocked } = rebuild([["telegram_forget", -1, true, "failed"], ["memory_forget", 0, true], ["telegram_forget", 1, false]], { files: ["memory_forget"] });
    assert.deepEqual([status, blocked], [0, true]);
  });

  it("without a usable archive one note remains, and the card is named", () => {
    const { status, report, blocked, notes } = rebuild([["memory_forget", 0, true], ["telegram_forget", 1, false]], { files: [] });
    assert.equal(status, 2);
    assert.deepEqual(report.withoutArchive, [{ memoryId: CARD.id, agentId: "main" }]);
    assert.deepEqual([blocked, notes()], [false, 1]);
  });

  it("memory_forget alone blocks nothing", () => {
    const { status, report, blocked, notes } = rebuild([["memory_forget", 0, true], ["memory_forget", 1, false]]);
    assert.deepEqual([status, report.withoutBlock, blocked, notes()], [0, 1, false, 1]);
  });
});

for (const gone of [false, true]) it(`N66-A-4 the run by hand deletes and names an unproved /forget, snapshot ${gone ? "gone" : "there"}`, { skip: POSIX_ONLY }, async () => {
  const { host, store, cards } = flat();
  await writeTable(cards, "own");
  const snapshot = TOOLS.shell(host, () => store);
  const handle = await create(snapshot);
  appendTombstoneToRegistry(store, "main", { ...buildTombstone({ card: CARD, agentId: "main", refs: { route: { generation: "", namespace: "" } } }), status: "attempted" });
  // The safety copy must be younger than the /forget by its whole second.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  rmSync(cards, { recursive: true });
  const hook = join(host.home, "hook.sh");
  writeFileSync(hook, `set -T\ntrap 'if [[ "$BASH_COMMAND" == REAPPLY_OUTPUT=* ]]; then kill -9 $$; fi' DEBUG\n`);
  assert.equal(spawnSyncBounded("bash", [script("restore-snapshot.sh"), "--confirm", handle.id], { encoding: "utf8", env: { ...host.env, BASH_ENV: hook } }).signal, "SIGKILL");
  if (gone) rmSync(handle.id, { recursive: true });
  const snapshots = join(host.state, ".snapshots");
  const safety = join(snapshots, readdirSync(snapshots).find((name) => name.startsWith("pre-restore-safety-")));
  assert.equal(existsSync(handle.id), !gone);
  assert.match(ok(spawnSyncBounded(process.execPath, [script("reapply-tombstones.mjs"), "--apply", "--previous", safety], { encoding: "utf8", env: host.env })), NAMED);
  assert.deepEqual(await readTable(cards), { forgotten: "deleted", kept: "active" });
});
