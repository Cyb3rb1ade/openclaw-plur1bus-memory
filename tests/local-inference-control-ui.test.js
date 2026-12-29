/**
 * 7.27.0 package I4: dashboard surface of the shared inference instance: admin-tier actions, audit, result texts,
 * status line, projection, server-rendered card and the native SPA card. Everything is injected.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INSTANCE_ADMIN_ACTIONS, applyControlUiWriteAction, controlActionTier, createFormTokenStore, writeResultText,
} from "../lib/setup/control-ui-write.js";
import {
  CONTROL_UI_ACTION_METHOD, CONTROL_UI_ADMIN_ACTION_METHOD, createControlUiHttpHandler, registerControlUiRuntime,
} from "../lib/setup/control-ui-plugin-runtime.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { describeInstance, renderInstanceLine } from "../lib/local-inference/view.js";
import { collectStatusData } from "../lib/telegram-commands/status-data.js";
import { renderStatus } from "../lib/telegram-commands/status.js";
import { RPC_RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { ADMIN_CONTROL_ACTIONS, INSTANCE_CONTROL_ACTIONS, INSTANCE_STATUS_METHOD, mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { instanceAddPayload, instanceHostOf } from "../dist/control-ui/jev-key/views.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";

const SECRET = "sk-test-SECRET-VALUE-0123456789";
const form = pairs => new URLSearchParams(pairs);
const admin = (action, pairs, deps, mode = "all") => applyControlUiWriteAction({ action, form: form(pairs), mode, access: "admin", deps });

const SNAPSHOT = {
  configured: true, valid: true, writable: true,
  slots: {
    chat: { run: false, model: "d1-2b", files: { state: "ready", errorCode: null }, process: { state: "idle", errorCode: null } },
    embedding: { run: false, profile: null, files: { state: "missing" }, process: { state: "not-installed", errorCode: null } },
  },
  models: [{ id: "d1-2b", label: "D1", size: 1_500_000_000, license: "LFM", requiresLicense: false, state: "ready" }],
  instance: {
    configured: true, uses: { decision: "gpu", embeddingTarget: "off", mediaEmbedding: "off" },
    chosen: { "decision:systemone": "gpu1" },
    endpoints: [{
      id: "gpu1", label: "GPU-Host", host: "gpu1.example.ts.net:8443", backend: "llama-server", enabled: true, priority: 10, state: "healthy",
      blocked: null, latencyMs: 41, egress: { required: true, acknowledged: true }, apiKeyEnv: "GPU1_KEY",
      capabilities: { chat: true, systemone: true, embeddings: { ok: true, dimensions: 768, verified: "canary" }, vision: "yes", audio: "unknown" },
      queue: { inflight: 1, waiting: { interactive: 0, capture: 2, background: 0 } },
    }, {
      id: "gpu2", label: "Zweiter", host: "gpu2.example.com", backend: "other", enabled: true, priority: 20, state: "blocked", blocked: "egress-blocked",
      latencyMs: null, egress: { required: true, acknowledged: false }, capabilities: null, queue: { inflight: 0, waiting: {} },
    }],
    local: [], profiles: [{ id: "p1", model: "m", dimensions: 768 }],
  },
};

// ---- write layer -------------------------------------------------------------------------------------------------

test("every instance action is admin tier, refused for the write tier and in the reranker-only mode", async () => {
  assert.equal(INSTANCE_ADMIN_ACTIONS.length, 12);
  const calls = [];
  const deps = { instanceAdminAction: async (request) => { calls.push(request); return { ok: true, code: "probed" }; }, logger: {}, audit: () => true };
  for (const action of INSTANCE_ADMIN_ACTIONS) {
    assert.equal(controlActionTier(action, form({})), "admin", action);
    assert.ok(ADMIN_CONTROL_ACTIONS.has(action), `${action} is admin in the SPA too`);
    assert.deepEqual(await applyControlUiWriteAction({ action, form: form({ id: "gpu1", slot: "chat" }), mode: "all", access: "write", deps }), { ok: false, code: "denied_action" });
    assert.deepEqual(await applyControlUiWriteAction({ action, form: form({ id: "gpu1", slot: "chat" }), mode: "reranker", access: "admin", deps }), { ok: false, code: "denied_mode" });
    assert.deepEqual(await applyControlUiWriteAction({ action, form: form({}), mode: "off", access: "admin", deps }), { ok: false, code: "denied_mode" });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual([...INSTANCE_CONTROL_ACTIONS], [...INSTANCE_ADMIN_ACTIONS], "the SPA and the server list the same actions");
  assert.deepEqual(await admin("instance.probe", {}, {}), { ok: false, code: "denied_action" }, "without the capability the action is denied");
});

test("actions build strictly typed requests; malformed numbers and missing fields never reach the controller", async () => {
  const calls = [];
  const deps = { instanceAdminAction: async (request) => { calls.push(request); return { ok: true, code: "probed" }; }, audit: () => true, logger: {} };
  await admin("instance.use", { use: "decision", mode: "gpu" }, deps);
  await admin("instance.add", { id: "gpu1", baseUrl: "https://gpu1.example.com", priority: "10", timeoutMs: "20000", apiKeyEnv: "GPU1_KEY", acknowledge: "yes", embeddingProfile: "p1", modelSha256: "a".repeat(64) }, deps);
  await admin("instance.remove", { id: "gpu1" }, deps);
  await admin("instance.probe", { id: "gpu1", deep: "yes" }, deps);
  await admin("instance.egress.ack", { id: "gpu1" }, deps);
  await admin("instance.egress.revoke", { id: "gpu1" }, deps);
  await admin("instance.install", { slot: "chat", model: "d1-2b", accept_license: "yes" }, deps);
  await admin("instance.cancel", { slot: "chat" }, deps);
  await admin("instance.uninstall", { slot: "chat" }, deps);
  await admin("instance.start", { slot: "chat" }, deps);
  await admin("instance.stop", { slot: "chat" }, deps);
  await admin("instance.restart", { slot: "chat" }, deps);
  assert.deepEqual(calls, [
    { operation: "set-use", use: "decision", mode: "gpu" },
    { operation: "add", id: "gpu1", baseUrl: "https://gpu1.example.com", apiKeyEnv: "GPU1_KEY", embeddingProfile: "p1", modelSha256: "a".repeat(64), priority: 10, timeoutMs: 20000, acknowledgeEgress: true },
    { operation: "remove", id: "gpu1" },
    { operation: "probe", id: "gpu1", deep: true },
    { operation: "acknowledge-egress", id: "gpu1" },
    { operation: "revoke-egress", id: "gpu1" },
    { operation: "install", slot: "chat", model: "d1-2b", acceptLicense: true },
    { operation: "cancel-install", slot: "chat" },
    { operation: "uninstall", slot: "chat" },
    { operation: "start", slot: "chat" },
    { operation: "stop", slot: "chat" },
    { operation: "restart", slot: "chat" },
  ]);
  calls.length = 0;
  for (const [action, pairs] of [
    ["instance.add", { id: "gpu1", baseUrl: "https://x.example.com", priority: "ten" }], ["instance.add", { id: "gpu1" }], ["instance.add", { baseUrl: "https://x.example.com" }],
    ["instance.add", { id: "gpu1", baseUrl: "https://x.example.com", timeoutMs: "1.5" }], ["instance.use", { use: "decision" }], ["instance.remove", {}], ["instance.start", {}],
  ]) {
    assert.deepEqual(await admin(action, pairs, deps), { ok: false, code: "denied_value" }, `${action} ${JSON.stringify(pairs)}`);
  }
  assert.deepEqual(calls, []);
});

test("controller answers map to result codes with a server text and a German-only SPA text", async () => {
  const answer = async (reply) => admin("instance.probe", { id: "gpu1" }, { instanceAdminAction: async () => reply, audit: () => true, logger: {} });
  const successes = ["added", "updated", "removed", "removed_audit_failed", "acknowledge_egress", "revoke_egress", "profile_added", "profile_removed", "use_set", "probed", "install_started",
    "install_cancelled", "install_unchanged", "uninstalled", "uninstalled_audit_failed", "started", "stopped", "restart_started", "restart_unchanged", "local_set"];
  for (const code of successes) assert.deepEqual(await answer({ ok: true, code }), { ok: true, code: `instance_${code}` }, code);
  const failures = {
    "invalid-url": "instance_value_refused", scheme: "instance_value_refused", credentials: "instance_value_refused", "forbidden-address": "instance_value_refused",
    "http-public": "instance_value_refused", "resolved-address": "instance_value_refused", "forbidden-key-env": "instance_value_refused",
    instance_in_use: "instance_in_use", endpoint_exists: "instance_endpoint_exists", endpoint_unknown: "instance_endpoint_unknown", not_ready: "instance_not_ready",
    capability_missing: "instance_capability_missing", config_write_unavailable: "instance_config_write_unavailable", runtime_unavailable: "instance_runtime_unavailable",
    reserved: "instance_reserved", profile_unknown: "instance_profile_unknown", profile_exists: "instance_profile_exists", invalid_model: "instance_invalid_model",
    unsupported_platform: "instance_unsupported_platform", download_busy: "instance_download_busy", sha256_mismatch: "instance_integrity_failed",
    size_mismatch: "instance_integrity_failed", unsafe_redirect: "instance_integrity_failed", unsafe_artifact: "instance_integrity_failed",
    artifact_not_pinned: "instance_artifact_not_pinned", download_failed: "instance_download_failed",
    non_commercial_license_acknowledgement_required: "instance_license_required", denied_value: "denied_value", surprise: "failed",
  };
  for (const [code, expected] of Object.entries(failures)) {
    assert.deepEqual(await answer({ ok: false, code }), { ok: false, code: expected }, code);
  }
  assert.deepEqual(await answer({ ok: false, code: "denied_value", reason: "http-public" }), { ok: false, code: "instance_value_refused" });
  const codes = new Set([...successes.map(code => `instance_${code}`), ...Object.values(failures).filter(Boolean)]);
  codes.delete("denied_value");
  codes.delete("failed");
  for (const code of codes) {
    assert.ok(writeResultText(code), `server text for ${code}`);
    assert.ok(RPC_RESULTS_DE[code], `German text for ${code}`);
    assert.doesNotMatch(RPC_RESULTS_DE[code], / \/ [A-Z]/, `${code} is German only`);
  }
});

test("the audit entry and the log line carry host, id, use and mode only, never a key name or a key reference", async () => {
  const entries = [];
  const lines = [];
  const deps = { instanceAdminAction: async () => ({ ok: true, code: "added" }), audit: (entry) => { entries.push(entry); return true; }, logger: { info: line => lines.push(line), warn() {} } };
  await admin("instance.add", { id: "gpu1", baseUrl: "https://user:pw@gpu1.example.com:8443/v1?x=1", apiKeyEnv: "GPU1_KEY", apiKeyRef: "plur1bus/gpu1", api_key: SECRET, model: "m" }, deps);
  await admin("instance.use", { use: "decision", mode: "gpu", apiKeyEnv: "GPU1_KEY" }, deps);
  await admin("instance.start", { slot: "chat", apiKeyRef: "plur1bus/gpu1" }, deps);
  assert.equal(entries.length, 3);
  assert.deepEqual(Object.keys(entries[0]).sort(), ["access", "action", "code", "event", "host", "id", "timestamp"]);
  assert.equal(entries[0].host, "gpu1.example.com:8443");
  assert.deepEqual(Object.keys(entries[1]).sort(), ["access", "action", "code", "event", "mode", "timestamp", "use"]);
  assert.equal(entries[2].id, "chat");
  const everything = JSON.stringify(entries) + lines.join("\n");
  for (const forbidden of ["GPU1_KEY", "plur1bus/gpu1", SECRET, "user:pw"]) assert.ok(!everything.includes(forbidden), forbidden);
});

test("only the admin RPC and nothing else reaches the instance actions", async () => {
  const methods = new Map();
  const applied = [];
  registerControlUiRuntime({
    api: { registerGatewayMethod: (name, handler) => methods.set(name, handler), registerHttpRoute() {}, registerControlUiDescriptor() {}, logger: { warn() {} } },
    getProjection: async () => ({}),
    write: { mode: "all", tokens: createFormTokenStore(), applyAction: async (request) => { applied.push(request); return { ok: true, code: "instance_probed" }; } },
  });
  const call = async (name, params) => { let body; await methods.get(name)({ params, respond: (_ok, value) => { body = value; } }); return body; };
  for (const action of INSTANCE_ADMIN_ACTIONS) {
    assert.equal((await call(CONTROL_UI_ACTION_METHOD, { action, payload: { id: "gpu1" } })).code, "denied_action", `write RPC ${action}`);
    assert.equal((await call(CONTROL_UI_ADMIN_ACTION_METHOD, { action, payload: { id: "gpu1", slot: "chat" } })).ok, true, `admin RPC ${action}`);
  }
  assert.ok(applied.every(request => request.access === "admin"));
  assert.equal(applied.length, INSTANCE_ADMIN_ACTIONS.length);
  const tokens = createFormTokenStore();
  const handler = createControlUiHttpHandler({ getProjection: async () => ({}), write: { mode: "all", tokens, applyAction: async () => { throw new Error("must not run"); } } });
  const body = new URLSearchParams({ action: "instance.remove", form_token: tokens.issue(), id: "gpu1", via: "fetch" }).toString();
  const request = { method: "POST", url: "/plugins/memory-lancedb-namespaced/control",
    headers: { host: "127.0.0.1:18789", "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); } };
  await handler(request, { setHeader() {}, end() {} });
});

// ---- status line, projection, server-rendered card ---------------------------------------------------------------

test("the state line, the projection and the page have nothing without a localInference block", async () => {
  for (const snapshot of [undefined, null, {}, { configured: false, instance: { configured: false } }]) {
    assert.equal(renderInstanceLine(snapshot, "de"), "");
    assert.equal(describeInstance(snapshot), null);
  }
  const projection = buildControlPlaneProjection({ config: {}, localInference: describeInstance(undefined) });
  assert.ok(!Object.hasOwn(projection, "localInference"));
  assert.deepEqual(Object.keys(buildControlPlaneProjection({ config: {} })), Object.keys(projection));
  const data = collectStatusData({ openclawConfig: {}, configPath: join(makeTempDir("li-ui-"), "openclaw.json") });
  assert.ok(!renderStatus(data, { lang: "de", tone: "neutral" }).includes("Lokale Instanz"));
  let html;
  const handler = createControlUiHttpHandler({ getProjection: async () => projection, write: null });
  await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
  assert.doesNotMatch(html, /Lokale Instanz|data-instance-card/);
});

test("with a block: one German or English line, a projection key and a read-only card without any key", async () => {
  const de = renderInstanceLine(SNAPSHOT, "de");
  assert.match(de, /^Lokale Instanz: Entscheidungen GPU-Host → GPU-Host, Embedding-Ziel aus\. Endpunkte 1\/2 gesund\.$/);
  assert.match(renderInstanceLine(SNAPSHOT, "en"), /^Local instance: Decisions GPU host → GPU-Host, Embedding target off\. endpoints 1\/2 healthy\.$/);
  assert.match(renderInstanceLine({ ...SNAPSHOT, valid: false }, "de"), /ungültig/);
  const view = describeInstance(SNAPSHOT);
  assert.equal(view.endpoints[1].blocked, "egress-blocked");
  assert.ok(!JSON.stringify(view).includes("GPU1_KEY"), "the view has no key name");
  const line = renderStatus(collectStatusData({ openclawConfig: {}, configPath: join(makeTempDir("li-ui-"), "openclaw.json"), decisionLine: de }), { lang: "de", tone: "neutral" });
  assert.ok(line.includes(de));
  const projection = buildControlPlaneProjection({ config: {}, localInference: view });
  assert.deepEqual(projection.localInference, view);
  for (const mode of ["off", "all"]) {
    let html;
    const handler = createControlUiHttpHandler({ getProjection: async () => projection,
      write: mode === "off" ? null : { mode, applyAction: async () => ({ code: "denied_value" }), tokens: createFormTokenStore() } });
    await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
    assert.match(html, /<h2 id="local-instance-title">Lokale Instanz<\/h2>/);
    assert.match(html, /gpu1\.example\.ts\.net:8443/);
    assert.match(html, /erkannt, noch nicht genutzt|Bild \(erkannt/);
    assert.doesNotMatch(html, /gesperrt, kommt später/);
    assert.match(html, /Medien-Embedding/);
    assert.doesNotMatch(html, /GPU1_KEY|value="instance\./, "no key name and no admin-tier form on this page");
  }
});

// ---- native SPA --------------------------------------------------------------------------------------------------

async function mountCard({ withBlock = true, canAdmin = true, lang = "en", reply = SNAPSHOT, onAdminAction } = {}) {
  const payload = buildRichMockPayload({ writeMode: "all", language: lang });
  if (withBlock) payload.status.localInference = describeInstance(SNAPSHOT);
  const mock = createMockHost({ canWrite: true, canAdmin, statusPayload: payload, locale: lang, onAdminAction });
  const inner = mock.host.request;
  mock.host.request = async (method, params) => {
    if (method === INSTANCE_STATUS_METHOD) {
      mock.rpcCalls.push({ method, params });
      return typeof reply === "function" ? reply() : reply;
    }
    return inner(method, params);
  };
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
  await flushMicrotasks();
  return { container, mock, handle };
}
const byText = (container, text) => container.querySelectorAll("button").find(button => button.textContent === text);

const DORMANT = {
  configured: false, valid: true, writable: true,
  slots: {
    chat: { run: false, model: "d1-2b", files: { state: "missing" }, process: { state: "not-installed", errorCode: null } },
    embedding: { run: false, profile: null, files: { state: "missing" }, process: { state: "not-installed", errorCode: null } },
  },
  models: [{ id: "d1-2b", label: "D1", size: 1_500_000_000, license: "LFM", requiresLicense: false, state: "missing" }],
  instance: { configured: false, uses: {}, chosen: {}, endpoints: [], local: [], profiles: [] },
};

test("SPA: without a localInference block and without operator.admin there is no card and no instance request", async () => {
  const { container, mock, handle } = await mountCard({ withBlock: false, canAdmin: false });
  try {
    assert.equal(container.querySelector('[data-instance-card="true"]'), null);
    assert.equal(mock.rpcCalls.filter(call => call.method === INSTANCE_STATUS_METHOD).length, 0);
  } finally { handle.dispose(); }
});

test("SPA: an admin without a block sees an empty card with the add form, the egress step apart and the local install", async () => {
  const { container, mock, handle } = await mountCard({ withBlock: false, reply: DORMANT });
  try {
    const card = container.querySelector('[data-instance-card="true"]');
    assert.ok(card, "empty card for admins");
    assert.ok(card.querySelector('[data-instance-empty="true"]'));
    assert.ok(card.querySelector('[data-instance-add="true"]'));
    assert.equal(card.querySelector('[data-instance-egress="true"]'), null, "no confirmation ticked along with the add");
    assert.ok(card.querySelector('[data-instance-ack-step="true"]'));
    assert.equal(card.querySelector('[data-instance-uses="true"]'), null);
    assert.ok(byText(container, "Download"), "the catalog offers the local slot");
    assert.equal(mock.rpcCalls.some(entry => entry.params?.action?.startsWith("instance.")), false, "rendering triggers no action");
    for (const [name, value] of [["id", "gpu1"], ["baseUrl", "https://gpu1.example.com:9000/v1"], ["apiKeyEnv", "GPU1_KEY"], ["priority", "10"], ["label", "Erster"]]) {
      const field = container.querySelector(`[data-instance-field="${name}"]`);
      field.value = value;
      field.dispatchEvent({ type: "input" });
    }
    byText(container, "Add and probe").click();
    await flushMicrotasks();
    const call = mock.rpcCalls.find(entry => entry.params?.action === "instance.add");
    assert.deepEqual(call.params.payload, { id: "gpu1", baseUrl: "https://gpu1.example.com:9000/v1", label: "Erster", apiKeyEnv: "GPU1_KEY", priority: "10" });
    byText(container, "Download").click();
    await flushMicrotasks();
    assert.deepEqual(mock.rpcCalls.find(entry => entry.params?.action === "instance.install").params.payload, { slot: "chat", model: "d1-2b" });
  } finally { handle.dispose(); }
});

test("SPA: after the first endpoint is added the full card follows from the instance status", async () => {
  let configured = false;
  const { container, handle } = await mountCard({ withBlock: false, reply: () => (configured ? SNAPSHOT : DORMANT) });
  try {
    assert.ok(container.querySelector('[data-instance-empty="true"]'));
    configured = true;
    const field = name => container.querySelector(`[data-instance-field="${name}"]`);
    for (const [name, value] of [["id", "gpu1"], ["baseUrl", "https://gpu1.example.com"]]) { field(name).value = value; field(name).dispatchEvent({ type: "input" }); }
    byText(container, "Add and probe").click();
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-instance-empty="true"]'), null);
    assert.ok(container.querySelector('[data-instance-uses="true"]'));
    assert.ok(container.querySelector('[data-instance-egress="true"]'));
  } finally { handle.dispose(); }
});

test("SPA: rendering the empty card makes no fetch, no probe and no instance action", async () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => { fetches += 1; throw new Error("no network from the card"); };
  let mounted;
  try {
    mounted = await mountCard({ withBlock: false, reply: DORMANT });
    await flushMicrotasks();
    assert.equal(fetches, 0);
    assert.deepEqual(mounted.mock.rpcCalls.filter(entry => entry.params?.action).map(entry => entry.params.action), []);
    assert.equal(mounted.mock.rpcCalls.filter(entry => entry.method === INSTANCE_STATUS_METHOD).length >= 1, true, "only the read-only status is asked");
  } finally { globalThis.fetch = realFetch; mounted?.handle.dispose(); }
});

test("SPA: the empty card is German with the German locale", async () => {
  const { container, handle } = await mountCard({ withBlock: false, reply: DORMANT, lang: "de" });
  try {
    const text = container.querySelector('[data-instance-card="true"]').textContent;
    assert.match(text, /Lokale Instanz/);
    assert.match(text, /Noch keine Instanz eingerichtet/);
    assert.match(text, /eigener Schritt/);
  } finally { handle.dispose(); }
});

test("SPA: the card reads plur1bus.instance.status and shows purposes, endpoints, capability chips and the open media purpose", async () => {
  const { container, mock, handle } = await mountCard();
  try {
    assert.equal(mock.rpcCalls.filter(call => call.method === INSTANCE_STATUS_METHOD).length >= 1, true);
    const card = container.querySelector('[data-instance-card="true"]');
    assert.ok(card);
    const text = card.textContent;
    assert.match(text, /Local instance/);
    assert.match(text, /gpu1\.example\.ts\.net:8443/);
    assert.match(text, /Chat/);
    assert.match(text, /System One/);
    assert.match(text, /Embeddings 768 \(canary checked\)/);
    assert.match(text, /Image \(detected, not used yet\)/);
    assert.match(text, /not confirmed/);
    assert.match(text, /egress-blocked/);
    assert.match(text, /1 running, 2 waiting/);
    assert.equal(container.querySelector('[data-instance-media-locked="true"]'), null);
    const media = container.querySelector('[data-instance-use="mediaEmbedding"]');
    assert.equal(media.disabled, false);
    assert.equal(media.querySelectorAll("option").length, 4);
    assert.equal(container.querySelector('[data-instance-use="imageDescription"]'), null, "no image description row without the key");
    assert.ok(!text.includes("GPU1_KEY"));
  } finally { handle.dispose(); }
});

test("SPA: a degraded or unavailable status degrades quietly", async () => {
  const { container, handle } = await mountCard({ reply: { code: "failed" } });
  try {
    assert.match(container.querySelector('[data-instance-card="true"]').textContent, /not available right now/);
  } finally { handle.dispose(); }
});

test("SPA: purpose switch, egress confirmation and removal go through the admin method, and the card refetches", async () => {
  const { container, mock, handle } = await mountCard();
  try {
    const select = container.querySelector('[data-instance-use="decision"]');
    select.value = "auto";
    select.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    let call = mock.rpcCalls.find(entry => entry.params?.action === "instance.use");
    assert.equal(call.method, "plur1bus.control.adminAction");
    assert.deepEqual(call.params.payload, { use: "decision", mode: "auto" });
    const statusBefore = mock.rpcCalls.filter(entry => entry.method === INSTANCE_STATUS_METHOD).length;

    byText(container, "Confirm egress").click();
    await flushMicrotasks();
    assert.equal(mock.rpcCalls.some(entry => entry.params?.action === "instance.egress.ack"), false, "nothing is sent before the confirmation");
    const dialog = container.querySelector('[role="dialog"]');
    assert.match(dialog.textContent, /gpu2\.example\.com/);
    dialog.querySelectorAll("button").find(button => button.textContent === "Confirm").click();
    await flushMicrotasks();
    call = mock.rpcCalls.find(entry => entry.params?.action === "instance.egress.ack");
    assert.deepEqual(call.params.payload, { id: "gpu2" });
    assert.ok(mock.rpcCalls.filter(entry => entry.method === INSTANCE_STATUS_METHOD).length > statusBefore, "the card refetched the instance status");
  } finally { handle.dispose(); }
});

test("SPA: the add form sends the key variable's name only, with the egress confirmation next to the host", async () => {
  const { container, mock, handle } = await mountCard();
  try {
    const field = name => container.querySelector(`[data-instance-field="${name}"]`);
    byText(container, "Add and probe").click();
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-instance-incomplete="true"]'));
    assert.equal(mock.rpcCalls.some(entry => entry.params?.action === "instance.add"), false);
    for (const [name, value] of [["id", "gpu3"], ["baseUrl", "https://gpu3.example.com:9000/v1"], ["apiKeyEnv", "GPU3_KEY"], ["priority", "30"]]) {
      field(name).value = value;
      field(name).dispatchEvent({ type: "input" });
    }
    const ack = container.querySelector('[data-instance-egress="true"]').querySelectorAll("input")[0];
    ack.click();
    await flushMicrotasks();
    assert.match(container.querySelector('[data-instance-egress="true"]').textContent, /go to gpu3\.example\.com:9000/);
    byText(container, "Add and probe").click();
    await flushMicrotasks();
    const call = mock.rpcCalls.find(entry => entry.params?.action === "instance.add");
    assert.deepEqual(call.params.payload, { id: "gpu3", baseUrl: "https://gpu3.example.com:9000/v1", apiKeyEnv: "GPU3_KEY", priority: "30", acknowledge: "yes" });
    assert.equal(Object.keys(call.params.payload).some(key => /^(apiKey|api_key|key|token|secret)$/i.test(key)), false);
  } finally { handle.dispose(); }
});

test("SPA: without operator.admin the card is read-only", async () => {
  const { container, handle } = await mountCard({ canAdmin: false });
  try {
    assert.ok(container.querySelector('[data-instance-readonly="true"]'));
    assert.equal(container.querySelector('[data-instance-add="true"]'), null);
    for (const button of container.querySelector('[data-instance-card="true"]').querySelectorAll("button")) assert.equal(button.disabled, true, button.textContent);
    assert.equal(container.querySelector('[data-instance-use="decision"]').disabled, true);
  } finally { handle.dispose(); }
});

test("SPA: local fallback offers install, start, stop and removal for the slot's state, and never offers an embedding download", async () => {
  const running = structuredClone(SNAPSHOT);
  running.slots.chat = { run: true, model: "d1-2b", files: { state: "ready" }, process: { state: "running" } };
  const { container, mock, handle } = await mountCard({ reply: running });
  try {
    const chat = container.querySelector('[data-instance-slot="chat"]');
    assert.ok([...chat.querySelectorAll("button")].some(button => button.textContent === "Stop"));
    assert.equal([...chat.querySelectorAll("button")].some(button => button.textContent === "Start"), false);
    byText(container, "Stop").click();
    await flushMicrotasks();
    assert.deepEqual(mock.rpcCalls.find(entry => entry.params?.action === "instance.stop").params.payload, { slot: "chat" });
    const embedding = container.querySelector('[data-instance-slot="embedding"]');
    assert.ok(embedding.querySelector('[data-instance-no-pin="true"]'));
    assert.equal([...embedding.querySelectorAll("button")].some(button => /Download/.test(button.textContent)), false);
  } finally { handle.dispose(); }
  const missing = structuredClone(SNAPSHOT);
  missing.slots.chat = { run: false, model: "d1-2b", files: { state: "missing" }, process: { state: "not-installed" } };
  missing.models = [{ id: "d1-2b", label: "D1", size: 1, license: "LFM Open License v1.0", requiresLicense: true, state: "missing" }];
  const second = await mountCard({ reply: missing });
  try {
    const download = byText(second.container, "Download");
    assert.equal(download.disabled, true, "the licence has to be accepted first");
    second.container.querySelector('[data-instance-license="chat"]').querySelectorAll("input")[0].click();
    await flushMicrotasks();
    byText(second.container, "Download").click();
    await flushMicrotasks();
    assert.deepEqual(second.mock.rpcCalls.find(entry => entry.params?.action === "instance.install").params.payload, { slot: "chat", model: "d1-2b", accept_license: true });
  } finally { second.handle.dispose(); }
});

test("SPA: German texts are used with the German locale", async () => {
  const { container, handle } = await mountCard({ lang: "de" });
  try {
    const text = container.querySelector('[data-instance-card="true"]').textContent;
    assert.match(text, /Lokale Instanz/);
    assert.match(text, /Weitergabe bestätigen/);
    assert.match(text, /Bild \(erkannt, noch nicht genutzt\)/);
    assert.match(text, /Lokaler Rückfall/);
  } finally { handle.dispose(); }
});

test("helpers: host display and add payload", () => {
  assert.equal(instanceHostOf("https://gpu.example.com:8443/v1"), "gpu.example.com:8443");
  assert.equal(instanceHostOf("ftp://x"), "");
  assert.equal(instanceHostOf("nonsense"), "");
  assert.equal(instanceAddPayload({ id: "Bad Id", baseUrl: "https://x.example.com" }), null);
  assert.equal(instanceAddPayload({ id: "a", baseUrl: "https://x.example.com", priority: "1e3" }), null);
  assert.deepEqual(instanceAddPayload({ id: "a", baseUrl: "https://x.example.com", acknowledge: true }), { id: "a", baseUrl: "https://x.example.com", acknowledge: "yes" });
});

test("i18n: every inst key exists in German and English, and every key the card uses exists", () => {
  const en = createTranslator("en").t;
  const de = createTranslator("de").t;
  const source = readFileSync(new URL("../dist/control-ui/jev-key/i18n.js", import.meta.url), "utf8");
  const keys = new Set([...source.matchAll(/^\s{4}"?(inst[A-Za-z0-9_+\-]*)"?:/gm)].map(match => match[1]));
  assert.ok(keys.size > 100);
  for (const key of keys) {
    assert.notEqual(en(key), key, `EN ${key}`);
    assert.notEqual(de(key), key, `DE ${key}`);
  }
  const views = readFileSync(new URL("../dist/control-ui/jev-key/views.js", import.meta.url), "utf8");
  for (const match of views.matchAll(/\bt\("(inst[A-Za-z0-9]+)"/g)) assert.ok(keys.has(match[1]), `used key ${match[1]}`);
  for (const state of ["unknown", "probing", "healthy", "degraded", "down", "disabled", "blocked"]) assert.ok(keys.has(`instState_${state}`));
  for (const state of ["idle", "not-installed", "starting", "restarting", "running", "failed"]) assert.ok(keys.has(`instProc_${state}`));
  for (const state of ["missing", "downloading", "validating", "ready", "failed", "interrupted", "unsupported"]) assert.ok(keys.has(`instFiles_${state}`));
});

test("SPA: the image description row exists only once the key is configured, and its select offers every mode", async () => {
  const withKey = { ...SNAPSHOT, instance: { ...SNAPSHOT.instance, uses: { ...SNAPSHOT.instance.uses, imageDescription: "gpu" } } };
  const { container, handle } = await mountCard({ reply: withKey });
  try {
    const row = container.querySelector('[data-instance-use="imageDescription"]');
    assert.ok(row);
    assert.equal(row.disabled, false);
    assert.equal(row.querySelectorAll("option").length, 4);
  } finally { handle.dispose(); }
});

test("SSR: the card shows the image description row only with the configured key and no lock text", async () => {
  const render = async (uses) => {
    const view = describeInstance({ ...SNAPSHOT, instance: { ...SNAPSHOT.instance, uses } });
    const projection = buildControlPlaneProjection({ config: {}, localInference: view });
    let html;
    const handler = createControlUiHttpHandler({ getProjection: async () => projection, write: null });
    await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
    return html;
  };
  const without = await render({ decision: "gpu", embeddingTarget: "off", mediaEmbedding: "off" });
  assert.doesNotMatch(without, /Bildbeschreibung/);
  assert.doesNotMatch(without, /gesperrt, kommt später/);
  const withKey = await render({ decision: "gpu", embeddingTarget: "off", mediaEmbedding: "gpu", imageDescription: "local" });
  assert.match(withKey, /Bildbeschreibung/);
});

test("status, SSR and the bilingual app show media and vision slots with their selected purposes", async () => {
  const reply = { ...SNAPSHOT, slots: { ...SNAPSHOT.slots,
    media: { model: "embeddinggemma2", run: true, files: { state: "ready" }, process: { state: "running" } },
    vision: { model: "gemma4", run: true, files: { state: "ready" }, process: { state: "failed" } },
  }, instance: { ...SNAPSHOT.instance, uses: { mediaEmbedding: "local", imageDescription: "local" },
    chosen: { "mediaEmbedding:mediaEmbeddings:image:fp": "local:media", "mediaEmbedding:mediaEmbeddings:audio:fp": "gpu1", "imageDescription:vision": "local:vision" } } };
  const view = describeInstance(reply);
  assert.equal(view.chosen.mediaEmbedding, "local:media, gpu1");
  assert.equal(view.chosen.imageDescription, "local:vision");
  assert.match(renderInstanceLine(reply, "de"), /→ local:media, GPU-Host.*→ local:vision.*Medien läuft, Bildbeschreibung ausgefallen/);
  assert.match(renderInstanceLine(reply, "en"), /Media running, Vision failed/);
  const projection = buildControlPlaneProjection({ config: {}, localInference: view });
  const handler = createControlUiHttpHandler({ getProjection: async () => projection, write: null });
  let html;
  await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
  assert.match(html, /Medien<\/th><td>embeddinggemma2/);
  assert.match(html, /Bildbeschreibung<\/th><td>gemma4/);
  for (const lang of ["de", "en"]) {
    const { container, handle } = await mountCard({ lang, reply });
    try {
      const media = container.querySelector('[data-instance-slot="media"]');
      const vision = container.querySelector('[data-instance-slot="vision"]');
      assert.match(media.textContent, lang === "de" ? /Medien-Platz/ : /Media slot/);
      assert.match(vision.textContent, lang === "de" ? /Platz für Bildbeschreibung/ : /Vision slot/);
      assert.match(vision.textContent, /gemma4/);
      assert.equal(media.querySelectorAll("button").length, 0);
    } finally { handle.dispose(); }
  }
});
