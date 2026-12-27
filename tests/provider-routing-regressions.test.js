import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpenClawMemoryEmbeddingProviderAdapters } from "../lib/providers/openclaw-memory-embedding-adapters.js";
import { IpcScopedEmbeddingProvider, ReloadSafeIpcScopedEmbeddingProvider } from "../lib/providers/scoped-embedding-ipc.js";

function remote() {
  const adapters = createOpenClawMemoryEmbeddingProviderAdapters({
    embedding: { baseUrl: "https://example.test", apiKey: "test", dimensions: 2 },
  });
  return adapters.find(adapter => adapter.id === "plur1bus-openai-compatible").create({ model: "fixed-width" });
}

test("fixed-width adapters omit dimensions and order indexed rows without coercion", async t => {
  const { provider } = await remote();
  const data = [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    assert.equal(Object.hasOwn(JSON.parse(body), "dimensions"), false);
    return { ok: true, json: async () => ({ data }) };
  });
  assert.deepEqual(await provider.embedBatch(["a", "b"]), [[1, 0], [0, 1]]);
  data[0].embedding[0] = null;
  await assert.rejects(provider.embedBatch(["a", "b"]), /invalid embedding payload/);
});

test("adapter deadline covers an unresponsive body after successful headers", async t => {
  const { provider } = await remote();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  let signal;
  t.mock.method(globalThis, "fetch", async (_, init) => {
    signal = init.signal;
    return { ok: true, json() { started.resolve(); return new Promise(() => {}); } };
  });
  const read = provider.embed("fixture");
  await started.promise;
  t.mock.timers.tick(60_000);
  assert.equal(signal.aborted, true);
  await assert.rejects(read, /timed out/);
});

test("a scoped Gemma adapter cannot label owner vectors with another dtype", async () => {
  const [adapter] = createOpenClawMemoryEmbeddingProviderAdapters({ embedding: { local: { dtype: "q8" } } }, {
    scopedEmbeddingIpc: { stateRoot: "unused", fingerprintId: "embedding:v1:sha256:" + "1".repeat(64) },
  });
  await assert.rejects(adapter.create({ local: { dtype: "q4" } }), /dtype does not match/);
});

test("one scoped operation splits by count, characters and encoded frame bytes in input order", async () => {
  const provider = Object.create(IpcScopedEmbeddingProvider.prototype);
  const chunks = [];
  provider.dim = 2;
  provider.model = "fixture";
  provider.fingerprintId = "embedding:v1:sha256:" + "1".repeat(64);
  provider._request = async (operation, texts, options) => {
    assert.equal(operation, "batch");
    assert.equal(options.persist, false);
    assert.ok(texts.length <= 64);
    assert.ok(texts.join("").length <= 120_000);
    assert.ok(Buffer.byteLength(JSON.stringify(texts)) < 256 * 1024);
    chunks.push(texts);
    return texts.map(text => [text.length, text.charCodeAt(0)]);
  };
  const input = [...Array.from({ length: 65 }, (_, i) => String(i)),
    "a".repeat(60000), "b".repeat(60000), "雲".repeat(50000), "霧".repeat(50000)];
  const output = await provider.embedBatch(input, 3, { persist: false });
  assert.deepEqual(chunks.flat(), input);
  assert.deepEqual(output, input.map(text => [text.length, text.charCodeAt(0)]));
});

test("the scoped facade preserves third-argument cancellation and memory-only options", async () => {
  const facade = Object.create(ReloadSafeIpcScopedEmbeddingProvider.prototype);
  const provider = Object.create(IpcScopedEmbeddingProvider.prototype);
  const controller = new AbortController();
  const started = Promise.withResolvers();
  provider.dim = 2;
  provider._request = async (_, texts, options) => {
    assert.equal(options.persist, false);
    started.resolve();
    return new Promise(() => {});
  };
  facade._dispatch = (method, args) => provider[method](...args);
  const work = facade.embedBatch(["x"], 8, { signal: controller.signal, persist: false });
  await started.promise;
  controller.abort();
  await assert.rejects(work, { name: "AbortError" });
});

test("N54-D-2 an explicit width reaches the endpoint, except for the fixed ada-002", async t => {
  const adapter = createOpenClawMemoryEmbeddingProviderAdapters({ embedding: { baseUrl: "https://example.test", apiKey: "test" } })
    .find(entry => entry.id === "plur1bus-openai-compatible");
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    sent.push(JSON.parse(body).dimensions);
    return { ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) };
  });
  for (const options of [{ model: "qwen3-embedding", dimensions: 2 }, { model: "qwen3-embedding", outputDimensionality: 2 },
    { model: "text-embedding-ada-002", dimensions: 2 }]) {
    await (await adapter.create(options)).provider.embed("fixture");
  }
  assert.deepEqual(sent, [2, 2, undefined]);
});
