/**
 * 7.27.0 (I3): the experimental chat wire of the decision client (decision.wire = "chat").
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChatRequest, chatReplyAnswers, CHAT_WIRE_MAX_CONTENT_CHARS, CHAT_WIRE_MAX_TOKENS, readChatAnswers } from "../lib/local-inference/decision-chat-wire.js";
import { createDecisionHandle } from "../lib/local-inference/decision-handle.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";
import { endpointFor, startFake } from "./helpers/local-inference-fake.js";

const QUESTIONS = {
  ping: { type: "noul", instructions: "Is it a ping?", criteria: { true: "yes", false: "no" } },
  kind: { type: "choice", instructions: "Which kind?", criteria: { a: "kind a", b: "kind b" } },
};
const GOOD = { ping: { noul: 0.9 }, kind: { choice: "a", confidence: 0.8, probabilities: { a: 0.8, b: 0.2 } } };
const reply = content => ({ choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }] });
const PROBE = { timeoutMs: 400, unhealthyAfter: 2, backoffMs: 100, maxBackoffMs: 400, returnAfter: 2, intervalMs: 1000, deepTtlMs: 600000 };

test("buildChatRequest: fixed text blocks, temperature 0, JSON object format, bounded tokens, no secrets", () => {
  const body = buildChatRequest({ model: "m", state: "the state", questions: QUESTIONS });
  assert.equal(body.model, "m");
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.max_tokens, CHAT_WIRE_MAX_TOKENS);
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages.map(m => m.role), ["system", "user"]);
  assert.equal(body.messages[1].content, "the state");
  assert.match(body.messages[0].content, /"ping"/);
  assert.match(body.messages[0].content, /kind a/);
  assert.equal("model" in buildChatRequest({ state: "s", questions: QUESTIONS }), false);
});

test("readChatAnswers: a valid reply (with or without the answers wrapper) is accepted; the type may be missing", () => {
  assert.deepEqual(Object.keys(readChatAnswers(reply({ answers: GOOD }), QUESTIONS)), ["ping", "kind"]);
  const bare = readChatAnswers(reply(GOOD), QUESTIONS);
  assert.equal(bare.ping.kind, "noul");
  assert.equal(bare.kind.choice, "a");
  assert.equal(readChatAnswers(reply({ answers: { ...GOOD, kind: { type: "choice", ...GOOD.kind } } }), QUESTIONS).kind.kind, "choice");
});

test("readChatAnswers: anything wrong is refused, never guessed", () => {
  assert.equal(readChatAnswers(reply("not json"), QUESTIONS), null);
  assert.equal(readChatAnswers(reply({ answers: { ping: GOOD.ping } }), QUESTIONS), null, "a missing answer");
  assert.equal(readChatAnswers(reply({ answers: { ...GOOD, ping: { noul: 1.5 } } }), QUESTIONS), null, "out of range");
  assert.equal(readChatAnswers(reply({ answers: { ...GOOD, kind: { choice: "z", confidence: 0.5, probabilities: { z: 1 } } } }), QUESTIONS), null, "unknown choice");
  assert.equal(readChatAnswers(reply({ answers: { ...GOOD, ping: { type: "score", noul: 0.5 } } }), QUESTIONS), null, "wrong declared type");
  assert.equal(readChatAnswers({ choices: [] }, QUESTIONS), null);
  assert.equal(readChatAnswers(null, QUESTIONS), null);
  assert.equal(readChatAnswers(reply("[1,2]"), QUESTIONS), null);
});

test("readChatAnswers: a reply over the size limit is refused", () => {
  const padded = JSON.stringify({ answers: GOOD, note: "x".repeat(CHAT_WIRE_MAX_CONTENT_CHARS) });
  assert.equal(chatReplyAnswers(reply(padded)), null);
  assert.equal(readChatAnswers(reply(padded), QUESTIONS), null);
});

// --- end to end through the controller's client ------------------------------------------------------------------------

async function wired(t, { wire, chatReply }) {
  const fake = await startFake({
    "POST /v1/chat/completions": (req) => ({ json: req.body.response_format ? chatReply : { choices: [{ message: { content: "p" } }] } }),
  });
  t.after(() => fake.close());
  const runtime = createInstanceRuntime({
    config: { probe: PROBE, uses: { decision: "gpu" }, decision: { wire }, endpoints: [endpointFor(fake)] },
    decisionHandleFactory: createDecisionHandle,
  });
  await runtime.probe();
  const selects = [];
  const controller = createReminderDecisionController({
    cfg: { decisionModel: { provider: "local" } }, runtime: {}, env: {}, logger: {}, instance: () => runtime,
    preparation: { status: () => ({ state: "missing" }), stop: async () => {} },
    supervisor: { select: spec => selects.push(spec), snapshot: () => ({ model: null, state: "idle", errorCode: null }), stop: async () => {}, beginWork: () => () => {} },
  });
  return { fake, runtime, controller };
}

test("wire chat: the question goes to /v1/chat/completions, never to /v1/systemone, and the answer is read", async (t) => {
  const { fake, runtime, controller } = await wired(t, { wire: "chat", chatReply: reply({ answers: GOOD }) });
  const before = fake.requests.length;
  const result = await controller.decisionClient().ask({ use: "reminder", questions: QUESTIONS, state: "chat-state" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.answers.ping.noul, 0.9);
  const sent = fake.requests.slice(before);
  assert.deepEqual(sent.map(r => r.path), ["/v1/chat/completions"]);
  assert.equal(sent[0].body.messages[1].content, "chat-state");
  assert.equal(sent[0].body.model, "m", "the endpoint's model");
  assert.equal(runtime.snapshot().endpoints[0].queue.inflight, 0);
  await controller.stop();
});

test("wire chat: an invalid reply is a fallback, not an answer", async (t) => {
  const { controller } = await wired(t, { wire: "chat", chatReply: reply("sorry, no json") });
  const result = await controller.decisionClient().ask({ use: "reminder", questions: QUESTIONS, state: "x" });
  assert.equal(result.ok, false);
  assert.equal(result.fallback, "invalid-response");
  await controller.stop();
});

test("wire chat: the capture side builds its own clients without the chat transport and is not offered the chat-only endpoint", async (t) => {
  const { controller } = await wired(t, { wire: "chat", chatReply: reply({ answers: GOOD }) });
  assert.equal(controller.forCapture().localDecision.ready, false);
  await controller.stop();
});

test("wire systemone (default): the client's own local transport runs, /v1/chat/completions is not used for the question", async (t) => {
  const { fake, controller } = await wired(t, { wire: "systemone", chatReply: reply({ answers: GOOD }) });
  const before = fake.requests.length;
  const result = await controller.decisionClient().ask({ use: "reminder", questions: { ping: QUESTIONS.ping }, state: "plain" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(fake.requests.slice(before).map(r => r.path), ["/v1/systemone"]);
  assert.equal(controller.forCapture().localDecision.ready, true);
  await controller.stop();
});
