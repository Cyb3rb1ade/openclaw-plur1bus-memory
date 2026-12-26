/**
 * Restoring a snapshot: links in the store, a state directory behind a link,
 * the media space, the receipts of generated vault files, and the maintenance
 * scripts that prepare or follow a restore (N58-A-1 to A-6, N58-G-3).
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { LINKS, POSIX_ONLY, TOOLS, content, forget, IDS, installation, put, readTable, reembedding, script, writeGeneration, writeTable } from "./helpers/snapshot-installation.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { MEDIA_SNAPSHOT_NAMES, createSnapshot, findSnapshotsHoldingMedia, listShellSnapshots, listSnapshots, restoreSnapshot } from "../lib/snapshot/store-snapshot.js";
import { openSupersessionStore } from "../lib/supersession-store.js";

const RECEIPTS = join(".plur1bus-authority", "generated");
const sha = (text) => createHash("sha256").update(text).digest("hex");
const runNode = (host, name, ...args) => spawnSyncBounded(process.execPath, [script(name), ...args], { encoding: "utf8", env: host.env });
const safetyOf = (host, handle) => readdirSync(join(host.state, ".snapshots")).map((name) => join(host.state, ".snapshots", name))
  .find((dir) => dir.includes("pre-restore-safety") && dir !== handle.id);
const ok = (result) => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout + result.stderr;
};

/** Where the table lies, the link through which the configuration finds it, and the configuration. */
const LINKED = {
  "an agent": (home) => ({ store: join(home, "store"), table: join("main-2025"), link: "main", agent: "main", config: { baseDbPath: join(home, "store") } }),
  "the writer namespace": (home) => ({
    store: join(home, "store"), table: join("team-2025", "main"), link: "team", agent: join("team", "main"),
    config: { baseDbPath: join(home, "store"), namespaces: { activeWriteNamespace: "team" } },
  }),
  "a namespace next to the store": (home) => ({
    store: join(home, "stores", "team"), table: join("fam", "main"), link: join("..", "family"), agent: join("..", "family", "main"),
    config: { baseDbPath: join(home, "stores", "team"), namespaces: { activeWriteNamespace: "team", activeRecallNamespaces: ["team", "family"] } },
  }),
};

for (const [tool, start] of Object.entries(TOOLS)) {
  const skip = tool === "shell" && POSIX_ONLY;

  for (const [name, describe] of Object.entries(LINKED)) for (const absolute of [true, false]) {
    it(`N58-A-1 ${tool}: a deletion reaches ${name} behind ${absolute ? "an absolute" : "a relative"} link, not the live store`, { skip: skip || LINKS }, async () => {
      let spec;
      const host = installation((home) => (spec = describe(home)).config);
      const { store, table, link, agent } = spec;
      await writeTable(join(store, table), "own");
      const linkPath = join(store, link);
      const folder = join(store, table.split(/[\\/]/)[0]);
      symlinkSync(absolute ? folder : relative(dirname(linkPath), folder), linkPath);
      // This one leads out of the store. Nothing behind it is restored or changed.
      const outside = join(host.home, "elsewhere");
      await writeTable(join(outside, "main"), "family");
      symlinkSync(outside, join(store, "other"));
      const snapshot = start(host, () => store);
      const handle = snapshot.create();
      forget(store, "own");
      const before = content(folder);

      ok(snapshot.restore(handle));
      assert.deepEqual(await readTable(join(store, agent)), { forgotten: "deleted", kept: "active" });
      assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
      assert.equal(realpathSync(linkPath), folder);
      assert.deepEqual(await readTable(join(outside, "main")), { forgotten: "active", kept: "active" });
      if (tool === "node") {
        const aside = readdirSync(dirname(store)).find((entry) => entry.includes(".pre-restore-"));
        assert.deepEqual(content(join(dirname(store), aside, relative(store, folder))), before, "the previous store was not touched");
      }
      assert.deepEqual(readdirSync(dirname(store)).filter((entry) => entry.includes(".restore-")), []);
    });
  }

  it(`N58-A-1 ${tool}: names recorded deletions without a table`, { skip }, async () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    const store = join(host.home, "store");
    await writeTable(join(store, "other"), "family");
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    forget(store, "own");
    const output = ok(snapshot.restore(handle));
    if (tool === "node") assert.match(output, /1 recorded deletions of main have no table/);
    else assert.match(output, /"withoutTable": \[\s*\{\s*"agent": "main",\s*"deletions": 1/);
  });

  it(`N58-A-3 ${tool}: names the lost link and its target, and restores once both are back`, { skip: skip || LINKS }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    const store = join(host.home, "store");
    const disk = join(host.home, "disk", "neo");
    put(join(store, "main", "row"), "saved");
    put(join(disk, "workspaces", "main--1", "journal"), "saved");
    symlinkSync(disk, join(store, "_neo"));
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    for (const lost of ["folder and link", "folder"]) {
      rmSync(disk, { recursive: true });
      if (lost === "folder and link") rmSync(join(store, "_neo"));
      const refused = snapshot.restore(handle);
      assert.notEqual(refused.status, 0);
      assert.ok((refused.stdout + refused.stderr).includes(`${join(store, "_neo")} was a symbolic link to ${disk}.`), refused.stdout + refused.stderr);
      mkdirSync(disk, { recursive: true });
      if (lost === "folder and link") symlinkSync(disk, join(store, "_neo"));
      ok(snapshot.restore(handle));
      assert.deepEqual(content(disk), { "workspaces/main--1/journal": "saved" });
    }
  });

  it(`N58-A-4 ${tool}: a state directory behind a link holds the store in <state>/memory`, { skip: skip || LINKS }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, ".openclaw", "memory") }));
    renameSync(host.state, join(host.home, "disk"));
    symlinkSync(join(host.home, "disk"), host.state);
    const memory = join(host.state, "memory");
    put(join(memory, "main", "row"), "saved");
    put(join(memory, "run-state.json"), "saved");
    const snapshot = start(host, () => memory);
    const handle = snapshot.create();
    for (const name of [join("main", "row"), "run-state.json"]) put(join(memory, name), "changed");
    ok(snapshot.restore(handle));
    assert.equal(readFileSync(join(memory, "main", "row"), "utf8"), "saved");
    assert.equal(readFileSync(join(memory, "run-state.json"), "utf8"), "saved");
    assert.deepEqual(readdirSync(memory).filter((name) => name.includes(".restore-")), []);
  });

  it(`N58-A-6 ${tool}: media left out by the configuration stay in the live store`, { skip }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store"), mediaSpace: { enabled: true, storage: { snapshot: false } } }));
    const store = join(host.home, "store");
    put(join(store, "main", "row"), "saved");
    for (const name of MEDIA_SNAPSHOT_NAMES) put(join(store, name, "file"), "saved");
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    const dir = snapshot.dirOf(handle);
    const manifest = JSON.parse(readFileSync(join(dir, tool === "shell" ? "manifest.json" : "snapshot.json"), "utf8"));
    assert.deepEqual(manifest.excluded, [...MEDIA_SNAPSHOT_NAMES]);
    assert.deepEqual(readdirSync(tool === "shell" ? join(dir, "memory", "lancedb-namespaced") : join(dir, "store")), ["main"]);

    put(join(store, "main", "row"), "changed");
    for (const name of MEDIA_SNAPSHOT_NAMES) put(join(store, name, "file"), "newer");
    // The configuration may have changed since. What the snapshot says counts.
    host.write({ baseDbPath: store, mediaSpace: { enabled: true } });
    const media = Object.fromEntries(MEDIA_SNAPSHOT_NAMES.map((name) => [`${name}/file`, "newer"]));
    ok(snapshot.restore(handle));
    assert.deepEqual(content(store), { ...media, "main/row": "saved" });
    if (tool === "node") return;
    const safety = safetyOf(host, handle);
    assert.deepEqual(JSON.parse(readFileSync(join(safety, "manifest.json"), "utf8")).excluded, [...MEDIA_SNAPSHOT_NAMES]);
    ok(snapshot.restore({ id: safety }));
    assert.deepEqual(content(store), { ...media, "main/row": "changed" });
  });

  it(`N58-A-6 ${tool}: says where media went that the snapshot does not hold`, { skip }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    const store = join(host.home, "store");
    put(join(store, "main", "row"), "saved");
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    if (tool === "shell") {
      // Snapshots up to 7.29.3 say nothing about it.
      const path = join(handle.id, "manifest.json");
      const { excluded: _excluded, ...older } = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify(older));
    }
    put(join(store, "_media", "main", "picture"), "live");
    if (tool === "shell") {
      assert.match(ok(spawnSyncBounded("bash", [script("restore-snapshot.sh"), handle.id], { encoding: "utf8", env: host.env })), /\[WOULD REMOVE\] Media .*_media/);
      assert.ok(existsSync(join(store, "_media")));
    }
    const output = ok(snapshot.restore(handle));
    const aside = tool === "shell" ? join(safetyOf(host, handle), "memory", "lancedb-namespaced") : JSON.parse(/^\{.*$/m.exec(output)[0]).result.preRestorePath;
    assert.match(output, tool === "shell" ? /\[REMOVED\] Media/ : /does not hold the media space of the previous store \(_media\)/);
    assert.ok(output.includes(aside), output);
    assert.equal(readFileSync(join(aside, "_media", "main", "picture"), "utf8"), "live");
  });

  it(`N58-G-3 ${tool}: keeps the live receipts and fills gaps from the snapshot`, { skip }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    const store = join(host.home, "store");
    const [both, live, saved] = ["both", "live", "saved"].map(sha);
    const receipts = join(store, RECEIPTS);
    const other = join(store, ".plur1bus-authority", "obsidian-vaults", "main.json");
    put(join(store, "main", "row"), "saved");
    for (const name of [both, saved]) put(join(receipts, name), "old");
    put(other, "old");
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    for (const name of [both, live]) put(join(receipts, name), "new");
    put(join(receipts, "notes.txt"), "no receipt");
    rmSync(join(receipts, saved));
    put(other, "new");
    ok(snapshot.restore(handle));
    assert.deepEqual(content(receipts), { [both]: "new", [live]: "new", [saved]: "old" });
    assert.equal(readFileSync(other, "utf8"), "old", "the rest of the authority belongs to the store");

    rmSync(store, { recursive: true });
    ok(snapshot.restore(handle));
    assert.deepEqual(content(receipts), { [both]: "old", [saved]: "old" });
  });
}

it("N58-G-3 shell: a restored vault brings the receipts of its files along", { skip: POSIX_ONLY }, () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const store = join(host.home, "store");
  const vault = join(host.state, "vault");
  const receipts = join(store, RECEIPTS);
  const receipt = (path) => join(receipts, sha(path));
  const elsewhere = join(host.home, "workspace", "Dashboard.md");
  put(join(store, "main", "row"), "saved");
  const save = (path, text) => { put(path, text); put(receipt(path), sha(text)); };
  save(join(vault, "A.md"), "old");
  save(elsewhere, "old");
  const snapshot = TOOLS.shell(host);
  const handle = snapshot.create();
  for (const path of [join(vault, "A.md"), join(vault, "later", "B.md"), elsewhere]) save(path, "new");
  ok(snapshot.restore(handle));
  assert.deepEqual(content(vault), { "A.md": "old" });
  assert.deepEqual(content(receipts), { [sha(join(vault, "A.md"))]: sha("old"), [sha(elsewhere)]: sha("new") });
});

it("N58-A-1 the caller gets the copy only, and no link of it is left behind", { skip: LINKS }, async () => {
  const home = realpathSync(makeTempDir("snapshot-links-"));
  const stateDir = join(home, "state");
  const store = join(home, "store");
  put(join(store, "main-2025", "row"), "saved");
  symlinkSync(join(store, "main-2025"), join(store, "main"));
  const { id } = await createSnapshot({ stateDir, baseDbPath: store });
  put(join(store, "main-2025", "row"), "live");
  put(join(home, "_tombstones", "main.jsonl"), "{}\n");
  let ok = false;
  const reconcileDeletions = async ({ storePath }) => {
    assert.equal(realpathSync(join(storePath, "main")), join(realpathSync(storePath), "main-2025"));
    writeFileSync(join(storePath, "main", "row"), "closed");
    assert.equal(readFileSync(join(store, "main", "row"), "utf8"), "live");
    return { ok, report: {} };
  };
  await assert.rejects(restoreSnapshot({ stateDir, baseDbPath: store, id, reconcileDeletions }), /reconciliation incomplete/);
  assert.equal(readFileSync(join(store, "main", "row"), "utf8"), "live");
  ok = true;
  await restoreSnapshot({ stateDir, baseDbPath: store, id, reconcileDeletions });
  assert.equal(readFileSync(join(store, "main", "row"), "utf8"), "closed");
  assert.equal(realpathSync(join(store, "main")), join(store, "main-2025"));
  assert.deepEqual(readdirSync(home).filter((name) => name.includes(".restore-")), []);
});

it("N58-A-2 repair-tombstones reads the workspaces of the configuration outside the state directory", { skip: LINKS }, async () => {
  const host = installation(() => ({}));
  const store = join(host.state, "memory", "lancedb-namespaced");
  const outside = join(host.home, "projects", "ws");
  const inside = join(host.state, "workspace-second");
  const linked = join(host.home, "linked");
  const missing = join(host.home, "never-used");
  const writeConfig = (list) => writeFileSync(join(host.state, "openclaw.json"),
    JSON.stringify({ agents: { list }, plugins: { entries: { "memory-lancedb-namespaced": { config: {} } } } }));
  const list = [
    { id: "main", workspace: outside }, { id: "second", workspace: inside }, { id: "third", workspace: linked }, { id: "fourth", workspace: missing },
  ];
  writeConfig(list);
  const event = (workspace, name) => put(join(workspace, ".adaptive-learning", "destructive-ops.jsonl"),
    `${JSON.stringify({ event: "memory.deleted", source: "memory_forget", memoryId: IDS[name], agentId: "main", result: "committed" })}\n`);
  event(outside, "own");
  event(inside, "family");
  symlinkSync(inside, linked);
  // A project may hold a copy of another log. Only the known place counts.
  event(join(outside, "node_modules", "copy"), "shared");
  await writeTable(join(store, "main"), "own");
  const snapshot = TOOLS.node(host, () => store);
  const handle = snapshot.create();

  const plan = JSON.parse(runNode(host, "repair-tombstones.mjs").stdout);
  assert.deepEqual([plan.planned, plan.sourceErrors, plan.missingWorkspaces], [2, [], [missing]]);
  assert.deepEqual(plan.searchedWorkspaces, [host.state, outside, inside, linked]);
  ok(runNode(host, "repair-tombstones.mjs", "--apply"));
  ok(snapshot.restore(handle));
  assert.deepEqual(await readTable(join(store, "main")), { forgotten: "deleted", kept: "active" });

  // A configured workspace that cannot be read is an error, a named one replaces all.
  put(join(host.home, "file"), "no folder");
  writeConfig([...list, { id: "fifth", workspace: join(host.home, "file") }, { id: "sixth", workspace: "relative/path" }]);
  const refused = runNode(host, "repair-tombstones.mjs", "--apply");
  assert.equal(refused.status, 1);
  assert.deepEqual(JSON.parse(refused.stdout).sourceErrors.map(({ root, agent }) => root ?? agent), [join(host.home, "file"), "sixth"]);
  assert.deepEqual(JSON.parse(ok(runNode(host, "repair-tombstones.mjs", "--workspace", inside))).searchedWorkspaces, [inside]);
});

it("N58-A-5 the supersession scripts read the active generation", async () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store"), reembedding: reembedding("g2") }));
  const store = join(host.home, "store");
  const now = Date.now();
  const write = async (dir, rows) => {
    mkdirSync(dir, { recursive: true });
    const db = await lancedb.connect(dir);
    (await db.createTable("memories", rows.map(([id, text], at) => ({
      id, text, status: "active", createdAt: now - 90_000_000 + at, sourceMessageRole: "user", origin: "dm", sourceAgentId: "main", scope: "agent-private",
      expiresAt: 0, epistemicStatus: "", validFrom: 0, validUntil: 0, chunkGroupId: "", sessionKey: "agent:main:telegram:direct:1", vector: [1, at / 10],
    })))).close();
    db.close();
  };
  await write(join(store, "main"), [[IDS.own, "alt A"], [IDS.family, "alt B"]]);
  writeGeneration(store, "g2");
  await write(join(store, "generations", "g2", "main"), [[IDS.own, "neu A"], [IDS.family, "neu B"], [IDS.shared, "neu C"]]);
  const verdicts = openSupersessionStore(store, "main", { write: true });
  verdicts.record("", { id: IDS.own, text: "neu A" }, { id: IDS.family, text: "neu B" }, { relation: "ERSETZT", confidence: 0.9 }, "m", now);
  verdicts.close();
  const read = () => [
    JSON.parse(ok(runNode(host, "supersession-report.mjs", "--base", store, "--agent", "main"))).staleLinks,
    JSON.parse(ok(runNode(host, "supersession-backfill.mjs", "--dry-run", "--all", "--base", store))).agents[0].historicalRows,
    JSON.parse(ok(runNode(host, "supersession-backfill.mjs", "--dry-run", "--all", "--base", store, "--config", join(host.state, "openclaw.json")))).agents[0].historicalRows,
  ];
  assert.deepEqual(read(), [0, 3, 3]);
  host.write({ baseDbPath: store });
  assert.deepEqual(read(), [1, 2, 2], "prepared but not active");
  rmSync(join(host.state, "openclaw.json"));
  assert.equal(runNode(host, "supersession-report.mjs", "--base", store, "--agent", "main").status, 1, "which generation is active is unknown");
});

it("N58-A-6 the snapshots of the shell script count when a medium was deleted", async () => {
  const stateDir = realpathSync(makeTempDir("snapshot-holders-"));
  const blob = join("blobs", "ab", "picture");
  const make = (name, files, finished = true) => {
    const dir = join(stateDir, ".snapshots", name);
    for (const file of files) put(join(dir, "memory", "lancedb-namespaced", file), "x");
    if (finished) put(join(dir, "manifest.json"), "{}");
  };
  const table = join("memories.lance", "data", "f.lance");
  make("plur1bus-1", [join("_media", "main", blob), join("_media", "main", table)]);
  make("pre-restore-safety-1", [join("_media-reembedding", "media-space", "generations", "g1", "main", table)]);
  make("plur1bus-2", [join("_media", "other", blob)]);
  make("plur1bus-3", [join("_media", "main", blob)], false);
  assert.deepEqual((await listShellSnapshots({ stateDir })).map(({ id }) => id).sort(), ["plur1bus-1", "plur1bus-2", "pre-restore-safety-1"]);
  assert.deepEqual(await listSnapshots({ stateDir }), [], "snapshot-store.mjs cannot restore them");
  const holders = await findSnapshotsHoldingMedia({ stateDir, agentId: "main", blobPaths: [blob.split("\\").join("/")] });
  assert.deepEqual(holders.map(({ id, kind, holds }) => [id, kind, holds]).sort(),
    [["plur1bus-1", "shell", ["blob", "table"]], ["pre-restore-safety-1", "shell", ["table"]]]);
});
