/**
 * lib/local-inference/runtime.js: the shared inference instance (PLUR1BUS 7.27.0).
 *
 * createInstanceRuntime ties config, probe, selector and queue together and offers the consumers
 * (decision client, embedding provider) a guarded transport:
 *
 *   acquire / tryAcquire  a Lease on the chosen endpoint (queue slot included)
 *   requestJson           one JSON request with lease, Bearer header, redirect "error", time limit,
 *                         streamed size limit, error booking and at most one failover
 *   probe                 probe on command (always allowed, also when every use is off)
 *   snapshot / onChange   status without any secret
 *   replaceConfig         hot reload of the block
 *   start / stop          background probing; start() does nothing while every use is off
 *   decisionHandle        hook for lib/local-inference/decision-handle.js (I3)
 *   profiles              the resolved embedding profiles (re-embedding targets, I3)
 *
 * Nothing runs without configuration: no timer, no fetch, no spawn. Response bodies, prompts and
 * credentials are never logged and never copied into error codes.
 *
 * Codes (closed set): ok, timeout, transport, http-<status>, credential-rejected, invalid-response,
 * too-large, dimension-mismatch, identity-unverified, capability-missing, url-policy, dns,
 * egress-blocked, no-credential, busy, no-candidate, aborted.
 */
import { createLoopbackFetch, createSecretRefCache, hostFetch, INSTANCE_ROUTES, MEDIA_ROUTES, SECRET_PURPOSES } from "../host-network.js";
import { raceAbort } from "../abort.js";
import { safeDebug, safeWarn } from "../safe-logging.js";
import { anyUseActive, normalizeLocalInferenceConfig } from "./config.js";
import { admitEndpoint, createEndpointGuard, endpointAcknowledgements, endpointEgress } from "./endpoint-policy.js";
import { deepProbe, lightProbe } from "./probe.js";
import { getProbeAdapter } from "./probe-adapters.js";
import { BUILTIN_EMBEDDING_PROFILES, profileFingerprintId, resolveProfile } from "./profiles.js";
import { managedMediaRequestName } from "./litert-model-name.js";
import { createRequestQueue } from "./queue.js";
import { createSelector } from "./selector.js";
import { toWellFormedText } from "../text-utils.js";

/** Scheduler pass interval while background probing is on. */
export const SCHEDULER_TICK_MS = 1_000;
/** Largest request path accepted by requestJson and Lease.fetch. */
const PATH_RE = /^\/[A-Za-z0-9._~/-]{0,200}$/;
const NEEDS = new Set(["systemone", "chat", "embeddings", "mediaEmbeddings", "vision"]);
const USES = new Set(["decision", "embeddingTarget", "mediaEmbedding", "imageDescription"]);
/** The media purposes are paired: a media need is served only for its own use and the reverse (spec v2 7.1, B-7). */
const MEDIA_USE_NEED = Object.freeze({ mediaEmbedding: "mediaEmbeddings", imageDescription: "vision" });
const MEDIA_MODALITIES = new Set(["image", "audio"]);
const TEXT_NEEDS = ["systemone", "chat", "embeddings"];
/** The egress acknowledgement a need depends on (an endpoint's text acknowledgement never covers media). */
const PURPOSE_OF_NEED = Object.freeze({ systemone: "text", chat: "text", embeddings: "text", mediaEmbeddings: "media", vision: "description" });
/** Needs each managed slot may serve. Media and vision slots never serve text needs and the reverse. */
const SLOT_NEEDS = Object.freeze({
  chat: ["systemone", "chat"], embedding: ["embeddings"], media: ["mediaEmbeddings"], vision: ["vision"],
});
const DEFAULT_ACQUIRE_BUDGET_MS = 5_000;
const MIN_FAILOVER_MS = 250;
const MAX_ACQUIRE_ROUNDS = 4;
const LOCAL_TIMEOUT_MS = 60_000;

const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const codeError = code => Object.assign(new Error(code), { code });

/** Needs that use the embedding credential purpose (the vector endpoints); vision is a chat request. */
const embeddingLike = need => need === "embeddings" || need === "mediaEmbeddings";
const isMediaNeed = need => need === "mediaEmbeddings" || need === "vision";

function combineSignals(signals) {
  const live = signals.filter(Boolean);
  return live.length === 1 ? live[0] : AbortSignal.any(live);
}

/** Release an unread response body; a failure to cancel is not worth more than a debug line. */
async function discardBody(response, logger) {
  try {
    await response?.body?.cancel?.();
  } catch (error) {
    safeDebug(logger, "local-inference", error, { scope: "discard" });
  }
}

async function readJsonLimited(response, maxBytes, logger) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response, logger);
    return { ok: false, code: "too-large" };
  }
  const chunks = [];
  let total = 0;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch (error) {
          safeDebug(logger, "local-inference", error, { scope: "discard" });
        }
        return { ok: false, code: "too-large" };
      }
      chunks.push(value);
    }
  } else {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) return { ok: false, code: "too-large" };
    chunks.push(buffer);
    total = buffer.byteLength;
  }
  if (total === 0) return { ok: false, code: "invalid-response" };
  try {
    return { ok: true, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, code: "invalid-response" };
  }
}

/**
 * Create the instance runtime.
 * @param {{config?: object, embeddingProvider?: string, env?: Record<string, string|undefined>,
 *   fetchers?: {hostFetch?: Function, loopbackFetch?: Function, resolveHost?: (hostname: string) => Promise<string[]>,
 *     resolveSecret?: (ref: string, purpose: string) => Promise<string>},
 *   slots?: {list: () => Array<{slot: string, state: string, endpoint: {address: string, apiKey: string}|null, model?: string,
 *     profileId?: string|null, artifactSha256?: string|null, errorCode?: string|null}>, onChange?: (cb: () => void) => (() => void)}|null,
 *   clock?: () => number, random?: () => number, logger?: object,
 *   timers?: {setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout},
 *   decisionHandleFactory?: (input: {runtime: object, base: object}) => object|null,
 *   mediaTools?: {ffmpegEnabled?: () => boolean, probeFfmpegOggOpus?: () => Promise<{state: string, sample?: Uint8Array}>}|null}} [options]
 *   mediaTools feeds the audio depth probe (spec v2 7.6): the administrator's ffmpeg switch and `probeFfmpegOggOpus` of
 *   the media transcode module (B1-5). Without both the OGG/Opus path is not probed.
 *   config is the raw localInference block (or undefined); embeddingProvider is `embedding.provider` of the engine config.
 * @returns {{replaceConfig: Function, start: Function, stop: Function, probe: Function, acquire: Function, tryAcquire: Function,
 *   requestJson: Function, snapshot: Function, onChange: Function, decisionHandle: Function, tick: Function}}
 *   tick() runs one scheduler pass (used by the timer and by tests).
 * @throws {TypeError} When the configuration is invalid.
 */
export function createInstanceRuntime({
  config, embeddingProvider, env = process.env, fetchers = {}, slots = null, clock = Date.now, random = Math.random, logger,
  timers = { setTimeout, clearTimeout }, decisionHandleFactory = null, mediaTools = null,
} = {}) {
  let cfg = normalizeLocalInferenceConfig(config, { embeddingProvider });
  let providerName = embeddingProvider;
  const hostFetchImpl = fetchers.hostFetch ?? hostFetch;
  const loopbackFetchImpl = fetchers.loopbackFetch ?? createLoopbackFetch({ routes: INSTANCE_ROUTES });
  // The media slot has its own, narrower route set (and a request size limit); built on first use only.
  let mediaLoopbackFetchImpl = fetchers.mediaLoopbackFetch ?? fetchers.loopbackFetch ?? null;
  const mediaLoopbackFetch = (...args) => {
    mediaLoopbackFetchImpl ??= createLoopbackFetch({ routes: MEDIA_ROUTES });
    return mediaLoopbackFetchImpl(...args);
  };
  const guard = createEndpointGuard({ resolveHost: fetchers.resolveHost, clock });
  const selector = createSelector({ probe: cfg.probe, clock, random });
  const queue = createRequestQueue({ setTimer: timers.setTimeout, clearTimer: timers.clearTimeout });
  const secretCaches = new Map();
  const probing = new Map();
  const listeners = new Set();
  let started = false;
  let timer = null;
  let runAbort = new AbortController();
  let unsubscribeSlots = null;
  let endpointsById = new Map();

  function emit(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        safeWarn(logger, "local-inference", error, { scope: "onChange" });
      }
    }
  }
  selector.onChange(emit);

  // --- candidates -------------------------------------------------------------------------------------------------

  /** Needs an external endpoint may serve: the text needs with the text acknowledgement, media and vision with their own. */
  function externalNeeds(endpoint, acks) {
    const needs = [];
    if (acks.text) needs.push(...TEXT_NEEDS);
    if (acks.media && endpoint.backend !== "llama-server") needs.push("mediaEmbeddings");
    if (acks.description) needs.push("vision");
    return needs;
  }

  function externalCandidates() {
    endpointsById = new Map(cfg.endpoints.map(endpoint => [endpoint.id, endpoint]));
    return cfg.endpoints.map((endpoint) => {
      const admitted = admitEndpoint(endpoint);
      const mediaAware = Boolean(endpoint.mediaEmbedding || endpoint.description);
      const acks = mediaAware ? endpointAcknowledgements(endpoint) : null;
      // An endpoint that is only acknowledged for media or description is not blocked as a whole; its text needs are left out.
      const blocked = admitted.ok ? null : (mediaAware && admitted.code === "egress-blocked" && (acks.media || acks.description) ? null : admitted.code);
      const profile = endpoint.embedding ? resolveProfile(cfg, endpoint.embedding.profile) : null;
      const mediaProfile = endpoint.mediaEmbedding ? resolveProfile(cfg, endpoint.mediaEmbedding.profile) : null;
      return {
        id: endpoint.id, kind: "external", label: endpoint.label, priority: endpoint.priority, enabled: endpoint.enabled,
        blocked, identityId: profile ? profileFingerprintId(profile) : null,
        signature: JSON.stringify([endpoint.baseUrl, endpoint.model, endpoint.backend, endpoint.apiKeyEnv, endpoint.apiKeyRef,
          endpoint.enabled, endpoint.embedding, profile, mediaProfile, endpoint.acknowledgeDataEgress, endpoint.acknowledgedHostHash,
          ...(mediaAware ? [endpoint.mediaEmbedding ?? null, endpoint.description ?? null] : [])]),
        ...(mediaAware ? {
          needs: externalNeeds(endpoint, acks),
          mediaIdentityId: mediaProfile ? profileFingerprintId(mediaProfile) : null,
          modalities: endpoint.mediaEmbedding ? [...endpoint.mediaEmbedding.modalities] : null,
        } : {}),
      };
    });
  }

  function localEntries() {
    let list = [];
    try {
      list = slots?.list?.() ?? [];
    } catch (error) {
      safeWarn(logger, "local-inference", error, { scope: "slots" });
    }
    return list.filter(entry => isRecord(entry) && (entry.slot === "chat" || entry.slot === "embedding" || entry.slot === "media" || entry.slot === "vision"));
  }

  function localCandidates() {
    return localEntries().map((slot) => {
      const profile = slot.profileId ? resolveProfile(cfg, slot.profileId) : null;
      // A slot's vectors count as the profile's only when the file it runs has the profile's hash.
      const identityId = profile && slot.artifactSha256 === profile.artifactSha256 ? profileFingerprintId(profile) : null;
      const signature = JSON.stringify([slot.endpoint?.address ?? null, slot.model ?? null, slot.profileId ?? null, slot.artifactSha256 ?? null, profile, slot.state]);
      if (slot.slot === "media" || slot.slot === "vision") {
        const media = slot.slot === "media";
        return {
          id: `local:${slot.slot}`, kind: "local", label: media ? "local media" : "local vision", slotState: slot.state,
          identityId: null, mediaIdentityId: media ? identityId : null, needs: SLOT_NEEDS[slot.slot],
          modalities: media && profile?.media ? [...profile.media.modalities] : null, signature,
        };
      }
      return {
        id: `local:${slot.slot}`, kind: "local", label: slot.slot === "chat" ? "local chat" : "local embedding", slotState: slot.state,
        identityId, signature,
      };
    });
  }

  let cachedExternals = externalCandidates();
  function syncAll() {
    selector.sync([...cachedExternals, ...localCandidates()]);
  }
  syncAll();

  // --- transport --------------------------------------------------------------------------------------------------

  /** Resolve what a request to candidate `id` needs: address, model, timeouts, fetch implementation. */
  function targetOf(id) {
    const generation = selector.generation(id);
    if (!generation) return null;
    const endpoint = endpointsById.get(id);
    if (endpoint) {
      const profile = endpoint.embedding ? resolveProfile(cfg, endpoint.embedding.profile) : null;
      const mediaProfile = endpoint.mediaEmbedding ? resolveProfile(cfg, endpoint.mediaEmbedding.profile) : null;
      const mediaAware = Boolean(endpoint.mediaEmbedding || endpoint.description);
      const acks = mediaAware ? endpointAcknowledgements(endpoint) : null;
      return {
        id, generation, kind: "external", endpoint, address: endpoint.baseUrl, model: endpoint.model, backend: endpoint.backend, timeoutMs: endpoint.timeoutMs,
        // LiteRT-LM serves one request at a time (the server is serial): a media-aware endpoint of that backend is capped at 1.
        maxConcurrent: mediaAware && endpoint.backend === "litert-lm" ? 1 : endpoint.maxConcurrent, fetchImpl: hostFetchImpl,
        embedding: endpoint.embedding && profile ? { model: endpoint.embedding.model, profile } : null,
        ...(mediaAware ? {
          mediaEmbedding: endpoint.mediaEmbedding && mediaProfile
            ? { model: endpoint.mediaEmbedding.model, profile: mediaProfile, modalities: [...endpoint.mediaEmbedding.modalities] } : null,
          description: endpoint.description ? { model: endpoint.description.model || endpoint.model } : null,
          purposes: { text: acks.text, media: acks.media, description: acks.description },
        } : {}),
      };
    }
    const slot = localEntries().find(entry => `local:${entry.slot}` === id);
    if (!slot?.endpoint?.address) return null;
    const profile = slot.profileId ? resolveProfile(cfg, slot.profileId) : null;
    if (slot.slot === "media") {
      return {
        id, generation, kind: "local", slot, address: slot.endpoint.address, model: slot.model ?? "", backend: "litert-lm", timeoutMs: LOCAL_TIMEOUT_MS,
        maxConcurrent: 1, fetchImpl: mediaLoopbackFetch, embedding: null,
        mediaEmbedding: profile?.media ? { model: managedMediaRequestName(profile.model, slot.model), profile, modalities: [...profile.media.modalities] } : null,
        description: null, purposes: { text: false, media: true, description: false },
      };
    }
    if (slot.slot === "vision") {
      return {
        id, generation, kind: "local", slot, address: slot.endpoint.address, model: slot.model ?? "", backend: "llama-server", timeoutMs: LOCAL_TIMEOUT_MS,
        maxConcurrent: 1, fetchImpl: loopbackFetchImpl, embedding: null, mediaEmbedding: null,
        description: { model: slot.model ?? "" }, purposes: { text: false, media: false, description: true },
      };
    }
    return {
      id, generation, kind: "local", slot, address: slot.endpoint.address, model: slot.model ?? "", backend: "llama-server", timeoutMs: LOCAL_TIMEOUT_MS,
      maxConcurrent: 1, fetchImpl: loopbackFetchImpl,
      embedding: slot.slot === "embedding" && profile ? { model: profile.model, profile } : null,
    };
  }

  function modelFor(target, need) {
    if (need === "mediaEmbeddings") return target.mediaEmbedding?.model ?? "";
    if (need === "vision") return target.description?.model ?? target.model ?? "";
    return need === "embeddings" ? (target.embedding?.model ?? target.model ?? "") : (target.model ?? "");
  }

  function secretCache(target, purpose) {
    const key = `${target.id}|${target.endpoint.apiKeyRef}|${purpose}`;
    let cache = secretCaches.get(key);
    if (!cache) {
      cache = createSecretRefCache({ ref: target.endpoint.apiKeyRef, purpose, clock, resolve: fetchers.resolveSecret });
      secretCaches.set(key, cache);
    }
    return cache;
  }

  async function credentialOf(target, need) {
    if (target.kind === "local") return { ok: true, value: target.slot.endpoint.apiKey ?? "" };
    const { endpoint } = target;
    if (endpoint.apiKeyRef) {
      try {
        return { ok: true, value: await secretCache(target, embeddingLike(need) ? SECRET_PURPOSES.EMBEDDING : SECRET_PURPOSES.LLM).get() };
      } catch {
        // The host's message may name the secret; only the closed code leaves this function.
        return { ok: false, code: "no-credential" };
      }
    }
    if (endpoint.apiKeyEnv) {
      const value = typeof env?.[endpoint.apiKeyEnv] === "string" ? env[endpoint.apiKeyEnv].trim() : "";
      return value ? { ok: true, value } : { ok: false, code: "no-credential" };
    }
    return { ok: true, value: "" };
  }

  /** One guarded request to a candidate. Never throws; the result carries a closed code. */
  async function send(target, { method, path, body, timeoutMs, maxBytes, signal, need, expiresAt = Infinity }) {
    if (typeof path !== "string" || !PATH_RE.test(path) || path.includes("..") || path.includes("//")) return { ok: false, code: "url-policy" };
    if (signal?.aborted || runAbort.signal.aborted || target.generation.aborted) return { ok: false, code: "aborted" };
    const now = clock();
    const deadline = Math.min(now + timeoutMs, expiresAt);
    if (deadline <= now) return { ok: false, code: "timeout" };
    const controller = new AbortController();
    const expiry = timers.setTimeout(() => controller.abort(new Error("timeout")), Math.max(1, deadline - now));
    const requestSignal = combineSignals([signal, runAbort.signal, target.generation, controller.signal]);
    // Some host resolvers cannot cancel their own work. Stop waiting and never continue to the next step after expiry.
    const check = () => {
      if (!requestSignal.aborted && clock() >= deadline) controller.abort(new Error("timeout"));
      requestSignal.throwIfAborted();
    };
    try {
      if (target.kind === "external") {
        const admitted = await raceAbort(guard.authorize(target.endpoint, requestSignal, PURPOSE_OF_NEED[need] ?? "text"), requestSignal);
        check();
        if (!admitted.ok) return { ok: false, code: admitted.code };
      }
      const credential = await raceAbort(credentialOf(target, need), requestSignal);
      check();
      if (!credential.ok) {
        selector.setBlocked(target.id, credential.code);
        return { ok: false, code: credential.code };
      }
      selector.setBlocked(target.id, null);
      const headers = { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(credential.value ? { Authorization: `Bearer ${credential.value}` } : {}) };
      const init = { method, redirect: "error", headers, signal: requestSignal, ...(body !== undefined ? { body: JSON.stringify(toWellFormedText(body)) } : {}) };
      check();
      const response = await raceAbort(target.fetchImpl(`${target.address}${path}`, init), requestSignal);
      check();
      const status = response?.status;
      if (status === 401 || status === 403) {
        await raceAbort(discardBody(response, logger), requestSignal);
        check();
        if (target.kind === "external" && target.endpoint.apiKeyRef) {
          secretCache(target, embeddingLike(need) ? SECRET_PURPOSES.EMBEDDING : SECRET_PURPOSES.LLM).invalidate();
        }
        return { ok: false, code: "credential-rejected", status };
      }
      if (!Number.isInteger(status) || status < 200 || status >= 300) {
        await raceAbort(discardBody(response, logger), requestSignal);
        return { ok: false, code: `http-${Number.isInteger(status) ? status : 0}`, status };
      }
      const read = await raceAbort(readJsonLimited(response, maxBytes, logger), requestSignal);
      check();
      return read.ok ? { ok: true, status, body: read.body } : { ok: false, code: read.code, status };
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, code: "timeout" };
      if (requestSignal.aborted) return { ok: false, code: "aborted" };
      return { ok: false, code: /size limit/i.test(String(error?.message)) ? "too-large" : "transport" };
    } finally {
      timers.clearTimeout(expiry);
    }
  }

  // --- leases -----------------------------------------------------------------------------------------------------

  function makeLease(candidate, target, releaseQueue, need, modality) {
    let released = false;
    // Named function property: the host-fetch lint looks for a bare fetch( call.
    const leaseFetch = async (url, init = {}) => {
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        throw codeError("url-policy");
      }
      const base = new URL(target.address);
      if (parsed.origin !== base.origin || parsed.username || parsed.password || parsed.hash) throw codeError("url-policy");
      if (target.kind === "external") {
        const admitted = await guard.authorize(target.endpoint, init.signal ?? undefined, PURPOSE_OF_NEED[need] ?? "text");
        if (!admitted.ok) throw codeError(admitted.code);
      }
      if (target.generation.aborted) throw codeError("aborted");
      return target.fetchImpl(parsed.href, { ...init, redirect: "error" });
    };
    return {
      endpointId: candidate.id,
      kind: target.kind,
      address: target.address,
      model: modelFor(target, need),
      ...(modality ? { modality } : {}),
      fetch: leaseFetch,
      async credential() {
        const credential = await credentialOf(target, need);
        if (!credential.ok) throw codeError(credential.code);
        return credential.value;
      },
      release({ ok = true, code, key } = {}) {
        if (released) return;
        released = true;
        if (!target.generation.aborted) selector.recordRequest(candidate.id, { ok, code, need, ...(modality ? { modality } : {}), ...(typeof key === "string" && key ? { key } : {}) });
        releaseQueue();
      },
    };
  }

  function readUse(use, opts) {
    if (!USES.has(use) || !isRecord(opts) || !NEEDS.has(opts.need)) return null;
    // Media needs and uses belong together; a media need never runs for a text use and the reverse.
    const paired = MEDIA_USE_NEED[use];
    if (paired ? opts.need !== paired : isMediaNeed(opts.need)) return null;
    if (opts.need === "mediaEmbeddings" && !MEDIA_MODALITIES.has(opts.modality)) return null;
    const mode = cfg.uses[use];
    return mode && mode !== "off" ? mode : null;
  }

  async function acquireCandidate(use, opts, { wait, exclude }) {
    const pick = () => {
      const mode = readUse(use, opts);
      return mode && selector.pick(use, mode, opts.need, { fingerprintId: opts.fingerprintId, exclude, modality: opts.modality });
    };
    const until = clock() + (Number.isFinite(opts.budgetMs) ? opts.budgetMs : DEFAULT_ACQUIRE_BUDGET_MS);
    let candidate = pick();
    // The choice can change while a request waits. Move on to the new
    // candidate within the same budget instead of failing the request.
    for (let round = 0; round < MAX_ACQUIRE_ROUNDS; round += 1) {
      const target = candidate && targetOf(candidate.id);
      if (!target) return { code: "no-candidate" };
      const limit = target.kind === "local" ? 1 : target.maxConcurrent;
      if (!wait) {
        const release = queue.tryAcquire(candidate.id, { limit });
        return release ? { lease: makeLease(candidate, target, release, opts.need, opts.modality), target } : { code: "busy" };
      }
      const slot = await queue.acquire(candidate.id, { cls: opts.cls, limit, budgetMs: Math.max(0, until - clock()), signal: opts.signal });
      if (!slot.ok) return { code: slot.code === "timeout" ? "busy" : slot.code };
      if (opts.signal?.aborted || runAbort.signal.aborted) {
        slot.release();
        return { code: "aborted" };
      }
      const current = pick();
      if (current?.id === candidate.id && !target.generation.aborted) {
        return { lease: makeLease(candidate, target, slot.release, opts.need, opts.modality), target };
      }
      slot.release();
      candidate = current;
    }
    return { code: "busy" };
  }

  // --- probing ----------------------------------------------------------------------------------------------------

  function reportOf(id, result) {
    const entry = selector.get(id);
    return {
      id, kind: entry?.kind ?? (id.startsWith("local:") ? "local" : "external"), state: entry?.state ?? "unknown", ok: result.ok, code: result.code,
      latencyMs: entry?.latencyMs ?? null, capabilities: entry?.capabilities ?? null, checkedAt: entry?.checkedAt ?? null,
    };
  }

  async function probeOne(id, { deep = false } = {}) {
    const entry = selector.get(id);
    if (!entry) return reportOf(id, { ok: false, code: "no-candidate" });
    if (entry.state === "disabled") return reportOf(id, { ok: false, code: "no-candidate" });
    if (entry.state === "blocked" && entry.blocked !== "no-credential") return reportOf(id, { ok: false, code: entry.blocked });
    const target = targetOf(id);
    if (!target) return reportOf(id, { ok: false, code: "no-candidate" });
    const running = probing.get(target.generation);
    if (running) return running;
    const releaseQueue = queue.tryAcquire(id, { limit: target.maxConcurrent });
    if (!releaseQueue) return reportOf(id, { ok: false, code: "busy" });
    const job = (async () => {
      selector.beginProbe(id);
      const signal = runAbort.signal;
      // Text calls need the text acknowledgement; an endpoint acknowledged only for media or description is probed on that purpose.
      const purposes = target.purposes ?? { text: true };
      const baseNeed = purposes.text ? "chat" : purposes.media ? "mediaEmbeddings" : "vision";
      const request = call => send(target, {
        ...call, signal,
        need: call.need ?? (purposes.text && call.path === "/v1/embeddings" ? "embeddings" : baseNeed),
      });
      const adapter = getProbeAdapter(target.backend);
      try {
        const light = await lightProbe({ adapter, request, timeoutMs: cfg.probe.timeoutMs, clock });
        if (target.generation.aborted) return reportOf(id, { ok: false, code: "aborted" });
        if (!light.ok || !(deep || selector.needsDeepProbe(id, light.modelsKey))) {
          selector.recordProbe(id, light);
          return reportOf(id, light.ok ? { ok: true, code: "ok" } : light);
        }
        const result = await deepProbe({
          adapter, request, timeoutMs: target.timeoutMs, clock, model: target.model, embedding: target.embedding,
          ...(target.purposes ? {
            purposes, backend: target.backend, mediaEmbedding: target.mediaEmbedding ?? null, description: target.description ?? null,
            mediaTools,
          } : {}),
        });
        if (target.generation.aborted) return reportOf(id, { ok: false, code: "aborted" });
        if (!result.ok) {
          selector.recordProbe(id, { ok: false, code: result.code, deep: true });
          return reportOf(id, result);
        }
        selector.recordProbe(id, light);
        if (!target.generation.aborted) selector.recordCaps(id, result.capabilities);
        return reportOf(id, { ok: true, code: "ok" });
      } catch (error) {
        safeWarn(logger, "local-inference", error, { scope: "probe", id });
        if (!target.generation.aborted) selector.recordProbe(id, { ok: false, code: "transport", deep: true });
        return reportOf(id, { ok: false, code: "transport" });
      } finally {
        probing.delete(target.generation);
        releaseQueue();
        if (!target.generation.aborted) selector.endProbe(id);
        // The replacement's first tick may have found the serial slot still occupied.
        else if (started && anyUseActive(cfg)) void tick().catch(error => safeWarn(logger, "local-inference", error, { scope: "tick" }));
      }
    })();
    probing.set(target.generation, job);
    return job;
  }

  async function tick() {
    if (!started || !anyUseActive(cfg)) return;
    syncAll();
    const due = selector.dueProbes(clock());
    await Promise.all(due.map(({ id, deep }) => probeOne(id, { deep })));
  }

  function subscribeSlots() {
    if (unsubscribeSlots || !slots?.onChange) return;
    unsubscribeSlots = slots.onChange(() => {
      syncAll();
      emit({ type: "slots" });
      // A slot that just came up is probed at once instead of waiting for the next scheduler pass.
      if (started && anyUseActive(cfg)) void tick().catch(error => safeWarn(logger, "local-inference", error, { scope: "tick" }));
    });
  }

  function schedule() {
    if (timer || !started || !anyUseActive(cfg)) return;
    timer = timers.setTimeout(async () => {
      timer = null;
      try {
        await tick();
      } catch (error) {
        safeWarn(logger, "local-inference", error, { scope: "tick" });
      }
      schedule();
    }, SCHEDULER_TICK_MS);
    timer.unref?.();
  }

  function unschedule() {
    if (timer) timers.clearTimeout(timer);
    timer = null;
  }

  /**
   * Media part of an endpoint's status: profile, modalities, own egress state and the probed capabilities. No secret, no URL.
   * `model` is null while the endpoint uses the model of its profile.
   */
  function mediaStatusOf(endpoint, state) {
    const acks = endpointAcknowledgements(endpoint);
    const own = endpoint.mediaEmbedding?.model;
    const custom = own && own !== cfg.embeddingProfiles.find(profile => profile.id === endpoint.mediaEmbedding.profile)?.model;
    return {
      embedding: endpoint.mediaEmbedding ? {
        enabled: endpoint.mediaEmbedding.enabled, profile: endpoint.mediaEmbedding.profile, model: custom ? own : null,
        modalities: [...endpoint.mediaEmbedding.modalities],
        egress: { required: true, acknowledged: acks.media }, capabilities: state?.capabilities?.mediaEmbeddings ?? null,
      } : null,
      description: endpoint.description ? {
        enabled: endpoint.description.enabled, model: endpoint.description.model || null, egress: { required: true, acknowledged: acks.description },
        capabilities: state?.capabilities?.description ?? null,
      } : null,
    };
  }

  // --- public surface ---------------------------------------------------------------------------------------------

  const api = {
    /**
     * Replace the configuration (hot reload). Invalid configuration throws and leaves the running state untouched.
     * @param {object|undefined} next Raw localInference block.
     * @param {{embeddingProvider?: string}} [context] New embedding.provider, when it changed.
     */
    replaceConfig(next, context = {}) {
      const providerChanged = Object.hasOwn(context, "embeddingProvider");
      const normalized = normalizeLocalInferenceConfig(next, { embeddingProvider: providerChanged ? context.embeddingProvider : providerName });
      cfg = normalized;
      if (providerChanged) providerName = context.embeddingProvider;
      secretCaches.clear();
      guard.forget();
      selector.setProbeConfig(cfg.probe);
      cachedExternals = externalCandidates();
      syncAll();
      if (started) {
        if (anyUseActive(cfg)) {
          subscribeSlots();
          schedule();
          void tick().catch(error => safeWarn(logger, "local-inference", error, { scope: "tick" }));
        } else {
          unschedule();
        }
      }
      emit({ type: "config" });
    },
    /** Start background probing. Does nothing while every use is off. */
    start() {
      if (started) return;
      started = true;
      runAbort = new AbortController();
      if (!anyUseActive(cfg)) return;
      subscribeSlots();
      syncAll();
      schedule();
      void tick().catch(error => safeWarn(logger, "local-inference", error, { scope: "tick" }));
    },
    /** Stop probing, cancel in-flight requests and release waiting callers. */
    stop() {
      started = false;
      unschedule();
      runAbort.abort(new Error("stopped"));
      queue.clear();
      unsubscribeSlots?.();
      unsubscribeSlots = null;
    },
    /**
     * Probe on command. Allowed with every use off; an unacknowledged or invalid endpoint is reported, never contacted.
     * @param {{id?: string, deep?: boolean}} [options]
     * @returns {Promise<Array<{id: string, kind: string, state: string, ok: boolean, code: string, latencyMs: number|null,
     *   capabilities: object|null, checkedAt: number|null}>>}
     */
    async probe({ id, deep = false } = {}) {
      syncAll();
      const ids = id ? [id] : selector.entries().map(entry => entry.id);
      if (id && !selector.get(id)) return [reportOf(id, { ok: false, code: "no-candidate" })];
      return Promise.all(ids.map(candidate => probeOne(candidate, { deep })));
    },
    /**
     * The reference vector of one modality from one candidate, for the administrator's setup action (spec v2 7.7): the result is
     * stored in the profile as `media.canary.<modality>.vector`. Sends only the fixed probe constant, and only to a candidate
     * with the media acknowledgement.
     * @param {{id: string, modality: "image"|"audio"}} input Candidate id and modality.
     * @returns {Promise<{ok: true, vector: number[]}|{ok: false, code: string}>}
     */
    async mediaCanaryReference({ id, modality } = {}) {
      syncAll();
      const target = typeof id === "string" ? targetOf(id) : null;
      if (!target?.mediaEmbedding || !MEDIA_MODALITIES.has(modality) || !target.mediaEmbedding.modalities.includes(modality)) return { ok: false, code: "no-candidate" };
      if (target.backend === "llama-server") return { ok: false, code: "capability-missing" };
      const { mediaCanaryReference } = await import("./media-probe.js");
      const releaseQueue = queue.tryAcquire(id, { limit: target.maxConcurrent });
      if (!releaseQueue) return { ok: false, code: "busy" };
      try {
        return await mediaCanaryReference({
          request: call => send(target, { ...call, signal: runAbort.signal }), timeoutMs: target.timeoutMs,
          model: target.mediaEmbedding.model, profile: target.mediaEmbedding.profile, modality,
        });
      } finally {
        releaseQueue();
      }
    },
    /**
     * Wait for a lease on the chosen endpoint.
     * @param {"decision"|"embeddingTarget"|"mediaEmbedding"|"imageDescription"} use Purpose.
     * @param {{need: "systemone"|"chat"|"embeddings"|"mediaEmbeddings"|"vision", fingerprintId?: string, modality?: "image"|"audio",
     *   cls?: "interactive"|"capture"|"background", budgetMs?: number, signal?: AbortSignal}} opts fingerprintId is required for
     *   embeddings and mediaEmbeddings; mediaEmbeddings also needs a modality. A media need is served only for its own use.
     * @returns {Promise<object|null>} Lease, or null (use off, no candidate, busy, aborted).
     */
    async acquire(use, opts) {
      const result = await acquireCandidate(use, opts, { wait: true });
      return result.lease ?? null;
    },
    /**
     * Take a lease without waiting.
     * @param {"decision"|"embeddingTarget"} use Purpose.
     * @param {object} opts As for acquire; cls and budgetMs are ignored.
     * @returns {object|null} Lease, or null when nothing is ready or the endpoint is busy.
     */
    tryAcquire(use, opts) {
      const mode = readUse(use, opts);
      if (!mode) return null;
      const candidate = selector.pick(use, mode, opts.need, { fingerprintId: opts.fingerprintId, modality: opts.modality });
      if (!candidate) return null;
      const target = targetOf(candidate.id);
      if (!target) return null;
      const releaseQueue = queue.tryAcquire(candidate.id, { limit: target.kind === "local" ? 1 : target.maxConcurrent });
      return releaseQueue ? makeLease(candidate, target, releaseQueue, opts.need, opts.modality) : null;
    },
    /**
     * One JSON request on the chosen endpoint, with at most one failover to the next candidate within the budget.
     * @param {"decision"|"embeddingTarget"|"mediaEmbedding"|"imageDescription"} use Purpose.
     * @param {{need: string, modality?: "image"|"audio", path: string, body?: object|((lease: {model: string, endpointId: string}) => object),
     *   timeoutMs: number, maxBytes: number, budgetMs?: number, fingerprintId?: string, cls?: string, signal?: AbortSignal, failureKey?: string,
     *   validate?: (body: unknown, info: {endpointId: string}) => true|false|string}} request
     *   A plain-object body without `model` gets the endpoint's model. validate returns true, false (invalid-response) or a closed code.
     * @returns {Promise<{ok: true, endpointId: string, status: number, body: unknown}|{ok: false, code: string}>}
     */
    async requestJson(use, request) {
      const { need, path, body, signal } = request ?? {};
      const timeoutMs = Number.isFinite(request?.timeoutMs) && request.timeoutMs > 0 ? request.timeoutMs : 10_000;
      const maxBytes = Number.isSafeInteger(request?.maxBytes) && request.maxBytes > 0 ? request.maxBytes : 1024 * 1024;
      if (!readUse(use, request)) return { ok: false, code: "no-candidate" };
      const total = Number.isFinite(request.budgetMs) ? request.budgetMs : timeoutMs * 2;
      const expiresAt = clock() + total;
      const tried = [];
      let lastCode = "no-candidate";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const remaining = expiresAt - clock();
        if (attempt > 0 && remaining < MIN_FAILOVER_MS) break;
        if (remaining <= 0) return { ok: false, code: "timeout" };
        const got = await acquireCandidate(use, { need, modality: request.modality, fingerprintId: request.fingerprintId, cls: request.cls, budgetMs: Math.max(0, remaining), signal },
          { wait: true, exclude: tried });
        if (!got.lease) return { ok: false, code: attempt === 0 ? got.code : lastCode };
        const { lease, target } = got;
        if (clock() >= expiresAt) {
          // A queue deadline is not a failure of a server that saw no request.
          lease.release({ ok: false, code: "aborted" });
          return { ok: false, code: "timeout" };
        }
        const model = lease.model;
        // Time spent in our own queue is not the server's fault: a timeout
        // in a shortened window must not open its breaker.
        const shortened = expiresAt - clock() < Math.min(timeoutMs, total) * 0.9;
        let result;
        try {
          const payload = typeof body === "function" ? body({ model, endpointId: lease.endpointId })
            : isRecord(body) && !("model" in body) && model ? { ...body, model } : body;
          result = await send(target, {
            method: "POST", path, body: payload, timeoutMs, expiresAt, maxBytes, signal, need,
          });
          if (result.ok && typeof request.validate === "function") {
            const verdict = request.validate(result.body, { endpointId: lease.endpointId });
            if (verdict !== true && verdict !== undefined) result = { ok: false, code: typeof verdict === "string" ? verdict : "invalid-response" };
          }
        } catch (error) {
          safeDebug(logger, "local-inference", error, { id: lease.endpointId, need, step: "request callback" });
          result = { ok: false, code: "invalid-response" };
        }
        lease.release({ ok: result.ok, code: shortened && result.code === "timeout" ? "aborted" : result.code, key: request.failureKey });
        if (result.ok) return { ok: true, endpointId: lease.endpointId, status: result.status, body: result.body };
        safeDebug(logger, "local-inference", result.code, { id: lease.endpointId, need });
        lastCode = result.code;
        if (result.code === "aborted") return { ok: false, code: "aborted" };
        tried.push(lease.endpointId);
      }
      return { ok: false, code: lastCode };
    },
    /**
     * Status without any secret.
     * @returns {object} InstanceStatus: configured, uses, endpoints, local slots, chosen candidates, profiles, probe settings.
     */
    snapshot() {
      syncAll();
      const states = new Map(selector.entries().map(entry => [entry.id, entry]));
      const chosen = selector.chosen();
      const queued = id => queue.stats(id);
      return {
        configured: cfg.configured,
        uses: { ...cfg.uses },
        decisionWire: cfg.decision.wire,
        endpoints: cfg.endpoints.map((endpoint) => {
          const state = states.get(endpoint.id);
          const egress = endpointEgress(endpoint);
          return {
            id: endpoint.id, label: endpoint.label, host: egress.host, hostHash: egress.hostHash, backend: endpoint.backend,
            enabled: endpoint.enabled, priority: endpoint.priority, model: endpoint.model || null,
            embeddingProfile: endpoint.embedding?.profile ?? null, credential: endpoint.apiKeyRef ? "ref" : endpoint.apiKeyEnv ? "env" : "none",
            egress: { required: true, acknowledged: egress.acknowledged }, state: state?.state ?? "unknown", blocked: state?.blocked ?? null,
            lastCode: state?.lastCode ?? null, latencyMs: state?.latencyMs ?? null, capabilities: state?.capabilities ?? null,
            checkedAt: state?.checkedAt ?? null, failures: state?.failures ?? 0, nextProbeAt: state?.nextAttemptAt ?? null,
            queue: queued(endpoint.id),
            // Only for an endpoint that declares media or description, so the status of a text-only instance is unchanged.
            ...(endpoint.mediaEmbedding || endpoint.description ? { media: mediaStatusOf(endpoint, state) } : {}),
          };
        }),
        local: localEntries().map((slot) => {
          const id = `local:${slot.slot}`;
          const state = states.get(id);
          return {
            slot: slot.slot, id, slotState: slot.state, model: slot.model ?? null, profileId: slot.profileId ?? null, errorCode: slot.errorCode ?? null,
            state: state?.state ?? "unknown", lastCode: state?.lastCode ?? null, latencyMs: state?.latencyMs ?? null,
            capabilities: state?.capabilities ?? null, queue: queued(id),
            ...(slot.slot === "media" || slot.slot === "vision" ? { needs: [...SLOT_NEEDS[slot.slot]] } : {}),
          };
        }),
        chosen,
        profiles: cfg.embeddingProfiles.map(profile => ({
          id: profile.id, model: profile.model, backend: profile.backend, dimensions: profile.dimensions, fingerprintId: profileFingerprintId(profile),
        })),
        probe: { ...cfg.probe },
        running: started && anyUseActive(cfg),
      };
    },
    /** @param {(event: {type: string}) => void} listener @returns {() => void} Unsubscribe. */
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * Handle for the decision client's `local` route (built by decision-handle.js).
     * @param {object} base The controller's own handle.
     * @returns {object} `base` itself while uses.decision is off or no factory is installed.
     */
    decisionHandle(base) {
      if (cfg.uses.decision === "off" || typeof decisionHandleFactory !== "function") return base;
      return decisionHandleFactory({ runtime: api, base }) ?? base;
    },
    /**
     * The embedding profiles of this configuration (the administrator's, then the built-in catalogue), frozen and normalised.
     * @returns {object[]} Profiles; empty without configuration.
     */
    profiles() {
      return [...cfg.embeddingProfiles, ...BUILTIN_EMBEDDING_PROFILES.filter(builtin => !cfg.embeddingProfiles.some(profile => profile.id === builtin.id))];
    },
    tick,
  };
  return api;
}

