/**
 * The command lines of the scripts (N61-A-4) and the scripts they point to
 * (N61-A-5). A script must stop at an argument it does not know, before it
 * opens the default store.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { parseArgs as importanceArgs } from "../scripts/importance-backfill.mjs";
import { spawnTracked } from "./helpers/spawn-tracked.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const repo = fileURLToPath(new URL("..", import.meta.url));
const scripts = readdirSync(join(repo, "scripts")).filter((name) => name.endsWith(".mjs"));

// Without a command line of their own.
const WITHOUT_ARGUMENTS = new Map([
  ["lint-engine-imports.mjs", "reads the folder named, development only"],
  ["lint-no-api-outside-adapter.mjs", "reads the folder named, development only"],
  ["typecheck.mjs", "development only"],
  ["plan-speech.mjs", "reads standard input"],
  ["provider-wizard.mjs", "asks its questions"],
  ["run-graph-links-once.mjs", "writes nothing"],
  ["run-semantic-discover-once.mjs", "writes nothing"],
  ["setup-feature-crons.mjs", "asks the host first, its arguments are tested with it"],
]);

const home = makeTempDir("script-arguments-");
const state = join(home, ".openclaw");
mkdirSync(join(state, "memory", "lancedb-namespaced", "_neo", "workspaces"), { recursive: true });
mkdirSync(join(home, "cwd"));
writeFileSync(join(state, "openclaw.json"), JSON.stringify({ agents: { entries: { main: {} } } }));

async function run(t, script, args, command = process.execPath) {
  const { OPENCLAW_HOME: _h, OPENCLAW_STATE_DIR: _s, OPENCLAW_CONFIG_PATH: _c, ...inherited } = process.env;
  const child = spawnTracked(t, command, [join(repo, "scripts", script), ...args], {
    stdio: ["ignore", "pipe", "pipe"], cwd: join(home, "cwd"),
    // No `openclaw` in PATH, and no provider: a script that goes on must not reach anything.
    env: { ...inherited, HOME: home, USERPROFILE: home, PATH: home, Path: home, PLUR1BUS_DEPLOY: join(home, "deploy"), PLUR1BUS_WORKSPACES: "[]",
      DEEPSEEK_API_KEY: "", OPENAI_API_KEY: "" },
  });
  const [stdout, stderr, [status]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
  return { status, stdout, stderr };
}

describe("the arguments of the scripts", { concurrency: 4 }, () => {
  for (const script of scripts.filter((name) => !WITHOUT_ARGUMENTS.has(name))) {
    it(`N61-A-4 ${script} stops at an unknown argument`, async (t) => {
      const { status, stdout, stderr } = await run(t, script, [...(script === "repair-installed-plugin.mjs" ? ["--dry-run"] : []), "--n61-unknown"]);
      assert.notEqual(status, 0, stdout);
      assert.equal(stdout, "");
      assert.match(stderr, /--n61-unknown|unknown argument|invalid runner arguments|usage|Supersession .* unavailable/i);
    });
  }

  for (const [script, ...calls] of [
    ["auto-capture-lancedb.mjs", ["--dry-run"]],
    ["backfill-manual-core-markers.mjs", ["--base-db-path", "--apply"]],
    ["build-code-index.mjs", ["--query"], ["a", "b"], ["--query-limit=0"]],
    ["build-neo-candidate-index.mjs", ["--rebuild", "--workspace"], ["--rebuild", "--workspace", ""], ["--root", "--rebuild"], ["--max-entries", "viele"]],
    ["cleanup-vault-missing-tasks.mjs", ["--dry-run"]],
    ["localInferenceCanary.mjs", ["--base-url", "http://127.0.0.1:9", "--profile-file", "x", "--timeout-ms", "bald"]],
    ["compare-recall.mjs", ["--output", "--queries"]],
    ["dedupe-memory-ids.mjs", ["main", "--export-dir", "--apply"], [""]],
    ["importance-backfill.mjs", ["main", "--limit", "--apply"], ["main", "--limit=abc"], ["main", "--limit", "0"], ["main", "--base-db-path=", "--apply"], ["main", "--batch-size"]],
    ["importance-metrics.mjs", ["--base-db-path"]],
    ["migrate-missing-columns.mjs", ["a", "b"], [""]],
    ["migrate-neo-workspace-generations.mjs", ["--root", "--apply"]],
    ["reapply-tombstones.mjs", ["--base-db-path", "--apply"]],
    ["reindex-provider.mjs", ["--from", "a", "--to", "b", "--agent"]],
    ["repair-installed-plugin.mjs", ["--dry-run", "--deploy-dir"]],
    ["sensitivity-backfill.mjs", ["--agent", "main", "--base", "--apply"], ["--agent", "main", "--batch", "x"]],
    ["verify-plugin-deploy.mjs", ["--deploy-dir", "--dry-run"]],
    ["verify-workspace-writer.mjs", ["--openclaw-home"]],
  ]) {
    it(`N61-A-4 ${script} stops at a missing or unusable value`, async (t) => {
      for (const args of calls) {
        const { status, stdout, stderr } = await run(t, script, args);
        assert.notEqual(status, 0, `${args.join(" ")}: ${stdout}`);
        assert.equal(stdout, "", args.join(" "));
        assert.match(stderr, /unknown or incomplete argument|needs a whole number/, args.join(" "));
      }
    });
  }

  for (const script of ["backup-snapshot.sh", "protect-plur1bus-deploy.sh"]) {
    it(`N61-A-4 ${script} takes no argument and stops at one`, { skip: process.platform === "win32" && "needs bash" }, async (t) => {
      const { status, stdout, stderr } = await run(t, script, ["--dry-run"], "/bin/bash");
      assert.deepEqual([status, stdout], [2, ""], stderr);
      assert.match(stderr, /unknown argument: --dry-run/);
    });
  }

  it("N61-A-4 importance-backfill takes its options in both spellings", () => {
    const expected = { agents: ["main", "eva"], apply: true, limit: 5, provider: "kimi", model: "x", batchSize: 7, concurrency: 2, baseDbPath: "/copy" };
    assert.deepEqual(importanceArgs(["main", "--apply", "--limit", "5", "--provider", "kimi", "--model", "x", "--batch-size", "7", "eva",
      "--concurrency", "2", "--base-db-path", "/copy"]), expected);
    assert.deepEqual(importanceArgs(["main", "eva", "--apply", "--limit=5", "--provider=kimi", "--model=x", "--batch-size=7", "--concurrency=2", "--base-db-path=/copy"]), expected);
    const { limit, apply, baseDbPath } = importanceArgs(["main"]);
    assert.deepEqual([limit, apply, baseDbPath], [Infinity, false, null]);
  });
});

it("N61-A-5 every script named in the code exists", () => {
  const missing = [];
  const files = ["scripts", "lib", "engine", "adapter"].flatMap((dir) => readdirSync(join(repo, dir), { recursive: true }).map((name) => join(dir, name)))
    .filter((name) => /\.m?js$/.test(name));
  for (const file of ["index.js", ...files]) {
    for (const [, name] of readFileSync(join(repo, file), "utf8").matchAll(/(?<![\w/.-])(scripts\/[\w./-]+\.(?:mjs|js|sh|py))/g)) {
      if (!existsSync(join(repo, name))) missing.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(missing, []);
});
