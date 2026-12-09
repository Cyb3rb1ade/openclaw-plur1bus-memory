import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_LOCAL_DECISION_MODEL, LOCAL_DECISION_MODELS, localDecisionModel, runtimeArtifact } from "../../lib/local-decision/artifacts.js";
import { decisionError } from "../../lib/local-decision/download.js";
import { createDecisionPreparation } from "../../lib/local-decision/preparation.js";
import { hostLoopbackFetch } from "../../lib/host-network.js";
import { DEFAULT_REMINDER_DECIDER, reminderDecisionRoute } from "../../lib/reminder-decider.js";
import { loadOpenClawGatewayRuntime } from "../../lib/setup/feature-cron-plugin-runtime.js";
import { extractDecisionRuntime } from "./local-decision-archive.js";
import { createDecisionSupervisor, decisionThreads } from "./local-decision-supervisor.js";

const GATEWAY_STATUS = "plur1bus.reminderDecision.status";
const GATEWAY_ACTION = "plur1bus.reminderDecision.action";
const OWNER = Symbol.for("plur1bus.openclaw.localDecisionOwner");
const SERVICE_ID = "plur1bus-local-decision";
const RELOAD_GRACE_MS = 10_000;
const DECIDERS = new Set(["auto", "local", "jev", "typesafe", "parser"]);
const REQUEST_FIELDS = {
  download: ["operation", "model", "acceptLicense"],
  remove: ["operation", "model"],
  switch: ["operation", "choice", "model", "threads"],
  restart: ["operation"],
};
const ACTION_ERRORS = new Set(["denied_value", "not_ready", "unsupported_platform", "download_busy",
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

/** Backend shared by the dashboard and CLI, with a live config snapshot for capture. */
export function createReminderDecisionController({
  cfg = {}, runtime, preparation, supervisor, logger,
} = {}) {
  let reminders = cfg.reminders ?? {};
  let actionTail = Promise.resolve();
  let suspended = false;
  let stopped = false;

  function selection() {
    const mode = reminders.decider ?? DEFAULT_REMINDER_DECIDER;
    const preferred = localDecisionModel(reminders.local?.model)?.id ?? DEFAULT_LOCAL_DECISION_MODEL;
    const routeWithoutLocal = reminderDecisionRoute(reminders);
    const canUseLocal = mode === "local" || (mode === "auto" && routeWithoutLocal !== "typesafe");
    const isReady = id => preparation.status(id).state === "ready";
    let model = preferred;
    let ready = canUseLocal && isReady(preferred);
    if (canUseLocal && mode === "auto" && !ready) {
      const alternative = Object.keys(LOCAL_DECISION_MODELS).find(id => id !== preferred && isReady(id));
      if (alternative) {
        model = alternative;
        ready = true;
      }
    }
    const route = reminderDecisionRoute(reminders, ready);
    const threads = decisionThreads(reminders.local?.threads);
    const key = model + ":" + threads;
    return { mode, preferred, model, route, threads, key, ready };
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

  function reconcile() {
    const target = selection();
    supervisor.select(!suspended && !stopped && target.route === "local" && target.ready && reminders.autoExtract !== false
      ? { key: target.key, model: target.model, threads: target.threads, prepare: signal => preparation.prepare(target.model, signal) }
      : null);
    return target;
  }

  async function change(patch, writeConfig) {
    if (!writeConfig) throw decisionError("config_write_unavailable");
    await writeConfig(patch);
    const local = { ...reminders.local };
    if (patch.model !== undefined) local.model = patch.model;
    if (patch.threads !== undefined) local.threads = patch.threads;
    reminders = { ...reminders, decider: patch.choice, local };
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
        await change({ choice, model: model ?? (choice === "local" ? id : undefined), threads }, writeConfig);
        reconcile();
        return { ok: true, code: supervisor.restart() ? "restart_started" : "switched" };
      }
      if (!writeConfig) throw decisionError("config_write_unavailable");
      suspended = true;
      try {
        await supervisor.stop();
        await change({ choice: "auto" }, writeConfig);
        await preparation.remove(id);
      } finally {
        suspended = false;
        reconcile();
      }
      return { ok: true, code: "removed" };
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
      reconcile();
    },
    snapshot() {
      const target = selection();
      const worker = supervisor.snapshot();
      const typesafeAvailable = reminderDecisionRoute({ ...reminders, decider: "auto" }) === "typesafe";
      const route = (target.route === "local" && (!target.ready || ["failed", "restarting"].includes(worker.state)))
        || (target.route === "typesafe" && !typesafeAvailable) ? "parser" : target.route;
      return {
        supported: Boolean(runtime), enabled: reminders.autoExtract !== false,
        mode: target.mode, route, selectedModel: target.preferred, activeModel: worker.model,
        threads: target.threads,
        typesafeAvailable, customConfigured: Boolean(reminders.jev?.baseUrl),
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
      return { reminders, localDecision: {
        ready: target.ready, endpoint: signal => supervisor.endpoint(target.key, signal), fetch: trackedLoopbackFetch,
      } };
    },
    /**
     * Handle for callers that must never wait for the managed server, such as
     * the recall filter: tryEndpoint answers at once, busy reports a request in flight.
     * @returns {{ready: boolean, tryEndpoint: () => object|null, busy: () => boolean, beginWork: () => () => void, fetch: Function}}
     */
    forRecall() {
      const target = selection();
      return { ready: target.route === "local" && target.ready && !suspended && !stopped,
        tryEndpoint: () => supervisor.tryEndpoint?.(target.key) ?? null, busy: () => supervisor.busy?.() === true,
        beginWork: () => supervisor.beginWork?.() ?? (() => {}), fetch: hostLoopbackFetch };
    },
    apply(request, writer) {
      // Config writes and destructive actions are serialized. Download work
      // itself runs in the background so operators can read status or cancel.
      const current = actionTail.then(() => perform(request, writer));
      actionTail = current;
      return current;
    },
    async stop() {
      stopped = true;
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
  return patch => config.mutateConfigFile({
    afterWrite: { mode: "none", reason: "PLUR1BUS applies reminder selection in the running Gateway" },
    mutate(draft) {
      const entry = draft?.plugins?.entries?.["memory-lancedb-namespaced"];
      if (!entry || typeof entry !== "object") throw decisionError("config_write_unavailable");
      entry.config ??= {};
      const current = entry.config.reminders ?? {};
      const local = { ...current.local };
      if (patch.model !== undefined) local.model = patch.model;
      if (patch.threads !== undefined) local.threads = patch.threads;
      entry.config.reminders = { ...current, decider: patch.choice, ...(Object.keys(local).length ? { local } : {}) };
    },
  });
}

/** Register a Gateway generation's Decision API and return its lifecycle/capture adapters. */
export function registerLocalDecision({ api, cfg, stateRoot, logger, createController } = {}) {
  if ((api.registrationMode && api.registrationMode !== "full") || typeof api.registerService !== "function") return null;
  const root = resolve(stateRoot);
  const writer = configWriter(api);
  const runtime = runtimeArtifact();
  const token = Symbol(SERVICE_ID);
  const makeController = createController ?? (() => createReminderDecisionController({
    cfg, runtime, logger,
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
  api.registerGatewayMethod?.(GATEWAY_STATUS, ({ params, respond }) => {
    if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length)) {
      return respond(true, { ok: false, code: "denied_value" });
    }
    return respond(true, snapshot());
  }, { scope: "operator.read" });
  api.registerGatewayMethod?.(GATEWAY_ACTION, async ({ params, respond }) => {
    respond(true, await apply(params));
  }, { scope: "operator.write" });

  return {
    snapshot, apply,
    forCapture: () => current()?.forCapture(),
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

/** Add the installer operations to the existing maintenance CLI root. */
export function registerDecisionCli(root, {
  callGateway, write = line => process.stdout.write(line),
  setExitCode = code => { process.exitCode = code; }, poll = delay,
} = {}) {
  root.command("decision")
    .description("Manage the gateway's local reminder Decision model")
    .argument("<operation>", "status, download, switch, restart, or remove")
    .option("--model <id>", "d1-2b or kev-4b (defaults to the configured model)")
    .option("--mode <mode>", "auto, typesafe, local, parser, or jev (configured endpoint)")
    .option("--threads <n>", "number of local inference threads")
    .option("--accept-license", "explicitly accept the licence for this download")
    .option("--wait", "wait for the download to finish")
    .action(async (operation, options) => {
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
