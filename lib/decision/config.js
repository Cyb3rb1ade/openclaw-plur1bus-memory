/**
 * lib/decision/config.js: one reading of the decision-model settings.
 *
 * decisionModel.* is the current form. reminders.decider and reminders.jev.*
 * (baseUrl, apiKey, apiKeyEnv, model, timeoutMs) remain valid and are read as
 * a decisionModel when decisionModel.provider is unset. A set decisionModel
 * wins as a whole; nothing is written back to the configuration.
 */

/** Providers a decisionModel.provider value may name. */
export const DECISION_PROVIDERS = Object.freeze(["auto", "jev", "local", "custom", "off"]);

const text = value => (typeof value === "string" && value.trim() ? value.trim() : "");
const timeout = value => (Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : undefined);

function readCustom(raw, legacy) {
  const baseUrl = raw && typeof raw === "object" ? text(raw.baseUrl) : "";
  if (!baseUrl) return null;
  return {
    baseUrl, legacy,
    model: text(raw.model),
    // A plaintext key exists only in the legacy block; decisionModel.custom
    // names an environment variable or a host secret instead.
    apiKey: legacy && typeof raw.apiKey === "string" ? raw.apiKey.trim() : "",
    apiKeyEnv: text(raw.apiKeyEnv),
    apiKeyRef: legacy ? "" : text(raw.apiKeyRef),
    timeoutMs: timeout(raw.timeoutMs),
    acknowledgeDataEgress: !legacy && raw.acknowledgeDataEgress === true,
    acknowledgedHostHash: !legacy ? text(raw.acknowledgedHostHash) : "",
  };
}

/**
 * Normalise the decision-model configuration.
 * @param {{decisionModel?: object, reminders?: object}} [cfg] Plugin configuration.
 * @returns {{provider: "auto"|"jev"|"local"|"custom"|"off", source: "decisionModel"|"reminders"|"default",
 *   custom: object|null, typesafe: {apiKey?: string, apiKeyEnv?: string},
 *   egress: {acknowledged: boolean, hostHash: string, typesafeRevoked: boolean}}}
 *   typesafe holds the credential source for the TypeSafe route; a credential
 *   configured next to a custom address is never part of it.
 */
export function normalizeDecisionConfig(cfg = {}) {
  const model = cfg?.decisionModel && typeof cfg.decisionModel === "object" ? cfg.decisionModel : {};
  const reminders = cfg?.reminders && typeof cfg.reminders === "object" ? cfg.reminders : {};
  const jev = reminders.jev && typeof reminders.jev === "object" ? reminders.jev : {};
  const typesafe = text(jev.baseUrl) ? {} : { apiKey: jev.apiKey, apiKeyEnv: jev.apiKeyEnv };
  const named = model.provider === "typesafe" ? "jev" : model.provider;
  const egress = { acknowledged: model.acknowledgeDataEgress === true, hostHash: text(model.acknowledgedHostHash),
    typesafeRevoked: model.typesafeEgressRevoked === true };

  if (DECISION_PROVIDERS.includes(named)) {
    return { provider: named, source: "decisionModel", custom: readCustom(model.custom, false), typesafe, egress };
  }
  // decisionModel.custom with an address still beats the legacy address, but
  // the provider choice stays with the legacy setting.
  const newCustom = readCustom(model.custom, false);
  const custom = newCustom?.baseUrl ? newCustom : readCustom(jev, true);
  const decider = reminders.decider;
  let provider = "auto";
  if (decider === "local") provider = "local";
  else if (decider === "parser") provider = "off";
  else if (decider === "typesafe") provider = "jev";
  else if (decider === "jev") provider = custom?.baseUrl ? "custom" : "jev";
  const source = newCustom?.baseUrl ? "decisionModel" : typeof decider === "string" ? "reminders" : "default";
  return { provider, source, custom, typesafe, egress };
}

/**
 * The plugin configuration with the live decision settings of the controller laid over it.
 * The controller keeps reminders and decisionModel itself, because a write that does not
 * restart the gateway does not refresh the host's configuration.
 * @param {object} cfg Plugin configuration.
 * @param {{reminders?: object, decisionModel?: object}|null|undefined} runtime Result of the controller's forCapture().
 * @returns {object} cfg itself without a runtime, else a copy.
 */
export function withLiveDecisionConfig(cfg, runtime) {
  if (!runtime) return cfg;
  return { ...cfg, reminders: runtime.reminders, ...("decisionModel" in runtime ? { decisionModel: runtime.decisionModel } : {}) };
}
