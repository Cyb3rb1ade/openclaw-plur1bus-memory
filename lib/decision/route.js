/**
 * lib/decision/route.js: which transport answers a decision question.
 *
 * Extracted from lib/reminder-decider.js. Routes are typesafe, custom, local
 * and off. The order of "auto" is: a TypeSafe credential, a prepared local
 * model, a configured custom address, off.
 */
import { resolveJevApiKey } from "../jev-chunk-decider.js";
import { normalizeDecisionConfig } from "./config.js";

/**
 * TypeSafe credential for the typesafe route.
 * @param {{typesafe?: {apiKey?: string, apiKeyEnv?: string}}} normalized Result of normalizeDecisionConfig.
 * @param {Record<string, string|undefined>} [env] Environment.
 * @returns {string} Credential, or an empty string.
 */
export function typesafeCredential(normalized, env = process.env) {
  return resolveJevApiKey(normalized?.typesafe ?? {}, env);
}

/**
 * Resolve the active route.
 * @param {ReturnType<typeof normalizeDecisionConfig>} normalized Normalised configuration.
 * @param {boolean} [localReady] Whether a managed local model is prepared.
 * @param {Record<string, string|undefined>} [env] Environment.
 * @returns {"typesafe"|"custom"|"local"|"off"} Route.
 */
export function resolveDecisionRoute(normalized, localReady = false, env = process.env) {
  const hasAddress = Boolean(normalized.custom?.baseUrl);
  switch (normalized.provider) {
    case "local": return "local";
    case "off": return "off";
    case "jev": return "typesafe";
    case "custom": return hasAddress ? "custom" : "off";
    default:
      if (typesafeCredential(normalized, env)) return "typesafe";
      if (localReady) return "local";
      return hasAddress ? "custom" : "off";
  }
}

/**
 * Route for a plugin configuration.
 * @param {object} cfg Plugin configuration (decisionModel and reminders).
 * @param {boolean} [localReady] Whether a managed local model is prepared.
 * @param {Record<string, string|undefined>} [env] Environment.
 * @returns {"typesafe"|"custom"|"local"|"off"} Route.
 */
export function decisionRouteForConfig(cfg, localReady = false, env = process.env) {
  return resolveDecisionRoute(normalizeDecisionConfig(cfg), localReady, env);
}

/**
 * Build the System One endpoint for a base URL.
 * @param {string} baseUrl HTTP(S) address without credentials.
 * @returns {string} Address ending in /v1/systemone.
 * @throws {TypeError} When the address is not an http(s) URL or carries credentials.
 */
export function systemOneEndpoint(baseUrl) {
  const url = typeof baseUrl === "string" && /^https?:\/\//.test(baseUrl) ? URL.parse(baseUrl) : null;
  if (!url || url.username || url.password) {
    throw new TypeError("Invalid reminder Decision endpoint");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/v1/systemone") ? path : path + "/v1/systemone";
  return url.href;
}
