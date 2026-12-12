import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { registerLocalInference } from "../adapter/openclaw/register-local-inference.js";
import { current as registryCurrent } from "../lib/local-inference/registry.js";
import { fakeApi, fakeInstallOptions, OWNER } from "./helpers/local-inference-registration.js";

async function until(predicate) {
  for (let n = 0; n < 300; n++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("state did not settle");
}

async function setup(t, { configBlock } = {}) {
  const stateRoot = await mkdtemp(join(tmpdir(), "inference-registration-"));
  const counters = {};
  const host = fakeApi({ configBlock });
  const instance = registerLocalInference({ api: host.api, cfg: configBlock === undefined ? {} : { localInference: configBlock }, stateRoot, ...fakeInstallOptions(counters) });
  t.after(async () => {
    await host.handlers.get("gateway_stop")?.();
    delete globalThis[OWNER];
    await rm(stateRoot, { recursive: true, force: true });
  });
  return { stateRoot, counters, host, instance };
}

test("admin operations need the lifecycle; before it nothing answers", async (t) => {
  const { instance } = await setup(t);
  assert.deepEqual(await instance.apply({ operation: "start", slot: "chat" }), { ok: false, code: "runtime_unavailable" });
  assert.equal(globalThis[OWNER], undefined);
});

test("install, start and stop through the admin path: only the stored target state runs the server, gateway_stop ends it", async (t) => {
  const { counters, host, instance } = await setup(t);
  instance.registerLifecycle();
  host.handlers.get("gateway_start")();
  await delay(20);
  assert.equal(globalThis[OWNER], undefined, "an unconfigured instance publishes no owner");
  assert.equal(counters.spawn, undefined);

  const installed = await instance.apply({ operation: "install", slot: "chat", acceptLicense: true });
  assert.equal(installed.code, "install_started");
  assert.ok(globalThis[OWNER], "an explicit admin operation brings the instance up");
  await until(() => instance.snapshot().slots.chat.files.state === "ready");
  await delay(20);
  assert.equal(counters.spawn, undefined, "an installed model alone starts nothing");

  assert.equal((await instance.apply({ operation: "start", slot: "chat" })).code, "started");
  assert.equal(host.stored().local.slots.chat.run, true);
  await until(() => instance.snapshot().slots.chat.process.state === "running");
  assert.equal(counters.spawn, 1);
  const child = counters.children[0];
  assert.ok(existsSync(child.keyFile));
  assert.equal(instance.snapshot().instance.local?.some?.(slot => slot.id === "local:chat") ?? true, true);

  assert.equal((await instance.apply({ operation: "stop", slot: "chat" })).code, "stopped");
  assert.equal(instance.snapshot().slots.chat.process.state, "idle");
  assert.equal(existsSync(child.keyFile), false);
  assert.equal(counters.spawn, 1);

  await instance.apply({ operation: "start", slot: "chat" });
  await until(() => counters.spawn === 2);
  await host.handlers.get("gateway_stop")();
  assert.equal(globalThis[OWNER], undefined);
  assert.equal(existsSync(counters.children[1].keyFile), false);
});

test("a configured start with run true brings the stored target state up at gateway_start, a reload keeps the process", async (t) => {
  const first = await setup(t);
  first.instance.registerLifecycle();
  await first.instance.apply({ operation: "install", slot: "chat", acceptLicense: true });
  await until(() => first.instance.snapshot().slots.chat.files.state === "ready");
  await first.instance.apply({ operation: "start", slot: "chat" });
  await until(() => first.counters.spawn === 1);

  // The next generation registers while the old owner is alive: it takes over and does not spawn a second process.
  const secondCounters = {};
  const second = registerLocalInference({ api: first.host.api, cfg: { localInference: first.host.stored() }, stateRoot: first.stateRoot, ...fakeInstallOptions(secondCounters) });
  second.registerLifecycle();
  first.host.handlers.get("gateway_start")();
  await delay(30);
  assert.equal(first.counters.spawn, 1);
  assert.equal(secondCounters.spawn, undefined);
  assert.ok(globalThis[OWNER]);
  assert.equal(registryCurrent(), second.runtime(), "the registry follows the generation that owns the controller");
  await first.host.handlers.get("gateway_stop")();
  assert.equal(registryCurrent(), null);

  // A fresh process with the stored target state and the installed files starts the slot at gateway_start, and only then.
  const thirdCounters = {};
  const third = registerLocalInference({ api: first.host.api, cfg: { localInference: first.host.stored() }, stateRoot: first.stateRoot, ...fakeInstallOptions(thirdCounters) });
  third.registerLifecycle();
  assert.equal(thirdCounters.spawn, undefined, "registering starts nothing");
  first.host.handlers.get("gateway_start")();
  await until(() => thirdCounters.spawn === 1);
  assert.equal(globalThis[OWNER].controller.supervisor.snapshot().chat.model, "d1-2b");
});

test("a reload stops the previous generation's runtime scheduler", async (t) => {
  const timersSpy = () => {
    const spy = { active: new Set(), created: 0 };
    spy.setTimeout = (fn, ms) => { spy.created++; const timer = setTimeout(() => { spy.active.delete(timer); fn(); }, ms); spy.active.add(timer); return timer; };
    spy.clearTimeout = (timer) => { spy.active.delete(timer); clearTimeout(timer); };
    return spy;
  };
  const block = { uses: { decision: "local" } };
  const firstTimers = timersSpy();
  const secondTimers = timersSpy();
  const stateRoot = await mkdtemp(join(tmpdir(), "inference-registration-"));
  t.after(async () => { delete globalThis[OWNER]; await rm(stateRoot, { recursive: true, force: true }); });
  const host = fakeApi({ configBlock: block });
  const first = registerLocalInference({ api: host.api, cfg: { localInference: block }, stateRoot, ...fakeInstallOptions({}), runtimeOptions: { timers: firstTimers } });
  first.registerLifecycle();
  host.handlers.get("gateway_start")();
  await until(() => firstTimers.created > 0);
  assert.ok(firstTimers.active.size > 0, "the first generation's scheduler runs");

  const second = registerLocalInference({ api: host.api, cfg: { localInference: block }, stateRoot, ...fakeInstallOptions({}), runtimeOptions: { timers: secondTimers } });
  second.registerLifecycle();
  host.handlers.get("gateway_start")();
  await until(() => secondTimers.created > 0);
  assert.equal(firstTimers.active.size, 0, "the old generation keeps no timer after the takeover");
  assert.ok(secondTimers.active.size > 0);
  await host.handlers.get("gateway_stop")();
  assert.equal(secondTimers.active.size, 0);
});
