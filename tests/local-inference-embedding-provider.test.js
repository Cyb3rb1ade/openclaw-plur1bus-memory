/**
 * 7.27.0 (I3): embedding provider `local-inference`, its config branch and its fingerprint.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { LocalInferenceEmbeddingProvider, LOCAL_INFERENCE_MAX_BATCH, LOCAL_INFERENCE_MAX_RESPONSE_BYTES } from "../lib/providers/embedding-local-inference.js";
import { createEmbeddingProvider } from "../lib/providers/factory.js";
import { normalizeEmbeddingConfig } from "../lib/providers/config-normalize.js";
import { clear, current, setCurrent } from "../lib/local-inference/registry.js";
import { fingerprintForProfile, normalizeProfile, profileFingerprintId } from "../lib/local-inference/profiles.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { embeddingFingerprintFromNormalizedConfig, redactedEmbeddingSecretRef } from "../lib/reembedding/runtime-config.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { embeddingIdentity, identityId } from "../lib/providers/embedding-identity.js";
import { endpointFor, frozenProbeTime, PROFILE, SHA, startFake, unitVector } from "./helpers/local-inference-fake.js";

const profile = normalizeProfile(PROFILE);
const PROBE = { timeoutMs: 400, unhealthyAfter: 2, backoffMs: 100, maxBackoffMs: 400, returnAfter: 2, intervalMs: 1000, deepTtlMs: 600000 };
const embeds = { profile: "emb-4", modelSha256: SHA };
const noCache = { embeddingCacheEnabled: false };

afterEach(() => { setCurrent(null); });

const vectorOf = text => unitVector(4, [...String(text)].reduce((sum, ch) => sum + ch.charCodeAt(0), 0));
const embeddingsRoute = (handler = null) => ({
  "POST /v1/embeddings": (req, body) => handler?.(req, body) ?? { json: { data: body.input.map((text, index) => ({ index, embedding: vectorOf(text) })) } },
});

async function setup(t, { routes = {}, extraEndpoints = [], extraProfiles = [], uses = "gpu" } = {}) {
  const fake = await startFake({ ...embeddingsRoute(), ...routes });
  t.after(() => fake.close());
  const { clock, timers, deadlines, pending } = frozenProbeTime();
  const runtime = createInstanceRuntime({
    clock, timers,
    config: { probe: PROBE, uses: { embeddingTarget: uses }, embeddingProfiles: [PROFILE, ...extraProfiles], endpoints: [endpointFor(fake, { embedding: embeds }), ...extraEndpoints] },
  });
  setCurrent(runtime);
  t.after(() => runtime.stop());
  const reports = await runtime.probe();
  assert.ok(reports.some(report => report.id === "gpu1" && report.ok), JSON.stringify(reports));
  assert.equal(deadlines[0], PROBE.timeoutMs);
  assert.equal(pending.size, 0);
  return { fake, runtime };
}

const embedRequests = fake => fake.requests.filter(r => r.path === "/v1/embeddings");

test("prefixes are applied per purpose, by the provider", async (t) => {
  const { fake } = await setup(t);
  const provider = new LocalInferenceEmbeddingProvider({ profile, ...noCache });
  const mark = fake.requests.length;
  await provider.embedQuery("alpha 1");
  await provider.embedPassage("alpha 2");
  await provider.embed("alpha 3");
  await provider.embedBatch(["alpha 4", "alpha 5"], 3, {});
  const sent = embedRequests({ requests: fake.requests.slice(mark) }).map(r => r.body.input);
  assert.deepEqual(sent, [["q: alpha 1"], ["p: alpha 2"], ["p: alpha 3"], ["p: alpha 4", "p: alpha 5"]]);
  assert.equal(embedRequests({ requests: fake.requests.slice(mark) })[0].body.model, "emb-model");
  assert.equal(embedRequests({ requests: fake.requests.slice(mark) })[0].body.encoding_format, "float");
});

test("a large batch is cut into requests of at most 16 and the order is kept", async (t) => {
  const { fake } = await setup(t);
  const provider = new LocalInferenceEmbeddingProvider({ profile, ...noCache });
  const mark = fake.requests.length;
  const texts = Array.from({ length: 40 }, (_, i) => `text ${i}`);
  const vectors = await provider.embedBatch(texts);
  assert.equal(LOCAL_INFERENCE_MAX_BATCH, 16);
  assert.deepEqual(fake.requests.slice(mark).filter(r => r.path === "/v1/embeddings").map(r => r.body.input.length), [16, 16, 8]);
  assert.equal(vectors.length, 40);
  vectors.forEach((vector, i) => assert.deepEqual(vector, vectorOf(`p: text ${i}`).map(v => v), `vector ${i}`));
});

test("dimension and finiteness are checked per vector (EMBEDDING_IDENTITY_MISMATCH)", async (t) => {
  let mode = "ok";
  const { fake, runtime } = await setup(t, {
    routes: embeddingsRoute((_req, body) => {
      if (mode === "short") return { json: { data: body.input.map((_, index) => ({ index, embedding: [0.5, 0.5, 0.5] })) } };
      if (mode === "null") return { json: { data: body.input.map((_, index) => ({ index, embedding: [0.5, null, 0.5, 0.5] })) } };
      return null;
    }),
  });
  const provider = new LocalInferenceEmbeddingProvider({ profile, ...noCache });
  assert.equal((await provider.embedQuery("x 1")).length, 4);
  for (const bad of ["short", "null"]) {
    mode = bad;
    await assert.rejects(provider.embedQuery("x 2"), { code: "EMBEDDING_IDENTITY_MISMATCH" }, bad);
    // The instance booked the endpoint as no longer verified for these vectors: nothing serves until a deep probe passes again.
    await assert.rejects(provider.embedQuery("x 3"), { code: "EMBEDDER_UNAVAILABLE", reason: "no-candidate" }, bad);
    mode = "ok";
    await runtime.probe({ id: "gpu1", deep: true });
    assert.equal((await provider.embedQuery("x 4")).length, 4, `recovered after ${bad}`);
  }
  assert.ok(embedRequests(fake).length > 0);
});

test("without a runtime or without a candidate the error is EMBEDDER_UNAVAILABLE", async (t) => {
  const provider = new LocalInferenceEmbeddingProvider({ profile, ...noCache });
  assert.equal(current(), null);
  await assert.rejects(provider.embedQuery("x"), { code: "EMBEDDER_UNAVAILABLE", reason: "no-runtime" });
  const { fake } = await setup(t, { uses: "off" });
  await assert.rejects(provider.embedQuery("x"), { code: "EMBEDDER_UNAVAILABLE", reason: "no-candidate" });
  assert.equal(fake.requests.filter(r => r.path === "/v1/embeddings").length, 1, "only the (explicit) probe's request");
  // An endpoint that is down: unavailable, with the closed code only.
  const down = await startFake(embeddingsRoute());
  const runtime = createInstanceRuntime({ config: { probe: PROBE, uses: { embeddingTarget: "gpu" }, embeddingProfiles: [PROFILE], endpoints: [endpointFor(down, { embedding: embeds })] } });
  setCurrent(runtime);
  await runtime.probe();
  await down.close();
  await assert.rejects(provider.embedQuery("x"), (error) => {
    assert.equal(error.code, "EMBEDDER_UNAVAILABLE");
    assert.doesNotMatch(error.message, /127\.0\.0\.1|http:/);
    return true;
  });
});

test("never a failover to an endpoint of another profile", async (t) => {
  let firstHealthy = true;
  const otherProfile = { ...PROFILE, id: "emb-5", model: "other-model", artifactSha256: "b".repeat(64) };
  const other = await startFake(embeddingsRoute());
  t.after(() => other.close());
  const { fake } = await setup(t, {
    routes: embeddingsRoute(() => (firstHealthy ? null : { status: 500, json: {} })),
    extraProfiles: [otherProfile],
    extraEndpoints: [{ ...endpointFor(other, { embedding: { profile: "emb-5", modelSha256: "b".repeat(64) } }), id: "gpu2" }],
  });
  const provider = new LocalInferenceEmbeddingProvider({ profile, ...noCache });
  assert.equal((await provider.embedQuery("a 1")).length, 4);
  const mark = embedRequests(other).length;
  firstHealthy = false;
  await assert.rejects(provider.embedQuery("a 2"), { code: "EMBEDDER_UNAVAILABLE" });
  await assert.rejects(provider.embedQuery("a 3"), { code: "EMBEDDER_UNAVAILABLE" });
  await assert.rejects(provider.embedQuery("a 4"), { code: "EMBEDDER_UNAVAILABLE" });
  assert.equal(embedRequests(other).length, mark, "the endpoint with the other profile got no embeddings request");
  assert.ok(embedRequests(fake).length > 1);
});

test("a second endpoint with the same profile takes over", async (t) => {
  let firstHealthy = true;
  const second = await startFake(embeddingsRoute());
  t.after(() => second.close());
  await setup(t, {
    routes: embeddingsRoute(() => (firstHealthy ? null : { status: 500, json: {} })),
    extraEndpoints: [{ ...endpointFor(second, { embedding: embeds }), id: "gpu2", priority: 20 }],
  });
  const provider = new LocalInferenceEmbeddingProvider({ profile, ...noCache });
  firstHealthy = false;
  const mark = embedRequests(second).length;
  assert.equal((await provider.embedQuery("same 1")).length, 4);
  assert.equal(embedRequests(second).length, mark + 1);
});

test("request class and limits reach the instance (fake runtime)", async () => {
  const calls = [];
  const fakeRuntime = { requestJson: async (use, request) => {
    calls.push({ use, ...request });
    const body = typeof request.body === "function" ? request.body({ model: "srv-model" }) : request.body;
    return { ok: true, endpointId: "x", status: 200, body: { data: body.input.map((_, index) => ({ index, embedding: unitVector(4, index) })) } };
  } };
  const provider = new LocalInferenceEmbeddingProvider({ profile, ...noCache, registry: { current: () => fakeRuntime } });
  await provider.embedQuery("q");
  await provider.embedPassage("p");
  await provider.embedBatch(["r"], 3, { purpose: "reembedding" });
  const direct = new LocalInferenceEmbeddingProvider({ profile, ...noCache, cls: "background", registry: { current: () => fakeRuntime } });
  await direct.embedQuery("z");
  assert.deepEqual(calls.map(c => c.cls), ["interactive", "capture", "background", "background"]);
  // A runtime that does not run `validate` is checked by the provider itself.
  const wrong = new LocalInferenceEmbeddingProvider({ profile, ...noCache, registry: { current: () => ({ requestJson: async () => ({ ok: true, body: { data: [{ index: 0, embedding: [1, 2] }] } }) }) } });
  await assert.rejects(wrong.embedQuery("w"), { code: "EMBEDDING_IDENTITY_MISMATCH" });
  for (const call of calls) {
    assert.equal(call.use, "embeddingTarget");
    assert.equal(call.need, "embeddings");
    assert.equal(call.path, "/v1/embeddings");
    assert.equal(call.fingerprintId, profileFingerprintId(profile));
    assert.equal(call.maxBytes, LOCAL_INFERENCE_MAX_RESPONSE_BYTES);
    assert.equal(call.maxBytes, 4 * 1024 * 1024);
  }
  assert.equal(calls[0].body({ model: "srv-model" }).model, "srv-model");
});

test("an aborted call rejects as aborted and sends nothing", async (t) => {
  const { fake } = await setup(t);
  const provider = new LocalInferenceEmbeddingProvider({ profile, ...noCache });
  const mark = fake.requests.length;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(provider.embedQuery("x", { signal: controller.signal }), { name: "AbortError" });
  assert.equal(fake.requests.length, mark);
  await provider.shutdown();
  await assert.rejects(provider.embedQuery("y"), { code: "EMBEDDER_UNAVAILABLE", reason: "shutdown" });
});

test("the cache keys by purpose: the same text as query and as passage are two vectors, a repeat is served from memory", async (t) => {
  const { fake } = await setup(t);
  const provider = new LocalInferenceEmbeddingProvider({ profile });
  const mark = fake.requests.length;
  const a = await provider.embedQuery("cached 7");
  await provider.embedQuery("cached 7");
  const b = await provider.embedPassage("cached 7");
  assert.equal(embedRequests({ requests: fake.requests.slice(mark) }).length, 2);
  assert.notDeepEqual(a, b, "the prefixes make different vectors");
  await provider.shutdown();
});

// --- fingerprint, config branch, factory ---------------------------------------------------------------------------------

const block = (fake, extra = {}) => ({ uses: { embeddingTarget: "gpu" }, embeddingProfiles: [PROFILE], endpoints: [endpointFor(fake, { embedding: embeds })], ...extra });

test("the fingerprint is the profile's logical fingerprint, independent of URL and port", async (t) => {
  const one = await startFake();
  const two = await startFake();
  t.after(async () => { await one.close(); await two.close(); });
  assert.notEqual(one.port, two.port);
  const raw = { provider: "local-inference", instance: { profile: "emb-4" } };
  const a = normalizeEmbeddingConfig(raw, { localInference: block(one) });
  const b = normalizeEmbeddingConfig(raw, { localInference: block(two, { endpoints: [{ ...endpointFor(two, { embedding: embeds }), baseUrl: `${two.url}` }] }) });
  const fingerprintA = embeddingFingerprintFromNormalizedConfig(a);
  assert.deepEqual(fingerprintA, embeddingFingerprintFromNormalizedConfig(b));
  assert.equal(embeddingFingerprintId(fingerprintA), profileFingerprintId(profile), "the id the selector matches endpoints against");
  assert.deepEqual(fingerprintA, fingerprintForProfile(profile));
  assert.doesNotMatch(JSON.stringify(fingerprintA), /127\.0\.0\.1|http|endpoint|baseUrl/);
  const provider = createEmbeddingProvider(a);
  assert.ok(provider instanceof LocalInferenceEmbeddingProvider);
  assert.equal(identityId(provider.identity), identityId(embeddingIdentity(fingerprintA)));
  assert.equal(provider.identity.backend, "llama-server");
  assert.equal(provider.dimensions(), 4);
  assert.equal(redactedEmbeddingSecretRef(a), null);
  await provider.shutdown();
});

test("normalizeEmbeddingConfig: the profile is required, dimensions come from it, the instance must serve embeddings", async () => {
  const base = { provider: "local-inference", instance: { profile: "emb-4" } };
  const li = { uses: { embeddingTarget: "gpu" }, embeddingProfiles: [PROFILE] };
  const out = normalizeEmbeddingConfig(base, { localInference: li });
  assert.equal(out.provider, "local-inference");
  assert.equal(out.dimensions, 4);
  assert.equal(out.model, "emb-model");
  assert.equal(out.instance.profile.id, "emb-4");
  assert.equal(normalizeEmbeddingConfig({ ...base, dimensions: 4 }, { localInference: li }).dimensions, 4);
  assert.throws(() => normalizeEmbeddingConfig({ ...base, dimensions: 8 }, { localInference: li }), /dimensions come from profile emb-4/);
  assert.throws(() => normalizeEmbeddingConfig({ provider: "local-inference" }, { localInference: li }), /embedding.instance.profile is required/);
  assert.throws(() => normalizeEmbeddingConfig({ ...base, instance: { profile: "nope" } }, { localInference: li }), /not a local-inference embedding profile/);
  assert.throws(() => normalizeEmbeddingConfig(base, { localInference: { ...li, uses: { embeddingTarget: "off" } } }), /uses.embeddingTarget must not be off/);
  assert.throws(() => normalizeEmbeddingConfig(base), /uses.embeddingTarget must not be off/);
  // The other providers are untouched.
  assert.equal(normalizeEmbeddingConfig({ provider: "openai", dimensions: 1536 }).provider, "openai");
});

test("the registry handle is cleared by the test and the module has no URL of its own", () => {
  assert.equal(current(), null);
  assert.equal(clear({}), false);
});

test("the control-plane credential check treats local-inference as keyless (no 'missing OPENAI_API_KEY')", async () => {
  const { buildControlPlaneProjection } = await import("../lib/control-plane-projection.js");
  const status = provider => buildControlPlaneProjection({ config: { embedding: { provider } }, env: {} }).credentials.embedding;
  assert.deepEqual(status("local-inference"), status("local-transformers"));
  assert.notDeepEqual(status("local-inference"), status("openai"));
});
