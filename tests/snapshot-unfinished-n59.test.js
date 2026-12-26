/**
 * A restore of snapshot-store.mjs that is killed while it moves folders: the
 * next one puts the previous state back and starts over (N59-A-13).
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { dirname, join } from "node:path";
import { LINKS, POSIX_ONLY, TOOLS, content, forget, installation, put, readTable, script, writeTable } from "./helpers/snapshot-installation.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { createSnapshot, restoreSnapshot, undoUnfinishedRestore } from "../lib/snapshot/store-snapshot.js";
import { reapplyTombstones } from "../lib/snapshot/reapply-tombstones.js";
import { configuredLiveData } from "../lib/store-location.js";
import { tombstoneRegistryDir } from "../lib/tombstone.js";

const NOTE = ".restore-unfinished";
const RECEIPT = join(".plur1bus-authority", "generated", createHash("sha256").update("vault file").digest("hex"));
const CHANGES = ["cp", "copyFile", "mkdir", "rename", "rm", "rmdir", "symlink", "unlink", "writeFile"];

/** Nothing here depends on a disk that loses power, and the many steps below would wait minutes for it. */
const quick = {
  ...nodeFs,
  async open(...args) {
    const file = await nodeFs.open(...args);
    file.sync = async () => {};
    return file;
  },
};

/** From the first rename on, the process is gone after `steps` more changes: nothing returns, no clean-up runs. */
function killedAfter(steps) {
  const never = new Promise(() => {});
  const { promise: killed, resolve } = Promise.withResolvers();
  const state = { killed, moving: false, steps: 0 };
  const call = (name) => async (...args) => {
    if (state.gone) return never;
    if (state.moving && CHANGES.includes(name)) {
      if (state.steps === steps) {
        state.gone = true;
        resolve("killed");
        return never;
      }
      state.steps += 1;
    }
    const result = await quick[name](...args);
    if (name === "rename" && args[1].endsWith(NOTE)) state.moving = true;
    return result;
  };
  state.fs = Object.fromEntries(Object.entries(quick).map(([name, value]) => [name, typeof value === "function" ? call(name) : value]));
  return state;
}

/** With `cards` the table is a file, and the test applies the deletions. The many steps below would take minutes otherwise. */
const CARDS = {
  async write(dir) { put(join(dir, "cards"), "active"); },
  read: async (dir) => ({ forgotten: readFileSync(join(dir, "cards"), "utf8"), kept: "active" }),
  async reconcile({ storePath }) {
    writeFileSync(join(storePath, "team", "main", "cards"), "deleted");
    return { ok: true, report: {} };
  },
};
const TABLE = { write: (dir) => writeTable(dir, "own"), read: readTable, reconcile: reapplyTombstones };

async function scene(place, cards = CARDS) {
  const config = (home) => ({ baseDbPath: join(home, place), namespaces: { activeWriteNamespace: "team" }, mediaSpace: { enabled: true, storage: { snapshot: false } } });
  const host = installation(config);
  const store = join(host.home, place);
  const memory = join(host.state, "memory");
  const disk = join(host.home, "disk");
  await cards.write(join(store, "main-2025"));
  mkdirSync(join(store, "team"));
  symlinkSync(join(store, "main-2025"), join(store, "team", "main"));
  mkdirSync(join(store, "_neo"));
  put(join(disk, "main--1", "journal"), "saved");
  symlinkSync(disk, join(store, "_neo", "workspaces"));
  for (const path of [join(store, RECEIPT), join(memory, "run-state.json"), join(memory, "_archive", "main", "a.json")]) put(path, "saved");
  const snapshot = TOOLS.node(host, () => store);
  const live = () => ({ ...configuredLiveData(config(host.home), host.state), registryDir: tombstoneRegistryDir(store) });
  const handle = await createSnapshot({ stateDir: host.state, baseDbPath: store, live: live(), excludeStoreNames: ["_media"], fsImpl: quick });
  forget(store, "own");
  for (const path of [join(store, RECEIPT), join(memory, "run-state.json"), join(disk, "main--1", "journal"), join(store, "_media", "main", "photo"), join(memory, "_archive", "main", "b.json")]) put(path, "live");
  return {
    host, store, memory, disk, snapshot, handle,
    /** Like the command line: undo first, then look for the live folders. */
    async restore(fsImpl = quick) {
      const undone = await undoUnfinishedRestore({ stateDir: host.state, fsImpl });
      const result = await restoreSnapshot({ stateDir: host.state, baseDbPath: store, live: live(), id: handle.id, reconcileDeletions: cards.reconcile, fsImpl });
      return { undone, result };
    },
    async check(previousStore) {
      assert.deepEqual(await cards.read(join(store, "team", "main")), { forgotten: "deleted", kept: "active" });
      assert.equal(readlinkSync(join(store, "_neo", "workspaces")), disk);
      assert.equal(readFileSync(join(disk, "main--1", "journal"), "utf8"), "saved");
      assert.deepEqual([join(store, RECEIPT), join(store, "_media", "main", "photo"), join(memory, "run-state.json")].map((path) => readFileSync(path, "utf8")), ["live", "live", "saved"]);
      assert.deepEqual(content(join(memory, "_archive")), { "main/a.json": "saved", "main/b.json": "live" });
      assert.equal(existsSync(join(memory, ".snapshots", NOTE)), false);
      for (const dir of [host.home, memory, dirname(store)]) assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(".plur1bus.restore-")), [], dir);
      // What was there before the first attempt is complete in one folder.
      if (previousStore) assert.deepEqual(await cards.read(join(previousStore, "main-2025")), { forgotten: "active", kept: "active" });
    },
  };
}

for (const place of ["store", join(".openclaw", "memory")]) {
  it(`N59-A-13 a second run after a kill at any step gives the right state (store in ${place})`, { skip: LINKS }, async () => {
    let steps = 0;
    for (let ended = false; !ended; steps += 1) {
      const now = await scene(place);
      const first = killedAfter(steps);
      if ((await Promise.race([first.killed, now.restore(first.fs)])) !== "killed") {
        await now.check();
        ended = true;
        continue;
      }
      if (!existsSync(join(now.memory, ".snapshots", NOTE))) {
        // Only the empty staging folders were left to remove.
        assert.equal(readFileSync(join(now.store, "_media", "main", "photo"), "utf8"), "live");
        now.leftovers = true;
      }
      const { undone, result } = await now.restore();
      if (now.leftovers) {
        assert.equal(undone, null);
        await now.check();
        continue;
      }
      assert.ok(undone.id === now.handle.id, String(steps));
      for (const path of undone.kept) assert.ok(existsSync(path) || path.startsWith(`${now.store}/`), path);
      await now.check(result.preRestorePath);
      assert.equal(readFileSync(result.memoryFiles.find(({ path }) => path.endsWith("run-state.json")).preRestorePath, "utf8"), "live");
    }
    assert.ok(steps > 8, `${steps} steps`);
  });

  it(`N59-A-13 undoing can be killed at any step as well (store in ${place})`, { skip: LINKS }, async () => {
    let last = 0;
    for (let steps = 0, ended = false; !ended; steps += 1) {
      const now = await scene(place);
      const all = killedAfter(Infinity);
      // The process ends when everything is in its new place.
      const rm = all.fs.rm;
      const { promise: arrived, resolve } = Promise.withResolvers();
      all.fs.rm = (path, ...rest) => (path.endsWith(NOTE) ? (resolve(), new Promise(() => {})) : rm(path, ...rest));
      await Promise.race([arrived, now.restore(all.fs)]);
      assert.equal(readFileSync(join(now.store, "_media", "main", "photo"), "utf8"), "live");
      // A gateway ran on it meanwhile.
      put(join(now.store, "later", "row"), "later");
      const second = killedAfter(steps);
      second.moving = true;
      const undoing = undoUnfinishedRestore({ stateDir: now.host.state, fsImpl: second.fs });
      ended = (await Promise.race([second.killed, undoing])) !== "killed";
      const { result } = await now.restore();
      await now.check(result.preRestorePath);
      const later = readdirSync(now.host.home, { recursive: true }).filter((path) => path.endsWith(join("later", "row")));
      assert.equal(later.length, 1, "what the gateway wrote is still there");
      last = steps;
    }
    assert.ok(last > 5, `${last} steps`);
  });
}

/** Kill the process after its `step`-th rename once the folders move. */
const killer = (home, step) => {
  const path = join(home, "kill.cjs");
  writeFileSync(path, `
    const fs = require("node:fs/promises");
    const rename = fs.rename;
    let left = Infinity;
    fs.rename = async (from, to) => {
      await rename(from, to);
      left -= 1;
      if (to.endsWith(${JSON.stringify(NOTE)})) left = ${step};
      if (left <= 0) process.kill(process.pid, "SIGKILL");
    };
    require("node:module").syncBuiltinESMExports();
  `);
  return path;
};
const killNode = ({ host, store, handle }, step) => {
  const result = spawnSyncBounded(process.execPath, ["--require", killer(host.home, step), script("snapshot-store.mjs"), "restore",
    "--state-dir", host.state, "--base-db-path", store, "--id", handle.id], { encoding: "utf8", env: host.env });
  assert.equal(result.signal, "SIGKILL", result.stdout + result.stderr);
};

it("N59-A-13 the command finds the folders of a killed run and names them", { skip: LINKS }, async () => {
  const now = await scene("store", TABLE);
  killNode(now, 1);
  assert.equal(existsSync(now.store), false, "the store is aside, the copy not in its place");
  const second = now.snapshot.restore(now.handle);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.ok(second.stderr.includes(`did not finish. What was there before it is back in ${now.store}`), second.stderr);
  await now.check(JSON.parse(second.stdout).result.preRestorePath);
  assert.doesNotMatch(now.snapshot.restore(now.handle).stderr, /did not finish/);
});

it("N59-A-13 a restore that still runs is not undone, a damaged note stops the next one", async () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  put(join(host.home, "store", "row"), "saved");
  const snapshot = TOOLS.node(host, () => join(host.home, "store"));
  const handle = snapshot.create();
  put(join(host.home, "store", "row"), "live");
  const note = join(host.state, "memory", ".snapshots", NOTE);
  for (const [text, message] of [[JSON.stringify({ id: handle.id, pid: process.pid, startedAt: Date.now(), units: [] }), /Another restore still runs/], ["{", /is unreadable/]]) {
    writeFileSync(note, text);
    const refused = snapshot.restore(handle);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, message);
    assert.equal(readFileSync(join(host.home, "store", "row"), "utf8"), "live");
    assert.equal(readFileSync(note, "utf8"), text);
  }
  // From before the last start of the computer the number means nothing.
  writeFileSync(note, JSON.stringify({ id: handle.id, pid: process.pid, startedAt: 0, units: [] }));
  assert.equal(snapshot.restore(handle).status, 0);
});

it("N59-A-13 neither tool goes on where the other one was killed", { skip: POSIX_ONLY }, async () => {
  const now = await scene("store", TABLE);
  const shell = TOOLS.shell(now.host);
  const saved = shell.create();
  const state = () => [content(now.host.home), readdirSync(now.host.home)];

  killNode(now, 2);
  const half = state();
  const refusedShell = shell.restore(saved);
  assert.equal(refusedShell.status, 1);
  assert.match(refusedShell.stdout, /scripts\/snapshot-store\.mjs did not finish/);
  assert.deepEqual(state(), half);
  assert.equal(now.snapshot.restore(now.handle).status, 0);
  await now.check();

  const hook = join(now.host.home, "hook.sh");
  writeFileSync(hook, `set -T\ntrap 'if [[ -n "\${UNFINISHED:-}" && -f "$UNFINISHED" && "$BASH_COMMAND" == cp* ]]; then kill -9 $$; fi' DEBUG\n`);
  const killed = spawnSyncBounded("bash", [script("restore-snapshot.sh"), "--confirm", saved.id], { encoding: "utf8", env: { ...now.host.env, BASH_ENV: hook } });
  assert.equal(killed.signal, "SIGKILL", killed.stdout + killed.stderr);
  const open = state();
  const refusedNode = now.snapshot.restore(now.handle);
  assert.equal(refusedNode.status, 1);
  assert.match(refusedNode.stderr, /unfinished-restore: A restore with scripts\/restore-snapshot\.sh did not finish/);
  assert.deepEqual(state(), open);
  const finished = shell.restore(saved);
  assert.equal(finished.status, 0, finished.stdout + finished.stderr);
  assert.equal(now.snapshot.restore(now.handle).status, 0);
  await now.check();
});

it("N59-A-14 neither tool saves what a killed restore left behind", { skip: POSIX_ONLY }, () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  put(join(host.home, "store", "row"), "saved");
  const tools = [TOOLS.node(host, () => join(host.home, "store")), TOOLS.shell(host)];
  for (const [dir, name] of [[join(host.state, "memory", ".snapshots"), /snapshot-store\.mjs did not finish/], [join(host.state, ".snapshots"), /restore-snapshot\.sh did not finish/]]) {
    put(join(dir, NOTE), "{}");
    for (const tool of tools) {
      const refused = tool.tryCreate();
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, name);
    }
    assert.deepEqual(readdirSync(dir), [NOTE]);
    rmSync(join(dir, NOTE));
  }
  for (const tool of tools) tool.create();
});
