const REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const MIGRATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Create the fail-closed gate used for an atomic writer-generation switch. */
export function createMemoryMaintenanceGate({ now = Date.now, externalStatus = null } = {}) {
  if (typeof now !== "function") throw new TypeError("maintenance gate clock must be a function");
  if (externalStatus !== null && typeof externalStatus !== "function") {
    throw new TypeError("maintenance gate external status must be a function");
  }
  let lease = null;
  let retired = false;
  const pendingWrites = new Set();

  const validate = ({ reason, migrationId } = {}) => {
    if (typeof reason !== "string" || !REASON_PATTERN.test(reason)) {
      throw new Error("invalid maintenance gate reason");
    }
    if (typeof migrationId !== "string" || !MIGRATION_ID_PATTERN.test(migrationId)) {
      throw new Error("invalid maintenance gate migration id");
    }
    return { reason, migrationId };
  };

  const enter = async (input) => {
    const next = validate(input);
    if (lease) throw new Error("PLUR1BUS maintenance gate is already active");
    lease = Object.freeze({ ...next, since: now() });
    if (!pendingWrites.size) return;
    let timer;
    try {
      // The timeout exposed to a writer can precede native settlement.
      // Keep the source closed to new work while existing writes drain.
      await Promise.race([
        Promise.all(pendingWrites),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("memory writes have not settled"), {
            code: "reembedding_writes_pending", retryable: true,
          })), Math.min(input.timeoutMs ?? 30_000, 30_000));
        }),
      ]);
    } catch (error) {
      lease = null;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  const exit = async (input) => {
    const expected = validate(input);
    if (!lease) throw new Error("PLUR1BUS maintenance gate is not active");
    if (lease.reason !== expected.reason || lease.migrationId !== expected.migrationId) {
      throw new Error("PLUR1BUS maintenance gate lease mismatch");
    }
    lease = null;
  };

  const status = () => {
    if (lease) return Object.freeze({ active: true, reason: lease.reason, since: lease.since });
    if (!externalStatus) return Object.freeze({ active: false });
    const durable = externalStatus();
    if (!durable || durable.active !== true) return Object.freeze({ active: false });
    if (typeof durable.reason !== "string" || !REASON_PATTERN.test(durable.reason)) {
      throw new Error("invalid durable maintenance gate reason");
    }
    if (!Number.isFinite(durable.since)) throw new Error("invalid durable maintenance gate timestamp");
    return Object.freeze({ active: true, reason: durable.reason, since: durable.since });
  };

  /**
   * Writer check for non-hook paths (consolidation, compaction, dreaming, imports, crons): throws a retryable
   * `migration_switching` error while this process holds the gate. In memory only, so it is cheap on every write;
   * hooks and tools keep using `status()`, which also sees the durable switching state.
   */
  const assertWritable = (operation = "write") => {
    if (!lease && !retired) return;
    const error = new Error(`PLUR1BUS memory write "${String(operation).slice(0, 40)}" refused while re-embedding holds the maintenance gate`);
    error.code = "migration_switching";
    error.retryable = true;
    throw error;
  };

  // Called in the same synchronous turn as the final gate check and native submission.
  assertWritable.trackWrite = (promise) => {
    const settled = Promise.resolve(promise).then(() => {}, () => {});
    pendingWrites.add(settled);
    settled.then(() => pendingWrites.delete(settled));
  };
  // An old engine cannot write again while its replacement starts.
  const retireWriter = () => { retired = true; };
  return Object.freeze({ enter, exit, status, assertWritable, retireWriter });
}
