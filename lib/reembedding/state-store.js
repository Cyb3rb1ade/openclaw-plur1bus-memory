import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { securePath } from "../platform.js";
import { resolveInside } from "../sql-safety.js";
import { safeDebug } from "../safe-logging.js";

const SCHEMA_VERSION = 1;
const STATE_PARTS = Object.freeze(["control", "reembedding-state.json"]);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PLAN_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const STATES = new Set([
  "planned",
  "confirmed",
  "running",
  "validating",
  "ready_to_switch",
  "switching",
  "completed",
  "failed",
  "rollback_planned",
  "rolling_back",
  "rolled_back",
  "cancelled",
]);
const TRANSITIONS = new Map([
  // 7.27.0: "cancelled" is an operator end state; the target generation stays until discard.
  ["planned", new Set(["confirmed", "cancelled"])],
  ["confirmed", new Set(["running", "cancelled"])],
  ["running", new Set(["validating", "failed", "cancelled"])],
  // 7.27.0: validating -> running resumes a copy-driver migration whose process died during validation.
  ["validating", new Set(["ready_to_switch", "running", "failed", "cancelled"])],
  // 7.27.0: ready_to_switch -> running reopens a migration for a catch-up delta.
  // "failed" is for a target that turns out damaged while the switch copies the last changes.
  ["ready_to_switch", new Set(["switching", "running", "failed", "cancelled"])],
  ["switching", new Set(["completed", "failed"])],
  ["completed", new Set(["rollback_planned"])],
  // 7.27.0: rollback_planned -> completed is the startup recovery of a crash before the config was touched.
  ["rollback_planned", new Set(["rolling_back", "completed"])],
  // 7.27.0: rolling_back -> completed when the rollback did not take effect and the target stays active.
  ["rolling_back", new Set(["rolled_back", "failed", "completed"])],
]);
const TERMINAL_STATES = new Set(["completed", "failed", "rolled_back", "cancelled"]);
const EXPIRABLE_COORDINATOR_STATES = new Set([
  "planned",
  "confirmed",
  "running",
  "validating",
  "ready_to_switch",
]);
const EXPIRED_SUPERSESSION_ERROR = Object.freeze({ code: "expired_migration_superseded" });
const RECORD_FIELDS = new Set([
  "id",
  "state",
  "revision",
  "createdAt",
  "updatedAt",
  "planDigest",
  "confirmation",
  "source",
  "target",
  "cursor",
  "receipts",
  "error",
  "configRevision",
  "policyRevision",
  "space",
]);
const FORBIDDEN_STATE_KEYS = new Set([
  "apikey",
  "token",
  "resolvedsecret",
  "secretvalue",
  "credentialvalue",
]);

/**
 * A file or table that could not be read or written right now, for example on a full disk. It says nothing about the content: a copy stops
 * on it and is continued by the next start.
 * @param {"source_read_failed"|"target_access_failed"|"state_access_failed"} code
 * @param {Error} cause
 * @returns {Error}
 */
export function accessFailure(code, cause) {
  return Object.assign(new Error(`${code.replaceAll("_", " ")}: ${cause?.message ?? cause}`), { code, retryable: true, cause });
}

/** Whether the operating system refused a call; a missing file is a state of the store, not a refusal. */
export const isFileAccessError = (error) => typeof error?.syscall === "string" && error.code !== "ENOENT";

/** Run a file call; a refusal of the operating system becomes accessFailure(code). */
export function withFileAccess(code, work) {
  try {
    return work();
  } catch (error) {
    throw isFileAccessError(error) ? accessFailure(code, error) : error;
  }
}

/** Why a copy stopped, per state file, when the file itself could not take it: `{id, revision, error}`. */
const unsavedErrors = new Map();

function withUnsavedError(statePath, record) {
  const unsaved = unsavedErrors.get(statePath);
  return unsaved?.id === record.id && unsaved.revision === record.revision ? { ...record, error: unsaved.error } : record;
}

function emptyState() {
  return { schemaVersion: SCHEMA_VERSION, revision: 0, migrations: {} };
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function validateJsonValue(value, path = "migration") {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`invalid migration state number at ${path}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateJsonValue(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`invalid migration state value at ${path}`);
  }
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase();
    if (FORBIDDEN_STATE_KEYS.has(normalized)) {
      throw new Error(`secret-bearing migration state field is forbidden at ${path}.${key}`);
    }
    validateJsonValue(child, `${path}.${key}`);
  }
}

function validateConfirmation(value, planDigest) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid migration confirmation");
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "expiresAt,planDigest,schemaVersion,tokenHash") throw new Error("invalid migration confirmation fields");
  if (
    value.schemaVersion !== 1
    || value.planDigest !== planDigest
    || !/^[a-f0-9]{64}$/.test(value.tokenHash)
    || !Number.isSafeInteger(value.expiresAt)
    || value.expiresAt <= 0
  ) throw new Error("invalid migration confirmation");
  return structuredClone(value);
}

function validateRecord(raw, expectedId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid migration record");
  if (Object.keys(raw).some((key) => !RECORD_FIELDS.has(key))) throw new Error("invalid migration record field");
  if (typeof raw.id !== "string" || !ID_RE.test(raw.id) || raw.id !== expectedId) throw new Error("invalid migration id");
  if (!STATES.has(raw.state)) throw new Error("invalid migration state");
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 1) throw new Error("invalid migration revision");
  if (typeof raw.createdAt !== "string" || !Number.isFinite(Date.parse(raw.createdAt))) throw new Error("invalid migration createdAt");
  if (typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))) throw new Error("invalid migration updatedAt");
  if (typeof raw.planDigest !== "string" || !PLAN_DIGEST_RE.test(raw.planDigest)) throw new Error("invalid migration plan digest");
  // 7.27.0: `space` is only ever stored for a non-text space (absent means text), so a text-only store file stays readable by 7.26.x.
  if (raw.space !== undefined && raw.space !== "media") throw new Error("invalid migration space");
  validateJsonValue(raw);
  const output = structuredClone(raw);
  if (raw.confirmation !== undefined) output.confirmation = validateConfirmation(raw.confirmation, raw.planDigest);
  return output;
}

function validateState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid reembedding state");
  if (Object.keys(raw).sort().join(",") !== "migrations,revision,schemaVersion") {
    throw new Error("invalid reembedding state fields");
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) throw new Error("unsupported reembedding state schema");
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 0) throw new Error("invalid reembedding state revision");
  if (!raw.migrations || typeof raw.migrations !== "object" || Array.isArray(raw.migrations)) {
    throw new Error("invalid reembedding migrations");
  }
  const migrations = {};
  for (const [id, record] of Object.entries(raw.migrations)) migrations[id] = validateRecord(record, id);
  return { schemaVersion: SCHEMA_VERSION, revision: raw.revision, migrations };
}

// "constructor" is a valid ID and must read as unknown.
const recordOf = (state, id) => (Object.hasOwn(state.migrations, id) ? state.migrations[id] : undefined);

function readState(statePath) {
  if (!existsSync(statePath)) return emptyState();
  try {
    return validateState(JSON.parse(readFileSync(statePath, "utf8")));
  } catch (cause) {
    if (isFileAccessError(cause)) throw accessFailure("state_access_failed", cause);
    const error = new Error("malformed reembedding state");
    error.code = "reembedding_state_invalid";
    error.cause = cause;
    throw error;
  }
}

function writeStateAtomic(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  let descriptor;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    writeFileSync(descriptor, JSON.stringify(state), "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, statePath);
    securePath(statePath, { mode: 0o600 });
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    } catch (cleanupError) {
      error.cleanupError = cleanupError;
    }
    throw isFileAccessError(error) ? accessFailure("state_access_failed", error) : error;
  }
}

function revisionConflict(expectedRevision, current) {
  const error = new Error(`reembedding revision conflict: expected ${expectedRevision}, current ${current.revision}`);
  error.code = "reembedding_revision_conflict";
  error.current = deepFreeze(structuredClone(current));
  return error;
}

/**
 * Read the migration state file of a state root without creating anything (no directory, no file). A missing file reads as an empty
 * state; an invalid one throws `reembedding_state_invalid`, an unreadable one `state_access_failed`, with the same validation as the store itself.
 * @param {string} stateRoot State root of the migrations.
 * @returns {{schemaVersion: number, revision: number, migrations: Record<string, object>}} Validated state.
 */
export function readMigrationStateFile(stateRoot) {
  if (typeof stateRoot !== "string" || !stateRoot) throw new Error("reembedding stateRoot is required");
  // Fixed parts under the caller's root; `resolveInside` would need the root to exist, and this reader must not require or create it.
  // By its real path, under which the store of this process keeps an error that it could not save.
  const statePath = join(existsSync(stateRoot) ? realpathSync(stateRoot) : stateRoot, ...STATE_PARTS);
  const state = readState(statePath);
  return { ...state, migrations: Object.fromEntries(Object.entries(state.migrations).map(([id, record]) => [id, withUnsavedError(statePath, record)])) };
}

/** Create the single-writer durable migration state store. */
export function createMigrationStateStore({ stateRoot, now = Date.now, logger = null } = {}) {
  if (typeof stateRoot !== "string" || !stateRoot) throw new Error("reembedding stateRoot is required");
  if (typeof now !== "function") throw new Error("reembedding now must be a function");
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const statePath = resolveInside(stateRoot, ...STATE_PARTS);
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  let writeQueue = Promise.resolve();

  const enqueue = (work) => {
    const operation = writeQueue.then(work);
    writeQueue = operation.then(
      () => undefined,
      (error) => {
        safeDebug(logger, "reembedding-state.queue", error);
        return undefined;
      },
    );
    return operation;
  };
  const get = (id) => {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new Error("invalid migration id");
    const record = recordOf(readState(statePath), id);
    return record ? deepFreeze(structuredClone(withUnsavedError(statePath, record))) : null;
  };
  /** Show `error` on the record until its next write, when the file cannot take it (the disk that stopped the copy holds this file too). */
  const noteUnsavedError = (id, error) => {
    unsavedErrors.set(statePath, { id, revision: get(id).revision, error });
  };
  const list = () => deepFreeze(Object.values(readState(statePath).migrations)
    .map((record) => structuredClone(withUnsavedError(statePath, record)))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)));

  const create = (input) => enqueue(async () => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid migration record");
    if (input.state !== "planned") throw new Error("new migration must start planned");
    if (typeof input.id !== "string" || !ID_RE.test(input.id)) throw new Error("invalid migration id");
    const nowValue = now();
    const timestamp = new Date(nowValue).toISOString();
    const candidate = validateRecord({
      ...structuredClone(input),
      revision: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }, input.id);
    const state = readState(statePath);
    if (recordOf(state, input.id)) throw new Error("migration id already exists");
    const activeMigrations = Object.values(state.migrations)
      .filter((record) => !TERMINAL_STATES.has(record.state));
    // A copy the driver already runs (receipts.copy) holds hours of progress: it is cancelled or
    // discarded explicitly, never retired silently by a new plan.
    const canRetire = (record) => EXPIRABLE_COORDINATOR_STATES.has(record.state)
      && !record.receipts?.copy
      && Number.isSafeInteger(record.confirmation?.expiresAt)
      && nowValue >= record.confirmation.expiresAt;
    if (activeMigrations.some((record) => !canRetire(record))) {
      const error = new Error("another reembedding migration is active");
      error.code = "reembedding_active_conflict";
      throw error;
    }
    const migrations = { ...state.migrations };
    for (const current of activeMigrations) {
      migrations[current.id] = validateRecord({
        ...current,
        state: "failed",
        revision: current.revision + 1,
        updatedAt: timestamp,
        error: EXPIRED_SUPERSESSION_ERROR,
      }, current.id);
    }
    const next = {
      schemaVersion: SCHEMA_VERSION,
      revision: state.revision + 1,
      migrations: { ...migrations, [input.id]: candidate },
    };
    writeStateAtomic(statePath, next);
    return deepFreeze(structuredClone(candidate));
  });

  const update = (id, { expectedRevision, expectedState, patch = {} } = {}) => enqueue(async () => {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new Error("invalid migration id");
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("invalid expected migration revision");
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("invalid migration patch");
    for (const key of Object.keys(patch)) {
      if (!RECORD_FIELDS.has(key) || ["id", "state", "revision", "createdAt", "updatedAt", "planDigest"].includes(key)) {
        throw new Error(`invalid migration patch field: ${key}`);
      }
    }
    validateJsonValue(patch);
    const state = readState(statePath);
    const current = recordOf(state, id);
    if (!current) throw new Error("migration not found");
    if (current.revision !== expectedRevision) throw revisionConflict(expectedRevision, current);
    if (expectedState !== undefined && current.state !== expectedState) throw new Error("unexpected migration state");
    const candidate = validateRecord({
      ...current,
      ...structuredClone(patch),
      revision: current.revision + 1,
      updatedAt: new Date(now()).toISOString(),
    }, id);
    writeStateAtomic(statePath, {
      schemaVersion: SCHEMA_VERSION,
      revision: state.revision + 1,
      migrations: { ...state.migrations, [id]: candidate },
    });
    return deepFreeze(structuredClone(candidate));
  });

  const transition = (id, fromState, toState, { expectedRevision, patch = {} } = {}) => enqueue(async () => {
    if (!TRANSITIONS.get(fromState)?.has(toState)) {
      throw new Error(`invalid migration transition: ${fromState} -> ${toState}`);
    }
    const state = readState(statePath);
    const current = recordOf(state, id);
    if (!current) throw new Error("migration not found");
    if (current.revision !== expectedRevision) throw revisionConflict(expectedRevision, current);
    if (current.state !== fromState) throw new Error(`unexpected migration state: ${current.state}`);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("invalid migration patch");
    for (const key of Object.keys(patch)) {
      if (!RECORD_FIELDS.has(key) || ["id", "state", "revision", "createdAt", "updatedAt", "planDigest"].includes(key)) {
        throw new Error(`invalid migration patch field: ${key}`);
      }
    }
    validateJsonValue(patch);
    const candidate = validateRecord({
      ...current,
      ...structuredClone(patch),
      state: toState,
      revision: current.revision + 1,
      updatedAt: new Date(now()).toISOString(),
    }, id);
    writeStateAtomic(statePath, {
      schemaVersion: SCHEMA_VERSION,
      revision: state.revision + 1,
      migrations: { ...state.migrations, [id]: candidate },
    });
    return deepFreeze(structuredClone(candidate));
  });

  return Object.freeze({ statePath, get, list, create, update, transition, noteUnsavedError });
}
