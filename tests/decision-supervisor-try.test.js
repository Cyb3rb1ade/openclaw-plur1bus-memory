import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createDecisionSupervisor } from "../adapter/openclaw/local-decision-supervisor.js";
import { createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";

async function until(predicate) {
  for (let n = 0; n < 200; n++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("state did not settle");
}

test("tryEndpoint answers at once and reports busy work", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "decision-try-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  const started = Date.now();
  assert.equal(supervisor.tryEndpoint("k"), null, "starting server: no waiting");
  assert.ok(Date.now() - started < 50);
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
