import { resolve } from "node:path";
import { describeError } from "../../lib/log-redact.js";
import { chatModels, embeddingCatalogBySha, litertCatalogModel, visionCatalogModel } from "../../lib/local-inference/artifacts.js";
import { anyUseActive, DEFAULT_CHAT_MODEL, normalizeLocalInferenceConfig, USE_MODES, USES } from "../../lib/local-inference/config.js";
import { checkEndpointAtAdd } from "../../lib/local-inference/endpoint-policy.js";
import { createInstancePreparation } from "../../lib/local-inference/preparation.js";
import { resolveProfile } from "../../lib/local-inference/profiles.js";
import { clear as clearRegistry, setCurrent as setRegistry } from "../../lib/local-inference/registry.js";
import { createInstanceRuntime } from "../../lib/local-inference/runtime.js";
import { createDecisionHandle } from "../../lib/local-inference/decision-handle.js";
import {
  localMediaProfile, updateEndpoint, withEndpoint, withEndpointEgress, withEndpointMedia, withEndpointMediaEgress, withLitert, withLocal, withoutEndpoint,
  withoutProfile, withProfile, withProfileMediaCanary, withSlot, withUse,
} from "../../lib/local-inference/settings.js";
import { runtimeArtifact } from "../../lib/local-decision/artifacts.js";
import { decisionError } from "../../lib/local-decision/download.js";
import { extractDecisionRuntime } from "./local-decision-archive.js";
import { createInstanceSupervisor, INSTANCE_SLOTS, instanceThreads } from "./local-inference-supervisor.js";

const OWNER = Symbol.for("plur1bus.openclaw.localInferenceOwner");
const SERVICE_ID = "plur1bus-local-inference";
const RELOAD_GRACE_MS = 10_000;
const PLUGIN_ID = "memory-lancedb-namespaced";

const OPERATION_FIELDS = {
  add: ["operation", "id", "baseUrl", "label", "backend", "priority", "model", "apiKeyEnv", "apiKeyRef", "timeoutMs", "maxConcurrent",
    "enabled", "embeddingProfile", "embeddingModel", "modelSha256", "acknowledgeEgress"],
  remove: ["operation", "id"],
  update: ["operation", "id", "label", "priority", "enabled", "model", "timeoutMs", "maxConcurrent", "key"],
  "acknowledge-egress": ["operation", "id"],
  "revoke-egress": ["operation", "id"],
  "profile-add": ["operation", "profile"],
  "profile-remove": ["operation", "id"],
  "set-use": ["operation", "use", "mode"],
  probe: ["operation", "id", "deep"],
  install: ["operation", "slot", "model", "file", "sha256", "profile", "acceptLicense", "mmproj", "allowWheelDownload"],
  "cancel-install": ["operation", "slot"],
  uninstall: ["operation", "slot"],
  start: ["operation", "slot"],
  stop: ["operation", "slot"],
  restart: ["operation", "slot"],
  "set-local": ["operation", "threads", "wire"],
  // 7.27.0 media (B1-10), appended: own acknowledgement per purpose, endpoint media blocks, LiteRT settings, canary reference.
  "acknowledge-media-egress": ["operation", "id", "kind"],
  "revoke-media-egress": ["operation", "id", "kind"],
  "set-endpoint-media": ["operation", "id", "kind", "value"],
  "set-litert": ["operation", "python", "wheelDir", "cpuList"],
  "store-media-canary": ["operation", "id", "modality"],
};
const MEDIA_KINDS = ["mediaEmbedding", "description"];
/** The operations of the admin interface (spec 7.1). */
export const INSTANCE_OPERATIONS = Object.freeze(Object.keys(OPERATION_FIELDS));

// Codes an operation may return; everything else is logged and reported as "failed".
const ACTION_ERRORS = new Set(["denied_value", "instance_in_use", "endpoint_exists", "endpoint_unknown", "not_ready", "capability_missing",
  "config_write_unavailable", "runtime_unavailable", "reserved", "profile_exists", "profile_unknown", "invalid_model", "unsupported_platform",
  "download_busy", "sha256_mismatch", "size_mismatch", "unsafe_redirect", "unsafe_artifact", "artifact_not_pinned",
  "non_commercial_license_acknowledgement_required", "download_failed", "invalid-url", "scheme", "credentials", "forbidden-address",
  "http-public", "resolved-address", "invalid-model", "invalid-key-env", "forbidden-key-env", "invalid-key-ref", "key-conflict",
  "invalid-timeout", "python_missing", "python_unsupported", "venv_failed", "wheels_missing", "pip_failed", "pip_check_failed", "import_failed",
  "lock_mismatch", "threads_required"]);

const isText = value => typeof value === "string" && value.length > 0 && value.length <= 4096;
const optText = value => value === undefined || isText(value);
const optInt = value => value === undefined || Number.isInteger(value);
const optBool = value => value === undefined || typeof value === "boolean";
const isSlot = value => INSTANCE_SLOTS.includes(value);

/**
 * Strict field check of one admin request. Unknown keys, wrong types and values outside the closed sets throw denied_value.
 * @param {unknown} raw Request with an `operation`.
 * @returns {object} The same request.
 */
export function validateInstanceRequest(raw) {
  const operation = raw?.operation;
  if (typeof operation !== "string" || !Object.hasOwn(OPERATION_FIELDS, operation) || typeof raw !== "object"
    || Object.keys(raw).some(key => !OPERATION_FIELDS[operation].includes(key))) throw decisionError("denied_value");
  const ok = (() => {
    switch (operation) {
      case "add":
        return isText(raw.id) && isText(raw.baseUrl) && optText(raw.label) && optText(raw.backend) && optInt(raw.priority)
          && optText(raw.model) && optText(raw.apiKeyEnv) && optText(raw.apiKeyRef) && optInt(raw.timeoutMs) && optInt(raw.maxConcurrent)
          && optBool(raw.enabled) && optText(raw.embeddingProfile) && optText(raw.embeddingModel) && optText(raw.modelSha256)
          && optBool(raw.acknowledgeEgress);
      case "remove": case "acknowledge-egress": case "revoke-egress": case "profile-remove":
        return isText(raw.id);
      case "update":
        return isText(raw.id) && optText(raw.label) && optInt(raw.priority) && optBool(raw.enabled)
          && (raw.model === undefined || typeof raw.model === "string") && optInt(raw.timeoutMs) && optInt(raw.maxConcurrent)
          && (raw.key === undefined || raw.key === null || (typeof raw.key === "object" && !Array.isArray(raw.key)
            && Object.keys(raw.key).every(key => key === "apiKeyEnv" || key === "apiKeyRef") && optText(raw.key.apiKeyEnv) && optText(raw.key.apiKeyRef)));
      case "profile-add":
        return Boolean(raw.profile) && typeof raw.profile === "object" && !Array.isArray(raw.profile);
      case "set-use":
        return USES.includes(raw.use) && USE_MODES.includes(raw.mode);
      case "probe":
        return optText(raw.id) && optBool(raw.deep);
      case "install":
        return isSlot(raw.slot) && optText(raw.model) && optText(raw.file) && optText(raw.sha256) && optText(raw.profile) && optBool(raw.acceptLicense)
          && optText(raw.mmproj) && optBool(raw.allowWheelDownload)
          && (raw.file === undefined) === (raw.sha256 === undefined) && (raw.file === undefined) === (raw.profile === undefined)
          && !(raw.file !== undefined && raw.model !== undefined);
      case "cancel-install": case "uninstall": case "start": case "stop": case "restart":
        return isSlot(raw.slot);
      case "acknowledge-media-egress": case "revoke-media-egress":
        return isText(raw.id) && MEDIA_KINDS.includes(raw.kind);
      case "set-endpoint-media":
        return isText(raw.id) && MEDIA_KINDS.includes(raw.kind) && (raw.value === null || (Boolean(raw.value) && typeof raw.value === "object" && !Array.isArray(raw.value)));
      case "set-litert":
        return ["python", "wheelDir", "cpuList"].every(key => raw[key] === undefined || raw[key] === null || isText(raw[key]))
          && ["python", "wheelDir", "cpuList"].some(key => raw[key] !== undefined);
      case "store-media-canary":
        return isText(raw.id) && (raw.modality === "image" || raw.modality === "audio");
      case "set-local":
        return (raw.threads === undefined || raw.threads === null || (Number.isInteger(raw.threads) && raw.threads >= 1 && raw.threads <= 1024))
          && (raw.wire === undefined || raw.wire === "systemone" || raw.wire === "chat")
          && (raw.threads !== undefined || raw.wire !== undefined);
      default:
        return false;
    }
  })();
  if (!ok) throw decisionError("denied_value");
  return raw;
}

/**
 * The backend of the instance's managed part, shared by the CLI and the dashboard. It holds its own copy of the
 * `localInference` block: a write with afterWrite mode "none" does not refresh the host's live configuration.
 * Without the block the controller is dormant: it starts nothing and keeps no timer.
 * @param {{cfg?: object, stateRoot: string, supervisor: object, preparation: object, runtime?: object|null, logger?: object,
 *   env?: object, resolveHost?: Function, notifySlots?: () => void, cores?: number}} options
 *   cfg is the plugin config; runtime is the instance runtime of the generation that owns the controller.
 * @returns {{awake: Function, start: Function, reconcile: Function, replaceConfig: Function, attach: Function, snapshot: Function,
 *   apply: Function, slotList: Function, stop: Function, supervisor: object}}
 */
export function createInstanceController({
  cfg = {}, stateRoot, supervisor, preparation, runtime = null, logger, env = process.env, resolveHost, notifySlots, cores,
  litert: litertInstall = null, litertOptions = {},
} = {}) {
  let block = cfg.localInference;
  let embeddingConfig = cfg.embedding;
  let descriptionEnabled = cfg.mediaSpace?.describe?.enabled === true;
  let live = runtime;
  let notify = notifySlots ?? (() => {});
  let normalizedCache = null;
  let actionTail = Promise.resolve();
  let stopped = false;
  let suspended = false;
  let runtimeStarted = false;
  let invalidWarned = false;
  let litert = litertInstall;
  let litertLoading = null;
  supervisor.onChange?.(() => notify());

  const embeddingProvider = () => embeddingConfig?.provider;
  function normalized() {
    if (normalizedCache && normalizedCache.block === block && normalizedCache.provider === embeddingProvider()) return normalizedCache.value;
    let value = null;
    try {
      value = normalizeLocalInferenceConfig(block, { embeddingProvider: embeddingProvider() });
      invalidWarned = false;
    } catch (error) {
      if (!invalidWarned) logger?.warn?.(`plur1bus local inference: config_invalid ${describeError(error)}`.trim());
      invalidWarned = true;
    }
    normalizedCache = { block, provider: embeddingProvider(), value };
    return value;
  }

  const chatRef = config => ({ slot: "chat", model: config.local.slots.chat.model });
  const embeddingRef = (config) => {
    const profile = resolveProfile(config, config.local.slots.embedding.profile);
    return profile ? { slot: "embedding", profile } : null;
  };
  const mediaRef = (config) => {
    const model = config.local.slots.media?.model;
    return model ? { slot: "media", model } : null;
  };
  const visionRef = (config) => {
    const { model, mmproj } = config.local.slots.vision ?? {};
    return model && mmproj ? { slot: "vision", model, mmproj } : null;
  };
  /**
   * The LiteRT-LM installer is a module of its own that only a media slot needs: it is imported on first use (an admin action or a
   * configured media slot), never at registration. Resolves once it is ready; a failed import is logged and leaves the slot missing.
   */
  function loadLitert() {
    if (litert) return Promise.resolve(litert);
    litertLoading ??= import("../../lib/local-inference/litert-install.js").then((module) => {
      litert = module.createLitertInstall({ stateRoot, logger, ...litertOptions });
      return litert;
    }).catch((error) => {
      litertLoading = null;
      logger?.warn?.(`plur1bus local inference: litert_unavailable ${error?.code ?? ""}`.trim());
      return null;
    });
    return litertLoading;
  }
  /** Load the installer in the background and apply the slot targets again once it is there. */
  function loadLitertThenReconcile() {
    if (litert || litertLoading) return;
    void loadLitert().then((loaded) => { if (loaded && !stopped) { reconcile(); notify(); } });
  }
  function filesOf(ref) {
    if (!ref) return { state: "missing", bytesCompleted: 0, bytesTotal: 0, acceptedAt: null, errorCode: null };
    try {
      if (ref.slot === "media") {
        if (!litert) return { state: "missing", bytesCompleted: 0, bytesTotal: 0, acceptedAt: null, errorCode: null };
        return litert.status(ref.model);
      }
      return preparation.status(ref);
    } catch {
      return { state: "failed", bytesCompleted: 0, bytesTotal: 0, acceptedAt: null, errorCode: "invalid_model" };
    }
  }

  /** True when something is configured that could need the controller: an endpoint, a profile, a purpose or a slot, or an installed model. */
  function awake() {
    if (stopped || block === undefined || block === null) return false;
    const config = normalized();
    if (!config) return false;
    return config.endpoints.length > 0 || config.embeddingProfiles.length > 0 || anyUseActive(config)
      || config.local.slots.chat.run || config.local.slots.embedding.run || preparation.installedCount() > 0
      || config.local.slots.media?.run === true || config.local.slots.vision?.run === true;
  }

  /** Apply the stored target state: only slots with run:true and installed files get a process. */
  function reconcile() {
    const config = normalized();
    const wanted = {};
    if (config && !stopped && !suspended) {
      const chat = chatRef(config);
      if (config.local.slots.chat.run && filesOf(chat).state === "ready") wanted.chat = chat;
      const embedding = embeddingRef(config);
      if (embedding && config.local.slots.embedding.run && filesOf(embedding).state === "ready") wanted.embedding = embedding;
      // media and vision only run with an explicitly set thread count (there is no default for them); never started by a turn or a probe.
      const explicit = Number.isInteger(config.local.threads);
      const media = mediaRef(config);
      if (media && litertCatalogModel(media.model)?.purpose === "embedding" && config.local.slots.media.run && explicit) {
        if (!litert) loadLitertThenReconcile();
        else if (filesOf(media).state === "ready") wanted.media = media;
      }
      const vision = visionRef(config);
      if (vision && descriptionEnabled && config.local.slots.vision.run && explicit && filesOf(vision).state === "ready") wanted.vision = vision;
    }
    const threads = instanceThreads({ threads: config?.local.threads, slots: Object.keys(wanted), cores });
    const selectedSlots = supervisor.list?.() ?? [];
    for (const slot of INSTANCE_SLOTS) {
      const ref = wanted[slot];
      if (!ref) {
        // The media slots are only touched when they are configured or still selected: an instance without them behaves as before.
        if ((slot !== "media" && slot !== "vision") || config?.local.slots[slot] || selectedSlots.some(entry => entry.slot === slot)) supervisor.select(slot, null);
        continue;
      }
      if (slot === "chat") {
        const model = chatModels().find(entry => entry.id === ref.model);
        supervisor.select(slot, { key: `chat:${ref.model}:${model.sha256}:${threads.chat}`, model: ref.model, profileId: null,
          artifactSha256: model.sha256, threads: threads.chat, prepare: signal => preparation.prepare(ref, signal) });
      } else if (slot === "media") {
        const model = litertCatalogModel(ref.model);
        // The media identity only counts for a profile with a media block whose file hash is this model's.
        const profile = localMediaProfile(config);
        supervisor.select(slot, { key: `media:${ref.model}:${model.sha256}:${profile?.id ?? ""}:${threads.media}:${config.local.litert?.cpuList ?? ""}`,
          backend: "litert-lm", model: model.requestModel, profileId: profile?.id ?? null, artifactSha256: model.sha256, threads: threads.media,
          cpuList: config.local.litert?.cpuList ?? null, prepare: signal => litert.prepare(ref.model, signal) });
      } else if (slot === "vision") {
        const model = visionCatalogModel(ref.model);
        supervisor.select(slot, { key: `vision:${ref.model}:${ref.mmproj}:${threads.vision}`, model: ref.model, profileId: null,
          artifactSha256: model.sha256, threads: threads.vision, prepare: signal => preparation.prepare(ref, signal) });
      } else {
        const { profile } = ref;
        supervisor.select(slot, { key: `embedding:${profile.id}:${profile.artifactSha256}:${profile.pooling}:${profile.tokenCap ?? ""}:${threads.embedding}`,
          model: profile.model, profileId: profile.id, artifactSha256: profile.artifactSha256, threads: threads.embedding,
          embedding: { pooling: profile.pooling, tokenCap: profile.tokenCap }, prepare: signal => preparation.prepare(ref, signal) });
      }
    }
  }

  function syncRuntime() {
    if (!live) return;
    try {
      live.replaceConfig(block, { embeddingProvider: embeddingProvider() });
    } catch (error) {
      logger?.warn?.(`plur1bus local inference: runtime_config_refused ${describeError(error)}`.trim());
    }
  }

  function bringUp() {
    if (live && !runtimeStarted) {
      live.start();
      runtimeStarted = true;
    }
    if (live && normalized()?.configured) setRegistry(live);
  }

  function writerFor(writer) {
    if (typeof writer?.updateLocalInference !== "function") throw decisionError("config_write_unavailable");
    return writer;
  }

  /**
   * Rewrite the block through `edit(currentBlock)`, computed from the block the writer read from the file so that a hand
   * edit is not undone by this write. The stored block becomes the controller's own copy.
   */
  async function writeBlock(writer, edit) {
    let meta;
    const stored = await writerFor(writer).updateLocalInference((current) => {
      const result = edit(current);
      if (!result.ok) throw Object.assign(decisionError(result.reason), { rejection: result });
      meta = result;
      return result.next;
    });
    block = stored;
    syncRuntime();
    bringUp();
    return meta ?? {};
  }

  const slotRef = (config, slot) => (slot === "chat" ? chatRef(config) : slot === "media" ? mediaRef(config)
    : slot === "vision" ? visionRef(config) : embeddingRef(config));

  async function perform(raw, writer) {
    const request = validateInstanceRequest(raw);
    if (stopped) throw decisionError("runtime_unavailable");
    const ctx = { embeddingProvider: embeddingProvider() };
    const current = () => {
      const config = normalized();
      if (!config) throw decisionError("denied_value");
      return config;
    };
    switch (request.operation) {
      case "add": {
        const checked = await checkEndpointAtAdd({ baseUrl: request.baseUrl, model: request.model, apiKeyEnv: request.apiKeyEnv,
          apiKeyRef: request.apiKeyRef, timeoutMs: request.timeoutMs }, { resolveHost });
        if (!checked.ok) return { ok: false, code: ACTION_ERRORS.has(checked.reason) ? checked.reason : "denied_value", reason: checked.reason };
        const { operation: _operation, acknowledgeEgress, ...input } = request;
        const meta = await writeBlock(writer, config => withEndpoint(config, input, { acknowledgeEgress: acknowledgeEgress === true, ...ctx }));
        // The deep probe sends constants only and belongs to adding an endpoint; a failing probe does not undo the add.
        let probe = null;
        if (live) {
          try {
            const [report] = await live.probe({ id: request.id, deep: true });
            probe = report ? { ok: report.ok, code: report.code, state: report.state } : null;
          } catch (error) {
            logger?.debug?.(`plur1bus local inference: add_probe_failed ${error?.code ?? ""}`.trim());
          }
        }
        return { ok: true, code: "added", id: request.id, host: meta.host, warnings: checked.warnings, egressRequired: request.acknowledgeEgress !== true, probe };
      }
      case "remove": {
        await writeBlock(writer, config => withoutEndpoint(config, request.id));
        let audited = false;
        try {
          audited = await preparation.audit({ event: "inference.endpoint_removed", id: request.id, timestamp: new Date().toISOString() });
        } catch {
          logger?.warn?.("plur1bus local inference: audit_log_unavailable");
        }
        return { ok: true, code: audited ? "removed" : "removed_audit_failed", id: request.id };
      }
      case "update": {
        const { operation: _operation, id, ...patch } = request;
        await writeBlock(writer, config => updateEndpoint(config, id, patch, ctx));
        return { ok: true, code: "updated", id };
      }
      case "acknowledge-egress": case "revoke-egress": {
        const on = request.operation === "acknowledge-egress";
        const meta = await writeBlock(writer, config => withEndpointEgress(config, request.id, on));
        return { ok: true, code: request.operation.replace(/-/g, "_"), id: request.id, host: meta.host };
      }
      case "profile-add":
        await writeBlock(writer, config => withProfile(config, request.profile, ctx));
        return { ok: true, code: "profile_added", id: request.profile.id };
      case "profile-remove":
        await writeBlock(writer, config => withoutProfile(config, request.id, { embeddingInstanceProfile: embeddingConfig?.instance?.profile }));
        return { ok: true, code: "profile_removed", id: request.id };
      case "set-use":
        await writeBlock(writer, config => withUse(config, request.use, request.mode, ctx));
        bringUp();
        reconcile();
        return { ok: true, code: "use_set", use: request.use, mode: request.mode };
      case "probe": {
        if (!live) throw decisionError("runtime_unavailable");
        const reports = await live.probe({ ...(request.id ? { id: request.id } : {}), deep: request.deep === true });
        return { ok: true, code: "probed", reports };
      }
      case "install": {
        const config = current();
        if (request.file !== undefined) {
          if (request.slot !== "embedding") throw decisionError("denied_value");
          const profile = resolveProfile(config, request.profile);
          if (!profile) throw decisionError("profile_unknown");
          const job = await preparation.installFile({ profile, file: request.file, sha256: request.sha256, acceptLicense: request.acceptLicense });
          await writeBlock(writer, edit => withSlot(edit, "embedding", { profile: profile.id }, ctx));
          afterJob(job);
          return { ok: true, code: "install_started", slot: "embedding", profile: profile.id };
        }
        if (request.slot === "embedding") {
          const id = request.model ?? config.local.slots.embedding.profile;
          const profile = id ? resolveProfile(config, id) : null;
          if (!profile) throw decisionError("invalid_model");
          // Only a profile whose hash names a catalog pin downloads; a name alone never starts a download.
          if (!embeddingCatalogBySha(profile.artifactSha256)) return { ok: false, code: "artifact_not_pinned" };
          const job = await preparation.install({ slot: "embedding", profile, acceptLicense: request.acceptLicense });
          await writeBlock(writer, edit => withSlot(edit, "embedding", { profile: profile.id }, ctx));
          afterJob(job);
          return { ok: true, code: "install_started", slot: "embedding", profile: profile.id };
        }
        if (request.slot === "media") {
          const model = request.model ?? config.local.slots.media?.model ?? "embeddinggemma2-litertlm";
          if (litertCatalogModel(model)?.purpose !== "embedding") throw decisionError("invalid_model");
          const installer = await loadLitert();
          if (!installer) throw decisionError("runtime_unavailable");
          // The wheel download is its own confirmed action: without allowWheelDownload nothing is fetched from the package hosts.
          const job = await installer.install({ model, python: config.local.litert?.python, wheelDir: config.local.litert?.wheelDir,
            allowWheelDownload: request.allowWheelDownload === true });
          if (model !== config.local.slots.media?.model) await writeBlock(writer, edit => withSlot(edit, "media", { model }, ctx));
          afterJob(job);
          return { ok: true, code: "install_started", slot: "media", model };
        }
        if (request.slot === "vision") {
          const model = request.model ?? config.local.slots.vision?.model ?? "gemma4-e2b-q4_0";
          const mmproj = request.mmproj ?? config.local.slots.vision?.mmproj ?? "gemma4-e2b-mmproj-q8_0";
          const job = await preparation.install({ slot: "vision", model, mmproj, acceptLicense: request.acceptLicense });
          if (model !== config.local.slots.vision?.model || mmproj !== config.local.slots.vision?.mmproj) {
            await writeBlock(writer, edit => withSlot(edit, "vision", { model, mmproj }, ctx));
          }
          afterJob(job);
          return { ok: true, code: "install_started", slot: "vision", model };
        }
        const model = request.model ?? config.local.slots.chat.model;
        const job = await preparation.install({ slot: "chat", model, acceptLicense: request.acceptLicense });
        if (model !== config.local.slots.chat.model) await writeBlock(writer, edit => withSlot(edit, "chat", { model }, ctx));
        afterJob(job);
        return { ok: true, code: "install_started", slot: "chat", model };
      }
      case "cancel-install": {
        const ref = slotRef(current(), request.slot);
        const cancelled = !ref ? false : ref.slot === "media" ? await (await loadLitert())?.cancel(ref.model) ?? false : await preparation.cancel(ref);
        return { ok: true, code: cancelled ? "install_cancelled" : "install_unchanged", slot: request.slot };
      }
      case "uninstall": {
        const config = current();
        const ref = slotRef(config, request.slot);
        if (!ref) throw decisionError("not_ready");
        suspended = true;
        let audited;
        try {
          if (config.local.slots[request.slot]?.run) await writeBlock(writer, edit => withSlot(edit, request.slot, { run: false }, ctx));
          await supervisor.stopSlot(request.slot);
          audited = ref.slot === "media" ? await (await loadLitert())?.remove(ref.model) : await preparation.remove(ref);
        } finally {
          suspended = false;
          reconcile();
        }
        return { ok: true, code: audited === false ? "uninstalled_audit_failed" : "uninstalled", slot: request.slot };
      }
      case "start": {
        const config = current();
        const ref = slotRef(config, request.slot);
        if (request.slot === "vision" && !descriptionEnabled) throw decisionError("not_ready");
        if (ref?.slot === "media") {
          if (litertCatalogModel(ref.model)?.purpose !== "embedding") throw decisionError("invalid_model");
          await loadLitert();
        }
        if (!ref || filesOf(ref).state !== "ready") throw decisionError("not_ready");
        // media and vision have no default thread count: an administrator sets it (set-local) before they can start.
        if ((request.slot === "media" || request.slot === "vision") && !Number.isInteger(config.local.threads)) throw decisionError("threads_required");
        await writeBlock(writer, edit => withSlot(edit, request.slot, { run: true }, ctx));
        reconcile();
        return { ok: true, code: "started", slot: request.slot };
      }
      case "stop": {
        await writeBlock(writer, edit => withSlot(edit, request.slot, { run: false }, ctx));
        reconcile();
        await supervisor.stopSlot(request.slot);
        return { ok: true, code: "stopped", slot: request.slot };
      }
      case "restart":
        if (request.slot === "vision" && !descriptionEnabled) throw decisionError("not_ready");
        return { ok: true, code: supervisor.restart(request.slot) ? "restart_started" : "restart_unchanged", slot: request.slot };
      case "acknowledge-media-egress": case "revoke-media-egress": {
        const on = request.operation === "acknowledge-media-egress";
        const meta = await writeBlock(writer, edit => withEndpointMediaEgress(edit, request.id, request.kind, on));
        return { ok: true, code: request.operation.replace(/-/g, "_"), id: request.id, kind: request.kind, host: meta.host };
      }
      case "set-endpoint-media": {
        await writeBlock(writer, edit => withEndpointMedia(edit, request.id, request.kind, request.value, ctx));
        return { ok: true, code: request.value === null ? "endpoint_media_removed" : "endpoint_media_set", id: request.id, kind: request.kind };
      }
      case "set-litert": {
        const { operation: _operation, ...patch } = request;
        await writeBlock(writer, edit => withLitert(edit, patch, ctx));
        reconcile();
        return { ok: true, code: "litert_set" };
      }
      case "store-media-canary": {
        if (!live) throw decisionError("runtime_unavailable");
        const config = current();
        const endpoint = config.endpoints.find(entry => entry.id === request.id);
        const profileId = endpoint?.mediaEmbedding?.profile;
        if (!profileId) throw decisionError("endpoint_unknown");
        // Only the fixed probe constant is sent, and only to an endpoint with its own media acknowledgement (the runtime refuses otherwise).
        const reference = await live.mediaCanaryReference({ id: request.id, modality: request.modality });
        if (!reference.ok) return { ok: false, code: reference.code === "no-candidate" ? "not_ready" : reference.code === "capability-missing" ? "capability_missing" : "failed", reason: reference.code };
        await writeBlock(writer, edit => withProfileMediaCanary(edit, profileId, request.modality, reference.vector));
        return { ok: true, code: "media_canary_stored", id: request.id, modality: request.modality, profile: profileId };
      }
      case "set-local": {
        const { operation: _operation, ...patch } = request;
        await writeBlock(writer, edit => withLocal(edit, patch, ctx));
        reconcile();
        return { ok: true, code: "local_set" };
      }
      default:
        throw decisionError("denied_value");
    }
  }

  // Files may arrive after the job; a slot with run:true then starts. Failures are logged by the job itself.
  function afterJob(job) {
    void (async () => {
      try {
        await job.done;
        reconcile();
      } catch {
        logger?.warn?.("plur1bus local inference: install_follow_up_failed");
      }
    })();
  }

  return {
    awake,
    reconcile,
    /** Start the runtime's probing and apply the stored slot targets. Only call on a configured, awake controller. */
    start() {
      bringUp();
      reconcile();
    },
    /**
     * Take over a new generation's runtime after a plugin reload.
     * @param {{runtime: object|null, notifySlots?: () => void}} next
     */
    attach(next) {
      if (live && live !== next.runtime) {
        // The previous generation's scheduler must not outlive the reload.
        live.stop();
        clearRegistry(live);
      }
      live = next.runtime;
      notify = next.notifySlots ?? (() => {});
      runtimeStarted = false;
    },
    /** Hot reload: adopt the new plugin config. */
    replaceConfig(next) {
      block = next.localInference;
      embeddingConfig = next.embedding;
      descriptionEnabled = next.mediaSpace?.describe?.enabled === true;
      syncRuntime();
      if (awake()) bringUp();
      reconcile();
      notify();
    },
    /** The slots as the instance runtime reads them. */
    slotList: () => supervisor.list(),
    supervisor,
    /** Status without any secret: configured state, slot targets, installed files, process states. */
    snapshot() {
      const config = normalized();
      const processes = supervisor.snapshot();
      const configured = block !== undefined && block !== null;
      const slots = {};
      // media and vision appear only when the block configures them, so an instance without them reports exactly what it did before.
      const shown = INSTANCE_SLOTS.filter(slot => slot === "chat" || slot === "embedding" || (config && config.local.slots[slot]));
      if (config?.local.slots.media && !litert && !litertLoading) void loadLitert().then(loaded => { if (loaded && !stopped) notify(); });
      for (const slot of shown) {
        const ref = config ? slotRef(config, slot) : null;
        const run = config ? config.local.slots[slot].run : false;
        const needsThreads = (slot === "media" || slot === "vision") && run && !Number.isInteger(config?.local.threads);
        slots[slot] = {
          run,
          ...(slot === "chat" ? { model: config?.local.slots.chat.model ?? DEFAULT_CHAT_MODEL }
            : slot === "embedding" ? { profile: config?.local.slots.embedding.profile ?? null }
              : slot === "media" ? { model: config.local.slots.media.model }
                : { model: config.local.slots.vision.model, mmproj: config.local.slots.vision.mmproj }),
          files: filesOf(ref),
          process: { state: processes[slot].state, errorCode: needsThreads ? "threads_required" : processes[slot].errorCode,
            ...(processes[slot].output ? { output: processes[slot].output } : {}) },
        };
      }
      const threads = instanceThreads({ threads: config?.local.threads, slots: shown.filter(slot => slots[slot].run), cores });
      return {
        configured, valid: configured ? Boolean(config) : true, awake: awake(), slots, threads,
        models: chatModels().map(model => ({
          id: model.id, label: model.model, size: model.size, license: model.license, licenseUrl: model.licenseUrl,
          requiresLicense: model.commercialUse === false, seconds: model.seconds, timeSeconds: model.timeSeconds,
          ...filesOf({ slot: "chat", model: model.id }),
        })),
      };
    },
    /**
     * Run one admin operation (spec 7.1). Operations are serialized; config writes and destructive actions never overlap.
     * @param {object} request One of INSTANCE_OPERATIONS with its fields.
     * @param {{updateLocalInference: Function}|null} writer Config writer.
     * @returns {Promise<{ok: boolean, code: string}>}
     */
    apply(request, writer) {
      const current = actionTail.then(async () => {
        try {
          return await perform(request, writer);
        } catch (error) {
          if (error?.rejection) {
            const { reason, detail } = error.rejection;
            return { ok: false, code: ACTION_ERRORS.has(reason) ? reason : "denied_value", ...(reason ? { reason } : {}), ...(detail ? { detail } : {}) };
          }
          const code = ACTION_ERRORS.has(error?.code) ? error.code : "failed";
          if (code === "failed") logger?.warn?.("plur1bus local inference: admin_action_failed");
          return { ok: false, code };
        }
      });
      actionTail = current;
      return current;
    },
    async stop() {
      stopped = true;
      if (live) {
        live.stop();
        clearRegistry(live);
      }
      await Promise.all([supervisor.stop(), preparation.stop(), litert?.stop()]);
      await actionTail;
      await Promise.all([supervisor.stop(), preparation.stop(), litert?.stop()]);
    },
  };
}

function configWriter(api) {
  const config = api.runtime?.config;
  if (typeof config?.mutateConfigFile !== "function") return null;
  return {
    /**
     * Rewrite localInference through update(current) and return the stored block. The caller keeps the result
     * in memory because a none-mode write does not refresh the host's live configuration.
     */
    async updateLocalInference(update) {
      let next;
      await config.mutateConfigFile({
        afterWrite: { mode: "none", reason: "PLUR1BUS applies the local inference instance in the running Gateway" },
        mutate(draft) {
          const entry = draft?.plugins?.entries?.[PLUGIN_ID];
          if (!entry || typeof entry !== "object") throw decisionError("config_write_unavailable");
          entry.config ??= {};
          next = update(entry.config.localInference);
          entry.config.localInference = next;
        },
      });
      return next;
    },
  };
}

/**
 * Register the shared inference instance of one Gateway generation. Returns the instance handle (or null outside full
 * registration). Without `localInference` in the config nothing starts, no timer is kept and no owner is published.
 * @param {{api: object, cfg: object, stateRoot: string, logger?: object, env?: object, supervisorOptions?: object,
 *   preparationOptions?: object, runtimeOptions?: object, litertOptions?: object}} options The `*Options` objects are injection points for tests.
 * @returns {null|{runtime: () => object|null, snapshot: Function, apply: Function, decisionHandle: Function, probe: Function,
 *   acquire: Function, tryAcquire: Function, requestJson: Function, onChange: Function, registerLifecycle: Function}}
 */
export function registerLocalInference({
  api, cfg = {}, stateRoot, logger, env = process.env, supervisorOptions = {}, preparationOptions = {}, runtimeOptions = {}, litertOptions = {},
} = {}) {
  if ((api.registrationMode && api.registrationMode !== "full") || typeof api.registerService !== "function") return null;
  const root = resolve(stateRoot);
  const writer = configWriter(api);
  const artifact = runtimeArtifact();
  const token = Symbol(SERVICE_ID);
  const slotListeners = new Set();
  const notifySlots = () => {
    for (const listener of [...slotListeners]) {
      try { listener(); }
      catch { logger?.warn?.("plur1bus local inference: listener_failed"); }
    }
  };
  let lifecycleReady = false;

  function current() {
    const owner = globalThis[OWNER];
    return owner?.root === root && !owner.closing ? owner.controller : null;
  }
  const slots = {
    list: () => current()?.slotList() ?? [],
    onChange(listener) {
      slotListeners.add(listener);
      return () => slotListeners.delete(listener);
    },
  };

  let instanceRuntime;
  try {
    instanceRuntime = createInstanceRuntime({ config: cfg.localInference, embeddingProvider: cfg.embedding?.provider, env, logger, slots, decisionHandleFactory: createDecisionHandle, ...runtimeOptions });
  } catch (error) {
    // An invalid block must not stop the gateway: the instance stays inert and the reason is logged.
    logger?.warn?.(`plur1bus local inference: config_invalid ${describeError(error)}`.trim());
    instanceRuntime = createInstanceRuntime({ config: undefined, embeddingProvider: undefined, env, logger, slots, decisionHandleFactory: createDecisionHandle, ...runtimeOptions });
  }

  const makeController = () => createInstanceController({
    cfg, stateRoot: root, logger, env, runtime: instanceRuntime, notifySlots,
    supervisor: createInstanceSupervisor({ logger, ...supervisorOptions }),
    preparation: createInstancePreparation({ stateRoot: root, runtime: artifact, extract: extractDecisionRuntime, logger, ...preparationOptions }),
    resolveHost: runtimeOptions.fetchers?.resolveHost, litertOptions,
  });
  const dormant = makeController();

  function shutDown(owner) {
    if (owner.closing) return owner.closing;
    clearTimeout(owner.timer);
    owner.closing = owner.controller.stop();
    void owner.closing.then(() => {
      if (globalThis[OWNER] === owner) delete globalThis[OWNER];
    }).catch(() => logger?.warn?.("plur1bus local inference: shutdown_failed"));
    return owner.closing;
  }

  /**
   * Take or create the process-wide owner. Unless `force` (an explicit admin operation), a dormant configuration creates nothing.
   * @returns {Promise<object|null>} The live controller, or null while dormant.
   */
  async function activate({ force = false } = {}) {
    const owner = globalThis[OWNER];
    if (owner?.root === root && !owner.closing) {
      clearTimeout(owner.timer);
      if (owner.token !== token) {
        owner.token = token;
        owner.controller.attach({ runtime: instanceRuntime, notifySlots });
        owner.controller.replaceConfig(cfg);
      }
      return owner.controller;
    }
    if (owner) {
      await shutDown(owner);
      return activate({ force });
    }
    const controller = makeController();
    if (!force && !controller.awake()) return null;
    globalThis[OWNER] = { root, token, controller };
    controller.start();
    return controller;
  }

  function activateService() {
    void activate().catch(() => logger?.warn?.("plur1bus local inference: activation_failed"));
  }

  async function apply(request) {
    if (!lifecycleReady) return { ok: false, code: "runtime_unavailable" };
    try {
      validateInstanceRequest(request);
    } catch {
      return { ok: false, code: "denied_value" };
    }
    // An explicit admin operation may bring a dormant instance up; nothing else does.
    const controller = await activate({ force: true }).catch(() => null);
    if (!controller) return { ok: false, code: "runtime_unavailable" };
    return controller.apply(request, writer);
  }

  const delegate = name => (...args) => instanceRuntime[name](...args);
  return {
    /** The instance runtime of this generation (for the embedding provider's registry and consumers). */
    runtime: () => instanceRuntime,
    snapshot: () => ({ ...(current() ?? dormant).snapshot(), writable: Boolean(writer && lifecycleReady), instance: instanceRuntime.snapshot() }),
    apply,
    decisionHandle: base => instanceRuntime.decisionHandle(base),
    probe: delegate("probe"), acquire: delegate("acquire"), tryAcquire: delegate("tryAcquire"), requestJson: delegate("requestJson"),
    onChange: delegate("onChange"),
    registerLifecycle() {
      lifecycleReady = true;
      api.on?.("gateway_start", activateService, { timeoutMs: 5_000 });
      api.on?.("gateway_stop", () => {
        const owner = globalThis[OWNER];
        if (owner?.root === root) return shutDown(owner);
      }, { timeoutMs: 30_000 });
      api.registerService({
        id: SERVICE_ID,
        start: activateService,
        stop() {
          const owner = globalThis[OWNER];
          if (owner?.token !== token || owner.closing) return;
          if (!api.on) return shutDown(owner);
          // OpenClaw stops generation services before starting replacements.
          // Keep this process-owned resource available for the successor.
          owner.timer = setTimeout(() => {
            if (owner.token === token) void shutDown(owner).catch(() => logger?.warn?.("plur1bus local inference: shutdown_failed"));
          }, RELOAD_GRACE_MS);
          owner.timer.unref?.();
        },
      });
    },
  };
}
