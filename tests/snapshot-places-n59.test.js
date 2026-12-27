/**
 * Restoring a snapshot: folders that hold only links, a linked generation, the
 * rights of the folders, and a restore that was killed (N59-A-1 to A-3, A-6 to A-9).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { LINKS, POSIX_ONLY, TOOLS, forget, installation, put, readTable, reembedding, writeGeneration, writeTable } from "./helpers/snapshot-installation.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { assertOwnerOnlyDirectory } from "../lib/verified-path-directory.js";
import { addMissingFiles, createSnapshot, restoreSnapshot } from "../lib/snapshot/store-snapshot.js";

const ok = (result) => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout + result.stderr;
};
const isLink = (path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
const rights = (path) => (statSync(path).mode & 0o777).toString(8);
const folder = (path, mode) => { mkdirSync(path, { recursive: true }); chmodSync(path, mode); };

for (const [tool, start] of Object.entries(TOOLS)) describe(tool, () => {
  const skip = tool === "shell" && POSIX_ONLY;
  const skipLinks = skip || LINKS;
  const skipModes = process.platform === "win32" && "win32 has no POSIX modes";

  it("N59-A-1 a namespace that holds only the link of its agent keeps it, and the deletion arrives", { skip: skipLinks }, async () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store"), namespaces: { activeWriteNamespace: "team" } }));
    const store = join(host.home, "store");
    await writeTable(join(store, "main-2025"), "own");
    mkdirSync(join(store, "team"));
    symlinkSync(join(store, "main-2025"), join(store, "team", "main"));
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    // The folder of this one is not in the snapshot at all.
    mkdirSync(join(store, "later", "deep"), { recursive: true });
    symlinkSync(join(host.home, "elsewhere"), join(store, "later", "deep", "link"));
    forget(store, "own");

    ok(snapshot.restore(handle));
    assert.equal(isLink(join(store, "team", "main")), true);
    assert.equal(isLink(join(store, "later", "deep", "link")), true);
    assert.deepEqual(await readTable(join(store, "team", "main")), { forgotten: "deleted", kept: "active" });
  });

  it("N59-A-1 _neo/workspaces on another disk is linked again without any deletion", { skip: skipLinks }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    const store = join(host.home, "store");
    const disk = join(host.home, "disk");
    put(join(store, "main", "row"), "saved");
    put(join(disk, "main--1", "journal.jsonl"), "saved");
    folder(join(store, "_neo"), 0o700);
    symlinkSync(disk, join(store, "_neo", "workspaces"));
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    put(join(disk, "main--1", "journal.jsonl"), "later");

    ok(snapshot.restore(handle));
    assert.equal(readFileSync(join(store, "_neo", "workspaces", "main--1", "journal.jsonl"), "utf8"), "saved");
    assert.equal(isLink(join(store, "_neo", "workspaces")), true);
    if (process.platform !== "win32") assert.equal(rights(join(store, "_neo")), "700");
  });

  it("N59-A-1 names a link whose place the snapshot fills", { skip: skipLinks }, () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    const store = join(host.home, "store");
    put(join(store, "main", "row"), "saved");
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    renameSync(join(store, "main"), join(store, "main-2025"));
    symlinkSync("main-2025", join(store, "main"));

    const output = ok(snapshot.restore(handle));
    assert.equal(isLink(join(store, "main")), false);
    assert.match(output, /snapshot fills the place of the (symbolic )?link .*main/);
  });

  it("N59-A-2 a deletion reaches the active generation behind a link", { skip: skipLinks }, async () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store"), reembedding: reembedding("g2") }));
    const store = join(host.home, "store");
    // Without the generation the tables of the time before it take the deletion.
    await writeTable(join(store, "main"), "own");
    writeGeneration(store, "g1");
    writeGeneration(store, "g2");
    await writeTable(join(store, "generations", "g2", "main"), "own");
    renameSync(join(store, "generations", "g2"), join(store, "g2-real"));
    symlinkSync(join(store, "g2-real"), join(store, "generations", "g2"));
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    forget(store, "own");

    ok(snapshot.restore(handle));
    assert.equal(isLink(join(store, "generations", "g2")), true);
    assert.deepEqual(await readTable(join(store, "generations", "g2", "main")), { forgotten: "deleted", kept: "active" });
    assert.deepEqual(await readTable(join(store, "main")), { forgotten: "deleted", kept: "active" });
  });

  it("N59-A-3 restored folders keep the rights of the live ones, private ones stay private", { skip: skipModes }, () => {
    const host = installation((home) => ({
      baseDbPath: join(home, "stores", "team"), namespaces: { activeWriteNamespace: "team", activeRecallNamespaces: ["team", "family"] },
    }));
    const stores = join(host.home, "stores");
    const store = join(stores, "team");
    const pools = join(stores, ".plur1bus-shared");
    const folders = { [store]: "750", [join(store, "main")]: "710", [join(store, "_media")]: "700", [pools]: "700", [join(stores, "family")]: "750" };
    for (const [path, mode] of Object.entries(folders)) folder(path, parseInt(mode, 8));
    for (const path of Object.keys(folders)) put(join(path, "x"), "saved");
    put(join(host.state, "memory", "_archive", "x"), "saved");
    chmodSync(join(host.state, "memory", "_archive"), 0o700);
    const now = () => Object.fromEntries(Object.keys(folders).map((path) => [path, rights(path)]));
    const snapshot = start(host, () => store);
    const handle = snapshot.create();
    assert.equal(rights(snapshot.dirOf(handle)), "700");
    assert.equal(rights(dirname(snapshot.dirOf(handle))), "700");

    ok(snapshot.restore(handle));
    assert.deepEqual(now(), folders);
    assertOwnerOnlyDirectory(pools);

    // Everything is gone: the snapshot knows the rights.
    rmSync(stores, { recursive: true });
    rmSync(join(host.state, "memory", "_archive"), { recursive: true });
    ok(snapshot.restore(handle));
    assert.deepEqual(now(), folders);
    if (tool === "node") assert.equal(rights(join(host.state, "memory", "_archive")), "700");
  });
});

it("N59-A-3 a snapshot from before 7.29.5 gives its folders no more rights than the umask, pools none", { skip: process.platform === "win32" && "win32 has no POSIX modes" }, async () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const store = join(host.home, "store");
  for (const name of ["main", join(".plur1bus-shared", "users"), "_media"]) put(join(store, name, "x"), "saved");
  const { id, dir } = await createSnapshot({ stateDir: host.state, baseDbPath: store });
  for (const name of readdirSync(join(dir, "store"), { recursive: true }).filter((entry) => basename(entry) !== "x")) chmodSync(join(dir, "store", name), 0o777);
  rmSync(store, { recursive: true });
  await restoreSnapshot({ stateDir: host.state, baseDbPath: store, id });
  assert.equal(statSync(join(store, "main")).mode & process.umask(), 0);
  for (const name of [".plur1bus-shared", join(".plur1bus-shared", "users"), "_media"]) assert.equal(rights(join(store, name)), "700");
});

it("N59-A-3 the caller can secure every pool folder before it is filled", async () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const store = join(host.home, "store");
  for (const name of [".plur1bus-shared", join("generations", "g1", ".plur1bus-shared")]) put(join(store, name, "users", "x"), "saved");
  const { id } = await createSnapshot({ stateDir: host.state, baseDbPath: store });
  const seen = [];
  await restoreSnapshot({ stateDir: host.state, baseDbPath: store, id, securePools: (dir) => seen.push([basename(dir), readdirSync(dir)]) });
  assert.deepEqual(seen, [[".plur1bus-shared", []], [".plur1bus-shared", []]]);
});

it("N59-A-8 the copies of a killed restore are removed, nothing else is", async () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const store = join(host.home, "store");
  put(join(store, "main", "x"), "saved");
  const { id } = await createSnapshot({ stateDir: host.state, baseDbPath: store });
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  const memory = join(host.state, "memory");
  for (const path of [join(host.home, `.plur1bus.restore-${pid}-0`), join(memory, `.plur1bus.restore-${pid}`), join(host.home, `store.restore-${pid}`)]) put(join(path, "x"), "left");
  await restoreSnapshot({ stateDir: host.state, baseDbPath: store, id });
  put(join(host.home, "archive", "a"), "saved");
  await addMissingFiles({ from: join(host.home, "archive"), to: join(memory, "_archive") });
  assert.deepEqual(readdirSync(host.home).filter((name) => name.includes(".restore-")), [`store.restore-${pid}`]);
  assert.deepEqual(readdirSync(memory).filter((name) => name.includes(".restore-")), []);
});

describe("N59-A-6 a killed shell restore", { skip: POSIX_ONLY }, () => {
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  // Each step starts with this command, the script ends before it.
  for (const [step, command] of [
    ["the store is half empty", 'cp -R "$entry" "$2/"'],
    ["its links are missing", 'cp -P "$1/$link" "$2/$link"'],
    ["the receipts are those of the snapshot", 'node "$REAPPLY" --keep-receipts "${RECEIPTS[@]}"'],
    ["the deletions are open", 'rm -f "$UNFINISHED"'],
  ]) it(`the second run gives the right state when ${step}`, async () => {
    const host = installation((home) => ({ baseDbPath: join(home, "store") }));
    const store = join(host.home, "store");
    const receipts = join(store, ".plur1bus-authority", "generated");
    const note = join(host.home, "disk", "ws", "main--1", "journal.jsonl");
    await writeTable(join(store, "main-2025"), "own");
    symlinkSync("main-2025", join(store, "main"));
    put(note, "saved");
    mkdirSync(join(store, "_neo"));
    symlinkSync(join(host.home, "disk", "ws"), join(store, "_neo", "workspaces"));
    put(join(receipts, sha("a")), "old");
    const snapshot = TOOLS.shell(host);
    const handle = snapshot.create();
    forget(store, "own");
    for (const name of ["a", "b"]) put(join(receipts, sha(name)), "new");
    put(note, "later");
    put(join(store, "_media", "main", "photo"), "medium");

    const hook = join(host.home, "hook.sh");
    // The safety copy uses the first of these commands as well.
    writeFileSync(hook, `set -T\ntrap 'if [[ -n "\${UNFINISHED:-}" && -f "$UNFINISHED" && "$BASH_COMMAND" == "$STEP" ]]; then kill -9 $$; fi' DEBUG\n`);
    const killed = spawnSyncBounded("bash", [join(import.meta.dirname, "..", "scripts", "restore-snapshot.sh"), "--confirm", handle.id],
      { encoding: "utf8", env: { ...host.env, BASH_ENV: hook, STEP: command } });
    assert.equal(killed.signal, "SIGKILL", killed.stdout + killed.stderr);

    const output = ok(snapshot.restore(handle));
    const [origin] = readdirSync(join(host.state, ".snapshots")).filter((name) => name.startsWith("pre-restore-safety-")).sort();
    assert.ok(output.includes(`What was there before it is in ${join(host.state, ".snapshots", origin)}`), output);
    assert.equal(readFileSync(join(host.state, ".snapshots", origin, "memory", "lancedb-namespaced", "_media", "main", "photo"), "utf8"), "medium");
    assert.equal(readlinkSync(join(store, "main")), "main-2025");
    assert.deepEqual(await readTable(join(store, "main")), { forgotten: "deleted", kept: "active" });
    assert.equal(readFileSync(join(store, "_neo", "workspaces", "main--1", "journal.jsonl"), "utf8"), "saved");
    assert.deepEqual(["a", "b"].map((name) => readFileSync(join(receipts, sha(name)), "utf8")), ["new", "new"]);
    assert.doesNotMatch(ok(snapshot.restore(handle)), /did not finish/);
  });
});

it("N60-A-3 links in the vault survive a restore with the cp of macOS", { skip: POSIX_ONLY }, () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const vault = join(host.state, "vault");
  put(join(host.home, "store", "main", "row"), "saved");
  put(join(vault, "A.md"), "saved");
  put(join(host.home, "notes", "B.md"), "elsewhere");
  symlinkSync(join(host.home, "notes"), join(vault, "Notes"));
  // There -r follows links, -R does not.
  put(join(host.home, "bin", "cp"), `#!/bin/sh\nif [ "$1" = -r ]; then shift; set -- -RL "$@"; fi\nPATH='${process.env.PATH}' exec cp "$@"\n`);
  chmodSync(join(host.home, "bin", "cp"), 0o755);
  host.env.PATH = `${join(host.home, "bin")}:${process.env.PATH}`;
  const snapshot = TOOLS.shell(host);
  const handle = snapshot.create();
  put(join(vault, "A.md"), "later");
  ok(snapshot.restore(handle));
  assert.equal(readFileSync(join(vault, "A.md"), "utf8"), "saved");
  assert.equal(readlinkSync(join(vault, "Notes")), join(host.home, "notes"));
});

it("N59-A-7 two restores within a second keep both safety copies", { skip: POSIX_ONLY }, () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  put(join(host.home, "store", "main", "row"), "saved");
  put(join(host.state, "vault", "A.md"), "saved");
  const snapshot = TOOLS.shell(host);
  const handle = snapshot.create();
  // The same second for every run.
  put(join(host.home, "bin", "date"), "#!/bin/sh\necho 20261223-120000\n");
  chmodSync(join(host.home, "bin", "date"), 0o755);
  host.env.PATH = `${join(host.home, "bin")}:${process.env.PATH}`;
  const later = TOOLS.shell(host);
  put(join(host.state, "vault", "A.md"), "first");
  ok(later.restore(handle));
  put(join(host.state, "vault", "A.md"), "second");
  ok(later.restore(handle));
  const safety = (name) => join(host.state, ".snapshots", `pre-restore-safety-20261223-120000${name}`, "vault");
  assert.deepEqual(["", "-2"].map((name) => readFileSync(join(safety(name), "A.md"), "utf8")), ["first", "second"]);
  assert.equal(existsSync(join(safety(""), "vault")), false);
});

it("two backups within a second keep both snapshots", { skip: POSIX_ONLY }, () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const row = join(host.home, "store", "main", "row");
  put(join(host.home, "bin", "date"), "#!/bin/sh\necho 20261223-120000\n");
  chmodSync(join(host.home, "bin", "date"), 0o755);
  host.env.PATH = `${join(host.home, "bin")}:${process.env.PATH}`;
  const snapshot = TOOLS.shell(host);
  const [first, second] = ["first", "second"].map((text) => { put(row, text); return snapshot.create(); });
  assert.deepEqual([first, second].map(({ id }) => id.split("plur1bus-").at(-1)), ["20261223-120000", "20261223-120000-2"]);
  for (const [handle, text] of [[first, "first"], [second, "second"]]) {
    ok(snapshot.restore(handle));
    assert.equal(readFileSync(row, "utf8"), text);
  }
});

it("N59-A-9 shell: the vault keeps its links, and the backup names them", { skip: POSIX_ONLY }, () => {
  const host = installation((home) => ({ baseDbPath: join(home, "store") }));
  const vault = join(host.state, "vault");
  put(join(host.home, "store", "main", "row"), "saved");
  put(join(vault, "A.md"), "saved");
  put(join(host.home, "notes", "B.md"), "elsewhere");
  symlinkSync(join(host.home, "notes"), join(vault, "Notes"));
  const snapshot = TOOLS.shell(host);
  const handle = snapshot.create();
  assert.match(handle.output, /Symbolic links in vault: 1/);
  put(join(vault, "A.md"), "later");
  ok(snapshot.restore(handle));
  assert.equal(readFileSync(join(vault, "A.md"), "utf8"), "saved");
  assert.equal(readFileSync(join(vault, "Notes", "B.md"), "utf8"), "elsewhere");
});
