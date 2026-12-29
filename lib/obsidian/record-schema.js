import { sha256Hex } from "./managed-blocks.js";
import { usableRecordId } from "./property-normalizer.js";
import { reportSlug, safeSlug } from "./safe-paths.js";

/** Preserve both spellings in first-seen order across writers and readers. */
export function recordReferences(primary, alternate) {
  const references = new Map();
  for (const id of [primary, alternate].filter(Array.isArray).flat()) {
    if (usableRecordId(id) && !references.has(String(id))) references.set(String(id), id);
  }
  return [...references.values()];
}

/** Only link a record to an unambiguous bundle. */
export function reviewBundleKey(record) {
  const values = [record.reviewBundleId, record.review_bundle_id].filter(usableRecordId).map(String);
  return new Set(values).size === 1 ? values[0] : null;
}

/** Preserve finite numeric labels, including zero, and ignore empty YAML values. */
export function firstRecordText(...values) {
  return String(values.find(usableRecordId) ?? "");
}

export const RECORD_TYPES = Object.freeze({
  "memory_candidate": "memory-candidates",
  "review_item": "review-items",
  "conflict": "conflicts",
  "stale_decision": "stale-decisions",
  "task": "tasks",
  "decision": "decisions",
  "project": "projects",
  "agent": "agents",
  "source": "sources",
  "provenance": "provenance",
  "semantic_conflict": "semantic-conflicts",
  "duplicate_candidate": "duplicate-candidates",
  "impact_analysis": "impact-analysis",
});

export const RECORD_COLLECTIONS = Object.freeze([...new Set(Object.values(RECORD_TYPES))]);

export function normalizeRecordType(type) {
  const key = String(type || "").replace(/-/g, "_");
  if (Object.hasOwn(RECORD_TYPES, key)) return key;
  const byCollection = Object.entries(RECORD_TYPES).find(([, collection]) => collection === type);
  if (byCollection) return byCollection[0];
  throw new Error(`Unsupported PLUR1BUS record type: ${type}`);
}

export function recordCollection(type) {
  return RECORD_TYPES[normalizeRecordType(type)];
}

/** Stable identity for an unordered analysis pair, independent of slug truncation. */
export function analysisPairId(prefix, a, b) {
  const ids = [a, b].map(record => String(record.plur1bus_id || record.id)).sort();
  return prefix + "-" + sha256Hex(JSON.stringify(ids));
}

/** Resolve a physical record timestamp without inventing a date or changing the header. */
export function recordTimeMs(primary, alternate) {
  for (const value of [primary, alternate]) {
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
    if (Number.isFinite(value)) return value;
    if (typeof value !== "string" || !value.trim()) continue;
    const time = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  return NaN;
}

/**
 * Normalize an optional `now` input (`Date`, finite epoch ms, or parseable date
 * string) into a valid `Date`, falling back to the current time when absent or
 * invalid.
 *
 * @param {Date|number|string|null|undefined} value
 * @returns {Date}
 */
export function normalizeNowDate(value) {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : new Date();
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? new Date(value) : new Date();
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    const numeric = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : NaN;
    const parsed = Number.isFinite(numeric) ? new Date(numeric) : new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed : new Date();
  }
  return new Date();
}

/**
 * Normalize an optional `now` input into a finite epoch millisecond timestamp.
 *
 * @param {Date|number|string|null|undefined} value
 * @returns {number}
 */
export function normalizeNowMs(value) {
  return normalizeNowDate(value).getTime();
}

/**
 * Normalize an optional `now` input into an ISO-8601 timestamp string.
 *
 * @param {Date|number|string|null|undefined} value
 * @returns {string}
 */
export function normalizeNowIso(value) {
  return normalizeNowDate(value).toISOString();
}

/** Prefer explicit ownership over the agent building a derivative. */
export function recordAgentId(record, fallback) {
  return [record.agentId, record.agent_id, record.origin?.agentId, fallback].find(usableRecordId);
}

/** Select the same original identifier for filenames, receipts and live lookup. */
export function originalRecordId(record) {
  const id = [record.id, record.plur1bus_id].find(usableRecordId);
  return id === undefined ? undefined : String(id);
}

// Only live records need a physical name. Never shorten an existing filename again.
export function writableRecord(record, options = {}) {
  const normalized = normalizeRecord(record, options);
  if (["task", "project", "provenance", "stale_decision", "conflict"].includes(normalized.type)) {
    const raw = originalRecordId(record) ?? normalized.id;
    normalized.id = normalized.plur1bus_id = reportSlug(raw, normalized.type);
  }
  return normalized;
}

/** Resolve Neo visibility and origin metadata before flattening the origin for display. */
export function normalizeRecord(record = {}, options = {}) {
  const now = normalizeNowIso(options.now);
  const type = normalizeRecordType(record.type || record.plur1bus_type || "source");
  const id = safeSlug(originalRecordId(record) ?? `${type}-${sha256Hex(JSON.stringify(record)).slice(0, 12)}`, type);
  const sourceRefs = recordReferences(record.sourceRefs, record.source_refs);
  const memoryIds = recordReferences(record.memoryIds, record.memory_ids);
  const bundle = reviewBundleKey(record) ?? "";
  const rawCreated = record.createdAt ?? record.created_at;
  const rawUpdated = record.updatedAt ?? record.updated_at;
  const createdAt = rawCreated instanceof Date || typeof rawCreated === "number"
    ? normalizeNowIso(rawCreated)
    : (rawCreated || now);
  const updatedAt = rawUpdated instanceof Date || typeof rawUpdated === "number"
    ? normalizeNowIso(rawUpdated)
    : (rawUpdated || now);
  return {
    ...record,
    id,
    type,
    plur1bus_type: type,
    plur1bus_id: id,
    status: record.status || "pending",
    risk: record.risk || "low",
    scope: record.scope || record.visibility?.scope || record.targetScope || record.origin?.scope || "dashboard_only",
    trustLevel: record.trustLevel || record.trust || record.origin?.trustLevel || "unknown",
    origin: typeof record.origin === "string" ? record.origin : record.origin?.kind || record.origin?.source || "generated",
    storedBy: record.storedBy || "",
    agentId: recordAgentId(record, options.agentId) ?? "main",
    sourceRefs,
    memoryIds,
    reviewBundleId: bundle,
    ...(Object.hasOwn(record, "review_bundle_id") ? { review_bundle_id: bundle } : {}),
    createdAt,
    updatedAt,
    staleAfter: record.staleAfter || record.stale_after || "",
    preconditionHash: record.preconditionHash || record.hash || "",
    authoritative: false,
    emotionalValence: record.emotionalValence || "",
    emotionalIntensity: record.emotionalIntensity ?? 0,
    emotionalDominant: record.emotionalDominant || "neutral",
  };
}

export function recordFrontmatter(record = {}) {
  const normalized = normalizeRecord(record);
  return {
    plur1bus_type: normalized.plur1bus_type,
    plur1bus_id: normalized.plur1bus_id,
    target: firstRecordText(normalized.target),
    status: normalized.status,
    risk: normalized.risk,
    scope: normalized.scope,
    trustLevel: normalized.trustLevel,
    origin: normalized.origin,
    storedBy: normalized.storedBy,
    agentId: normalized.agentId,
    sourceRefs: normalized.sourceRefs,
    memoryIds: normalized.memoryIds,
    reviewBundleId: normalized.reviewBundleId,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
    staleAfter: normalized.staleAfter,
    preconditionHash: normalized.preconditionHash,
    authoritative: false,
    emotional_valence: normalized.emotionalValence || undefined,
    emotional_intensity: normalized.emotionalIntensity || undefined,
    emotional_dominant: normalized.emotionalDominant !== "neutral" ? normalized.emotionalDominant : undefined,
  };
}

export function recordRelativePath(record = {}) {
  const normalized = normalizeRecord(record);
  return `records/${recordCollection(normalized.type)}/${normalized.id}.md`;
}

