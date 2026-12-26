// N61-D-2: a text cut through an emoji ends in half a surrogate pair. Strict
// providers answer the whole request with HTTP 400, on every retry.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createDecisionClient } from "../lib/decision/client.js";
import { extractKeyInsights } from "../lib/dreaming/light-dream.js";
import { bindHostNetwork, resetHostNetwork } from "../lib/host-network.js";
import { createJevRecallFilter } from "../lib/jev-recall-filter.js";
import { requestJevBatch } from "../lib/jevEmotion.js";
import { callLlm, callLlmDetailed } from "../lib/llm-call.js";
import { normalizeProfile, profileFingerprintId } from "../lib/local-inference/profiles.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { OpenAIEmbeddingProvider } from "../lib/providers/embedding-openai.js";
import { createOpenClawMemoryEmbeddingProviderAdapters } from "../lib/providers/openclaw-memory-embedding-adapters.js";
import { CohereRerankerProvider } from "../lib/providers/reranker-cohere.js";
import { RemoteRerankerProvider } from "../lib/providers/reranker-remote.js";
import { toWellFormedText } from "../lib/text-utils.js";
import { Tier3LLMClassifier } from "../lib/tier3-llm.js";
import { PROFILE, SHA, endpointFor, startFake } from "./helpers/local-inference-fake.js";

const CUT = "Termin 📅".slice(0, -1);
const CLEAN = "Termin �";
assert.equal(CUT.isWellFormed(), false);

/** What a strict provider sees: the first text of the request body it cannot encode. */
const broken = (body) => {
  let found = null;
  JSON.parse(body, (_key, value) => { if (typeof value === "string" && !value.isWellFormed()) found = value; return value; });
  return found;
};
/** Binds a strict provider as the host network. */
function strictHost(answer) {
  const bodies = [];
  bindHostNetwork({ fetch: async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return broken(init.body) === null ? Response.json(answer(bodies.at(-1))) : Response.json({ error: { message: "unexpected end of hex escape" } }, { status: 400 });
  } });
  return bodies;
}
afterEach(resetHostNetwork);

const reply = (content) => ({ choices: [{ message: { content }, finish_reason: "stop" }] });
const direct = { apiKey: "k", baseUrl: "http://127.0.0.1:9/v1", model: "m" };

test("a light dream is not lost to an emoji at the cut of a message", async () => {
  strictHost(() => reply('["Der Umzug ist im März geplant"]'));
  for (const length of [298, 299, 300]) {
    const turns = [{ agentId: "main", role: "user", content: `${"a".repeat(length)}📅 Termin` }];
    const result = await extractKeyInsights(turns, { ...direct, logger: { warn() {} } }, callLlm);
    assert.deepEqual(result.insights, ["Der Umzug ist im März geplant"], `emoji at ${length}`);
  }
});

test("LLM messages are cleaned in a copy, in parts and tool texts as well", async () => {
  const bodies = strictHost(() => reply("ok"));
  const messages = () => [
    { role: "system", content: "Regeln 📅" },
    { role: "user", content: [{ type: "text", text: CUT }, { type: "image_url", image_url: { url: "data:," } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "f", arguments: CUT } }] },
    { role: "tool", tool_call_id: "1", content: CUT },
  ];
  const own = messages();
  assert.equal((await callLlmDetailed(own, direct)).text, "ok");
  assert.deepEqual(own, messages(), "the caller's messages stay as they are");
  const [system, user, assistant, tool] = bodies[0].messages;
  assert.equal(system.content, "Regeln 📅");
  assert.deepEqual(user.content, [{ type: "text", text: CLEAN }, { type: "image_url", image_url: { url: "data:," } }]);
  assert.equal(assistant.content, null);
  assert.equal(assistant.tool_calls[0].function.arguments, CLEAN);
  assert.equal(tool.content, CLEAN);
});

test("the result cache sees valid messages unchanged", async () => {
  const requests = [];
  const resultCache = { getOrCompute: async (request) => { requests.push(request); return { text: "cached" }; } };
  const messages = [{ role: "user", content: "Regeln 📅", name: undefined }];
  await callLlmDetailed(messages, direct, { resultCache });
  assert.deepStrictEqual(requests[0].messages, messages);
});

test("tier 3 with its own client", async () => {
  let sent;
  const openaiClient = { chat: { completions: { create: async (body) => { sent = body; return reply('{"primary_emotion":"joy"}'); } } } };
  await new Tier3LLMClassifier({ openaiClient, model: "m" }).classify(CUT);
  assert.equal(sent.messages[1].content, CLEAN);
});

test("embeddings", async () => {
  const bodies = strictHost(body => ({ data: [body.input].flat().map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
  const provider = new OpenAIEmbeddingProvider({ ...direct, model: "text-embedding-3-small", dimensions: 3 });
  assert.equal((await provider.embedBatch([CUT, "Regeln 📅"], 0)).length, 2);
  assert.deepEqual(bodies[0].input, [CLEAN, "Regeln 📅"]);
  assert.equal((await provider.embed(CUT)).length, 3);

  const adapter = createOpenClawMemoryEmbeddingProviderAdapters({ embedding: { ...direct, model: "own", dimensions: 3 } }).find(entry => entry.id === "plur1bus-openai-compatible");
  const { provider: hostProvider } = await adapter.create({ model: "own" });
  assert.equal((await hostProvider.embed(CUT)).length, 3);
});

test("rerankers", async () => {
  const bodies = strictHost(() => ({ results: [{ index: 0, relevance_score: 0.9 }] }));
  for (const reranker of [
    new RemoteRerankerProvider({ provider: "remote", baseUrl: direct.baseUrl, protocol: "cohere", model: "m", apiKey: "k" }),
    new CohereRerankerProvider({ apiKey: "k" }),
  ]) {
    assert.equal((await reranker.rerank(CUT, [CUT], 1)).length, 1);
    assert.deepEqual([bodies.at(-1).query, bodies.at(-1).documents], [CLEAN, [CLEAN]]);
  }
});

test("decision model", async () => {
  const answers = { d0: { type: "choice", choice: "keep", confidence: 0.9, probabilities: { keep: 0.9, drop: 0.1 } } };
  const questions = { d0: { type: "choice", instructions: CUT, criteria: { keep: "a", drop: "b" } } };
  const bodies = strictHost(() => ({ answers }));
  const client = createDecisionClient({ cfg: { decisionModel: { provider: "jev" } }, env: { TYPESAFE_API_KEY: "k" } });
  assert.equal((await client.ask({ use: "recallFilter", state: CUT, questions, budgetMs: 5000 })).ok, true);
  assert.deepEqual([bodies[0].state, bodies[0].questions.d0.instructions], [CLEAN, CLEAN]);
  assert.equal(questions.d0.instructions, CUT);

  assert.equal((await requestJevBatch({ apiKey: "k" }, { state: CUT, questions })).ok, true);
  const filter = createJevRecallFilter({ apiKey: "k" });
  assert.equal((await filter(CUT, [CUT])).fallback, undefined);
});

test("shared inference instance", async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const runtime = createInstanceRuntime({ config: {
    uses: { decision: "off", embeddingTarget: "gpu" }, embeddingProfiles: [PROFILE],
    endpoints: [endpointFor(fake, { embedding: { profile: "emb-4", modelSha256: SHA } })],
  } });
  t.after(() => runtime.stop());
  await runtime.probe();
  const result = await runtime.requestJson("embeddingTarget", {
    need: "embeddings", fingerprintId: profileFingerprintId(normalizeProfile(PROFILE)), path: "/v1/embeddings", body: { input: [CUT] }, timeoutMs: 5000, maxBytes: 65536,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(fake.requests.at(-1).body.input, [CLEAN]);
});

test("only text is touched", () => {
  const bytes = new Uint8Array([1]);
  const input = { a: [CUT, 1, null, undefined, true], bytes, ["__proto__"]: { x: 1 } };
  const copy = toWellFormedText(input);
  assert.deepEqual(copy.a, [CLEAN, 1, null, undefined, true]);
  assert.equal(copy.bytes, bytes);
  assert.equal(Object.getPrototypeOf(copy), Object.prototype);
  assert.equal(toWellFormedText("Regeln 📅"), "Regeln 📅");
});
