import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { embeddingFingerprintFromNormalizedConfig } from "../lib/reembedding/runtime-config.js";
import {
  hasNamedTarget,
  listReembeddingTargets,
  resolveReembeddingTarget,
} from "../lib/reembedding/targets.js";

const code = (value) => (error) => error?.code === value;

describe("reembedding targets by name", () => {
  it("lists every local profile and the remote models, and flags the active one", () => {
    const active = resolveReembeddingTarget({ profile: "embeddinggemma-2-512" }).target.fingerprint;
    const { space, targets } = listReembeddingTargets({ activeFingerprint: active });
    assert.equal(space, "text");
    assert.ok(targets.some((entry) => entry.id === "e5-multilingual-384" && entry.kind === "local"));
    assert.ok(targets.some((entry) => entry.id === "openai-text-embedding-3-large" && entry.dimensionPresets.includes(1024)));
    assert.deepStrictEqual(targets.filter((entry) => entry.current).map((entry) => entry.id), ["embeddinggemma-2-512"]);
    const none = listReembeddingTargets();
    assert.equal(none.targets.some((entry) => entry.current), false);
  });

  it("builds the same fingerprint for a local profile as the dashboard path (no fingerprint by hand)", () => {
    const resolved = resolveReembeddingTarget({ profile: "embeddinggemma-2-256" });
    assert.equal(resolved.kind, "local");
    assert.equal(resolved.target.fingerprint.dimensions, 256);
    assert.equal(resolved.target.fingerprint.provider, "local-transformers");
    assert.equal(resolved.target.secretRef, undefined);
    const byModel = resolveReembeddingTarget({ provider: "local-transformers", model: "google/embeddinggemma-2", dimensions: 256 });
    assert.equal(byModel.fingerprintId, resolved.fingerprintId);
  });

  it("resolves an OpenAI model with a dimension and the default key reference", () => {
    const resolved = resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-large", dimensions: "1024" });
    assert.equal(resolved.target.fingerprint.dimensions, 1024);
    assert.deepStrictEqual(resolved.target.secretRef, { source: "env", provider: "default", id: "OPENAI_API_KEY" });
    const profile = resolveReembeddingTarget({ profile: "openai-text-embedding-3-small" });
    assert.equal(profile.target.fingerprint.dimensions, 1536);
    assert.deepStrictEqual(
      resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-small", apiKeyEnv: "MY_KEY" }).target.secretRef,
      { source: "env", provider: "default", id: "MY_KEY" },
    );
    assert.throws(() => resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-large", dimensions: 5000 }), code("target_dimensions_invalid"));
    assert.throws(() => resolveReembeddingTarget({ provider: "openai", model: "text-embedding-ada-002", dimensions: 512 }), code("target_dimensions_invalid"));
  });

  it("requires explicit key variable, dimensions and a policy-conforming URL for an own endpoint", () => {
    const base = { provider: "openai-compatible", model: "bge-m3", dimensions: 1024, baseUrl: "https://embed.example.com/v1", apiKeyEnv: "EMBED_KEY" };
    const ok = resolveReembeddingTarget(base);
    assert.equal(ok.kind, "endpoint");
    assert.equal(ok.target.fingerprint.endpoint, "https://embed.example.com/v1");
    assert.deepStrictEqual(ok.target.secretRef, { source: "env", provider: "default", id: "EMBED_KEY" });
    assert.throws(() => resolveReembeddingTarget({ ...base, apiKeyEnv: undefined }), code("target_api_key_env_required"));
    assert.throws(() => resolveReembeddingTarget({ ...base, dimensions: undefined }), code("target_dimensions_required"));
    assert.throws(() => resolveReembeddingTarget({ ...base, baseUrl: "http://example.com/v1" }), code("endpoint_http_public"));
    assert.throws(() => resolveReembeddingTarget({ ...base, baseUrl: "https://u:p@example.com/v1" }), code("endpoint_credentials"));
    assert.throws(() => resolveReembeddingTarget({ ...base, baseUrl: undefined }), code("target_endpoint_required"));
    const tailnet = resolveReembeddingTarget({ ...base, baseUrl: "http://100.88.1.2:8080/v1" });
    assert.ok(tailnet.warnings.some((warning) => /plain http/.test(warning)));
  });

  it("never sends the OpenAI key to another host and keeps provider and endpoint apart", () => {
    assert.throws(() => resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-small", baseUrl: "https://x.example.com/v1" }), code("target_ambiguous"));
    assert.throws(() => resolveReembeddingTarget({ provider: "local-transformers", model: "google/embeddinggemma-2", baseUrl: "https://x.example.com" }), code("target_ambiguous"));
    assert.throws(() => resolveReembeddingTarget({ provider: "local-transformers", model: "google/embeddinggemma-2", apiKeyEnv: "OPENAI_API_KEY" }), code("target_ambiguous"));
  });

  it("rejects unknown profiles, models, providers and bad environment names", () => {
    assert.throws(() => resolveReembeddingTarget({ profile: "nope" }), code("target_unknown"));
    assert.throws(() => resolveReembeddingTarget({ profile: "embeddinggemma-2-256", model: "x" }), code("target_ambiguous"));
    assert.throws(() => resolveReembeddingTarget({ profile: "embeddinggemma-2-256", dimensions: 512 }), code("target_dimensions_invalid"));
    assert.throws(() => resolveReembeddingTarget({ provider: "local-transformers", model: "someone/unpinned", dimensions: 8 }), code("target_unknown"));
    assert.throws(() => resolveReembeddingTarget({ provider: "cohere", model: "x" }), code("target_provider_unsupported"));
    assert.throws(() => resolveReembeddingTarget({ provider: "openai" }), code("target_model_required"));
    assert.throws(() => resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-small", apiKeyEnv: "a b; rm" }), code("target_api_key_env_invalid"));
  });

  it("warns for a non-commercial local model", () => {
    const resolved = resolveReembeddingTarget({ profile: "jina-v3-multilingual-512" });
    assert.ok(resolved.warnings.some((warning) => /CC-BY-NC/.test(warning)));
  });

  it("detects by-name requests", () => {
    assert.equal(hasNamedTarget({ id: "a", target: {} }), false);
    assert.equal(hasNamedTarget({ id: "a", profile: "x" }), true);
    assert.equal(hasNamedTarget(null), false);
    assert.ok(embeddingFingerprintFromNormalizedConfig);
  });
});
