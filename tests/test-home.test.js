import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSyncBounded } from "./helpers/run-sync.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

for (const name of ["test", "test:shard", "test:cross", "test:coverage"]) {
  test(name + " isolates import-time defaults and inherited OpenClaw paths", () => {
    const home = makeTempDir("parent-home-");
    const state = join(home, "live-state");
    // Run just the suite's preload with a simulated parent home. The counter
    // captures homedir() at module evaluation, before any test hook runs.
    const preloads = scripts[name].split(" ").filter(arg => arg.startsWith("--import="));
    execFileSyncBounded(process.execPath, [...preloads, "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { homedir } from "node:os";
      import { existsSync } from "node:fs";
      import { join } from "node:path";
      import { incrementCount } from "./lib/critical-push-state.js";
      import { resolveStateDir } from "./lib/host-services.js";
      incrementCount("home-test", "2026-01-01");
      assert.ok(existsSync(join(homedir(), ".openclaw", "memory", "_critical-push-state", "home-test.json")));
      assert.equal(process.env.USERPROFILE, homedir());
      assert.equal(process.env.HOME, homedir());
      assert.equal(resolveStateDir(), join(homedir(), ".openclaw"));
      assert.equal(process.env.OPENCLAW_STATE_DIR, undefined);
      assert.equal(process.env.OPENCLAW_CONFIG_PATH, undefined);
    `], { stdio: "inherit", env: { ...process.env, HOME: home, USERPROFILE: home, OPENCLAW_HOME: state,
      OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: join(state, "openclaw.json") } });
    assert.deepEqual(readdirSync(home), []);
  });
}
