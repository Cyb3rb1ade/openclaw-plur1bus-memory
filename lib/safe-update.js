// Phase 8A — Safe Reconsolidation: Non-destructive memory updates with versioning.
// ESM-only. Pure builders are separated from the side-effect orchestrator.

import { withMemoryWriteLock } from "./memory-write-lock.js";
import { synthesisSensitivity } from "./memory-merge-safety.js";

import { createHash, randomUUID } from "node:crypto";
import { cosineSimilarityVec } from "./text-utils.js";
import { resolveHalfLifeDays } from "./memory-dynamics.js";
import { checkAccess, CRITICAL_TYPES, validateOwnershipTuple } from "./acl-middleware.js";
import { safeDebug } from "./safe-logging.js";
import { normalizeEpistemicStatus, collapseEpistemicStatusOnContentChange } from "./epistemic-status.js";
import { IMPORTANCE_STATUS, normalizeImportanceStatus } from "./importance-status.js";
import { describeError } from "./log-redact.js";
import { isCurrentMemoryRow } from "./recall-pipeline.js";
import { isConfirmedValue } from "./critical-review.js";
import { groupSpeakerFields, groupSpeakerKey } from "./group-speaker-context.js";
import { writeNeoPatiently } from "./neo-arch.js";

const EMPTY_WORKSPACE_ALIASES = Object.freeze({
  paths: Object.freeze([]),
  aliases: Object.freeze([]),
});

/** Reserve one successor per source, including across a process restart. */
export function successorId(id) {
  const h = createHash("sha256").update("plur1bus-correction-v1:" + id).digest("hex");
  return [h.slice(0, 8), h.slice(8, 12), "4" + h.slice(13, 16), "8" + h.slice(17, 20), h.slice(20, 32)].join("-");
}

function matchesStoredEpistemicStatus(savedStatus, entryStatus) {
  const saved = savedStatus || "";
  const expected = entryStatus || "";
  if (saved === expected) return true;
  if ((!expected || expected === "observed") && saved === "untrusted") return true;
  return false;
}

/** A deterministic ID alone is insufficient proof of a matching committed edit. */
export function hasMatchingSuccessor(saved, entry) {
  if (!saved || saved.id !== entry.id) return false;
  // An earlier independent rejection on either side may have turned
  // a critical type into a confirmed note. Only replay the same explicit
  // edit, keeping the successor and its decision exactly as stored.
  const rejected = row => row.type === "note" && isConfirmedValue(row.confirmed);
  const reviewedPair = entry.updateSource === "user_correction" && entry.updateEvidence
    && entry.previousVersion && entry.id === successorId(entry.previousVersion)
    && ((rejected(entry) && CRITICAL_TYPES.includes(saved.type))
      || (rejected(saved) && CRITICAL_TYPES.includes(entry.type)));
  const fields = ["previousVersion", "text", "summary", "agentId", "storedBy", "scope", "workspaceId", "workspaceKey",
    "ownerUserId", "sessionKey", "category", "updateSource", "updateEvidence", "sensitivity", "type", "memoryKind",
    "origin", "sourceMessageId", "sourceMessageRole", "chunkGroupId", "sourceTurnId", "sourceUrl", "evidenceQuote", "mergedFrom"];
  if (saved.status !== "active" || saved.supersededBy
      || Math.fround(saved.importance ?? 0) !== Math.fround(entry.importance ?? 0)
      || !matchesStoredEpistemicStatus(saved.epistemicStatus, entry.epistemicStatus)
      || fields.some(k => !(k === "type" && reviewedPair) && (saved[k] || "") !== (entry[k] || ""))
      || ["versionNumber", "validFrom", "validUntil", "expiresAt"].some(k => Number(saved[k] || 0) !== Number(entry[k] || 0))) {
    throw new Error("Conflicting correction successor");
  }
  return true;
}

// ─── Pure builders ─────────────────────────────────────────────────────────

/**
 * Validates that a patch intended for a text/summary update has required evidence fields.
 * Pure function.
 */
export function validateUpdatePatch(patch, evidence) {
  const changesContent =
    patch.text !== undefined || patch.summary !== undefined;
  if (changesContent) {
    if (!evidence?.updateSource || typeof evidence.updateSource !== "string") {
      throw new Error(
        "safeUpdate: evidence.updateSource is required for text/summary changes"
      );
    }
    if (
      !evidence?.updateEvidence ||
      typeof evidence.updateEvidence !== "string"
    ) {
      throw new Error(
        "safeUpdate: evidence.updateEvidence is required for text/summary changes"
      );
    }
  }
}

/**
 * Computes a stable idempotency key for a proposed update.
 * Pure function.
 */
export function computeIdempotencyKey(oldRow, patch, evidence) {
  const payload = [
    oldRow.id,
    evidence?.updateSource || "",
    evidence?.updateEvidence || "",
    patch.text || "",
    patch.summary || "",
    patch.importance !== undefined ? String(patch.importance) : "",
    patch.category !== undefined ? String(patch.category) : "",
  ].join("\n");
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Computes semantic drift between old and new vector.
 * Pure function.
 */
export function computeSemanticDrift(oldVector, newVector) {
  if (!oldVector || !newVector) return 0;
  if (oldVector.length !== newVector.length) return 1;
  const similarity = cosineSimilarityVec(oldVector, newVector);
  return 1 - similarity;
}

/**
 * Builds a new memory entry for a safe content update.
 * Pure function.
 * @param {object} oldRow Existing authoritative memory row.
 * @param {object} patch Validated update patch.
 * @param {object} evidence Update provenance.
 * @param {object} [opts] Reserved update options.
 * @returns {object} Replacement row with the original ownership aliases copied verbatim.
 */
// LanceDB liefert Int64-Spalten als BigInt. `1n + 1` wirft "Cannot mix BigInt
// and other types" — daran scheiterte jedes /correct: der Erstfix vom
// 09.09.2026 sass in db-adapter.updateCard, der Chat-Pfad laeuft aber hier.
// Alle Int64-Felder werden deshalb vor dem Kopieren zu Number.
function int64(value, fallback = 0) {
  if (typeof value === "bigint") return Number(value);
  if (value === undefined || value === null) return fallback;
  return value;
}

export function buildUpdateEntry(oldRow, patch, evidence, opts = {}) {
  const newId = successorId(oldRow.id);
  const now = Date.now();

  const newText = patch.text !== undefined ? patch.text : oldRow.text;
  const newSummary =
    patch.summary !== undefined ? patch.summary : newText === oldRow.text ? oldRow.summary || "" : "";
  const newVector = patch.vector !== undefined ? patch.vector : oldRow.vector;
  const newImportance =
    patch.importance !== undefined ? patch.importance : oldRow.importance ?? 0.5;
  const newCategory =
    patch.category !== undefined ? patch.category : oldRow.category || "other";

  // Blocker 2 / Auflage A — version-boundary inheritance rule (see
  // lib/epistemic-status.js's collapseEpistemicStatusOnContentChange() for
  // the full rationale). buildUpdateEntry is only ever called when text or
  // summary is actually changing, which is exactly the condition that rule
  // applies to.
  //
  // When `changed` is false this is a TRUE no-op: every one of the five
  // epistemic* fields is copied forward from oldRow VERBATIM, raw value and
  // all (undefined stays undefined for a legacy row — never materializes an
  // explicit "untrusted", never fabricates new actor/reason/timestamp
  // metadata for a transition that didn't happen). When `changed` is true,
  // fresh metadata describes exactly what happened: an automatic collapse
  // triggered by a content edit, not a human/cascade transition.
  const epistemicCollapse = collapseEpistemicStatusOnContentChange(oldRow);
  const epistemicFields = epistemicCollapse.changed
    ? {
        epistemicStatus: epistemicCollapse.epistemicStatus,
        previousEpistemicStatus: normalizeEpistemicStatus(oldRow.epistemicStatus),
        epistemicStatusActor: "system:content-edit",
        epistemicStatusReason: "trusted/corroborated collapsed to observed on a content-changing safeUpdate",
        epistemicStatusUpdatedAt: now,
      }
    : {
        epistemicStatus: oldRow.epistemicStatus,
        previousEpistemicStatus: oldRow.previousEpistemicStatus,
        epistemicStatusActor: oldRow.epistemicStatusActor,
        epistemicStatusReason: oldRow.epistemicStatusReason,
        epistemicStatusUpdatedAt: typeof oldRow.epistemicStatusUpdatedAt === "bigint"
          ? Number(oldRow.epistemicStatusUpdatedAt)
          : oldRow.epistemicStatusUpdatedAt,
      };

  return {
    id: newId,
    memoryKind: "memory",
    type: oldRow.type || "memory",
    confirmed: isConfirmedValue(oldRow.confirmed),
    text: newText,
    summary: newSummary,
    origin: oldRow.origin || "dm",
    vector: newVector,
    importance: newImportance,
    category: newCategory,
    createdAt: int64(oldRow.createdAt) || now,
    mergedFrom: oldRow.mergedFrom || "[]",
    expiresAt: int64(oldRow.expiresAt),
    // Phase 2 — Bi-Temporal Memory (plan §5c, direct analogue of Blocker 2).
    // validFrom/validUntil describe when the CLAIM was/is true in the real
    // world — a rewording of the claim's text does not change that window,
    // so both are inherited VERBATIM, unconditionally, no collapse rule
    // (unlike epistemicStatus's trusted/corroborated collapse above).
    // Without this, every content-changing safeUpdate() would silently
    // reset a row's validity window to unknown (0/0).
    validFrom: int64(oldRow.validFrom),
    validUntil: int64(oldRow.validUntil),
    agentId: oldRow.agentId || "",
    storedBy: oldRow.storedBy || "",
    workspaceId: oldRow.workspaceId || "",
    workspaceKey: oldRow.workspaceKey || "",
    sourceTurnId: oldRow.sourceTurnId || "",
    // A version links to its predecessor; it is not a fresh capture of the original message.
    sourceMessageId: "",
    // Neue Versionen bleiben in der Gruppe ihrer Ursprungsnachricht. Fehlt das
    // Feld hier, weicht die geschriebene Zeile vom Tabellenschema ab und
    // LanceDB lehnt den Append ab ("missing=[chunkGroupId]") — jede Korrektur
    // scheitert dann mit einem verschluckten internen Fehler.
    chunkGroupId: oldRow.chunkGroupId || "",
    sourceMessageRole: oldRow.sourceMessageRole || "",
    ...(Object.hasOwn(oldRow, "addressedToAgent") ? { addressedToAgent: oldRow.addressedToAgent } : {}),
    ...(groupSpeakerKey(oldRow) ? groupSpeakerFields(oldRow) : {}),
    sessionKey: oldRow.sessionKey || "",
    ...synthesisSensitivity([oldRow], newText, opts.sensitivityStore),
    // 7.20.10: Woraus der Vektor stammt. Ein neuer Vektor im Patch kommt aus
    // dem Rohtext, wenn der Aufrufer nichts anderes angibt; ein geerbter
    // Vektor behält die Angabe der alten Zeile (lib/embedding-text.js).
    embeddingTextMode: patch.vector !== undefined
      ? (patch.embeddingTextMode || "raw")
      : (oldRow.embeddingTextMode || "raw"),
    // 7.25.3: Der Kontextkopf gehört zum Vektor: mit dem geerbten Vektor
    // wandert er mit, ein neuer Vektor bringt seinen eigenen Kopf (oder keinen).
    ...(patch.vector !== undefined
      ? (patch.embeddingContextHeader
        ? { embeddingContextHeader: patch.embeddingContextHeader, embeddingContextVersion: patch.embeddingContextVersion || 0 }
        : (Object.hasOwn(oldRow, "embeddingContextHeader") ? { embeddingContextHeader: "", embeddingContextVersion: 0 } : {}))
      : (Object.hasOwn(oldRow, "embeddingContextHeader")
        ? { embeddingContextHeader: oldRow.embeddingContextHeader || "", embeddingContextVersion: int64(oldRow.embeddingContextVersion) }
        : {})),
    sourceTimestamp: int64(oldRow.sourceTimestamp) || now,
    sourceUrl: oldRow.sourceUrl || "",
    evidenceQuote: oldRow.evidenceQuote || "",
    scope: oldRow.scope || "agent-private",
    ownerUserId: oldRow.ownerUserId || "",
    emotionalValence: oldRow.emotionalValence || "",
    emotionalIntensity: oldRow.emotionalIntensity ?? 0,
    emotionalDominant: oldRow.emotionalDominant || "neutral",
    moodContextAtCapture: oldRow.moodContextAtCapture || "",
    emotionStatus: oldRow.emotionStatus || "final",
    // Wie emotionStatus: eine Zeile, die noch auf ihre Importance-Bewertung
    // wartet (pending/pending_backfill), darf das nicht durch einen
    // inhaltsändernden Update verlieren — sonst fällt sie aus der
    // Importance-Queue, ohne je bewertet worden zu sein.
    //
    // Ausnahme (Abschluss-Review, Important 3): trägt der Patch selbst ein
    // importance, ist das eine bewusste Setzung — pending zu vererben würde
    // sie ungeschützt lassen, und der stündliche emotion-refine-Cron
    // überschreibt sie innerhalb der nächsten Stunde mit seinem eigenen,
    // unter Umständen niedrigeren Urteil. Ein explizit gesetzter Wert ist
    // per Definition nicht mehr pending.
    importanceStatus: patch.importance !== undefined
      ? IMPORTANCE_STATUS.FINAL
      : normalizeImportanceStatus(oldRow.importanceStatus),
    replayCount: int64(oldRow.replayCount),
    lastReplayed: int64(oldRow.lastReplayed),
    retrievalCount: int64(oldRow.retrievalCount),
    lastRetrievedAt: int64(oldRow.lastRetrievedAt),
    memoryStrength: oldRow.memoryStrength ?? 1.0,
    halfLifeDays: int64(oldRow.halfLifeDays, resolveHalfLifeDays(oldRow.category, oldRow.memoryClass)),
    lastStrengthenedAt: int64(oldRow.lastStrengthenedAt),
    lastDynamicsAt: int64(oldRow.lastDynamicsAt),
    memoryClass: oldRow.memoryClass || "standard",
    neverForget: int64(oldRow.neverForget),
    coreMemoryScore: oldRow.coreMemoryScore ?? 0.0,
    coreMemoryReason: oldRow.coreMemoryReason || "",
    // Versioning
    versionNumber: int64(oldRow.versionNumber, 1) + 1,
    previousVersion: oldRow.id,
    supersededBy: "",
    updateSource: evidence?.updateSource || oldRow.updateSource || "",
    updateEvidence: evidence?.updateEvidence || oldRow.updateEvidence || "",
    reconsolidationConfidence:
      evidence?.confidence ?? oldRow.reconsolidationConfidence ?? 0.0,
    status: "active",
    versionCreatedAt: now,
    updatedAt: now,
    ...epistemicFields,
  };
}

/**
 * Builds the patch to supersede the old row.
 * Pure function.
 */
export function buildSupersedePatch(oldRow, newId, _opts = {}) {
  return {
    status: "superseded",
    supersededBy: newId,
    updatedAt: Date.now(),
  };
}

// ─── Side-effect orchestrator ──────────────────────────────────────────────

/**
 * Rewrites graph edges in the neo-store when a memory gets a new ID.
 * Replaces oldId with newId in all edges where source or target matches.
 */
export async function rewriteGraphEdges(neoStore, oldId, newId, opts = {}) {
  if (!neoStore || typeof neoStore.readGraphEdges !== "function") {
    opts.logger?.warn?.(
      `[safe-update] NeoStore unavailable for graph edge rewrite ${oldId} -> ${newId}`
    );
    return { rewritten: 0 };
  }

  try {
    const edges = await neoStore.readGraphEdges(10_000, opts.requestContext);
    const rewritten = [];

    for (const edge of edges) {
      const needsRewrite = edge.source === oldId || edge.target === oldId;
      if (needsRewrite) {
        rewritten.push({
          ...edge,
          source: edge.source === oldId ? newId : edge.source,
          target: edge.target === oldId ? newId : edge.target,
        });
      }
    }

    if (rewritten.length > 0) {
      await writeNeoPatiently(neoStore, "appendGraphEdges", rewritten);
    }

    return { rewritten: rewritten.length };
  } catch (err) {
    opts.logger?.warn?.(
      `[safe-update] Graph edge rewrite failed: ${describeError(err)}`
    );
    return { rewritten: 0, error: err.message };
  }
}

/**
 * Checks if a reconsolidation event with the given idempotency key already exists.
 * @param {object|null} neoStore Reconsolidation event store.
 * @param {string} idempotencyKey Stable event key.
 * @param {{logger?: object}} [opts] Optional redacted diagnostic logger.
 * @returns {Promise<boolean>} Whether the event was already recorded.
 */
export async function isIdempotent(neoStore, idempotencyKey, opts = {}) {
  if (!neoStore || typeof neoStore.readReconsolidationEvents !== "function") {
    return false;
  }
  try {
    const events = await neoStore.readReconsolidationEvents(1000);
    return events.some((e) => e.idempotencyKey === idempotencyKey);
  } catch (error) {
    safeDebug(opts.logger, "safeUpdate idempotency check", error);
    throw new Error("safeUpdate: idempotency check failed");
  }
}

/**
 * Appends a reconsolidation event to the event log.
 */
export async function logReconsolidationEvent(neoStore, event, _opts = {}) {
  if (!neoStore || typeof neoStore.appendReconsolidationEvents !== "function") {
    return;
  }
  try {
    const { updateEvidence, ...metadata } = event;
    if (updateEvidence) metadata.evidenceHash = createHash("sha256").update(String(updateEvidence)).digest("hex");
    await writeNeoPatiently(neoStore, "appendReconsolidationEvents", [metadata]);
  } catch (err) {
    _opts.logger?.warn?.(
      `[safe-update] Failed to log reconsolidation event: ${describeError(err)}`
    );
  }
}

/** Bind previews and writes to the same source revision. Contains private data. */
export const updateSourceRevision = row => JSON.stringify([row?.id, row?.text, row?.summary, row?.status, row?.versionNumber,
    row?.updatedAt, row?.scope, row?.agentId, row?.ownerUserId, row?.workspaceId, row?.workspaceKey, row?.sessionKey,
    row?.epistemicStatus, row?.sensitivity, row?.validFrom, row?.validUntil, row?.expiresAt, row?.storedBy], (_, value) => typeof value === "bigint" ? Number(value) : value);

/**
 * Performs a safe, non-destructive update of a memory.
 *
 * @param {Object} db — MemoryDB instance with .getById(), .update(), .store()
 * @param {string} id — ID of the memory to update
 * @param {Object} patch — { text?, summary?, importance?, vector?, category? }
 * @param {Object} evidence — { updateSource, updateEvidence, confidence? }
 * @param {Object} opts — { neoStore?, logger?, skipDriftGate?, workspaceAliases? }
 * @returns {Promise<{oldId: string, newId: string, versionNumber: number, inline: boolean, skipped?: boolean}>}
 */
export async function safeUpdate(db, id, patch, evidence, opts = {}) {
  return withMemoryWriteLock([id, successorId(id)].map(key => db.writeKey?.(key) || key), () =>
    updateLocked(db, id, patch, evidence, { sensitivityStore: db.sensitivityStore, ...opts }));
}

async function settleWrite(work, labels) {
  const allowed = Array.isArray(labels) ? labels : [labels];
  try {
    return await work();
  } catch (error) {
    if (error?.preInsert === true || !error?.settlement || !allowed.some((label) => error.label?.startsWith(label))) throw error;
    return error.settlement;
  }
}

async function updateLocked(db, id, patch, evidence, opts) {
  // 1. Fetch existing row
  const oldRow = await db.getById(id);
  if (!oldRow) {
    throw new Error(`safeUpdate: Memory not found: ${id}`);
  }

  const expected = updateSourceRevision(oldRow);
  if (oldRow.memoryKind && oldRow.memoryKind !== "memory") throw new Error("safeUpdate: unsupported memory kind");

  // 2. Guard: only active memories can be updated
  const status = oldRow.status || "active";
  if (status !== "active") {
    throw new Error(
      `safeUpdate: Cannot update non-active memory ${id} (status: ${status})`
    );
  }

  // 3a. Validate the stored ownership tuple before idempotency reads or writes.
  const ownership = validateOwnershipTuple(
    oldRow,
    opts.workspaceAliases || EMPTY_WORKSPACE_ALIASES,
  );
  const scope = oldRow.scope || "agent-private";
  const hasRequiredBinding = ownership.ok && (
    (scope === "agent-private" && Boolean(ownership.bindings.agentId))
    || (scope === "workspace" && Boolean(ownership.bindings.workspaceIdentity))
    || (scope === "user" && Boolean(ownership.bindings.ownerUserId))
  );
  if (!hasRequiredBinding) {
    const reason = ownership.ok ? `missing ${scope} binding` : ownership.reason;
    throw new Error(`safeUpdate: invalid ownership tuple (${reason})`);
  }

  // 3a-bis. Enforce caller ACL and optional row guard atomically under the write lock.
  if (opts.requestContext) {
    const acl = checkAccess(opts.requestContext, oldRow);
    if (!acl.allowed) {
      const error = new Error(`safeUpdate: access denied (${acl.reason || "acl_denied"})`);
      error.code = "acl_denied";
      throw error;
    }
  }
  if (typeof opts.verifyRow === "function" && !opts.verifyRow(oldRow)) {
    const error = new Error("safeUpdate: target not accessible");
    error.code = "not_found";
    throw error;
  }

  // 3b. Validate evidence for content changes
  validateUpdatePatch(patch, evidence);

  // 4. Idempotency check
  const idempotencyKey = computeIdempotencyKey(oldRow, patch, evidence);
  if (opts.neoStore && (await isIdempotent(opts.neoStore, idempotencyKey, opts))) {
    opts.logger?.info?.(
      `[safe-update] Skipping idempotent update for ${id}`
    );
    return { oldId: id, newId: id, versionNumber: int64(oldRow.versionNumber, 1), inline: true, skipped: true };
  }

  // 5. Determine update type
  const changesSemanticContent =
    patch.text !== undefined || patch.summary !== undefined;

  // Guard: text/summary changes require a new vector (semantic consistency)
  if (changesSemanticContent && patch.vector === undefined) {
    throw new Error(
      "safeUpdate: text/summary changes require patch.vector to be provided. " +
        "The embedding must reflect the new content."
    );
  }

  const changesOnlyVector =
    patch.vector !== undefined && !changesSemanticContent;
  const changesOnlyMetadata =
    !changesSemanticContent &&
    !changesOnlyVector &&
    (patch.importance !== undefined || patch.category !== undefined);

  // 6. Metadata-only or vector-only → inline update
  if (changesOnlyMetadata || changesOnlyVector) {
    const inlinePatch = {
      updatedAt: Date.now(),
    };
    if (patch.importance !== undefined) {
      inlinePatch.importance = patch.importance;
      // Wie in buildUpdateEntry (Abschluss-Review, Important 3): ein Patch,
      // der importance trägt, ist per Definition keine Entscheidung mehr,
      // die noch aussteht. Ohne dies bliebe eine pending-Zeile durch diesen
      // Metadata-only-Pfad pending, und der stündliche emotion-refine-Cron
      // würde die bewusste Setzung des Agenten innerhalb der nächsten Stunde
      // mit seinem eigenen, unter Umständen niedrigeren Urteil überschreiben.
      inlinePatch.importanceStatus = IMPORTANCE_STATUS.FINAL;
    }
    if (patch.category !== undefined) inlinePatch.category = patch.category;
    if (patch.vector !== undefined) inlinePatch.vector = patch.vector;
    if (evidence?.updateSource !== undefined)
      inlinePatch.updateSource = evidence.updateSource;
    if (evidence?.updateEvidence !== undefined)
      inlinePatch.updateEvidence = evidence.updateEvidence;
    if (evidence?.confidence !== undefined)
      inlinePatch.reconsolidationConfidence = evidence.confidence;

    await db.update(id, inlinePatch);

    // Log inline event
    if (opts.neoStore) {
      await logReconsolidationEvent(
        opts.neoStore,
        {
          id: randomUUID(),
          idempotencyKey,
          oldMemoryId: id,
          newMemoryId: id,
          action: "metadata_update",
          updateSource: evidence?.updateSource || "",
          updateEvidence: evidence?.updateEvidence || "",
          confidence: evidence?.confidence ?? 0,
          semanticDrift: 0,
          createdAt: Date.now(),
        },
        opts
      );
    }

    return {
      oldId: id,
      newId: id,
      versionNumber: int64(oldRow.versionNumber, 1),
      inline: true,
    };
  }

  // A source reference alone does not request a version change.
  if (!changesSemanticContent && Object.hasOwn(patch, "sourceMessageId")) {
    return { oldId: id, newId: id, versionNumber: int64(oldRow.versionNumber, 1), inline: true, skipped: true };
  }

  // 7. Semantic content change → new version
  // 7a. Semantic drift gate
  if (!opts.skipDriftGate && patch.vector !== undefined) {
    const drift = computeSemanticDrift(oldRow.vector, patch.vector);
    if (drift > 0.45) {
      throw new Error(
        `safeUpdate: Semantic drift too high (${drift.toFixed(2)} > 0.45). ` +
          `Rejecting update to prevent content corruption.`
      );
    }
  }

  // 7b. Build new entry
  const newEntry = buildUpdateEntry(oldRow, patch, evidence, opts);

  // 7c. Store new entry FIRST, so the replacement is durable before the old row
  // is hidden. Order is critical: if db.store throws (or the process dies)
  // after the supersede, the old row would be marked superseded-by an id that
  // was never created → the memory vanishes from active reads. Storing first
  // means a failure leaves both versions active (a recoverable fork), never a loss.
  if (updateSourceRevision(await db.getById(id)) !== expected) throw new Error("safeUpdate: stale version");
  const beforeInsert = () => {
    if (!isCurrentMemoryRow({ expiresAt: oldRow.expiresAt })) throw new Error("safeUpdate: expired source");
    Object.assign(newEntry, synthesisSensitivity([oldRow], newEntry.text, opts.sensitivityStore));
  };
  const saved = await db.getById(newEntry.id);
  beforeInsert();
  if (!hasMatchingSuccessor(saved, newEntry)) {
    await settleWrite(() => db.store(newEntry, { beforeInsert }), "MemoryDB.store");
  }

  // 7d. Mark old row as superseded (new version now exists durably).
  const supersedePatch = buildSupersedePatch(oldRow, newEntry.id, opts);
  const supersede = () => settleWrite(() => db.update(id, supersedePatch), ["MemoryDB.update.inPlace:", "MemoryDB.update.replace:"]);
  try {
    await supersede();
  } catch (error) {
    // The replacement is already durable. A late preflight read has not
    // superseded its source. Verify the revision before retrying the update.
    if (!error?.settlement || !error.label?.startsWith("MemoryDB.update.query:")) throw error;
    const rows = await error.settlement;
    if (rows?.length !== 1 || updateSourceRevision(rows[0]) !== expected) throw new Error("safeUpdate: stale version");
    await supersede();
  }

  // 7e. Rewrite graph edges
  if (opts.neoStore) {
    await rewriteGraphEdges(opts.neoStore, id, newEntry.id, opts);
  }

  // 7f. Log event
  if (opts.neoStore) {
    const drift =
      patch.vector !== undefined
        ? computeSemanticDrift(oldRow.vector, patch.vector)
        : 0;
    // Only surface previous/newEpistemicStatus when the version-boundary
    // collapse actually changed something (see buildUpdateEntry above) — a
    // true no-op (legacy row, or an explicit untrusted/observed/
    // disputed/invalidated row) must not log a bogus transition event.
    const epistemicCollapseForLog = collapseEpistemicStatusOnContentChange(oldRow);
    const epistemicLogFields = epistemicCollapseForLog.changed
      ? {
          previousEpistemicStatus: normalizeEpistemicStatus(oldRow.epistemicStatus),
          newEpistemicStatus: epistemicCollapseForLog.epistemicStatus,
        }
      : {};
    await logReconsolidationEvent(
      opts.neoStore,
      {
        id: randomUUID(),
        idempotencyKey,
        oldMemoryId: id,
        newMemoryId: newEntry.id,
        action: "version",
        updateSource: evidence?.updateSource || "",
        updateEvidence: evidence?.updateEvidence || "",
        confidence: evidence?.confidence ?? 0,
        semanticDrift: drift,
        createdAt: Date.now(),
        ...epistemicLogFields,
      },
      opts
    );
  }

  return {
    oldId: id,
    newId: newEntry.id,
    versionNumber: newEntry.versionNumber,
    inline: false,
  };
}
