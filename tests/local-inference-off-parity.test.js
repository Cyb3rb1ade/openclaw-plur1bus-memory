/**
 * Without `localInference` (or with every purpose off) the instance does nothing: no spawn, no fetch, no timer,
 * no owner, and the existing decision and re-embedding surfaces are exactly what 7.26.2 produced (spec chapter 9).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { readdirSync } from "node:fs";
import { createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";
import { registerLocalInference } from "../adapter/openclaw/register-local-inference.js";
import { renderDecisionLine } from "../lib/decision/describe.js";
import { listReembeddingTargets, resolveReembeddingTarget } from "../lib/reembedding/targets.js";
import { current as registryCurrent } from "../lib/local-inference/registry.js";
import { createDecisionHandle } from "../lib/local-inference/decision-handle.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { endpointFor, startFake } from "./helpers/local-inference-fake.js";
import { fakeApi, fakeInstallOptions, OWNER } from "./helpers/local-inference-registration.js";
import { makeTempDir } from "./helpers/temp-dir.js";

/** Count timers and global fetches that originate in the instance code while `run` executes. */
async function observed(run) {
  const seen = { timers: 0, fetch: 0 };
  const { setTimeout: realSetTimeout, setInterval: realSetInterval, fetch: realFetch } = globalThis;
  const wrap = original => (...args) => {
    if (/local-inference|register-local-inference/.test(new Error().stack ?? "")) seen.timers++;
    return original(...args);
  };
  globalThis.setTimeout = wrap(realSetTimeout);
  globalThis.setInterval = wrap(realSetInterval);
  globalThis.fetch = (...args) => { seen.fetch++; return realFetch(...args); };
  try {
    await run(seen);
  } finally {
    Object.assign(globalThis, { setTimeout: realSetTimeout, setInterval: realSetInterval, fetch: realFetch });
  }
  return seen;
}

function countedFetchers(counts) {
  return {
    hostFetch: (...args) => { counts.host++; return fetch(...args); },
    loopbackFetch: () => { counts.loopback++; throw new Error("no loopback fetch expected"); },
    resolveHost: async () => { counts.resolve++; return ["127.0.0.1"]; },
  };
}

test("1. no localInference: no spawn, no fetch, no timer, no owner, no registry handle", async (t) => {
  const stateRoot = makeTempDir("li-off-state-");
  const counters = {};
  const counts = { host: 0, loopback: 0, resolve: 0 };
  const host = fakeApi();
  const seen = await observed(async () => {
    const instance = registerLocalInference({ api: host.api, cfg: {}, stateRoot, ...fakeInstallOptions(counters),
      runtimeOptions: { fetchers: countedFetchers(counts) } });
    instance.registerLifecycle();
    await host.handlers.get("gateway_start")();
    await delay(30);
    assert.equal(instance.snapshot().configured, false);
    assert.equal(instance.snapshot().awake, false);
    const base = { ready: true };
    assert.equal(instance.decisionHandle(base), base, "the decision handle is the base handle");
    assert.equal(instance.tryAcquire("decision", { need: "systemone" }), null);
    await host.handlers.get("gateway_stop")();
  });
  t.after(() => { delete globalThis[OWNER]; });
  assert.equal(counters.spawn, undefined);
  assert.deepEqual(counts, { host: 0, loopback: 0, resolve: 0 });
  assert.deepEqual(seen, { timers: 0, fetch: 0 });
  assert.equal(globalThis[OWNER], undefined);
  assert.equal(registryCurrent(), null);
  assert.deepEqual(readdirSync(stateRoot), [], "no file or directory is created in the state root");
});

test("7. purposes off with endpoints present: nothing runs in the background, only probe on command sends requests", async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const stateRoot = makeTempDir("li-off-state-");
  const counters = {};
  const counts = { host: 0, loopback: 0, resolve: 0 };
  const block = { uses: { decision: "off", embeddingTarget: "off" }, endpoints: [endpointFor(fake)] };
  const host = fakeApi({ configBlock: block });
  let instance;
  const seen = await observed(async () => {
    instance = registerLocalInference({ api: host.api, cfg: { localInference: block }, stateRoot, ...fakeInstallOptions(counters),
      runtimeOptions: { fetchers: countedFetchers(counts) } });
    instance.registerLifecycle();
    await host.handlers.get("gateway_start")();
    await delay(80);
  });
  t.after(async () => { await host.handlers.get("gateway_stop")?.(); delete globalThis[OWNER]; });
  assert.equal(seen.timers, 0, "no scheduler timer while every purpose is off");
  assert.equal(fake.requests.length, 0);
  assert.equal(counts.host, 0);
  assert.equal(counters.spawn, undefined);
  const probed = await instance.apply({ operation: "probe", id: "gpu1" });
  assert.equal(probed.ok, true);
  assert.ok(fake.requests.length > 0, "a probe on command does send requests");
  assert.equal(counters.spawn, undefined);
});

test("2. the decision status keeps its 7.26.2 shape and text; the instance adds nothing to it", () => {
  const controller = createReminderDecisionController({ cfg: {}, runtime: null, env: {}, logger: {},
    preparation: { status: () => ({ state: "missing", bytesCompleted: 0, bytesTotal: 1, acceptedAt: null, errorCode: null }), stop: async () => {} },
    supervisor: { select() {}, snapshot: () => ({ model: null, state: "idle", errorCode: null }), stop: async () => {} } });
  const snapshot = controller.snapshot();
  assert.equal(Object.keys(snapshot).join(","), "supported,enabled,mode,route,selectedModel,activeModel,threads,typesafeAvailable,customConfigured,decision,models");
  assert.equal(Object.keys(snapshot.decision).join(","), "provider,source,route,host,external,acknowledged,custom,typesafe,uses,stats");
  assert.equal(renderDecisionLine(snapshot.decision, "de"),
    "Decision-Modell: aus (Zeitparser) (auto). Nutzungen: Erinnerungen aus, Aufteilung kein Schlüssel, Emotion kein Schlüssel, Recall-Filter aus.");
  assert.equal(renderDecisionLine(snapshot.decision, "en"),
    "Decision model: off (time parser) (auto). Uses: reminders off, chunking no key, emotion no key, recall filter off.");
  assert.doesNotMatch(JSON.stringify(snapshot), /instance|localInference/i);
});

test("3. re-embedding targets are the same without an instance and an instance profile is unknown", () => {
  const listed = listReembeddingTargets();
  assert.ok(listed.targets.length > 0);
  assert.ok(listed.targets.every(target => target.kind !== "instance" && target.provider !== "local-inference"));
  assert.doesNotMatch(JSON.stringify(listed), /instance-|local-inference/);
  assert.throws(() => resolveReembeddingTarget({ profile: "instance-gemma2-768" }), { code: "target_unknown" });
});

test("the plugin registers the instance before the decision registration and hands it over as instance()", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../adapter/openclaw/plugin.js", import.meta.url), "utf8");
  const instanceAt = source.indexOf("registerLocalInference({");
  const decisionAt = source.indexOf("registerLocalDecision({");
  assert.ok(instanceAt > 0 && instanceAt < decisionAt);
  assert.match(source, /instance: \(\) => localInferenceRuntime\?\.runtime\(\) \?\? null/);
  const gateway = await readFile(new URL("../adapter/openclaw/register-gateway.js", import.meta.url), "utf8");
  assert.match(gateway, /localInferenceRuntime\?\.registerLifecycle\(\)/);
});

test("4. I3: without an instance (or with uses.decision off) the controller's handles keep their 7.26.2 shape and the client its keys", async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const preparation = { status: () => ({ state: "ready", bytesCompleted: 0, bytesTotal: 1, acceptedAt: null, errorCode: null }), stop: async () => {} };
  const selects = [];
  const supervisor = { select: spec => selects.push(spec), snapshot: () => ({ model: null, state: "idle", errorCode: null }), stop: async () => {},
    endpoint: async () => null, tryEndpoint: () => null, busy: () => false, beginWork: () => () => {} };
  const off = createInstanceRuntime({ config: { uses: { decision: "off" }, endpoints: [endpointFor(fake)] }, decisionHandleFactory: createDecisionHandle });
  for (const instance of [undefined, null, () => null, () => off]) {
    selects.length = 0;
    const controller = createReminderDecisionController({ cfg: { decisionModel: { provider: "local" } }, runtime: {}, env: {}, logger: {}, preparation, supervisor, instance });
    controller.reconcile();
    assert.equal(selects.at(-1)?.model, "d1-2b", "the own server is selected exactly as before");
    assert.deepEqual(Object.keys(controller.forRecall()).sort(), ["beginWork", "busy", "endpoint", "fetch", "ready", "tryEndpoint"]);
    assert.deepEqual(Object.keys(controller.forCapture().localDecision).sort(), ["endpoint", "fetch", "ready"]);
    assert.equal(controller.forRecall().ready, true);
    const described = controller.snapshot().decision;
    assert.equal("instance" in described, false);
    await controller.stop();
  }
  assert.equal(fake.requests.length, 0, "an instance with the use off sends nothing");
});

test("5. I3: embedding.provider other than local-inference is normalised as before and the instance is not consulted", async () => {
  const { normalizeEmbeddingConfig } = await import("../lib/providers/config-normalize.js");
  const normalized = normalizeEmbeddingConfig({ provider: "openai", dimensions: 1536 });
  assert.equal("instance" in normalized, false);
  assert.equal(normalized.provider, "openai");
  assert.equal(registryCurrent(), null);
});

test("8. (I4) without localInference the status method, the state line, the projection and the CLI plan cause no timer, no fetch and no owner", async (t) => {
  const stateRoot = makeTempDir("li-off-state-");
  const { registerInstanceApi } = await import("../adapter/openclaw/register-instance-api.js");
  const { renderInstanceLine, describeInstance } = await import("../lib/local-inference/view.js");
  const { buildControlPlaneProjection } = await import("../lib/control-plane-projection.js");
  const counters = {};
  const counts = { host: 0, loopback: 0, resolve: 0 };
  const host = fakeApi();
  const methods = new Map();
  const seen = await observed(async () => {
    const instance = registerLocalInference({ api: host.api, cfg: {}, stateRoot, ...fakeInstallOptions(counters),
      runtimeOptions: { fetchers: countedFetchers(counts) } });
    instance.registerLifecycle();
    registerInstanceApi({ api: { registerGatewayMethod: (name, handler) => methods.set(name, handler) }, instance });
    let status;
    await methods.get("plur1bus.instance.status")({ params: undefined, respond: (_ok, value) => { status = value; } });
    assert.equal(status.configured, false);
    assert.equal(renderInstanceLine(instance.snapshot(), "de"), "");
    assert.equal(describeInstance(instance.snapshot()), null);
    const projection = buildControlPlaneProjection({ config: {}, localInference: describeInstance(instance.snapshot()) });
    assert.ok(!Object.hasOwn(projection, "localInference"));
    await delay(30);
    await host.handlers.get("gateway_stop")?.();
  });
  t.after(() => { delete globalThis[OWNER]; });
  assert.equal(counters.spawn, undefined);
  assert.deepEqual(counts, { host: 0, loopback: 0, resolve: 0 });
  assert.deepEqual(seen, { timers: 0, fetch: 0 });
  assert.equal(globalThis[OWNER], undefined);
  assert.deepEqual(readdirSync(stateRoot), [], "no file or directory is created in the state root");
});
