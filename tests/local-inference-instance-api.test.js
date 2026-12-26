/**
 * 7.27.0 package I4: the Gateway methods and the CLI `openclaw plur1bus instance <verb>`.
 * Everything is injected: a fake api, a fake gateway call, no process, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import {
  INSTANCE_ADMIN_METHOD, INSTANCE_STATUS_METHOD, INSTANCE_VERBS, planInstanceCommand, registerInstanceApi, registerInstanceCli,
} from "../adapter/openclaw/register-instance-api.js";
import { registerMaintenanceCli } from "../adapter/openclaw/register-commands.js";
import { INSTANCE_OPERATIONS, registerLocalInference } from "../adapter/openclaw/register-local-inference.js";
import { fakeApi, fakeInstallOptions, OWNER } from "./helpers/local-inference-registration.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { MAX_CUSTOM_TIMEOUT_MS } from "../lib/decision/endpoint-policy.js";

const SECRET = "sk-test-SECRET-VALUE-0123456789";
const HASH = "a".repeat(64);

function recordingApi() {
  const methods = new Map();
  return { methods, api: { registerGatewayMethod: (name, handler, options) => methods.set(name, { handler, options }) } };
}
async function call(methods, name, params) {
  let body;
  await methods.get(name).handler({ params, respond: (_ok, value) => { body = value; } });
  return body;
}

test("the status method is operator.read, the admin method operator.admin, and neither takes another scope", () => {
  const { api, methods } = recordingApi();
  assert.equal(registerInstanceApi({ api, instance: { snapshot: () => ({}), apply: async () => ({}) } }), true);
  assert.deepEqual(methods.get(INSTANCE_STATUS_METHOD).options, { scope: "operator.read" });
  assert.deepEqual(methods.get(INSTANCE_ADMIN_METHOD).options, { scope: "operator.admin" });
  assert.equal(INSTANCE_STATUS_METHOD, "plur1bus.instance.status");
  assert.equal(INSTANCE_ADMIN_METHOD, "plur1bus.instance.admin");
  assert.equal(registerInstanceApi({ api: {}, instance: null }), false, "a host without gateway methods registers nothing");
});

test("the status method refuses params and never calls apply; the admin method checks every field before apply", async () => {
  const { api, methods } = recordingApi();
  const applied = [];
  registerInstanceApi({ api, instance: { snapshot: () => ({ configured: true }), apply: async (request) => { applied.push(request); return { ok: true, code: "probed" }; } } });
  assert.deepEqual(await call(methods, INSTANCE_STATUS_METHOD, undefined), { configured: true });
  assert.deepEqual(await call(methods, INSTANCE_STATUS_METHOD, {}), { configured: true });
  for (const params of [{ x: 1 }, [], "x", null]) {
    assert.deepEqual(await call(methods, INSTANCE_STATUS_METHOD, params), { ok: false, code: "denied_value" }, JSON.stringify(params));
  }
  const bad = [
    undefined, null, "probe", [], {}, { operation: "unknown" }, { operation: "constructor" }, { operation: "probe", id: 5 },
    { operation: "probe", extra: true }, { operation: "add", id: "gpu1" }, { operation: "add", id: "gpu1", baseUrl: "https://x.example.com", apiKey: SECRET },
    { operation: "set-use", use: "decision", mode: "fast" }, { operation: "set-use", use: "everything", mode: "off" },
    { operation: "install", slot: "gpu" }, { operation: "install", slot: "embedding", file: "/x.gguf" },
    { operation: "start", slot: "chat", model: "d1-2b" }, { operation: "set-local" }, { operation: "set-local", wire: "other" },
    { operation: "profile-add", profile: "x" }, { operation: "update", id: "gpu1", key: { apiKey: SECRET } },
  ];
  for (const params of bad) {
    assert.deepEqual(await call(methods, INSTANCE_ADMIN_METHOD, params), { ok: false, code: "denied_value" }, JSON.stringify(params));
  }
  assert.deepEqual(applied, [], "refused requests never reach the controller");
  const good = { operation: "probe", id: "gpu1", deep: true };
  assert.deepEqual(await call(methods, INSTANCE_ADMIN_METHOD, good), { ok: true, code: "probed" });
  assert.deepEqual(applied, [good]);
});

test("without a handle the methods answer runtime_unavailable", async () => {
  const { api, methods } = recordingApi();
  registerInstanceApi({ api, instance: null });
  assert.equal((await call(methods, INSTANCE_STATUS_METHOD, undefined)).code, "runtime_unavailable");
  assert.equal((await call(methods, INSTANCE_ADMIN_METHOD, { operation: "probe" })).code, "runtime_unavailable");
});

test("against the real registration: the admin method adds an endpoint through a none-mode write, status carries no key", async (t) => {
  const counters = {};
  const host = fakeApi({ configBlock: undefined });
  const methods = new Map();
  host.api.registerGatewayMethod = (name, handler, options) => methods.set(name, { handler, options });
  const instance = registerLocalInference({ api: host.api, cfg: {}, stateRoot: makeTempDir("li-state-"), ...fakeInstallOptions(counters),
    runtimeOptions: { fetchers: { resolveHost: async () => ["93.184.216.34"], hostFetch: async () => new Response("{}", { status: 404 }) } } });
  instance.registerLifecycle();
  registerInstanceApi({ api: host.api, instance });
  t.after(async () => { await host.handlers.get("gateway_stop")?.(); delete globalThis[OWNER]; });
  const added = await call(methods, INSTANCE_ADMIN_METHOD, { operation: "add", id: "gpu1", baseUrl: "https://gpu1.example.com", apiKeyEnv: "GPU1_KEY" });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.host, "gpu1.example.com");
  assert.equal(host.stored().endpoints[0].apiKeyEnv, "GPU1_KEY");
  const status = await call(methods, INSTANCE_STATUS_METHOD, undefined);
  assert.equal(status.configured, true);
  const text = JSON.stringify(status);
  assert.ok(!text.includes("GPU1_KEY"), "the key variable's name is not part of the status");
  assert.ok(!text.includes(SECRET));
});

test("every operation of the controller has a CLI verb or sub-verb", () => {
  const covered = new Set([
    "add", "remove", "probe", "set-use", "install", "cancel-install", "uninstall", "start", "stop", "restart", "acknowledge-egress", "revoke-egress",
    "profile-add", "profile-remove",
    // 7.27.0 B1-10: the media verbs of `openclaw plur1bus media` send these (ack, revoke, endpoint, canary; install --wheel-dir).
    "acknowledge-media-egress", "revoke-media-egress", "set-endpoint-media", "set-litert", "store-media-canary",
  ]);
  const notOnTheCommandLine = new Set(["update", "set-local", "cancel-install"]);
  for (const operation of INSTANCE_OPERATIONS) {
    assert.ok(covered.has(operation) || notOnTheCommandLine.has(operation), `${operation} is neither covered nor deliberately dashboard/file-only`);
  }
  for (const verb of ["status", "list", "add", "remove", "probe", "select", "install", "start", "stop", "restart", "uninstall", "acknowledge-egress", "revoke-egress", "profile"]) {
    assert.ok(INSTANCE_VERBS.includes(verb), verb);
  }
});

function cli(status = { configured: true, slots: {}, instance: {} }, replies = {}) {
  const calls = [];
  const out = [];
  let exit = 0;
  const run = async (...args) => {
    const program = new Command();
    program.exitOverride();
    registerInstanceCli(program.command("plur1bus"), {
      callGateway: async (method, options, params, extra) => {
        calls.push({ method, options, params, scopes: extra.scopes });
        if (method === INSTANCE_STATUS_METHOD) return typeof status === "function" ? status() : status;
        return typeof replies[params.operation] === "function" ? replies[params.operation](params) : (replies[params.operation] ?? { ok: true, code: "probed" });
      },
      write: line => out.push(line), setExitCode: code => { exit = code; }, poll: async () => {},
    });
    exit = 0;
    out.length = 0;
    await program.parseAsync(["plur1bus", "instance", ...args], { from: "user" });
    return { exit, out: out.join("") };
  };
  return { run, calls, out };
}

test("CLI: changes go to operator.admin with typed fields, status and list to operator.read", async () => {
  const { run, calls } = cli();
  await run("add", "--id", "gpu1", "--base-url", "https://gpu1.example.com", "--label", "GPU", "--backend", "llama-server", "--priority", "10",
    "--model", "gemma", "--api-key-env", "GPU1_KEY", "--timeout-ms", "20000", "--max-concurrent", "2", "--embedding-profile", "p1",
    "--model-sha256", HASH, "--acknowledge-egress");
  assert.equal(calls[0].method, INSTANCE_ADMIN_METHOD);
  assert.deepEqual(calls[0].scopes, ["operator.admin"]);
  assert.deepEqual(calls[0].params, {
    operation: "add", id: "gpu1", baseUrl: "https://gpu1.example.com", label: "GPU", backend: "llama-server", model: "gemma", apiKeyEnv: "GPU1_KEY",
    embeddingProfile: "p1", modelSha256: HASH, priority: 10, timeoutMs: 20000, maxConcurrent: 2, acknowledgeEgress: true,
  });
  for (const [args, request] of [
    [["remove", "gpu1"], { operation: "remove", id: "gpu1" }],
    [["probe"], { operation: "probe" }],
    [["probe", "gpu1", "--deep"], { operation: "probe", id: "gpu1", deep: true }],
    [["select", "decision", "gpu"], { operation: "set-use", use: "decision", mode: "gpu" }],
    [["select", "embeddingTarget", "off"], { operation: "set-use", use: "embeddingTarget", mode: "off" }],
    [["select", "mediaEmbedding", "gpu"], { operation: "set-use", use: "mediaEmbedding", mode: "gpu" }],
    [["select", "imageDescription", "local"], { operation: "set-use", use: "imageDescription", mode: "local" }],
    [["install", "--slot", "chat", "--model", "d1-2b", "--accept-license"], { operation: "install", slot: "chat", model: "d1-2b", acceptLicense: true }],
    [["install", "--slot", "embedding", "--file", "/models/e.gguf", "--sha256", HASH, "--embedding-profile", "p1"], { operation: "install", slot: "embedding", file: "/models/e.gguf", sha256: HASH, profile: "p1" }],
    [["start", "--slot", "chat"], { operation: "start", slot: "chat" }],
    [["stop", "--slot", "embedding"], { operation: "stop", slot: "embedding" }],
    [["restart", "--slot", "chat"], { operation: "restart", slot: "chat" }],
    [["uninstall", "--slot", "chat"], { operation: "uninstall", slot: "chat" }],
    [["acknowledge-egress", "gpu1"], { operation: "acknowledge-egress", id: "gpu1" }],
    [["revoke-egress", "gpu1"], { operation: "revoke-egress", id: "gpu1" }],
    [["profile", "remove", "p1"], { operation: "profile-remove", id: "p1" }],
    [["profile", "add", "p1", "--model", "google/embeddinggemma", "--dimensions", "768", "--artifact-sha256", HASH, "--pooling", "mean",
      "--query-prefix", "q: ", "--token-cap", "2048", "--mrl", "--canary-min-cosine", "0.98"],
    { operation: "profile-add", profile: { id: "p1", model: "google/embeddinggemma", dimensions: 768, artifactSha256: HASH, pooling: "mean", queryPrefix: "q: ", tokenCap: 2048, mrl: true, canary: { minCosine: 0.98 } } }],
  ]) {
    const before = calls.length;
    const { exit } = await run(...args);
    assert.equal(exit, 0, args.join(" "));
    assert.equal(calls.length, before + 1, args.join(" "));
    assert.equal(calls.at(-1).method, INSTANCE_ADMIN_METHOD, args.join(" "));
    assert.deepEqual(calls.at(-1).params, request, args.join(" "));
    assert.deepEqual(calls.at(-1).scopes, ["operator.admin"], args.join(" "));
  }
  const before = calls.length;
  await run("status", "--json");
  await run("list", "--json");
  await run("profile", "list", "--json");
  assert.deepEqual(calls.slice(before).map(entry => [entry.method, entry.scopes[0]]), Array(3).fill([INSTANCE_STATUS_METHOD, "operator.read"]));
});

test("CLI: a refused request exits 1 and never leaves the command; so does an answer with ok false", async () => {
  const { run, calls } = cli(undefined, { probe: { ok: false, code: "runtime_unavailable" }, remove: { ok: false, code: "endpoint_unknown" } });
  const refused = [
    ["add"], ["add", "--id", "gpu1"], ["add", "--base-url", "https://x.example.com"], ["add", "--id", "gpu1", "--base-url", "https://x.example.com", "--priority", "ten"],
    ["add", "--id", "gpu1", "--base-url", "https://x.example.com", "--timeout-ms", "1.5"], ["add", "--id", "gpu1", "--base-url", "https://x.example.com", "--slot", "chat"],
    ["add", "gpu1", "--id", "gpu1", "--base-url", "https://x.example.com"],
    ["remove"], ["remove", "gpu1", "extra"], ["remove", "gpu1", "--deep"], ["probe", "--slot", "chat"], ["probe", "a", "b"],
    ["select"], ["select", "decision"], ["select", "decision", "fast"], ["select", "everything", "off"], ["select", "mediaEmbedding", "everywhere"],
    ["install"], ["install", "--slot", "gpu"], ["install", "--slot", "chat", "--file", "/x", "--sha256", HASH, "--embedding-profile", "p"],
    ["install", "--slot", "embedding", "--file", "/x"], ["install", "--slot", "embedding", "--sha256", HASH],
    ["install", "--slot", "chat", "--model", "d1-2b", "--file", "/x", "--sha256", HASH, "--embedding-profile", "p"], ["install", "--slot", "chat", "--base-url", "https://x.example.com"],
    ["start", "--slot", "gpu"], ["start", "--wait"], ["uninstall"], ["uninstall", "--slot", "x"], ["acknowledge-egress"], ["revoke-egress", "a", "b"],
    ["profile"], ["profile", "other"], ["profile", "add"], ["profile", "add", "p1", "--dimensions", "768"], ["profile", "add", "p1", "--model", "m", "--dimensions", "x", "--artifact-sha256", HASH],
    ["profile", "add", "p1", "--model", "m", "--dimensions", "8", "--artifact-sha256", HASH, "--canary-min-cosine", "2"],
    ["profile", "remove"], ["profile", "list", "extra"], ["status", "extra"], ["status", "--deep"], ["list", "--id", "x"], ["unknown"],
  ];
  for (const args of refused) {
    const { exit, out } = await run(...args);
    assert.equal(exit, 1, args.join(" "));
    assert.match(out, /"code": "denied_value"/, args.join(" "));
  }
  assert.equal(calls.length, 0, "no refused command reached the gateway");
  assert.equal((await run("probe")).exit, 1);
  assert.equal((await run("remove", "gpu1")).exit, 1);
  assert.equal(calls.length, 2);
});

test("N55-E-3 CLI: add and probe outwait every request of a deep probe; other verbs keep the short limit", async () => {
  const { run, calls } = cli();
  await run("add", "--id", "gpu1", "--base-url", "https://gpu1.example.com");
  await run("probe", "gpu1", "--deep");
  for (const call of calls) {
    assert.ok(Number(call.options.timeout) > 10 * MAX_CUSTOM_TIMEOUT_MS, call.params.operation);
  }
  calls.length = 0;
  await run("remove", "gpu1");
  await run("status");
  assert.deepEqual(calls.map(call => call.options.timeout), ["30000", "30000"]);
});

test("CLI: start, stop and restart without --slot act on the slots that can, and exit 1 when nothing can", async () => {
  const state = { configured: true, slots: {
    chat: { run: false, files: { state: "ready" }, process: { state: "idle" } },
    embedding: { run: true, files: { state: "ready" }, process: { state: "failed" } },
  } };
  const { run, calls } = cli(state);
  let result = await run("start");
  assert.equal(result.exit, 0);
  assert.deepEqual(calls.filter(entry => entry.method === INSTANCE_ADMIN_METHOD).map(entry => entry.params), [{ operation: "start", slot: "chat" }]);
  calls.length = 0;
  result = await run("stop");
  assert.deepEqual(calls.filter(entry => entry.method === INSTANCE_ADMIN_METHOD).map(entry => entry.params), [{ operation: "stop", slot: "embedding" }]);
  calls.length = 0;
  result = await run("restart");
  assert.deepEqual(calls.filter(entry => entry.method === INSTANCE_ADMIN_METHOD).map(entry => entry.params), [{ operation: "restart", slot: "embedding" }]);
  const none = cli({ configured: true, slots: {} });
  result = await none.run("start");
  assert.equal(result.exit, 1);
  assert.equal(none.calls.filter(entry => entry.method === INSTANCE_ADMIN_METHOD).length, 0);
});

test("CLI: install --wait polls the status until the files are ready, and exits 1 when they fail", async () => {
  const states = [{ state: "downloading" }, { state: "validating" }, { state: "ready" }];
  const poll = cli(() => ({ configured: true, slots: { chat: { files: states.shift() ?? { state: "ready" } } } }), { install: { ok: true, code: "install_started" } });
  const ready = await poll.run("install", "--slot", "chat", "--wait");
  assert.equal(ready.exit, 0);
  assert.match(ready.out, /"code": "install_ready"/);
  const failing = cli(() => ({ configured: true, slots: { chat: { files: { state: "failed", errorCode: "sha256_mismatch" } } } }), { install: { ok: true, code: "install_started" } });
  const failed = await failing.run("install", "--slot", "chat", "--wait");
  assert.equal(failed.exit, 1);
  assert.match(failed.out, /sha256_mismatch/);
});

test("CLI: status prints the German overview without any key, and --json passes the document through", async () => {
  const snapshot = {
    configured: true, valid: true, writable: true, slots: { chat: { run: false, model: "d1-2b", files: { state: "missing" }, process: { state: "not-installed" } } },
    instance: {
      uses: { decision: "gpu", embeddingTarget: "off", mediaEmbedding: "off" }, chosen: { "decision:systemone": "gpu1" },
      endpoints: [{ id: "gpu1", label: "GPU-Host", host: "gpu1.example.com", backend: "llama-server", enabled: true, priority: 10, state: "healthy", latencyMs: 42,
        egress: { acknowledged: true }, apiKeyEnv: "GPU1_KEY", capabilities: { chat: true, systemone: true, embeddings: { ok: false }, vision: "unknown", audio: "unknown" } }],
      profiles: [],
    },
  };
  const { run } = cli(snapshot);
  const text = (await run("status")).out;
  assert.match(text, /Lokale Instanz: Entscheidungen GPU-Host → GPU-Host/);
  assert.match(text, /gpu1\tGPU-Host\tgpu1\.example\.com\tgesund\t42 ms\tChat, System One/);
  assert.ok(!text.includes("GPU1_KEY"));
  const json = JSON.parse((await run("status", "--json")).out);
  assert.equal(json.configured, true);
  const off = await cli({ configured: false }).run("status");
  assert.match(off.out, /nicht eingerichtet/);
});

test("planInstanceCommand is pure: it refuses options of other verbs and builds typed numbers", () => {
  assert.throws(() => planInstanceCommand("probe", undefined, undefined, { slot: "chat" }), error => error.code === "denied_value");
  assert.deepEqual(planInstanceCommand("probe", "gpu1", undefined, { deep: true }), { type: "admin", request: { operation: "probe", id: "gpu1", deep: true } });
  assert.throws(() => planInstanceCommand("add", undefined, undefined, { id: "a", baseUrl: "https://x.example.com", priority: "1e3" }), error => error.code === "denied_value");
});

test("the maintenance hook registers the decision and the instance CLI side by side", () => {
  const program = new Command();
  const root = program.command("plur1bus");
  registerMaintenanceCli(root, { callGateway: async () => ({ ok: true }), write() {}, setExitCode() {} });
  assert.deepEqual(root.commands.map(command => command.name()).sort(), ["decision", "instance", "media"]);
});
