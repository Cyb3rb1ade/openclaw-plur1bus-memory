import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callLlm, callLlmDetailed } from "../lib/llm-call.js";
import {
  LLM_RESULT_CACHE_PURPOSES,
  createLlmResultCache,
  withLlmResultCacheContext,
} from "../lib/llm-result-cache.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function makeResponse({ text, reasoningContent, usage, finishReason, stopDetails, stopReason, refusal }) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1_700_000_000,
    model: "m",
    stop_reason: stopReason,
    choices: [{
      index: 0,
      message: {
        role: "assistant", refusal,
        content: text ?? null,
        ...(reasoningContent === undefined ? {} : { reasoning_content: reasoningContent }),
      },
      finish_reason: finishReason ?? "stop",
      ...(stopDetails ? { stop_details: stopDetails } : {}),
    }],
    ...(usage === undefined ? {} : { usage }),
  };
}

function makeFakeOpenAI(calls, queuedResponses) {
  return class FakeOpenAI {
    constructor() {
      this.chat = {
        completions: {
          create: async (body) => {
            calls.push(body);
            const next = queuedResponses.shift();
            if (next instanceof Error) throw next;
            return makeResponse(next || {});
          },
        },
      };
    }
  };
}

test("callLlm forwards temperature and caches only explicit allowlisted context", async () => {
  const cache = createLlmResultCache();
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [
    {
      text: "first",
      usage: {
        prompt_tokens: 20,
        completion_tokens: 6,
        total_tokens: 26,
        prompt_tokens_details: { cached_tokens: 3 },
      },
    },
    { text: "second" },
  ]);
  const cfg = withLlmResultCacheContext({
    model: "m",
    apiKey: "k",
    baseUrl: "https://example/v1",
    maxTokens: 50,
    temperature: 0,
  }, "agent-a", LLM_RESULT_CACHE_PURPOSES.CAPTURE_SUMMARY);
  const messages = [{ role: "user", content: "same" }];

  assert.equal(await callLlm(messages, cfg, { OpenAI, resultCache: cache }), "first");
  assert.equal(calls[0].temperature, 0);
  assert.equal(await callLlm(messages, cfg, { OpenAI, resultCache: cache }), "first");
  assert.equal(calls.length, 1);
  assert.equal(cache.getMetrics("agent-a").avoidedInputTokens, 20);
});

test("callLlm normalizes both provider usage shapes including cached input tokens", async () => {
  const cache = createLlmResultCache();
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [
    {
      text: "legacy",
      usage: {
        prompt_tokens: 11,
        completion_tokens: 7,
        total_tokens: 18,
        prompt_tokens_details: { cached_tokens: 3 },
      },
    },
    {
      text: "modern",
      usage: {
        input_tokens: 13,
        output_tokens: 5,
        total_tokens: 18,
        input_tokens_details: { cached_tokens: 4 },
      },
    },
  ]);
  const legacyCfg = withLlmResultCacheContext(
    { model: "m" },
    "agent-a",
    LLM_RESULT_CACHE_PURPOSES.CAPTURE_SUMMARY,
  );
  const modernCfg = withLlmResultCacheContext(
    { model: "m" },
    "agent-a",
    LLM_RESULT_CACHE_PURPOSES.MERGE_DECISION,
  );
  const legacyMessages = [{ role: "user", content: "legacy usage" }];
  const modernMessages = [{ role: "user", content: "modern usage" }];

  assert.equal(await callLlm(legacyMessages, legacyCfg, { OpenAI, resultCache: cache }), "legacy");
  assert.equal(await callLlm(legacyMessages, legacyCfg, { OpenAI, resultCache: cache }), "legacy");
  assert.equal(await callLlm(modernMessages, modernCfg, { OpenAI, resultCache: cache }), "modern");
  assert.equal(await callLlm(modernMessages, modernCfg, { OpenAI, resultCache: cache }), "modern");

  const metrics = cache.getMetrics("agent-a");
  assert.equal(calls.length, 2);
  assert.equal(metrics.avoidedInputTokens, 24);
  assert.equal(metrics.avoidedOutputTokens, 12);
  assert.equal(metrics.upstreamProviderCachedInputTokens, 7);
});

test("weather purpose is always live and never served from cache", async () => {
  const cache = createLlmResultCache();
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [{ text: "rain" }, { text: "sun" }]);
  const weatherCfg = withLlmResultCacheContext({ model: "m", temperature: 0 }, "agent-a", "weather");
  const messages = [{ role: "user", content: "wie wird das Wetter morgen?" }];

  assert.equal(await callLlm(messages, weatherCfg, { OpenAI, resultCache: cache }), "rain");
  assert.equal(await callLlm(messages, weatherCfg, { OpenAI, resultCache: cache }), "sun");
  assert.equal(calls.length, 2);
});

test("ordinary calls without cache context always reach upstream", async () => {
  const cache = createLlmResultCache();
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [{ text: "one" }, { text: "two" }]);
  const messages = [{ role: "user", content: "hello" }];

  assert.equal(await callLlm(messages, { model: "m" }, { OpenAI, resultCache: cache }), "one");
  assert.equal(await callLlm(messages, { model: "m" }, { OpenAI, resultCache: cache }), "two");
  assert.equal(calls.length, 2);
});

test("callLlm omits non-finite temperature from the provider body", async () => {
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [{ text: "live" }]);

  assert.equal(await callLlm(
    [{ role: "user", content: "hello" }],
    { model: "m", temperature: Number.POSITIVE_INFINITY },
    { OpenAI },
  ), "live");
  assert.equal(Object.hasOwn(calls[0], "temperature"), false);
});

test("callLlm forwards cancellation to the direct provider request", async () => {
  const requests = [];
  class SignalAwareOpenAI {
    constructor() {
      this.chat = {
        completions: {
          create: async (body, options) => {
            requests.push({ body, options });
            return makeResponse({ text: "live" });
          },
        },
      };
    }
  }
  const parent = new AbortController();
  const signal = parent.signal;

  assert.equal(await callLlm(
    [{ role: "user", content: "hello" }],
    { model: "m", signal, timeoutMs: 900_000 },
    { OpenAI: SignalAwareOpenAI },
  ), "live");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.signal.aborted, false);
  parent.abort();
  assert.equal(requests[0].options.signal.aborted, true);
  assert.equal(requests[0].options.timeout, 900_000);
});

test("provider errors are not cached and cache persistence errors fail open", async (t) => {
  const cache = createLlmResultCache();
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [new Error("provider down"), { text: "recovered" }]);
  const cfg = withLlmResultCacheContext(
    { model: "m" },
    "agent-a",
    LLM_RESULT_CACHE_PURPOSES.CAPTURE_SUMMARY,
  );
  const messages = [{ role: "user", content: "retry me" }];

  await assert.rejects(
    () => callLlm(messages, cfg, { OpenAI, resultCache: cache }),
    /provider down/,
  );
  assert.equal(await callLlm(messages, cfg, { OpenAI, resultCache: cache }), "recovered");
  assert.equal(await callLlm(messages, cfg, { OpenAI, resultCache: cache }), "recovered");
  assert.equal(calls.length, 2);

  const dir = makeTempDir("plur1bus-llm-call-cache-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const warnings = [];
  const persistenceCache = createLlmResultCache({
    persist: true,
    baseDbPath: dir,
    logger: { warn: (...args) => warnings.push(args) },
    loadSqlite: async () => ({
      DatabaseSync: class {
        exec() {}
        close() {}
      },
    }),
    chmodFile: () => { throw new Error("chmod denied"); },
  });
  t.after(() => persistenceCache.close());
  const persistenceCalls = [];
  const PersistenceOpenAI = makeFakeOpenAI(persistenceCalls, [{ text: "live despite cache failure" }]);
  const persistenceCfg = withLlmResultCacheContext(
    { model: "m" },
    "agent-b",
    LLM_RESULT_CACHE_PURPOSES.CAPTURE_SUMMARY,
  );

  assert.equal(await callLlm(
    [{ role: "user", content: "persist me" }],
    persistenceCfg,
    { OpenAI: PersistenceOpenAI, resultCache: persistenceCache },
  ), "live despite cache failure");
  assert.equal(persistenceCalls.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /llm-result-cache.*Error textLen=12 sha=[0-9a-f]{12}/);
  assert.ok(!warnings[0][0].includes("chmod denied"), "the raw error message stays out of the log");
});

test("callLlmDetailed reports the finish reason as stopReason", async () => {
  const OpenAI = makeFakeOpenAI([], [
    { text: "cut off", finishReason: "length", usage: { completion_tokens: 50 } },
    { text: "done", finishReason: "stop" },
    { text: "anthropic style", finishReason: "max_tokens" },
  ]);
  const cfg = { model: "m", apiKey: "k", baseUrl: "https://example/v1", maxTokens: 50 };
  const messages = [{ role: "user", content: "q" }];
  const a = await callLlmDetailed(messages, cfg, { OpenAI });
  assert.equal(a.text, "cut off");
  assert.equal(a.stopReason, "length");
  assert.equal(a.usage.outputTokens, 50);
  assert.equal((await callLlmDetailed(messages, cfg, { OpenAI })).stopReason, "stop");
  assert.equal((await callLlmDetailed(messages, cfg, { OpenAI })).stopReason, "length");
});

test("a result cut off by the token limit is never cached", async () => {
  const cache = createLlmResultCache();
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [
    { text: "cut off", finishReason: "length" },
    { text: "complete", finishReason: "stop" },
    { text: "never asked", finishReason: "stop" },
  ]);
  const cfg = withLlmResultCacheContext({ model: "m", apiKey: "k", baseUrl: "https://example/v1", maxTokens: 50 },
    "agent-a", LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE);
  const messages = [{ role: "user", content: "same" }];
  assert.equal(await callLlm(messages, cfg, { OpenAI, resultCache: cache }), "cut off");
  assert.equal(await callLlm(messages, cfg, { OpenAI, resultCache: cache }), "complete");
  assert.equal(await callLlm(messages, cfg, { OpenAI, resultCache: cache }), "complete");
  assert.equal(calls.length, 2);
});

test("direct calls forward only the category and never cache a refusal with valid-looking text", async () => {
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [
    { text: "# File", finishReason: "refusal", stopDetails: { category: "reasoning_extraction", message: "private" } },
    { text: "# Updated file" },
  ]);
  const resultCache = createLlmResultCache({ enabled: true });
  const cfg = withLlmResultCacheContext({ model: "vendor/m" }, "main", LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE);
  const run = () => callLlmDetailed([], cfg, { OpenAI, resultCache });
  const rejected = await run();
  assert.equal(rejected.stopReason, "refusal");
  assert.equal(rejected.stopCategory, "reasoning_extraction");
  assert.doesNotMatch(JSON.stringify(rejected), /private/);
  assert.equal((await run()).text, "# Updated file");
  assert.equal((await run()).text, "# Updated file");
  assert.equal(calls.length, 2);
});

test("a normal envelope cannot mask a truncated or refused choice, and truncation wins", async () => {
  const calls = [];
  const OpenAI = makeFakeOpenAI(calls, [
    { text: "blocked", finishReason: "refusal", stopReason: "stop" },
    { text: "cut", finishReason: "length", stopReason: "stop" },
    { text: "cut", finishReason: "refusal", stopReason: "max_tokens", refusal: "declined" },
    { text: "complete" },
  ]);
  const resultCache = createLlmResultCache();
  const cfg = withLlmResultCacheContext({ model: "vendor/m" }, "main", LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE);
  const run = () => callLlmDetailed([], cfg, { OpenAI, resultCache });
  for (const stop of ["refusal", "length", "length", "stop"]) assert.equal((await run()).stopReason, stop);
  assert.equal((await run()).text, "complete");
  assert.equal(calls.length, 4);
});
