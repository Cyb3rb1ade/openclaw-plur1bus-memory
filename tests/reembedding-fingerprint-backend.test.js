import { test } from "node:test";
import assert from "node:assert/strict";
import { embeddingFingerprintId, normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { embeddingIdentity, identityId } from "../lib/providers/embedding-identity.js";

const SHA = "b".repeat(64);

// Golden values computed with the fingerprint and identity modules of 7.26.2 (before the optional `backend` field).
test("existing fingerprint ids are bit-identical without a backend", () => {
  const ids = [
    [{ provider: "openai", model: "text-embedding-3-large", dimensions: 3072 }, [], "embedding:v1:sha256:a293d504f4997a1f1409b3d4f5b86e6e179f9956ba9774667bd9f9056f1130e9"],
    [{ provider: "openai-compatible", model: "m", revision: "r1", dimensions: 1024, endpoint: "https://x.example/v1", queryPrefix: "q", passagePrefix: "p", pooling: "mean", normalization: "l2", dtype: "q8", tokenCap: 512, prefixScheme: "s" },
      [{ path: "model.onnx", sha256: SHA }], "embedding:v1:sha256:ce00a6139c6594402d740755ca37a5281954e5fbdeba336b08898c11dbe5c08e"],
    [{ provider: "local-transformers", model: "google/embeddinggemma-2", dimensions: 768, normalize: true }, [{ path: "a", sha256: SHA }],
      "embedding:v1:sha256:55b4ea82c3b3a701ab83334a87eee636ff783f1767c010689692bb0974542ce1"],
  ];
  for (const [config, artifacts, expected] of ids) {
    const fingerprint = normalizeEmbeddingFingerprint(config, artifacts);
    assert.equal(Object.hasOwn(fingerprint, "backend"), false);
    assert.equal(embeddingFingerprintId(fingerprint), expected);
  }
});

test("existing identity ids are bit-identical without a backend", () => {
  assert.equal(identityId({ provider: "openai", model: "m", dimensions: 3 }), "5a5a09558ab9d869fb599c299be10192af78a864067c4dfd90e3c35a5a6ebcc8");
  assert.equal(identityId({ provider: "local-transformers", model: "g", dimensions: 768, revision: "r", normalize: true, queryPrefix: "q", passagePrefix: "p", pooling: "mean", tokenCap: 512, artifacts: [{ path: "a", sha256: SHA }] }),
    "38078f42d9ac8b09ebbbe641e486a8fd28a8d3f162255bc3279f171d998e85d6");
  assert.equal(Object.hasOwn(embeddingIdentity({ provider: "openai", model: "m", dimensions: 3 }), "backend"), false);
});

test("backend is an optional field that changes the fingerprint id and the identity id when set", () => {
  const base = { provider: "local-inference", model: "m", dimensions: 4, revision: "r" };
  const plain = normalizeEmbeddingFingerprint(base, []);
  const withBackend = normalizeEmbeddingFingerprint({ ...base, backend: "llama-server" }, []);
  assert.equal(withBackend.backend, "llama-server");
  assert.notEqual(embeddingFingerprintId(plain), embeddingFingerprintId(withBackend));
  assert.equal(embeddingFingerprintId(withBackend), embeddingFingerprintId(normalizeEmbeddingFingerprint({ ...base, backend: "llama-server" }, [])));
  assert.throws(() => normalizeEmbeddingFingerprint({ ...base, backend: "" }, []), /invalid embedding fingerprint backend/);
  // A record that carries backend is accepted by the id function (RECORD_FIELDS).
  assert.match(embeddingFingerprintId(withBackend), /^embedding:v1:sha256:[a-f0-9]{64}$/);
  const identity = { provider: "p", model: "m", dimensions: 4 };
  assert.notEqual(identityId(identity), identityId({ ...identity, backend: "llama-server" }));
  assert.equal(embeddingIdentity({ ...identity, backend: "llama-server" }).backend, "llama-server");
  assert.throws(() => identityId({ ...identity, backend: 5 }), /invalid embedding identity backend/);
});
