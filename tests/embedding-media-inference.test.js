/**
 * lib/providers/embedding-media-inference.js (B1-2): wire, byte-hash cache, coalescing, refusals. Fake endpoint only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import * as registry from "../lib/local-inference/registry.js";
import { normalizeProfile } from "../lib/local-inference/profiles.js";
import { createMediaEmbeddingProvider, MEDIA_CACHE_MAX_ENTRIES } from "../lib/providers/embedding-media-inference.js";
import { MEDIA_MAX_REQUEST_BYTES, mediaEmbeddingBody } from "../lib/local-inference/media-probe.js";
import { mediaProbeJpeg, mediaProbeWav } from "../lib/local-inference/media-probe-data.js";
import { SHA, endpointFor, startFake, unitVector } from "./helpers/local-inference-fake.js";

const PROFILE = Object.freeze({
  id: "media-4", model: "embeddinggemma2", backend: "litert-lm", dimensions: 4, artifactSha256: SHA, pooling: "mean", normalization: "l2",
  queryPrefix: "task: search result | query: ", media: { modalities: ["image", "audio"] },
});
const profile = normalizeProfile(PROFILE);
const PROBE = { timeoutMs: 400, unhealthyAfter: 2, backoffMs: 100, maxBackoffMs: 400, returnAfter: 2, intervalMs: 1000, deepTtlMs: 600000 };

async function setup(t, routes = {}, options = {}) {
  const fake = await startFake({
    "POST /v1/embeddings": (_req, body) => ({ json: { data: [{ index: 0, embedding: unitVector(4, JSON.stringify(body.input).length % 7) }] } }),
    ...routes,
  });
  const endpoint = endpointFor(fake, {
    acknowledge: false, backend: "litert-lm", model: "embeddinggemma2",
    mediaEmbedding: { profile: "media-4", acknowledgeMediaEgress: true, acknowledgedMediaHostHash: fake.hostHash },
  });
  const runtime = createInstanceRuntime({ config: { uses: { mediaEmbedding: "gpu" }, probe: PROBE, endpoints: [endpoint], embeddingProfiles: [PROFILE] } });
  await runtime.probe({ id: "gpu1", deep: true });
  registry.setCurrent(runtime);
  t.after(async () => { registry.clear(runtime); runtime.stop(); await fake.close(); });
  fake.requests.length = 0;
  return { fake, runtime, provider: createMediaEmbeddingProvider({ profile, ...options }) };
}

const posts = fake => fake.requests.filter(r => r.path === "/v1/embeddings");

test("embedMedia sends one image as a data URI and one audio as input_audio, and returns the checked vector", async (t) => {
  const { fake, provider } = await setup(t);
  const jpeg = mediaProbeJpeg();
  const image = await provider.embedMedia({ modality: "image", bytes: jpeg, mime: "image/jpeg" });
  assert.equal(image.ok, true);
  assert.equal(image.vector.length, 4);
  assert.equal(image.cached, false);
  const wav = mediaProbeWav();
  const audio = await provider.embedMedia({ modality: "audio", bytes: wav, format: "wav" });
  assert.equal(audio.ok, true);
  const [first, second] = posts(fake);
  assert.equal(first.body.input.length, 1, "batch 1");
  assert.deepEqual(Buffer.from(first.body.input[0].image_url.url.split(",")[1], "base64"), jpeg);
  assert.equal(first.body.model, "embeddinggemma2");
  assert.equal(second.body.input[0].input_audio.format, "wav");
  assert.deepEqual(Buffer.from(second.body.input[0].input_audio.input_audio ?? second.body.input[0].input_audio.data, "base64"), wav);
  assert.equal(JSON.stringify(first.body).includes("file://"), false);
});

test("the byte-hash cache answers the same bytes without a request, other bytes and other modalities miss", async (t) => {
  const { fake, provider } = await setup(t);
  const bytes = mediaProbeJpeg();
  const a = await provider.embedMedia({ modality: "image", bytes });
  const b = await provider.embedMedia({ modality: "image", bytes: Buffer.from(bytes) });
  assert.equal(b.cached, true);
  assert.deepEqual(b.vector, a.vector);
  assert.equal(posts(fake).length, 1);
  const other = Buffer.from(bytes);
  other[other.length - 3] ^= 1;
  assert.equal((await provider.embedMedia({ modality: "image", bytes: other })).cached, false);
  assert.equal(posts(fake).length, 2);
  // Same bytes as a different type: another key.
  assert.equal((await provider.embedMedia({ modality: "image", bytes, mime: "image/png" })).cached, false);
  assert.deepEqual(provider.stats(), { hits: 1, misses: 3, coalesced: 0, requests: 3, failures: 0, entries: 3 });
  // A returned vector is a copy: changing it never changes the cache.
  a.vector[0] = 99;
  assert.notEqual((await provider.embedMedia({ modality: "image", bytes })).vector[0], 99);
});

test("N57-C-2: probeMedia sends the fixed sample past the cache and passes the endpoint's answer on", async (t) => {
  let status = 200;
  const { fake, provider } = await setup(t, {
    "POST /v1/embeddings": () => (status === 200 ? { json: { data: [{ index: 0, embedding: unitVector(4, 1) }] } } : { status, json: {} }),
  });
  await provider.embedMedia({ modality: "image", bytes: mediaProbeJpeg(), mime: "image/jpeg" });
  assert.deepEqual(await provider.probeMedia({ modality: "image" }), { ok: true });
  assert.deepEqual(await provider.probeMedia({ modality: "audio" }), { ok: true });
  const sent = posts(fake);
  assert.equal(sent.length, 3, "a cached vector of the sample does not answer the probe");
  assert.deepEqual(sent[1].body.input, sent[0].body.input);
  assert.equal(sent[2].body.input[0].input_audio.format, "wav");
  status = 500;
  assert.deepEqual(await provider.probeMedia({ modality: "image" }), { ok: false, code: "http-500" });
  assert.deepEqual(await provider.probeMedia({ modality: "video" }), { ok: false, code: "invalid-input" });
  await provider.shutdown();
  assert.deepEqual(await provider.probeMedia({ modality: "image" }), { ok: false, code: "shutdown" });
  assert.equal(posts(fake).length, 4);
});

test("identical in-flight requests share one call; an error is neither shared as success nor cached", async (t) => {
  let calls = 0;
  let live = false;
  const { provider } = await setup(t, {
    "POST /v1/embeddings": async () => {
      if (!live) return { json: { data: [{ index: 0, embedding: unitVector(4, 1) }] } };
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 50));
      if (calls <= 1) return { status: 500, json: {} };
      return { json: { data: [{ index: 0, embedding: unitVector(4, 1) }] } };
    },
  });
  live = true;
  const bytes = mediaProbeJpeg();
  const [x, y] = await Promise.all([provider.embedMedia({ modality: "image", bytes }), provider.embedMedia({ modality: "image", bytes })]);
  assert.equal(x.ok, false);
  assert.equal(y.ok, false);
  assert.equal(provider.stats().coalesced, 1);
  assert.equal(provider.stats().entries, 0, "errors are not cached");
  const retry = await provider.embedMedia({ modality: "image", bytes });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  const both = await Promise.all([provider.embedMedia({ modality: "image", bytes }), provider.embedMedia({ modality: "image", bytes })]);
  assert.ok(both.every(r => r.ok));
});

test("refusals send nothing: OGG/Opus and WebP are unsupported formats, empty, wrong modality and oversize input are rejected", async (t) => {
  const { fake, provider } = await setup(t);
  const bytes = mediaProbeWav();
  assert.deepEqual(await provider.embedMedia({ modality: "audio", bytes, format: "ogg" }), { ok: false, code: "unsupported-format" });
  assert.deepEqual(await provider.embedMedia({ modality: "audio", bytes, format: "opus" }), { ok: false, code: "unsupported-format" });
  assert.deepEqual(await provider.embedMedia({ modality: "image", bytes: mediaProbeJpeg(), mime: "image/webp" }), { ok: false, code: "unsupported-format" });
  assert.deepEqual(await provider.embedMedia({ modality: "image", bytes: new Uint8Array(0) }), { ok: false, code: "invalid-input" });
  assert.deepEqual(await provider.embedMedia({ modality: "image", bytes: "text" }), { ok: false, code: "invalid-input" });
  assert.deepEqual(await provider.embedMedia({ modality: "video", bytes }), { ok: false, code: "invalid-input" });
  assert.deepEqual(await provider.embedMedia({ modality: "image", bytes: new Uint8Array(Math.floor(MEDIA_MAX_REQUEST_BYTES / 4 * 3) + 4) }), { ok: false, code: "too-large" });
  assert.equal(posts(fake).length, 0);
  assert.throws(() => mediaEmbeddingBody({ modality: "audio", bytes, format: "ogg" }), { code: "unsupported-format" });
});

test("a vector of the wrong width is a dimension mismatch and is never cached; the endpoint's capability is withdrawn", async (t) => {
  let wrong = false;
  const { provider, runtime } = await setup(t, {
    "POST /v1/embeddings": () => ({ json: { data: [{ index: 0, embedding: wrong ? [1, 0] : unitVector(4, 0) }] } }),
  });
  wrong = true;
  const result = await provider.embedMedia({ modality: "image", bytes: mediaProbeJpeg() });
  assert.deepEqual(result, { ok: false, code: "dimension-mismatch" });
  assert.equal(provider.stats().entries, 0);
  assert.equal(runtime.snapshot().endpoints[0].capabilities.mediaEmbeddings.image.ok, false);
});

test("embedText puts a prefixed text into the media space and caches it by purpose", async (t) => {
  const { fake, provider } = await setup(t);
  const a = await provider.embedText("ein Hund am Strand");
  assert.equal(a.ok, true);
  const [request] = posts(fake);
  assert.deepEqual(request.body.input, ["task: search result | query: ein Hund am Strand"]);
  assert.equal((await provider.embedText("ein Hund am Strand")).cached, true);
  assert.equal(posts(fake).length, 1);
  await provider.embedText("ein Hund am Strand", { purpose: "passage" });
  assert.equal(posts(fake).length, 2, "the purpose is part of the key (the prefix differs)");
  assert.deepEqual(await provider.embedText("   "), { ok: false, code: "invalid-input" });
  assert.deepEqual(await provider.embedText("x", { modality: "video" }), { ok: false, code: "invalid-input" });
});

test("without a runtime or without a candidate the provider returns a code and never throws", async (t) => {
  const provider = createMediaEmbeddingProvider({ profile });
  registry.setCurrent(null);
  assert.deepEqual(await provider.embedMedia({ modality: "image", bytes: mediaProbeJpeg() }), { ok: false, code: "no-runtime" });
  const { provider: live } = await setup(t);
  await live.shutdown();
  assert.deepEqual(await live.embedMedia({ modality: "image", bytes: mediaProbeJpeg() }), { ok: false, code: "shutdown" });
  const aborted = new AbortController();
  aborted.abort();
  const fresh = createMediaEmbeddingProvider({ profile });
  assert.deepEqual(await fresh.embedMedia({ modality: "image", bytes: mediaProbeJpeg(), signal: aborted.signal }), { ok: false, code: "aborted" });
});

test("construction needs a media profile; the cache size is clamped and 0 turns it off", async (t) => {
  assert.throws(() => createMediaEmbeddingProvider({}), TypeError);
  assert.throws(() => createMediaEmbeddingProvider({ profile: normalizeProfile({ ...PROFILE, media: undefined, id: "plain" }) }), /media block/);
  const { fake, provider } = await setup(t, {}, { cacheMaxEntries: 0 });
  await provider.embedMedia({ modality: "image", bytes: mediaProbeJpeg() });
  await provider.embedMedia({ modality: "image", bytes: mediaProbeJpeg() });
  assert.equal(posts(fake).length, 2);
  assert.equal(provider.stats().entries, 0);
  assert.equal(MEDIA_CACHE_MAX_ENTRIES, 1000);
  const small = createMediaEmbeddingProvider({ profile, cacheMaxEntries: 1 });
  assert.equal(small.stats().entries, 0);
});

test("the cache is a bounded LRU", async (t) => {
  const { provider } = await setup(t, {}, { cacheMaxEntries: 2 });
  const make = n => Buffer.concat([mediaProbeJpeg(), Buffer.from([n])]);
  for (const n of [1, 2, 3]) await provider.embedMedia({ modality: "image", bytes: make(n) });
  assert.equal(provider.stats().entries, 2);
  assert.equal((await provider.embedMedia({ modality: "image", bytes: make(3) })).cached, true);
  assert.equal((await provider.embedMedia({ modality: "image", bytes: make(1) })).cached, false, "the oldest entry was evicted");
});

test("a single broken medium that keeps answering 5xx does not mark the endpoint as disturbed; other media that fail do", async (t) => {
  const bad = mediaProbeJpeg();
  let broken = false;
  const { runtime, provider } = await setup(t, {
    "POST /v1/embeddings": () => (broken ? { status: 500, json: { error: "decoder crashed" } } : { json: { data: [{ index: 0, embedding: unitVector(4, 1) }] } }),
  });
  broken = true;
  for (let i = 0; i < 5; i += 1) assert.equal((await provider.embedMedia({ modality: "image", bytes: bad })).ok, false);
  const one = runtime.snapshot().endpoints[0];
  assert.equal(one.failures, 1, "five tries of one medium are one failure");
  assert.equal(one.state, "healthy");
  const other = Buffer.from(bad);
  other[other.length - 3] ^= 1;
  assert.equal((await provider.embedMedia({ modality: "image", bytes: other })).ok, false);
  assert.equal(runtime.snapshot().endpoints[0].state, "down", "a second, different medium reaches unhealthyAfter 2 of this test");
});
