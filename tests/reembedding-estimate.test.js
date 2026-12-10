import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { connect } from "@lancedb/lancedb";

import { estimateReembedding, ESTIMATE_PROBE_ROWS } from "../lib/reembedding/estimate.js";
import { createLanceGenerationBackend } from "../lib/reembedding/lance-backend.js";
import { resolveReembeddingTarget } from "../lib/reembedding/targets.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const uuid = (n) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;

describe("reembedding estimate", () => {
  let root;
  let backend;
  let inventory;
  beforeEach(async () => {
    root = makeTempDir("plur1bus-reembedding-estimate-");
    const db = await connect(join(root, "active", "agent-a"));
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: uuid(i + 1), vector: [0.1, 0.2, 0.3, 0.4], text: "x".repeat(400), agentId: "agent-a", status: "active",
    }));
    await db.createTable("memories", rows);
    backend = createLanceGenerationBackend({
      stateRoot: join(root, "state"), activeRoot: join(root, "active"), activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 4, fingerprintId: "embedding:v1:sha256:source" },
    });
    [inventory] = await backend.inventoryActiveGeneration();
    inventory = { ...inventory, fingerprint: resolveReembeddingTarget({ profile: "embeddinggemma-2-768" }).target.fingerprint };
  });
  afterEach(async () => { await backend.close(); rmSync(root, { recursive: true, force: true }); });

  it("measureSourceText reads only the text column and reports sampling", async () => {
    const full = await backend.measureSourceText("agent-a/memories");
    assert.deepStrictEqual(full, { rows: 40, chars: 16000, totalRows: 40, sampled: false });
    const part = await backend.measureSourceText("agent-a/memories", { maxRows: 10, pageSize: 4 });
    assert.equal(part.rows, 10);
    assert.equal(part.sampled, true);
  });

  it("estimates rows, tokens, price and space without a probe and without writing", async () => {
    const target = resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-large", dimensions: 512 }).target;
    let providerCalls = 0;
    const result = await estimateReembedding({
      inventory, target, backend, statDisk: async () => ({ freeBytes: 10 ** 12 }),
      embedProbe: async () => { providerCalls += 1; },
    });
    assert.equal(providerCalls, 0);
    assert.equal(result.totals.rows, 40);
    assert.equal(result.totals.tokens, 4000);
    assert.equal(result.tables[0].scope, "agent-a");
    assert.equal(result.price.estimate, true);
    assert.equal(result.price.amount, Math.round((4000 / 1e6) * 0.13 * 1e4) / 1e4);
    assert.equal(result.price.asOf, "2026-12");
    assert.equal(result.duration, null);
    assert.equal(result.probed, false);
    assert.equal(result.dimensions.shrinks, true);
    assert.ok(result.warnings.some((w) => /quality/.test(w)));
    assert.ok(result.warnings.some((w) => /--probe/.test(w)));
    assert.ok(result.totals.requiredFreeBytes > result.totals.targetBytes);
  });

  it("local targets cost nothing; unknown endpoints have no price", async () => {
    const local = resolveReembeddingTarget({ profile: "embeddinggemma-2-768" }).target;
    assert.equal((await estimateReembedding({ inventory, target: local, backend })).price.amount, 0);
    const own = resolveReembeddingTarget({ provider: "openai-compatible", model: "m", dimensions: 1024, baseUrl: "https://e.example.com/v1", apiKeyEnv: "K" }).target;
    const result = await estimateReembedding({ inventory, target: own, backend });
    assert.equal(result.price.known, false);
    assert.equal(result.dimensions.shrinks, false);
  });

  it("runs the 16-row probe only when asked and derives the duration", async () => {
    const target = resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-small" }).target;
    let seen = 0;
    let clock = 0;
    const result = await estimateReembedding({
      inventory, target, backend, probe: true,
      monotonicNow: () => clock,
      embedProbe: async ({ texts }) => { seen = texts.length; clock += 1600; },
    });
    assert.equal(seen, ESTIMATE_PROBE_ROWS);
    assert.equal(result.duration.probeRows, 16);
    assert.equal(result.duration.rowsPerSec, 10);
    assert.equal(result.duration.estimatedMs, 4000);
    await assert.rejects(estimateReembedding({ inventory, target, backend, probe: true }), /probe is unavailable/);
  });
});
