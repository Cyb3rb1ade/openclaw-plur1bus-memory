/**
 * lib/decision/client.js: one client for every decision-model use.
 *
 * Uses: reminder detection, capture chunking, emotion scoring and the recall
 * filter. Each use names the routes it accepts, its timeouts and whether
 * memory text may leave the machine only after an acknowledgement. The
 * transports are a registry keyed by route; another provider type (for
 * example an ONNX classifier for a single use) is added there and in the
 * use's route list without touching callers.
 *
 * Keys travel with their address: the TypeSafe credential goes only to the
 * TypeSafe endpoint, a custom credential only to the custom address.
 * Texts, credentials and request bodies are never logged.
 */
import { raceAbort } from "../abort.js";
import { createSecretRefCache, hostFetch, hostLoopbackFetch, SECRET_PURPOSES } from "../host-network.js";
import { JEV_DEFAULT_MODEL, JEV_ENDPOINT, resolveJevApiKey } from "./jev-endpoint.js";
import { withTimeout } from "../with-timeout.js";
import { readDecisionAnswers } from "./answers.js";
import { normalizeDecisionConfig } from "./config.js";
import { createAddressGuard, egressState, resolveAllAddresses } from "./endpoint-policy.js";
import { resolveDecisionRoute, systemOneEndpoint, typesafeCredential } from "./route.js";
import { checkDecisionUrl, classifyHost } from "./url-policy.js";
import { toWellFormedText } from "../text-utils.js";

const TYPESAFE_HOST = new URL(JEV_ENDPOINT).host;
const MAX_STATE_CHARS = 60_000;
const BREAKER_FAILURES = 3;
const BREAKER_COOLDOWN_MS = 30_000;
const EWMA_ALPHA = 0.3;
const SAMPLE_WINDOW = 64;
// d1-2B on CPU needs 25-68 s for 5-15 documents. Until a managed local route
// has measured samples it counts as that slow for uses that check speed.
const LOCAL_PRIOR_MS = 25_000;

/**
 * Per-use policy. timeouts are the defaults per route in ms (null: no fixed
 * default, the budget decides); fixedTimeout ignores a configured timeoutMs.
 * breaker: whether repeated failures open the route's breaker (only the recall
 * filter; the other uses never had one and keep their behaviour).
 * tryUnreadyLocal: ask the managed local server even while it is not reported ready (the reminder
 * detection always did and lets the supervisor answer).
 * rawAnswers: the caller reads the answers itself and gets the response's
 * answers object unchanged (chunking and emotion keep their own readers).
 * legacy: the use has its own settings block with its own credential
 * (captureChunkingJev). Without an explicit decisionModel (provider or custom
 * address) or a local choice such a use keeps asking TypeSafe with that
 * credential, needs no acknowledgement and follows no other route.
 */
export const DECISION_USES = Object.freeze({
  reminder: Object.freeze({ routes: ["typesafe", "custom", "local"], egress: false, waitForLocal: true,
    timeouts: { typesafe: 3000, custom: 60_000, local: 60_000 }, checkSpeed: false, breaker: false, tryUnreadyLocal: true }),
  chunking: Object.freeze({ routes: ["typesafe", "custom", "local"], egress: true, waitForLocal: true,
    timeouts: { typesafe: 5000, custom: 5000, local: 20_000 }, checkSpeed: false, breaker: false,
    rawAnswers: true, legacy: true }),
  emotion: Object.freeze({ routes: ["typesafe", "custom"], egress: true, waitForLocal: false,
    timeouts: { typesafe: 1000, custom: 1000 }, fixedTimeout: true, checkSpeed: false, breaker: false,
    rawAnswers: true, legacy: true }),
  recallFilter: Object.freeze({ routes: ["typesafe", "custom", "local"], egress: true, waitForLocal: false,
    timeouts: { typesafe: 600, custom: 1500, local: null }, checkSpeed: true, breaker: true }),
});

const text = value => (typeof value === "string" && value.trim() ? value.trim() : "");
const timeoutOf = value => (Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : undefined);

/**
 * The TypeSafe settings of each use that the legacy blocks configure: model, timeout and,
 * for uses with their own block, the credential source. Read from the configuration; an
 * explicit `uses` option wins.
 * @param {object} cfg Plugin configuration.
 * @param {{source: string}} config Normalised decision configuration.
 * @returns {Record<string, {apiKey?: string, apiKeyEnv?: string, model?: string, timeoutMs?: number}>}
 */
function legacyTypesafe(cfg, config) {
  const own = cfg?.captureChunkingJev && typeof cfg.captureChunkingJev === "object" ? cfg.captureChunkingJev : {};
  const jev = config.source !== "decisionModel" && cfg?.reminders?.jev && typeof cfg.reminders.jev === "object" ? cfg.reminders.jev : {};
  return {
    reminder: { model: text(jev.model), timeoutMs: timeoutOf(jev.timeoutMs) },
    chunking: { apiKey: own.apiKey, apiKeyEnv: own.apiKeyEnv, model: text(own.model), timeoutMs: timeoutOf(own.timeoutMs) },
    emotion: { apiKey: own.apiKey, apiKeyEnv: own.apiKeyEnv, model: text(own.model) },
  };
}

function percentile(sorted, p) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
}

/**
 * Create a decision client.
 * @param {object} options
 * @param {object} [options.cfg] Plugin configuration (decisionModel and the legacy reminders block).
 * @param {Record<string, string|undefined>} [options.env] Environment for credentials.
 * @param {object|(() => object|null)|null} [options.localHandle] Managed local runtime:
 *   {ready, endpoint(signal), tryEndpoint(signal), beginWork(), fetch}. May be a getter for a live handle.
 * @param {{hostFetch?: Function, loopbackFetch?: Function, resolveHost?: (hostname: string) => Promise<string[]>,
 *   resolveSecret?: (ref: string) => Promise<string>}} [options.fetchers] Injectable network ports.
 * @param {Record<string, {run: Function}>} [options.transports] Extra or replacement transports by route name.
 * @param {() => number} [options.clock] Millisecond clock for breaker, estimates and caches.
 * @param {Record<string, {apiKey?: string, apiKeyEnv?: string, model?: string, timeoutMs?: number}>} [options.uses]
 *   TypeSafe settings per use, replacing what is read from reminders.jev and captureChunkingJev.
 * @returns {{ask: Function, peek: Function, stats: Function, seedEstimate: Function, describe: Function}}
 */
export function createDecisionClient({ cfg = {}, env = process.env, localHandle = null, fetchers = {}, transports = {}, clock = Date.now, uses = {} } = {}) {
  const config = normalizeDecisionConfig(cfg);
  const useSettings = { ...legacyTypesafe(cfg, config), ...uses };
  // A use with its own block resolves its credential from that block alone.
  const typesafeFor = use => (DECISION_USES[use]?.legacy ? useSettings[use] ?? {} : config.typesafe);
  // Only a decisionModel setting makes a use explicit; the legacy reminders.decider "local" concerns the reminder use alone.
  const explicit = () => config.source === "decisionModel";
  const fetchHost = fetchers.hostFetch ?? hostFetch;
  const fetchLoopback = fetchers.loopbackFetch ?? hostLoopbackFetch;
  const resolveHost = fetchers.resolveHost ?? resolveAllAddresses;
  const addressGuard = createAddressGuard({ resolveHost, clock });
  const handle = () => (typeof localHandle === "function" ? localHandle() : localHandle) ?? null;
  const breakers = new Map();
  const measures = new Map();
  const secretCaches = new Map();
  let customTarget;

  function target() {
    if (customTarget !== undefined) return customTarget;
    const custom = config.custom;
    if (!custom?.baseUrl) return (customTarget = null);
    if (custom.legacy) {
      try {
        const endpoint = systemOneEndpoint(custom.baseUrl);
        const url = new URL(endpoint);
        const kind = classifyHost(url.hostname.replace(/^\[|\]$/g, "").toLowerCase());
        return (customTarget = { ok: true, endpoint, host: url.host.toLowerCase(), hostname: url.hostname, private: kind === "private", plainHttp: false, checked: false });
      } catch {
        return (customTarget = { ok: false, reason: "url-policy" });
      }
    }
    const checked = checkDecisionUrl(custom.baseUrl);
    if (!checked.ok) return (customTarget = { ok: false, reason: "url-policy", detail: checked.reason });
    return (customTarget = { ok: true, endpoint: systemOneEndpoint(checked.url), host: checked.host, hostname: checked.hostname,
      private: checked.private, plainHttp: checked.plainHttp, checked: true });
  }

  function measure(key) {
    let m = measures.get(key);
    if (!m) measures.set(key, m = { calls: 0, ok: 0, failures: 0, timeouts: 0, skipped: {}, ewma: null, samples: [], breakerOpened: 0 });
    return m;
  }

  function breaker(key) {
    let b = breakers.get(key);
    if (!b) breakers.set(key, b = { failures: 0, openUntil: 0, probing: false });
    return b;
  }

  function breakerOpen(key) {
    const b = breaker(key);
    return b.probing || clock() < b.openUntil;
  }

  function estimateFor(route, key) {
    const m = measures.get(key);
    if (m?.ewma != null) return m.ewma;
    if (route !== "local") return null;
    // 7.27.0: a handle on the shared inference instance knows what its serving endpoint measured (a GPU host is not as slow as the CPU prior).
    const measured = handle()?.estimateMs?.();
    return Number.isFinite(measured) && measured >= 0 ? measured : LOCAL_PRIOR_MS;
  }

  function externalInfo(route) {
    if (route === "typesafe") return { host: TYPESAFE_HOST, external: true };
    if (route === "custom") {
      const t = target();
      if (t?.ok) return { host: t.host, external: !t.private };
    }
    if (route === "local") {
      // 7.27.0: a handle on the shared inference instance names the host it serves from and whether that host was acknowledged.
      const served = handle()?.target?.();
      if (served) return { host: served.host ?? null, external: served.external === true, acknowledged: served.acknowledged === true };
    }
    return { host: null, external: false };
  }

  function acknowledged(host) {
    // 7.26.2: setting up the TypeSafe key is the operator's approval of the TypeSafe route for all uses.
    // The acknowledgement stays mandatory for custom hosts outside private networks.
    // An explicit revoke (decisionModel.typesafeEgressRevoked) withdraws that approval until acknowledged again.
    if (host === TYPESAFE_HOST) return config.egress?.typesafeRevoked !== true;
    return egressState({ host, egress: config.egress, custom: config.custom }).acknowledged;
  }

  function routeFor(use) {
    if (DECISION_USES[use]?.legacy && !explicit()) return "typesafe";
    const h = handle();
    return resolveDecisionRoute({ ...config, typesafe: typesafeFor(use) }, h?.ready === true, env);
  }

  function breakerOn(use) {
    return DECISION_USES[use]?.breaker === true;
  }

  /**
   * Whether a use can run now, without waiting or network access.
   * @param {string} use One of DECISION_USES.
   * @param {{budgetMs?: number}} [options] Time the caller can spend.
   * @returns {{available: boolean, route: string, reason: string|null, host: string|null, external: boolean,
   *   acknowledged: boolean, estimateMs: number|null, timeoutMs: number|null}}
   */
  function peek(use, { budgetMs } = {}) {
    const policy = DECISION_USES[use];
    const route = routeFor(use);
    const info = externalInfo(route);
    const out = { available: false, route, reason: null, ...info, acknowledged: !info.external || (info.acknowledged ?? acknowledged(info.host)),
      estimateMs: null, timeoutMs: null };
    if (!policy) return { ...out, reason: "unknown-use" };
    if (route === "off") return { ...out, reason: "off" };
    if (!policy.routes.includes(route)) return { ...out, reason: "unsupported-use" };
    const key = `${route}:${use}`;
    out.estimateMs = estimateFor(route, key);
    if (route === "custom" && !target()?.ok) return { ...out, reason: "url-policy" };
    if (route === "typesafe" && !typesafeCredential({ typesafe: typesafeFor(use) }, env)) return { ...out, reason: "no-credential" };
    // An existing TypeSafe use that no decisionModel setting touches keeps running without the acknowledgement.
    const grandfathered = policy.legacy === true && !explicit() && config.egress?.typesafeRevoked !== true;
    if (policy.egress && info.external && !out.acknowledged && !grandfathered) return { ...out, reason: "egress-blocked" };
    const configured = config.custom?.timeoutMs;
    const base = policy.fixedTimeout ? policy.timeouts[route]
      : route === "custom" && configured ? configured
        : route === "typesafe" && useSettings[use]?.timeoutMs ? useSettings[use].timeoutMs : policy.timeouts[route];
    out.timeoutMs = Number.isFinite(budgetMs) ? Math.max(0, Math.min(base ?? budgetMs, budgetMs)) : (base ?? null);
    if (!out.timeoutMs) return { ...out, reason: "skipped:budget" };
    if (route === "local") {
      const h = handle();
      if (h?.ready !== true && !policy.tryUnreadyLocal) return { ...out, reason: "local-not-ready" };
      if (!policy.waitForLocal) {
        if (h.busy?.()) return { ...out, reason: "local-busy" };
        if (typeof h.tryEndpoint !== "function") return { ...out, reason: "local-unavailable" };
      }
    }
    if (breakerOn(use) && breakerOpen(key)) return { ...out, reason: "breaker-open" };
    if (policy.checkSpeed && out.estimateMs != null && out.timeoutMs != null && out.estimateMs > out.timeoutMs) {
      return { ...out, reason: "route-too-slow" };
    }
    return { ...out, available: true };
  }

  // Synchronous unless the key is a host secret reference, so a request starts
  // within the same tick as the call (the reminder deadline tests rely on it).
  function customCredential() {
    const custom = config.custom;
    const typesafe = resolveJevApiKey({}, env);
    const finish = value => ({ credential: value && value === typesafe ? "" : (value ?? "") });
    if (custom.legacy) {
      const name = custom.apiKeyEnv;
      return finish(resolveJevApiKey({ apiKey: custom.apiKey, apiKeyEnv: custom.apiKeyEnv },
        name && name.toUpperCase() !== "TYPESAFE_API_KEY" ? env : {}));
    }
    if (custom.apiKeyRef) {
      let cache = secretCaches.get(custom.apiKeyRef);
      if (!cache && !fetchers.resolveSecret) {
        cache = createSecretRefCache({ ref: custom.apiKeyRef, purpose: SECRET_PURPOSES.LLM, clock });
        secretCaches.set(custom.apiKeyRef, cache);
      }
      return (async () => {
        try {
          return finish(fetchers.resolveSecret ? await fetchers.resolveSecret(custom.apiKeyRef) : await cache.get());
        } catch {
          return { fallback: "no-credential" };
        }
      })();
    }
    if (custom.apiKeyEnv && custom.apiKeyEnv.toUpperCase() !== "TYPESAFE_API_KEY") {
      return finish(typeof env?.[custom.apiKeyEnv] === "string" ? env[custom.apiKeyEnv].trim() : "");
    }
    return finish("");
  }

  async function post({ fetchImpl, endpoint, credential, model, state, questions, signal, timeoutMs, lenientType, raw }) {
    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const send = async () => {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
        body: JSON.stringify({ model, state, questions }),
        signal: requestSignal,
      });
      if (!response?.ok) return { fallback: "http", status: response?.status, credentialRejected: response?.status === 401 || response?.status === 403 };
      let body;
      try { body = await response.json(); } catch { return { fallback: "invalid-response" }; }
      const answers = raw
        ? (body?.answers && typeof body.answers === "object" && !Array.isArray(body.answers) ? body.answers : null)
        : readDecisionAnswers(body?.answers, questions, { lenientType });
      return answers ? { answers } : { fallback: "invalid-response" };
    };
    try {
      return await withTimeout(raceAbort(send(), signal), timeoutMs || 0, "Decision request");
    } catch (error) {
      if (signal?.aborted) return { fallback: "aborted" };
      return { fallback: error?.name === "TimeoutError" ? "timeout" : "transport" };
    } finally {
      controller.abort();
    }
  }

  const builtIn = {
    async typesafe({ use, state, questions, signal, timeoutMs }) {
      const credential = typesafeCredential({ typesafe: typesafeFor(use) }, env);
      if (!credential) return { fallback: "no-credential" };
      return post({ fetchImpl: fetchHost, endpoint: JEV_ENDPOINT, credential, model: useSettings[use]?.model || JEV_DEFAULT_MODEL,
        state, questions, signal, timeoutMs, lenientType: false, raw: DECISION_USES[use].rawAnswers === true });
    },
    async custom({ use, state, questions, signal, timeoutMs }) {
      const t = target();
      if (!t?.ok) return { fallback: "url-policy" };
      // The name lookup and the secret reference count against the same budget as the request.
      const began = performance.now();
      const prepare = async () => {
        try {
          if (!(await addressGuard.allowed(t, signal))) return { fallback: "url-policy" };
        } catch {
          return { fallback: signal?.aborted ? "aborted" : "dns" };
        }
        return customCredential();
      };
      // An address from the legacy block needs no lookup; with a plain key the request starts in the same tick.
      let key = t.checked === false ? customCredential() : prepare();
      if (typeof key.then === "function") {
        try {
          key = await withTimeout(raceAbort(key, signal), timeoutMs || 0, "Decision preparation");
        } catch {
          return { fallback: signal?.aborted ? "aborted" : "timeout" };
        }
      }
      if (key.fallback) return key;
      const remainingMs = timeoutMs ? Math.max(1, timeoutMs - (performance.now() - began)) : timeoutMs;
      const result = await post({ fetchImpl: fetchHost, endpoint: t.endpoint, credential: key.credential,
        model: config.custom.model || JEV_DEFAULT_MODEL, state, questions, signal, timeoutMs: remainingMs, lenientType: true,
        raw: DECISION_USES[use].rawAnswers === true });
      if (result.credentialRejected) secretCaches.get(config.custom.apiKeyRef)?.invalidate();
      return result;
    },
    async local({ use, state, questions, signal, timeoutMs }) {
      const h = handle();
      if (h?.ready !== true && !DECISION_USES[use].tryUnreadyLocal) return { fallback: "local-not-ready" };
      const wait = DECISION_USES[use].waitForLocal;
      let endpoint;
      try {
        endpoint = wait ? await h.endpoint?.(signal) : h.tryEndpoint?.(signal);
      } catch {
        return { fallback: signal?.aborted ? "aborted" : "local-unavailable" };
      }
      if (!endpoint?.address || !endpoint.apiKey) return { fallback: signal?.aborted ? "aborted" : "local-unavailable" };
      const release = h.beginWork?.();
      try {
        return await post({ fetchImpl: h.fetch ?? fetchLoopback, endpoint: systemOneEndpoint(endpoint.address), credential: endpoint.apiKey,
          model: JEV_DEFAULT_MODEL, state, questions, signal, timeoutMs, lenientType: true,
          raw: DECISION_USES[use].rawAnswers === true });
      } finally {
        release?.();
      }
    },
  };
  const registry = { ...builtIn, ...transports };

  function skip(m, reason) {
    m.skipped[reason] = (m.skipped[reason] ?? 0) + 1;
  }

  /**
   * Ask a use's questions on its route. Never throws; a failure is a fallback code.
   * @param {{use: string, questions: Record<string, object>, state: string, budgetMs?: number, signal?: AbortSignal}} request
   * @returns {Promise<{ok: true, route: string, host: string|null, ms: number, answers: Record<string, object>}
   *   |{ok: false, fallback: string, route: string, status?: number}>}
   */
  async function ask({ use, questions, state, budgetMs, signal } = {}) {
    const view = peek(use, { budgetMs });
    const key = `${view.route}:${use}`;
    const m = measure(key);
    if (signal?.aborted) return { ok: false, fallback: "aborted", route: view.route };
    if (typeof state !== "string" || state.length > MAX_STATE_CHARS || !questions || !Object.keys(questions).length) {
      return { ok: false, fallback: "invalid-request", route: view.route };
    }
    if (!view.available) {
      skip(m, view.reason);
      return { ok: false, fallback: view.reason, route: view.route };
    }
    const b = breaker(key);
    if (breakerOn(use) && clock() >= b.openUntil && b.failures >= BREAKER_FAILURES) b.probing = true;
    m.calls++;
    const started = clock();
    let result;
    try {
      result = await registry[view.route]({ use, state: toWellFormedText(state), questions: toWellFormedText(questions), signal, timeoutMs: view.timeoutMs });
    } catch {
      result = { fallback: "transport" };
    }
    const ms = Math.max(0, clock() - started);
    b.probing = false;
    if (result.answers) {
      m.ok++;
      b.failures = 0;
      b.openUntil = 0;
      m.ewma = m.ewma == null ? ms : EWMA_ALPHA * ms + (1 - EWMA_ALPHA) * m.ewma;
      m.samples.push(ms);
      if (m.samples.length > SAMPLE_WINDOW) m.samples.shift();
      return { ok: true, route: view.route, host: view.host, ms, answers: result.answers };
    }
    if (result.fallback === "aborted") return { ok: false, fallback: "aborted", route: view.route };
    const counted = ["timeout", "transport", "http", "invalid-response"].includes(result.fallback);
    if (counted) {
      m.failures++;
      if (result.fallback === "timeout") m.timeouts++;
      if (breakerOn(use)) b.failures++;
      if (breakerOn(use) && b.failures >= BREAKER_FAILURES) {
        b.openUntil = clock() + BREAKER_COOLDOWN_MS;
        m.breakerOpened++;
      }
    } else {
      skip(m, result.fallback);
    }
    return { ok: false, fallback: result.fallback, route: view.route, ...(result.status ? { status: result.status } : {}) };
  }

  return {
    ask,
    peek,
    /**
     * Seed the latency estimate of a route and use, for example from an offline measurement.
     * @param {string} use Use name.
     * @param {string} route Route name.
     * @param {number} ms Estimated latency.
     * @returns {void}
     */
    seedEstimate(use, route, ms) {
      const m = measure(`${route}:${use}`);
      if (m.ewma == null && Number.isFinite(ms) && ms >= 0) m.ewma = ms;
    },
    /**
     * Counters per route and use.
     * @returns {Record<string, {calls: number, ok: number, failures: number, timeouts: number, skipped: object,
     *   estimateMs: number|null, p50: number|null, p95: number|null, breakerOpen: boolean, breakerOpened: number}>}
     */
    stats() {
      return Object.fromEntries([...measures].map(([key, m]) => {
        const sorted = [...m.samples].sort((a, b) => a - b);
        return [key, { calls: m.calls, ok: m.ok, failures: m.failures, timeouts: m.timeouts, skipped: { ...m.skipped },
          estimateMs: m.ewma, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95),
          breakerOpen: breakerOpen(key), breakerOpened: m.breakerOpened }];
      }));
    },
    /**
     * Route, host and egress state for status displays; never includes keys.
     * @returns {{provider: string, source: string, route: string, host: string|null, external: boolean, acknowledged: boolean,
     *   instance?: {id: string, label: string}}} instance only while the shared inference instance serves the local route.
     */
    describe() {
      const route = routeFor();
      const info = externalInfo(route);
      const served = route === "local" ? handle()?.target?.() : null;
      return {
        provider: config.provider, source: config.source, route, ...info, acknowledged: !info.external || (info.acknowledged ?? acknowledged(info.host)),
        ...(served?.serving === true && served.id ? { instance: { id: served.id, label: served.label ?? served.id } } : {}),
      };
    },
  };
}
