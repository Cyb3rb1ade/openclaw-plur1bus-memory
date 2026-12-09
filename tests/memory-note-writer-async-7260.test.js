import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./helpers/temp-dir.js";

import { writeMemoryNotes, writeMemoryNotesAsync } from "../lib/obsidian/memory-note-writer.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";

const POLICY = parseObsidianCommandPlan(["review", "apply"], {
  memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:main" },
  baseDbPath: "/store",
  mode: "apply",
  dryRun: false,
  allowWrite: true,
  vaultConfirmed: true,
  actionConfirmed: true,
}).mutationPolicy;

function record(n, text = `memory ${n}`) {
  return {
    id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
    text,
    summary: "",
    category: "fact",
    importance: 0.5,
    scope: "agent-private",
    agentId: "main",
    storedBy: "main",
    createdAt: 1_700_000_000_000 + n,
    status: "active",
  };
}

function snapshot(dir) {
  const memories = join(dir, "plur1bus", "memories");
  return Object.fromEntries(readdirSync(memories).sort().map((name) => [name, readFileSync(join(memories, name), "utf8")]));
}

test("async writer produces the same notes and counters as the sync writer", async () => {
  const syncVault = makeTempDir("plur1bus-mnw-sync-");
  const asyncVault = makeTempDir("plur1bus-mnw-async-");
  const rows = [...Array.from({ length: 60 }, (_, i) => record(i + 1)), { text: "no id" }];
  const options = { mutationPolicy: POLICY, maxPerRun: 1000 };
  const a = writeMemoryNotes({ vaultPath: syncVault }, rows, options);
  const b = await writeMemoryNotesAsync({ vaultPath: asyncVault }, rows, options);
  assert.deepEqual(b, a);
  assert.deepEqual(Object.keys(snapshot(asyncVault)), Object.keys(snapshot(syncVault)));
  // Second pass: unchanged notes are skipped, one changed note is rewritten.
  rows[3] = record(4, "memory four, reworded");
  const again = await writeMemoryNotesAsync({ vaultPath: asyncVault }, rows, options);
  assert.deepEqual(again, { written: 1, skipped: 60, errors: 0 });
});

test("async writer honours maxPerRun and the dry-run switch", async () => {
  const vault = makeTempDir("plur1bus-mnw-cap-");
  const rows = Array.from({ length: 10 }, (_, i) => record(i + 1));
  assert.deepEqual(await writeMemoryNotesAsync({ vaultPath: vault }, rows, { mutationPolicy: POLICY, maxPerRun: 3 }), { written: 3, skipped: 0, errors: 0 });
  const dry = await writeMemoryNotesAsync({ vaultPath: makeTempDir("plur1bus-mnw-dry-"), }, rows, { mutationPolicy: POLICY, dryRun: true, maxPerRun: 10 });
  assert.deepEqual(dry, { written: 0, skipped: 10, errors: 0 });
});

test("async writer gives the event loop back during a large batch", async () => {
  const vault = makeTempDir("plur1bus-mnw-yield-");
  const rows = Array.from({ length: 300 }, (_, i) => record(i + 1));
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 0);
  try {
    await writeMemoryNotesAsync({ vaultPath: vault }, rows, { mutationPolicy: POLICY, maxPerRun: 300 });
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 5, `timer fired ${ticks} times`);
});
