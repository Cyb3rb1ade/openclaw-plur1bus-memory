/**
 * The read-only status of the media re-embedding (B1-13b, design 6.2): `lib/media/reembed-status.js` and `plur1bus.media.status`.
 */
import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { AGENT, buildEnv } from "./helpers/media-switch-env.js";
import { readReembedStatus } from "../lib/media/reembed-status.js";
import { createMediaAdmin } from "../lib/media/admin.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const walk = (dir, acc = []) => {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    acc.push(path);
    if (lstatSync(path).isDirectory()) walk(path, acc);
  }
  return acc;
};

describe("media re-embedding status", () => {
  const envs = [];
  after(async () => { for (const env of envs) await env.cleanup(); });
  const make = async () => { const env = await buildEnv(); envs.push(env); return env; };
  const read = (env, extra = {}) => readReembedStatus({
    baseDbPath: env.base, builtEpoch: env.space.builtEpoch(), builtRoom: env.space.builtRoom(), sealed: env.space.sealed(), targets: ["media-new"], queue: { waiting: 3, cap: 200, full: 1 }, ...extra,
  });

  it("T-V10: the plan estimate stays in the status after a reload, and a cancelled target names its size on disk", async () => {
    const env = await make();
    await env.put(1);
    const planned = await env.plan();
    assert.ok(planned.estimate.egressBytes > 0);
    await env.restart();
    const plan = read(env).latest.plan;
    assert.equal(plan.profile, "media-new");
    assert.equal(plan.egressBytes, planned.estimate.egressBytes);
    assert.deepEqual(plan.files, planned.estimate.files);
    assert.deepEqual(Object.keys(plan.estimatedMs).sort(), ["maxMs", "minMs"]);
    assert.equal(read(env).latest.discardPreview, null, "no preview while the run is not over");
    await env.runtime.cancel({ id: planned.id });
    const preview = read(env).latest.discardPreview;
    assert.equal(Number.isSafeInteger(preview.bytes) && preview.bytes >= 0, true);
    assert.equal(typeof preview.bytes, "number");
  });

  it("the profile block carries the code-shaped ids of the worker and drops anything else", () => {
    const empty = makeTempDir("media-status-profile-");
    const ok = readReembedStatus({ baseDbPath: empty, profile: { activeId: "gemma-new", configuredId: "gemma.old_1", mismatch: true, activeMissing: false } }).profile;
    assert.deepEqual(ok, { activeId: "gemma-new", configuredId: "gemma.old_1", mismatch: true, activeMissing: false });
    const bad = readReembedStatus({ baseDbPath: empty, profile: { activeId: "/root/secret/model", configuredId: "has space", mismatch: false, activeMissing: false } }).profile;
    assert.equal(bad.activeId, null);
    assert.equal(bad.configuredId, null);
    assert.deepEqual(readReembedStatus({ baseDbPath: empty }).profile, { activeId: null, configuredId: null, mismatch: false, activeMissing: false });
  });

  it("T-V1/T-V3: creates no directory and no file, with a base path that does not exist and with one that holds nothing", () => {
    const ghost = join(makeTempDir("media-status-"), "not-created");
    const status = readReembedStatus({ baseDbPath: ghost, targets: ["media-new"] });
    assert.equal(existsSync(ghost), false);
    assert.equal(status.register.present, false);
    assert.equal(status.latest.state, null);
    assert.equal(status.latest.can.plan, true);
    const empty = makeTempDir("media-status-empty-");
    readReembedStatus({ baseDbPath: empty });
    assert.deepEqual(walk(empty), []);
    assert.deepEqual(status.queue, { waiting: 0, cap: 0, full: 0 });
  });

  it("T-V1: a status read of a real room changes nothing on the disk", async () => {
    const env = await make();
    await env.put(1);
    const planned = await env.ready();
    const before = walk(env.base).sort();
    read(env);
    read(env);
    assert.deepEqual(walk(env.base).sort(), before);
    assert.equal(planned.id.startsWith("media-"), true);
  });

  it("T-V2: holds numbers, booleans and codes only: no path, no row id, no reason text", async () => {
    const env = await make();
    const rows = [await env.put(1), await env.put(2), await env.put(4)];
    env.space.blobsFor(AGENT).remove(rows[2].blobPath);
    const planned = await env.ready();
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true);
    const text = JSON.stringify(read(env));
    assert.ok(!text.includes(env.base), "no path");
    for (const row of rows) assert.ok(!text.includes(row.id), "no row id");
    assert.ok(!/blobs?\/|\.lance|\.json/.test(text));
    const status = read(env);
    assert.deepEqual(status.latest.discardPreview.stranded, { blob_missing: 1, too_large: 0, no_decoder: 0, blob_changed: 0, rejected: 0, modality_unsupported: 0, embed_failed: 0 });
    assert.equal(status.register.retained[0].strandedRows, 1);
    assert.equal(status.register.present, true);
    assert.equal(status.register.sealed, true);
  });

  it("T-V4: the capability flags follow the state", async () => {
    const env = await make();
    await env.put(1);
    await env.put(2);
    assert.equal(read(env).latest.can.plan, true);
    const planned = await env.plan();
    let can = read(env).latest.can;
    assert.deepEqual([can.plan, can.run, can.cancel, can.switch], [false, true, true, false]);
    await env.run(planned);
    can = read(env).latest.can;
    assert.deepEqual([can.catchup, can.switch, can.cancel, can.run], [true, true, true, false]);
    assert.equal(read(env).latest.state, "ready_to_switch");
    await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    can = read(env).latest.can;
    assert.equal(can.switchback, true);
    assert.equal(can.discardPrevious, true);
    assert.equal(can.switch, false);
    assert.equal(can.plan, false, "a restart is needed before the next plan");
    await env.restart();
    can = read(env).latest.can;
    assert.deepEqual([can.plan, can.rollback], [true, true]);
    await env.runtime.switchback({ id: planned.id, acknowledgeLostWrites: true });
    await env.restart();
    can = read(env).latest.can;
    assert.deepEqual([can.discardRolledBack, can.switchback, can.discardPrevious, can.discardHolder], [true, false, false, false]);
    const second = await env.ready("media-new");
    await env.runtime.cancel({ id: second.id });
    can = read(env).latest.can;
    assert.equal(can.discardTarget, true);
  });

  it("N55-B-2: a paused copy and one a restart cut off can be resumed; only a job of this process counts as active", async () => {
    const env = await buildEnv({ driverLimits: { localBatchSize: 1, remoteBatchSize: 1 } });
    envs.push(env);
    for (let n = 1; n <= 4; n += 1) await env.put(n);
    const planned = await env.plan();
    // Hold the second medium in the provider: the job is in the middle of a pass then.
    const embed = env.provider.embedMedia;
    let reached;
    let release;
    const inside = new Promise((resolve) => { reached = resolve; });
    const open = new Promise((resolve) => { release = resolve; });
    env.provider.embedMedia = async (input) => { if (env.calls.length === 1) { reached(); await open; } return embed(input); };
    const status = () => {
      const { progress, can } = read(env, { runningId: env.runtime.runningId?.() }).latest;
      return { active: progress.active, run: can.run, pause: can.pause };
    };
    await env.runtime.run({ id: planned.id, token: planned.token });
    await inside;
    assert.deepEqual(status(), { active: true, run: false, pause: true });
    const pausing = env.runtime.pause({ id: planned.id });
    release();
    await pausing;
    await env.runtime.whenIdle();
    const record = createMigrationStateStore({ stateRoot: join(env.base, "_media-reembedding", "media-space") });
    assert.equal(record.get(planned.id).receipts.copy.passActive, true, "the pass stays open for the resume");
    assert.deepEqual(status(), { active: false, run: true, pause: false });
    await env.restart();
    assert.deepEqual(status(), { active: false, run: true, pause: false });
    // A process that died behind the freeze leaves `validating`: the driver continues that as well.
    const current = record.get(planned.id);
    await record.transition(planned.id, "running", "validating", { expectedRevision: current.revision, patch: {} });
    assert.deepEqual(status(), { active: false, run: true, pause: false });
    await env.runtime.run({ id: planned.id, token: await env.runToken(planned.id) });
    await env.runtime.whenIdle();
    assert.equal(read(env).latest.state, "ready_to_switch");
  });

  it("N55-B-2: the admin status asks for the running job", async () => {
    const env = await make();
    await env.put(1);
    const planned = await env.plan();
    const admin = createMediaAdmin({ baseDbPath: env.base, liveConfig: () => ({ enabled: true }), writer: null, reembedRunningId: async () => planned.id });
    assert.equal((await admin.status()).reembed.latest.can.run, false, "the job starts already");
  });

  it("the status method of the admin carries the block only for an enabled space and imports nothing otherwise", async () => {
    const env = await make();
    const base = { baseDbPath: env.base, restartRequired: async () => false, reembedTargets: async () => ["media-new"], builtEpoch: () => 0, sealed: () => false };
    const off = createMediaAdmin({ ...base, liveConfig: () => ({ enabled: false }), writer: null });
    assert.equal((await off.status()).reembed, undefined);
    const on = createMediaAdmin({ ...base, liveConfig: () => ({ enabled: true }), writer: null });
    const answer = await on.status();
    assert.equal(answer.reembed.configured, true);
    assert.deepEqual(answer.reembed.targets, ["media-new"]);
  });
});
