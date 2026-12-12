/**
 * Switching back and the counter migration of a media generation (B1-13b, design 3): `switchbackPreview`, `switchback`, `rollback`.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { AGENT, buildEnv, JPEG, outcome } from "./helpers/media-switch-env.js";
import { readRegister } from "../lib/media/generation-register.js";

describe("media switch back and counter migration", () => {
  const envs = [];
  after(async () => { for (const env of envs) await env.cleanup(); });

  /** A switched room, restarted: rows ok1, ok2 moved, `gone` stays behind in the old room. A new medium (n=9) is captured after the restart. */
  async function switched({ withNew = true } = {}) {
    const env = await buildEnv();
    envs.push(env);
    env.rows = { ok1: await env.put(1), ok2: await env.put(2), gone: await env.put(4) };
    env.space.blobsFor(AGENT).remove(env.rows.gone.blobPath);
    env.planned = await env.ready();
    const out = await env.runtime.switch({ id: env.planned.id, token: await env.runToken(env.planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    if (withNew) env.rows.fresh = await env.put(9, JPEG(9), "jpg", { fingerprintId: "new-fingerprint" });
    return env;
  }

  it("T-B1: the preview counts the rows only the newer generation holds and changes no state", async () => {
    const env = await switched();
    const before = (await env.runtime.status({ id: env.planned.id })).migration.state;
    const out = await env.runtime.switchbackPreview({ id: env.planned.id });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(out.lostRows, { image: 1, audio: 0 });
    assert.equal(out.changedRows, 0);
    assert.equal((await env.runtime.status({ id: env.planned.id })).migration.state, before);
    assert.equal(readRegister({ baseDbPath: env.base }).epoch, 1);
  });

  it("T-B2/T-B3/T-B6: without the acknowledgement it refuses with the numbers; with it the record ends rolled_back, the room is the old one again and the stranded row is searchable", async () => {
    const env = await switched();
    const refused = await outcome(env.runtime.switchback({ id: env.planned.id }));
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "rollback_requires_acknowledgement");
    assert.deepEqual(refused.lostRows, { image: 1, audio: 0 });
    const out = await env.runtime.switchback({ id: env.planned.id, acknowledgeLostWrites: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.code, "reembed_rolled_back");
    assert.equal(out.state, "rolled_back");
    const reg = readRegister({ baseDbPath: env.base });
    assert.equal(reg.active.generation, "generation-active");
    assert.deepEqual(reg.retained.map((entry) => [entry.role, entry.generation]), [["rolledBack", `generation-${env.planned.id}`]]);
    await env.restart();
    assert.ok(await env.row(env.rows.gone.id), "the row that stayed behind is part of the live room again");
    assert.equal(await env.row(env.rows.fresh.id), null, "the new row stays in the rolled-back generation");
    // A second switch back is not allowed any more (not completed).
    assert.equal((await outcome(env.runtime.switchback({ id: env.planned.id, acknowledgeLostWrites: true }))).code, "rollback_not_allowed");
  });

  it("T-B3: refused while the target is not the live generation, and for a record that is not completed", async () => {
    const env = await buildEnv();
    envs.push(env);
    await env.put(1);
    const planned = await env.ready();
    assert.equal((await outcome(env.runtime.switchbackPreview({ id: planned.id }))).code, "rollback_not_allowed");
  });

  it("T-B4: the previous generation is gone: rollback_generation_missing", async () => {
    const env = await switched({ withNew: false });
    const { rmSync } = await import("node:fs");
    rmSync(join(env.base, "_media", AGENT, "memories.lance"), { recursive: true, force: true });
    assert.equal((await outcome(env.runtime.switchbackPreview({ id: env.planned.id }))).code, "rollback_generation_missing");
  });

  it("T-B5/T-B11: a medium deleted after the switch is gone from both generations and does not come back, and a delete after the way back reaches the rolled-back generation", async () => {
    const env = await switched();
    const del = await env.life.deleteMedia({ agentId: AGENT, ids: [env.rows.ok1.id], archiveDir: env.archive, workspaceDir: env.workspace });
    assert.equal(del.ok, true, JSON.stringify(del));
    assert.equal(await env.row(env.rows.ok1.id), null);
    const old = env.space.store.views().find((view) => view.role === "previous");
    assert.equal(await old.getRow(AGENT, env.rows.ok1.id), null, "the previous generation holds no copy");
    const back = await env.runtime.switchback({ id: env.planned.id, acknowledgeLostWrites: true });
    assert.equal(back.ok, true, JSON.stringify(back));
    await env.restart();
    assert.equal(await env.row(env.rows.ok1.id), null, "it does not come back with the old room");
    // after the way back: the fresh row lives in the rolled-back generation only; a hard delete reaches it
    const del2 = await env.life.deleteMedia({ agentId: AGENT, ids: [env.rows.fresh.id], archiveDir: env.archive, workspaceDir: env.workspace });
    assert.equal(del2.ok, true, JSON.stringify(del2));
    const rolled = env.space.store.views().find((view) => view.role === "rolledBack");
    assert.equal(await rolled.getRow(AGENT, env.rows.fresh.id), null);
  });

  it("T-B7: a later unfinished migration that uses the live generation as its source blocks the way back", async () => {
    const env = await switched({ withNew: false });
    await env.plan("media-old");
    assert.equal((await outcome(env.runtime.switchbackPreview({ id: env.planned.id }))).code, "rollback_blocked_by_migration");
  });

  it("T-B8: the counter migration copies every row, including those made since the switch (lossless)", async () => {
    const env = await switched();
    const reverse = await env.runtime.rollback({ id: env.planned.id });
    assert.equal(reverse.ok, true, JSON.stringify(reverse));
    assert.equal(reverse.code, "reembed_rollback_planned");
    assert.equal(reverse.reverseOf, env.planned.id);
    await env.run(reverse);
    const status = await env.runtime.status({ id: reverse.id });
    assert.equal(status.migration.state, "ready_to_switch", JSON.stringify(status.migration.error));
    assert.equal(status.migration.plan.rows.migratable, 3, "ok1, ok2 and the fresh row move back");
  });

  it("T-B9: the same id in both generations is not counted as lost; a changed derived text counts as changed", async () => {
    const env = await switched({ withNew: false });
    // change the text of ok1 in the live (new) generation only
    await env.space.store.withWriteDb(AGENT, async (db) => {
      const row = await db.getById(env.rows.ok1.id);
      await db.delete(row.id);
      await db.store({ ...row, text: "machine description of the picture", summary: "" });
    });
    const out = await env.runtime.switchbackPreview({ id: env.planned.id });
    assert.deepEqual(out.lostRows, { image: 0, audio: 0 });
    assert.equal(out.changedRows, 1);
  });

  it("T-B10: the blobs of the rolled-back generation survive the orphan collection", async () => {
    const env = await switched();
    const back = await env.runtime.switchback({ id: env.planned.id, acknowledgeLostWrites: true });
    assert.equal(back.ok, true);
    await env.restart();
    const removed = await env.life.collectOrphanBlobs({ agentId: AGENT, workspaceDir: env.workspace, graceMs: 0 });
    assert.equal(removed.ok, true);
    assert.ok(existsSync(join(env.space.blobsFor(AGENT).agentRoot, env.rows.fresh.blobPath)), "the blob of the row only the rolled-back generation holds is kept");
  });
});
