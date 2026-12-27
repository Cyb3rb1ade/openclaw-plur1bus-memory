import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";
import { openclawStateDir } from "../lib/store-location.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const guardScript = join(repo, "scripts", "protect-plur1bus-deploy.sh");
const posix = { skip: process.platform === "win32" && "POSIX sh fake of systemctl on PATH" };
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function put(dir, file, content) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
}

/** A release tree: every manifest file, stamped with its version. */
function release(dir, version) {
  for (const file of DEPLOY_FILES) {
    put(dir, file, file.endsWith(".json") ? `${JSON.stringify({ version })}\n` : `// ${file} ${version}\n`);
  }
  put(dir, "lib/neo-arch.js", `export const isInjectedContextText = "${version}";\n`);
  copyFileSync(join(repo, "scripts/lib/deploy-integrity.mjs"), join(dir, "scripts/lib/deploy-integrity.mjs"));
}

function fixture() {
  const root = realpathSync(makeTempDir("plur1bus-protect-"));
  roots.push(root);
  const source = join(root, "source");
  const deploy = join(root, "deploy");
  const bin = join(root, "bin");
  release(source, "2.0.0");
  release(deploy, "1.0.0");
  put(bin, "systemctl", `#!/bin/sh
case " $* " in
  *" show "*)
    [ -f "${root}/unit" ] || exit 1
    cat "${root}/unit" ;;
  *" restart "*)
    echo restart >> "${root}/restarts"
    echo "$*" > "${root}/restarted"
    echo "$XDG_RUNTIME_DIR" > "${root}/bus"
    [ ! -f "${root}/no-bus" ] ;;
esac
`);
  chmodSync(join(bin, "systemctl"), 0o755);
  const log = join(root, "logs", "protect.log");
  return {
    root, source, deploy, bin,
    backups: () => (existsSync(join(root, "backups")) ? readdirSync(join(root, "backups")) : []),
    pending: join(root, "logs", "deploy.restart-pending"),
    restarts: () => (existsSync(join(root, "restarts")) ? readFileSync(join(root, "restarts"), "utf8").trim().split("\n").length : 0),
    unit: (started, active = "active") => writeFileSync(join(root, "unit"),
      `LoadState=loaded\nActiveState=${active}\nExecMainStartTimestamp=${started}\n`),
    differing: () => DEPLOY_FILES.filter((file) => !existsSync(join(deploy, file))
      || !readFileSync(join(source, file)).equals(readFileSync(join(deploy, file)))),
    run(env = {}) {
      rmSync(log, { force: true });
      const result = spawnSyncBounded("bash", [guardScript], {
        cwd: root, encoding: "utf8", timeout: 120_000,
        env: {
          ...process.env, HOME: join(root, "home"), OPENCLAW_HOME: join(root, "home", ".openclaw"),
          PATH: `${bin}:${process.env.PATH}`, PLUR1BUS_SRC: source, PLUR1BUS_DEPLOY: deploy, PLUR1BUS_LOG: log,
          PLUR1BUS_BACKUP_DIR: join(root, "backups"), PLUR1BUS_NO_RESTART: "", ...env,
        },
      });
      return { status: result.status, stderr: result.stderr, log: existsSync(log) ? readFileSync(log, "utf8") : "" };
    },
  };
}

describe("protect-plur1bus-deploy.sh", posix, () => {
  it("restores every file of the source manifest and restarts once", () => {
    const f = fixture();
    const first = f.run();
    assert.equal(first.status, 0, first.stderr + first.log);
    assert.deepEqual(f.differing(), []);
    assert.equal(f.restarts(), 1);
    assert.equal(existsSync(f.pending), false);

    const second = f.run();
    assert.equal(second.status, 0, second.log);
    assert.equal(second.log, "");
    assert.equal(f.restarts(), 1, "the same files must not restart the gateway again");
  });

  it("notices drift in any runtime module, not only in a few known files", () => {
    const f = fixture();
    release(f.deploy, "2.0.0");
    assert.equal(f.run().log, "");
    for (const file of ["engine/create-engine.js", "lib/db-adapter.js"]) writeFileSync(join(f.deploy, file), "// stale\n");
    const result = f.run();
    assert.equal(result.status, 0, result.log);
    assert.match(result.log, /mismatch:engine\/create-engine\.js/);
    assert.match(result.log, /mismatch:lib\/db-adapter\.js/);
    assert.deepEqual(f.differing(), []);
  });

  it("brings the shell scripts up to date without a restart", () => {
    const f = fixture();
    const scripts = ["scripts/backup-snapshot.sh", "scripts/restore-snapshot.sh"];
    const packaged = (dir) => put(dir, "package.json", JSON.stringify({ version: "2.0.0", files: scripts }));
    packaged(f.source);
    for (const file of scripts) put(f.source, file, "new\n");
    put(f.deploy, scripts[0], "old\n");
    // Together with drifted code: one restart for the code.
    assert.equal(f.run().status, 0);
    assert.equal(f.restarts(), 1);
    for (const file of scripts) assert.equal(readFileSync(join(f.deploy, file), "utf8"), "new\n");

    // Code current, only a script is old: no restart, and the old file is kept once.
    for (let run = 0; run < 2; run += 1) {
      put(f.deploy, scripts[0], "edited\n");
      const result = f.run();
      assert.equal(result.status, 0, result.log);
      assert.match(result.log, /refreshed scripts\/backup-snapshot\.sh, no restart needed/);
      assert.doesNotMatch(result.log, /DRIFT|ERROR|WARN/);
      assert.equal(readFileSync(join(f.deploy, scripts[0]), "utf8"), "new\n");
    }
    assert.equal(f.restarts(), 1);
    assert.equal(existsSync(f.pending), false);
    const saved = f.backups().map((dir) => join(f.root, "backups", dir, scripts[0])).filter((path) => existsSync(path)).map((path) => readFileSync(path, "utf8"));
    assert.deepEqual(saved.sort(), ["edited\n", "old\n"]);
    assert.equal(f.run().log, "", "nothing to report once everything is current");
  });

  it("copies nothing from an incomplete source and says so on every run", () => {
    const f = fixture();
    rmSync(join(f.source, "engine/create-engine.js"));
    const before = readFileSync(join(f.deploy, "index.js"), "utf8");
    for (let run = 0; run < 2; run += 1) {
      const result = f.run();
      assert.equal(result.status, 1, result.log);
      assert.match(result.log, /source is incomplete.*engine\/create-engine\.js/);
    }
    assert.equal(readFileSync(join(f.deploy, "index.js"), "utf8"), before);
    assert.equal(f.restarts(), 0);
  });

  it("rolls a failed copy back completely and reports it again", () => {
    const f = fixture();
    // The last folder of the manifest cannot be written: a file is in its place.
    const blocked = dirname(join(f.deploy, DEPLOY_FILES.at(-1)));
    rmSync(blocked, { recursive: true });
    writeFileSync(blocked, "");
    for (let run = 0; run < 2; run += 1) {
      const result = f.run();
      assert.equal(result.status, 1, result.log);
      assert.match(result.log, /restore failed: repair-transaction-rolled-back/);
      assert.match(readFileSync(join(f.deploy, "index.js"), "utf8"), /1\.0\.0/);
    }
    assert.equal(f.restarts(), 0);
    assert.equal(existsSync(f.pending), false);
  });

  it("N60-B-4 saves nothing for a source that is refused", () => {
    const f = fixture();
    put(f.source, "package.json", '{"version":"2.0.1"}');
    for (let run = 0; run < 2; run += 1) {
      const result = f.run();
      assert.equal(result.status, 1);
      assert.match(result.log, /source refused: .*version/);
    }
    assert.deepEqual(f.backups(), []);
    assert.match(readFileSync(join(f.deploy, "index.js"), "utf8"), /1\.0\.0/);
  });

  it("N60-B-4 saves the same drifted files once and keeps every older backup", () => {
    const f = fixture();
    put(join(f.root, "backups", "deploy.drift-bak-20200101T000000"), "index.js", "// older\n");
    const blocked = dirname(join(f.deploy, DEPLOY_FILES.at(-1)));
    rmSync(blocked, { recursive: true });
    writeFileSync(blocked, "");
    assert.match(f.run().log, /backed up drifted deploy/);
    const [older, saved, ...more] = f.backups().sort();
    assert.deepEqual([older, more], ["deploy.drift-bak-20200101T000000", []]);
    // The date of a run is part of the name: a second copy would not collide.
    const again = join(f.root, "backups", "deploy.drift-bak-20200102T000000");
    renameSync(join(f.root, "backups", saved), again);
    const second = f.run();
    assert.equal(second.status, 1);
    assert.match(second.log, /already saved in .*20200102T000000/);
    assert.deepEqual(f.backups().sort(), [older, "deploy.drift-bak-20200102T000000"]);

    // Other content is saved again, and the restore works from it.
    rmSync(blocked);
    put(f.deploy, "index.js", "// changed by hand\n");
    assert.equal(f.run().status, 0);
    assert.equal(f.backups().length, 3);
    assert.deepEqual(f.differing(), []);
  });

  it("N60-B-4 leaves no part of a backup that fails", () => {
    const f = fixture();
    // The second tar unpacks into the backup; it stops as on a full disk.
    put(f.bin, "tar", `#!/bin/sh
case " $* " in *" -xf "*) cat > /dev/null; echo part > "$2/index.js"; exit 2 ;; esac
exec /usr/bin/env PATH=/usr/bin:/bin tar "$@"
`);
    chmodSync(join(f.bin, "tar"), 0o755);
    for (let run = 0; run < 2; run += 1) {
      const result = f.run();
      assert.equal(result.status, 1);
      assert.match(result.log, /backup failed, incomplete copy removed/);
    }
    assert.deepEqual(f.backups(), []);
    assert.match(readFileSync(join(f.deploy, "index.js"), "utf8"), /1\.0\.0/);
    assert.equal(existsSync(f.pending), false);
  });

  it("names the user bus when cron gave none", () => {
    const f = fixture();
    assert.equal(f.run({ XDG_RUNTIME_DIR: "" }).status, 0);
    assert.equal(readFileSync(join(f.root, "bus"), "utf8").trim(), `/run/user/${process.getuid()}`);
  });

  it("finds the state directory the way the host does", () => {
    const f = fixture();
    const home = join(f.root, "home");
    put(join(home, ".openclaw-work"), "openclaw.json", "{}");
    put(join(home, "host", ".openclaw-work"), "openclaw.json", "{}");
    const cases = [
      { OPENCLAW_STATE_DIR: join(f.root, "state") },
      { OPENCLAW_STATE_DIR: "~/state" },
      { OPENCLAW_STATE_DIR: " state/../relative " },
      { OPENCLAW_STATE_DIR: "~/state", OPENCLAW_HOME: "~/host" },
      { OPENCLAW_STATE_DIR: join(f.root, "state"), OPENCLAW_PROFILE: "work" },
      { OPENCLAW_PROFILE: "work" },
      { OPENCLAW_PROFILE: " fresh " },
      { OPENCLAW_PROFILE: "Default" },
      { OPENCLAW_PROFILE: "work", OPENCLAW_HOME: "~/host" },
      { OPENCLAW_HOME: "~/host" },
      { OPENCLAW_PROFILE: "work", OPENCLAW_HOME: join(home, ".openclaw") },
    ];
    for (const env of cases) {
      const state = openclawStateDir(env, home).replace(repo, f.root);
      const log = join(state, "logs", "protect-deploy.log");
      rmSync(log, { force: true });
      // The checkout is missing there on purpose: the message names its path.
      f.run({ OPENCLAW_HOME: "", ...env, PLUR1BUS_SRC: "", PLUR1BUS_LOG: "" });
      assert.ok(existsSync(log), `no log below ${state} for ${JSON.stringify(env)}`);
      assert.match(readFileSync(log, "utf8"), /source missing: /);
      assert.ok(readFileSync(log, "utf8").includes(`${state}/plur1bus-release`), JSON.stringify(env));
    }
  });

  it("treats OPENCLAW_HOME as the state directory unless it holds one", () => {
    for (const env of [{}, { OPENCLAW_STATE_DIR: "", OPENCLAW_PROFILE: "" }, { OPENCLAW_STATE_DIR: " ", OPENCLAW_PROFILE: " " }]) {
      const f = fixture();
      const state = join(f.root, "elsewhere");
      put(state, "openclaw.json", "{}");
      f.run({ OPENCLAW_HOME: state, ...env, PLUR1BUS_SRC: "", PLUR1BUS_LOG: "" });
      assert.match(readFileSync(join(state, "logs", "protect-deploy.log"), "utf8"), /source missing: \S+\/elsewhere\/plur1bus-release/);
      put(join(state, ".openclaw"), "openclaw.json", "{}");
      f.run({ OPENCLAW_HOME: state, ...env, PLUR1BUS_SRC: "", PLUR1BUS_LOG: "" });
      assert.match(readFileSync(join(state, ".openclaw", "logs", "protect-deploy.log"), "utf8"), /source missing: \S+\/elsewhere\/\.openclaw\/plur1bus-release/);
      f.run({ OPENCLAW_HOME: "", ...env, PLUR1BUS_SRC: "", PLUR1BUS_LOG: "" });
      assert.equal(existsSync(join(f.root, "home", ".openclaw", "logs", "protect-deploy.log")), true);
    }
  });

  it("repairs a destroyed copy of a profile and restarts the gateway of that profile", () => {
    const f = fixture();
    const state = join(f.root, "home", ".openclaw-work");
    const deploy = join(state, "extensions", "memory-lancedb-namespaced");
    release(join(state, "plur1bus-release"), "2.0.0");
    // Nothing of the installed copy can be loaded.
    for (const file of DEPLOY_FILES) put(deploy, file, "broken(");
    const result = f.run({ OPENCLAW_HOME: "", OPENCLAW_PROFILE: "work", PLUR1BUS_SRC: "", PLUR1BUS_DEPLOY: "", PLUR1BUS_LOG: "", PLUR1BUS_GW: "" });
    assert.equal(result.status, 0, result.stderr);
    for (const file of DEPLOY_FILES) {
      assert.ok(readFileSync(join(deploy, file)).equals(readFileSync(join(state, "plur1bus-release", file))), file);
    }
    assert.match(readFileSync(join(f.root, "restarted"), "utf8"), /openclaw-gateway-work\.service/);
    assert.equal(existsSync(join(f.root, "home", ".openclaw")), false);
  });

  it("does not restart a gateway that is still starting", () => {
    const f = fixture();
    writeFileSync(join(f.root, "no-bus"), "");
    assert.equal(f.run().status, 1);
    f.unit("", "activating");
    const result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.log, /its start time cannot be read/);
    assert.equal(f.restarts(), 1);
  });

  it("keeps reporting a failed restart until the gateway has been restarted", {
    skip: process.platform !== "linux" && "systemd and the GNU date that reads its times exist only on Linux",
  }, () => {
    const f = fixture();
    writeFileSync(join(f.root, "no-bus"), "");
    const first = f.run();
    assert.equal(first.status, 1, first.log);
    assert.match(first.log, /restart failed/);
    assert.deepEqual(f.differing(), []);

    // Without the start time of the gateway: report, but do not restart.
    const unknown = f.run();
    assert.equal(unknown.status, 1);
    assert.match(unknown.log, /restart still outstanding/);
    assert.equal(f.restarts(), 1);

    // Still the old process: this restart was never carried out.
    f.unit("Thu 2020-01-02 03:04:05 UTC");
    const retry = f.run();
    assert.equal(retry.status, 1);
    assert.match(retry.log, /trying again/);
    assert.equal(f.restarts(), 2);

    // Restarted by hand meanwhile: no further restart.
    f.unit("Fri 2100-01-01 03:04:05 UTC");
    const done = f.run();
    assert.equal(done.status, 0, done.log);
    assert.equal(f.restarts(), 2);
    assert.equal(existsSync(f.pending), false);
    assert.equal(f.run().log, "");
  });

  it("does not start a gateway that was stopped after the restore", () => {
    const f = fixture();
    writeFileSync(join(f.root, "no-bus"), "");
    f.run();
    f.unit("", "inactive");
    const result = f.run();
    assert.equal(result.status, 0, result.log);
    assert.equal(f.restarts(), 1);
    assert.equal(existsSync(f.pending), false);
  });
});
