import { resolve } from "node:path";
import { chatModels } from "../../lib/local-inference/artifacts.js";
import { anyUseActive, DEFAULT_CHAT_MODEL, normalizeLocalInferenceConfig, USE_MODES, USES } from "../../lib/local-inference/config.js";
import { checkEndpointAtAdd } from "../../lib/local-inference/endpoint-policy.js";
import { createInstancePreparation } from "../../lib/local-inference/preparation.js";
import { resolveProfile } from "../../lib/local-inference/profiles.js";
import { clear as clearRegistry, setCurrent as setRegistry } from "../../lib/local-inference/registry.js";
import { createInstanceRuntime } from "../../lib/local-inference/runtime.js";
import { createDecisionHandle } from "../../lib/local-inference/decision-handle.js";
import {
  updateEndpoint, withEndpoint, withEndpointEgress, withLocal, withoutEndpoint, withoutProfile, withProfile, withSlot, withUse,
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
  install: ["operation", "slot", "model", "file", "sha256", "profile", "acceptLicense"],
  "cancel-install": ["operation", "slot"],
  uninstall: ["operation", "slot"],
  start: ["operation", "slot"],
  stop: ["operation", "slot"],
  restart: ["operation", "slot"],
  "set-local": ["operation", "threads", "wire"],
};
/** The operations of the admin interface (spec 7.1). */
export const INSTANCE_OPERATIONS = Object.freeze(Object.keys(OPERATION_FIELDS));

// Codes an operation may return; everything else is logged and reported as "failed".
const ACTION_ERRORS = new Set(["denied_value", "instance_in_use", "endpoint_exists", "endpoint_unknown", "not_ready", "capability_missing",
  "config_write_unavailable", "runtime_unavailable", "reserved", "profile_exists", "profile_unknown", "invalid_model", "unsupported_platform",
  "download_busy", "sha256_mismatch", "size_mismatch", "unsafe_redirect", "unsafe_artifact", "artifact_not_pinned",
  "non_commercial_license_acknowledgement_required", "download_failed", "invalid-url", "scheme", "credentials", "forbidden-address",
  "http-public", "resolved-address", "invalid-model", "invalid-key-env", "forbidden-key-env", "invalid-key-ref", "key-conflict",
  "invalid-timeout"]);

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
          && (raw.file === undefined) === (raw.sha256 === undefined) && (raw.file === undefined) === (raw.profile === undefined)
          && !(raw.file !== undefined && raw.model !== undefined);
      case "cancel-install": case "uninstall": case "start": case "stop": case "restart":
        return isSlot(raw.slot);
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
} = {}) {
  let block = cfg.localInference;
  let embeddingConfig = cfg.embedding;
  let live = runtime;
  let notify = notifySlots ?? (() => {});
  let normalizedCache = null;
  let actionTail = Promise.resolve();
  let stopped = false;
  let suspended = false;
  let runtimeStarted = false;
  let invalidWarned = false;
  supervisor.onChange?.(() => notify());

  const embeddingProvider = () => embeddingConfig?.provider;
  function normalized() {
    if (normalizedCache && normalizedCache.block === block && normalizedCache.provider === embeddingProvider()) return normalizedCache.value;
    let value = null;
    try {
      value = normalizeLocalInferenceConfig(block, { embeddingProvider: embeddingProvider() });
      invalidWarned = false;
    } catch (error) {
      if (!invalidWarned) logger?.warn?.(`plur1bus local inference: config_invalid ${error?.message ?? ""}`.trim());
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
  function filesOf(ref) {
    if (!ref) return { state: "missing", bytesCompleted: 0, bytesTotal: 0, acceptedAt: null, errorCode: null };
    try {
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
      || config.local.slots.chat.run || config.local.slots.embedding.run || preparation.installedCount() > 0;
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
    }
    const threads = instanceThreads({ threads: config?.local.threads, slots: Object.keys(wanted), cores });
    for (const slot of INSTANCE_SLOTS) {
      const ref = wanted[slot];
      if (!ref) {
        supervisor.select(slot, null);
        continue;
      }
      if (slot === "chat") {
        const model = chatModels().find(entry => entry.id === ref.model);
        supervisor.select(slot, { key: `chat:${ref.model}:${model.sha256}:${threads.chat}`, model: ref.model, profileId: null,
          artifactSha256: model.sha256, threads: threads.chat, prepare: signal => preparation.prepare(ref, signal) });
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
      logger?.warn?.(`plur1bus local inference: runtime_config_refused ${error?.message ?? ""}`.trim());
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

  const slotRef = (config, slot) => (slot === "chat" ? chatRef(config) : embeddingRef(config));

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
        preparation.audit({ event: "inference.endpoint_removed", id: request.id, timestamp: new Date().toISOString() });
        return { ok: true, code: "removed", id: request.id };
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
          const job = await preparation.installFile({ profile, file: request.file, sha256: request.sha256 });
          await writeBlock(writer, edit => withSlot(edit, "embedding", { profile: profile.id }, ctx));
          afterJob(job);
          return { ok: true, code: "install_started", slot: "embedding", profile: profile.id };
        }
        if (request.slot === "embedding") {
          const id = request.model ?? config.local.slots.embedding.profile;
          if (!id || !resolveProfile(config, id)) throw decisionError("invalid_model");
          // No embedding model is pinned in the repository: a name alone never starts a download.
          return { ok: false, code: "artifact_not_pinned" };
        }
        const model = request.model ?? config.local.slots.chat.model;
        const job = await preparation.install({ slot: "chat", model, acceptLicense: request.acceptLicense });
        if (model !== config.local.slots.chat.model) await writeBlock(writer, edit => withSlot(edit, "chat", { model }, ctx));
        afterJob(job);
        return { ok: true, code: "install_started", slot: "chat", model };
      }
      case "cancel-install": {
        const ref = slotRef(current(), request.slot);
        const cancelled = ref ? await preparation.cancel(ref) : false;
        return { ok: true, code: cancelled ? "install_cancelled" : "install_unchanged", slot: request.slot };
      }
      case "uninstall": {
        const config = current();
        const ref = slotRef(config, request.slot);
        if (!ref) throw decisionError("not_ready");
        suspended = true;
        try {
          if (config.local.slots[request.slot].run) await writeBlock(writer, edit => withSlot(edit, request.slot, { run: false }, ctx));
          await supervisor.stopSlot(request.slot);
          await preparation.remove(ref);
        } finally {
          suspended = false;
          reconcile();
        }
        return { ok: true, code: "uninstalled", slot: request.slot };
      }
      case "start": {
        const config = current();
        const ref = slotRef(config, request.slot);
        if (!ref || filesOf(ref).state !== "ready") throw decisionError("not_ready");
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
        return { ok: true, code: supervisor.restart(request.slot) ? "restart_started" : "restart_unchanged", slot: request.slot };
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
      for (const slot of INSTANCE_SLOTS) {
        const ref = config ? slotRef(config, slot) : null;
        slots[slot] = {
          run: config ? config.local.slots[slot].run : false,
          ...(slot === "chat" ? { model: config?.local.slots.chat.model ?? DEFAULT_CHAT_MODEL } : { profile: config?.local.slots.embedding.profile ?? null }),
          files: filesOf(ref),
          process: { state: processes[slot].state, errorCode: processes[slot].errorCode },
        };
      }
      const threads = instanceThreads({ threads: config?.local.threads, slots: INSTANCE_SLOTS.filter(slot => slots[slot].run), cores });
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
      await Promise.all([supervisor.stop(), preparation.stop()]);
      await actionTail;
      await Promise.all([supervisor.stop(), preparation.stop()]);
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
 *   preparationOptions?: object, runtimeOptions?: object}} options The `*Options` objects are injection points for tests.
 * @returns {null|{runtime: () => object|null, snapshot: Function, apply: Function, decisionHandle: Function, probe: Function,
 *   acquire: Function, tryAcquire: Function, requestJson: Function, onChange: Function, registerLifecycle: Function}}
 */
export function registerLocalInference({
  api, cfg = {}, stateRoot, logger, env = process.env, supervisorOptions = {}, preparationOptions = {}, runtimeOptions = {},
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
    logger?.warn?.(`plur1bus local inference: config_invalid ${error?.message ?? ""}`.trim());
    instanceRuntime = createInstanceRuntime({ config: undefined, embeddingProvider: undefined, env, logger, slots, decisionHandleFactory: createDecisionHandle, ...runtimeOptions });
  }

  const makeController = () => createInstanceController({
    cfg, stateRoot: root, logger, env, runtime: instanceRuntime, notifySlots,
    supervisor: createInstanceSupervisor({ logger, ...supervisorOptions }),
    preparation: createInstancePreparation({ stateRoot: root, runtime: artifact, extract: extractDecisionRuntime, logger, ...preparationOptions }),
    resolveHost: runtimeOptions.fetchers?.resolveHost,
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
