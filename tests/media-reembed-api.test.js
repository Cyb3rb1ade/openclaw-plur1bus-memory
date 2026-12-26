/**
 * Request validation, command line and admin dispatch of the media re-embedding actions (B1-13b, design 5).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MEDIA_ADMIN_METHOD, planMediaCommand, registerMediaApi, registerMediaCli, validateMediaRequest } from "../adapter/openclaw/register-media-api.js";
import { createMediaAdmin } from "../lib/media/admin.js";
import { describeMediaSpace } from "../lib/media/view.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { createControlUiHttpHandler } from "../lib/setup/control-ui-plugin-runtime.js";

const ok = (request) => { validateMediaRequest({ operation: "reembed", ...request }); };
const bad = (request) => assert.throws(() => ok(request), (error) => error.code === "denied_value", JSON.stringify(request));

describe("media reembed requests", () => {
  it("each action takes exactly its fields", () => {
    ok({});
    ok({ action: "report" });
    ok({ action: "plan", profile: "p" });
    ok({ action: "token", id: "media-1", for: "run" });
    ok({ action: "token", id: "media-1", for: "discard-previous" });
    ok({ action: "token", id: "media-1", for: "discard-previous", scope: "holder" });
    bad({ action: "token", id: "media-1", for: "discard-previous", scope: "target" });
    bad({ action: "token", id: "media-1", for: "run", scope: "previous" });
    ok({ action: "run", id: "media-1", token: "t" });
    ok({ action: "catchup", id: "media-1", token: "t" });
    ok({ action: "switch", id: "media-1", token: "t" });
    for (const action of ["pause", "cancel", "rollback", "switchbackPreview"]) ok({ action, id: "media-1" });
    ok({ action: "switchback", id: "media-1", acknowledgeLostWrites: true });
    ok({ action: "discard", id: "media-1" });
    ok({ action: "discard", id: "media-1", scope: "previous", token: "t", deleteStranded: true, listSnapshots: true });
    ok({ action: "discard", id: "media-1", scope: "rolledBack", token: "t", confirmUniqueRows: true });
    ok({ action: "discard", id: "media-1", scope: "holder", token: "t", deleteStranded: true, listSnapshots: true });
    ok({ action: "cleanup", graceDays: 14, apply: true });
    ok({ action: "status" });
    ok({ action: "status", id: "media-1" });
    bad({ action: "plan" });
    bad({ action: "token", id: "media-1", for: "nope" });
    bad({ action: "token", id: "media-1", for: "run", token: "t" });
    bad({ action: "run", id: "media-1" });
    bad({ action: "switch", id: "media-1", token: "t", scope: "previous" });
    bad({ action: "cancel", id: "media-1", token: "t" });
    bad({ action: "switchback", id: "media-1", acknowledgeLostWrites: "yes" });
    bad({ action: "switchbackPreview", id: "media-1", acknowledgeLostWrites: true });
    bad({ action: "discard", id: "media-1", scope: "all" });
    bad({ action: "discard", id: "media-1", deleteStranded: true });
    bad({ action: "discard", id: "media-1", scope: "previous", confirmUniqueRows: true });
    bad({ action: "discard", id: "media-1", scope: "holder", confirmUniqueRows: true });
    bad({ action: "discard", id: "media-1", profile: "p" });
    bad({ action: "cleanup", id: "media-1" });
    bad({ action: "cleanup", graceDays: -1 });
    bad({ action: "report", id: "media-1" });
    bad({ action: "frobnicate", id: "media-1" });
    bad({ action: "run", id: "../x", token: "t" });
  });

  it("the command line maps its verbs, options and the hidden token", () => {
    assert.deepEqual(planMediaCommand("reembed", "switch", { id: "media-1" }).request, { operation: "reembed", action: "switch", id: "media-1", token: "pending" });
    assert.equal(planMediaCommand("reembed", "switch", { id: "media-1" }).readToken, true);
    assert.equal(planMediaCommand("reembed", "run", { id: "media-1", token: "legacy" }).readToken, undefined, "run keeps --token");
    assert.equal(planMediaCommand("reembed", "catchup", { id: "media-1" }).readToken, true);
    assert.equal(planMediaCommand("reembed", "discard", { id: "media-1", scope: "previous", deleteStranded: true }).readToken, true);
    assert.equal(planMediaCommand("reembed", "discard", { id: "media-1", scope: "holder", deleteStranded: true }).readToken, true, "a holder discard reads the token hidden too");
    assert.equal(planMediaCommand("reembed", "discard", { id: "media-1" }).readToken, undefined, "a target discard takes no token");
    assert.deepEqual(planMediaCommand("reembed", "switchback", { id: "media-1", preview: true }).request, { operation: "reembed", action: "switchbackPreview", id: "media-1" });
    assert.deepEqual(planMediaCommand("reembed", "switchback", { id: "media-1", acknowledgeLostWrites: true }).request, { operation: "reembed", action: "switchback", id: "media-1", acknowledgeLostWrites: true });
    assert.deepEqual(planMediaCommand("reembed", "cleanup", { graceDays: "3", apply: true }).request, { operation: "reembed", action: "cleanup", graceDays: 3, apply: true });
    assert.deepEqual(planMediaCommand("reembed", "token", { id: "media-1", for: "run" }).request, { operation: "reembed", action: "token", id: "media-1", for: "run" });
    assert.throws(() => planMediaCommand("reembed", "switchbackPreview", { id: "media-1" }), (error) => error.code === "denied_value");
    assert.throws(() => planMediaCommand("status", undefined, { scope: "previous" }), (error) => error.code === "denied_value", "another verb refuses the options");
  });

  it("the command reads the token hidden and sends it in the request, never from argv", async () => {
    const sent = [];
    const commands = [];
    const root = { command: () => {
      const command = { description: () => command, argument: () => command, option: () => command, action: (fn) => { commands.push(fn); return command; } };
      return command;
    } };
    registerMediaCli(root, { callGateway: async (method, _o, params) => { sent.push({ method, params }); return { ok: true }; }, write: () => {}, readToken: async () => "reemb_v1_hidden" });
    await commands[0]("reembed", "switch", { id: "media-1" });
    assert.equal(sent[0].params.token, "reemb_v1_hidden");
    assert.equal(sent[0].method, "plur1bus.media.admin");
    const failed = [];
    const out = [];
    registerMediaCli(root, { callGateway: async () => ({ ok: true }), write: (text) => out.push(text), setExitCode: (code) => failed.push(code), readToken: async () => { throw new Error("reembedding confirmation token is required on stdin"); } });
    await commands[1]("reembed", "switch", { id: "media-1" });
    assert.match(out.join(""), /token_required/);
    assert.deepEqual(failed, [1]);
  });

  it("discard without --scope asks for the token once when the runtime answers invalid_token (rolled-back migration)", async () => {
    const commands = [];
    const root = { command: () => {
      const command = { description: () => command, argument: () => command, option: () => command, action: (fn) => { commands.push(fn); return command; } };
      return command;
    } };
    const sent = [];
    registerMediaCli(root, {
      callGateway: async (_method, _o, params) => { sent.push(params); return params.token ? { ok: true, code: "reembed_discarded" } : { ok: false, code: "invalid_token" }; },
      write: () => {}, setExitCode: () => {}, readToken: async () => "reemb_v1_hidden",
    });
    await commands[0]("reembed", "discard", { id: "media-1" });
    assert.equal(sent.length, 2);
    assert.equal(sent[0].token, undefined, "a target discard is first sent without a token");
    assert.equal(sent[1].token, "reemb_v1_hidden");
    sent.length = 0;
    await commands[0]("reembed", "discard", { id: "media-1", scope: "target" });
    assert.equal(sent.length, 1, "an explicit scope is never retried");
  });

  it("the admin hands every action to the runtime and refuses without one", async () => {
    const calls = [];
    const runtime = new Proxy({}, { get: (_t, name) => (name === "then" ? undefined : async (request) => { calls.push([name, request]); return { ok: true, code: String(name) }; }) });
    const admin = createMediaAdmin({ liveConfig: () => ({ enabled: true }), writer: null, baseDbPath: "/nonexistent-base", reembed: async () => runtime });
    const run = (request) => admin.apply({ operation: "reembed", ...request });
    await run({ action: "token", id: "m1", for: "run" });
    await run({ action: "catchup", id: "m1", token: "t" });
    await run({ action: "cancel", id: "m1" });
    await run({ action: "switch", id: "m1", token: "t" });
    await run({ action: "switchbackPreview", id: "m1" });
    await run({ action: "switchback", id: "m1", acknowledgeLostWrites: true });
    await run({ action: "rollback", id: "m1" });
    await run({ action: "discard", id: "m1", scope: "previous", token: "t", deleteStranded: true });
    await run({ action: "cleanup", graceDays: 2, apply: true });
    assert.deepEqual(calls.map(([name]) => name), ["token", "catchup", "cancel", "switch", "switchbackPreview", "switchback", "rollback", "discard", "cleanup"]);
    assert.deepEqual(calls[7][1], { id: "m1", scope: "previous", token: "t", deleteStranded: true, confirmUniqueRows: false, listSnapshots: false });
    assert.deepEqual(calls[1][1], { id: "m1", token: "t" });
    const none = createMediaAdmin({ liveConfig: () => ({ enabled: true }), writer: null, baseDbPath: "/nonexistent-base", reembed: async () => null });
    assert.equal((await none.apply({ operation: "reembed", action: "switch", id: "m1", token: "t" })).code, "runtime_unavailable");
  });
});

describe("media re-embedding read line of the page", () => {
  it("shows state, restart flag and numbers, and nothing without the block", async () => {
    const raw = { enabled: true, modalities: { image: true, audio: false }, capture: { mode: "shadow", chatKinds: { direct: true, group: false } } };
    const block = { register: { epoch: 2, retained: [{ role: "previous" }] }, latest: { state: "completed", plan: { rows: { total: 10, migratable: 8 } }, discardPreview: { stranded: { blob_missing: 2, too_large: 0 } } } };
    const withLine = await describeMediaSpace({ raw, reembed: block, restartRequired: true });
    assert.deepEqual(withLine.reembed, { state: "completed", restartRequired: true, epoch: 2, retained: 1, rows: { total: 10, migratable: 8 }, stranded: 2 });
    assert.equal((await describeMediaSpace({ raw })).reembed, undefined);
    assert.equal((await describeMediaSpace({ raw: { enabled: false }, reembed: block })).reembed, undefined, "no line for a disabled space");
    let html;
    const handler = createControlUiHttpHandler({ getProjection: async () => buildControlPlaneProjection({ config: {}, mediaSpace: withLine }), write: null });
    await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
    const card = html.slice(html.indexOf('id="media-space"'), html.indexOf("</section>", html.indexOf('id="media-space"')));
    assert.match(card, /<th scope="row">Re-Embedding<\/th><td>umgeschaltet; Neustart nötig: ja; Zeilen 8 von 10; zurückgeblieben 2<\/td>/);
    assert.doesNotMatch(card, /<form|<button/);
  });

  it("a failed status read shows a code, not \"keine Migration\"; rows that do not move count before any preview", async () => {
    const raw = { enabled: true, modalities: { image: true, audio: false }, capture: { mode: "shadow", chatKinds: { direct: true, group: false } } };
    const failed = await describeMediaSpace({ raw, reembed: { configured: true, error: { code: "failed" } } });
    assert.equal(failed.reembed.error, "failed");
    const damaged = await describeMediaSpace({ raw, reembed: { register: {}, latest: { error: { code: "reembedding_state_invalid" } } } });
    assert.equal(damaged.reembed.error, "reembedding_state_invalid");
    const planned = await describeMediaSpace({ raw, reembed: { latest: { state: "planned", plan: { rows: { total: 10, migratable: 7 } }, discardPreview: null } } });
    assert.equal(planned.reembed.stranded, 3);
    const render = async (line) => {
      let html;
      const handler = createControlUiHttpHandler({ getProjection: async () => buildControlPlaneProjection({ config: {}, mediaSpace: { ...failed, reembed: line } }), write: null });
      await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
      return html.slice(html.indexOf('id="media-space"'), html.indexOf("</section>", html.indexOf('id="media-space"')));
    };
    const card = await render(failed.reembed);
    assert.match(card, /Re-Embedding<\/th><td>Status nicht lesbar \(failed\)<\/td>/);
    assert.doesNotMatch(card, /keine Migration/);
    assert.match(await render(planned.reembed), /<td>geplant; Neustart nötig: nein; Zeilen 7 von 10; zurückgeblieben 3/);
  });
});

describe("media reembed status without a runtime", () => {
  const handlerFor = (cfg, deps) => {
    const methods = new Map();
    registerMediaApi({ api: { registerGatewayMethod: (name, fn) => methods.set(name, fn) }, cfg, deps });
    return methods.get(MEDIA_ADMIN_METHOD);
  };
  const call = async (handler, params) => {
    let answer;
    await handler({ params, respond: (_ok, payload) => { answer = payload; } });
    return answer;
  };

  it("answers read-only reembed actions at once with runtime_unavailable when the media space is off or absent", async () => {
    for (const cfg of [{}, { mediaSpace: { enabled: false } }]) {
      const handler = handlerFor(cfg, { writer: null });
      for (const action of [undefined, "report", "status"]) {
        const started = Date.now();
        const answer = await call(handler, { operation: "reembed", ...(action ? { action } : {}) });
        assert.deepEqual(answer, { ok: false, code: "runtime_unavailable" });
        assert.ok(Date.now() - started < 500, "no import, no probe, no wait");
      }
    }
  });

  it("the command gives a read-only reembed call a short timeout and turns a silent gateway into gateway_timeout", async () => {
    const seen = [];
    const out = [];
    const exits = [];
    const commands = [];
    const root = { command: () => {
      const command = { description: () => command, argument: () => command, option: () => command, action: (fn) => { commands.push(fn); return command; } };
      return command;
    } };
    registerMediaCli(root, {
      callGateway: async (method, options) => { seen.push(options.timeout); if (seen.length === 1) throw new Error("gateway timeout after 10000ms"); return { ok: true }; },
      write: (text) => out.push(text), setExitCode: (code) => exits.push(code),
    });
    await commands[0]("reembed", "status", {});
    assert.equal(seen[0], "10000");
    assert.match(out.join(""), /gateway_timeout/);
    assert.deepEqual(exits, [1]);
    await commands[0]("reembed", "pause", { id: "media-1" });
    assert.equal(seen[1], "600000", "N55-B-10: a switch holds the gate up to 120 s, the command waits for its answer");
  });
});
