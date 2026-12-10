/**
 * lib/decision/endpoint-policy.js: the rules for an operator-configured
 * decision provider address, applied at three moments.
 *
 * 1. Setting it (CLI, admin dashboard action): validateCustomSettings and
 *    checkCustomEndpoint refuse a bad address before it reaches the config file.
 * 2. Connecting: createAddressGuard resolves the host name and applies the same
 *    address rule to every address it names (a name that points at link-local
 *    or metadata space, or at a public address for plain http, is refused).
 * 3. Showing and sending memory text: egressState says whether texts may leave
 *    the private network and whether the acknowledgement is bound to this host.
 *
 * The address rule itself lives in url-policy.js. Nothing here logs, stores or
 * returns a credential.
 */
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { raceAbort } from "../abort.js";
import { normalizeApiKeyRef } from "../host-network.js";
import { checkDecisionUrl, checkResolvedAddress, decisionHostHash } from "./url-policy.js";

/** How long a resolved host name is trusted before it is resolved again. */
export const ADDRESS_GUARD_TTL_MS = 60_000;
/** Largest request timeout an operator may configure. */
export const MAX_CUSTOM_TIMEOUT_MS = 120_000;
/** Smallest request timeout an operator may configure. */
export const MIN_CUSTOM_TIMEOUT_MS = 100;
/** Model name length and character rule for decisionModel.custom.model. */
export const CUSTOM_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const TYPESAFE_ENV = "TYPESAFE_API_KEY";

/**
 * Default resolver: every address a host name resolves to.
 * @param {string} hostname Host name.
 * @returns {Promise<string[]>} Address literals.
 */
export async function resolveAllAddresses(hostname) {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map(record => record.address);
}

/**
 * Create a guard that applies the address rule to the addresses a host name
 * resolves to. The result is cached for a short time per host name.
 * hostFetch cannot pin the connection to the checked address, so a name that
 * changes between the check and the connection is a residual risk; the cache
 * lifetime bounds it.
 * @param {{resolveHost?: (hostname: string) => Promise<string[]>, clock?: () => number, ttlMs?: number}} [options]
 * @returns {{allowed: (target: {hostname: string, plainHttp: boolean, checked?: boolean}, signal?: AbortSignal) => Promise<boolean>,
 *   forget: () => void}}
 *   allowed rejects when the name cannot be resolved; the caller decides whether that is a dns fallback.
 */
export function createAddressGuard({ resolveHost = resolveAllAddresses, clock = Date.now, ttlMs = ADDRESS_GUARD_TTL_MS } = {}) {
  const cache = new Map();
  return {
    async allowed(target, signal) {
      const hostname = String(target?.hostname ?? "").replace(/^\[|\]$/g, "").toLowerCase();
      // A literal address was already classified by checkDecisionUrl; a legacy
      // address (checked: false) keeps the behaviour it always had.
      if (target?.checked === false || !hostname || isIP(hostname) !== 0) return true;
      const cached = cache.get(hostname);
      let addresses = cached && clock() - cached.at < ttlMs ? cached.addresses : null;
      if (!addresses) {
        addresses = await raceAbort(resolveHost(hostname), signal);
        cache.set(hostname, { at: clock(), addresses });
      }
      return addresses.length > 0 && addresses.every(address => checkResolvedAddress(address, { plainHttp: target.plainHttp === true }));
    },
    forget() {
      cache.clear();
    },
  };
}

/**
 * Check an address as it would be used: the URL rule plus its resolved addresses.
 * A name that does not resolve is accepted with the warning dns-unresolved (the
 * server may be offline while it is configured); a name that resolves to a
 * forbidden address is refused.
 * @param {unknown} raw Candidate base URL.
 * @param {{resolveHost?: (hostname: string) => Promise<string[]>, signal?: AbortSignal}} [options]
 * @returns {Promise<{ok: true, url: string, host: string, hostname: string, hostHash: string, private: boolean,
 *   plainHttp: boolean, warnings: string[]}|{ok: false, reason: string}>}
 *   Refusal reasons: invalid-url, scheme, credentials, forbidden-address, http-public, resolved-address.
 */
export async function checkCustomEndpoint(raw, { resolveHost = resolveAllAddresses, signal } = {}) {
  const checked = checkDecisionUrl(raw);
  if (!checked.ok) return checked;
  const warnings = checked.warning ? [checked.warning] : [];
  if (isIP(checked.hostname) === 0) {
    let addresses = null;
    try {
      addresses = await raceAbort(resolveHost(checked.hostname), signal);
    } catch {
      warnings.push("dns-unresolved");
    }
    if (addresses && (addresses.length === 0 || !addresses.every(address => checkResolvedAddress(address, { plainHttp: checked.plainHttp })))) {
      return { ok: false, reason: "resolved-address" };
    }
  }
  return {
    ok: true, url: checked.url, host: checked.host, hostname: checked.hostname, hostHash: decisionHostHash(checked.host),
    private: checked.private, plainHttp: checked.plainHttp, warnings,
  };
}

/**
 * State of the data-egress acknowledgement for one host.
 * Memory text leaves the private network only after the acknowledgement that is
 * bound (by hash) to exactly this host. A private address needs none.
 * @param {{host: string|null, private?: boolean, egress?: {acknowledged: boolean, hostHash: string},
 *   custom?: {acknowledgeDataEgress?: boolean, acknowledgedHostHash?: string}|null}} input
 * @returns {{required: boolean, acknowledged: boolean, hostHash: string|null}}
 */
export function egressState({ host, private: isPrivate = false, egress, custom } = {}) {
  if (!host) return { required: false, acknowledged: false, hostHash: null };
  const hostHash = decisionHostHash(host);
  const bound = (egress?.acknowledged === true && egress.hostHash === hostHash)
    || (custom?.acknowledgeDataEgress === true && custom.acknowledgedHostHash === hostHash);
  return { required: !isPrivate, acknowledged: isPrivate || bound, hostHash };
}

/**
 * Validate the settings an operator submits for decisionModel.custom.
 * A key is never accepted as a value: only the name of an environment variable
 * or a host secret reference. TYPESAFE_API_KEY is refused because that key
 * belongs to the TypeSafe address and is never sent to another host.
 * @param {{baseUrl?: unknown, model?: unknown, apiKeyEnv?: unknown, apiKeyRef?: unknown, timeoutMs?: unknown}} input
 * @returns {{ok: true, value: {baseUrl: string, model?: string, apiKeyEnv?: string, apiKeyRef?: string, timeoutMs?: number}}
 *   |{ok: false, reason: string}} Refusal reasons: invalid-url (and the url-policy reasons), invalid-model,
 *   invalid-key-env, typesafe-key, invalid-key-ref, key-conflict, invalid-timeout.
 */
export function validateCustomSettings(input = {}) {
  const url = checkDecisionUrl(input.baseUrl);
  if (!url.ok) return url;
  const value = { baseUrl: url.url.replace(/\/+$/, "") };
  const present = field => input[field] !== undefined && input[field] !== null && String(input[field]).trim() !== "";
  if (present("model")) {
    const model = String(input.model).trim();
    if (!CUSTOM_MODEL_RE.test(model)) return { ok: false, reason: "invalid-model" };
    value.model = model;
  }
  if (present("apiKeyEnv") && present("apiKeyRef")) return { ok: false, reason: "key-conflict" };
  if (present("apiKeyEnv")) {
    const name = String(input.apiKeyEnv).trim();
    if (!ENV_NAME_RE.test(name)) return { ok: false, reason: "invalid-key-env" };
    if (name.toUpperCase() === TYPESAFE_ENV) return { ok: false, reason: "typesafe-key" };
    value.apiKeyEnv = name;
  }
  if (present("apiKeyRef")) {
    try {
      value.apiKeyRef = normalizeApiKeyRef(String(input.apiKeyRef));
    } catch {
      return { ok: false, reason: "invalid-key-ref" };
    }
  }
  if (present("timeoutMs")) {
    const raw = typeof input.timeoutMs === "string" && /^\d{1,7}$/.test(input.timeoutMs.trim()) ? Number(input.timeoutMs) : input.timeoutMs;
    if (!Number.isInteger(raw) || raw < MIN_CUSTOM_TIMEOUT_MS || raw > MAX_CUSTOM_TIMEOUT_MS) return { ok: false, reason: "invalid-timeout" };
    value.timeoutMs = raw;
  }
  return { ok: true, value };
}
