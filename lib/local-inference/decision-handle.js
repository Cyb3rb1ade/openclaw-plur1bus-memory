/**
 * lib/local-inference/decision-handle.js: the decision client's `local` route on the shared inference instance.
 *
 * The client knows one local handle: `{ready, endpoint(signal), tryEndpoint(signal), busy(), beginWork(), fetch}`. This
 * handle keeps that shape and puts the instance behind it, plus two optional hooks the client reads:
 * `estimateMs()` (the serving endpoint's measured System One time, so a fast GPU host is not held to the slow
 * local prior) and `target()` (host, external, acknowledged, id and label for the status display).
 *
 * How a request travels: `endpoint()` / `tryEndpoint()` take a lease (queue slot included) and hand the client an
 * address and a one-use token as its "key". The client sends `Authorization: Bearer <token>` and `model` as before;
 * `fetch()` maps the token back to the lease, replaces the header with the endpoint's real credential (also for an
 * endpoint without a key) and the model with the endpoint's model. `beginWork()` returns the release of the oldest
 * lease the client has not yet claimed; the release books the outcome (ok, transport, http status, credential
 * rejected) with the instance, so the breaker and the failover work for the decision use too.
 *
 * Readiness, estimate and target come from `runtime.snapshot()` only. Taking a lease just to look would book a
 * success and reset the endpoint's breaker. The handle is cheap: `runtime.decisionHandle(base)` builds a new one
 * per call and returns `base` while no endpoint can serve.
 */
import { randomBytes } from "node:crypto";
import { safeDebug } from "../safe-logging.js";

const codeError = code => Object.assign(new Error(code), { code });
const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * The capability a decision request needs for the configured wire.
 * @param {{decisionWire?: string}} snapshot Instance status.
 * @returns {"systemone"|"chat"} need.
 */
export function decisionNeed(snapshot) {
  return snapshot?.decisionWire === "chat" ? "chat" : "systemone";
}

const capable = (entry, need) => entry?.state === "healthy" && entry?.capabilities?.[need] === true;

/**
 * Which candidate the instance would serve the decision use with, from a status snapshot (no side effects).
 * @param {object} snapshot Result of `runtime.snapshot()`.
 * @returns {{mode: string, need: string, serving: object|null, blocked: object|null}} `serving`: `{id, kind, label, host, hostHash, acknowledged,
 *   estimateMs}` of the sticky choice or the best eligible candidate; `blocked`: the best endpoint that waits for its egress
 *   acknowledgement (shown, never used); both null when the use is off.
 */
export function describeDecisionServing(snapshot) {
  const mode = snapshot?.uses?.decision ?? "off";
  const need = decisionNeed(snapshot);
  if (mode === "off" || !isRecord(snapshot)) return { mode, need, serving: null, blocked: null };
  const externals = mode === "gpu" || mode === "auto" ? (snapshot.endpoints ?? []).filter(entry => entry.enabled !== false) : [];
  const locals = mode === "local" || mode === "auto" ? (snapshot.local ?? []) : [];
  const ordered = [
    ...externals.slice().sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)).map(entry => ({
      id: entry.id, kind: "external", label: entry.label ?? entry.id, host: entry.host ?? null, hostHash: entry.hostHash ?? null,
      acknowledged: entry.egress?.acknowledged === true, ok: capable(entry, need), blockedByEgress: entry.blocked === "egress-blocked", entry,
    })),
    ...locals.map(entry => ({
      id: entry.id, kind: "local", label: entry.id, host: null, hostHash: null, acknowledged: true, ok: capable(entry, need), blockedByEgress: false, entry,
    })),
  ];
  const eligible = ordered.filter(candidate => candidate.ok);
  const sticky = snapshot.chosen?.[`decision:${need}`];
  const picked = eligible.find(candidate => candidate.id === sticky) ?? eligible[0] ?? null;
  const shape = candidate => ({
    id: candidate.id, kind: candidate.kind, label: candidate.label, host: candidate.host, hostHash: candidate.hostHash,
    acknowledged: candidate.acknowledged, estimateMs: Number.isFinite(candidate.entry.capabilities?.estimateMs) ? candidate.entry.capabilities.estimateMs : null,
    queueInflight: candidate.entry.queue?.inflight ?? 0,
  });
  const blocked = ordered.find(candidate => candidate.blockedByEgress) ?? null;
  return { mode, need, serving: picked ? shape(picked) : null, blocked: blocked ? shape(blocked) : null };
}

/**
 * Build the handle for the decision client's `local` route.
 * @param {{runtime: {snapshot: Function, acquire: Function, tryAcquire: Function}, base?: object}} input The instance runtime (and the controller's own handle, which the runtime keeps for itself).
 * @returns {object|null} The handle, or null while the instance cannot serve and has nothing to report (the runtime then returns `base`).
 */
export function createDecisionHandle({ runtime } = {}) {
  if (!runtime || typeof runtime.snapshot !== "function") return null;
  const view = describeDecisionServing(runtime.snapshot());
  if (view.mode === "off" || (!view.serving && !view.blocked)) return null;
  const { need } = view;
  const wire = need === "chat" ? "chat" : "systemone";
  const records = new Map();
  const unclaimed = [];

  function register(lease, signal) {
    const token = `inst-${randomBytes(12).toString("hex")}`;
    const record = { lease, token, signal, outcome: { ok: true, code: undefined }, released: false, pending: false };
    records.set(token, record);
    unclaimed.push(record);
    return { address: lease.address, apiKey: token, model: lease.model || undefined, endpointId: lease.endpointId };
  }

  function finish(record) {
    if (record.released) return;
    record.released = true;
    records.delete(record.token);
    const at = unclaimed.indexOf(record);
    if (at >= 0) unclaimed.splice(at, 1);
    // A request that is still in flight when the client lets go of it either was cancelled by the caller or ran into its
    // time limit; only the latter counts against the endpoint.
    if (record.pending && record.outcome.ok) record.outcome = { ok: false, code: record.signal?.aborted ? "aborted" : "timeout" };
    record.lease.release(record.outcome);
  }

  // Named function (not a `fetch(` method): the host-fetch lint reads a bare fetch call as a bypass of the port.
  const handleFetch = async (url, init = {}) => {
    const headers = new Headers(init.headers ?? {});
    const auth = headers.get("authorization") ?? "";
    const record = records.get(auth.replace(/^Bearer\s+/i, ""));
    if (!record || record.released) throw codeError("aborted");
    const { lease } = record;
    let credential;
    try {
      credential = await lease.credential();
    } catch (error) {
      record.outcome = { ok: false, code: typeof error?.code === "string" ? error.code : "no-credential" };
      throw error;
    }
    headers.delete("authorization");
    if (credential) headers.set("Authorization", `Bearer ${credential}`);
    let body = init.body;
    if (typeof body === "string") {
      try {
        const parsed = JSON.parse(body);
        if (isRecord(parsed) && "model" in parsed) {
          if (lease.model) parsed.model = lease.model;
          else delete parsed.model;
          body = JSON.stringify(parsed);
        }
      } catch (error) {
        // Not JSON: sent as it is; the endpoint rejects it.
        safeDebug(null, "local-inference.decision-handle", error);
      }
    }
    record.pending = true;
    try {
      const response = await lease.fetch(url, { ...init, headers: Object.fromEntries(headers), body });
      const status = response?.status;
      if (status === 401 || status === 403) record.outcome = { ok: false, code: "credential-rejected" };
      else if (!Number.isInteger(status) || status < 200 || status >= 300) record.outcome = { ok: false, code: `http-${Number.isInteger(status) ? status : 0}` };
      return response;
    } catch (error) {
      record.outcome = { ok: false, code: init.signal?.aborted ? "aborted" : typeof error?.code === "string" && /^[a-z-]+$/.test(error.code) ? error.code : "transport" };
      throw error;
    } finally {
      record.pending = false;
    }
  };

  const handle = {
    ready: Boolean(view.serving),
    instance: true,
    wire,
    async endpoint(signal) {
      if (!view.serving) return null;
      const lease = await runtime.acquire("decision", { need, cls: "capture", budgetMs: 5_000, signal });
      return lease ? register(lease, signal) : null;
    },
    /** @param {AbortSignal} [signal] The caller's signal: its abort is never booked as a time limit of the endpoint. */
    tryEndpoint(signal) {
      if (!view.serving) return null;
      const lease = runtime.tryAcquire("decision", { need });
      return lease ? register(lease, signal) : null;
    },
    busy() {
      // Only the managed slot has a fixed width of one; an external endpoint answers `busy` through tryEndpoint.
      return view.serving?.kind === "local" && view.serving.queueInflight >= 1;
    },
    beginWork() {
      const record = unclaimed.shift();
      if (!record) return () => {};
      return () => finish(record);
    },
    fetch: handleFetch,
    estimateMs() {
      return view.serving?.estimateMs ?? null;
    },
    target() {
      const entry = view.serving ?? view.blocked;
      if (!entry) return null;
      return { id: entry.id, label: entry.label, host: entry.host, external: entry.kind === "external", acknowledged: entry.acknowledged, serving: Boolean(view.serving) };
    },
  };
  return handle;
}
