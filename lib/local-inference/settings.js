/**
 * lib/local-inference/settings.js: pure edits of the `localInference` configuration block.
 *
 * Every function takes the current raw block (or undefined) and returns the next one without
 * touching the input, as `{ok: true, next, ...}` or `{ok: false, reason}`. The callers (the
 * Gateway controller behind the CLI and the admin dashboard action) write `next` to the config
 * file and keep it in memory. Nothing here accepts a credential value: only the name of an
 * environment variable or a host secret reference.
 *
 * Reasons: the url-policy reasons of checkCustomEndpoint (invalid-url, scheme, credentials,
 * forbidden-address, http-public) and of validateEndpointSettings (invalid-model, invalid-key-env,
 * forbidden-key-env, invalid-key-ref, key-conflict, invalid-timeout), plus endpoint_exists,
 * endpoint_unknown, profile_exists, profile_unknown, instance_in_use, denied_value and reserved.
 * A rejected next block carries `detail`, the validation message (config paths only, never values).
 */
import { checkDecisionUrl, decisionHostHash } from "../decision/url-policy.js";
import { litertCatalogModel } from "./artifacts.js";
import { MAX_ENDPOINTS, MAX_PROFILES, normalizeLocalInferenceConfig, USE_MODES, USES } from "./config.js";
import { isValidEndpointId, validateEndpointSettings } from "./endpoint-policy.js";
import { normalizeProfile } from "./profiles.js";

const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const present = value => value !== undefined && value !== null && String(value).trim() !== "";

/** The managed media slot uses the first media profile matching its pinned artifact. */
export function localMediaProfile(config) {
  const model = litertCatalogModel(config.local?.slots?.media?.model?.trim());
  if (model?.purpose !== "embedding") return null;
  return config.embeddingProfiles.find(profile => profile.media && profile.artifactSha256?.trim().toLowerCase() === model.sha256) ?? null;
}

function blockOf(current) {
  const base = isRecord(current) ? current : {};
  return {
    ...base,
    endpoints: Array.isArray(base.endpoints) ? base.endpoints.map(endpoint => ({ ...endpoint })) : [],
    embeddingProfiles: Array.isArray(base.embeddingProfiles) ? base.embeddingProfiles.map(profile => ({ ...profile })) : [],
  };
}

/** Run the full normaliser over the next block so no edit can store a config the plugin would reject. */
function accept(next, extra = {}, context = {}) {
  try {
    normalizeLocalInferenceConfig(next, context);
  } catch (error) {
    return { ok: false, reason: "denied_value", detail: error?.message ?? "invalid" };
  }
  return { ok: true, next, ...extra };
}

/**
 * Add an endpoint.
 * @param {object|undefined} current Current localInference block.
 * @param {object} input {id, baseUrl, label?, backend?, priority?, model?, apiKeyEnv?|apiKeyRef?, timeoutMs?, maxConcurrent?,
 *   enabled?, embeddingProfile?, embeddingModel?, modelSha256?}.
 * @param {{acknowledgeEgress?: boolean, embeddingProvider?: string}} [options] acknowledgeEgress binds the acknowledgement to the new host.
 * @returns {{ok: true, next: object, host: string, hostHash: string}|{ok: false, reason: string, detail?: string}}
 */
export function withEndpoint(current, input = {}, { acknowledgeEgress = false, embeddingProvider } = {}) {
  if (input.id === "local") return { ok: false, reason: "reserved" };
  if (!isValidEndpointId(input.id)) return { ok: false, reason: "denied_value", detail: "invalid endpoint id" };
  const block = blockOf(current);
  if (block.endpoints.some(endpoint => endpoint.id === input.id)) return { ok: false, reason: "endpoint_exists" };
  if (block.endpoints.length >= MAX_ENDPOINTS) return { ok: false, reason: "denied_value", detail: `at most ${MAX_ENDPOINTS} endpoints` };
  const checked = validateEndpointSettings(input);
  if (!checked.ok) return checked;
  const endpoint = { id: input.id, ...checked.value };
  if (present(input.label)) endpoint.label = String(input.label).trim();
  if (present(input.backend)) endpoint.backend = String(input.backend);
  if (input.priority !== undefined) endpoint.priority = input.priority;
  if (input.maxConcurrent !== undefined) endpoint.maxConcurrent = input.maxConcurrent;
  if (input.enabled !== undefined) endpoint.enabled = input.enabled;
  if (present(input.embeddingProfile)) {
    endpoint.embedding = { profile: String(input.embeddingProfile), modelSha256: String(input.modelSha256 ?? "") };
    if (present(input.embeddingModel)) endpoint.embedding.model = String(input.embeddingModel);
  }
  if (acknowledgeEgress) {
    endpoint.acknowledgeDataEgress = true;
    endpoint.acknowledgedHostHash = checked.hostHash;
  }
  block.endpoints.push(endpoint);
  return accept(block, { host: checked.host, hostHash: checked.hostHash }, { embeddingProvider });
}

const UPDATABLE = ["label", "priority", "enabled", "model", "timeoutMs", "maxConcurrent"];

/**
 * Change an endpoint's label, priority, enabled flag, model, timeout, concurrency or key source.
 * The address cannot change: remove and add again, so the egress acknowledgement stays bound to one host.
 * @param {object|undefined} current Current localInference block.
 * @param {string} id Endpoint id.
 * @param {{label?: string, priority?: number, enabled?: boolean, model?: string, timeoutMs?: number, maxConcurrent?: number,
 *   key?: {apiKeyEnv?: string, apiKeyRef?: string}|null}} patch `key: null` clears the key source.
 * @param {{embeddingProvider?: string}} [options]
 * @returns {{ok: true, next: object}|{ok: false, reason: string, detail?: string}}
 */
export function updateEndpoint(current, id, patch = {}, { embeddingProvider } = {}) {
  const block = blockOf(current);
  const index = block.endpoints.findIndex(endpoint => endpoint.id === id);
  if (index < 0) return { ok: false, reason: "endpoint_unknown" };
  const endpoint = { ...block.endpoints[index] };
  for (const field of UPDATABLE) {
    if (patch[field] === undefined) continue;
    if (field === "model" && patch.model === "") delete endpoint.model;
    else endpoint[field] = patch[field];
  }
  if (patch.key !== undefined) {
    delete endpoint.apiKeyEnv;
    delete endpoint.apiKeyRef;
    if (patch.key !== null) {
      const checked = validateEndpointSettings({ baseUrl: endpoint.baseUrl, apiKeyEnv: patch.key.apiKeyEnv, apiKeyRef: patch.key.apiKeyRef });
      if (!checked.ok) return checked;
      if (!checked.value.apiKeyEnv && !checked.value.apiKeyRef) return { ok: false, reason: "denied_value", detail: "key names no source" };
      if (checked.value.apiKeyEnv) endpoint.apiKeyEnv = checked.value.apiKeyEnv;
      if (checked.value.apiKeyRef) endpoint.apiKeyRef = checked.value.apiKeyRef;
    }
  }
  block.endpoints[index] = endpoint;
  return accept(block, {}, { embeddingProvider });
}

/**
 * Remove an endpoint.
 * @param {object|undefined} current Current localInference block.
 * @param {string} id Endpoint id.
 * @returns {{ok: true, next: object}|{ok: false, reason: "endpoint_unknown"}}
 */
export function withoutEndpoint(current, id) {
  const block = blockOf(current);
  if (!block.endpoints.some(endpoint => endpoint.id === id)) return { ok: false, reason: "endpoint_unknown" };
  block.endpoints = block.endpoints.filter(endpoint => endpoint.id !== id);
  return { ok: true, next: block };
}

/**
 * Bind or revoke the data-egress acknowledgement of one endpoint (bound to its host hash).
 * @param {object|undefined} current Current localInference block.
 * @param {string} id Endpoint id.
 * @param {boolean} on True to acknowledge, false to revoke.
 * @returns {{ok: true, next: object, host: string, hostHash: string}|{ok: false, reason: string}}
 */
export function withEndpointEgress(current, id, on) {
  const block = blockOf(current);
  const index = block.endpoints.findIndex(endpoint => endpoint.id === id);
  if (index < 0) return { ok: false, reason: "endpoint_unknown" };
  const url = checkDecisionUrl(block.endpoints[index].baseUrl);
  if (!url.ok) return { ok: false, reason: url.reason };
  const { acknowledgeDataEgress: _a, acknowledgedHostHash: _h, ...rest } = block.endpoints[index];
  const hostHash = decisionHostHash(url.host);
  block.endpoints[index] = on ? { ...rest, acknowledgeDataEgress: true, acknowledgedHostHash: hostHash } : rest;
  return { ok: true, next: block, host: url.host, hostHash };
}

/**
 * Add an embedding profile defined by the administrator.
 * @param {object|undefined} current Current localInference block.
 * @param {object} profile Profile as for normalizeProfile.
 * @returns {{ok: true, next: object}|{ok: false, reason: string, detail?: string}}
 */
export function withProfile(current, profile, { embeddingProvider } = {}) {
  const block = blockOf(current);
  if (block.embeddingProfiles.length >= MAX_PROFILES) return { ok: false, reason: "denied_value", detail: `at most ${MAX_PROFILES} profiles` };
  let normalized;
  try {
    normalized = normalizeProfile(profile, "profile");
  } catch (error) {
    return { ok: false, reason: "denied_value", detail: error?.message ?? "invalid" };
  }
  if (block.embeddingProfiles.some(entry => entry.id === normalized.id)) return { ok: false, reason: "profile_exists" };
  const { canary, ...rest } = profile;
  block.embeddingProfiles.push({ ...rest, ...(canary ? { canary } : {}) });
  return accept(block, {}, { embeddingProvider });
}

/**
 * Remove an embedding profile. Refused while an endpoint, the embedding slot or the embedding provider uses it.
 * @param {object|undefined} current Current localInference block.
 * @param {string} id Profile id.
 * @param {{embeddingInstanceProfile?: string}} [options] embeddingInstanceProfile is `embedding.instance.profile` of the engine config.
 * @returns {{ok: true, next: object}|{ok: false, reason: "profile_unknown"|"instance_in_use"}}
 */
export function withoutProfile(current, id, { embeddingInstanceProfile } = {}) {
  const block = blockOf(current);
  if (!block.embeddingProfiles.some(profile => profile.id === id)) return { ok: false, reason: "profile_unknown" };
  const used = block.endpoints.some(endpoint => endpoint.embedding?.profile === id || endpoint.mediaEmbedding?.profile === id)
    || block.local?.slots?.embedding?.profile === id || embeddingInstanceProfile === id
    || (block.local?.slots?.media?.run === true && localMediaProfile(block)?.id === id);
  if (used) return { ok: false, reason: "instance_in_use" };
  block.embeddingProfiles = block.embeddingProfiles.filter(profile => profile.id !== id);
  return { ok: true, next: block };
}

/**
 * Switch one purpose. mediaEmbedding and imageDescription are opened for the administrator (spec v2 3.1); like every edit here
 * they run only behind the config writer (operator.admin), never from chat.
 * @param {object|undefined} current Current localInference block.
 * @param {"decision"|"embeddingTarget"|"mediaEmbedding"|"imageDescription"} use Purpose.
 * @param {string} mode off, auto, gpu or local.
 * @param {{embeddingProvider?: string}} [options] With "local-inference" embeddingTarget cannot go off (instance_in_use).
 * @returns {{ok: true, next: object}|{ok: false, reason: "denied_value"|"instance_in_use", detail?: string}}
 */
export function withUse(current, use, mode, { embeddingProvider } = {}) {
  if (!USES.includes(use) || !USE_MODES.includes(mode)) return { ok: false, reason: "denied_value" };
  if (use === "embeddingTarget" && mode === "off" && embeddingProvider === "local-inference") return { ok: false, reason: "instance_in_use" };
  const block = blockOf(current);
  block.uses = { ...(isRecord(block.uses) ? block.uses : {}), [use]: mode };
  return accept(block, {}, { embeddingProvider });
}

/**
 * Set the local fallback's thread count and the decision wire.
 * @param {object|undefined} current Current localInference block.
 * @param {{threads?: number|null, wire?: string}} patch threads null removes the setting.
 * @returns {{ok: true, next: object}|{ok: false, reason: "denied_value", detail?: string}}
 */
export function withLocal(current, { threads, wire } = {}, { embeddingProvider } = {}) {
  const block = blockOf(current);
  if (threads !== undefined) {
    const { threads: _t, ...local } = isRecord(block.local) ? block.local : {};
    block.local = threads === null ? local : { ...local, threads };
  }
  if (wire !== undefined) block.decision = { ...(isRecord(block.decision) ? block.decision : {}), wire };
  return accept(block, {}, { embeddingProvider });
}

/** Managed slots an administrator can set. media runs LiteRT-LM, vision a llama-server with an image projector. */
export const SLOT_NAMES = Object.freeze(["chat", "embedding", "media", "vision"]);

/**
 * Set the stored target state or the model of a managed slot (start/stop/install).
 * @param {object|undefined} current Current localInference block.
 * @param {"chat"|"embedding"|"media"|"vision"} slot Slot name.
 * @param {{run?: boolean, model?: string|null, mmproj?: string|null, profile?: string|null}} patch run is the desired state; model belongs to
 *   chat, media and vision, mmproj to vision, profile to embedding. null removes the model (chat then uses its default) and the mmproj.
 * @returns {{ok: true, next: object}|{ok: false, reason: "denied_value", detail?: string}}
 */
export function withSlot(current, slot, patch = {}, { embeddingProvider } = {}) {
  if (!SLOT_NAMES.includes(slot)) return { ok: false, reason: "denied_value" };
  const block = blockOf(current);
  const local = isRecord(block.local) ? { ...block.local } : {};
  const slots = isRecord(local.slots) ? { ...local.slots } : {};
  const entry = { ...(isRecord(slots[slot]) ? slots[slot] : {}) };
  if (patch.run !== undefined) entry.run = patch.run;
  if (slot !== "embedding" && patch.model !== undefined) {
    if (patch.model === null) delete entry.model;
    else entry.model = patch.model;
  }
  if (slot === "vision" && patch.mmproj !== undefined) {
    if (patch.mmproj === null) delete entry.mmproj;
    else entry.mmproj = patch.mmproj;
  }
  if (slot === "embedding" && patch.profile !== undefined) {
    if (patch.profile === null) delete entry.profile;
    else entry.profile = patch.profile;
  }
  slots[slot] = entry;
  block.local = { ...local, slots };
  return accept(block, {}, { embeddingProvider });
}

/**
 * Set or clear the LiteRT-LM settings of the media slot (`local.litert`).
 * @param {object|undefined} current Current localInference block.
 * @param {{python?: string|null, wheelDir?: string|null, cpuList?: string|null}} patch A key set to null is removed.
 * @returns {{ok: true, next: object}|{ok: false, reason: "denied_value", detail?: string}}
 */
export function withLitert(current, patch = {}, { embeddingProvider } = {}) {
  const block = blockOf(current);
  const local = isRecord(block.local) ? { ...block.local } : {};
  const litert = { ...(isRecord(local.litert) ? local.litert : {}) };
  for (const key of ["python", "wheelDir", "cpuList"]) {
    if (patch[key] === undefined) continue;
    if (patch[key] === null) delete litert[key];
    else litert[key] = patch[key];
  }
  block.local = { ...local, litert };
  return accept(block, {}, { embeddingProvider });
}

const MEDIA_EGRESS = {
  mediaEmbedding: { flag: "acknowledgeMediaEgress", hash: "acknowledgedMediaHostHash" },
  description: { flag: "acknowledgeDescriptionEgress", hash: "acknowledgedDescriptionHostHash" },
};

/**
 * Bind or revoke the own egress acknowledgement of an endpoint's media features, bound to the host hash like the text one.
 * The acknowledgement of `mediaEmbedding` also covers the request texts sent to that host (decision O-27). A text acknowledgement
 * never counts for media and an image-description acknowledgement never for media embeddings.
 * @param {object|undefined} current Current localInference block.
 * @param {string} id Endpoint id.
 * @param {"mediaEmbedding"|"description"} kind Which feature block of the endpoint.
 * @param {boolean} on True to acknowledge, false to revoke.
 * @returns {{ok: true, next: object, host: string, hostHash: string}|{ok: false, reason: string}}
 */
export function withEndpointMediaEgress(current, id, kind, on) {
  const names = MEDIA_EGRESS[kind];
  if (!names) return { ok: false, reason: "denied_value" };
  const block = blockOf(current);
  const index = block.endpoints.findIndex(endpoint => endpoint.id === id);
  if (index < 0) return { ok: false, reason: "endpoint_unknown" };
  if (!isRecord(block.endpoints[index][kind])) return { ok: false, reason: "denied_value", detail: `endpoint has no ${kind} block` };
  const url = checkDecisionUrl(block.endpoints[index].baseUrl);
  if (!url.ok) return { ok: false, reason: url.reason };
  const { [names.flag]: _f, [names.hash]: _h, ...rest } = block.endpoints[index][kind];
  const hostHash = decisionHostHash(url.host);
  block.endpoints[index] = { ...block.endpoints[index], [kind]: on ? { ...rest, [names.flag]: true, [names.hash]: hostHash } : rest };
  return { ok: true, next: block, host: url.host, hostHash };
}

/**
 * Set or remove the `mediaEmbedding` or `description` block of an endpoint. A changed block never keeps an old acknowledgement:
 * the acknowledgement fields of the new value are dropped, acknowledge again with withEndpointMediaEgress.
 * @param {object|undefined} current Current localInference block.
 * @param {string} id Endpoint id.
 * @param {"mediaEmbedding"|"description"} kind Which block.
 * @param {object|null} value The block as for the config (without acknowledgement fields), or null to remove it.
 * @returns {{ok: true, next: object}|{ok: false, reason: string, detail?: string}}
 */
export function withEndpointMedia(current, id, kind, value, { embeddingProvider } = {}) {
  const names = MEDIA_EGRESS[kind];
  if (!names) return { ok: false, reason: "denied_value" };
  const block = blockOf(current);
  const index = block.endpoints.findIndex(endpoint => endpoint.id === id);
  if (index < 0) return { ok: false, reason: "endpoint_unknown" };
  const { [kind]: _old, ...rest } = block.endpoints[index];
  if (value === null) {
    block.endpoints[index] = rest;
  } else {
    if (!isRecord(value)) return { ok: false, reason: "denied_value", detail: `${kind} must be an object` };
    const { [names.flag]: _f, [names.hash]: _h, ...clean } = value;
    block.endpoints[index] = { ...rest, [kind]: clean };
  }
  return accept(block, {}, { embeddingProvider });
}

/**
 * Store the canary reference vector of one modality in a profile of the administrator (`media.canary.<modality>.vector`). Built-in
 * profiles cannot be changed: add a profile of one's own first. A `minCosine` already set for the modality is kept.
 * @param {object|undefined} current Current localInference block.
 * @param {string} profileId Profile id.
 * @param {"image"|"audio"} modality Modality of the vector.
 * @param {number[]} vector Reference vector (the profile's dimensions).
 * @returns {{ok: true, next: object}|{ok: false, reason: string, detail?: string}}
 */
export function withProfileMediaCanary(current, profileId, modality, vector, { embeddingProvider } = {}) {
  const block = blockOf(current);
  const index = block.embeddingProfiles.findIndex(profile => profile.id === profileId);
  if (index < 0) return { ok: false, reason: "profile_unknown" };
  const profile = block.embeddingProfiles[index];
  if (!isRecord(profile.media) || !Array.isArray(profile.media.modalities) || !profile.media.modalities.includes(modality)) {
    return { ok: false, reason: "denied_value", detail: `profile has no ${modality} modality` };
  }
  const canary = isRecord(profile.media.canary) ? { ...profile.media.canary } : {};
  canary[modality] = { ...(isRecord(canary[modality]) ? canary[modality] : {}), vector: [...vector] };
  block.embeddingProfiles[index] = { ...profile, media: { ...profile.media, canary } };
  try {
    normalizeProfile(block.embeddingProfiles[index], "profile");
  } catch (error) {
    return { ok: false, reason: "denied_value", detail: error?.message ?? "invalid" };
  }
  return accept(block, {}, { embeddingProvider });
}
