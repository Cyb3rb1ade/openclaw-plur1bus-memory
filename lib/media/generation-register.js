/**
 * lib/media/generation-register.js: the room register of the media space (design media-switch-design.md section 1, package B1-13a).
 *
 * One global file `<baseDbPath>/_media-reembedding/media-space/control/active-generation.json` names the generation whose tables the media
 * store reads: `{schemaVersion, epoch, active, retained[], updatedAt}`. Tables follow the register, blob copies always stay in
 * `_media/<agent>/blobs` (a generation holds tables only). A missing file means the legacy room `_media/<agent>`, but only while the media
 * state file holds no switching, completed or rollback record: then the store fails closed with `media_register_missing`. A file that
 * does not parse or whose generation does not match its manifest is `media_register_invalid`; there is never a silent fall back to the
 * old room, because new media would land in a room the register has retired.
 *
 * Reading never creates anything. Writing is atomic (temp file, fsync, rename, fsync of the directory; mode 0600) and compare-and-set on
 * `epoch` (`media_register_conflict`). The lifecycle actions of one media room run under `withMediaRoomLock` (a second caller is refused
 * with `action_in_progress`, never queued).
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()`); nothing here runs at registration.
 */

import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeTmpOnErrorSync } from "../atomic-file.js";
import { securePath } from "../platform.js";
import { identityId } from "../providers/embedding-identity.js";
import { embeddingFingerprintId } from "../reembedding/fingerprint.js";
import { resolveEmbeddingGenerationLayout } from "../reembedding/generation-layout.js";
import { readMigrationStateFile } from "../reembedding/state-store.js";
import { resolveNamespaceLayout } from "../namespace-config.js";
import { resolveInside, safeAgentId } from "../sql-safety.js";
import { safeDebug, safeWarn } from "../safe-logging.js";
import { MEDIA_STORE_DIRNAME, MEDIA_VECTOR_DIM } from "../../engine/store/media-db.js";
import { mediaIdentityFromFingerprint } from "./reembed.js";

/** Name of the legacy room: the tables of `_media/<agent>` (the source of every first migration uses the same literal). */
export const LEGACY_MEDIA_GENERATION = "generation-active";
/** Directory below `baseDbPath` that holds the media migrations (same name as in `reembed-runtime.js`). */
export const MEDIA_REGISTER_STATE_DIRNAME = "_media-reembedding";
/** File name of the register inside the control directory. */
export const MEDIA_REGISTER_FILE = "active-generation.json";
/** Roles of `retained[]`. */
export const MEDIA_RETAINED_ROLES = Object.freeze(["previous", "holder", "rolledBack"]);
/** Migration states that make a missing register an error (the register must exist after the first switch). */
const SWITCHED_STATES = new Set(["switching", "completed", "rollback_planned", "rolling_back", "rolled_back"]);
/** Migration states for which the register and the state file may disagree until the recovery decided. */
const UNRESOLVED_STATES = new Set(["switching", "rollback_planned", "rolling_back"]);

const GENERATION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FINGERPRINT_ID_RE = /^embedding:v1:sha256:[a-f0-9]{64}$/;
const MIGRATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Error with a closed code (no path, no text of a cause in the message). */
function registerError(code, extra = {}) {
  return Object.assign(new Error(code), { code, ...extra });
}

/**
 * Paths of the register of one base path. Fixed names under the base path, no caller-supplied part.
 * @param {string} baseDbPath
 * @returns {{stateRoot: string, controlDir: string, registerPath: string}}
 */
export function mediaRegisterPaths(baseDbPath) {
  if (typeof baseDbPath !== "string" || !baseDbPath) throw new TypeError("media register needs a base path");
  const stateRoot = join(baseDbPath, MEDIA_REGISTER_STATE_DIRNAME, "media-space");
  const controlDir = join(stateRoot, "control");
  return { stateRoot, controlDir, registerPath: join(controlDir, MEDIA_REGISTER_FILE) };
}

function plainInteger(value, min = 0) {
  return Number.isSafeInteger(value) && value >= min;
}

function checkFingerprint(entry) {
  if (!FINGERPRINT_ID_RE.test(entry.fingerprintId)) throw new Error("fingerprint id");
  if (!entry.fingerprint || typeof entry.fingerprint !== "object" || Array.isArray(entry.fingerprint)) throw new Error("fingerprint");
  if (embeddingFingerprintId(entry.fingerprint) !== entry.fingerprintId) throw new Error("fingerprint id does not match");
}

/** Identity of a register entry, always recomputed from its fingerprint. */
function identityOfEntry(entry) {
  return mediaIdentityFromFingerprint(entry.fingerprint);
}

function validateActive(active) {
  if (!active || typeof active !== "object" || Array.isArray(active)) throw new Error("active");
  if (typeof active.generation !== "string" || !(active.generation === LEGACY_MEDIA_GENERATION || GENERATION_RE.test(active.generation))) throw new Error("generation");
  checkFingerprint(active);
  if (active.dimensions !== MEDIA_VECTOR_DIM) throw new Error("dimensions");
  if (active.migrationId !== undefined && active.migrationId !== null && !(typeof active.migrationId === "string" && MIGRATION_ID_RE.test(active.migrationId))) throw new Error("migrationId");
  if (!plainInteger(active.since)) throw new Error("since");
  // The identity id is a check value: a register whose fingerprint yields another identity is damaged.
  if (typeof active.identityId !== "string" || identityId(identityOfEntry(active)) !== active.identityId) throw new Error("identity id does not match");
}

function validateRetained(list) {
  if (!Array.isArray(list)) throw new Error("retained");
  let previous = 0;
  const seen = new Set();
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("retained entry");
    if (typeof entry.generation !== "string" || !(entry.generation === LEGACY_MEDIA_GENERATION || GENERATION_RE.test(entry.generation))) throw new Error("retained generation");
    if (!MEDIA_RETAINED_ROLES.includes(entry.role)) throw new Error("retained role");
    if (entry.role === "previous") previous += 1;
    // Structural only: the directory of a retained generation is resolved lazily, so a crash in the middle of a discard cannot brick the store.
    if (!FINGERPRINT_ID_RE.test(entry.fingerprintId) || !entry.fingerprint || typeof entry.fingerprint !== "object" || Array.isArray(entry.fingerprint)) throw new Error("retained fingerprint");
    if (typeof entry.identityId !== "string" || !entry.identityId) throw new Error("retained identity");
    if (!plainInteger(entry.strandedRows ?? 0) || typeof (entry.discardPending ?? false) !== "boolean" || typeof (entry.discarding ?? false) !== "boolean") throw new Error("retained counters");
    if (seen.has(entry.generation)) throw new Error("retained duplicate");
    seen.add(entry.generation);
  }
  if (previous > 1) throw new Error("retained previous");
}

function validateRegister(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("register");
  if (raw.schemaVersion !== 1) throw new Error("schemaVersion");
  if (!plainInteger(raw.epoch, 1)) throw new Error("epoch");
  validateActive(raw.active);
  validateRetained(raw.retained);
  if (raw.retained.some((entry) => entry.generation === raw.active.generation)) throw new Error("active generation is retained");
  if (!plainInteger(raw.updatedAt)) throw new Error("updatedAt");
  return raw;
}

/** The migration states of the media state file, or null without a file. An unreadable file throws `media_register_missing`'s sibling check below. */
function readStates(baseDbPath) {
  const { stateRoot } = mediaRegisterPaths(baseDbPath);
  const state = readMigrationStateFile(stateRoot);
  return Object.values(state.migrations).map((record) => record.state);
}

/**
 * Read the register. Synchronous, creates nothing.
 * @param {{baseDbPath: string}} input
 * @returns {{present: boolean, epoch: number, active: object, retained: object[], updatedAt: number}} A missing file reads as epoch 0, the legacy room and no retained generation.
 * @throws {Error} `media_register_invalid` (unreadable, damaged, identity does not match) or `media_register_missing` (no file, but a switched migration exists).
 */
export function readRegister({ baseDbPath }) {
  const { registerPath } = mediaRegisterPaths(baseDbPath);
  let text;
  try {
    text = readFileSync(registerPath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw registerError("media_register_invalid", { cause: error });
    let states;
    try {
      states = readStates(baseDbPath);
    } catch (stateError) {
      // Without a register the state file is the only proof that nothing was switched: unreadable means unproven.
      throw registerError("media_register_missing", { cause: stateError });
    }
    if (states.some((state) => SWITCHED_STATES.has(state))) throw registerError("media_register_missing");
    return Object.freeze({ present: false, epoch: 0, active: Object.freeze({ generation: LEGACY_MEDIA_GENERATION }), retained: Object.freeze([]), updatedAt: 0 });
  }
  let parsed;
  try {
    parsed = validateRegister(JSON.parse(text));
  } catch (cause) {
    throw registerError("media_register_invalid", { cause });
  }
  return Object.freeze({ present: true, epoch: parsed.epoch, active: parsed.active, retained: Object.freeze(parsed.retained), updatedAt: parsed.updatedAt });
}

/**
 * True while a switch or a rollback of the media state file has not been decided (the store answers `media_register_unresolved`); an unreadable state file counts as undecided.
 * @param {{baseDbPath: string}} input
 * @returns {boolean}
 */
export function hasUnresolvedMigration({ baseDbPath }) {
  try {
    return readStates(baseDbPath).some((state) => UNRESOLVED_STATES.has(state));
  } catch (error) {
    // An unreadable state file proves nothing: with a register present the decision may still be open, so the store stays closed (same rule as `readRegister` without a register).
    safeWarn(null, "media.register.state", error);
    return true;
  }
}

/**
 * Write the register atomically with a compare-and-set on the epoch.
 * @param {object} input
 * @param {string} input.baseDbPath
 * @param {number} input.expectedEpoch Epoch the caller read (0 for no file); a different one in the file is `media_register_conflict`.
 * @param {object} input.active New active entry (`generation`, `fingerprintId`, `fingerprint`, `identityId`, `dimensions`, `migrationId`, `since`).
 * @param {object[]} [input.retained] New retained list.
 * @param {() => number} [input.now]
 * @param {(stage: string) => void} [input.hook] Test hook called before `rename` (stage `before-rename`).
 * @returns {object} The register as written.
 */
export function writeRegister({ baseDbPath, expectedEpoch, active, retained = [], now = Date.now, hook = null }) {
  const { controlDir, registerPath } = mediaRegisterPaths(baseDbPath);
  if (!plainInteger(expectedEpoch)) throw new TypeError("media register write needs expectedEpoch");
  let current;
  try {
    current = readRegister({ baseDbPath });
  } catch (error) {
    // The first write happens while the migration is already `switching`: no file yet is exactly what the caller expects (epoch 0).
    if (error?.code !== "media_register_missing" || expectedEpoch !== 0) throw error;
    current = { epoch: 0 };
  }
  if (current.epoch !== expectedEpoch) throw registerError("media_register_conflict");
  const next = { schemaVersion: 1, epoch: expectedEpoch + 1, active: structuredClone(active), retained: structuredClone(retained), updatedAt: now() };
  try {
    validateRegister(next);
  } catch (cause) {
    throw registerError("media_register_invalid", { cause });
  }
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  const temp = `${registerPath}.${process.pid}.tmp`;
  // A leftover temp file of a crashed write is replaced, never a reason to refuse.
  rmSync(temp, { force: true });
  removeTmpOnErrorSync(temp, () => {
    const descriptor = openSync(temp, "w", 0o600);
    try {
      writeFileSync(descriptor, JSON.stringify(next), "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    hook?.("before-rename");
    renameSync(temp, registerPath);
  });
  securePath(registerPath, { mode: 0o600 });
  try {
    const directory = openSync(dirname(registerPath), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } catch (error) {
    // Not every platform can fsync a directory; the rename itself is already the commit point.
    safeDebug(null, "media.register.dirsync", error);
  }
  return Object.freeze({ present: true, epoch: next.epoch, active: next.active, retained: Object.freeze(next.retained), updatedAt: next.updatedAt });
}

const LOCKS = new Map();

/**
 * Run one lifecycle action of a media room under the process-wide mutex of that room. A second caller is refused, not queued.
 * @template T
 * @param {string} baseDbPath
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @throws {Error} `action_in_progress` while another action of the room runs.
 */
export async function withMediaRoomLock(baseDbPath, fn) {
  const key = mediaRegisterPaths(baseDbPath).stateRoot;
  if (LOCKS.has(key)) throw registerError("action_in_progress", { retryable: true });
  LOCKS.set(key, true);
  try {
    return await fn();
  } finally {
    LOCKS.delete(key);
  }
}

function generationRoot(baseDbPath, generation) {
  const { stateRoot } = mediaRegisterPaths(baseDbPath);
  return { stateRoot, namespaceLayout: resolveNamespaceLayout(stateRoot), generation };
}

/**
 * Directory that holds the tables (`<root>/<agent>/memories.lance`) of one generation.
 * The legacy room is `_media`; any other generation is resolved and checked against its manifest (space, fingerprint, dimension).
 * @param {string} baseDbPath
 * @param {{generation: string, fingerprintId?: string, dimensions?: number}} entry
 * @returns {string}
 * @throws {Error} `media_register_invalid` when the directory or the manifest does not match.
 */
export function resolveTablesRoot(baseDbPath, entry) {
  if (entry.generation === LEGACY_MEDIA_GENERATION) return join(baseDbPath, MEDIA_STORE_DIRNAME);
  const { stateRoot, namespaceLayout } = generationRoot(baseDbPath, entry.generation);
  try {
    return resolveEmbeddingGenerationLayout({
      stateRoot, namespaceLayout, space: "media",
      selection: { activeGeneration: entry.generation, fingerprintId: entry.fingerprintId, dimensions: entry.dimensions ?? MEDIA_VECTOR_DIM },
    }).activeRoot;
  } catch (cause) {
    throw registerError("media_register_invalid", { cause });
  }
}

/**
 * Key of the room a register names: whether the file exists, the generation and its fingerprint. A discard bumps the epoch without changing it,
 * so a restart is needed only when the key changed since the store was built.
 * @param {{present: boolean, active: {generation: string, fingerprintId?: string}}} register Result of `readRegister`.
 * @returns {string}
 */
export function roomKey(register) {
  return `${register.present}|${register.active.generation}|${register.active.fingerprintId ?? ""}`;
}

/**
 * Whether a generation directory still stands as a plain directory (never creates anything).
 * @param {string} baseDbPath
 * @param {string} generation
 * @returns {boolean}
 */
export function generationDirectoryExists(baseDbPath, generation) {
  if (generation === LEGACY_MEDIA_GENERATION) return true;
  try {
    const { stateRoot } = mediaRegisterPaths(baseDbPath);
    const stat = lstatSync(resolveInside(stateRoot, "generations", generation));
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") safeDebug(null, "media.register.generation", error);
    return false;
  }
}

/**
 * Resolve the roots of the media room: the active generation and the retained ones. Throws for a damaged or missing register.
 * Retained entries resolve their tables root lazily (`tablesRoot()` throws `media_register_invalid` when the directory is gone).
 * @param {{baseDbPath: string}} input
 * @returns {{present: boolean, legacy: boolean, epoch: number, active: object, retained: object[], unresolved: boolean}}
 *   Entries carry `generation`, `tablesRoot()` and `identity()` (the identity of the generation); the active entry's are resolved at once.
 */
export function resolveMediaRoots({ baseDbPath }) {
  const register = readRegister({ baseDbPath });
  const entryOf = (entry, extra = {}) => {
    const hasFingerprint = Boolean(entry.fingerprint);
    return Object.freeze({
      generation: entry.generation,
      fingerprintId: entry.fingerprintId ?? null,
      identity: () => (hasFingerprint ? identityOfEntry(entry) : null),
      tablesRoot: () => resolveTablesRoot(baseDbPath, entry),
      ...extra,
    });
  };
  const active = entryOf(register.active);
  // The active tables root is checked now: a register that names a missing or foreign generation never opens a pool.
  active.tablesRoot();
  return Object.freeze({
    present: register.present,
    legacy: register.active.generation === LEGACY_MEDIA_GENERATION,
    epoch: register.epoch,
    active,
    retained: Object.freeze(register.retained.map((entry) => entryOf(entry, {
      role: entry.role, strandedRows: entry.strandedRows ?? 0, discardPending: entry.discardPending === true, discarding: entry.discarding === true,
    }))),
    unresolved: hasUnresolvedMigration({ baseDbPath }),
  });
}

/**
 * Blob root of an agent: it never follows the register (a generation holds tables only).
 * @param {string} baseDbPath
 * @param {string} agentId Validated agent id.
 * @returns {string}
 */
export function resolveBlobRoot(baseDbPath, agentId) {
  return join(baseDbPath, MEDIA_STORE_DIRNAME, safeAgentId(agentId), "blobs");
}

/**
 * Generation directories on disk that the register does not name (an open, cancelled or failed target): delete views read them so a hard
 * delete reaches every copy of a row. The disk is the truth, not the register. A manifest without an identity is skipped (it cannot be opened).
 * @param {{baseDbPath: string}} input
 * @returns {Array<{generation: string, tablesRoot: () => string, identity: () => object}>}
 */
export function listTargetGenerations({ baseDbPath }) {
  const { stateRoot } = mediaRegisterPaths(baseDbPath);
  let names;
  try {
    names = readdirSync(join(stateRoot, "generations"));
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") safeDebug(null, "media.register.targets", error);
    return [];
  }
  const named = new Set();
  try {
    const register = readRegister({ baseDbPath });
    named.add(register.active.generation);
    for (const entry of register.retained) named.add(entry.generation);
  } catch (error) {
    safeDebug(null, "media.register.targets", error);
  }
  const out = [];
  for (const generation of names.sort()) {
    if (named.has(generation) || !GENERATION_RE.test(generation)) continue;
    try {
      const manifest = JSON.parse(readFileSync(join(stateRoot, "generations", generation, "generation.json"), "utf8"));
      if (manifest?.space !== "media" || !manifest.identity || manifest.dimensions !== MEDIA_VECTOR_DIM) continue;
      out.push(Object.freeze({
        generation,
        tablesRoot: () => resolveTablesRoot(baseDbPath, { generation, fingerprintId: manifest.fingerprintId, dimensions: manifest.dimensions }),
        identity: () => manifest.identity,
      }));
    } catch (error) {
      safeDebug(null, "media.register.targets", error);
    }
  }
  return out;
}
