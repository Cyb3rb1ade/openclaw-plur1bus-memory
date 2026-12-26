import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyLegacyProviderDefaults,
  rememberLocalDefaults,
  hasExistingLanceMemoryData,
  hasExistingLanceMemoryTables,
} from "../lib/providers/legacy-provider-migration.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("legacy provider migration", () => {
  it("treats missing and table-free LanceDB roots as switchable", () => {
    const root = makeTempDir("plur1bus-provider-empty-");
    mkdirSync(join(root, "main"), { recursive: true });

    assert.equal(hasExistingLanceMemoryTables(join(root, "missing")), false);
    assert.equal(hasExistingLanceMemoryTables(root), false);
  });

  it("detects existing memory tables without opening LanceDB", () => {
    const root = makeTempDir("plur1bus-provider-table-");
    mkdirSync(join(root, "main", "memories.lance"), { recursive: true });

    assert.equal(hasExistingLanceMemoryTables(root), true);
    assert.equal(hasExistingLanceMemoryData(root), false);
  });

  it("detects existing LanceDB data fragments without opening LanceDB", () => {
    const root = makeTempDir("plur1bus-provider-data-");
    mkdirSync(join(root, "main", "memories.lance", "data"), { recursive: true });
    mkdirSync(join(root, "main", "memories.lance", "_versions"), { recursive: true });
    const dataFile = join(root, "main", "memories.lance", "data", "fragment.lance");
    writeFileSync(dataFile, "fragment");

    assert.equal(hasExistingLanceMemoryTables(root), true);
    assert.equal(hasExistingLanceMemoryData(root), true);
  });

  it("treats empty LanceDB table directories as switchable", () => {
    const root = makeTempDir("plur1bus-provider-empty-table-");
    mkdirSync(join(root, "main", "memories.lance"), { recursive: true });

    const result = applyLegacyProviderDefaults(
      {
        embedding: {},
        reranker: { provider: "disabled", enabled: false },
      },
      { baseDbPath: root }
    );

    assert.equal(result.changed, true);
    assert.equal(result.config.embedding.provider, "local-transformers");
    assert.equal(result.config.reranker.provider, "disabled");
    assert.equal(result.config.reranker.enabled, false);
  });

  it("treats PLUR1BUS schema-seed-only LanceDB tables as switchable", async () => {
    const lancedb = await import("@lancedb/lancedb");
    const root = makeTempDir("plur1bus-provider-schema-only-");
    const db = await lancedb.connect(join(root, "main"));
    const table = await db.createTable("memories", [
      { id: "__schema__", text: "", vector: [0, 0, 0], importance: 0 },
    ], { mode: "overwrite" });
    await table.delete('id = "__schema__"');

    const result = applyLegacyProviderDefaults(
      {
        embedding: {},
        reranker: { provider: "disabled", enabled: false },
      },
      { baseDbPath: root }
    );

    assert.equal(await table.countRows(), 0);
    assert.equal(result.changed, true);
    assert.equal(result.config.embedding.provider, "local-transformers");
    assert.equal(result.config.reranker.provider, "disabled");
    assert.equal(result.config.reranker.enabled, false);
  });

  it("does not switch a one-fragment real LanceDB table with a later delete transaction", async () => {
    const lancedb = await import("@lancedb/lancedb");
    const root = makeTempDir("plur1bus-provider-one-fragment-real-");
    const db = await lancedb.connect(join(root, "main"));
    const table = await db.createTable("memories", [
      { id: "real-1", text: "real memory", vector: [0.1, 0.2, 0.3], importance: 1 },
    ], { mode: "overwrite" });
    await table.delete('id = "missing"');
    const existing = {
      embedding: { provider: "openai", model: "text-embedding-3-small", dimensions: 1536 },
      reranker: { provider: "disabled", enabled: false },
    };

    const result = applyLegacyProviderDefaults(existing, { baseDbPath: root });

    assert.equal(await table.countRows(), 1);
    assert.equal(result.changed, false);
    assert.deepEqual(result.config, existing);
  });

  it("moves a missing embedding locally without overriding an explicit reranker opt-out", () => {
    const root = makeTempDir("plur1bus-provider-legacy-");
    const result = applyLegacyProviderDefaults(
      {
        reranker: { enabled: false },
      },
      { baseDbPath: root }
    );

    assert.equal(result.changed, true);
    assert.equal(result.config.embedding.provider, "local-transformers");
    // The default of a store created now is the pinned EmbeddingGemma 2 (it was E5 before); see embeddinggemma2-defaults-and-migration.test.js.
    assert.equal(result.config.embedding.local.model, "google/embeddinggemma-2");
    assert.equal(result.config.embedding.local.dimensions, 768);
    assert.equal(result.config.reranker.enabled, false);
    assert.equal(Object.hasOwn(result.config.reranker, "provider"), false);
    assert.deepEqual(result.migrations, ["embedding"]);
  });

  it("does not switch providers once a memory table has data", () => {
    const root = makeTempDir("plur1bus-provider-locked-");
    mkdirSync(join(root, "main", "memories.lance", "data"), { recursive: true });
    writeFileSync(join(root, "main", "memories.lance", "data", "fragment.lance"), "fragment");
    const existing = {
      embedding: { provider: "openai", model: "text-embedding-3-small", dimensions: 1536 },
      reranker: { provider: "disabled", enabled: false },
    };

    const result = applyLegacyProviderDefaults(existing, { baseDbPath: root });

    assert.equal(result.changed, false);
    assert.deepEqual(result.config, existing);
  });

  it("preserves explicit remote provider credentials on empty installs", () => {
    const root = makeTempDir("plur1bus-provider-explicit-");
    const existing = {
      embedding: { provider: "openai", apiKeyEnv: "OPENAI_API_KEY", model: "text-embedding-3-large", dimensions: 3072 },
      reranker: { provider: "cohere", apiKeyEnv: "COHERE_API_KEY", enabled: true },
    };

    const result = applyLegacyProviderDefaults(existing, { baseDbPath: root });

    assert.equal(result.changed, false);
    assert.deepEqual(result.config, existing);
  });

  it("preserves explicit OpenAI embedding providers without inline credentials", () => {
    for (const embedding of [
      {
        provider: "openai",
        model: "custom-openai-embed",
        dimensions: 2048,
        embeddingCacheEnabled: false,
        embeddingCacheMaxEntries: 17,
      },
      {
        provider: "openai-compatible",
        model: "custom-compatible-embed",
        dimensions: 3072,
        baseUrl: "https://embedding.example.test/v1",
        enabled: true,
        embeddingCachePersist: true,
      },
    ]) {
      const root = makeTempDir("plur1bus-provider-explicit-embedding-");
      const existing = {
        embedding,
        reranker: { provider: "disabled", enabled: false },
      };
      const before = structuredClone(existing);

      const result = applyLegacyProviderDefaults(existing, { baseDbPath: root });

      assert.equal(result.changed, false);
      assert.deepEqual(result.migrations, []);
      assert.deepEqual(result.config, before);
      assert.deepEqual(existing, before);
    }
  });

  it("preserves explicit Cohere reranker selection without inline credentials", () => {
    const root = makeTempDir("plur1bus-provider-explicit-cohere-");
    const previousKey = process.env.COHERE_API_KEY;
    process.env.COHERE_API_KEY = "resolved-later";
    const existing = {
      embedding: { provider: "local-transformers", model: "custom-local" },
      reranker: {
        provider: "cohere",
        enabled: true,
        model: "custom-rerank",
        timeoutMs: 4321,
        candidates: 37,
        fallbackOnError: false,
      },
    };
    try {
      const result = applyLegacyProviderDefaults(existing, { baseDbPath: root });

      assert.equal(result.changed, false);
      assert.deepEqual(result.migrations, []);
      assert.deepEqual(result.config, existing);
    } finally {
      if (previousKey === undefined) delete process.env.COHERE_API_KEY;
      else process.env.COHERE_API_KEY = previousKey;
    }
  });

  it("preserves an explicit disabled reranker provider", () => {
    const root = makeTempDir("plur1bus-provider-explicit-disabled-");
    const existing = {
      embedding: { provider: "local-transformers" },
      reranker: { provider: "disabled", timeoutMs: 3210 },
    };

    const result = applyLegacyProviderDefaults(existing, { baseDbPath: root });

    assert.equal(result.changed, false);
    assert.deepEqual(result.migrations, []);
    assert.deepEqual(result.config, existing);
  });

  it("synthesizes both local providers when provider selection is absent", () => {
    const root = makeTempDir("plur1bus-provider-absent-");

    const result = applyLegacyProviderDefaults({}, { baseDbPath: root });

    assert.equal(result.changed, true);
    assert.deepEqual(result.migrations, ["embedding", "reranker"]);
    assert.equal(result.config.embedding.provider, "local-transformers");
    assert.equal(result.config.reranker.provider, "local-transformers");
  });
});

it("retains implicit fresh defaults after the first memory and honors a later explicit choice", () => {
  const baseDbPath = makeTempDir("implicit-model-");
  const opts = { baseDbPath };
  // An earlier setup may already have selected only the local reranker.
  rememberLocalDefaults(baseDbPath, applyLegacyProviderDefaults({ embedding: { provider: "openai" } }, opts));
  const initial = applyLegacyProviderDefaults({}, opts);
  rememberLocalDefaults(baseDbPath, initial);
  const dir = join(baseDbPath, "main", "memories.lance", "data");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "part.lance"), "memory data");
  assert.ok(hasExistingLanceMemoryData(baseDbPath));
  assert.deepEqual(applyLegacyProviderDefaults({}, opts).config, initial.config);
  const embedding = { provider: "openai", model: "text-embedding-3-small" };
  assert.deepEqual(applyLegacyProviderDefaults({ embedding }, opts).config.embedding, embedding);
});

it("N54-D-6 an explicit choice before the first memory voids the recorded default", () => {
  const baseDbPath = makeTempDir("implicit-void-");
  const opts = { baseDbPath };
  rememberLocalDefaults(baseDbPath, applyLegacyProviderDefaults({}, opts));
  const embedding = { model: "text-embedding-3-small", apiKeyEnv: "OPENAI_API_KEY", dimensions: 1536 };
  rememberLocalDefaults(baseDbPath, applyLegacyProviderDefaults({ embedding: { ...embedding, provider: "openai" } }, opts));
  const dir = join(baseDbPath, "main", "memories.lance", "data");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "part.lance"), "memory data");
  assert.deepEqual(applyLegacyProviderDefaults({ embedding }, opts).config.embedding, embedding);
});
