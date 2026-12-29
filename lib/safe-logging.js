/**
 * lib/safe-logging.js — Safe error logging helpers.
 *
 * Never logs: full memory text, Telegram payloads, API keys, tokens,
 * vault contents, or any other user-sensitive data.
 * Only logs: scope, IDs, counts, and the error class, code, message length and hash.
 */

import { types as nodeTypes } from "node:util";

import { formatErrorForLog, redactUrlsInText } from "./log-redact.js";

const TOKEN_PATTERNS = [
  /\bBearer\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
  /\bAuthorization["']?[ \t]*[:=][ \t]*[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi,
  /\b(?:[A-Za-z][A-Za-z0-9]*[_-])*(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|bot[_-]?token|token|password|(?:client|private|shared)?[_-]?secret|secret[_-]?access[_-]?key|credential)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
  /\bsk-[A-Za-z0-9_+=./-]{8,}/gi,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\b\d{6,12}:[A-Za-z0-9_+=./-]{20,}/g,
];

const MAX_THENABLE_CHAIN_DEPTH = 32;
const INTRINSIC_PROMISE = Promise;
const INTRINSIC_PROMISE_THEN = INTRINSIC_PROMISE.prototype.then;

function redactSensitiveText(raw) {
  let message = raw;
  for (const pattern of TOKEN_PATTERNS) {
    message = message.replace(pattern, "[REDACTED]");
  }
  return message;
}

function safeErrorMessage(err) {
  if (typeof err === "string") return err;
  if (err === null || err === undefined) return "unknown error";
  if (typeof err !== "object" && typeof err !== "function") {
    try {
      return String(err);
    } catch {
      return "non-standard error";
    }
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(err, "message");
    if (descriptor && "value" in descriptor && typeof descriptor.value === "string") {
      return descriptor.value;
    }
    // A DOMException keeps `message` on its prototype, so the own-property
    // check above misses it and every aborted operation was reported as
    // "non-standard error". Reading it is safe: the platform defines the
    // getter, so no user code runs. Everything else keeps the strict
    // own-property rule, which exists to avoid invoking foreign getters.
    if (typeof DOMException === "function" && err instanceof DOMException) {
      const message = err.message;
      if (typeof message === "string") return message;
    }
  } catch {
    return "non-standard error";
  }
  return "non-standard error";
}

/**
 * Content-free description of a thrown value for LOG lines: class, code, and length plus hash of
 * the message (URLs reduced to host plus path hash, constant-like messages such as `E_TIMEOUT` or `llm_error` kept; a string argument is a caller-written reason and stays readable). Reads
 * name/code/message only through data properties, like `redactError`.
 * @param {unknown} err Thrown value or diagnostic string.
 * @returns {string} Safe log text, see `formatErrorForLog`.
 */
export function describeErrorForLog(err) {
  // Ein String ist ein vom Aufrufer formulierter Grund ("safe reason"), keine fremde Fehlermeldung:
  // er bleibt lesbar, mit entfernten Zugangsdaten und auf Host/Pfad-Hash reduzierten URLs.
  if (typeof err === "string") return redactUrlsInText(redactSensitiveText(err)).slice(0, 500);
  let name;
  let code;
  try {
    if (err !== null && typeof err === "object") {
      const read = (key) => {
        const d = Object.getOwnPropertyDescriptor(err, key) ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(err) ?? {}, key);
        return d && "value" in d ? d.value : undefined;
      };
      name = read("name");
      code = read("code");
    }
  } catch {
    // fremde Getter/Proxys: ohne Klasse und Code weiter
  }
  return formatErrorForLog({ name, code, message: safeErrorMessage(err) });
}

/**
 * Convert an arbitrary thrown value into a bounded credential-redacted diagnostic.
 *
 * This keeps the message text (credentials removed). Use it only where the message is needed on
 * purpose: an error that is rethrown or returned to its caller, a classification such as
 * `errorHint`, the operator's own CLI stderr, a ledger entry. For a log line use
 * `describeErrorForLog`: a message from LanceDB, fetch or the filesystem can echo a filter value,
 * a row, a URL or a path.
 * @param {unknown} err Thrown value or diagnostic string.
 * @returns {{message: string, stack: string}} Safe diagnostic fields.
 */
export function redactError(err) {
  const raw = safeErrorMessage(err);
  let message = redactSensitiveText(raw);
  // Truncate very long messages
  if (message.length > 500) {
    message = message.slice(0, 250) + " ... [truncated]";
  }
  return { message, stack: "" };
}

/**
 * Deliver one redacted warning through the supplied logger.
 * @param {object|null|undefined} logger Logger with an optional warn method.
 * @param {string} scope Non-sensitive diagnostic scope.
 * @param {unknown} err Error or safe reason to report.
 * @param {object} [extra] Non-sensitive structured context.
 * @returns {unknown} Logger return value, including a possible thenable.
 */
export function safeWarn(logger, scope, err, extra = {}) {
  const delivery = deliverSafeWarning(logger, scope, err, extra);
  captureThenableSettlement(delivery);
  return delivery;
}

function deliverSafeWarning(logger, scope, err, extra) {
  if (!logger || typeof logger.warn !== "function") return;
  const safeExtra = {};
  for (const [key, value] of Object.entries(extra)) {
    if (
      key === "text"
      || key === "content"
      || key === "body"
      || key === "payload"
      || key === "message"
      || key === "skillName"
      || key === "skillTitle"
    ) {
      safeExtra[key] = typeof value === "string" ? `[${value.length} chars]` : "[redacted]";
    } else if (typeof value === "string" && value.length > 200) {
      safeExtra[key] = redactSensitiveText(value.slice(0, 100)) + "...";
    } else if (typeof value === "string") {
      safeExtra[key] = redactSensitiveText(value);
    } else {
      safeExtra[key] = value;
    }
  }
  return logger.warn(`[${scope}] failed: ${describeErrorForLog(err)}`, safeExtra);
}

/**
 * Attach handlers to a promise-like value and expose a settlement that never rejects.
 * @param {unknown} value Possible thenable returned by an optional callback.
 * @returns {Promise<{ok: true, value: unknown}|{ok: false, error: unknown}>|null} Observed settlement, or null for synchronous values.
 */
export function captureThenableSettlement(value) {
  const nativeSettlement = captureNativePromiseSettlement(value);
  if (nativeSettlement) return nativeSettlement;
  const inspected = inspectThenable(value);
  if (!inspected.thenable) return null;
  if (inspected.error) return Promise.resolve({ ok: false, error: inspected.error });
  return new Promise((resolve) => {
    observeThenableValue(value, inspected.then, new Set(), 0, resolve);
  });
}

function captureNativePromiseSettlement(value) {
  let settle;
  const settlement = new Promise((resolve) => {
    settle = resolve;
  });
  const observed = observeNativePromise(
    value,
    (result) => settle({ ok: true, value: result }),
    (error) => settle({ ok: false, error }),
  );
  return observed ? settlement : null;
}

function inspectThenable(value) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return { thenable: false };
  }
  try {
    const then = Reflect.get(value, "then");
    return typeof then === "function"
      ? { thenable: true, then }
      : { thenable: false };
  } catch (error) {
    return { thenable: true, error };
  }
}

function observeThenableValue(value, then, seen, depth, finish) {
  if (depth >= MAX_THENABLE_CHAIN_DEPTH) {
    finish({ ok: false, error: new TypeError("thenable settlement chain depth exceeded") });
    return;
  }
  if (seen.has(value)) {
    finish({ ok: false, error: new TypeError("thenable settlement cycle detected") });
    return;
  }
  seen.add(value);
  let callbackCalled = false;
  const fulfill = (result) => {
    if (callbackCalled) return;
    callbackCalled = true;
    if (observeNativePromise(
      result,
      (value) => finish({ ok: true, value }),
      (error) => finish({ ok: false, error }),
    )) return;
    const nested = inspectThenable(result);
    if (nested.error) {
      finish({ ok: false, error: nested.error });
    } else if (!nested.thenable) {
      finish({ ok: true, value: result });
    } else {
      observeThenableValue(result, nested.then, seen, depth + 1, finish);
    }
  };
  const reject = (error) => {
    if (callbackCalled) return;
    callbackCalled = true;
    finish({ ok: false, error });
  };
  let invocationResult;
  try {
    invocationResult = Reflect.apply(then, value, [fulfill, reject]);
  } catch (error) {
    reject(error);
    return;
  }
  observeIgnoredThenReturn(invocationResult, reject, new Set(), 0);
}

function observeIgnoredThenReturn(value, reject, seen, depth) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
  if (observeNativePromise(value, () => {}, reject)) return;
  if (depth >= MAX_THENABLE_CHAIN_DEPTH) {
    reject(new TypeError("thenable return chain depth exceeded"));
    return;
  }
  if (seen.has(value)) {
    reject(new TypeError("thenable return cycle detected"));
    return;
  }
  seen.add(value);
  const inspected = inspectThenable(value);
  if (inspected.error) {
    reject(inspected.error);
    return;
  }
  if (!inspected.thenable) return;
  let callbackCalled = false;
  const fulfill = (result) => {
    if (callbackCalled) return;
    callbackCalled = true;
    observeIgnoredThenReturn(result, reject, seen, depth + 1);
  };
  const rejectReturn = (error) => {
    if (callbackCalled) return;
    callbackCalled = true;
    reject(error);
  };
  let invocationResult;
  try {
    invocationResult = Reflect.apply(inspected.then, value, [fulfill, rejectReturn]);
  } catch (error) {
    rejectReturn(error);
    return;
  }
  observeIgnoredThenReturn(invocationResult, rejectReturn, seen, depth + 1);
}

function observeNativePromise(value, fulfill, reject) {
  if (!nodeTypes.isPromise(value)) return false;
  const constructorObservation = observeNativePromiseWithOverride(
    value,
    fulfill,
    reject,
    value,
    "constructor",
  );
  if (constructorObservation.available) return constructorObservation.observed;

  const constructorLookup = findDataPropertyValue(value, "constructor");
  if (!constructorLookup.found
    || typeof constructorLookup.value !== "function"
    || nodeTypes.isProxy(constructorLookup.value)) {
    return false;
  }
  const speciesObservation = observeNativePromiseWithOverride(
    value,
    fulfill,
    reject,
    constructorLookup.value,
    Symbol.species,
  );
  return speciesObservation.available && speciesObservation.observed;
}

function observeNativePromiseWithOverride(value, fulfill, reject, target, key) {
  const override = installTemporaryOwnValue(target, key, INTRINSIC_PROMISE);
  if (!override) return { available: false, observed: false };
  try {
    try {
      const child = Reflect.apply(INTRINSIC_PROMISE_THEN, value, [fulfill, reject]);
      Reflect.apply(INTRINSIC_PROMISE_THEN, child, [() => {}, reject]);
      return { available: true, observed: true };
    } catch {
      return { available: true, observed: false };
    }
  } finally {
    override.restore();
  }
}

function installTemporaryOwnValue(target, key, value) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  let temporaryDescriptor;
  if (!original) {
    if (!Object.isExtensible(target)) return null;
    temporaryDescriptor = {
      configurable: true,
      enumerable: false,
      value,
      writable: true,
    };
  } else if (original.configurable) {
    temporaryDescriptor = {
      configurable: true,
      enumerable: original.enumerable,
      value,
      writable: true,
    };
  } else if ("value" in original && original.writable) {
    temporaryDescriptor = { ...original, value };
  } else {
    return null;
  }
  if (!Reflect.defineProperty(target, key, temporaryDescriptor)) return null;
  return {
    restore() {
      const restored = original
        ? Reflect.defineProperty(target, key, original)
        : Reflect.deleteProperty(target, key);
      if (!restored) throw new TypeError("native promise observation override restoration failed");
    },
  };
}

function findDataPropertyValue(value, key) {
  let current = value;
  while (current !== null) {
    if (nodeTypes.isProxy(current)) return { found: false };
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) {
      return "value" in descriptor
        ? { found: true, value: descriptor.value }
        : { found: false };
    }
    current = Object.getPrototypeOf(current);
  }
  return { found: false };
}

/**
 * Attempt warning delivery without allowing a logger failure to replace the caller's result.
 * @param {object|null|undefined} logger Logger with an optional warn method.
 * @param {string} scope Non-sensitive diagnostic scope.
 * @param {unknown} err Error or safe reason to report.
 * @param {object} [extra] Non-sensitive structured context.
 * @returns {{ok: true}|{ok: true, pending: true, settlement: Promise<{ok: true, value: unknown}|{ok: false, error: unknown}>}|{ok: false, error: unknown}} Warning delivery outcome.
 */
export function trySafeWarn(logger, scope, err, extra = {}) {
  try {
    const delivery = deliverSafeWarning(logger, scope, err, extra);
    const settlement = captureThenableSettlement(delivery);
    if (settlement) return { ok: true, pending: true, settlement };
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Resolve an observed logger outcome without allowing a non-settling logger to block cleanup.
 * @param {ReturnType<typeof trySafeWarn>} outcome Logger delivery outcome.
 * @param {{timeoutMs?: number}} [options] Bounded wait configuration.
 * @returns {Promise<{ok: true}|{ok: true, value: unknown}|{ok: false, error: unknown}>} Final non-rejecting warning outcome.
 */
export async function settleSafeWarning(outcome, { timeoutMs = 100 } = {}) {
  if (!outcome?.pending || !outcome.settlement) return outcome;
  const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 100;
  let timeoutHandle;
  const timeout = new Promise((resolve) => {
    timeoutHandle = setTimeout(() => {
      resolve({ ok: false, error: new Error("logger delivery did not settle before cleanup deadline") });
    }, boundedTimeoutMs);
  });
  try {
    return await Promise.race([outcome.settlement, timeout]);
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * Deliver a redacted debug diagnostic and observe synchronous or async logger failure.
 * @param {object|null|undefined} logger Logger with an optional debug method.
 * @param {string} scope Non-sensitive diagnostic scope.
 * @param {unknown} err Error or safe reason to report.
 * @param {object} [extra] Non-sensitive structured context.
 * @returns {{ok: true}|{ok: true, pending: true, settlement: Promise<object>}|{ok: false, error: unknown}} Delivery outcome.
 */
export function safeDebug(logger, scope, err, extra = {}) {
  try {
    if (!logger || typeof logger.debug !== "function") return { ok: true };
    const delivery = logger.debug(`[${scope}] failed: ${describeErrorForLog(err)}`, extra);
    const settlement = captureThenableSettlement(delivery);
    return settlement
      ? { ok: true, pending: true, settlement }
      : { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}
