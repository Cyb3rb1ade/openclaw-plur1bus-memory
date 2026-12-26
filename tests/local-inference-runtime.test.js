import { test } from "node:test";
import assert from "node:assert/strict";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { clear, current, setCurrent } from "../lib/local-inference/registry.js";
import { profileFingerprintId, normalizeProfile } from "../lib/local-inference/profiles.js";
import { PROFILE, SHA, endpointFor, fakeClock, fakeSlots, startFake, unitVector } from "./helpers/local-inference-fake.js";

const profile = normalizeProfile(PROFILE);

async function waitFor(check, ms = 3000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return check();
}
const FP = profileFingerprintId(profile);
const PROBE = { timeoutMs: 400, unhealthyAfter: 2, backoffMs: 100, maxBackoffMs: 400, returnAfter: 2, intervalMs: 1000, deepTtlMs: 600000 };

function loggerSpy() {
  const lines = [];
  const logger = Object.fromEntries(["debug", "info", "warn", "error"].map(level => [level, (...args) => { lines.push([level, ...args]); }]));
  return { logger, text: () => JSON.stringify(lines, (_k, v) => (v instanceof Error ? { message: v.message, code: v.code } : v)) };
}

function timersSpy() {
  const spy = { created: 0, cleared: 0, active: new Set() };
  spy.setTimeout = (fn, ms) => { spy.created += 1; const t = setTimeout(() => { spy.active.delete(t); fn(); }, ms); spy.active.add(t); return t; };
  spy.clearTimeout = (t) => { spy.cleared += 1; spy.active.delete(t); clearTimeout(t); };
  return spy;
}

async function servers(t, n = 1, routes = []) {
  const list = [];
  for (let i = 0; i < n; i += 1) list.push(await startFake(routes[i] ?? {}));
  t.after(async () => { for (const fake of list) await fake.close(); });
  return list;
}

function build(extra = {}) {
  const spy = extra.logger ? null : loggerSpy();
  const timers = extra.timers ?? timersSpy();
  const runtime = createInstanceRuntime({ logger: spy?.logger ?? extra.logger, timers, ...extra });
  return { runtime, spy, timers };
}

const cfgFor = (endpoints, extra = {}) => ({ uses: { decision: "gpu", embeddingTarget: "gpu" }, probe: PROBE, endpoints, embeddingProfiles: [PROFILE], ...extra });
const embeds = { profile: "emb-4", modelSha256: SHA };

test("without configuration: no timer, no fetch, no subscription, nothing to acquire", async () => {
  let fetches = 0;
  const timers = timersSpy();
  const slots = fakeSlots();
  const { runtime } = build({ timers, slots, fetchers: { hostFetch: async () => { fetches += 1; throw new Error("no"); } } });
  runtime.start();
  assert.equal(await runtime.acquire("decision", { need: "systemone" }), null);
  assert.equal(runtime.tryAcquire("decision", { need: "systemone" }), null);
  assert.deepEqual(await runtime.requestJson("decision", { need: "systemone", path: "/v1/systemone", body: {}, timeoutMs: 100, maxBytes: 10 }), { ok: false, code: "no-candidate" });
  assert.deepEqual(await runtime.probe(), []);
  assert.equal(runtime.snapshot().configured, false);
  assert.equal(runtime.snapshot().running, false);
  runtime.stop();
  assert.deepEqual({ fetches, created: timers.created, subscribers: slots.subscribers() }, { fetches: 0, created: 0, subscribers: 0 });
  assert.equal(runtime.decisionHandle("BASE"), "BASE");
});

test("endpoints with every use off: no background work; probe on command still works and is the only traffic", async (t) => {
  const [fake] = await servers(t);
  const timers = timersSpy();
  const { runtime } = build({ config: { endpoints: [endpointFor(fake)] }, timers });
  runtime.start();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fake.requests.length, 0);
  assert.equal(timers.created, 0);
  const [report] = await runtime.probe();
  assert.equal(report.ok, true);
  assert.ok(fake.requests.length > 0);
  assert.equal(await runtime.acquire("decision", { need: "chat" }), null, "uses.decision is off");
  runtime.stop();
});

test("probe on command: capabilities, latency, estimate and modalities", async (t) => {
  const [fake] = await servers(t);
  const { runtime } = build({ config: cfgFor([endpointFor(fake, { embedding: embeds })]) });
  const [report] = await runtime.probe({ id: "gpu1" });
  assert.deepEqual({ id: report.id, kind: report.kind, state: report.state, ok: report.ok, code: report.code }, { id: "gpu1", kind: "external", state: "healthy", ok: true, code: "ok" });
  assert.equal(report.capabilities.chat, true);
  assert.equal(report.capabilities.systemone, true);
  assert.deepEqual(report.capabilities.embeddings, { ok: true, dimensions: 4, verified: "declared+probed" });
  assert.equal(report.capabilities.audio, "yes");
  assert.equal(typeof report.capabilities.estimateMs, "number");
  const paths = fake.requests.map(r => `${r.method} ${r.path}`);
  assert.deepEqual(paths.slice(0, 2), ["GET /health", "GET /v1/models"]);
  assert.ok(paths.includes("POST /v1/embeddings") && paths.includes("GET /props"));
  const [again] = await runtime.probe({ id: "gpu1" });
  assert.equal(again.ok, true);
  assert.equal(fake.requests.filter(r => r.path === "/v1/chat/completions").length, 1, "the deep probe is cached");
  await runtime.probe({ id: "gpu1", deep: true });
  assert.equal(fake.requests.filter(r => r.path === "/v1/chat/completions").length, 2);
  assert.deepEqual(await runtime.probe({ id: "nope" }), [{ id: "nope", kind: "external", state: "unknown", ok: false, code: "no-candidate", latencyMs: null, capabilities: null, checkedAt: null }]);
});

test("an endpoint without acknowledgement is reported and never contacted", async (t) => {
  const [fake] = await servers(t);
  const { runtime } = build({ config: cfgFor([endpointFor(fake, { acknowledge: false })]) });
  const [report] = await runtime.probe();
  assert.deepEqual({ state: report.state, ok: report.ok, code: report.code }, { state: "blocked", ok: false, code: "egress-blocked" });
  assert.equal(fake.requests.length, 0);
  assert.equal(await runtime.acquire("decision", { need: "chat" }), null);
  // An acknowledgement for another host does not help either.
  runtime.replaceConfig(cfgFor([endpointFor(fake, { acknowledge: false, acknowledgeDataEgress: true, acknowledgedHostHash: "f".repeat(64) })]));
  assert.equal((await runtime.probe())[0].code, "egress-blocked");
  assert.equal(fake.requests.length, 0);
  runtime.replaceConfig(cfgFor([endpointFor(fake)]));
  assert.equal((await runtime.probe())[0].ok, true);
});

test("a rejected key (401) is a credential-rejected failure; the key is sent as a Bearer header", async (t) => {
  const [fake] = await servers(t, 1, [{ "GET /v1/models": (req) => (req.auth === "Bearer good-key" ? { json: { data: [{ id: "m" }] } } : { status: 401, json: {} }) }]);
  const env = { GPU1_KEY: "wrong-key" };
  const { runtime } = build({ config: cfgFor([endpointFor(fake, { apiKeyEnv: "GPU1_KEY" })]), env });
  const [bad] = await runtime.probe();
  assert.deepEqual({ ok: bad.ok, code: bad.code }, { ok: false, code: "credential-rejected" });
  env.GPU1_KEY = "good-key";
  assert.equal((await runtime.probe())[0].ok, true);
  assert.ok(fake.requests.every(r => r.auth === (r.auth === "Bearer wrong-key" ? "Bearer wrong-key" : "Bearer good-key")));
  assert.ok(fake.requests.some(r => r.auth === "Bearer good-key"));
});

test("a missing env key blocks the endpoint as no-credential and sends nothing", async (t) => {
  const [fake] = await servers(t);
  const env = {};
  const { runtime } = build({ config: cfgFor([endpointFor(fake, { apiKeyEnv: "GPU1_KEY" })]), env });
  const [report] = await runtime.probe();
  assert.equal(report.code, "no-credential");
  assert.equal(runtime.snapshot().endpoints[0].state, "blocked");
  assert.equal(fake.requests.length, 0);
  env.GPU1_KEY = "k";
  assert.equal((await runtime.probe())[0].ok, true, "the next probe re-checks the credential");
  assert.equal(runtime.snapshot().endpoints[0].state, "healthy");
});

test("apiKeyRef goes through the secret resolver with the purpose and is dropped after a 401", async (t) => {
  const [fake] = await servers(t, 1, [{ "GET /v1/models": (req) => (req.auth === "Bearer v2" ? { json: { data: [{ id: "m" }] } } : { status: 403, json: {} }) }]);
  const calls = [];
  let value = "v1";
  const resolveSecret = async (ref, purpose) => { calls.push([ref, purpose]); if (ref === "gone") throw new Error("host says secret-name-leak"); return value; };
  const { runtime, spy } = build({ config: cfgFor([endpointFor(fake, { apiKeyRef: "plur1bus/gpu1" })]), fetchers: { resolveSecret } });
  assert.equal((await runtime.probe())[0].code, "credential-rejected");
  value = "v2";
  assert.equal((await runtime.probe())[0].ok, true, "the 403 invalidated the cache");
  assert.deepEqual(calls[0], ["plur1bus/gpu1", "llm"]);
  assert.equal(calls.length >= 2, true);
  const lease = await runtime.acquire("decision", { need: "chat" });
  assert.equal(await lease.credential(), "v2");
  lease.release({ ok: true });
  runtime.replaceConfig(cfgFor([endpointFor(fake, { apiKeyRef: "gone" })]));
  const [gone] = await runtime.probe();
  assert.equal(gone.code, "no-credential");
  assert.doesNotMatch(JSON.stringify(gone) + spy.text(), /secret-name-leak/);
});

test("time out and refused connections are reported with closed codes", async (t) => {
  const [slow, shut] = await servers(t, 2, [{ "GET /v1/models": () => ({ delayMs: 600, json: { data: [] } }) }]);
  const dead = endpointFor(shut, { id: "dead" });
  await shut.close();
  const { runtime } = build({ config: cfgFor([endpointFor(slow, { id: "slow" }), dead]) });
  const reports = Object.fromEntries((await runtime.probe()).map(r => [r.id, r.code]));
  assert.deepEqual(reports, { slow: "timeout", dead: "transport" });
});

test("a server that answers with non-JSON, an oversized body or a redirect fails with a closed code", async (t) => {
  const routes = {
    "POST /text": () => ({ text: "not json" }),
    "POST /big": () => ({ text: JSON.stringify({ pad: "x".repeat(5000) }) }),
    "POST /redirect": () => ({ status: 302, headers: { Location: "http://127.0.0.1:1/evil" } }),
    "POST /empty": () => ({ text: "" }),
    "POST /five": () => ({ status: 503, json: { error: "secret-body" } }),
  };
  const expected = { "/text": "invalid-response", "/big": "too-large", "/redirect": "transport", "/empty": "invalid-response", "/five": "http-503" };
  for (const [path, code] of Object.entries(expected)) {
    const [fake] = await servers(t, 1, [routes]);
    const { runtime, spy } = build({ config: cfgFor([endpointFor(fake)], { probe: { ...PROBE, timeoutMs: 5000 } }) });
    await runtime.probe();
    const result = await runtime.requestJson("decision", { need: "chat", path, body: { q: "SECRET-PROMPT" }, timeoutMs: 5000, maxBytes: 1000 });
    assert.deepEqual(result, { ok: false, code }, path);
    assert.doesNotMatch(spy.text(), /SECRET-PROMPT|secret-body|not json/);
    if (code === "http-503") assert.equal(runtime.snapshot().endpoints[0].lastCode, "http-503");
  }
});

test("garbage from one request withdraws only that capability until the next deep probe", async (t) => {
  const [fake] = await servers(t, 1, [{ "POST /text": () => ({ text: "not json" }) }]);
  const { runtime } = build({ config: cfgFor([endpointFor(fake)]) });
  await runtime.probe();
  const ask = need => runtime.requestJson("decision", { need, path: "/text", body: {}, timeoutMs: 400, maxBytes: 1000 });
  assert.equal((await ask("chat")).code, "invalid-response");
  assert.equal((await ask("chat")).code, "no-candidate");
  assert.equal((await ask("systemone")).code, "invalid-response", "System One is still offered");
  assert.equal(runtime.snapshot().endpoints[0].state, "degraded", "no usable capability left");
  await runtime.probe({ id: "gpu1" });
  assert.equal(runtime.snapshot().endpoints[0].state, "healthy");
  assert.equal(runtime.snapshot().endpoints[0].capabilities.chat, true, "the deep probe restores it");
});

test("requestJson: model injected, Bearer sent, plain result; unsafe paths refused", async (t) => {
  const [fake] = await servers(t);
  const { runtime } = build({ config: cfgFor([endpointFor(fake, { apiKeyEnv: "GPU1_KEY", model: "gemma" })]), env: { GPU1_KEY: "k1" } });
  await runtime.probe();
  fake.requests.length = 0;
  const result = await runtime.requestJson("decision", { need: "systemone", path: "/v1/systemone", body: { state: "s", questions: { ping: { type: "noul" } } }, timeoutMs: 1000, maxBytes: 4096 });
  assert.equal(result.ok, true);
  assert.equal(result.endpointId, "gpu1");
  assert.equal(result.status, 200);
  assert.deepEqual(fake.requests[0].body.model, "gemma");
  assert.equal(fake.requests[0].auth, "Bearer k1");
  const withFn = await runtime.requestJson("decision", { need: "chat", path: "/v1/chat/completions", body: ({ model, endpointId }) => ({ model: `${model}:${endpointId}`, messages: [] }), timeoutMs: 1000, maxBytes: 4096 });
  assert.equal(withFn.ok, true);
  assert.equal(fake.requests.at(-1).body.model, "gemma:gpu1");
  for (const path of ["/v1/../x", "//evil", "/v1?x=1", "v1/x", "/v1/#h", "http://other/x"]) {
    assert.deepEqual(await runtime.requestJson("decision", { need: "chat", path, body: {}, timeoutMs: 100, maxBytes: 10 }), { ok: false, code: "url-policy" }, path);
  }
  assert.equal(fake.requests.filter(r => !["/v1/systemone", "/v1/chat/completions"].includes(r.path)).length, 0);
});

test("requestJson: one failover to the next candidate, never a third try, errors are booked", async (t) => {
  // Generous limits: a loaded machine must not turn an answer into a timeout.
  const probe = { ...PROBE, timeoutMs: 30_000 };
  let healthyChat = true;
  const failing = { "POST /v1/chat/completions": () => (healthyChat ? { json: { choices: [{ message: {} }] } } : { status: 500, json: {} }) };
  const [a, b] = await servers(t, 2, [failing, {}]);
  const { runtime } = build({ config: cfgFor([endpointFor(a, { id: "a", priority: 10 }), endpointFor(b, { id: "b", priority: 20 })], { probe }) });
  await runtime.probe();
  healthyChat = false;
  const chat = () => runtime.requestJson("decision", { need: "chat", path: "/v1/chat/completions", body: { messages: [] }, timeoutMs: 30_000, maxBytes: 4096 });
  const first = await chat();
  assert.equal(first.ok, true);
  assert.equal(first.endpointId, "b");
  assert.equal(a.requests.filter(r => r.path === "/v1/chat/completions").length, 2, "one probe call plus one real call");
  assert.equal(runtime.snapshot().endpoints.find(e => e.id === "a").lastCode, "http-500");
  // Both failing: exactly one attempt each, the code of the last one comes back.
  healthyChat = true;
  const [c, d] = await servers(t, 2, [failing, failing]);
  const second = build({ config: cfgFor([endpointFor(c, { id: "c", priority: 10 }), endpointFor(d, { id: "d", priority: 20 })], { probe }) }).runtime;
  await second.probe();
  healthyChat = false;
  const before = [c, d].map(s => s.requests.length);
  const result = await second.requestJson("decision", { need: "chat", path: "/v1/chat/completions", body: {}, timeoutMs: 30_000, maxBytes: 4096 });
  assert.deepEqual(result, { ok: false, code: "http-500" });
  assert.deepEqual([c, d].map((s, i) => s.requests.length - before[i]), [1, 1]);
});

test("requestJson: validate decides the code and triggers the failover; a capability code withdraws the capability", async (t) => {
  const [a, b] = await servers(t, 2);
  const { runtime } = build({ config: cfgFor([endpointFor(a, { id: "a", priority: 10, embedding: embeds }), endpointFor(b, { id: "b", priority: 20, embedding: embeds })]) });
  await runtime.probe();
  const seen = [];
  const result = await runtime.requestJson("embeddingTarget", {
    need: "embeddings", fingerprintId: FP, path: "/v1/embeddings", body: { input: ["x"] }, timeoutMs: 1000, maxBytes: 65536,
    validate: (_body, { endpointId }) => { seen.push(endpointId); return endpointId === "a" ? "dimension-mismatch" : true; },
  });
  assert.deepEqual(seen, ["a", "b"]);
  assert.equal(result.endpointId, "b");
  const states = Object.fromEntries(runtime.snapshot().endpoints.map(e => [e.id, e.capabilities.embeddings.ok]));
  assert.deepEqual(states, { a: false, b: true });
  assert.equal(runtime.snapshot().endpoints[0].state, "healthy", "the endpoint stays healthy for other needs");
  const next = await runtime.acquire("embeddingTarget", { need: "embeddings", fingerprintId: FP });
  assert.equal(next.endpointId, "b");
  next.release({ ok: true });
});

test("embeddings: never a candidate with another vector space; the fingerprint does not depend on URL or port", async (t) => {
  const [a, b] = await servers(t, 2);
  const other = { ...PROFILE, id: "emb-other", pooling: "cls" };
  const cfg = cfgFor([endpointFor(a, { id: "a", embedding: embeds }), endpointFor(b, { id: "b", embedding: { profile: "emb-other", modelSha256: SHA } })], { embeddingProfiles: [PROFILE, other] });
  const { runtime } = build({ config: cfg });
  await runtime.probe();
  const otherFp = profileFingerprintId(normalizeProfile(other));
  assert.notEqual(otherFp, FP);
  assert.equal((await runtime.acquire("embeddingTarget", { need: "embeddings", fingerprintId: FP })).endpointId, "a");
  assert.equal((await runtime.acquire("embeddingTarget", { need: "embeddings", fingerprintId: otherFp })).endpointId, "b");
  assert.equal(await runtime.acquire("embeddingTarget", { need: "embeddings", fingerprintId: "embedding:v1:sha256:" + "0".repeat(64) }), null);
  assert.equal(await runtime.acquire("embeddingTarget", { need: "embeddings" }), null);
  const res = await runtime.requestJson("embeddingTarget", { need: "embeddings", fingerprintId: "embedding:v1:sha256:" + "0".repeat(64), path: "/v1/embeddings", body: { input: ["x"] }, timeoutMs: 100, maxBytes: 10 });
  assert.deepEqual(res, { ok: false, code: "no-candidate" });
  // Same profile on a different port: the same fingerprint id.
  const [c] = await servers(t);
  const second = build({ config: cfgFor([endpointFor(c, { id: "z", embedding: embeds })]) }).runtime;
  assert.deepEqual(second.snapshot().profiles.map(p => p.fingerprintId), [FP]);
  assert.deepEqual(runtime.snapshot().profiles.map(p => p.fingerprintId), [FP, otherFp]);
  assert.notEqual(a.port, c.port);
});

test("an endpoint that serves the wrong vector space is not used for embeddings (canary)", async (t) => {
  const [fake] = await servers(t, 1, [{ "POST /v1/embeddings": () => ({ json: { data: [{ index: 0, embedding: [0, 0, 0, 1] }] } }) }]);
  const withCanary = { ...PROFILE, canary: { vector: unitVector(4), minCosine: 0.99 } };
  const { runtime } = build({ config: cfgFor([endpointFor(fake, { embedding: embeds })], { embeddingProfiles: [withCanary] }) });
  const [report] = await runtime.probe();
  assert.equal(report.capabilities.embeddings.ok, false);
  assert.equal(await runtime.acquire("embeddingTarget", { need: "embeddings", fingerprintId: profileFingerprintId(normalizeProfile(withCanary)) }), null);
  assert.equal(report.capabilities.chat, true);
});

test("queue: maxConcurrent per endpoint, tryAcquire is null when busy, release frees the slot", async (t) => {
  const [fake] = await servers(t);
  const { runtime } = build({ config: cfgFor([endpointFor(fake, { maxConcurrent: 1 })]) });
  await runtime.probe();
  const first = runtime.tryAcquire("decision", { need: "chat" });
  assert.equal(first.endpointId, "gpu1");
  assert.equal(first.kind, "external");
  assert.equal(first.address, fake.url);
  assert.equal(runtime.tryAcquire("decision", { need: "chat" }), null);
  let second = null;
  runtime.acquire("decision", { need: "chat", cls: "capture", budgetMs: 2000 }).then((lease) => { second = lease; });
  await waitFor(() => runtime.snapshot().endpoints[0].queue.waiting.capture === 1);
  assert.equal(second, null);
  assert.equal(runtime.snapshot().endpoints[0].queue.waiting.capture, 1);
  first.release({ ok: true });
  first.release({ ok: false, code: "timeout" });
  await waitFor(() => second !== null);
  assert.equal(second.endpointId, "gpu1");
  assert.equal(runtime.snapshot().endpoints[0].lastCode, "ok", "a second release is ignored");
  second.release({ ok: true });
  const waitless = await runtime.acquire("decision", { need: "chat", budgetMs: 10 });
  const blocked = await runtime.acquire("decision", { need: "chat", budgetMs: 30 });
  assert.equal(blocked, null);
  waitless.release({ ok: true });
});

test("lease.fetch is pinned to the endpoint, refuses redirects and other origins", async (t) => {
  const [fake, other] = await servers(t, 2, [{}, {}]);
  const { runtime } = build({ config: cfgFor([endpointFor(fake)]) });
  await runtime.probe();
  const lease = await runtime.acquire("decision", { need: "chat" });
  const ok = await lease.fetch(`${fake.url}/v1/models`);
  assert.equal(ok.status, 200);
  await assert.rejects(lease.fetch(`${other.url}/v1/models`), { code: "url-policy" });
  await assert.rejects(lease.fetch(`http://user:pw@${fake.host}/v1/models`), { code: "url-policy" });
  await assert.rejects(lease.fetch("not a url"), { code: "url-policy" });
  assert.equal(other.requests.length, 0);
  assert.equal(await lease.credential(), "");
  lease.release({ ok: true });
});

test("scheduler: with a purpose on, start() probes at once and schedules; stop() cancels everything", async (t) => {
  const [fake] = await servers(t);
  const timers = timersSpy();
  const { runtime } = build({ config: cfgFor([endpointFor(fake)]), timers });
  runtime.start();
  await waitFor(() => runtime.snapshot().endpoints[0].state === "healthy");
  assert.ok(fake.requests.length > 0, "probes ran in the background");
  assert.equal(runtime.snapshot().endpoints[0].state, "healthy");
  assert.equal(runtime.snapshot().running, true);
  assert.equal(timers.active.size >= 1, true);
  runtime.stop();
  assert.equal(timers.active.size, 0);
  const seen = fake.requests.length;
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(fake.requests.length, seen, "nothing runs after stop");
  assert.equal(runtime.snapshot().running, false);
  runtime.start();
  assert.equal(timers.active.size >= 1, true);
  runtime.stop();
});

test("tick probes only what is due: interval, then backoff after the breaker opened", async (t) => {
  let broken = false;
  const [fake] = await servers(t, 1, [{ "GET /v1/models": () => (broken ? { status: 500, json: {} } : { json: { data: [{ id: "m" }] } }) }]);
  const clock = fakeClock();
  const queued = [];
  const timers = { setTimeout: (fn) => { queued.push(fn); return { unref() {} }; }, clearTimeout() {} };
  const { runtime } = build({ config: cfgFor([endpointFor(fake)]), clock, timers, random: () => 0.5 });
  runtime.start();
  await waitFor(() => runtime.snapshot().endpoints[0].state === "healthy");
  await new Promise(resolve => setTimeout(resolve, 30));
  const count = () => fake.requests.length;
  const first = count();
  assert.ok(first >= 2);
  await runtime.tick();
  assert.equal(count(), first, "nothing is due right after a probe");
  clock.advance(1001);
  await runtime.tick();
  assert.equal(count() - first, 2, "a light probe only: /health and /v1/models, no deep probe");
  assert.equal(fake.requests.filter(r => r.path === "/v1/chat/completions").length, 1);
  broken = true;
  for (let i = 0; i < 2; i += 1) { clock.advance(1001); await runtime.tick(); }
  assert.equal(runtime.snapshot().endpoints[0].state, "down");
  assert.equal(runtime.snapshot().endpoints[0].nextProbeAt > clock(), true, "the status shows when the next probe is due");
  assert.equal(runtime.snapshot().endpoints[0].failures >= 2, true);
  const downAt = count();
  clock.advance(50);
  await runtime.tick();
  assert.equal(count(), downAt, "the backoff holds the probe back");
  broken = false;
  clock.advance(200);
  await runtime.tick();
  assert.equal(runtime.snapshot().endpoints[0].state, "healthy");
  assert.ok(fake.requests.filter(r => r.path === "/v1/chat/completions").length >= 2, "the deep probe is repeated after the outage");
  runtime.stop();
  const stopped = count();
  await runtime.tick();
  assert.equal(count(), stopped);
});

test("replaceConfig: new endpoint is picked up, an invalid block throws and leaves the old one running, uses off stops the scheduler", async (t) => {
  const [a, b] = await servers(t, 2);
  const timers = timersSpy();
  const { runtime } = build({ config: cfgFor([endpointFor(a, { id: "a" })]), timers });
  runtime.start();
  await waitFor(() => runtime.snapshot().endpoints[0].state === "healthy");
  assert.equal(runtime.snapshot().endpoints[0].state, "healthy");
  assert.throws(() => runtime.replaceConfig({ endpoints: [{ id: "local", baseUrl: a.url }] }), /endpoints\[0\]\.id/);
  assert.equal(runtime.snapshot().endpoints[0].id, "a");
  const events = [];
  runtime.onChange(e => events.push(e.type));
  runtime.replaceConfig(cfgFor([endpointFor(a, { id: "a" }), endpointFor(b, { id: "b", priority: 5 })]));
  assert.ok(events.includes("config"));
  await waitFor(() => runtime.snapshot().endpoints.every(e => e.state === "healthy"));
  assert.deepEqual(runtime.snapshot().endpoints.map(e => [e.id, e.state]), [["b", "healthy"], ["a", "healthy"]]);
  runtime.replaceConfig({ ...cfgFor([endpointFor(a, { id: "a" })]), uses: { decision: "off" } });
  assert.equal(timers.active.size, 0, "no purpose, no timer");
  assert.equal(runtime.snapshot().running, false);
  runtime.stop();
});

test("replaceConfig honours embedding.provider: local-inference needs embeddingTarget on", () => {
  const { runtime } = build({ config: { uses: { embeddingTarget: "auto" } }, embeddingProvider: "local-inference" });
  assert.throws(() => runtime.replaceConfig({ uses: { embeddingTarget: "off" } }), /must not be off/);
  runtime.replaceConfig({ uses: { embeddingTarget: "off" } }, { embeddingProvider: "openai" });
  assert.throws(() => build({ config: {}, embeddingProvider: "local-inference" }), /must not be off/);
});

test("local slots: a running slot is a local candidate over the loopback fetch; the slot decides its state", async (t) => {
  const [fake] = await servers(t);
  const slots = fakeSlots([{ slot: "chat", state: "idle", endpoint: null, model: "d1-2b", profileId: null, artifactSha256: null, errorCode: null }]);
  const timers = timersSpy();
  const { runtime } = build({ config: { uses: { decision: "local" }, probe: PROBE }, slots, timers });
  assert.equal(runtime.snapshot().local[0].state, "disabled");
  assert.equal(await runtime.acquire("decision", { need: "chat" }), null);
  runtime.start();
  assert.equal(slots.subscribers(), 1);
  const changes = [];
  runtime.onChange(e => changes.push(e.type));
  slots.set([{ slot: "chat", state: "running", endpoint: { address: fake.url, apiKey: "slot-key" }, model: "d1-2b", profileId: null, artifactSha256: null, errorCode: null }]);
  assert.ok(changes.includes("slots"));
  await waitFor(() => runtime.snapshot().local[0].state === "healthy");
  const snap = runtime.snapshot();
  assert.equal(snap.local[0].state, "healthy");
  assert.equal(fake.requests.every(r => r.auth === "Bearer slot-key"), true);
  const lease = await runtime.acquire("decision", { need: "systemone" });
  assert.equal(lease.endpointId, "local:chat");
  assert.equal(lease.kind, "local");
  assert.equal(lease.model, "d1-2b");
  assert.equal(await lease.credential(), "slot-key");
  assert.equal((await lease.fetch(`${fake.url}/v1/models`)).status, 200);
  await assert.rejects(lease.fetch(`${fake.url}/v1/completions`, { method: "POST" }), /Unsafe loopback address/);
  lease.release({ ok: true });
  assert.equal(runtime.tryAcquire("decision", { need: "chat" }) !== null, true);
  slots.set([{ slot: "chat", state: "failed", endpoint: null, model: "d1-2b", errorCode: "exited" }]);
  assert.equal(runtime.snapshot().local[0].state, "down");
  assert.equal(runtime.snapshot().local[0].errorCode, "exited");
  runtime.stop();
  assert.equal(slots.subscribers(), 0);
});

test("local embedding slot counts only when its file has the profile's hash", async (t) => {
  const [fake] = await servers(t);
  const slotFor = hash => [{ slot: "embedding", state: "running", endpoint: { address: fake.url, apiKey: "k" }, model: "emb-model", profileId: "emb-4", artifactSha256: hash }];
  const slots = fakeSlots(slotFor(SHA));
  const { runtime } = build({ config: cfgFor([], { uses: { embeddingTarget: "local" }, local: { slots: { embedding: { profile: "emb-4", run: true } } } }), slots });
  await runtime.probe();
  const lease = await runtime.acquire("embeddingTarget", { need: "embeddings", fingerprintId: FP });
  assert.equal(lease.endpointId, "local:embedding");
  lease.release({ ok: true });
  slots.set(slotFor("b".repeat(64)));
  await runtime.probe();
  assert.equal(await runtime.acquire("embeddingTarget", { need: "embeddings", fingerprintId: FP }), null, "another file is another vector space");
});

test("auto: external first, the local slot takes over when the endpoint goes down", async (t) => {
  const [gpu, loc] = await servers(t, 2);
  const slots = fakeSlots([{ slot: "chat", state: "running", endpoint: { address: loc.url, apiKey: "k" }, model: "d1-2b" }]);
  const { runtime } = build({ config: cfgFor([endpointFor(gpu)], { uses: { decision: "auto" } }), slots });
  await runtime.probe();
  const first = await runtime.acquire("decision", { need: "chat" });
  assert.equal(first.endpointId, "gpu1");
  first.release({ ok: false, code: "http-500" });
  const lease = await runtime.acquire("decision", { need: "chat" });
  first.release({ ok: false, code: "http-500" });
  assert.equal(lease.endpointId, "gpu1", "one failure is not an outage");
  lease.release({ ok: false, code: "timeout" });
  const fallback = await runtime.acquire("decision", { need: "chat" });
  assert.equal(fallback.endpointId, "local:chat");
  assert.deepEqual(runtime.snapshot().chosen, { "decision:chat": "local:chat" });
  fallback.release({ ok: true });
});

test("no body, prompt or credential reaches the logger", async (t) => {
  const [fake] = await servers(t, 1, [{ "POST /v1/embeddings": () => ({ text: "SECRET-ANSWER" }) }]);
  const { runtime, spy } = build({ config: cfgFor([endpointFor(fake, { apiKeyEnv: "GPU1_KEY", embedding: embeds })]), env: { GPU1_KEY: "TOP-SECRET-KEY" } });
  await runtime.probe();
  for (let i = 0; i < 3; i += 1) await runtime.requestJson("embeddingTarget", { need: "embeddings", fingerprintId: FP, path: "/v1/embeddings", body: { input: ["SECRET-PROMPT"] }, timeoutMs: 500, maxBytes: 1000 });
  assert.doesNotMatch(spy.text(), /SECRET-PROMPT|SECRET-ANSWER|TOP-SECRET-KEY/);
  assert.doesNotMatch(JSON.stringify(runtime.snapshot()), /TOP-SECRET-KEY|SECRET-PROMPT/);
});

test("snapshot shows hosts and states without a key; a throwing listener does not break the runtime", async (t) => {
  const [fake] = await servers(t);
  const { runtime, spy } = build({ config: cfgFor([endpointFor(fake, { apiKeyRef: "plur1bus/gpu1", label: "GPU" })]), fetchers: { resolveSecret: async () => "S3CRET" } });
  runtime.onChange(() => { throw new Error("listener boom"); });
  await runtime.probe();
  const snap = runtime.snapshot();
  assert.equal(snap.endpoints[0].host, fake.host);
  assert.equal(snap.endpoints[0].credential, "ref");
  assert.deepEqual(snap.endpoints[0].egress, { required: true, acknowledged: true });
  assert.equal(snap.endpoints[0].label, "GPU");
  assert.doesNotMatch(JSON.stringify(snap), /S3CRET|plur1bus\/gpu1/);
  assert.match(spy.text(), /listener boom|onChange/);
});

test("decisionHandle: base while off or without a factory, the factory's handle otherwise", () => {
  const base = { ready: false };
  const made = { ready: true };
  const calls = [];
  const factory = (input) => { calls.push(input); return made; };
  const on = build({ config: { uses: { decision: "gpu" } }, decisionHandleFactory: factory }).runtime;
  assert.equal(on.decisionHandle(base), made);
  assert.equal(calls[0].base, base);
  assert.equal(typeof calls[0].runtime.acquire, "function");
  assert.equal(build({ config: { uses: { decision: "gpu" } } }).runtime.decisionHandle(base), base);
  assert.equal(build({ config: { uses: { decision: "off" } }, decisionHandleFactory: factory }).runtime.decisionHandle(base), base);
  assert.equal(build({ config: { uses: { decision: "gpu" } }, decisionHandleFactory: () => null }).runtime.decisionHandle(base), base);
});

test("registry: one handle per process, cleared only by its owner", () => {
  const a = { name: "a" };
  const b = { name: "b" };
  assert.equal(current(), null);
  setCurrent(a);
  assert.equal(current(), a);
  setCurrent(b);
  assert.equal(clear(a), false);
  assert.equal(current(), b);
  assert.equal(clear(b), true);
  assert.equal(current(), null);
  setCurrent(a);
  setCurrent(null);
  assert.equal(current(), null);
});

test("a throwing body or validate callback releases the queue slot", async (t) => {
  const [fake] = await servers(t, 1, [{ "POST /ok": () => ({ json: { ok: true } }) }]);
  const { runtime } = build({ config: cfgFor([endpointFor(fake)]) });
  await runtime.probe();
  const before = JSON.stringify(runtime.snapshot().endpoints[0].queue);
  const thrown = await runtime.requestJson("decision", { need: "chat", path: "/ok", body: {}, validate: () => { throw new Error("boom"); }, timeoutMs: 400, maxBytes: 1000 });
  assert.equal(thrown.ok, false);
  assert.equal(JSON.stringify(runtime.snapshot().endpoints[0].queue), before, "no lease stays held");
  const thrownBody = await runtime.requestJson("decision", { need: "systemone", path: "/ok", body: () => { throw new Error("boom"); }, timeoutMs: 400, maxBytes: 1000 });
  assert.equal(thrownBody.ok, false);
  assert.equal(JSON.stringify(runtime.snapshot().endpoints[0].queue), before);
});

// Roomy time limits: under a loaded machine a 400 ms probe can time out and leave the endpoint without a candidate (no-candidate instead of http-503).
const ROOMY = { ...PROBE, timeoutMs: 5000 };

test("requestJson with a failureKey: one request that keeps answering 5xx books one failure; without a key every answer counts", async (t) => {
  const routes = { "POST /five": () => ({ status: 503, json: { error: "x" } }) };
  const [fake] = await servers(t, 1, [routes]);
  const { runtime } = build({ config: cfgFor([endpointFor(fake)], { probe: ROOMY }) });
  await runtime.probe();
  const ask = (failureKey) => runtime.requestJson("decision", { need: "chat", path: "/five", body: {}, timeoutMs: 5000, maxBytes: 1000, ...(failureKey ? { failureKey } : {}) });
  for (let i = 0; i < 4; i += 1) assert.equal((await ask("job-1")).code, "http-503");
  const keyed = runtime.snapshot().endpoints[0];
  assert.equal(keyed.failures, 1, "four answers of one broken request are one failure");
  assert.notEqual(keyed.state, "down");
  const { runtime: plain } = build({ config: cfgFor([endpointFor(fake)], { probe: ROOMY }) });
  await plain.probe();
  for (let i = 0; i < 2; i += 1) await plain.requestJson("decision", { need: "chat", path: "/five", body: {}, timeoutMs: 5000, maxBytes: 1000 });
  assert.equal(plain.snapshot().endpoints[0].failures, 2, "without a key the old behaviour: every answer counts");
});
