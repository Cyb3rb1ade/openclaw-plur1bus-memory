// The shared root is looked at whenever its support is asked for: a repaired
// root works at once, a bad one is refused before anything is written.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createEngine } from "../engine/create-engine.js";
import { stableDirectoryCapabilitiesSupported } from "../lib/directory-capability.js";
import { SharedMemoryPool } from "../lib/shared-memory-pool.js";
import { AgentDbPool } from "../index.js";
import { config, flatEmbedder, principal, seedAndGetId, twoWorkspaceHost, userAgent } from "./helpers/shared-workspace-engine.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const options = { skip: !stableDirectoryCapabilitiesSupported() && "descriptor-backed routing exists on Linux only" };
const unsupported = (reason) => (error) => {
  assert.equal(error.code, "unsupported", error.message);
  assert.deepEqual(error.detail, { capability: "shared-memory", reason });
  return true;
};

function setup() {
  const root = makeTempDir("recheck-");
  const base = join(root, "store");
  mkdirSync(join(root, "state"));
  const { host } = twoWorkspaceHost(join(root, "state"));
  return { root, shared: join(base, ".plur1bus-shared"), open: () => createEngine(host, config(base), { internals: { embeddings: flatEmbedder() } }) };
}

test("sharing works again as soon as the shared root is repaired", options, async () => {
  const { root, shared, open } = setup();
  const engine = open();
  try {
    const id = await seedAndGetId(engine, "anna", "The synthetic office plant is watered on Mondays.", "office plant");
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), shared);
    const share = () => engine.memory.share(id, "workspace", principal("anna"), userAgent);
    for (let i = 0; i < 2; i++) await assert.rejects(share(), unsupported("unsafe-root"));
    assert.deepEqual(readdirSync(join(root, "elsewhere")), [], "nothing is written behind the link");
    rmSync(shared);
    assert.ok((await share()).sharedId);
    assert.deepEqual((await engine.status()).sharedMemory, { supported: true, mode: "fd-capability" });
  } finally {
    await engine.close({ budgetMs: 5_000 });
  }
});

test("a proposal stays pending while the shared root is refused, also right after a start", options, async () => {
  const { root, shared, open } = setup();
  const anna = principal("anna");
  let engine = open();
  try {
    const id = await seedAndGetId(engine, "anna", "The synthetic office plant is watered on Mondays.", "office plant");
    const { sharedId } = await engine.memory.share(id, "workspace", anna, userAgent);
    const { proposalId } = await engine.memory.propose(sharedId, "The synthetic office plant is watered on Fridays.", principal("bernd"), userAgent);
    await engine.close({ budgetMs: 5_000 });
    renameSync(shared, join(root, "moved"));
    symlinkSync(join(root, "moved"), shared);
    engine = open();
    assert.deepEqual((await engine.status()).sharedMemory, { supported: false, mode: "fd-capability", reason: "unsafe-root" });
    const accept = () => engine.memory.proposals.accept(proposalId, anna, userAgent);
    for (let i = 0; i < 2; i++) await assert.rejects(accept(), unsupported("unsafe-root"));
    assert.deepEqual((await engine.memory.proposals.list({ status: "pending" }, anna, userAgent)).items.map(({ id: pending }) => pending), [proposalId]);
    rmSync(shared);
    renameSync(join(root, "moved"), shared);
    assert.equal((await accept()).proposalId, proposalId);
  } finally {
    await engine.close({ budgetMs: 5_000 });
  }
});

test("asking for support creates nothing and answers after shutdown", options, async () => {
  const base = join(makeTempDir("recheck-"), "store");
  const pool = new SharedMemoryPool(base, 4, AgentDbPool);
  assert.equal(pool.support().supported, true);
  assert.equal(existsSync(base), false);
  mkdirSync(base);
  assert.equal(pool.support().supported, true);
  assert.deepEqual(readdirSync(base), []);
  await pool.shutdown();
  assert.equal(pool.support().supported, true);
  assert.equal(pool.rootCapability, null, "no directory is opened after shutdown");
});
