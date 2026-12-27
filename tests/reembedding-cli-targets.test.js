import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createReembeddingGatewayHandlers,
  executeReembeddingCli,
  formatReembeddingProgress,
  namedTargetFromCliOptions,
  REEMBEDDING_GATEWAY_METHODS,
  registerReembeddingRuntime,
} from "../lib/setup/reembedding-plugin-runtime.js";

const baseCoordinator = (extra = {}) => ({
  status: async (id) => ({ id, state: "running" }),
  plan: async (request) => ({ plan: { id: request.id }, request, confirmation: { token: "t" } }),
  apply: async () => ({}), resume: async () => ({}), validate: async () => ({ state: "ready_to_switch" }),
  ...extra,
});
const switchRuntime = { switchGeneration: async () => ({}), planManualRollback: async () => ({}) };
const call = (handler, params) => new Promise((resolve) => handler({ params, respond: (ok, result, error) => resolve({ ok, result, error }) }));

function registered(extra = {}) {
  const gateway = [];
  const actions = [];
  registerReembeddingRuntime({
    api: { registerGatewayMethod: (name, h, o) => gateway.push([name, o.scope]), registerCli() {}, session: { controls: { registerSessionAction: (a) => actions.push(a) } } },
    coordinator: baseCoordinator(), switchRuntime, ...extra,
  });
  return { gateway, actions };
}

describe("reembedding CLI and gateway: targets, estimate, job control", () => {
  it("without the new capabilities only the 7.26.1 methods are registered (owner rule)", () => {
    const { gateway, actions } = registered();
    assert.deepStrictEqual(gateway.map(([name]) => name), ["status", "plan", "apply", "resume", "switch", "rollback"].map((k) => REEMBEDDING_GATEWAY_METHODS[k]));
    assert.deepStrictEqual(actions[0].schema.properties.operation.enum, ["plan", "apply", "resume", "switch", "rollback"]);
  });

  it("registers the new methods with their scopes when the capabilities exist", () => {
    const { gateway } = registered({
      driver: { start: async () => ({}), pause: async () => ({}), catchUp: async () => ({}), status: () => null },
      lifecycle: { cancel: async () => ({}), discard: async () => ({}), cleanup: async () => ({}), reissueToken: async () => ({}) },
      estimate: async () => ({}), stateStore: { list: () => [] },
    });
    const scopes = Object.fromEntries(gateway.map(([n, s]) => [n.split(".").pop(), s]));
    for (const name of ["run", "pause", "validate", "cancel", "discard", "cleanup", "token", "estimate"]) assert.equal(scopes[name], "operator.admin", name);
    assert.equal(scopes.list, "operator.read");
    assert.equal(scopes.status, "operator.read");
  });

  it("plan by profile resolves server-side; dry run saves nothing; raw target stays as before", async () => {
    const saved = [];
    const coordinator = baseCoordinator({
      plan: async (r) => { saved.push(r); return { plan: { id: r.id } }; },
      planPreview: async (r) => ({ plan: { id: r.id }, dryRun: true }),
    });
    const handlers = createReembeddingGatewayHandlers({ coordinator, switchRuntime });
    const named = await call(handlers.plan, { id: "m1", profile: "embeddinggemma-2-256" });
    assert.equal(named.ok, true);
    assert.equal(saved[0].target.fingerprint.dimensions, 256);
    assert.equal(named.result.target.kind, "local");
    const dry = await call(handlers.plan, { id: "m2", profile: "embeddinggemma-2-256", dryRun: true });
    assert.equal(dry.result.dryRun, true);
    assert.equal(saved.length, 1);
    const raw = await call(handlers.plan, { id: "m3", target: { fingerprint: { x: 1 } } });
    assert.equal(raw.ok, true);
    assert.equal(saved[1].target.fingerprint.x, 1);
    const both = await call(handlers.plan, { id: "m4", profile: "embeddinggemma-2-256", target: {} });
    assert.equal(both.ok, false);
    const badUrl = await call(handlers.plan, { id: "m5", provider: "openai-compatible", model: "m", dimensions: 8, baseUrl: "http://example.com", apiKeyEnv: "K" });
    assert.equal(badUrl.ok, false);
    assert.equal(saved.length, 2);
    const secret = await call(handlers.plan, { id: "m6", profile: "x", apiKey: "sk-1" });
    assert.equal(secret.ok, false);
  });

  it("preserves dry-run for stdin JSON plans through the gateway", async () => {
    const saved = [];
    const handlers = createReembeddingGatewayHandlers({
      coordinator: baseCoordinator({ plan: async r => saved.push(r), planPreview: async r => r }), switchRuntime,
    });
    const planRequest = { id: "m-raw", target: { fingerprint: { model: "model" } } };
    const result = await executeReembeddingCli({
      operation: "plan", planRequest, options: { dryRun: true }, write() {},
      callGateway: async (_method, _options, params) => (await call(handlers.plan, params)).result,
    });
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.migration, planRequest);
    assert.equal(saved.length, 0);
    assert.equal((await call(handlers.plan, { ...planRequest, dryRun: "yes" })).ok, false);
  });

  it("preserves known switch codes and retryability for gateway callers", async () => {
    const handlers = createReembeddingGatewayHandlers({
      coordinator: baseCoordinator(), switchRuntime: { ...switchRuntime, switchGeneration: async () => {
        throw Object.assign(new Error("timeout"), { code: "reembedding_catchup_timeout", retryable: true });
      } },
    });
    const result = await call(handlers.switch, { id: "m1", token: "tok" });
    assert.equal(result.error.code, "reembedding_catchup_timeout");
    assert.equal(result.error.retryable, true);
  });

  it("estimate resolves the target and passes the probe flag only when set", async () => {
    const seen = [];
    const handlers = createReembeddingGatewayHandlers({
      coordinator: baseCoordinator(), switchRuntime, estimate: async (x) => { seen.push(x); return { totals: {} }; },
    });
    await call(handlers.estimate, { profile: "embeddinggemma-2-256" });
    await call(handlers.estimate, { profile: "embeddinggemma-2-256", probe: true });
    assert.deepStrictEqual(seen.map((s) => s.probe), [false, true]);
    assert.equal((await call(handlers.estimate, {})).ok, false);
    assert.equal((await call(handlers.estimate, { profile: "embeddinggemma-2-256", space: "media" })).ok, false);
  });

  it("list shows targets and migrations; status adds progress when a driver exists", async () => {
    const stateStore = { list: () => [{ id: "a", state: "running", createdAt: "x", updatedAt: "y", source: { fingerprint: { provider: "p", model: "m", dimensions: 3 }, tables: [{ rowCount: 5 }] }, target: {} }] };
    const driver = { start: async () => ({}), status: () => ({ active: true, progress: { phase: "copy", percent: 40 } }) };
    const handlers = createReembeddingGatewayHandlers({ coordinator: baseCoordinator(), switchRuntime, stateStore, driver });
    const list = await call(handlers.list, {});
    assert.equal(list.result.migrations[0].rows, 5);
    assert.ok(list.result.targets.length > 5);
    const status = await call(handlers.status, { id: "a" });
    assert.equal(status.result.progress.percent, 40);
    assert.equal(status.result.active, true);
  });

  it("job control methods call the driver and lifecycle with validated input", async () => {
    const log = [];
    const driver = {
      start: async (x) => { log.push(["start", x]); return { id: x.id, state: "running" }; },
      pause: async (x) => { log.push(["pause", x]); },
      catchUp: async (x) => { log.push(["catchUp", x]); },
      status: () => null,
    };
    const lifecycle = {
      cancel: async (x) => { log.push(["cancel", x]); return { state: "cancelled" }; },
      discard: async (x) => { log.push(["discard", x]); return {}; },
      cleanup: async (x) => { log.push(["cleanup", x]); return {}; },
      reissueToken: async (x) => { log.push(["token", x]); return { token: "n" }; },
    };
    const coordinator = baseCoordinator({ status: async (id) => ({ id, state: "ready_to_switch" }) });
    const h = createReembeddingGatewayHandlers({ coordinator, switchRuntime: { ...switchRuntime, rollbackSwitch: async (x) => { log.push(["back", x]); return {}; } }, driver, lifecycle });
    await call(h.run, { id: "m", token: "tok" });
    await call(h.pause, { id: "m" });
    await call(h.cancel, { id: "m" });
    await call(h.discard, { id: "m" });
    await call(h.cleanup, {});
    await call(h.cleanup, { graceDays: 3, apply: true });
    await call(h.token, { id: "m" });
    await call(h.validate, { id: "m", token: "tok" });
    await call(h.switchback, { id: "m", acknowledgeLostWrites: true });
    assert.equal((await call(h.switchback, { id: "m", acknowledgeLostWrites: false })).ok, false);
    assert.equal((await call(h.run, { id: "../x", token: "t" })).ok, false);
    assert.deepStrictEqual(log.map((e) => e[0]), ["start", "pause", "cancel", "discard", "cleanup", "cleanup", "token", "catchUp", "back"]);
    assert.deepStrictEqual(log[4][1], { graceDays: 14, apply: false });
    assert.deepStrictEqual(log[5][1], { graceDays: 3, apply: true });
  });

  it("CLI: operations map to the right methods and scopes; resume continues the job unless --legacy", async () => {
    const calls = [];
    const callGateway = async (method, _o, params, opts) => { calls.push([method.split(".").pop(), params, opts.scopes[0]]); return { migration: { state: "running" } }; };
    const run = (operation, extra = {}) => executeReembeddingCli({ operation, id: "m1", callGateway, readConfirmationToken: async () => "tok", write: () => {}, ...extra });
    await run("list");
    await run("status");
    await run("pause");
    await run("resume");
    await run("resume", { options: { legacy: true } });
    await run("validate", { options: { catchUp: true } });
    await run("rollback", { options: { acknowledgeLostWrites: true } });
    await run("rollback", { newMigrationId: "rev" });
    await run("cleanup", { options: { graceDays: "7", apply: true } });
    await run("estimate", { planRequest: { profile: "p", probe: true } });
    assert.deepStrictEqual(calls.map((c) => [c[0], c[2]]), [
      ["list", "operator.read"], ["status", "operator.read"], ["pause", "operator.admin"], ["run", "operator.admin"],
      ["resume", "operator.admin"], ["validate", "operator.admin"], ["switchback", "operator.admin"], ["rollback", "operator.admin"],
      ["cleanup", "operator.admin"], ["estimate", "operator.admin"],
    ]);
    assert.deepStrictEqual(calls[3][1], { id: "m1", token: "tok" });
    assert.deepStrictEqual(calls[6][1], { id: "m1", acknowledgeLostWrites: true });
    assert.deepStrictEqual(calls[8][1], { graceDays: 7, apply: true });
    await assert.rejects(run("bogus"));
  });

  it("CLI --wait polls status, prints progress to the progress stream and stops at ready_to_switch", async () => {
    const states = [
      { migration: { state: "running" }, progress: { phase: "copy", percent: 10, rowsDone: 1, rowsTotal: 10, etaMs: 60000 }, active: true },
      { migration: { state: "validating" }, progress: { phase: "validate", percent: 90 }, active: true },
      { migration: { state: "ready_to_switch" }, progress: null, active: false },
    ];
    let index = 0;
    const methods = [];
    const callGateway = async (method) => { methods.push(method.split(".").pop()); return states[Math.min(index++, 2)]; };
    const lines = [];
    const out = [];
    const result = await executeReembeddingCli({
      operation: "run", id: "m1", callGateway, readConfirmationToken: async () => "tok", write: (c) => out.push(c),
      writeProgress: (l) => lines.push(l), sleep: async () => {}, options: { wait: true },
    });
    assert.equal(result.migration.state, "ready_to_switch");
    assert.deepStrictEqual(methods, ["run", "status", "status"]);
    assert.match(lines[0], /10%.*1\/10 rows.*60s left/);
    assert.equal(JSON.parse(out.join("")).migration.state, "ready_to_switch");
  });

  it("CLI --wait gives up when the job is not active any more and the state never changes", async () => {
    const callGateway = async () => ({ migration: { state: "running" }, progress: null, active: false });
    const result = await executeReembeddingCli({
      operation: "run", id: "m1", callGateway, readConfirmationToken: async () => "t", write: () => {},
      writeProgress: () => {}, sleep: async () => {}, options: { wait: true },
    });
    assert.equal(result.migration.state, "running");
  });

  it("formats progress and builds named targets from options", () => {
    assert.equal(formatReembeddingProgress(null), "no running copy job");
    assert.match(formatReembeddingProgress({ phase: "delta", pass: 2, percent: 50.4, rowsPerSec: 12.34, paused: true }), /phase delta, pass 2, 50%, 12.3 rows\/s, paused/);
    assert.equal(namedTargetFromCliOptions({}), null);
    assert.deepStrictEqual(namedTargetFromCliOptions({ targetProfile: "p", wait: true }), { profile: "p" });
  });
});
