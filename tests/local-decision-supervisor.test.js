import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

async function modelFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "decision-supervisor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return realpath(dir);
}

test("supervisor shares a healthy process, retries crashes three times, and stops before switching", async t => {
  const modelDir = await modelFixture(t);
  const gguf = join(modelDir, "fixture-model");
  const processes = [];
  const keyFiles = [];
  const keys = new Set();
  const logs = [];
  let active = 0;
  let healthy = false;
  const supervisor = createDecisionSupervisor({
    getPort: async () => 32123, restartDelay: 5, probeInterval: 5, startupTimeout: 1_000,
    logger: Object.fromEntries(["info", "warn", "debug", "error"].map(level => [level, line => logs.push(line)])),
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, "error");
      if (url === "http://127.0.0.1:32123/v1/models") {
        const key = readFileSync(keyFiles.at(-1), "utf8").trim();
        return new Response(null, { status: opts.headers?.Authorization === "Bearer " + key ? 200 : 401 });
      }
      assert.equal(url, "http://127.0.0.1:32123/health");
      return Response.json({ status: healthy ? "ok" : "loading model" }, { status: healthy ? 200 : 503 });
    },
    spawnImpl: (path, args, opts) => {
      assert.equal(path, "fixture-server");
      assert.deepEqual(args.slice(0, 12), ["-m", gguf, "--host", "127.0.0.1", "--port", "32123", "-t", "2", "-b", "8192", "-ub", "8192"]);
      const keyFile = args[args.indexOf("--api-key-file") + 1];
      assert.equal(dirname(keyFile), modelDir);
      assert.ok(args.includes("--no-webui") && args.includes("--no-slots"));
      if (process.platform !== "win32") assert.equal(statSync(keyFile).mode & 0o777, 0o600);
      const key = readFileSync(keyFile, "utf8").trim();
      assert.ok(/^[a-f0-9]{64}$/.test(key), "key must contain 32 random bytes");
      assert.ok(!args.some(arg => arg.includes(key)), "key must stay out of process arguments");
      assert.ok(!keys.has(key), "each launch must use a new key");
      keys.add(key);
      keyFiles.push(keyFile);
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
    prepare: async () => ({ executable: "fixture-server", gguf }) };
  supervisor.select(spec);
  supervisor.select({ ...spec });
  await until(() => processes.length === 1);
  assert.equal(supervisor.snapshot().state, "starting");
  healthy = true;
  const endpoint = await supervisor.endpoint(spec.key);
  assert.equal(endpoint?.address, "http://127.0.0.1:32123");
  assert.ok(keys.has(endpoint.apiKey), "endpoint exposes the active key to the decider");
  for (let cycle = 1; cycle <= 4; cycle++) {
    processes.at(-1).crash(1);
    await until(() => cycle < 4 ? supervisor.snapshot().state === "running" && processes.length === cycle + 1
      : supervisor.snapshot().state === "failed");
  }
  assert.ok((await supervisor.endpoint(spec.key)) === null, "failed runtime must withhold its endpoint");
  supervisor.select({ ...spec, key: "other" });
  assert.equal((await supervisor.endpoint("other"))?.address, "http://127.0.0.1:32123");
  await supervisor.stop();
  assert.equal(active, 0);
  assert.equal(supervisor.snapshot().state, "idle");
  assert.equal(keyFiles.some(existsSync), false);
  assert.ok(logs.length > 0);
  assert.ok(logs.every(line => [...keys].every(key => !line.includes(key))), "key must stay out of logs");
});

test("health from an unrelated process does not publish an endpoint", async t => {
  const modelDir = await modelFixture(t);
  let probedModels = false;
  let keyFile;
  const realTimeout = AbortSignal.timeout;
  let startupController = null;
  t.mock.method(AbortSignal, "timeout", ms => {
    if (ms !== 100) return realTimeout(ms);
    startupController = new AbortController();
    return startupController.signal;
  });
  const supervisor = createDecisionSupervisor({
    getPort: async () => 32123, startupTimeout: 100, restartDelay: 60_000, probeInterval: 5,
    fetchImpl: async url => {
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      probedModels = url.endsWith("/v1/models");
      if (probedModels) queueMicrotask(() => startupController?.abort(new DOMException("timeout", "TimeoutError")));
      return new Response(null, { status: 404 });
    },
    spawnImpl: (_file, args) => {
      keyFile = args[args.indexOf("--api-key-file") + 1];
      const child = new EventEmitter();
      child.kill = () => child.emit("close", 0);
      return child;
    },
  });
  t.after(() => supervisor.stop());
  supervisor.select({ key: "fixture", model: "fixture", threads: 2,
    prepare: async () => ({ executable: "fixture-server", gguf: join(modelDir, "fixture-model") }) });
  assert.ok((await supervisor.endpoint("fixture")) === null, "health alone must not publish the endpoint");
  assert.equal(probedModels, true);
  assert.equal(supervisor.snapshot().errorCode, "health_timeout");
  assert.equal(existsSync(keyFile), false);
});

test("preparation has its own ten-minute budget and leaves the full startup budget", async t => {
  const modelDir = await modelFixture(t);
  const timeouts = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => {
    timeouts.push(ms);
    return ms === 100 ? new AbortController().signal : timeout(ms);
  });
  const supervisor = createDecisionSupervisor({
    getPort: async () => 32123, startupTimeout: 100,
    fetchImpl: async () => Response.json({ status: "ok" }),
    spawnImpl: () => {
      const child = new EventEmitter();
      child.kill = () => child.emit("close", 0);
      return child;
    },
  });
  t.after(() => supervisor.stop());
  supervisor.select({ key: "fixture", model: "fixture", threads: 2, prepare: async signal => {
    await delay(10, undefined, { signal });
    assert.deepEqual(timeouts, [600_000]);
    return { executable: "fixture-server", gguf: join(modelDir, "fixture-model") };
  } });
  assert.equal((await supervisor.endpoint("fixture"))?.address, "http://127.0.0.1:32123");
  assert.deepEqual(timeouts.slice(0, 2), [600_000, 100]);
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

function fixtureController(cfg, supervisor, modelDir) {
  return createReminderDecisionController({
    cfg, runtime: {}, supervisor,
    preparation: {
      status: () => ({ state: "ready" }),
      prepare: async () => ({ executable: process.execPath, gguf: join(modelDir, "test.gguf") }),
      stop: async () => {},
    },
  });
}

test("manual restart and reapplying the selection each reset an exhausted restart budget", async t => {
  const modelDir = await modelFixture(t);
  const children = [];
  const supervisor = createDecisionSupervisor({
    now: () => 100, getPort: async () => 32123, restartDelay: 1,
    fetchImpl: async () => Response.json({ status: "ok" }),
    spawnImpl: () => {
      const child = new EventEmitter();
      child.kill = () => child.emit("close", 0);
      children.push(child);
      return child;
    },
  });
  const controller = fixtureController({ reminders: { decider: "local", local: { model: "d1-2b", threads: 2 } } }, supervisor, modelDir);
  t.after(() => controller.stop());
  const restart = { operation: "restart" };
  const writes = [];
  const write = async patch => { writes.push(patch); };

  assert.deepEqual(await controller.apply(restart, write), { ok: true, code: "restart_unchanged" });
  assert.equal(children.length, 0);
  controller.reconcile();
  await until(() => supervisor.snapshot().state === "running");
  assert.deepEqual(await controller.apply(restart, write), { ok: true, code: "restart_unchanged" });

  async function exhaustBudget() {
    const first = children.length;
    for (let attempt = 1; attempt <= 4; attempt++) {
      children.at(-1).emit("close", 1);
      if (attempt === 1) {
        assert.deepEqual(await controller.apply(restart, write), { ok: true, code: "restart_unchanged" });
      }
      await until(() => supervisor.snapshot().state === (attempt <= 3 ? "running" : "failed"));
    }
    assert.equal(children.length, first + 3);
    assert.equal(controller.snapshot().route, "parser");
    assert.ok((await controller.forCapture().localDecision.endpoint()) === null, "failed runtime must withhold its endpoint");
  }
  await exhaustBudget();
  assert.deepEqual(await controller.apply(restart), { ok: false, code: "config_write_unavailable" });
  assert.equal(supervisor.snapshot().state, "failed");
  assert.deepEqual(await controller.apply(restart, write), { ok: true, code: "restart_started" });
  assert.equal((await controller.forCapture().localDecision.endpoint())?.address, "http://127.0.0.1:32123");
  assert.equal(children.length, 5);
  assert.deepEqual(writes, []);

  await exhaustBudget();
  const selection = { choice: "local", model: "d1-2b", threads: 2 };
  assert.deepEqual(await controller.apply({ operation: "switch", ...selection }, write), { ok: true, code: "restart_started" });
  assert.equal((await controller.forCapture().localDecision.endpoint())?.address, "http://127.0.0.1:32123");
  assert.equal(children.length, 9);
  assert.deepEqual(writes, [selection]);
  assert.deepEqual(supervisor.snapshot(), { model: "d1-2b", state: "running", errorCode: null });
});

test("Gateway reload retains the same running supervisor and actual gateway_stop releases it", async t => {
  const modelDir = await modelFixture(t);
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
  }), modelDir);
  const first = gatewayHarness("/fixture-decision-reload", cfg, makeController);
  t.after(() => first.hooks.get("gateway_stop")());
  first.service.start();
  first.hooks.get("gateway_start")();
  const address = await first.runtime.forCapture().localDecision.endpoint();
  await first.service.stop();
  const replacement = gatewayHarness("/fixture-decision-reload", cfg, makeController);
  replacement.service.start();
  assert.ok((await replacement.runtime.forCapture().localDecision.endpoint()) === address, "reload must retain the endpoint");
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  await replacement.hooks.get("gateway_stop")();
  assert.equal(stops, 1);
  assert.equal(replacement.runtime.forCapture(), undefined);
});

test("Node loopback fixture authenticates models and exits on Gateway stop", async t => {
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

  const modelDir = await modelFixture(t);
  const children = [];
  const cfg = { reminders: { decider: "local" } };
  const makeController = () => fixtureController(cfg, createDecisionSupervisor({
    restartDelay: 10, probeInterval: 10, startupTimeout: 5_000,
    spawnImpl: (_file, args, opts) => {
      const keyFile = args.includes("--api-key-file") ? args[args.indexOf("--api-key-file") + 1] : "";
      const script = `const http = require("node:http");
        const key = process.argv[2] && require("node:fs").readFileSync(process.argv[2], "utf8").trim();
        http.createServer((req, res) => {
          if (req.url === "/v1/models" && (!key || req.headers.authorization !== "Bearer " + key)) {
            res.writeHead(401);
            return res.end();
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok" }));
        }).listen(Number(process.argv[1]), "127.0.0.1");`;
      const child = spawn(process.execPath, ["-e", script, args[5], keyFile], { ...opts, cwd: process.cwd() });
      children.push(child);
      return child;
    },
  }), modelDir);
  const gateway = gatewayHarness("/fixture-node-decision", cfg, makeController);
  t.after(() => gateway.hooks.get("gateway_stop")());
  gateway.service.start();
  const endpoint = await gateway.runtime.forCapture().localDecision.endpoint();
  assert.ok(endpoint?.address.startsWith("http://127.0.0.1:"));
  assert.equal(children.length, 1);
  await gateway.hooks.get("gateway_stop")();
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);
});
