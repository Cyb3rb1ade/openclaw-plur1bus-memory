/**
 * tests/reembedding-own-endpoint-guard.test.js: an own re-embedding endpoint follows no redirect and its host name
 * must not resolve to a forbidden address (7.27.0). The confirmation is bound to the host, so neither may lead
 * memory texts anywhere else.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { bindHostNetwork, resetHostNetwork } from "../lib/host-network.js";
import { OpenAIEmbeddingProvider } from "../lib/providers/embedding-openai.js";

const ok = (inputs) => new Response(JSON.stringify({
  object: "list",
  data: inputs.map((_, index) => ({ object: "embedding", index, embedding: [0.1, 0.2, 0.3, 0.4] })),
  model: "m",
  usage: { prompt_tokens: 1, total_tokens: 1 },
}), { status: 200, headers: { "content-type": "application/json" } });

let calls;
beforeEach(() => {
  calls = [];
  bindHostNetwork({
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), redirect: init.redirect });
      return ok([].concat(JSON.parse(init.body).input));
    },
  });
});
afterEach(() => resetHostNetwork());

const make = (extra = {}) => new OpenAIEmbeddingProvider({
  provider: "openai-compatible", model: "m", dimensions: 4, baseUrl: "https://embed.example.com/v1", apiKey: "sk-test-key-0000",
  embeddingCacheEnabled: false, guardOwnEndpoint: true, resolveHost: async () => ["93.184.216.34"], ...extra,
});

describe("own re-embedding endpoint guard", () => {
  it("sends with redirect:error so a 307 to another host is never followed", async () => {
    const provider = make();
    const vector = await provider.embed("hello");
    assert.equal(vector.length, 4);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].redirect, "error");
  });

  it("refuses a name that resolves to a metadata address before anything is sent", async () => {
    for (const address of ["169.254.169.254", "100.100.100.200"]) {
      calls.length = 0;
      const provider = make({ resolveHost: async () => [address] });
      await assert.rejects(provider.embed("secret memory text"), /.+/);
      assert.equal(calls.length, 0, address);
    }
  });

  it("refuses a name when any resolved address is forbidden", async () => {
    const provider = make({ resolveHost: async () => ["93.184.216.34", "169.254.169.254"] });
    await assert.rejects(provider.embed("x"), /.+/);
    assert.equal(calls.length, 0);
  });

  it("leaves a provider without guardOwnEndpoint unchanged", async () => {
    const provider = make({ guardOwnEndpoint: false });
    await provider.embed("hello");
    assert.equal(calls[0].redirect, undefined);
  });
});
