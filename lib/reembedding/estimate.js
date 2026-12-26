import { embeddingTextForStoredMode } from "../embedding-text.js";
import { embeddingFingerprintId } from "./fingerprint.js";
import { estimateTargetBytes } from "./planner.js";

/**
 * 7.27.0: cost, time and space estimate for a re-embedding. Writes nothing. Only an explicit `probe` calls the target
 * provider (16 rows, which costs a few tokens for a remote model).
 */

/** Rows embedded by the optional timing probe. */
export const ESTIMATE_PROBE_ROWS = 16;
/** Characters per token used for every token estimate (a rough rule of thumb, not a tokenizer). */
export const CHARS_PER_TOKEN = 4;
/** Duty cycle the copy driver defaults to, used to turn a measured speed into wall-clock time. */
const DEFAULT_DUTY = Object.freeze({ local: 0.5, remote: 1 });

/**
 * Price list used for the cost estimate. These are ESTIMATES: list prices in US dollars per million input tokens for
 * OpenAI's standard (non-batch) embedding endpoint, noted from the public price page in December 2026. Prices change;
 * the number is only a guide and is labelled as such in every result. Unknown models report no price.
 */
export const EMBEDDING_PRICE_TABLE = Object.freeze({
  source: "OpenAI public API price list, standard endpoint (estimate, not a quote)",
  asOf: "2026-12",
  currency: "USD",
  perMillionTokens: Object.freeze({
    "text-embedding-3-small": 0.02,
    "text-embedding-3-large": 0.13,
    "text-embedding-ada-002": 0.1,
  }),
});

function tableLabel(tableId) {
  const parts = tableId.split("/");
  return parts[0] === "shared" ? `shared:${parts[1]}` : parts[0];
}

function priceFor(fingerprint, tokens) {
  if (fingerprint.provider === "local-transformers") {
    return { known: true, estimate: true, currency: "USD", perMillionTokens: 0, amount: 0, note: "local model, no provider cost" };
  }
  if (fingerprint.provider === "local-inference") {
    // Instance targets run on the operator's own inference instance: no per-token price, only time and hardware.
    return { known: true, estimate: true, currency: "USD", perMillionTokens: 0, amount: 0, note: "keine API-Kosten (eigene Instanz)" };
  }
  const model = fingerprint.model.startsWith("openai/") ? fingerprint.model.slice("openai/".length) : fingerprint.model;
  const perMillion = fingerprint.provider === "openai" ? EMBEDDING_PRICE_TABLE.perMillionTokens[model] : undefined;
  if (perMillion === undefined) {
    return { known: false, estimate: true, note: "no price known for this model or endpoint; check your provider" };
  }
  return {
    known: true,
    estimate: true,
    currency: EMBEDDING_PRICE_TABLE.currency,
    perMillionTokens: perMillion,
    amount: Math.round((tokens / 1_000_000) * perMillion * 10_000) / 10_000,
    source: EMBEDDING_PRICE_TABLE.source,
    asOf: EMBEDDING_PRICE_TABLE.asOf,
  };
}

/**
 * Estimate rows, tokens, price, disk space and (with a probe) duration.
 * @param {object} input
 * @param {{fingerprint: object, tables: object[]}} input.inventory Active generation inventory.
 * @param {{fingerprint: object}} input.target Resolved target.
 * @param {object} input.backend Needs measureSourceText; readSourceBatch for the probe.
 * @param {() => Promise<{freeBytes: number}>} [input.statDisk] Free disk space.
 * @param {(args: {target: object, texts: string[]}) => Promise<void>} [input.embedProbe] Embeds the texts with the target provider; when given together with `probe: true`, the speed is measured.
 * @param {boolean} [input.probe] Explicit consent to call the provider for the timing probe.
 * @param {{assert: Function}} [input.egressGate] 7.27.0: refuses the probe for an own address without egress acknowledgement (counting alone stays allowed).
 * @param {() => number} [input.monotonicNow] Millisecond clock.
 * @param {number} [input.maxScanRows] Rows read per table before the text size is extrapolated.
 * @returns {Promise<object>} The estimate.
 */
export async function estimateReembedding({
  inventory,
  target,
  backend,
  statDisk,
  embedProbe,
  probe = false,
  egressGate = null,
  monotonicNow = () => performance.now(),
  maxScanRows = 200_000,
} = {}) {
  if (!inventory || !Array.isArray(inventory.tables)) throw new Error("estimate needs the active generation inventory");
  if (!target?.fingerprint) throw new Error("estimate needs a target fingerprint");
  if (typeof backend?.measureSourceText !== "function") throw new Error("estimate needs a backend that can measure source text");
  const sourceFingerprint = inventory.fingerprint;
  const warnings = [];

  const tables = [];
  for (const table of inventory.tables) {
    const measured = table.rowCount > 0
      ? await backend.measureSourceText(table.tableId, { maxRows: maxScanRows })
      : { rows: 0, chars: 0, totalRows: 0, sampled: false };
    const chars = measured.rows > 0 && measured.sampled
      ? Math.round((measured.chars / measured.rows) * table.rowCount)
      : measured.chars;
    tables.push({
      tableId: table.tableId,
      scope: tableLabel(table.tableId),
      rows: table.rowCount,
      chars,
      tokens: Math.ceil(chars / CHARS_PER_TOKEN),
      sourceBytes: table.estimatedBytes,
      sampled: measured.sampled === true,
    });
  }
  const rows = tables.reduce((sum, table) => sum + table.rows, 0);
  const chars = tables.reduce((sum, table) => sum + table.chars, 0);
  const tokens = tables.reduce((sum, table) => sum + table.tokens, 0);
  const sourceBytes = tables.reduce((sum, table) => sum + table.sourceBytes, 0);
  const { targetBytes, requiredFreeBytes } = estimateTargetBytes({ sourceBytes, rows, dimensions: target.fingerprint.dimensions });
  const disk = typeof statDisk === "function" ? await statDisk() : null;
  const freeBytes = Number.isSafeInteger(disk?.freeBytes) ? disk.freeBytes : null;
  if (freeBytes !== null && freeBytes < requiredFreeBytes) warnings.push("not enough free disk space for the target generation");
  if (inventory.skippedPartitions?.length) warnings.push(`folders without a valid agent id are not copied: ${inventory.skippedPartitions.join(", ")}`);
  if (tables.some((table) => table.sampled)) warnings.push("text size was extrapolated from a sample of the largest tables");

  const from = sourceFingerprint?.dimensions ?? null;
  const to = target.fingerprint.dimensions;
  const shrinks = from !== null && to < from;
  if (shrinks) {
    warnings.push(`dimensions shrink from ${from} to ${to}: retrieval quality can drop, especially for small or non-Matryoshka models; compare recall before switching`);
  }
  if (from !== null && to === from) warnings.push("same dimension count: the vectors still change, nothing mixes with the old ones");

  let duration = null;
  const remote = target.fingerprint.provider !== "local-transformers";
  const duty = remote ? DEFAULT_DUTY.remote : DEFAULT_DUTY.local;
  if (probe) {
    egressGate?.assert(target.fingerprint, "the timing probe (it embeds 16 source rows)");
    if (typeof embedProbe !== "function") throw new Error("estimate probe is unavailable");
    const table = inventory.tables.find((candidate) => candidate.rowCount > 0);
    if (table) {
      const sample = await backend.readSourceBatch(table.tableId, { offset: 0, limit: ESTIMATE_PROBE_ROWS });
      const texts = sample
        .filter((row) => typeof row.text === "string" && row.text.trim())
        .map((row) => embeddingTextForStoredMode(row.text, row.embeddingTextMode, { contextHeader: row.embeddingContextHeader }).text);
      if (texts.length) {
        const started = monotonicNow();
        await embedProbe({ target, texts });
        const elapsedMs = Math.max(1, monotonicNow() - started);
        const rowsPerSec = (texts.length / elapsedMs) * 1000;
        duration = {
          probeRows: texts.length,
          probeMs: Math.round(elapsedMs),
          rowsPerSec: Math.round(rowsPerSec * 100) / 100,
          dutyCycle: duty,
          estimatedMs: Math.round((rows / rowsPerSec) * 1000 / duty),
          includesStartup: true,
        };
        warnings.push("the speed probe includes provider start-up (model load, first request); the real run is usually faster");
      }
    }
  } else {
    warnings.push("duration is unknown without --probe (it embeds 16 rows and can cost a few tokens)");
  }

  return {
    space: "text",
    source: sourceFingerprint ? {
      fingerprintId: embeddingFingerprintId(sourceFingerprint),
      provider: sourceFingerprint.provider,
      model: sourceFingerprint.model,
      dimensions: from,
    } : null,
    target: {
      fingerprintId: embeddingFingerprintId(target.fingerprint),
      provider: target.fingerprint.provider,
      model: target.fingerprint.model,
      dimensions: to,
    },
    dimensions: { from, to, shrinks },
    tables,
    totals: { rows, chars, tokens, charsPerToken: CHARS_PER_TOKEN, sourceBytes, targetBytes, requiredFreeBytes, freeBytes },
    price: priceFor(target.fingerprint, tokens),
    duration,
    probed: duration !== null,
    warnings,
  };
}
