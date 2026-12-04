/**
 * lib/reminder-nudge.js
 * Formats due reminders into a prependContext nudge string.
 */

import { t } from "./i18n.js";

function xmlEscape(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toReminderTimestamp(value) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Render due reminders and the separate notification of messages already sent. */
export function formatReminderNudge(reminders, opts = {}) {
  const { lang = "en", tone = "default", delivered = [] } = opts;
  const now = Date.now();
  const lines = [];
  if (reminders?.length) lines.push(t("reminder.due_header", { lang, tone }));

  for (const r of reminders || []) {
    const dueMs = now - toReminderTimestamp(r.remindAt);
    const dueMin = Math.max(0, Math.floor(dueMs / 60000));
    const dueHours = Math.floor(dueMin / 60);
    const elapsed = dueHours > 0 ? `${dueHours}h ${dueMin % 60}m` : `${dueMin}m`;

    lines.push(t("reminder.due_item", { lang, tone, vars: { text: xmlEscape(r.text), elapsed } }));
  }

  if (delivered.length) {
    lines.push(t("reminder.delivered_header", { lang, tone }));
    for (const row of delivered) {
      const when = new Date(toReminderTimestamp(row.dispatchedAt)).toISOString();
      lines.push(t("reminder.delivered_item", { lang, tone, vars: { text: xmlEscape(row.text), when } }));
    }
  }
  if (!lines.length) return "";
  return `<reminder-nudge>\n${lines.join("\n")}\n</reminder-nudge>`;
}
