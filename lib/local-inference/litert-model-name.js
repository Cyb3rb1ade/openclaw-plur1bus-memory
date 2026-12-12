/**
 * lib/local-inference/litert-model-name.js: the model name of a LiteRT-LM server.
 *
 * LiteRT-LM reads the `model` parameter as "<model-id>[,<backend>[,<max-tokens>]]" and lists only the id on /v1/models.
 * Without a backend the server takes the default of the model's metadata, which can be a GPU the host does not have.
 * This is the only place where a comma is allowed in a model name: exactly ",cpu", ",gpu" or ",npu", optionally followed by
 * ",<positive integer>". Decision, text embedding and llama-server names keep CUSTOM_MODEL_RE and never accept it.
 */
import { CUSTOM_MODEL_RE } from "../decision/endpoint-policy.js";

/** Backends LiteRT-LM names in the model parameter. */
export const LITERT_BACKENDS = Object.freeze(["cpu", "gpu", "npu"]);
const SUFFIX_RE = /^,(cpu|gpu|npu)(?:,([1-9][0-9]{0,8}))?$/;

/**
 * Split a LiteRT-LM model name into its id and backend suffix.
 * @param {unknown} name Model name as configured or sent.
 * @returns {{id: string, suffix: string, backend: string|null, maxTokens: number|null}|null} null when the name is not valid
 *   (a comma anywhere but in a valid suffix, a bad id, a backend other than cpu/gpu/npu, a non-positive or non-integer count).
 */
export function parseLiteRtModelName(name) {
  if (typeof name !== "string") return null;
  const text = name.trim();
  const comma = text.indexOf(",");
  const id = comma < 0 ? text : text.slice(0, comma);
  const suffix = comma < 0 ? "" : text.slice(comma);
  if (!CUSTOM_MODEL_RE.test(id)) return null;
  if (!suffix) return { id, suffix: "", backend: null, maxTokens: null };
  const match = SUFFIX_RE.exec(suffix);
  if (!match) return null;
  return { id, suffix, backend: match[1], maxTokens: match[2] ? Number(match[2]) : null };
}

/**
 * Check a LiteRT-LM model name.
 * @param {unknown} name Model name.
 * @returns {boolean} True for "<id>" and "<id>,<cpu|gpu|npu>[,<n>]".
 */
export function isLiteRtModelName(name) {
  return parseLiteRtModelName(name) !== null;
}

/**
 * Model id without the backend suffix, for comparisons with /v1/models.
 * @param {unknown} name Model name.
 * @returns {string} The id; the trimmed input when it has no valid suffix.
 */
export function liteRtModelId(name) {
  const parsed = parseLiteRtModelName(name);
  return parsed ? parsed.id : (typeof name === "string" ? name.trim() : "");
}

/**
 * Model name a managed media slot sends: the profile's own name when it already carries a backend, else the profile's id with
 * the suffix of the slot's catalog name (the managed slot runs on the CPU).
 * @param {string} profileModel Profile model name.
 * @param {string} [slotModel] Catalog request name of the slot, e.g. "embeddinggemma2,cpu".
 * @returns {string} Name for the request body.
 */
export function managedMediaRequestName(profileModel, slotModel) {
  const profile = parseLiteRtModelName(profileModel);
  if (!profile || profile.suffix) return profileModel;
  const slot = parseLiteRtModelName(slotModel);
  return slot?.suffix ? `${profile.id}${slot.suffix}` : profileModel;
}
