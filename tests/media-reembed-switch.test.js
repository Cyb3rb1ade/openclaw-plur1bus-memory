/**
 * Switching a media generation (B1-13b, design media-switch-design.md sections 2 and 4.5): `lib/media/reembed-switch.js`.
 * Real Lance backend, copy driver and state store, a fake media provider, temp directories only.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { AGENT, buildEnv, JPEG, outcome, sha, vec } from "./helpers/media-switch-env.js";
import { readRegister, writeRegister } from "../lib/media/generation-register.js";
import { scanFilesForNeedles } from "../lib/media/delete.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { foundItself, mediaIdentityFromFingerprint } from "../lib/media/reembed.js";
import { fingerprintForProfile } from "../lib/local-inference/profiles.js";
import { NEW, OLD } from "./helpers/media-switch-env.js";
import { MEDIA_VECTOR_DIM, buildMediaEntry } from "../engine/store/media-db.js";
import { readdirSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { readReembedStatus } from "../lib/media/reembed-status.js";
import { recordDeletedSincePlan, readDeletedSincePlan, readRemovedSincePlan } from "../lib/media/deleted-since-plan.js";

describe("media switch", () => {
  const envs = [];
  after(async () => { for (const env of envs) await env.cleanup(); });
  const make = async (options) => { const env = await buildEnv(options); envs.push(env); return env; };

  async function seeded(options) {
    const env = await make(options);
    env.rows = { ok1: await env.put(1), ok2: await env.put(2), wav: await env.putWav(3), gone: await env.put(4), big: await env.putBig(5) };
    env.space.blobsFor(AGENT).remove(env.rows.gone.blobPath);
    return env;
  }

  it("T-S1: switches a ready migration, writes the register, seals the store and leaves the rows that stay behind in the old room", async () => {
    const env = await seeded();
    const planned = await env.ready();
    const token = await env.runToken(planned.id);
    const out = await env.runtime.switch({ id: planned.id, token });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.code, "reembed_switched");
    assert.equal(out.restartRequired, true);
    assert.equal(out.state, "completed");
    const reg = readRegister({ baseDbPath: env.base });
    assert.equal(reg.epoch, 1);
    assert.equal(reg.active.generation, `generation-${planned.id}`);
    assert.equal(reg.retained.length, 1);
    assert.equal(reg.retained[0].role, "previous");
    assert.equal(reg.retained[0].generation, "generation-active");
    assert.equal(reg.retained[0].strandedRows, 2);
    assert.deepEqual(env.sealed, ["switch"]);
    assert.equal(env.space.store.sealed(), true);
    await assert.rejects(env.space.writeMedium(AGENT, { row: { sourceMessageId: "m", index: 0, mediaSha256: "f".repeat(64), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm", vector: [], mime: "image/jpeg" } }), /sealed|migration_switching/);
    // The gate was held for the freeze only and released; the worker was paused for the whole switch.
    assert.equal(env.gate.status().active, false);
    // A restart applies the new generation: the moved rows are in it, the ones that stay behind are not.
    await env.restart();
    assert.ok(await env.row(env.rows.ok1.id));
    assert.ok(await env.row(env.rows.wav.id));
    assert.equal(await env.row(env.rows.gone.id), null);
    assert.equal(await env.row(env.rows.big.id), null);
    const stranded = JSON.parse(readFileSync(join(env.base, "_media-reembedding", "media-space", "stranded", `${planned.id}.json`), "utf8"));
    assert.deepEqual(stranded.rows.map((row) => row.state).sort(), ["blob_missing", "too_large"]);
  });

  const stateRoot = (env) => join(env.base, "_media-reembedding", "media-space");
  const walk = (dir, acc = []) => {
    if (!existsSync(dir)) return acc;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) walk(path, acc); else acc.push(path);
    }
    return acc;
  };

  it("T-S3: rows that arrive between the copy and the switch come over through the delta", async () => {
    const env = await seeded();
    const planned = await env.ready();
    const late = [await env.put(11), await env.put(12), await env.put(13)];
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    for (const row of late) assert.ok(await env.row(row.id), "a late row is in the new generation");
  });

  it("N66-C-6: a copy that turns out damaged ends the migration instead of asking for another try", async () => {
    const env = await seeded();
    const planned = await env.ready();
    await env.put(11);
    const data = join(stateRoot(env), "generations", `generation-${planned.id}`, AGENT, "memories.lance", "data");
    for (const file of readdirSync(data)) writeFileSync(join(data, file), "garbage");
    await env.restart();
    const out = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.deepEqual([out.code, out.retryable ?? false], ["target_damaged", false]);
    const { migration } = await env.runtime.status({ id: planned.id });
    assert.equal(migration.state, "failed", JSON.stringify(migration.error));
    assert.equal(env.gate.status().active, false);
  });

  it("T-S4/T-S19: a row deleted after the plan is gone from the new generation, also from its data files", async () => {
    const env = await seeded();
    const planned = await env.ready();
    const del = await env.life.deleteMedia({ agentId: AGENT, ids: [env.rows.ok1.id], archiveDir: env.archive, workspaceDir: env.workspace });
    assert.equal(del.ok, true, JSON.stringify(del));
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    assert.equal(await env.row(env.rows.ok1.id), null);
    const dir = join(stateRoot(env), "generations", `generation-${planned.id}`, AGENT, "memories.lance");
    const found = scanFilesForNeedles(walk(join(dir, "data")), [{ key: "id:x", bytes: Buffer.from(env.rows.ok1.id) }]);
    assert.equal(found.size, 0, "no data file of the new generation holds the deleted id");
  });

  it("T-S5: a delta over the limit is refused (retryable); catchup pulls it in and the switch follows", async () => {
    const env = await seeded();
    const planned = await env.ready();
    for (let n = 20; n < 30; n += 1) await env.put(n);
    const refused = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "catchup_too_large");
    assert.equal(refused.retryable, true);
    assert.equal(env.gate.status().active, false, "the gate is released");
    assert.equal((await env.runtime.status({ id: planned.id })).migration.state, "ready_to_switch");
    const started = await env.runtime.catchup({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(started.code, "reembed_catchup_started");
    await env.runtime.whenIdle();
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
  });

  it("T-S6: a table that appeared after the plan is table_set_changed before the gate; the driver itself fails such a pass", async () => {
    const env = await seeded();
    const planned = await env.ready();
    await env.space.writeMedium("heisenberg", { blob: { bytes: JPEG(50), ext: "jpg" }, row: { sourceMessageId: "msg-50", index: 0, mediaSha256: sha(50), modality: "image", sessionKey: "agent:heisenberg:telegram:direct:1", origin: "dm", vector: vec(50), mime: "image/jpeg" } });
    const out = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(out.code, "table_set_changed");
    assert.equal(env.gate.status().active, false);
    assert.ok(env.events.at(-1).startsWith("resume"), "the worker is released");
    // The driver: a catch-up pass over the changed table set fails the record with a permanent code.
    await env.runtime.catchup({ id: planned.id, token: await env.runToken(planned.id) });
    await env.runtime.whenIdle();
    const status = (await env.runtime.status({ id: planned.id })).migration;
    assert.equal(status.state, "failed");
    assert.equal(status.error.code, "source_table_set_changed");
  });

  it("T-S7: the list of rows that stay behind is complete beyond the 200 of the report", async () => {
    const env = await make();
    await env.put(1);
    await env.put(2);
    const entries = [];
    for (let n = 100; n < 310; n += 1) {
      entries.push(buildMediaEntry({
        agentId: AGENT, sourceMessageId: `msg-${n}`, index: 0, mediaSha256: sha(n), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm",
        vector: vec(n), mime: "image/jpeg", blobState: "too_large",
      }));
    }
    await env.space.store.withWriteDb(AGENT, async (db) => { await db.init(); await db.table.add(entries); });
    const planned = await env.ready();
    assert.equal(planned.report.stayBehind.too_large.ids.length, 200);
    assert.equal(planned.report.stayBehind.too_large.truncated, true);
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    const file = JSON.parse(readFileSync(join(stateRoot(env), "stranded", `${planned.id}.json`), "utf8"));
    assert.equal(file.rows.length, 210);
    assert.equal(readRegister({ baseDbPath: env.base }).retained[0].strandedRows, 210);
  });

  it("T-S8/T-S9: an unreachable target provider or a failing canary refuses before the gate and releases the worker", async () => {
    const env = await seeded({ canary: async () => false });
    const planned = await env.ready();
    assert.equal((await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }))).code, "canary_failed");
    const original = env.provider.embedText;
    env.provider.embedText = async () => ({ ok: false, code: "transport" });
    assert.equal((await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }))).code, "target_unavailable");
    env.provider.embedText = original;
    assert.equal(env.gate.status().active, false);
    assert.equal(env.events.filter((event) => event.startsWith("pause")).length, env.events.filter((event) => event.startsWith("resume")).length);
    assert.equal(readRegister({ baseDbPath: env.base }).present, false, "no register was written");
  });

  it("T-S10: the identity of the target manifest is checked under the gate", async () => {
    const env = await seeded();
    const planned = await env.ready();
    const path = join(stateRoot(env), "generations", `generation-${planned.id}`, "generation.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.identity = { ...manifest.identity, model: "tampered" };
    writeFileSync(path, JSON.stringify(manifest));
    const out = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(out.ok, false);
    assert.ok(["identity_mismatch", "validation_failed", "failed"].includes(out.code), out.code);
    assert.equal(readRegister({ baseDbPath: env.base }).present, false);
    assert.equal(env.gate.status().active, false);
  });

  it("T-S11: a token of the wrong form or of another plan is invalid, and a re-issued run token works", async () => {
    const env = await seeded();
    const planned = await env.ready();
    assert.equal((await outcome(env.runtime.switch({ id: planned.id, token: "nope" }))).code, "invalid_token");
    const fresh = await env.runToken(planned.id);
    assert.equal((await outcome(env.runtime.switch({ id: planned.id, token: planned.token }))).code, "invalid_token", "the earlier token was replaced by the re-issue");
    const discardToken = (await outcome(env.runtime.token({ id: planned.id, for: "discard-previous" })));
    assert.equal(discardToken.code, "discard_not_allowed", "a discard token is only issued where a discard is possible");
    assert.equal((await env.runtime.switch({ id: planned.id, token: fresh })).ok, true);
  });

  it("T-S12: a busy text gate is a retryable gate_busy and a later switch works", async () => {
    const env = await seeded();
    const planned = await env.ready();
    await env.gate.enter({ reason: "reembedding_switch", migrationId: "text-migration" });
    const busy = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(busy.code, "gate_busy");
    assert.equal(busy.retryable, true);
    await env.gate.exit({ reason: "reembedding_switch", migrationId: "text-migration" });
    assert.equal((await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) })).ok, true);
  });

  it("T-S12b: a native write still running behind the shared gate is a retryable gate_busy", async () => {
    const env = await seeded();
    const planned = await env.ready();
    const token = await env.runToken(planned.id);
    const write = Promise.withResolvers();
    env.gate.assertWritable.trackWrite(write.promise);
    env.gateWaitMs = 1;
    const busy = await outcome(env.runtime.switch({ id: planned.id, token }));
    env.gateWaitMs = 0;
    assert.equal(busy.code, "gate_busy");
    assert.equal(busy.retryable, true);
    write.resolve();
    assert.equal((await env.runtime.switch({ id: planned.id, token })).ok, true);
  });

  it("T-S18: recovery decides a switch a crash left undecided (register written, record still switching) and one whose register was never written", async () => {
    // Crash after the register write: the recovery probes the target and completes the record.
    const env = await seeded();
    const planned = await env.ready();
    const store = createMigrationStateStore({ stateRoot: stateRoot(env) });
    await store.transition(planned.id, "ready_to_switch", "switching", { expectedRevision: store.get(planned.id).revision });
    const record = store.get(planned.id);
    const entry = (side) => ({ generation: side.generation, fingerprintId: embeddingFingerprintId(side.fingerprint), fingerprint: side.fingerprint, identityId: identityId(mediaIdentityFromFingerprint(side.fingerprint)), dimensions: MEDIA_VECTOR_DIM });
    writeRegister({ baseDbPath: env.base, expectedEpoch: 0, active: { ...entry(record.target), migrationId: planned.id, since: 1 }, retained: [{ ...entry(record.source), role: "previous", strandedRows: 0, discardPending: false, discarding: false }] });
    await env.restart();
    assert.equal((await env.space.store.getRow(AGENT, env.rows.ok1.id).catch((error) => error.code)), "media_register_unresolved");
    const recovered = await env.runtime.recover();
    assert.equal(recovered.state, "completed");
    assert.ok(await env.row(env.rows.ok1.id));
    // Crash before the register write: the record ends failed and the old room stays.
    const env2 = await seeded();
    const planned2 = await env2.ready();
    const store2 = createMigrationStateStore({ stateRoot: stateRoot(env2) });
    await store2.transition(planned2.id, "ready_to_switch", "switching", { expectedRevision: store2.get(planned2.id).revision });
    await env2.restart();
    const recovered2 = await env2.runtime.recover();
    assert.equal(recovered2.state, "failed");
    assert.ok(await env2.row(env2.rows.ok1.id));
  });

  it("N58-C-1: the same picture sent several times has one vector, and copy, switch and recovery accept it", async () => {
    const same = async () => {
      const env = await make();
      env.provider.embedMedia = async () => ({ ok: true, vector: vec(7) });
      for (let n = 1; n <= 4; n++) await env.put(n, JPEG(1), "jpg", { mediaSha256: sha(1) });
      return { env, planned: await env.ready() };
    };
    const { env, planned } = await same();
    const switched = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(switched.ok, true, JSON.stringify(switched));

    const { env: crashed, planned: undecided } = await same();
    const store = createMigrationStateStore({ stateRoot: stateRoot(crashed) });
    const record = await store.transition(undecided.id, "ready_to_switch", "switching", { expectedRevision: store.get(undecided.id).revision });
    const entry = (side) => ({ generation: side.generation, fingerprintId: embeddingFingerprintId(side.fingerprint), fingerprint: side.fingerprint, identityId: identityId(mediaIdentityFromFingerprint(side.fingerprint)), dimensions: MEDIA_VECTOR_DIM });
    writeRegister({ baseDbPath: crashed.base, expectedEpoch: 0, active: { ...entry(record.target), migrationId: undecided.id, since: 1 }, retained: [{ ...entry(record.source), role: "previous", strandedRows: 0, discardPending: false, discarding: false }] });
    await crashed.restart();
    assert.equal((await crashed.runtime.recover()).state, "completed");
  });

  it("N58-C-1: another row with another vector is still a failed self search", () => {
    const row = { id: "a", vector: [0.1, 0.2] };
    assert.equal(foundItself({ id: "b", vector: Float32Array.from([1, 2]) }, { id: "a", vector: [1, 2] }), true);
    assert.equal(foundItself({ id: "a", vector: [9, 9] }, row), true);
    for (const hit of [undefined, { id: "b", vector: [0.1, 0.3] }, { id: "b", vector: [0.1] }, { id: "b" }]) assert.equal(foundItself(hit, row), false);
    assert.equal(foundItself({ id: "b" }, { id: "a" }), false);
  });

  it("N55-B-4: a row that was missing from the target for a while and stands in the live room again does not block the switch", async () => {
    const env = await make();
    const row = await env.put(1);
    await env.put(2);
    const lost = await env.put(3);
    const planned = await env.ready();
    const file = join(env.space.blobsFor(AGENT).agentRoot, row.blobPath);
    const bytes = readFileSync(file);
    const catchup = async () => {
      await env.runtime.catchup({ id: planned.id, token: await env.runToken(planned.id) });
      await env.runtime.whenIdle();
    };
    unlinkSync(file);
    env.space.blobsFor(AGENT).remove(lost.blobPath);
    await env.restart();
    await catchup();
    assert.deepEqual(readRemovedSincePlan({ baseDbPath: env.base, migrationId: planned.id }), { ids: [], left: [row.id, lost.id].sort() }, "the delta took both out of the target, neither was deleted");
    writeFileSync(file, bytes);
    await env.restart();
    await catchup();
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.code, "reembed_switched", JSON.stringify(out));
    await env.restart();
    assert.ok(await env.row(row.id));
    const data = join(stateRoot(env), "generations", `generation-${planned.id}`, AGENT, "memories.lance", "data");
    assert.equal(scanFilesForNeedles(walk(data), [{ key: "id:x", bytes: Buffer.from(lost.id) }]).size, 0, "the row that stays behind leaves no residue in the target");
  });

  const statusOf = (env) => readReembedStatus({
    baseDbPath: env.base, builtEpoch: env.space.builtEpoch(), builtRoom: env.space.builtRoom(), sealed: env.space.sealed(), targets: ["media-old", "media-new"],
  });

  it("T-S17: restartRequired follows the epoch the store was built with: true after the commit until a new build, also for a reload in the middle of the recovery", async () => {
    const env = await seeded();
    assert.equal(statusOf(env).latest.can.plan, true, "nothing moved yet");
    const planned = await env.ready();
    assert.equal((await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) })).restartRequired, true);
    // Before the restart: sealed store, the register is past the epoch it was built with.
    assert.equal(env.space.sealed(), true);
    assert.equal(env.space.builtEpoch(), 0);
    assert.equal(readRegister({ baseDbPath: env.base }).epoch, 1);
    let can = statusOf(env).latest.can;
    assert.deepEqual([can.plan, can.rollback], [false, false], "the status still asks for the restart");
    // A reload builds the store from the register again: the flag falls without a process restart.
    await env.restart();
    assert.ok(await env.row(env.rows.ok1.id), "the first access pins the register");
    assert.equal(env.space.sealed(), false);
    assert.equal(env.space.builtEpoch(), 1);
    can = statusOf(env).latest.can;
    assert.deepEqual([can.plan, can.rollback], [true, true], "built with the committed epoch: no restart needed");
    // A store built before the register moved (no seal, an external write) needs the build too.
    const env2 = await seeded();
    const planned2 = await env2.ready();
    const store = createMigrationStateStore({ stateRoot: stateRoot(env2) });
    await store.transition(planned2.id, "ready_to_switch", "switching", { expectedRevision: store.get(planned2.id).revision });
    const record = store.get(planned2.id);
    const entry = (side) => ({ generation: side.generation, fingerprintId: embeddingFingerprintId(side.fingerprint), fingerprint: side.fingerprint, identityId: identityId(mediaIdentityFromFingerprint(side.fingerprint)), dimensions: MEDIA_VECTOR_DIM });
    writeRegister({ baseDbPath: env2.base, expectedEpoch: 0, active: { ...entry(record.target), migrationId: planned2.id, since: 1 }, retained: [{ ...entry(record.source), role: "previous", strandedRows: 0, discardPending: false, discarding: false }] });
    assert.equal(statusOf(env2).latest.can.plan, false, "the live store was built before the register moved");
    // Reload in the middle of the recovery: the new store reads the register and the recovery then decides the record.
    await env2.restart();
    assert.equal(statusOf(env2).latest.can.plan, false, "an undecided record still blocks");
    assert.equal((await env2.runtime.recover()).state, "completed");
    assert.ok(await env2.row(env2.rows.ok1.id));
    assert.equal(env2.space.builtEpoch(), 1);
    assert.equal(statusOf(env2).latest.can.plan, true, "decided, and built with the committed epoch");
  });

  it("T-S2 (before `switching`): a crash while the record is ready_to_switch leaves the state and the old room; recovery has nothing to decide", async () => {
    const env = await seeded();
    const planned = await env.ready();
    await env.restart();
    assert.deepEqual(await env.runtime.recover(), { ok: true, recovered: false });
    assert.equal((await env.runtime.status({ id: planned.id })).migration.state, "ready_to_switch");
    assert.equal(readRegister({ baseDbPath: env.base }).present, false, "no register was written");
    assert.ok(await env.row(env.rows.ok1.id), "the old room still answers");
    assert.equal(statusOf(env).latest.can.switch, true);
    // The switch is still possible afterwards.
    assert.equal((await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) })).ok, true);
  });

  it("N56-C-2: a delete refused by the maintenance of another migration does not block the switch afterwards", async () => {
    const env = await seeded();
    const planned = await env.ready();
    await env.gate.enter({ reason: "test", migrationId: "other", timeoutMs: 1000 });
    const failed = await env.life.deleteMedia({ agentId: AGENT, ids: [env.rows.ok1.id], archiveDir: env.archive, workspaceDir: env.workspace });
    await env.gate.exit({ reason: "test", migrationId: "other" });
    assert.deepEqual([failed.results[0].reason, failed.results[0].changed], ["rewrite_failed", false]);
    const out = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    assert.ok(await env.row(env.rows.ok1.id), "the medium that was not deleted came along");
  });

  it("T-S20: a crash between the write-ahead entry and the removal (id listed, row still there) refuses the switch with row_count; the retried delete completes and the switch then works", async () => {
    const env = await seeded();
    const planned = await env.ready();
    // The crash: the id is on the list, the row was never removed.
    recordDeletedSincePlan({ baseDbPath: env.base, ids: [env.rows.ok1.id] });
    assert.deepEqual(readDeletedSincePlan({ baseDbPath: env.base, migrationId: planned.id }), [env.rows.ok1.id]);
    const refused = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "validation_failed");
    assert.equal(refused.reason, "row_count");
    assert.equal(readRegister({ baseDbPath: env.base }).present, false, "nothing was switched");
    assert.equal(env.gate.status().active, false);
    assert.ok(await env.row(env.rows.ok1.id), "the row is still in the old room");
    // The delete is repeated (housekeeping or the caller): it finds the row and removes it everywhere.
    const again = await env.life.deleteMedia({ agentId: AGENT, ids: [env.rows.ok1.id], archiveDir: env.archive, workspaceDir: env.workspace });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.results[0].state, "deleted");
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    assert.equal(await env.row(env.rows.ok1.id), null);
    const dir = join(stateRoot(env), "generations", `generation-${planned.id}`, AGENT, "memories.lance");
    const found = scanFilesForNeedles(walk(join(dir, "data")), [{ key: "id:x", bytes: Buffer.from(env.rows.ok1.id) }]);
    assert.equal(found.size, 0, "no data file of the new generation holds it");
    assert.ok(await env.row(env.rows.ok2.id));
  });

  it("T-S5: a catch-up that takes longer than the freeze limit (120 s) is catchup_timeout (retryable), the gate is released and the record stays ready_to_switch", async () => {
    let jump = 0;
    const env = await seeded({ monotonicNow: () => performance.now() + jump });
    assert.equal((await import("../lib/media/reembed.js")).MEDIA_REEMBEDDING_DRIVER_LIMITS.freezeMaxMs, 120_000);
    const planned = await env.ready();
    for (let n = 40; n < 43; n += 1) await env.put(n);
    // The clock moves past the limit while the catch-up pulls the three late rows in.
    const real = env.provider.embedMedia;
    env.provider.embedMedia = async (input) => { jump += 130_000; return real(input); };
    jump += 130_000;
    const out = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(out.ok, false);
    assert.equal(out.code, "catchup_timeout", JSON.stringify(out));
    assert.equal(out.retryable, true);
    assert.equal(env.gate.status().active, false);
    assert.equal((await env.runtime.status({ id: planned.id })).migration.state, "ready_to_switch");
    assert.equal(readRegister({ baseDbPath: env.base }).present, false);
    env.provider.embedMedia = real;
  });

  it("T-S11: the run token of the plan triggers a switch (design 5.5) and works once", async () => {
    const env = await seeded();
    const planned = await env.ready();
    const token = await env.runToken(planned.id);
    assert.equal((await env.runtime.switch({ id: planned.id, token })).code, "reembed_switched");
    assert.equal((await outcome(env.runtime.switch({ id: planned.id, token }))).ok, false, "a second use is refused");
  });

  it("T-S21: a second switch before the restart is refused", async () => {
    const env = await seeded();
    const first = await env.ready();
    assert.equal((await env.runtime.switch({ id: first.id, token: await env.runToken(first.id) })).ok, true);
    // the next plan already needs the restart: the source of a plan is the live room
    const second = await outcome(env.runtime.switch({ id: first.id, token: await env.runToken(first.id).catch(() => "x") }));
    assert.equal(second.code, "switch_pending_restart");
    // plan, run and catchup need the restart too
    assert.equal((await outcome(env.runtime.plan({ profile: "media-old" }))).code, "switch_pending_restart");
    assert.equal((await outcome(env.runtime.catchup({ id: first.id, token: "x" }))).code, "switch_pending_restart");
    assert.equal((await outcome(env.runtime.run({ id: first.id, token: "x" }))).code, "switch_pending_restart");
  });

  it("8.2: after the switch and the restart the active generation is the source of a plan: the profile it holds is same_space, the old one plans a counter migration", async () => {
    const env = await seeded();
    const planned = await env.ready();
    assert.equal((await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) })).ok, true);
    await env.restart();
    assert.equal((await outcome(env.runtime.plan({ profile: "media-new" }))).code, "same_space", "the new profile is the active one");
    const back = await outcome(env.runtime.plan({ profile: "media-old" }));
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal(back.sourceGeneration ?? `generation-${planned.id}`, `generation-${planned.id}`);
  });

  it("T-S22: a source without a movable row cannot be planned, and one that lost its last movable row after the plan is validation_failed (no_probe_rows)", async () => {
    const empty = await make();
    await empty.putBig(1);
    assert.equal((await outcome(empty.runtime.plan({ profile: "media-new" }))).code, "plan_refused");
    const env = await make();
    const only = await env.put(1);
    const planned = await env.ready();
    const del = await env.life.deleteMedia({ agentId: AGENT, ids: [only.id], archiveDir: env.archive, workspaceDir: env.workspace });
    assert.equal(del.ok, true);
    const out = await outcome(env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) }));
    assert.equal(out.ok, false);
    assert.equal(out.code, "validation_failed");
    assert.equal(out.reason, "no_probe_rows");
    assert.equal(readRegister({ baseDbPath: env.base }).present, false);
  });

  it("open point: the status of a completed record after a restart still reports its copy progress (no live driver needed)", async () => {
    const env = await seeded();
    const planned = await env.ready();
    assert.equal((await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) })).ok, true);
    await env.restart();
    const status = (await env.runtime.status({ id: planned.id })).migration;
    assert.equal(status.state, "completed");
    assert.equal(status.active, false);
    assert.equal(status.progress.percent, 100);
  });

  it("open point: a scrub of a target is serialised against a hard delete of the same agent", async () => {
    const env = await seeded();
    const planned = await env.ready();
    const target = env.space.store.views({ includeTargets: true }).find((view) => view.role === "target");
    assert.ok(target, "the open target is a delete view");
    const [scrubbed, deleted] = await Promise.all([
      env.life.scrubView({ view: target, agentId: AGENT, ids: [env.rows.ok2.id], scratchDir: join(stateRoot(env), "scrub") }),
      env.life.deleteMedia({ agentId: AGENT, ids: [env.rows.ok1.id], archiveDir: env.archive, workspaceDir: env.workspace }),
    ]);
    assert.equal(scrubbed.ok, true, JSON.stringify(scrubbed));
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(await env.row(env.rows.ok1.id), null);
    assert.ok(planned.id);
  });
});
