import { strict as assert } from "node:assert";
import { execSyncBounded } from "./helpers/run-sync.js";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { makeTempDir } from "./helpers/temp-dir.js";
import { fileURLToPath } from "node:url";
import { snapshotWriterRoots } from "../lib/store-location.js";

const SCRIPT_DIR = fileURLToPath(new URL("../scripts/", import.meta.url));

// scripts/ is gitignored (operator-local helper scripts), so on a clean clone
// these scripts are absent. Skip rather than fail when they aren't present.
const SCRIPTS_PRESENT =
  existsSync(join(SCRIPT_DIR, "backup-snapshot.sh")) &&
  existsSync(join(SCRIPT_DIR, "restore-snapshot.sh"));
// engine-windows:posix-only — these are bash operator scripts. execSync runs
// a command through cmd.exe on win32, and cmd.exe cannot execute a .sh: the
// call returns at once with no output and no snapshot (Windows run tc3, all 7
// tests). Until the URL fix (fileURLToPath) SCRIPTS_PRESENT was false on
// Windows, so these tests were skipped there by accident.
const SKIP = !SCRIPTS_PRESENT
  ? { skip: "scripts/*.sh not present (scripts/ is gitignored)" }
  : process.platform === "win32"
    ? { skip: "engine-windows:posix-only (bash operator scripts; cmd.exe cannot execute a .sh)" }
    : {};

function makeTempOpenclawHome() {
  // Without a configuration the store lies below the home of the user.
  const dir = join(makeTempDir("plur1bus-snapshot-test-"), ".openclaw");
  mkdirSync(dir);
  return dir;
}

function cleanup(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

function runShell(command, options = {}) {
  try {
    return execSyncBounded(command, options);
  } catch (err) {
    if (err.code === "EPERM" && err.status === 0) {
      return err.stdout ?? "";
    }
    throw err;
  }
}

test("backup creates snapshot with manifest and skips missing optional paths", SKIP, () => {
  const home = makeTempOpenclawHome();
  try {
    // Create only some of the backup paths
    mkdirSync(join(home, "memory", "lancedb-namespaced"), { recursive: true });
    writeFileSync(join(home, "memory", "lancedb-namespaced", "test.db"), "data");

    const out = runShell(`"${SCRIPT_DIR}/backup-snapshot.sh"`, {
      env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
      encoding: "utf8",
    });

    assert.ok(out.includes("Saved:"), "report should show saved count");
    assert.ok(out.includes("Skipped:"), "report should show skipped count");

    // Find the created snapshot directory
    const snapshotsDir = join(home, ".snapshots");
    assert.ok(existsSync(snapshotsDir), "snapshots dir should exist");

    const entries = readdirSync(snapshotsDir);
    assert.equal(entries.length, 1, "one snapshot should be created");

    const snapshotPath = join(snapshotsDir, entries[0]);
    assert.ok(existsSync(join(snapshotPath, "manifest.json")), "manifest should exist");

    const manifest = JSON.parse(readFileSync(join(snapshotPath, "manifest.json"), "utf8"));
    assert.ok(manifest.createdAt, "manifest should have createdAt");
    assert.ok(manifest.totalSizeBytes >= 4, "manifest should have size");

    // The created file should be in the snapshot
    assert.ok(existsSync(join(snapshotPath, "memory", "lancedb-namespaced", "test.db")), "db file should be backed up");
  } finally {
    cleanup(home);
  }
});

test("backup skips symlinks", SKIP, () => {
  const home = makeTempOpenclawHome();
  try {
    mkdirSync(join(home, "memory", "lancedb-namespaced"), { recursive: true });
    writeFileSync(join(home, "memory", "lancedb-namespaced", "real.db"), "data");
    symlinkSync(
      join(home, "memory", "lancedb-namespaced", "real.db"),
      join(home, "memory", "lancedb-namespaced", "link.db")
    );

    runShell(`"${SCRIPT_DIR}/backup-snapshot.sh"`, {
      env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
      encoding: "utf8",
    });

    const snapshotsDir = join(home, ".snapshots");
    const entries = readdirSync(snapshotsDir);
    const snapshotPath = join(snapshotsDir, entries[0]);

    assert.ok(existsSync(join(snapshotPath, "memory", "lancedb-namespaced", "real.db")), "real file should be backed up");
    assert.ok(!existsSync(join(snapshotPath, "memory", "lancedb-namespaced", "link.db")), "symlink should NOT be backed up");
  } finally {
    cleanup(home);
  }
});

test("restore dry-run by default", SKIP, () => {
  const home = makeTempOpenclawHome();
  try {
    // Create a snapshot
    mkdirSync(join(home, "memory", "lancedb-namespaced"), { recursive: true });
    writeFileSync(join(home, "memory", "lancedb-namespaced", "old.db"), "old");

    runShell(`"${SCRIPT_DIR}/backup-snapshot.sh"`, {
      env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
      encoding: "utf8",
    });

    const snapshotsDir = join(home, ".snapshots");
    const entries = readdirSync(snapshotsDir);
    const snapshotPath = join(snapshotsDir, entries[0]);

    // Modify the original
    writeFileSync(join(home, "memory", "lancedb-namespaced", "old.db"), "modified");

    // Dry-run restore
    const out = runShell(`"${SCRIPT_DIR}/restore-snapshot.sh" "${snapshotPath}"`, {
      env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
      encoding: "utf8",
    });

    assert.ok(out.includes("DRY-RUN"), "should indicate dry-run mode");
    assert.ok(out.includes("[WOULD RESTORE]"), "should show what would be restored");

    // Original should still be modified
    const content = readFileSync(join(home, "memory", "lancedb-namespaced", "old.db"), "utf8");
    assert.equal(content, "modified", "dry-run should not modify files");
  } finally {
    cleanup(home);
  }
});

test("restore with --confirm restores files", SKIP, () => {
  const home = makeTempOpenclawHome();
  try {
    mkdirSync(join(home, "memory", "lancedb-namespaced"), { recursive: true });
    writeFileSync(join(home, "memory", "lancedb-namespaced", "old.db"), "original");

    runShell(`"${SCRIPT_DIR}/backup-snapshot.sh"`, {
      env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
      encoding: "utf8",
    });

    const snapshotsDir = join(home, ".snapshots");
    const entries = readdirSync(snapshotsDir);
    const snapshotPath = join(snapshotsDir, entries[0]);

    // Modify original
    writeFileSync(join(home, "memory", "lancedb-namespaced", "old.db"), "modified");

    // Live restore
    runShell(`"${SCRIPT_DIR}/restore-snapshot.sh" --confirm "${snapshotPath}"`, {
      env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
      encoding: "utf8",
    });

    const content = readFileSync(join(home, "memory", "lancedb-namespaced", "old.db"), "utf8");
    assert.equal(content, "original", "restore should revert to snapshot state");
  } finally {
    cleanup(home);
  }
});

test("restore creates safety backup before live restore", SKIP, () => {
  const home = makeTempOpenclawHome();
  try {
    mkdirSync(join(home, "memory", "lancedb-namespaced"), { recursive: true });
    writeFileSync(join(home, "memory", "lancedb-namespaced", "old.db"), "original");

    runShell(`"${SCRIPT_DIR}/backup-snapshot.sh"`, {
      env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
      encoding: "utf8",
    });

    const snapshotsDir = join(home, ".snapshots");
    const entries = readdirSync(snapshotsDir);
    const snapshotPath = join(snapshotsDir, entries[0]);

    // Modify original
    writeFileSync(join(home, "memory", "lancedb-namespaced", "old.db"), "modified");

    // Live restore
    runShell(`"${SCRIPT_DIR}/restore-snapshot.sh" --confirm "${snapshotPath}"`, {
      env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
      encoding: "utf8",
    });

    // Safety backup should exist
    const allEntries = readdirSync(snapshotsDir);
    const safetyEntries = allEntries.filter(e => e.startsWith("pre-restore-safety-"));
    assert.ok(safetyEntries.length >= 1, "safety backup should be created");

    const safetyPath = join(snapshotsDir, safetyEntries[0]);
    const safetyContent = readFileSync(join(safetyPath, "memory", "lancedb-namespaced", "old.db"), "utf8");
    assert.equal(safetyContent, "modified", "safety backup should contain pre-restore state");
  } finally {
    cleanup(home);
  }
});

test("restore rejects invalid snapshot path", SKIP, () => {
  const home = makeTempOpenclawHome();
  try {
    // Create a directory outside the snapshots root
    const evilDir = makeTempDir("plur1bus-evil-");
    writeFileSync(join(evilDir, "manifest.json"), "{}");

    let threw = false;
    try {
      runShell(`"${SCRIPT_DIR}/restore-snapshot.sh" "${evilDir}"`, {
        env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
        encoding: "utf8",
      });
    } catch (e) {
      threw = true;
      assert.ok(e.stdout.includes("invalid snapshot path") || e.stderr.includes("invalid snapshot path") || e.message.includes("exit status"), "should reject invalid path");
    }
    assert.ok(threw, "should throw for invalid snapshot path");
  } finally {
    cleanup(home);
  }
});

test("restore rejects snapshot without manifest", SKIP, () => {
  const home = makeTempOpenclawHome();
  try {
    const snapshotsDir = join(home, ".snapshots");
    mkdirSync(snapshotsDir, { recursive: true });
    const badSnapshot = join(snapshotsDir, "bad-snapshot");
    mkdirSync(badSnapshot, { recursive: true });

    let threw = false;
    try {
      runShell(`"${SCRIPT_DIR}/restore-snapshot.sh" "${badSnapshot}"`, {
        env: { ...process.env, HOME: dirname(home), OPENCLAW_HOME: home },
        encoding: "utf8",
      });
    } catch (e) {
      threw = true;
      assert.ok(e.stdout.includes("manifest.json missing") || e.stderr.includes("manifest.json missing"), "should reject missing manifest");
    }
    assert.ok(threw, "should throw for snapshot without manifest");
  } finally {
    cleanup(home);
  }
});

/** A state directory, its environment and a plugin configuration. */
function configuredHome(config, env = (state) => ({ OPENCLAW_HOME: state })) {
  const state = makeTempOpenclawHome();
  writeFileSync(join(state, "openclaw.json"), JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config } } } }));
  const { OPENCLAW_HOME: _home, OPENCLAW_STATE_DIR: _state, OPENCLAW_CONFIG_PATH: _config, OPENCLAW_PROFILE: _profile, ...inherited } = process.env;
  const options = { env: { ...inherited, HOME: dirname(state), ...env(state) }, encoding: "utf8" };
  const snapshots = () => (existsSync(join(state, ".snapshots")) ? readdirSync(join(state, ".snapshots")).filter(name => name.startsWith("plur1bus-")) : []);
  return {
    state,
    snapshots,
    backup: () => {
      runShell(`"${SCRIPT_DIR}/backup-snapshot.sh"`, options);
      return join(state, ".snapshots", snapshots()[0]);
    },
    restore: snapshot => runShell(`"${SCRIPT_DIR}/restore-snapshot.sh" --confirm "${snapshot}"`, options),
  };
}

const GENERATION = { activeGeneration: "g1", fingerprintId: "f1", dimensions: 3 };
const generationManifest = ({ activeGeneration: generation, fingerprintId, dimensions }) => JSON.stringify({ generation, fingerprintId, dimensions });

const LAYOUTS = {
  "flat store outside the state directory": { writer: [] },
  "named store with a generation": { config: { namespaces: { activeWriteNamespace: "team" }, reembedding: GENERATION }, writer: ["generations", "g1", "team"] },
  "store behind a link, OPENCLAW_HOME as the home of the host": { link: true, writer: [], env: state => ({ OPENCLAW_HOME: dirname(state) }) },
  "store named relative to OPENCLAW_STATE_DIR": { baseDbPath: "data/store", writer: [], env: state => ({ OPENCLAW_STATE_DIR: state }) },
};
for (const [name, { config = {}, writer, link = false, baseDbPath, env }] of Object.entries(LAYOUTS)) {
  test(`N56-A-3 saves and restores the configured store: ${name}`, SKIP, () => {
    const outside = makeTempDir("plur1bus-snapshot-store-");
    const { state, backup, restore } = configuredHome({ ...config, baseDbPath: baseDbPath ?? join(outside, link ? "link" : "store") }, env);
    const store = baseDbPath ? join(state, baseDbPath) : join(outside, "store");
    const storeRoot = link ? join(outside, "link") : store;
    const row = join(store, ...writer, "main", "memories.lance", "row");
    mkdirSync(dirname(row), { recursive: true });
    if (link) symlinkSync(store, storeRoot);
    if (config.reembedding) writeFileSync(join(store, "generations", "g1", "generation.json"), generationManifest(GENERATION));
    writeFileSync(row, "saved");
    // A leftover at the old default place must not be taken for the store.
    mkdirSync(join(state, "memory", "lancedb-namespaced"), { recursive: true });
    writeFileSync(join(state, "memory", "lancedb-namespaced", "stale"), "stale");

    const snapshot = backup();
    assert.equal(JSON.parse(readFileSync(join(snapshot, "manifest.json"), "utf8")).storeRoot, storeRoot);
    const found = snapshotWriterRoots(snapshot, { writerRoot: join(storeRoot, ...writer), storeRoot, stateDir: state })
      .find(root => existsSync(join(root, "main", "memories.lance")));
    assert.equal(readFileSync(join(found, "main", "memories.lance", "row"), "utf8"), "saved");

    writeFileSync(row, "changed");
    writeFileSync(join(store, "later"), "later");
    restore(snapshot);
    assert.equal(readFileSync(row, "utf8"), "saved");
    assert.equal(existsSync(join(store, "later")), false);
    assert.equal(readFileSync(join(state, "memory", "lancedb-namespaced", "stale"), "utf8"), "stale");
    if (link) assert.equal(lstatSync(storeRoot).isSymbolicLink(), true);
  });
}

test("N56-A-3 a backup without a store fails and leaves no snapshot", SKIP, () => {
  const { state, backup, snapshots } = configuredHome({ baseDbPath: "missing/store" });
  mkdirSync(join(state, "memory", "lancedb-namespaced"), { recursive: true });
  assert.throws(backup, error => {
    assert.equal(error.status, 1);
    assert.ok(String(error.stderr).includes(`no store at ${join(state, "missing", "store")}`), String(error.stderr));
    return true;
  });
  assert.deepEqual(snapshots(), []);
});

test("N56-A-3 a snapshot of 7.29.3 is restored and accepted as before", SKIP, () => {
  const { state, restore } = configuredHome({});
  const snapshot = join(state, ".snapshots", "plur1bus-20260101-120000");
  const live = join(state, "memory", "lancedb-namespaced");
  for (const [root, text] of [[join(snapshot, "memory", "lancedb-namespaced"), "saved"], [live, "changed"]]) {
    mkdirSync(join(root, "main", "memories.lance"), { recursive: true });
    writeFileSync(join(root, "main", "memories.lance", "row"), text);
  }
  writeFileSync(join(snapshot, "manifest.json"), JSON.stringify({ createdAt: "20260101-120000", openclawHome: state, savedCount: 1 }));
  assert.ok(snapshotWriterRoots(snapshot, { writerRoot: live, storeRoot: live, stateDir: state }).some(root => existsSync(join(root, "main", "memories.lance"))));
  restore(snapshot);
  assert.equal(readFileSync(join(live, "main", "memories.lance", "row"), "utf8"), "saved");
});
