// The configured store path may lead through a link (~/.openclaw or its memory
// directory on another disk). Links inside the store stay refused.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { AgentDbPool } from "../index.js";
import { createEngine } from "../engine/create-engine.js";
import { stableDirectoryCapabilitiesSupported } from "../lib/directory-capability.js";
import { MultiNamespacePool } from "../lib/multi-namespace-pool.js";
import { resolveNamespaceLayout } from "../lib/namespace-config.js";
import { SharedMemoryPool } from "../lib/shared-memory-pool.js";
import { writeLegacyRepairReport } from "../lib/shared-memory-migration.js";
import { config, flatEmbedder, principal, seedAndGetId, twoWorkspaceHost, userAgent } from "./helpers/shared-workspace-engine.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const options = { skip: !stableDirectoryCapabilitiesSupported() && "descriptor-backed routing exists on Linux only" };
const workspace = { workspaceIdentity: "workspace:v1:alpha" };

/** A base directory reached through `mem`, which is a link to another disk. */
function linkedBase() {
  const root = makeTempDir("linked-");
  mkdirSync(join(root, "disk"));
  symlinkSync(join(root, "disk"), join(root, "mem"));
  return { root, base: join(root, "mem", "store"), real: join(root, "disk", "store") };
}

test("a store behind a link shares memories and is maintained at night", options, async () => {
  const { root, base, real } = linkedBase();
  const state = join(root, "state");
  mkdirSync(state);
  const { host } = twoWorkspaceHost(state);
  const engine = createEngine(host, config(base), { internals: { embeddings: flatEmbedder() } });
  try {
    const id = await seedAndGetId(engine, "anna", "The synthetic office plant is watered on Mondays.", "office plant");
    const { sharedId } = await engine.memory.share(id, "workspace", principal("anna"), userAgent);
    assert.ok((await engine.memory.list({ topic: "office plant" }, principal("bernd"), userAgent)).items.some(card => card.id === sharedId));
    const run = await engine.jobs.run("consolidate-daily", "anna", { trigger: "harness" });
    assert.equal(run.outcome, "completed", String(run.error));
    assert.deepEqual((await engine.status()).sharedMemory, { supported: true, mode: "fd-capability" });
    assert.ok(existsSync(join(real, ".plur1bus-shared")));
  } finally {
    await engine.close({ budgetMs: 5_000 });
  }
});

test("a base link that later leads elsewhere is refused", options, async () => {
  const { root, base } = linkedBase();
  const pool = new SharedMemoryPool(base, 4, AgentDbPool);
  await pool.withWorkspaceDb(workspace, async db => assert.ok(db));
  mkdirSync(join(root, "other", "store", ".plur1bus-shared"), { recursive: true });
  rmSync(join(root, "mem"));
  symlinkSync(join(root, "other"), join(root, "mem"));
  let called = false;
  await assert.rejects(pool.withWorkspaceDb(workspace, async () => { called = true; }), /identity changed/);
  assert.equal(called, false);
  assert.deepEqual(pool.support(), { supported: false, mode: "fd-capability", reason: "identity-changed" });
  rmSync(join(root, "mem"));
  symlinkSync(join(root, "disk"), join(root, "mem"));
  await pool.withWorkspaceDb(workspace, async db => assert.ok(db));
  assert.deepEqual(pool.support(), { supported: true, mode: "fd-capability" });
  await pool.shutdown();
});

test("a link in place of the shared root is refused and the status says so", options, async () => {
  const { base, real } = linkedBase();
  mkdirSync(join(real, "elsewhere"), { recursive: true });
  symlinkSync(join(real, "elsewhere"), join(real, ".plur1bus-shared"));
  const pool = new SharedMemoryPool(base, 4, AgentDbPool);
  await assert.rejects(pool.withWorkspaceDb(workspace, async () => {}));
  assert.equal(pool.support().supported, false);
  await pool.withWorkspaceReadDb(workspace, async db => assert.equal(db, null));
  assert.deepEqual(pool.support(), { supported: false, mode: "fd-capability", reason: "unsafe-root" }, "a read does not hide the refusal");
  rmSync(join(real, ".plur1bus-shared"));
  await pool.withWorkspaceReadDb(workspace, async db => assert.equal(db, null));
  assert.equal(pool.support().supported, true, "without the link nothing is refused");
  await pool.shutdown();
});

test("named namespaces open behind a link and refuse one that later leads elsewhere", options, async () => {
  const { root, base, real } = linkedBase();
  const pool = new MultiNamespacePool(resolveNamespaceLayout(base, { activeWriteNamespace: "active", activeRecallNamespaces: ["active"] }, { explicit: true }), 4, AgentDbPool);
  assert.ok(existsSync(real));
  assert.equal(pool._routePaths.get("active"), join(realpathSync(real), "active"));
  mkdirSync(join(root, "other", "store"), { recursive: true });
  rmSync(join(root, "mem"));
  symlinkSync(join(root, "other"), join(root, "mem"));
  assert.throws(() => pool._validateNamedRoutes(), /canonical target changed/);
  await pool.shutdown();
});

test("the migration report is written to a workspace behind a link", options, () => {
  const { base, real } = linkedBase();
  mkdirSync(real);
  const path = writeLegacyRepairReport({ workspaceDir: base, reportName: "report.json", report: { dryRun: true, repair: [] } });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).dryRun, true);
  assert.ok(existsSync(join(real, ".plur1bus", "migrations", "report.json")));
  renameSync(join(real, ".plur1bus"), join(real, "moved"));
  symlinkSync(join(real, "moved"), join(real, ".plur1bus"));
  assert.throws(() => writeLegacyRepairReport({ workspaceDir: base, report: { dryRun: true, repair: [] } }));
});
