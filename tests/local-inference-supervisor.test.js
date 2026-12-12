import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createInstanceSupervisor, instanceThreads } from "../adapter/openclaw/local-inference-supervisor.js";

async function until(predicate) {
  for (let n = 0; n < 300; n++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("state did not settle");
}

async function fixtureDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "inference-supervisor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return realpath(dir);
}

/** Fake llama-server processes and a fake HTTP side that answers health and the authenticated model list. */
function harness(t, { dir, ports = [41001, 41002, 41003], priority } = {}) {
  const spawned = [];
  const logs = [];
  let nextPort = 0;
  const keyOf = file => readFileSync(file, "utf8").trim();
  const supervisor = createInstanceSupervisor({
    restartDelay: 5, probeInterval: 5, startupTimeout: 1_000,
    getPort: async () => ports[nextPort++ % ports.length],
    logger: Object.fromEntries(["info", "warn", "debug", "error"].map(level => [level, line => logs.push(`${level}:${line}`)])),
    setPriority: priority,
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, "error");
      const parsed = new URL(url);
      assert.equal(parsed.hostname, "127.0.0.1");
      const child = spawned.findLast(entry => entry.port === Number(parsed.port));
      if (!child) return new Response(null, { status: 502 });
      if (parsed.pathname === "/health") return Response.json({ status: "ok" });
      return new Response(null, { status: opts.headers?.Authorization === `Bearer ${keyOf(child.keyFile)}` ? 200 : 401 });
    },
    spawnImpl: (path, args, opts) => {
      assert.equal(path, "fixture-server");
      assert.equal(opts.stdio, "ignore");
      assert.equal(opts.shell, false);
      const arg = name => args[args.indexOf(name) + 1];
      const keyFile = arg("--api-key-file");
      const child = new EventEmitter();
      Object.assign(child, { pid: 4000 + spawned.length, args, keyFile, port: Number(arg("--port")), host: arg("--host"), threads: Number(arg("-t")),
        gguf: arg("-m"), env: opts.env });
      child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
      child.crash = code => child.emit("close", code);
      spawned.push(child);
      return child;
    },
  });
  t.after(() => supervisor.stop());
  return { supervisor, spawned, logs, keyOf, dir };
}

const spec = (dir, slot, extra = {}) => ({ key: `${slot}:1`, model: slot === "chat" ? "d1-2b" : "gemma", profileId: slot === "embedding" ? "emb" : null,
  artifactSha256: "a".repeat(64), threads: 2, prepare: async () => ({ executable: "fixture-server", gguf: join(dir, `${slot}.gguf`) }), ...extra });

test("a chat slot runs on 127.0.0.1 with a per-start key file that is private and gone afterwards", async (t) => {
  const dir = await fixtureDir(t);
  const { supervisor, spawned, logs, keyOf } = harness(t, { dir });
  supervisor.select("chat", spec(dir, "chat"));
  supervisor.select("chat", spec(dir, "chat"));
  const endpoint = await supervisor.endpoint("chat");
  assert.equal(spawned.length, 1, "the same key keeps one process");
  const [child] = spawned;
  assert.equal(child.host, "127.0.0.1");
  assert.equal(endpoint.address, "http://127.0.0.1:41001");
  assert.deepEqual(child.args.slice(0, 12), ["-m", join(dir, "chat.gguf"), "--host", "127.0.0.1", "--port", "41001", "-t", "2", "-b", "8192", "-ub", "8192"]);
  assert.ok(child.args.includes("--no-webui") && child.args.includes("--no-slots"));
  assert.ok(!child.args.includes("--embeddings"), "the chat slot is no embedding server");
  assert.equal(dirname(child.keyFile), dir);
  if (process.platform !== "win32") assert.equal(statSync(child.keyFile).mode & 0o777, 0o600);
  assert.match(keyOf(child.keyFile), /^[a-f0-9]{64}$/);
  assert.equal(endpoint.apiKey, keyOf(child.keyFile));
  assert.ok(!child.args.some(arg => arg.includes(endpoint.apiKey)), "the key stays out of the arguments");
  assert.deepEqual(Object.keys(child.env).filter(key => !["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LD_LIBRARY_PATH"].includes(key)), []);
  await supervisor.stop();
  assert.equal(existsSync(child.keyFile), false);
  assert.ok(logs.every(line => !line.includes(endpoint.apiKey)));
});

test("the embedding slot adds the embedding flags, pooling and the token cap", async (t) => {
  const dir = await fixtureDir(t);
  const { supervisor, spawned } = harness(t, { dir });
  supervisor.select("embedding", spec(dir, "embedding", { embedding: { pooling: "cls", tokenCap: 2048 } }));
  await supervisor.endpoint("embedding");
  const { args } = spawned[0];
  assert.deepEqual(args.slice(args.indexOf("--embeddings")), ["--embeddings", "--pooling", "cls", "-c", "2048"]);
  supervisor.select("embedding", spec(dir, "embedding", { key: "e2", embedding: { pooling: "mean", tokenCap: null } }));
  await until(() => spawned.length === 2);
  assert.deepEqual(spawned[1].args.slice(spawned[1].args.indexOf("--embeddings")), ["--embeddings", "--pooling", "mean"]);
});

test("both slots run side by side, are listed for the runtime and report changes", async (t) => {
  const dir = await fixtureDir(t);
  const { supervisor, spawned } = harness(t, { dir });
  let changes = 0;
  const off = supervisor.onChange(() => changes++);
  assert.deepEqual(supervisor.list(), []);
  supervisor.select("chat", spec(dir, "chat"));
  supervisor.select("embedding", spec(dir, "embedding"));
  await supervisor.endpoint("chat");
  await supervisor.endpoint("embedding");
  assert.equal(spawned.length, 2);
  assert.notEqual(spawned[0].port, spawned[1].port);
  const list = supervisor.list();
  assert.deepEqual(list.map(entry => [entry.slot, entry.state, entry.endpoint?.address.startsWith("http://127.0.0.1:")]), [["chat", "running", true], ["embedding", "running", true]]);
  assert.equal(list[1].profileId, "emb");
  assert.ok(changes >= 4);
  await supervisor.stopSlot("chat");
  assert.deepEqual(supervisor.list().map(entry => entry.slot), ["embedding"]);
  assert.equal(supervisor.snapshot().chat.state, "idle");
  assert.equal(supervisor.tryEndpoint("embedding")?.address.startsWith("http://127.0.0.1:"), true);
  supervisor.beginWork("embedding");
  assert.equal(supervisor.tryEndpoint("embedding"), null, "a busy slot is not handed out without waiting");
  off();
});

test("at most three restarts in ten minutes, then failed until an admin restart", async (t) => {
  const dir = await fixtureDir(t);
  const { supervisor, spawned } = harness(t, { dir });
  supervisor.select("chat", spec(dir, "chat"));
  await supervisor.endpoint("chat");
  for (let cycle = 1; cycle <= 3; cycle++) {
    spawned.at(-1).crash(1);
    await until(() => supervisor.snapshot().chat.state === "running" && spawned.length === cycle + 1);
  }
  spawned.at(-1).crash(1);
  await until(() => supervisor.snapshot().chat.state === "failed");
  assert.equal(spawned.length, 4);
  assert.equal(supervisor.snapshot().chat.errorCode, "runtime_exit");
  assert.equal(supervisor.list()[0].endpoint, null);
  assert.equal(supervisor.restart("embedding"), false);
  assert.equal(supervisor.restart("chat"), true);
  await until(() => supervisor.snapshot().chat.state === "running");
  assert.equal(spawned.length, 5);
});

test("an invalid artifact fails at once and does not spawn", async (t) => {
  const dir = await fixtureDir(t);
  const { supervisor, spawned } = harness(t, { dir });
  supervisor.select("chat", spec(dir, "chat", { prepare: async () => { throw Object.assign(new Error("x"), { code: "artifact_invalid" }); } }));
  await until(() => supervisor.snapshot().chat.state === "failed");
  assert.equal(spawned.length, 0);
  assert.equal(supervisor.snapshot().chat.errorCode, "artifact_invalid");
});

test("the process priority is lowered after the start and a failure only reaches the debug log", async (t) => {
  const dir = await fixtureDir(t);
  const calls = [];
  const { supervisor, logs } = harness(t, { dir, priority: (pid, level) => { calls.push([pid, level]); throw new Error("EPERM"); } });
  supervisor.select("chat", spec(dir, "chat"));
  await supervisor.endpoint("chat");
  assert.deepEqual(calls, [[4000, 10]]);
  assert.ok(logs.some(line => line.startsWith("debug:") && line.includes("set_priority_failed")));
  assert.ok(!logs.some(line => line.startsWith("warn:") && line.includes("priority")));
});

test("an unselected supervisor never spawns", async (t) => {
  const dir = await fixtureDir(t);
  const { supervisor, spawned } = harness(t, { dir });
  supervisor.select("chat", null);
  await supervisor.stop();
  assert.equal(spawned.length, 0);
  assert.equal(supervisor.snapshot().chat.state, "idle");
  assert.throws(() => supervisor.select("other", null), { code: "invalid_model" });
});

test("thread counts: defaults per slot, sum at most cores - 2, at least one each", () => {
  assert.deepEqual(instanceThreads({ slots: ["chat"], cores: 16 }), { chat: 4 });
  assert.deepEqual(instanceThreads({ slots: ["chat", "embedding"], cores: 16 }), { chat: 4, embedding: 2 });
  assert.deepEqual(instanceThreads({ slots: ["chat", "embedding"], cores: 6 }), { chat: 2, embedding: 2 });
  assert.deepEqual(instanceThreads({ slots: ["chat", "embedding"], cores: 4 }), { chat: 1, embedding: 1 });
  assert.deepEqual(instanceThreads({ slots: ["chat", "embedding"], cores: 2 }), { chat: 1, embedding: 1 });
  assert.deepEqual(instanceThreads({ slots: ["chat"], cores: 1 }), { chat: 1 });
  const wide = instanceThreads({ threads: 64, slots: ["chat", "embedding"], cores: 12 });
  assert.equal(wide.chat + wide.embedding, 10);
  assert.deepEqual(instanceThreads({ threads: 3, slots: ["chat"], cores: 12 }), { chat: 3 });
  assert.deepEqual(instanceThreads({ slots: [], cores: 12 }), {});
});
