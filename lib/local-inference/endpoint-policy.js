/**
 * lib/local-inference/endpoint-policy.js: the rules for an endpoint of the shared
 * inference instance. It adds no address policy of its own: URL, name resolution
 * and host hash come from lib/decision (checkDecisionUrl, createAddressGuard,
 * decisionHostHash, egressState).
 *
 * Stricter than the decision client (decision E-3): every endpoint needs a data
 * egress acknowledgement bound to its host hash, also inside a tailnet or a
 * private network, because memory texts (and later media) of private chats run
 * through the instance. Without it the endpoint is "blocked: egress-blocked"
 * and never chosen for any purpose.
 *
 * Nothing here logs, stores or returns a credential value.
 */
import { checkCustomEndpoint, createAddressGuard, validateCustomSettings, egressState, resolveAllAddresses } from "../decision/endpoint-policy.js";
import { checkDecisionUrl, decisionHostHash } from "../decision/url-policy.js";

/** Environment variable names that belong to another address and are never sent to an instance endpoint. */
export const FORBIDDEN_KEY_ENVS = Object.freeze([
  "TYPESAFE_API_KEY", "OPENAI_API_KEY", "COHERE_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
]);
const FORBIDDEN_SET = new Set(FORBIDDEN_KEY_ENVS);

/** Endpoint id rule; "local" is reserved for the managed slots. */
export const ENDPOINT_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
/** Backends an endpoint may declare. */
export const ENDPOINT_BACKENDS = Object.freeze(["llama-server", "litert-lm", "other"]);

const RESERVED_IDS = new Set(["local"]);

/**
 * Strip a trailing slash and a trailing /v1 path from a validated base URL.
 * @param {string} url Normalised URL text from checkDecisionUrl.
 * @returns {string} Base URL without trailing slashes or /v1.
 */
export function stripBaseUrl(url) {
  let text = String(url).replace(/\/+$/, "");
  if (text.endsWith("/v1")) text = text.slice(0, -3).replace(/\/+$/, "");
  return text;
}

/**
 * Validate the address and key settings of an endpoint (the address-related part of its config).
 * Wraps validateCustomSettings and adds the instance rules: /v1 is removed from the path and the
 * env-name blacklist is wider than the decision client's.
 * @param {{baseUrl?: unknown, model?: unknown, apiKeyEnv?: unknown, apiKeyRef?: unknown, timeoutMs?: unknown}} input
 * @returns {{ok: true, value: object, host: string, hostHash: string}|{ok: false, reason: string}}
 *   Reasons: the url-policy reasons, invalid-model, invalid-key-env, forbidden-key-env, invalid-key-ref, key-conflict, invalid-timeout.
 */
export function validateEndpointSettings(input = {}) {
  const checked = validateCustomSettings(input);
  // TYPESAFE_API_KEY is one entry of the wider list here: report it like the others.
  if (!checked.ok) return checked.reason === "typesafe-key" ? { ok: false, reason: "forbidden-key-env" } : checked;
  const value = { ...checked.value, baseUrl: stripBaseUrl(checked.value.baseUrl) };
  if (value.apiKeyEnv && FORBIDDEN_SET.has(value.apiKeyEnv.toUpperCase())) return { ok: false, reason: "forbidden-key-env" };
  const url = checkDecisionUrl(value.baseUrl);
  if (!url.ok) return url;
  return { ok: true, value, host: url.host, hostHash: decisionHostHash(url.host) };
}

/**
 * Validate an endpoint id.
 * @param {unknown} id Candidate id.
 * @returns {boolean} True for a usable, non-reserved id.
 */
export function isValidEndpointId(id) {
  return typeof id === "string" && ENDPOINT_ID_RE.test(id) && !RESERVED_IDS.has(id);
}

/**
 * Egress state of an endpoint. Private addresses are not exempt (decision E-3).
 * @param {{baseUrl: string, acknowledgeDataEgress?: boolean, acknowledgedHostHash?: string}} endpoint Normalised endpoint.
 * @returns {{host: string|null, hostHash: string|null, required: true, acknowledged: boolean}}
 */
export function endpointEgress(endpoint) {
  const url = checkDecisionUrl(endpoint?.baseUrl);
  if (!url.ok) return { host: null, hostHash: null, required: true, acknowledged: false };
  const state = egressState({ host: url.host, private: false, custom: endpoint });
  return { host: url.host, hostHash: state.hostHash, required: true, acknowledged: state.acknowledged };
}

/** What an endpoint may be used for. Each purpose has its own egress acknowledgement (a text one never covers media). */
export const EGRESS_PURPOSES = Object.freeze(["text", "media", "description"]);

/**
 * Which purposes of an endpoint are acknowledged for its current host (spec v2 3.1, 7.8). `text` is the data-egress
 * acknowledgement of the endpoint, `media` is endpoints[].mediaEmbedding (enabled, acknowledged, same host hash; by decision O-27 it
 * also covers the request texts of the media arm) and `description` is endpoints[].description. A host change breaks every
 * acknowledgement, because each is bound to the host hash.
 * @param {object} endpoint Normalised endpoint.
 * @returns {{text: boolean, media: boolean, description: boolean}}
 */
export function endpointAcknowledgements(endpoint) {
  const url = checkDecisionUrl(endpoint?.baseUrl);
  if (!url.ok) return { text: false, media: false, description: false };
  const hostHash = decisionHostHash(url.host);
  const media = endpoint.mediaEmbedding;
  const description = endpoint.description;
  return {
    text: endpointEgress(endpoint).acknowledged,
    media: Boolean(media?.enabled && media.acknowledgeMediaEgress === true && media.acknowledgedMediaHostHash === hostHash),
    description: Boolean(description?.enabled && description.acknowledgeDescriptionEgress === true
      && description.acknowledgedDescriptionHostHash === hostHash),
  };
}

/**
 * Static admission of an endpoint (no network): address rule and egress acknowledgement.
 * @param {{baseUrl: string, acknowledgeDataEgress?: boolean, acknowledgedHostHash?: string}} endpoint Normalised endpoint.
 * @param {"text"|"media"|"description"} [purpose] Which acknowledgement is required. Default text, as before.
 * @returns {{ok: true, host: string, hostname: string, hostHash: string, plainHttp: boolean, private: boolean}
 *   |{ok: false, code: "url-policy"|"egress-blocked", host?: string, hostHash?: string}}
 */
export function admitEndpoint(endpoint, purpose = "text") {
  const url = checkDecisionUrl(endpoint?.baseUrl);
  if (!url.ok) return { ok: false, code: "url-policy" };
  const egress = endpointEgress(endpoint);
  const acknowledged = purpose === "text" ? egress.acknowledged : endpointAcknowledgements(endpoint)[purpose] === true;
  if (!acknowledged) return { ok: false, code: "egress-blocked", host: url.host, hostHash: egress.hostHash };
  return { ok: true, host: url.host, hostname: url.hostname, hostHash: egress.hostHash, plainHttp: url.plainHttp, private: url.private };
}

/**
 * Create the connection-time guard of the instance: static admission plus the address rule
 * applied to every address the host name resolves to (cached briefly).
 * @param {{resolveHost?: (hostname: string) => Promise<string[]>, clock?: () => number}} [options]
 * @returns {{authorize: (endpoint: object, signal?: AbortSignal, purpose?: "text"|"media"|"description") => Promise<{ok: true, host: string, hostHash: string}
 *   |{ok: false, code: "url-policy"|"egress-blocked"|"dns"|"aborted"}>, forget: () => void}}
 */
export function createEndpointGuard({ resolveHost = resolveAllAddresses, clock = Date.now } = {}) {
  const guard = createAddressGuard({ resolveHost, clock });
  return {
    async authorize(endpoint, signal, purpose = "text") {
      const admitted = admitEndpoint(endpoint, purpose);
      if (!admitted.ok) return admitted;
      try {
        if (!(await guard.allowed({ hostname: admitted.hostname, plainHttp: admitted.plainHttp }, signal))) return { ok: false, code: "url-policy" };
      } catch {
        // The resolver error is intentionally not carried: names and resolver output stay out of codes.
        return { ok: false, code: signal?.aborted ? "aborted" : "dns" };
      }
      return { ok: true, host: admitted.host, hostHash: admitted.hostHash };
    },
    forget: () => guard.forget(),
  };
}

/**
 * Add-time check of an endpoint address: the settings rules plus the addresses the host name resolves to
 * (checkCustomEndpoint). A name that does not resolve is accepted with the warning dns-unresolved; a name
 * that resolves to a forbidden address (or a public one for plain http) is refused with resolved-address.
 * @param {{baseUrl?: unknown, model?: unknown, apiKeyEnv?: unknown, apiKeyRef?: unknown, timeoutMs?: unknown}} input Endpoint settings.
 * @param {{resolveHost?: (hostname: string) => Promise<string[]>, signal?: AbortSignal}} [options]
 * @returns {Promise<{ok: true, value: object, host: string, hostHash: string, private: boolean, plainHttp: boolean, warnings: string[]}
 *   |{ok: false, reason: string}>}
 */
export async function checkEndpointAtAdd(input, options = {}) {
  const settings = validateEndpointSettings(input);
  if (!settings.ok) return settings;
  const checked = await checkCustomEndpoint(settings.value.baseUrl, options);
  if (!checked.ok) return checked;
  return { ok: true, value: settings.value, host: settings.host, hostHash: settings.hostHash, private: checked.private, plainHttp: checked.plainHttp, warnings: checked.warnings };
}
