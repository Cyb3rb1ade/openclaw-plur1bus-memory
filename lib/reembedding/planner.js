import { embeddingIdentity, identityId } from "../providers/embedding-identity.js";
import { createHash } from "node:crypto";

import { createMigrationConfirmation } from "./confirmation.js";
import {
  compareEmbeddingFingerprints,
  embeddingFingerprintId,
} from "./fingerprint.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_CONFIRMATION_TTL_MS = 15 * 60 * 1000;

/** Vector spaces a generation can belong to. `media` is planned only when the caller injects the media space (`dependencies.mediaSpace`). */
export const REEMBEDDING_SPACES = Object.freeze(["text", "media"]);
/** Space of every generation and plan that does not name one. */
export const DEFAULT_REEMBEDDING_SPACE = "text";

/**
 * Normalize a space name; an absent value is the text space.
 * @param {unknown} value Space name or undefined.
 * @returns {"text"|"media"} The space.
 */
export function normalizeReembeddingSpace(value) {
  if (value === undefined || value === null) return DEFAULT_REEMBEDDING_SPACE;
  if (typeof value !== "string" || !REEMBEDDING_SPACES.includes(value)) throw new Error("invalid reembedding space");
  return value;
}

/**
 * Disk space a target generation needs: the source bytes plus the new vectors, with a 25 percent reserve.
 * @param {{sourceBytes: number, rows: number, dimensions: number}} input Source size, row count and target width.
 * @returns {{targetBytes: number, requiredFreeBytes: number}} Estimated generation size and the free space to demand.
 */
export function estimateTargetBytes({ sourceBytes, rows, dimensions }) {
  const targetBytes = sourceBytes + rows * dimensions * 4;
  return { targetBytes, requiredFreeBytes: Math.max(1, Math.ceil(targetBytes * 1.25)) };
}

function migrationId(value, label) {
  if (typeof value !== "string" || value.length > 64 || !ID_RE.test(value)) throw new Error(`invalid reembedding ${label}`);
  return value;
}

function tableId(value) {
  if (
    typeof value !== "string"
    || value.length > 512
    || value.split("/").some((segment) => !ID_RE.test(segment))
  ) throw new Error("invalid reembedding table id");
  return value;
}

function normalizeSelection(value, generation, { target = false } = {}) {
  const candidate = value ?? (target
    ? { mode: "generation", generation }
    : { mode: "generation", generation });
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("invalid reembedding generation selection");
  }
  if (candidate.mode === "legacy" && !target && Object.keys(candidate).length === 1) {
    return Object.freeze({ mode: "legacy" });
  }
  if (
    candidate.mode !== "generation"
    || Object.keys(candidate).sort().join(",") !== "generation,mode"
    || migrationId(candidate.generation, "selection generation") !== generation
  ) throw new Error("invalid reembedding generation selection");
  return Object.freeze({ mode: "generation", generation });
}

function normalizeSecretRef(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid target SecretRef");
  if (Object.keys(value).sort().join(",") !== "id,provider,source") throw new Error("invalid target SecretRef fields");
  if (!["env", "store", "file", "exec"].includes(value.source)) throw new Error("invalid target SecretRef source");
  if (typeof value.provider !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value.provider)) {
    throw new Error("invalid target SecretRef provider");
  }
  if (typeof value.id !== "string" || !value.id || value.id.length > 256) throw new Error("invalid target SecretRef id");
  return Object.freeze({ source: value.source, provider: value.provider, id: value.id });
}

function normalizeTable(table, sourceDimensions) {
  if (!table || typeof table !== "object" || Array.isArray(table)) throw new Error("invalid source table inventory");
  const normalizedTableId = tableId(table.tableId);
  const version = typeof table.version === "string" && table.version ? table.version : null;
  if (!version) throw new Error("source table version is required");
  if (!Number.isSafeInteger(table.rowCount) || table.rowCount < 0) throw new Error("invalid source table row count");
  if (!Number.isSafeInteger(table.estimatedBytes) || table.estimatedBytes < 0) throw new Error("invalid source table byte estimate");
  if (table.dimensions !== undefined && table.dimensions !== sourceDimensions) {
    throw new Error(`source table dimension mismatch: ${normalizedTableId}`);
  }
  return Object.freeze({ tableId: normalizedTableId, version, rowCount: table.rowCount, estimatedBytes: table.estimatedBytes });
}

function validateProbeVector(value, dimensions) {
  const vector = ArrayBuffer.isView(value) ? Array.from(value) : value;
  if (!Array.isArray(vector) || vector.length !== dimensions) {
    throw new Error(`target provider probe dimension mismatch: expected ${dimensions}`);
  }
  if (vector.some((item) => typeof item !== "number" || !Number.isFinite(item))) {
    throw new Error("target provider probe returned a non-finite vector");
  }
}

/**
 * Error for source rows that share an id; the target generation requires unique ids. The message names a few of them
 * (it is cut at 300 characters in a record), `duplicates` holds all.
 * @param {Array<{tableId: string, ids: string[]}>} duplicates Affected tables.
 * @returns {Error} Error with the code `reembedding_duplicate_ids`.
 */
export function duplicateSourceIdsError(duplicates) {
  const count = duplicates.reduce((sum, table) => sum + table.ids.length, 0);
  const [{ tableId: first, ids }] = duplicates;
  const more = count > ids.slice(0, 2).length ? ` (${count} ids in ${duplicates.length} table(s))` : "";
  const error = new Error(`duplicate source row ids in ${first}: ${ids.slice(0, 2).join(", ")}${more}; repair them first (agent tables: scripts/dedupe-memory-ids.mjs)`);
  error.code = "reembedding_duplicate_ids";
  error.duplicates = duplicates;
  return error;
}

function digestPlan(plan) {
  return `sha256:${createHash("sha256").update(JSON.stringify(plan)).digest("hex")}`;
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/** Build a hash-bound plan without writing a source or target generation. */
export async function createReembeddingPlan(request = {}, dependencies = {}) {
  const id = migrationId(request.id, "migration id");
  const targetGeneration = migrationId(request.targetGeneration || `generation-${id}`, "target generation");
  const space = normalizeReembeddingSpace(request.space);
  // 7.27.0: the media space is planned only with the media dependency (lib/media/reembed.js, loaded behind the media gate); the
  // planner imports nothing of it. Without it the media space stays refused, as before.
  const mediaSpace = space === "media" ? dependencies.mediaSpace : null;
  if (space !== DEFAULT_REEMBEDDING_SPACE && (!mediaSpace || typeof mediaSpace.report !== "function")) {
    const error = new Error(`reembedding space is not enabled yet: ${space}`);
    error.code = "space_not_supported";
    throw error;
  }
  if (!request.target || typeof request.target !== "object" || !request.target.fingerprint) {
    throw new Error("target embedding fingerprint is required");
  }
  for (const name of ["inventoryActiveGeneration", "statDisk", "probeTargetProvider"]) {
    if (typeof dependencies[name] !== "function") throw new Error(`reembedding planner dependency unavailable: ${name}`);
  }
  const now = typeof dependencies.now === "function" ? dependencies.now : Date.now;
  const nowValue = now();
  if (!Number.isSafeInteger(nowValue) || nowValue < 0) throw new Error("invalid reembedding planner clock");

  const generations = await dependencies.inventoryActiveGeneration();
  if (!Array.isArray(generations) || generations.length !== 1) {
    throw new Error("reembedding requires exactly one active generation");
  }
  const sourceRaw = generations[0];
  if (!sourceRaw || typeof sourceRaw !== "object" || !sourceRaw.fingerprint) {
    throw new Error("invalid active generation inventory");
  }
  const sourceGeneration = migrationId(sourceRaw.generation, "source generation");
  if (sourceGeneration === targetGeneration) throw new Error("target generation must differ from the active generation");
  if (mediaSpace) {
    const wanted = mediaSpace.dimensions ?? 768;
    if (request.target.fingerprint.dimensions !== wanted || sourceRaw.fingerprint.dimensions !== wanted) {
      const error = new Error(`the media space is ${wanted}-dimensional; source and target must be too`);
      error.code = "media_dimension";
      throw error;
    }
  }
  const comparison = compareEmbeddingFingerprints(sourceRaw.fingerprint, request.target.fingerprint);
  if (!comparison.requiresMigration) throw new Error("reembedding plan does not change the embedding fingerprint");
  if (!Array.isArray(sourceRaw.tables)) throw new Error("invalid source table inventory");
  const tables = sourceRaw.tables.map((table) => normalizeTable(table, sourceRaw.fingerprint.dimensions));
  if (new Set(tables.map((table) => table.tableId)).size !== tables.length) throw new Error("duplicate source table inventory");
  // Checked for every table before the probe: found later, the copy stops with part of the tables already paid for.
  if (typeof dependencies.findDuplicateSourceIds === "function") {
    const duplicates = [];
    for (const { tableId } of tables.filter((table) => table.rowCount > 1)) {
      const ids = await dependencies.findDuplicateSourceIds(tableId);
      if (ids.length) duplicates.push({ tableId, ids });
    }
    if (duplicates.length) throw duplicateSourceIdsError(duplicates);
  }

  const rows = tables.reduce((sum, table) => sum + table.rowCount, 0);
  const sourceBytes = tables.reduce((sum, table) => sum + table.estimatedBytes, 0);
  const { targetBytes, requiredFreeBytes } = estimateTargetBytes({ sourceBytes, rows, dimensions: request.target.fingerprint.dimensions });
  const disk = await dependencies.statDisk();
  if (!disk || !Number.isSafeInteger(disk.freeBytes) || disk.freeBytes < requiredFreeBytes) {
    throw new Error(`insufficient disk space for reembedding target generation (required ${requiredFreeBytes} bytes)`);
  }

  let probeStatus;
  if (request.target.fingerprint.provider === "local-transformers") {
    const artifactStatus = typeof dependencies.inspectTargetArtifacts === "function"
      ? await dependencies.inspectTargetArtifacts({ fingerprint: request.target.fingerprint })
      : { ready: false, verified: false };
    if (artifactStatus?.ready === true && artifactStatus?.verified === true) {
      validateProbeVector(
        await dependencies.probeTargetProvider({ target: request.target, purpose: "reembedding-plan" }),
        request.target.fingerprint.dimensions,
      );
      probeStatus = "passed";
    } else {
      probeStatus = "probe_deferred_local_artifact";
    }
  } else {
    validateProbeVector(
      await dependencies.probeTargetProvider({ target: request.target, purpose: "reembedding-plan" }),
      request.target.fingerprint.dimensions,
    );
    probeStatus = "passed";
  }

  const ttlMs = request.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 60 * 60 * 1000) {
    throw new Error("invalid reembedding confirmation TTL");
  }
  // The media space names its identity in the shape the media store expects (engine/store/media-db.js), not the text shape.
  const identityOf = typeof mediaSpace?.identityOf === "function" ? mediaSpace.identityOf : embeddingIdentity;
  const identityIdOf = mediaSpace ? (fingerprint) => identityId(identityOf(fingerprint)) : identityId;
  // The media report (rows that move, rows that stay behind and why) is part of the plan and so of its digest.
  const media = mediaSpace ? await mediaSpace.report({ tables, target: request.target }) : null;
  if (media && media.rows?.migratable === 0) {
    const error = new Error("no media row can be re-embedded (see the report)");
    error.code = "media_nothing_to_migrate";
    error.report = media;
    throw error;
  }
  const plan = deepFreeze({
    schemaVersion: 1,
    id,
    space,
    createdAt: new Date(nowValue).toISOString(),
    source: {
      generation: sourceGeneration,
      selection: normalizeSelection(sourceRaw.selection, sourceGeneration),
      configRevision: typeof sourceRaw.configRevision === "string" ? sourceRaw.configRevision : null,
      fingerprintId: comparison.leftId,
      fingerprint: sourceRaw.fingerprint,
      identity: identityOf(sourceRaw.fingerprint),
      identityId: identityIdOf(sourceRaw.fingerprint),
      ...(sourceRaw.secretRef ? { secretRef: normalizeSecretRef(sourceRaw.secretRef) } : {}),
      tables,
      // Folders with a table under a name no agent can have (backups); they are not copied.
      ...(sourceRaw.skippedPartitions?.length ? { skippedPartitions: [...sourceRaw.skippedPartitions] } : {}),
    },
    target: {
      generation: targetGeneration,
      selection: normalizeSelection(undefined, targetGeneration, { target: true }),
      fingerprintId: comparison.rightId,
      fingerprint: request.target.fingerprint,
      identity: identityOf(request.target.fingerprint),
      identityId: identityIdOf(request.target.fingerprint),
      ...(request.target.secretRef ? { secretRef: normalizeSecretRef(request.target.secretRef) } : {}),
      probeStatus,
    },
    estimates: {
      rows,
      providerCalls: rows,
      sourceBytes,
      targetBytes,
      requiredFreeBytes,
      freeBytes: disk.freeBytes,
    },
    ...(media ? { media } : {}),
  });
  const planDigest = digestPlan(plan);
  const confirmation = createMigrationConfirmation({
    planDigest,
    expiresAt: nowValue + ttlMs,
    ...(dependencies.randomBytes ? { randomBytes: dependencies.randomBytes } : {}),
  });
  return deepFreeze({ plan, planDigest, confirmation });
}
