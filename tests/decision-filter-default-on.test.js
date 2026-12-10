import test from "node:test";
import assert from "node:assert/strict";
import { createDecisionClient } from "../lib/decision/client.js";
import {
  createDecisionRecallFilter, decisionFilterFor, normalizeDecisionFilterConfig,
} from "../lib/decision-recall-filter.js";
import { createExperienceGate } from "../lib/setup/experience-levels.js";

// 7.26.2: the recall filter is on by default with threshold 0.7 once a TypeSafe key exists.

const memories = Array.from({ length: 12 }, (_, i) => ({ entry: { id: `m${i}`, text: `fact ${i}` } }));
const docText = (memory) => memory.entry.text;
const answerFor = (verdicts) => (body) => {
  const questions = JSON.parse(body).questions ?? {};
  const answers = {};
  for (const key of Object.keys(questions)) {
    const [choice, confidence] = verdicts[key] ?? ["relevant", 0.99];
    answers[key] = { type: "choice", choice, confidence, probabilities: { relevant: choice === "relevant" ? confidence : 0, irrelevant: choice === "irrelevant" ? confidence : 0, uncertain: 0 } };
  }
  return { answers };
};

function setup({ env, cfg = {}, verdicts = {}, filterCfg } = {}) {
  const requests = [];
  const respond = answerFor(verdicts);
  const client = createDecisionClient({
    cfg, env,
    fetchers: { hostFetch: async (url, init) => { requests.push(url); return Response.json(respond(init.body)); } },
  });
  const runtime = createDecisionRecallFilter({ getClient: () => client });
  const filter = decisionFilterFor({ recallCfg: filterCfg, runtime });
  const run = () => filter.runtime.apply({ cfg: filter.cfg, surface: "auto", agentId: "a", query: "q", memories, docText });
  return { requests, runtime, filter, run };
}

test("default without any config: on, threshold 0.7, TypeSafe key present: one request, 0.7 verdicts remove", async () => {
  const { requests, filter, run } = setup({ env: { TYPESAFE_API_KEY: "k" }, verdicts: { d4: ["irrelevant", 0.72], d5: ["irrelevant", 0.69], d6: ["irrelevant", 0.95] } });
  assert.ok(filter, "a filter is built without any recall.decisionFilter block");
  assert.equal(filter.cfg.mode, "on");
  assert.deepEqual(filter.cfg.minConfidence, { typesafe: 0.7, custom: 0.7, local: 0.7 });
  const out = await run();
  assert.equal(requests.length, 1);
  assert.equal(out.outcome, "ok");
  assert.deepEqual(out.memories.map((m) => m.entry.id).filter((x) => ["m4", "m5", "m6"].includes(x)), ["m5"], "0.72 and 0.95 go, 0.69 stays");
});

test("protections stay: the first three and the stock; more than 60 percent keeps everything", async () => {
  const top = setup({ env: { TYPESAFE_API_KEY: "k" }, verdicts: { d0: ["irrelevant", 0.99], d1: ["irrelevant", 0.99], d2: ["irrelevant", 0.99] } });
  assert.equal((await top.run()).removed, 0);
  const many = {};
  for (let i = 3; i < 12; i++) many[`d${i}`] = ["irrelevant", 0.99];
  const share = setup({ env: { TYPESAFE_API_KEY: "k" }, verdicts: many });
  const out = await share.run();
  assert.equal(out.removed, 0);
  assert.equal(out.memories.length, 12);
});

test("without a decision route nothing is asked and every hit stays", async () => {
  for (const cfg of [{}, { decisionModel: { provider: "off" } }, { reminders: { decider: "parser" } }]) {
    const { requests, run, runtime } = setup({ env: {}, cfg });
    const out = await run();
    assert.equal(requests.length, 0);
    assert.equal(out.memories.length, 12);
    assert.equal(out.removed, 0);
    assert.notEqual(out.outcome, "ok");
    assert.equal(runtime.stats().called, 0);
  }
});

test("the TypeSafe route needs no acknowledgement, also with an explicit decisionModel", async () => {
  const { requests, run } = setup({ env: { TYPESAFE_API_KEY: "k" }, cfg: { decisionModel: { provider: "jev" } }, verdicts: { d5: ["irrelevant", 0.9] } });
  const out = await run();
  assert.equal(requests.length, 1);
  assert.equal(out.removed, 1);
});

test("a custom host outside private networks still needs the acknowledgement", async () => {
  const cfg = { decisionModel: { provider: "custom", custom: { baseUrl: "https://decision.example.invalid", apiKeyEnv: "OWN_KEY" } } };
  const { requests, run } = setup({ env: { OWN_KEY: "o", TYPESAFE_API_KEY: "k" }, cfg, verdicts: { d5: ["irrelevant", 0.99] } });
  const out = await run();
  assert.equal(requests.length, 0);
  assert.equal(out.outcome, "egress-blocked");
  assert.equal(out.removed, 0);
});

test("off builds no filter, shadow asks but removes nothing", async () => {
  const off = setup({ env: { TYPESAFE_API_KEY: "k" }, filterCfg: { decisionFilter: { mode: "off" } } });
  assert.equal(off.filter, null);
  const shadow = setup({ env: { TYPESAFE_API_KEY: "k" }, filterCfg: { decisionFilter: { mode: "shadow" } }, verdicts: { d5: ["irrelevant", 0.99] } });
  const out = await shadow.run();
  assert.equal(shadow.requests.length, 1);
  assert.equal(out.removed, 0);
  assert.equal(out.wouldRemove, 1);
});

test("the experience level aware turns the filter off; accurate and above follow the config; unchosen is the config value", () => {
  const runtime = createDecisionRecallFilter({});
  const gate = (raw) => createExperienceGate({ cfg: raw, readRaw: () => raw });
  const build = (raw) => decisionFilterFor({ recallCfg: raw.recall, runtime, experienceGate: gate(raw), agentId: "main" });
  assert.ok(build({}), "unchosen: config value, now on");
  assert.equal(build({ experience: { level: "aware" } }), null);
  for (const level of ["accurate", "active", "alive"]) assert.ok(build({ experience: { level } }), level);
  assert.equal(build({ experience: { level: "accurate" }, recall: { decisionFilter: { mode: "off" } } }), null, "an explicit off stays off at every level");
  assert.ok(build({ experience: { level: "accurate" }, recall: { decisionFilter: { mode: "shadow" } } }));
  assert.equal(build({ experience: { agents: { main: "aware", default: "alive" } } }), null, "per agent");
  assert.equal(normalizeDecisionFilterConfig(undefined).mode, "on");
});

test("an explicit mode off switches the level gate off on every level, even against a stale snapshot", async () => {
  const { featureEnabled } = await import("../lib/setup/experience-levels.js");
  for (const level of ["accurate", "active", "alive"]) {
    const raw = { experience: { level }, recall: { decisionFilter: { mode: "off" } } };
    assert.equal(featureEnabled(raw, "main", "decisionFilter", { raw, current: true }), false, level);
  }
  const on = { experience: { level: "accurate" }, recall: { decisionFilter: { mode: "on" } } };
  assert.equal(featureEnabled(on, "main", "decisionFilter", { raw: on, current: true }), true);
});

test("the status shows the recall filter as off under the level Aware", async () => {
  const { describeDecisionModel, renderDecisionLine } = await import("../lib/decision/describe.js");
  const env = { TYPESAFE_API_KEY: "ts-test-key" };
  const view = (experience) => {
    const cfg = { experience };
    const client = createDecisionClient({ cfg, env });
    return describeDecisionModel({ cfg, env, client });
  };
  assert.equal(view({ level: "aware" }).uses.recallFilter.mode, "level-off");
  assert.match(renderDecisionLine(view({ level: "aware" }), "de"), /aus \(Stufe Aware\)/);
  assert.equal(view({ level: "accurate" }).uses.recallFilter.mode, "on");
  assert.equal(view(undefined).uses.recallFilter.mode, "on");
});
