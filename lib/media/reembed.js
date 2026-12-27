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
import { safeDebug, safeWarn } from "../safe-logging.js";
import { detectFfmpeg, prepareAudio, prepareImage } from "./transcode.js";
import { sniffMediaType } from "./sniff.js";
import { classifyEmbedFailure } from "../../engine/jobs/media-embed.js";
import { isAmbiguousMediaFailure } from "./queue.js";

/** States of a media row for a re-embedding. Only `migratable` rows move; every other state stays in the old space (B-11). */
export const MEDIA_REEMBEDDING_STATES = Object.freeze([
  "migratable", "blob_missing", "too_large", "no_decoder", "blob_changed", "rejected", "modality_unsupported", "embed_failed",
]);
/** Ids listed per state in the report; the count is always complete. */
export const MEDIA_REPORT_ID_LIMIT = 200;
/** Columns the source filter reads. */
export const MEDIA_FILTER_COLUMNS = Object.freeze(["blobState", "blobPath", "blobSha256", "modality", "mime"]);
/**
 * Driver limits for a media migration: one medium per request (an image takes 6 to 13 s on a CPU, the endpoint is serial) and a
 * small delta behind the freeze gate: at most 8 rows and 120 s (B1-13), more is pulled in beforehand with `catchup`.
 */
export const MEDIA_REEMBEDDING_DRIVER_LIMITS = Object.freeze({
  localBatchSize: 1, remoteBatchSize: 1, freezeDeltaRows: 5, freezeMaxDeltaRows: 8, freezeMaxMs: 120_000,
});
/** Seconds per file measured on the CPU spike (spec 11): lower and upper end. */
export const MEDIA_SECONDS_PER_FILE = Object.freeze({ image: Object.freeze([6.0, 7.9]), audio: Object.freeze([0.8, 3.2]) });

/** Blob-store errors that mean this copy is gone or changed (not a passing I/O fault). */
const BLOB_CHANGED_CODES = /^(media_blob_|ELOOP$|EISDIR$|ENOTDIR$)/;
const OUTAGE_CODES = new Set(["no-candidate", "busy", "transport", "timeout", "dns", "queue-full", "unavailable"]);
/** Failures of one medium after which it stays behind. */
const ROW_FAILURE_LIMIT = 3;

/**
 * Whether a search with a row's own vector found that row. The same medium sent twice has two rows with the same vector, and
 * either of them may come first.
 * @param {{id: string, vector: Iterable<number>}|undefined} hit First hit.
 * @param {{id: string, vector: Iterable<number>}} row Searched row.
 * @returns {boolean}
 */
export function foundItself(hit, row) {
  if (!hit) return false;
  if (hit.id === row.id) return true;
  const [found, own] = [hit.vector, row.vector].map((vector) => Array.from(vector ?? []));
  return own.length > 0 && found.length === own.length && own.every((value, index) => value === found[index]);
}
/** Longest reason text kept for a row that stays behind. */
const REASON_LIMIT = 64;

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

/** Wait `ms`, cut short by an abort signal. */
function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener?.("abort", done); resolve(); }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

function permanent(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

/** Only a vanished copy or a changed one (hash, symlink, not a file) is the row's fault; EIO, EMFILE and the like are the host's. */
function isRowFault(error) {
  const code = String(error?.code ?? "");
  return code === "ENOENT" || BLOB_CHANGED_CODES.test(code);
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
 * @param {{load: (migrationId: string) => Array<{tableId: string, id: string, reason: string}>, save: (migrationId: string, entries: Array<{tableId: string, id: string, reason: string}>) => Promise<void>|void}|null} [options.exclusions]
 *   Durable list of rows that failed for good while embedding (they stay in the old space). Without it the list lives in memory only.
 * @param {object|null} [options.logger] Optional logger.
 * @param {number} [options.retryDelayMs] Pause between two attempts at the same medium after a failure that may be the medium's.
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [options.sleep] Wait function (tests inject a no-op).
 * @returns {{sourceFilter: object, classifyRow: Function, report: Function, bind: Function, excludedRows: Function, strandedRows: Function, identityOf: Function, dimensions: number,
 *   mediaSpace: object, rowEmbedder: Function, probeTargetProvider: Function, runValidationProbes: Function, estimate: Function}}
 */
export function createMediaReembedding({
  blobsFor, ffmpeg = {}, targetModalities = ["image", "audio"], allowFlac = false, imageMaxEdgePx, limits = {}, prepareOptions = {}, exclusions = null, logger = null, retryDelayMs = 2000, sleep = defaultSleep,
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
  /** Rows that failed for good while embedding, `<tableId>|<id>` to `{tableId, id, reason}`; the source filter leaves them out from then on. */
  const excluded = new Map();
  /** Failures per medium that may be the medium's or the endpoint's; kept while the driver waits for the endpoint. */
  const suspects = new Map();
  /** Vectors of the last interrupted block; the repeated call takes them instead of asking the endpoint again. */
  const delivered = new Map();
  let boundMigration = null;
  const exclusionKey = (tableId, id) => `${tableId}|${id}`;

  /**
   * Bind the exclusion list to one migration and load what an earlier run of it saved (a resume after a crash or a restart).
   * @param {string|null} migrationId `null` drops the list (plan and report of a migration that does not exist yet).
   * @returns {number} Number of rows already excluded.
   */
  function bind(migrationId) {
    if (boundMigration === migrationId) return excluded.size;
    // Read before anything changes: a list that cannot be read now is read again by the next call.
    const saved = migrationId === null || migrationId === undefined ? [] : exclusions?.load(migrationId) ?? [];
    boundMigration = migrationId;
    excluded.clear();
    suspects.clear();
    delivered.clear();
    for (const entry of saved) {
      if (entry && typeof entry.tableId === "string" && typeof entry.id === "string") {
        excluded.set(exclusionKey(entry.tableId, entry.id), { tableId: entry.tableId, id: entry.id, reason: String(entry.reason ?? "unknown").slice(0, REASON_LIMIT) });
      }
    }
    return excluded.size;
  }

  async function exclude(tableId, id, reason) {
    excluded.set(exclusionKey(tableId, id), { tableId, id, reason: String(reason).slice(0, REASON_LIMIT) });
    safeDebug(logger, "media.reembed.row-stays-behind", null, { reason });
    if (!exclusions || !boundMigration) return;
    try {
      await exclusions.save(boundMigration, [...excluded.values()]);
    } catch (error) {
      excluded.delete(exclusionKey(tableId, id));
      throw error;
    }
  }

  function classifyUncached(row, tableId) {
    const state = row.blobState ?? "ok";
    if (state !== "ok") return { state: MEDIA_REEMBEDDING_STATES.includes(state) ? state : "rejected" };
    if (!targetModalities.includes(row.modality)) return { state: "modality_unsupported" };
    if (!row.blobPath) return { state: "blob_missing" };
    let bytes;
    try {
      bytes = blobsFor(agentOfTable(tableId)).read(row.blobPath);
    } catch (error) {
      if (!isRowFault(error)) {
        // Nothing is known about the row: neither leave it behind nor remember a state for it.
        safeWarn(logger, "media.reembed.classify", error, { code: error?.code });
        throw Object.assign(permanent("source_read_failed", "a media copy could not be read"), { cause: error, retryable: true });
      }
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
      const result = excluded.has(exclusionKey(tableId, row.id)) ? { state: "embed_failed" } : classifyRow(row, tableId);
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
      const states = new Map(seen.get(table.tableId) ?? []);
      // A row that failed after the last scan is not migratable any more, even though the scan still saw it.
      for (const entry of excluded.values()) if (entry.tableId === table.tableId && states.has(entry.id)) states.set(entry.id, "embed_failed");
      for (const [id, state] of states) {
        rows[state] += 1;
        if (state !== "migratable") ids[state].push(`${table.tableId.split("/")[0]}:${id}`);
      }
    }
    const stayBehind = Object.fromEntries(Object.entries(ids).map(([state, list]) => [state, {
      count: rows[state], ids: list.sort().slice(0, MEDIA_REPORT_ID_LIMIT), truncated: list.length > MEDIA_REPORT_ID_LIMIT,
    }]));
    const total = Object.values(rows).reduce((sum, count) => sum + count, 0);
    const reasons = Object.fromEntries([...excluded.values()].map((entry) => [`${entry.tableId.split("/")[0]}:${entry.id}`, entry.reason]));
    return { schemaVersion: 1, rows: { total, ...rows }, stayBehind, ...(Object.keys(reasons).length ? { embedFailures: reasons } : {}), ffmpeg: { enabled: ffmpegOptions.enabled, available: decoderAvailable() } };
  }

  /**
   * Every row that stays behind, without the cap of the report: the durable list a switch writes (design 2.4 point 3). Reads the latest
   * table scans like `report`; run an inventory first.
   * @param {{tables: Array<{tableId: string}>}} input Tables of the migration.
   * @returns {Array<{tableId: string, agentId: string, id: string, state: string}>} Sorted by table, state, id.
   */
  function strandedRows({ tables } = {}) {
    const out = [];
    for (const table of tables ?? []) {
      const states = new Map(seen.get(table.tableId) ?? []);
      for (const entry of excluded.values()) if (entry.tableId === table.tableId && states.has(entry.id)) states.set(entry.id, "embed_failed");
      for (const [id, state] of states) {
        if (state !== "migratable") out.push({ tableId: table.tableId, agentId: table.tableId.split("/")[0], id, state });
      }
    }
    return out.sort((a, b) => a.tableId.localeCompare(b.tableId) || a.state.localeCompare(b.state) || a.id.localeCompare(b.id));
  }

  /** Error the copy driver understands: an outage or an unusable endpoint is waited out or fails the run, never a row. */
  function unavailable(code, reason = code) {
    return Object.assign(permanent("EMBEDDER_UNAVAILABLE", `media embedding unavailable: ${code}`), { reason });
  }

  /**
   * Whether a failure code is a fault of this one medium (the row stays behind) or of the endpoint or its configuration (the run waits or stops).
   * The classes are those of the worker (`classifyEmbedFailure`, `isAmbiguousMediaFailure`).
   * @param {string} code
   * @returns {"endpoint"|"row"|"maybe-row"} `maybe-row`: the row falls after repeated failures, while the endpoint still embeds the probe sample.
   */
  function failureOwner(code) {
    if (isAmbiguousMediaFailure(code)) return "maybe-row";
    const kind = classifyEmbedFailure(code);
    if (kind === "rejected") return "row";
    // An unreadable answer is the endpoint's state, not the medium's; the run waits or stops.
    return kind === "deferred" || OUTAGE_CODES.has(code) || code === "invalid-response" ? "endpoint" : "maybe-row";
  }

  /**
   * Embed rows from their blob copies, one medium at a time (the endpoint is serial). The agent comes from the table of the
   * migration, never from the row; the copy is read through the blob store, which checks its hash.
   * A medium that cannot be embedded for good (copy missing or changed, not preparable, repeatedly out of time in the preparation, refused by the endpoint, or failing repeatedly
   * while the endpoint embeds the probe sample) is left out of the result and excluded for the rest of the migration: it stays in the old
   * space and is counted in the report (decision B-11). An outage of the endpoint is never a fault of a row and throws `EMBEDDER_UNAVAILABLE`.
   * @param {{record: object, rows: object[], provider: object}} input Migration record, source rows (with `tableId` through `row.agentId`) and the media provider.
   * @returns {Promise<object[]>} Rows with the new vector and `fingerprintId` of the target; rows that stay behind are missing.
   */
  async function rowEmbedder({ record, rows, provider, signal }) {
    bind(record.id);
    const out = [];
    const deliveredKey = (row) => `${row.agentId}|${row.id}|${row.modality}|${row.blobSha256}`;
    const wanted = new Set(rows.map(deliveredKey));
    for (const key of delivered.keys()) if (!wanted.has(key)) delivered.delete(key);
    for (const row of rows) {
      // The migration holds one table per agent; the row's own `agentId` must name one of them.
      const tableId = record.source.tables.map((table) => table.tableId).find((id) => id === `${row.agentId}/memories`);
      if (!tableId) throw permanent("MEDIA_ROW_UNEMBEDDABLE", "media row does not belong to a table of the migration", { rowId: row.id });
      let bytes;
      try {
        bytes = row.blobPath ? blobsFor(agentOfTable(tableId)).read(row.blobPath) : null;
      } catch (error) {
        const code = String(error?.code ?? "");
        if (!isRowFault(error)) {
          safeWarn(logger, "media.reembed.blob", error, { code });
          throw Object.assign(permanent("source_read_failed", "a media copy could not be read"), { cause: error, retryable: true });
        }
        safeWarn(logger, "media.reembed.blob-changed", error, { code, rowId: row.id });
        await exclude(tableId, row.id, "blob_changed");
        continue;
      }
      if (!bytes) { await exclude(tableId, row.id, "blob_missing"); continue; }
      if (delivered.has(deliveredKey(row))) {
        out.push({ ...row, vector: delivered.get(deliveredKey(row)), fingerprintId: record.target.fingerprintId });
        continue;
      }
      const options = prepared();
      let ready;
      for (let attempt = 1; ; attempt += 1) {
        ready = row.modality === "audio" ? await prepareAudio(bytes, options) : await prepareImage(bytes, options);
        // Only a timeout can be the busy machine or the medium; one that always hangs must not hold up the run.
        if (ready.ok || ready.reason !== "timeout" || attempt >= ROW_FAILURE_LIMIT) break;
        await sleep(retryDelayMs, signal);
      }
      // Like an unreadable blob directory: the machine failed, the row must not stay behind for it.
      if (!ready.ok && ready.state === "failed") throw unavailable("prepare-host", "unavailable");
      if (!ready.ok) { await exclude(tableId, row.id, `prepare_${String(ready.reason).replace(/[^a-z0-9_-]/gi, "_")}`); continue; }
      let vector = null;
      let failedFor = null;
      const key = exclusionKey(tableId, row.id);
      while (vector === null && failedFor === null) {
        const suspect = suspects.get(key);
        if (suspect) {
          const probe = await provider.probeMedia({ modality: row.modality, cls: "background" });
          if (!probe.ok) throw unavailable(String(probe.code));
        }
        const result = await provider.embedMedia({
          modality: row.modality,
          bytes: ready.buffer,
          ...(row.modality === "image" ? { mime: ready.mime } : { format: ready.ext }),
          cls: "background",
        });
        if (result?.ok) { vector = [...result.vector]; break; }
        const code = String(result?.code ?? "invalid-response");
        const owner = failureOwner(code);
        if (owner === "endpoint") throw unavailable(code);
        const failures = (suspect?.failures ?? 0) + 1;
        suspects.set(key, { failures });
        if (owner === "row" || failures >= ROW_FAILURE_LIMIT) failedFor = code;
        else await sleep(retryDelayMs, signal);
      }
      suspects.delete(key);
      if (failedFor !== null) { await exclude(tableId, row.id, failedFor); continue; }
      delivered.set(deliveredKey(row), vector);
      out.push({ ...row, vector, fingerprintId: record.target.fingerprintId });
    }
    delivered.clear();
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
   * Validation probes: a few target rows, each searched with its own vector, must come back first (see foundItself).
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
        if (!foundItself(hits[0], row)) return { semanticRecall: false, probed };
        probed += 1;
      }
    }
    return { semanticRecall: probed > 0, probed };
  }

  /**
   * Cost estimate before a start: files per modality times the measured time per file, and the bytes that would leave the machine.
   * @param {{backend: object}} input Backend with the source filter (its listings hold only rows that move).
   * @returns {Promise<{space: "media", files: object, estimatedMs: {minMs: number, maxMs: number}, egressBytes: number, warnings: string[]}>} `warnings` are codes (`times_cpu_measured`, `egress_external_host`).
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
      // Closed codes: the card translates them, no free text travels to the page.
      warnings: ["times_cpu_measured", "egress_external_host"],
    };
  }

  const mediaSpace = Object.freeze({ dimensions: MEDIA_VECTOR_DIM, report, identityOf: mediaIdentityFromFingerprint });
  return Object.freeze({
    sourceFilter, classifyRow, report, identityOf: mediaIdentityFromFingerprint, dimensions: MEDIA_VECTOR_DIM, mediaSpace,
    bind, excludedRows: () => [...excluded.values()], strandedRows, rowEmbedder, probeTargetProvider, runValidationProbes, estimate,
  });
}
