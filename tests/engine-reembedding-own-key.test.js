/**
 * 7.27.0: a hand-written plan for an own address gets no default key. Every provider a target creates passes one
 * check: an openai-compatible fingerprint with an endpoint needs its own secretRef, and a key that belongs to another
 * address (OPENAI_API_KEY and friends) is refused, like the named targets of targets.js.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createEngine } from "../engine/create-engine.js";
import { ENGINE_INTERNALS } from "../engine/internals.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { config, flatEmbedder, freshBaseDbPath, seedAndGetId, twoWorkspaceHost } from "./helpers/shared-workspace-engine.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ENDPOINT = "https://embed.example.com/v1";
const fingerprint = () => normalizeEmbeddingFingerprint({ provider: "openai-compatible", model: "embed-1", dimensions: 4, endpoint: ENDPOINT }, []);
const stub = () => ({ embed: async () => [1, 0, 0, 0], embedPassage: async () => [1, 0, 0, 0], embedBatch: async (texts) => texts.map(() => [1, 0, 0, 0]), shutdown: async () => {} });

describe("own-address target keys (7.27.0)", () => {
  it("refuses a hand-written plan without secretRef or with a foreign key, accepts the named one", async () => {
    const { host } = twoWorkspaceHost(makeTempDir("rk-state-"));
    const engine = prepareEngineSharedBase(createEngine(host, config(freshBaseDbPath("rk-")), {
      internals: { embeddings: flatEmbedder(), reembeddingTargetProvider: stub },
    }));
    try {
      await seedAndGetId(engine, "anna", "OWNKEY_SENTINEL a fact about the harbour master", "fact");
      const internals = engine[ENGINE_INTERNALS];
      internals.reembeddingEgress.acknowledge(ENDPOINT);
      let n = 0;
      const preview = (secretRef) => engine.admin.reembedding.plan({
        id: `own-key-${(n += 1)}`,
        target: { fingerprint: fingerprint(), ...(secretRef ? { secretRef } : {}) },
      });
      await assert.rejects(preview(), /own secretRef/);
      await assert.rejects(preview({ source: "env", provider: "default", id: "OPENAI_API_KEY" }), /belongs to another address/);
      await assert.rejects(preview({ source: "env", provider: "default", id: "cohere_api_key" }), /belongs to another address/);
      await assert.doesNotReject(preview({ source: "env", provider: "default", id: "OWN_EMBED_KEY" }));
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });
});
