/**
 * lib/local-inference/artifacts.js: what the managed local slots may install.
 *
 * Chat models and the llama.cpp runtime are the pins of the local Decision model
 * (`lib/local-decision/artifacts.js`); nothing is added or invented here. The embedding catalog is
 * empty on purpose: no GGUF embedding model has a pin in this repository, so an embedding slot is
 * filled only from a file the administrator names together with its SHA-256 (`install --file`).
 */
import { LOCAL_DECISION_MODELS, localDecisionModel, runtimeArtifact } from "../local-decision/artifacts.js";

/** Directory below the state root that holds the installed slot models. */
export const INSTANCE_DIR = "_local-inference";
/** Directory of the local Decision model; its downloads are adopted after a hash check. */
export const DECISION_DIR = "_local-decision";

/** Pinned embedding GGUF downloads. Empty: there is no pin (artifact_not_pinned). */
export const EMBEDDING_MODELS = Object.freeze({});

/**
 * Resolve a chat slot model against the pinned catalog.
 * @param {string} id Model id (d1-2b, kev-4b).
 * @returns {object|null} The pinned model, or null.
 */
export function chatModel(id) {
  return localDecisionModel(id);
}

/** @returns {object[]} The chat models the slot can install. */
export function chatModels() {
  return Object.values(LOCAL_DECISION_MODELS);
}

/**
 * Resolve a pinned embedding download.
 * @param {string} id Catalog id.
 * @returns {object|null} The pinned model, or null (always null while the catalog is empty).
 */
export function embeddingCatalogModel(id) {
  return typeof id === "string" && Object.hasOwn(EMBEDDING_MODELS, id) ? EMBEDDING_MODELS[id] : null;
}

/** The pinned llama.cpp runtime for this host (b12971), or null where none exists. */
export { runtimeArtifact };
