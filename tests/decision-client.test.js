import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecisionClient } from "../lib/decision/client.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";
import { readDecisionAnswers } from "../lib/decision/answers.js";

const QUESTIONS = { q: { type: "choice", instructions: "x", criteria: { keep: "a", drop: "b" } } };
const choiceBody = { answers: { q: { type: "choice", choice: "keep", confidence: 0.99, probabilities: { keep: 0.99, drop: 0.01 } } } };
const noType = { answers: { q: { choice: "keep", confidence: 0.9, probabilities: { keep: 0.9, drop: 0.1 } } } };

function clock() {
  let now = 1000;
  const fn = () => now;
  fn.advance = ms => { now += ms; };
  return fn;
}
const never = () => assert.fail("unexpected network call");
const ask = (client, extra = {}) => client.ask({ use: "recallFilter", questions: QUESTIONS, state: "s", budgetMs: 5000, ...extra });

test("reader accepts choice, score and noul and enforces the type field", () => {
  const questions = { c: QUESTIONS.q, s: { type: "score" }, n: { type: "noul" } };
  const answers = { c: { type: "choice", ...choiceBody.answers.q }, s: { type: "score", score: 3, confidence: 0.5 }, n: { type: "noul", noul: 0.2 } };
  assert.equal(readDecisionAnswers(answers, questions).s.score, 3);
  assert.equal(readDecisionAnswers({ ...answers, s: { score: 3, confidence: 0.5 } }, questions), null);
  assert.equal(readDecisionAnswers({ ...answers, s: { score: 3, confidence: 0.5 } }, questions, { lenientType: true }).s.kind, "score");
  assert.equal(readDecisionAnswers({ ...answers, s: { type: "score", score: 5, confidence: 0.5 } }, questions), null);
  assert.equal(readDecisionAnswers({ ...answers, c: { type: "choice", choice: "other", confidence: 1, probabilities: {} } }, questions), null);
  assert.equal(readDecisionAnswers({ c: answers.c }, questions), null);
});

test("typesafe route posts to the TypeSafe endpoint with its key and rejects untyped answers", async () => {
  const calls = [];
  const client = createDecisionClient({
    cfg: { decisionModel: { provider: "jev", acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash("api.typesafe.ai") } },
    env: { TYPESAFE_API_KEY: "ts-key" },
    fetchers: { hostFetch: async (url, init) => { calls.push([url, init]); return Response.json(calls.length === 1 ? choiceBody : noType); } },
  });
  const first = await ask(client);
  assert.equal(first.ok, true);
  assert.equal(first.route, "typesafe");
  assert.equal(calls[0][0], "https://api.typesafe.ai/v1/systemone");
  assert.equal(calls[0][1].headers.Authorization, "Bearer ts-key");
  assert.equal(calls[0][1].redirect, "error");
  assert.equal((await ask(client)).fallback, "invalid-response");
});

test("the TypeSafe route needs no acknowledgement once its key is set up; custom hosts do", async () => {
  const base = { env: { TYPESAFE_API_KEY: "k" }, fetchers: { hostFetch: async () => Response.json(choiceBody) } };
  const open = createDecisionClient({ ...base, cfg: { decisionModel: { provider: "jev" } } });
  for (const use of ["recallFilter", "chunking", "emotion"]) assert.equal(open.peek(use).available, true, use);
  assert.equal((await ask(open)).ok, true);
  const noKey = createDecisionClient({ cfg: { decisionModel: { provider: "jev" } }, env: {}, fetchers: base.fetchers });
  assert.equal(noKey.peek("recallFilter").reason, "no-credential", "without a key nothing runs");
  const blocked = createDecisionClient({ ...base, cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "https://decision.example.invalid", apiKeyEnv: "OWN_KEY" } } }, env: { OWN_KEY: "o" } });
  assert.equal((await ask(blocked)).fallback, "egress-blocked");
  const wrongHost = createDecisionClient({ ...base, env: { OWN_KEY: "o" }, cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "https://decision.example.invalid", apiKeyEnv: "OWN_KEY", acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash("other.example") } } } });
  assert.equal((await ask(wrongHost)).fallback, "egress-blocked");
  assert.equal(open.describe().acknowledged, true);
  assert.equal(blocked.describe().acknowledged, false);
  assert.equal(open.describe().host, "api.typesafe.ai");
  // The reminder use is not gated.
  const reminder = createDecisionClient({ ...base, cfg: { decisionModel: { provider: "jev" } } });
  assert.equal(reminder.peek("reminder").available, true);
});

test("custom route: private http needs no acknowledgement, key stays with its address", async () => {
  const calls = [];
  const client = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://10.0.0.5:8080", apiKeyEnv: "OWN_KEY", model: "m1" } } },
    env: { OWN_KEY: "own", TYPESAFE_API_KEY: "ts" },
    fetchers: { hostFetch: async (url, init) => { calls.push([url, init]); return Response.json(noType); } },
  });
  const result = await ask(client);
  assert.equal(result.ok, true);
  assert.equal(calls[0][0], "http://10.0.0.5:8080/v1/systemone");
  assert.equal(calls[0][1].headers.Authorization, "Bearer own");
  assert.equal(JSON.parse(calls[0][1].body).model, "m1");
  // TYPESAFE_API_KEY is never sent to a custom address.
  const leak = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://10.0.0.5:8080", apiKeyEnv: "TYPESAFE_API_KEY" } } },
    env: { TYPESAFE_API_KEY: "ts" },
    fetchers: { hostFetch: async (_u, init) => { calls.push(init); return Response.json(noType); } },
  });
  await ask(leak);
  assert.equal(calls.at(-1).headers.Authorization, undefined);
});

test("custom route outside private networks needs an acknowledgement; bad URLs and hostile DNS are refused", async () => {
  const custom = { baseUrl: "https://decision.example.invalid", apiKeyEnv: "OWN_KEY" };
  const open = createDecisionClient({ cfg: { decisionModel: { provider: "custom", custom } }, env: { OWN_KEY: "k" }, fetchers: { hostFetch: never } });
  assert.equal((await ask(open)).fallback, "egress-blocked");
  const acknowledged = { ...custom, acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash("decision.example.invalid") };
  const dns = createDecisionClient({ cfg: { decisionModel: { provider: "custom", custom: acknowledged } }, env: { OWN_KEY: "k" },
    fetchers: { hostFetch: never, resolveHost: async () => ["169.254.169.254"] } });
  assert.equal((await ask(dns)).fallback, "url-policy");
  const good = createDecisionClient({ cfg: { decisionModel: { provider: "custom", custom: acknowledged } }, env: { OWN_KEY: "k" },
    fetchers: { hostFetch: async () => Response.json(noType), resolveHost: async () => ["93.184.216.34"] } });
  assert.equal((await ask(good)).ok, true);
  for (const baseUrl of ["http://example.com", "https://u:p@example.com", "http://169.254.169.254"]) {
    const bad = createDecisionClient({ cfg: { decisionModel: { provider: "custom", custom: { baseUrl } } }, fetchers: { hostFetch: never } });
    assert.equal(bad.peek("recallFilter").reason, "url-policy", baseUrl);
  }
});

test("legacy reminders.jev.baseUrl keeps its old acceptance for the reminder use", async () => {
  const client = createDecisionClient({
    cfg: { reminders: { decider: "jev", jev: { baseUrl: "http://example.invalid:9", apiKey: "legacy" } } }, env: {},
    fetchers: { hostFetch: async (url, init) => { assert.equal(url, "http://example.invalid:9/v1/systemone"); assert.equal(init.headers.Authorization, "Bearer legacy"); return Response.json(noType); } },
  });
  assert.equal((await client.ask({ use: "reminder", questions: QUESTIONS, state: "s" })).ok, true);
});

test("apiKeyRef is resolved through the injected secret port and never leaves via the TypeSafe key", async () => {
  const seen = [];
  const client = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1", apiKeyRef: "own-ref" } } }, env: { TYPESAFE_API_KEY: "ts" },
    fetchers: { resolveSecret: async ref => (assert.equal(ref, "own-ref"), "from-store"),
      hostFetch: async (_u, init) => { seen.push(init.headers.Authorization); return Response.json(noType); } },
  });
  await ask(client);
  assert.deepEqual(seen, ["Bearer from-store"]);
  const same = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1", apiKeyRef: "r" } } }, env: { TYPESAFE_API_KEY: "ts" },
    fetchers: { resolveSecret: async () => "ts", hostFetch: async (_u, init) => { seen.push(init.headers.Authorization); return Response.json(noType); } },
  });
  await ask(same);
  assert.equal(seen.at(-1), undefined);
  const failing = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1", apiKeyRef: "r" } } },
    fetchers: { resolveSecret: async () => { throw new Error("secret-value-in-message"); }, hostFetch: never },
  });
  assert.equal((await ask(failing)).fallback, "no-credential");
});

test("emotion accepts only typesafe and custom and keeps a 1000 ms timeout", () => {
  const local = createDecisionClient({ cfg: { decisionModel: { provider: "local" } }, localHandle: { ready: true } });
  assert.equal(local.peek("emotion").reason, "unsupported-use");
  const custom = createDecisionClient({ cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1", timeoutMs: 9000 } } } });
  assert.equal(custom.peek("emotion").timeoutMs, 1000);
  assert.equal(custom.peek("recallFilter").timeoutMs, 9000, "a configured timeout applies to custom, capped by the budget");
  assert.equal(custom.peek("recallFilter", { budgetMs: 700 }).timeoutMs, 700);
  assert.equal(custom.peek("recallFilter", { budgetMs: 0 }).reason, "skipped:budget");
});

test("breaker opens after three failures, half-opens after the cooldown and closes on success", async () => {
  const time = clock();
  let mode = "fail";
  let calls = 0;
  const client = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1" } } }, clock: time,
    fetchers: { hostFetch: async () => { calls++; return mode === "fail" ? new Response(null, { status: 503 }) : Response.json(noType); } },
  });
  for (let i = 0; i < 3; i++) assert.equal((await ask(client)).fallback, "http");
  assert.equal((await ask(client)).fallback, "breaker-open");
  assert.equal(calls, 3);
  assert.equal(client.stats()["custom:recallFilter"].breakerOpen, true);
  time.advance(31_000);
  mode = "ok";
  assert.equal((await ask(client)).ok, true);
  assert.equal(client.stats()["custom:recallFilter"].breakerOpen, false);
  assert.equal((await ask(client)).ok, true);
});

test("timeouts and caller aborts: timeout counts, abort does not", async () => {
  const client = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1" } } },
    fetchers: { hostFetch: (_u, init) => new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))) },
  });
  assert.equal((await ask(client, { budgetMs: 15 })).fallback, "timeout");
  const controller = new AbortController();
  const pending = ask(client, { signal: controller.signal });
  controller.abort();
  assert.equal((await pending).fallback, "aborted");
  const stats = client.stats()["custom:recallFilter"];
  assert.equal(stats.timeouts, 1);
  assert.equal(stats.failures, 1);
});

test("estimate: slow routes rest with route-too-slow, a fast one runs; seeding is possible", async () => {
  const time = clock();
  const client = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1" } } }, clock: time,
    fetchers: { hostFetch: async () => { time.advance(200); return Response.json(noType); } },
  });
  assert.equal(client.peek("recallFilter").available, true);
  client.seedEstimate("recallFilter", "custom", 5000);
  assert.equal(client.peek("recallFilter").reason, "route-too-slow");
  assert.equal((await ask(client)).fallback, "route-too-slow");
  const fresh = createDecisionClient({ cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1" } } }, clock: time,
    fetchers: { hostFetch: async () => { time.advance(200); return Response.json(noType); } } });
  assert.equal((await ask(fresh)).ms, 200);
  assert.equal(fresh.stats()["custom:recallFilter"].estimateMs, 200);
  assert.equal(fresh.stats()["custom:recallFilter"].p50, 200);
});

test("local route: recall never waits, a busy or missing endpoint rests, capture may wait", async () => {
  let endpoint = null;
  let busy = false;
  let released = 0;
  const handle = { ready: true, tryEndpoint: () => endpoint, busy: () => busy, beginWork: () => () => { released++; },
    endpoint: async () => endpoint, fetch: async (url, init) => { assert.equal(url, "http://127.0.0.1:5/v1/systemone"); assert.equal(init.headers.Authorization, "Bearer managed"); return Response.json(noType); } };
  const client = createDecisionClient({ cfg: { decisionModel: { provider: "local" } }, localHandle: () => handle });
  client.seedEstimate("recallFilter", "local", 10);
  assert.equal((await ask(client)).fallback, "local-unavailable");
  endpoint = { address: "http://127.0.0.1:5", apiKey: "managed" };
  busy = true;
  assert.equal((await ask(client)).fallback, "local-busy");
  busy = false;
  assert.equal((await ask(client)).ok, true);
  assert.equal(released, 1);
  assert.equal((await client.ask({ use: "reminder", questions: QUESTIONS, state: "s" })).ok, true);
  // Without seeding, a managed CPU route counts as too slow for the recall filter.
  const unseeded = createDecisionClient({ cfg: { decisionModel: { provider: "local" } }, localHandle: handle });
  assert.equal(unseeded.peek("recallFilter", { budgetMs: 1500 }).reason, "route-too-slow");
});

test("a pluggable transport can serve one use without touching the others", async () => {
  const client = createDecisionClient({
    cfg: { decisionModel: { provider: "off" } },
    transports: { custom: async () => ({ answers: readDecisionAnswers(noType.answers, QUESTIONS, { lenientType: true }) }) },
  });
  assert.equal(client.peek("recallFilter").reason, "off");
});

test("invalid requests and the off route never reach the network", async () => {
  const client = createDecisionClient({ cfg: { reminders: { decider: "parser" } }, fetchers: { hostFetch: never, loopbackFetch: never } });
  assert.equal((await ask(client)).fallback, "off");
  const live = createDecisionClient({ cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:1" } } }, fetchers: { hostFetch: never } });
  assert.equal((await live.ask({ use: "recallFilter", questions: QUESTIONS, state: "x".repeat(60_001) })).fallback, "invalid-request");
  assert.equal((await live.ask({ use: "nope", questions: QUESTIONS, state: "s" })).fallback, "unknown-use");
});

const structure = { structure: { type: "choice", instructions: "x", criteria: { coherent: "a", independent: "b" } } };

test("a use with its own block keeps asking TypeSafe with that credential until decisionModel is set", async () => {
  const calls = [];
  const fetchers = { hostFetch: async (url, init) => { calls.push([url, init]); return Response.json({ answers: { structure: { choice: "coherent", confidence: 1 } } }); } };
  const cfg = { captureChunkingJev: { apiKey: "chunk-key", model: "chunk-model", timeoutMs: 4321 }, reminders: { decider: "jev", jev: { baseUrl: "http://10.0.0.5:9" } } };
  const client = createDecisionClient({ cfg, env: {}, fetchers });
  const peek = client.peek("chunking");
  assert.deepEqual([peek.route, peek.available, peek.timeoutMs], ["typesafe", true, 4321]);
  const result = await client.ask({ use: "chunking", questions: structure, state: "text" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.answers, { structure: { choice: "coherent", confidence: 1 } }, "raw answers, no probabilities needed");
  assert.equal(calls[0][1].headers.Authorization, "Bearer chunk-key");
  assert.equal(JSON.parse(calls[0][1].body).model, "chunk-model");
  const explicit = createDecisionClient({ cfg: { ...cfg, decisionModel: { provider: "jev" } }, env: {}, fetchers });
  assert.equal(explicit.peek("chunking").available, true, "an explicit decisionModel needs no acknowledgement for the TypeSafe route");
  assert.equal(createDecisionClient({ cfg: {}, env: {}, fetchers }).peek("chunking").reason, "no-credential");
});

test("reminders read the legacy model and timeout on the TypeSafe route; decisionModel ignores them", () => {
  const cfg = { reminders: { jev: { apiKey: "r-key", model: "r-model", timeoutMs: 9000 } } };
  const fetchers = { hostFetch: never };
  assert.equal(createDecisionClient({ cfg, env: {}, fetchers }).peek("reminder").timeoutMs, 9000);
  assert.equal(createDecisionClient({ cfg: { ...cfg, decisionModel: { provider: "auto" } }, env: {}, fetchers }).peek("reminder").timeoutMs, 3000);
});

test("emotion refuses the local route with a reason; reminders never open a breaker", async () => {
  const local = createDecisionClient({ cfg: { decisionModel: { provider: "local" } }, env: {}, localHandle: { ready: true }, fetchers: { hostFetch: never } });
  assert.equal(local.peek("emotion").reason, "unsupported-use");
  const client = createDecisionClient({ cfg: { reminders: { jev: { apiKey: "k" } } }, env: {}, clock: clock(),
    fetchers: { hostFetch: async () => new Response("no", { status: 500 }) } });
  for (let i = 0; i < 5; i++) assert.equal((await client.ask({ use: "reminder", questions: QUESTIONS, state: "s" })).fallback, "http");
  assert.equal(client.peek("reminder").available, true);
  assert.equal(client.stats()["typesafe:reminder"].calls, 5);
});

test("an explicit TypeSafe egress revoke stops filter, chunking and emotion; reminders and re-acknowledging stay intact", async () => {
  const calls = [];
  const fetchers = { hostFetch: async (url) => { calls.push(url); return Response.json(choiceBody); } };
  const env = { TYPESAFE_API_KEY: "k" };
  const gated = ["recallFilter", "chunking", "emotion"];
  const configs = {
    explicit: { decisionModel: { provider: "jev" } },
    "no provider set": { decisionModel: {} },
    "no decisionModel": {},
  };
  for (const [name, base] of Object.entries(configs)) {
    const open = createDecisionClient({ cfg: base, env, fetchers });
    for (const use of gated) assert.equal(open.peek(use).available, true, `${name}: ${use} runs without a revoke`);
    assert.equal(open.describe().acknowledged, true, name);

    const revoked = createDecisionClient({ cfg: { ...base, decisionModel: { ...base.decisionModel, typesafeEgressRevoked: true } }, env, fetchers });
    for (const use of gated) {
      const peek = revoked.peek(use);
      if (peek.route !== "typesafe") continue;
      assert.equal(peek.available, false, `${name}: ${use} stays silent after the revoke`);
      assert.equal(peek.reason, "egress-blocked", `${name}: ${use}`);
      assert.equal(peek.acknowledged, false, `${name}: ${use}`);
    }
    assert.equal(revoked.peek("recallFilter").available, false, `${name}: recallFilter`);
    assert.equal(revoked.peek("chunking").available, false, `${name}: chunking`);
    assert.equal(revoked.peek("emotion").available, false, `${name}: emotion`);
    assert.equal(revoked.peek("reminder").available, true, `${name}: reminders are not gated`);
    assert.equal(revoked.describe().acknowledged, false, name);

    const before = calls.length;
    const result = await revoked.ask({ use: "recallFilter", questions: structure, state: "text" });
    assert.equal(result.ok, false);
    assert.equal(calls.length, before, `${name}: nothing was sent to TypeSafe`);

    const again = createDecisionClient({ cfg: { ...base, decisionModel: { ...base.decisionModel, typesafeEgressRevoked: false } }, env, fetchers });
    for (const use of gated) assert.equal(again.peek(use).available, true, `${name}: ${use} runs again`);
  }
});
