/**
 * lib/decision/describe.js: the read-only picture of the decision model that
 * the dashboard, the CLI and /plur1bus state show.
 *
 * It names route, host, uses, breaker and latency estimate. It never carries a
 * credential, an environment variable's value, a memory text or a request body;
 * a key is reported only as set or not set.
 */
import { normalizeDecisionConfig } from "./config.js";
import { egressState } from "./endpoint-policy.js";
import { typesafeCredential } from "./route.js";
import { checkDecisionUrl, classifyHost } from "./url-policy.js";
import { JEV_ENDPOINT } from "./jev-endpoint.js";
import { featureEnabled } from "../setup/experience-levels.js";

const TYPESAFE_HOST = new URL(JEV_ENDPOINT).host;
const USES = ["reminder", "chunking", "emotion", "recallFilter"];
// Uses that already ask the decision client and follow the configured provider.
// A use not in this set still reads its own legacy settings; the "available" column
// then only shows what the configured provider would allow, and the dashboard and
// /plur1bus state say so.
const CLIENT_USES = new Set(["reminder", "chunking", "emotion", "recallFilter"]);

function customKey(custom, env) {
  if (!custom) return { source: "none", set: false };
  if (custom.apiKey) return { source: "inline", set: true };
  if (custom.apiKeyRef) return { source: "ref", set: true };
  if (custom.apiKeyEnv) {
    const value = env?.[custom.apiKeyEnv];
    return { source: "env", set: typeof value === "string" && value.trim() !== "" };
  }
  return { source: "none", set: false };
}

function describeCustom(config, env) {
  const custom = config.custom;
  if (!custom?.baseUrl) return null;
  let host = null;
  let urlOk = true;
  let urlReason = null;
  let isPrivate = false;
  let plainHttp = false;
  if (custom.legacy) {
    const url = URL.parse(custom.baseUrl);
    urlOk = Boolean(url) && /^https?:$/.test(url.protocol) && !url.username && !url.password;
    if (url) {
      host = url.host.toLowerCase();
      isPrivate = classifyHost(url.hostname.replace(/^\[|\]$/g, "").toLowerCase()) === "private";
    }
    if (!urlOk) urlReason = "invalid-url";
  } else {
    const checked = checkDecisionUrl(custom.baseUrl);
    urlOk = checked.ok;
    if (checked.ok) {
      host = checked.host;
      isPrivate = checked.private;
      plainHttp = checked.plainHttp;
    } else {
      urlReason = checked.reason;
    }
  }
  const egress = egressState({ host, private: isPrivate, egress: { acknowledged: false, hostHash: "" }, custom });
  return {
    host, urlOk, urlReason, private: isPrivate, plainHttp, legacy: custom.legacy === true,
    model: custom.model || null, timeoutMs: custom.timeoutMs ?? null,
    key: customKey(custom, env), egressRequired: egress.required, acknowledged: egress.acknowledged,
  };
}

/**
 * Describe the decision model for display.
 * @param {{cfg?: object, env?: Record<string, string|undefined>, client: {describe: Function, peek: Function, stats: Function}}} options
 *   client is a decision client built from the same cfg.
 * @returns {{provider: string, source: string, route: string, host: string|null, external: boolean, acknowledged: boolean,
 *   instance?: {id: string, label: string}, custom: object|null, typesafe: {host: string, keySet: boolean, acknowledged: boolean},
 *   uses: Record<string, {available: boolean, reason: string|null, route: string, estimateMs: number|null, timeoutMs: number|null,
 *   live: boolean}>, live is false while the use does not yet follow this configuration,
 *   stats: Record<string, object>}} Plain data, safe to serialise.
 */
export function describeDecisionModel({ cfg = {}, env = process.env, client } = {}) {
  const config = normalizeDecisionConfig(cfg);
  const summary = client.describe();
  const uses = {};
  for (const use of USES) {
    const view = client.peek(use);
    const live = CLIENT_USES.has(use);
    uses[use] = { available: view.available, reason: view.reason, route: view.route, estimateMs: view.estimateMs, timeoutMs: view.timeoutMs, live };
    // 7.26.2: the recall filter has its own mode (recall.decisionFilter.mode, default on).
    if (use === "recallFilter") {
      const mode = cfg?.recall?.decisionFilter?.mode;
      uses[use].mode = mode === "off" || mode === "shadow" ? mode : (mode === undefined || mode === "on" ? "on" : "off");
      // The level Aware switches the filter off (cfg.experience is optional; without it nothing is masked).
      if (uses[use].mode !== "off" && cfg?.experience && !featureEnabled(cfg, null, "decisionFilter", { raw: cfg, current: true })) uses[use].mode = "level-off";
    }
  }
  return {
    provider: summary.provider, source: summary.source, route: summary.route, host: summary.host,
    external: summary.external, acknowledged: summary.acknowledged,
    // 7.27.0: only while the shared inference instance serves the local route.
    ...(summary.instance ? { instance: { id: summary.instance.id, label: summary.instance.label } } : {}),
    custom: describeCustom(config, env),
    typesafe: { host: TYPESAFE_HOST, keySet: Boolean(typesafeCredential(config, env)), acknowledged: config.egress?.typesafeRevoked !== true },
    uses, stats: client.stats(),
  };
}

const ROUTE_LABEL = {
  de: { typesafe: "Jev (TypeSafe)", custom: "eigener Provider", local: "lokales Modell", off: "aus (Zeitparser)" },
  en: { typesafe: "Jev (TypeSafe)", custom: "custom provider", local: "local model", off: "off (time parser)" },
};
const USE_LABEL = {
  de: { reminder: "Erinnerungen", chunking: "Aufteilung", emotion: "Emotion", recallFilter: "Recall-Filter" },
  en: { reminder: "reminders", chunking: "chunking", emotion: "emotion", recallFilter: "recall filter" },
};
const REASON_LABEL = {
  de: {
    off: "aus", "unsupported-use": "nicht unterstützt", "no-credential": "kein Schlüssel", "url-policy": "Adresse abgelehnt",
    "egress-blocked": "wartet auf Bestätigung", "skipped:budget": "kein Zeitbudget", "local-not-ready": "Modell nicht bereit",
    "local-busy": "Modell beschäftigt", "local-unavailable": "Modell nicht erreichbar", "breaker-open": "Sperre nach Fehlern",
    "route-too-slow": "ruht, Route zu langsam", "unknown-use": "unbekannt",
  },
  en: {
    off: "off", "unsupported-use": "not supported", "no-credential": "no key", "url-policy": "address refused",
    "egress-blocked": "awaiting acknowledgement", "skipped:budget": "no time budget", "local-not-ready": "model not ready",
    "local-busy": "model busy", "local-unavailable": "model unreachable", "breaker-open": "paused after failures",
    "route-too-slow": "idle, route too slow", "unknown-use": "unknown",
  },
};

/**
 * Plain-language reason a use is not running.
 * @param {string|null} reason Fallback code from the decision client.
 * @param {"de"|"en"} [lang] Language.
 * @returns {string} Label; the code itself for an unknown reason.
 */
export function decisionReasonLabel(reason, lang = "en") {
  if (!reason) return "";
  const table = REASON_LABEL[lang === "de" ? "de" : "en"];
  return Object.hasOwn(table, reason) ? table[reason] : reason;
}

/**
 * Whether a use that is switched on waits for the acknowledgement. An existing TypeSafe
 * use runs without one, and a recall filter in mode off does not run at all.
 * @param {Record<string, {reason?: string|null, mode?: string}>|undefined} uses Uses of a description.
 * @returns {boolean}
 */
export function hasEgressBlockedUse(uses) {
  return Object.values(uses ?? {}).some(view => view?.reason === "egress-blocked" && view.mode !== "off");
}

/**
 * The notice that memory texts leave for a host. Used wherever an
 * acknowledgement is shown or asked for.
 * @param {string} host Host name with optional port.
 * @param {"de"|"en"} [lang] Language.
 * @returns {string} Sentence.
 */
export function egressNotice(host, lang = "en") {
  return lang === "de"
    ? `Erinnerungstexte, Nachrichten und Anfragen gehen an ${host}.`
    : `Memory texts, messages and requests go to ${host}.`;
}

/**
 * One line for /plur1bus state: provider, route, host and what each use does.
 * @param {ReturnType<typeof describeDecisionModel>|null|undefined} decision Description from describeDecisionModel.
 * @param {"de"|"en"} [lang] Language.
 * @returns {string} Line; an empty string without a description.
 */
export function renderDecisionLine(decision, lang = "en") {
  if (!decision) return "";
  const l = lang === "de" ? "de" : "en";
  const route = ROUTE_LABEL[l][decision.route] ?? decision.route;
  const where = (decision.host ? (l === "de" ? ` bei ${decision.host}` : ` at ${decision.host}`) : "")
    + (decision.instance?.label ? (l === "de" ? ` über Instanz ${decision.instance.label}` : ` via instance ${decision.instance.label}`) : "");
  const uses = Object.entries(decision.uses ?? {}).map(([use, view]) => {
    const name = USE_LABEL[l][use] ?? use;
    if (use === "recallFilter" && view.mode === "level-off") return `${name} ${l === "de" ? "aus (Stufe Aware)" : "off (level Aware)"}`;
    if (use === "recallFilter" && view.mode === "off") return `${name} ${l === "de" ? "aus (Modus off)" : "off (mode off)"}`;
    const probe = view.mode === "shadow" ? (l === "de" ? " (nur Messung)" : " (measuring only)") : "";
    const state = (view.available ? (l === "de" ? "ja" : "yes") : decisionReasonLabel(view.reason, l)) + probe;
    return view.live === false ? `${name} (${l === "de" ? "Vorschau" : "preview"}: ${state})` : `${name} ${state}`;
  }).join(", ");
  const head = l === "de" ? "Decision-Modell" : "Decision model";
  const notice = decision.external && decision.host ? ` ${egressNotice(decision.host, l)}${decision.acknowledged ? "" : hasEgressBlockedUse(decision.uses)
    ? (l === "de" ? " (noch nicht bestätigt)" : " (not acknowledged yet)")
    : (l === "de" ? " (läuft wie bisher)" : " (running as before)")}` : "";
  return `${head}: ${route}${where} (${decision.provider}). ${l === "de" ? "Nutzungen" : "Uses"}: ${uses}.${notice}`;
}
