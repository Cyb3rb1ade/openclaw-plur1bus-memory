/**
 * lib/critical-buttons.js — Critical Push mit Telegram-Knöpfen (7.16.10).
 *
 * Jede Karte kommt als eigene Nachricht mit „✅ Annehmen“ und „❌ Ablehnen“.
 * Alle auf einmal bleibt über den Textbefehl `/plur1bus critical accept all`
 * oder eine zitierte Antwort möglich.
 *
 * Callback data carries both the agent and the full UUID across restarts.
 *
 * Reine Funktionen, keine I/O — Versand und Handler verdrahtet index.js.
 */

import { isSafeAgentId } from "./sql-safety.js";
import { t } from "./i18n.js";
import {
  buildPreview,
  criticalCardId,
  criticalCardToken,
  criticalPushRef,
  resolveSourceRole,
  translateReason,
  translateSourceRole,
} from "./critical-review.js";

/** Namespace der Telegram-Callback-Daten (`<namespace>:<payload>`). */
export const CRITICAL_BUTTON_NAMESPACE = "plurc";

/** Telegram erlaubt höchstens 64 Byte callback_data. */
const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;

const ACTION_CODES = Object.freeze({ A: "accept", R: "reject" });
const REF_TOKEN_RE = /^[0-9a-f]{3,32}$/;

function callbackData(code, agentId, ref) {
  return `${CRITICAL_BUTTON_NAMESPACE}:${code}:${agentId}:${ref}`;
}

function fitsTelegram(data) {
  return Buffer.byteLength(data, "utf8") <= TELEGRAM_CALLBACK_DATA_MAX_BYTES;
}

/**
 * Text einer Karte für die Knopf-Nachricht: Überschrift, Vorschau, Grund,
 * Quelle und Kurzreferenz, ohne die Befehlszeilen der Textvariante.
 *
 * @param {object} card - Karte mit shortRef, type, reason und Quellrolle
 * @param {{lang?: string, hideTypes?: string[]}} [opts]
 * @returns {string}
 */
export function buildCriticalButtonCardText(card = {}, { lang = "de", hideTypes } = {}) {
  const preview = buildPreview(card, { lang, hideTypes });
  const quoted = preview.suppressed ? preview.reason : preview.exact;
  const reason = translateReason(card?.reason || "", card?.type || "", lang);
  const source = translateSourceRole(resolveSourceRole(card), lang);
  return [
    t("critical.headline", { lang }),
    "",
    t("critical.quote", { lang, vars: { text: quoted || "…" } }),
    t("critical.reason", { lang, vars: { reason } }),
    t("critical.source", { lang, vars: { source } }),
    `${lang === "de" ? "Referenz" : "Reference"}: ${criticalPushRef(card)}`,
  ].join("\n");
}

/**
 * Baut die Nachrichten für einen Push, eine je Karte. Liefert `null`, wenn
 * eine Karte keine Kurzreferenz oder keinen Text hat oder die Callback-Daten
 * nicht in 64 Byte passen — dann bleibt es bei der Textnachricht.
 *
 * @param {string} agentId
 * @param {Array<{id: string, shortRef: string, buttonText: string}>} messages - pushMessages
 * @param {{lang?: string, warning?: string}} [opts]
 * @returns {Array<{text: string, buttons: Array<Array<object>>}>|null}
 */
export function buildCriticalButtonMessages(agentId, messages, { lang = "de", warning = "" } = {}) {
  if (!isSafeAgentId(agentId)) return null;
  const cards = Array.isArray(messages) ? messages : [];
  if (cards.length === 0) return null;
  if (cards.some((card) => !REF_TOKEN_RE.test(card?.shortRef || "") || !card?.buttonText)) return null;

  const out = [];
  for (const card of cards) {
    const token = criticalCardToken(card.id);
    if (!token || !card.id.toLowerCase().replaceAll("-", "").endsWith(card.shortRef)) return null;
    const accept = callbackData("A", agentId, token);
    const reject = callbackData("R", agentId, token);
    if (!fitsTelegram(accept) || !fitsTelegram(reject)) return null;
    out.push({
      text: [card.buttonText, t("critical.buttons_hint", { lang })].join("\n\n"),
      buttons: [[
        { text: t("critical.button_accept", { lang }), callback_data: accept, style: "success" },
        { text: t("critical.button_reject", { lang }), callback_data: reject, style: "danger" },
      ]],
    });
  }
  if (warning) out[out.length - 1].text += `\n\n${warning}`;
  return out;
}

/**
 * Only uppercase actions carry an immutable UUID. Legacy suffixes expire.
 *
 * @param {string} payload - Teil nach dem Namespace
 * @returns {{action: "accept"|"reject", agentId: string, ref: string}|null}
 */
export function parseCriticalButtonPayload(payload) {
  const parts = String(payload || "").split(":");
  const [code, agentId, token] = parts;
  if (parts.length !== 3 || !Object.hasOwn(ACTION_CODES, code) || !isSafeAgentId(agentId)
    || token.length !== 22 || !fitsTelegram(callbackData(code, agentId, token))) return null;
  const ref = criticalCardId(token);
  if (!ref) return null;
  return { action: ACTION_CODES[code], agentId, ref };
}

/**
 * Zeile, die nach einer Entscheidung an die Nachricht angehängt wird.
 *
 * @param {string} ref
 * @param {"accepted"|"rejected"|"failed"} outcome
 * @param {{lang?: string}} [opts]
 * @returns {string}
 */
export function criticalDecisionLine(ref, outcome, { lang = "de" } = {}) {
  if (outcome === "accepted") return `✅ ${ref} ${t("critical.button_accepted", { lang })}`;
  if (outcome === "rejected") return `❌ ${ref} ${t("critical.button_rejected", { lang })}`;
  return `⚠️ ${ref} ${t("critical.button_failed", { lang })}`;
}
