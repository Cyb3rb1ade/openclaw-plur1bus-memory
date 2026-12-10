import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createLoopbackFetch, DEFAULT_LOOPBACK_ROUTES, hostLoopbackFetch, INSTANCE_ROUTES, createSecretRefCache } from "../lib/host-network.js";

async function server(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => { seen.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() }); handler(req, res); });
  });
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  return { seen, base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(resolve => { srv.closeAllConnections?.(); srv.close(resolve); }) };
}
const ok = (_req, res) => { res.setHeader("Content-Type", "application/json"); res.end('{"ok":true}'); };

test("default routes are exactly the old three with a 1 MiB limit", () => {
  assert.deepEqual(DEFAULT_LOOPBACK_ROUTES.map(r => `${r.method} ${r.path} ${r.maxBytes}`), [
    "GET /health 1048576", "GET /v1/models 1048576", "POST /v1/systemone 1048576",
  ]);
  assert.deepEqual(INSTANCE_ROUTES.slice(3).map(r => `${r.method} ${r.path} ${r.maxBytes}`), [
    "GET /props 262144", "POST /v1/chat/completions 1048576", "POST /v1/embeddings 4194304",
  ]);
});

test("hostLoopbackFetch still refuses the instance routes", async (t) => {
  const s = await server(ok);
  t.after(s.close);
  for (const [path, method] of [["/props", "GET"], ["/v1/chat/completions", "POST"], ["/v1/embeddings", "POST"], ["/v1/completions", "POST"]]) {
    await assert.rejects(hostLoopbackFetch(`${s.base}${path}`, { method }), /Unsafe loopback address/);
  }
  assert.equal(s.seen.length, 0);
  assert.equal((await hostLoopbackFetch(`${s.base}/health`)).status, 200);
});

test("the instance variant serves the new routes and forwards only the Bearer header", async (t) => {
  const s = await server(ok);
  t.after(s.close);
  const fetchInstance = createLoopbackFetch({ routes: INSTANCE_ROUTES });
  const headers = { Authorization: "Bearer k", Cookie: "no", "X-Other": "no" };
  assert.equal((await fetchInstance(`${s.base}/props`, { headers })).status, 200);
  assert.equal((await fetchInstance(`${s.base}/v1/chat/completions`, { method: "POST", headers, body: "{}" })).status, 200);
  assert.equal((await fetchInstance(`${s.base}/v1/embeddings`, { method: "POST", headers, body: "{}" })).status, 200);
  assert.equal(s.seen.length, 3);
  for (const call of s.seen) {
    assert.equal(call.headers.authorization, "Bearer k");
    assert.equal(call.headers.cookie, undefined);
    assert.equal(call.headers["x-other"], undefined);
  }
  assert.equal(s.seen[1].headers["content-type"], "application/json");
});

test("the instance variant keeps every other refusal", async (t) => {
  const s = await server(ok);
  t.after(s.close);
  const f = createLoopbackFetch({ routes: INSTANCE_ROUTES });
  const port = new URL(s.base).port;
  const refused = [
    [`${s.base}/v1/completions`, "POST"], [`${s.base}/props`, "POST"], [`${s.base}/v1/embeddings`, "GET"],
    [`http://localhost:${port}/props`, "GET"], [`http://[::1]:${port}/props`, "GET"], [`${s.base}/props?x=1`, "GET"],
    [`${s.base}/props#h`, "GET"], [`http://u:p@127.0.0.1:${port}/props`, "GET"], ["http://127.0.0.1/props", "GET"],
    [`https://127.0.0.1:${port}/props`, "GET"],
  ];
  for (const [url, method] of refused) await assert.rejects(f(url, { method }), /Unsafe loopback address/, `${method} ${url}`);
  assert.equal(s.seen.length, 0);
});

test("each route has its own response size limit", async (t) => {
  const big = Buffer.alloc(300 * 1024, 97);
  const s = await server((_req, res) => res.end(big));
  t.after(s.close);
  const f = createLoopbackFetch({ routes: INSTANCE_ROUTES });
  // /props allows 256 KiB, the embeddings route 4 MiB for the same body.
  await assert.rejects(f(`${s.base}/props`), /size limit/);
  assert.equal((await (await f(`${s.base}/v1/embeddings`, { method: "POST", body: "{}" })).arrayBuffer()).byteLength, big.length);
});

test("createLoopbackFetch validates its route list", () => {
  assert.throws(() => createLoopbackFetch(), /routes/);
  assert.throws(() => createLoopbackFetch({ routes: [] }), /routes/);
  assert.throws(() => createLoopbackFetch({ routes: [{ method: "DELETE", path: "/x", maxBytes: 1 }] }), /invalid loopback route/);
  assert.throws(() => createLoopbackFetch({ routes: [{ method: "GET", path: "x", maxBytes: 1 }] }), /invalid loopback route/);
  assert.throws(() => createLoopbackFetch({ routes: [{ method: "GET", path: "/x", maxBytes: 0 }] }), /invalid loopback route/);
});

test("createSecretRefCache can take its own resolver and keeps the default otherwise", async () => {
  const calls = [];
  const cache = createSecretRefCache({ ref: "plur1bus/x", purpose: "llm", resolve: async (ref, purpose) => { calls.push([ref, purpose]); return "v"; } });
  assert.equal(await cache.get(), "v");
  assert.equal(await cache.get(), "v");
  assert.deepEqual(calls, [["plur1bus/x", "llm"]]);
});
