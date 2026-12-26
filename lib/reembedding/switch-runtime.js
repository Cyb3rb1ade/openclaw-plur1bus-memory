import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import { redactError, safeWarn } from "../safe-logging.js";
import { confirmationRefused, verifyMigrationConfirmationBinding } from "./confirmation.js";

function coded(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function selectionFrom(record, side) {
  const value = record[side];
  return Object.freeze({
    generation: value.selection?.mode === "legacy" ? null : value.generation,
    fingerprint: value.fingerprint,
    fingerprintId: value.fingerprintId,
    ...(value.secretRef ? { secretRef: value.secretRef } : {}),
  });
}

function validateProbe(result) {
  if (!result || result.readiness !== true || result.store !== true || result.recall !== true) {
    throw new Error("PLUR1BUS target readiness, store, and recall probe failed");
  }
  return Object.freeze({ readiness: true, store: true, recall: true });
}

/** Build the official-config, maintenance-gated generation switch adapter. */
export function createReembeddingSwitchRuntime({
  stateStore,
  maintenanceGate,
  mutateSelection,
  verifySourceUnchanged = null,
  // 7.27.0: delta catch-up behind the gate (copy driver catchUpForSwitch); returns the record to continue with.
  // Takes precedence over verifySourceUnchanged. A throw leaves the migration ready_to_switch,
  // unless the target turned out damaged: that ends it.
  catchUpSource = null,
  // 7.27.0: Neo vector sidecar (lib/reembedding/neo-sidecar.js). prepare runs inside the gate before the config
  // write and throws when the Neo vectors are neither re-embedded nor skipped; revert undoes it.
  prepareNeoSidecar = null,
  revertNeoSidecar = null,
  readActiveSelection = null,
  generationExists = null,
  // Repeats every recorded deletion in the generation a rollback returns to; throws when one is left open.
  reapplyDeletions = null,
  // 7.27.0: the media space has profiles without a secret reference (local inference); it passes false. The text path keeps the default.
  requireRollbackCredential = true,
  now = Date.now,
  monotonicNow = () => performance.now(),
} = {}) {
  if (!stateStore || typeof stateStore.transition !== "function") throw new Error("reembedding state store is required");
  if (!maintenanceGate || typeof maintenanceGate.enter !== "function" || typeof maintenanceGate.exit !== "function") {
    throw new Error("PLUR1BUS maintenance gate is required");
  }
  if (typeof mutateSelection !== "function") throw new Error("OpenClaw config mutation capability is required");
  if (typeof now !== "function") throw new Error("reembedding switch clock is required");
  let active = null;

  const exclusive = async (operation) => {
    if (active) throw new Error("another reembedding switch is active");
    const promise = Promise.resolve().then(operation);
    active = promise;
    try { return await promise; } finally { if (active === promise) active = null; }
  };

  const switchGeneration = ({ id, token } = {}) => exclusive(async () => {
    let record = stateStore.get(id);
    if (!record) throw new Error("reembedding migration not found");
    if (record.state !== "ready_to_switch") throw new Error(`reembedding switch requires ready_to_switch state; found ${record.state}`);
    if (!record.receipts?.validation?.semanticRecall) throw new Error("reembedding switch requires a semantic recall validation receipt");
    if (requireRollbackCredential && !["local-transformers", "local-inference"].includes(record.source?.fingerprint?.provider) && !record.source?.secretRef) {
      throw new Error("a persistable rollback credential reference is required for the remote source provider");
    }
    if (!verifyMigrationConfirmationBinding(token, record.confirmation)) {
      throw confirmationRefused();
    }

    await maintenanceGate.enter({ reason: "reembedding_switch", migrationId: id });
    const gateSince = monotonicNow();
    let neoPrepared = false;
    try {
      // 7.27.0: optional guard (copy driver): writes after the validated freeze
      // are not in the target generation; refuse and ask for a catch-up.
      if (catchUpSource) {
        const caught = await catchUpSource(record);
        if (caught && typeof caught === "object" && caught.id === record.id) record = caught;
      } else if (verifySourceUnchanged) {
        await verifySourceUnchanged(record);
      }
      if (prepareNeoSidecar) neoPrepared = true;
      if (prepareNeoSidecar) await prepareNeoSidecar(record, { gateHeldMs: monotonicNow() - gateSince });
      record = await stateStore.transition(id, "ready_to_switch", "switching", { expectedRevision: record.revision });
      const targetSelection = selectionFrom(record, "target");
      await mutateSelection(targetSelection);
      maintenanceGate.retireWriter?.();
      // OpenClaw applies plugin config changes by activating a replacement
      // registry and disposing this runtime generation. The activated target
      // runtime owns the post-switch probe and durable completion transition.
      return stateStore.get(id);
    } catch (error) {
      if (neoPrepared && revertNeoSidecar) {
        try {
          const reverted = await revertNeoSidecar(stateStore.get(id) ?? record);
          if (reverted && reverted.complete === false) error.neoRevertIncomplete = reverted.failed ?? [];
        } catch (revertError) {
          // The space marker keeps the vectors of the other space out of recall; report it with the cause.
          error.neoRevertError = revertError;
        }
      }
      const current = stateStore.get(id);
      if (current?.state === "ready_to_switch" && error?.code === "target_damaged") {
        try {
          await stateStore.transition(id, "ready_to_switch", "failed", {
            expectedRevision: current.revision, patch: { error: { code: error.code, message: redactError(error).message.slice(0, 300) } },
          });
        } catch (stateError) {
          throw new AggregateError([error, stateError], "reembedding switch and state update failed");
        }
      }
      if (current?.state === "switching") {
        // The write failed and the config verifiably still names the source (and the Neo vectors are back): the
        // switch did not happen, so end it now instead of holding the gate until the next start.
        let configUntouched = false;
        if (readActiveSelection && !error.neoRevertError && !error.neoRevertIncomplete && error.code !== "neo_sidecar_pending") {
          try {
            configUntouched = ((await readActiveSelection())?.generation ?? null) === selectionFrom(current, "source").generation;
          } catch (readError) {
            // Unknown selection: keep the durable gate (the safe side) and report why.
            error.selectionReadError = readError;
          }
        }
        if (configUntouched) {
          try {
            await stateStore.transition(id, "switching", "failed", {
              expectedRevision: current.revision,
              patch: { error: { code: "switch_config_mutation_failed", rollbackRestored: true } },
            });
          } catch (stateError) {
            throw new AggregateError([error, stateError], "reembedding switch handoff and state update failed");
          }
          throw error;
        }
        try {
          await stateStore.update(id, {
            expectedRevision: current.revision,
            expectedState: "switching",
            patch: {
              error: {
                code: "switch_config_mutation_failed",
                rollbackRestored: false,
              },
            },
          });
        } catch (stateError) {
          throw new AggregateError([error, stateError], "reembedding switch handoff and state update failed");
        }
      }
      throw error;
    } finally {
      await maintenanceGate.exit({ reason: "reembedding_switch", migrationId: id });
    }
  });

  const planManualRollback = async ({ completedId, newMigrationId } = {}) => {
    const record = stateStore.get(completedId);
    if (!record) throw new Error("completed reembedding migration not found");
    if (record.state !== "completed") throw new Error("manual rollback requires a completed migration");
    if (typeof newMigrationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(newMigrationId)) {
      throw new Error("invalid reverse migration id");
    }
    const suffix = createHash("sha256")
      .update(`${record.target.generation}\0${record.source.fingerprintId}\0${newMigrationId}\0${now()}`)
      .digest("hex")
      .slice(0, 48);
    return Object.freeze({
      id: newMigrationId,
      sourceGeneration: record.target.generation,
      targetGeneration: `rollback-${suffix}`,
      target: Object.freeze({
        fingerprint: record.source.fingerprint,
        ...(record.source.secretRef ? { secretRef: record.source.secretRef } : {}),
      }),
      reverseOf: completedId,
    });
  };

  /**
   * 7.27.0: switch back to the previous embedding space without copying: the configured selection returns to the source
   * generation (or the legacy store) while that generation still exists. Writes made after the switch live only in the
   * target generation and are not in the older one; the caller has to acknowledge that. Deletions are kept.
   */
  const rollbackSwitch = ({ id, acknowledgeLostWrites = false } = {}) => exclusive(async () => {
    let record = stateStore.get(id);
    if (!record) throw coded("migration_not_found", "completed reembedding migration not found");
    if (record.state !== "completed") throw coded("rollback_not_allowed", `reembedding rollback requires a completed migration; found ${record.state}`);
    if (acknowledgeLostWrites !== true) {
      throw coded("rollback_requires_acknowledgement", "rolling back drops everything written or changed since the switch, deletions are kept; pass acknowledgeLostWrites: true");
    }
    const sourceSelection = selectionFrom(record, "source");
    if (readActiveSelection) {
      const active = (await readActiveSelection())?.generation ?? null;
      if (active !== record.target.generation) throw coded("rollback_target_not_active", "this migration's target is not the active generation any more");
    }
    if (sourceSelection.generation !== null && generationExists && !(await generationExists(sourceSelection.generation))) {
      throw coded("rollback_generation_missing", `the previous generation no longer exists: ${sourceSelection.generation}`);
    }
    await maintenanceGate.enter({ reason: "reembedding_rollback", migrationId: id });
    try {
      // Before anything changes: a failure leaves the target active and the migration completed, and a repeat is harmless.
      // Nothing can be deleted afterwards, the gate and then the state rolling_back hold writers off until the restart.
      await reapplyDeletions?.(sourceSelection);
      record = await stateStore.transition(id, "completed", "rollback_planned", { expectedRevision: record.revision });
      record = await stateStore.transition(id, "rollback_planned", "rolling_back", {
        expectedRevision: record.revision,
        patch: { error: null, receipts: { ...(record.receipts || {}), rollback: { at: now(), lostWritesAcknowledged: true } } },
      });
      try {
        await mutateSelection(sourceSelection);
        maintenanceGate.retireWriter?.();
      } catch (error) {
        // As in the switch: a failed write may still have reached the config. Only a config that verifiably names the target means that nothing
        // happened; otherwise the record stays rolling_back and the recovery of the next start decides.
        let configUntouched = false;
        if (readActiveSelection) {
          try {
            configUntouched = ((await readActiveSelection())?.generation ?? null) === selectionFrom(record, "target").generation;
          } catch (readError) {
            error.selectionReadError = readError;
          }
        }
        const patch = { error: { code: "rollback_config_mutation_failed", rollbackRestored: configUntouched } };
        try {
          if (configUntouched) await stateStore.transition(id, "rolling_back", "completed", { expectedRevision: record.revision, patch });
          else await stateStore.update(id, { expectedRevision: record.revision, expectedState: "rolling_back", patch });
        } catch (stateError) {
          throw new AggregateError([error, stateError], "reembedding rollback handoff and state update failed");
        }
        throw error;
      }
      // The activated source runtime reconciles rolling_back (probe, then rolled_back).
      return stateStore.get(id);
    } finally {
      await maintenanceGate.exit({ reason: "reembedding_rollback", migrationId: id });
    }
  });

  const status = async (id) => stateStore.get(id);
  return Object.freeze({ switchGeneration, rollbackSwitch, planManualRollback, status });
}

/** Reconcile a durable switch only after OpenClaw activates the replacement plugin runtime. */
export function createReembeddingSwitchRecovery({
  stateStore,
  readActiveSelection,
  mutateSelection,
  probeRuntime,
  revertNeoSidecar = null,
  appendAudit = null,
  logger = null,
  now = Date.now,
} = {}) {
  if (!stateStore || typeof stateStore.get !== "function" || typeof stateStore.list !== "function") {
    throw new Error("reembedding state store is required");
  }
  if (typeof readActiveSelection !== "function") throw new Error("active selection reader is required");
  if (typeof mutateSelection !== "function") throw new Error("OpenClaw config mutation capability is required");
  if (typeof probeRuntime !== "function") throw new Error("PLUR1BUS runtime probe capability is required");

  let activeTask = null;
  let stopped = false;

  const probeSelection = async (record, side, rollback) => {
    const selection = selectionFrom(record, side);
    return validateProbe(await probeRuntime({
      expectedGeneration: selection.generation,
      fingerprint: record[side].fingerprint,
      ...(record[side].secretRef ? { secretRef: record[side].secretRef } : {}),
      migrationId: record.id,
      rollback,
    }));
  };

  const updateSwitchError = async (record, code) => stateStore.update(record.id, {
    expectedRevision: record.revision,
    expectedState: "switching",
    patch: { error: { code, rollbackRestored: false } },
  });

  const updateRollbackError = async (record, code) => stateStore.update(record.id, {
    expectedRevision: record.revision,
    expectedState: "rolling_back",
    patch: { error: { code, rollbackRestored: false } },
  });

  // Revert the Neo sidecar without letting a failure turn into a probe failure. Returns true when incomplete.
  const revertNeoSafely = async (record) => {
    if (!revertNeoSidecar) return false;
    try {
      const result = await revertNeoSidecar(record);
      return result?.complete === false;
    } catch {
      return true;
    }
  };

  /** 7.27.0: reconcile a durable backward switch (rolling_back) once the replacement runtime is up. */
  const reconcileRollback = async (record) => {
    const activeGeneration = (await readActiveSelection())?.generation ?? null;
    const sourceSelection = selectionFrom(record, "source");
    const targetSelection = selectionFrom(record, "target");
    const restorePending = record.error?.code === "rollback_probe_failed_pending_restore";
    if (activeGeneration === sourceSelection.generation && !restorePending) {
      let probe = null;
      let probeError = null;
      try {
        probe = await probeSelection(record, "source", true);
      } catch (error) {
        probeError = error;
      }
      if (!probeError) {
        // A failed Neo revert is its own outcome: the config stays on the source, the marker keeps the vectors masked.
        const neoIncomplete = await revertNeoSafely(record);
        return stateStore.transition(record.id, "rolling_back", "rolled_back", {
          expectedRevision: record.revision,
          patch: {
            error: neoIncomplete ? { code: "rollback_neo_revert_failed", rollbackRestored: true } : null,
            receipts: { ...(record.receipts || {}), rollbackSwitch: { ...probe, generation: sourceSelection.generation } },
          },
        });
      }
      {
        const current = await updateRollbackError(record, "rollback_probe_failed_pending_restore");
        try {
          await mutateSelection(targetSelection);
          return stateStore.get(record.id);
        } catch (restoreError) {
          await stateStore.transition(record.id, "rolling_back", "failed", {
            expectedRevision: current.revision,
            patch: { error: { code: "rollback_restore_failed", rollbackRestored: false } },
          });
          throw new AggregateError([probeError, restoreError], "reembedding rollback probe and restore failed");
        }
      }
    }
    if (activeGeneration === targetSelection.generation) {
      let code = "rollback_not_activated";
      if (restorePending) {
        try {
          await probeSelection(record, "target", false);
        } catch (probeError) {
          await stateStore.transition(record.id, "rolling_back", "failed", {
            expectedRevision: record.revision,
            patch: { error: { code: "rollback_restore_probe_failed", rollbackRestored: false } },
          });
          throw probeError;
        }
        code = "rollback_probe_failed";
      }
      return stateStore.transition(record.id, "rolling_back", "completed", {
        expectedRevision: record.revision,
        patch: { error: { code, rollbackRestored: true } },
      });
    }
    throw new Error("active generation selection drift during durable reembedding rollback recovery");
  };

  const auditRecovery = (entry) => {
    if (!appendAudit) return;
    try {
      if (!appendAudit({ ...entry, at: now() })) safeWarn(logger, "reembedding recovery audit", new Error("audit write refused"));
    } catch (error) {
      safeWarn(logger, "reembedding recovery audit", error);
    }
  };

  /**
   * A crash between rollback_planned and rolling_back: the config was never written (the write follows the second
   * transition), so the target stays active and the migration ends completed again. A selection that already names
   * another generation is reconciled like a running rollback. Idempotent: the next start finds the record resolved.
   */
  const reconcileRollbackPlanned = async (record) => {
    const activeGeneration = (await readActiveSelection())?.generation ?? null;
    const targetSelection = selectionFrom(record, "target");
    const interrupted = activeGeneration === targetSelection.generation;
    auditRecovery({
      event: "reembedding.rollback_planned_recovered",
      migrationId: record.id,
      outcome: interrupted ? "completed" : "rolling_back",
    });
    if (interrupted) {
      return stateStore.transition(record.id, "rollback_planned", "completed", {
        expectedRevision: record.revision,
        patch: { error: { code: "rollback_interrupted", rollbackRestored: true } },
      });
    }
    const rolling = await stateStore.transition(record.id, "rollback_planned", "rolling_back", {
      expectedRevision: record.revision,
      patch: { error: null, receipts: { ...(record.receipts || {}), rollback: { at: now(), recoveredAfterCrash: true } } },
    });
    return reconcileRollback(rolling);
  };

  // Migrations that ended (or never switched) must not keep an adopted Neo sidecar while the config names another
  // generation: a crash between the adoption and the config write, or inside a revert, leaves it behind.
  const revertStaleNeoSidecars = async (list) => {
    const candidates = list.filter((record) => ["failed", "cancelled", "rolled_back"].includes(record.state));
    if (candidates.length === 0) return;
    let activeGeneration;
    try {
      activeGeneration = (await readActiveSelection())?.generation ?? null;
    } catch (error) {
      safeWarn(logger, "reembedding recovery selection read", error);
      return;
    }
    for (const record of candidates) {
      // Unknown or equal to the target: the config may still serve the adopted vectors; leave them.
      if (!record.target || activeGeneration === selectionFrom(record, "target").generation) continue;
      // A later migration that reached the switch owns the live Neo sidecar now; this record's backup is stale.
      if (list.some((other) => other.id !== record.id && other.createdAt > record.createdAt
        && ["switching", "completed", "rollback_planned", "rolling_back"].includes(other.state))) continue;
      if (await revertNeoSafely(record)) auditRecovery({ event: "reembedding.neo_revert_incomplete", migrationId: record.id });
    }
  };

  const reconcile = async () => {
    const list = stateStore.list();
    const record = list.find((candidate) => candidate.state === "switching") || null;
    if (!record) {
      // A crash between the Neo adoption and the switching transition leaves an adopted sidecar behind a
      // ready_to_switch migration; the config never changed, so give the previous vectors back.
      for (const pending of list.filter((candidate) => candidate.state === "ready_to_switch")) await revertNeoSafely(pending);
      await revertStaleNeoSidecars(list);
      const planned = list.find((candidate) => candidate.state === "rollback_planned");
      if (planned) return reconcileRollbackPlanned(planned);
      const rolling = list.find((candidate) => candidate.state === "rolling_back");
      return rolling ? reconcileRollback(rolling) : null;
    }
    const activeGeneration = (await readActiveSelection())?.generation ?? null;
    const targetSelection = selectionFrom(record, "target");
    const sourceSelection = selectionFrom(record, "source");
    const rollbackPending = [
      "switch_probe_failed_pending_rollback",
      "switch_rollback_config_mutation_failed",
    ].includes(record.error?.code);

    if (activeGeneration === targetSelection.generation && rollbackPending) {
      try {
        await mutateSelection(sourceSelection);
        return stateStore.get(record.id);
      } catch (rollbackMutationError) {
        await updateSwitchError(record, "switch_rollback_config_mutation_failed");
        throw rollbackMutationError;
      }
    }

    if (activeGeneration === targetSelection.generation && !rollbackPending) {
      try {
        const probe = await probeSelection(record, "target", false);
        return stateStore.transition(record.id, "switching", "completed", {
          expectedRevision: record.revision,
          patch: {
            error: null,
            receipts: {
              ...(record.receipts || {}),
              switch: { ...probe, generation: record.target.generation },
            },
          },
        });
      } catch (probeError) {
        let current = await updateSwitchError(record, "switch_probe_failed_pending_rollback");
        try {
          await mutateSelection(sourceSelection);
          return stateStore.get(record.id);
        } catch (rollbackMutationError) {
          current = await updateSwitchError(current, "switch_rollback_config_mutation_failed");
          throw new AggregateError(
            [probeError, rollbackMutationError],
            "reembedding target probe and rollback config mutation failed",
          );
        }
      }
    }

    if (activeGeneration === sourceSelection.generation) {
      try {
        await probeSelection(record, "source", true);
      } catch (rollbackProbeError) {
        await updateSwitchError(record, "switch_rollback_probe_failed");
        throw rollbackProbeError;
      }
      const neoIncomplete = await revertNeoSafely(record);
      return stateStore.transition(record.id, "switching", "failed", {
        expectedRevision: record.revision,
        patch: {
          error: {
            code: rollbackPending ? "switch_probe_failed" : "switch_target_not_activated",
            rollbackRestored: true,
            ...(neoIncomplete ? { neoRevertIncomplete: true } : {}),
          },
        },
      });
    }

    throw new Error("active generation selection drift during durable reembedding switch recovery");
  };

  const start = () => {
    if (stopped) throw new Error("reembedding switch recovery is stopped");
    if (!activeTask) activeTask = reconcile();
    return activeTask;
  };
  const shutdown = async () => {
    stopped = true;
    if (activeTask) await activeTask;
  };
  return Object.freeze({ start, shutdown });
}
