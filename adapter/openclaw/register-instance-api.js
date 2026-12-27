import { setTimeout as delay } from "node:timers/promises";
import { decisionError } from "../../lib/local-decision/download.js";
import { USE_MODES, USES } from "../../lib/local-inference/config.js";
import { describeInstance, instanceProcessLabel, instanceStateLabel, renderInstanceLine } from "../../lib/local-inference/view.js";
import { loadOpenClawGatewayRuntime } from "../../lib/setup/feature-cron-plugin-runtime.js";
import { validateInstanceRequest } from "./register-local-inference.js";

/** Gateway method that reports the instance (operator.read). */
export const INSTANCE_STATUS_METHOD = "plur1bus.instance.status";
/** Gateway method of every change to the instance (operator.admin; a probe sends requests to configured hosts). */
export const INSTANCE_ADMIN_METHOD = "plur1bus.instance.admin";

const SLOTS = ["chat", "embedding", "media", "vision"];
const INSTALL_WAIT_MS = 2 * 60 * 60_000 + 5 * 60_000;
// These answer only after the probe, whose requests run one after another and may each take the endpoint's full time limit.
const PROBING_OPERATIONS = new Set(["add", "probe"]);
const PROBE_WAIT_MS = 30 * 60_000;

/**
 * Register the two Gateway methods of the instance. Both are registered without a `localInference` block as well:
 * the first endpoint is added through them. Field checking and the operations themselves belong to the controller.
 * @param {{api: object, instance: null|{snapshot: Function, apply: Function}, logger?: object}} options
 *   instance is the handle that `registerLocalInference` returns (null outside full registration).
 * @returns {boolean} True when the methods were registered.
 */
export function registerInstanceApi({ api, instance, logger } = {}) {
  if (typeof api?.registerGatewayMethod !== "function") return false;
  api.registerGatewayMethod(INSTANCE_STATUS_METHOD, ({ params, respond }) => {
    if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length)) {
      return respond(true, { ok: false, code: "denied_value" });
    }
    if (!instance) return respond(true, { ok: false, code: "runtime_unavailable" });
    try {
      return respond(true, instance.snapshot());
    } catch {
      logger?.warn?.("plur1bus local inference: status_failed");
      return respond(true, { ok: false, code: "failed" });
    }
  }, { scope: "operator.read" });
  api.registerGatewayMethod(INSTANCE_ADMIN_METHOD, async ({ params, respond }) => {
    if (!instance) return respond(true, { ok: false, code: "runtime_unavailable" });
    try {
      validateInstanceRequest(params);
    } catch {
      return respond(true, { ok: false, code: "denied_value" });
    }
    return respond(true, await instance.apply(params));
  }, { scope: "operator.admin" });
  return true;
}

// Options each verb takes. Anything else on the command line is refused, as with `plur1bus decision`.
const COMMON = ["json"];
const ADD_OPTIONS = ["id", "baseUrl", "label", "backend", "priority", "model", "apiKeyEnv", "apiKeyRef", "timeoutMs", "maxConcurrent",
  "embeddingProfile", "embeddingModel", "modelSha256", "acknowledgeEgress"];
const PROFILE_OPTIONS = ["model", "backend", "dimensions", "artifactSha256", "dtype", "pooling", "normalization", "queryPrefix",
  "passagePrefix", "tokenCap", "mrl", "revision", "canaryMinCosine"];
const VERB_OPTIONS = {
  status: COMMON, list: COMMON, add: ADD_OPTIONS, remove: [], probe: ["deep"], select: [],
  install: ["slot", "model", "file", "sha256", "embeddingProfile", "acceptLicense", "wait", "wheelDir", "acceptDownload", "mmproj"],
  start: ["slot"], stop: ["slot"], restart: ["slot"], uninstall: ["slot"], "acknowledge-egress": [], "revoke-egress": [],
  "profile-add": PROFILE_OPTIONS, "profile-remove": [], "profile-list": COMMON,
};
const ALL_OPTIONS = [...new Set([...COMMON, ...ADD_OPTIONS, ...PROFILE_OPTIONS, "deep", "slot", "file", "sha256", "acceptLicense", "wait", "wheelDir", "acceptDownload", "mmproj"])];

/** The verbs of `openclaw plur1bus instance`. */
export const INSTANCE_VERBS = Object.freeze(["status", "list", "add", "remove", "probe", "select", "install", "start", "stop", "restart",
  "uninstall", "acknowledge-egress", "revoke-egress", "profile"]);

const refuse = () => decisionError("denied_value");
const wholeNumber = (value) => {
  if (typeof value !== "string" || !/^\d{1,9}$/.test(value)) throw refuse();
  return Number(value);
};
const fraction = (value) => {
  if (typeof value !== "string" || !/^(0|1)(\.\d{1,6})?$|^\.\d{1,6}$/.test(value)) throw refuse();
  return Number(value);
};
const present = value => value !== undefined && value !== false;
const textValue = (value) => {
  if (typeof value !== "string" || !value) throw refuse();
  return value;
};
const only = (...parts) => Object.fromEntries(parts.filter(([, value]) => value !== undefined));
const slotOf = (value) => {
  if (!SLOTS.includes(value)) throw refuse();
  return value;
};

/**
 * Turn the command line of one verb into a plan: a status read, or admin requests sent one after another.
 * Throws a `denied_value` error for options that belong to another verb, missing values and malformed numbers.
 * @param {string} verb Verb as typed (`profile` takes its sub-verb as `first`).
 * @param {string|undefined} first First positional argument.
 * @param {string|undefined} second Second positional argument.
 * @param {object} options Parsed options (camelCase).
 * @returns {{type: "status"|"list"|"profile-list", json: boolean}|{type: "admin", request: object, wait?: string}
 *   |{type: "slots", operation: string, slot?: string}}
 */
export function planInstanceCommand(verb, first, second, options = {}) {
  const key = verb === "profile" ? `profile-${first}` : verb;
  if (!Object.hasOwn(VERB_OPTIONS, key)) throw refuse();
  const own = VERB_OPTIONS[key];
  if (ALL_OPTIONS.some(name => !own.includes(name) && present(options[name]))) throw refuse();
  const noPositional = () => { if (first !== undefined || second !== undefined) throw refuse(); };
  switch (key) {
    case "status": noPositional(); return { type: "status", json: options.json === true };
    case "list": noPositional(); return { type: "list", json: options.json === true };
    case "profile-list": if (second !== undefined) throw refuse(); return { type: "profile-list", json: options.json === true };
    case "add": {
      noPositional();
      return { type: "admin", request: {
        operation: "add", id: textValue(options.id), baseUrl: textValue(options.baseUrl),
        ...only(["label", options.label], ["backend", options.backend], ["model", options.model], ["apiKeyEnv", options.apiKeyEnv],
          ["apiKeyRef", options.apiKeyRef], ["embeddingProfile", options.embeddingProfile], ["embeddingModel", options.embeddingModel],
          ["modelSha256", options.modelSha256]),
        ...(options.priority !== undefined ? { priority: wholeNumber(options.priority) } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: wholeNumber(options.timeoutMs) } : {}),
        ...(options.maxConcurrent !== undefined ? { maxConcurrent: wholeNumber(options.maxConcurrent) } : {}),
        ...(options.acknowledgeEgress === true ? { acknowledgeEgress: true } : {}),
      } };
    }
    case "remove": case "acknowledge-egress": case "revoke-egress":
      if (second !== undefined) throw refuse();
      return { type: "admin", request: { operation: key, id: textValue(first) } };
    case "probe":
      if (second !== undefined) throw refuse();
      return { type: "admin", request: { operation: "probe", ...(first !== undefined ? { id: textValue(first) } : {}), ...(options.deep === true ? { deep: true } : {}) } };
    case "select": {
      const use = textValue(first);
      const mode = textValue(second);
      // mediaEmbedding and imageDescription take every mode; the controller writes only behind operator.admin.
      if (!USES.includes(use) || !USE_MODES.includes(mode)) throw refuse();
      return { type: "admin", request: { operation: "set-use", use, mode } };
    }
    case "install": {
      noPositional();
      const slot = slotOf(options.slot);
      const file = options.file !== undefined;
      if (file !== (options.sha256 !== undefined) || file !== (options.embeddingProfile !== undefined) || (file && options.model !== undefined)
        || (file && slot !== "embedding")) throw refuse();
      if ((options.wheelDir !== undefined || options.acceptDownload === true) && slot !== "media") throw refuse();
      if (options.mmproj !== undefined && slot !== "vision") throw refuse();
      return { type: "admin", wait: options.wait === true ? slot : undefined,
        ...(options.wheelDir !== undefined ? { before: { operation: "set-litert", wheelDir: textValue(options.wheelDir) } } : {}), request: {
        operation: "install", slot,
        ...(options.mmproj !== undefined ? { mmproj: textValue(options.mmproj) } : {}),
        ...(options.acceptDownload === true ? { allowWheelDownload: true } : {}),
        ...(file ? { file: textValue(options.file), sha256: textValue(options.sha256), profile: textValue(options.embeddingProfile) }
          : options.model !== undefined ? { model: textValue(options.model) } : {}),
        ...(options.acceptLicense === true ? { acceptLicense: true } : {}),
      } };
    }
    case "uninstall":
      noPositional();
      return { type: "admin", request: { operation: "uninstall", slot: slotOf(options.slot) } };
    case "start": case "stop": case "restart":
      noPositional();
      return options.slot === undefined ? { type: "slots", operation: key } : { type: "admin", request: { operation: key, slot: slotOf(options.slot) } };
    case "profile-remove":
      return { type: "admin", request: { operation: "profile-remove", id: textValue(second) } };
    case "profile-add": {
      const profile = {
        id: textValue(second), model: textValue(options.model), dimensions: wholeNumber(options.dimensions),
        artifactSha256: textValue(options.artifactSha256),
        ...only(["backend", options.backend], ["dtype", options.dtype], ["pooling", options.pooling], ["normalization", options.normalization],
          ["queryPrefix", options.queryPrefix], ["passagePrefix", options.passagePrefix], ["revision", options.revision]),
        ...(options.tokenCap !== undefined ? { tokenCap: wholeNumber(options.tokenCap) } : {}),
        ...(options.mrl === true ? { mrl: true } : {}),
        ...(options.canaryMinCosine !== undefined ? { canary: { minCosine: fraction(options.canaryMinCosine) } } : {}),
      };
      return { type: "admin", request: { operation: "profile-add", profile } };
    }
    default:
      throw refuse();
  }
}

/** Human-readable status for the terminal (German; the JSON form is the machine-readable one). */
function formatStatus(status) {
  if (!status || status.ok === false) return `Lokale Instanz: nicht erreichbar (${status?.code ?? "unbekannt"}).`;
  const view = describeInstance(status);
  if (!view) return "Lokale Instanz: nicht eingerichtet.";
  const lines = [renderInstanceLine(status, "de")];
  for (const endpoint of view.endpoints) {
    const caps = endpoint.capabilities;
    const chips = caps ? [caps.chat ? "Chat" : null, caps.systemone ? "System One" : null,
      caps.embeddings ? `Embeddings ${caps.dimensions ?? "?"} (${caps.verified})` : null].filter(Boolean).join(", ") : "ungeprüft";
    lines.push(`  ${endpoint.id}\t${endpoint.label}\t${endpoint.host}\t${instanceStateLabel(endpoint.state, "de")}${endpoint.blocked ? ` (${endpoint.blocked})` : ""}`
      + `\t${endpoint.latencyMs === null ? "-" : `${endpoint.latencyMs} ms`}\t${chips}`);
  }
  for (const slot of view.local) {
    lines.push(`  lokal:${slot.slot}\t${slot.model || "-"}\tModell ${slot.files}\tProzess ${instanceProcessLabel(slot.process, "de")}\tSoll ${slot.run ? "läuft" : "gestoppt"}`);
  }
  return lines.join("\n");
}

function formatList(status) {
  const view = describeInstance(status);
  if (!view) return "Lokale Instanz: nicht eingerichtet.";
  const lines = ["Endpunkte:", ...view.endpoints.map(endpoint => `  ${endpoint.id}\t${endpoint.label}\t${endpoint.host}\tPriorität ${endpoint.priority ?? "-"}\t${endpoint.enabled ? "an" : "aus"}`)];
  lines.push("Embedding-Profile:", ...view.profiles.map(profile => `  ${profile.id}\t${profile.model}\t${profile.dimensions ?? "?"} Dimensionen`));
  return lines.join("\n");
}

/**
 * Register `openclaw plur1bus instance <verb>` on the maintenance root. Reads go to operator.read, every change to operator.admin.
 * @param {object} root The `plur1bus` command.
 * @param {{callGateway?: Function, write?: (text: string) => void, setExitCode?: (code: number) => void, poll?: (ms: number) => Promise<unknown>}} [deps]
 *   Injection points for tests; the defaults use the Gateway CLI runtime and the process.
 */
export function registerInstanceCli(root, {
  callGateway, write = line => process.stdout.write(line), setExitCode = (code) => { process.exitCode = code; }, poll = delay,
} = {}) {
  root.command("instance")
    .description("Manage the shared local inference instance (external GPU hosts and the managed local fallback)")
    .argument("<verb>", `${INSTANCE_VERBS.join(", ")}`)
    .argument("[first]", "endpoint id, purpose (select) or profile verb (add, remove, list)")
    .argument("[second]", "mode (select) or profile id")
    .option("--json", "status, list: print the JSON document")
    .option("--id <id>", "add: endpoint id")
    .option("--base-url <url>", "add: address of the endpoint (https; http only for private networks)")
    .option("--label <text>", "add: display name")
    .option("--backend <name>", "add: llama-server, litert-lm or other; profile add: llama-server, litert-lm or other")
    .option("--priority <n>", "add: lower numbers are tried first")
    .option("--model <name>", "add: model name the server expects; install: catalog model id; profile add: model name")
    .option("--api-key-env <name>", "add: name of the environment variable that holds the key")
    .option("--api-key-ref <ref>", "add: name of a host secret that holds the key")
    .option("--timeout-ms <n>", "add: request timeout in milliseconds")
    .option("--max-concurrent <n>", "add: parallel requests")
    .option("--embedding-profile <id>", "add: embedding profile this endpoint serves; install: embedding profile of the file")
    .option("--embedding-model <name>", "add: model name the server expects for embeddings")
    .option("--model-sha256 <hex>", "add: SHA-256 of the served embedding model (must equal the profile's)")
    .option("--acknowledge-egress", "add: confirm that memory texts may be sent to this host")
    .option("--deep", "probe: also run the deep probe")
    .option("--slot <slot>", "chat, embedding, media or vision")
    .option("--file <path>", "install: absolute path of a model file")
    .option("--sha256 <hex>", "install: SHA-256 of the file")
    .option("--accept-license", "install: accept the licence of the model")
    .option("--wait", "install: wait for the download to finish")
    .option("--wheel-dir <path>", "install --slot media: directory with the pinned wheels (stored in local.litert.wheelDir)")
    .option("--accept-download", "install --slot media: allow fetching the pinned wheels from the package hosts")
    .option("--mmproj <id>", "install --slot vision: catalog id of the image projector")
    .option("--dimensions <n>", "profile add: vector length")
    .option("--artifact-sha256 <hex>", "profile add: SHA-256 of the model file")
    .option("--dtype <name>", "profile add: data type of the model")
    .option("--pooling <name>", "profile add: mean, cls, last or none")
    .option("--normalization <name>", "profile add: l2 or none")
    .option("--query-prefix <text>", "profile add: prefix for queries")
    .option("--passage-prefix <text>", "profile add: prefix for passages")
    .option("--token-cap <n>", "profile add: longest input in tokens")
    .option("--mrl", "profile add: the model allows shortened vectors")
    .option("--revision <text>", "profile add: revision of the model")
    .option("--canary-min-cosine <x>", "profile add: smallest accepted cosine against the reference vector")
    .action(async (verb, first, second, options) => {
      const send = async (method, params, scope, timeout = "30000") => {
        const fn = callGateway ?? (await loadOpenClawGatewayRuntime()).callGatewayFromCli;
        return fn(method, { timeout, json: true }, params, { progress: false, scopes: [scope] });
      };
      const readStatus = () => send(INSTANCE_STATUS_METHOD, {}, "operator.read");
      const admin = request => send(INSTANCE_ADMIN_METHOD, request, "operator.admin",
        PROBING_OPERATIONS.has(request.operation) ? String(PROBE_WAIT_MS) : undefined);
      const emit = (result) => {
        write(JSON.stringify(result, null, 2) + "\n");
        if (result?.ok === false) setExitCode(1);
      };
      let plan;
      try {
        plan = planInstanceCommand(verb, first, second, options);
      } catch (error) {
        if (error?.code !== "denied_value") throw error;
        emit({ ok: false, code: "denied_value" });
        return;
      }
      if (plan.type === "status" || plan.type === "list" || plan.type === "profile-list") {
        const status = await readStatus();
        if (plan.json) {
          write(JSON.stringify(status, null, 2) + "\n");
        } else {
          write((plan.type === "status" ? formatStatus(status) : formatList(status)) + "\n");
        }
        if (status?.ok === false) setExitCode(1);
        return;
      }
      if (plan.type === "slots") {
        // Without --slot the verb applies to every slot it can: the installed ones to start, the ones that run to stop, failed ones to restart.
        const status = await readStatus();
        if (status?.ok === false) return emit(status);
        const wanted = SLOTS.filter((slot) => {
          const state = status.slots?.[slot];
          if (plan.operation === "start") return state?.files?.state === "ready" && state.run !== true;
          if (plan.operation === "stop") return state?.run === true || ["starting", "running", "restarting"].includes(state?.process?.state);
          return state?.process?.state === "failed";
        });
        if (!wanted.length) return emit({ ok: false, code: plan.operation === "start" ? "not_ready" : "restart_unchanged", results: [] });
        const results = [];
        for (const slot of wanted) results.push({ slot, ...(await admin({ operation: plan.operation, slot })) });
        return emit({ ok: results.every(result => result.ok), results });
      }
      if (plan.before) {
        const prior = await admin(plan.before);
        if (prior?.ok === false) return emit(prior);
      }
      let result = await admin(plan.request);
      if (plan.wait && result?.ok) {
        const expires = Date.now() + INSTALL_WAIT_MS;
        while (true) {
          const status = await readStatus();
          const files = status?.slots?.[plan.wait]?.files;
          if (!files || !["downloading", "validating"].includes(files.state) || Date.now() > expires) {
            result = { ok: files?.state === "ready", code: files?.state === "ready" ? "install_ready" : (files?.errorCode ?? files?.state ?? "install_unknown"), slot: plan.wait, state: files?.state ?? null };
            break;
          }
          await poll(2_000);
        }
      }
      emit(result);
    });
}
