/**
 * lib/local-inference/artifacts.js: what the managed local slots may install.
 *
 * Chat models and the llama.cpp runtime are the pins of the local Decision model
 * (`lib/local-decision/artifacts.js`); nothing is added or invented here. Besides those the catalog holds the media-space
 * models (7.27.0): one text embedding GGUF, the vision model with its projector and the LiteRT-LM files, each with commit
 * revision and SHA-256. An embedding model that is not in the catalog is filled only from a file the administrator names
 * together with its SHA-256 (`install --file`).
 */
import { LOCAL_DECISION_MODELS, localDecisionModel, runtimeArtifact } from "../local-decision/artifacts.js";

/** Directory below the state root that holds the installed slot models. */
export const INSTANCE_DIR = "_local-inference";
/** Directory of the local Decision model; its downloads are adopted after a hash check. */
export const DECISION_DIR = "_local-decision";

const HF_BASE = "https://huggingface.co/";

function pinned(id, model, repo, revision, file, size, sha256, extra) {
  // Downloads always name the commit (resolve/<revision>/<file>), never a moving branch such as main.
  return Object.freeze({ id, model, repo, revision, file, size, sha256, ...extra, url: `${HF_BASE}${repo}/resolve/${revision}/${file}` });
}

/**
 * Pinned embedding GGUF downloads (text only, another space than the 3072-d text space). The Gemma terms of use need an explicit
 * acknowledgement before download or use (`licenseAcknowledgement`); the installer enforces it with the existing licence mechanism.
 */
export const EMBEDDING_MODELS = Object.freeze({
  "embeddinggemma-300m-q4_0": pinned("embeddinggemma-300m-q4_0", "EmbeddingGemma 300M (QAT Q4_0)", "ggml-org/embeddinggemma-300M-qat-q4_0-GGUF",
    "8dd0ca2a66a8f14470acb0e2a71f801afbc5fb73", "embeddinggemma-300M-qat-Q4_0.gguf", 277852192,
    "50d28e22432a148f6f8a86eab3700f92add5d1f54baf7790675a2a4dadbccf26",
    { license: "gemma", licenseAcknowledgement: true, commercialUse: true, licenseUrl: "https://ai.google.dev/gemma/terms", dimensions: 768 }),
});

/**
 * Pinned vision model of the `vision` slot: the GGUF and its multimodal projector (llama-server `--mmproj`). Apache-2.0.
 * Each entry is one file; a slot names the model and the projector separately.
 */
export const VISION_MODELS = Object.freeze({
  "gemma4-e2b-q4_0": pinned("gemma4-e2b-q4_0", "Gemma 4 E2B (Q4_0)", "ggml-org/gemma-4-E2B-it-GGUF", "2a8538c2e2d4687953a86c422c7c623cfd022880",
    "gemma-4-E2B-it-Q4_0.gguf", 2841481184, "8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52",
    { license: "Apache-2.0", commercialUse: true, kind: "model" }),
  "gemma4-e2b-mmproj-q8_0": pinned("gemma4-e2b-mmproj-q8_0", "Gemma 4 E2B mmproj (Q8_0)", "ggml-org/gemma-4-E2B-it-GGUF",
    "2a8538c2e2d4687953a86c422c7c623cfd022880", "mmproj-gemma-4-E2B-it-Q8_0.gguf", 557368096,
    "042cc2561806cd3b5cb5efb25cab76911e3100c43cc09d854904f921924b1429", { license: "Apache-2.0", commercialUse: true, kind: "mmproj" }),
});

/**
 * Pinned `.litertlm` files for the managed LiteRT-LM slot. `alias` is the name `litert-lm import` stores the file under;
 * `requestModel` is the model name the OpenAI-compatible server expects (`<alias>,cpu`). Apache-2.0.
 */
export const LITERT_MODELS = Object.freeze({
  "embeddinggemma2-litertlm": pinned("embeddinggemma2-litertlm", "EmbeddingGemma 2 740M (LiteRT-LM)", "litert-community/embeddinggemma-2-740m-litert-lm",
    "8e39b14c46793eb93dbcda2aa21c6c7bf9779689", "embeddinggemma-2-740m.litertlm", 484622336,
    "e7a8a2204b91e0f96e92960e84a09a89212e1633dcb7575a9bf3378b4df77f4c",
    { license: "Apache-2.0", commercialUse: true, alias: "embeddinggemma2", requestModel: "embeddinggemma2,cpu", purpose: "embedding" }),
  "gemma4-e2b-litertlm": pinned("gemma4-e2b-litertlm", "Gemma 4 E2B (LiteRT-LM)", "litert-community/gemma-4-E2B-it-litert-lm",
    "b195f9cce7ee203dba06292ca739576276371861", "gemma-4-E2B-it.litertlm", 2588147712,
    "181938105e0eefd105961417e8da75903eacda102c4fce9ce90f50b97139a63c",
    { license: "Apache-2.0", commercialUse: true, alias: "gemma4-e2b", requestModel: "gemma4-e2b,cpu", purpose: "chat" }),
});

const lookup = (table, id) => (typeof id === "string" && Object.hasOwn(table, id) ? table[id] : null);

/**
 * Resolve a pinned vision slot file (the model or its projector).
 * @param {string} id Catalog id.
 * @returns {object|null} The pinned file, or null.
 */
export function visionCatalogModel(id) {
  return lookup(VISION_MODELS, id);
}

/**
 * Resolve a pinned LiteRT-LM model.
 * @param {string} id Catalog id.
 * @returns {object|null} The pinned model, or null.
 */
export function litertCatalogModel(id) {
  return lookup(LITERT_MODELS, id);
}

/**
 * Find the pinned embedding download that a profile's artifact hash names.
 * @param {string} sha256 The profile's `artifactSha256`.
 * @returns {object|null} The pinned model, or null (the slot is then filled only from an administrator's own file).
 */
export function embeddingCatalogBySha(sha256) {
  return Object.values(EMBEDDING_MODELS).find(entry => entry.sha256 === sha256) ?? null;
}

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
 * @returns {object|null} The pinned model, or null.
 */
export function embeddingCatalogModel(id) {
  return lookup(EMBEDDING_MODELS, id);
}

/** The pinned llama.cpp runtime for this host (b12971), or null where none exists. */
export { runtimeArtifact };
