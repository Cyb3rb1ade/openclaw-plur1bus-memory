import { test } from "node:test";
import assert from "node:assert/strict";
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
      snapshot: () => ({ model: active?.model, state: active ? "running" : "idle" }),
      endpoint: async () => "http://127.0.0.1:12345",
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
  await controller.apply({ operation: "remove", model: "d1-2b" }, async patch => { calls.push(patch.choice); });
  assert.equal(controller.forCapture().reminders.decider, "auto");
  assert.deepEqual(calls.slice(-3), ["stop", "auto", "remove"]);
});

test("CLI flags call the same scoped gateway actions", async () => {
  const rpc = [];
  const output = [];
  for (const args of [
    ["status"], ["download", "--model", "d1-2b", "--accept-license"],
    ["switch", "--mode", "local", "--model", "d1-2b", "--threads", "4"],
    ["remove", "--model", "d1-2b"],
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
  assert.equal(output.length, 4);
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
