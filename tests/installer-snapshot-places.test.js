/**
 * What the snapshot of the installer holds besides the store, and where a
 * rollback puts it back when the config names the place, another one, or none.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { appendTombstoneToRegistry, buildTombstone } from "../lib/tombstone.js";
import { addRow, createStore, fixture, ids, installerTest, mainOnly, pluginId, readRows, row } from "./helpers/installer-fixture.js";

const embedding = { provider: "openai", apiKey: "fixture", model: "fixture", dimensions: 2 };
const entry = (config) => ({ ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config: { embedding, ...config } } } } });
const both = { [ids.kept]: "active", [ids.later]: "active" };
const write = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
const snapshotsOf = (f) => readdirSync(path.join(f.state, "memory/.snapshots")).filter((name) => name.startsWith("lancedb-"));
const savedConfig = (f) => path.join(f.state, readdirSync(f.state).find((name) => name.startsWith("openclaw.json.bak.")));
/** A rollback of a remote target runs the tool of the plugin there. */
function putPlugin(f) {
  const extension = path.join(f.state, "extensions", pluginId);
  mkdirSync(extension, { recursive: true });
  for (const name of ["scripts", "lib", "node_modules", "package.json"]) symlinkSync(path.join(f.source, name), path.join(extension, name));
}
async function installed(t, config, options) {
  const f = fixture(t, config, options);
  const store = path.join(f.state, "memory/lancedb-namespaced/main");
  await createStore(store, [row(ids.kept, "kept")]);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  return { f, store };
}

for (const [place, host] of [["local", ""], ["remote", "fixture:"]]) {
  installerTest(`a ${place} rollback brings namespaces, pools and a separate Neo store back`, async (t) => {
    const f = fixture(t, (state) => entry({
      namespaces: { activeWriteNamespace: "lancedb-namespaced", activeRecallNamespaces: ["lancedb-namespaced", "team"] }, neo: { statePath: `${path.dirname(state)}/Eva's neo` },
    }));
    const memory = path.join(f.state, "memory");
    const stores = ["lancedb-namespaced/main", "team/main"].map((name) => path.join(memory, name));
    for (const store of stores) await createStore(store, [row(ids.kept, "kept")]);
    const files = [path.join(memory, ".plur1bus-shared/pool/note.txt"), path.join(f.home, "Eva's neo/workspaces/main/candidates.jsonl")];
    for (const file of files) write(file, "before");
    write(path.join(f.home, "Eva's neo/private.txt"), "not ours");

    const preview = f.run(["--accept-defaults", "--dry-run"], { host });
    assert.equal(preview.status, 0, preview.output);
    assert.match(preview.output, /Würde ebenso '.*Eva's neo\/workspaces' sichern/);
    const first = f.run(["--accept-defaults"], { host });
    assert.equal(first.status, 0, first.output);
    for (const folder of [path.join(memory, "team"), path.join(memory, ".plur1bus-shared"), path.join(f.home, "Eva's neo/workspaces")]) {
      assert.ok(first.output.includes(`Darin enthalten ist auch ${folder}.`), first.output);
    }

    for (const store of stores) await addRow(store, row(ids.later, "later"));
    for (const file of files) writeFileSync(file, "after");
    write(path.join(f.home, "Eva's neo/private.txt"), "still not ours");
    write(path.join(memory, "run-state.json"), "{}");
    if (host) putPlugin(f);
    assert.match(f.run(["--rollback", "--dry-run"], { host }).output, /Würde ebenso '.*Eva's neo\/workspaces' zurückspielen/);
    const rollback = f.run(["--rollback"], { host });
    assert.equal(rollback.status, 0, rollback.output);
    for (const store of stores) assert.deepEqual(await readRows(store), { [ids.kept]: "active" });
    for (const file of files) assert.equal(readFileSync(file, "utf8"), "before");
    assert.equal(readFileSync(path.join(f.home, "Eva's neo/private.txt"), "utf8"), "still not ours");
    assert.deepEqual(readdirSync(memory).filter((name) => name.startsWith("run-state")), ["run-state.json"], "not part of this snapshot");
    assert.match(rollback.output, /Ebenso zurückgespielt: .*team \(vorher: .*team\.pre-restore-/);
    assert.equal(readdirSync(f.state).some((name) => name.startsWith(".plur1bus-rollback.")), false);
  });

  installerTest(`a failed copy of a ${place} folder next to the store leaves no snapshot`, async (t) => {
    const f = fixture(t, (state) => entry({ neo: { statePath: path.join(path.dirname(state), "neo") } }));
    await createStore(path.join(f.state, "memory/lancedb-namespaced/main"), [row(ids.kept, "kept")]);
    write(path.join(f.home, "neo/workspaces/main/candidates.jsonl"), "x");
    f.stub("tar", 'case "$*" in *.place-1.tgz*) echo half > "$2"; exit 1;; esac\nexec /bin/tar "$@"');
    const result = f.run(["--accept-defaults"], { host });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Snapshot des Speichers ist fehlgeschlagen/);
    assert.deepEqual(snapshotsOf(f), []);
  });
}

installerTest("N58-A-6/G-3 a rollback leaves media that belong to no snapshot and the receipts of the vault files alone", async (t) => {
  const f = fixture(t, entry({ mediaSpace: { enabled: true, storage: { snapshot: false } } }));
  const store = path.join(f.state, "memory/lancedb-namespaced/main");
  await createStore(store, [row(ids.kept, "kept")]);
  const base = path.dirname(store);
  const [picture, receipt] = [path.join(base, "_media/main/picture"), path.join(base, ".plur1bus-authority/generated", "a".repeat(64))];
  for (const file of [picture, receipt]) write(file, "before");
  const first = f.run(["--accept-defaults"]);
  assert.equal(first.status, 0, first.output);
  const tarball = path.join(f.state, "memory/.snapshots", snapshotsOf(f).find((name) => name.endsWith(".tar.gz")));
  const listed = spawnSyncBounded("tar", ["-tzf", tarball], { encoding: "utf8" }).stdout;
  assert.match(listed, /lancedb-namespaced\/main\//);
  assert.doesNotMatch(listed, /_media/);
  for (const file of [picture, receipt]) write(file, "after");
  await addRow(store, row(ids.later, "later"));
  const rollback = f.run(["--rollback"]);
  assert.equal(rollback.status, 0, rollback.output);
  assert.deepEqual(await readRows(store), { [ids.kept]: "active" });
  assert.deepEqual([picture, receipt].map((file) => readFileSync(file, "utf8")), ["after", "after"]);
});

installerTest("N60-A-7 a rollback that was killed while it moved folders says so, and the next one completes it", async (t) => {
  const { f, store } = await installed(t, entry({}));
  await addRow(store, row(ids.later, "later"));
  const before = readFileSync(f.configPath, "utf8");
  // The store has left its place, the one of the snapshot is there already, the clean-up is not done.
  const kill = path.join(f.dir, "kill.cjs");
  writeFileSync(kill, `const fs = require("node:fs/promises"), { rename } = fs; let moved = null;
fs.rename = async (from, to) => { await rename(from, to); if (String(to).endsWith(".restore-unfinished")) moved = 0; else if (moved !== null && ++moved === 2) process.kill(process.pid, "SIGKILL"); };
require("node:module").syncBuiltinESMExports();`);
  f.stub("node", `case "$*" in *" restore "*) exec "${process.execPath}" --require "${kill}" "$@";; esac\nexec "${process.execPath}" "$@"`);
  const killed = f.run(["--rollback"]);
  assert.equal(killed.status, 1, killed.output);
  assert.match(killed.output, /Speicher ist möglicherweise unvollständig[^]*Starte den Gateway nicht\. Starte den Rollback erneut/);
  assert.doesNotMatch(killed.output, /sind unverändert/);
  assert.equal(readFileSync(f.configPath, "utf8"), before);
  assert.ok(existsSync(path.join(f.state, "memory/.snapshots/.restore-unfinished")));

  f.stub("node", `exec "${process.execPath}" "$@"`);
  const rollback = f.run(["--rollback"]);
  assert.equal(rollback.status, 0, rollback.output);
  assert.deepEqual(await readRows(store), { [ids.kept]: "active" });
  assert.equal(existsSync(path.join(f.state, "memory/.snapshots/.restore-unfinished")), false);
});

installerTest("a config with $include still allows a rollback to where the snapshot is from", async (t) => {
  const { f, store } = await installed(t, entry({}), { stateName: "opt/openclaw" });
  // The store of another installation, at the place without any setting.
  const other = path.join(f.home, ".openclaw/memory/lancedb-namespaced/main");
  await createStore(other, [row(ids.kept, "other"), row(ids.later, "other")]);
  await addRow(store, row(ids.later, "later"));
  const include = JSON.stringify({ ...mainOnly, plugins: { $include: "./plugins.json" } });
  writeFileSync(savedConfig(f), include);
  const before = readFileSync(f.configPath, "utf8");

  // Without the config nobody knows in which folders a deletion counts.
  const base = path.dirname(store);
  appendTombstoneToRegistry(base, "main", buildTombstone({ card: row(ids.later, "later"), agentId: "main" }));
  const refused = f.run(["--rollback"]);
  assert.equal(refused.status, 1, refused.output);
  assert.match(refused.output, /Setze den Inhalt von \$include selbst in .*openclaw\.json\.bak\./);
  assert.equal(readFileSync(f.configPath, "utf8"), before);
  assert.deepEqual(await readRows(store), both);

  rmSync(path.join(path.dirname(base), "_tombstones"), { recursive: true });
  const rollback = f.run(["--rollback"]);
  assert.equal(rollback.status, 0, rollback.output);
  assert.deepEqual(await readRows(store), { [ids.kept]: "active" });
  assert.equal(readFileSync(f.configPath, "utf8"), include);
  assert.deepEqual(await readRows(other), both);
});

installerTest("a rollback does not put the snapshot into a store the config does not name", async (t) => {
  const { f, store } = await installed(t, entry({}));
  await addRow(store, row(ids.later, "later"));
  renameSync(savedConfig(f), path.join(f.dir, "gone"));
  const moved = f.config();
  moved.plugins.entries[pluginId].config.baseDbPath = path.join(f.state, "memory/new-store");
  writeFileSync(f.configPath, JSON.stringify(moved));
  const result = f.run(["--rollback"]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /The snapshot holds .*lancedb-namespaced, openclaw\.json names .*new-store/);
  assert.deepEqual(await readRows(store), both);
  assert.deepEqual(f.config(), moved);
});

installerTest("the store may be the folder that holds the snapshots", async (t) => {
  const f = fixture(t, (state) => entry({ baseDbPath: `${state}/memory`, namespaces: { activeWriteNamespace: "own", activeRecallNamespaces: ["own", "team"] } }));
  const stores = ["own/main", "team/main"].map((name) => path.join(f.state, "memory", name));
  for (const store of stores) await createStore(store, [row(ids.kept, "kept")]);
  const [archived, later, runState] = ["_archive/main/a.json", "_archive/main/b.json", "run-state.json"].map((name) => path.join(f.state, "memory", name));
  for (const file of [archived, runState]) write(file, "before");
  assert.equal(f.run(["--accept-defaults"]).status, 0);
  rmSync(archived);
  for (const file of [later, runState]) write(file, "after");
  for (const store of stores) await addRow(store, row(ids.later, "later"));
  const snapshots = snapshotsOf(f);
  const rollback = f.run(["--rollback"]);
  assert.equal(rollback.status, 0, rollback.output);
  for (const store of stores) assert.deepEqual(await readRows(store), { [ids.kept]: "active" });
  assert.deepEqual(snapshotsOf(f), snapshots);
  assert.deepEqual([archived, later, runState].map((file) => readFileSync(file, "utf8")), ["before", "after", "before"], "the archive only grows");
});

installerTest("a store behind a symbolic link is saved and put back", async (t) => {
  const f = fixture(t, entry({}));
  const disk = path.join(f.dir, "disk/plur1bus");
  await createStore(path.join(disk, "main"), [row(ids.kept, "kept")]);
  mkdirSync(path.join(f.state, "memory"));
  symlinkSync(disk, path.join(f.state, "memory/lancedb-namespaced"));
  const first = f.run(["--accept-defaults"]);
  assert.equal(first.status, 0, first.output);
  await addRow(path.join(disk, "main"), row(ids.later, "later"));
  const rollback = f.run(["--rollback"]);
  assert.equal(rollback.status, 0, rollback.output);
  assert.deepEqual(await readRows(path.join(disk, "main")), { [ids.kept]: "active" });
  assert.equal(existsSync(path.join(f.state, "memory/lancedb-namespaced/main")), true);
});

installerTest("a store in the home of the gateway comes back with its Neo store", async (t) => {
  const f = fixture(t, (state) => entry({ neo: { statePath: `${state}/neo` } }), { stateName: "opt/openclaw" });
  const store = path.join(f.home, ".openclaw/memory/lancedb-namespaced/main");
  await createStore(store, [row(ids.kept, "kept")]);
  const neo = path.join(f.state, "neo/workspaces/main/candidates.jsonl");
  write(neo, "before");
  const first = f.run([], { input: `y\n${"\n".repeat(60)}` });
  assert.equal(first.status, 0, first.output);
  await addRow(store, row(ids.later, "later"));
  writeFileSync(neo, "after");
  const rollback = f.run(["--rollback"]);
  assert.equal(rollback.status, 0, rollback.output);
  assert.deepEqual(await readRows(store), { [ids.kept]: "active" });
  assert.equal(readFileSync(neo, "utf8"), "before");
});

installerTest("a list of agents the host refuses is named and never read as main alone", (t) => {
  for (const [agents, message] of [
    [{ entries: [{ id: "main" }, { id: "eva" }] }, /agents\.entries in openclaw\.json is not an object with the agent ids as keys/],
    [{ list: { main: {}, eva: {} } }, /agents\.list in openclaw\.json is not an array/],
  ]) {
    const f = fixture(t, { agents });
    const result = f.run(["--accept-defaults"]);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, message);
    assert.doesNotMatch(result.output, /Nur Main-Agent/);
    assert.deepEqual(readdirSync(f.state), ["openclaw.json"]);
  }
});
