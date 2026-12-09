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

function runOnce(vault, rows) {
  return runSemanticDiscoveryBatches({
    db: makeDb(rows),
    semVaultCfg: { vaultPath: vault, graphLinks: { semanticDiscovery: { batchSize: 500, maxPerRun: 500 } } },
    pool: {},
    logger: null,
    defaultAgentId: "main",
    mutationPolicy: POLICY,
  });
}

test("the mirror writer keeps its default cap of 200 notes per batch (semantics unchanged)", async () => {
  const vault = makeTempDir("plur1bus-sem-mirror-");
  const rows = Array.from({ length: 500 }, (_, i) => record(i + 1));
  await runOnce(vault, rows);
  const notes = readdirSync(join(vault, "plur1bus", "memories")).filter((name) => name.endsWith(".md"));
  assert.equal(notes.length, 200);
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
