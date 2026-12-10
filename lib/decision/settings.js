/**
 * lib/decision/settings.js: pure edits of the decisionModel configuration block.
 *
 * Every function takes the current block (or undefined) and returns the next
 * one without touching the input. The callers (the Gateway controller behind
 * the CLI and the admin dashboard action) write the result to the config file
 * and keep it in memory. Nothing here accepts a credential value.
 */
import { DECISION_PROVIDERS } from "./config.js";
import { validateCustomSettings } from "./endpoint-policy.js";
import { checkDecisionUrl, decisionHostHash } from "./url-policy.js";

const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Providers that may be chosen by name (the "typesafe" alias is read, never written). */
export const SELECTABLE_PROVIDERS = DECISION_PROVIDERS;

/**
 * Provider named by a reminder-card choice.
 * @param {string} choice auto, typesafe, jev, local, custom, parser or off.
 * @param {boolean} customConfigured Whether decisionModel.custom (or the legacy address) holds an address.
 * @returns {"auto"|"jev"|"local"|"custom"|"off"|null} Provider, or null for an unknown choice.
 */
export function providerForChoice(choice, customConfigured) {
  switch (choice) {
    case "auto": return "auto";
    case "typesafe": return "jev";
    case "jev": return customConfigured ? "custom" : "jev";
    case "local": return "local";
    case "custom": return "custom";
    case "parser":
    case "off": return "off";
    default: return null;
  }
}

/**
 * Set the provider.
 * @param {object|undefined} current Current decisionModel block.
 * @param {string} provider One of SELECTABLE_PROVIDERS.
 * @returns {object} Next block.
 * @throws {RangeError} For an unknown provider.
 */
export function withProvider(current, provider) {
  if (!SELECTABLE_PROVIDERS.includes(provider)) throw new RangeError("unknown decision provider");
  return { ...(isRecord(current) ? current : {}), provider };
}

/**
 * Replace decisionModel.custom with validated settings.
 * The egress acknowledgement is bound to the host of the new address: it is set
 * when requested, kept only when the host did not change, and dropped otherwise.
 * @param {object|undefined} current Current decisionModel block.
 * @param {object} input Settings as for validateCustomSettings.
 * @param {{acknowledgeEgress?: boolean}} [options] acknowledgeEgress binds the acknowledgement to the new host.
 * @returns {{ok: true, next: object, host: string}|{ok: false, reason: string}} Result.
 */
export function withCustom(current, input, { acknowledgeEgress = false } = {}) {
  const checked = validateCustomSettings(input);
  if (!checked.ok) return checked;
  const base = isRecord(current) ? current : {};
  const previous = isRecord(base.custom) ? base.custom : {};
  const url = checkDecisionUrl(checked.value.baseUrl);
  const hash = decisionHostHash(url.host);
  const custom = { ...checked.value };
  if (acknowledgeEgress) {
    custom.acknowledgeDataEgress = true;
    custom.acknowledgedHostHash = hash;
  } else if (previous.acknowledgeDataEgress === true && previous.acknowledgedHostHash === hash) {
    custom.acknowledgeDataEgress = true;
    custom.acknowledgedHostHash = hash;
  }
  return { ok: true, next: { ...base, custom }, host: url.host };
}

/**
 * Remove decisionModel.custom. A provider choice of "custom" falls back to "auto".
 * @param {object|undefined} current Current decisionModel block.
 * @returns {object} Next block.
 */
export function withoutCustom(current) {
  const { custom: _removed, ...rest } = isRecord(current) ? current : {};
  return rest.provider === "custom" ? { ...rest, provider: "auto" } : rest;
}

/**
 * Bind or revoke the data-egress acknowledgement of one target.
 * @param {object|undefined} current Current decisionModel block.
 * @param {"typesafe"|"custom"} target Which address the acknowledgement belongs to.
 * @param {string} host Host (with port) the acknowledgement is bound to.
 * @param {boolean} on True to acknowledge, false to revoke.
 * @returns {object} Next block.
 * @throws {RangeError} For a target without configuration (custom without an address).
 */
export function withEgress(current, target, host, on) {
  const base = isRecord(current) ? current : {};
  if (target === "typesafe") {
    // 7.26.2: an absent acknowledgement counts as approved for TypeSafe, so a revoke stores an explicit flag.
    const { acknowledgeDataEgress: _a, acknowledgedHostHash: _h, typesafeEgressRevoked: _r, ...rest } = base;
    return on ? { ...rest, acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash(host) } : { ...rest, typesafeEgressRevoked: true };
  }
  if (target === "custom") {
    if (!isRecord(base.custom) || typeof base.custom.baseUrl !== "string") throw new RangeError("no custom address");
    const { acknowledgeDataEgress: _a, acknowledgedHostHash: _h, ...custom } = base.custom;
    return { ...base, custom: on ? { ...custom, acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash(host) } : custom };
  }
  throw new RangeError("unknown egress target");
}
