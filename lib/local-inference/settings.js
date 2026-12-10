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
import { MAX_ENDPOINTS, MAX_PROFILES, normalizeLocalInferenceConfig, USE_MODES, USES } from "./config.js";
import { isValidEndpointId, validateEndpointSettings } from "./endpoint-policy.js";
import { normalizeProfile } from "./profiles.js";

const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const present = value => value !== undefined && value !== null && String(value).trim() !== "";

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
  const used = block.endpoints.some(endpoint => endpoint.embedding?.profile === id)
    || block.local?.slots?.embedding?.profile === id || embeddingInstanceProfile === id;
  if (used) return { ok: false, reason: "instance_in_use" };
  block.embeddingProfiles = block.embeddingProfiles.filter(profile => profile.id !== id);
  return { ok: true, next: block };
}

/**
 * Switch one purpose.
 * @param {object|undefined} current Current localInference block.
 * @param {"decision"|"embeddingTarget"|"mediaEmbedding"} use Purpose.
 * @param {string} mode off, auto, gpu or local (mediaEmbedding only off).
 * @param {{embeddingProvider?: string}} [options] With "local-inference" embeddingTarget cannot go off (instance_in_use).
 * @returns {{ok: true, next: object}|{ok: false, reason: "denied_value"|"instance_in_use", detail?: string}}
 */
export function withUse(current, use, mode, { embeddingProvider } = {}) {
  if (!USES.includes(use) || !USE_MODES.includes(mode)) return { ok: false, reason: "denied_value" };
  if (use === "mediaEmbedding" && mode !== "off") return { ok: false, reason: "denied_value", detail: "mediaEmbedding is reserved" };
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

/**
 * Set the stored target state or the model of a managed slot (start/stop/install).
 * @param {object|undefined} current Current localInference block.
 * @param {"chat"|"embedding"} slot Slot name.
 * @param {{run?: boolean, model?: string, profile?: string|null}} patch run is the desired state; model belongs to chat, profile to embedding.
 * @returns {{ok: true, next: object}|{ok: false, reason: "denied_value", detail?: string}}
 */
export function withSlot(current, slot, patch = {}, { embeddingProvider } = {}) {
  if (slot !== "chat" && slot !== "embedding") return { ok: false, reason: "denied_value" };
  const block = blockOf(current);
  const local = isRecord(block.local) ? { ...block.local } : {};
  const slots = isRecord(local.slots) ? { ...local.slots } : {};
  const entry = { ...(isRecord(slots[slot]) ? slots[slot] : {}) };
  if (patch.run !== undefined) entry.run = patch.run;
  if (slot === "chat" && patch.model !== undefined) entry.model = patch.model;
  if (slot === "embedding" && patch.profile !== undefined) {
    if (patch.profile === null) delete entry.profile;
    else entry.profile = patch.profile;
  }
  slots[slot] = entry;
  block.local = { ...local, slots };
  return accept(block, {}, { embeddingProvider });
}
