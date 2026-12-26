/**
 * engine/memory-ops/import.js — `MemoryOps.import` (contract 1.11.0).
 *
 * Finished-card ingest for M7: deterministic store id, no LLM merge, origin
 * `internal` on the card, operator origin `system`. Batch ≤ 500. Embeddings
 * are batched outside the write lock. Errors and logs never carry card text.
 */

import { MEMORY_CATEGORIES, MEMORY_SCOPES, categorizeMemoryWithReason } from "../../lib/categorize.js";
import { validateMemoryText } from "../../lib/input-limits.js";
import { computeMemoryImportance } from "../../lib/memory-fact-quality.js";
import { applyDynamicsDefaults } from "../../lib/memory-dynamics.js";
import { decideEpistemicStatusForCapture } from "../../lib/epistemic-capture.js";
import { generateSummary } from "../../lib/text-utils.js";
import { findBlockingTombstoneForCapture, findTombstoneByOriginId, recordRemoval } from "../../lib/tombstone.js";
import { TimeoutError, waitForTimeoutSettlement } from "../../lib/with-timeout.js";
import { describeError } from "../../lib/log-redact.js";
import { memoryOpError } from "./errors.js";
import { importCardId } from "./import-id.js";
import { importRowDigest } from "./import-digest.js";
import { createImportLedger } from "./import-ledger.js";
import { withImportLock } from "./import-lock.js";

export const IMPORT_CARD_BATCH_LIMIT = 500;
export const IMPORT_SOURCE_REF_MAX = 500;
export const IMPORT_IDEMPOTENCY_KEY_MAX = 256;
/** 1.13.0: same shape as the Harness RUN_ID_RE. */
export const IMPORT_RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 1.15.0: the import run named inside a `sourceRef` — a `run=<id>` segment
 * (`hermes:default:memories/MEMORY.md#3;run=20261018-ab12`, Harness PR #547).
 * Exactly one well-formed segment counts; none, a malformed one or several
 * conflicting ones give "" (never a guess), as does a sourceRef at the
 * IMPORT_SOURCE_REF_MAX cap (it may have been truncated).
 * @param {unknown} sourceRef
 * @returns {string}
 */
export function sourceRefRunId(sourceRef) {
  if (typeof sourceRef !== "string" || !sourceRef.includes("run=")) return "";
  // A sourceRef at the length cap may have been cut inside the run id.
  if (sourceRef.length >= IMPORT_SOURCE_REF_MAX) return "";
  let found = "";
  for (const segment of sourceRef.split(";").slice(1)) {
    if (!segment.startsWith("run=")) continue;
    const id = segment.slice(4);
    if (!IMPORT_RUN_ID_RE.test(id)) return "";
    if (found && found !== id) return "";
    found = id;
  }
  return found;
}

/**
 * 1.15.0: the run a ledger line belongs to — its own `importRunId`, else the
 * run named in its `sourceRef` (lines written without `importRunId`, by an
 * engine before 1.13.0 or by a caller that only stamps the sourceRef).
 * @param {{importRunId?: unknown, sourceRef?: unknown}|null|undefined} line
 * @returns {string}
 */
export function ledgerLineRunId(line) {
  if (typeof line?.importRunId === "string" && line.importRunId) return line.importRunId;
  return sourceRefRunId(line?.sourceRef);
}

const LIVE_STATUS = new Set(["active", "", null, undefined]);

function isLiveStatus(status) {
  return LIVE_STATUS.has(status) || status == null;
}

function truncateSourceRef(value) {
  if (typeof value !== "string" || !value) return "";
  return value.length <= IMPORT_SOURCE_REF_MAX ? value : value.slice(0, IMPORT_SOURCE_REF_MAX);
}

function logSafe(logger, message) {
  logger?.debug?.(message);
}

function isAbortError(err, signal) {
  return signal?.aborted === true
    || err?.name === "AbortError"
    || err?.code === "ABORT_ERR";
}

/**
 * @param {object} deps
 * @returns {{importCards: Function, ledger: object}}
 */
export function createMemoryImport({
  opsContext,
  pool,
  embeddings,
  baseDbPath,
  logger,
  clock = Date.now,
  halfLifeOverrides = {},
  flashbulbEncodingEnabled = false,
  summaryMaxWords = 150,
  importLock = {},
  ledgerSync = {},
} = {}) {
  // `importLock` (withImportLock opts) and `ledgerSync` ({syncFile, syncDir}) are test seams.
  const ledger = createImportLedger({ baseDbPath, logger, ...ledgerSync });

  async function embedPassages(texts, agentId, signal) {
    if (texts.length === 0) return [];
    if (typeof embeddings.embedBatch === "function") {
      return embeddings.embedBatch(texts, 8, { agentId, signal });
    }
    const out = [];
    for (const text of texts) {
      if (signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (typeof embeddings.embedPassage === "function") {
        out.push(await embeddings.embedPassage(text, { agentId, signal }));
      } else {
        out.push(await embeddings.embed(text, { agentId, signal }));
      }
    }
    return out;
  }

  async function lookupById(db, cardId, agentId) {
    if (!db) return null;
    try {
      const initialized = await db.init();
      if (initialized === false || !db.table) return null;
      return await db.getById(cardId);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger?.warn?.(`memory-ops.import: lookup failed for agent '${agentId}' id='${cardId}': ${err?.code || "error"}`);
      const wrapped = memoryOpError("storage", "import lookup failed");
      wrapped.cause = err;
      throw wrapped;
    }
  }

  function safeDigest(row) {
    try {
      return importRowDigest(row);
    } catch {
      return null;
    }
  }

  /**
   * 1.13.0 (owner ruling a): a soft-deleted row whose last ledger line for its
   * card is `unimported` may be imported again. A card the user forgot (no
   * unimported line, or a committed registry tombstone for its id) stays
   * blocked. Throws when the registry cannot be read (caller → storage).
   */
  function isReimportableAfterUnimport(existing, index, agentId) {
    if (String(existing?.status || "") !== "deleted") return false;
    if (!index.unimportedByCardId?.has(existing.id)) return false;
    return findTombstoneByOriginId(baseDbPath, agentId, existing.id) == null;
  }

  async function importCards(req, p, a) {
    if (!a || a.origin !== "system" || a.background !== false) {
      throw memoryOpError("denied", "import requires origin \"system\" and background false");
    }
    const resolved = await opsContext.resolve(p, a);
    if (!req || typeof req !== "object") {
      throw memoryOpError("invalid-input", "import request is required");
    }
    if (typeof req.agentId !== "string" || req.agentId !== p.agentId || req.agentId !== resolved.agentId) {
      throw memoryOpError("invalid-input", "agentId does not match the operator");
    }
    if (!req.principal || req.principal.agentId !== req.agentId) {
      throw memoryOpError("invalid-input", "binding principal.agentId does not match agentId");
    }
    if (p.agentId !== req.principal.agentId) {
      throw memoryOpError("invalid-input", "operator and binding agentId must match");
    }
    if (!Array.isArray(req.cards)) {
      throw memoryOpError("invalid-input", "cards must be an array");
    }
    if (req.cards.length > IMPORT_CARD_BATCH_LIMIT) {
      throw memoryOpError("invalid-input", `cards exceeds maximum of ${IMPORT_CARD_BATCH_LIMIT} per call`);
    }

    let importRunId = "";
    if (req.importRunId != null) {
      if (typeof req.importRunId !== "string" || !IMPORT_RUN_ID_RE.test(req.importRunId)) {
        throw memoryOpError("invalid-input", "importRunId is invalid");
      }
      importRunId = req.importRunId;
    }
    // 1.15.0: without an explicit importRunId a card is attributed to the run
    // its sourceRef names (`;run=<id>`), with a digest, so unimport can judge it.
    const runIdFor = (sourceRef) => importRunId || sourceRefRunId(sourceRef);

    const binding = await opsContext.resolve(req.principal, a);
    const agentId = binding.agentId;
    const memoryCtx = binding.memoryCtx;
    const dryRun = req.dryRun === true;
    const signal = req.signal;
    const importedAt = clock();

    const cardResults = req.cards.map((card, index) => ({ index, card, result: null, plan: null, backfill: null }));

    function reject(entry, reason) {
      const key = typeof entry.card?.idempotencyKey === "string" ? entry.card.idempotencyKey : "";
      entry.result = { idempotencyKey: key, outcome: "rejected", reason };
      entry.plan = null;
    }

    async function classify(db, index, seenKeys) {
      for (const entry of cardResults) {
        if (entry.result) continue;
        if (signal?.aborted) {
          reject(entry, "aborted");
          continue;
        }
        const card = entry.card;
        if (!card || typeof card !== "object") {
          reject(entry, "invalid-input");
          continue;
        }
        const key = typeof card.idempotencyKey === "string" ? card.idempotencyKey.trim() : "";
        if (!key || key.length > IMPORT_IDEMPOTENCY_KEY_MAX) {
          reject(entry, "invalid-input");
          continue;
        }
        entry.card = { ...card, idempotencyKey: key };

        const priorInBatch = seenKeys.get(key);
        if (priorInBatch) {
          entry.result = {
            idempotencyKey: key,
            outcome: "matched-existing",
            id: priorInBatch.id,
            reason: "duplicate-in-batch",
          };
          entry.plan = null;
          continue;
        }

        if (card.provenance !== "imported") {
          reject(entry, "provenance-not-imported");
          continue;
        }
        const textCheck = validateMemoryText(card.text);
        if (!textCheck.ok) {
          const empty = typeof card.text !== "string" || !String(card.text).trim();
          reject(entry, empty ? "empty-text" : "invalid-input");
          continue;
        }
        const text = String(card.text).trim();
        if (!text) {
          reject(entry, "empty-text");
          continue;
        }
        if (card.kind != null && card.kind !== "") {
          if (typeof card.kind !== "string" || !MEMORY_CATEGORIES.includes(card.kind)) {
            reject(entry, "invalid-input");
            continue;
          }
        }
        const scope = MEMORY_SCOPES.includes(card.scope) ? card.scope : "agent-private";
        if (scope === "user" && (memoryCtx.trust !== "proved" || !memoryCtx.userPrincipal)) {
          reject(entry, "principal-unresolved");
          continue;
        }
        if (scope === "workspace" && !memoryCtx.workspaceIdentity) {
          reject(entry, "principal-unresolved");
          continue;
        }

        const cardId = importCardId(agentId, key);
        let existing = null;
        try {
          existing = await lookupById(db, cardId, agentId);
        } catch {
          reject(entry, "storage");
          continue;
        }

        let replaceUnimported = false;
        if (existing) {
          if (isLiveStatus(existing.status)) {
            const sourceRef = truncateSourceRef(card.sourceRef)
              || (typeof existing.sourceUrl === "string" ? existing.sourceUrl : "");
            entry.result = { idempotencyKey: key, outcome: "matched-existing", id: cardId, reason: "already-imported" };
            entry.plan = null;
            seenKeys.set(key, { id: cardId });
            if (!index.byCardId.has(cardId)) {
              entry.backfill = { cardId, key, sourceRef, digest: safeDigest(existing) };
            }
            continue;
          }
          let reimport;
          try {
            reimport = isReimportableAfterUnimport(existing, index, agentId);
          } catch {
            reject(entry, "storage");
            continue;
          }
          if (!reimport) {
            reject(entry, "previously-imported-deleted");
            continue;
          }
          replaceUnimported = true;
        }

        const prior = index.byKey.get(key);
        if (prior) {
          reject(entry, "previously-imported-deleted");
          continue;
        }

        const ownerUserId = scope === "user" ? memoryCtx.userPrincipal : "";
        const workspaceIdentity = scope === "workspace" ? memoryCtx.workspaceIdentity : "";
        const blocking = findBlockingTombstoneForCapture(baseDbPath, {
          agentId,
          text,
          scope,
          workspaceIdentity,
          ownerUserId,
        });
        if (blocking) {
          reject(entry, "tombstone-blocked");
          continue;
        }

        const sourceRef = truncateSourceRef(card.sourceRef);
        const createdAt = Number.isFinite(card.createdAt) ? Math.floor(card.createdAt) : importedAt;
        const category = card.kind
          ? card.kind
          : categorizeMemoryWithReason(text).category;
        seenKeys.set(key, { id: cardId });
        entry.plan = { cardId, key, text, scope, ownerUserId, workspaceIdentity, sourceRef, createdAt, category, replaceUnimported };
      }
    }

    function backfillLedger(index, entry, now) {
      const row = entry.backfill;
      if (!row || index.byCardId.has(row.cardId)) return;
      try {
        ledger.append(agentId, {
          idempotencyKey: row.key,
          cardId: row.cardId,
          importedAt: now,
          sourceRef: row.sourceRef,
          // 1.13.0: attributed to this run only as a backfill; the digest is
          // taken from the row found, so unimport can still judge it.
          ...(runIdFor(row.sourceRef) ? { importRunId: runIdFor(row.sourceRef), backfilled: true } : {}),
          ...(row.digest ? { digest: row.digest } : {}),
        });
        index.byKey.set(row.key, { cardId: row.cardId });
        index.byCardId.set(row.cardId, { idempotencyKey: row.key, sourceRef: row.sourceRef });
      } catch (err) {
        logger?.warn?.(`memory-ops.import: ledger backfill failed for agent '${agentId}' id='${row.cardId}': ${err?.code || "error"}`);
      }
    }

    if (dryRun) {
      await pool.withReadOnlyReadDbs(agentId, async (dbs) => {
        const db = dbs[0]?.db ?? null;
        const index = ledger.load(agentId);
        await classify(db, index, new Map());
      });
      for (const entry of cardResults) {
        if (entry.plan && !entry.result) {
          entry.result = { idempotencyKey: entry.plan.key, outcome: "created" };
        }
      }
    } else {
      const seenKeys = new Map();
      await pool.withReadOnlyReadDbs(agentId, async (dbs) => {
        const db = dbs[0]?.db ?? null;
        const index = ledger.load(agentId);
        await classify(db, index, seenKeys);
      });

      const pending = cardResults.filter((entry) => entry.plan && !entry.result);
      const vectorsByEntry = new Map();
      if (pending.length > 0) {
        if (signal?.aborted) {
          for (const entry of pending) reject(entry, "aborted");
        } else {
          try {
            const vectors = await embedPassages(pending.map((entry) => entry.plan.text), agentId, signal);
            if (signal?.aborted) {
              for (const entry of pending) reject(entry, "aborted");
            } else if (!Array.isArray(vectors) || vectors.length !== pending.length) {
              logger?.warn?.(`memory-ops.import: embed batch size mismatch for agent '${agentId}'`);
              for (const entry of pending) reject(entry, "storage");
            } else {
              for (let i = 0; i < pending.length; i++) vectorsByEntry.set(pending[i], vectors[i]);
            }
          } catch (err) {
            if (isAbortError(err, signal)) {
              for (const entry of pending) reject(entry, "aborted");
            } else {
              logger?.warn?.(`memory-ops.import: embed failed for agent '${agentId}': ${err?.code || "error"}`);
              for (const entry of pending) reject(entry, "storage");
            }
          }
        }
      }

      // K1: re-check → store → ledger runs under the per-agent import lock.
      // `withWriteDb` alone is a shared lease; without the lock two concurrent
      // imports of one key both re-check "absent" and both store the same id.
      let heartbeat = () => {};
      let entered = false;
      const writePhase = () => pool.withWriteDb(agentId, async (db) => {
        const index = ledger.load(agentId);
        const nowForBackfill = clock();
        for (const entry of cardResults) {
          if (entry.backfill) backfillLedger(index, entry, nowForBackfill);
        }

        for (const entry of pending) {
          heartbeat();
          if (entry.result) continue;
          if (signal?.aborted) {
            reject(entry, "aborted");
            continue;
          }
          const plan = entry.plan;
          let existing = null;
          try {
            existing = await lookupById(db, plan.cardId, agentId);
          } catch {
            reject(entry, "storage");
            continue;
          }
          let existingUnimported = false;
          if (existing) {
            if (isLiveStatus(existing.status)) {
              entry.result = {
                idempotencyKey: plan.key,
                outcome: "matched-existing",
                id: plan.cardId,
                reason: "already-imported",
              };
              entry.plan = null;
              if (!index.byCardId.has(plan.cardId)) {
                entry.backfill = {
                  cardId: plan.cardId,
                  key: plan.key,
                  sourceRef: plan.sourceRef || (typeof existing.sourceUrl === "string" ? existing.sourceUrl : ""),
                  digest: safeDigest(existing),
                };
                backfillLedger(index, entry, clock());
              }
              continue;
            }
            let reimport;
            try {
              reimport = isReimportableAfterUnimport(existing, index, agentId);
            } catch {
              reject(entry, "storage");
              continue;
            }
            if (!reimport) {
              reject(entry, "previously-imported-deleted");
              continue;
            }
            existingUnimported = true;
          }
          if (index.byKey.get(plan.key)) {
            reject(entry, "previously-imported-deleted");
            continue;
          }

          const vector = vectorsByEntry.get(entry);
          if (!vector) {
            reject(entry, "storage");
            continue;
          }

          const categoryResult = entry.card.kind
            ? { category: plan.category, reason: "caller-provided" }
            : categorizeMemoryWithReason(plan.text);
          const importanceResult = computeMemoryImportance({
            text: plan.text,
            category: categoryResult.category,
            categoryReason: categoryResult.reason,
            origin: "internal",
          });
          const now = clock();
          const entryRow = applyDynamicsDefaults({
            id: plan.cardId,
            text: plan.text,
            summary: generateSummary(plan.text, summaryMaxWords),
            origin: "internal",
            vector,
            importance: importanceResult.importance,
            category: categoryResult.category,
            createdAt: plan.createdAt,
            mergedFrom: "[]",
            expiresAt: 0,
            agentId,
            storedBy: agentId,
            workspaceId: plan.workspaceIdentity,
            workspaceKey: plan.workspaceIdentity,
            ownerUserId: plan.ownerUserId,
            sourceTurnId: "",
            sourceMessageRole: "",
            sourceTimestamp: now,
            sourceUrl: plan.sourceRef,
            evidenceQuote: "",
            scope: plan.scope,
            validFrom: 0,
            validUntil: 0,
            epistemicStatus: decideEpistemicStatusForCapture({
              text: plan.text,
              sourceMessageRole: "",
              origin: "internal",
            }),
          }, now, halfLifeOverrides, { flashbulbEncodingEnabled });

          try {
            // 1.13.0 re-import after unimport: the soft-deleted row (archived
            // when it was unimported) holds this deterministic id; replace it.
            // A crash between delete and store leaves no row and a freed key,
            // so the next call creates it.
            // Keep the DB lease and import lock held if a native write times out.
            if (index.unimportedByCardId?.has(plan.cardId)) {
              recordRemoval(baseDbPath, agentId, { memoryId: plan.cardId, source: "memory_import", restored: true });
            }
            if (existingUnimported) {
              try {
                await db.delete(plan.cardId);
              } catch (delErr) {
                if (!(delErr instanceof TimeoutError) || !delErr.settlement || typeof delErr.settlement.then !== "function") {
                  throw delErr;
                }
                if (delErr.label === "MemoryDB.delete" || delErr.label?.startsWith("MemoryDB.delete:")) {
                  await delErr.settlement;
                } else {
                  await delErr.settlement.catch((settleErr) => {
                    logger?.debug?.(`memory-ops.import: pre-delete timeout settlement failed: ${describeError(settleErr)}`);
                  });
                  throw delErr;
                }
              }
            }
            try {
              await db.store(entryRow);
            } catch (storeErr) {
              if (!(storeErr instanceof TimeoutError) || !storeErr.settlement || typeof storeErr.settlement.then !== "function") {
                throw storeErr;
              }
              if (storeErr.label === "MemoryDB.store" || storeErr.label?.startsWith("MemoryDB.store:")) {
                await storeErr.settlement;
              } else {
                await storeErr.settlement.catch((settleErr) => {
                  logger?.debug?.(`memory-ops.import: pre-store timeout settlement failed: ${describeError(settleErr)}`);
                });
                throw storeErr;
              }
            }
          } catch (err) {
            if (err?.action === "tombstone_blocked" || err?.reason === "tombstone_blocked") {
              reject(entry, "tombstone-blocked");
              continue;
            }
            logger?.warn?.(`memory-ops.import: store failed for agent '${agentId}' id='${plan.cardId}': ${err?.code || "error"}`);
            reject(entry, "storage");
            continue;
          }

          // 1.13.0: digest of the row as stored (read back, so column
          // coercion cannot make an untouched card look modified later).
          let digest = null;
          const cardRunId = runIdFor(plan.sourceRef);
          if (cardRunId) {
            try {
              digest = safeDigest((await db.getById(plan.cardId)) || entryRow);
            } catch (readErr) {
              await waitForTimeoutSettlement(readErr);
              digest = safeDigest(entryRow);
            }
          }

          try {
            ledger.append(agentId, {
              idempotencyKey: plan.key,
              cardId: plan.cardId,
              importedAt: now,
              sourceRef: plan.sourceRef,
              ...(cardRunId ? { importRunId: cardRunId } : {}),
              ...(digest ? { digest } : {}),
            });
            index.byKey.set(plan.key, { cardId: plan.cardId });
            index.byCardId.set(plan.cardId, { idempotencyKey: plan.key, sourceRef: plan.sourceRef });
            index.unimportedByCardId?.delete(plan.cardId);
          } catch (err) {
            logger?.warn?.(`memory-ops.import: ledger append failed for agent '${agentId}' id='${plan.cardId}': ${err?.code || "error"}`);
          }
          entry.result = { idempotencyKey: plan.key, outcome: "created", id: plan.cardId };
          logSafe(logger, `memory-ops.import: created agent='${agentId}' id='${plan.cardId}'`);
        }
      });

      try {
        await withImportLock(baseDbPath, agentId, (ctx) => {
          entered = true;
          heartbeat = ctx.heartbeat;
          return writePhase();
        }, { ...importLock, signal });
      } catch (err) {
        if (entered) throw err;
        // Lock not acquired: nothing was written. Per-card semantics as for a store failure.
        const aborted = isAbortError(err, signal);
        if (!aborted) {
          logger?.warn?.(`memory-ops.import: import lock unavailable for agent '${agentId}': ${err?.code || "error"}`);
        }
        for (const entry of pending) {
          if (!entry.result) reject(entry, aborted ? "aborted" : "storage");
        }
      }
    }

    const cards = cardResults.map((entry) => {
      if (entry.result) return entry.result;
      const key = typeof entry.card?.idempotencyKey === "string" ? entry.card.idempotencyKey : "";
      return { idempotencyKey: key, outcome: "rejected", reason: "invalid-input" };
    });
    let created = 0;
    let matchedExisting = 0;
    let rejected = 0;
    for (const row of cards) {
      if (row.outcome === "created") created += 1;
      else if (row.outcome === "matched-existing") matchedExisting += 1;
      else rejected += 1;
    }
    return { agentId, dryRun, created, matchedExisting, rejected, cards };
  }

  return { importCards, ledger };
}
