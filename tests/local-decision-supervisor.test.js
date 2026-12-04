import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { registerLocalDecision, createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";
import { setTimeout as delay } from "node:timers/promises";
import { createDecisionSupervisor } from "../adapter/openclaw/local-decision-supervisor.js";

async function until(predicate) {
  for (let n = 0; n < 200; n++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("runtime state did not settle");
}

test("supervisor shares a healthy process, retries crashes three times, and stops before switching", async t => {
  const processes = [];
  let active = 0;
  let healthy = false;
  const supervisor = createDecisionSupervisor({
    getPort: async () => 32123, restartDelay: 5, probeInterval: 5, startupTimeout: 1_000,
    fetchImpl: async (url, opts) => {
      assert.equal(url, "http://127.0.0.1:32123/health");
      assert.equal(opts.redirect, "error");
      return Response.json({ status: healthy ? "ok" : "loading model" }, { status: healthy ? 200 : 503 });
    },
    spawnImpl: (path, args, opts) => {
      assert.equal(path, "fixture-server");
      assert.deepEqual(args, ["-m", "fixture-model", "--host", "127.0.0.1", "--port", "32123", "-t", "2", "-b", "8192", "-ub", "8192"]);
      assert.equal(opts.stdio, "ignore");
      assert.equal(opts.shell, false);
      assert.equal(active++, 0);
      const child = new EventEmitter();
      child.kill = () => { child.crash(0); return true; };
      child.crash = code => { active--; child.emit("close", code); };
      processes.push(child);
      return child;
    },
  });
  t.after(() => supervisor.stop());
  const spec = { key: "fixture", model: "fixture", threads: 2,
    prepare: async () => ({ executable: "fixture-server", gguf: "fixture-model" }) };
  supervisor.select(spec);
  supervisor.select({ ...spec });
  await until(() => processes.length === 1);
  assert.equal(supervisor.snapshot().state, "starting");
  healthy = true;
  assert.equal(await supervisor.endpoint(spec.key), "http://127.0.0.1:32123");
  for (let cycle = 1; cycle <= 4; cycle++) {
    processes.at(-1).crash(1);
    await until(() => cycle < 4 ? supervisor.snapshot().state === "running" && processes.length === cycle + 1
      : supervisor.snapshot().state === "failed");
  }
  assert.equal(await supervisor.endpoint(spec.key), null);
  supervisor.select({ ...spec, key: "other" });
  assert.equal(await supervisor.endpoint("other"), "http://127.0.0.1:32123");
  await supervisor.stop();
  assert.equal(active, 0);
  assert.equal(supervisor.snapshot().state, "idle");
});

function gatewayHarness(root, cfg, createController) {
  const hooks = new Map();
  const services = [];
  const runtime = registerLocalDecision({
    api: { on: (name, handler) => hooks.set(name, handler), registerService: service => services.push(service) },
    cfg, stateRoot: root, createController,
  });
  runtime.registerLifecycle();
  return { runtime, hooks, service: services[0] };
}

function fixtureController(cfg, supervisor) {
  return createReminderDecisionController({
    cfg, runtime: {}, supervisor,
    preparation: {
      status: () => ({ state: "ready" }),
      prepare: async () => ({ executable: process.execPath, gguf: "test.gguf" }),
      stop: async () => {},
    },
  });
}

test("Gateway reload retains the same running supervisor and actual gateway_stop releases it", async t => {
  let starts = 0;
  let stops = 0;
  const cfg = { reminders: { decider: "local" } };
  const makeController = () => fixtureController(cfg, createDecisionSupervisor({
    getPort: async () => 32123,
    fetchImpl: async () => Response.json({ status: "ok" }),
    spawnImpl: () => {
      starts++;
      const child = new EventEmitter();
      child.kill = () => { stops++; child.emit("close", 0); };
      return child;
    },
  }));
  const first = gatewayHarness("/fixture-decision-reload", cfg, makeController);
  t.after(() => first.hooks.get("gateway_stop")());
  first.service.start();
  first.hooks.get("gateway_start")();
  const address = await first.runtime.forCapture().localDecision.endpoint();
  await first.service.stop();
  const replacement = gatewayHarness("/fixture-decision-reload", cfg, makeController);
  replacement.service.start();
  assert.equal(await replacement.runtime.forCapture().localDecision.endpoint(), address);
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  await replacement.hooks.get("gateway_stop")();
  assert.equal(stops, 1);
  assert.equal(replacement.runtime.forCapture(), undefined);
});

test("Node loopback fixture exposes health and exits on Gateway stop", async t => {
  const probe = createServer();
  try {
    await new Promise((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code)) throw error;
    t.skip("Sandbox forbids listening on loopback");
    return;
  }
  await new Promise(resolve => probe.close(resolve));

  const children = [];
  const cfg = { reminders: { decider: "local" } };
  const makeController = () => fixtureController(cfg, createDecisionSupervisor({
    restartDelay: 10, probeInterval: 10, startupTimeout: 5_000,
    spawnImpl: (_file, args, opts) => {
      const script = `const http = require("node:http");
        http.createServer((req, res) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok" }));
        }).listen(Number(process.argv[1]), "127.0.0.1");`;
      const child = spawn(process.execPath, ["-e", script, args[5]], { ...opts, cwd: process.cwd() });
      children.push(child);
      return child;
    },
  }));
  const gateway = gatewayHarness("/fixture-node-decision", cfg, makeController);
  t.after(() => gateway.hooks.get("gateway_stop")());
  gateway.service.start();
  const address = await gateway.runtime.forCapture().localDecision.endpoint();
  assert.ok(address?.startsWith("http://127.0.0.1:"));
  assert.equal(children.length, 1);
  await gateway.hooks.get("gateway_stop")();
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);
});
