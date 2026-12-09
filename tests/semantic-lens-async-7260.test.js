import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./helpers/temp-dir.js";

import {
  buildSemanticLensIndex,
  buildSemanticLensIndexAsync,
  saveSemanticLensIndex,
  saveSemanticLensIndexAsync,
} from "../lib/semantic-lens-writer.js";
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

function graph(n) {
  const entries = {};
  const records = [];
  for (let i = 0; i < n; i++) {
    const group = Math.floor(i / 10);
    const similar = [`m${group * 10 + ((i + 1) % 10)}`, `m${group * 10 + ((i + 3) % 10)}`, `m${(i * 7) % n}`];
    entries[`m${i}`] = { similar, contentHash: "h", lastCheckedAt: "2026-12-01" };
    records.push({ id: `m${i}`, category: "fact", scope: "agent-private", agentId: "main", importance: 0.5, createdAt: 1_700_000_000_000 + i });
  }
  return { linkIndex: { entries }, records };
}

test("async lens build equals the sync build", async () => {
  const input = { ...graph(1800), workspaceId: "main", now: new Date("2026-12-01T00:00:00Z") };
  assert.deepEqual(await buildSemanticLensIndexAsync(input), buildSemanticLensIndex(input));
});

test("async lens build yields to the event loop while it works", async () => {
  const input = { ...graph(3000), workspaceId: "main" };
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 0);
  try {
    await buildSemanticLensIndexAsync(input);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 5, `timer fired ${ticks} times`);
});

test("async save follows the same policy gate and writes the same bytes", async () => {
  const vault = makeTempDir("plur1bus-lens-save-");
  const index = buildSemanticLensIndex({ ...graph(40), workspaceId: "main", now: new Date("2026-12-01T00:00:00Z") });
  assert.equal((await saveSemanticLensIndexAsync(vault, index, { mutationPolicy: null })).written, false);
  assert.equal((await saveSemanticLensIndexAsync(vault, index, { mutationPolicy: POLICY })).written, true);
  const asyncBytes = readFileSync(join(vault, ".plur1bus", "semantic-lens-index.json"), "utf8");
  const other = makeTempDir("plur1bus-lens-save2-");
  saveSemanticLensIndex(other, index, { mutationPolicy: POLICY });
  assert.equal(asyncBytes, readFileSync(join(other, ".plur1bus", "semantic-lens-index.json"), "utf8"));
});
