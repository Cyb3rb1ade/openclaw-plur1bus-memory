/**
 * LiteRT-LM model names with a backend suffix ("<id>,cpu[,<max-tokens>]"): where the comma is allowed, where it is not,
 * what a managed media slot sends, and that the suffix is part of the identity.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLiteRtModelName, liteRtModelId, managedMediaRequestName, isLiteRtModelName } from "../lib/local-inference/litert-model-name.js";
import { normalizeLocalInferenceConfig } from "../lib/local-inference/config.js";
import { normalizeProfile, profileFingerprintId } from "../lib/local-inference/profiles.js";
import { validateCustomSettings } from "../lib/decision/endpoint-policy.js";
import { validateEndpointSettings } from "../lib/local-inference/endpoint-policy.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { SHA, fakeSlots, startFake, unitVector, PROFILE } from "./helpers/local-inference-fake.js";

const MEDIA = { id: "m4", model: "embeddinggemma2,cpu", backend: "litert-lm", dimensions: 4, artifactSha256: SHA,
  pooling: "mean", normalization: "l2", media: { modalities: ["image"] } };
const ep = (extra = {}) => ({ id: "gpu1", baseUrl: "https://gpu1.tailnet.ts.net:8443", backend: "litert-lm", ...extra });
const norm = raw => normalizeLocalInferenceConfig(raw);

test("parse: only cpu/gpu/npu with an optional positive integer", () => {
  assert.deepEqual(parseLiteRtModelName("embeddinggemma2,cpu"), { id: "embeddinggemma2", suffix: ",cpu", backend: "cpu", maxTokens: null });
  assert.deepEqual(parseLiteRtModelName("a,gpu,512"), { id: "a", suffix: ",gpu,512", backend: "gpu", maxTokens: 512 });
  assert.equal(parseLiteRtModelName("a,npu").backend, "npu");
  assert.equal(parseLiteRtModelName("a").suffix, "");
  for (const bad of ["a,b,c,d", "a,cuda", "a,", ",cpu", "a,cpu,", "a,cpu,0", "a,cpu,-1", "a,cpu,1.5", "a,cpu,1,2", "a, cpu", "a,CPU", "a,cpu,x", "", 5, null]) {
    assert.equal(isLiteRtModelName(bad), false, String(bad));
  }
  assert.equal(liteRtModelId("embeddinggemma2,cpu,128"), "embeddinggemma2");
  assert.equal(liteRtModelId("embeddinggemma2"), "embeddinggemma2");
});

test("managed request name: profile suffix wins, else the slot's catalog suffix", () => {
  assert.equal(managedMediaRequestName("embeddinggemma2", "embeddinggemma2,cpu"), "embeddinggemma2,cpu");
  assert.equal(managedMediaRequestName("embeddinggemma2,cpu,64", "embeddinggemma2,cpu"), "embeddinggemma2,cpu,64");
  assert.equal(managedMediaRequestName("embeddinggemma2", "embeddinggemma2"), "embeddinggemma2");
  assert.equal(managedMediaRequestName("embeddinggemma2", undefined), "embeddinggemma2");
});

test("profile: the suffix is accepted for litert-lm only", () => {
  assert.equal(normalizeProfile(MEDIA).model, "embeddinggemma2,cpu");
  assert.throws(() => normalizeProfile({ ...MEDIA, backend: "llama-server" }), /model is invalid/);
  assert.throws(() => normalizeProfile({ ...MEDIA, backend: "other" }), /model is invalid/);
  assert.throws(() => normalizeProfile({ ...MEDIA, model: "a,b,c,d" }), /model is invalid/);
  assert.throws(() => normalizeProfile({ ...MEDIA, model: "embeddinggemma2,cuda" }), /model is invalid/);
});

test("identity: the backend suffix is part of the fingerprint", () => {
  const cpu = profileFingerprintId(normalizeProfile(MEDIA));
  const gpu = profileFingerprintId(normalizeProfile({ ...MEDIA, model: "embeddinggemma2,gpu" }));
  const bare = profileFingerprintId(normalizeProfile({ ...MEDIA, model: "embeddinggemma2" }));
  assert.equal(new Set([cpu, gpu, bare]).size, 3);
});

test("endpoint mediaEmbedding.model: suffix only for a litert-lm endpoint and only equal to the profile's", () => {
  const cfg = model => ({ embeddingProfiles: [MEDIA], endpoints: [ep({ mediaEmbedding: { profile: "m4", model } })] });
  assert.equal(norm(cfg("embeddinggemma2,cpu")).endpoints[0].mediaEmbedding.model, "embeddinggemma2,cpu");
  assert.equal(norm(cfg("alias,cpu")).endpoints[0].mediaEmbedding.model, "alias,cpu");
  assert.throws(() => norm(cfg("embeddinggemma2,gpu")), /same backend suffix/);
  assert.throws(() => norm(cfg("embeddinggemma2")), /same backend suffix/);
  assert.throws(() => norm(cfg("a,b,c,d")), /is invalid/);
  assert.throws(() => norm(cfg("embeddinggemma2,cuda")), /is invalid/);
  const other = { embeddingProfiles: [MEDIA], endpoints: [ep({ backend: "llama-server", mediaEmbedding: { profile: "m4", model: "embeddinggemma2,cpu" } })] };
  assert.throws(() => norm(other), /is invalid/);
  // A profile without suffix keeps working unchanged.
  const plain = { ...MEDIA, model: "embeddinggemma2" };
  assert.equal(norm({ embeddingProfiles: [plain], endpoints: [ep({ mediaEmbedding: { profile: "m4" } })] }).endpoints[0].mediaEmbedding.model, "embeddinggemma2");
});

test("no loosening elsewhere: decision, text embedding, endpoint model and slot models still refuse a comma", () => {
  assert.deepEqual(validateCustomSettings({ baseUrl: "https://a.example", model: "embeddinggemma2,cpu" }), { ok: false, reason: "invalid-model" });
  assert.equal(validateEndpointSettings({ baseUrl: "https://a.example", model: "embeddinggemma2,cpu" }).reason, "invalid-model");
  assert.throws(() => norm({ embeddingProfiles: [PROFILE], endpoints: [ep({ backend: "litert-lm", embedding: { profile: PROFILE.id, modelSha256: PROFILE.artifactSha256, model: "x,cpu" } })] }), /is invalid/);
  assert.throws(() => norm({ endpoints: [ep({ model: "x,cpu" })] }), /refused/);
  assert.throws(() => norm({ endpoints: [ep({ description: { model: "x,cpu" } })] }), /is invalid/);
  assert.throws(() => norm({ local: { slots: { chat: { model: "x,cpu" } } } }), /is invalid/);
  assert.throws(() => normalizeProfile({ ...PROFILE, model: "x,cpu" }), /model is invalid/);
});

test("runtime: a managed media slot sends '<id>,cpu' for probe, canary and requests; endpoint sends its own name", async t => {
  const fake = await startFake({ "POST /v1/embeddings": (_req, body) => ({ json: { data: (Array.isArray(body.input) ? body.input : [body.input]).map((_p, index) => ({ index, embedding: unitVector(4, 1) })) } }) });
  t.after(() => fake.close());
  const plain = { ...MEDIA, model: "embeddinggemma2" };
  const slots = fakeSlots([{ slot: "media", state: "running", endpoint: { address: fake.url, apiKey: "" }, model: "embeddinggemma2,cpu", profileId: "m4", artifactSha256: SHA }]);
  const runtime = createInstanceRuntime({ timers: { setTimeout, clearTimeout }, slots,
    config: { uses: { mediaEmbedding: "local" }, probe: { timeoutMs: 400, unhealthyAfter: 2, backoffMs: 100, maxBackoffMs: 400, returnAfter: 2, intervalMs: 1000, deepTtlMs: 600000 },
      endpoints: [], embeddingProfiles: [plain] } });
  await runtime.probe();
  const result = await runtime.requestJson("mediaEmbedding", { need: "mediaEmbeddings", modality: "image", fingerprintId: profileFingerprintId(normalizeProfile(plain)),
    path: "/v1/embeddings", timeoutMs: 1000, maxBytes: 1 << 20, body: ({ model }) => ({ model, input: ["x"] }) });
  assert.equal(result.ok, true, JSON.stringify(result));
  const posts = fake.requests.filter(r => r.method === "POST");
  assert.ok(posts.length >= 2);
  assert.ok(posts.every(r => r.body.model === "embeddinggemma2,cpu"), JSON.stringify(posts.map(r => r.body.model)));
});

test("a suffixed profile default never reaches a non-LiteRT endpoint, text embedding or the llama-server slot", () => {
  for (const backend of ["other", "llama-server"]) {
    assert.throws(() => norm({ embeddingProfiles: [MEDIA], endpoints: [ep({ backend, mediaEmbedding: { profile: "m4" } })] }), /LiteRT-LM backend suffix/, backend);
  }
  assert.equal(norm({ embeddingProfiles: [MEDIA], endpoints: [ep({ mediaEmbedding: { profile: "m4" } })] }).endpoints[0].mediaEmbedding.model, "embeddinggemma2,cpu");
  const embedding = { profile: "m4", modelSha256: SHA };
  assert.throws(() => norm({ embeddingProfiles: [MEDIA], endpoints: [ep({ embedding })] }), /LiteRT-LM backend suffix/);
  assert.throws(() => norm({ embeddingProfiles: [MEDIA], endpoints: [ep({ backend: "other", embedding })] }), /LiteRT-LM backend suffix/);
  assert.throws(() => norm({ embeddingProfiles: [MEDIA], local: { slots: { embedding: { profile: "m4" } } } }), /LiteRT-LM backend suffix/);
});
