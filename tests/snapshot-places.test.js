/**
 * Both snapshot tools save and restore everything the configuration names as
 * live data (N57-A-1 to A-3, A-8 and A-10), also outside the store.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import * as nodeFs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { LINKS, POSIX_ONLY, TOOLS, content, forget, installation, put, readTable, reembedding, writeGeneration, writeTable } from "./helpers/snapshot-installation.js";
import { compareStoreWithSnapshot, createSnapshot, restoreSnapshot } from "../lib/snapshot/store-snapshot.js";
import { reapplyTombstones } from "../lib/snapshot/reapply-tombstones.js";
import { configuredLiveData, readPluginConfigFile } from "../lib/store-location.js";
import { tombstoneRegistryDir } from "../lib/tombstone.js";
import { checkSnapshotCovers } from "../scripts/neo-origin-backfill.mjs";

const layout = (home) => ({
  baseDbPath: join(home, "stores", "team"),
  namespaces: { activeWriteNamespace: "team", activeRecallNamespaces: ["team", "family"], legacyReadOnlyNamespaces: ["old"] },
  neo: { statePath: "${N57_NEO_HOME}/neo" },
  reembedding: reembedding("g2"),
});

for (const [tool, start] of Object.entries(TOOLS)) {
  const skip = tool === "shell" && POSIX_ONLY;

  it(`N57-A-2/8 ${tool}: every configured place comes back file by file`, { skip }, () => {
    const host = installation(layout);
    // The host reads this file as well, the shell of an operator does not.
    writeFileSync(join(host.state, ".env"), `N57_NEO_HOME=${join(host.home, "elsewhere")}\n`);
    const stores = join(host.home, "stores");
    const store = join(stores, "team");
    const neo = join(host.home, "elsewhere", "neo");
    const live = [store, join(stores, "family"), join(stores, ".plur1bus-shared"), join(neo, "workspaces"), join(neo, ".retrieval-receipts")];
    writeGeneration(store, "g1");
    writeGeneration(store, "g2");
    const files = [
      join(store, "generations", "g1", "main", "memories.lance", "data", "a"), join(store, "generations", "g2", "main", "memories.lance", "data", "b"),
      join(store, "main", "memories.lance", "data", "c"), join(store, "_media", "main", "picture"), join(store, ".media-queue", "job.json"),
      join(stores, "family", "main", "memories.lance", "data", "d"), join(stores, ".plur1bus-shared", "users", "u1", "memories.lance", "data", "e"),
      join(neo, "workspaces", "main--1", "memory-candidates.jsonl"), join(neo, ".retrieval-receipts", "r.json"),
    ];
    for (const path of files) put(path, `saved ${basename(path)}`);
    put(join(neo, "notes.txt"), "not a part of Neo");
    put(join(stores, "unrelated", "keep"), "keep");
    const saved = live.map(content);

    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    assert.match(handle.output, /stores[\\/]+old/, "a configured namespace without a folder is named");

    for (const path of files) writeFileSync(path, "changed");
    rmSync(join(stores, "family"), { recursive: true });
    rmSync(files[0]);
    for (const dir of live) put(join(dir, "later", "file"), "later");
    const changed = live.map(content);
    writeFileSync(join(neo, "notes.txt"), "newer");
    const result = snapshot.restore(handle);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(live.map(content), saved);
    assert.equal(readFileSync(join(neo, "notes.txt"), "utf8"), "newer");
    assert.deepEqual(content(join(stores, "unrelated")), { keep: "keep" });
    assert.equal(existsSync(join(stores, "old")), false);

    // The state before the restore is kept, too.
    if (tool === "shell") {
      const safety = readdirSync(join(host.state, ".snapshots")).map((name) => join(host.state, ".snapshots", name)).find((dir) => dir !== handle.id);
      assert.deepEqual(content(join(safety, "places", "neo", "workspaces")), changed[3]);
      const back = snapshot.restore({ id: safety });
      assert.equal(back.status, 0, back.stdout + back.stderr);
      assert.deepEqual(live.map(content), changed);
    } else {
      const { preRestorePath, places } = JSON.parse(result.stdout).result;
      assert.deepEqual(content(preRestorePath), changed[0]);
      assert.deepEqual(places.map(({ preRestorePath: aside }) => content(aside)), changed.slice(1));
    }
  });

  it(`N57-A-2 ${tool}: a deletion stays closed in every place, also without its registry`, { skip }, async () => {
    const host = installation((home) => ({ ...layout(home), neo: undefined, reembedding: undefined }));
    const stores = join(host.home, "stores");
    const store = join(stores, "team");
    const tables = {
      own: join(store, "main"), family: join(stores, "family", "main"), shared: join(stores, ".plur1bus-shared", "users", "u1"),
    };
    for (const [name, dir] of Object.entries(tables)) await writeTable(dir, name);
    const snapshot = start(host, () => store);
    forget(store, "own");
    const handle = snapshot.create();
    const registry = join(stores, "_tombstones");
    const older = readFileSync(join(registry, "main.jsonl"), "utf8");
    forget(store, "family");
    const newer = readFileSync(join(registry, "main.jsonl"), "utf8");

    const first = snapshot.restore(handle);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(readFileSync(join(registry, "main.jsonl"), "utf8"), newer, "the live registry is newer and stays");
    const closed = { forgotten: "deleted", kept: "active" };
    assert.deepEqual([await readTable(tables.own), await readTable(tables.family)], [closed, closed]);
    assert.deepEqual(await readTable(tables.shared), { forgotten: "active", kept: "active" }, "nobody deleted the shared card");

    // The spare copy of the snapshot helps only when the live file is gone.
    rmSync(registry, { recursive: true });
    const second = snapshot.restore(handle);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal(readFileSync(join(registry, "main.jsonl"), "utf8"), older);
    assert.deepEqual(await readTable(tables.own), closed);
  });

  it(`N57-A-2 ${tool}: a folder the snapshot does not hold stays as it is`, { skip }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    put(join(host.home, "store", "main", "row"), "saved");
    const snapshot = start(host, () => join(host.home, "store"));
    const handle = snapshot.create();
    host.write({ baseDbPath: join(host.home, "store"), neo: { statePath: join(host.home, "neo") } });
    put(join(host.home, "neo", "workspaces", "main--1", "journal"), "newer");
    const result = snapshot.restore(handle);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /neo\/workspaces/);
    assert.deepEqual(content(join(host.home, "neo")), { "workspaces/main--1/journal": "newer" });
  });

  it(`N57-A-2 ${tool}: ends with an error for a configured folder it cannot read`, { skip }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store"), neo: { statePath: join(home, "neo") } }));
    put(join(host.home, "store", "main", "row"), "saved");
    put(join(host.home, "neo", "workspaces"), "a file in the place of the folder");
    const snapshot = start(host, () => join(host.home, "store"));
    assert.notEqual(snapshot.tryCreate().status, 0);
    for (const dir of [join(host.state, ".snapshots"), join(host.state, "memory", ".snapshots")]) {
      assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [], "no half snapshot stays");
    }
  });

  it(`N57-A-2 ${tool}: a store that holds the snapshots keeps them, and links stay links`, { skip: skip || LINKS }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, ".openclaw", "memory") }));
    const store = join(host.state, "memory");
    put(join(store, "main", "row"), "saved");
    const target = join(host.home, "large");
    put(join(target, "blob"), "blob");
    symlinkSync(target, join(store, "main", "blobs"));
    put(join(host.state, "_tombstones", "main.jsonl"), "");
    put(join(store, "_tombstones", "main.jsonl"), "registry of another store");
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    assert.match(handle.output, /[Ss]ymbolic links/);
    put(join(store, "main", "row"), "changed");
    put(join(store, "later"), "later");
    const result = snapshot.restore(handle);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(join(store, "main", "row"), "utf8"), "saved");
    assert.equal(existsSync(join(store, "later")), false);
    assert.equal(lstatSync(join(store, "main", "blobs")).isSymbolicLink(), true);
    assert.equal(readFileSync(join(store, "_tombstones", "main.jsonl"), "utf8"), "registry of another store");
    assert.ok(existsSync(snapshot.dirOf(handle)), "the snapshot is still there");
  });

  for (const place of ["store", ".openclaw/memory"]) {
    it(`N57-A-10 ${tool}: the archive only grows, the files next to it come back (store in ${place})`, { skip }, () => {
      const host = installation((home) => ({ baseDbPath: join(home, place) }));
      const store = join(host.home, place);
      const memory = join(host.state, "memory");
      put(join(store, "main", "row"), "saved");
      const archive = join(memory, "_archive");
      for (const name of ["kept", "lost", "edited"]) put(join(archive, "main", `${name}.json`), "saved");
      put(join(memory, "run-state.json"), "saved");
      const snapshot = start(host, () => store);
      const handle = snapshot.create();

      put(join(store, "main", "row"), "changed");
      put(join(memory, "run-state.json"), "changed");
      put(join(memory, "merge-proposals.jsonl"), "later");
      rmSync(join(archive, "main", "lost.json"));
      put(join(archive, "main", "edited.json"), "live");
      put(join(archive, "main", "later.json"), "live");
      put(join(archive, "later-agent", "later.json"), "live");
      const result = snapshot.restore(handle);
      const output = result.stdout + result.stderr;
      assert.equal(result.status, 0, output);
      assert.equal(readFileSync(join(store, "main", "row"), "utf8"), "saved");
      assert.deepEqual(content(archive), {
        "later-agent/later.json": "live", "main/edited.json": "live", "main/kept.json": "saved", "main/later.json": "live", "main/lost.json": "saved",
      });
      assert.equal(readFileSync(join(memory, "run-state.json"), "utf8"), "saved");
      assert.equal(readFileSync(join(memory, "merge-proposals.jsonl"), "utf8"), "later");
      assert.match(output, /merge-proposals\.jsonl/, "a file the snapshot does not hold is named");
      assert.deepEqual(readdirSync(memory).filter((name) => name.includes("plur1bus.restore")), []);

      let previous;
      if (tool === "shell") {
        assert.match(output, /1 archived files added, 2 were there/);
        const safety = readdirSync(join(host.state, ".snapshots")).map((name) => join(host.state, ".snapshots", name)).find((dir) => dir !== handle.id);
        previous = join(safety, "memory", "run-state.json");
      } else {
        const { memoryFiles } = JSON.parse(result.stdout).result;
        assert.deepEqual(memoryFiles[0], { path: archive, added: 1, present: 2 });
        previous = memoryFiles[1].preRestorePath;
      }
      assert.equal(readFileSync(previous, "utf8"), "changed");
    });
  }

  it(`N57-A-3 ${tool}: refuses a snapshot without the active generation and one of another store`, { skip }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    const store = join(host.home, "store");
    let base = store;
    put(join(store, "main", "row"), "flat");
    const snapshot = start(host, () => base);
    const flat = snapshot.create();
    const untouched = (reason, handle = flat) => {
      const before = content(base);
      const result = snapshot.restore(handle);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, reason);
      assert.deepEqual(content(base), before);
      assert.deepEqual(readdirSync(host.home).filter((name) => name.includes("restore")), []);
    };

    writeGeneration(store, "g1");
    put(join(store, "generations", "g1", "main", "row"), "generation");
    host.write({ baseDbPath: store, reembedding: reembedding("g1") });
    untouched(/embedding generation/);
    const withGeneration = snapshot.create();
    host.write({ baseDbPath: store });
    untouched(/embedding generation/, withGeneration);

    base = join(host.home, "moved");
    renameSync(store, base);
    host.write({ baseDbPath: base });
    untouched(/holds the store .*store, not .*moved/);
    host.write({ baseDbPath: store });
    base = store;
    renameSync(join(host.home, "moved"), store);
    const result = snapshot.restore(flat);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(content(store), { "main/row": "flat" });
  });

  it(`N57-A-2 ${tool}: the origin backfill accepts the saved Neo folder outside the store`, { skip }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store"), neo: { statePath: join(home, "neo") } }));
    put(join(host.home, "store", "main", "row"), "saved");
    const dir = join(host.home, "neo", "workspaces", "main--1");
    const candidates = join(dir, "memory-candidates.jsonl");
    put(candidates, "{}\n");
    const snapshot = start(host, () => join(host.home, "store"));
    const found = checkSnapshotCovers(snapshot.dirOf(snapshot.create()), { dir: "main--1", candidates, journalBytes: statSync(candidates).size, indexExists: false });
    assert.equal(readFileSync(join(found, "memory-candidates.jsonl"), "utf8"), "{}\n");
  });
}

it("N57-A-1 shell: OPENCLAW_HOME as the home of the user reaches every step", { skip: POSIX_ONLY }, async () => {
  const host = installation(() => ({ baseDbPath: "~/store" }));
  host.env.OPENCLAW_HOME = host.home;
  host.env.HOME = realpathSync(makeTempDir("snapshot-places-user-"));
  const store = join(host.home, "store");
  await writeTable(join(store, "main"), "own");
  const snapshot = TOOLS.shell(host);
  const handle = snapshot.create();
  forget(store, "own");
  const result = snapshot.restore(handle);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(await readTable(join(store, "main")), { forgotten: "deleted", kept: "active" });
});

it("N57-A-2 node: the writer stands for the whole store, a copy elsewhere only for itself", async () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store"), namespaces: { activeWriteNamespace: "team" } }));
  const store = join(host.home, "store");
  put(join(store, "team", "main", "row"), "saved");
  put(join(store, "_media", "picture"), "saved");
  let base = join(store, "team");
  const snapshot = TOOLS.node(host, () => base);
  const whole = snapshot.create();
  // The backfills compare the writer with its part of the snapshot.
  const compare = () => compareStoreWithSnapshot({ stateDir: host.state, baseDbPath: base, id: whole.id });
  assert.equal((await compare()).unchanged, true);
  put(join(store, "team", "main", "row"), "changed");
  assert.equal((await compare()).unchanged, false);
  put(join(store, "_media", "picture"), "changed");
  assert.equal(snapshot.restore(whole).status, 0);
  assert.deepEqual(content(store), { "_media/picture": "saved", "team/main/row": "saved" });

  // The installer takes the snapshot of a copy and restores it over the store.
  const copy = join(host.state, "memory", ".rollback", "store");
  cpSync(store, copy, { recursive: true });
  put(join(copy, "team", "main", "row"), "copy");
  base = copy;
  const part = snapshot.create();
  base = store;
  const result = snapshot.restore(part);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(store, "team", "main", "row"), "utf8"), "copy");
});

it("a store named in other upper and lower case is still the configured one", { skip: process.platform !== "win32" && "only Windows is sure to take both for one folder" }, () => {
  const host = installation((home) => ({ ...layout(home), neo: undefined, reembedding: undefined }));
  const store = join(host.home, "stores", "team");
  const family = join(host.home, "stores", "family", "main", "row");
  put(join(store, "main", "row"), "saved");
  put(family, "saved");
  const snapshot = TOOLS.node(host, () => store.toUpperCase());
  const handle = snapshot.create();
  writeFileSync(family, "changed");
  const result = snapshot.restore(handle);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(family, "utf8"), "saved");
});

it("a deletion stays closed next to the store when the system names the folder differently", async () => {
  const host = installation((home) => ({ ...layout(home), neo: undefined, reembedding: undefined }));
  const store = join(host.home, "stores", "team");
  const family = join(host.home, "stores", "family", "main");
  await writeTable(join(store, "main"), "own");
  await writeTable(family, "family");
  const live = { ...configuredLiveData(readPluginConfigFile(host.state), host.state), registryDir: tombstoneRegistryDir(store) };
  const { id } = await createSnapshot({ stateDir: host.state, baseDbPath: store, live });
  forget(store, "family");
  // Stands for a short name on Windows (RUNNER~1): `fs.promises.realpath` gives another spelling than `realpathSync`.
  const other = join(realpathSync(makeTempDir("snapshot-places-name-")), "home");
  symlinkSync(host.home, other, "junction");
  const system = realpathSync.native(host.home);
  const realpath = async (path) => (await nodeFs.realpath(path)).replace(system, () => other);
  const { deletionsWithoutTable } = await restoreSnapshot({
    stateDir: host.state, baseDbPath: store, id, live, reconcileDeletions: reapplyTombstones, fsImpl: { ...nodeFs, realpath },
  });
  assert.equal(deletionsWithoutTable, undefined);
  assert.deepEqual(await readTable(family), { forgotten: "deleted", kept: "active" });
});

it("N57-A-10 node: the files in the state directory follow the configured store only", async () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store"), namespaces: { activeWriteNamespace: "team" } }));
  const store = join(host.home, "store");
  const memory = join(host.state, "memory");
  const files = () => [content(join(memory, "_archive")), readFileSync(join(memory, "run-state.json"), "utf8")];
  put(join(store, "team", "main", "row"), "saved");
  put(join(memory, "_archive", "main", "a.json"), "saved");
  put(join(memory, "run-state.json"), "saved");
  let base = store;
  const snapshot = TOOLS.node(host, () => base);
  const change = () => {
    rmSync(join(memory, "_archive"), { recursive: true, force: true });
    put(join(memory, "run-state.json"), "changed");
  };

  // The rollback of the installer: a copy at some other place goes over the store.
  base = join(memory, ".rollback", "store");
  cpSync(store, base, { recursive: true });
  const copy = snapshot.create();
  assert.deepEqual(readdirSync(snapshot.dirOf(copy)).sort(), ["snapshot.json", "store"]);
  change();
  const copyResult = snapshot.restore(copy);
  assert.equal(copyResult.status, 0, copyResult.stdout + copyResult.stderr);
  base = store;
  const overStore = snapshot.restore(copy);
  assert.equal(overStore.status, 0, overStore.stdout + overStore.stderr);
  assert.match(overStore.stderr, /does not hold .*run-state\.json, it stays/);
  assert.deepEqual(files(), [null, "changed"]);
  assert.deepEqual(readdirSync(memory).filter((name) => name.includes("pre-restore")), []);

  // Snapshots up to 7.29.3 say nothing about the configuration and may hold the writer alone.
  put(join(memory, "_archive", "main", "a.json"), "saved");
  put(join(memory, "run-state.json"), "saved");
  for (const [path, expected] of [[join(store, "team"), [{ "main/a.json": "saved" }, "saved"]], [join(host.home, "far", "away", "other"), [null, "changed"]]]) {
    put(join(path, "main", "row"), "saved");
    const { id } = await createSnapshot({ stateDir: host.state, baseDbPath: path });
    change();
    base = path;
    const result = snapshot.restore({ id });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(files(), expected);
    put(join(memory, "_archive", "main", "a.json"), "saved");
    put(join(memory, "run-state.json"), "saved");
  }
});

it("N57-A-10 the copy of a store that is <state>/memory may hold the archive inside", async () => {
  const home = realpathSync(makeTempDir("snapshot-places-memory-"));
  const stateDir = join(home, "state");
  const store = join(stateDir, "memory");
  const copy = join(home, "copy", "memory");
  for (const [name, text] of [["main/row", "saved"], ["_archive/main/a.json", "saved"], ["run-state.json", "saved"], ["_tombstones/main.jsonl", ""]]) put(join(copy, name), text);
  for (const [name, text] of [["main/row", "live"], ["_archive/main/b.json", "live"], ["run-state.json", "live"], ["merge-proposals.jsonl", "live"]]) put(join(store, name), text);
  const { id } = await createSnapshot({ stateDir, baseDbPath: copy, configured: false });
  const result = await restoreSnapshot({ stateDir, baseDbPath: store, id, live: { places: [] } });
  const { "main/row": card, "run-state.json": runState, "merge-proposals.jsonl": proposals } = content(store);
  assert.deepEqual([card, runState, proposals], ["saved", "saved", "live"]);
  assert.deepEqual(content(join(store, "_archive")), { "main/a.json": "saved", "main/b.json": "live" });
  assert.deepEqual(content(result.preRestorePath), { "main/row": "live" });
  assert.deepEqual(result.memoryFilesKept, [join(store, "merge-proposals.jsonl")]);
  assert.equal(existsSync(join(store, "_tombstones")), false, "the registry of the copy is no part of the store");
});

it("N57-A-10 a restore that fails at the last archived file leaves everything as it was", async () => {
  // The restore renames folders by their native path, which has no short names on Windows.
  const home = realpathSync.native(makeTempDir("snapshot-places-undo-"));
  const stateDir = join(home, "state");
  const store = join(home, "store");
  const memory = join(stateDir, "memory");
  put(join(store, "row"), "saved");
  for (const name of ["a", "b"]) put(join(memory, "_archive", "main", `${name}.json`), "saved");
  put(join(memory, "run-state.json"), "saved");
  put(join(memory, "merge-proposals.jsonl"), "saved");
  const { id } = await createSnapshot({ stateDir, baseDbPath: store });
  put(join(store, "row"), "changed");
  put(join(memory, "run-state.json"), "changed");
  rmSync(join(memory, "merge-proposals.jsonl"));
  rmSync(join(memory, "_archive"), { recursive: true });
  put(join(memory, "_archive", "main", "later.json"), "live");
  const state = () => {
    const { ".snapshots": _snapshots, ...rest } = Object.fromEntries(readdirSync(memory).sort()
      .map((name) => [name, name === "_archive" ? content(join(memory, name)) : name === ".snapshots" ? null : readFileSync(join(memory, name), "utf8")]));
    return [content(store), rest, readdirSync(home).sort()];
  };
  const before = state();
  let archived = 0;
  const rename = async (from, to) => {
    if (dirname(to) === join(memory, "_archive", "main")) archived += 1;
    if (archived === 2 && from.includes(".plur1bus.restore-")) throw Object.assign(new Error("injected"), { code: "EIO" });
    return nodeFs.rename(from, to);
  };
  await assert.rejects(restoreSnapshot({ stateDir, baseDbPath: store, id, memoryFiles: true, fsImpl: { ...nodeFs, rename } }), /injected/);
  assert.deepEqual(state(), before);
  const { memoryFiles } = await restoreSnapshot({ stateDir, baseDbPath: store, id, memoryFiles: true });
  assert.deepEqual(memoryFiles.map(({ added, present, preRestorePath }) => [added, present, preRestorePath && readFileSync(preRestorePath, "utf8")]),
    [[2, 0, undefined], [undefined, undefined, "changed"], [undefined, undefined, null]]);
});

it("N57-A-2 a restore that fails at the second folder leaves both as they were", async () => {
  // The restore renames folders by their native path, which has no short names on Windows.
  const home = realpathSync.native(makeTempDir("snapshot-places-undo-"));
  const stateDir = join(home, "state");
  const store = join(home, "store");
  const neo = join(home, "neo", "workspaces");
  put(join(store, "row"), "saved");
  put(join(neo, "journal"), "saved");
  mkdirSync(stateDir);
  const live = { places: [{ key: "neo/workspaces", path: neo }], activeGeneration: null, registryDir: join(home, "_tombstones") };
  const { id } = await createSnapshot({ stateDir, baseDbPath: store, live });
  put(join(store, "row"), "changed");
  put(join(neo, "journal"), "changed");
  const rename = async (from, to) => {
    if (to === neo && from.includes(".restore-")) throw Object.assign(new Error("injected"), { code: "EIO" });
    return nodeFs.rename(from, to);
  };
  await assert.rejects(restoreSnapshot({ stateDir, baseDbPath: store, id, live, fsImpl: { ...nodeFs, rename } }), /injected/);
  assert.deepEqual([content(store), content(neo)], [{ row: "changed" }, { journal: "changed" }]);
  assert.deepEqual([readdirSync(home).sort(), readdirSync(dirname(neo))], [["neo", "state", "store"], ["workspaces"]]);
});
