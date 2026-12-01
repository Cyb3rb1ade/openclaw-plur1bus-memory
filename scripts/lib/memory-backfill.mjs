import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname } from "node:path";

import { acquireJobLock } from "../../lib/job-lock.js";
import { buildLexicalFtsIndex, LEXICAL_FTS_COLUMN } from "../../lib/recall-lexical-arm.js";
import { describeErrorForLog } from "../../lib/safe-logging.js";
import { compareStoreWithSnapshot, verifySnapshot } from "../../lib/snapshot/store-snapshot.js";
import { isSafeAgentId, resolveInside, safeAgentId, safeUuidList } from "../../lib/sql-safety.js";

const TABLE = "memories";
/** An operator-facing failure whose message contains no row data. */
export class BackfillError extends Error {}
/** FTS limits exercised by the offline backfills. */
export const FTS_CHECK_LIMITS = [30, 100];
// Use the same CommonJS Arrow constructors as LanceDB's query results.
const { RecordBatch, Struct, Table, makeData, vectorFromArray } = createRequire(import.meta.url)("apache-arrow");

/**
 * Require a stopped systemd Gateway and a readable process list.
 * @param {Function} checkGateway Gateway status probe
 */
export function assertGatewayStopped(checkGateway) {
  const state = checkGateway();
  if (state?.running !== false || state.unreadable !== 0 || !["inactive", "failed"].includes(state.systemd)) {
    throw new BackfillError("gateway is running or cannot be proved stopped (systemd and /proc); stop it before writing");
  }
}

/**
 * Keep both offline memory backfills under the same store lock.
 * @param {string} dir audit directory
 * @param {string} storeTag hash of the resolved store path
 * @returns {string} acquired lock path for releaseJobLock
 */
export function acquireMemoryBackfillLock(dir, storeTag) {
  return acquireJobLock(resolveInside(dir, `group-speaker-backfill.${storeTag}.lock`), { staleMs: 60_000 });
}

/**
 * Hold the deploy guard's flock through the offline write. The child locks
 * the inherited open file description, which stays open in this process.
 * @param {string} home host state directory
 * @returns {{report: object|"held-by-caller", release?: Function}} lock outcome and cleanup
 */
export function acquireMemoryBackfillDeployLock(home) {
  if (process.env.PLUR1BUS_DEPLOY_LOCK_HELD === "1") return { report: "held-by-caller" };
  const hint = "If you already hold the deploy lock, set PLUR1BUS_DEPLOY_LOCK_HELD=1.";
  const started = performance.now();
  const unavailable = () => new BackfillError(`flock is unavailable. ${hint}`);
  const busy = () => new BackfillError(`deploy lock is busy (30 s wait limit). ${hint}`);
  if (process.platform === "win32") throw unavailable();
  const available = spawnSync("flock", ["--version"], { stdio: "ignore", timeout: 2_000 });
  if (available.error || available.status !== 0) throw unavailable();

  const dir = resolveInside(home, ".locks");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = resolveInside(dir, "plur1bus-deploy.lock");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new BackfillError("deploy lock is not a regular file");
  const fd = openSync(path, "a", 0o600);
  try {
    const remaining = 30_000 - Math.ceil(performance.now() - started);
    if (remaining <= 0) throw busy();
    const result = spawnSync("flock", ["-x", "-w", (remaining / 1000).toFixed(3), "-E", "75", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd], timeout: remaining, killSignal: "SIGKILL",
    });
    if (result.status === 75 || result.error?.code === "ETIMEDOUT") throw busy();
    if (result.error?.code === "ENOENT") throw unavailable();
    if (result.error || result.status !== 0) throw new BackfillError(`could not acquire deploy flock. ${hint}`);
    return { report: { held: true }, release: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Read the host configuration for an offline backfill.
 * @param {string} home host state directory
 * @param {boolean} apply require the file on apply
 * @returns {object}
 */
export function readConfig(home, apply) {
  const path = resolveInside(home, "openclaw.json");
  if (!apply && !existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new BackfillError("openclaw.json is missing or unreadable");
  }
}

/**
 * Select explicitly named agents or discover per-agent memory tables.
 * @param {object} options selection and database base path
 * @returns {string[]}
 */
export function selectAgents(options) {
  if (!options.all) return [...new Set(options.agents)];
  return readdirSync(options.base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isSafeAgentId(entry.name) && !entry.name.startsWith("_"))
    .map((entry) => safeAgentId(entry.name))
    .filter((id) => existsSync(resolveInside(options.base, id, `${TABLE}.lance`)))
    .sort();
}

/**
 * Verify the snapshot manifest and hashes.
 * @param {object} options snapshot options
 * @returns {Promise<string>}
 */
export async function verifiedSnapshotPath(options) {
  const path = resolveInside(dirname(options.snapshot), basename(options.snapshot));
  try {
    await verifySnapshot({ dir: path });
  } catch (error) {
    throw new BackfillError(`snapshot verification failed (${describeErrorForLog(error)})`);
  }
  return path;
}

/**
 * Check that a verified snapshot matches the live store.
 * @param {object} options store options
 * @param {string} path snapshot directory
 * @returns {Promise<void>}
 */
export async function assertSnapshotMatches(options, path) {
  try {
    const match = await compareStoreWithSnapshot({
      stateDir: options.home, baseDbPath: options.base, snapshotsDir: dirname(path), id: basename(path),
    });
    if (match.unchanged) return;
  } catch (error) {
    throw new BackfillError(`snapshot verification failed (${describeErrorForLog(error)})`);
  }
  throw new BackfillError("snapshot differs from the live store; take a fresh snapshot with the gateway stopped");
}

/**
 * Optimize a modified memory table and ensure it has an FTS index.
 * @param {object} context table, index constructor and Gateway probe
 * @returns {Promise<string>} index name
 */
export async function maintainTable(context) {
  const { table, Index, checkGateway } = context;
  assertGatewayStopped(checkGateway);
  await table.optimize();
  assertGatewayStopped(checkGateway);
  const index = await buildLexicalFtsIndex(table, { Index });
  if (!index.name) throw new BackfillError("full-text index could not be verified after maintenance");
  return index.name;
}

/**
 * Find a term within the FTS tokenizer length limit.
 * @param {string} text row text
 * @returns {string}
 */
export function probeTerm(text) {
  if (typeof text !== "string") return "";
  // Match the simple tokenizer and its default 40-character token limit.
  return text.match(/[\p{L}\p{N}]+/gu)?.find((term) => Array.from(term).length <= 40) || "";
}

/**
 * Smoke-test full-text queries at both production limits and a vector query.
 * @param {object} table open LanceDB table
 * @param {string[]} terms searchable terms from the sample rows
 * @param {Iterable<number>} sampleVector stored vector
 * @returns {Promise<void>}
 */
export async function checkSearchQueries(table, terms, sampleVector) {
  const rowCount = await table.countRows();
  for (const limit of FTS_CHECK_LIMITS) {
    for (const term of terms) {
      const hits = await table.query().fullTextSearch(term, { columns: LEXICAL_FTS_COLUMN }).limit(limit).toArray();
      if (!hits.length || hits.length > Math.min(limit, rowCount) || hits.some((hit) => typeof hit.text !== "string")) {
        throw new BackfillError(`FTS returned invalid hits at limit ${limit}`);
      }
    }
  }
  const vector = Array.from(sampleVector ?? []);
  if (!vector.length || !vector.every(Number.isFinite)) throw new BackfillError("sample vector is missing or invalid");
  const hits = await table.vectorSearch(vector).limit(5).toArray();
  if (!hits.length || hits.some((hit) => !Number.isFinite(hit._distance))) {
    throw new BackfillError("vector search returned no valid hits");
  }
}

/**
 * Overlay patches on a full Arrow schema, retaining the original untouched column buffers.
 * @param {object} table open LanceDB table
 * @param {object} schema full LanceDB schema
 * @param {object[]} patchesById rows with an id and the fields to patch
 * @param {string[]} fields columns to change, excluding id
 * @returns {Promise<object>} Arrow table for mergeInsert
 */
export async function mergeDataWithFullSchema(table, schema, patchesById, fields) {
  const patchedFields = new Set(fields);
  const batches = [];
  for (let i = 0; i < patchesById.length; i += 256) {
    const patches = new Map(patchesById.slice(i, i + 256).map((patch) => [patch.id, patch]));
    const ids = safeUuidList([...patches.keys()], 256);
    const originals = await table.query().where(`id IN (${ids})`).toArrow();
    if (originals.numRows !== patches.size) throw new BackfillError("could not load all selected rows before merge");
    if (new Set(Array.from(originals.getChild("id"))).size !== patches.size) {
      throw new BackfillError("selected LanceDB row ids are not unique");
    }
    for (const batch of originals.batches) {
      const batchPatches = Array.from(batch.getChild("id"), (id) => patches.get(id));
      // Reuse the Arrow data for untouched columns, including nested and
      // 64-bit values. Partial-schema merges can break indexed FTS searches.
      const children = schema.fields.map((field) => patchedFields.has(field.name)
        ? vectorFromArray(batchPatches.map((patch) => patch[field.name]), field.type).data[0]
        : batch.getChild(field.name).data[0]);
      batches.push(new RecordBatch(schema, makeData({ type: new Struct(schema.fields), children })));
    }
  }
  return new Table(schema, batches);
}

