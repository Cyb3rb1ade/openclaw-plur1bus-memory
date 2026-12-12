import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { normalizeLocalInferenceConfig, anyUseActive, PROBE_DEFAULTS } from "../lib/local-inference/config.js";
import { PROFILE, SHA } from "./helpers/local-inference-fake.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";

const ep = (extra = {}) => ({ id: "gpu1", baseUrl: "https://gpu1.tailnet.ts.net:8443", ...extra });
const norm = (raw, ctx) => normalizeLocalInferenceConfig(raw, ctx);

test("without a block everything is off and inactive", () => {
  for (const raw of [undefined, null]) {
    const cfg = norm(raw);
    assert.equal(cfg.configured, false);
    assert.deepEqual({ ...cfg.uses }, { decision: "off", embeddingTarget: "off", mediaEmbedding: "off" });
    assert.equal(cfg.endpoints.length, 0);
    assert.equal(anyUseActive(cfg), false);
    assert.deepEqual({ ...cfg.probe }, { ...PROBE_DEFAULTS });
    assert.equal(cfg.decision.wire, "systemone");
    assert.deepEqual(JSON.parse(JSON.stringify(cfg.local.slots)), { chat: { model: "d1-2b", run: false }, embedding: { profile: null, run: false } });
  }
  assert.equal(norm({}).configured, true);
});

test("defaults of an endpoint and removal of /v1", () => {
  const [endpoint] = norm({ endpoints: [ep({ baseUrl: "https://gpu1.tailnet.ts.net:8443/v1/" })] }).endpoints;
  assert.equal(endpoint.baseUrl, "https://gpu1.tailnet.ts.net:8443");
  assert.deepEqual({ backend: endpoint.backend, enabled: endpoint.enabled, priority: endpoint.priority, timeoutMs: endpoint.timeoutMs, maxConcurrent: endpoint.maxConcurrent, label: endpoint.label, model: endpoint.model },
    { backend: "other", enabled: true, priority: 100, timeoutMs: 30000, maxConcurrent: 2, label: "gpu1", model: "" });
});

test("endpoints are ordered by priority, then by position", () => {
  const cfg = norm({ endpoints: [ep({ id: "a", priority: 50 }), ep({ id: "b", priority: 10 }), ep({ id: "c", priority: 50 })] });
  assert.deepEqual(cfg.endpoints.map(e => e.id), ["b", "a", "c"]);
});

test("rejections name the config path and never guess", () => {
  const bad = [
    [{ uses: { decision: "host" } }, /uses\.decision/],
    [{ uses: { mediaEmbedding: "everywhere" } }, /uses\.mediaEmbedding/],
    [{ uses: { imageDescription: "on" } }, /uses\.imageDescription/],
    [{ uses: { nope: "off" } }, /unknown key nope/],
    [{ surprise: 1 }, /unknown key surprise/],
    [{ endpoints: [ep({ id: "local" })] }, /endpoints\[0\]\.id/],
    [{ endpoints: [ep({ id: "Bad" })] }, /endpoints\[0\]\.id/],
    [{ endpoints: [ep(), ep()] }, /ids must be unique/],
    [{ endpoints: [ep({ baseUrl: "http://example.com" })] }, /http-public/],
    [{ endpoints: [ep({ baseUrl: "http://169.254.169.254" })] }, /forbidden-address/],
    [{ endpoints: [ep({ baseUrl: "https://u:p@example.com" })] }, /credentials/],
    [{ endpoints: [ep({ apiKeyEnv: "A", apiKeyRef: "b" })] }, /key-conflict/],
    [{ endpoints: [ep({ timeoutMs: 50 })] }, /invalid-timeout/],
    [{ endpoints: [ep({ maxConcurrent: 17 })] }, /maxConcurrent/],
    [{ endpoints: [ep({ priority: 1001 })] }, /priority/],
    [{ endpoints: [ep({ backend: "ollama" })] }, /backend/],
    [{ endpoints: [ep({ label: "x".repeat(65) })] }, /label/],
    [{ endpoints: [ep({ acknowledgedHostHash: "xyz" })] }, /acknowledgedHostHash/],
    [{ endpoints: [ep({ wat: 1 })] }, /unknown key wat/],
    [{ endpoints: Array.from({ length: 9 }, (_, i) => ep({ id: `e${i}` })) }, /at most 8/],
    [{ embeddingProfiles: Array.from({ length: 5 }, (_, i) => ({ ...PROFILE, id: `p${i}` })) }, /at most 4/],
    [{ embeddingProfiles: [PROFILE, PROFILE] }, /ids must be unique/],
    [{ probe: { intervalMs: 5 } }, /probe\.intervalMs/],
    [{ probe: { backoffMs: 9000, maxBackoffMs: 100 } }, /maxBackoffMs/],
    [{ decision: { wire: "rest" } }, /decision\.wire/],
    [{ local: { threads: 0 } }, /local\.threads/],
    [{ local: { backend: "vllm" } }, /local\.backend/],
    [{ local: { slots: { embedding: { profile: "none" } } } }, /embedding\.profile/],
    [{ local: { slots: { embedding: { run: true } } } }, /needs a profile/],
  ];
  for (const [raw, pattern] of bad) assert.throws(() => norm(raw), (error) => error instanceof TypeError && pattern.test(error.message), JSON.stringify(raw).slice(0, 80));
});

test("provider keys of other addresses are refused as apiKeyEnv", () => {
  for (const name of ["TYPESAFE_API_KEY", "OPENAI_API_KEY", "COHERE_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "openai_api_key"]) {
    assert.throws(() => norm({ endpoints: [ep({ apiKeyEnv: name })] }), /forbidden-key-env/, name);
  }
  assert.equal(norm({ endpoints: [ep({ apiKeyEnv: "GPU1_KEY" })] }).endpoints[0].apiKeyEnv, "GPU1_KEY");
  assert.equal(norm({ endpoints: [ep({ apiKeyRef: "plur1bus/gpu1" })] }).endpoints[0].apiKeyRef, "plur1bus/gpu1");
});

test("an endpoint with embedding needs a known profile and the same hash", () => {
  const profiles = [PROFILE];
  const good = norm({ embeddingProfiles: profiles, endpoints: [ep({ embedding: { profile: "emb-4", modelSha256: SHA.toUpperCase() } })] });
  assert.deepEqual({ ...good.endpoints[0].embedding }, { profile: "emb-4", model: "emb-model", modelSha256: SHA });
  assert.throws(() => norm({ embeddingProfiles: profiles, endpoints: [ep({ embedding: { profile: "emb-4", modelSha256: "b".repeat(64) } })] }), /modelSha256/);
  assert.throws(() => norm({ endpoints: [ep({ embedding: { profile: "emb-4", modelSha256: SHA } })] }), /names no embedding profile/);
});

test("profiles are validated and canary vectors must match the dimension", () => {
  assert.throws(() => norm({ embeddingProfiles: [{ ...PROFILE, artifactSha256: "short" }] }), /artifactSha256/);
  assert.throws(() => norm({ embeddingProfiles: [{ ...PROFILE, dimensions: 0 }] }), /dimensions/);
  assert.throws(() => norm({ embeddingProfiles: [{ ...PROFILE, pooling: "max" }] }), /pooling/);
  assert.throws(() => norm({ embeddingProfiles: [{ ...PROFILE, id: "latest" }] }), /immutable revision/);
  assert.throws(() => norm({ embeddingProfiles: [{ ...PROFILE, canary: { vector: [1, 2] } }] }), /canary\.vector/);
  const cfg = norm({ embeddingProfiles: [{ ...PROFILE, canary: { vector: [1, 0, 0, 0] } }] });
  assert.equal(cfg.embeddingProfiles[0].canary.minCosine, 0.98);
});

test("uses.embeddingTarget must not be off while embedding.provider is local-inference", () => {
  assert.throws(() => norm({}, { embeddingProvider: "local-inference" }),
    /^TypeError: localInference\.uses\.embeddingTarget must not be off while embedding\.provider is local-inference$/);
  assert.throws(() => norm(undefined, { embeddingProvider: "local-inference" }), /must not be off/);
  assert.equal(norm({ uses: { embeddingTarget: "gpu" } }, { embeddingProvider: "local-inference" }).uses.embeddingTarget, "gpu");
  assert.equal(norm({}, { embeddingProvider: "openai" }).uses.embeddingTarget, "off");
});

test("acknowledgement hash is kept as configured and anyUseActive follows uses", () => {
  const hash = decisionHostHash("gpu1.tailnet.ts.net:8443");
  const cfg = norm({ uses: { decision: "auto" }, endpoints: [ep({ acknowledgeDataEgress: true, acknowledgedHostHash: hash })] });
  assert.equal(cfg.endpoints[0].acknowledgedHostHash, hash);
  assert.equal(anyUseActive(cfg), true);
});

test("the schema accepts the block, the new provider and the instance profile; the manifest is generated from it", () => {
  const schema = JSON.parse(readFileSync(new URL("../engine/config/engine-config.schema.json", import.meta.url), "utf8"));
  const block = schema.properties.localInference;
  assert.equal(block.additionalProperties, false);
  assert.equal(block.readAt, "construction");
  assert.equal(block["x-tier"], "advanced");
  assert.deepEqual(block.properties.uses.properties.mediaEmbedding.enum, ["off", "auto", "gpu", "local"]);
  assert.deepEqual(block.properties.uses.properties.imageDescription.enum, ["off", "auto", "gpu", "local"]);
  assert.deepEqual(block.properties.uses.properties.decision.enum, ["off", "auto", "gpu", "local"]);
  assert.equal(block.properties.endpoints.maxItems, 8);
  assert.equal(block.properties.embeddingProfiles.maxItems, 4);
  assert.deepEqual(Object.keys(block.properties).sort(), ["decision", "embeddingProfiles", "endpoints", "local", "probe", "uses"]);
  assert.ok(schema.properties.embedding.properties.provider.enum.includes("local-inference"));
  assert.equal(schema.properties.embedding.properties.instance.properties.profile.type, "string");
  const check = spawnSync(process.execPath, ["scripts/gen-openclaw-config-schema.mjs", "--check"], { cwd: new URL("..", import.meta.url), encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});

test("every key the normaliser reads is declared in the schema (and the reverse)", () => {
  const schema = JSON.parse(readFileSync(new URL("../engine/config/engine-config.schema.json", import.meta.url), "utf8")).properties.localInference;
  const endpoint = Object.keys(schema.properties.endpoints.items.properties).sort();
  assert.deepEqual(endpoint, ["acknowledgeDataEgress", "acknowledgedHostHash", "apiKeyEnv", "apiKeyRef", "backend", "baseUrl", "description", "embedding", "enabled", "id", "label", "maxConcurrent", "mediaEmbedding", "model", "priority", "timeoutMs"]);
  const profile = Object.keys(schema.properties.embeddingProfiles.items.properties).sort();
  assert.deepEqual(profile, ["artifactSha256", "backend", "canary", "dimensions", "dtype", "id", "media", "mrl", "model", "normalization", "pooling", "passagePrefix", "queryPrefix", "revision", "tokenCap"].sort());
  assert.deepEqual(Object.keys(schema.properties.probe.properties).sort(), Object.keys(PROBE_DEFAULTS).sort());
});
