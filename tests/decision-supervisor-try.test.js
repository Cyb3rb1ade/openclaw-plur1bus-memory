import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createDecisionSupervisor } from "../adapter/openclaw/local-decision-supervisor.js";
import { createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";
import { makeTempDir } from "./helpers/temp-dir.js";

async function until(predicate) {
  for (let n = 0; n < 200; n++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("state did not settle");
}

test("tryEndpoint answers at once and reports busy work", async t => {
  const dir = makeTempDir("decision-try-");
  let healthy = false;
  const supervisor = createDecisionSupervisor({
    getPort: async () => 32124, restartDelay: 5, probeInterval: 5, startupTimeout: 1_000,
    fetchImpl: async url => (url.endsWith("/health")
      ? Response.json({ status: healthy ? "ok" : "loading" }, { status: healthy ? 200 : 503 })
      : new Response(null, { status: 200 })),
    spawnImpl: () => {
      const child = new EventEmitter();
      child.kill = () => { child.emit("close", 0); return true; };
      return child;
    },
  });
  t.after(() => supervisor.stop());
  assert.equal(supervisor.tryEndpoint("k"), null, "nothing selected");
  supervisor.select({ key: "k", model: "m", threads: 1, prepare: async () => ({ executable: "fixture", gguf: join(dir, "model") }) });
  await until(() => supervisor.snapshot().state === "starting");
  // A synchronous null (not a promise) is the proof that nothing waits.
  assert.equal(supervisor.tryEndpoint("k"), null, "starting server: no waiting");
  healthy = true;
  await until(() => supervisor.snapshot().state === "running");
  assert.equal(supervisor.tryEndpoint("other"), null);
  assert.equal(supervisor.tryEndpoint("k")?.address, "http://127.0.0.1:32124");
  const release = supervisor.beginWork();
  assert.equal(supervisor.busy(), true);
  assert.equal(supervisor.tryEndpoint("k"), null, "busy server is skipped");
  release();
  release();
  assert.equal(supervisor.busy(), false);
  assert.equal(supervisor.tryEndpoint("k")?.address, "http://127.0.0.1:32124");
});

test("forRecall exposes a non-waiting handle and capture fetches count as work", async () => {
  let working = 0;
  const controller = createReminderDecisionController({
    cfg: { reminders: { decider: "local" } }, runtime: {},
    preparation: { status: () => ({ state: "ready" }), prepare: async () => ({}), stop: async () => {} },
    supervisor: {
      select() {}, snapshot: () => ({ state: "running" }), stop: async () => {},
      tryEndpoint: () => (working ? null : { address: "http://127.0.0.1:1", apiKey: "k" }),
      busy: () => working > 0,
      beginWork: () => { working++; return () => { working--; }; },
    },
  });
  const recall = controller.forRecall();
  assert.equal(recall.ready, true);
  assert.equal(recall.tryEndpoint()?.address, "http://127.0.0.1:1");
  const release = recall.beginWork();
  assert.equal(recall.busy(), true);
  assert.equal(recall.tryEndpoint(), null);
  release();
  assert.equal(recall.busy(), false);
  const parser = createReminderDecisionController({
    cfg: { reminders: { decider: "parser" } }, runtime: {},
    preparation: { status: () => ({ state: "ready" }), prepare: async () => ({}), stop: async () => {} },
    supervisor: { select() {}, snapshot: () => ({ state: "idle" }), stop: async () => {} },
  });
  const idle = parser.forRecall();
  assert.equal(idle.ready, false);
  assert.equal(idle.tryEndpoint(), null);
  assert.equal(idle.busy(), false);
});

test("N55-E-2 a server that automatic reminders keep off is not offered to the other uses", async () => {
  const build = (reminders, extra = {}) => {
    let selected = null;
    const controller = createReminderDecisionController({
      cfg: { reminders, ...extra }, runtime: {}, env: {},
      preparation: { status: () => ({ state: "ready" }), prepare: async () => ({}), stop: async () => {} },
      supervisor: {
        select: spec => { selected = spec; }, snapshot: () => ({ state: selected ? "running" : "idle" }), stop: async () => {},
        endpoint: async () => null, tryEndpoint: () => null,
      },
    });
    controller.reconcile();
    return { controller, selected: () => selected };
  };
  const local = { decisionModel: { provider: "local" } };
  const on = build({}, local);
  assert.ok(on.selected());
  assert.equal(on.controller.forCapture().localDecision.ready, true);
  assert.equal(on.controller.snapshot().decision.uses.chunking.available, true);

  const off = build({ autoExtract: false }, local);
  assert.equal(off.selected(), null);
  assert.equal(off.controller.forCapture().localDecision.ready, false);
  assert.equal(off.controller.forRecall().ready, false);
  const { chunking } = off.controller.snapshot().decision.uses;
  assert.deepEqual([chunking.available, chunking.reason], [false, "local-not-ready"]);

  // "auto" moves on to the configured address instead of waiting for a server that never starts.
  const custom = { decisionModel: { provider: "auto", custom: { baseUrl: "http://127.0.0.1:8080" } } };
  assert.equal(build({}, custom).controller.snapshot().decision.route, "local");
  assert.equal(build({ autoExtract: false }, custom).controller.snapshot().decision.route, "custom");
});
