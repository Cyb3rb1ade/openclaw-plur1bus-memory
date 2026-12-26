/**
 * 7.27.0 (I3): the engine knows the embedding provider `local-inference`: the active provider is never an OpenAI client,
 * and a re-embedding target with a local-inference fingerprint is built from its profile.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { createEngine } from "../engine/create-engine.js";
import { ENGINE_INTERNALS } from "../engine/internals.js";
import { LocalInferenceEmbeddingProvider } from "../lib/providers/embedding-local-inference.js";
import { OpenAIEmbeddingProvider } from "../lib/providers/embedding-openai.js";
import { fingerprintForProfile, normalizeProfile } from "../lib/local-inference/profiles.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { setCurrent } from "../lib/local-inference/registry.js";
import { config, flatEmbedder, freshBaseDbPath, principal, seedAndGetId, twoWorkspaceHost, userAgent } from "./helpers/shared-workspace-engine.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";
import { endpointFor, PROFILE, SHA, unitVector } from "./helpers/local-inference-fake.js";

// Exercise the real instance probes and JSON requests without competing
// with other test workers for a socket during the 400 ms health check.
function fakeEndpoint() {
  const host = "127.0.0.1:8080";
  const url = `http://${host}`;
  const requests = [];
  async function hostFetch(address, init) {
    const { origin, pathname: path } = new URL(address);
    if (origin !== url) throw new Error("unexpected endpoint");
    const body = JSON.parse(init.body ?? "{}");
    requests.push({ path, body });
    switch (`${init.method} ${path}`) {
      case "GET /health": return Response.json({ status: "ok" });
      case "GET /v1/models": return Response.json({ data: [{ id: "m" }] });
      case "POST /v1/embeddings":
        return Response.json({ data: body.input.map((_, index) => ({ index, embedding: unitVector(4, index) })) });
      default: return Response.json({}, { status: 404 });
    }
  }
  return { url, hostHash: decisionHostHash(host), requests, fetchers: { hostFetch } };
}

async function startInstance(config, fake) {
  const runtime = createInstanceRuntime({ config, fetchers: fake.fetchers });
  setCurrent(runtime);
  const [probe] = await runtime.probe();
  assert.equal(probe.ok, true, probe.code);
  assert.equal(probe.capabilities.embeddings.dimensions, 4);
}

const TIMEOUT = { timeout: 120_000 };
const PROBE = { timeoutMs: 400, unhealthyAfter: 2, backoffMs: 100, maxBackoffMs: 400, returnAfter: 2, intervalMs: 1000, deepTtlMs: 600000 };
const localInference = fake => ({
  uses: { embeddingTarget: "gpu" }, probe: PROBE, embeddingProfiles: [PROFILE],
  endpoints: [endpointFor(fake, { embedding: { profile: "emb-4", modelSha256: SHA } })],
});

afterEach(() => { setCurrent(null); });

describe("engine and the local-inference embedding provider (7.27.0)", () => {
  it("builds its own provider for embedding.provider local-inference and never an OpenAI client", TIMEOUT, async () => {
    const fake = fakeEndpoint();
    const baseDbPath = freshBaseDbPath("li-");
    const { host } = twoWorkspaceHost(makeTempDir("li-state-"));
    const cfg = { ...config(baseDbPath), embedding: { provider: "local-inference", instance: { profile: "emb-4" } }, localInference: localInference(fake) };
    const engine = prepareEngineSharedBase(createEngine(host, cfg));
    try {
      const embeddings = engine[ENGINE_INTERNALS].embeddings;
      assert.ok(embeddings instanceof LocalInferenceEmbeddingProvider);
      assert.equal(embeddings instanceof OpenAIEmbeddingProvider, false);
      assert.equal(embeddings.dimensions(), 4);
      assert.equal(embeddings.identity.provider, "local-inference");
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });

  it("captures and recalls through the instance: passage prefix on capture, query prefix on recall, vectors of the profile's width", TIMEOUT, async () => {
    const fake = fakeEndpoint();
    const baseDbPath = freshBaseDbPath("lic-");
    const { host } = twoWorkspaceHost(makeTempDir("lic-state-"));
    const li = localInference(fake);
    await startInstance(li, fake);
    const cfg = { ...config(baseDbPath), embedding: { provider: "local-inference", instance: { profile: "emb-4" } }, localInference: li };
    const engine = prepareEngineSharedBase(createEngine(host, cfg));
    try {
      const mark = fake.requests.length;
      await seedAndGetId(engine, "anna", "INSTANCE_SENTINEL the lighthouse keeper logs the tide", "fact");
      const recalled = await engine.recall({ query: "INSTANCE_SENTINEL lighthouse tide", principal: principal("anna"), agent: userAgent, signal: new AbortController().signal });
      const sent = fake.requests.slice(mark).filter(r => r.path === "/v1/embeddings").flatMap(r => r.body.input);
      assert.ok(sent.some(text => text.startsWith("p: ") && text.includes("INSTANCE_SENTINEL")), "capture embedded the passage with the passage prefix");
      assert.ok(sent.some(text => text.startsWith("q: ") && text.includes("lighthouse tide")), "recall embedded the query with the query prefix");
      assert.ok(JSON.stringify(recalled).includes("INSTANCE_SENTINEL"), "the stored memory comes back");
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });

  it("refuses embedding.provider local-inference while the instance does not serve embeddings", TIMEOUT, () => {
    const baseDbPath = freshBaseDbPath("li-off-");
    const { host } = twoWorkspaceHost(makeTempDir("li-off-state-"));
    const cfg = { ...config(baseDbPath), embedding: { provider: "local-inference", instance: { profile: "emb-4" } }, localInference: { embeddingProfiles: [PROFILE] } };
    assert.throws(() => createEngine(host, cfg), /uses\.embeddingTarget must not be off/);
  });

  it("plans a migration to an instance profile: the target provider is the profile's, the probe goes to the instance", TIMEOUT, async () => {
    const fake = fakeEndpoint();
    const baseDbPath = freshBaseDbPath("lit-");
    const { host } = twoWorkspaceHost(makeTempDir("lit-state-"));
    const li = localInference(fake);
    await startInstance(li, fake);
    const mark = fake.requests.length;
    const engine = prepareEngineSharedBase(createEngine(host, { ...config(baseDbPath), localInference: li }, { internals: { embeddings: flatEmbedder() } }));
    try {
      const fingerprint = fingerprintForProfile(normalizeProfile(PROFILE));
      const planned = await engine.admin.reembedding.plan({ id: "migration-instance", target: { fingerprint } });
      assert.ok(planned.confirmation?.token, JSON.stringify(Object.keys(planned)));
      const probes = fake.requests.slice(mark).filter(r => r.path === "/v1/embeddings");
      assert.ok(probes.length >= 1, "the plan probe reached the instance");
      assert.match(probes[0].body.input[0], /^p: PLUR1BUS reembedding-plan provider probe/, "passage prefix of the profile");
      // A fingerprint no profile of this configuration has is refused, never sent to an endpoint.
      const unknown = { ...fingerprint, model: "someone-else/model" };
      await assert.rejects(engine.admin.reembedding.plan({ id: "migration-unknown", target: { fingerprint: unknown } }), /reembedding target profile is unknown/);
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });
});
