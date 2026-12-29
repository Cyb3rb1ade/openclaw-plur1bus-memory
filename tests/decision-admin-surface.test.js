import test from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import { createReminderDecisionController, registerDecisionCli, registerLocalDecision } from "../adapter/openclaw/register-local-decision.js";
import { applyControlUiWriteAction, controlActionTier, createFormTokenStore } from "../lib/setup/control-ui-write.js";
import {
  CONTROL_UI_ACTION_METHOD, CONTROL_UI_ADMIN_ACTION_METHOD, createControlUiHttpHandler, registerControlUiRuntime,
} from "../lib/setup/control-ui-plugin-runtime.js";
import { describeDecisionModel, renderDecisionLine } from "../lib/decision/describe.js";
import { createDecisionClient } from "../lib/decision/client.js";
import { collectStatusData } from "../lib/telegram-commands/status-data.js";
import { renderStatus } from "../lib/telegram-commands/status.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";

const SECRET = "sk-test-SECRET-VALUE-0123456789";
const PUBLIC_HOST = "gpu.example.com";
const resolveHost = async hostname => (hostname === "evil.example.org" ? ["169.254.169.254"] : ["93.184.216.34"]);

function makeController(cfg = {}, { writes = [], env = { MY_KEY: SECRET } } = {}) {
  const controller = createReminderDecisionController({
    cfg, runtime: {}, env, resolveHost,
    preparation: { status: () => ({ state: "missing" }), download: async () => {}, prepare: async () => ({}), remove: async () => {}, stop: async () => {} },
    supervisor: { select() {}, restart: () => false, snapshot: () => ({ state: "idle" }), stop: async () => {}, endpoint: async () => null },
  });
  // The writer mimics mutateConfigFile: it edits a draft and returns the stored block.
  const draft = { config: structuredClone(cfg) };
  const writer = async patch => { writes.push(patch); };
  writer.updateDecisionModel = async update => {
    const next = update(draft.config.decisionModel);
    draft.config.decisionModel = next;
    writes.push({ decisionModel: next });
    return next;
  };
  return { controller, writer, writes, draft };
}

test("set-custom stores a validated provider, holds the new state itself and binds the acknowledgement to the host", async () => {
  const { controller, writer, draft } = makeController({ reminders: {} });
  const set = await controller.applyAdmin({
    operation: "set-custom", baseUrl: `https://${PUBLIC_HOST}/`, model: "jev-latest", apiKeyEnv: "MY_KEY", timeoutMs: "1500",
  }, writer);
  assert.equal(set.ok, true);
  assert.equal(set.host, PUBLIC_HOST);
  assert.equal(set.egressRequired, true);
  assert.deepEqual(draft.config.decisionModel.custom, { baseUrl: `https://${PUBLIC_HOST}`, model: "jev-latest", apiKeyEnv: "MY_KEY", timeoutMs: 1500 });

  // The write did not refresh any host config; the controller answers from its own state.
  let snapshot = controller.snapshot().decision;
  assert.equal(snapshot.custom.host, PUBLIC_HOST);
  assert.equal(snapshot.custom.key.set, true);
  assert.equal(snapshot.custom.acknowledged, false);
  assert.equal(snapshot.route, "custom", "auto falls to a configured address when nothing else is available");
  assert.equal(snapshot.uses.chunking.reason, "egress-blocked");

  assert.deepEqual(await controller.applyAdmin({ operation: "provider", provider: "custom" }, writer), { ok: true, code: "provider", route: "custom" });
  snapshot = controller.snapshot().decision;
  assert.equal(snapshot.route, "custom");
  assert.equal(snapshot.external, true);
  assert.equal(snapshot.uses.reminder.available, true, "reminders need no acknowledgement");
  assert.equal(snapshot.uses.chunking.available, false);
  assert.equal(snapshot.uses.chunking.reason, "egress-blocked");
  assert.equal(snapshot.uses.recallFilter.reason, "egress-blocked");

  const ack = await controller.applyAdmin({ operation: "acknowledge-egress", target: "custom" }, writer);
  assert.equal(ack.ok, true);
  assert.equal(draft.config.decisionModel.custom.acknowledgedHostHash, decisionHostHash(PUBLIC_HOST));
  snapshot = controller.snapshot().decision;
  assert.equal(snapshot.acknowledged, true);
  assert.equal(snapshot.uses.chunking.available, true);
  assert.equal(snapshot.uses.recallFilter.available, true);

  // Another host drops the acknowledgement.
  await controller.applyAdmin({ operation: "set-custom", baseUrl: "https://other.example.com" }, writer);
  assert.equal(controller.snapshot().decision.acknowledged, false);
  assert.equal(draft.config.decisionModel.custom.acknowledgedHostHash, undefined);

  await controller.applyAdmin({ operation: "revoke-egress", target: "custom" }, writer);
  assert.equal((await controller.applyAdmin({ operation: "clear-custom" }, writer)).ok, true);
  assert.equal(draft.config.decisionModel.custom, undefined);
  assert.equal(draft.config.decisionModel.provider, "auto", "a provider that lost its address falls back to auto");
});

test("neither the snapshot nor the state line carries a key, a key name or a text", async () => {
  const { controller, writer } = makeController({ reminders: {} });
  await controller.applyAdmin({ operation: "set-custom", baseUrl: `https://${PUBLIC_HOST}`, apiKeyEnv: "MY_KEY" }, writer);
  await controller.applyAdmin({ operation: "provider", provider: "custom" }, writer);
  const snapshot = controller.snapshot();
  const text = JSON.stringify(snapshot);
  assert.ok(!text.includes(SECRET));
  assert.ok(!text.includes("MY_KEY"));
  assert.equal(snapshot.decision.custom.key.set, true);
  const line = renderDecisionLine(snapshot.decision, "de");
  assert.match(line, /Decision-Modell: eigener Provider bei gpu\.example\.com/);
  assert.match(line, /Erinnerungstexte, Nachrichten und Anfragen gehen an gpu\.example\.com\. \(noch nicht bestätigt\)/);
  assert.match(renderDecisionLine(snapshot.decision, "en"), /Memory texts, messages and requests go to gpu\.example\.com\./);
  assert.equal(renderDecisionLine(null), "");
});

test("admin requests are refused when they are malformed, unsafe or unreachable", async () => {
  const { controller, writer, writes } = makeController({ reminders: {} });
  const refused = async (request, reason) => {
    const result = await controller.applyAdmin(request, writer);
    assert.equal(result.ok, false, JSON.stringify(request));
    assert.equal(result.code, "denied_value");
    if (reason) assert.equal(result.reason, reason, JSON.stringify(request));
  };
  await refused({ operation: "set-custom", baseUrl: "http://gpu.example.com" }, "http-public");
  await refused({ operation: "set-custom", baseUrl: "https://evil.example.org" }, "resolved-address");
  await refused({ operation: "set-custom", baseUrl: "http://169.254.169.254" }, "forbidden-address");
  await refused({ operation: "set-custom", baseUrl: "https://u:p@gpu.example.com" }, "credentials");
  await refused({ operation: "set-custom", baseUrl: "https://gpu.example.com", apiKeyEnv: SECRET }, "invalid-key-env");
  await refused({ operation: "set-custom", baseUrl: "https://gpu.example.com", apiKeyEnv: "TYPESAFE_API_KEY" }, "typesafe-key");
  await refused({ operation: "set-custom", baseUrl: "https://gpu.example.com", apiKey: SECRET });
  await refused({ operation: "set-custom" });
  await refused({ operation: "provider", provider: "typesafe" });
  await refused({ operation: "acknowledge-egress", target: "elsewhere" });
  await refused({ operation: "unknown" });
  assert.deepEqual(writes, [], "nothing reached the config writer");
  assert.equal((await controller.applyAdmin({ operation: "provider", provider: "custom" }, writer)).code, "custom_not_configured");
  assert.equal((await controller.applyAdmin({ operation: "acknowledge-egress", target: "custom" }, writer)).code, "custom_not_configured");
  assert.equal((await controller.applyAdmin({ operation: "clear-custom" }, null)).code, "config_write_unavailable");
  assert.equal((await controller.applyAdmin({ operation: "clear-custom" }, async () => {})).code, "config_write_unavailable", "a writer without updateDecisionModel is not enough");
});

test("TypeSafe egress is acknowledged for its own host", async () => {
  // Without an explicit decisionModel the existing TypeSafe uses keep running unacknowledged.
  const legacy = makeController({ reminders: { decider: "typesafe" } }, { env: { TYPESAFE_API_KEY: "ts-key" } });
  assert.equal(legacy.controller.snapshot().decision.uses.chunking.available, true);
  const { controller, writer, draft } = makeController({ decisionModel: { provider: "jev" } }, { env: { TYPESAFE_API_KEY: "ts-key" } });
  // 7.26.2: the TypeSafe key is the operator's approval; the explicit acknowledgement stays possible but is not needed.
  assert.equal(controller.snapshot().decision.uses.chunking.available, true);
  assert.equal(controller.snapshot().decision.uses.recallFilter.available, true);
  assert.equal((await controller.applyAdmin({ operation: "acknowledge-egress", target: "typesafe" }, writer)).ok, true);
  assert.equal(draft.config.decisionModel.acknowledgedHostHash, decisionHostHash("api.typesafe.ai"));
  assert.equal(controller.snapshot().decision.uses.chunking.available, true);
});

test("the card switches only between providers that are set up, and keeps writing the legacy field without decisionModel", async () => {
  const { controller, writes } = makeController({ reminders: { decider: "parser" } });
  const patches = [];
  const writer = async patch => { patches.push(patch); };
  assert.equal((await controller.apply({ operation: "switch", choice: "custom" }, writer)).code, "custom_not_configured");
  assert.equal((await controller.apply({ operation: "switch", choice: "typesafe" }, writer)).ok, true);
  assert.deepEqual(patches.at(-1), { choice: "typesafe", model: undefined, threads: undefined });
  assert.equal(controller.forCapture().reminders.decider, "typesafe");
  assert.equal(writes.length, 0);

  const withCustom = makeController({
    reminders: {}, decisionModel: { provider: "auto", custom: { baseUrl: `https://${PUBLIC_HOST}` } },
  });
  const seen = [];
  const writer2 = async patch => { seen.push(patch); };
  assert.equal((await withCustom.controller.apply({ operation: "switch", choice: "custom" }, writer2)).ok, true);
  assert.equal(seen.at(-1).provider, "custom", "decisionModel.provider wins, so that is what the card writes");
  assert.equal(withCustom.controller.snapshot().decision.provider, "custom");
  assert.equal(withCustom.controller.forCapture().reminders.decider, undefined, "the legacy field is left alone");
  assert.equal((await withCustom.controller.apply({ operation: "switch", choice: "parser" }, writer2)).ok, true);
  assert.equal(withCustom.controller.snapshot().decision.route, "off");
});

test("admin-tier decision actions are refused for operator.write, the form path and the plain RPC", async () => {
  const admin = ["decision.custom.set", "decision.custom.clear", "decision.egress.ack", "decision.egress.revoke"];
  const requests = [];
  const deps = { decisionAdminAction: async request => { requests.push(request); return { ok: true, code: "set_custom" }; } };
  const form = new URLSearchParams({ baseUrl: `https://${PUBLIC_HOST}`, target: "custom", apiKeyEnv: "MY_KEY", acknowledge: "yes" });
  for (const action of admin) {
    assert.equal(controlActionTier(action, form), "admin", action);
    assert.deepEqual(await applyControlUiWriteAction({ action, form, mode: "all", access: "write", deps }), { ok: false, code: "denied_action" });
  }
  assert.deepEqual(await applyControlUiWriteAction({ action: "decision.custom.set", form, mode: "reranker", access: "admin", deps }), { ok: false, code: "denied_mode" });
  assert.equal(requests.length, 0);
  assert.equal(controlActionTier("reminderDecision.switch", new URLSearchParams({ choice: "custom" })), "write");

  const audit = [];
  const saved = await applyControlUiWriteAction({ action: "decision.custom.set", form, mode: "all", access: "admin", deps: { ...deps, audit: entry => { audit.push(entry); } } });
  assert.deepEqual(saved, { ok: true, code: "decision_custom_saved" });
  assert.deepEqual(requests[0], { operation: "set-custom", baseUrl: `https://${PUBLIC_HOST}`, apiKeyEnv: "MY_KEY", acknowledgeEgress: true });
  assert.equal(audit.length, 1);
  assert.ok(!JSON.stringify(audit).includes("MY_KEY"), "the audit entry names the host, not the key");
  assert.equal(audit[0].host, PUBLIC_HOST);

  const refusal = await applyControlUiWriteAction({ action: "decision.custom.set", form, mode: "all", access: "admin",
    deps: { decisionAdminAction: async () => ({ ok: false, code: "denied_value", reason: "http-public" }) } });
  assert.deepEqual(refusal, { ok: false, code: "decision_value_refused" });
  assert.deepEqual(await applyControlUiWriteAction({ action: "decision.egress.ack", form, mode: "all", access: "admin",
    deps: { decisionAdminAction: async () => ({ ok: false, code: "custom_not_configured" }) } }), { ok: false, code: "decision_custom_not_configured" });

  // RPC: only plur1bus.control.adminAction takes them.
  const methods = new Map();
  const applied = [];
  registerControlUiRuntime({
    api: { registerGatewayMethod: (name, handler) => methods.set(name, handler), registerHttpRoute() {}, registerControlUiDescriptor() {}, logger: { warn() {} } },
    getProjection: async () => ({}),
    write: { mode: "all", tokens: createFormTokenStore(), applyAction: async request => { applied.push(request); return { ok: true, code: "decision_custom_saved" }; } },
  });
  const call = async (name, params) => { let body; await methods.get(name)({ params, respond: (_ok, value) => { body = value; } }); return body; };
  const payload = { baseUrl: `https://${PUBLIC_HOST}`, acknowledge: true };
  assert.equal((await call(CONTROL_UI_ACTION_METHOD, { action: "decision.custom.set", payload })).code, "denied_action");
  assert.equal((await call(CONTROL_UI_ADMIN_ACTION_METHOD, { action: "decision.custom.set", payload })).ok, true);
  assert.deepEqual(applied.map(request => request.access), ["admin"]);
  assert.equal(applied[0].form.get("acknowledge"), "true");

  // HTTP form path: no admin scope there.
  const tokens = createFormTokenStore();
  const handler = createControlUiHttpHandler({ getProjection: async () => ({}), write: { mode: "all", tokens, applyAction: async () => { throw new Error("must not run"); } } });
  const body = new URLSearchParams({ action: "decision.custom.set", form_token: tokens.issue(), baseUrl: `https://${PUBLIC_HOST}`, via: "fetch" }).toString();
  const request = { method: "POST", url: "/plugins/memory-lancedb-namespaced/control",
    headers: { host: "127.0.0.1:18789", "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); } };
  const headers = {};
  await handler(request, { setHeader(name, value) { headers[name] = value; }, end() {} });
  const pending = await new Promise(resolve => {
    const page = { setHeader() {}, end(html) { resolve(html); } };
    handler({ method: "GET", headers: { host: "127.0.0.1:18789" }, url: "/plugins/memory-lancedb-namespaced/control" }, page);
  });
  assert.match(pending, /Unknown action\./);
});

test("the dashboard card shows route, host, uses and the acknowledgement notice, and only points to admin for changes", async () => {
  const { controller, writer } = makeController({ reminders: {} });
  await controller.applyAdmin({ operation: "set-custom", baseUrl: `https://${PUBLIC_HOST}`, apiKeyEnv: "MY_KEY" }, writer);
  await controller.applyAdmin({ operation: "provider", provider: "custom" }, writer);
  const projection = { reminderDecision: { ...controller.snapshot(), writable: true } };
  const render = async mode => {
    const handler = createControlUiHttpHandler({ getProjection: async () => projection,
      write: mode === "off" ? null : { mode, applyAction: async () => ({ code: "denied_value" }), tokens: createFormTokenStore() } });
    let html;
    await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
    return html;
  };
  for (const mode of ["off", "all"]) {
    const html = await render(mode);
    assert.match(html, /<h2 id="reminder-decision-title">Decision-Modell<\/h2>/);
    assert.match(html, /Erinnerungstexte, Nachrichten und Anfragen gehen an gpu\.example\.com\./);
    assert.match(html, /Noch nicht bestätigt/);
    assert.match(html, /Schlüssel gesetzt/);
    assert.match(html, /Recall-Filter/);
    assert.match(html, /wartet auf Bestätigung/);
    assert.ok(!html.includes(SECRET));
    assert.ok(!html.includes("MY_KEY"));
    assert.doesNotMatch(html, /value="decision\./, "no admin-tier form is rendered on this page");
  }
  const writable = await render("all");
  assert.match(writable, /Braucht operator\.admin/);
  assert.match(writable, /openclaw plur1bus decision set-custom/);
  assert.match(writable, /<option value="jev" selected>Eigener Server<\/option>/);
  assert.doesNotMatch(await render("off"), /Braucht operator\.admin/);
});

test("plain http to a private network is shown with a hint", () => {
  const client = createDecisionClient({ cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://10.1.2.3:8080" } } }, env: {} });
  const decision = describeDecisionModel({ cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "http://10.1.2.3:8080" } } }, env: {}, client });
  assert.equal(decision.custom.plainHttp, true);
  assert.equal(decision.external, false);
  assert.equal(decision.uses.chunking.available, true, "a private address needs no acknowledgement");
});

test("/plur1bus state gets one Decision-Modell line", () => {
  const decisionLine = "Decision-Modell: aus (Zeitparser) (off). Nutzungen: Erinnerungen aus.";
  const data = collectStatusData({ openclawConfig: {}, configPath: "/nonexistent", decisionLine });
  assert.equal(data.decisionLine, decisionLine);
  assert.ok(renderStatus(data, { lang: "de", tone: "neutral" }).includes(decisionLine));
  assert.equal(collectStatusData({ openclawConfig: {}, configPath: "/nonexistent" }).decisionLine, undefined);
});

test("CLI: set-custom, provider and egress run at operator.admin, other options are refused", async () => {
  const rpc = [];
  const run = async (...args) => {
    const program = new Command();
    let exit = 0;
    registerDecisionCli(program.command("plur1bus"), {
      callGateway: async (...call) => { rpc.push(call); return { ok: true, code: "ok" }; },
      write() {}, setExitCode: code => { exit = code; },
    });
    await program.parseAsync(["plur1bus", "decision", ...args], { from: "user" });
    return exit;
  };
  await run("set-custom", "--base-url", `https://${PUBLIC_HOST}`, "--model", "jev-latest", "--api-key-env", "MY_KEY", "--timeout-ms", "1500", "--acknowledge-egress");
  assert.equal(rpc[0][0], "plur1bus.decision.admin");
  assert.deepEqual(rpc[0][2], { operation: "set-custom", baseUrl: `https://${PUBLIC_HOST}`, model: "jev-latest", apiKeyEnv: "MY_KEY", timeoutMs: "1500", acknowledgeEgress: true });
  assert.deepEqual(rpc[0][3].scopes, ["operator.admin"]);
  await run("provider", "custom");
  assert.deepEqual(rpc[1][2], { operation: "provider", provider: "custom" });
  await run("acknowledge-egress", "typesafe");
  assert.deepEqual(rpc[2][2], { operation: "acknowledge-egress", target: "typesafe" });
  await run("revoke-egress", "custom");
  await run("clear-custom");
  assert.deepEqual(rpc.map(call => call[3].scopes[0]), Array(5).fill("operator.admin"));
  const before = rpc.length;
  for (const args of [
    ["set-custom"], ["set-custom", "--base-url", "https://x.example.com", "--mode", "local"],
    ["set-custom", "--base-url", "https://x.example.com", "--threads", "2"], ["provider"], ["provider", "typesafe"],
    ["clear-custom", "--base-url", "https://x.example.com"], ["acknowledge-egress", "nowhere"], ["status", "custom"],
    ["switch", "--mode", "local", "--base-url", "https://x.example.com"],
  ]) {
    await assert.rejects(run(...args), error => error.code === "denied_value", args.join(" "));
  }
  assert.equal(rpc.length, before, "refused requests never leave the CLI");
});

test("the gateway registers the admin method at operator.admin only and persists through a none-mode write", async t => {
  const pluginId = "memory-lancedb-namespaced";
  const config = { reminders: { decider: "parser" }, autoCapture: false };
  const draft = { plugins: { entries: { [pluginId]: { config: structuredClone(config) } } } };
  const methods = new Map();
  const hooks = new Map();
  let activate;
  const writes = [];
  const local = registerLocalDecision({
    api: {
      on: (name, handler) => hooks.set(name, handler),
      registerService: service => { activate = service.start; },
      registerGatewayMethod: (method, handler, options) => methods.set(method, { handler, options }),
      runtime: { config: { mutateConfigFile: async request => { writes.push(request.afterWrite.mode); request.mutate(draft); } } },
    },
    cfg: config, stateRoot: "/fixture-decision-admin",
  });
  local.registerLifecycle();
  t.after(() => hooks.get("gateway_stop")());
  activate();
  assert.deepEqual(methods.get("plur1bus.decision.admin").options, { scope: "operator.admin" });
  assert.deepEqual(methods.get("plur1bus.reminderDecision.action").options, { scope: "operator.write" });
  const send = async params => {
    let result;
    await methods.get("plur1bus.decision.admin").handler({ params, respond: (_ok, data) => { result = data; } });
    return result;
  };
  const saved = await send({ operation: "set-custom", baseUrl: "http://127.0.0.1:8080", model: "d1" });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.warnings, ["unencrypted-private-network"]);
  assert.equal((await send({ operation: "provider", provider: "custom" })).ok, true);
  assert.deepEqual(writes, ["none", "none"]);
  assert.deepEqual(draft.plugins.entries[pluginId].config, {
    ...config, decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:8080", model: "d1" } },
  });
  assert.equal(local.snapshot().decision.provider, "custom", "the controller holds the new state without a config refresh");
  assert.equal(local.snapshot().decision.route, "custom");
  // The card, switching afterwards, writes decisionModel.provider and leaves reminders.decider alone.
  let response;
  await methods.get("plur1bus.reminderDecision.action").handler({ params: { operation: "switch", choice: "auto" }, respond: (_ok, data) => { response = data; } });
  assert.equal(response.ok, true);
  const stored = draft.plugins.entries[pluginId].config;
  assert.equal(stored.decisionModel.provider, "auto");
  assert.equal(stored.reminders.decider, "parser");
});

test("custom and off never land in the legacy reminders.decider enum", async () => {
  // A custom address exists, decisionModel.provider is not set yet.
  const cfg = { reminders: { decider: "auto" }, decisionModel: { custom: { baseUrl: `https://${PUBLIC_HOST}` } } };
  const { controller } = makeController(cfg);
  const patches = [];
  const writer = async patch => { patches.push(patch); };
  assert.equal((await controller.apply({ operation: "switch", choice: "custom" }, writer)).ok, true);
  assert.equal(patches.at(-1).provider, "custom");
  assert.equal(controller.snapshot().decision.provider, "custom");
  assert.equal(controller.forCapture().reminders.decider, "auto", "reminders.decider is not touched");
  assert.equal((await controller.apply({ operation: "switch", choice: "off" }, writer)).ok, true);
  assert.equal(patches.at(-1).provider, "off");
  assert.equal(controller.snapshot().decision.route, "off");
  // The same through the real writer: the stored enum value stays valid.
  const draft = { plugins: { entries: { "memory-lancedb-namespaced": { config: structuredClone(cfg) } } } };
  const methods = new Map();
  const hooks = new Map();
  let activate;
  const local = registerLocalDecision({
    api: {
      on: (name, handler) => hooks.set(name, handler), registerService: service => { activate = service.start; },
      registerGatewayMethod: (method, handler) => methods.set(method, handler),
      runtime: { config: { mutateConfigFile: async request => { request.mutate(draft); } } },
    },
    cfg, stateRoot: "/fixture-decision-enum",
  });
  local.registerLifecycle();
  activate();
  await methods.get("plur1bus.reminderDecision.action")({ params: { operation: "switch", choice: "off" }, respond() {} });
  const stored = draft.plugins.entries["memory-lancedb-namespaced"].config;
  assert.equal(stored.decisionModel.provider, "off");
  assert.equal(stored.reminders.decider, "auto");
  await hooks.get("gateway_stop")();
});

test("the recall filter follows the decision client and shows its mode, not a preview", async () => {
  const { controller } = makeController({ reminders: { decider: "parser" } });
  const plain = controller.snapshot().decision.uses;
  assert.equal(plain.reminder.live, true, "legacy settings are what the reminder detection reads, and the client reads them the same way");
  assert.equal(plain.chunking.live, true);
  assert.equal(plain.emotion.live, true);
  assert.equal(plain.recallFilter.live, true);
  assert.equal(plain.recallFilter.mode, "on", "the recall filter is on by default");
  const off = makeController({ reminders: { decider: "parser" }, recall: { decisionFilter: { mode: "off" } } }).controller.snapshot().decision;
  assert.equal(off.uses.recallFilter.mode, "off");
  assert.match(renderDecisionLine(off, "de"), /Recall-Filter aus \(Modus off\)/);
  assert.match(renderDecisionLine(off, "en"), /recall filter off \(mode off\)/);
  const { controller: other, writer } = makeController({ reminders: {} });
  await other.applyAdmin({ operation: "provider", provider: "off" }, writer);
  assert.equal(other.snapshot().decision.uses.reminder.live, true, "the reminder detection reads decisionModel through the client");
});

test("the projection carries the decision block without a key, a key name or the raw configuration", async () => {
  const { controller, writer } = makeController({ reminders: {} });
  await controller.applyAdmin({ operation: "set-custom", baseUrl: `https://${PUBLIC_HOST}`, apiKeyEnv: "MY_KEY", apiKeyRef: undefined }, writer);
  await controller.applyAdmin({ operation: "provider", provider: "custom" }, writer);
  const config = { decisionModel: { provider: "custom", custom: { baseUrl: `https://${PUBLIC_HOST}`, apiKeyEnv: "MY_KEY", apiKeyRef: "vault/decision-key" } } };
  const projection = buildControlPlaneProjection({ config, reminderDecision: controller.snapshot() });
  const text = JSON.stringify(projection);
  assert.equal(projection.reminderDecision.decision.custom.host, PUBLIC_HOST);
  assert.equal(projection.reminderDecision.decision.route, "custom");
  for (const forbidden of [SECRET, "MY_KEY", "vault/decision-key", "apiKeyEnv", "apiKeyRef"]) {
    assert.ok(!text.includes(forbidden), forbidden);
  }
});

test("revoke-egress typesafe stores an explicit revoke and takes effect without a restart; acknowledge lifts it", async () => {
  const { controller, writer, draft } = makeController({ reminders: {}, decisionModel: { provider: "jev" } }, { env: { TYPESAFE_API_KEY: "k" } });
  const view = () => controller.snapshot().decision;
  assert.equal(view().typesafe.acknowledged, true);
  assert.equal(view().uses.recallFilter.available, true);

  assert.equal((await controller.applyAdmin({ operation: "revoke-egress", target: "typesafe" }, writer)).ok, true);
  assert.equal(draft.config.decisionModel.typesafeEgressRevoked, true);
  assert.equal(view().typesafe.acknowledged, false);
  for (const use of ["recallFilter", "chunking", "emotion"]) assert.equal(view().uses[use].reason, "egress-blocked", use);
  assert.equal(view().uses.reminder.available, true);

  assert.equal((await controller.applyAdmin({ operation: "acknowledge-egress", target: "typesafe" }, writer)).ok, true);
  assert.equal(draft.config.decisionModel.typesafeEgressRevoked, undefined);
  assert.equal(view().typesafe.acknowledged, true);
  assert.equal(view().uses.recallFilter.available, true);
});
