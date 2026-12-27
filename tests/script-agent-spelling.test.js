/**
 * N57-A-11: `--agent Main` names the same agent as `main`. The host writes its
 * store folders, session keys and cron jobs in lower case only.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as lancedb from "@lancedb/lancedb";
import { makeTempDir } from "./helpers/temp-dir.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { parseArgs as parseImportance } from "../scripts/importance-backfill.mjs";
import { parseArgs as parseReembed } from "../scripts/reembed-clean.mjs";
import { runSetupFeatureCrons } from "../scripts/setup-feature-crons.mjs";

const row = (digit, text) => ({
  id: `${digit.repeat(8)}-1111-4111-8111-111111111111`, text, vector: [0.6, 0.8], status: "active", origin: "dm", sessionKey: "",
  sourceMessageRole: "user", sourceTurnId: `run-${digit}`, sensitivity: "", sensitivitySource: "", expiresAt: 0n,
  createdAt: BigInt(Date.UTC(2026, 8, 17)), updatedAt: BigInt(Date.UTC(2026, 8, 17)), validFrom: 0n, validUntil: 0n,
});

it("N57-A-11 every script with --agent finds the store in either spelling", async () => {
  const home = realpathSync(makeTempDir("agent-spelling-"));
  const state = join(home, ".openclaw");
  const store = join(state, "memory", "lancedb-namespaced");
  mkdirSync(join(store, "main"), { recursive: true });
  mkdirSync(join(state, "agents", "main", "agent"), { recursive: true });
  writeFileSync(join(state, "openclaw.json"), JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config: {
    embedding: { provider: "openai", model: "text-embedding-3-large", dimensions: 2, apiKeyEnv: "N57_UNUSED" },
  } } } } }));
  const rows = [row("a", "Der Termin ist am Montag."), row("b", "Der Termin ist am Dienstag.")];
  const db = await lancedb.connect(join(store, "main"));
  (await db.createTable("memories", rows)).close();
  db.close();
  const sidecar = openSupersessionStore(store, "main", { write: true });
  sidecar.record("", ...rows, { relation: "ERSETZT", confidence: 1 }, "test-model", Date.UTC(2026, 11, 1));
  sidecar.close();

  const { OPENCLAW_HOME: _h, OPENCLAW_STATE_DIR: _s, OPENCLAW_CONFIG_PATH: _c, OPENCLAW_PROFILE: _p, ...inherited } = process.env;
  const env = { ...inherited, HOME: home, USERPROFILE: home, OPENCLAW_HOME: state };
  const scripts = [
    ["build-fts-index.mjs", [], /main: 2 rows|main.*2/],
    ["sensitivity-backfill.mjs", [], /^main: 2 rows, 2 unclassified/m],
    ["group-speaker-backfill.mjs", ["--json"], /"agent": ?"main"/],
    ["session-key-backfill.mjs", ["--json"], /"agent": ?"main"/],
    ["reembed-clean.mjs", ["--out", join(home, "out"), "--json"], /"agent": ?"main"/],
    ["supersession-backfill.mjs", ["--base", store], /"agentId": ?"main"/],
    ["supersession-report.mjs", ["--base", store], /"ERSETZT": ?1/],
    ["reindex-provider.mjs", ["--from", "lancedb-namespaced", "--to", "other"], /status: ok\n\s+dimension: 2/],
  ];
  const failures = [];
  for (const [script, args, expected] of scripts) {
    const { status, stdout, stderr } = spawnSyncBounded(process.execPath,
      [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)), "--agent", "Main", ...args], { encoding: "utf8", env });
    if (status !== 0 || !expected.test(stdout) || /"?error"?:/.test(stdout)) failures.push(`${script} (${status}): ${stdout}${stderr}`);
  }
  // These take the agent without an option.
  for (const script of ["dedupe-memory-ids.mjs", "importance-metrics.mjs", "importance-phase1-reset.mjs"]) {
    const run = (agent) => spawnSyncBounded(process.execPath, [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)), agent], { encoding: "utf8", env });
    const [other, own] = [run("Main"), run("main")];
    if (!/^main(?!: kein memories)/m.test(own.stdout) || other.stdout !== own.stdout) failures.push(`${script} (${other.status}/${own.status}): ${other.stdout}${other.stderr}\n${own.stdout}${own.stderr}`);
  }
  assert.deepEqual(failures, []);
  assert.ok(!readdirSync(store).includes("Main"), "no second folder");
  assert.deepEqual(parseReembed(["--agent", "Main"]).agents, ["main"]);
  assert.deepEqual(parseImportance(["Main"]).agents, ["main"]);
});

it("N57-A-11 the cron setup plans for the agent the host knows", async () => {
  const added = [];
  const chunks = [];
  const openclawImpl = (args) => {
    if (args[0] === "--version") return { ok: true, stdout: "ok" };
    if (args[0] === "gateway") return { ok: true, stdout: JSON.stringify({ valid: true, sourceConfig: { plugins: { entries: { "memory-lancedb-namespaced": { config: {} } } } }, runtimeConfig: {} }) };
    if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: JSON.stringify({ jobs: [] }) };
    if (args[0] === "cron" && args[1] === "add") {
      added.push(args[args.indexOf("--agent") + 1]);
      return { ok: true, stdout: "{}" };
    }
    return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
  };
  const code = await runSetupFeatureCrons({
    argv: ["--json", "--agent", "Main"], openclawImpl, probeNativeCronCommandDispatchImpl: () => ({ ready: true, status: "native-command" }),
    stdout: { write: (chunk) => chunks.push(chunk) },
  });
  assert.equal(code, 0, chunks.join(""));
  assert.deepEqual([...new Set(added)], ["main"], chunks.join(""));
});
