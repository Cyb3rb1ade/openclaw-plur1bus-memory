/** Delivery policy for one occurrence. SQL claims and queue revisions remain the durable arbiters. */
const terminal = new Set(["acknowledged", "cancelled"]);
const open = new Set(["scheduled", "due", "failed", "pending_confirmation", "pending", "dispatching"]);
const MAX_TELEGRAM_ATTEMPTS = 3;
const TELEGRAM_RETRY_MS = 120_000;
export const RESERVED = -1;
export const EXTERNAL_STARTED = -2;
// Older versions scheduled retries even after an ambiguous transport exception.
export const REJECTED = -3;
export const LOCAL_ONLY = -4;
const provenRefusal = row => row.reminderStatus === "failed" && (row.dispatchedAt === REJECTED || row.dispatchedAt === -3n);
const sending = new Set();
const presenting = new Set();

function acquire(set, id) {
  if (set.has(id)) return null;
  set.add(id);
  return () => set.delete(id);
}

export const trackReminderSend = id => acquire(sending, id);
export const trackPresentation = id => acquire(presenting, id);
export const isReminderSending = id => sending.has(id);
export const isActiveReminder = row => Boolean(row && !["archived", "deleted", "superseded"].includes(row.status)
  && !terminal.has(row.reminderStatus));
export const isExternalReservation = row => row?.reminderStatus === "pending" && !isTelegram(row)
  && (row.dispatchedAt === RESERVED || row.dispatchedAt === -1n);
const isTelegram = row => row.reminderDeliveryChannel === "telegram";
const first = status => !status || status === "scheduled" || status === "due";
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
export const sameOccurrence = (entry, row) => Boolean(entry && entry.remindAt === Number(row.remindAt));

export function nextTelegramAttemptAt(row, firstAttemptNotBefore = 0) {
  if (!isActiveReminder(row) || !row.sessionKey || !positive(row.remindAt)) return 0;
  if (first(row.reminderStatus)) return Number(row.remindAt) >= firstAttemptNotBefore ? Number(row.remindAt) : 0;
  if (!isTelegram(row)) return 0;
  const count = Number(row.dispatchCount);
  if (!Number.isInteger(count) || count < 1 || count > MAX_TELEGRAM_ATTEMPTS) return 0;
  if (row.reminderStatus === "dispatching" && (row.dispatchedAt === RESERVED || row.dispatchedAt === -1n)
      && positive(row.lastDispatchAttemptAt)) return Number(row.lastDispatchAttemptAt) + TELEGRAM_RETRY_MS;
  if (provenRefusal(row) && count < MAX_TELEGRAM_ATTEMPTS && positive(row.nextDispatchAttemptAt))
    return Number(row.nextDispatchAttemptAt);
  return 0;
}

/** Interpret the two independent tracks. A queue receipt never grants the right to send. */
export function reminderState(row, { now = Date.now(), queued = false, orphan = false, canTelegram = false, firstAttemptNotBefore = 0 } = {}) {
  const status = row.reminderStatus || "scheduled";
  const active = isActiveReminder(row);
  const telegram = isTelegram(row);
  const telegramAt = nextTelegramAttemptAt(row, firstAttemptNotBefore);
  const pending = active && status === "pending" && !telegram;
  const reserved = isExternalReservation(row);
  const started = pending && Number(row.dispatchedAt) === EXTERNAL_STARTED;
  const busy = sending.has(row.id);
  // A positive legacy timestamp can mean either a local queue or an external handoff.
  const inFlight = (pending && (busy || started || positive(row.dispatchedAt)))
    || (status === "failed" && !provenRefusal(row))
    || (status === "dispatching" && Number(row.dispatchedAt) !== RESERVED);
  const state = { active, open: active && open.has(status), pending, inFlight, telegramAt,
    question: active && status === "pending_confirmation", local: "hold", external: "hold", retain: false };
  if (terminal.has(status) || (status === "presented" && !presenting.has(row.id))) state.local = "clean";
  if (!active || !positive(row.remindAt) || Number(row.remindAt) > now || busy || status === "presented") return state;
  if (orphan) return { ...state, local: queued ? "queue" : "hold" };
  if (reserved) return { ...state, external: "resume" };
  if (telegramAt && canTelegram) return state;
  if (first(status)) return { ...state, local: "present", external: "reserve" };
  if (telegram && status === "failed") return { ...state, local: "present" };
  if (telegram && status === "dispatched") return { ...state, local: "delivered" };
  if (!telegram && provenRefusal(row) && positive(row.nextDispatchAttemptAt) && Number(row.nextDispatchAttemptAt) <= now)
    state.external = "reserve";
  if (!queued) return state;
  if (started || (!telegram && status === "failed")) {
    state.local = "queue";
    state.retain = started || (provenRefusal(row) && positive(row.nextDispatchAttemptAt));
  } else if (pending || (!telegram && status === "dispatched")) state.local = "present";
  return state;
}

/** Only an explicit refusal can authorize a retry after the transport was called. */
export function transportOutcome(receipt, mode) {
  if (receipt?.partial === true || ["partial", "unknown", "ambiguous"].includes(receipt?.outcome)) return "unknown";
  if (receipt?.outcome === "not_sent" || receipt === false || receipt?.sent === false) return "rejected";
  if (mode === "webhook" && receipt?.redirected) return "unknown";
  if (mode === "webhook" && !receipt?.ok) {
    const status = receipt?.status;
    return status >= 400 && status < 500 && status !== 408 ? "rejected" : "unknown";
  }
  return receipt?.ok === false ? "rejected" : "sent";
}

export class ReminderRejection extends Error {}

// The host wraps a blocked bot in a plain Error: no cause, no code, only this sentence.
const BLOCKED_BOT = /^Telegram send failed: bot is not a member of the chat, was blocked, or was kicked .*\(403: /s;

/** True only when the host's error proves that Telegram accepted no part of the message. */
function provenNotSent(error) {
  const chain = [];
  for (let link = error; link && typeof link === "object" && !chain.includes(link); link = link.cause) chain.push(link);
  // A partial delivery carries the refusal of the later part as its cause, so this comes first.
  if (chain.some(link => link.code === "CHANNEL_PARTIAL_DELIVERY" || link.sentBeforeError === true || link.visibleReplySent === true
    || link.deliveryResult?.visibleReplySent === true || link.deliveryResult?.messageIds?.length > 0)) return false;
  return chain.some(link => link instanceof ReminderRejection
    || link.name === "PlatformMessageNotDispatchedError" || link.code === "OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED"
    || (typeof link.error_code === "number" && link.error_code >= 400 && link.error_code < 500 && link.error_code !== 408)
    || (typeof link.message === "string" && BLOCKED_BOT.test(link.message)));
}

/**
 * Classify a failed Telegram send. Once the transport was called, only a proven refusal may be retried.
 * @param {unknown} error Error of the send, as thrown by the host adapter or sendReminderTelegram.
 * @param {boolean} started Whether the adapter was called.
 * @param {boolean} [aborted] Whether the attempt was cancelled.
 * @returns {"release"|"rejected"|"unknown"}
 */
export function telegramFailure(error, started, aborted) {
  if (!started) return aborted ? "release" : "rejected";
  return provenNotSent(error) ? "rejected" : "unknown";
}

export function telegramReservation(row, now, firstAttemptNotBefore) {
  const due = nextTelegramAttemptAt(row, firstAttemptNotBefore);
  if (!due || due > now) return null;
  const retry = row.reminderStatus === "failed";
  const resume = row.reminderStatus === "dispatching";
  const count = resume ? Number(row.dispatchCount) : retry ? Number(row.dispatchCount) + 1 : 1;
  const timestamp = resume ? Number(row.lastDispatchAttemptAt) : now;
  const values = { reminderStatus: "dispatching", reminderDeliveryChannel: "telegram", dispatchCount: count,
    lastDispatchAttemptAt: timestamp, nextDispatchAttemptAt: 0, dispatchedAt: RESERVED };
  return { due, retry, resume, count, timestamp, values };
}

export function deliveryResult(channel, outcome, count, now) {
  if (outcome === "unknown") return null;
  const sent = outcome === "sent";
  if (channel === "telegram") return {
    reminderStatus: sent ? "dispatched" : "failed", dispatchedAt: sent ? now : REJECTED,
    nextDispatchAttemptAt: !sent && count < MAX_TELEGRAM_ATTEMPTS ? now + TELEGRAM_RETRY_MS : 0,
  };
  return sent ? { reminderStatus: "dispatched", dispatchedAt: now }
    : { reminderStatus: "failed", dispatchedAt: REJECTED, lastDispatchAttemptAt: now, nextDispatchAttemptAt: now + 300_000 };
}

export function pendingReservation(row, external, now) {
  if (!row) return null;
  const state = reminderState(row.remindAt == null ? { ...row, remindAt: now } : row, { now });
  if (state.external === "hold" || (state.external === "resume" && !external)) return null;
  const resume = state.external === "resume";
  const count = Number(row.dispatchCount || 0) + (resume ? 0 : 1);
  const values = { reminderStatus: "pending", dispatchedAt: external ? RESERVED : LOCAL_ONLY, dispatchCount: count };
  const claim = { id: row.id, remindAt: Number(row.remindAt), dispatchCount: count, dispatchedAt: EXTERNAL_STARTED };
  return { resume, values, claim };
}

export function questionResult(now, remindAt) {
  return remindAt === null
    ? { reminderStatus: "cancelled", cancelledAt: now, reminderQuestionText: "" }
    : { reminderStatus: "scheduled", remindAt, reminderQuestionText: "" };
}
