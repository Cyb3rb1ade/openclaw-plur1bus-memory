import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_LOCAL_DECISION_MODEL, LOCAL_DECISION_MODELS, localDecisionModel, runtimeArtifact } from "../../lib/local-decision/artifacts.js";
import { decisionError } from "../../lib/local-decision/download.js";
import { createDecisionPreparation } from "../../lib/local-decision/preparation.js";
import { hostLoopbackFetch } from "../../lib/host-network.js";
import { createDecisionClient } from "../../lib/decision/client.js";
import { createChatWireTransport } from "../../lib/local-inference/decision-chat-wire.js";
import { describeDecisionServing } from "../../lib/local-inference/decision-handle.js";
import { DECISION_PROVIDERS, normalizeDecisionConfig } from "../../lib/decision/config.js";
import { describeDecisionModel } from "../../lib/decision/describe.js";
import { checkCustomEndpoint, egressState } from "../../lib/decision/endpoint-policy.js";
import { resolveDecisionRoute } from "../../lib/decision/route.js";
import { providerForChoice, withCustom, withEgress, withoutCustom, withProvider } from "../../lib/decision/settings.js";
import { checkDecisionUrl } from "../../lib/decision/url-policy.js";
import { DEFAULT_REMINDER_DECIDER } from "../../lib/reminder-decider.js";
import { loadOpenClawGatewayRuntime } from "../../lib/setup/feature-cron-plugin-runtime.js";
import { extractDecisionRuntime } from "./local-decision-archive.js";
import { createDecisionSupervisor, decisionThreads } from "./local-decision-supervisor.js";

const GATEWAY_STATUS = "plur1bus.reminderDecision.status";
const GATEWAY_ACTION = "plur1bus.reminderDecision.action";
// operator.admin: the address, the key reference and the egress acknowledgement
// of the decision model. Never reachable with operator.write.
const GATEWAY_ADMIN = "plur1bus.decision.admin";
const OWNER = Symbol.for("plur1bus.openclaw.localDecisionOwner");
const SERVICE_ID = "plur1bus-local-decision";
const RELOAD_GRACE_MS = 10_000;
const DECIDERS = new Set(["auto", "local", "jev", "typesafe", "parser", "custom", "off"]);
const ADMIN_FIELDS = {
  "set-custom": ["operation", "baseUrl", "model", "apiKeyEnv", "apiKeyRef", "timeoutMs", "acknowledgeEgress"],
  "clear-custom": ["operation"],
  provider: ["operation", "provider"],
  "acknowledge-egress": ["operation", "target"],
  "revoke-egress": ["operation", "target"],
};
const REQUEST_FIELDS = {
  download: ["operation", "model", "acceptLicense"],
  remove: ["operation", "model"],
  switch: ["operation", "choice", "model", "threads"],
  restart: ["operation"],
};
/** The address of an own server from before decisionModel; a set decisionModel.provider does not read it. */
const LEGACY_ADDRESS = "reminders.jev.baseUrl";
const ACTION_ERRORS = new Set(["denied_value", "not_ready", "custom_not_configured", "unsupported_platform", "download_busy",
  "non_commercial_license_acknowledgement_required", "config_write_unavailable", "runtime_unavailable"]);

function validateRequest(raw) {
  const operation = raw?.operation;
  if (typeof operation !== "string" || !Object.hasOwn(REQUEST_FIELDS, operation)
    || Object.keys(raw).some(key => !REQUEST_FIELDS[operation].includes(key))
    || (raw.model !== undefined && (typeof raw.model !== "string" || !localDecisionModel(raw.model)))
    || (raw.acceptLicense !== undefined && typeof raw.acceptLicense !== "boolean")
    || (operation === "switch" && !DECIDERS.has(raw.choice))
    || (raw.threads !== undefined && (!Number.isInteger(raw.threads) || raw.threads < 1 || raw.threads > 1024))) {
    throw decisionError("denied_value");
  }
  return raw;
}

function validateAdminRequest(raw) {
  const operation = raw?.operation;
  if (typeof operation !== "string" || !Object.hasOwn(ADMIN_FIELDS, operation)
    || Object.keys(raw).some(key => !ADMIN_FIELDS[operation].includes(key))) {
    throw decisionError("denied_value");
  }
  const text = value => value === undefined || typeof value === "string";
  if (operation === "set-custom" && (typeof raw.baseUrl !== "string" || !text(raw.model) || !text(raw.apiKeyEnv) || !text(raw.apiKeyRef)
    || !(raw.timeoutMs === undefined || typeof raw.timeoutMs === "string" || Number.isInteger(raw.timeoutMs))
    || !(raw.acknowledgeEgress === undefined || typeof raw.acknowledgeEgress === "boolean"))) {
    throw decisionError("denied_value");
  }
  if (operation === "provider" && !DECISION_PROVIDERS.includes(raw.provider)) throw decisionError("denied_value");
  if ((operation === "acknowledge-egress" || operation === "revoke-egress") && raw.target !== "typesafe" && raw.target !== "custom") {
    throw decisionError("denied_value");
  }
  return raw;
}

/** Backend shared by the dashboard and CLI, with a live config snapshot for capture. */
export function createReminderDecisionController({
  cfg = {}, runtime, preparation, supervisor, logger, env = process.env, resolveHost, decisionFetchers = {}, instance = null,
} = {}) {
  let reminders = cfg.reminders ?? {};
  // The decision model block is held here, not read from the host's config: a
  // write with afterWrite mode "none" does not refresh runtime.config.current().
  let decisionModel = cfg.decisionModel;
  // The uses with their own block (chunking, emotion) read their TypeSafe key and model from it.
  let captureChunkingJev = cfg.captureChunkingJev;
  // Only read for the display of the recall filter's mode.
  let recall = cfg.recall;
  let experience = cfg.experience;
  let client = null;
  let clientChatWire = false;
  let actionTail = Promise.resolve();
  let suspended = false;
  let stopped = false;
  // 7.27.0: the shared inference instance (a runtime, or a getter for it). Without it, or with uses.decision off, nothing
  // below differs from 7.26.2.
  let instanceSource = instance;
  let unwatchInstance = null;
  let reconciling = false;
  const instanceRuntime = () => (typeof instanceSource === "function" ? instanceSource() : instanceSource) ?? null;
  // What the instance does for the decision use right now: its switch, the wire and the candidate it would serve with.
  function instanceView() {
    const rt = instanceRuntime();
    if (!rt || typeof rt.snapshot !== "function") return { use: "off", wire: "systemone", serving: null };
    const view = describeDecisionServing(rt.snapshot());
    return { use: view.mode, wire: view.need === "chat" ? "chat" : "systemone", serving: view.serving };
  }

  const decisionConfig = () => normalizeDecisionConfig({ reminders, decisionModel });
  const routeOf = (normalized, ready) => {
    const route = resolveDecisionRoute(normalized, ready, env);
    return route === "off" ? "parser" : route;
  };
  // The card's selection label: decisionModel.provider when set, else reminders.decider.
  function modeLabel(normalized) {
    if (typeof decisionModel?.provider !== "string") return reminders.decider ?? DEFAULT_REMINDER_DECIDER;
    return { jev: "typesafe", custom: "jev", off: "parser" }[normalized.provider] ?? normalized.provider;
  }
  // The experimental chat wire (decision.wire = "chat") replaces the client's local transport; nothing else does.
  const chatWireActive = () => {
    const view = instanceView();
    return view.use !== "off" && view.wire === "chat";
  };
  function currentClient() {
    if (!client) {
      clientChatWire = chatWireActive();
      client = createDecisionClient({
        cfg: { reminders, decisionModel, captureChunkingJev }, env, localHandle: () => forRecall(),
        fetchers: { ...(resolveHost ? { resolveHost } : {}), ...decisionFetchers },
        ...(clientChatWire ? { transports: { local: createChatWireTransport({ handle: () => forRecall() }) } } : {}),
      });
    }
    return client;
  }
  // The handle of the instance when it can serve (or has something to report), else the controller's own.
  function withInstance(base, target) {
    // Only where the configured provider may use the local route at all (jev, custom and a TypeSafe key never do).
    if (suspended || stopped || !target.canUseLocal) return base;
    return instanceRuntime()?.decisionHandle?.(base) ?? base;
  }
  function forRecall() {
    const target = selection();
    return withInstance({ ready: target.route === "local" && target.ready && !suspended && !stopped,
      tryEndpoint: () => supervisor.tryEndpoint?.(target.key) ?? null, busy: () => supervisor.busy?.() === true,
      beginWork: () => supervisor.beginWork?.() ?? (() => {}), fetch: hostLoopbackFetch,
      endpoint: signal => supervisor.endpoint(target.key, signal) }, target);
  }

  function selection() {
    const normalized = decisionConfig();
    const mode = modeLabel(normalized);
    const preferred = localDecisionModel(reminders.local?.model)?.id ?? DEFAULT_LOCAL_DECISION_MODEL;
    const routeWithoutLocal = routeOf(normalized, false);
    const canUseLocal = normalized.provider === "local" || (normalized.provider === "auto" && routeWithoutLocal !== "typesafe");
    // Without automatic reminders the own server never starts, so a prepared model must not count as ready for the other uses.
    const isReady = id => reminders.autoExtract !== false && preparation.status(id).state === "ready";
    // 7.27.0 (E-2): while the instance serves the decision use, the local route is ready exactly when the instance has a
    // healthy candidate. The own server is not started then, so a prepared model alone does not make the route ready.
    const via = instanceView();
    const viaInstance = via.use !== "off";
    let model = preferred;
    let ready = canUseLocal && (viaInstance ? Boolean(via.serving) : isReady(preferred));
    if (!viaInstance && canUseLocal && mode === "auto" && !ready) {
      const alternative = Object.keys(LOCAL_DECISION_MODELS).find(id => id !== preferred && isReady(id));
      if (alternative) {
        model = alternative;
        ready = true;
      }
    }
    const route = routeOf(normalized, ready);
    const threads = decisionThreads(reminders.local?.threads);
    const key = model + ":" + threads;
    return { mode, preferred, model, route, threads, key, ready, viaInstance, canUseLocal };
  }

  // Capture requests count as work too, so a recall never queues behind them.
  async function trackedLoopbackFetch(url, init) {
    const release = supervisor.beginWork?.() ?? (() => {});
    try {
      return await hostLoopbackFetch(url, init);
    } finally {
      release();
    }
  }

  // The instance reports a state change (endpoint down, slot up, config): the route may flip, so look again.
  function watchInstance() {
    if (unwatchInstance || stopped) return;
    const rt = instanceRuntime();
    if (!rt || typeof rt.onChange !== "function") return;
    unwatchInstance = rt.onChange(() => {
      if (reconciling || stopped) return;
      reconcile();
    });
  }

  function reconcile() {
    reconciling = true;
    try {
      return reconcileOnce();
    } finally {
      reconciling = false;
    }
  }

  function reconcileOnce() {
    watchInstance();
    // A changed wire means another transport: rebuild the client (its measurements start over, like after any config change).
    if (client && chatWireActive() !== clientChatWire) client = null;
    const target = selection();
    supervisor.select(!target.viaInstance && !suspended && !stopped && target.route === "local" && target.ready
      ? { key: target.key, model: target.model, threads: target.threads, prepare: signal => preparation.prepare(target.model, signal) }
      : null);
    return target;
  }

  // A provider chosen through the card goes to decisionModel.provider once that
  // is set (it wins over reminders.decider); otherwise the legacy field stays the
  // one that is written, exactly as before.
  async function change(patch, writeConfig) {
    if (!writeConfig) throw decisionError("config_write_unavailable");
    // "custom" and "off" exist only as providers: the legacy reminders.decider
    // enum has neither, and a value outside it would change nothing.
    const viaProvider = typeof decisionModel?.provider === "string" || patch.choice === "custom" || patch.choice === "off";
    const provider = viaProvider ? providerForChoice(patch.choice, Boolean(decisionConfig().custom?.baseUrl)) : undefined;
    await writeConfig(viaProvider ? { ...patch, provider } : patch);
    const local = { ...reminders.local };
    if (patch.model !== undefined) local.model = patch.model;
    if (patch.threads !== undefined) local.threads = patch.threads;
    if (viaProvider) {
      reminders = { ...reminders, local };
      decisionModel = { ...decisionModel, provider };
    } else {
      reminders = { ...reminders, decider: patch.choice, local };
    }
    client = null;
  }

  function customUsable(normalized) {
    const custom = normalized.custom;
    if (!custom?.baseUrl) return false;
    return custom.legacy || checkDecisionUrl(custom.baseUrl).ok;
  }

  async function performAdmin(raw, writeConfig) {
    try {
      if (stopped) throw decisionError("runtime_unavailable");
      const request = validateAdminRequest(raw);
      if (!writeConfig?.updateDecisionModel) throw decisionError("config_write_unavailable");
      let update;
      const extra = {};
      switch (request.operation) {
        case "set-custom": {
          const probe = await checkCustomEndpoint(request.baseUrl, { resolveHost });
          if (!probe.ok) return { ok: false, code: "denied_value", reason: probe.reason };
          const built = withCustom(decisionModel, request, { acknowledgeEgress: request.acknowledgeEgress === true });
          if (!built.ok) return { ok: false, code: "denied_value", reason: built.reason };
          // Computed from the block the writer read from the file, not from the controller's copy,
          // so a hand edit (a revoked acknowledgement, provider off) is not undone by this write.
          update = current => {
            const fresh = withCustom(current, request, { acknowledgeEgress: request.acknowledgeEgress === true });
            if (!fresh.ok) throw decisionError("denied_value");
            return fresh.next;
          };
          Object.assign(extra, { host: probe.host, warnings: probe.warnings, egressRequired: !probe.private });
          break;
        }
        case "clear-custom":
          update = current => withoutCustom(current);
          break;
        case "provider": {
          // The provider reads decisionModel.custom only; naming it over a reminders.jev address would drop that address.
          const { custom } = decisionConfig();
          if (request.provider === "custom" && (!customUsable(decisionConfig()) || custom.legacy)) throw decisionError("custom_not_configured");
          if (request.provider === "auto" && custom?.legacy) return { ok: false, code: "legacy_address", address: LEGACY_ADDRESS, route: selection().route };
          update = current => withProvider(current, request.provider);
          break;
        }
        default: {
          const on = request.operation === "acknowledge-egress";
          const view = describeDecisionModel({ cfg: { reminders, decisionModel, captureChunkingJev, recall, experience }, env, client: currentClient() });
          const host = request.target === "typesafe" ? view.typesafe.host : view.custom?.legacy ? null : view.custom?.host;
          if (!host) throw decisionError("custom_not_configured");
          update = current => withEgress(current, request.target, host, on);
          Object.assign(extra, { host });
        }
      }
      decisionModel = await writeConfig.updateDecisionModel(update);
      client = null;
      const { route } = reconcile();
      if (request.operation === "provider") {
        Object.assign(extra, { route }, reminders.jev?.baseUrl && !decisionModel?.custom?.baseUrl ? { ignored: LEGACY_ADDRESS } : {});
      }
      return { ok: true, code: request.operation.replace(/-/g, "_"), ...extra };
    } catch (error) {
      const code = ACTION_ERRORS.has(error?.code) ? error.code : "failed";
      if (code === "failed") logger?.warn?.("plur1bus decision: admin_action_failed");
      return { ok: false, code };
    }
  }

  async function perform(raw, writeConfig) {
    try {
      if (stopped) throw decisionError("runtime_unavailable");
      const { operation, choice, model, threads, acceptLicense } = validateRequest(raw);
      if (operation === "restart") {
        if (!writeConfig) throw decisionError("config_write_unavailable");
        return { ok: true, code: supervisor.restart() ? "restart_started" : "restart_unchanged" };
      }
      const id = model ?? selection().preferred;
      if (operation === "download") {
        await preparation.download(id, acceptLicense, reconcile);
        return { ok: true, code: "download_started", model: id };
      }
      if (operation === "switch") {
        if (choice === "local" && preparation.status(id).state !== "ready") throw decisionError("not_ready");
        if (choice === "custom" && !customUsable(decisionConfig())) throw decisionError("custom_not_configured");
        // An own server set up in reminders.jev is chosen and paused through reminders.decider; decisionModel.provider does not know it.
        const chosen = decisionConfig().custom?.legacy ? { custom: "jev", off: "parser" }[choice] ?? choice : choice;
        await change({ choice: chosen, model: model ?? (choice === "local" ? id : undefined), threads }, writeConfig);
        reconcile();
        return { ok: true, code: supervisor.restart() ? "restart_started" : "switched" };
      }
      if (!writeConfig) throw decisionError("config_write_unavailable");
      const chosen = selection();
      // Only the model the local choice stands on resets it. "Automatic" may send texts to TypeSafe, so removing an
      // unused model must not replace an explicit off or own server.
      const reset = chosen.mode === "local" && chosen.preferred === id;
      suspended = true;
      try {
        await supervisor.stop();
        if (reset) await change({ choice: "auto" }, writeConfig);
        await preparation.remove(id);
      } finally {
        suspended = false;
        reconcile();
      }
      return { ok: true, code: reset ? "removed" : "removed_unused" };
    } catch (error) {
      const code = ACTION_ERRORS.has(error?.code) ? error.code : "failed";
      if (code === "failed") logger?.warn?.("plur1bus local decision: action_failed");
      return { ok: false, code };
    }
  }

  return {
    reconcile,
    replaceConfig(next) {
      reminders = next.reminders ?? {};
      decisionModel = next.decisionModel;
      captureChunkingJev = next.captureChunkingJev;
      recall = next.recall;
      experience = next.experience;
      client = null;
      reconcile();
    },
    snapshot() {
      const target = selection();
      const worker = supervisor.snapshot();
      const normalized = decisionConfig();
      const typesafeAvailable = routeOf({ ...normalized, provider: "auto" }, false) === "typesafe";
      const route = (target.route === "local" && (!target.ready || ["failed", "restarting"].includes(worker.state)))
        || (target.route === "typesafe" && !typesafeAvailable) ? "parser" : target.route;
      return {
        supported: Boolean(runtime), enabled: reminders.autoExtract !== false,
        mode: target.mode, route, selectedModel: target.preferred, activeModel: worker.model,
        threads: target.threads,
        typesafeAvailable, customConfigured: Boolean(normalized.custom?.baseUrl),
        decision: describeDecisionModel({ cfg: { reminders, decisionModel, captureChunkingJev, recall, experience }, env, client: currentClient() }),
        models: Object.values(LOCAL_DECISION_MODELS).map(model => ({
          id: model.id, label: model.model, size: model.size, license: model.license, licenseUrl: model.licenseUrl,
          requiresLicense: model.commercialUse === false, seconds: model.seconds, timeSeconds: model.timeSeconds,
          ...preparation.status(model.id),
          ...(worker.model === model.id ? { runtimeState: worker.state, runtimeError: worker.errorCode } : {}),
        })),
      };
    },
    forCapture() {
      const target = reconcile();
      const base = { ready: target.ready, endpoint: signal => supervisor.endpoint(target.key, signal), fetch: trackedLoopbackFetch };
      // The capture side builds its own clients without the chat transport: a chat-only endpoint is not offered to them.
      const localDecision = chatWireActive() ? { ...base, ready: false } : withInstance(base, target);
      return { reminders, decisionModel, localDecision };
    },
    /**
     * Handle for callers that must never wait for the managed server, such as
     * the recall filter: tryEndpoint answers at once, busy reports a request in flight.
     * @returns {{ready: boolean, tryEndpoint: () => object|null, busy: () => boolean, beginWork: () => () => void, fetch: Function}}
     */
    forRecall,
    /** The decision client for the current configuration (peek/ask/stats); rebuilt after a config change. */
    decisionClient: currentClient,
    /**
     * Admin-tier change of the decision model (address, key reference, provider, egress acknowledgement).
     * @param {object} request One of the operations in ADMIN_FIELDS.
     * @param {Function|null} writer Config writer with updateDecisionModel.
     * @returns {Promise<{ok: boolean, code: string}>}
     */
    applyAdmin(request, writer) {
      const current = actionTail.then(() => performAdmin(request, writer));
      actionTail = current;
      return current;
    },
    apply(request, writer) {
      // Config writes and destructive actions are serialized. Download work
      // itself runs in the background so operators can read status or cancel.
      const current = actionTail.then(() => perform(request, writer));
      actionTail = current;
      return current;
    },
    /**
     * Point the controller at the instance of a new Gateway generation (the owner outlives a hot reload).
     * @param {{instance?: object|(() => object|null)|null}} next The new instance source.
     * @returns {void}
     */
    attach({ instance: next } = {}) {
      unwatchInstance?.();
      unwatchInstance = null;
      instanceSource = next ?? null;
      client = null;
      reconcile();
    },
    async stop() {
      stopped = true;
      unwatchInstance?.();
      unwatchInstance = null;
      await Promise.all([supervisor.stop(), preparation.stop()]);
      await actionTail;
      // An action already waiting on a config commit may have crossed stop().
      await Promise.all([supervisor.stop(), preparation.stop()]);
    },
  };
}

function configWriter(api) {
  const config = api.runtime?.config;
  if (typeof config?.mutateConfigFile !== "function") return null;
  const mutate = (afterWrite, apply) => config.mutateConfigFile({
    afterWrite,
    mutate(draft) {
      const entry = draft?.plugins?.entries?.["memory-lancedb-namespaced"];
      if (!entry || typeof entry !== "object") throw decisionError("config_write_unavailable");
      entry.config ??= {};
      apply(entry.config);
    },
  });
  const afterWrite = { mode: "none", reason: "PLUR1BUS applies reminder selection in the running Gateway" };
  const writer = patch => mutate(afterWrite, (target) => {
    const current = target.reminders ?? {};
    const local = { ...current.local };
    if (patch.model !== undefined) local.model = patch.model;
    if (patch.threads !== undefined) local.threads = patch.threads;
    target.reminders = { ...current, ...(patch.provider === undefined ? { decider: patch.choice } : {}), ...(Object.keys(local).length ? { local } : {}) };
    if (patch.provider !== undefined) target.decisionModel = { ...target.decisionModel, provider: patch.provider };
  });
  /**
   * Rewrite decisionModel through update(current) and return the stored block.
   * The caller keeps the result in memory because a none-mode write does not
   * refresh the host's live configuration.
   */
  writer.updateDecisionModel = async (update) => {
    let next;
    await mutate({ mode: "none", reason: "PLUR1BUS applies the decision model in the running Gateway" }, (target) => {
      next = update(target.decisionModel);
      target.decisionModel = next;
    });
    return next;
  };
  return writer;
}

/** Register a Gateway generation's Decision API and return its lifecycle/capture adapters. */
export function registerLocalDecision({ api, cfg, stateRoot, logger, createController, instance } = {}) {
  if ((api.registrationMode && api.registrationMode !== "full") || typeof api.registerService !== "function") return null;
  const root = resolve(stateRoot);
  const writer = configWriter(api);
  const runtime = runtimeArtifact();
  const token = Symbol(SERVICE_ID);
  // `instance` is the shared inference instance (() => handle|null). The decision consumer of it follows in a later package.
  const makeController = createController ?? (() => createReminderDecisionController({
    cfg, runtime, logger, instance,
    preparation: createDecisionPreparation({ stateRoot: root, runtime, extract: extractDecisionRuntime, logger }),
    supervisor: createDecisionSupervisor({ logger }),
  }));
  const dormant = makeController();
  let lifecycleReady = false;

  function current() {
    const owner = globalThis[OWNER];
    return owner?.root === root && !owner.closing ? owner.controller : null;
  }
  function shutDown(owner) {
    if (owner.closing) return owner.closing;
    clearTimeout(owner.timer);
    owner.closing = owner.controller.stop();
    void owner.closing.then(() => {
      if (globalThis[OWNER] === owner) delete globalThis[OWNER];
    }).catch(() => logger?.warn?.("plur1bus local decision: shutdown_failed"));
    return owner.closing;
  }
  async function activate() {
    const owner = globalThis[OWNER];
    if (owner?.root === root && !owner.closing) {
      clearTimeout(owner.timer);
      if (owner.token !== token) {
        owner.token = token;
        owner.controller.attach?.({ instance });
        owner.controller.replaceConfig(cfg);
      }
      return owner.controller;
    }
    if (owner) {
      await shutDown(owner);
      return activate();
    }
    const controller = makeController();
    globalThis[OWNER] = { root, token, controller };
    controller.reconcile();
    return controller;
  }

  function activateService() {
    void activate().catch(() => logger?.warn?.("plur1bus local decision: activation_failed"));
  }
  function snapshot() {
    return { ...(current() ?? dormant).snapshot(), writable: Boolean(writer && lifecycleReady) };
  }
  async function apply(request) {
    const controller = current();
    if (!lifecycleReady || !controller) return { ok: false, code: "runtime_unavailable" };
    return controller.apply(request, writer);
  }
  async function applyAdmin(request) {
    const controller = current();
    if (!lifecycleReady || !controller) return { ok: false, code: "runtime_unavailable" };
    return controller.applyAdmin(request, writer);
  }
  api.registerGatewayMethod?.(GATEWAY_STATUS, ({ params, respond }) => {
    if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length)) {
      return respond(true, { ok: false, code: "denied_value" });
    }
    return respond(true, snapshot());
  }, { scope: "operator.read" });
  api.registerGatewayMethod?.(GATEWAY_ACTION, async ({ params, respond }) => {
    respond(true, await apply(params));
  }, { scope: "operator.write" });
  api.registerGatewayMethod?.(GATEWAY_ADMIN, async ({ params, respond }) => {
    respond(true, await applyAdmin(params));
  }, { scope: "operator.admin" });

  return {
    snapshot, apply, applyAdmin,
    forCapture: () => current()?.forCapture(),
    /** The decision client of the live generation (dormant one before start); for the uses that ask it. */
    decisionClient: () => (current() ?? dormant).decisionClient(),
    /** Non-waiting handle on the managed local server, or null while no generation is live. */
    forRecall: () => current()?.forRecall() ?? null,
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
            if (owner.token === token) void shutDown(owner).catch(() => logger?.warn?.("plur1bus local decision: shutdown_failed"));
          }, RELOAD_GRACE_MS);
          owner.timer.unref?.();
        },
      });
    },
  };
}

// Options that belong to the other operations. An admin operation takes none of them.
const CLI_OTHER_OPTIONS = ["mode", "threads", "acceptLicense", "wait"];

function adminRequestFromCli(operation, value, options) {
  const own = {
    "set-custom": ["model", "baseUrl", "apiKeyEnv", "apiKeyRef", "timeoutMs", "acknowledgeEgress"],
    "clear-custom": [], provider: [], "acknowledge-egress": [], "revoke-egress": [],
  }[operation];
  const stray = [...CLI_OTHER_OPTIONS, "model", "baseUrl", "apiKeyEnv", "apiKeyRef", "timeoutMs", "acknowledgeEgress"]
    .filter(name => !own.includes(name));
  if (stray.some(name => options[name] !== undefined && options[name] !== false)) throw decisionError("denied_value");
  if (operation === "set-custom") {
    if (value !== undefined) throw decisionError("denied_value");
    return {
      operation, baseUrl: options.baseUrl,
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.apiKeyEnv !== undefined ? { apiKeyEnv: options.apiKeyEnv } : {}),
      ...(options.apiKeyRef !== undefined ? { apiKeyRef: options.apiKeyRef } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.acknowledgeEgress === true ? { acknowledgeEgress: true } : {}),
    };
  }
  if (operation === "clear-custom") {
    if (value !== undefined) throw decisionError("denied_value");
    return { operation };
  }
  return { operation, ...(operation === "provider" ? { provider: value } : { target: value }) };
}

/** Add the installer operations to the existing maintenance CLI root. */
export function registerDecisionCli(root, {
  callGateway, write = line => process.stdout.write(line),
  setExitCode = code => { process.exitCode = code; }, poll = delay,
} = {}) {
  root.command("decision")
    .description("Manage the gateway's local reminder Decision model")
    .argument("<operation>", "status, download, switch, restart, remove, set-custom, clear-custom, provider, acknowledge-egress, or revoke-egress")
    .argument("[value]", "provider (auto, jev, local, custom, off) or egress target (typesafe, custom)")
    .option("--model <id>", "local model d1-2b or kev-4b (defaults to the configured model); with set-custom: the model name sent to the custom provider")
    .option("--base-url <url>", "set-custom: address of the custom provider (https; http only for private networks)")
    .option("--api-key-env <name>", "set-custom: name of the environment variable that holds the key")
    .option("--api-key-ref <ref>", "set-custom: name of a host secret that holds the key")
    .option("--timeout-ms <n>", "set-custom: request timeout in milliseconds")
    .option("--acknowledge-egress", "set-custom: confirm that memory texts may be sent to this host")
    .option("--mode <mode>", "auto, typesafe, local, parser, or jev (configured endpoint)")
    .option("--threads <n>", "number of local inference threads")
    .option("--accept-license", "explicitly accept the licence for this download")
    .option("--wait", "wait for the download to finish")
    .action(async (operation, value, options) => {
      if (Object.hasOwn(ADMIN_FIELDS, operation)) {
        const request = adminRequestFromCli(operation, value, options);
        validateAdminRequest(request);
        const send = callGateway ?? (await loadOpenClawGatewayRuntime()).callGatewayFromCli;
        const result = await send(GATEWAY_ADMIN, { timeout: "30000", json: true }, request, { progress: false, scopes: ["operator.admin"] });
        write(JSON.stringify(result, null, 2) + "\n");
        if (result.ok === false) setExitCode(1);
        return;
      }
      if (value !== undefined || ["baseUrl", "apiKeyEnv", "apiKeyRef", "timeoutMs", "acknowledgeEgress"].some(name => options[name] !== undefined)) {
        throw decisionError("denied_value");
      }
      const expected = operation === "status" ? [] : REQUEST_FIELDS[operation] || [];
      const request = {
        operation, ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.mode !== undefined ? { choice: options.mode } : {}),
        ...(options.threads !== undefined ? { threads: /^\d+$/.test(options.threads) ? Number(options.threads) : NaN } : {}),
        ...(options.acceptLicense === true ? { acceptLicense: true } : {}),
      };
      if ((operation !== "status" && !expected.length) || (operation === "status" && Object.keys(request).length !== 1)
        || (options.wait && operation !== "download")) throw decisionError("denied_value");
      if (operation !== "status") validateRequest(request);
      const send = callGateway ?? (await loadOpenClawGatewayRuntime()).callGatewayFromCli;
      const rpc = (method, params, scope) => send(method, { timeout: "30000", json: true }, params, { progress: false, scopes: [scope] });
      const readStatus = () => rpc(GATEWAY_STATUS, {}, "operator.read");
      let result = operation === "status" ? await readStatus() : await rpc(GATEWAY_ACTION, request, "operator.write");
      if (operation === "download" && options.wait && result.ok) {
        let id = result.model ?? options.model;
        const expires = Date.now() + 2 * 60 * 60_000 + 5 * 60_000;
        while (true) {
          const status = await readStatus();
          id ??= status.selectedModel;
          const model = status.models?.find(entry => entry.id === id);
          if (!model || !["downloading", "validating"].includes(model.state) || Date.now() > expires) {
            result = { ok: model?.state === "ready", model };
            break;
          }
          await poll(2_000);
        }
      }
      write(JSON.stringify(result, null, 2) + "\n");
      if (result.ok === false) setExitCode(1);
    });
}
