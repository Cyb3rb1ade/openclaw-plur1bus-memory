/**
 * Discarding media generations (B1-13b, design 4): targets, the previous generation (with and without the rows that stay behind) and a
 * rolled-back generation. Real Lance backend, state store and register; temp directories only.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { AGENT, buildEnv, JPEG, outcome, sha, vec } from "./helpers/media-switch-env.js";
import { listTargetGenerations, readRegister, writeRegister } from "../lib/media/generation-register.js";
import { readReembedStatus } from "../lib/media/reembed-status.js";
import { createSnapshot, listSnapshots } from "../lib/snapshot/store-snapshot.js";
import { isMediaRowDeleted } from "../lib/media/queue.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { readDeletedSincePlan } from "../lib/media/deleted-since-plan.js";
import { createHash } from "node:crypto";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { mediaIdentityFromFingerprint } from "../lib/media/reembed.js";
import { MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { lstatSync } from "node:fs";

const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.from("webp-body")]);
const auditLines = (env) => {
  const path = join(env.workspace, ".adaptive-learning", "destructive-ops.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
};
const baseAudit = (env) => {
  const path = join(env.base, ".adaptive-learning", "destructive-ops.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
};
const stateRoot = (env) => join(env.base, "_media-reembedding", "media-space");

describe("media discard", () => {
  const envs = [];
  after(async () => { for (const env of envs) await env.cleanup(); });
  const make = async (options) => { const env = await buildEnv(options); envs.push(env); return env; };

  /** A switched and restarted room; `gone` (no copy) and `webp` (no decoder) stay behind in the old room. */
  async function switched() {
    const env = await make();
    env.rows = { ok1: await env.put(1), ok2: await env.put(2), gone: await env.put(4), webp: await env.put(6, WEBP, "webp") };
    env.space.blobsFor(AGENT).remove(env.rows.gone.blobPath);
    env.planned = await env.ready();
    const out = await env.runtime.switch({ id: env.planned.id, token: await env.runToken(env.planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    env.discardToken = async (id = env.planned.id) => (await env.runtime.token({ id, for: "discard-previous" })).token;
    return env;
  }

  it("T-D1/T-D2: a target is discarded only after cancel or failure; its directory, lists and token files go and the record stays", async () => {
    const env = await make();
    await env.put(1);
    const planned = await env.ready();
    assert.equal((await outcome(env.runtime.discard({ id: planned.id }))).code, "discard_requires_cancel");
    const cancelled = await env.runtime.cancel({ id: planned.id });
    assert.equal(cancelled.state, "cancelled");
    const dir = join(stateRoot(env), "generations", `generation-${planned.id}`);
    assert.ok(existsSync(dir));
    assert.ok(existsSync(join(stateRoot(env), "confirmations", `${planned.id}.discard-previous.json`)) === false);
    const out = await env.runtime.discard({ id: planned.id });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.code, "reembed_discarded");
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(join(stateRoot(env), "exclusions", `${planned.id}.json`)), false);
    assert.equal((await env.runtime.status({ id: planned.id })).migration.state, "cancelled", "the record stays as history");
    assert.ok(baseAudit(env).some((entry) => entry.event === "reembedding.generation_discard"), "the audit entry is written");
  });

  it("T-D3: a failing audit refuses the removal", async () => {
    const env = await make();
    await env.put(1);
    const planned = await env.ready();
    await env.runtime.cancel({ id: planned.id });
    writeFileSync(join(env.base, ".adaptive-learning"), "not a directory");
    const out = await outcome(env.runtime.discard({ id: planned.id }));
    assert.equal(out.code, "audit_failed");
    assert.ok(existsSync(join(stateRoot(env), "generations", `generation-${planned.id}`)), "nothing was removed");
  });

  it("T-D4: the live generation is never discarded as a target", async () => {
    const env = await switched();
    assert.equal((await outcome(env.runtime.discard({ id: env.planned.id }))).code, "discard_active_generation");
  });

  it("T-D5: scope previous with rows that stay behind and without the switch is blocked with numbers and deletes nothing", async () => {
    const env = await switched();
    const out = await outcome(env.runtime.discard({ id: env.planned.id, scope: "previous", token: await env.discardToken() }));
    assert.equal(out.ok, false);
    assert.equal(out.code, "discard_blocked_stranded");
    assert.equal(out.stranded, 2);
    assert.equal(out.byState.blob_missing, 1);
    assert.equal(out.byState.no_decoder, 1);
    assert.ok(existsSync(join(env.base, "_media", AGENT, "memories.lance")));
    assert.ok(readRegister({ baseDbPath: env.base }).retained.length === 1);
  });

  it("T-D6/T-D8: with deleteStranded each row goes through the hard delete (archive, blob copy, tombstone, audit) and the old tables go; blobs and foreign files stay", async () => {
    const env = await switched();
    writeFileSync(join(env.base, "_media", AGENT, "keep-me.txt"), "foreign");
    const token = await env.discardToken();
    const out = await env.runtime.discard({ id: env.planned.id, scope: "previous", token, deleteStranded: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.code, "reembed_discarded_previous");
    assert.equal(out.strandedDeleted, 2);
    assert.equal(existsSync(join(env.base, "_media", AGENT, "memories.lance")), false);
    assert.equal(existsSync(join(env.base, "_media", AGENT, "_embedding_identity.lance")), false);
    assert.ok(existsSync(join(env.base, "_media", AGENT, "keep-me.txt")), "unknown files stay");
    assert.ok(existsSync(join(env.base, "_media", AGENT, "blobs")), "the blobs directory stays");
    // the moved rows keep their blob copies
    assert.ok(existsSync(join(env.space.blobsFor(AGENT).agentRoot, env.rows.ok1.blobPath)));
    // archive of the stranded rows, with the blob copy of the webp row
    const archiveFiles = readdirSync(join(env.archive, AGENT, "media"));
    assert.ok(archiveFiles.filter((name) => name.endsWith(".json") && !name.startsWith("rewrite")).length >= 2);
    assert.ok(archiveFiles.some((name) => name.includes(".blob.webp")), "the blob copy is in the archive");
    assert.equal(existsSync(join(env.space.blobsFor(AGENT).agentRoot, env.rows.webp.blobPath)), false, "the webp copy is removed");
    assert.equal(auditLines(env).filter((entry) => entry.event === "media.deleted").length, 2);
    assert.ok(baseAudit(env).some((entry) => entry.event === "media.reembed.previous_discard"));
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 0);
    assert.equal(isMediaRowDeleted(env.base, AGENT, env.rows.webp.id), true, "a tombstone keeps the worker from taking it again");
    // the token works once
    assert.equal((await outcome(env.runtime.discard({ id: env.planned.id, scope: "previous", token, deleteStranded: true }))).alreadyDiscarded, true);
  });

  it("T-D9/T-D14: an aborted discard keeps the old room as a delete view and a second call finishes it; a wrong token refuses", async () => {
    const env = await switched();
    assert.equal((await outcome(env.runtime.discard({ id: env.planned.id, scope: "previous", token: "reemb_v1_".padEnd(52, "x"), deleteStranded: true }))).code, "invalid_token");
    // The workspace of the agent is unknown: the discard stops after the flag was set, nothing is lost.
    env.workspaceMissing = true;
    const first = await outcome(env.runtime.discard({ id: env.planned.id, scope: "previous", token: await env.discardToken(), deleteStranded: true }));
    assert.equal(first.code, "workspace_unknown");
    const held = readRegister({ baseDbPath: env.base }).retained[0];
    assert.equal(held.discardPending, true);
    assert.ok(env.space.store.views().some((view) => view.role === "previous"), "the old room is still a delete view");
    env.workspaceMissing = false;
    const done = await env.runtime.discard({ id: env.planned.id, scope: "previous", token: await env.discardToken(), deleteStranded: true });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 0);
  });

  it("T-D10: rows in the old room that nobody can explain stop the discard", async () => {
    const env = await switched();
    const old = env.space.store.views().find((view) => view.role === "previous");
    await old.withWriteDb(AGENT, async (db) => {
      const row = await db.getById(env.rows.ok1.id);
      await db.store({ ...row, id: "11111111-2222-4333-8444-555555555555" });
    });
    const out = await outcome(env.runtime.discard({ id: env.planned.id, scope: "previous", token: await env.discardToken(), deleteStranded: true }));
    assert.equal(out.code, "previous_has_unexplained_rows");
    assert.ok(existsSync(join(env.base, "_media", AGENT, "memories.lance")));
  });

  it("T-D15: discarding a rolled-back generation asks for the unique rows, archives them first and removes the generation", async () => {
    const env = await switched();
    env.rows.fresh = await env.put(9, JPEG(9), "jpg", { fingerprintId: "new-fingerprint" });
    const back = await env.runtime.switchback({ id: env.planned.id, acknowledgeLostWrites: true });
    assert.equal(back.ok, true, JSON.stringify(back));
    await env.restart();
    const generation = `generation-${env.planned.id}`;
    const preview = readReembedStatus({ baseDbPath: env.base, builtEpoch: env.space.builtEpoch(), builtRoom: env.space.builtRoom(), sealed: env.space.sealed(), targets: [] });
    assert.equal(preview.latest.discardPreview.uniqueRows, 1, "the status names the number before the dialog");
    const blocked = await outcome(env.runtime.discard({ id: env.planned.id, scope: "rolledBack", token: await env.discardToken() }));
    assert.equal(blocked.code, "discard_blocked_unique_rows");
    assert.equal(blocked.uniqueRows, 1);
    assert.ok(existsSync(join(stateRoot(env), "generations", generation)));
    const out = await env.runtime.discard({ id: env.planned.id, scope: "rolledBack", token: await env.discardToken(), confirmUniqueRows: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.uniqueRows, 1);
    assert.equal(existsSync(join(stateRoot(env), "generations", generation)), false);
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 0);
    const events = baseAudit(env).map((entry) => entry.event);
    assert.ok(events.includes("media.reembed.rolledback_discard"));
    assert.ok(readdirSync(join(env.archive, AGENT, "media")).some((name) => name.endsWith(".json")), "the unique row is archived");
    assert.ok(existsSync(join(env.space.blobsFor(AGENT).agentRoot, env.rows.fresh.blobPath)), "its blob stays");
  });

  it("T-D16: the first generation stays registered as a holder after the second migration", async () => {
    const env = await switched();
    const second = await env.ready("media-old");
    const out = await env.runtime.switch({ id: second.id, token: await env.runToken(second.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    const reg = readRegister({ baseDbPath: env.base });
    assert.deepEqual(reg.retained.map((entry) => [entry.generation, entry.role]).sort(), [["generation-active", "holder"], [`generation-${env.planned.id}`, "previous"]].sort());
  });

  it("T-D19: scope previous refuses while this process still reads the directory generation (second switch without restart)", async () => {
    const env = await switched();
    const second = await env.ready("media-old");
    const out = await env.runtime.switch({ id: second.id, token: await env.runToken(second.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    const generation = `generation-${env.planned.id}`;
    const refused = await outcome(env.runtime.discard({ id: second.id, scope: "previous", token: await env.discardToken(second.id) }));
    assert.equal(refused.code, "switch_pending_restart");
    assert.ok(existsSync(join(stateRoot(env), "generations", generation)), "the pinned generation stays");
    assert.ok(await env.row(env.rows.ok1.id), "the pinned store still answers");
  });

  it("T-D20: scope rolledBack refuses while this process still reads the rolled-back generation (no restart after the way back)", async () => {
    const env = await switched();
    const back = await env.runtime.switchback({ id: env.planned.id, acknowledgeLostWrites: true });
    assert.equal(back.ok, true, JSON.stringify(back));
    const generation = `generation-${env.planned.id}`;
    const refused = await outcome(env.runtime.discard({ id: env.planned.id, scope: "rolledBack", token: await env.discardToken(), confirmUniqueRows: true }));
    assert.equal(refused.code, "switch_pending_restart");
    assert.ok(existsSync(join(stateRoot(env), "generations", generation)), "nothing was removed");
  });

  it("T-D17/T-D18: a hard delete reaches a cancelled target on disk, and cleanup removes only cancelled or failed targets", async () => {
    const env = await make();
    const row = await env.put(1);
    await env.put(2);
    const planned = await env.ready();
    await env.runtime.cancel({ id: planned.id });
    const del = await env.life.deleteMedia({ agentId: AGENT, ids: [row.id], archiveDir: env.archive, workspaceDir: env.workspace });
    assert.equal(del.ok, true, JSON.stringify(del));
    const target = listTargetGenerations({ baseDbPath: env.base }).find((entry) => entry.generation === `generation-${planned.id}`);
    assert.ok(target);
    const dry = await env.runtime.cleanup({ graceDays: 0 });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.candidates.count, 1);
    assert.ok(existsSync(join(stateRoot(env), "generations", `generation-${planned.id}`)));
    const applied = await env.runtime.cleanup({ graceDays: 0, apply: true });
    assert.equal(applied.removed, 1);
    assert.equal(existsSync(join(stateRoot(env), "generations", `generation-${planned.id}`)), false);
    // a retained generation is no candidate
    const sw = await switched();
    const after = await sw.runtime.cleanup({ graceDays: 0 });
    assert.equal(after.candidates.count, 0);
  });

  it("T-D9b: a discard that stopped after the flag `discarding` is resumed by the next call (previous), also when the view is hidden", async () => {
    const env = await switched();
    // calls of workspaceDirOf: 1 = the delete of the rows that stayed behind, 2 = the removal of the legacy tables
    env.workspaceFailAt = env.workspaceCalls + 2;
    const first = await outcome(env.runtime.discard({ id: env.planned.id, scope: "previous", token: await env.discardToken(), deleteStranded: true }));
    assert.equal(first.code, "workspace_unknown");
    assert.equal(readRegister({ baseDbPath: env.base }).retained[0].discarding, true);
    assert.equal(env.space.store.views().some((view) => view.role === "previous"), false, "the hidden view is no delete view any more");
    const done = await env.runtime.discard({ id: env.planned.id, scope: "previous", token: await env.discardToken(), deleteStranded: true });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 0);
    assert.equal(existsSync(join(env.base, "_media", AGENT, "memories.lance")), false);
  });

  it("T-D15b: a rolled-back generation is discarded with the rows of an agent that only exists there, and a stop after `discarding` is resumed", async () => {
    const env = await switched();
    // an agent whose first medium came after the switch: its rows live in the new generation only
    const lone = await env.space.writeMedium("heisenberg", { blob: { bytes: JPEG(70), ext: "jpg" }, row: { sourceMessageId: "msg-70", index: 0, mediaSha256: sha(70), modality: "image", sessionKey: "agent:heisenberg:telegram:direct:1", origin: "dm", vector: vec(70), mime: "image/jpeg" } });
    const back = await env.runtime.switchback({ id: env.planned.id, acknowledgeLostWrites: true });
    assert.equal(back.ok, true, JSON.stringify(back));
    await env.restart();
    const blocked = await outcome(env.runtime.discard({ id: env.planned.id, scope: "rolledBack", token: await env.discardToken() }));
    assert.equal(blocked.code, "discard_blocked_unique_rows");
    assert.equal(blocked.uniqueRows, 1, "the row of the agent that only exists there is counted");
    // the flag is set by an earlier call that stopped before the removal
    const reg = readRegister({ baseDbPath: env.base });
    writeRegister({ baseDbPath: env.base, expectedEpoch: reg.epoch, active: reg.active, retained: reg.retained.map((entry) => ({ ...entry, discarding: true })) });
    const done = await env.runtime.discard({ id: env.planned.id, scope: "rolledBack", token: await env.discardToken(), confirmUniqueRows: true });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 0);
    assert.equal(existsSync(join(stateRoot(env), "generations", `generation-${env.planned.id}`)), false);
    assert.ok(lone.id);
  });

  it("T-D11: --list-snapshots reports count and age of the snapshots and changes none", async () => {
    const env = await switched();
    const stateDir = join(env.root, "state");
    mkdirSync(stateDir, { recursive: true });
    const snapshot = await createSnapshot({ stateDir, baseDbPath: env.base, label: "before-discard", pluginVersion: "test" });
    env.snapshotLocation = { stateDir };
    const before = JSON.stringify(await listSnapshots({ stateDir }));
    const out = await env.runtime.discard({ id: env.planned.id, scope: "previous", token: await env.discardToken(), deleteStranded: true, listSnapshots: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.snapshots.count, 1);
    assert.equal(typeof out.snapshots.newestAgeMs, "number");
    assert.equal(JSON.stringify(await listSnapshots({ stateDir })), before, "no snapshot was changed");
    assert.ok(snapshot);
  });

  it("T-D1 (table): every state of the record answers a discard with its own code; only cancelled and failed targets are removed (rolled_back wants its token)", async () => {
    const forced = async (path) => {
      const env = await make();
      await env.put(1);
      await env.put(2);
      const planned = await env.ready();
      const store = createMigrationStateStore({ stateRoot: stateRoot(env) });
      let state = "ready_to_switch";
      for (const next of path) {
        await store.transition(planned.id, state, next, { expectedRevision: store.get(planned.id).revision });
        state = next;
      }
      return { env, planned };
    };
    const refusals = [
      ["ready_to_switch", [], "discard_requires_cancel"],
      ["running", ["running"], "discard_requires_cancel"],
      ["validating", ["running", "validating"], "discard_requires_cancel"],
    ];
    for (const [label, path, code] of refusals) {
      const { env, planned } = await forced(path);
      const out = await outcome(env.runtime.discard({ id: planned.id }));
      assert.equal(out.ok, false, label);
      assert.equal(out.code, code, label);
      assert.ok(existsSync(join(stateRoot(env), "generations", `generation-${planned.id}`)), `${label}: nothing was removed`);
    }
    // switching: the register is written, the record is not decided yet (a crash in between).
    {
      const { env, planned } = await forced(["switching"]);
      const record = createMigrationStateStore({ stateRoot: stateRoot(env) }).get(planned.id);
      const entry = (side) => ({ generation: side.generation, fingerprintId: embeddingFingerprintId(side.fingerprint), fingerprint: side.fingerprint, identityId: identityId(mediaIdentityFromFingerprint(side.fingerprint)), dimensions: MEDIA_VECTOR_DIM });
      writeRegister({ baseDbPath: env.base, expectedEpoch: 0, active: { ...entry(record.target), migrationId: planned.id, since: 1 }, retained: [{ ...entry(record.source), role: "previous", strandedRows: 0, discardPending: false, discarding: false }] });
      const out = await outcome(env.runtime.discard({ id: planned.id }));
      assert.equal(out.code, "discard_blocked_switching");
      assert.ok(existsSync(join(stateRoot(env), "generations", `generation-${planned.id}`)), "switching: nothing was removed");
    }
    // planned: the plan only (nothing ran yet).
    const fresh = await make();
    await fresh.put(1);
    const plannedOnly = await fresh.plan();
    assert.equal((await outcome(fresh.runtime.discard({ id: plannedOnly.id }))).code, "discard_requires_cancel");
    // failed and cancelled end states are removed; the record stays.
    for (const [label, path] of [["failed", ["running", "failed"]], ["cancelled", ["cancelled"]]]) {
      const { env, planned } = await forced(path);
      const out = await env.runtime.discard({ id: planned.id });
      assert.equal(out.code, "reembed_discarded", label);
      assert.equal(existsSync(join(stateRoot(env), "generations", `generation-${planned.id}`)), false, label);
      assert.equal((await env.runtime.status({ id: planned.id })).migration.state, label);
    }
    // completed (the live generation) and rolled_back (held by the register as a rolled-back generation) are protected as targets.
    const done = await switched();
    assert.equal((await outcome(done.runtime.discard({ id: done.planned.id, scope: "target" }))).code, "discard_active_generation");
    const back = await done.runtime.switchback({ id: done.planned.id, acknowledgeLostWrites: true });
    assert.equal(back.ok, true, JSON.stringify(back));
    await done.restart();
    assert.equal((await done.runtime.status({ id: done.planned.id })).migration.state, "rolled_back");
    // A rolled-back record only goes through the rolled-back discard, which wants its own token.
    assert.equal((await outcome(done.runtime.discard({ id: done.planned.id }))).code, "invalid_token");
    assert.equal((await outcome(done.runtime.discard({ id: done.planned.id, scope: "target" }))).code, "invalid_token");
    assert.ok(existsSync(join(stateRoot(done), "generations", `generation-${done.planned.id}`)));
  });

  it("T-D12: the generations directory of the text space is not touched by a media discard or a cleanup", async () => {
    const env = await make();
    await env.put(1);
    await env.put(2);
    const textGen = join(env.base, "generations", "gen-text-1", AGENT, "memories.lance", "data");
    mkdirSync(textGen, { recursive: true });
    writeFileSync(join(textGen, "a.lance"), "text space rows");
    writeFileSync(join(env.base, "generations", "gen-text-1", "generation.json"), "{}");
    const textState = join(env.base, "_reembedding", "generations", "gen-text-2");
    mkdirSync(textState, { recursive: true });
    writeFileSync(join(textState, "b.lance"), "more text space rows");
    const fingerprint = (dir) => {
      const acc = [];
      const visit = (path) => {
        for (const name of readdirSync(path).sort()) {
          const full = join(path, name);
          if (lstatSync(full).isDirectory()) visit(full);
          else acc.push(`${full}:${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
        }
      };
      visit(dir);
      return acc;
    };
    const before = [fingerprint(join(env.base, "generations")), fingerprint(join(env.base, "_reembedding"))];
    const planned = await env.ready();
    await env.runtime.cancel({ id: planned.id });
    assert.equal((await env.runtime.discard({ id: planned.id })).code, "reembed_discarded");
    const second = await env.ready();
    await env.runtime.cancel({ id: second.id });
    assert.equal((await env.runtime.cleanup({ graceDays: 0, apply: true })).removed, 1);
    assert.deepEqual([fingerprint(join(env.base, "generations")), fingerprint(join(env.base, "_reembedding"))], before);
  });

  it("T-D13: housekeeping (runCleanup) during the copy run and a hard delete neither removes a live blob nor loses the write-ahead entry", async () => {
    const env = await make();
    const rows = [await env.put(1), await env.put(2), await env.put(3)];
    const planned = await env.plan();
    const started = await env.runtime.run({ id: planned.id, token: planned.token });
    assert.equal(started.ok, true, JSON.stringify(started));
    const keep = { agentId: AGENT, archiveDir: env.archive, workspaceDir: env.workspace };
    const [clean, del, clean2] = await Promise.all([
      env.life.runCleanup(keep),
      env.life.deleteMedia({ ...keep, ids: [rows[0].id] }),
      env.life.runCleanup(keep),
    ]);
    assert.equal(clean.ok, true, JSON.stringify(clean));
    assert.equal(clean2.ok, true, JSON.stringify(clean2));
    assert.equal(del.ok, true, JSON.stringify(del));
    await env.runtime.whenIdle();
    assert.deepEqual(readDeletedSincePlan({ baseDbPath: env.base, migrationId: planned.id }), [rows[0].id], "the write-ahead list holds the id");
    assert.equal((await env.runtime.status({ id: planned.id })).migration.state, "ready_to_switch");
    for (const row of rows.slice(1)) assert.ok(existsSync(join(env.space.blobsFor(AGENT).agentRoot, row.blobPath)), "housekeeping left the blob of a live row");
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    assert.equal(await env.row(rows[0].id), null, "the deleted row is not in the new generation");
    assert.ok(await env.row(rows[1].id));
    assert.ok(await env.row(rows[2].id));
  });

  it("T-D3b: after a discard the status shows no pending restart and a new plan is possible", async () => {
    const env = await switched();
    const out = await env.runtime.discard({ id: env.planned.id, scope: "previous", token: await env.discardToken(), deleteStranded: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    const status = readReembedStatus({ baseDbPath: env.base, builtEpoch: env.space.builtEpoch(), builtRoom: env.space.builtRoom(), sealed: env.space.sealed(), targets: ["media-old"] });
    assert.equal(status.latest.can.plan, true);
    const planned = await env.runtime.plan({ profile: "media-old" });
    assert.equal(planned.ok, true);
  });
});
