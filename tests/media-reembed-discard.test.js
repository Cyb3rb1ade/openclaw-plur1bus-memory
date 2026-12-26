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
import { createMediaAdmin } from "../lib/media/admin.js";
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
    env.discardToken = async (id = env.planned.id, scope) => (await env.runtime.token({ id, for: "discard-previous", ...(scope ? { scope } : {}) })).token;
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
    // 7.27.0 finding 5: the blob file of a row that only this generation held goes with it (a copy is in the archive); a file another view references stays.
    assert.equal(existsSync(join(env.space.blobsFor(AGENT).agentRoot, env.rows.fresh.blobPath)), false, "its blob file goes");
    assert.ok(readdirSync(join(env.archive, AGENT, "media")).some((name) => name.includes(".blob.jpg")), "the archive keeps a copy of the blob");
    assert.ok(existsSync(join(env.space.blobsFor(AGENT).agentRoot, env.rows.ok1.blobPath)), "the blob of a row the live room also holds stays");
    assert.ok(auditLines(env).some((entry) => entry.event === "media.blobs.removed" && entry.removed.includes(env.rows.fresh.blobPath)), "the removal is audited");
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
    const { migration } = await env.runtime.status({ id: planned.id });
    assert.equal(migration.state, "ready_to_switch", JSON.stringify(migration.error));
    for (const row of rows.slice(1)) assert.ok(existsSync(join(env.space.blobsFor(AGENT).agentRoot, row.blobPath)), "housekeeping left the blob of a live row");
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    assert.equal(await env.row(rows[0].id), null, "the deleted row is not in the new generation");
    assert.ok(await env.row(rows[1].id));
    assert.ok(await env.row(rows[2].id));
  });

  it("T-D13b: an inventory started during a hard delete reads the surviving version", async () => {
    const queued = Promise.withResolvers();
    let report;
    const env = await make({
      withWorkerPaused: async (_agentId, rewrite) => {
        // Hold the delete just before it replaces the table and prunes the old files.
        // An unguarded inventory finishes here against the old version.
        report = env.runtime.report();
        await Promise.race([queued.promise, report]);
        return rewrite();
      },
    });
    const life = env.life;
    env.life = {
      ...life,
      withSourceRead(agentId, read) {
        const pending = life.withSourceRead(agentId, read);
        queued.resolve();
        return pending;
      },
    };
    const removed = await env.put(1);
    await env.put(2);
    const del = await life.deleteMedia({ agentId: AGENT, ids: [removed.id], archiveDir: env.archive, workspaceDir: env.workspace });
    assert.equal(del.ok, true, JSON.stringify(del));
    assert.equal((await report).report.rows.total, 1);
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

  /**
   * The test gateway flow of B1-13: a first switch (the row `gone` stays behind in the old room), a counter-migration back to the old profile in which the
   * row `ok1` has lost its blob (`blob_missing`), switched and restarted. The first generation is a `holder` now, the first target the `previous` one.
   */
  async function countered() {
    const env = await switched();
    env.space.blobsFor(AGENT).remove(env.rows.ok1.blobPath);
    const reverse = await env.runtime.rollback({ id: env.planned.id });
    assert.equal(reverse.ok, true, JSON.stringify(reverse));
    await env.run(reverse);
    const out = await env.runtime.switch({ id: reverse.id, token: await env.runToken(reverse.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    env.reverse = reverse;
    env.holderView = () => env.space.store.views().find((view) => view.role === "holder");
    env.statusOf = () => readReembedStatus({ baseDbPath: env.base, builtEpoch: env.space.builtEpoch(), builtRoom: env.space.builtRoom(), sealed: env.space.sealed(), targets: [] }).latest;
    return env;
  }

  it("T-D21 (hard delete reaches the holder): discard previous --delete-stranded removes a stranded row from every generation but the live one", async () => {
    const env = await countered();
    const reg = readRegister({ baseDbPath: env.base });
    assert.deepEqual(reg.retained.map((entry) => entry.role).sort(), ["holder", "previous"]);
    assert.ok(await env.holderView().getRow(AGENT, env.rows.ok1.id), "the holder holds the row before the discard");
    const out = await env.runtime.discard({ id: env.reverse.id, scope: "previous", token: await env.discardToken(env.reverse.id), deleteStranded: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.strandedDeleted, 1);
    assert.equal(await env.holderView().getRow(AGENT, env.rows.ok1.id), null, "no copy stays in the kept holder generation");
    assert.ok(await env.holderView().getRow(AGENT, env.rows.ok2.id), "a row the live room holds is untouched");
    assert.ok(await env.row(env.rows.ok2.id), "the live room is untouched");
    assert.equal(await env.row(env.rows.ok1.id), null);
    const deleted = auditLines(env).filter((entry) => entry.event === "media.deleted" && entry.memoryId === env.rows.ok1.id);
    assert.equal(deleted.length, 1);
    assert.ok(deleted[0].generations.includes("generation-active"), "the audit names the holder generation");
    assert.ok(deleted[0].generations.length >= 2);
    const discard = baseAudit(env).find((entry) => entry.event === "media.reembed.previous_discard");
    assert.ok(discard.deletedFromGenerations.includes("generation-active"), "the discard audit names every generation the rows were deleted from");
    assert.equal(isMediaRowDeleted(env.base, AGENT, env.rows.ok1.id), true);
  });

  it("N55-B-1: the admin passes the scope of a token on, so a holder goes while the previous generation is still kept", async () => {
    const env = await countered();
    const admin = createMediaAdmin({ liveConfig: () => undefined, writer: null, baseDbPath: env.base, reembed: async () => env.runtime });
    const issued = await admin.apply({ operation: "reembed", action: "token", id: env.reverse.id, for: "discard-previous", scope: "holder" });
    const out = await admin.apply({ operation: "reembed", action: "discard", id: env.reverse.id, scope: "holder", token: issued.token, deleteStranded: true });
    assert.equal(out.code, "reembed_discarded_holder", JSON.stringify(out));
    assert.deepEqual(readRegister({ baseDbPath: env.base }).retained.map((entry) => entry.role), ["previous"]);
  });

  it("T-D22 (holder): a holder is discarded under its own scope, with the same rules as the previous generation", async () => {
    const env = await countered();
    const before = env.statusOf();
    assert.equal(before.can.discardHolder, true);
    assert.equal(before.can.discardPrevious, true);
    assert.equal(before.can.rollback, true);
    assert.equal(before.discardPreview.holder.count, 1);
    assert.deepEqual([before.discardPreview.holder.stranded.blob_missing, before.discardPreview.holder.stranded.no_decoder], [1, 1], "the rows the first switch left behind");
    // the token of the dialog is issued for the holder too
    const token = await env.discardToken(env.reverse.id, "holder");
    const blocked = await outcome(env.runtime.discard({ id: env.reverse.id, scope: "holder", token }));
    assert.equal(blocked.code, "discard_blocked_stranded");
    assert.equal(blocked.stranded, 3, "the two rows of the first switch and the row that lost its blob");
    assert.ok(existsSync(join(env.base, "_media", AGENT, "memories.lance")), "nothing was removed");
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 2);
    assert.equal((await outcome(env.runtime.discard({ id: env.reverse.id, scope: "holder", token: "reemb_v1_".padEnd(52, "x"), deleteStranded: true }))).code, "invalid_token");
    const out = await env.runtime.discard({ id: env.reverse.id, scope: "holder", token: await env.discardToken(env.reverse.id, "holder"), deleteStranded: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.code, "reembed_discarded_holder");
    assert.equal(out.strandedDeleted, 3);
    assert.equal(existsSync(join(env.base, "_media", AGENT, "memories.lance")), false, "the old tables of the holder are gone");
    const reg = readRegister({ baseDbPath: env.base });
    assert.deepEqual(reg.retained.map((entry) => entry.role), ["previous"], "the previous generation stays");
    assert.equal(await env.row(env.rows.ok1.id), null);
    assert.ok(await env.row(env.rows.ok2.id), "the live room is untouched");
    assert.ok(baseAudit(env).some((entry) => entry.event === "media.reembed.holder_discard" && entry.generations.includes("generation-active")));
    assert.equal(auditLines(env).filter((entry) => entry.event === "media.deleted").length, 3);
    assert.equal(isMediaRowDeleted(env.base, AGENT, env.rows.gone.id), true, "a tombstone keeps the worker from taking it again");
    const after = env.statusOf();
    assert.equal(after.can.discardHolder, false);
    assert.equal(after.can.discardPrevious, true);
    // the token worked once, a second call is answered as done
    assert.equal((await outcome(env.runtime.discard({ id: env.reverse.id, scope: "holder", token, deleteStranded: true }))).alreadyDiscarded, true);
  });

  it("T-D23 (full flow of the test gateway): previous with --delete-stranded, then the holder; nothing of the stranded rows is left and there is nothing to roll back", async () => {
    const env = await countered();
    const prev = await env.runtime.discard({ id: env.reverse.id, scope: "previous", token: await env.discardToken(env.reverse.id), deleteStranded: true });
    assert.equal(prev.ok, true, JSON.stringify(prev));
    const mid = env.statusOf();
    assert.equal(mid.can.discardPrevious, false, "the previous generation is gone");
    assert.equal(mid.can.discardHolder, true, "the holder can still be discarded");
    assert.equal(mid.can.rollback, true, "an older generation is still kept");
    assert.deepEqual([mid.discardPreview.holder.stranded.blob_missing, mid.discardPreview.holder.stranded.no_decoder], [1, 1]);
    const holder = await env.runtime.discard({ id: env.reverse.id, scope: "holder", token: await env.discardToken(env.reverse.id, "holder"), deleteStranded: true });
    assert.equal(holder.ok, true, JSON.stringify(holder));
    assert.equal(holder.strandedDeleted, 2, "only the two rows of the first switch are left in the holder");
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 0);
    const done = env.statusOf();
    assert.deepEqual([done.can.discardPrevious, done.can.discardHolder, done.can.rollback], [false, false, false]);
    assert.equal(existsSync(join(env.base, "_media", AGENT, "memories.lance")), false);
    for (const row of [env.rows.ok1, env.rows.gone]) assert.equal(await env.row(row.id), null);
    assert.ok(await env.row(env.rows.ok2.id), "the live row stays");
    assert.equal((await outcome(env.runtime.token({ id: env.reverse.id, for: "discard-previous" }))).code, "discard_not_allowed");
  });

  it("T-D25: a discard token is bound to its scope: a previous token never removes the holders, a holder token never the previous generation", async () => {
    const env = await countered();
    const previousToken = await env.discardToken(env.reverse.id, "previous");
    const refused = await outcome(env.runtime.discard({ id: env.reverse.id, scope: "holder", token: previousToken, deleteStranded: true }));
    assert.equal(refused.code, "invalid_token");
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 2, "nothing was removed");
    assert.ok(await env.holderView().getRow(AGENT, env.rows.ok1.id), "the stranded row is still there");
    // the refused call did not use the token up: it still works for the scope it was issued for
    const holderToken = await env.discardToken(env.reverse.id, "holder");
    assert.equal((await outcome(env.runtime.discard({ id: env.reverse.id, scope: "previous", token: holderToken, deleteStranded: true }))).code, "invalid_token");
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 2);
    const done = await env.runtime.discard({ id: env.reverse.id, scope: "holder", token: holderToken, deleteStranded: true });
    assert.equal(done.ok, true, JSON.stringify(done));
    // a token without `scope` is the one the default of `discard` needs: the previous generation
    const plain = await env.discardToken(env.reverse.id);
    const prev = await env.runtime.discard({ id: env.reverse.id, scope: "previous", token: plain, deleteStranded: true });
    assert.equal(prev.ok, true, JSON.stringify(prev));
  });

  it("T-D26: the token request refuses a scope that has nothing to discard, and an unknown one", async () => {
    const env = await switched();
    assert.equal((await outcome(env.runtime.token({ id: env.planned.id, for: "discard-previous", scope: "holder" }))).code, "discard_not_allowed");
    assert.equal((await outcome(env.runtime.token({ id: env.planned.id, for: "discard-previous", scope: "rolledBack" }))).code, "discard_not_allowed");
    assert.equal((await outcome(env.runtime.token({ id: env.planned.id, for: "discard-previous", scope: "everything" }))).code, "denied_value");
    assert.equal((await env.runtime.token({ id: env.planned.id, for: "discard-previous", scope: "previous" })).ok, true);
  });

  it("T-D27: a failure after the irreversible removal of a rolled-back generation does not leave the record undecided", async () => {
    const env = await switched();
    const back = await env.runtime.switchback({ id: env.planned.id, acknowledgeLostWrites: true });
    assert.equal(back.ok, true, JSON.stringify(back));
    await env.restart();
    const token = await env.discardToken();
    // no unique row is archived, so the workspace is first looked up by the blob clean-up, after the generation is gone
    env.workspaceMissing = true;
    const out = await outcome(env.runtime.discard({ id: env.planned.id, scope: "rolledBack", token }));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.code, "reembed_discarded");
    assert.equal(existsSync(join(stateRoot(env), "generations", `generation-${env.planned.id}`)), false);
    assert.equal(readRegister({ baseDbPath: env.base }).retained.length, 0);
    const record = createMigrationStateStore({ stateRoot: stateRoot(env) }).get(env.planned.id);
    assert.ok(record.receipts?.discarded, "the record is marked as discarded");
    env.workspaceMissing = false;
    assert.equal((await env.runtime.discard({ id: env.planned.id, scope: "rolledBack", token: "x" })).alreadyDiscarded, true);
    assert.equal(readReembedStatus({ baseDbPath: env.base, builtEpoch: env.space.builtEpoch(), builtRoom: env.space.builtRoom(), sealed: env.space.sealed(), targets: [] }).latest.can.discardRolledBack, false);
    assert.ok(baseAudit(env).some((entry) => entry.event === "media.reembed.rolledback_discard_blobs_failed" && entry.blobsFailed > 0), "the failed blob clean-up is audited");
  });

  it("T-D24: after a third switch two holders are discarded in one call, a holder in a generation directory goes with its directory", async () => {
    const env = await countered();
    const third = await env.ready("media-new");
    const sw = await env.runtime.switch({ id: third.id, token: await env.runToken(third.id) });
    assert.equal(sw.ok, true, JSON.stringify(sw));
    await env.restart();
    assert.deepEqual(readRegister({ baseDbPath: env.base }).retained.map((entry) => entry.role).sort(), ["holder", "holder", "previous"]);
    const firstTarget = join(stateRoot(env), "generations", `generation-${env.planned.id}`);
    assert.ok(existsSync(firstTarget));
    const out = await env.runtime.discard({ id: third.id, scope: "holder", token: await env.discardToken(third.id, "holder"), deleteStranded: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.generations, 2);
    assert.deepEqual(readRegister({ baseDbPath: env.base }).retained.map((entry) => entry.role), ["previous"]);
    assert.equal(existsSync(firstTarget), false, "the directory generation is removed");
    assert.equal(existsSync(join(env.base, "_media", AGENT, "memories.lance")), false, "and the legacy tables");
  });
});
