// Error shapes the Telegram adapter of OpenClaw 2026.12.18 threw against a fake Bot API.
const api = (error_code, description) => Object.assign(
  new Error(`Call to 'sendMessage' failed! (${error_code}: ${description})`), { name: "GrammyError", ok: false, error_code, description });
const notDispatched = cause => Object.assign(new Error(cause.message, { cause }),
  { name: "PlatformMessageNotDispatchedError", code: "OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED", retryable: true });
const partial = cause => Object.assign(new Error(cause.message, { cause }), { code: "CHANNEL_PARTIAL_DELIVERY",
  deliveryResult: { messageIds: ["7"], visibleReplySent: true }, sentBeforeError: true, visibleReplySent: true });
const http = error => Object.assign(new Error("Network request for 'sendMessage' failed!"), { name: "HttpError", error });

const blocked = new Error("Telegram send failed: bot is not a member of the chat, was blocked, or was kicked (chat_id=42). "
  + "Telegram API said: Call to 'sendMessage' failed! (403: Forbidden: bot was blocked by the user). "
  + "Fix: Add the bot to the channel/group, or check that it has not been removed/blocked/kicked by the user. Input was: \"42\".");
const chatNotFound = new Error("Telegram send failed: chat not found (chat_id=42).",
  { cause: notDispatched(api(400, "Bad Request: chat not found")) });

/** Telegram took nothing. */
export const refusedSends = {
  "rate limit": notDispatched(api(429, "Too Many Requests: retry after 900")),
  "request not started": notDispatched(http(new Error("Telegram request did not start"))),
  "chat not found": chatNotFound,
  "bot blocked": blocked,
  "user deactivated": api(403, "Forbidden: user is deactivated"),
  "bad request": api(400, "Bad Request: BUTTON_DATA_INVALID"),
  unauthorized: api(401, "Unauthorized"),
};

/** The message, or a part of it, may be on the screen. */
export const unclearSends = {
  "server error": api(500, "Internal Server Error"),
  "request timeout": api(408, "Request Timeout"),
  "connection reset": http(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
  timeout: new DOMException("timed out", "TimeoutError"),
  "second part: chat not found": partial(partial(chatNotFound)),
  "second part: bot blocked": partial(partial(blocked)),
  "second part: rate limit": partial(refusedSends["rate limit"]),
  "second part: only the receipt says so": Object.assign(new Error("failed", { cause: blocked }), { deliveryResult: { messageIds: ["7"] } }),
};
