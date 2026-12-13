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
  shouldPush,
  buildPushMessage,
} from "../critical-push-classifier.js";
import {
  canUseForAutomation,
  isEligibleForCriticalHighlight,
  isDreamCard,
  assignShortRefs,
} from "../critical-review.js";
import {
  loadCounts,
  incrementCount,
  localDayKey,
} from "../critical-push-state.js";
import { buildCriticalButtonCardText } from "../critical-buttons.js";
import { describeError } from "../log-redact.js";

/**
 * Lebende Karte: status "active", leer oder fehlend (dieselbe Lesart wie
 * db-adapter.findPendingCriticalReviews). Alles andere ist ein Tombstone
 * oder ein archivierter Stand und kein Prüfkandidat.
 */
function isActiveCard(card) {
  const status = card?.status;
  return (status == null || status === "" || String(status) === "active") && canUseForAutomation(card);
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
    // Tageswechsel des Zählers: IANA-Zeitzone und Uhr (Tests); ohne Angabe
    // lokale Zeit des Gateways.
    timeZone,
    now,
    // Konfigurierte Ergänzung der ausgeblendeten Typen (criticalPush.hideTypes);
    // Zugangsdaten sind immer ausgeblendet.
    hideTypes,
    statePath,
    logger = { info: () => {}, warn: () => {} },
  } = opts;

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
    logger.warn?.(`critical-classifier[${agent}]: findRecentUnclassified failed: ${describeError(err)}`);
    return { processed: 0, pushed: 0, error: err.message };
  }

  if (!Array.isArray(recent) || recent.length === 0) {
    return { processed: 0, pushed: 0, note: "no recent unclassified cards" };
  }

  const today = localDayKey(typeof now === "function" ? now() : now, timeZone);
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
  const counts = loadCounts(agent, statePath ? { stateDir: statePath } : {});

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

  // Pending-Review-Ledger vorab laden, damit Kurzreferenzen über alle
  // ausstehenden Reviews des Agenten eindeutig bleiben (Scope-Isolation).
  let pendingIds = [];
  if (typeof db.findPendingCriticalReviews === "function") {
    try {
      const pendingReviews = await db.findPendingCriticalReviews(agent);
      pendingIds = (Array.isArray(pendingReviews) ? pendingReviews : []).map((r) => r.id).filter(Boolean);
    } catch (err) {
      logger.warn?.(`critical-classifier[${agent}]: findPendingCriticalReviews failed: ${describeError(err)}`);
    }
  }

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
    if (modelCalls >= cardCap) {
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
      try {
        const parts = partsByWhole.get(card.id) || [];
        if (parts.length) await db.updateCardType(agent, card.id, type, parts);
        else await db.updateCardType(agent, card.id, type);
        skippedChunks += parts.length;
        if (CRITICAL_TYPES.includes(type)) pendingIds.push(card.id, ...parts);
        classified += 1;
        reclassified = true;
      } catch (err) {
        logger.warn?.(`critical-classifier[${agent}]: updateCardType failed for ${card.id}: ${describeError(err)}`);
        errors.push({ stage: "updateCardType", id: card.id, error: err.message });
      }
    }
    processed += 1;

    // Only push once the card was actually reclassified. The no-double-push
    // invariant relies on the card dropping out of findRecentUnclassified after
    // updateCardType — if that failed or is unwired, pushing here would re-fire
    // the same card on every subsequent run (bounded only by maxPerDay).
    if (!reclassified) continue;

    const eligible = shouldPush({ ...card, type, date: today }, counts, { maxPerDay: dailyLimit });
    if (!eligible) continue;

    // Platz sofort belegen: shouldPush liest `counts`, der Versand läuft aber
    // erst nach der Schleife. Ohne diese Zeile sah jede Karte desselben Laufs
    // den Stand vom Laufanfang (4 Pushes bei Limit 3). Ein fehlgeschlagener
    // Versand gibt den Platz unten wieder frei.
    counts[today] = (counts[today] || 0) + 1;
    pushedCards.push({ ...card, type });
  }

  // Kurzreferenzen über die Vereinigungsmenge (bestehende Pending + neue) zuweisen.
  const refMap = assignShortRefs(pendingIds);

  for (const card of pushedCards) {
    const shortRef = refMap.get(card.id) || "";
    const message = buildPushMessage({ ...card, shortRef }, { hideTypes });

    if (typeof telegramSend === "function") {
      // Direkter Versand (sobald das SDK eine outbound-API bereitstellt).
      try {
        await telegramSend(message);
      } catch (err) {
        logger.warn?.(`critical-classifier[${agent}]: telegramSend failed for ${card.id}: ${describeError(err)}`);
        errors.push({ stage: "telegramSend", id: card.id, error: err.message });
        counts[today] = Math.max(0, (counts[today] || 0) - 1);
        continue;
      }
    }

    // Tageszähler erhöhen (sowohl bei Direktversand als auch bei Carrier-
    // Delivery), damit maxPerDay über Läufe hinweg respektiert wird. Da jede
    // Karte nach updateCardType aus findRecentUnclassified herausfällt, kann
    // dieselbe Karte nicht doppelt gepusht werden.
    incrementCount(agent, today, statePath ? { stateDir: statePath } : {});
    pushMessages.push({
      id: card.id,
      type: card.type,
      shortRef,
      text: message.text,
      // Kompakter Text für die Knopf-Variante (7.16.10), ohne Befehlszeilen.
      buttonText: buildCriticalButtonCardText({ ...card, shortRef }, { hideTypes }),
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
