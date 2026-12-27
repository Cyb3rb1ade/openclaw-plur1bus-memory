import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as lancedb from "@lancedb/lancedb";
import { makeTempDir } from "./helpers/temp-dir.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { mediaRowId } from "../engine/store/media-db.js";
import { successorId } from "../lib/safe-update.js";
import { appendTombstoneToRegistry, buildTombstone, listPreviousVersions, recordRemoval } from "../lib/tombstone.js";
import { isMediaJobDeleted, isMediaRowDeleted, mediaJobId } from "../lib/media/queue.js";
import { createSnapshot, restoreSnapshot } from "../lib/snapshot/store-snapshot.js";

const cli = fileURLToPath(new URL("../scripts/snapshot-store.mjs", import.meta.url));
const id = "aaaaaaaa-1111-4111-8111-111111111111";
const card = { id, text: "original", scope: "agent-private", status: "active", epistemicStatus: "observed" };

async function fixture(generation, writerOnly = false) {
  const stateDir = makeTempDir("restore-");
  const baseDbPath = join(stateDir, "memory", "store");
  const root = generation ? join(baseDbPath, "generations", "g1", "primary") : baseDbPath;
  const dir = join(root, "main");
  mkdirSync(dir, { recursive: true });
  if (generation) {
    const fingerprintId = "embedding:v1:sha256:" + "a".repeat(64);
    writeFileSync(join(baseDbPath, "generations", "g1", "generation.json"), JSON.stringify({
      schemaVersion: 1, generation: "g1", fingerprintId, dimensions: 2, tables: {},
    }));
    const config = { baseDbPath, namespaces: { activeWriteNamespace: "primary" },
      reembedding: { activeGeneration: "g1", fingerprintId, dimensions: 2 } };
    writeFileSync(join(stateDir, "openclaw.json"), JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config } } } }));
  }
  const db = await lancedb.connect(dir);
  const table = await db.createTable("memories", [{ ...card, vector: [1, 0] }]);
  table.close();
  db.close();
  const snap = await createSnapshot({ stateDir, baseDbPath: writerOnly ? root : baseDbPath });
  const entry = buildTombstone({ card, agentId: "main", actor: "user", actorType: "human", sourceOp: "forget" });
  appendTombstoneToRegistry(baseDbPath, "main", { ...entry, status: "committed" });
  return { stateDir, baseDbPath: writerOnly ? root : baseDbPath, dir, snapshotId: snap.id };
}

for (const generation of [false, true, "writer-only"]) it("N53-8-1/2 restore respects committed deletions, generation=" + generation, async () => {
  const { stateDir, baseDbPath, dir, snapshotId } = await fixture(generation, generation === "writer-only");
  const result = spawnSyncBounded(process.execPath, [cli, "restore", "--state-dir", stateDir, "--base-db-path", baseDbPath,
    "--id", snapshotId, "--json"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const db = await lancedb.connect(dir);
  const table = await db.openTable("memories");
  try {
    assert.equal((await table.query().toArray())[0].status, "deleted");
  } finally {
    table.close();
    db.close();
  }
});

for (const state of ["deleted", "active", "unreadable"]) it(`N64-C-1 restore and an unfinished /forget whose row in the replaced store is ${state}`, async () => {
  const { stateDir, baseDbPath, dir, snapshotId } = await fixture(true);
  const registry = join(stateDir, "memory", "_tombstones", "main.jsonl");
  const [record] = readFileSync(registry, "utf8").trim().split("\n").map(line => JSON.parse(line));
  writeFileSync(registry, `${JSON.stringify({ ...record, refs: { route: { generation: "g1", namespace: "primary" } }, status: "attempted" })}\n`);
  const open = async () => (await lancedb.connect(dir)).openTable("memories");
  if (state === "deleted") await (await open()).update({ where: `id = "${id}"`, values: { status: "deleted" } });
  if (state === "unreadable") rmSync(join(dir, "memories.lance", "_versions"), { recursive: true });
  const result = spawnSyncBounded(process.execPath, [cli, "restore", "--state-dir", stateDir, "--base-db-path", baseDbPath,
    "--id", snapshotId, "--json"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await (await open()).query().toArray())[0].status, state === "active" ? "active" : "deleted");
  assert.deepEqual(JSON.parse(result.stdout).result.deletionsUnverified, state === "unreadable" ? [{ agent: "main", memoryId: id }] : undefined);
});

it("N53-8-1 missing or incomplete reconciliation leaves the current store in place", async () => {
  const { stateDir, baseDbPath, snapshotId } = await fixture(false);
  const marker = join(baseDbPath, "after-snapshot");
  writeFileSync(marker, "current");
  for (const [reconcileDeletions, reason, message] of [
    [undefined, "reconciler-required", /snapshot-store\.mjs/],
    [async () => ({ ok: false, report: { errors: [{ agent: "main", memoryId: id, error: "disk" }] } }), "reconciliation-failed", new RegExp(`main/${id}: disk`)],
  ]) {
    await assert.rejects(restoreSnapshot({ stateDir, baseDbPath, id: snapshotId, reconcileDeletions }), { reason, message });
    assert.ok(existsSync(marker));
  }
});

it("N53-8-7 reports an incomplete media carry-over and keeps the previous path", async () => {
  const stateDir = makeTempDir("carry-");
  const baseDbPath = join(stateDir, "memory", "store");
  mkdirSync(join(baseDbPath, "_media"), { recursive: true });
  writeFileSync(join(baseDbPath, "entry"), "original");
  const snap = await createSnapshot({ stateDir, baseDbPath, excludeStoreNames: ["_media"] });
  const preload = join(stateDir, "rename.cjs");
  writeFileSync(preload, `
    const fs = require("node:fs/promises");
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (require("node:path").basename(from) === "_media") throw new Error("busy");
      return rename(from, to);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const result = spawnSyncBounded(process.execPath, ["--require", preload, cli, "restore", "--state-dir", stateDir,
    "--base-db-path", baseDbPath, "--id", snap.id, "--json"], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.ok, false);
  assert.equal(doc.error.reason, "carry-over-incomplete");
  assert.ok(result.stderr.includes(doc.result.preRestorePath));
  assert.ok(existsSync(join(doc.result.preRestorePath, "_media")));
});

function restoreCli(stateDir, baseDbPath, snapshotId, env = {}) {
  return spawnSyncBounded(process.execPath, [cli, "restore", "--state-dir", stateDir, "--base-db-path", baseDbPath,
    "--id", snapshotId, "--json"], { encoding: "utf8", env: { ...process.env, ...env } });
}

async function writeRows(dir, rows) {
  mkdirSync(dir, { recursive: true });
  const db = await lancedb.connect(dir);
  const table = await db.createTable("memories", rows.map(row => ({ previousVersion: "", ...card, vector: [1, 0], ...row })));
  table.close();
  db.close();
}

async function readStatus(dir) {
  const db = await lancedb.connect(dir);
  const table = await db.openTable("memories");
  try {
    return (await table.query().toArray()).map(row => [row.id, row.status]).sort((a, b) => a[0].localeCompare(b[0]));
  } finally {
    table.close();
    db.close();
  }
}

it("N54-F-1 agents without a table and duplicate rows do not block a restore", async () => {
  const { stateDir, baseDbPath, dir } = await fixture(false);
  const db = await lancedb.connect(dir);
  const table = await db.openTable("memories");
  await table.add([{ ...card, vector: [1, 0] }]);
  table.close();
  db.close();
  const snap = await createSnapshot({ stateDir, baseDbPath });
  appendTombstoneToRegistry(baseDbPath, "later", buildTombstone({ card, agentId: "later", actor: "user" }));
  const result = restoreCli(stateDir, baseDbPath, snap.id);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(dir), [[id, "deleted"], [id, "deleted"]]);
  assert.equal(existsSync(join(baseDbPath, "later")), false);
});

it("N54-F-2 finds the registry for a home path and for the default namespace", async () => {
  const home = makeTempDir("restore-home-");
  const base = join(home, "memory");
  const writer = join(base, "lancedb-namespaced");
  const dir = join(writer, "main");
  await writeRows(dir, [{}]);
  writeFileSync(join(home, "openclaw.json"), `{
    // edited by hand
    "plugins": { "entries": { "memory-lancedb-namespaced": { "config": {
      "baseDbPath": "~/memory", /* https://example.test/a,} */ "namespaces": { "crossNamespaceRecall": false, },
    } } } },
  }`);
  const snap = await createSnapshot({ stateDir: home, baseDbPath: writer });
  appendTombstoneToRegistry(base, "main", buildTombstone({ card, agentId: "main", actor: "user" }));
  const result = restoreCli(home, writer, snap.id, { HOME: home });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(dir), [[id, "deleted"]]);

  // Another directory below the configured root cannot be assigned.
  const other = join(base, "unknown");
  await writeRows(join(other, "main"), [{}]);
  appendTombstoneToRegistry(writer, "main", buildTombstone({ card, agentId: "main", actor: "user" }));
  const otherSnap = await createSnapshot({ stateDir: home, baseDbPath: other });
  const refused = restoreCli(home, other, otherSnap.id, { HOME: home });
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).error.reason, "unsafe-path");
});

it("N54-F-3 an earlier version of a corrected and forgotten card stays closed", async () => {
  const a2 = successorId(id);
  const a3 = successorId(a2);
  const legacy = "bbbbbbbb-1111-4111-8111-111111111111";
  const other = "cccccccc-1111-4111-8111-111111111111";
  const stateDir = makeTempDir("restore-chain-");
  const baseDbPath = join(stateDir, "memory", "store");
  const dir = join(baseDbPath, "main");
  await writeRows(dir, [{}, { id: legacy }, { id: other, text: "unrelated" }]);
  const snap = await createSnapshot({ stateDir, baseDbPath });
  // The snapshot holds neither a2 nor a3. The second chain has random IDs.
  const rows = { [a2]: { previousVersion: id }, "dddddddd-1111-4111-8111-111111111111": { previousVersion: legacy } };
  for (const last of [{ ...card, id: a3, previousVersion: a2 },
    { ...card, id: "eeeeeeee-1111-4111-8111-111111111111", previousVersion: "dddddddd-1111-4111-8111-111111111111" }]) {
    const previousVersions = await listPreviousVersions(async key => (key === last.id ? last : rows[key]), last.id);
    appendTombstoneToRegistry(baseDbPath, "main", buildTombstone({
      card: last, agentId: "main", actor: "user", previousVersion: last.previousVersion,
      ...(last.id === a3 ? {} : { previousVersions }),
    }));
  }
  const result = restoreCli(stateDir, baseDbPath, snap.id);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(dir), [[id, "deleted"], [legacy, "deleted"], [other, "active"]]);
});

it("N54-F-4 an unreadable configuration blocks a restore only when deletions exist", async () => {
  const stateDir = makeTempDir("restore-config-");
  const baseDbPath = join(stateDir, "memory", "store");
  await writeRows(join(baseDbPath, "main"), [{}]);
  const snap = await createSnapshot({ stateDir, baseDbPath });
  writeFileSync(join(stateDir, "openclaw.json"), '{ "secret": "do-not-print", broken');
  const free = restoreCli(stateDir, baseDbPath, snap.id);
  assert.equal(free.status, 0, free.stderr);
  appendTombstoneToRegistry(baseDbPath, "main", buildTombstone({ card, agentId: "main", actor: "user" }));
  const blocked = restoreCli(stateDir, baseDbPath, snap.id);
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).error.reason, "config-unreadable");
  assert.ok(blocked.stderr.includes(join(stateDir, "openclaw.json")));
  assert.ok(!blocked.stderr.includes("do-not-print"));
});

it("N54-F-6 the column migration skips caches and resolves a home path", async () => {
  const home = makeTempDir("migrate-home-");
  const base = join(home, "memory");
  await writeRows(join(base, "main"), [{}]);
  mkdirSync(join(base, "embedding-cache-v2"));
  mkdirSync(join(base, "llm-result-cache-v1"));
  writeFileSync(join(home, "openclaw.json"), JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config: { baseDbPath: "~/memory" } } } } }));
  const script = fileURLToPath(new URL("../scripts/migrate-missing-columns.mjs", import.meta.url));
  const result = spawnSyncBounded(process.execPath, [script], { encoding: "utf8", env: { ...process.env, HOME: home, OPENCLAW_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 Ziel\(e\) geprüft, 0 Fehler/);
});

const ids = ["a", "b", "c", "d", "e"].map(letter => `${letter.repeat(8)}-2222-4222-8222-222222222222`);
const forget = (base, target, agentId = "main") =>
  appendTombstoneToRegistry(base, agentId, buildTombstone({ card: { ...card, ...target }, agentId, actor: "user" }));
const writeConfig = (stateDir, config, host = {}) => writeFileSync(join(stateDir, "openclaw.json"),
  JSON.stringify({ ...host, plugins: { entries: { "memory-lancedb-namespaced": { config } } } }));

it("N55-A-2 the shell restore finds the registry of a named layout", { skip: process.platform === "win32" && "runs a POSIX shell script" }, async () => {
  const home = makeTempDir("restore-shell-");
  const base = join(home, "memory");
  const writer = join(base, "lancedb-namespaced");
  await writeRows(join(writer, "main"), [{}]);
  writeConfig(home, { baseDbPath: base, namespaces: { activeWriteNamespace: "lancedb-namespaced" } });
  const shell = (name, ...args) => spawnSyncBounded("bash", [fileURLToPath(new URL(`../scripts/${name}`, import.meta.url)), ...args],
    { encoding: "utf8", env: { ...process.env, OPENCLAW_HOME: home } });
  const backup = shell("backup-snapshot.sh");
  assert.equal(backup.status, 0, backup.stderr);
  const [name] = readdirSync(join(home, ".snapshots"));
  forget(base, {});
  const restored = shell("restore-snapshot.sh", "--confirm", join(home, ".snapshots", name));
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.deepEqual(await readStatus(join(writer, "main")), [[id, "deleted"]]);
  const safety = readdirSync(join(home, ".snapshots")).find(entry => entry !== name);
  assert.ok(existsSync(join(home, ".snapshots", safety, "_tombstones", "main.jsonl")), "the safety copy holds the registry");

  // Without the configuration nothing says which store the registry belongs to.
  writeFileSync(join(home, "openclaw.json"), "{}");
  const refused = shell("restore-snapshot.sh", "--confirm", join(home, ".snapshots", name));
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /nothing was restored/);
});

it("N55-A-3 resolves variables like the host and refuses an unknown place of the registry", async () => {
  const stateDir = makeTempDir("restore-env-");
  const base = join(stateDir, "memory");
  const writer = join(base, "lancedb-namespaced");
  const dir = join(writer, "main");
  await writeRows(dir, [{}]);
  const snap = await createSnapshot({ stateDir, baseDbPath: writer });
  forget(base, {});
  const namespaces = { activeWriteNamespace: "lancedb-namespaced" };
  const refuse = (reason) => {
    const result = restoreCli(stateDir, writer, snap.id);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout).error.reason, reason);
  };
  refuse("config-missing");
  writeConfig(stateDir, { baseDbPath: "${N55_BASE}/memory", namespaces });
  refuse("config-unreadable");
  for (const [env, host] of [[{ N55_BASE: stateDir }, {}], [{}, { env: { N55_BASE: stateDir } }], [{}, { env: { vars: { N55_BASE: stateDir } } }]]) {
    writeConfig(stateDir, { baseDbPath: "${N55_BASE}/memory", namespaces }, host);
    const result = restoreCli(stateDir, writer, snap.id, env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await readStatus(dir), [[id, "deleted"]]);
  }
  writeConfig(stateDir, { baseDbPath: "${N55_BASE}/memory", namespaces });
  writeFileSync(join(stateDir, ".env"), `N55_BASE=${stateDir}\n`);
  const result = restoreCli(stateDir, writer, snap.id);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(dir), [[id, "deleted"]]);
});

it("N55-A-4 noted deletions stay closed, also in existing shared pools", async () => {
  const stateDir = makeTempDir("restore-notes-");
  const base = join(stateDir, "memory", "store");
  const pools = join(base, ".plur1bus-shared");
  const row = (n, rest) => ({ id: ids[n], text: `text ${n}`, sourceAgentId: "main", ...rest });
  await writeRows(join(base, "main"), [row(0), row(1), row(2)]);
  await writeRows(join(pools, "workspaces", "team"), [row(3), row(4, { sourceAgentId: "other" })]);
  await writeRows(join(pools, "users", "person"), [row(2)]);
  const snap = await createSnapshot({ stateDir, baseDbPath: base });
  recordRemoval(base, "main", { memoryId: ids[0], source: "memory_forget" });
  recordRemoval(base, "main", { memoryId: ids[1], source: "memory_unimport" });
  recordRemoval(base, "main", { memoryId: ids[1], source: "memory_import", restored: true });
  // main has no say over a row that another agent shared.
  for (const memoryId of [ids[2], ids[3], ids[4]]) recordRemoval(base, "main", { memoryId, source: "share-retract", shared: true });
  const result = restoreCli(stateDir, base, snap.id);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(join(base, "main")), [[ids[0], "deleted"], [ids[1], "active"], [ids[2], "active"]]);
  assert.deepEqual(await readStatus(join(pools, "workspaces", "team")), [[ids[3], "deleted"], [ids[4], "active"]]);
  assert.deepEqual(await readStatus(join(pools, "users", "person")), [[ids[2], "deleted"]]);
  assert.deepEqual(readdirSync(join(pools, "workspaces")), ["team"], "no pool was created");
});

it("N55-A-5 closes duplicates and merge sources of a forgotten card in the same scope only", async () => {
  const stateDir = makeTempDir("restore-same-");
  const base = join(stateDir, "memory", "store");
  const dir = join(base, "main");
  const owner = { workspaceId: "", workspaceKey: "", ownerUserId: "" };
  await writeRows(dir, [
    { ...owner, id: ids[0], text: "forgotten" }, { ...owner, id: ids[1], text: "forgotten" },
    { ...owner, id: ids[2], text: "forgotten", scope: "workspace", workspaceId: "w" }, { ...owner, id: ids[3], text: "merge source" },
  ]);
  const snap = await createSnapshot({ stateDir, baseDbPath: base });
  const merged = { ...card, id: ids[4], text: "merged", mergedFrom: JSON.stringify([ids[3], "valid-time:0:0"]) };
  forget(base, { id: ids[0], text: "forgotten" });
  const previousVersions = await listPreviousVersions(async key => (key === merged.id ? merged : undefined), merged.id);
  appendTombstoneToRegistry(base, "main", buildTombstone({ card: merged, agentId: "main", actor: "user", previousVersions }));
  const result = restoreCli(stateDir, base, snap.id);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(dir), [[ids[0], "deleted"], [ids[1], "deleted"], [ids[2], "active"], [ids[3], "deleted"]]);
});

it("N55-A-6 reconciles every namespace, not only the writer", async () => {
  const stateDir = makeTempDir("restore-namespaces-");
  const base = join(stateDir, "store");
  await writeRows(join(base, "old", "main"), [{}]);
  await writeRows(join(base, "new", "main"), [{ id: ids[0], text: "unrelated" }]);
  const snap = await createSnapshot({ stateDir, baseDbPath: base });
  forget(base, {});
  writeConfig(stateDir, { baseDbPath: base, namespaces: { activeWriteNamespace: "new", legacyReadOnlyNamespaces: ["old"], crossNamespaceRecall: true } });
  const result = restoreCli(stateDir, base, snap.id);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(join(base, "old", "main")), [[id, "deleted"]]);
  assert.deepEqual(await readStatus(join(base, "new", "main")), [[ids[0], "active"]]);
});

const fingerprintId = "embedding:v1:sha256:" + "a".repeat(64);
for (const named of [false, true]) for (const generation of [false, true]) for (const link of [false, true]) {
  it(`N56-A-1/2 card, shared pool and media stay deleted, named=${named}, generation=${generation}, link=${link}`, { skip: link && process.platform === "win32" && "creating a symlink needs extra rights on win32" }, async () => {
    const stateDir = makeTempDir("restore-layout-");
    const real = join(stateDir, "real");
    const base = join(real, "store");
    const writer = join(base, ...(generation ? ["generations", "g1"] : []), ...(named ? ["primary"] : []));
    const pool = join(base, ...(generation ? ["generations", "g1"] : []), ".plur1bus-shared", "workspaces", "team");
    await writeRows(join(writer, "main"), [{}]);
    await writeRows(pool, [{ id: ids[0], text: "shared", sourceAgentId: "main" }]);
    if (generation) {
      writeFileSync(join(base, "generations", "g1", "generation.json"), JSON.stringify({ schemaVersion: 1, generation: "g1", fingerprintId, dimensions: 2, tables: {} }));
    }
    writeConfig(stateDir, { baseDbPath: base, ...(named ? { namespaces: { activeWriteNamespace: "primary" } } : {}),
      ...(generation ? { reembedding: { activeGeneration: "g1", fingerprintId, dimensions: 2 } } : {}) });
    const alias = join(stateDir, "alias");
    if (link) symlinkSync(real, alias);
    const given = path => (link ? join(alias, relative(real, path)) : path);
    const whole = await createSnapshot({ stateDir, baseDbPath: given(base) });
    const part = writer === base ? null : await createSnapshot({ stateDir, baseDbPath: given(writer) });
    forget(base, {});
    recordRemoval(base, "main", { memoryId: ids[0], source: "share-retract", shared: true });
    const media = { sourceMessageId: "msg-" + "b".repeat(64), mediaSha256: "c".repeat(64), blobPaths: [] };
    const mediaId = mediaRowId({ ...media, index: 0 });
    recordRemoval(base, "main", { memoryId: mediaId, source: "media.delete", media });
    const check = async (withPool) => {
      assert.deepEqual(await readStatus(join(writer, "main")), [[id, "deleted"]]);
      if (withPool) assert.deepEqual(await readStatus(pool), [[ids[0], "deleted"]]);
    };

    const result = restoreCli(stateDir, given(base), whole.id);
    assert.equal(result.status, 0, result.stderr);
    await check(true);
    assert.equal(isMediaRowDeleted(base, "main", mediaId), true);
    assert.equal(isMediaJobDeleted(base, "main", mediaJobId("main", media.sourceMessageId, 0)), true);
    if (!part) return;
    // Only a flat generation holds the pools inside the writer directory.
    const partial = restoreCli(stateDir, given(writer), part.id);
    assert.equal(partial.status, 0, partial.stderr);
    await check(generation && !named);
    assert.deepEqual(readdirSync(writer).filter(name => name.includes("media")), []);

    // A lost store is still recognized by its folder.
    rmSync(writer, { recursive: true });
    const lost = restoreCli(stateDir, given(writer), part.id);
    assert.equal(lost.status, 0, lost.stderr);
    await check(generation && !named);
  });
}

it("a state directory behind a link has one registry, not two", { skip: process.platform === "win32" && "creating a symlink needs extra rights on win32" }, async () => {
  const link = join(makeTempDir("restore-linked-"), "state");
  symlinkSync(makeTempDir("restore-disk-"), link);
  const baseDbPath = join(link, "memory", "store");
  const dir = join(baseDbPath, "main");
  await writeRows(dir, [{}]);
  const snap = await createSnapshot({ stateDir: link, baseDbPath });
  forget(baseDbPath, {});
  const result = restoreCli(link, baseDbPath, snap.id);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(dir), [[id, "deleted"]]);

  // Next to a linked store and next to its target lie two registries. Either may hold deletions.
  const other = join(link, "other", "store");
  await writeRows(join(other, "main"), [{}]);
  const alias = join(link, "alias");
  symlinkSync(other, alias);
  const aliasSnap = await createSnapshot({ stateDir: link, baseDbPath: alias });
  for (const path of [alias, other]) forget(path, {});
  const refused = restoreCli(link, alias, aliasSnap.id);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).error.reason, "config-missing");
});

it("N56-A-2 finds the registry next to the target of a link without a configuration", { skip: process.platform === "win32" && "creating a symlink needs extra rights on win32" }, async () => {
  const stateDir = makeTempDir("restore-link-");
  const base = join(stateDir, "real", "store");
  await writeRows(join(base, "main"), [{}]);
  symlinkSync(base, join(stateDir, "link"));
  const snap = await createSnapshot({ stateDir, baseDbPath: join(stateDir, "link") });
  forget(base, {});
  const result = restoreCli(stateDir, join(stateDir, "link"), snap.id);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await readStatus(join(base, "main")), [[id, "deleted"]]);
});
