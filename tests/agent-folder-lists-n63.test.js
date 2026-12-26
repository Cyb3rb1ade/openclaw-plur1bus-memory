/**
 * N63-A-1: a copy such as `main.bak-20260804` beside the agents ended the
 * maintenance scripts before the agents after it, or was treated as an agent.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as lancedb from "@lancedb/lancedb";
import { makeTempDir } from "./helpers/temp-dir.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { listAgentTables } from "../scripts/lib/agent-tables.mjs";

const COPY = "main.bak-20260804";
const DUPLICATE = "aaaaaaaa-1111-4111-8111-111111111111";

/** `main`, a copy of it and `zeta`, each with the same ID twice. */
async function makeInstallation() {
  const home = realpathSync(makeTempDir("agent-folders-"));
  const state = join(home, ".openclaw");
  const store = join(state, "memory", "lancedb-namespaced");
  for (const dir of [store, join(state, "agents", "main", "agent"), join(state, "agents", "zeta", "agent")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(state, "openclaw.json"), JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config: {
    embedding: { provider: "openai", model: "text-embedding-3-large", dimensions: 2, apiKeyEnv: "N63_UNUSED" },
  } } } } }));
  const row = { id: DUPLICATE, text: "Der Termin ist am Montag.", vector: [0.6, 0.8], status: "active", importance: 0.5, origin: "dm", sessionKey: "",
    sourceMessageRole: "user", createdAt: 1n, updatedAt: 1n };
  for (const agent of ["main", "zeta"]) {
    const db = await lancedb.connect(join(store, agent));
    (await db.createTable("memories", [row, row])).close();
    db.close();
  }
  cpSync(join(store, "main"), join(store, COPY), { recursive: true });
  const { OPENCLAW_HOME: _h, OPENCLAW_STATE_DIR: _s, OPENCLAW_CONFIG_PATH: _c, OPENCLAW_PROFILE: _p, ...inherited } = process.env;
  // An empty PATH: none of these scripts may reach an installed `openclaw`.
  const env = { ...inherited, HOME: home, USERPROFILE: home, OPENCLAW_HOME: state, PATH: join(home, "bin") };
  const run = (script, ...args) => spawnSyncBounded(process.execPath,
    [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)), ...args], { encoding: "utf8", env, cwd: home });
  return { home, store, run };
}

const copyFiles = (store) => readdirSync(join(store, COPY), { recursive: true }).sort();

it("N63-A-1 every script covers all agents and names the folder it leaves out", async () => {
  const { home, store, run } = await makeInstallation();
  const before = copyFiles(store);
  const failures = [];
  for (const [script, ...args] of [
    ["migrate-missing-columns.mjs"],
    ["importance-metrics.mjs"],
    ["importance-phase1-reset.mjs"],
    ["dedupe-memory-ids.mjs", "--apply", "--export-dir", join(home, "exports")],
    ["backfill-manual-core-markers.mjs"],
    ["group-speaker-backfill.mjs", "--all", "--json"],
    ["session-key-backfill.mjs", "--all", "--json"],
    ["supersession-backfill.mjs", "--all", "--base", store],
    ["build-fts-index.mjs", "--all"],
  ]) {
    const { status, stdout, stderr } = run(script, ...args);
    const named = `${stdout}${stderr}`.split("\n").some((line) => line.includes(COPY) && !/\d rows/.test(line));
    const covered = script === "backfill-manual-core-markers.mjs" || ["main", "zeta"].every((agent) => new RegExp(`\\b${agent}\\b(?!\\.bak)`).test(stdout));
    if (status !== 0 || !named || !covered) failures.push(`${script} (${status}): ${stdout}${stderr}`);
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(copyFiles(store), before, "the copy is left alone");
  for (const agent of ["main", "zeta"]) {
    const db = await lancedb.connect(join(store, agent));
    const table = await db.openTable("memories");
    assert.equal((await table.query().toArray()).filter((row) => row.status === "active").length, 1, agent);
    assert.ok((await table.schema()).fields.some(({ name }) => name === "validFrom"), agent);
    table.close();
    db.close();
  }
});

it("N63-A-1 the doctor does not count the versions of a copy, no maintenance would lower them", async () => {
  const { home, store, run } = await makeInstallation();
  for (let i = 0; i < 501; i++) writeFileSync(join(store, COPY, "memories.lance", "_versions", `${i}.txn`), "");
  mkdirSync(join(home, "deploy"));
  const { stdout } = run("repair-installed-plugin.mjs", "--dry-run", "--no-smoke", "--deploy-dir", join(home, "deploy"));
  assert.match(stdout, /✓ main\/memories\.lance: \d+ manifest versions {2}\[ok\]/);
  assert.match(stdout, new RegExp(`Not checked, no agent name: ${COPY}`));
  assert.match(stdout, /LanceDB versions: {2}✓ OK/);
});

it("N63-A-1 the list tells agents, copies, folders without a table and links apart", () => {
  const base = makeTempDir("agent-tables-");
  for (const dir of ["zeta/memories.lance", "main/memories.lance", `${COPY}/memories.lance`, "empty", "_neo/memories.lance", ".plur1bus-shared"]) {
    mkdirSync(join(base, ...dir.split("/")), { recursive: true });
  }
  writeFileSync(join(base, "file"), "");
  symlinkSync(join(base, "main"), join(base, "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(listAgentTables(base), { agents: ["main", "zeta"], skipped: [COPY], withoutTable: ["empty"], links: ["linked"] });
});

it("N63-A-3 a table without the protection columns does not end the core backfill for the agents after it", async () => {
  const { store, run } = await makeInstallation();
  const marked = "bbbbbbbb-1111-4111-8111-111111111111";
  const db = await lancedb.connect(join(store, "zeta"));
  (await db.createTable("memories", [{ id: marked, importance: 1, neverForget: 0, memoryClass: "standard", status: "active" }], { mode: "overwrite" })).close();
  db.close();
  const { status, stdout, stderr } = run("backfill-manual-core-markers.mjs");
  assert.equal(status, 1, stderr);
  const { agents, failed } = JSON.parse(stdout);
  assert.equal(failed, 1);
  assert.match(agents[0].error, /neverForget/);
  assert.deepEqual([agents[0].agentId, agents[1]], ["main", { agentId: "zeta", found: 1, updated: 0, ids: [marked] }]);
});
