/**
 * adapter/openclaw/register-media-api.js: Gateway methods and CLI of the media space (spec v2 chapter 10, package B1-10).
 *
 * This file is loaded statically but imports nothing of the media space: the logic lives in `lib/media/admin.js`, imported
 * dynamically on the first call that needs it. Without a `mediaSpace` block the status method answers "not configured" from the raw
 * config alone, so nothing is imported, probed or created. Reads need operator.read, every change operator.admin (the scope is
 * enforced by the host before the handler runs; the handler never trusts a client-side hidden switch).
 */

import { decisionError } from "../../lib/local-decision/download.js";
import { loadOpenClawGatewayRuntime } from "../../lib/setup/feature-cron-plugin-runtime.js";

/** Gateway method that reports the media space (operator.read). */
export const MEDIA_STATUS_METHOD = "plur1bus.media.status";
/** Gateway method of every change of the media space (operator.admin). */
export const MEDIA_ADMIN_METHOD = "plur1bus.media.admin";
/** Read-only re-embedding actions; they never need the runtime to be up, so they answer fast and the CLI waits only briefly. */
const REEMBED_READ_ACTIONS = new Set([undefined, "report", "status"]);
const isReembedRead = (request) => request?.operation === "reembed" && REEMBED_READ_ACTIONS.has(request.action);
const READ_TIMEOUT_MS = "10000";
const WRITE_TIMEOUT_MS = "600000";
const INSTANCE_ADMIN_METHOD = "plur1bus.instance.admin";
const INSTANCE_STATUS_METHOD = "plur1bus.instance.status";
const PLUGIN_ID = "memory-lancedb-namespaced";

const LIMIT_NAMES = ["maxFileBytes", "maxAudioSeconds", "maxImagePixels", "maxBlobBytes", "maxStoreBytes"];
const FIELDS = {
  enable: ["operation", "agent", "mode", "modality", "chatKind", "limits", "evaluatedShadow", "sinceMs"],
  disable: ["operation", "agent", "modality", "chatKind"],
  describe: ["operation", "on", "maxPerHour"],
  ffmpeg: ["operation", "action", "path"],
  detect: ["operation"],
  queue: ["operation", "action", "agent"],
  purge: ["operation", "agent", "olderThanDays"],
  delete: ["operation", "agent", "id", "withText", "listSnapshots"],
  reembed: ["operation", "action", "profile", "id", "token", "for", "scope", "acknowledgeLostWrites", "deleteStranded", "confirmUniqueRows", "listSnapshots", "graceDays", "apply"],
};
/** The operations of `plur1bus.media.admin`. */
export const MEDIA_OPERATIONS = Object.freeze(Object.keys(FIELDS));

const text = (value, max = 256) => typeof value === "string" && value.length > 0 && value.length <= max;
const optText = (value) => value === undefined || text(value);
const posInt = (value) => Number.isSafeInteger(value) && value > 0 && value <= 1_099_511_627_776;

const REEMBED_ACTIONS = ["report", "plan", "token", "run", "pause", "catchup", "cancel", "status", "switch", "switchback", "switchbackPreview", "rollback", "discard", "cleanup"];
const REEMBED_EXTRAS = ["profile", "token", "for", "scope", "acknowledgeLostWrites", "deleteStranded", "confirmUniqueRows", "listSnapshots", "graceDays", "apply"];
/**
 * Strict fields per action (design 5.2). The request is checked without state: a token that only some states need (`discard` of a target takes none) is
 * optional here and enforced by the runtime.
 */
function reembedFieldsOk(raw) {
  const action = raw.action ?? "report";
  if (!REEMBED_ACTIONS.includes(action)) return false;
  const has = (name) => raw[name] !== undefined;
  const id = () => text(raw.id, 128) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.id);
  const bool = (name) => raw[name] === undefined || typeof raw[name] === "boolean";
  // Only the listed extras may be present; every other one is refused.
  const only = (...allowed) => REEMBED_EXTRAS.every((name) => allowed.includes(name) || !has(name));
  switch (action) {
    case "report": return !has("id") && only();
    case "plan": return text(raw.profile, 128) && !has("id") && only("profile");
    case "token": return id() && (raw.for === "run" || raw.for === "discard-previous") && (raw.scope === undefined || (raw.for === "discard-previous" && ["previous", "holder", "rolledBack"].includes(raw.scope))) && only("for", "scope");
    case "run": case "catchup": case "switch": return id() && text(raw.token, 1024) && only("token");
    case "pause": case "cancel": case "rollback": case "switchbackPreview": return id() && only();
    case "switchback": return id() && bool("acknowledgeLostWrites") && only("acknowledgeLostWrites");
    case "discard":
      return id() && (raw.scope === undefined || ["target", "previous", "holder", "rolledBack"].includes(raw.scope)) && (raw.token === undefined || text(raw.token, 1024))
        && bool("deleteStranded") && bool("confirmUniqueRows") && bool("listSnapshots") && (raw.deleteStranded === undefined || raw.scope === "previous" || raw.scope === "holder")
        && (raw.confirmUniqueRows === undefined || (raw.scope !== "previous" && raw.scope !== "holder")) && only("scope", "token", "deleteStranded", "confirmUniqueRows", "listSnapshots");
    case "cleanup": return !has("id") && (raw.graceDays === undefined || (Number.isSafeInteger(raw.graceDays) && raw.graceDays >= 0 && raw.graceDays <= 3650)) && bool("apply") && only("graceDays", "apply");
    default: return (!has("id") || id()) && only();
  }
}

/**
 * Strict field check of one administrator request. Unknown keys and values outside the closed sets throw `denied_value`.
 * @param {unknown} raw Request with an `operation`.
 * @returns {object} The same request.
 */
export function validateMediaRequest(raw) {
  const operation = raw?.operation;
  if (typeof operation !== "string" || !Object.hasOwn(FIELDS, operation) || typeof raw !== "object" || Array.isArray(raw)
    || Object.keys(raw).some((key) => !FIELDS[operation].includes(key))) throw decisionError("denied_value");
  const modality = (value) => value === undefined || value === "image" || value === "audio";
  const chatKind = (value) => value === undefined || value === "direct" || value === "group";
  const ok = (() => {
    switch (operation) {
      case "enable":
        return optText(raw.agent) && (raw.mode === undefined || raw.mode === "shadow" || raw.mode === "on") && modality(raw.modality) && chatKind(raw.chatKind)
          && (raw.evaluatedShadow === undefined || typeof raw.evaluatedShadow === "boolean")
          && (raw.sinceMs === undefined || (Number.isSafeInteger(raw.sinceMs) && raw.sinceMs >= 0))
          && (raw.limits === undefined || (Boolean(raw.limits) && typeof raw.limits === "object" && !Array.isArray(raw.limits)
            && Object.entries(raw.limits).every(([key, value]) => LIMIT_NAMES.includes(key) && posInt(value))));
      case "disable":
        return optText(raw.agent) && modality(raw.modality) && chatKind(raw.chatKind) && !(raw.modality !== undefined && raw.chatKind !== undefined);
      case "describe":
        return typeof raw.on === "boolean" && (raw.maxPerHour === undefined || (Number.isSafeInteger(raw.maxPerHour) && raw.maxPerHour > 0 && raw.maxPerHour <= 100_000));
      case "ffmpeg":
        return ["detect", "on", "off"].includes(raw.action) && (raw.path === undefined || (text(raw.path, 1024) && raw.path.startsWith("/") && !raw.path.includes("..")));
      case "detect":
        return true;
      case "reembed":
        return reembedFieldsOk(raw);
      case "queue":
        return (raw.action === "retry" || raw.action === "clear") && optText(raw.agent);
      case "purge":
        return optText(raw.agent) && (raw.olderThanDays === undefined || (Number.isSafeInteger(raw.olderThanDays) && raw.olderThanDays > 0 && raw.olderThanDays <= 36_500));
      case "delete":
        return text(raw.agent) && text(raw.id, 64) && (raw.withText === undefined || typeof raw.withText === "boolean")
          && (raw.listSnapshots === undefined || typeof raw.listSnapshots === "boolean");
      default:
        return false;
    }
  })();
  if (!ok) throw decisionError("denied_value");
  return raw;
}

/**
 * Register the two Gateway methods. Registered also without a `mediaSpace` block: the first `enable` runs through them.
 * @param {{api: object, cfg?: object, deps?: {writer?: object|null, worker?: Function, instance?: Function, lifecycle?: Function,
 *   baseDbPath?: string, workspaceDirOf?: Function, archiveDir?: Function, snapshots?: Function, findLinkedText?: Function,
 *   forgetText?: Function, reembed?: Function, shadowCounters?: Function, now?: Function}, logger?: object}} options
 *   `deps.shadowCounters` and the other callbacks are read at call time.
 * @returns {boolean} True when the methods were registered.
 */
export function registerMediaApi({ api, cfg = {}, deps = {}, logger } = {}) {
  if (typeof api?.registerGatewayMethod !== "function") return false;
  let admin = null;
  async function load() {
    if (admin) return admin;
    const { createMediaAdmin } = await import("../../lib/media/admin.js");
    admin = createMediaAdmin({
      liveConfig: () => cfg.mediaSpace, writer: deps.writer ?? configWriter(api), baseDbPath: deps.baseDbPath, logger, ...deps,
    });
    return admin;
  }
  api.registerGatewayMethod(MEDIA_STATUS_METHOD, async ({ params, respond }) => {
    const view = params?.view;
    if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params)
      || Object.keys(params).some((key) => key !== "view" && key !== "agent") || (view !== undefined && view !== "status" && view !== "queue"))) {
      return respond(true, { ok: false, code: "denied_value" });
    }
    // Without a block there is nothing to report: no import, no probe, no directory.
    if (cfg.mediaSpace === undefined || cfg.mediaSpace === null) {
      // Except a block this process stored: it waits for the restart.
      return respond(true, { ok: true, configured: false, enabled: false, ...(admin?.restartRequired() ? { restartRequired: true } : {}) });
    }
    try {
      const media = await load();
      return respond(true, view === "queue" ? await media.queueView({ agent: params.agent }) : await media.status());
    } catch {
      logger?.warn?.("plur1bus media: status_failed");
      return respond(true, { ok: false, code: "failed" });
    }
  }, { scope: "operator.read" });
  api.registerGatewayMethod(MEDIA_ADMIN_METHOD, async ({ params, respond }) => {
    try {
      validateMediaRequest(params);
    } catch {
      return respond(true, { ok: false, code: "denied_value" });
    }
    // Read-only re-embedding without an enabled media space: the runtime does not exist, so answer at once (no import, no probe).
    if (isReembedRead(params) && cfg.mediaSpace?.enabled !== true) {
      return respond(true, { ok: false, code: "runtime_unavailable" });
    }
    try {
      return respond(true, await (await load()).apply(params));
    } catch {
      logger?.warn?.("plur1bus media: admin_failed");
      return respond(true, { ok: false, code: "failed" });
    }
  }, { scope: "operator.admin" });
  return true;
}

/** Writer of the `mediaSpace` block; mirrors the writer of `localInference`. */
function configWriter(api) {
  const config = api?.runtime?.config;
  if (typeof config?.mutateConfigFile !== "function") return null;
  return {
    async updateMediaSpace(update) {
      let next;
      await config.mutateConfigFile({
        afterWrite: { mode: "none", reason: "PLUR1BUS media space: the running engine reads the block at start" },
        mutate(draft) {
          const entry = draft?.plugins?.entries?.[PLUGIN_ID];
          if (!entry || typeof entry !== "object") throw decisionError("config_write_unavailable");
          entry.config ??= {};
          next = update(entry.config.mediaSpace);
          entry.config.mediaSpace = next;
        },
      });
      return next;
    },
  };
}

const refuse = () => decisionError("denied_value");
const KINDS = { embedding: "mediaEmbedding", description: "description" };
const whole = (value) => {
  if (typeof value !== "string" || !/^\d{1,13}$/.test(value)) throw refuse();
  return Number(value);
};
const word = (value) => {
  if (typeof value !== "string" || !value) throw refuse();
  return value;
};
const LIMIT_OPTIONS = { maxFileBytes: "maxFileBytes", maxAudioSeconds: "maxAudioSeconds", maxImagePixels: "maxImagePixels", maxBlobBytes: "maxBlobBytes", maxStoreBytes: "maxStoreBytes" };
const VERB_OPTIONS = {
  status: ["json"], queue: ["agent", "json"], retry: ["agent"], detect: [], canary: ["modality", "store"], bench: [],
  enable: ["agent", "mode", "modality", "chatKind", "shadowEvaluated", "sinceMs", ...Object.keys(LIMIT_OPTIONS)],
  disable: ["agent", "modality", "chatKind"], describe: ["maxPerHour"], ffmpeg: ["path"], ack: ["kind"], revoke: ["kind"],
  endpoint: ["kind", "embeddingProfile", "model", "modalities", "remove"], purge: ["agent", "olderThan"],
  delete: ["agent", "withText", "listSnapshots"],
  reembed: ["targetProfile", "id", "token", "for", "scope", "acknowledgeLostWrites", "deleteStranded", "confirmUniqueRows", "listSnapshots", "graceDays", "apply", "preview"],
};
/** The actions the command line offers (`switchbackPreview` is `switchback --preview`). */
const CLI_REEMBED_ACTIONS = REEMBED_ACTIONS.filter((name) => name !== "switchbackPreview");
const ALL_OPTIONS = [...new Set(Object.values(VERB_OPTIONS).flat())];
/** The verbs of `openclaw plur1bus media`. */
export const MEDIA_VERBS = Object.freeze(Object.keys(VERB_OPTIONS));

/**
 * Turn the command line of one verb into a plan: a status read, an admin request to the media method, or one to the instance method.
 * Throws `denied_value` for options that belong to another verb and for malformed values.
 * @param {string} verb
 * @param {string|undefined} first First positional argument.
 * @param {object} options Parsed options (camelCase).
 * @returns {{type: "status"|"queue", json: boolean, agent?: string}|{type: "media"|"instance", request: object}|{type: "bench"}}
 */
export function planMediaCommand(verb, first, options = {}) {
  if (!Object.hasOwn(VERB_OPTIONS, verb)) throw refuse();
  const own = VERB_OPTIONS[verb];
  if (ALL_OPTIONS.some((name) => !own.includes(name) && options[name] !== undefined && options[name] !== false)) throw refuse();
  const none = () => { if (first !== undefined) throw refuse(); };
  switch (verb) {
    case "status": none(); return { type: "status", json: options.json === true };
    case "bench": none(); return { type: "bench" };
    case "queue":
      if (first === "clear") return { type: "media", request: { operation: "queue", action: "clear", ...(options.agent ? { agent: word(options.agent) } : {}) } };
      none();
      return { type: "queue", json: options.json === true, ...(options.agent ? { agent: word(options.agent) } : {}) };
    case "retry": none(); return { type: "media", request: { operation: "queue", action: "retry", ...(options.agent ? { agent: word(options.agent) } : {}) } };
    case "detect": none(); return { type: "media", request: { operation: "detect" } };
    case "reembed": {
      // `media reembed [report|plan|token|run|pause|catchup|cancel|status|switch|switchback|rollback|discard|cleanup]`: without an action the read-only report.
      if (first !== undefined && !CLI_REEMBED_ACTIONS.includes(first)) throw refuse();
      const action = first === "switchback" && options.preview === true ? "switchbackPreview" : first;
      const request = { operation: "reembed", ...(action ? { action } : {}), ...(options.targetProfile ? { profile: word(options.targetProfile) } : {}),
        ...(options.id ? { id: word(options.id) } : {}), ...(options.token ? { token: word(options.token) } : {}),
        ...(options.for ? { for: word(options.for) } : {}), ...(options.scope ? { scope: word(options.scope) } : {}),
        ...(options.acknowledgeLostWrites === true ? { acknowledgeLostWrites: true } : {}), ...(options.deleteStranded === true ? { deleteStranded: true } : {}),
        ...(options.confirmUniqueRows === true ? { confirmUniqueRows: true } : {}), ...(options.listSnapshots === true ? { listSnapshots: true } : {}),
        ...(options.graceDays !== undefined ? { graceDays: whole(options.graceDays) } : {}), ...(options.apply === true ? { apply: true } : {}) };
      // The token of a switch, a catch-up and an irreversible discard is read hidden from stdin by the command, never taken from argv (`run` keeps `--token`).
      const hidden = request.token === undefined && (["run", "catchup", "switch"].includes(action) || (action === "discard" && ["previous", "holder", "rolledBack"].includes(request.scope)));
      // A placeholder keeps the request valid; the command replaces it with the hidden input before it sends.
      if (hidden) request.token = "pending";
      validateMediaRequest(request);
      return { type: "media", request, ...(request.token === "pending" ? { readToken: true } : {}) };
    }
    case "enable": {
      none();
      const limits = Object.fromEntries(Object.keys(LIMIT_OPTIONS).filter((name) => options[name] !== undefined).map((name) => [name, whole(options[name])]));
      return { type: "media", request: { operation: "enable", ...(options.agent ? { agent: word(options.agent) } : {}),
        ...(options.mode ? { mode: word(options.mode) } : {}), ...(options.modality ? { modality: word(options.modality) } : {}),
        ...(options.chatKind ? { chatKind: word(options.chatKind) } : {}), ...(Object.keys(limits).length ? { limits } : {}),
        ...(options.shadowEvaluated === true ? { evaluatedShadow: true } : {}), ...(options.sinceMs !== undefined ? { sinceMs: whole(options.sinceMs) } : {}) } };
    }
    case "disable": none(); return { type: "media", request: { operation: "disable", ...(options.agent ? { agent: word(options.agent) } : {}),
      ...(options.modality ? { modality: word(options.modality) } : {}), ...(options.chatKind ? { chatKind: word(options.chatKind) } : {}) } };
    case "describe":
      if (first !== "on" && first !== "off") throw refuse();
      return { type: "media", request: { operation: "describe", on: first === "on", ...(options.maxPerHour !== undefined ? { maxPerHour: whole(options.maxPerHour) } : {}) } };
    case "ffmpeg":
      if (!["detect", "on", "off"].includes(first)) throw refuse();
      return { type: "media", request: { operation: "ffmpeg", action: first, ...(options.path ? { path: word(options.path) } : {}) } };
    case "purge": none(); return { type: "media", request: { operation: "purge", ...(options.agent ? { agent: word(options.agent) } : {}),
      ...(options.olderThan !== undefined ? { olderThanDays: whole(options.olderThan) } : {}) } };
    case "delete":
      if (!options.agent) throw refuse();
      return { type: "media", request: { operation: "delete", agent: word(options.agent), id: word(first),
        ...(options.withText === true ? { withText: true } : {}), ...(options.listSnapshots === true ? { listSnapshots: true } : {}) } };
    case "ack": case "revoke": {
      const kind = KINDS[options.kind];
      if (!kind) throw refuse();
      return { type: "instance", request: { operation: verb === "ack" ? "acknowledge-media-egress" : "revoke-media-egress", id: word(first), kind } };
    }
    case "endpoint": {
      const kind = KINDS[options.kind];
      if (!kind) throw refuse();
      if (options.remove === true) return { type: "instance", request: { operation: "set-endpoint-media", id: word(first), kind, value: null } };
      const value = kind === "mediaEmbedding"
        ? { profile: word(options.embeddingProfile), ...(options.model ? { model: word(options.model) } : {}),
          ...(options.modalities ? { modalities: word(options.modalities).split(",") } : {}) }
        : { ...(options.model ? { model: word(options.model) } : {}) };
      return { type: "instance", request: { operation: "set-endpoint-media", id: word(first), kind, value } };
    }
    case "canary": {
      if (options.store === true) {
        if (options.modality !== "image" && options.modality !== "audio") throw refuse();
        return { type: "instance", request: { operation: "store-media-canary", id: word(first), modality: options.modality } };
      }
      none();
      return { type: "instance", request: { operation: "probe", deep: true } };
    }
    default: throw refuse();
  }
}

/**
 * Text of the egress dialog (CLI and dashboard use the same wording): what leaves the machine and the LiteRT remainder risk.
 * @param {{kind: "mediaEmbedding"|"description", host?: string, litert?: boolean}} input
 * @returns {string} German text.
 */
export function mediaEgressNotice({ kind, host = "", litert = false }) {
  const target = host ? ` an ${host}` : "";
  const lines = kind === "description"
    ? [`Bilder gehen im Klartext${target}, damit sie beschrieben werden. Die Beschreibung ist maschinell und unsicher.`]
    : [`Bild- und Audiobytes verlassen diesen Rechner im Klartext${target}.`,
      `Jede Anfrage des Medien-Arms (Nutzernachricht aus den freigegebenen Chat-Arten) geht im Klartext${target}. Diese Bestätigung deckt die Anfragetexte mit ab.`];
  if (litert) lines.push("LiteRT-LM hat keine Authentifizierung und löst URLs sowie Dateipfade selbst auf; ein externer Host braucht Tailnet-ACL oder einen Proxy, der nur POST /v1/embeddings mit Data-URIs durchlässt.");
  return lines.join("\n");
}

/**
 * Register `openclaw plur1bus media <verb>` on the maintenance root.
 * @param {object} root The `plur1bus` command.
 * @param {{callGateway?: Function, write?: (text: string) => void, setExitCode?: (code: number) => void,
 *   ask?: (question: string) => Promise<string>, interactive?: boolean, readToken?: () => Promise<string>}} [deps] Injection points for tests.
 */
export function registerMediaCli(root, {
  callGateway, write = (line) => process.stdout.write(line), setExitCode = (code) => { process.exitCode = code; }, ask = null,
  interactive = Boolean(process.stdin.isTTY), readToken = null,
} = {}) {
  const cmd = root.command("media")
    .description("Manage the media space (images and audio as vectors, opt-in)")
    .argument("<verb>", MEDIA_VERBS.join(", "))
    .argument("[first]", "reembed: report, plan, token, run, pause, catchup, cancel, status, switch, switchback, rollback, discard or cleanup; ffmpeg: detect, on or off; describe: on or off; queue: clear; ack, revoke, endpoint, canary: endpoint id; delete: row id")
    .option("--json", "status, queue: print the JSON document")
    .option("--agent <id>", "queue, retry, purge, delete: agent (enable and disable refuse it: the block has no per-agent key)")
    .option("--mode <mode>", "enable: shadow or on")
    .option("--modality <name>", "enable, disable: image or audio; canary --store: image or audio")
    .option("--chat-kind <kind>", "enable, disable: direct or group")
    .option("--shadow-evaluated", "enable --mode on: confirm that the shadow counters were evaluated")
    .option("--since-ms <ms>", "enable, capture on: take media from this time on (default: the moment something is newly taken in)")
    .option("--max-per-hour <n>", "describe on: image descriptions per hour")
    .option("--path <path>", "ffmpeg: absolute path of the binary")
    .option("--kind <kind>", "ack, revoke, endpoint: embedding or description")
    // Never `--profile`: the host reads that option globally (profile directory) before the plugin sees it.
    .option("--embedding-profile <id>", "endpoint: embedding profile with a media block")
    .option("--target-profile <id>", "reembed plan: target profile")
    .option("--id <id>", "reembed run, pause, status: migration id")
    .option("--token <token>", "reembed run: confirmation token of the plan (the other token actions read it hidden from stdin)")
    .option("--for <purpose>", "reembed token: run or discard-previous (with --scope previous, holder or rolledBack: the token only works for that discard)")
    .option("--scope <scope>", "reembed discard: target, previous, holder or rolledBack")
    .option("--acknowledge-lost-writes", "reembed switchback: accept that rows only the newer generation holds stay behind")
    .option("--preview", "reembed switchback: only count what would stay behind")
    .option("--delete-stranded", "reembed discard --scope previous or holder: delete the rows that stayed behind (archive first)")
    .option("--confirm-unique-rows", "reembed discard --scope rolledBack: archive and drop the rows only that generation holds")
    .option("--grace-days <n>", "reembed cleanup: age of a cancelled or failed target")
    .option("--apply", "reembed cleanup: remove (default: dry run)")
    .option("--model <name>", "endpoint: model name the server expects")
    .option("--modalities <list>", "endpoint: image,audio")
    .option("--remove", "endpoint: remove the block")
    .option("--store", "canary: store the reference vector of --modality in the profile")
    .option("--older-than <days>", "purge: only rows older than this many days")
    .option("--with-text", "delete: also forget the text row of the same source message")
    .option("--list-snapshots", "delete, reembed discard: report the snapshots that still hold the medium");
  for (const name of Object.keys(LIMIT_OPTIONS)) {
    const flag = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    cmd.option(`--${flag} <n>`, `enable: operating limit ${name}`);
  }
  cmd.action(async (verb, first, options) => {
    const send = async (method, params, scope) => {
      const fn = callGateway ?? (await loadOpenClawGatewayRuntime()).callGatewayFromCli;
      // A read-only re-embedding call waits 10 s, everything else 10 min (a switch holds the gate up to 120 s); a gateway that does not answer ends as a clear code, never a hang.
      const readOnly = method === MEDIA_ADMIN_METHOD && isReembedRead(params);
      const timeout = readOnly ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS;
      if (!readOnly) return fn(method, { timeout, json: true }, params, { progress: false, scopes: [scope] });
      try {
        return await fn(method, { timeout, json: true }, params, { progress: false, scopes: [scope] });
      } catch {
        return { ok: false, code: "gateway_timeout" };
      }
    };
    const emit = (result) => {
      write(JSON.stringify(result, null, 2) + "\n");
      if (result?.ok === false) setExitCode(1);
    };
    let plan;
    try {
      plan = planMediaCommand(verb, first, options);
    } catch (error) {
      if (error?.code !== "denied_value") throw error;
      return emit({ ok: false, code: "denied_value" });
    }
    if (plan.type === "bench") return emit({ ok: true, code: "bench_reference", hint: "node bench/media-bench.mjs (uses BENCH_* keys from .env.bench, never gateway keys)" });
    if (plan.type === "status" || plan.type === "queue") {
      const status = await send(MEDIA_STATUS_METHOD, plan.type === "queue" ? { view: "queue", ...(plan.agent ? { agent: plan.agent } : {}) } : {}, "operator.read");
      write(JSON.stringify(status, null, 2) + "\n");
      if (status?.ok === false) setExitCode(1);
      return undefined;
    }
    if (plan.type === "instance") {
      const result = await send(INSTANCE_ADMIN_METHOD, plan.request, "operator.admin");
      if ((plan.request.operation === "acknowledge-media-egress") && result?.ok) {
        const status = await send(INSTANCE_STATUS_METHOD, {}, "operator.read").catch(() => null);
        // The warning is about the backend of the endpoint that was confirmed, not about a local slot that happens to exist.
        const endpoint = (status?.instance?.endpoints ?? []).find((entry) => entry?.id === plan.request.id);
        const litert = plan.request.kind === "mediaEmbedding" && endpoint?.backend === "litert-lm";
        return emit({ ...result, notice: mediaEgressNotice({ kind: plan.request.kind, host: result.host, litert }) });
      }
      return emit(result);
    }
    let request = plan.request;
    // Hidden input (or one line on a piped stdin): the token never enters argv, the shell history or the process list.
    const read = readToken ?? (async () => (await import("../../lib/setup/reembedding-plugin-runtime.js")).readHiddenConfirmationToken());
    const withToken = async (base) => {
      try {
        return { ...base, token: await read() };
      } catch (error) {
        if (error instanceof Error && /token/i.test(error.message)) return null;
        throw error;
      }
    };
    if (plan.readToken === true) {
      request = await withToken(request);
      if (!request) return emit({ ok: false, code: "token_required" });
    }
    let result = await send(MEDIA_ADMIN_METHOD, request, "operator.admin");
    // `discard` without `--scope` on a rolled-back migration means `rolledBack`, which needs the token: ask for it once, only when the runtime says so.
    if (request.operation === "reembed" && request.action === "discard" && request.scope === undefined && request.token === undefined && result?.code === "invalid_token") {
      const retry = await withToken(request);
      if (!retry) return emit({ ok: false, code: "token_required" });
      request = retry;
      result = await send(MEDIA_ADMIN_METHOD, request, "operator.admin");
    }
    // enable asks for the operating limits it is missing (spec 3.3); only when a person is at the terminal.
    if (request.operation === "enable" && result?.code === "limits_required" && interactive && typeof ask === "function") {
      const limits = { ...(request.limits ?? {}) };
      for (const name of result.missing ?? []) {
        if (!LIMIT_NAMES.includes(name)) continue;
        const answer = await ask(`${name}: `);
        if (/^\d{1,13}$/.test(String(answer).trim())) limits[name] = Number(answer);
      }
      request = { ...request, limits };
      result = await send(MEDIA_ADMIN_METHOD, request, "operator.admin");
    }
    return emit(result);
  });
}
