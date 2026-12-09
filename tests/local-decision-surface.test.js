import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { Command } from "commander";
import { createReminderDecisionController, registerDecisionCli, registerLocalDecision } from "../adapter/openclaw/register-local-decision.js";
import { applyControlUiWriteAction, createFormTokenStore } from "../lib/setup/control-ui-write.js";
import { createControlUiHttpHandler } from "../lib/setup/control-ui-plugin-runtime.js";

test("dashboard write rights and a live switch share the same controller", async () => {
  const calls = [];
  let active;
  const controller = createReminderDecisionController({
    cfg: { reminders: { decider: "parser" } }, runtime: {},
    preparation: {
      status: id => ({ state: id === "d1-2b" ? "ready" : "missing", bytesTotal: 7 }),
      download: async () => { calls.push("download"); },
      prepare: async () => ({}), remove: async () => { calls.push("remove"); }, stop: async () => {},
    },
    supervisor: {
      select(spec) { active = spec; },
      restart: () => false,
      snapshot: () => ({ model: active?.model, state: active ? "running" : "idle" }),
      endpoint: async () => ({ address: "http://127.0.0.1:12345", apiKey: "managed-fixture" }),
      async stop() { active = null; calls.push("stop"); },
    },
  });
  const control = {
    action: "reminderDecision.switch",
    form: new URLSearchParams({ choice: "local", model: "d1-2b", threads: "3" }),
    deps: { reminderDecisionAction: request => controller.apply(request, async patch => { calls.push(patch); }) },
  };
  assert.deepEqual(await applyControlUiWriteAction({ ...control, mode: "reranker" }), { ok: false, code: "denied_mode" });
  assert.equal(controller.forCapture().reminders.decider, "parser");
  assert.equal((await applyControlUiWriteAction({ ...control, mode: "all" })).ok, true);
  assert.equal(controller.forCapture().reminders.decider, "local");
  assert.equal(controller.forCapture().localDecision.ready, true);
  assert.deepEqual(await controller.forCapture().localDecision.endpoint(),
    { address: "http://127.0.0.1:12345", apiKey: "managed-fixture" });
  assert.equal(active.threads, 3);
  assert.equal(calls[0].model, "d1-2b");
  assert.equal((await controller.apply({ operation: "switch", choice: "local", model: "kev-4b" }, async () => {})).code, "not_ready");
  const projection = { reminderDecision: { ...controller.snapshot(), writable: true } };
  async function render(mode) {
    const handler = createControlUiHttpHandler({ getProjection: async () => projection,
      write: mode === "off" ? null : { mode, applyAction: async () => ({ code: "denied_value" }), tokens: createFormTokenStore() } });
    let html;
    await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
    return html;
  }
  const readonly = await render("off");
  assert.match(readonly, /Reminder-Erkennung/);
  assert.match(readonly, /d1-2B/);
  assert.doesNotMatch(readonly, /reminderDecision\.download/);
  const writable = await render("all");
  assert.match(writable, /LFM Open License/);
  assert.match(writable, /reminderDecision\.download/);
  assert.match(writable, /läuft/);
  assert.doesNotMatch(writable, /reminderDecision\.restart/);
  await controller.apply({ operation: "remove", model: "d1-2b" }, async patch => { calls.push(patch.choice); });
  assert.equal(controller.forCapture().reminders.decider, "auto");
  assert.deepEqual(calls.slice(-3), ["stop", "auto", "remove"]);
});

test("dashboard explains why an idle download stopped", async () => {
  const handler = createControlUiHttpHandler({ getProjection: async () => ({
    reminderDecision: {
      supported: true, mode: "auto", selectedModel: "d1-2b",
      models: [{ id: "d1-2b", label: "d1-2B", state: "failed", errorCode: "download_idle_timeout" }],
    },
  }) });
  let html;
  await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
  assert.ok(html.includes("60 Sekunden ohne Antwort oder Daten"));
});

test("dashboard offers restart for a failed runtime and requires write mode and a fresh form token", async () => {
  const failedModel = { id: "d1-2b", label: "d1-2B", state: "ready", runtimeState: "failed", runtimeError: "runtime_exit" };
  const projection = { reminderDecision: {
    writable: true, supported: true, enabled: true, mode: "local", route: "parser", selectedModel: "d1-2b",
    models: [failedModel, { id: "kev-4b", label: "Kev-4B", state: "failed" }],
  } };
  const actions = [];
  function handlerFor(mode) {
    return createControlUiHttpHandler({
      getProjection: async () => projection,
      write: {
        mode, tokens: createFormTokenStore(),
        applyAction: input => applyControlUiWriteAction({
          ...input,
          deps: { reminderDecisionAction: async request => {
            actions.push(request);
            return { ok: true, code: "restart_started" };
          } },
        }),
      },
    });
  }
  async function request(handler, action, formToken) {
    const req = action ? Readable.from([Buffer.from(new URLSearchParams({ action, form_token: formToken }).toString())])
      : { method: "GET" };
    if (action) Object.assign(req, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } });
    const response = { setHeader(name, value) { this[name] = value; }, end(body) { this.body = body; } };
    await handler(req, response);
    return response;
  }
  const action = "reminderDecision.restart";
  const writable = handlerFor("all");
  const html = (await request(writable)).body;
  assert.match(html, /Laufzeit \(gemessen mit 6 Threads\)/);
  assert.equal((html.match(/value="reminderDecision\.restart"/g) ?? []).length, 1);
  const restartForm = html.match(/<form[^>]*>[^<]*<input[^>]*>[^<]*<input[^>]*value="reminderDecision\.restart"[^>]*>[\s\S]*?<\/form>/)?.[0];
  assert.match(restartForm, /<button type="submit">Neu starten<\/button>/);
  const token = /name="form_token" value="([^"]+)"/.exec(restartForm)?.[1];
  assert.ok(token);
  projection.reminderDecision.writable = false;
  assert.doesNotMatch((await request(writable)).body, /reminderDecision\.restart/);
  projection.reminderDecision.writable = true;
  const restricted = handlerFor("reranker");
  const restrictedHtml = (await request(restricted)).body;
  assert.doesNotMatch(restrictedHtml, /reminderDecision\.restart/);
  const restrictedToken = /name="form_token" value="([^"]+)"/.exec(restrictedHtml)?.[1];
  assert.ok(restrictedToken);
  assert.match((await request(restricted, action, restrictedToken)).location, /\?result=denied_mode$/);
  assert.match((await request(writable, action, "invalid-token")).location, /\?result=denied_token$/);
  assert.deepEqual(actions, []);
  const params = new URLSearchParams({ action, form_token: token, via: "fetch" });
  const iframe = { setHeader() {}, end() {} };
  await writable(postForm(params), iframe); // 7.25.4: state changes are POST only
  assert.equal(iframe.statusCode, 204);
  assert.match((await request(writable)).body, /Der Modellserver wird neu gestartet\./);
  assert.match((await request(writable, action, token)).location, /\?result=denied_token$/);
  assert.deepEqual(actions, [{ operation: "restart" }]);
});
function postForm(form, host = "127.0.0.1:18789") {
  const body = new URLSearchParams(form).toString();
  return {
    method: "POST",
    url: "/plugins/memory-lancedb-namespaced/control",
    headers: { host, "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  };
}


test("CLI flags call the same scoped gateway actions", async () => {
  const rpc = [];
  const output = [];
  for (const args of [
    ["status"], ["download", "--model", "d1-2b", "--accept-license"],
    ["switch", "--mode", "local", "--model", "d1-2b", "--threads", "4"],
    ["remove", "--model", "d1-2b"], ["restart"],
  ]) {
    const program = new Command();
    registerDecisionCli(program.command("plur1bus"), {
      callGateway: async (...call) => { rpc.push(call); return { ok: true }; },
      write: line => output.push(JSON.parse(line)),
    });
    await program.parseAsync(["plur1bus", "decision", ...args], { from: "user" });
  }
  assert.equal(rpc[0][0], "plur1bus.reminderDecision.status");
  assert.deepEqual(rpc[0][3].scopes, ["operator.read"]);
  assert.deepEqual(rpc[1][3].scopes, ["operator.write"]);
  assert.deepEqual(rpc[1][2], { operation: "download", model: "d1-2b", acceptLicense: true });
  assert.equal(rpc[2][2].threads, 4);
  assert.deepEqual(rpc[4][2], { operation: "restart" });
  assert.deepEqual(rpc[4][3].scopes, ["operator.write"]);
  assert.equal(output.length, 5);
});

test("gateway action persists only reminder selection and applies it in the current generation", async t => {
  const pluginId = "memory-lancedb-namespaced";
  const config = { reminders: { decider: "parser", jev: { baseUrl: "http://127.0.0.1:8080" } }, autoCapture: false };
  const draft = { plugins: { entries: { [pluginId]: { config: structuredClone(config) } } } };
  const methods = new Map();
  const hooks = new Map();
  let activate;
  const local = registerLocalDecision({
    api: {
      on: (name, handler) => hooks.set(name, handler),
      registerService: service => { activate = service.start; },
      registerGatewayMethod: (method, handler, options) => methods.set(method, { handler, options }),
      runtime: { config: { mutateConfigFile: async request => {
        assert.equal(request.afterWrite.mode, "none");
        request.mutate(draft);
      } } },
    },
    cfg: config, stateRoot: "/fixture-live-reminder-config",
  });
  local.registerLifecycle();
  t.after(() => hooks.get("gateway_stop")());
  activate();
  const action = methods.get("plur1bus.reminderDecision.action");
  assert.deepEqual(action.options, { scope: "operator.write" });
  let response;
  await action.handler({ params: { operation: "switch", choice: "typesafe", threads: 2 },
    respond: (ok, data) => { assert.equal(ok, true); response = data; } });
  assert.equal(response.ok, true);
  assert.deepEqual(draft.plugins.entries[pluginId].config, {
    ...config, reminders: { ...config.reminders, decider: "typesafe", local: { threads: 2 } },
  });
  assert.equal(local.forCapture().reminders.decider, "typesafe");
});
