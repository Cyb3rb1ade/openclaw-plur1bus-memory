/**
 * Test helper for the shared inference instance: a fake OpenAI-compatible server on 127.0.0.1
 * inside the test process, plus config builders. No real model, no download, no gateway key.
 */
import http from "node:http";
import { decisionHostHash } from "../../lib/decision/url-policy.js";

export const SHA = "a".repeat(64);
export const PROFILE = Object.freeze({
  id: "emb-4", model: "emb-model", dimensions: 4, artifactSha256: SHA, pooling: "mean", normalization: "l2",
  queryPrefix: "q: ", passagePrefix: "p: ", backend: "llama-server",
});

/** A unit vector of `dim` values; seed picks the direction. */
export function unitVector(dim, seed = 0) {
  const raw = Array.from({ length: dim }, (_, i) => 1 + ((i + seed) % 3));
  const norm = Math.sqrt(raw.reduce((sum, v) => sum + v * v, 0));
  return raw.map(v => v / norm);
}

const ANSWER = { answers: { ping: { type: "noul", noul: 0.5 } } };

/**
 * Start a fake server. `routes` maps "METHOD /path" to a handler (request, body) => {status?, json?, text?, delayMs?, headers?}
 * that overrides the healthy llama-server defaults.
 * @param {Record<string, Function>} [routes]
 * @returns {Promise<{port: number, url: string, host: string, hostHash: string, requests: object[], routes: object, close: () => Promise<void>}>}
 */
export async function startFake(routes = {}) {
  const requests = [];
  const table = {
    "GET /health": () => ({ json: { status: "ok" } }),
    "GET /v1/models": () => ({ json: { data: [{ id: "m" }] } }),
    "GET /props": () => ({ json: { modalities: { vision: false, audio: true } } }),
    "POST /v1/chat/completions": () => ({ json: { choices: [{ message: { content: "p" } }] } }),
    "POST /v1/systemone": () => ({ json: ANSWER }),
    "POST /v1/embeddings": (_req, body) => ({ json: { data: (body.input ?? []).map((_, index) => ({ index, embedding: unitVector(PROFILE.dimensions, index) })) } }),
    ...routes,
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
      const record = { method: req.method, path: req.url, auth: req.headers.authorization ?? null, body };
      requests.push(record);
      const handler = table[`${req.method} ${req.url}`];
      if (!handler) { res.statusCode = 404; res.end("{}"); return; }
      const out = await handler(record, body);
      if (out.delayMs) await new Promise(resolve => setTimeout(resolve, out.delayMs));
      res.statusCode = out.status ?? 200;
      for (const [key, value] of Object.entries(out.headers ?? {})) res.setHeader(key, value);
      if (out.destroy) { req.socket.destroy(); return; }
      res.setHeader("Content-Type", "application/json");
      res.end(out.text ?? JSON.stringify(out.json ?? {}));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const host = `127.0.0.1:${port}`;
  return {
    port, url: `http://${host}`, host, hostHash: decisionHostHash(host), requests, routes: table,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

/** An endpoint config entry for a fake server, acknowledged by default. */
export function endpointFor(fake, extra = {}) {
  const { acknowledge = true, ...rest } = extra;
  return {
    id: "gpu1", baseUrl: fake.url, backend: "llama-server", model: "m",
    ...(acknowledge ? { acknowledgeDataEgress: true, acknowledgedHostHash: fake.hostHash } : {}), ...rest,
  };
}

/** A controllable clock. */
export function fakeClock(start = 1_000_000) {
  let now = start;
  const fn = () => now;
  fn.advance = ms => { now += ms; };
  return fn;
}

export function frozenProbeTime() {
  // Keep the instance clock still while checking the HTTP fixture and timer cleanup.
  const deadlines = [];
  const pending = new Set();
  const timers = {
    setTimeout(fn, ms) { deadlines.push(ms); pending.add(fn); return fn; },
    clearTimeout(fn) { pending.delete(fn); },
  };
  return { clock: fakeClock(), timers, deadlines, pending };
}

/** Fake slots anschluss for the runtime. */
export function fakeSlots(initial = []) {
  let list = initial;
  const callbacks = new Set();
  return {
    list: () => list,
    onChange: (cb) => { callbacks.add(cb); return () => callbacks.delete(cb); },
    set(next) { list = next; for (const cb of [...callbacks]) cb(); },
    subscribers: () => callbacks.size,
  };
}
