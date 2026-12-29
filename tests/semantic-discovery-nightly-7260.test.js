import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./helpers/temp-dir.js";

import { runSemanticDiscoveryBatches } from "../engine/runtime/semantic-discovery.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";

const POLICY = parseObsidianCommandPlan(["semantic-discovery", "confirm"], {
  memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:main", workspaceId: "workspace:v1:main" },
  baseDbPath: "/store",
  mode: "apply",
  dryRun: false,
  allowWrite: true,
  vaultConfirmed: true,
  actionConfirmed: true,
}).mutationPolicy;

function record(n) {
  return {
    id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
    type: "memory",
    vector: [n % 7, 1, 0.5],
    text: `memory number ${n}`,
    summary: "",
    category: "fact",
    scope: "agent-private",
    agentId: "main",
    storedBy: "main",
    createdAt: 1_700_000_000_000 + n,
  };
}

function makeDb(rows) {
  return {
    async *scanActiveBatches({ batchSize }) {
      for (let i = 0; i < rows.length; i += batchSize) yield rows.slice(i, i + batchSize);
    },
    async search() { return []; },
  };
}

function runOnce(vault, rows, options = {}) {
  return runSemanticDiscoveryBatches({
    db: makeDb(rows),
    semVaultCfg: { vaultPath: vault, graphLinks: { semanticDiscovery: { batchSize: 500, maxPerRun: 500 } } },
    pool: {},
    logger: null,
    defaultAgentId: "main",
    mutationPolicy: POLICY,
    ...options,
  });
}

test("the nightly run writes a note for every row of a batch", async () => {
  const vault = makeTempDir("plur1bus-sem-mirror-");
  const rows = Array.from({ length: 500 }, (_, i) => record(i + 1));
  await runOnce(vault, rows);
  const notes = readdirSync(join(vault, "plur1bus", "memories")).filter((name) => name.endsWith(".md"));
  assert.equal(notes.length, 500);
});

test("a nightly run over several batches lets the event loop run (no single long block)", async () => {
  const vault = makeTempDir("plur1bus-sem-yield-");
  const rows = Array.from({ length: 1500 }, (_, i) => record(i + 1));
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 0);
  try {
    await runOnce(vault, rows);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 20, `timer fired ${ticks} times during the run`);
  assert.ok(existsSync(join(vault, ".plur1bus", "semantic-lens-index.json")));
  const index = JSON.parse(readFileSync(join(vault, ".plur1bus", "link-index.json"), "utf8"));
  assert.equal(Object.keys(index.entries).length, 500, "maxPerRun still bounds the searches");
});

test("an existing link index is read once per run and still saved after the batch", async () => {
  const vault = makeTempDir("plur1bus-sem-once-");
  mkdirSync(join(vault, ".plur1bus"), { recursive: true });
  writeFileSync(join(vault, ".plur1bus", "link-index.json"), JSON.stringify({ version: "1", entries: {} }));
  const result = await runOnce(vault, Array.from({ length: 3 }, (_, i) => record(i + 1)));
  assert.equal(result.processed, 3);
  assert.equal(result.indexUpdated, true);
});

test("N37-4-2/5/6 nightly mirrors use the selected scope and report errors separately from searches", async () => {
  const { createInternalJobBodies } = await import("../engine/jobs/internal-job-bodies.js");
  const { selectSemanticDiscoveryWorkspaces } = await import("../engine/runtime/semantic-discovery.js");
  const vault = makeTempDir("nightly-");
  const notes = join(vault, "plur1bus/memories");
  const rows = [
    { ...record(1), agentId: "", workspaceId: "" },
    { ...record(2), memoryKind: "wiki" },
    { ...record(3), memoryKind: "reminder" },
    { ...record(4), workspaceId: "old", memoryKind: "memory" },
  ];
  const db = makeDb(rows);
  const logs = [];
  const run = createInternalJobBodies({
    cfg: { semanticLens: { enabled: false } },
    host: { logger: { info: line => logs.push(line), warn: line => logs.push(line) } },
    obsidianBridgeCfg: { workspaces: [{ workspace_id: "team", agent_id: "main", path: vault }],
      graphLinks: { semanticDiscovery: { enabled: true, batchSize: 1, maxPerRun: 4 } } },
    pool: { withDb: (_, fn) => fn(db) },
    obsidianServiceMutationPolicy: () => parseObsidianCommandPlan(["semantic-discovery", "confirm"], {
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:team", workspaceId: "workspace:v1:team" },
      baseDbPath: vault, mode: "apply", dryRun: false, allowWrite: true, vaultConfirmed: true, actionConfirmed: true,
    }).mutationPolicy,
    selectSemanticDiscoveryWorkspaces, runSemanticDiscoveryBatches, formatJsonCommandResult: value => value,
  });
  const execute = () => run("discover-semantic-links", { input: { commandCtx: { agentId: "main" } } });
  const first = await execute();
  assert.equal(first.mirrorErrors, 0, JSON.stringify(logs));
  assert.equal(first.errors, 0);
  assert.deepEqual(readdirSync(notes).sort(), [rows[0].id + ".md", rows[3].id + ".md"]);
  const file = join(notes, rows[0].id + ".md");
  const before = readFileSync(file, "utf8");
  assert.match(before, /^agent_id: main$/m);
  assert.match(before, /^workspace_id: team$/m);
  assert.match(readFileSync(join(notes, rows[3].id + ".md"), "utf8"), /^workspace_id: old$/m);
  writeFileSync(file, before + "\nManual");
  for (const row of rows) row.text += " changed";
  const second = await execute();
  assert.equal(second.processed, first.processed);
  assert.equal(second.mirrorErrors, 1);
  assert.equal(second.errors, 1);
  assert.equal(readFileSync(file, "utf8"), before + "\nManual");
  assert.doesNotMatch(logs.join("\n"), /memory number|Manual/);
});

test("N38-4-4 the nightly time limit follows scan order, later edits included", async () => {
  const vault = makeTempDir("nightly-");
  const rows = Array.from({ length: 201 }, (_, i) => record(201 - i));
  const file = row => join(vault, "plur1bus/memories", row.id + ".md");
  // Every new note takes a unit of time, so each night has room for 200.
  const clock = () => existsSync(join(vault, "plur1bus/memories")) ? readdirSync(join(vault, "plur1bus/memories")).length : 0;
  for (const [text, lastWritten] of [["first", false], ["updated", true]]) {
    rows[0].text = text;
    await runOnce(vault, rows, { clock, budgetMs: 200 });
    assert.ok(readFileSync(file(rows[0]), "utf8").endsWith(text));
    assert.ok(existsSync(file(rows[199])));
    assert.equal(existsSync(file(rows[200])), lastWritten);
  }
});

test("N39-4-3 an older nightly mirror can acquire a newly selected workspace", async () => {
  const vault = makeTempDir("nightly-");
  const rows = [record(1), { ...record(2), workspaceId: "other" }];
  await runOnce(vault, rows);
  const file = row => join(vault, "plur1bus/memories", row.id + ".md");
  for (const row of rows) {
    writeFileSync(file(row), readFileSync(file(row), "utf8").replace(/^mirror_hash: [^\n]+\n/m, ""));
    row.text += " edited";
    delete row.workspaceId;
  }
  const other = readFileSync(file(rows[1]), "utf8");
  const result = await runSemanticDiscoveryBatches({
    db: makeDb(rows), semVaultCfg: { vaultPath: vault, workspaceKey: "team" },
    pool: {}, logger: null, defaultAgentId: "main", mutationPolicy: POLICY,
  });
  assert.equal(result.mirrorErrors, 1);
  assert.match(readFileSync(file(rows[0]), "utf8"), /^workspace_id: team$/m);
  assert.ok(readFileSync(file(rows[0]), "utf8").endsWith(rows[0].text));
  assert.equal(readFileSync(file(rows[1]), "utf8"), other);
});

test("N49-4-6 unchanged first batch leaves search budget for another mirror batch", async () => {
  const vault = makeTempDir("nightly-");
  const rows = Array.from({ length: 600 }, (_, i) => record(i + 1));
  await runOnce(vault, rows.slice(0, 500));
  await runOnce(vault, rows);
  const notes = readdirSync(join(vault, "plur1bus", "memories"));
  assert.equal(notes.length, 600);
  assert.equal(notes.includes(rows[599].id + ".md"), true);
});

test("a REM dream leaves the link search to its own job", async () => {
  const { createInternalJobBodies } = await import("../engine/jobs/internal-job-bodies.js");
  const workspaceDir = makeTempDir("nightly-rem-");
  const searches = [], logs = [];
  const db = { init: async () => {}, table: null };
  const run = createInternalJobBodies({
    cfg: {}, host: { logger: { info: line => logs.push(line), warn: line => logs.push(line), debug() {} } },
    obsidianBridgeCfg: { graphLinks: { semanticDiscovery: { enabled: true } } },
    mergingEnabled: true, remPatternLlmCfg: { baseUrl: "https://llm.example/v1", apiKey: "fixture", model: "m" }, normalizedEmbeddingCfg: { provider: "openai" },
    dreamNarrativeCfg: { enabled: false }, sharedMemoryPool: {}, pool: { withDb: (_, fn) => fn(db) },
    createOwnerBoundNeoStore: () => ({ paths: { workspaceDir } }), createOwnerBoundTarget: () => ({ workspaceDir }), createOwnerBoundMemoryStore: () => ({}),
    resolveTemperamentName: () => "",
    runSemanticDiscoveryBatches: async options => { searches.push(options); return {}; }, formatJsonCommandResult: value => value,
  });
  const jobCtx = { input: { commandCtx: { agentId: "main", workspaceDir }, memoryCtx: { agentId: "main", workspaceDir } },
    noteDiary() {}, notePendingKey() {}, setDiaryTarget() {}, skip: (_reason, reply) => reply, incomplete: (_reason, reply) => reply };
  assert.equal((await run("rem-dream", jobCtx)).job, "rem-dream");
  assert.deepEqual(searches, []);
  assert.doesNotMatch(logs.join("\n"), /bound_confirmation_required/);
});
