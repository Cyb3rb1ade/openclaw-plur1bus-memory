// 7.27.0 (F5): embedding.provider "local-inference" is rejected clearly where it cannot work (maintenance scripts,
// embedding.routes), and the re-embedding estimate shows no API cost for instance targets.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { assertNoLocalInferenceRoutes, assertScriptEmbeddingSupported, normalizeEmbeddingConfig } from "../lib/providers/config-normalize.js";
import { estimateReembedding } from "../lib/reembedding/estimate.js";
import { defaultCreateEmbedder } from "../scripts/reembed-clean.mjs";
import { runCli as promotedCli } from "../scripts/embed-promoted-memories.mjs";
import { loadPluginModules, createEmbeddings } from "../scripts/auto-capture-lancedb.mjs";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LI = { provider: "local-inference", instance: { profile: "emb-4" } };
const MESSAGE = /local-inference.*plur1bus-reembedding/s;

describe("maintenance scripts reject local-inference", () => {
  it("the shared check names provider, reason and the alternative", () => {
    assert.throws(() => assertScriptEmbeddingSupported(LI, "x-script"), MESSAGE);
    assert.throws(() => assertScriptEmbeddingSupported(LI, "x-script"), /x-script/);
    assert.doesNotThrow(() => assertScriptEmbeddingSupported({ provider: "openai" }, "x"));
    assert.doesNotThrow(() => assertScriptEmbeddingSupported(undefined, "x"));
  });

  it("reembed-clean refuses before building a provider", async () => {
    await assert.rejects(defaultCreateEmbedder({ embedding: LI }, {}), MESSAGE);
  });

  it("embed-promoted-memories --apply exits 1 with the message and writes nothing", async () => {
    const home = makeTempDir("plur1bus-f5-promoted-");
    const workspace = join(home, "workspace");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "MEMORY.md"), "<!-- openclaw-memory-promotion:m -->\n- Text\n");
    let err = "";
    let dbOpened = false;
    const code = await promotedCli(["--apply"], {
      openclawHome: home,
      loadConfig: async () => ({ agents: { list: [{ id: "main", workspace }] }, plugins: { entries: { "memory-lancedb-namespaced": { config: { embedding: LI } } } } }),
      createMemoryDb: () => { dbOpened = true; return {}; },
      stdout: { write() {} },
      stderr: { write: (c) => { err += c; } },
    });
    assert.equal(code, 1);
    assert.match(err, MESSAGE);
    assert.equal(dbOpened, false);
  });

  it("auto-capture-lancedb refuses in createEmbeddings", async () => {
    const modules = await loadPluginModules(ROOT);
    assert.throws(() => createEmbeddings(modules, { embedding: LI }), MESSAGE);
  });

  it("reindex-provider exits 1 with the message", () => {
    const home = makeTempDir("plur1bus-f5-reindex-");
    mkdirSync(join(home, ".openclaw"), { recursive: true });
    writeFileSync(join(home, ".openclaw", "openclaw.json"), JSON.stringify({
      plugins: { entries: { "memory-lancedb-namespaced": { config: { embedding: LI } } } },
    }));
    const result = spawnSyncBounded(process.execPath, [join(ROOT, "scripts", "reindex-provider.mjs"), "--from", "a", "--to", "b"], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, MESSAGE);
  });
});

describe("embedding.routes reject local-inference", () => {
  it("names the path of the offending route (identity and provider block)", () => {
    const ok = { identity: { provider: "openai" } };
    assert.throws(() => assertNoLocalInferenceRoutes([ok, { identity: { provider: "local-inference" } }]), /embedding\.routes\[1\]\.identity\.provider/);
    assert.throws(() => assertNoLocalInferenceRoutes([{ identity: { provider: "openai" }, provider: { provider: "local-inference" } }]), /embedding\.routes\[0\]\.provider\.provider/);
    assert.doesNotThrow(() => assertNoLocalInferenceRoutes([ok]));
    assert.doesNotThrow(() => assertNoLocalInferenceRoutes(undefined));
  });

  it("normalizeEmbeddingConfig rejects it up front, for every provider", () => {
    const routes = [{ identity: { provider: "local-inference" } }];
    assert.throws(() => normalizeEmbeddingConfig({ provider: "openai", routes }), /embedding\.routes\[0\]\.identity\.provider/);
    assert.throws(() => normalizeEmbeddingConfig({ provider: "local-transformers", routes }), /embedding\.routes\[0\]/);
  });

  it("the config schema forbids it in a route identity", () => {
    const schema = JSON.parse(readFileSync(join(ROOT, "engine/config/engine-config.schema.json"), "utf8"));
    const provider = schema.properties.embedding.properties.routes.items.properties.identity.properties.provider;
    assert.deepEqual(provider.not, { const: "local-inference" });
  });
});

describe("estimate for instance targets", () => {
  it("reports no API cost and keeps the other fields", async () => {
    const fingerprint = { provider: "local-inference", model: "emb-model", dimensions: 4 };
    const backend = { measureSourceText: async () => ({ rows: 2, chars: 800, totalRows: 2, sampled: false }) };
    const inventory = { fingerprint: { provider: "openai", model: "text-embedding-3-small", dimensions: 8 }, tables: [{ tableId: "a/memories", rowCount: 2, estimatedBytes: 1000 }] };
    const result = await estimateReembedding({ inventory, target: { fingerprint }, backend });
    assert.equal(result.price.known, true);
    assert.equal(result.price.amount, 0);
    assert.match(result.price.note, /keine API-Kosten \(eigene Instanz\)/);
    assert.equal(result.totals.tokens, 200);
    assert.ok(result.warnings.some((w) => /--probe/.test(w)));
  });
});
