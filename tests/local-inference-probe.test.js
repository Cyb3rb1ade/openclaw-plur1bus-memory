import { test } from "node:test";
import assert from "node:assert/strict";
import { deepProbe, lightProbe } from "../lib/local-inference/probe.js";
import { CANARY_TEXT, chatProbeRequest, embeddingProbeRequest, getProbeAdapter, parseEmbeddingResponse, parseModels, parseProps, systemOneProbeRequest } from "../lib/local-inference/probe-adapters.js";
import { applyProfilePrefix, conformEmbeddingVector, cosineSimilarity, fingerprintForProfile, normalizeProfile, profileFingerprintId, resolveProfile } from "../lib/local-inference/profiles.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { PROFILE, SHA, fakeClock, unitVector } from "./helpers/local-inference-fake.js";

const profile = normalizeProfile(PROFILE);
const ok = body => ({ ok: true, status: 200, body });
const fail = code => ({ ok: false, code });

/** A scripted transport: `routes["METHOD /path"]` is a result or a function of the call. */
function transport(routes) {
  const calls = [];
  const request = async (call) => {
    calls.push(call);
    const entry = routes[`${call.method} ${call.path}`];
    if (entry === undefined) return fail("http-404");
    return typeof entry === "function" ? entry(call) : entry;
  };
  return { request, calls };
}
const healthy = {
  "GET /health": ok({ status: "ok" }), "GET /v1/models": ok({ data: [{ id: "b" }, { id: "a" }] }),
  "GET /props": ok({ modalities: { vision: true, audio: false } }),
  "POST /v1/chat/completions": ok({ choices: [{ message: { content: "p" } }] }),
  "POST /v1/systemone": ok({ answers: { ping: { noul: 0.4 } } }),
  "POST /v1/embeddings": call => ok({ data: call.body.input.map((_, i) => ({ index: i, embedding: unitVector(4) })) }),
};

test("light probe: llama-server asks /health then /v1/models and is healthy on a data array", async () => {
  const t = transport(healthy);
  const clock = fakeClock();
  const result = await lightProbe({ adapter: getProbeAdapter("llama-server"), request: t.request, timeoutMs: 2000, clock });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, ["b", "a"]);
  assert.equal(result.modelsKey, "a\nb");
  assert.deepEqual(t.calls.map(c => `${c.method} ${c.path} ${c.timeoutMs}`), ["GET /health 2000", "GET /v1/models 2000"]);
});

test("light probe: other and litert-lm ask only /v1/models; a 404 on /health is not a failure", async () => {
  for (const backend of ["other", "litert-lm", "unknown-backend"]) {
    const t = transport(healthy);
    assert.equal((await lightProbe({ adapter: getProbeAdapter(backend), request: t.request, timeoutMs: 1 })).ok, true);
    assert.deepEqual(t.calls.map(c => c.path), ["/v1/models"]);
  }
  const t = transport({ ...healthy, "GET /health": fail("http-404") });
  assert.equal((await lightProbe({ adapter: getProbeAdapter("llama-server"), request: t.request, timeoutMs: 1 })).ok, true);
});

test("light probe failures: health 503, rejected key, timeout, bad model list", async () => {
  const llama = getProbeAdapter("llama-server");
  assert.deepEqual(await lightProbe({ adapter: llama, request: transport({ ...healthy, "GET /health": fail("http-503") }).request, timeoutMs: 1 }), { ok: false, code: "http-503" });
  assert.deepEqual(await lightProbe({ adapter: llama, request: transport({ ...healthy, "GET /v1/models": fail("credential-rejected") }).request, timeoutMs: 1 }), { ok: false, code: "credential-rejected" });
  assert.deepEqual(await lightProbe({ adapter: llama, request: transport({ ...healthy, "GET /v1/models": fail("timeout") }).request, timeoutMs: 1 }), { ok: false, code: "timeout" });
  assert.deepEqual(await lightProbe({ adapter: llama, request: transport({ ...healthy, "GET /v1/models": ok({ models: [] }) }).request, timeoutMs: 1 }), { ok: false, code: "invalid-response" });
});

test("deep probe: capabilities, estimate from the System One call, modalities from /props", async () => {
  let now = 1000;
  const clock = () => now;
  const t = transport({ ...healthy, "POST /v1/systemone": () => { now += 321; return healthy["POST /v1/systemone"]; } });
  const result = await deepProbe({ adapter: getProbeAdapter("llama-server"), request: t.request, timeoutMs: 5000, clock, model: "m", embedding: { model: "emb-model", profile } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.capabilities, {
    chat: true, systemone: true, embeddings: { ok: true, dimensions: 4, verified: "declared+probed" },
    vision: "yes", audio: "no", estimateMs: 321, checkedAt: 1000,
  });
  const chat = t.calls.find(c => c.path === "/v1/chat/completions");
  assert.deepEqual(chat.body, { model: "m", messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false });
  const embed = t.calls.find(c => c.path === "/v1/embeddings");
  assert.deepEqual(embed.body.input, [`p: ${CANARY_TEXT}`]);
  assert.equal(embed.body.model, "emb-model");
});

test("deep probe sends constants only and no embedding request without a declared profile", async () => {
  const t = transport(healthy);
  const result = await deepProbe({ adapter: getProbeAdapter("other"), request: t.request, timeoutMs: 1, model: "" });
  assert.equal(result.capabilities.embeddings.verified, "unverified");
  assert.equal(result.capabilities.vision, "unknown");
  assert.equal(t.calls.some(c => c.path === "/v1/embeddings" || c.path === "/props"), false);
  assert.equal(Object.hasOwn(t.calls[0].body, "model"), false);
  assert.match(JSON.stringify(t.calls.map(c => c.body)), /ping/);
});

test("deep probe: a server without System One or chat is reported per capability", async () => {
  const t = transport({ ...healthy, "POST /v1/systemone": fail("http-404"), "POST /v1/chat/completions": ok({ nope: 1 }) });
  const result = await deepProbe({ adapter: getProbeAdapter("llama-server"), request: t.request, timeoutMs: 1, model: "m" });
  assert.equal(result.ok, true);
  assert.equal(result.capabilities.chat, false);
  assert.equal(result.capabilities.systemone, false);
  assert.equal(result.capabilities.estimateMs, null);
  assert.deepEqual(result.codes, { chat: "invalid-response", systemone: "http-404" });
  const malformed = transport({ ...healthy, "POST /v1/systemone": ok({ answers: { ping: { noul: 7 } } }) });
  assert.equal((await deepProbe({ adapter: getProbeAdapter("other"), request: malformed.request, timeoutMs: 1 })).capabilities.systemone, false);
});

test("deep probe stops at a fatal code: timeout, rejected key", async () => {
  for (const code of ["timeout", "credential-rejected", "transport"]) {
    const t = transport({ ...healthy, "POST /v1/chat/completions": fail(code) });
    assert.deepEqual(await deepProbe({ adapter: getProbeAdapter("other"), request: t.request, timeoutMs: 1 }), { ok: false, code });
    assert.equal(t.calls.length, 1);
  }
});

test("embeddings probe: wrong dimension, NaN, bad shape, norm repair, failing request", async () => {
  const run = async (embedding) => (await deepProbe({
    adapter: getProbeAdapter("other"), request: transport({ ...healthy, "POST /v1/embeddings": ok({ data: [{ index: 0, embedding }] }) }).request,
    timeoutMs: 1, embedding: { model: "x", profile },
  })).capabilities.embeddings;
  assert.deepEqual(await run([1, 0, 0]), { ok: false, dimensions: 3, verified: "unverified" });
  assert.equal((await run([1, 0, 0, Number.NaN])).ok, false);
  assert.equal((await run("text")).ok, false);
  assert.equal((await run([1, 0, 0, null])).ok, false);
  assert.deepEqual(await run([0, 0, 0, 0]), { ok: false, dimensions: 4, verified: "unverified" });
  // An unnormalised vector is accepted (the client normalises it).
  assert.deepEqual(await run([3, 0, 0, 0]), { ok: true, dimensions: 4, verified: "declared+probed" });
  const failing = await deepProbe({ adapter: getProbeAdapter("other"), request: transport({ ...healthy, "POST /v1/embeddings": fail("http-500") }).request, timeoutMs: 1, embedding: { model: "x", profile } });
  assert.deepEqual(failing.codes.embeddings, "http-500");
  assert.equal(failing.capabilities.chat, true, "other capabilities stay usable");
});

test("canary: the reference vector decides the identity", async () => {
  const reference = unitVector(4);
  const canaryProfile = normalizeProfile({ ...PROFILE, canary: { vector: reference, minCosine: 0.99 } });
  const run = async (embedding) => (await deepProbe({
    adapter: getProbeAdapter("other"), request: transport({ ...healthy, "POST /v1/embeddings": ok({ data: [{ index: 0, embedding }] }) }).request,
    timeoutMs: 1, embedding: { model: "x", profile: canaryProfile },
  })).capabilities.embeddings;
  assert.deepEqual(await run(reference), { ok: true, dimensions: 4, verified: "canary" });
  assert.deepEqual(await run(reference.map(v => v * 3)), { ok: true, dimensions: 4, verified: "canary" }, "scale does not matter");
  assert.deepEqual(await run([0, 0, 0, 1]), { ok: false, dimensions: 4, verified: "unverified" });
  const result = await deepProbe({ adapter: getProbeAdapter("other"), request: transport({ ...healthy, "POST /v1/embeddings": ok({ data: [{ index: 0, embedding: [0, 0, 0, 1] }] }) }).request, timeoutMs: 1, embedding: { model: "x", profile: canaryProfile } });
  assert.equal(result.codes.embeddings, "identity-unverified");
});

test("conformEmbeddingVector: length, finiteness, norm, mrl cut", () => {
  assert.deepEqual(conformEmbeddingVector([1, 0, 0, 0], profile), { ok: true, vector: [1, 0, 0, 0], clientNormalized: false });
  assert.equal(conformEmbeddingVector([2, 0, 0, 0], profile).clientNormalized, true);
  assert.deepEqual(conformEmbeddingVector([1, 0, 0], profile), { ok: false, code: "dimension-mismatch" });
  assert.deepEqual(conformEmbeddingVector([1, 0, 0, 0, 0], profile), { ok: false, code: "dimension-mismatch" });
  assert.deepEqual(conformEmbeddingVector([1, 0, 0, Infinity], profile), { ok: false, code: "invalid-response" });
  assert.deepEqual(conformEmbeddingVector(undefined, profile), { ok: false, code: "invalid-response" });
  assert.deepEqual(conformEmbeddingVector(new Float32Array([1, 0, 0, 0]), profile).vector, [1, 0, 0, 0]);
  const mrl = normalizeProfile({ ...PROFILE, mrl: true });
  const cut = conformEmbeddingVector([3, 4, 0, 0, 9, 9], mrl);
  assert.equal(cut.ok, true);
  assert.equal(cut.vector.length, 4);
  assert.ok(Math.abs(Math.hypot(...cut.vector) - 1) < 1e-9, "renormalised after cutting");
  const raw = normalizeProfile({ ...PROFILE, normalization: "none" });
  assert.deepEqual(conformEmbeddingVector([2, 0, 0, 0], raw), { ok: true, vector: [2, 0, 0, 0], clientNormalized: false });
  assert.equal(cosineSimilarity([1, 0], [1]), 0);
});

test("adapter parsers and request builders", () => {
  assert.deepEqual(parseModels({ data: [{ id: "a" }, { x: 1 }, null] }), ["a"]);
  assert.equal(parseModels({}), null);
  assert.equal(parseModels(null), null);
  assert.deepEqual(parseProps({ modalities: { vision: true } }), { vision: "yes", audio: "unknown" });
  assert.deepEqual(parseProps(null), { vision: "unknown", audio: "unknown" });
  assert.equal(chatProbeRequest("x").body.max_tokens, 1);
  assert.equal(systemOneProbeRequest("x").body.state, "ping");
  assert.equal(embeddingProbeRequest({ model: "m", passagePrefix: "p: " }).text, `p: ${CANARY_TEXT}`);
  assert.deepEqual(parseEmbeddingResponse({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }, 2), [[1], [2]]);
  assert.equal(parseEmbeddingResponse({ data: [{ index: 0, embedding: [1] }] }, 2), null);
  assert.equal(parseEmbeddingResponse({ data: [{ index: 5, embedding: [1] }] }, 1), null);
  assert.equal(parseEmbeddingResponse({ data: [{ embedding: "x" }] }, 1), null);
});

test("profiles: the fingerprint comes from the profile only (no URL, no port) and tracks every vector-space input", () => {
  const fp = fingerprintForProfile(profile);
  assert.equal(fp.provider, "local-inference");
  assert.equal(fp.backend, "llama-server");
  assert.equal(fp.endpoint, undefined);
  assert.deepEqual(fp.artifacts, [{ path: "model", sha256: SHA }]);
  assert.equal(fp.revision, "emb-4");
  assert.equal(fp.prefixScheme, JSON.stringify(["q: ", "p: ", "mean", null]));
  assert.equal(profileFingerprintId(profile), embeddingFingerprintId(fp));
  assert.doesNotMatch(JSON.stringify(fp), /127\.0\.0\.1|http/);
  const variants = [{ dimensions: 5 }, { pooling: "cls" }, { queryPrefix: "x" }, { passagePrefix: "x" }, { artifactSha256: "c".repeat(64) },
    { normalization: "none" }, { dtype: "q4" }, { tokenCap: 512 }, { model: "other" }, { backend: "other" }, { revision: "r2" }];
  const ids = new Set([profileFingerprintId(profile)]);
  for (const patch of variants) ids.add(profileFingerprintId(normalizeProfile({ ...PROFILE, ...patch })));
  assert.equal(ids.size, variants.length + 1);
  assert.equal(profileFingerprintId(normalizeProfile({ ...PROFILE, canary: { minCosine: 0.5 }, mrl: true })), profileFingerprintId(profile), "canary and mrl are not part of the space");
});

test("profiles: lookup, prefixes", () => {
  const cfg = { embeddingProfiles: [profile] };
  assert.equal(resolveProfile(cfg, "emb-4"), profile);
  assert.equal(resolveProfile(cfg, "nope"), null);
  assert.equal(resolveProfile(null, "emb-4"), null);
  assert.equal(applyProfilePrefix(profile, "query", "hi"), "q: hi");
  assert.equal(applyProfilePrefix(profile, "passage", "hi"), "p: hi");
});
