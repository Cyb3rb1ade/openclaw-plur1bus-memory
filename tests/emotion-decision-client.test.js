import assert from "node:assert/strict";
import { test } from "node:test";
import { createJevEmotionAssessor } from "../lib/jevEmotion.js";

function answersFor(questions) {
  return Object.fromEntries(Object.entries(questions).map(([id, question]) => [id, question.type === "choice"
    ? { choice: "own", confidence: 0.95 }
    : { score: 2, confidence: 0.95 }]));
}

function recorder(status = 200) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    return status === 200 ? Response.json({ answers: answersFor(body.questions) }) : new Response("no", { status });
  };
  return { calls, fetchImpl };
}

test("without a decisionModel the emotion use asks TypeSafe with the captureChunkingJev key and model", async () => {
  const { calls, fetchImpl } = recorder();
  const assess = createJevEmotionAssessor({ apiKey: "emotion-key", model: "emotion-model", fetchImpl });
  const result = await assess({ text: "Das ist gut." });
  assert.equal(result.ok, true);
  assert.equal(calls[0].url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(calls[0].init.headers.Authorization, "Bearer emotion-key");
  assert.equal(calls[0].body.model, "emotion-model");
});

test("reasons stay in the known set: missing key, http error, local refused, unacknowledged custom host", async () => {
  const { fetchImpl } = recorder();
  assert.equal((await createJevEmotionAssessor({ apiKeyEnv: "PLUR1BUS_TEST_NO_SUCH_KEY", fetchImpl })({ text: "Hallo." })).reason, "missing_key");
  const failing = recorder(503);
  assert.equal((await createJevEmotionAssessor({ apiKey: "k", fetchImpl: failing.fetchImpl })({ text: "Hallo." })).reason, "http_error");

  const never = () => assert.fail("no request expected");
  const local = createJevEmotionAssessor({ decisionCfg: { decisionModel: { provider: "local" } }, apiKey: "k", fetchImpl: never });
  assert.equal((await local({ text: "Hallo." })).reason, "unsupported_route");
  const explicit = createJevEmotionAssessor({ decisionCfg: { decisionModel: { provider: "custom", custom: { baseUrl: "https://decision.example.invalid", apiKeyEnv: "PLUR1BUS_TEST_OWN" } } }, apiKey: "k", fetchImpl: never });
  assert.equal((await explicit({ text: "Hallo." })).reason, "egress_blocked");
});

test("a custom provider on a private address answers emotion without an acknowledgement", async () => {
  const { calls, fetchImpl } = recorder();
  const lan = createJevEmotionAssessor({ decisionCfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://192.168.1.20:8080" } } }, fetchImpl });
  assert.equal((await lan({ text: "Hallo." })).ok, true);
  assert.equal(calls[0].url, "http://192.168.1.20:8080/v1/systemone");
});
