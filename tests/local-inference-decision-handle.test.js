/**
 * 7.27.0 (I3): the decision client's `local` route on the shared inference instance.
 * Real runtime and real client against fake servers on 127.0.0.1; no model, no gateway key.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecisionClient } from "../lib/decision/client.js";
import { describeDecisionModel, renderDecisionLine } from "../lib/decision/describe.js";
import { createDecisionHandle, describeDecisionServing } from "../lib/local-inference/decision-handle.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";
import { endpointFor, fakeSlots, startFake } from "./helpers/local-inference-fake.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const PROBE = { timeoutMs: 400, unhealthyAfter: 2, backoffMs: 100, maxBackoffMs: 400, returnAfter: 2, intervalMs: 1000, deepTtlMs: 600000 };
const QUESTIONS = { ping: { type: "noul", instructions: "q", criteria: { true: "t", false: "f" } } };
const ANSWER = { json: { answers: { ping: { type: "noul", noul: 0.7 } } } };
const noop = () => {};

async function servers(t, n = 1, routes = []) {
  const list = [];
  for (let i = 0; i < n; i += 1) list.push(await startFake(routes[i] ?? {}));
  t.after(async () => { for (const fake of list) await fake.close(); });
  return list;
}

function build({ config, slots, env } = {}) {
  const runtime = createInstanceRuntime({
    config: { probe: PROBE, ...config }, slots, env, decisionHandleFactory: createDecisionHandle,
    timers: { setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimeout },
  });
  return runtime;
}

const clientFor = (runtime, base = { ready: false }, cfg = { decisionModel: { provider: "local" } }) =>
  createDecisionClient({ cfg, env: {}, localHandle: () => runtime.decisionHandle(base) });
const inflight = (runtime, index = 0) => runtime.snapshot().endpoints[index].queue.inflight;
const localSlot = (fake, extra = {}) => ({ slot: "chat", state: "running", endpoint: { address: fake.url, apiKey: "local-key" }, model: "d1-2b", ...extra });

test("gpu: the request carries the endpoint's key and model, never the client's placeholder; the lease is released", async (t) => {
  const [fake] = await servers(t, 1, [{ "POST /v1/systemone": () => ANSWER }]);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake, { apiKeyEnv: "GPU_KEY", model: "gpu-model" })] }, env: { GPU_KEY: "real-secret" } });
  await runtime.probe();
  const client = clientFor(runtime);
  const result = await client.ask({ use: "reminder", questions: QUESTIONS, state: "hello" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.route, "local");
  const sent = fake.requests.filter(r => r.path === "/v1/systemone").at(-1);
  assert.equal(sent.auth, "Bearer real-secret");
  assert.equal(sent.body.model, "gpu-model");
  assert.equal(sent.body.state, "hello");
  assert.doesNotMatch(JSON.stringify(fake.requests), /inst-[0-9a-f]{24}/, "the lease token never leaves the process");
  assert.equal(inflight(runtime), 0);
});

test("gpu: an endpoint without a key works (the client needs a key, the token stands in for it)", async (t) => {
  const [fake] = await servers(t, 1, [{ "POST /v1/systemone": () => ANSWER }]);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake, { model: "" })] } });
  await runtime.probe();
  const result = await clientFor(runtime).ask({ use: "reminder", questions: QUESTIONS, state: "x" });
  assert.equal(result.ok, true);
  const sent = fake.requests.filter(r => r.path === "/v1/systemone").at(-1);
  assert.equal(sent.auth, null);
  assert.equal("model" in sent.body, false);
});

test("the lease is released after success, after an error status and after an abort", async (t) => {
  let mode = "ok";
  const [fake] = await servers(t, 1, [{ "POST /v1/systemone": () => (mode === "ok" ? ANSWER : mode === "500" ? { status: 500, json: {} } : { ...ANSWER, delayMs: 300 }) }]);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await runtime.probe();
  const client = clientFor(runtime);
  assert.equal((await client.ask({ use: "reminder", questions: QUESTIONS, state: "a" })).ok, true);
  assert.equal(inflight(runtime), 0, "after success");
  mode = "500";
  const failed = await client.ask({ use: "reminder", questions: QUESTIONS, state: "b" });
  assert.equal(failed.ok, false);
  assert.equal(inflight(runtime), 0, "after an error status");
  assert.equal(runtime.snapshot().endpoints[0].lastCode, "http-500", "the failure is booked against the endpoint");
  mode = "slow";
  const controller = new AbortController();
  const pending = client.ask({ use: "reminder", questions: QUESTIONS, state: "c", signal: controller.signal });
  setTimeout(() => controller.abort(), 40);
  assert.equal((await pending).fallback, "aborted");
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(inflight(runtime), 0, "after an abort");
  assert.equal(runtime.snapshot().endpoints[0].lastCode, "aborted", "a caller's abort is not booked as a timeout");
  assert.equal(runtime.snapshot().endpoints[0].failures, 1, "only the error status counted toward the breaker");
});

test("N59-C-7: a recall that is given up books no failure against the endpoint", async (t) => {
  let slow = false;
  const [fake] = await servers(t, 1, [{ "POST /v1/systemone": () => ({ ...ANSWER, ...(slow ? { delayMs: 300 } : {}) }) }]);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await runtime.probe();
  slow = true;
  for (let i = 0; i < 3; i += 1) {
    const controller = new AbortController();
    const pending = clientFor(runtime).ask({ use: "recallFilter", questions: QUESTIONS, state: "x", budgetMs: 5_000, signal: controller.signal });
    controller.abort();
    assert.equal((await pending).fallback, "aborted");
  }
  const [endpoint] = runtime.snapshot().endpoints;
  assert.deepEqual([endpoint.lastCode, endpoint.failures, endpoint.state], ["aborted", 0, "healthy"]);
  assert.equal(inflight(runtime), 0);
});

test("a request that runs into the time limit is booked as a timeout and frees the lease", async (t) => {
  let slow = false;
  const [fake] = await servers(t, 1, [{ "POST /v1/systemone": () => ({ ...ANSWER, ...(slow ? { delayMs: 500 } : {}) }) }]);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await runtime.probe();
  slow = true;
  const result = await clientFor(runtime).ask({ use: "recallFilter", questions: QUESTIONS, state: "x", budgetMs: 120 });
  assert.equal(result.ok, false);
  assert.equal(result.fallback, "timeout");
  assert.equal(inflight(runtime), 0);
  assert.equal(runtime.snapshot().endpoints[0].lastCode, "timeout");
});

test("estimateMs: the instance's measured time lifts route-too-slow that the 25 s prior would cause", async (t) => {
  const [fake] = await servers(t);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await runtime.probe();
  const base = { ready: true, busy: () => false, tryEndpoint: () => null };
  const withBase = createDecisionClient({ cfg: { decisionModel: { provider: "local" } }, env: {}, localHandle: () => base });
  assert.equal(withBase.peek("recallFilter", { budgetMs: 1500 }).reason, "route-too-slow");
  const view = createDecisionClient({ cfg: { decisionModel: { provider: "local" } }, env: {}, localHandle: () => runtime.decisionHandle(base) }).peek("recallFilter", { budgetMs: 1500 });
  assert.equal(view.reason, null);
  assert.equal(view.available, true);
  assert.ok(view.estimateMs >= 0 && view.estimateMs < 1500);
});

test("an endpoint without the egress acknowledgement is shown as egress-blocked and is never contacted", async (t) => {
  const [fake] = await servers(t);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake, { acknowledge: false })] } });
  await runtime.probe();
  assert.equal(fake.requests.length, 0, "not even a probe goes to an unacknowledged host");
  const base = { ready: false };
  const handle = runtime.decisionHandle(base);
  assert.notEqual(handle, base, "the handle reports why");
  assert.equal(handle.ready, false);
  assert.deepEqual({ ...handle.target(), id: undefined, label: undefined }, { id: undefined, label: undefined, host: fake.host, external: true, acknowledged: false, serving: false });
  const client = clientFor(runtime);
  const view = client.peek("recallFilter", { budgetMs: 1500 });
  assert.equal(view.reason, "egress-blocked");
  assert.equal(view.acknowledged, false);
  assert.equal(view.host, fake.host);
  assert.equal(await handle.endpoint(), null);
  assert.equal(handle.tryEndpoint(), null);
  assert.equal(fake.requests.length, 0);
});

test("the handle is the base handle while the use is off or nothing can serve", async (t) => {
  const [fake] = await servers(t);
  const base = { ready: true };
  assert.equal(build({ config: { uses: { decision: "off" }, endpoints: [endpointFor(fake)] } }).decisionHandle(base), base);
  const unprobed = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  assert.equal(unprobed.decisionHandle(base), base, "an endpoint that was never probed does not serve");
  const localOnly = build({ config: { uses: { decision: "gpu" }, endpoints: [] }, slots: fakeSlots([localSlot(fake)]) });
  await localOnly.probe();
  assert.equal(localOnly.decisionHandle(base), base, "gpu never uses the local slot");
  assert.equal(createDecisionHandle({ runtime: null }), null);
});

test("modes: gpu serves from the external endpoint, local from the running slot, auto prefers the external one", async (t) => {
  const [gpu, local] = await servers(t, 2, [{ "POST /v1/systemone": () => ANSWER }, { "POST /v1/systemone": () => ANSWER }]);
  const slots = fakeSlots([localSlot(local)]);
  const make = mode => build({ config: { uses: { decision: mode }, endpoints: [endpointFor(gpu)] }, slots });
  for (const [mode, expected] of [["gpu", "gpu1"], ["local", "local:chat"], ["auto", "gpu1"]]) {
    const runtime = make(mode);
    await runtime.probe();
    const handle = runtime.decisionHandle({ ready: false });
    assert.equal(handle.target().id, expected, mode);
    assert.equal(handle.target().external, expected === "gpu1");
    const result = await clientFor(runtime).ask({ use: "reminder", questions: QUESTIONS, state: mode });
    assert.equal(result.ok, true, mode);
    const server = expected === "gpu1" ? gpu : local;
    const sent = server.requests.find(r => r.path === "/v1/systemone" && r.body.state === mode);
    assert.ok(sent, mode);
    if (expected === "local:chat") assert.equal(sent.auth, "Bearer local-key", "the managed slot's own key travels in the header");
    assert.equal(sent.body.model, expected === "local:chat" ? "d1-2b" : "m", mode);
  }
});

test("failover and return: after the breaker opens the local slot serves; recovered probes bring the external endpoint back", async (t) => {
  let gpuHealthy = true;
  const [gpu, local] = await servers(t, 2, [
    { "POST /v1/systemone": () => (gpuHealthy ? ANSWER : { status: 500, json: {} }) },
    { "POST /v1/systemone": () => ANSWER },
  ]);
  const runtime = build({ config: { uses: { decision: "auto" }, endpoints: [endpointFor(gpu)] }, slots: fakeSlots([localSlot(local)]) });
  await runtime.probe();
  const client = clientFor(runtime);
  const ask = state => client.ask({ use: "reminder", questions: QUESTIONS, state });
  assert.equal((await ask("one")).ok, true);
  assert.ok(gpu.requests.some(r => r.body.state === "one"));
  gpuHealthy = false;
  assert.equal((await ask("two")).ok, false);
  assert.equal((await ask("three")).ok, false);
  const served = await ask("four");
  assert.equal(served.ok, true, "the next request goes to the local slot");
  assert.ok(local.requests.some(r => r.body.state === "four"));
  assert.equal(gpu.requests.some(r => r.body.state === "four"), false);
  gpuHealthy = true;
  await runtime.probe({ id: "gpu1" });
  await runtime.probe({ id: "gpu1" });
  const back = await ask("five");
  assert.equal(back.ok, true);
  assert.ok(gpu.requests.some(r => r.body.state === "five"), "returned to the external endpoint after returnAfter good probes");
  assert.equal(inflight(runtime), 0);
});

test("a handle's fetch refuses a token it does not know", async (t) => {
  const [fake] = await servers(t);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await runtime.probe();
  const handle = runtime.decisionHandle({ ready: false });
  await assert.rejects(handle.fetch(`${fake.url}/v1/systemone`, { method: "POST", headers: { Authorization: "Bearer nope" }, body: "{}" }), { code: "aborted" });
  const endpoint = await handle.endpoint();
  const release = handle.beginWork();
  await assert.rejects(handle.fetch("https://other.example.com/v1/systemone", { method: "POST", headers: { Authorization: `Bearer ${endpoint.apiKey}` }, body: "{}" }), { code: "url-policy" });
  release();
  release();
  assert.equal(inflight(runtime), 0, "a double release is harmless");
});

test("describeDecisionServing reads the status only: no lease, no request", async (t) => {
  const [fake] = await servers(t);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await runtime.probe();
  const before = fake.requests.length;
  const view = describeDecisionServing(runtime.snapshot());
  assert.equal(view.serving.id, "gpu1");
  assert.equal(view.need, "systemone");
  assert.equal(describeDecisionServing({ uses: { decision: "off" } }).serving, null);
  assert.equal(fake.requests.length, before);
  assert.equal(inflight(runtime), 0);
  assert.equal(runtime.snapshot().endpoints[0].failures, 0);
});

test("describe and the state line name the instance only while it serves", async (t) => {
  const [fake] = await servers(t);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake, { label: "GPU-Host" })] } });
  await runtime.probe();
  const served = describeDecisionModel({ cfg: { decisionModel: { provider: "local" } }, env: {}, client: clientFor(runtime) });
  assert.deepEqual(served.instance, { id: "gpu1", label: "GPU-Host" });
  assert.match(renderDecisionLine(served, "de"), /über Instanz GPU-Host/);
  assert.match(renderDecisionLine(served, "en"), /via instance GPU-Host/);
  const plain = createDecisionClient({ cfg: { decisionModel: { provider: "local" } }, env: {}, localHandle: { ready: false } });
  const view = describeDecisionModel({ cfg: { decisionModel: { provider: "local" } }, env: {}, client: plain });
  assert.equal("instance" in view, false);
  assert.doesNotMatch(renderDecisionLine(view, "de"), /Instanz/);
});

// --- the controller: never two local servers (E-2), same way for capture ----------------------------------------------

function controllerFor(runtime, { prepared = true, cfg = { decisionModel: { provider: "local" } } } = {}) {
  const selects = [];
  const supervisor = {
    select: spec => selects.push(spec), snapshot: () => ({ model: null, state: "idle", errorCode: null }),
    stop: async () => {}, endpoint: async () => null, tryEndpoint: () => null, busy: () => false, beginWork: () => noop,
  };
  const preparation = { status: () => ({ state: prepared ? "ready" : "missing", bytesCompleted: 0, bytesTotal: 1, acceptedAt: null, errorCode: null }), stop: async () => {} };
  const controller = createReminderDecisionController({ cfg, runtime: {}, env: {}, logger: {}, preparation, supervisor, instance: () => runtime });
  return { controller, selects };
}

test("E-2: with uses.decision on, the controller starts no server of its own and ready follows the instance", async (t) => {
  const [fake] = await servers(t);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  const { controller, selects } = controllerFor(runtime);
  controller.reconcile();
  assert.equal(selects.at(-1), null, "no own server although the d1 model is prepared");
  assert.equal(controller.forRecall().ready, false, "a prepared model alone is not a ready route while the own server stays down");
  await runtime.probe();
  controller.reconcile();
  assert.equal(selects.at(-1), null);
  const handle = controller.forRecall();
  assert.equal(handle.ready, true);
  assert.equal(handle.instance, true);
  await controller.stop();
});

test("E-2: with uses.decision off or without an instance the controller selects its own server as in 7.26.2", async (t) => {
  const [fake] = await servers(t);
  const off = build({ config: { uses: { decision: "off" }, endpoints: [endpointFor(fake)] } });
  const withOff = controllerFor(off);
  withOff.controller.reconcile();
  assert.equal(withOff.selects.at(-1)?.model, "d1-2b");
  assert.equal(withOff.controller.forRecall().instance, undefined);
  const none = controllerFor(null);
  none.controller.reconcile();
  assert.equal(none.selects.at(-1)?.model, "d1-2b");
  assert.deepEqual(Object.keys(none.controller.forRecall()).sort(), ["beginWork", "busy", "endpoint", "fetch", "ready", "tryEndpoint"]);
  assert.deepEqual(Object.keys(none.controller.forCapture().localDecision).sort(), ["endpoint", "fetch", "ready"]);
  await withOff.controller.stop();
  await none.controller.stop();
});

test("a provider that cannot use the local route gets no instance handle (jev, custom): ready stays false as in 7.26.2", async (t) => {
  const [fake] = await servers(t);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await runtime.probe();
  for (const provider of ["jev", "custom", "off"]) {
    const { controller } = controllerFor(runtime, { cfg: { decisionModel: { provider } } });
    assert.equal(controller.forRecall().instance, undefined, provider);
    assert.equal(controller.forRecall().ready, false, provider);
    assert.equal(controller.forCapture().localDecision.instance, undefined, provider);
    assert.equal(controller.forCapture().localDecision.ready, false, provider);
    await controller.stop();
  }
  const { controller } = controllerFor(runtime, { cfg: { decisionModel: { provider: "auto" } } });
  assert.equal(controller.forCapture().localDecision.instance, true, "auto without a TypeSafe key may use the instance");
  await controller.stop();
});

test("forCapture().localDecision takes the same way as forRecall()", async (t) => {
  const [fake] = await servers(t, 1, [{ "POST /v1/systemone": () => ANSWER }]);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await runtime.probe();
  const { controller } = controllerFor(runtime);
  const capture = controller.forCapture().localDecision;
  assert.equal(capture.instance, true);
  assert.equal(capture.ready, true);
  const client = createDecisionClient({ cfg: { decisionModel: { provider: "local" } }, env: {}, localHandle: capture });
  const result = await client.ask({ use: "chunking", questions: QUESTIONS, state: "capture-path" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(fake.requests.some(r => r.path === "/v1/systemone" && r.body.state === "capture-path"));
  assert.equal(inflight(runtime), 0);
  await controller.stop();
});

test("the controller looks again when the instance changes and stops listening on stop()", async (t) => {
  const [fake] = await servers(t);
  const runtime = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  const { controller, selects } = controllerFor(runtime);
  controller.reconcile();
  const before = selects.length;
  await runtime.probe();
  assert.ok(selects.length > before, "the probe's state change triggered a reconcile");
  await controller.stop();
  const after = selects.length;
  runtime.replaceConfig({ uses: { decision: "gpu" }, probe: PROBE, endpoints: [endpointFor(fake, { label: "other" })] });
  assert.equal(selects.length, after, "no reconcile after stop");
});

test("the registered instance serves the decision handle by default (no factory has to be injected)", async (t) => {
  const { registerLocalInference } = await import("../adapter/openclaw/register-local-inference.js");
  const { fakeApi, fakeInstallOptions, OWNER } = await import("./helpers/local-inference-registration.js");
  const [fake] = await servers(t);
  const block = { uses: { decision: "gpu" }, probe: { ...PROBE, timeoutMs: 30_000 }, endpoints: [endpointFor(fake)] };
  const host = fakeApi({ configBlock: block });
  const instance = registerLocalInference({ api: host.api, cfg: { localInference: block }, stateRoot: makeTempDir("li-state-"), ...fakeInstallOptions({}) });
  t.after(() => { delete globalThis[OWNER]; });
  const base = { ready: false };
  assert.equal(instance.decisionHandle(base), base, "nothing healthy yet");
  await instance.probe();
  const handle = instance.decisionHandle(base);
  assert.notEqual(handle, base);
  assert.equal(handle.instance, true);
  assert.equal(handle.target().host, fake.host);
});

test("a hot reload hands the owner's controller the new generation's instance", async (t) => {
  const [fake] = await servers(t);
  const first = build({ config: { uses: { decision: "off" }, endpoints: [endpointFor(fake)] } });
  const second = build({ config: { uses: { decision: "gpu" }, endpoints: [endpointFor(fake)] } });
  await second.probe();
  const { controller, selects } = controllerFor(first);
  controller.reconcile();
  assert.equal(selects.at(-1)?.model, "d1-2b");
  controller.attach({ instance: () => second });
  assert.equal(selects.at(-1), null, "the new generation's instance serves: no own server");
  assert.equal(controller.forRecall().instance, true);
  await controller.stop();
});
