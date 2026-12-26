/** N63-C-2: a passing fault of the embedding provider stops a copy at most, it never ends it and never loses its rows. */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { connect } from "@lancedb/lancedb";
import OpenAI from "openai";

import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { classifyProviderOutage, createProviderHttpError, sanitizeProviderSdkError } from "../lib/provider-error.js";
import { OpenAIEmbeddingProvider } from "../lib/providers/embedding-openai.js";
import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { createCopyDriver } from "../lib/reembedding/copy-driver.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { createLanceGenerationBackend } from "../lib/reembedding/lance-backend.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const http = (status, body = {}, headers = {}) => OpenAI.APIError.generate(status, { error: { message: "secret text", ...body } }, undefined, new Headers(headers));
const quota = () => http(429, { type: "insufficient_quota", code: "insufficient_quota" });
const refusedAddress = () => new OpenAI.APIConnectionError({ cause: Object.assign(new Error("address"), { code: "endpoint_address_refused" }) });

describe("N63-C-2: which provider faults pass", () => {
  for (const [name, error, kind] of [
    ["408", http(408), "outage"], ["429", http(429), "outage"], ["500", http(500), "outage"], ["503", http(503), "outage"],
    ["connection", new OpenAI.APIConnectionError({ cause: new TypeError("fetch failed") }), "outage"],
    ["timeout", new OpenAI.APIConnectionTimeoutError(), "outage"],
    ["bare fetch", Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), "outage"],
    ["exhausted quota", quota(), "quota"], ["402", http(402), "quota"],
    ["exhausted quota from an HTTP body", createProviderHttpError("x", 429, JSON.stringify({ error: { type: "insufficient_quota" } })), "quota"],
    ["400", http(400), undefined], ["401", http(401), undefined], ["403", http(403), undefined],
    ["refused address", refusedAddress(), undefined],
    ["wrong dimension", new Error("Embedding-Dimension-Mismatch"), undefined], ["nothing", null, undefined],
  ]) it(name, () => assert.equal(classifyProviderOutage(error)?.kind, kind));

  it("reads Retry-After in seconds, milliseconds and as a date", () => {
    const wait = (headers) => classifyProviderOutage(http(429, {}, headers)).retryAfterMs;
    assert.equal(wait({ "retry-after": "20" }), 20_000);
    assert.equal(wait({ "retry-after-ms": "1500", "retry-after": "20" }), 1_500);
    const date = wait({ "retry-after": new Date(Date.now() + 3_600_000).toUTCString() });
    assert.ok(date > 3_000_000 && date <= 3_600_000, String(date));
    for (const value of ["-5", "soon", new Date(0).toUTCString()]) assert.equal(wait({ "retry-after": value }), 0, value);
  });

  it("an address the rule refuses is no outage, although the SDK reports a connection error", async () => {
    const provider = new OpenAIEmbeddingProvider({
      provider: "openai-compatible", model: "m", dimensions: 4, baseUrl: "https://embeddings.example/v1", apiKey: "k",
      guardOwnEndpoint: true, resolveHost: async () => ["169.254.169.254"], embeddingCacheEnabled: false,
    });
    await assert.rejects(provider.embedBatch(["a"], 0), (error) => {
      assert.equal(error.constructor.name, "APIConnectionError");
      return classifyProviderOutage(error) === null;
    });
    await provider.shutdown();
  });
});

describe("N64-C-2: a provider that takes no batches", () => {
  for (const [name, single, expected] of [
    ["429", http(429), "outage"], ["503", http(503), "outage"], ["exhausted quota", quota(), "quota"],
    ["400", http(400), undefined], ["a single text is refused with 401", http(401), undefined],
  ]) it(`reports what stopped the single texts: ${name}`, async () => {
    const provider = new OpenAIEmbeddingProvider({ provider: "openai-compatible", model: "m", dimensions: 4, apiKey: "k", embeddingCacheEnabled: false });
    let singles = 0;
    provider._client = { embeddings: { create: async ({ input }) => {
      if (Array.isArray(input)) throw http(400);
      if ((singles += 1) > 1) throw single;
      return { data: [{ index: 0, embedding: [1, 2, 3, 4] }] };
    } } };
    await assert.rejects(provider.embedBatch(["a", "b", "c"], 0), (error) => {
      assert.doesNotMatch(error.message, /secret text/);
      assert.equal(classifyProviderOutage(error)?.kind, expected);
      return error.status === (expected ? single.status : 400);
    });
    assert.equal(singles, 2);
    await provider.shutdown();
  });

  const vectorOf = (text) => [text.length, 1, 2, 3];
  /** `refuse(input)` returns the error of one request or nothing. */
  const recorded = (refuse) => {
    const provider = new OpenAIEmbeddingProvider({ provider: "openai-compatible", model: "m", dimensions: 4, apiKey: "k", embeddingCacheEnabled: false });
    const answered = [];
    provider._client = { embeddings: { create: async ({ input }) => {
      const error = refuse(input);
      if (error) throw error;
      answered.push(input);
      return { data: [input].flat().map((text, index) => ({ index, embedding: vectorOf(text) })) };
    } } };
    return { provider, answered };
  };

  it("N65-C-3: a limit below the block size pays each text once and gets through", async () => {
    let budget = 0;
    const { provider, answered } = recorded((input) => (Array.isArray(input) ? http(400) : (budget -= 1) < 0 ? http(429) : null));
    const texts = Array.from({ length: 10 }, (_, n) => "x".repeat(n + 1));
    let vectors, rounds = 0;
    while (!vectors) {
      budget = 4;
      rounds += 1;
      vectors = await provider.embedBatch(texts, 0).catch((error) => { assert.equal(classifyProviderOutage(error)?.kind, "outage"); });
      assert.ok(rounds <= 3, "every round starts again");
    }
    assert.deepEqual(vectors, texts.map(vectorOf));
    assert.deepEqual(answered, texts);
    // Kept for the interrupted block only: the same texts later are a new request.
    budget = 10;
    await provider.embedBatch(texts, 0);
    assert.equal(answered.length, 20);
    await provider.shutdown();
  });

  it("N65-C-3: vectors of an interrupted block go with the next block", async () => {
    let budget = 2;
    const { provider, answered } = recorded((input) => (Array.isArray(input) ? http(400) : (budget -= 1) < 0 ? http(429) : null));
    await assert.rejects(provider.embedBatch(["a", "b", "c"], 0));
    budget = 1;
    await assert.rejects(provider.embedBatch(["d", "e"], 0));
    budget = 3;
    await provider.embedBatch(["a", "b", "c"], 0);
    assert.deepEqual(answered, ["a", "b", "d", "a", "b", "c"]);
    await provider.shutdown();
  });

  it("N65-C-3: a provider that takes batches gets the whole block again", async () => {
    let up = false;
    const { provider, answered } = recorded((input) => (up || input === "a" ? null : http(503)));
    await assert.rejects(provider.embedBatch(["a", "b", "c"], 0));
    up = true;
    assert.deepEqual(await provider.embedBatch(["a", "b", "c"], 0), ["a", "b", "c"].map(vectorOf));
    assert.deepEqual(answered, ["a", ["a", "b", "c"]]);
    await provider.shutdown();
  });
});

describe("N63-C-2: copy driver", () => {
  const source = normalizeEmbeddingFingerprint({ provider: "local-transformers", model: "s", revision: "r", dimensions: 3 }, []);
  const target = normalizeEmbeddingFingerprint({ provider: "openai", model: "t", dimensions: 4 }, []);
  const rowOf = (n) => ({ id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, vector: [1, 0, 0], text: `memory ${n}`, agentId: "a", status: "active", createdAt: n, updatedAt: n });
  let root, table, close;

  beforeEach(async () => {
    root = makeTempDir("provider-outage-");
    table = await (await connect(join(root, "active", "a"))).createTable("memories", Array.from({ length: 20 }, (_, i) => rowOf(i + 1)));
    close = [];
  });
  afterEach(async () => { for (const step of close) await step(); });

  /** `fail(call, gated)` returns the error of a provider call or nothing. */
  const open = async ({ fail = () => null, probe = async () => {}, limits = {}, onEnter = async () => {} } = {}) => {
    const clock = { now: 0 };
    const sleeps = [];
    const embedded = [];
    const base = createMemoryMaintenanceGate();
    const gate = { ...base, enter: async (input) => { await onEnter(); return base.enter(input); } };
    const backend = createLanceGenerationBackend({ stateRoot: join(root, "state"), activeRoot: join(root, "active"), activeGeneration: "generation-active", activeFingerprint: source });
    const stateStore = createMigrationStateStore({ stateRoot: join(root, "state") });
    let calls = 0;
    const coordinator = createReembeddingCoordinator({
      stateStore, backend, runValidationProbes: async () => ({ semanticRecall: true }),
      createTargetProvider: async () => ({
        async embedBatch(texts) {
          const error = await fail(calls += 1, gate.status().active);
          if (error) throw sanitizeProviderSdkError(error, "embedding"); // as the real provider does
          embedded.push(...texts);
          return texts.map((text) => [text.length, 1, 2, 3]);
        },
        async shutdown() {},
      }),
      plannerDependencies: { statDisk: async () => ({ freeBytes: 1e9 }), probeTargetProvider: async () => [0, 1, 2, 3] },
    });
    const driver = createCopyDriver({
      coordinator, stateStore, backend, maintenanceGate: gate, monotonicNow: () => clock.now,
      sleep: async (ms) => { sleeps.push({ ms, gated: gate.status().active }); clock.now += ms; },
      runValidationProbes: async () => { await probe(); return { semanticRecall: true }; },
      limits: { remoteBatchSize: 5, freezeDeltaRows: 50, ...limits },
    });
    close.push(() => driver.stop(), () => coordinator.shutdown());
    const { confirmation: { token } } = await coordinator.plan({ id: "m", targetGeneration: "generation-target", target: { fingerprint: target } });
    const run = async () => { await driver.start({ id: "m", token }); await driver.whenIdle(); return stateStore.get("m"); };
    return { run, driver, stateStore, embedded, sleeps, clock, gate };
  };

  it("a rate limit is waited out with Retry-After, and no row is embedded twice", async () => {
    let left = 4;
    const handle = await open({ fail: (call) => (call >= 3 && left-- > 0 ? http(429, {}, { "retry-after": "45" }) : null) });
    const record = await handle.run();
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.deepEqual(handle.sleeps.map(({ ms }) => ms), [45_000, 45_000, 45_000, 45_000]);
    assert.equal(handle.embedded.length, 20);
  });

  it("a longer outage stops the copy after ten minutes, a Retry-After of an hour included, and the next start continues it", async () => {
    let down = true;
    const handle = await open({ fail: (call) => (call >= 3 && down ? http(503, {}, { "retry-after": "3600" }) : null) });
    const stopped = await handle.run();
    assert.deepEqual([stopped.state, stopped.error.code, stopped.receipts.copy.interrupted], ["running", "provider_unavailable", true]);
    assert.match(stopped.error.message, /copied rows are kept/);
    assert.doesNotMatch(JSON.stringify(stopped), /secret text/);
    assert.equal(handle.clock.now, 600_000);
    down = false;
    assert.equal((await handle.run()).state, "ready_to_switch");
    assert.equal(handle.embedded.length, 20);
  });

  it("an exhausted quota stops at once with its own code and stays resumable", async () => {
    let empty = true;
    const handle = await open({ fail: (call) => (call >= 3 && empty ? quota() : null) });
    const stopped = await handle.run();
    assert.deepEqual([stopped.state, stopped.error.code], ["running", "provider_quota_exhausted"]);
    assert.deepEqual(handle.sleeps, []);
    empty = false;
    assert.equal((await handle.run()).state, "ready_to_switch");
    assert.equal(handle.embedded.length, 20);
  });

  it("an unreadable copy of a medium stops the copy, and the next start continues it", async () => {
    let broken = true;
    const handle = await open({
      limits: { retryDelayMs: 0 },
      fail: (call) => (call >= 3 && broken ? Object.assign(new Error("a media copy could not be read"), { code: "source_read_failed", retryable: true }) : null),
    });
    const stopped = await handle.run();
    assert.deepEqual([stopped.state, stopped.error.code], ["running", "source_read_failed"]);
    broken = false;
    assert.equal((await handle.run()).state, "ready_to_switch");
    assert.equal(handle.embedded.length, 20);
  });

  for (const [name, error] of [["401", http(401)], ["403", http(403)], ["400", http(400)], ["a wrong dimension", new Error("Embedding-Dimension-Mismatch")]]) {
    it(`${name} still ends in failed`, async () => {
      const handle = await open({ fail: () => error, limits: { retryDelayMs: 0 } });
      const record = await handle.run();
      assert.deepEqual([record.state, record.error.code], ["failed", "provider_error"]);
    });
  }

  it("behind the gate only the regular retries run, the wait follows after its release", async () => {
    let late = false;
    let down = true;
    const handle = await open({
      // A row written right before the freeze makes the frozen pass call the provider.
      onEnter: async () => { if (!late) { late = true; await table.add([rowOf(99)]); } },
      fail: (call, gated) => {
        if (late && !gated) down = false;
        return late && down ? http(429, {}, { "retry-after": "60" }) : null;
      },
    });
    const record = await handle.run();
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.deepEqual(handle.sleeps, [{ ms: 1_000, gated: true }, { ms: 2_000, gated: true }, { ms: 60_000, gated: false }]);
    assert.equal(handle.embedded.length, 21);
  });

  it("a recall probe the provider refuses is repeated without embedding again", async () => {
    let failures = 2;
    const handle = await open({ probe: async () => { if (failures-- > 0) throw http(503); } });
    const record = await handle.run();
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.deepEqual(handle.sleeps, [{ ms: 30_000, gated: false }, { ms: 30_000, gated: false }]);
    assert.equal(handle.embedded.length, 20);
  });

  for (const [code, error] of [["provider_unavailable", () => http(503)], ["provider_quota_exhausted", quota]]) {
    it(`a recall probe that keeps failing (${code}) leaves a finished copy that continues`, async () => {
      let down = true;
      const handle = await open({ probe: async () => { if (down) throw error(); } });
      const stopped = await handle.run();
      assert.deepEqual([stopped.state, stopped.error.code], ["running", code]);
      assert.equal(handle.gate.status().active, false);
      down = false;
      assert.equal((await handle.run()).state, "ready_to_switch");
      assert.equal(handle.embedded.length, 20);
    });
  }

  it("the catch-up of a switch reports an outage as retryable and does not wait for it", async () => {
    let down = false;
    const handle = await open({ fail: () => (down ? http(429, {}, { "retry-after": "60" }) : null) });
    const ready = await handle.run();
    await table.add([rowOf(99)]);
    down = true;
    await assert.rejects(handle.driver.catchUpForSwitch(ready), (error) => error.code === "reembedding_catchup_failed" && error.retryable === true);
    assert.ok(handle.clock.now <= 3_000, String(handle.clock.now));
    assert.equal(handle.stateStore.get("m").state, "ready_to_switch");
    down = false;
    assert.equal((await handle.driver.catchUpForSwitch(ready)).state, "ready_to_switch");
  });
});
