import { GROUP_SPEAKER_FIELDS } from "./group-speaker-context.js";

/**
 * Rows of one ID are versions of one memory: an interrupted or old update left
 * both behind, usually with the same `createdAt`. The first field that differs
 * decides, the larger value is the newer version. The write stamps come before
 * `createdAt`, because only a write moves them. A reader that selects columns
 * needs these too.
 */
export const ROW_VERSION_FIELDS = Object.freeze([
  "lastDynamicsAt",
  "lastStrengthenedAt",
  "updatedAt",
  "createdAt",
  "retrievalCount",
]);

/**
 * @param {object} a
 * @param {object} b Row with the same ID
 * @returns {{field: string, order: number}|null} `order` > 0: `a` is the newer version. `null`: no field differs.
 */
export function rowVersionDifference(a, b) {
  for (const field of ROW_VERSION_FIELDS) {
    // LanceDB returns Int64 as BigInt, and an old table can lack the column.
    const order = (Number(a?.[field] ?? 0) || 0) - (Number(b?.[field] ?? 0) || 0);
    if (order !== 0) return { field, order };
  }
  return null;
}

/**
 * Collect rows by ID: a usable row counts before an unusable one, then the
 * newer version. Between equal rows the first one stays.
 * @param {Map<string, object>} map
 * @param {object} row
 * @param {(row: object) => boolean} isUsable Only called when an ID occurs more than once
 */
export function keepNewestRow(map, row, isUsable) {
  const twin = map.get(row.id);
  if (twin) {
    const usable = isUsable(row);
    if (usable !== isUsable(twin) ? !usable : !(rowVersionDifference(row, twin)?.order > 0)) return;
  }
  map.set(row.id, row);
}

/**
 * One row per ID (see keepNewestRow), in the given order.
 * @param {Array<object>} rows
 * @param {(row: object) => boolean} isUsable
 * @returns {Array<object>}
 */
export function newestRows(rows, isUsable) {
  const byId = new Map();
  for (const row of rows) if (row?.id) keepNewestRow(byId, row, isUsable);
  return rows.filter((row) => !row?.id || byId.get(row.id) === row);
}

/** Additive migrations for legacy tables. Keep ownership columns typed like text
 * and the text-only columns 7.29.3 does not know nullable, so it can still append. */
export function memoryColumns(textType, { media = false } = {}) {
  return [
    { name: 'summary', valueSql: "''" },
    { name: 'origin', valueSql: "'dm'" },
    { name: 'mergedFrom', valueSql: "'[]'" },
    { name: 'expiresAt', valueSql: '0' },
    { name: 'agentId', type: textType, valueSql: "''", securityCritical: true },
    { name: 'storedBy', valueSql: "''" },
    { name: 'sourceTurnId', valueSql: "''" },
    { name: 'sourceMessageId', valueSql: "''" },
    { name: 'sourceMessageRole', valueSql: "''" },
    { name: 'sourceTimestamp', valueSql: '0' },
    { name: 'sourceUrl', valueSql: "''" },
    { name: 'evidenceQuote', valueSql: "''" },
    // Hash of a message that is stored shortened, see findCaptureRowsBySourceText.
    ...(media ? [] : [{ name: 'sourceTextHash', valueSql: "nullif('', '')" }]),
    { name: 'scope', valueSql: "'agent-private'" },
    { name: 'ownerUserId', valueSql: "''" },
    { name: 'type', valueSql: "'memory'" },
    { name: 'confirmed', valueSql: 'false' },
    { name: 'emotionalValence', valueSql: "''" },
    { name: 'emotionalIntensity', valueSql: '0.0' },
    { name: 'emotionalDominant', valueSql: "'neutral'" },
    { name: 'moodContextAtCapture', valueSql: "''" },
    { name: 'emotionStatus', valueSql: "'final'" },
    { name: 'importanceStatus', valueSql: "'final'" },
    { name: 'replayCount', valueSql: '0' },
    { name: 'lastReplayed', valueSql: '0' },
    { name: 'retrievalCount', valueSql: '0' },
    ...(media ? [] : [{ name: 'retrievalOperationId', valueSql: "nullif('', '')" }]),
    { name: 'lastRetrievedAt', valueSql: '0' },
    { name: 'memoryStrength', valueSql: '1.0' },
    { name: 'halfLifeDays', valueSql: '30' },
    { name: 'lastStrengthenedAt', valueSql: '0' },
    { name: 'lastDynamicsAt', valueSql: '0' },
    { name: 'memoryClass', valueSql: "'standard'" },
    { name: 'neverForget', valueSql: '0' },
    { name: 'coreMemoryScore', valueSql: '0.0' },
    { name: 'coreMemoryReason', valueSql: "''" },
    { name: 'versionNumber', valueSql: '1' },
    { name: 'previousVersion', valueSql: "''" },
    { name: 'supersededBy', valueSql: "''" },
    { name: 'updateSource', valueSql: "''" },
    { name: 'updateEvidence', valueSql: "''" },
    { name: 'reconsolidationConfidence', valueSql: '0.0' },
    { name: 'status', valueSql: "'active'" },
    { name: 'versionCreatedAt', valueSql: '0' },
    { name: 'updatedAt', valueSql: '0' },
    { name: 'memoryKind', valueSql: "'memory'" },
    { name: 'reminderStatus', valueSql: "''" },
    { name: 'reminderDeliveryChannel', valueSql: "''" },
    { name: 'remindAt', valueSql: '0' },
    { name: 'remindedAt', valueSql: '0' },
    { name: 'dispatchedAt', valueSql: '0' },
    { name: 'acknowledgedAt', valueSql: '0' },
    { name: 'cancelledAt', valueSql: '0' },
    { name: 'reminderKey', valueSql: "''" },
    { name: 'reminderQuestionText', valueSql: "''" },
    { name: 'dispatchCount', valueSql: '0' },
    { name: 'lastDispatchAttemptAt', valueSql: '0' },
    { name: 'nextDispatchAttemptAt', valueSql: '0' },
    { name: 'workspaceId', type: textType, valueSql: "''", securityCritical: true },
    { name: 'workspaceKey', valueSql: "''" },
    { name: 'epistemicStatus', valueSql: "''" },
    { name: 'epistemicStatusUpdatedAt', valueSql: '0' },
    { name: 'epistemicStatusActor', valueSql: "''" },
    { name: 'epistemicStatusReason', valueSql: "''" },
    { name: 'previousEpistemicStatus', valueSql: "''" },
    { name: 'validFrom', valueSql: '0' },
    { name: 'validUntil', valueSql: '0' },
    { name: 'chunkGroupId', valueSql: "''" },
    { name: 'sessionKey', valueSql: "''" },
    { name: 'embeddingTextMode', valueSql: "'raw'" },
    { name: 'embeddingContextHeader', valueSql: "''" },
    { name: 'embeddingContextVersion', valueSql: '0' },
    { name: 'sensitivity', valueSql: "''" },
    { name: 'sensitivitySource', valueSql: "''" },
    ...GROUP_SPEAKER_FIELDS.map((name) => ({ name, valueSql: "''" })),
    { name: "addressedToAgent", valueSql: "''" },
  ];
}
