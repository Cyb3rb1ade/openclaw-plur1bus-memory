/**
 * lib/media/reembed-switch.js: switching, switching back and discarding media generations (design media-switch-design.md sections 2 to 5, package B1-13b).
 *
 * `reembed-runtime.js` copies a migration up to `ready_to_switch`. This module takes it from there with the machinery of the text space
 * (`createReembeddingSwitchRuntime`, `createReembeddingSwitchRecovery`, `createReembeddingLifecycle`) and the room register
 * (`generation-register.js`) as the "selection":
 *   - `switchGeneration`: worker paused, checks without the gate (table set, provider, canary, scrub of the target), then under the gate the
 *     catch-up, the scrub again, the checks (row counts, manifest, identity, self search), the full list of rows that stay behind, the register
 *     write (compare-and-set) and the seal of the store. The new generation applies with the next gateway start (B1-13-1).
 *   - `switchbackPreview`, `switchback`: back to the previous generation. The rows that exist only in the newer one are counted first and stay in the
 *     replaced generation (role `rolledBack`) until they are discarded (B1-13-2). `rollback` plans the lossless counter migration instead.
 *   - `discard` with scope `target` (a cancelled or failed target), `previous` (the old generation; rows that stay behind only with `deleteStranded`,
 *     each through the hard delete path, B1-13-3) and `rolledBack` (archive of the unique rows first).
 *   - `cancel`, `catchup` (in the runtime), `cleanup`, `token`, `recover` (a crash between the commit and the probe, at gateway start).
 * Every answer carries numbers and closed codes, never a path, an id or a text.
 *
 * Loaded only behind `mediaSpace.enabled` by `reembed-runtime.js` (dynamic `import()` on the first call of one of these actions).
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { listSnapshots } from "../snapshot/store-snapshot.js";
import { identityId } from "../providers/embedding-identity.js";
import { embeddingFingerprintId } from "../reembedding/fingerprint.js";
import { verifyMigrationConfirmationBinding } from "../reembedding/confirmation.js";
import { createReembeddingLifecycle } from "../reembedding/lifecycle.js";
import { createMigrationStateStore } from "../reembedding/state-store.js";
import { createReembeddingSwitchRecovery, createReembeddingSwitchRuntime } from "../reembedding/switch-runtime.js";
import { appendDestructiveOpLog, resolveInside, safeAgentId } from "../sql-safety.js";
import { safeDebug, safeWarn } from "../safe-logging.js";
import { createMediaStore, MEDIA_STORE_DIRNAME, MEDIA_VECTOR_DIM } from "../../engine/store/media-db.js";
import {
  LEGACY_MEDIA_GENERATION, generationDirectoryExists, hasUnresolvedMigration, readRegister, resolveTablesRoot, withMediaRoomLock, writeRegister,
} from "./generation-register.js";
import { readDeletedSincePlan } from "./deleted-since-plan.js";
import { mediaIdentityFromFingerprint } from "./reembed.js";
import { checkDiscardToken, consumeDiscardToken, issueDiscardToken, removeConfirmationFiles } from "./reembed-tokens.js";

const AGENT_FOR_ROOT = "main";
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UNFINISHED = new Set(["planned", "confirmed", "running", "validating", "ready_to_switch"]);
const MID_SWITCH = new Set(["switching", "rollback_planned", "rolling_back"]);
const STRANDED_STATES = Object.freeze(["blob_missing", "too_large", "no_decoder", "blob_changed", "rejected", "modality_unsupported", "embed_failed"]);
/** Codes of the text machine and of the stores that are passed on as they are (closed set, no free text ever reaches the caller). */
/** Codes of a lower layer that the switch passes through unchanged; each needs a `mediaCode_*` text in the card. */
export const PASS_CODES = new Set([
  "migration_not_found", "cancel_not_allowed", "discard_not_allowed", "discard_active_generation", "discard_generation_in_use", "audit_failed",
  "rollback_not_allowed", "rollback_requires_acknowledgement", "rollback_target_not_active", "rollback_generation_missing", "reissue_not_allowed",
  "invalid_ttl", "action_in_progress", "media_register_conflict", "media_register_invalid", "media_register_missing", "media_register_unresolved",
  "validation_failed", "identity_mismatch", "scrub_incomplete", "table_set_changed", "target_unavailable", "canary_failed", "invalid_grace",
  "migration_switching", "reembed_running", "runtime_unavailable", "workspace_unknown", "profile_unknown", "same_space", "plan_refused",
]);
const CATCHUP_CODES = Object.freeze({
  reembedding_catchup_too_large: "catchup_too_large", reembedding_catchup_timeout: "catchup_timeout", reembedding_catchup_stopped: "catchup_timeout",
  reembedding_catchup_busy: "reembed_running", reembedding_catchup_failed: "failed", reembedding_source_changed: "source_changed",
});

/** Error the admin layer turns into `{ok: false, code, ...extra}`. */
function refuse(code, extra = {}) {
  return Object.assign(new Error(code), { rejection: { code, ...extra } });
}

const agentsOf = (record) => [...new Set(record.source.tables.map((table) => table.tableId.split("/")[0]))];

/**
 * Create the switch actions of one media re-embedding runtime.
 * @param {object} kit What `reembed-runtime.js` hands over (`kit()` there): paths, gate, session functions, optional lifecycle and workspace callbacks.
 * @returns {object} The actions and `shutdown`.
 */
export function createMediaReembedSwitch(kit) {
  const { baseDbPath, maintenanceGate, now, logger, roots } = kit;
  const stateRoot = roots.stateRoot;
  const strandedPath = (id) => resolveInside(stateRoot, "stranded", `${id}.json`);

  // ── register helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  const readReg = () => readRegister({ baseDbPath });
  /** For the decisions of a switch in flight: no file while the record is `switching` means the register was never written, so the legacy room is active. */
  const readRegInFlight = () => {
    try {
      return readRegister({ baseDbPath });
    } catch (error) {
      if (error?.code !== "media_register_missing") throw error;
      return { present: false, epoch: 0, active: { generation: LEGACY_MEDIA_GENERATION }, retained: [] };
    }
  };
  const stateStore = () => createMigrationStateStore({ stateRoot, now, logger });

  function activeEntryOf(side, migrationId) {
    return {
      generation: side.generation, fingerprintId: embeddingFingerprintId(side.fingerprint), fingerprint: side.fingerprint,
      identityId: identityId(mediaIdentityFromFingerprint(side.fingerprint)), dimensions: MEDIA_VECTOR_DIM, migrationId, since: now(),
    };
  }
  function retainedFromActive(active, role, extra = {}) {
    return {
      generation: active.generation, role, fingerprintId: active.fingerprintId, fingerprint: active.fingerprint, identityId: active.identityId,
      ...(active.migrationId ? { migrationId: active.migrationId } : {}), strandedRows: 0, discardPending: false, discarding: false, ...extra,
    };
  }
  const activeFromRetained = (entry, migrationId) => ({
    generation: entry.generation, fingerprintId: entry.fingerprintId, fingerprint: entry.fingerprint, identityId: entry.identityId,
    dimensions: MEDIA_VECTOR_DIM, migrationId, since: now(),
  });

  function readStranded(id) {
    try {
      const parsed = JSON.parse(readFileSync(strandedPath(id), "utf8"));
      return Array.isArray(parsed?.rows) ? parsed.rows.filter((row) => row && typeof row.id === "string" && typeof row.agentId === "string") : [];
    } catch (error) {
      if (error?.code !== "ENOENT") safeDebug(logger, "media.switch.stranded-read", error);
      return [];
    }
  }
  function writeStranded(id, rows) {
    const path = strandedPath(id);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ schemaVersion: 1, migrationId: id, rows: rows.map((row) => ({ agentId: row.agentId, id: row.id, state: row.state })) }), { mode: 0o600 });
    renameSync(temp, path);
  }
  const countByState = (rows) => Object.fromEntries(STRANDED_STATES.map((state) => [state, rows.filter((row) => row.state === state).length]));

  /** Rows only the newer generation holds, counted when the way back is made; the `rolledBack` entry carries them (the discard dialog names them). */
  let uniqueRowsAtSwitchback = 0;

  /** The register write of a selection change; the direction follows the record that is mid-switch (design 1.7). */
  async function mutateSelection(selection) {
    const reg = readRegInFlight();
    if (reg.active.generation === selection.generation) return;
    const records = stateStore().list().filter((record) => record.space === "media");
    const record = records.find((candidate) => MID_SWITCH.has(candidate.state));
    if (!record) throw new Error("no media migration is switching");
    const retained = [...reg.retained];
    const take = (generation) => {
      const index = retained.findIndex((entry) => entry.generation === generation);
      return index < 0 ? null : retained.splice(index, 1)[0];
    };
    let next;
    if (record.state === "switching" && selection.generation === record.target.generation) {
      // Forward: the old active becomes `previous`, an earlier `previous` becomes a holder.
      const oldActive = reg.present ? reg.active : activeEntryOf(record.source, null);
      const rows = readStranded(record.id).length;
      const demoted = retained.map((entry) => (entry.role === "previous" ? { ...entry, role: "holder" } : entry));
      next = {
        active: activeEntryOf(record.target, record.id),
        retained: [...demoted, retainedFromActive(oldActive, "previous", { strandedRows: rows, migrationId: record.id })],
      };
    } else if (record.state === "switching" && selection.generation === record.source.generation) {
      // A failed probe puts the source back; the target stays on the disk as a failed target and leaves the register.
      const previous = take(record.source.generation);
      next = { active: previous ? activeFromRetained(previous, record.id) : activeEntryOf(record.source, record.id), retained };
    } else if (selection.generation === record.source.generation) {
      // Switch back: the target becomes the `rolledBack` view, the source is active again.
      const previous = take(record.source.generation);
      next = {
        active: previous ? activeFromRetained(previous, record.id) : activeEntryOf(record.source, record.id),
        retained: [...retained, retainedFromActive(reg.active, "rolledBack", { migrationId: record.id, strandedRows: uniqueRowsAtSwitchback })],
      };
    } else if (selection.generation === record.target.generation) {
      // The rollback failed its probe: the target is active again, the source `previous` again.
      const rolled = take(record.target.generation);
      next = {
        active: rolled ? activeFromRetained(rolled, record.id) : activeEntryOf(record.target, record.id),
        retained: [...retained, retainedFromActive(reg.active, "previous", { strandedRows: readStranded(record.id).length, migrationId: record.id })],
      };
    } else {
      throw new Error("media selection does not name a generation of the migration");
    }
    writeRegister({ baseDbPath, expectedEpoch: reg.epoch, active: next.active, retained: next.retained, now });
  }
  const readActiveSelection = async () => ({ generation: readRegInFlight().active.generation });

  /** A store that reads one generation only: no write gate, no seal, nothing created by reading (checks and scrub of targets, probes). */
  function syntheticStore({ generation, fingerprint }) {
    const identity = mediaIdentityFromFingerprint(fingerprint);
    const entry = { generation, fingerprintId: embeddingFingerprintId(fingerprint), dimensions: MEDIA_VECTOR_DIM };
    const root = () => resolveTablesRoot(baseDbPath, entry);
    const resolved = Object.freeze({
      present: true, legacy: generation === LEGACY_MEDIA_GENERATION, epoch: 1, retained: Object.freeze([]), unresolved: false,
      active: Object.freeze({ generation, fingerprintId: entry.fingerprintId, tablesRoot: root, identity: () => identity }),
    });
    return createMediaStore({ baseDbPath, resolveIdentity: () => identity, logger, register: { resolve: () => resolved, unresolved: () => false } });
  }

  /** Agent directories below the tables root of a view (an agent whose first medium came after the switch is only there). */
  function agentDirs(view) {
    try {
      return readdirSync(view.tablesRoot(), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith(".") && ID_RE.test(entry.name)).map((entry) => entry.name);
    } catch (error) {
      safeDebug(logger, "media.switch.agents", error);
      return [];
    }
  }

  const generationExists = (generation, record) => {
    if (generation !== LEGACY_MEDIA_GENERATION) return generationDirectoryExists(baseDbPath, generation);
    return agentsOf(record).some((agent) => {
      try { return lstatSync(resolveInside(baseDbPath, MEDIA_STORE_DIRNAME, safeAgentId(agent), "memories.lance")).isDirectory(); } catch (error) { safeDebug(logger, "media.switch.legacy", error); return false; }
    });
  };

  // ── error mapping ────────────────────────────────────────────────────────────────────────────────────────────────────────────
  function mapError(error) {
    if (error?.rejection) return error;
    const code = String(error?.code ?? "");
    if (CATCHUP_CODES[code]) return refuse(CATCHUP_CODES[code], { retryable: error.retryable === true });
    if (PASS_CODES.has(code)) return refuse(code, error?.retryable === true ? { retryable: true } : {});
    return error;
  }
  async function guard(fn) {
    try {
      return await fn();
    } catch (error) {
      throw mapError(error);
    }
  }
  /** The text maintenance gate is shared: a second freeze is "already active", answered as a retryable `gate_busy`. */
  const gate = Object.freeze({
    async enter(input) {
      try {
        await maintenanceGate.enter(input);
      } catch (error) {
        if (/already active/i.test(String(error?.message))) throw refuse("gate_busy", { retryable: true });
        throw error;
      }
    },
    exit: (input) => maintenanceGate.exit(input),
  });

  /** The process still serves the room it was built with: a switch sealed the store, or the register names another generation. */
  const restartRequired = () => kit.pendingRestart();
  async function seal(reason) {
    try { kit.seal?.(reason); } catch (error) { safeWarn(logger, "media.switch.seal", error); }
    try { (await kit.getSpace()).seal?.(reason); } catch (error) { safeWarn(logger, "media.switch.seal-space", error); }
  }
  const audit = (entry) => appendDestructiveOpLog(baseDbPath, { ...entry, at: now() });

  // ── recovery ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Probe of a switched generation without the media store (it answers `media_register_unresolved` until the record is decided). */
  async function probeRuntime({ expectedGeneration, fingerprint, migrationId }) {
    const reg = readRegInFlight();
    if (reg.active.generation !== expectedGeneration) throw new Error("the register does not name the expected generation");
    const record = stateStore().get(migrationId);
    const store = syntheticStore({ generation: expectedGeneration, fingerprint });
    try {
      const view = store.views()[0];
      let rows = 0;
      let probed = 0;
      for (const agent of agentsOf(record)) {
        if (!view.hasStore(agent)) continue;
        await view.withReadDb(agent, async (db) => {
          // The pool checked the identity table against the fingerprint when it opened the table.
          rows += await db.table.countRows();
          const sample = await db.table.query().limit(3).toArray();
          for (const row of sample) {
            const vector = Array.from(row.vector);
            const hits = await db.table.vectorSearch(vector).limit(1).toArray();
            if (hits[0]?.id !== row.id) throw new Error("self search failed");
            probed += 1;
          }
        }, null);
      }
      return { readiness: true, store: rows >= 0, recall: probed > 0 || rows === 0 };
    } finally {
      await store.shutdown();
    }
  }

  /** Run the recovery until the record is decided (the machine is single-shot per instance: a pending answer needs a second pass). */
  async function runRecovery() {
    let last = null;
    for (let pass = 0; pass < 3; pass += 1) {
      const recovery = createReembeddingSwitchRecovery({ stateStore: stateStore(), readActiveSelection, mutateSelection, probeRuntime, appendAudit: audit, logger, now });
      try {
        last = await recovery.start();
      } finally {
        await recovery.shutdown();
      }
      if (!last || !MID_SWITCH.has(last.state)) break;
    }
    return last;
  }

  // ── switch ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  async function scrubTarget(record, ids) {
    const life = await kit.lifecycle?.();
    if (!life) throw refuse("runtime_unavailable");
    const store = syntheticStore({ generation: record.target.generation, fingerprint: record.target.fingerprint });
    try {
      const view = store.views()[0];
      for (const agent of agentsOf(record)) {
        const out = await life.scrubView({ view, agentId: agent, ids, scratchDir: resolveInside(stateRoot, "scrub") });
        if (!out.ok) return { ok: false };
      }
      return { ok: true };
    } finally {
      await store.shutdown();
    }
  }

  async function preflight(ctx, record) {
    const inventory = (await ctx.backend.inventoryActiveGeneration())[0];
    const have = inventory.tables.map((table) => table.tableId).sort();
    const want = record.source.tables.map((table) => table.tableId).sort();
    if (have.length !== want.length || have.some((id, index) => id !== want[index])) throw refuse("table_set_changed");
    try {
      await ctx.media.probeTargetProvider(await kit.providerFor(record.target.fingerprint))();
    } catch (error) {
      safeWarn(logger, "media.switch.provider", error, { code: error?.code });
      throw refuse("target_unavailable");
    }
    if (typeof kit.canary === "function") {
      let verdict = false;
      try { verdict = (await kit.canary({ record, profile: kit.profileOfFingerprint(record.target.fingerprint) })) !== false; } catch (error) { safeWarn(logger, "media.switch.canary", error); }
      if (!verdict) throw refuse("canary_failed");
    }
  }

  /** Steps 6 to 8 of the switch, called by the switch runtime under the maintenance gate (a throw leaves `ready_to_switch`). */
  async function underGate(ctx, record) {
    const { media, driver } = ctx;
    const caught = await driver.catchUpForSwitch(record);
    const current = caught && typeof caught === "object" && caught.id === record.id ? caught : record;
    const ids = readDeletedSincePlan({ baseDbPath, migrationId: record.id });
    if (ids.length > 0) {
      ctx.dirty = true;
      if (!(await scrubTarget(current, ids)).ok) throw refuse("scrub_incomplete");
    }
    media.bind(record.id);
    const fresh = ctx.makeBackend();
    try {
      const inventory = (await fresh.inventoryActiveGeneration())[0];
      const generation = current.target.generation;
      for (const table of inventory.tables) {
        const targetCount = (await fresh.listTargetIds(generation, table.tableId)).length;
        if (targetCount !== table.rowCount) throw refuse("validation_failed", { reason: "row_count" });
      }
      const manifest = await fresh.describeGeneration(generation);
      if (manifest.fingerprintId !== current.target.fingerprintId || manifest.dimensions !== MEDIA_VECTOR_DIM) throw refuse("validation_failed", { reason: "manifest" });
      if (identityId(manifest.identity) !== identityId(mediaIdentityFromFingerprint(current.target.fingerprint))) throw refuse("identity_mismatch");
      const probe = await media.runValidationProbes({ record: current, backend: fresh });
      if (probe.probed === 0) throw refuse("validation_failed", { reason: "no_probe_rows" });
      if (probe.semanticRecall !== true) throw refuse("validation_failed", { reason: "self_search" });
      writeStranded(record.id, media.strandedRows({ tables: inventory.tables }));
    } finally {
      try { await fresh.close(); } catch (error) { safeWarn(logger, "media.switch.close", error); }
    }
    return current;
  }

  /** Result of a decided record. */
  function decided(record, ok, failureCode) {
    if (record?.state === ok.state) return { ok: true, code: ok.code, id: record.id, state: record.state, restartRequired: true };
    return { ok: false, code: failureCode, id: record?.id ?? null, state: record?.state ?? null, ...(record?.error?.code ? { reason: record.error.code } : {}) };
  }

  /**
   * Switch a `ready_to_switch` migration to its generation.
   * @param {{id: string, token: string}} request Token of the plan.
   */
  function switchGeneration({ id, token } = {}) {
    return guard(() => withMediaRoomLock(baseDbPath, async () => {
      if (kit.isRunning()) throw refuse("reembed_running");
      let ctx = await kit.sessionOfRecord(id);
      const record = ctx.record;
      if (hasUnresolvedMigration({ baseDbPath }) || await restartRequired()) throw refuse("switch_pending_restart");
      if (record.state !== "ready_to_switch") throw refuse("switch_not_ready");
      if (readReg().active.generation !== record.source.generation) throw refuse("switch_not_ready");
      if (!verifyMigrationConfirmationBinding(token, record.confirmation)) throw refuse("invalid_token");
      return kit.withWorkerPaused(agentsOf(record), async () => {
        ctx.media.bind(id);
        await preflight(ctx, record);
        const pending = readDeletedSincePlan({ baseDbPath, migrationId: id });
        if (pending.length > 0) {
          if (!(await scrubTarget(record, pending)).ok) throw refuse("scrub_incomplete");
          // The rewrite replaced the table versions: the driver must not keep handles of the old ones.
          await kit.shutdownSession();
          ctx = await kit.sessionOfRecord(id);
          ctx.media.bind(id);
        }
        const runtime = createReembeddingSwitchRuntime({
          stateStore: ctx.stateStore, maintenanceGate: gate, mutateSelection, readActiveSelection, now, requireRollbackCredential: false,
          catchUpSource: (current) => underGate(ctx, current),
        });
        try {
          await runtime.switchGeneration({ id, token });
        } finally {
          if (ctx.dirty) await kit.shutdownSession();
        }
        // The register names the new generation: nothing writes into the old one any more (B1-13-1), the recovery decides the record.
        await seal("switch");
        const finished = await runRecovery();
        return decided(finished, { state: "completed", code: "reembed_switched" }, "validation_failed");
      });
    }));
  }

  // ── switch back ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
  async function switchbackChecks(record) {
    if (hasUnresolvedMigration({ baseDbPath })) throw refuse("switch_pending_restart");
    if (record.state !== "completed") throw refuse("rollback_not_allowed");
    const reg = readReg();
    if (reg.active.generation !== record.target.generation) throw refuse("rollback_target_not_active");
    const previous = reg.retained.find((entry) => entry.role === "previous" && entry.generation === record.source.generation);
    if (!previous || previous.discardPending || previous.discarding || !generationExists(previous.generation, record)) throw refuse("rollback_generation_missing");
    const later = stateStore().list().find((other) => other.space === "media" && other.createdAt > record.createdAt && UNFINISHED.has(other.state) && other.source.generation === reg.active.generation);
    if (later) throw refuse("rollback_blocked_by_migration");
    return { reg, previous };
  }

  async function compareViews(record) {
    const space = await kit.getSpace();
    const views = space.store.views();
    const activeView = views.find((view) => view.role === "active");
    const previousView = views.find((view) => view.role === "previous");
    const agents = new Set([...agentsOf(record), ...agentDirs(activeView)]);
    const lostRows = { image: 0, audio: 0 };
    let changedRows = 0;
    const read = (view, agent) => view.withReadDb(agent, async (db) => (await db.table.query().select(["id", "modality", "text", "summary"]).toArray())
      .map((row) => ({ id: row.id, modality: row.modality, text: row.text ?? "", summary: row.summary ?? "" })), []);
    for (const agent of agents) {
      const current = await read(activeView, agent);
      const before = new Map((await read(previousView, agent)).map((row) => [row.id, row]));
      for (const row of current) {
        const old = before.get(row.id);
        if (!old) { if (row.modality in lostRows) lostRows[row.modality] += 1; } else if (old.text !== row.text || old.summary !== row.summary) changedRows += 1;
      }
    }
    return { lostRows, changedRows };
  }

  /** Numbers of what a switch back would lose; changes nothing. */
  function switchbackPreview({ id } = {}) {
    return guard(async () => {
      const { record } = await kit.sessionOfRecord(id);
      await switchbackChecks(record);
      return { ok: true, code: "reembed_switchback_preview", id, ...(await compareViews(record)) };
    });
  }

  /** Go back to the previous generation (a restart applies it); rows only the newer one holds stay in the `rolledBack` view. */
  function switchback({ id, acknowledgeLostWrites = false } = {}) {
    return guard(() => withMediaRoomLock(baseDbPath, async () => {
      if (kit.isRunning()) throw refuse("reembed_running");
      const ctx = await kit.sessionOfRecord(id);
      const { record } = ctx;
      await switchbackChecks(record);
      const compared = await compareViews(record);
      if (acknowledgeLostWrites !== true) throw refuse("rollback_requires_acknowledgement", compared);
      uniqueRowsAtSwitchback = compared.lostRows.image + compared.lostRows.audio;
      return kit.withWorkerPaused(agentsOf(record), async () => {
        const runtime = createReembeddingSwitchRuntime({
          stateStore: ctx.stateStore, maintenanceGate: gate, mutateSelection, readActiveSelection, now, requireRollbackCredential: false,
          generationExists: (generation) => generationExists(generation, record),
        });
        await runtime.rollbackSwitch({ id, acknowledgeLostWrites: true });
        await seal("switchback");
        const finished = await runRecovery();
        return decided(finished, { state: "rolled_back", code: "reembed_rolled_back" }, "validation_failed");
      });
    }));
  }

  /** Plan the counter migration to the earlier profile (lossless: rows made since the switch are copied too). */
  function rollback({ id } = {}) {
    return guard(() => withMediaRoomLock(baseDbPath, async () => {
      const ctx = await kit.sessionOfRecord(id);
      const { record } = ctx;
      if (record.state !== "completed") throw refuse("rollback_not_allowed");
      if (readReg().active.generation !== record.target.generation) throw refuse("rollback_target_not_active");
      if (await restartRequired()) throw refuse("switch_pending_restart");
      const runtime = createReembeddingSwitchRuntime({ stateStore: ctx.stateStore, maintenanceGate: gate, mutateSelection, now, requireRollbackCredential: false });
      const reverse = await runtime.planManualRollback({ completedId: id, newMigrationId: `media-${now().toString(36)}` });
      return kit.planFor({ id: reverse.id, targetFingerprint: reverse.target.fingerprint, targetGeneration: reverse.targetGeneration, code: "reembed_rollback_planned", reverseOf: id });
    }));
  }

  // ── cancel, tokens, cleanup ─────────────────────────────────────────────────────────────────────────────────────────────────
  function lifecycleOf(ctx) {
    return createReembeddingLifecycle({
      stateStore: ctx.stateStore, backend: ctx.backend, driver: ctx.driver, readActiveSelection, appendAudit: audit, now,
      activeGeneration: () => readReg().active.generation,
    });
  }

  function cancel({ id } = {}) {
    return guard(() => withMediaRoomLock(baseDbPath, async () => {
      const ctx = await kit.sessionOfRecord(id);
      const record = await lifecycleOf(ctx).cancel({ id });
      return { ok: true, code: "reembed_cancelled", id, state: record.state };
    }));
  }

  function token({ id, for: purpose } = {}) {
    return guard(async () => {
      const ctx = await kit.sessionOfRecord(id);
      if (purpose === "run") {
        const issued = await lifecycleOf(ctx).reissueToken({ id });
        return { ok: true, code: "reembed_token_issued", id, token: issued.token, expiresAt: issued.expiresAt };
      }
      if (purpose !== "discard-previous") throw refuse("denied_value");
      const reg = readReg();
      const held = reg.retained.some((entry) => entry.generation === (ctx.record.state === "rolled_back" ? ctx.record.target.generation : ctx.record.source.generation));
      if (!(ctx.record.state === "completed" || ctx.record.state === "rolled_back") || !held) throw refuse("discard_not_allowed");
      const issued = issueDiscardToken({ stateRoot, record: ctx.record, now });
      return { ok: true, code: "reembed_token_issued", id, token: issued.token, expiresAt: issued.expiresAt };
    });
  }

  // ── discard ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  function removeSideFiles(id) {
    for (const path of [resolveInside(stateRoot, "exclusions", `${id}.json`), strandedPath(id), resolveInside(stateRoot, "deleted-since-plan", `${id}.json`)]) {
      rmSync(path, { force: true });
    }
    removeConfirmationFiles({ stateRoot, id });
  }

  async function markDiscarded(ctx, id, receipt) {
    const current = ctx.stateStore.get(id);
    if (!current) return;
    await ctx.stateStore.update(id, { expectedRevision: current.revision, patch: { receipts: { ...(current.receipts || {}), ...receipt } } });
  }

  async function snapshotHint(want) {
    const location = kit.snapshots?.() ?? null;
    if (!location) return null;
    try {
      const list = await listSnapshots(location);
      const newest = list.reduce((max, entry) => Math.max(max, Date.parse(String(entry.createdAt)) || 0), 0);
      return { count: list.length, newestAgeMs: newest > 0 ? Math.max(0, now() - newest) : null, ...(want ? { listed: true } : {}) };
    } catch (error) {
      safeWarn(logger, "media.switch.snapshots", error);
      return null;
    }
  }

  async function discardTarget(ctx, record) {
    if (UNFINISHED.has(record.state)) throw refuse("discard_requires_cancel");
    if (MID_SWITCH.has(record.state)) throw refuse("discard_blocked_switching");
    if (record.state === "completed") throw refuse("discard_active_generation");
    const reg = readReg();
    if (reg.active.generation === record.target.generation || reg.retained.some((entry) => entry.generation === record.target.generation)) throw refuse("discard_active_generation");
    const result = await lifecycleOf(ctx).discard({ id: record.id });
    removeSideFiles(record.id);
    return { ok: true, code: "reembed_discarded", id: record.id, scope: "target", removed: result.removed === true, bytes: result.bytes ?? 0 };
  }

  const removeFromRetained = (generation, patch = null) => {
    const reg = readReg();
    const retained = reg.retained.flatMap((entry) => (entry.generation !== generation ? [entry] : (patch ? [{ ...entry, ...patch }] : [])));
    writeRegister({ baseDbPath, expectedEpoch: reg.epoch, active: reg.active, retained, now });
  };

  async function lifecycleOrFail() {
    const life = await kit.lifecycle?.();
    if (!life) throw refuse("runtime_unavailable");
    return life;
  }
  async function workspaceOf(agent) {
    const dir = await kit.workspaceDirOf?.(agent);
    if (!dir) throw refuse("workspace_unknown");
    return dir;
  }

  /** True while the store of this process still reads the root of the view (any generation, legacy or directory). */
  function storePins(space, view) {
    return space.store.tablesRoot(AGENT_FOR_ROOT) === view.tablesRoot();
  }

  async function discardRolledBack(ctx, record, { token: given, confirmUniqueRows, listSnapshots: wantList }) {
    if (record.receipts?.discarded) return { ok: true, code: "reembed_discarded", id: record.id, scope: "rolledBack", alreadyDiscarded: true };
    const reg = readReg();
    const entry = reg.retained.find((candidate) => candidate.role === "rolledBack" && candidate.generation === record.target.generation);
    if (!entry) throw refuse("discard_not_allowed");
    const checked = checkDiscardToken({ stateRoot, record, token: given, now });
    if (!checked.ok) throw refuse(checked.code);
    // An earlier call that stopped after the flag `discarding` (its rows are archived, the view is hidden from now on) only has the removal left.
    let uniqueCount = 0;
    if (entry.discarding !== true) {
      const space = await kit.getSpace();
      const views = space.store.views();
      const activeView = views.find((view) => view.role === "active");
      const rolledView = views.find((view) => view.generation === entry.generation);
      if (!rolledView) throw refuse("discard_not_allowed");
      // The store of this process may still read this generation (a rollback without restart): it cannot go before the restart.
      if (storePins(space, rolledView)) throw refuse("switch_pending_restart");
      const unique = [];
      for (const agent of new Set([...agentsOf(record), ...agentDirs(rolledView)])) {
        const have = new Set(await activeView.withReadDb(agent, async (db) => (await db.table.query().select(["id"]).toArray()).map((row) => row.id), []));
        for (const id of await rolledView.withReadDb(agent, async (db) => (await db.table.query().select(["id"]).toArray()).map((row) => row.id), [])) {
          if (!have.has(id)) unique.push({ agent, id });
        }
      }
      uniqueCount = unique.length;
      if (unique.length > 0 && confirmUniqueRows !== true) throw refuse("discard_blocked_unique_rows", { uniqueRows: unique.length });
      if (!audit({ event: "media.reembed.rolledback_discard", migrationId: record.id, generation: entry.generation, uniqueRows: unique.length })) throw refuse("audit_failed");
      const life = await lifecycleOrFail();
      for (const agent of new Set(unique.map((row) => row.agent))) {
        const out = await life.archiveRows({
          agentId: agent, view: rolledView, ids: unique.filter((row) => row.agent === agent).map((row) => row.id), archiveDir: kit.archiveDir(),
          workspaceDir: await workspaceOf(agent), source: "media.reembed.discard-rolledback", actor: "admin:operator", reason: "discard of a rolled-back media generation",
        });
        if (!out.ok) throw refuse("discard_incomplete");
      }
      consumeDiscardToken({ stateRoot, record, token: given, now });
      removeFromRetained(entry.generation, { discarding: true });
      await rolledView.close();
    } else {
      consumeDiscardToken({ stateRoot, record, token: given, now });
    }
    const protect = [readReg().active.generation, ...readReg().retained.map((other) => other.generation).filter((generation) => generation !== entry.generation)];
    const removed = await ctx.backend.removeGeneration(entry.generation, { protect });
    removeFromRetained(entry.generation);
    await markDiscarded(ctx, record.id, { targetCreated: false, discarded: { at: now(), generation: entry.generation, bytes: removed.bytes ?? 0, uniqueRowsArchived: uniqueCount } });
    removeSideFiles(record.id);
    const snapshots = await snapshotHint(wantList);
    return { ok: true, code: "reembed_discarded", id: record.id, scope: "rolledBack", uniqueRows: uniqueCount, bytes: removed.bytes ?? 0, ...(snapshots ? { snapshots } : {}) };
  }

  async function discardPrevious(ctx, record, { token: given, deleteStranded, listSnapshots: wantList }) {
    if (record.receipts?.discardedPrevious) return { ok: true, code: "reembed_discarded_previous", id: record.id, alreadyDiscarded: true };
    if (record.state !== "completed") throw refuse("discard_not_allowed");
    let reg = readReg();
    if (reg.active.generation !== record.target.generation) throw refuse("discard_not_allowed");
    const entry = reg.retained.find((candidate) => candidate.generation === record.source.generation && candidate.role !== "rolledBack");
    if (!entry) throw refuse("discard_not_allowed");
    if (hasUnresolvedMigration({ baseDbPath })) throw refuse("discard_blocked_switching");
    const checked = checkDiscardToken({ stateRoot, record, token: given, now });
    if (!checked.ok) throw refuse(checked.code);
    const life = await lifecycleOrFail();
    let deleted = 0;
    // An earlier call that stopped after the flag `discarding` (every row archived and checked) only has the removal left.
    if (entry.discarding !== true) {
      const space = await kit.getSpace();
      const views = space.store.views();
      const activeView = views.find((view) => view.role === "active");
      const oldView = views.find((view) => view.generation === entry.generation);
      // The legacy tables cannot go while this process still reads them (restart first).
      if (oldView && storePins(space, oldView)) throw refuse("switch_pending_restart");
      const strandedIds = new Set(readStranded(record.id).map((row) => `${row.agentId}:${row.id}`));
      // What the old view holds that the live room does not: the rows that stay behind (and rows nobody can explain).
      const ids = async (view, agent) => view.withReadDb(agent, async (db) => (await db.table.query().select(["id"]).toArray()).map((row) => row.id), []);
      const agents = new Set([...agentsOf(record), ...(oldView ? agentDirs(oldView) : [])]);
      const behind = [];
      const unexplained = [];
      if (oldView) {
        for (const agent of agents) {
          const live = new Set(await ids(activeView, agent));
          for (const id of await ids(oldView, agent)) {
            if (live.has(id)) continue;
            (strandedIds.has(`${agent}:${id}`) ? behind : unexplained).push({ agent, id });
          }
        }
      }
      if (unexplained.length > 0) throw refuse("previous_has_unexplained_rows", { rows: unexplained.length });
      if (behind.length > 0 && deleteStranded !== true) {
        const states = new Map(readStranded(record.id).map((row) => [`${row.agentId}:${row.id}`, row.state]));
        const counts = Object.fromEntries(STRANDED_STATES.map((state) => [state, 0]));
        for (const row of behind) counts[states.get(`${row.agent}:${row.id}`) ?? "rejected"] += 1;
        throw refuse("discard_blocked_stranded", { stranded: behind.length, byState: counts });
      }
      consumeDiscardToken({ stateRoot, record, token: given, now });
      removeFromRetained(entry.generation, { discardPending: true });
      for (const agent of new Set(behind.map((row) => row.agent))) {
        const rowIds = behind.filter((row) => row.agent === agent).map((row) => row.id);
        const out = await life.deleteMedia({
          agentId: agent, ids: rowIds, archiveDir: kit.archiveDir(), workspaceDir: await workspaceOf(agent), source: "media.reembed.discard-previous",
          actor: "admin:operator", reason: "discard of the previous media generation", onlyGenerations: [entry.generation],
        });
        // `not_found` for a row the old view still holds would let the removal go on without archive, tombstone and audit.
        if (!out.results.every((result) => result.state === "deleted")) throw refuse("discard_incomplete");
        deleted += out.results.length;
      }
      // Final check: the old view holds nothing that is not archived or live.
      if (oldView) {
        for (const agent of agents) {
          const live = new Set(await ids(activeView, agent));
          if ((await ids(oldView, agent)).some((id) => !live.has(id))) throw refuse("discard_incomplete");
        }
      }
      if (!audit({ event: "media.reembed.previous_discard", migrationId: record.id, generation: entry.generation, strandedDeleted: deleted })) throw refuse("audit_failed");
      removeFromRetained(entry.generation, { discarding: true });
      await oldView?.close();
    } else {
      consumeDiscardToken({ stateRoot, record, token: given, now });
    }
    let bytes = 0;
    if (entry.generation === LEGACY_MEDIA_GENERATION) {
      for (const agent of agentsOf(record)) {
        const out = await life.removeLegacyTables({ agentId: agent, workspaceDir: await workspaceOf(agent), actor: "admin:operator", reason: "discard of the previous media generation" });
        if (!out.ok) throw refuse(out.code === "restart_required" ? "switch_pending_restart" : "discard_incomplete");
      }
    } else {
      reg = readReg();
      const removed = await ctx.backend.removeGeneration(entry.generation, { protect: [reg.active.generation, ...reg.retained.map((other) => other.generation).filter((generation) => generation !== entry.generation)] });
      bytes = removed.bytes ?? 0;
    }
    removeFromRetained(entry.generation);
    await markDiscarded(ctx, record.id, { discardedPrevious: { at: now(), generation: entry.generation, strandedDeleted: deleted, bytes } });
    removeSideFiles(record.id);
    const snapshots = await snapshotHint(wantList);
    return { ok: true, code: "reembed_discarded_previous", id: record.id, strandedDeleted: deleted, ...(snapshots ? { snapshots } : {}) };
  }

  /**
   * Discard a generation.
   * @param {{id: string, scope?: "target"|"previous"|"rolledBack", token?: string, deleteStranded?: boolean, confirmUniqueRows?: boolean, listSnapshots?: boolean}} request
   */
  function discard(request = {}) {
    return guard(() => withMediaRoomLock(baseDbPath, async () => {
      const ctx = await kit.sessionOfRecord(request.id);
      const { record } = ctx;
      const scope = request.scope ?? (record.state === "rolled_back" ? "rolledBack" : "target");
      if (scope === "previous") return discardPrevious(ctx, record, request);
      if (scope === "rolledBack" || record.state === "rolled_back") {
        if (record.state !== "rolled_back") throw refuse("discard_not_allowed");
        return discardRolledBack(ctx, record, request);
      }
      if (scope !== "target") throw refuse("denied_value");
      return discardTarget(ctx, record);
    }));
  }

  /** Remove old cancelled or failed targets (dry run unless `apply`); a generation the register holds, or a record that is not cancelled or failed, is never a candidate. */
  function cleanup({ graceDays, apply = false } = {}) {
    return guard(() => withMediaRoomLock(baseDbPath, async () => {
      const ctx = await kit.sessionFor(kit.sourceFor());
      const life = lifecycleOf(ctx);
      const reg = readReg();
      const held = new Set([reg.active.generation, ...reg.retained.map((entry) => entry.generation)]);
      const records = ctx.stateStore.list().filter((record) => record.space === "media");
      const report = await life.cleanup({ ...(graceDays !== undefined ? { graceDays } : {}), apply: false });
      const candidates = report.candidates.filter((candidate) => !held.has(candidate.generation)
        && records.filter((record) => record.target?.generation === candidate.generation || record.source?.generation === candidate.generation)
          .every((record) => record.target?.generation === candidate.generation && (record.state === "cancelled" || record.state === "failed")));
      let removed = 0;
      let failed = 0;
      if (apply === true) {
        for (const candidate of candidates) {
          for (const record of records.filter((entry) => entry.target?.generation === candidate.generation)) {
            try { await discardTarget(ctx, record); removed += 1; } catch (error) { failed += 1; safeWarn(logger, "media.switch.cleanup", error, { code: error?.rejection?.code ?? error?.code }); }
          }
        }
      }
      return {
        ok: failed === 0, code: "reembed_cleanup", dryRun: apply !== true, graceDays: report.graceDays,
        candidates: { count: candidates.length, bytes: candidates.reduce((sum, candidate) => sum + (candidate.bytes ?? 0), 0) }, removed, failed,
        ...(failed > 0 ? { reason: "discard_incomplete" } : {}),
      };
    }));
  }

  /** Decide what a crash left in `switching`, `rollback_planned` or `rolling_back` (gateway start; the store answers `media_register_unresolved` until then). */
  async function recover() {
    if (!hasUnresolvedMigration({ baseDbPath })) return { ok: true, recovered: false };
    const record = await runRecovery();
    return { ok: true, recovered: true, state: record?.state ?? null };
  }

  return Object.freeze({
    switchGeneration, switchbackPreview, switchback, rollback, cancel, token, discard, cleanup, recover, shutdown: async () => {},
  });
}
