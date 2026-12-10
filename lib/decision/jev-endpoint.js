/**
 * lib/decision/jev-endpoint.js: the TypeSafe (Jev) endpoint, its default model
 * and the credential resolver. A leaf module without imports, so the decision
 * client and the uses that call it (chunk decider, reminder decider) can import
 * it without a cycle. lib/jev-chunk-decider.js re-exports all three.
 */

export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_DEFAULT_MODEL = "jev-latest";

/**
 * Resolve the explicit Jev credential before its environment fallback.
 * @param {object} [config] Block with apiKey and apiKeyEnv (for example captureChunkingJev).
 * @param {object} [env] Runtime environment.
 * @returns {string} Credential for the request, or an empty string.
 */
export function resolveJevApiKey(config = {}, env = {}) {
  const explicit = typeof config?.apiKey === "string" ? config.apiKey.trim() : "";
  if (explicit) return explicit;
  const name = typeof config?.apiKeyEnv === "string" && config.apiKeyEnv.trim()
    ? config.apiKeyEnv.trim()
    : "TYPESAFE_API_KEY";
  return typeof env?.[name] === "string" ? env[name].trim() : "";
}
