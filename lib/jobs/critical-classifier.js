/**
 * lib/jobs/critical-classifier.js
 *
 * Phase 5 Task 5.2 — klassifiziert noch nicht eingestufte Memory-Cards der
 * letzten criticalPush.lookbackHours (Vorgabe 24) und sendet bis zu N Telegram-Pushes pro Tag.
 *
 * Hängt von db-adapter-Methoden ab, die in Phase 6 nachgezogen werden:
 *   - db.findRecentUnclassified(agent, { sinceMinutes })
 *   - db.updateCardType(agent, id, type)
 *
 * Solange diese Methoden fehlen → Job antwortet mit
 * { processed: 0, pushed: 0, note: 'db method missing' } und no-ops.
 */

import {
  CRITICAL_TYPES,
  classifyMemory,
  buildPushMessage,
} from "../critical-push-classifier.js";
import {
  canUseForAutomation,
  isEligibleForCriticalHighlight,
  isDreamCard,
  isReviewMemory,
  assignShortRefs,
} from "../critical-review.js";
import {
  loadCounts,
  incrementCount,
  releaseCount,
  localDayKey,
} from "../critical-push-state.js";
import { isCurrentMemoryRow } from "../recall-pipeline.js";
import { buildCriticalButtonCardText } from "../critical-buttons.js";
import { describeError } from "../log-redact.js";
import { TimeoutError, waitForTimeoutSettlement } from "../with-timeout.js";

/**
 * Lebende Karte: status "active", leer oder fehlend (dieselbe Lesart wie
 * db-adapter.findPendingCriticalReviews). Alles andere ist ein Tombstone
 * oder ein archivierter Stand und kein Prüfkandidat.
 */
function isActiveCard(card) {
  return isReviewMemory(card) && isCurrentMemoryRow(card) && canUseForAutomation(card);
}

function chunkSource(card) {
  return JSON.stringify([card.sourceTurnId, card.sourceMessageId, card.sourceMessageRole,
    card.scope, card.agentId, card.storedBy, card.workspaceId, card.workspaceKey, card.ownerUserId]);
}

// Nur Buchstaben und Ziffern vergleichen: die Teile weichen in Satzzeichen
// und Markdown vom Ganzen ab (Anführungszeichen, Listenmarker).
const normalizeText = (value) => String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Teilstücke, deren Ganzes unter den Kandidaten liegt.
 *
 * Die Aufteilung (memory-chunking.expandForCapture, `keepWhole`) speichert
 * eine lange Nachricht als Ganzes UND als Teile. Beide landen im selben
 * Capture-Batch, und der Cron hat jedes einzeln klassifiziert: dieselbe
 * Aussage kam als zwei Critical-Pushes mit zwei Referenzen (Bernd,
 * 01.10.2026) und verbrauchte den Tagesdeckel doppelt.
 *
 * Zuordnung: gleiche nicht-leere sourceTurnId, und das Ganze enthält
 * mindestens die Hälfte der Teiltexte. Nicht alle: an Bernds Daten fehlte je
 * Gruppe meist ein Teil wörtlich im Ganzen (oft das erste). Findet sich kein
 * Ganzes, bleibt es beim bisherigen Verhalten (Teile einzeln). Im Modus
 * „geteilt“ gibt es kein Ganzes; dann greift die Regel nicht, und die Teile
 * werden wie bisher klassifiziert.
 *
 * @param {Array<object>} cards
 * @returns {Map<string,string>} ID des Teilstücks → ID des zugehörigen Ganzen
 */
function coveredChunks(cards) {
  const groups = new Map();
  const wholesByTurn = new Map();
  for (const card of Array.isArray(cards) ? cards : []) {
    const turn = typeof card?.sourceTurnId === "string" ? card.sourceTurnId : "";
    if (!turn) continue;
    if (card.chunkGroupId) {
      const group = groups.get(card.chunkGroupId) || [];
      group.push(card);
      groups.set(card.chunkGroupId, group);
    } else {
      const key = chunkSource(card);
      const wholes = wholesByTurn.get(key) || [];
      wholes.push({ id: card.id, text: normalizeText(card.content || card.text) });
      wholesByTurn.set(key, wholes);
    }
  }
  const covered = new Map();
  for (const parts of groups.values()) {
    const key = chunkSource(parts[0]);
    if (parts.some((part) => chunkSource(part) !== key)) continue;
    const texts = parts.map((part) => normalizeText(part.content || part.text)).filter(Boolean);
    if (texts.length === 0) continue;
    const matches = (wholesByTurn.get(key) || []).filter((whole) => {
      const hits = texts.filter((text) => whole.text.includes(text)).length;
      return hits * 2 >= texts.length;
    });
    if (matches.length === 1) for (const part of parts) covered.set(part.id, matches[0].id);
  }
  return covered;
}

// Use the same ownership and text checks as classification. A group that
// straddles the scan limit must be processed together on a later pass.
export function classificationBatch(cards, limit) {
  if (cards.length <= limit) return cards;
  const covered = coveredChunks(cards);
  const groupOf = card => covered.get(card.id) || card.id;
  const sizes = new Map();
  for (const card of cards) {
    const group = groupOf(card);
    sizes.set(group, (sizes.get(group) || 0) + 1);
  }
  const selected = new Set();
  for (const card of cards) {
    const group = groupOf(card);
    if (selected.has(group)) continue;
    if (sizes.get(group) > limit) break;
    selected.add(group);
    limit -= sizes.get(group);
  }
  return cards.filter(card => selected.has(groupOf(card)));
}

/** IDs of chunks covered by exactly one whole message. */
export function findCoveredChunkIds(cards) {
  return new Set(coveredChunks(cards).keys());
}

function errorClass(error) {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error?.name === "TimeoutError" && error?.code === "ETIMEOUT") return "TimeoutError";
  if (typeof DOMException === "function"
    && error instanceof DOMException
    && error.name === "AbortError") {
    return "AbortError";
  }
  if (error instanceof Error) return "Error";
  return "NonError";
}

/**
 * Classify recent untyped cards without mutating cards when classification fails.
 * @param {object} db
 * @param {string} agent
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
export async function runClassifier(db, agent, opts = {}) {
  const {
    model,
    telegramSend,
    // Kein eigener Default mehr: die Rückschau gehört zum Scan und wird in
    // db-adapter.findRecentUnclassified festgelegt (muss das Cron-Intervall
    // überdecken). Ein Default hier hätte den dortigen still überschrieben.
    sinceMinutes,
    maxPerDay = 3,
    // Obergrenze der Karten, die ein Lauf an das Modell gibt (neueste zuerst).
    // Ohne Angabe unbegrenzt (Bestandsverhalten; der Scan selbst ist gedeckelt).
    maxCardsPerRun,
    // The pushes go out after the last classification. Past the caller's 540 s
    // nobody would deliver them, and a classified card is never offered again.
    budgetMs = 300_000,
    clock = Date.now,
    // Tageswechsel des Zählers: IANA-Zeitzone und Uhr (Tests); ohne Angabe
    // lokale Zeit des Gateways.
    timeZone,
    now,
    onReserved,
    // Konfigurierte Ergänzung der ausgeblendeten Typen (criticalPush.hideTypes);
    // Zugangsdaten sind immer ausgeblendet.
    hideTypes,
    // Language of the cards.
    lang = "de",
    statePath,
    logger = { info: () => {}, warn: () => {} },
  } = opts;

  const startedAt = clock();
  if (!db || typeof db.findRecentUnclassified !== "function") {
    return {
      processed: 0,
      pushed: 0,
      note: "db method findRecentUnclassified missing — Phase 6 wiring pending",
    };
  }

  // No-Poison-Guard: Ohne Klassifikations-Modell würde classifyMemory jede
  // Karte als "fakt" markieren — und updateCardType würde sie damit dauerhaft
  // aus findRecentUnclassified ausschließen. Lieber no-op, bis ein Modell da
  // ist, statt den Backlog unwiederbringlich als "fakt" zu verbrennen.
  if (!model || typeof model.complete !== "function") {
    return {
      processed: 0,
      pushed: 0,
      note: "no classification model configured — skipping to avoid mislabeling cards as 'fakt'",
    };
  }

  let recent = [];
  try {
    recent = await db.findRecentUnclassified(agent, sinceMinutes ? { sinceMinutes } : {});
  } catch (err) {
    await waitForTimeoutSettlement(err);
    logger.warn?.(`critical-classifier[${agent}]: findRecentUnclassified failed: ${describeError(err)}`);
    return { processed: 0, pushed: 0, error: describeError(err) };
  }

  if (!Array.isArray(recent) || recent.length === 0) {
    return { processed: 0, pushed: 0, note: "no recent unclassified cards" };
  }

  const dailyLimit = Number.isFinite(Number(maxPerDay)) ? Math.max(0, Number(maxPerDay)) : 3;
  const cardCap = Number.isFinite(Number(maxCardsPerRun)) && Number(maxCardsPerRun) > 0
    ? Math.floor(Number(maxCardsPerRun))
    : Infinity;
  // Neueste zuerst: frische Karten sind für einen Push am relevantesten, und
  // beim ersten Lauf nach einem langen Ausfall steht der Rückstau nicht vor
  // den aktuellen Karten. Der Rest kommt in den nächsten Läufen dran, solange er
  // im Fenster liegt. Stabil für Karten ohne Zeitstempel.
  recent = recent
    .map((card, index) => ({ card, index }))
    .sort((a, b) => (Number(b.card?.createdAt) || 0) - (Number(a.card?.createdAt) || 0) || a.index - b.index)
    .map(({ card }) => card);
  const stateOpts = statePath ? { stateDir: statePath } : {};
  // Reject unreadable counters before classifying. Only the reservation lock decides capacity.
  loadCounts(agent, stateOpts);

  let pushed = 0;
  let processed = 0;
  let classified = 0;
  let skippedInactive = 0;
  let skippedDreams = 0;
  let skippedChunks = 0;
  let skippedCap = 0;
  let modelCalls = 0;
  const errors = [];
  // Eligible Push-Karten. Wenn kein direkter telegramSend verfügbar ist (das
  // OpenClaw-Plugin-SDK hat aktuell keine outbound-Sende-API), werden diese
  // im Ergebnis zurückgegeben. Der Plugin-Command formatiert sie direkt als
  // zustellbare Cron-Antwort, ohne einen Modell-Carrier zu starten.
  const pushMessages = [];
  const pushedCards = [];

  const pendingIds = [];

  // Nur lebende Nicht-Traum-Karten zählen als Ganzes, sonst bliebe ein Teil
  // ohne klassifizierbares Gegenstück ungeprüft.
  const covered = coveredChunks(recent.filter((card) => isActiveCard(card) && !isDreamCard(card)));
  const partsByWhole = new Map();
  for (const [part, whole] of covered) {
    if (!partsByWhole.has(whole)) partsByWhole.set(whole, []);
    partsByWhole.get(whole).push(part);
  }

  for (const card of recent) {
    // Zweite Sperre neben der Kandidatenabfrage: eine getombstonte Karte
    // (status "deleted", siehe MemoryDB.tombstone) wird weder klassifiziert
    // noch gepusht. Ein Push würde eine Referenz nennen, die der Review-Pfad
    // nicht kennt, und der Klassifikator würde einen Löscheintrag umtypen.
    if (!isActiveCard(card)) {
      skippedInactive += 1;
      continue;
    }
    // Zweite Sperre für Träume neben der Kandidatenabfrage: ein Traum wird nie
    // klassifiziert und nie gepusht, auch nicht mit Wichtigkeitssignal.
    if (isDreamCard(card)) {
      skippedDreams += 1;
      continue;
    }
    // The whole and its chunks must enter review together. Labeling chunks
    // as ordinary facts would still expose a pending card via partial recall.
    if (covered.has(card.id)) continue;
    if (modelCalls >= cardCap || (modelCalls > 0 && clock() - startedAt >= budgetMs)) {
      skippedCap += 1;
      continue;
    }
    modelCalls += 1;
    let type = "info";
    try {
      type = await classifyMemory(card.content || card.title || "", model);
    } catch (err) {
      const classificationErrorClass = errorClass(err);
      logger.warn?.(`critical-classifier[${agent}]: classifyMemory failed for ${card.id} (${classificationErrorClass})`);
      errors.push({
        stage: "classify",
        id: card.id,
        error: "classification transport failed",
        errorClass: classificationErrorClass,
      });
      continue;
    }

    // Source-Role-/Provenienz-Gate: ein bloßer Klassifikations-Treffer in einer
    // Assistentenantwort (z. B. „Dein API-Key ist nicht konfiguriert.") reicht
    // nicht für eine Critical-Klassifikation. Der Treffer wird auf eine
    // gewöhnliche Notiz deklassifiziert, damit er weder gepusht noch als
    // Pending-Review geführt wird. Explizite Wichtigkeitssignale (neverForget /
    // hohe Importance) bleiben wirksam.
    if (type !== "fakt" && !isEligibleForCriticalHighlight(card)) {
      type = "note";
    }

    let reclassified = false;
    if (typeof db.updateCardType === "function") {
      const parts = partsByWhole.get(card.id) || [];
      try {
        const result = await db.updateCardType(agent, card.id, type, parts, { onlyUnclassified: true });
        if (result?.ok === false) continue;
        skippedChunks += parts.length;
        if (CRITICAL_TYPES.includes(type)) pendingIds.push(card.id, ...parts);
        classified += 1;
        reclassified = true;
      } catch (err) {
        const settled = await waitForTimeoutSettlement(err);
        const late = settled?.status === "fulfilled" ? settled.value : null;
        const isWriteTimeout = err instanceof TimeoutError
          && typeof err.label === "string"
          && err.label.startsWith("db-adapter.updateCardType:");
        const lateCommitted = isWriteTimeout
          && settled?.status === "fulfilled"
          && late?.ok !== false
          && (late?.rowsUpdated === undefined || Number(late.rowsUpdated) === 1 + parts.length);
        if (lateCommitted) {
          skippedChunks += parts.length;
          if (CRITICAL_TYPES.includes(type)) pendingIds.push(card.id, ...parts);
          classified += 1;
          reclassified = true;
        } else {
          logger.warn?.(`critical-classifier[${agent}]: updateCardType failed for ${card.id}: ${describeError(err)}`);
          errors.push({ stage: "updateCardType", id: card.id, error: describeError(err) });
        }
      }
    }
    processed += 1;

    // Only push once the card was actually reclassified. The no-double-push
    // invariant relies on the card dropping out of findRecentUnclassified after
    // updateCardType — if that failed or is unwired, pushing here would re-fire
    // the same card on every subsequent run (bounded only by maxPerDay).
    if (!reclassified) continue;

    if (!CRITICAL_TYPES.includes(type)) continue;
    pushedCards.push({ ...card, type });
  }

  // Decisions, retention and pending corrections may have changed during
  // inference. Build references from the same fresh snapshot we use for sends.
  let pending = null;
  if (pushedCards.length && typeof db.findPendingCriticalReviews === "function") {
    pending = new Map();
    try {
      const reviews = await db.findPendingCriticalReviews(agent, { forReferences: true, strict: true });
      for (const review of reviews) pending.set(review.id, review);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger.warn?.(`critical-classifier[${agent}]: findPendingCriticalReviews failed: ${describeError(err)}`);
      errors.push({ stage: "findPendingCriticalReviews", error: describeError(err) });
    }
  }
  const refMap = assignShortRefs(pending ? [...pending.keys()] : pendingIds);

  for (const card of pushedCards) {
    const current = pending ? pending.get(card.id) : card;
    if (current?.type !== card.type || !isReviewMemory(current) || !isCurrentMemoryRow(current)) continue;
    // Check the local day after inference and again for each direct send.
    const today = localDayKey(typeof now === "function" ? now() : now, timeZone);
    const shortRef = refMap.get(card.id) || "";
    const message = buildPushMessage({ ...card, shortRef }, { hideTypes, lang });

    // Other runs may have filled the last slot during model inference.
    if (incrementCount(agent, today, { ...stateOpts, maxPerDay: dailyLimit }) === null) continue;
    if (typeof telegramSend === "function") {
      // Direkter Versand (sobald das SDK eine outbound-API bereitstellt).
      try {
        const sent = await telegramSend(message);
        if (sent === false || sent?.ok === false || sent?.sent === false || sent?.outcome === "not_sent") {
          throw new Error("Critical Push declined");
        }
      } catch (err) {
        logger.warn?.(`critical-classifier[${agent}]: telegramSend failed for ${card.id}: ${describeError(err)}`);
        errors.push({ stage: "telegramSend", id: card.id, error: describeError(err) });
        releaseCount(agent, today, stateOpts);
        continue;
      }
    } else {
      onReserved?.(() => releaseCount(agent, today, stateOpts));
    }

    pushMessages.push({
      id: card.id,
      type: card.type,
      shortRef,
      text: message.text,
      // Kompakter Text für die Knopf-Variante (7.16.10), ohne Befehlszeilen.
      buttonText: buildCriticalButtonCardText({ ...card, shortRef }, { hideTypes, lang }),
    });
    pushed += 1;
  }

  return {
    processed,
    pushed,
    classified,
    ...(skippedInactive > 0 ? { skippedInactive } : {}),
    ...(skippedDreams > 0 ? { skippedDreams } : {}),
    ...(skippedChunks > 0 ? { skippedChunks } : {}),
    ...(skippedCap > 0 ? { skippedCap } : {}),
    pushMessages,
    errors: errors.length,
    errorDetails: errors.slice(0, 5),
  };
}
