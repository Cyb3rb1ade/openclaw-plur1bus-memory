/**
 * lib/reminder-parser.js
 * Parst zeitliche Aussagen aus DE/EN-Text zu remindAt (epoch ms).
 * Scope: NUR relative Zeiten ("in 10 Minuten", "in 2 Tagen um 15 Uhr"). Kein
 * exact-time Parsing (morgen um 9, next Monday) — das würde einen vollständigen
 * Datetime-Parser erfordern, der über den aktuellen MVP hinausgeht. Steht eine
 * solche Angabe neben der relativen oder ist sonst etwas offen, bleibt der
 * Termin leer und das Ergebnis verlangt eine Rückfrage.
 *
 * Vage Ausdrücke ("später", "bald", "nachher") werden bewusst NICHT geparst.
 * Sie nennen keinen Termin, und als evidence wurde nur die Floskel selbst
 * gespeichert — der Reminder hatte damit kein Thema, und der Agent erfand beim
 * Nudge eines dazu. Der Match lief zudem über lower.includes(), traf also auch
 * "Baldrian" oder "Mobilisation".
 */

import { findRelativeReminder, relativeReminderAt, timeFormatter } from "./reminder-relative.js";

/**
 * @param {string} text
 * @param {Object} opts
 * @param {number} [opts.now] — epoch ms (default Date.now())
 * @param {string} [opts.timeZone] — IANA zone for a clock time (default process zone)
 *   `remindAt` is null without a relative time, and with `requiresConfirmation` when only the user can tell the time.
 * @returns {{remindAt: number|null, timePrecision: "relative"|"none", requiresConfirmation: boolean, evidence: string}}
 */
export function parseReminderIntent(text, opts = {}) {
  const now = opts.now ?? Date.now();
  const span = findRelativeReminder(String(text || ""));
  if (!span) return { remindAt: null, timePrecision: "none", requiresConfirmation: false, evidence: "" };
  const remindAt = span.certainty !== "open" ? relativeReminderAt(span, now, timeFormatter(opts.timeZone?.trim() || undefined)) : null;
  // Callers look the evidence up in the message, so it keeps the original wording.
  return { remindAt, timePrecision: "relative", requiresConfirmation: remindAt === null, evidence: span.literal.replace(/\s+/g, " ").toLowerCase() };
}
