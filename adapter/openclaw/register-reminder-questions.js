import { reminderState, questionResult, telegramFailure } from "../../lib/reminder-lifecycle.js";
import { parseDeliveryRoute } from "../../lib/chat-route.js";
import { createHash } from "node:crypto";
import { deriveBudgetedSignal, raceAbort } from "../../lib/abort.js";
import { resolveLocale, t } from "../../lib/i18n.js";
import { boundAgentIds, configuredAgentIds } from "../../lib/featureModels.js";
import { validateInput } from "../../lib/input-limits.js";
import { tomorrowReminderAt } from "../../lib/reminder-decider.js";
import { recordReminderAnswer } from "../../lib/reminder-learning.js";
import { countRecentReminderQuestions, findReminderRows, reminderQuestionSource, resolveReminderQuestion } from "../../lib/reminder-store.js";
import { normalizeReminderSessionKey } from "../../lib/reminder-visibility.js";
import { boundTelegramAccountId, telegramAccountId, telegramDirectInlineButtonsEnabled } from "../../lib/setup/feature-cron-plan.js";
import { isSafeAgentId, safeUuid } from "../../lib/sql-safety.js";
import { reminderQuestionCutoff, sendReminderTelegram } from "./register-reminder-delivery.js";

const NAMESPACE = "plurq";
const ACTION_CODES = Object.freeze({ yes: "y", no: "n", hour: "h", tomorrow: "t" });
const AGENT_TOKEN = /^(?:[A-Za-z0-9_-]{1,32}|~[0-9a-f]{24})$/;
const reservationsKey = Symbol.for("plur1bus.openclaw.reminderQuestionReservations");
const reservations = globalThis[reservationsKey] ??= new Map();

function agentToken(agentId) {
  return agentId.length <= 32 ? agentId : "~" + createHash("sha256").update(agentId).digest("hex").slice(0, 24);
}

function callbackRef(id) {
  return Buffer.from(safeUuid(id).replaceAll("-", ""), "hex").toString("base64url");
}

function formatTime(at, lang, timeZone) {
  return new Intl.DateTimeFormat(lang, {
    timeZone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(at);
}

/**
 * Build a Telegram question using the saved reminder and its original sentence.
 * @returns {object|null}
 */
export function buildReminderQuestionPayload(row, { lang, timeZone }) {
  if (!isSafeAgentId(row.storedBy)) return null;
  const chars = Array.from(row.reminderQuestionText || row.text);
  const preview = chars.length > 200 ? chars.slice(0, 199).join("") + "…" : chars.join("");
  const at = Number(row.remindAt);
  const actions = at > 0 ? ["yes", "no"] : ["hour", "tomorrow", "no"];
  const ref = callbackRef(row.id);
  const agent = agentToken(row.storedBy);
  const buttons = actions.map(action => ({
    text: t(`reminder.ask_${action}`, { lang }),
    callback_data: `${NAMESPACE}:${ACTION_CODES[action]}:${agent}:${ref}`,
  }));
  const lines = [
    t("reminder.ask_question", { lang }),
    t("reminder.ask_quote", { lang, vars: { text: preview } }),
  ];
  lines.push(at > 0 ? formatTime(at, lang, timeZone) : t("reminder.ask_when", { lang }));
  return { text: lines.join("\n"), channelData: { telegram: { buttons: [buttons] } } };
}

/**
 * Decode the namespace payload to an action, agent and exact reminder UUID.
 * @returns {{action: string, agentId: string, id: string}|null}
 */
export function parseReminderButtonPayload(payload, agentIds = []) {
  if (typeof payload !== "string" || !validateInput(payload, { maxLength: 58, required: true }).ok) return null;
  const [code, token, ref, extra] = payload.split(":");
  const action = Object.keys(ACTION_CODES).find(key => ACTION_CODES[key] === code);
  if (extra !== undefined || !action || !AGENT_TOKEN.test(token ?? "") || !/^[A-Za-z0-9_-]{22}$/.test(ref ?? "")) return null;
  const digest = Buffer.from(ref, "base64url");
  if (digest.toString("base64url") !== ref) return null;
  const hex = digest.toString("hex");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  if (!token.startsWith("~")) return { action, agentId: token, id };
  const matches = [...new Set(agentIds)].filter(agentId => isSafeAgentId(agentId) && agentToken(agentId) === token);
  return matches.length === 1 ? { action, agentId: matches[0], id } : null;
}

function callbackChat(ctx) {
  const senderId = String(ctx.senderId ?? "");
  const conversation = String(ctx.conversationId ?? ctx.callback?.chatId ?? "");
  const chat = String(ctx.parentConversationId ?? conversation);
  if (!/^[1-9][0-9]*$/.test(chat) || senderId !== chat) return null;
  if (ctx.callback?.chatId != null && String(ctx.callback.chatId) !== chat) return null;
  const target = parseDeliveryRoute(conversation, { provider: "telegram", source: "callback" });
  if (target?.peerId !== chat || (target.threadId && ctx.threadId != null && target.threadId !== String(ctx.threadId))) return null;
  return chat;
}

function reminderTime(action, saved, now, timeZone) {
  if (action === "yes") return saved > now ? saved : null;
  if (action === "hour") return now + 3_600_000;
  if (action === "tomorrow") return tomorrowReminderAt(now, timeZone);
  return null;
}

/**
 * Register the Telegram callback and return a capture handoff that prepares a deferred send.
 * @param {object} options Registration dependencies. onLegacyHandler receives the same authenticated handler for old plurr buttons.
 * @returns {Function|undefined}
 */
export function registerReminderQuestions({ api, host, cfg, pool, baseDbPath, reminderDelivery, onLegacyHandler, clock = Date.now }) {
  if ((api.registrationMode && api.registrationMode !== "full") || typeof api.registerInteractiveHandler !== "function") return;
  const warn = (code) => host.logger.warn?.(`plur1bus-reminder: code=${code}`);
  const timeZone = cfg.timezone?.trim() || undefined;
  const locale = row => resolveLocale({
    config: cfg.language,
    messages: row ? [{ role: "user", content: row.reminderQuestionText || row.text }] : [],
  });

  async function handle(ctx) {
    const config = api.config;
    const decision = parseReminderButtonPayload(ctx?.callback?.payload, [...configuredAgentIds(config), ...boundAgentIds(config)]);
    if (!decision) return { handled: false };
    const handled = { handled: true };
    const chat = callbackChat(ctx);
    const { action, agentId, id } = decision;
    const accountId = telegramAccountId(ctx.accountId);
    if (ctx.isGroup !== false || ctx.auth?.isAuthorizedSender !== true || !chat || !accountId
      || boundTelegramAccountId(agentId, config) !== accountId) return handled;

    const now = clock();
    const cutoff = reminderQuestionCutoff(cfg, now);
    let outcome;
    try {
      outcome = await pool.withWriteDb(agentId, async (db) => {
        if (await db.init() === false || !db.table) return { code: "closed" };
        const row = (await findReminderRows(db, [id])).get(id);
        if (!row) return { code: "closed" };
        const source = reminderQuestionSource(row);
        const target = reminderDelivery.questionTarget(agentId, row);
        if (row.memoryKind !== "reminder" || !source || target?.to !== chat || target.accountId !== accountId) return null;
        if (!reminderState(row, { now }).question || Number(row.createdAt) <= cutoff) return { code: "closed", row };
        const saved = Number(row.remindAt);
        if (action !== "no" && (action === "yes") !== (saved > 0)) return null;
        const at = reminderTime(action, saved, now, timeZone);
        if (!(await resolveReminderQuestion(db, row, { now, cutoff, remindAt: at }))) return { code: "closed", row };
        return { row, at, source, code: at !== null ? "set" : action === "no" ? "declined" : "past" };
      });
    } catch {
      warn("question_update_failed");
      return handled;
    }
    if (!outcome) return handled;
    const { code, row, at, source } = outcome;
    if (code === "set") reminderDelivery.onSaved(agentId, { ...row, ...questionResult(now, at) });
    // "No" to a question without a time turns down the suggested times, not the reminder.
    if (source && (action !== "no" || Number(row.remindAt) > 0) && cfg.reminders?.learn?.enabled !== false) {
      try {
        await recordReminderAnswer(baseDbPath, agentId, {
          ...source, ownerUserId: row.ownerUserId || "", answer: action === "no" ? "no" : "yes", at: now,
          text: row.reminderQuestionText || row.text,
        }, now);
      } catch {
        warn("answers_write_failed");
      }
    }
    try {
      const lang = locale(row);
      const text = t(`reminder.ask_${code}`, { lang, vars: code === "set" ? { when: formatTime(at, lang, timeZone) } : {} });
      await ctx.respond.editMessage({ text, buttons: [] });
    } catch {
      warn("question_edit_failed");
    }
    try {
      await ctx.respond.clearButtons?.();
    } catch {
      warn("question_buttons_clear_failed");
    }
    return handled;
  }

  try {
    api.registerInteractiveHandler({ channel: "telegram", namespace: NAMESPACE, handler: handle });
  } catch {
    warn("question_registration_failed");
    return;
  }

  // Previously sent questions keep their original Telegram callback data.
  onLegacyHandler?.(handle);
  if (cfg.reminders?.ask?.enabled === false || typeof api.runtime?.channel?.outbound?.loadAdapter !== "function") return;

  return async ({ row, db, save, signal }) => {
    const cap = cfg.reminders?.ask?.maxPerDay ?? 5;
    const sessionKey = normalizeReminderSessionKey(row.sessionKey);
    const initialTarget = reminderDelivery.questionTarget(row.storedBy, row);
    if (cap === 0 || !isSafeAgentId(row.storedBy) || !initialTarget
        || !telegramDirectInlineButtonsEnabled(api.config, initialTarget.accountId)) return;

    // Serialize the quota check and insert per conversation, including across reloads.
    const key = JSON.stringify([baseDbPath, sessionKey]);
    const previous = reservations.get(key) ?? Promise.resolve();
    const reservation = previous.catch(() => null).then(async () => {
      if (signal?.aborted) return null;
      if (!db.table) await db.init();
      if (db.table && await countRecentReminderQuestions(db, row.storedBy, sessionKey, clock()) >= cap) return null;
      return save();
    });
    reservations.set(key, reservation);
    let saved;
    try {
      saved = await reservation;
    } finally {
      if (reservations.get(key) === reservation) reservations.delete(key);
    }
    if (!saved) return;

    return async () => {
      let startedTransport = false;
      try {
        const config = api.config;
        const target = reminderDelivery.questionTarget(row.storedBy, saved, config);
        const payload = buildReminderQuestionPayload(saved, { lang: locale(saved), timeZone });
        if (!target || !payload || !telegramDirectInlineButtonsEnabled(config, target.accountId)) {
          throw new Error("question_target_unavailable");
        }
        const deadline = deriveBudgetedSignal(signal, 20_000);
        await raceAbort(sendReminderTelegram({
          config, target, payload, signal: deadline, onTransportStart() { startedTransport = true; },
          loadAdapter: channel => api.runtime.channel.outbound.loadAdapter(channel),
        }), deadline, "Reminder question");
      } catch (error) {
        if (telegramFailure(error, startedTransport) === "unknown") {
          // The question may be on the screen: it stays open until it expires, so its buttons work.
          warn("question_outcome_unknown");
          return;
        }
        warn("question_send_failed");
        try {
          await pool.withWriteDb(row.storedBy, async (writer) => {
            if (await writer.init() !== false && writer.table) await resolveReminderQuestion(writer, saved, { now: clock() });
          });
        } catch {
          warn("question_cancel_failed");
        }
      }
    };
  };
}
