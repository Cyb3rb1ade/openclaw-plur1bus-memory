import { test } from "node:test";
import assert from "node:assert/strict";
import { decisionHostHash } from "../lib/decision/url-policy.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { normalizeProfile, profileFingerprintId } from "../lib/local-inference/profiles.js";
import { SHA, endpointFor, fakeClock, fakeSlots, unitVector } from "./helpers/local-inference-fake.js";

const MEDIA_PROFILE = { id: "media-4", model: "embeddinggemma2", backend: "litert-lm", dimensions: 4, artifactSha256: SHA,
  pooling: "mean", normalization: "l2", media: { modalities: ["image"] } };
const MEDIA_FP = profileFingerprintId(normalizeProfile(MEDIA_PROFILE));
const cfgFor = (endpoints, extra = {}) => ({ uses: { decision: "gpu" }, endpoints, ...extra });
const mediaConfig = (fake, extra = {}) => ({
  uses: { mediaEmbedding: "gpu" }, embeddingProfiles: [MEDIA_PROFILE],
  endpoints: [endpointFor(fake, { acknowledge: false, backend: "litert-lm", model: MEDIA_PROFILE.model,
    mediaEmbedding: { profile: MEDIA_PROFILE.id, acknowledgeMediaEgress: true, acknowledgedMediaHostHash: fake.hostHash } })],
  ...extra,
});

// A transport that can keep an old response pending across a reload, without a socket or wall-clock delays.
function transport(chat = () => Response.json({ choices: [{}] })) {
  const requests = [];
  const host = "127.0.0.1:8080";
  const send = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body ?? "{}");
    requests.push({ path, body });
    if (path === "/v1/models") return Response.json({ data: [{ id: "m" }] });
    if (path === "/v1/chat/completions") return chat(body);
    if (path === "/v1/embeddings") return Response.json({ data: [{ index: 0, embedding: unitVector(4, 1) }] });
    return Response.json({});
  };
  return { requests, send, hostHash: decisionHostHash(host), url: `http://${host}` };
}

function build(fake, options) {
  return createInstanceRuntime({ ...options, fetchers: { hostFetch: fake.send, loopbackFetch: fake.send, ...options.fetchers } });
}

test("a replacement model gets its own deep probe even while the old model is replying", async (t) => {
  const delayed = Promise.withResolvers();
  t.after(() => delayed.resolve());
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const fake = transport(async body => {
    if (body.model === "first") {
      first.resolve();
      await delayed.promise;
      return Response.json({ choices: [{}] });
    }
    second.resolve();
    return new Response(null, { status: 404 });
  });
  const config = model => cfgFor([endpointFor(fake, { model, maxConcurrent: 1 })]);
  const runtime = build(fake, { config: config("first") });
  t.after(() => runtime.stop());
  runtime.start();
  await first.promise;
  runtime.replaceConfig(config("second"));
  assert.equal(runtime.snapshot().endpoints[0].capabilities, null);
  await second.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(fake.requests.some(r => r.body.model === "second"));
  delayed.resolve();
  assert.equal(runtime.snapshot().endpoints[0].capabilities.chat, false);
});

test("queued requests recheck the use and candidate after the slot is released", async () => {
  const fake = transport();
  const endpoint = endpointFor(fake, { maxConcurrent: 1 });
  for (const replacement of [{ endpoints: [endpoint] }, cfgFor([]), cfgFor([{ ...endpoint, model: "changed" }])]) {
    const runtime = build(fake, { config: cfgFor([endpoint]) });
    await runtime.probe();
    const lease = runtime.tryAcquire("decision", { need: "chat" });
    const waiting = runtime.requestJson("decision", { need: "chat", path: "/queued", body: {} });
    runtime.replaceConfig(replacement);
    lease.release();
    assert.deepEqual(await waiting, { ok: false, code: "no-candidate" });
    assert.ok(!fake.requests.some(r => r.path === "/queued"));
    runtime.replaceConfig(cfgFor([endpoint]));
    assert.equal(runtime.snapshot().endpoints[0].queue.inflight, 0);
  }
});

test("the queue and credential lookup both consume the request budget", async () => {
  const fake = transport();
  const clock = fakeClock();
  const timers = { setTimeout, clearTimeout };
  const deadlines = [];
  const schedule = timers.setTimeout;
  timers.setTimeout = (fn, ms) => { deadlines.push(ms); return schedule(fn, ms); };
  const config = cfgFor([endpointFor(fake, { maxConcurrent: 1, apiKeyRef: "plur1bus/gpu1" })]);
  let stall = false;
  const runtime = build(fake, { config, clock, timers, fetchers: {
    resolveSecret: async () => { if (stall) clock.advance(201); return "fixture"; },
  } });
  await runtime.probe();
  runtime.replaceConfig(config);
  const lease = runtime.tryAcquire("decision", { need: "chat" });
  stall = true;
  const waiting = runtime.requestJson("decision", { need: "chat", path: "/late", body: {}, timeoutMs: 1000, budgetMs: 2000 });
  clock.advance(1800);
  lease.release();
  assert.deepEqual(await waiting, { ok: false, code: "timeout" });
  assert.equal(deadlines.at(-1), 200);
  assert.ok(!fake.requests.some(r => r.path === "/late"));
  assert.equal(runtime.snapshot().endpoints[0].queue.inflight, 0);
});

test("a working model list does not reset consecutive deep probe failures", async () => {
  let failing = false;
  const fake = transport(() => {
    if (failing) throw new Error("transport");
    return Response.json({ choices: [{}] });
  });
  const runtime = build(fake, { config: cfgFor([endpointFor(fake)], { probe: { unhealthyAfter: 3 } }) });
  await runtime.probe();
  failing = true;
  for (let n = 1; n <= 3; n++) {
    assert.equal((await runtime.probe({ deep: n === 1 }))[0].code, "transport");
    assert.equal(runtime.snapshot().endpoints[0].failures, n);
  }
  assert.equal(runtime.snapshot().endpoints[0].state, "down");
});

test("a new canary on the same profile invalidates managed and external capabilities immediately", async () => {
  const fake = transport();
  const slots = fakeSlots([{ slot: "media", state: "running", endpoint: { address: fake.url }, model: MEDIA_PROFILE.model,
    profileId: MEDIA_PROFILE.id, artifactSha256: SHA }]);
  const config = vector => mediaConfig(fake, { embeddingProfiles: [{ ...MEDIA_PROFILE,
    media: { ...MEDIA_PROFILE.media, canary: { image: { vector, minCosine: 0.99 } } } }] });
  const runtime = build(fake, { config: config(unitVector(4, 1)), slots });
  for (const report of await runtime.probe()) assert.equal(report.capabilities.mediaEmbeddings.image.verified, "canary");
  runtime.replaceConfig(config([1, 0, 0, 0]));
  assert.equal(runtime.snapshot().local[0].capabilities, null);
  assert.equal(runtime.snapshot().endpoints[0].capabilities, null);
  assert.equal(runtime.tryAcquire("mediaEmbedding", { need: "mediaEmbeddings", modality: "image", fingerprintId: MEDIA_FP }), null);
  for (const report of await runtime.probe()) assert.equal(report.capabilities.mediaEmbeddings.image.ok, false);
});

test("a busy serial server defers probes and reference requests without a health penalty", async () => {
  const fake = transport();
  const runtime = build(fake, { config: mediaConfig(fake) });
  await runtime.probe();
  const lease = runtime.tryAcquire("mediaEmbedding", { need: "mediaEmbeddings", modality: "image", fingerprintId: MEDIA_FP });
  const count = fake.requests.length;
  assert.equal((await runtime.probe({ deep: true }))[0].code, "busy");
  const request = { id: "gpu1", modality: "image" };
  assert.deepEqual(await runtime.mediaCanaryReference(request), { ok: false, code: "busy" });
  assert.equal(fake.requests.length, count);
  assert.equal(runtime.snapshot().endpoints[0].failures, 0);
  lease.release();
  assert.ok((await runtime.mediaCanaryReference(request)).ok);
  assert.ok((await runtime.probe({ deep: true }))[0].ok);
});

test("the failover receives only the time left after the first attempt", async () => {
  const fake = transport();
  const clock = fakeClock();
  const deadlines = [];
  const timers = { setTimeout(fn, ms) { deadlines.push(ms); return setTimeout(fn, ms); }, clearTimeout };
  const runtime = build(fake, { config: cfgFor([endpointFor(fake), endpointFor(fake, { id: "gpu2" })]), clock, timers });
  await runtime.probe();
  const result = await runtime.requestJson("decision", { need: "chat", path: "/test", body: {}, timeoutMs: 1000, budgetMs: 1250,
    validate(_body, { endpointId }) {
      if (endpointId === "gpu1") { clock.advance(950); return false; }
      return true;
    } });
  assert.equal(result.endpointId, "gpu2");
  assert.deepEqual(deadlines.slice(-2), [1000, 300]);
});

test("N54-D-3 a waiting request moves to the new candidate within its budget", async () => {
  const fake = transport();
  const endpoint = endpointFor(fake, { maxConcurrent: 1 });
  const other = endpointFor(fake, { id: "gpu2", maxConcurrent: 1 });
  const both = cfgFor([endpoint, other]);
  const runtime = build(fake, { config: both });
  await runtime.probe();
  const lease = runtime.tryAcquire("decision", { need: "chat" });
  assert.equal(lease.id ?? lease.endpointId, "gpu1");
  const waiting = runtime.requestJson("decision", { need: "chat", path: "/moved", body: {} });
  runtime.replaceConfig({ ...both, uses: { decision: "gpu" }, endpoints: [{ ...endpoint, enabled: false }, other] });
  lease.release();
  const result = await waiting;
  assert.equal(result.ok, true, result.code);
  assert.equal(result.endpointId, "gpu2");
  assert.equal(runtime.snapshot().endpoints.every(entry => entry.queue.inflight === 0), true);
});

test("N54-D-4 a request cut short by our own queue does not open the breaker", async () => {
  const fake = transport();
  const clock = fakeClock();
  const config = cfgFor([endpointFor(fake, { maxConcurrent: 1 })], { probe: { unhealthyAfter: 1 } });
  let hang = false;
  const send = fake.send;
  fake.send = (url, init) => (hang ? new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  }) : send(url, init));
  const runtime = build(fake, { config, clock });
  await runtime.probe();
  const lease = runtime.tryAcquire("decision", { need: "chat" });
  hang = true;
  const waiting = runtime.requestJson("decision", { need: "chat", path: "/short", body: {}, timeoutMs: 300, budgetMs: 300 });
  clock.advance(280);
  lease.release();
  assert.deepEqual(await waiting, { ok: false, code: "timeout" });
  assert.equal(runtime.snapshot().endpoints[0].state, "healthy");
});
