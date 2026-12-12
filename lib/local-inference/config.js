/**
 * lib/local-inference/config.js: normalisation and defaults of the `localInference` block.
 *
 * Without the block everything is off and has no effect (every `uses.*` is `off`).
 * Invalid single values throw a TypeError that names the config path; nothing is guessed
 * silently and no value of a credential is ever part of a message.
 */
import { isAbsolute } from "node:path";
import { CUSTOM_MODEL_RE, MAX_CUSTOM_TIMEOUT_MS, MIN_CUSTOM_TIMEOUT_MS } from "../decision/endpoint-policy.js";
import { normalizeProfile, resolveProfile } from "./profiles.js";
import { isLiteRtModelName, parseLiteRtModelName } from "./litert-model-name.js";
import { ENDPOINT_BACKENDS, isValidEndpointId, validateEndpointSettings } from "./endpoint-policy.js";

/** Purpose switch values: off, auto (external first, then local), gpu (external only), local (managed slots only). */
export const USE_MODES = Object.freeze(["off", "auto", "gpu", "local"]);
/**
 * The purposes the instance serves. mediaEmbedding and imageDescription (media space, spec v2 3.1) take every mode like the
 * others; they only matter once an administrator sets them. A normalised config carries `imageDescription` only when it is
 * configured, so a block without the new keys normalises exactly as before.
 */
export const USES = Object.freeze(["decision", "embeddingTarget", "mediaEmbedding", "imageDescription"]);
/** Media modalities of an embedding profile or endpoint. */
export const MEDIA_MODALITIES = Object.freeze(["image", "audio"]);
export const DECISION_WIRES = Object.freeze(["systemone", "chat"]);
export const MAX_ENDPOINTS = 8;
export const MAX_PROFILES = 4;
export const DEFAULT_CHAT_MODEL = "d1-2b";

/** Defaults of the probe block. */
export const PROBE_DEFAULTS = Object.freeze({
  intervalMs: 30_000, timeoutMs: 2_000, unhealthyAfter: 3, backoffMs: 5_000, maxBackoffMs: 300_000, returnAfter: 2, deepTtlMs: 600_000,
});
const PROBE_RANGES = {
  intervalMs: [1_000, 3_600_000], timeoutMs: [100, 60_000], unhealthyAfter: [1, 100], backoffMs: [100, 3_600_000],
  maxBackoffMs: [100, 86_400_000], returnAfter: [1, 100], deepTtlMs: [1_000, 86_400_000],
};
const SHA256_RE = /^[a-f0-9]{64}$/;
const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const fail = (path, message) => { throw new TypeError(`localInference${path ? `.${path}` : ""} ${message}`); };

function onlyKeys(value, allowed, path) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(path, `unknown key ${key}`);
}

function readInt(value, path, [min, max], fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) fail(path, `must be an integer of ${min} to ${max}`);
  return value;
}

function readBool(value, path, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(path, "must be a boolean");
  return value;
}

function normalizeUses(raw) {
  const uses = raw === undefined ? {} : raw;
  if (!isRecord(uses)) fail("uses", "must be an object");
  onlyKeys(uses, USES, "uses");
  const out = {};
  for (const use of USES) {
    // imageDescription is a new key: it appears in the result only when configured (off-parity with 7.26.2).
    if (use === "imageDescription" && uses[use] === undefined) continue;
    const mode = uses[use] ?? "off";
    if (!USE_MODES.includes(mode)) fail(`uses.${use}`, `must be one of ${USE_MODES.join(", ")}`);
    out[use] = mode;
  }
  return out;
}

function readHostHash(value, path) {
  if (value === undefined) return "";
  if (typeof value !== "string" || !SHA256_RE.test(value)) fail(path, "must be 64 hex characters");
  return value;
}

function readModalities(value, path) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MEDIA_MODALITIES.length
    || value.some(entry => !MEDIA_MODALITIES.includes(entry)) || new Set(value).size !== value.length) {
    fail(path, `must be a non-empty list of ${MEDIA_MODALITIES.join(", ")} without duplicates`);
  }
  return MEDIA_MODALITIES.filter(modality => value.includes(modality));
}

/** Whether a profile's model name carries a LiteRT-LM backend suffix (`<id>,cpu`). */
function hasLiteRtSuffix(model) {
  return (parseLiteRtModelName(model)?.suffix ?? "") !== "";
}

/**
 * endpoints[].mediaEmbedding: the endpoint serves the media embedding of a profile. The media egress acknowledgement is its own,
 * bound to the host hash; a text acknowledgement never covers media. By the owner's decision O-27 it also covers the request
 * texts the media arm sends to the host.
 */
function normalizeEndpointMedia(raw, path, profiles, endpointBackend) {
  if (!isRecord(raw)) fail(path, "must be an object");
  onlyKeys(raw, ["enabled", "profile", "model", "modalities", "acknowledgeMediaEgress", "acknowledgedMediaHostHash"], path);
  const profile = profiles.get(raw.profile);
  if (!profile) fail(`${path}.profile`, "names no embedding profile");
  if (!profile.media) fail(`${path}.profile`, "names a profile without a media block");
  const modalities = raw.modalities === undefined ? [...profile.media.modalities] : readModalities(raw.modalities, `${path}.modalities`);
  if (modalities.some(modality => !profile.media.modalities.includes(modality))) fail(`${path}.modalities`, "must be a subset of the profile's media modalities");
  let model = profile.model;
  const litertEndpoint = endpointBackend === "litert-lm";
  if (raw.model !== undefined) {
    const litert = litertEndpoint;
    if (typeof raw.model !== "string" || !(litert ? isLiteRtModelName(raw.model) : CUSTOM_MODEL_RE.test(raw.model.trim()))) fail(`${path}.model`, "is invalid");
    model = raw.model.trim();
  }
  // The comma suffix is LiteRT-LM's alone; another backend never gets the profile's suffixed default.
  if (!litertEndpoint && !CUSTOM_MODEL_RE.test(model)) fail(`${path}.model`, "carries a LiteRT-LM backend suffix; only an endpoint with backend litert-lm may serve it");
  // The backend changes the numerics: the endpoint's name must carry the same suffix as the profile's (which is in the identity).
  if ((parseLiteRtModelName(model)?.suffix ?? "") !== (parseLiteRtModelName(profile.model)?.suffix ?? "")) {
    fail(`${path}.model`, "must carry the same backend suffix as the profile's model");
  }
  return Object.freeze({
    enabled: readBool(raw.enabled, `${path}.enabled`, true),
    profile: profile.id,
    model,
    modalities: Object.freeze(modalities),
    acknowledgeMediaEgress: readBool(raw.acknowledgeMediaEgress, `${path}.acknowledgeMediaEgress`, false),
    acknowledgedMediaHostHash: readHostHash(raw.acknowledgedMediaHostHash, `${path}.acknowledgedMediaHostHash`),
  });
}

/** endpoints[].description: the endpoint may describe images (own egress acknowledgement per host hash, spec B-14). */
function normalizeEndpointDescription(raw, path) {
  if (!isRecord(raw)) fail(path, "must be an object");
  onlyKeys(raw, ["enabled", "model", "acknowledgeDescriptionEgress", "acknowledgedDescriptionHostHash"], path);
  let model = "";
  if (raw.model !== undefined) {
    if (typeof raw.model !== "string" || !CUSTOM_MODEL_RE.test(raw.model.trim())) fail(`${path}.model`, "is invalid");
    model = raw.model.trim();
  }
  return Object.freeze({
    enabled: readBool(raw.enabled, `${path}.enabled`, true),
    model,
    acknowledgeDescriptionEgress: readBool(raw.acknowledgeDescriptionEgress, `${path}.acknowledgeDescriptionEgress`, false),
    acknowledgedDescriptionHostHash: readHostHash(raw.acknowledgedDescriptionHostHash, `${path}.acknowledgedDescriptionHostHash`),
  });
}

function normalizeEndpoint(raw, index, profiles) {
  const path = `endpoints[${index}]`;
  if (!isRecord(raw)) fail(path, "must be an object");
  onlyKeys(raw, ["id", "label", "baseUrl", "backend", "enabled", "priority", "model", "apiKeyEnv", "apiKeyRef", "timeoutMs",
    "maxConcurrent", "embedding", "acknowledgeDataEgress", "acknowledgedHostHash", "mediaEmbedding", "description"], path);
  if (!isValidEndpointId(raw.id)) fail(`${path}.id`, "must match ^[a-z][a-z0-9-]{0,31}$ and not be \"local\"");
  const settings = validateEndpointSettings({
    baseUrl: raw.baseUrl, model: raw.model, apiKeyEnv: raw.apiKeyEnv, apiKeyRef: raw.apiKeyRef, timeoutMs: raw.timeoutMs,
  });
  if (!settings.ok) fail(`${path}`, `address or key settings refused (${settings.reason})`);
  let label = raw.id;
  if (raw.label !== undefined) {
    if (typeof raw.label !== "string" || !raw.label.trim() || raw.label.length > 64) fail(`${path}.label`, "must be a string of 1 to 64 characters");
    label = raw.label.trim();
  }
  const backend = raw.backend ?? "other";
  if (!ENDPOINT_BACKENDS.includes(backend)) fail(`${path}.backend`, `must be one of ${ENDPOINT_BACKENDS.join(", ")}`);
  const acknowledgeDataEgress = readBool(raw.acknowledgeDataEgress, `${path}.acknowledgeDataEgress`, false);
  let acknowledgedHostHash = "";
  if (raw.acknowledgedHostHash !== undefined) {
    if (typeof raw.acknowledgedHostHash !== "string" || !SHA256_RE.test(raw.acknowledgedHostHash)) fail(`${path}.acknowledgedHostHash`, "must be 64 hex characters");
    acknowledgedHostHash = raw.acknowledgedHostHash;
  }
  let embedding = null;
  if (raw.embedding !== undefined) {
    if (!isRecord(raw.embedding)) fail(`${path}.embedding`, "must be an object");
    onlyKeys(raw.embedding, ["profile", "model", "modelSha256"], `${path}.embedding`);
    const profile = profiles.get(raw.embedding.profile);
    if (!profile) fail(`${path}.embedding.profile`, "names no embedding profile");
    if (hasLiteRtSuffix(profile.model)) fail(`${path}.embedding.profile`, "names a profile with a LiteRT-LM backend suffix; text embedding keeps plain model names");
    const sha = typeof raw.embedding.modelSha256 === "string" ? raw.embedding.modelSha256.trim().toLowerCase() : "";
    if (sha !== profile.artifactSha256) fail(`${path}.embedding.modelSha256`, "must equal the profile's artifactSha256");
    let model = profile.model;
    if (raw.embedding.model !== undefined) {
      if (typeof raw.embedding.model !== "string" || !CUSTOM_MODEL_RE.test(raw.embedding.model.trim())) fail(`${path}.embedding.model`, "is invalid");
      model = raw.embedding.model.trim();
    }
    embedding = Object.freeze({ profile: profile.id, model, modelSha256: sha });
  }
  const mediaEmbedding = raw.mediaEmbedding === undefined ? undefined : normalizeEndpointMedia(raw.mediaEmbedding, `${path}.mediaEmbedding`, profiles, backend);
  const description = raw.description === undefined ? undefined : normalizeEndpointDescription(raw.description, `${path}.description`);
  return Object.freeze({
    id: raw.id,
    label,
    baseUrl: settings.value.baseUrl,
    backend,
    enabled: readBool(raw.enabled, `${path}.enabled`, true),
    priority: readInt(raw.priority, `${path}.priority`, [0, 1000], 100),
    model: settings.value.model ?? "",
    apiKeyEnv: settings.value.apiKeyEnv ?? "",
    apiKeyRef: settings.value.apiKeyRef ?? "",
    timeoutMs: readInt(raw.timeoutMs, `${path}.timeoutMs`, [MIN_CUSTOM_TIMEOUT_MS, MAX_CUSTOM_TIMEOUT_MS], 30_000),
    maxConcurrent: readInt(raw.maxConcurrent, `${path}.maxConcurrent`, [1, 16], 2),
    embedding,
    acknowledgeDataEgress,
    acknowledgedHostHash,
    // New keys appear only when configured, so an endpoint without them normalises exactly as before.
    ...(mediaEmbedding ? { mediaEmbedding } : {}),
    ...(description ? { description } : {}),
  });
}

/** Backends a `local` block may name. The media slot always runs litert-lm, the others llama-server (the runtime decides per slot). */
export const LOCAL_BACKENDS = Object.freeze(["llama-server", "litert-lm"]);

function readAbsolutePath(value, path) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value)
    || !isAbsolute(value) || value.split(/[\\/]/).includes("..")) fail(path, "must be an absolute path without control characters or `..`");
  return value;
}

/** `cpuList` as `taskset -c` takes it: numbers and ascending ranges, comma separated. Optional (decision O-8: OMP_NUM_THREADS limits LiteRT without it). */
function readCpuList(value, path) {
  if (value === undefined || value === null) return null;
  const items = typeof value === "string" && value.length <= 64 ? value.split(",") : [];
  const valid = items.length > 0 && items.every((item) => {
    const match = /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(item);
    return match && (match[2] === undefined || Number(match[2]) > Number(match[1]));
  });
  if (!valid) fail(path, "must be a CPU list like 8-11 or 0,2,4-5");
  return value;
}

function readModelName(value, path) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !CUSTOM_MODEL_RE.test(value)) fail(path, "is invalid");
  return value;
}

function normalizeLocal(raw, profiles) {
  const local = raw === undefined ? {} : raw;
  if (!isRecord(local)) fail("local", "must be an object");
  onlyKeys(local, ["backend", "threads", "slots", "litert"], "local");
  if (local.backend !== undefined && !LOCAL_BACKENDS.includes(local.backend)) fail("local.backend", `must be one of ${LOCAL_BACKENDS.join(", ")}`);
  const slots = local.slots === undefined ? {} : local.slots;
  if (!isRecord(slots)) fail("local.slots", "must be an object");
  onlyKeys(slots, ["chat", "embedding", "media", "vision"], "local.slots");
  const chat = slots.chat === undefined ? {} : slots.chat;
  const embedding = slots.embedding === undefined ? {} : slots.embedding;
  if (!isRecord(chat)) fail("local.slots.chat", "must be an object");
  if (!isRecord(embedding)) fail("local.slots.embedding", "must be an object");
  onlyKeys(chat, ["model", "run"], "local.slots.chat");
  onlyKeys(embedding, ["profile", "run"], "local.slots.embedding");
  const chatModel = chat.model ?? DEFAULT_CHAT_MODEL;
  if (typeof chatModel !== "string" || !CUSTOM_MODEL_RE.test(chatModel)) fail("local.slots.chat.model", "is invalid");
  let embeddingProfile = null;
  if (embedding.profile !== undefined && embedding.profile !== null) {
    if (!profiles.has(embedding.profile)) fail("local.slots.embedding.profile", "names no embedding profile");
    if (hasLiteRtSuffix(profiles.get(embedding.profile).model)) fail("local.slots.embedding.profile", "names a profile with a LiteRT-LM backend suffix; llama-server keeps plain model names");
    embeddingProfile = embedding.profile;
  }
  const embeddingRun = readBool(embedding.run, "local.slots.embedding.run", false);
  if (embeddingRun && !embeddingProfile) fail("local.slots.embedding.run", "needs a profile");

  // media (LiteRT-LM) and vision (llama-server with mmproj) are new: they appear in the result only when configured.
  let media;
  if (slots.media !== undefined) {
    if (!isRecord(slots.media)) fail("local.slots.media", "must be an object");
    onlyKeys(slots.media, ["model", "run"], "local.slots.media");
    const model = readModelName(slots.media.model, "local.slots.media.model");
    const run = readBool(slots.media.run, "local.slots.media.run", false);
    if (run && !model) fail("local.slots.media.run", "needs a model");
    media = Object.freeze({ model, run });
  }
  let vision;
  if (slots.vision !== undefined) {
    if (!isRecord(slots.vision)) fail("local.slots.vision", "must be an object");
    onlyKeys(slots.vision, ["model", "mmproj", "run"], "local.slots.vision");
    const model = readModelName(slots.vision.model, "local.slots.vision.model");
    const mmproj = readModelName(slots.vision.mmproj, "local.slots.vision.mmproj");
    const run = readBool(slots.vision.run, "local.slots.vision.run", false);
    if (run && !model) fail("local.slots.vision.run", "needs a model");
    vision = Object.freeze({ model, mmproj, run });
  }
  let litert;
  if (local.litert !== undefined) {
    if (!isRecord(local.litert)) fail("local.litert", "must be an object");
    onlyKeys(local.litert, ["python", "wheelDir", "cpuList"], "local.litert");
    litert = Object.freeze({
      python: readAbsolutePath(local.litert.python, "local.litert.python"),
      wheelDir: readAbsolutePath(local.litert.wheelDir, "local.litert.wheelDir"),
      cpuList: readCpuList(local.litert.cpuList, "local.litert.cpuList"),
    });
  }
  return Object.freeze({
    backend: local.backend ?? "llama-server",
    // undefined means "decide by slot": chat min(4, cores - 2), embedding 2 (the supervisor applies it).
    threads: readInt(local.threads, "local.threads", [1, 1024], undefined),
    slots: Object.freeze({
      chat: Object.freeze({ model: chatModel, run: readBool(chat.run, "local.slots.chat.run", false) }),
      embedding: Object.freeze({ profile: embeddingProfile, run: embeddingRun }),
      ...(media ? { media } : {}),
      ...(vision ? { vision } : {}),
    }),
    ...(litert ? { litert } : {}),
  });
}

function normalizeProbe(raw) {
  const probe = raw === undefined ? {} : raw;
  if (!isRecord(probe)) fail("probe", "must be an object");
  onlyKeys(probe, Object.keys(PROBE_DEFAULTS), "probe");
  const out = {};
  for (const [key, fallback] of Object.entries(PROBE_DEFAULTS)) out[key] = readInt(probe[key], `probe.${key}`, PROBE_RANGES[key], fallback);
  if (out.maxBackoffMs < out.backoffMs) fail("probe.maxBackoffMs", "must not be below backoffMs");
  return Object.freeze(out);
}

/**
 * Normalise the `localInference` block of the plugin config.
 * @param {unknown} raw The block as configured, or undefined.
 * @param {{embeddingProvider?: string}} [context] embeddingProvider is `embedding.provider`; with "local-inference"
 *   uses.embeddingTarget must not be off.
 * @returns {Readonly<{configured: boolean, uses: {decision: string, embeddingTarget: string, mediaEmbedding: string, imageDescription?: string},
 *   endpoints: ReadonlyArray<object>, embeddingProfiles: ReadonlyArray<object>, local: object,
 *   decision: {wire: "systemone"|"chat"}, probe: object}>} Frozen configuration. endpoints are ordered by priority, then by position.
 * @throws {TypeError} For any invalid value.
 */
export function normalizeLocalInferenceConfig(raw, { embeddingProvider } = {}) {
  const configured = raw !== undefined && raw !== null;
  if (configured && !isRecord(raw)) fail("", "must be an object");
  const block = configured ? raw : {};
  onlyKeys(block, ["uses", "endpoints", "embeddingProfiles", "local", "decision", "probe"], "");
  const uses = normalizeUses(block.uses);

  const rawProfiles = block.embeddingProfiles === undefined ? [] : block.embeddingProfiles;
  if (!Array.isArray(rawProfiles) || rawProfiles.length > MAX_PROFILES) fail("embeddingProfiles", `must be a list of at most ${MAX_PROFILES}`);
  const profileList = rawProfiles.map((profile, index) => normalizeProfile(profile, `localInference.embeddingProfiles[${index}]`));
  if (new Set(profileList.map(profile => profile.id)).size !== profileList.length) fail("embeddingProfiles", "ids must be unique");
  const lookup = { get: id => resolveProfile({ embeddingProfiles: profileList }, id), has: id => Boolean(resolveProfile({ embeddingProfiles: profileList }, id)) };

  const rawEndpoints = block.endpoints === undefined ? [] : block.endpoints;
  if (!Array.isArray(rawEndpoints) || rawEndpoints.length > MAX_ENDPOINTS) fail("endpoints", `must be a list of at most ${MAX_ENDPOINTS}`);
  const endpoints = rawEndpoints.map((endpoint, index) => normalizeEndpoint(endpoint, index, lookup));
  if (new Set(endpoints.map(endpoint => endpoint.id)).size !== endpoints.length) fail("endpoints", "ids must be unique");
  // Array.prototype.sort is stable: equal priorities keep their configured order.
  const ordered = [...endpoints].sort((a, b) => a.priority - b.priority);

  const decision = block.decision === undefined ? {} : block.decision;
  if (!isRecord(decision)) fail("decision", "must be an object");
  onlyKeys(decision, ["wire"], "decision");
  const wire = decision.wire ?? "systemone";
  if (!DECISION_WIRES.includes(wire)) fail("decision.wire", `must be one of ${DECISION_WIRES.join(", ")}`);

  if (embeddingProvider === "local-inference" && uses.embeddingTarget === "off") {
    fail("uses.embeddingTarget", "must not be off while embedding.provider is local-inference");
  }

  return Object.freeze({
    configured,
    uses: Object.freeze(uses),
    endpoints: Object.freeze(ordered),
    embeddingProfiles: Object.freeze(profileList),
    local: normalizeLocal(block.local, lookup),
    decision: Object.freeze({ wire }),
    probe: normalizeProbe(block.probe),
  });
}

/**
 * True when at least one purpose is switched on, i.e. when the instance may do anything in the background.
 * @param {{uses: Record<string, string>}} config Normalised config.
 * @returns {boolean}
 */
export function anyUseActive(config) {
  return Object.values(config?.uses ?? {}).some(mode => mode !== "off");
}
