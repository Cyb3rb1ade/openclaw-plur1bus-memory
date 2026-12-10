/**
 * lib/media/reembed.js: re-embedding of the media space (spec v2 chapter 11, package B1-9).
 *
 * The existing machine (`lib/reembedding/*`) does the work; this module only supplies what is specific to media and injects it:
 *   - a source filter for the Lance backend (`createMediaReembedding().sourceFilter`): rows without a usable blob copy stay in the
 *     old space (decision B-11) and are not part of the source view, so row counts, id lists, batches and validation all agree;
 *   - a report of what moves and what stays behind (`blob_missing`, `too_large`, `no_decoder`, ...), with counts and ids;
 *   - a row embedder (`rowEmbedder`) that embeds from the blob copy: it reads the copy, checks its hash, prepares it
 *     (ffmpeg conversion through `lib/media/transcode.js`, never without the admin switch) and asks the media provider;
 *   - the identity of the media space in the shape of `engine/store/media-db.js`, a probe and validation probes, a cost estimate.
 *
 * The machine never imports this module: the caller builds it behind `mediaSpace.enabled` and passes it in
 * (`dependencies.mediaSpace` of the planner, `rowEmbedders.media` of the coordinator, `sourceFilter` of the backend).
 * Nothing here starts a process, a timer or a request on its own, and no file is written. Switching a media generation on is not part of
 * this module.
 */

import { mediaEmbeddingIdentity, MEDIA_VECTOR_DIM, MEDIA_STORE_DIRNAME } from "../../engine/store/media-db.js";
import { join } from "node:path";
import { safeAgentId } from "../sql-safety.js";
import { safeDebug } from "../safe-logging.js";
import { detectFfmpeg, prepareAudio, prepareImage } from "./transcode.js";
import { sniffMediaType } from "./sniff.js";

/** States of a media row for a re-embedding. Only `migratable` rows move; every other state stays in the old space (B-11). */
export const MEDIA_REEMBEDDING_STATES = Object.freeze([
  "migratable", "blob_missing", "too_large", "no_decoder", "blob_changed", "rejected", "modality_unsupported",
]);
/** Ids listed per state in the report; the count is always complete. */
export const MEDIA_REPORT_ID_LIMIT = 200;
/** Columns the source filter reads. */
export const MEDIA_FILTER_COLUMNS = Object.freeze(["blobState", "blobPath", "blobSha256", "modality", "mime"]);
/**
 * Driver limits for a media migration: one medium per request (an image takes 6 to 13 s on a CPU, the endpoint is serial) and a
 * small delta behind the freeze gate, so the freeze cap of 5 minutes holds.
 */
export const MEDIA_REEMBEDDING_DRIVER_LIMITS = Object.freeze({
  localBatchSize: 1, remoteBatchSize: 1, freezeDeltaRows: 5, freezeMaxDeltaRows: 20,
});
/** Seconds per file measured on the CPU spike (spec 11): lower and upper end. */
export const MEDIA_SECONDS_PER_FILE = Object.freeze({ image: Object.freeze([6.0, 7.9]), audio: Object.freeze([0.8, 3.2]) });

const OUTAGE_CODES = new Set(["no-candidate", "busy", "transport", "timeout", "queue-full", "unavailable"]);
/** Codes that say the endpoint is not usable as configured (consent expired, URL refused, capability missing): not a fault of the row. */
const CONFIG_CODES = new Set(["credential-rejected", "no-credential", "url-policy", "capability-missing"]);

/**
 * Directories of a media migration: the active store root and a state root of its own, so generations of the text space and of
 * the media space never share a `generations/` directory (the text lifecycle would see them as orphans).
 * @param {{baseDbPath: string, stateRoot: string}} input Base database path and the text state root.
 * @returns {{activeRoot: string, stateRoot: string}} Roots for `createLanceGenerationBackend` and `createMigrationStateStore`.
 */
export function resolveMediaReembeddingRoots({ baseDbPath, stateRoot }) {
  if (typeof baseDbPath !== "string" || !baseDbPath || typeof stateRoot !== "string" || !stateRoot) throw new TypeError("media re-embedding roots need baseDbPath and stateRoot");
  // Fixed names under the given roots: no caller-supplied part, and the directories may not exist yet.
  return { activeRoot: join(baseDbPath, MEDIA_STORE_DIRNAME), stateRoot: join(stateRoot, "media-space") };
}

/**
 * Identity of the media space for a fingerprint, in the shape the media store checks (`mediaEmbeddingIdentity`). The resolver of
 * the media store must return the same value for the active profile, or a switched generation meets EMBEDDING_IDENTITY_MISMATCH.
 * @param {object} fingerprint Normalised fingerprint of a media profile (`fingerprintForProfile`).
 * @returns {Readonly<object>} Frozen identity with 768 dimensions.
 */
export function mediaIdentityFromFingerprint(fingerprint) {
  let modalities = [];
  let preprocessing = {};
  try {
    const scheme = JSON.parse(fingerprint.prefixScheme ?? "null");
    const media = Array.isArray(scheme) ? scheme.find((part) => part && typeof part === "object" && part.media)?.media : null;
    if (media) {
      modalities = Array.isArray(media.modalities) ? media.modalities : [];
      preprocessing = media.preprocessing && typeof media.preprocessing === "object" ? media.preprocessing : {};
    }
  } catch {
    // A prefix scheme that is not JSON names no media block: the identity then has no modalities.
  }
  return mediaEmbeddingIdentity({
    provider: fingerprint.provider,
    model: fingerprint.model,
    revision: fingerprint.revision,
    backend: fingerprint.backend,
    artifacts: [...(fingerprint.artifacts ?? [])],
    normalization: fingerprint.normalization,
    pooling: fingerprint.pooling,
    dtype: fingerprint.dtype,
    modalities,
    preprocessing,
  });
}

function permanent(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function agentOfTable(tableId) {
  const parts = String(tableId).split("/");
  if (parts.length !== 2 || parts[1] !== "memories") throw permanent("MEDIA_TABLE", "not a media table id");
  return safeAgentId(parts[0]);
}

/**
 * Build the media parts of a re-embedding.
 * @param {object} options
 * @param {(agentId: string) => {read: (blobPath: string) => Buffer|null}} options.blobsFor Blob store of an agent (`space.blobsFor`).
 * @param {{enabled?: boolean, path?: string}} [options.ffmpeg] The admin switch and path (`mediaSpace.transcode`). Detection only.
 * @param {string[]} [options.targetModalities] Modalities the target profile embeds; default image and audio.
 * @param {boolean} [options.allowFlac] FLAC confirmed by the depth probe.
 * @param {number} [options.imageMaxEdgePx] Preparation limit for images.
 * @param {object} [options.limits] Preparation limits (`maxFileBytes`, `maxAudioSeconds`, `maxImagePixels`).
 * @param {object} [options.prepareOptions] Extra options for the preparation (injected `execFile`, `env`, `tempRoot`, tests).
 * @param {object|null} [options.logger] Optional logger.
 * @returns {{sourceFilter: object, classifyRow: Function, report: Function, identityOf: Function, dimensions: number,
 *   mediaSpace: object, rowEmbedder: Function, probeTargetProvider: Function, runValidationProbes: Function, estimate: Function}}
 */
export function createMediaReembedding({
  blobsFor, ffmpeg = {}, targetModalities = ["image", "audio"], allowFlac = false, imageMaxEdgePx, limits = {}, prepareOptions = {}, logger = null,
} = {}) {
  if (typeof blobsFor !== "function") throw new TypeError("media re-embedding needs blobsFor");
  const ffmpegOptions = { enabled: ffmpeg.enabled === true, path: ffmpeg.path || "" };
  const decoderAvailable = () => ffmpegOptions.enabled && detectFfmpeg({ ffmpegPath: ffmpegOptions.path || undefined, env: prepareOptions.env, platform: prepareOptions.platform }).available;
  const prepared = () => ({
    ...prepareOptions, ffmpeg: ffmpegOptions, limits, allowFlac, ...(imageMaxEdgePx ? { imageMaxEdgePx } : {}), ...(logger ? { logger } : {}),
  });

  /** Classification per row; the key covers everything the result depends on. */
  const cache = new Map();
  /** States seen by the latest scan of each table (for the report). */
  const seen = new Map();

  function classifyUncached(row, tableId) {
    const state = row.blobState ?? "ok";
    if (state !== "ok") return { state: MEDIA_REEMBEDDING_STATES.includes(state) ? state : "rejected" };
    if (!targetModalities.includes(row.modality)) return { state: "modality_unsupported" };
    if (!row.blobPath) return { state: "blob_missing" };
    let bytes;
    try {
      bytes = blobsFor(agentOfTable(tableId)).read(row.blobPath);
    } catch (error) {
      safeDebug(logger, "media.reembed.classify", error, { code: error?.code });
      return { state: "blob_changed" };
    }
    if (!bytes) return { state: "blob_missing" };
    if (row.blobSha256 && !String(row.blobPath).includes(row.blobSha256)) return { state: "blob_changed" };
    const sniffed = sniffMediaType(bytes);
    if (!sniffed || sniffed.kind !== row.modality) return { state: "rejected" };
    const ffmpegOk = decoderAvailable();
    const direct = row.modality === "image"
      ? sniffed.type === "jpeg" || sniffed.type === "png"
      : sniffed.type === "mp3" || sniffed.type === "wav" || (sniffed.type === "flac" && allowFlac);
    if (!direct && !ffmpegOk) return { state: "no_decoder", sourceType: sniffed.type };
    return { state: "migratable", sourceType: sniffed.type, bytes: bytes.length };
  }

  /**
   * Classify one row of a media table.
   * @param {object} row Row with the filter columns.
   * @param {string} tableId `<agentId>/memories`.
   * @returns {{state: string, sourceType?: string, bytes?: number}} State from `MEDIA_REEMBEDDING_STATES`.
   */
  function classifyRow(row, tableId) {
    const key = `${tableId}|${row.id}`;
    const stamp = [row.blobState, row.blobPath, row.blobSha256, row.modality, targetModalities.join(","), decoderAvailable(), allowFlac].join("|");
    const hit = cache.get(key);
    if (hit && hit.stamp === stamp) return hit.result;
    const result = classifyUncached(row, tableId);
    cache.set(key, { stamp, result });
    return result;
  }

  const sourceFilter = Object.freeze({
    columns: MEDIA_FILTER_COLUMNS,
    begin({ tableId }) { seen.set(tableId, new Map()); },
    accept(row, { tableId }) {
      const result = classifyRow(row, tableId);
      if (!seen.has(tableId)) seen.set(tableId, new Map());
      seen.get(tableId).set(row.id, result.state);
      return result.state === "migratable";
    },
  });

  /**
   * Report of the latest table scans: counts of every state and the ids of rows that stay behind. Reads nothing itself; the planner
   * calls it right after the inventory scanned the tables.
   * @param {{tables: Array<{tableId: string}>}} input Tables of the plan.
   * @returns {{schemaVersion: 1, rows: object, stayBehind: object}} Counts per state, and per non-migratable state the count and up to 200 ids.
   */
  function report({ tables } = {}) {
    const rows = Object.fromEntries(MEDIA_REEMBEDDING_STATES.map((state) => [state, 0]));
    const ids = Object.fromEntries(MEDIA_REEMBEDDING_STATES.filter((state) => state !== "migratable").map((state) => [state, []]));
    for (const table of tables ?? []) {
      for (const [id, state] of seen.get(table.tableId) ?? []) {
        rows[state] += 1;
        if (state !== "migratable") ids[state].push(`${table.tableId.split("/")[0]}:${id}`);
      }
    }
    const stayBehind = Object.fromEntries(Object.entries(ids).map(([state, list]) => [state, {
      count: rows[state], ids: list.sort().slice(0, MEDIA_REPORT_ID_LIMIT), truncated: list.length > MEDIA_REPORT_ID_LIMIT,
    }]));
    const total = Object.values(rows).reduce((sum, count) => sum + count, 0);
    return { schemaVersion: 1, rows: { total, ...rows }, stayBehind, ffmpeg: { enabled: ffmpegOptions.enabled, available: decoderAvailable() } };
  }

  /** Throw an error the copy driver understands: an outage is waited out, anything else fails the batch. */
  function embedFailure(code, rowId) {
    if (OUTAGE_CODES.has(code) || code === "no-runtime") {
      return Object.assign(permanent("EMBEDDER_UNAVAILABLE", `media embedding unavailable: ${code}`), { reason: code === "no-runtime" ? "unavailable" : code });
    }
    if (CONFIG_CODES.has(code)) return Object.assign(permanent("EMBEDDER_UNAVAILABLE", `media embedding not usable as configured: ${code}`), { reason: code });
    return permanent("MEDIA_ROW_UNEMBEDDABLE", `media row cannot be embedded: ${code}`, { reason: code, rowId });
  }

  /**
   * Embed rows from their blob copies, one medium at a time (the endpoint is serial). The agent comes from the table of the
   * migration, never from the row; the copy is read through the blob store, which checks its hash.
   * @param {{record: object, rows: object[], provider: object}} input Migration record, source rows (with `tableId` through `row.agentId`) and the media provider.
   * @returns {Promise<object[]>} Rows with the new vector and `fingerprintId` of the target.
   */
  async function rowEmbedder({ record, rows, provider }) {
    const out = [];
    for (const row of rows) {
      // The migration holds one table per agent; the row's own `agentId` must name one of them.
      const tableId = record.source.tables.map((table) => table.tableId).find((id) => id === `${row.agentId}/memories`);
      if (!tableId) throw permanent("MEDIA_ROW_UNEMBEDDABLE", "media row does not belong to a table of the migration", { rowId: row.id });
      let bytes;
      try {
        bytes = row.blobPath ? blobsFor(agentOfTable(tableId)).read(row.blobPath) : null;
      } catch (error) {
        throw permanent("MEDIA_ROW_UNEMBEDDABLE", "media blob copy changed or is unsafe", { rowId: row.id, reason: error?.code ?? "blob" });
      }
      if (!bytes) throw permanent("MEDIA_ROW_UNEMBEDDABLE", "media blob copy is missing", { rowId: row.id, reason: "blob_missing" });
      const options = prepared();
      const ready = row.modality === "audio" ? await prepareAudio(bytes, options) : await prepareImage(bytes, options);
      if (!ready.ok) throw permanent("MEDIA_ROW_UNEMBEDDABLE", `media row cannot be prepared: ${ready.reason}`, { rowId: row.id, reason: ready.reason });
      const result = await provider.embedMedia({
        modality: row.modality,
        bytes: ready.buffer,
        ...(row.modality === "image" ? { mime: ready.mime } : { format: ready.ext }),
        cls: "background",
      });
      if (!result?.ok) throw embedFailure(result?.code ?? "invalid-response", row.id);
      out.push({ ...row, vector: [...result.vector], fingerprintId: record.target.fingerprintId });
    }
    return out;
  }

  /**
   * Probe for the planner: one short text through the real provider, so a host without media egress consent fails at plan time.
   * @param {object} provider Media provider (`embedText`).
   * @returns {() => Promise<number[]>} `probeTargetProvider` dependency of the planner.
   */
  function probeTargetProvider(provider) {
    return async () => {
      const result = await provider.embedText("probe", { purpose: "passage", cls: "interactive" });
      if (!result?.ok) throw permanent("EMBEDDER_UNAVAILABLE", `media target probe failed: ${result?.code ?? "invalid-response"}`, { reason: result?.code });
      return result.vector;
    };
  }

  /**
   * Validation probes: a few target rows, each searched with its own vector, must come back first.
   * @param {{record: object, backend: object}} input Migration record and the Lance backend.
   * @returns {Promise<{semanticRecall: boolean, probed: number}>}
   */
  async function runValidationProbes({ record, backend }) {
    let probed = 0;
    for (const table of record.source.tables) {
      const ids = (await backend.listTargetIds(record.target.generation, table.tableId)).slice(0, 3);
      const rows = ids.length ? await backend.readBackTargetRows(record.target.generation, table.tableId, ids) : [];
      for (const row of rows) {
        const hits = await backend.searchTarget(record.target.generation, table.tableId, row.vector, { limit: 1 });
        if (hits[0]?.id !== row.id) return { semanticRecall: false, probed };
        probed += 1;
      }
    }
    return { semanticRecall: probed > 0, probed };
  }

  /**
   * Cost estimate before a start: files per modality times the measured time per file, and the bytes that would leave the machine.
   * @param {{backend: object}} input Backend with the source filter (its listings hold only rows that move).
   * @returns {Promise<{space: "media", files: object, estimatedMs: {minMs: number, maxMs: number}, egressBytes: number, warnings: string[]}>}
   */
  async function estimate({ backend }) {
    const inventory = (await backend.inventoryActiveGeneration())[0];
    const files = { image: 0, audio: 0 };
    let egressBytes = 0;
    for (const table of inventory.tables) {
      const { ids } = await backend.listSourceIds(table.tableId);
      for (let start = 0; start < ids.length; start += 500) {
        for (const row of await backend.readSourceRowsByIds(table.tableId, ids.slice(start, start + 500), { withVector: false })) {
          if (row.modality in files) files[row.modality] += 1;
          egressBytes += Number(row.blobBytes ?? 0);
        }
      }
    }
    const span = (index) => Math.round((files.image * MEDIA_SECONDS_PER_FILE.image[index] + files.audio * MEDIA_SECONDS_PER_FILE.audio[index]) * 1000);
    return {
      space: "media",
      files,
      estimatedMs: { minMs: span(0), maxMs: span(1) },
      egressBytes,
      warnings: ["times are CPU measurements with strong spread; a GPU host is faster", "the bytes leave this machine when the target is an external host"],
    };
  }

  const mediaSpace = Object.freeze({ dimensions: MEDIA_VECTOR_DIM, report, identityOf: mediaIdentityFromFingerprint });
  return Object.freeze({
    sourceFilter, classifyRow, report, identityOf: mediaIdentityFromFingerprint, dimensions: MEDIA_VECTOR_DIM, mediaSpace,
    rowEmbedder, probeTargetProvider, runValidationProbes, estimate,
  });
}
