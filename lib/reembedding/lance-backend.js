import { embeddingIdentity, identityId } from "../providers/embedding-identity.js";
import { createHash } from "node:crypto";
import { isContextualEmbeddingMode, reembeddedModeForRow } from "../embedding-text.js";
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  createReadStream,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { connect as defaultConnect } from "@lancedb/lancedb";
import { securePath } from "../platform.js";
import { withTrueDistances } from "../score.js";
import { duplicateSourceIdsError } from "./planner.js";
import { accessFailure, isFileAccessError, withFileAccess } from "./state-store.js";
import { openRowPages } from "../table-scan.js";
import { Field, FixedSizeList, Float32, Schema } from "apache-arrow";

import { isSafeAgentId, resolveInside, safeAgentId, safeUuid, safeUuidList } from "../sql-safety.js";

const GENERATION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHARED_KEY_RE = /^(?:w|u)-[a-f0-9]{62}$/;
const SHARED_KIND_SEGMENTS = Object.freeze({ workspaces: "w-", users: "u-" });
const PRIVATE_RESERVED_SEGMENTS = new Set([".plur1bus-shared", "control", "generations"]);
const TABLE_NAME = "memories";

function generationId(value) {
  if (typeof value !== "string" || !GENERATION_RE.test(value)) throw new Error("invalid reembedding generation id");
  return value;
}

function parseTableId(value) {
  if (typeof value !== "string") throw new Error("invalid reembedding table id");
  const segments = value.split("/");
  if (segments.length === 2 && segments[1] === TABLE_NAME) {
    return { kind: "private", agentId: safeAgentId(segments[0]), tableName: TABLE_NAME, tableId: value };
  }
  if (
    segments.length === 4
    && segments[0] === "shared"
    && Object.hasOwn(SHARED_KIND_SEGMENTS, segments[1])
    && segments[3] === TABLE_NAME
    && SHARED_KEY_RE.test(segments[2])
    && segments[2].startsWith(SHARED_KIND_SEGMENTS[segments[1]])
  ) {
    return { kind: "shared", sharedKind: segments[1], sharedKey: segments[2], tableName: TABLE_NAME, tableId: value };
  }
  throw new Error("invalid reembedding table id");
}

function normalizeVector(value) {
  if (Array.isArray(value)) return value.slice();
  if (ArrayBuffer.isView(value)) return Array.from(value);
  if (value && typeof value.toArray === "function") return Array.from(value.toArray());
  if (value && ArrayBuffer.isView(value.values)) return Array.from(value.values);
  if (value && Array.isArray(value.values)) return value.values.slice();
  return value;
}

function canonicalJson(value) {
  // 7.27.0: LanceDB returns int64 columns as BigInt (the media columns, and `validFrom`/`validUntil` of text rows), which JSON cannot hold:
  // `JSON.stringify` threw a TypeError here before. A safe integer hashes like the equal Number, a larger one as its decimal string.
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]));
}

/**
 * Serialised size of a batch, for the byte budget of a migration. A column added to an existing table reads back as BigInt, which
 * `JSON.stringify` refuses.
 * @param {object[]} rows Source rows.
 * @returns {number} Bytes.
 */
export function migrationBatchBytes(rows) {
  return Buffer.byteLength(JSON.stringify(rows, (_key, value) => (typeof value === "bigint" ? Number(value) : value)));
}

/** Stable metadata hash excluding only vector-derived and query-only fields. */
export function stableNonVectorRowHash(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("invalid migration row");
  const projected = {};
  // 7.27.0: a media row names the fingerprint its vector was made with (`fingerprintId`); it changes with the vector, like
  // `embeddingFingerprint`, and is left out of the hash for media rows only. Text rows have no such column and hash as before.
  const isMediaRow = row.memoryKind === "media";
  for (const [key, value] of Object.entries(row)) {
    if (key === "vector" || key === "embeddingFingerprint" || key.startsWith("_")) continue;
    if (isMediaRow && key === "fingerprintId") continue;
    // 7.25.3: a contextual label without stored header is downgraded by the
    // re-embedding; source and copy hash alike by the label they end up with.
    projected[key] = key === "embeddingTextMode" && isContextualEmbeddingMode(value) ? reembeddedModeForRow(row) : canonicalJson(value);
  }
  return createHash("sha256").update(JSON.stringify(canonicalJson(projected))).digest("hex");
}

function abortError(signal) {
  const error = new Error(signal?.reason?.message || "reembedding Lance operation aborted");
  error.name = "AbortError";
  if (signal?.reason !== undefined) error.cause = signal.reason;
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

async function lstatIfExists(path, { signal } = {}) {
  throwIfAborted(signal);
  try {
    const value = await lstat(path);
    throwIfAborted(signal);
    return value;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

// Lance may prune a listed entry during resolveInside, before lstat or before
// readdir (even at the walk root). Only that entry contributes zero bytes.
async function treeBytes(root, { signal, rejectSymlinks = false } = {}) {
  let bytes = 0;
  const stack = [{ parent: root, name: null }];
  while (stack.length) {
    throwIfAborted(signal);
    const { parent, name } = stack.pop();
    try {
      const path = name === null ? parent : resolveInside(parent, name);
      const entry = await lstat(path);
      throwIfAborted(signal);
      if (rejectSymlinks && entry.isSymbolicLink()) throw new Error("symbolic links are not allowed in reembedding Lance paths");
      if (entry.isDirectory()) {
        for (const child of await readdir(path)) stack.push({ parent: path, name: child });
      } else {
        bytes += entry.size;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  throwIfAborted(signal);
  return bytes;
}

function writeJsonMode600(path, value) {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  let descriptor;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, JSON.stringify(value), "utf8");
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
    securePath(path, { mode: 0o600 });
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      if (existsSync(temporary)) unlinkSync(temporary);
    } catch (cleanupError) {
      error.cleanupError = cleanupError;
    }
    throw error;
  }
}

function vectorDimensions(schema) {
  const vectorField = schema?.fields?.find((field) => field.name === "vector");
  const dimensions = vectorField?.type?.listSize;
  if (!Number.isSafeInteger(dimensions) || dimensions <= 0) throw new Error("Lance source vector schema is invalid");
  return dimensions;
}

function targetSchema(sourceSchema, dimensions) {
  const fields = sourceSchema.fields.map((field) => field.name === "vector"
    ? new Field("vector", new FixedSizeList(dimensions, new Field("item", new Float32(), true)), field.nullable, field.metadata)
    : field);
  return new Schema(fields, sourceSchema.metadata);
}

function validateTargetRows(rows, dimensions) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("target batch must contain rows");
  const ids = new Set();
  return rows.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("invalid target row");
    const id = safeUuid(row.id);
    if (ids.has(id)) throw new Error(`duplicate target row id: ${id}`);
    ids.add(id);
    const vector = normalizeVector(row.vector);
    if (!Array.isArray(vector) || vector.length !== dimensions || vector.some((item) => typeof item !== "number" || !Number.isFinite(item))) {
      throw new Error(`finite target vector with dimension ${dimensions} required for ${id}`);
    }
    return { ...row, id, vector };
  });
}

function createManifest({ generation, fingerprintId, dimensions, tables, space = "text" }) {
  return {
    schemaVersion: 1,
    generation,
    space,
    fingerprintId: typeof fingerprintId === "string" ? fingerprintId : null,
    dimensions,
    tables: Object.fromEntries(tables.map((table) => [table.tableId, {
      sourceVersion: String(table.version),
      sourceRows: table.rowCount,
      writtenRows: 0,
    }])),
  };
}

/**
 * A Lance connection, table or query whose failed calls reject with what `fault` makes of the failure. Checks of this module throw outside
 * of it, so a refusal of the store and a wrong content are told apart where they arise.
 */
function guardedLance(object, fault) {
  return new Proxy({}, {
    get(_, name) {
      const value = Reflect.get(object, name, object);
      if (typeof value !== "function") return value;
      return (...args) => {
        const result = value.apply(object, args);
        if (typeof result?.then !== "function") return result && typeof result === "object" ? guardedLance(result, fault) : result;
        return result.then(
          (found) => (/Table$/.test(String(name)) && found && typeof found === "object" ? guardedLance(found, fault) : found),
          async (error) => { throw await fault(error); },
        );
      };
    },
  });
}

/** Open an isolated copy-on-write LanceDB generation backend. */
export function createLanceGenerationBackend({
  stateRoot,
  activeRoot,
  activeSharedBaseDir = activeRoot,
  activeNamespace = null,
  recallReadNamespaces = [],
  activeGeneration,
  activeSelection = null,
  activeFingerprint,
  activeSecretRef,
  configRevision = null,
  connect = defaultConnect,
  sourceFilter = null,
  withSourceRead = null,
} = {}) {
  // 7.27.0 (media space): an optional view of the source that leaves out rows that cannot move (no blob copy, no decoder). The
  // inventory row count, the id listing, the batches and both validations all see the same filtered set. Absent for the text space.
  if (sourceFilter !== null) {
    if (
      !sourceFilter
      || !Array.isArray(sourceFilter.columns)
      || sourceFilter.columns.some((name) => typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9]*$/.test(name))
      || typeof sourceFilter.accept !== "function"
      || (sourceFilter.begin !== undefined && typeof sourceFilter.begin !== "function")
    ) throw new Error("invalid reembedding source filter");
  }
  if (typeof stateRoot !== "string" || !stateRoot) throw new Error("reembedding stateRoot is required");
  if (typeof activeRoot !== "string" || !activeRoot) throw new Error("reembedding activeRoot is required");
  if (typeof activeSharedBaseDir !== "string" || !activeSharedBaseDir) {
    throw new Error("reembedding activeSharedBaseDir is required");
  }
  generationId(activeGeneration);
  if (activeSelection !== null) {
    if (!activeSelection || typeof activeSelection !== "object" || Array.isArray(activeSelection)) {
      throw new Error("invalid active reembedding selection");
    }
    if (activeSelection.mode === "legacy") {
      if (Object.keys(activeSelection).length !== 1) throw new Error("invalid active reembedding selection");
    } else if (
      activeSelection.mode !== "generation"
      || activeSelection.generation !== activeGeneration
      || Object.keys(activeSelection).sort().join(",") !== "generation,mode"
    ) throw new Error("invalid active reembedding selection");
  }
  const normalizedActiveSelection = activeSelection
    ? Object.freeze(structuredClone(activeSelection))
    : Object.freeze({ mode: "generation", generation: activeGeneration });
  if (activeNamespace !== null && (typeof activeNamespace !== "string" || !NAMESPACE_RE.test(activeNamespace))) {
    throw new Error("invalid active reembedding namespace");
  }
  if (!activeFingerprint || !Number.isSafeInteger(activeFingerprint.dimensions) || activeFingerprint.dimensions <= 0) {
    throw new Error("active embedding fingerprint is required");
  }
  if (typeof connect !== "function") throw new Error("Lance connection capability is required");
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  mkdirSync(activeRoot, { recursive: true, mode: 0o700 });
  mkdirSync(activeSharedBaseDir, { recursive: true, mode: 0o700 });
  const generationsRoot = resolveInside(stateRoot, "generations");
  mkdirSync(generationsRoot, { recursive: true, mode: 0o700 });
  const handles = new Map();
  /** Connections given up after a failed call, for close(). */
  const retired = [];
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error("reembedding Lance backend is closed");
  };
  const partitionPath = (root, agentId) => resolveInside(root, safeAgentId(agentId));
  const sourcePartitionPath = (parsed) => parsed.kind === "private"
    ? partitionPath(activeRoot, parsed.agentId)
    : resolveInside(activeSharedBaseDir, ".plur1bus-shared", parsed.sharedKind, parsed.sharedKey);
  const targetPartitionPath = (generation, parsed) => parsed.kind === "private"
    ? partitionPath(generationDataRoot(generation), parsed.agentId)
    : resolveInside(generationRoot(generation), ".plur1bus-shared", parsed.sharedKind, parsed.sharedKey);
  /** Whether Lance refuses a target table although the disk delivers all of its files. */
  const targetDamaged = async (path) => {
    const refusal = async () => {
      let db, table;
      try {
        db = await connect(path);
        table = await db.openTable(TABLE_NAME);
        for await (const _batch of table.query()) { /* reading is the check */ }
        return null;
      } catch (error) {
        return error;
      } finally {
        await table?.close?.();
        await db?.close?.();
      }
    };
    if (!(await refusal())) return false;
    try {
      for (const entry of await readdir(path, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) for await (const _chunk of createReadStream(join(entry.parentPath, entry.name))) { /* reading is the check */ }
      }
    } catch (error) {
      if (isFileAccessError(error)) return false;
      if (error?.code !== "ENOENT") throw error;
    }
    return Boolean(await refusal());
  };
  const lanceFault = (key, path) => async (error) => {
    // Whether the refused call took effect is unknown to its handle; the next call opens the table again.
    if (handles.has(key)) retired.push(handles.get(key));
    handles.delete(key);
    if (key.startsWith("source:")) return accessFailure("source_read_failed", error);
    return await targetDamaged(path) ? Object.assign(new Error(`target table is damaged or missing: ${error?.message}`), { code: "target_damaged", cause: error })
      : accessFailure("target_access_failed", error);
  };
  const connectionFor = async (key, path, { signal } = {}) => {
    assertOpen();
    throwIfAborted(signal);
    let entry = handles.get(key);
    if (!entry) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      const fault = lanceFault(key, path);
      let opened;
      try {
        opened = await connect(path);
      } catch (error) {
        throw await fault(error);
      }
      const db = guardedLance(opened, fault);
      try {
        throwIfAborted(signal);
      } catch (error) {
        try {
          await db.close?.();
        } catch (closeError) {
          throw new AggregateError([error, closeError], "aborted Lance connection cleanup failed");
        }
        throw error;
      }
      entry = { db, tables: new Map() };
      handles.set(key, entry);
    }
    throwIfAborted(signal);
    return entry;
  };
  const tableForPath = async (path, keyPrefix, tableId, { signal } = {}) => {
    throwIfAborted(signal);
    const parsed = parseTableId(tableId);
    const entry = await connectionFor(`${keyPrefix}:${parsed.tableId}`, path, { signal });
    let table = entry.tables.get(parsed.tableName);
    if (!table) {
      const names = await entry.db.tableNames();
      throwIfAborted(signal);
      if (!names.includes(parsed.tableName)) throw new Error(`Lance table is missing: ${tableId}`);
      table = await entry.db.openTable(parsed.tableName);
      try {
        throwIfAborted(signal);
      } catch (error) {
        try {
          await table.close?.();
        } catch (closeError) {
          throw new AggregateError([error, closeError], "aborted Lance table cleanup failed");
        }
        throw error;
      }
      entry.tables.set(parsed.tableName, table);
    }
    throwIfAborted(signal);
    return table;
  };
  const generationRoot = (generation) => resolveInside(generationsRoot, generationId(generation));
  const generationDataRoot = (generation) => activeNamespace
    ? resolveInside(generationRoot(generation), activeNamespace)
    : generationRoot(generation);
  const manifestPath = (generation) => resolveInside(generationRoot(generation), "generation.json");
  const readManifest = (generation) => {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath(generation), "utf8"));
      if (manifest?.schemaVersion !== 1 || manifest.generation !== generation) throw new Error("invalid generation manifest");
      return manifest;
    } catch (cause) {
      if (isFileAccessError(cause)) throw accessFailure("target_access_failed", cause);
      const error = new Error(`invalid reembedding generation manifest: ${generation}`);
      error.cause = cause;
      throw error;
    }
  };
  const writeManifest = (generation, manifest) => withFileAccess("target_access_failed", () => writeJsonMode600(manifestPath(generation), manifest));
  const describeGeneration = async (generation) => structuredClone(readManifest(generation));
  // Serialize just the source query with media version cleanup, never the size
  // walk, target writes, provider calls or the whole migration.
  const readSourceTable = async (tableId, read, { signal } = {}) => {
    const parsed = parseTableId(tableId);
    const run = async () => {
      throwIfAborted(signal);
      const table = await tableForPath(sourcePartitionPath(parsed), "source", tableId, { signal });
      await table.checkoutLatest();
      throwIfAborted(signal);
      return read(table);
    };
    return withSourceRead && parsed.kind === "private" ? withSourceRead(parsed.agentId, run) : run();
  };
  /**
   * 7.27.0: ids of the source rows the filter accepts. Only the filter's columns are read, one page at a time; the filter is told
   * the table id.
   */
  const acceptedSourceRows = async (table, tableId, { signal } = {}) => {
    const present = new Set((await table.schema()).fields.map((field) => field.name));
    const columns = ["id", ...sourceFilter.columns.filter((name) => name !== "id" && present.has(name))];
    const accepted = [];
    const pageSize = 2_000;
    await sourceFilter.begin?.({ tableId });
    const nextPage = openRowPages(() => table.query().select(columns));
    for (;;) {
      throwIfAborted(signal);
      const page = await nextPage(pageSize);
      for (const row of page) {
        if (await sourceFilter.accept({ ...row }, { tableId })) accepted.push(safeUuid(row.id));
      }
      if (page.length < pageSize) break;
    }
    return accepted;
  };
  const targetTableFor = async (generation, tableId) => {
    const parsed = parseTableId(tableId);
    return tableForPath(targetPartitionPath(generation, parsed), `target:${generation}`, tableId);
  };

  const inventoryTable = async (tableId, path, { signal } = {}) => {
    throwIfAborted(signal);
    let lancePath = null;
    let lanceStat = null;
    for (const name of [`${TABLE_NAME}.lance`, TABLE_NAME]) {
      const candidate = resolveInside(path, name);
      const candidateStat = await lstatIfExists(candidate, { signal });
      if (candidateStat) {
        lancePath = candidate;
        lanceStat = candidateStat;
        break;
      }
    }
    if (!lancePath) return null;
    if (lanceStat.isSymbolicLink() || !lanceStat.isDirectory()) {
      throw new Error(`unsafe Lance table path: ${tableId}`);
    }
    const { dimensions, version, rowCount } = await readSourceTable(tableId, async (table) => {
      const schema = await table.schema();
      throwIfAborted(signal);
      const dimensions = vectorDimensions(schema);
      if (dimensions !== activeFingerprint.dimensions) {
        throw new Error(`active Lance dimension mismatch for ${tableId}`);
      }
      const version = await table.version();
      throwIfAborted(signal);
      // The media space counts only the rows that can move, and sizes only the Lance table (the blob copies beside it are not copied).
      const rowCount = sourceFilter ? (await acceptedSourceRows(table, tableId, { signal })).length : await table.countRows();
      throwIfAborted(signal);
      return { dimensions, version, rowCount };
    }, { signal });
    const estimatedBytes = await treeBytes(sourceFilter ? lancePath : path, { signal, rejectSymlinks: true });
    return Object.freeze({
      tableId,
      version: String(version),
      rowCount,
      estimatedBytes,
      dimensions,
    });
  };

  const inventoryActiveGeneration = async (options) => {
    try {
      return await readInventory(options);
    } catch (error) {
      throw isFileAccessError(error) ? accessFailure("source_read_failed", error) : error;
    }
  };
  const readInventory = async ({ signal } = {}) => {
    assertOpen();
    // A table id currently identifies one private partition per agent. Never
    // redirect additional readers into a generation we cannot populate.
    if (recallReadNamespaces.some(name => name !== activeNamespace)) {
      throw Object.assign(new Error("reembedding requires a single readable namespace"), { code: "reembedding_multiple_namespaces" });
    }
    throwIfAborted(signal);
    const tables = [];
    const skippedPartitions = [];
    for (const entry of await readdir(activeRoot, { withFileTypes: true })) {
      throwIfAborted(signal);
      if (PRIVATE_RESERVED_SEGMENTS.has(entry.name) || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) throw new Error(`unsafe private Lance partition: ${entry.name}`);
      if (!entry.isDirectory()) continue;
      if (!isSafeAgentId(entry.name)) {
        // Every store of an agent is opened under a safe id, so this is a folder beside them (main.bak-20260804). Name it if it holds a table.
        for (const name of [`${TABLE_NAME}.lance`, TABLE_NAME]) {
          if (await lstatIfExists(resolveInside(activeRoot, entry.name, name), { signal })) {
            skippedPartitions.push(entry.name);
            break;
          }
        }
        continue;
      }
      const agentId = entry.name;
      const descriptor = await inventoryTable(`${agentId}/${TABLE_NAME}`, partitionPath(activeRoot, agentId), { signal });
      if (descriptor) tables.push(descriptor);
    }
    const sharedRoot = resolveInside(activeSharedBaseDir, ".plur1bus-shared");
    const sharedStat = await lstatIfExists(sharedRoot, { signal });
    if (sharedStat) {
      if (sharedStat.isSymbolicLink() || !sharedStat.isDirectory()) throw new Error("unsafe shared Lance root");
      for (const [sharedKind, prefix] of Object.entries(SHARED_KIND_SEGMENTS)) {
        throwIfAborted(signal);
        const kindRoot = resolveInside(sharedRoot, sharedKind);
        const kindStat = await lstatIfExists(kindRoot, { signal });
        if (!kindStat) continue;
        if (kindStat.isSymbolicLink() || !kindStat.isDirectory()) throw new Error(`unsafe shared Lance kind: ${sharedKind}`);
        for (const entry of await readdir(kindRoot, { withFileTypes: true })) {
          throwIfAborted(signal);
          if (entry.isSymbolicLink()) throw new Error(`unsafe shared Lance partition: ${entry.name}`);
          if (!entry.isDirectory()) continue;
          if (!SHARED_KEY_RE.test(entry.name) || !entry.name.startsWith(prefix)) {
            throw new Error(`invalid shared Lance partition: ${entry.name}`);
          }
          const tableId = `shared/${sharedKind}/${entry.name}/${TABLE_NAME}`;
          const descriptor = await inventoryTable(tableId, resolveInside(kindRoot, entry.name), { signal });
          if (descriptor) tables.push(descriptor);
        }
      }
    }
    throwIfAborted(signal);
    tables.sort((left, right) => left.tableId.localeCompare(right.tableId));
    return [Object.freeze({
      generation: activeGeneration,
      selection: normalizedActiveSelection,
      configRevision,
      fingerprint: activeFingerprint,
      ...(activeSecretRef ? { secretRef: structuredClone(activeSecretRef) } : {}),
      tables: Object.freeze(tables),
      ...(skippedPartitions.length ? { skippedPartitions: Object.freeze(skippedPartitions.sort()) } : {}),
    })];
  };

  const createQuarantinedGeneration = async ({ generation, fingerprintId, dimensions, tables, identity, space = "text" } = {}) => {
    assertOpen();
    generationId(generation);
    if (!Number.isSafeInteger(dimensions) || dimensions <= 0) throw new Error("invalid target generation dimensions");
    if (!Array.isArray(tables)) throw new Error("target generation tables are required");
    const root = generationRoot(generation);
    if (existsSync(root)) throw new Error(`target generation already exists: ${generation}`);
    if (space !== "text" && space !== "media") throw new Error("invalid target generation space");
    withFileAccess("target_access_failed", () => mkdirSync(root, { recursive: false, mode: 0o700 }));
    try {
      if (activeNamespace) mkdirSync(resolveInside(root, activeNamespace), { recursive: false, mode: 0o700 });
      const manifest = createManifest({ generation, fingerprintId, dimensions, tables, space });
      if (identity) { manifest.identity = embeddingIdentity(identity); manifest.identityId = identityId(identity); }
      for (const descriptor of tables) {
        const parsed = parseTableId(descriptor.tableId);
        const sourceSchema = await readSourceTable(parsed.tableId, (table) => table.schema());
        const targetEntry = await connectionFor(
          `target:${generation}:${parsed.tableId}`,
          targetPartitionPath(generation, parsed),
        );
        const existing = await targetEntry.db.tableNames();
        if (existing.includes(TABLE_NAME)) throw new Error(`target table already exists: ${parsed.tableId}`);
        const targetTable = await targetEntry.db.createEmptyTable(TABLE_NAME, targetSchema(sourceSchema, dimensions));
        targetEntry.tables.set(TABLE_NAME, targetTable);
        if (identity) { const metadata = await targetEntry.db.createTable("_embedding_identity", [{ identity: JSON.stringify(embeddingIdentity(identity)), identityId: identityId(identity) }]); await metadata.close?.(); }
      }
      writeManifest(generation, manifest);
      return structuredClone(manifest);
    } catch (error) {
      const refused = isFileAccessError(error) ? accessFailure("target_access_failed", error) : error;
      if (!["target_access_failed", "target_damaged", "source_read_failed"].includes(refused.code)) throw error;
      // Half a generation cannot be told from a damaged one. It holds nothing yet, so the next start creates it again.
      await removeGeneration(generation);
      throw refused.code === "target_damaged" ? accessFailure("target_access_failed", refused.cause) : refused;
    }
  };

  const readSourceBatch = async (tableId, { offset = 0, limit = 100 } = {}) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new Error("invalid source batch window");
    }
    if (sourceFilter) {
      // Offsets count the accepted rows only, in id order.
      const { ids } = await listSourceIds(tableId);
      const window = ids.slice(offset, offset + limit);
      const byId = new Map((await readSourceRowsByIds(tableId, window)).map((row) => [row.id, row]));
      return window.flatMap((id) => (byId.has(id) ? [byId.get(id)] : []));
    }
    return readSourceTable(tableId, async (table) => {
      const query = table.query().offset(offset).limit(limit);
      return (await query.toArray()).map((row) => ({ ...row, vector: normalizeVector(row.vector) }));
    });
  };

  const readBackTargetRows = async (generation, tableId, ids) => {
    const manifest = readManifest(generation);
    if (!Object.hasOwn(manifest.tables, tableId)) throw new Error("target table is not declared");
    if (!Array.isArray(ids) || ids.length === 0) return [];
    ids.forEach(safeUuid);
    const inList = safeUuidList(ids, ids.length);
    if (!inList) return [];
    const table = await targetTableFor(generation, tableId);
    const rows = await table.query().where(`id IN (${inList})`).limit(ids.length + 1).toArray();
    const byId = new Map(rows.map((row) => [row.id, { ...row, vector: normalizeVector(row.vector) }]));
    return ids.flatMap((id) => byId.has(id) ? [byId.get(id)] : []);
  };

  /**
   * Opening a store adds the columns of a newer release to its table, also while a copy of it is under way. The copy was created with the
   * older schema and would refuse the row.
   */
  const addMissingTargetColumns = async (table, tableId, rows) => {
    const present = new Set((await table.schema()).fields.map((field) => field.name));
    const missing = new Set(rows.flatMap((row) => Object.keys(row)).filter((name) => !present.has(name)));
    if (missing.size === 0) return;
    const { fields } = await readSourceTable(tableId, (source) => source.schema());
    const columns = fields.filter((field) => missing.has(field.name)).map((field) => ({
      name: field.name,
      // arrow_cast does not know Bool.
      valueSql: String(field.type) === "Bool" ? "nullif(false, false)" : `arrow_cast(NULL, '${field.type}')`,
    }));
    if (columns.length > 0) await table.addColumns(columns);
  };

  const writeTargetBatch = async (generation, tableId, rawRows) => {
    const manifest = readManifest(generation);
    const tableState = manifest.tables[tableId];
    if (!tableState) throw new Error("target table is not declared");
    const rows = validateTargetRows(rawRows, manifest.dimensions);
    const existing = await readBackTargetRows(generation, tableId, rows.map((row) => row.id));
    const existingById = new Map(existing.map((row) => [row.id, row]));
    const additions = [];
    for (const row of rows) {
      const prior = existingById.get(row.id);
      if (!prior) {
        additions.push(row);
        continue;
      }
      // A batch repeated after a crash is embedded again, and its vector is never bit-equal to the stored one (Float32 column, small provider
      // differences). The generation is bound to one fingerprint and the hash covers the text, so the stored vector stays valid.
      if (stableNonVectorRowHash(prior) !== stableNonVectorRowHash(row)) {
        throw new Error(`target row conflict: ${row.id}`);
      }
    }
    if (additions.length > 0) {
      const table = await targetTableFor(generation, tableId);
      await addMissingTargetColumns(table, tableId, additions);
      await table.add(additions);
      tableState.writtenRows += additions.length;
      writeManifest(generation, manifest);
    }
    return { added: additions.length, existing: rows.length - additions.length };
  };

  const validateGeneration = async (generation) => {
    const manifest = readManifest(generation);
    let rows = 0;
    for (const [tableId, descriptor] of Object.entries(manifest.tables)) {
      const target = await targetTableFor(generation, tableId);
      const schema = await target.schema();
      if (vectorDimensions(schema) !== manifest.dimensions) throw new Error(`target dimension mismatch: ${tableId}`);
      const targetRows = (await target.query().toArray()).map((row) => ({ ...row, vector: normalizeVector(row.vector) }));
      if (targetRows.length !== descriptor.sourceRows) throw new Error(`target row count mismatch: ${tableId}`);
      const ids = new Set();
      for (const row of targetRows) {
        safeUuid(row.id);
        if (ids.has(row.id)) throw new Error(`duplicate target row id: ${row.id}`);
        ids.add(row.id);
        validateTargetRows([row], manifest.dimensions);
      }
      const sourceRows = await readSourceTable(tableId, async (source) => {
        if (String(await source.version()) !== descriptor.sourceVersion) throw new Error(`source table version drift: ${tableId}`);
        return (await source.query().toArray()).map((row) => ({ ...row, vector: normalizeVector(row.vector) }));
      });
      const sourceHashes = new Map(sourceRows.map((row) => [row.id, stableNonVectorRowHash(row)]));
      for (const row of targetRows) {
        if (sourceHashes.get(row.id) !== stableNonVectorRowHash(row)) throw new Error(`target metadata mismatch: ${row.id}`);
      }
      rows += targetRows.length;
    }
    return { tables: Object.keys(manifest.tables).length, rows, dimensions: manifest.dimensions };
  };

  const sourceMetaColumns = async (table) => (await table.schema()).fields
    .map((field) => field.name)
    .filter((name) => name !== "vector");

  const sortedSourceIds = async (table, tableId) => (sourceFilter
    ? (await acceptedSourceRows(table, tableId)).sort()
    : (await table.query().select(["id"]).toArray()).map((row) => safeUuid(row.id)).sort());

  const repeatedIds = (sortedIds) => [...new Set(sortedIds.filter((id, index) => index > 0 && id === sortedIds[index - 1]))];

  /** Ids that several source rows share; the plan refuses them before anything is embedded. */
  const findDuplicateSourceIds = async (tableId) => {
    assertOpen();
    return readSourceTable(tableId, async (table) => repeatedIds(await sortedSourceIds(table, tableId)));
  };

  /**
   * 7.27.0: sorted primary keys of one source table at its latest version.
   * Duplicate ids fail closed (the target generation requires unique ids).
   */
  const listSourceIds = async (tableId) => {
    assertOpen();
    return readSourceTable(tableId, async (table) => {
      const version = String(await table.version());
      const ids = await sortedSourceIds(table, tableId);
      const repeated = repeatedIds(ids);
      if (repeated.length) throw duplicateSourceIdsError([{ tableId, ids: repeated }]);
      return { ids, version, rowCount: ids.length };
    });
  };

  /**
   * 7.27.0: read-only size of the text column of one source table (for the cost estimate). Scans at most `maxRows` rows
   * and reports whether the table has more; the caller extrapolates.
   */
  const measureSourceText = async (tableId, { maxRows = 200_000, pageSize = 2_000 } = {}) => {
    assertOpen();
    if (!Number.isSafeInteger(maxRows) || maxRows < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 10_000) {
      throw new Error("invalid source text measurement window");
    }
    return readSourceTable(tableId, async (table) => {
      const total = await table.countRows();
      let rows = 0;
      let chars = 0;
      while (rows < maxRows) {
        const page = await table.query().select(["text"]).offset(rows).limit(Math.min(pageSize, maxRows - rows)).toArray();
        if (page.length === 0) break;
        for (const row of page) chars += typeof row.text === "string" ? row.text.length : 0;
        rows += page.length;
      }
      return { rows, chars, totalRows: total, sampled: rows < total };
    });
  };

  /** 7.27.0: sorted primary keys already present in a target generation table. */
  const listTargetIds = async (generation, tableId) => {
    assertOpen();
    const manifest = readManifest(generation);
    if (!Object.hasOwn(manifest.tables, tableId)) throw new Error("target table is not declared");
    const table = await targetTableFor(generation, tableId);
    const rows = await table.query().select(["id"]).toArray();
    return rows.map((row) => safeUuid(row.id)).sort();
  };

  /** 7.27.0: source rows by id (latest version); `withVector: false` skips the old vector column. */
  const readSourceRowsByIds = async (tableId, ids, { withVector = true } = {}) => {
    assertOpen();
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const inList = safeUuidList(ids, ids.length);
    if (!inList) return [];
    return readSourceTable(tableId, async (table) => {
      let query = table.query().where(`id IN (${inList})`);
      if (!withVector) query = query.select(await sourceMetaColumns(table));
      const rows = await query.limit(ids.length + 1).toArray();
      return rows.map((row) => (withVector ? { ...row, vector: normalizeVector(row.vector) } : { ...row }));
    });
  };

  /** 7.27.0: atomic upsert of changed rows into the target generation. */
  const replaceTargetRows = async (generation, tableId, rawRows) => {
    assertOpen();
    const manifest = readManifest(generation);
    if (!Object.hasOwn(manifest.tables, tableId)) throw new Error("target table is not declared");
    const rows = validateTargetRows(rawRows, manifest.dimensions);
    const table = await targetTableFor(generation, tableId);
    await addMissingTargetColumns(table, tableId, rows);
    await table.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(rows);
    return { replaced: rows.length };
  };

  /** 7.27.0: remove rows that were deleted in the source from the (derived) target generation. */
  const deleteTargetRows = async (generation, tableId, ids) => {
    assertOpen();
    const manifest = readManifest(generation);
    if (!Object.hasOwn(manifest.tables, tableId)) throw new Error("target table is not declared");
    if (!Array.isArray(ids) || ids.length === 0) return { deleted: 0 };
    const inList = safeUuidList(ids, ids.length);
    if (!inList) return { deleted: 0 };
    const table = await targetTableFor(generation, tableId);
    await table.delete(`id IN (${inList})`);
    return { deleted: ids.length };
  };

  /** 7.27.0: record the source state a delta-converged target generation now mirrors. */
  const updateGenerationSource = async (generation, tableId, { version, rowCount } = {}) => {
    assertOpen();
    const manifest = readManifest(generation);
    const tableState = manifest.tables[tableId];
    if (!tableState) throw new Error("target table is not declared");
    if (!Number.isSafeInteger(rowCount) || rowCount < 0) throw new Error("invalid source row count");
    tableState.sourceVersion = String(version);
    tableState.sourceRows = rowCount;
    tableState.writtenRows = await (await targetTableFor(generation, tableId)).countRows();
    writeManifest(generation, manifest);
    return structuredClone(tableState);
  };

  /**
   * 7.27.0: page-wise validation of a converged generation (row count, id set,
   * metadata hash, vector dimension). Never holds more than one page in memory.
   */
  const validateGenerationStreaming = async (generation, { pageSize = 500 } = {}) => {
    assertOpen();
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 5_000) throw new Error("invalid validation page size");
    const manifest = readManifest(generation);
    let rows = 0;
    for (const [tableId, descriptor] of Object.entries(manifest.tables)) {
      const target = await targetTableFor(generation, tableId);
      if (vectorDimensions(await target.schema()) !== manifest.dimensions) throw new Error(`target dimension mismatch: ${tableId}`);
      const version = await readSourceTable(tableId, (source) => source.version());
      if (String(version) !== descriptor.sourceVersion) throw new Error(`source table version drift: ${tableId}`);
      const sourceIds = (await listSourceIds(tableId)).ids;
      const targetIds = await listTargetIds(generation, tableId);
      if (targetIds.length !== sourceIds.length || targetIds.length !== descriptor.sourceRows) {
        throw new Error(`target row count mismatch: ${tableId}`);
      }
      for (let index = 0; index < sourceIds.length; index += 1) {
        if (sourceIds[index] !== targetIds[index]) throw new Error(`target id set mismatch: ${tableId}`);
      }
      for (let start = 0; start < sourceIds.length; start += pageSize) {
        const page = sourceIds.slice(start, start + pageSize);
        const sourceRows = await readSourceRowsByIds(tableId, page, { withVector: false });
        const targetRows = await readBackTargetRows(generation, tableId, page);
        if (sourceRows.length !== page.length || targetRows.length !== page.length) throw new Error(`target page mismatch: ${tableId}`);
        const sourceHashes = new Map(sourceRows.map((row) => [row.id, stableNonVectorRowHash(row)]));
        validateTargetRows(targetRows, manifest.dimensions);
        for (const row of targetRows) {
          if (sourceHashes.get(row.id) !== stableNonVectorRowHash(row)) throw new Error(`target metadata mismatch: ${row.id}`);
        }
      }
      rows += targetIds.length;
    }
    return { tables: Object.keys(manifest.tables).length, rows, dimensions: manifest.dimensions };
  };

  const searchTarget = async (generation, tableId, vector, { limit = 5 } = {}) => {
    const manifest = readManifest(generation);
    if (!Object.hasOwn(manifest.tables, tableId)) throw new Error("target table is not declared");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("invalid target recall limit");
    const normalized = normalizeVector(vector);
    if (
      !Array.isArray(normalized)
      || normalized.length !== manifest.dimensions
      || normalized.some((item) => typeof item !== "number" || !Number.isFinite(item))
    ) throw new Error("invalid target recall vector");
    const table = await targetTableFor(generation, tableId);
    return (await withTrueDistances(table.vectorSearch(normalized), limit).limit(limit).toArray())
      .map((row) => ({ ...row, vector: normalizeVector(row.vector) }));
  };

  const removeSyntheticProbe = async (generation, tableId, id) => {
    safeUuid(id);
    const table = await targetTableFor(generation, tableId);
    await table.delete(`id = '${id}'`);
  };

  /**
   * 7.27.0: every directory under generations/ with its manifest (or null when it is missing or unreadable),
   * the newest mtime of the directory and its manifest, and its size.
   */
  const listGenerations = async () => {
    assertOpen();
    const output = [];
    let names;
    try {
      names = await readdir(generationsRoot);
    } catch (error) {
      if (error?.code === "ENOENT") return output;
      throw error;
    }
    for (const name of names.sort()) {
      if (!GENERATION_RE.test(name)) continue;
      let root, info;
      try {
        root = generationRoot(name);
        info = await lstat(root);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      let manifest = null;
      let mtimeMs = info.mtimeMs;
      try {
        manifest = readManifest(name);
        mtimeMs = Math.max(mtimeMs, (await lstat(manifestPath(name))).mtimeMs);
      } catch {
        manifest = null; // partial or foreign directory: reported as an orphan, not an error
      }
      output.push({ generation: name, manifest, mtimeMs, bytes: await treeBytes(root) });
    }
    return output;
  };

  /**
   * 7.27.0: remove one non-active generation directory (the quarantined copy of a cancelled, failed or rolled-back
   * migration). The caller audits first. Refuses the active generation and anything that is not an ordinary directory.
   * @param {string} generation Generation id.
   * @param {{protect?: Iterable<string>}} [options] Generation ids that must survive (for example the configured one).
   * @returns {Promise<{generation: string, removed: boolean, bytes: number}>}
   */
  /**
   * 7.27.0: absolute directory of an existing generation (null when it does not exist). Used by the Neo
   * sidecar, which keeps its re-embedded vectors inside the generation so discard and cleanup remove them.
   */
  const generationPath = (generation) => {
    const root = generationRoot(generation);
    return existsSync(root) ? root : null;
  };

  const removeGeneration = async (generation, { protect = [] } = {}) => {
    assertOpen();
    generationId(generation);
    if (generation === activeGeneration || new Set(protect).has(generation)) {
      throw new Error(`refusing to remove the active reembedding generation: ${generation}`);
    }
    const root = generationRoot(generation);
    if (!existsSync(root)) return { generation, removed: false, bytes: 0 };
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`reembedding generation is not an ordinary directory: ${generation}`);
    const prefix = `target:${generation}:`;
    const errors = [];
    for (const [key, entry] of [...handles.entries()]) {
      if (!key.startsWith(prefix)) continue;
      for (const table of entry.tables.values()) {
        try { await table.close?.(); } catch (error) { errors.push(error); }
      }
      try { await entry.db.close?.(); } catch (error) { errors.push(error); }
      handles.delete(key);
    }
    if (errors.length) throw new AggregateError(errors, "closing generation handles before removal failed");
    const bytes = await treeBytes(root);
    await rm(root, { recursive: true, force: false });
    return { generation, removed: true, bytes };
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    const errors = [];
    for (const entry of [...handles.values(), ...retired]) {
      for (const table of entry.tables.values()) {
        try { await table.close?.(); } catch (error) { errors.push(error); }
      }
      try { await entry.db.close?.(); } catch (error) { errors.push(error); }
    }
    handles.clear();
    if (errors.length) throw new AggregateError(errors, "reembedding Lance backend close failed");
  };

  return Object.freeze({
    inventoryActiveGeneration,
    findDuplicateSourceIds,
    createQuarantinedGeneration,
    describeGeneration,
    readSourceBatch,
    writeTargetBatch,
    readBackTargetRows,
    validateGeneration,
    listSourceIds,
    measureSourceText,
    listTargetIds,
    readSourceRowsByIds,
    replaceTargetRows,
    deleteTargetRows,
    updateGenerationSource,
    validateGenerationStreaming,
    searchTarget,
    removeSyntheticProbe,
    listGenerations,
    removeGeneration,
    generationPath,
    close,
  });
}
