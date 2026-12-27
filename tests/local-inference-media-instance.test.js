/**
 * Media space, instance part (B1-2): selector needs, egress per purpose, media probe and depth probe, canary, slot roles, routes.
 * Fake servers only (tests/helpers/local-inference-fake.js); no model, no binary, no gateway key.
 */
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { createSelector } from "../lib/local-inference/selector.js";
import { normalizeProfile, profileFingerprintId } from "../lib/local-inference/profiles.js";
import { createLoopbackFetch, MEDIA_ROUTES } from "../lib/host-network.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";
import { mediaProbeJpeg, mediaProbeWav } from "../lib/local-inference/media-probe-data.js";
import { PROFILE, SHA, endpointFor, fakeSlots, frozenProbeTime, startFake, unitVector } from "./helpers/local-inference-fake.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const MEDIA_PROFILE = Object.freeze({
  id: "media-4", model: "embeddinggemma2", backend: "litert-lm", dimensions: 4, artifactSha256: SHA, pooling: "mean", normalization: "l2",
  media: { modalities: ["image", "audio"] },
});
const mediaProfile = normalizeProfile(MEDIA_PROFILE);
const MEDIA_FP = profileFingerprintId(mediaProfile);
const PROBE = { timeoutMs: 400, unhealthyAfter: 2, backoffMs: 100, maxBackoffMs: 400, returnAfter: 2, intervalMs: 1000, deepTtlMs: 600000 };

/** Seed per input kind, so a test can tell what the fake received. */
function litertEmbeddings(_req, body) {
  const input = body.input;
  const kind = (part) => {
    if (typeof part === "string") return 0;
    if (part?.type === "image_url") return 1;
    if (part?.type === "input_audio") return 2;
    return 3;
  };
  const parts = Array.isArray(input) ? input : [input];
  return { json: { data: parts.map((part, index) => ({ index, embedding: unitVector(4, kind(part)) })) } };
}

async function litert(t, routes = {}) {
  const fake = await startFake({ "POST /v1/embeddings": litertEmbeddings, ...routes });
  t.after(() => fake.close());
  return fake;
}

const mediaEndpoint = (fake, extra = {}, media = {}) => endpointFor(fake, {
  acknowledge: false, backend: "litert-lm", model: MEDIA_PROFILE.model,
  mediaEmbedding: { profile: "media-4", acknowledgeMediaEgress: true, acknowledgedMediaHostHash: fake.hostHash, ...media }, ...extra,
});

const cfgFor = (endpoints, extra = {}) => ({
  uses: { mediaEmbedding: "gpu" }, probe: PROBE, endpoints, embeddingProfiles: [MEDIA_PROFILE], ...extra,
});

function build(extra = {}) {
  return createInstanceRuntime({ timers: { setTimeout, clearTimeout }, ...extra });
}

const embedCall = (runtime, modality = "image", extra = {}) => runtime.requestJson("mediaEmbedding", {
  need: "mediaEmbeddings", modality, fingerprintId: MEDIA_FP, path: "/v1/embeddings", timeoutMs: 1000, maxBytes: 1 << 20,
  body: ({ model }) => ({ model, input: ["x"] }), ...extra,
});

test("media probe: image and audio constants go to a media-only endpoint, no text probe runs, the wire is the measured one", async (t) => {
  const fake = await litert(t);
  const { clock, timers, deadlines, pending } = frozenProbeTime();
  const runtime = build({ config: cfgFor([mediaEndpoint(fake)]), clock, timers });
  const [report] = await runtime.probe({ id: "gpu1", deep: true });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(deadlines[0], PROBE.timeoutMs);
  assert.equal(pending.size, 0);
  const caps = report.capabilities.mediaEmbeddings;
  assert.equal(caps.image.ok, true);
  assert.equal(caps.image.dimensions, 4);
  assert.equal(caps.audio.ok, true);
  assert.deepEqual(caps.audioPaths, ["wav-ok"]);
  assert.equal(caps.oggViaFfmpeg, "off");
  const paths = fake.requests.map(r => `${r.method} ${r.path}`);
  assert.ok(!paths.includes("POST /v1/chat/completions") && !paths.includes("POST /v1/systemone"), "a media-only acknowledgement never sends text probes");
  const posts = fake.requests.filter(r => r.path === "/v1/embeddings");
  assert.equal(posts.length, 2);
  const image = posts[0].body.input[0];
  assert.equal(image.type, "image_url");
  assert.ok(image.image_url.url.startsWith("data:image/jpeg;base64,"));
  assert.deepEqual(Buffer.from(image.image_url.url.split(",")[1], "base64"), mediaProbeJpeg());
  const audio = posts[1].body.input[0];
  assert.equal(audio.type, "input_audio");
  assert.equal(audio.input_audio.format, "wav");
  const wav = Buffer.from(audio.input_audio.data, "base64");
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.deepEqual(wav, mediaProbeWav());
  assert.ok(posts.every(r => r.body.model === MEDIA_PROFILE.model));
});

test("probe sends no OGG/Opus bytes; the ffmpeg depth probe sends the converted WAV only and only with the switch", async (t) => {
  const fake = await litert(t);
  const calls = { enabled: 0, probe: 0 };
  let switchOn = false;
  const sample = mediaProbeWav();
  const mediaTools = {
    ffmpegEnabled: () => { calls.enabled += 1; return switchOn; },
    probeFfmpegOggOpus: async () => { calls.probe += 1; return { state: "ogg-via-ffmpeg-ok", sample }; },
  };
  const runtime = build({ config: cfgFor([mediaEndpoint(fake)]), mediaTools });
  let [report] = await runtime.probe({ id: "gpu1", deep: true });
  assert.deepEqual(report.capabilities.mediaEmbeddings.audioPaths, ["wav-ok"]);
  assert.equal(calls.probe, 0, "switch off: the transcoder is not asked");
  assert.equal(report.capabilities.mediaEmbeddings.oggViaFfmpeg, "off");

  switchOn = true;
  [report] = await runtime.probe({ id: "gpu1", deep: true });
  assert.deepEqual(report.capabilities.mediaEmbeddings.audioPaths, ["wav-ok", "ogg-via-ffmpeg-ok"]);
  assert.equal(report.capabilities.mediaEmbeddings.oggViaFfmpeg, "ok");
  assert.equal(calls.probe, 1);
  for (const request of fake.requests.filter(r => r.path === "/v1/embeddings")) {
    const part = request.body.input[0];
    if (part.type === "input_audio") {
      assert.equal(Buffer.from(part.input_audio.data, "base64").subarray(0, 4).toString("ascii"), "RIFF", "never OggS");
      assert.equal(part.input_audio.format, "wav");
    }
  }

  const failing = build({ config: cfgFor([mediaEndpoint(fake)]), mediaTools: { ffmpegEnabled: () => true, probeFfmpegOggOpus: async () => { throw new Error("/secret/path"); } } });
  [report] = await failing.probe({ id: "gpu1", deep: true });
  assert.equal(report.capabilities.mediaEmbeddings.oggViaFfmpeg, "failed");
  assert.deepEqual(report.capabilities.mediaEmbeddings.audioPaths, ["wav-ok"]);
  assert.ok(!JSON.stringify(report).includes("secret"));
  const unavailable = build({ config: cfgFor([mediaEndpoint(fake)]), mediaTools: { ffmpegEnabled: () => true, probeFfmpegOggOpus: async () => ({ state: "unavailable" }) } });
  [report] = await unavailable.probe({ id: "gpu1", deep: true });
  assert.equal(report.capabilities.mediaEmbeddings.oggViaFfmpeg, "unavailable");
});

test("egress: a text acknowledgement never covers media, the media acknowledgement is bound to the host, both are separate", async (t) => {
  const fake = await litert(t);
  // Text acknowledged, media enabled but not acknowledged: no media byte leaves.
  const textOnly = endpointFor(fake, {
    backend: "litert-lm", model: MEDIA_PROFILE.model,
    mediaEmbedding: { profile: "media-4" },
  });
  const a = build({ config: cfgFor([textOnly]) });
  await a.probe({ id: "gpu1", deep: true });
  assert.equal(fake.requests.filter(r => r.path === "/v1/embeddings" && r.body.input?.[0]?.type).length, 0, "no medium reaches a text-only host");
  assert.deepEqual(await embedCall(a), { ok: false, code: "no-candidate" });

  // Media acknowledged for another host hash: blocked.
  fake.requests.length = 0;
  const wrongHash = mediaEndpoint(fake, {}, { acknowledgedMediaHostHash: decisionHostHash("other.example:1") });
  const b = build({ config: cfgFor([wrongHash]) });
  const [blocked] = await b.probe({ id: "gpu1", deep: true });
  assert.equal(blocked.ok, false);
  assert.equal(fake.requests.length, 0, "an unacknowledged endpoint is reported, never contacted");

  // Both acknowledged: media goes, and the text path still works for the text profile.
  const both = endpointFor(fake, {
    backend: "litert-lm", model: MEDIA_PROFILE.model,
    mediaEmbedding: { profile: "media-4", acknowledgeMediaEgress: true, acknowledgedMediaHostHash: fake.hostHash },
  });
  const c = build({ config: cfgFor([both], { uses: { mediaEmbedding: "gpu", decision: "gpu" } }) });
  await c.probe({ id: "gpu1", deep: true });
  assert.ok(fake.requests.some(r => r.path === "/v1/embeddings" && r.body.input?.[0]?.type === "image_url"));
  const snap = c.snapshot();
  assert.equal(snap.endpoints[0].media.embedding.egress.acknowledged, true);
  assert.equal(snap.endpoints[0].egress.acknowledged, true);
});

test("N58-C-5: the status names an endpoint's own media model, and null while the profile or the endpoint decides", () => {
  const fake = { url: "http://127.0.0.1:9", hostHash: "0".repeat(64) };
  const of = (media, description) => {
    const { media: { embedding, description: described } } = build({ config: cfgFor([mediaEndpoint(fake, { description }, media)]) }).snapshot().endpoints[0];
    return [embedding.model, described.model];
  };
  assert.deepEqual(of({}, {}), [null, null]);
  assert.deepEqual(of({ model: MEDIA_PROFILE.model }, {}), [null, null]);
  assert.deepEqual(of({ model: "gemma-own" }, { model: "vision-own" }), ["gemma-own", "vision-own"]);
});

test("a media-only acknowledged host answers media and never serves a text need", async (t) => {
  const fake = await litert(t);
  const runtime = build({ config: cfgFor([mediaEndpoint(fake)], { uses: { mediaEmbedding: "gpu", decision: "gpu", embeddingTarget: "gpu" } }) });
  await runtime.probe({ id: "gpu1", deep: true });
  const ok = await embedCall(runtime, "image");
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.endpointId, "gpu1");
  const chat = await runtime.requestJson("decision", { need: "chat", path: "/v1/chat/completions", body: { messages: [] }, timeoutMs: 500, maxBytes: 1000 });
  assert.deepEqual(chat, { ok: false, code: "no-candidate" });
  assert.ok(!fake.requests.some(r => r.path === "/v1/chat/completions"));
});

test("use and need are paired: media needs only for media uses and the reverse", async (t) => {
  const fake = await litert(t);
  const runtime = build({ config: cfgFor([mediaEndpoint(fake)], { uses: { mediaEmbedding: "gpu", embeddingTarget: "gpu", decision: "gpu" } }) });
  await runtime.probe({ id: "gpu1", deep: true });
  assert.equal(await runtime.acquire("embeddingTarget", { need: "mediaEmbeddings", modality: "image", fingerprintId: MEDIA_FP }), null);
  assert.equal(runtime.tryAcquire("decision", { need: "mediaEmbeddings", modality: "image", fingerprintId: MEDIA_FP }), null);
  assert.equal(await runtime.acquire("mediaEmbedding", { need: "embeddings", fingerprintId: MEDIA_FP }), null);
  assert.equal(await runtime.acquire("mediaEmbedding", { need: "mediaEmbeddings", fingerprintId: MEDIA_FP }), null, "a modality is required");
  assert.equal(await runtime.acquire("mediaEmbedding", { need: "mediaEmbeddings", modality: "video", fingerprintId: MEDIA_FP }), null);
  const lease = await runtime.acquire("mediaEmbedding", { need: "mediaEmbeddings", modality: "audio", fingerprintId: MEDIA_FP });
  assert.ok(lease);
  assert.equal(lease.modality, "audio");
  lease.release();
  // The media space is the media fingerprint: another one finds no candidate.
  assert.equal(await runtime.acquire("mediaEmbedding", { need: "mediaEmbeddings", modality: "image", fingerprintId: "embedding:v1:sha256:other" }), null);
});

test("llama-server is refused as a media embedding endpoint: nothing is sent and no candidate appears", async (t) => {
  const fake = await litert(t);
  const endpoint = mediaEndpoint(fake, { backend: "llama-server" });
  const runtime = build({ config: cfgFor([endpoint]) });
  const [report] = await runtime.probe({ id: "gpu1", deep: true });
  assert.equal(report.capabilities.mediaEmbeddings.image.ok, false);
  assert.equal(report.capabilities.mediaEmbeddings.audio.ok, false);
  assert.equal(fake.requests.filter(r => r.path === "/v1/embeddings").length, 0);
  assert.deepEqual(await embedCall(runtime), { ok: false, code: "no-candidate" });
});

test("a litert-lm endpoint with media is served one request at a time", async (t) => {
  let inflight = 0;
  let peak = 0;
  const fake = await litert(t, {
    "POST /v1/embeddings": async (req, body) => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise(resolve => setTimeout(resolve, 60));
      inflight -= 1;
      return litertEmbeddings(req, body);
    },
  });
  const runtime = build({ config: cfgFor([mediaEndpoint(fake, { maxConcurrent: 4 })]) });
  await runtime.probe({ id: "gpu1", deep: true });
  peak = 0;
  const results = await Promise.all([embedCall(runtime), embedCall(runtime), embedCall(runtime, "audio")]);
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.equal(peak, 1);
});

test("canary: a passed canary is verified, a reference far away blocks the modality, a missing tolerance never passes", async (t) => {
  const fake = await litert(t);
  const withCanary = (image, audio) => ({
    ...MEDIA_PROFILE, media: { modalities: ["image", "audio"], canary: { ...(image ? { image } : {}), ...(audio ? { audio } : {}) } },
  });
  const good = unitVector(4, 1);
  const bad = [1, 0, 0, 0];
  const runtime = build({
    config: cfgFor([mediaEndpoint(fake)], { embeddingProfiles: [withCanary({ vector: good, minCosine: 0.99 }, { vector: bad, minCosine: 0.99 })] }),
  });
  const [report] = await runtime.probe({ id: "gpu1", deep: true });
  assert.equal(report.capabilities.mediaEmbeddings.image.verified, "canary");
  assert.ok(report.capabilities.mediaEmbeddings.image.canaryCosine > 0.999);
  assert.equal(report.capabilities.mediaEmbeddings.audio.ok, false);
  assert.equal(report.capabilities.mediaEmbeddings.audio.verified, "unverified");
  assert.deepEqual(await embedCall(runtime, "audio"), { ok: false, code: "no-candidate" });
  assert.equal((await embedCall(runtime, "image")).ok, true);

  // Reference present, tolerance not measured: the vector is fine, the canary can never pass.
  const unmeasured = build({ config: cfgFor([mediaEndpoint(fake)], { embeddingProfiles: [withCanary({ vector: good }, undefined)] }) });
  const [open] = await unmeasured.probe({ id: "gpu1", deep: true });
  assert.equal(open.capabilities.mediaEmbeddings.image.ok, true);
  assert.equal(open.capabilities.mediaEmbeddings.image.verified, "declared+probed");
});

test("mediaCanaryReference returns the vector of the fixed probe constant and refuses a host without media acknowledgement", async (t) => {
  const fake = await litert(t);
  const runtime = build({ config: cfgFor([mediaEndpoint(fake)]) });
  const reference = await runtime.mediaCanaryReference({ id: "gpu1", modality: "image" });
  assert.equal(reference.ok, true);
  assert.deepEqual(reference.vector.map(v => Number(v.toFixed(6))), unitVector(4, 1).map(v => Number(v.toFixed(6))));
  assert.deepEqual(await runtime.mediaCanaryReference({ id: "gpu1", modality: "video" }), { ok: false, code: "no-candidate" });
  const textOnly = build({ config: cfgFor([endpointFor(fake, { backend: "litert-lm", mediaEmbedding: { profile: "media-4" } })]) });
  assert.equal((await textOnly.mediaCanaryReference({ id: "gpu1", modality: "image" })).ok, false);
});

function candidate(id, extra = {}) {
  return { id, kind: "external", priority: Number(id.replace(/\D/g, "")) || 0, mediaIdentityId: MEDIA_FP, needs: ["mediaEmbeddings"], ...extra };
}
const caps = (verified, ok = true) => ({
  chat: false, systemone: false, embeddings: { ok: false }, vision: "unknown",
  mediaEmbeddings: { image: { ok, dimensions: 4, verified }, audio: { ok, dimensions: 4, verified }, audioPaths: [] },
});

function healthy(selector, id, verified) {
  selector.recordProbe(id, { ok: true, latencyMs: 1, modelsKey: "m" });
  selector.recordCaps(id, caps(verified));
}

test("selector: the media space changes hands only to a candidate with a passed canary, the first choice needs none", () => {
  const selector = createSelector({ probe: { unhealthyAfter: 1 } });
  selector.sync([candidate("gpu1"), candidate("gpu2")]);
  healthy(selector, "gpu1", "declared+probed");
  healthy(selector, "gpu2", "declared+probed");
  const opts = { fingerprintId: MEDIA_FP, modality: "image" };
  assert.equal(selector.pick("mediaEmbedding", "gpu", "mediaEmbeddings", opts).id, "gpu1");
  selector.recordProbe("gpu1", { ok: false, code: "transport" });
  assert.equal(selector.pick("mediaEmbedding", "gpu", "mediaEmbeddings", opts), null, "gpu2 has no passed canary: no switch");
  selector.recordCaps("gpu2", caps("canary"));
  assert.equal(selector.pick("mediaEmbedding", "gpu", "mediaEmbeddings", opts).id, "gpu2");
  // The audio space is separate from the image space.
  assert.equal(selector.pick("mediaEmbedding", "gpu", "mediaEmbeddings", { ...opts, modality: "audio" }).id, "gpu2");
});

test("selector: needs keep a media or vision candidate away from text needs and the reverse; the media identity is not the text identity", () => {
  const selector = createSelector();
  const textCaps = { chat: true, systemone: true, embeddings: { ok: true, verified: "declared+probed" }, vision: "yes", description: { ok: true } };
  selector.sync([
    { id: "local:vision", kind: "local", slotState: "running", needs: ["vision"] },
    { id: "local:chat", kind: "local", slotState: "running", needs: ["systemone", "chat"] },
    { id: "local:media", kind: "local", slotState: "running", needs: ["mediaEmbeddings"], mediaIdentityId: MEDIA_FP, identityId: null },
  ]);
  for (const id of ["local:vision", "local:chat"]) selector.recordProbe(id, { ok: true, latencyMs: 1 });
  selector.recordCaps("local:vision", textCaps);
  selector.recordCaps("local:chat", { ...textCaps, description: undefined, vision: "no" });
  assert.equal(selector.pick("decision", "local", "chat").id, "local:chat");
  assert.equal(selector.pick("imageDescription", "local", "vision").id, "local:vision");
  assert.equal(selector.pick("decision", "local", "systemone").id, "local:chat");
  // The vision candidate never serves the text need even though its capability report says chat: true.
  selector.recordProbe("local:chat", { ok: false, code: "transport" });
  selector.recordProbe("local:chat", { ok: false, code: "transport" });
  selector.recordProbe("local:chat", { ok: false, code: "transport" });
  assert.equal(selector.pick("decision", "local", "chat"), null);
  // Media identity, not the text identity, is what mediaEmbeddings compares.
  selector.recordProbe("local:media", { ok: true, latencyMs: 1 });
  selector.recordCaps("local:media", caps("declared+probed"));
  assert.equal(selector.pick("mediaEmbedding", "local", "mediaEmbeddings", { fingerprintId: MEDIA_FP, modality: "image" }).id, "local:media");
  assert.equal(selector.pick("mediaEmbedding", "local", "mediaEmbeddings", { fingerprintId: "other", modality: "image" }), null);
  assert.equal(selector.pick("mediaEmbedding", "local", "mediaEmbeddings", { fingerprintId: MEDIA_FP }), null, "a modality is required");
});

test("managed slots: media and vision are candidates of their own needs, with the media route set for the media slot", async (t) => {
  const mediaFake = await litert(t);
  const visionFake = await startFake({ "GET /props": () => ({ json: { modalities: { vision: true, audio: false } } }) });
  t.after(() => visionFake.close());
  const chatFake = await startFake();
  t.after(() => chatFake.close());
  const seen = [];
  const loopback = (url, init) => { seen.push(new URL(url).pathname); return fetch(url, init); };
  const slots = fakeSlots([
    { slot: "media", state: "running", endpoint: { address: mediaFake.url, apiKey: "" }, model: MEDIA_PROFILE.model, profileId: "media-4", artifactSha256: SHA },
    { slot: "vision", state: "running", endpoint: { address: visionFake.url, apiKey: "k" }, model: "gemma4" },
    { slot: "chat", state: "running", endpoint: { address: chatFake.url, apiKey: "k" }, model: "d1-2b" },
  ]);
  const runtime = build({
    config: cfgFor([], { uses: { mediaEmbedding: "local", imageDescription: "local", decision: "local" } }),
    slots, fetchers: { loopbackFetch: loopback },
  });
  const reports = await runtime.probe();
  assert.equal(reports.length, 3);
  const byId = Object.fromEntries(reports.map(r => [r.id, r]));
  assert.equal(byId["local:media"].ok, true, JSON.stringify(byId["local:media"]));
  assert.equal(byId["local:vision"].ok, true, JSON.stringify(byId["local:vision"]));
  assert.equal(byId["local:media"].capabilities.mediaEmbeddings.image.ok, true);
  assert.equal(byId["local:vision"].capabilities.description.ok, true);
  assert.equal(byId["local:vision"].capabilities.vision, "yes");

  assert.equal((await embedCall(runtime, "image")).endpointId, "local:media");
  const described = await runtime.requestJson("imageDescription", {
    need: "vision", path: "/v1/chat/completions", timeoutMs: 1000, maxBytes: 1 << 20, body: { messages: [{ role: "user", content: "x" }] },
  });
  assert.equal(described.ok, true);
  assert.equal(described.endpointId, "local:vision");
  // The vision slot's model is used, not the chat model.
  assert.equal(visionFake.requests.at(-1).body.model, "gemma4");
  assert.equal(visionFake.requests.at(-1).auth, "Bearer k");
  const chat = await runtime.requestJson("decision", { need: "chat", path: "/v1/chat/completions", body: { messages: [] }, timeoutMs: 500, maxBytes: 1 << 20 });
  assert.equal(chat.endpointId, "local:chat");
  assert.equal(chatFake.requests.filter(r => r.path === "/v1/chat/completions").length >= 1, true);
  // The vision slot received no text-probe systemone request, the media slot no chat request.
  assert.ok(!visionFake.requests.some(r => r.path === "/v1/systemone"));
  assert.ok(!mediaFake.requests.some(r => r.path === "/v1/chat/completions" || r.path === "/props"));
  const snap = runtime.snapshot();
  assert.deepEqual(snap.local.find(s => s.slot === "media").needs, ["mediaEmbeddings"]);
  assert.ok(seen.length > 0);
});

test("a description endpoint has its own acknowledgement and is probed with a text-only request", async (t) => {
  const fake = await startFake({ "GET /props": () => ({ json: { modalities: { vision: true } } }) });
  t.after(() => fake.close());
  const endpoint = endpointFor(fake, { acknowledge: false, description: { model: "gemma4", acknowledgeDescriptionEgress: true, acknowledgedDescriptionHostHash: fake.hostHash } });
  const runtime = build({ config: { uses: { imageDescription: "gpu" }, probe: PROBE, endpoints: [endpoint] } });
  const [report] = await runtime.probe({ id: "gpu1", deep: true });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.capabilities.description.ok, true);
  assert.equal(report.capabilities.chat, false, "no text probe without the text acknowledgement");
  const chats = fake.requests.filter(r => r.path === "/v1/chat/completions");
  assert.equal(chats.length, 1);
  assert.equal(chats[0].body.model, "gemma4");
  assert.equal(typeof chats[0].body.messages[0].content, "string", "the probe carries no image");
  const done = await runtime.requestJson("imageDescription", { need: "vision", path: "/v1/chat/completions", timeoutMs: 1000, maxBytes: 1 << 20, body: { messages: [] } });
  assert.equal(done.ok, true);
  // A text acknowledgement does not make the host a description host.
  const textOnly = endpointFor(fake, { description: {} });
  const refused = build({ config: { uses: { imageDescription: "gpu" }, probe: PROBE, endpoints: [textOnly] } });
  await refused.probe({ id: "gpu1", deep: true });
  const attempt = await refused.requestJson("imageDescription", { need: "vision", path: "/v1/chat/completions", timeoutMs: 500, maxBytes: 1000, body: { messages: [{ role: "user", content: "IMG" }] } });
  assert.deepEqual(attempt, { ok: false, code: "no-candidate" });
  assert.ok(!fake.requests.some(r => JSON.stringify(r.body).includes("IMG")), "an unacknowledged description host receives no request body");
  // No acknowledgement at all: the host is never contacted.
  fake.requests.length = 0;
  const none = build({ config: { uses: { imageDescription: "gpu" }, probe: PROBE, endpoints: [endpointFor(fake, { acknowledge: false, description: {} })] } });
  await none.probe({ id: "gpu1", deep: true });
  assert.equal(fake.requests.length, 0);
});

test("MEDIA_ROUTES: only the model list and embeddings, with a request size limit", async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const loopback = createLoopbackFetch({ routes: MEDIA_ROUTES });
  assert.equal((await loopback(`${fake.url}/v1/models`)).status, 200);
  assert.equal((await loopback(`${fake.url}/v1/embeddings`, { method: "POST", body: JSON.stringify({ input: ["x"] }) })).status, 200);
  await assert.rejects(loopback(`${fake.url}/v1/chat/completions`, { method: "POST", body: "{}" }), /Unsafe loopback address/);
  await assert.rejects(loopback(`${fake.url}/props`), /Unsafe loopback address/);
  await assert.rejects(loopback(`${fake.url}/health`), /Unsafe loopback address/);
  await assert.rejects(loopback(`${fake.url}/v1/embeddings`, { method: "POST", body: "x".repeat(12 * 1024 * 1024 + 1) }), /size limit/);
  assert.throws(() => createLoopbackFetch({ routes: [{ method: "POST", path: "/x", maxBytes: 1, maxRequestBytes: 0 }] }), /invalid loopback route/);
});

test("fingerprint: a media profile's id depends on modalities and preprocessing, a text profile's id is the 7.26.2 one", () => {
  // Value computed with lib/local-inference/profiles.js of HEAD 0ffa0d42 for the text profile of the test helper.
  assert.equal(profileFingerprintId(normalizeProfile(PROFILE)), "embedding:v1:sha256:c72fad85ec0a99e8570e3a80fe95146bae84e16240321968e3fc50caef84329e");
  const plain = normalizeProfile({ ...PROFILE, id: "p" });
  assert.notEqual(MEDIA_FP, profileFingerprintId(plain));
  assert.equal(MEDIA_FP, "embedding:v1:sha256:85febe73f619d74e8b6ef1c18df668c46f1cfd849b31228b7b460c9076679ae0");
  const wider = normalizeProfile({ ...MEDIA_PROFILE, media: { modalities: ["image", "audio"], preprocessing: { imageMaxEdgePx: 1024 } } });
  assert.notEqual(profileFingerprintId(wider), MEDIA_FP, "another preprocessing is another vector space");
  const imageOnly = normalizeProfile({ ...MEDIA_PROFILE, media: { modalities: ["image"] } });
  assert.notEqual(profileFingerprintId(imageOnly), MEDIA_FP);
  // The canary is a check, not part of the space.
  const withCanary = normalizeProfile({ ...MEDIA_PROFILE, media: { modalities: ["image", "audio"], canary: { image: { vector: [1, 0, 0, 0], minCosine: 0.9 } } } });
  assert.equal(profileFingerprintId(withCanary), MEDIA_FP);
});

test("profile media canary: modalities, tolerance and vector length are validated", () => {
  const make = canary => normalizeProfile({ ...MEDIA_PROFILE, media: { modalities: ["image"], canary } });
  assert.deepEqual(make({ image: { vector: [1, 0, 0, 0] } }).media.canary.image, { vector: [1, 0, 0, 0], minCosine: null });
  assert.throws(() => make({ audio: { vector: [1, 0, 0, 0] } }), /unknown or unused modality/);
  assert.throws(() => make({ image: { vector: [1, 0] } }), /exactly `dimensions`/);
  assert.throws(() => make({ image: { minCosine: 1.5 } }), /minCosine/);
  assert.throws(() => make({ image: { extra: 1 } }), /unknown key/);
  assert.equal(normalizeProfile(MEDIA_PROFILE).media.canary, undefined, "no canary key without a canary");
});

test("off-parity: a text-only instance reports no media fields and resolves no media module; a media config does", () => {
  const dir = makeTempDir("media-instance-spy-");
  const host = decisionHostHash("127.0.0.1:9");
  const runtimeUrl = new URL("../lib/local-inference/runtime.js", import.meta.url).href;
  const child = (text) => `
    import { createInstanceRuntime } from ${JSON.stringify(runtimeUrl)};
    const text = ${text};
    const profile = { id: "p", model: "m", dimensions: 4, artifactSha256: ${JSON.stringify(SHA)}, pooling: "mean", normalization: "l2",
      ...(text ? {} : { backend: "litert-lm", media: { modalities: ["image"] } }) };
    const endpoint = text
      ? { id: "gpu1", baseUrl: "http://127.0.0.1:9", backend: "llama-server", acknowledgeDataEgress: true, acknowledgedHostHash: ${JSON.stringify(host)},
          embedding: { profile: "p", modelSha256: ${JSON.stringify(SHA)} } }
      : { id: "gpu1", baseUrl: "http://127.0.0.1:9", backend: "litert-lm",
          mediaEmbedding: { profile: "p", acknowledgeMediaEgress: true, acknowledgedMediaHostHash: ${JSON.stringify(host)} } };
    const body = JSON.stringify({ data: [{ id: "m", embedding: [1, 0, 0, 0] }], choices: [{ message: { content: "p" } }], answers: { ping: { type: "noul", noul: 0.5 } } });
    const runtime = createInstanceRuntime({
      config: { uses: text ? { decision: "gpu", embeddingTarget: "gpu" } : { mediaEmbedding: "gpu" }, endpoints: [endpoint], embeddingProfiles: [profile] },
      fetchers: { hostFetch: async () => new Response(body, { status: 200 }), resolveHost: async () => ["127.0.0.1"] },
    });
    await runtime.probe({ id: "gpu1", deep: true });
    const snap = runtime.snapshot();
    process.stdout.write(JSON.stringify({ media: "media" in snap.endpoints[0] }));
    runtime.stop();
    process.exit(0);
  `;
  const run = (name, text) => {
    const log = join(dir, `${name}.log`);
    const hook = `import { appendFileSync } from "node:fs"; export async function resolve(s, c, n) { const out = await n(s, c); if (/media-probe|embedding-media-inference/.test(out.url)) appendFileSync(${JSON.stringify(log)}, out.url + "\\n"); return out; }`;
    writeFileSync(join(dir, `${name}-boot.mjs`), `import { register } from "node:module"; register("data:text/javascript," + encodeURIComponent(${JSON.stringify(hook)}), import.meta.url);`);
    writeFileSync(join(dir, `${name}.mjs`), child(text));
    const out = spawnSync(process.execPath, ["--import", pathToFileURL(join(dir, `${name}-boot.mjs`)).href, join(dir, `${name}.mjs`)], { encoding: "utf8", timeout: 20000 });
    assert.equal(out.status, 0, out.stderr);
    return { result: JSON.parse(out.stdout), resolved: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [] };
  };
  try {
    const off = run("text", true);
    assert.equal(off.result.media, false, "no media block in the status of a text-only endpoint");
    assert.deepEqual(off.resolved, [], "no media module is resolved without a media configuration");
    const on = run("media", false);
    assert.equal(on.result.media, true);
    assert.ok(on.resolved.some(url => /media-probe\.js$/.test(url)), "the spy sees the media probe once a media endpoint is configured");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
