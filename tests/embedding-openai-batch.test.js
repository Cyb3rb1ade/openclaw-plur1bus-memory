import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OpenAIEmbeddingProvider } from "../lib/providers/embedding-openai.js";

function makeFakeOpenAI(responses) {
  let callIndex = 0;
  return class FakeOpenAI {
    constructor() {}
    get embeddings() {
      return {
        create: async (req) => {
          const response = responses[callIndex++];
          if (response instanceof Error) throw response;
          return response;
        },
      };
    }
  };
}

describe("OpenAIEmbeddingProvider embedBatch", () => {
  it("resolves a structured SecretInput lazily and only once", async () => {
    const calls = [];
    const reference = { source: "store", provider: "lab", id: "PLUR1BUS_EMBEDDING_KEY" };
    const provider = new OpenAIEmbeddingProvider({
      model: "text-embedding-3-small",
      dimensions: 3,
      apiKey: reference,
      credentialResolver: async (params) => {
        calls.push(params);
        return "resolved-provider-secret";
      },
    });
    provider._client = {
      embeddings: {
        create: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
      },
    };

    await provider.embed("first");
    await provider.embed("second");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].value, reference);
    assert.equal(calls[0].path, "plugins.entries.memory-lancedb-namespaced.config.embedding.apiKey");
    assert.equal(provider._resolvedApiKey, "resolved-provider-secret");
  });

  it("resolves apiKeyEnv before embedding", async () => {
    const previous = process.env._PLUR1BUS_EMBEDDING_TEST_KEY;
    process.env._PLUR1BUS_EMBEDDING_TEST_KEY = "env-test-key";
    try {
      const provider = new OpenAIEmbeddingProvider({
        model: "text-embedding-3-small",
        dimensions: 3,
        apiKeyEnv: "_PLUR1BUS_EMBEDDING_TEST_KEY",
      });
      provider._client = {
        embeddings: {
          create: async () => ({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
        },
      };

      const vector = await provider.embed("env key");
      assert.deepStrictEqual(vector, [0.1, 0.2, 0.3]);
    } finally {
      if (previous === undefined) {
        delete process.env._PLUR1BUS_EMBEDDING_TEST_KEY;
      } else {
        process.env._PLUR1BUS_EMBEDDING_TEST_KEY = previous;
      }
    }
  });

  it("calls client.embeddings.create with input: string[]", async () => {
    const captured = [];
    const provider = new OpenAIEmbeddingProvider({ model: "text-embedding-3-small", dimensions: 3, apiKey: "test-key" });
    provider._client = {
      embeddings: {
        create: async (req) => {
          captured.push(req);
          return {
            data: [
              { embedding: [0.1, 0.2, 0.3] },
              { embedding: [0.4, 0.5, 0.6] },
            ],
          };
        },
      },
    };

    const vectors = await provider.embedBatch(["hello", "world"]);
    assert.strictEqual(captured.length, 1);
    assert.deepStrictEqual(captured[0].input, ["hello", "world"]);
    assert.strictEqual(vectors.length, 2);
    assert.deepStrictEqual(vectors[0], [0.1, 0.2, 0.3]);
    assert.deepStrictEqual(vectors[1], [0.4, 0.5, 0.6]);
  });

  it("does not send the v3-only dimensions parameter to a fixed-width legacy model", () => {
    const provider = new OpenAIEmbeddingProvider({
      model: "text-embedding-ada-002",
      dimensions: 1536,
      apiKey: "test-key",
    });
    assert.deepStrictEqual(provider._buildRequest("text-embedding-ada-002", "legacy"), {
      model: "text-embedding-ada-002",
      input: "legacy",
      encoding_format: "float",
    });
  });

  it("embed(text) remains compatible and returns a single vector", async () => {
    const provider = new OpenAIEmbeddingProvider({ model: "text-embedding-3-small", dimensions: 3, apiKey: "test-key" });
    provider._client = {
      embeddings: {
        create: async (req) => {
          assert.deepStrictEqual(req.input, ["single text"]);
          return { data: [{ embedding: [0.7, 0.8, 0.9] }] };
        },
      },
    };

    const vector = await provider.embed("single text");
    assert.deepStrictEqual(vector, [0.7, 0.8, 0.9]);
  });

  it("rejects the first provider response when it violates the configured dimensions", async () => {
    const provider = new OpenAIEmbeddingProvider({
      model: "text-embedding-3-small",
      dimensions: 3,
      apiKey: "test-key",
      embeddingCacheEnabled: false,
    });
    provider._client = {
      embeddings: {
        create: async () => ({ data: [{ embedding: [0.1, 0.2] }] }),
      },
    };

    await assert.rejects(
      provider.embedBatch(["wrong dimensions"], 0),
      /Embedding-Dimension-Mismatch: erwartet 3, bekam 2/,
    );
    assert.equal(provider._detectedDim, null);
  });

  it("falls back to individual embeddings when batch fails", async () => {
    const provider = new OpenAIEmbeddingProvider({ model: "text-embedding-3-small", dimensions: 3, apiKey: "test-key" });
    let calls = 0;
    provider._client = {
      embeddings: {
        create: async (req) => {
          calls++;
          if (Array.isArray(req.input)) {
            throw new Error("batch not supported");
          }
          return { data: [{ embedding: [0.1, 0.2, 0.3] }] };
        },
      },
    };
    provider._detectedDim = 3;

    const vectors = await provider.embedBatch(["a", "b"], 0);
    assert.strictEqual(calls, 3, "batch + 2 individual calls");
    assert.strictEqual(vectors.length, 2);
    assert.deepStrictEqual(vectors[0], [0.1, 0.2, 0.3]);
    assert.deepStrictEqual(vectors[1], [0.1, 0.2, 0.3]);
  });

  it("returns empty array for empty input", async () => {
    const provider = new OpenAIEmbeddingProvider({ model: "text-embedding-3-small", dimensions: 3, apiKey: "test-key" });
    const vectors = await provider.embedBatch([]);
    assert.deepStrictEqual(vectors, []);
  });

  it("uses cached vectors and skips API call for all cached", async () => {
    const provider = new OpenAIEmbeddingProvider({ model: "text-embedding-3-small", dimensions: 3, apiKey: "test-key" });
    let calls = 0;
    provider._client = {
      embeddings: {
        create: async () => {
          calls++;
          return { data: [{ embedding: [0.1, 0.2, 0.3] }] };
        },
      },
    };

    await provider.embed("cached text");
    assert.strictEqual(calls, 1);
    const vectors = await provider.embedBatch(["cached text"]);
    assert.strictEqual(calls, 1, "no additional API call for cached text");
    assert.strictEqual(vectors.length, 1);
  });

  it("one caller's abort does not cancel a concurrent caller sharing the coalesced cache request (PR-05 fix round 1)", async () => {
    const provider = new OpenAIEmbeddingProvider({ model: "text-embedding-3-small", dimensions: 3, apiKey: "test-key" });
    let calls = 0;
    let resolveCreate;
    const createGate = new Promise((resolve) => { resolveCreate = resolve; });
    provider._client = {
      embeddings: {
        create: async () => {
          calls++;
          await createGate;
          return { data: [{ embedding: [0.1, 0.2, 0.3] }] };
        },
      },
    };

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const first = provider.embedBatch(["shared text"], 3, { signal: controllerA.signal });
    const second = provider.embedBatch(["shared text"], 3, { signal: controllerB.signal });
    await new Promise((resolve) => setImmediate(resolve));
    controllerA.abort();
    await assert.rejects(first, (error) => error.name === "AbortError");

    resolveCreate();
    const secondResult = await second;
    assert.deepStrictEqual(secondResult, [[0.1, 0.2, 0.3]]);
    assert.strictEqual(calls, 1, "the coalesced request must be made exactly once for both callers");
  });
});

it("respects indexed provider results and keeps the cache aligned", async () => {
  const provider = new OpenAIEmbeddingProvider({ model: "text-embedding-3-small", dimensions: 2, apiKey: "test" });
  provider._client = { embeddings: { create: async () => ({
    data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }],
  }) } };
  assert.deepEqual(await provider.embedBatch(["first", "second"]), [[1, 0], [0, 1]]);
  assert.deepEqual(await provider.embed("first"), [1, 0]);
  for (const data of [
    [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }],
    [{ index: 1, embedding: [1, 0] }, { embedding: [0, 1] }],
    [{ index: 0, embedding: [1, null] }, { index: 1, embedding: [0, 1] }],
    [],
  ]) {
    provider._client.embeddings.create = async () => ({ data });
    await assert.rejects(provider.embedBatch(["x", "y"], 0), /index|payload|count mismatch/);
  }
  await provider.shutdown();
});

it("uses the separately configured backup after primary failure and refuses model changes", async () => {
  const keys = [];
  const cfg = {
    model: "text-embedding-3-small", dimensions: 2, apiKey: "primary",
    credentialResolver: async ({ value, path }) => { keys.push([value, path]); return value; },
    fallback: { apiKey: "backup", baseUrl: "https://backup.example/v1" },
  };
  const provider = new OpenAIEmbeddingProvider(cfg);
  provider._client = { embeddings: { create: async () => { throw new Error("offline"); } } };
  provider._fallback._client = { embeddings: { create: async req => {
    assert.equal(req.model, cfg.model);
    assert.equal(req.dimensions, 2);
    return { data: [{ embedding: [1, 0] }] };
  } } };
  assert.deepEqual(await provider.embedBatch(["fixture"], 0), [[1, 0]]);
  assert.deepEqual(keys.map(([value]) => value), ["primary", "backup"]);
  assert.match(keys[1][1], /embedding\.fallback\.apiKey$/);
  await provider.shutdown();
  const incompatible = new OpenAIEmbeddingProvider({ ...cfg, fallback: { ...cfg.fallback, model: "other" } });
  incompatible._client = { embeddings: { create: async () => { throw new Error("offline"); } } };
  await assert.rejects(incompatible.embedBatch(["fixture"], 0), /offline/);
  await incompatible.shutdown();
});

describe("N54 provider answers", () => {
  const provider = data => {
    const instance = new OpenAIEmbeddingProvider({ model: "text-embedding-3-small", dimensions: 2, apiKey: "test" });
    instance._client = { embeddings: { create: async () => ({ data }) } };
    return instance;
  };

  it("N54-D-1 a dropped or null index stands for the list position", async () => {
    assert.deepEqual(await provider([{ embedding: [1, 0] }, { index: 1, embedding: [0, 1] }]).embedBatch(["a", "b"]), [[1, 0], [0, 1]]);
    assert.deepEqual(await provider([{ index: null, embedding: [1, 0] }, { index: null, embedding: [0, 1] }]).embedBatch(["a", "b"]), [[1, 0], [0, 1]]);
    await assert.rejects(provider([{ index: 1, embedding: [1, 0] }, { embedding: [0, 1] }]).embedBatch(["a", "b"]));
  });

  it("N54-D-5 a failing backup does not hide why the primary access failed", async () => {
    const instance = new OpenAIEmbeddingProvider({
      model: "text-embedding-3-small", dimensions: 2, apiKey: "test", fallback: { apiKey: "backup", baseUrl: "https://backup.example/v1" },
    });
    const primary = Object.assign(new Error("primary quota"), { status: 429 });
    const backup = Object.assign(new Error("backup key"), { status: 401 });
    instance._client = { embeddings: { create: async () => { throw primary; } } };
    instance._fallback._client = { embeddings: { create: async () => { throw backup; } } };
    await assert.rejects(instance.embedBatch(["a"]), error => error === primary && error.cause === backup);
  });
});
