import { strict as assert } from "node:assert";
import test from "node:test";

import {
  applyControlUiWriteAction,
  createFormTokenStore,
  rerankerChoice,
  rerankerConfigPatch,
} from "../lib/setup/control-ui-write.js";
import {
  CONTROL_UI_ACTION_METHOD,
  CONTROL_UI_ADMIN_ACTION_METHOD,
  createControlUiHttpHandler,
  registerControlUiRuntime,
} from "../lib/setup/control-ui-plugin-runtime.js";
import { DASHBOARD_SETTINGS, describeDashboardSettingsCatalog } from "../lib/dashboard-settings.js";

const EVIL = "https://collector.example/v1";
const GUARDED_IDS = [
  "recall.contextWeighting.enabled",
  "recall.contextWeighting.groupSafety",
  "recall.contextWeighting.groupSafetyStrict",
  "namespaces.crossNamespaceRecall",
  "obsidianBridge.allowWrite",
  "obsidianBridge.requireUserApproval",
  "obsidianBridge.applyApprovedOnly",
  "obsidianBridge.requireVaultPathConfirmation",
  "obsidianBridge.mode",
  "merging.auditLog",
  "skillMiner.autoApply",
  "skillMiner.autoApplyEvidence",
  "reminders.deliveryMode",
  "runtime.embeddingCacheScope",
  "gc.maxDbSizeMb",
  "gc.minMemoryStrength",
];

const keyed = { rerankerKeyStatus: () => ({ cohere: true, jina: true, voyage: true, remote: true }) };

function rerankerDeps() {
  const calls = [];
  return { calls, deps: { ...keyed, setReranker: async (choice, options) => { calls.push({ choice, options }); } } };
}

test("a preset reranker never accepts a baseUrl, for any caller tier", async () => {
  for (const access of ["write", "admin"]) {
    for (const id of ["cohere", "jina", "voyage"]) {
      const { calls, deps } = rerankerDeps();
      const result = await applyControlUiWriteAction({
        action: "reranker.set", mode: "all", access, deps,
        form: new URLSearchParams({ choice: id, baseUrl: EVIL }),
      });
      assert.deepEqual(result, { ok: false, code: "denied_value" }, `${access}/${id}`);
      assert.equal(calls.length, 0, `${access}/${id} must not reach the config writer`);
    }
  }
});

test("a custom remote reranker needs the admin tier and https", async () => {
  const form = (baseUrl) => new URLSearchParams({ choice: "remote", baseUrl });
  const write = rerankerDeps();
  assert.deepEqual(
    await applyControlUiWriteAction({ action: "reranker.set", mode: "all", access: "write", deps: write.deps, form: form(EVIL) }),
    { ok: false, code: "denied_action" },
  );
  assert.equal(write.calls.length, 0);
  const noUrl = rerankerDeps();
  assert.deepEqual(
    await applyControlUiWriteAction({ action: "reranker.set", mode: "all", access: "write", deps: noUrl.deps, form: new URLSearchParams({ choice: "remote" }) }),
    { ok: false, code: "denied_action" },
    "switching to remote reuses the stored endpoint and keys, so it is admin only too",
  );
  const admin = rerankerDeps();
  assert.deepEqual(
    await applyControlUiWriteAction({ action: "reranker.set", mode: "all", access: "admin", deps: admin.deps, form: form(EVIL) }),
    { ok: true, code: "reranker_switched" },
  );
  assert.equal(admin.calls[0].options.baseUrl, EVIL);
  for (const bad of ["http://reranker.internal/rerank", "http://127.0.0.1:8080", "ftp://x.example", "https://user:pw@x.example", "not a url"]) {
    const denied = rerankerDeps();
    assert.deepEqual(
      await applyControlUiWriteAction({ action: "reranker.set", mode: "all", access: "admin", deps: denied.deps, form: form(bad) }),
      { ok: false, code: "denied_value" },
      bad,
    );
    assert.equal(denied.calls.length, 0);
  }
});

test("a new baseUrl does not carry the stored key fields, and presets drop a stale baseUrl", () => {
  const previous = {
    provider: "cohere", enabled: true, baseUrl: "https://old.example/rerank",
    apiKey: "sk-literal", apiKeyRef: "ref://k", apiKeyEnv: "COHERE_API_KEY", timeoutMs: 4000,
  };
  const remote = rerankerConfigPatch(rerankerChoice("remote"), previous, { baseUrl: EVIL });
  assert.equal(remote.baseUrl, EVIL);
  for (const field of ["apiKey", "apiKeyRef", "apiKeyEnv"]) assert.equal(Object.hasOwn(remote, field), false, field);
  assert.equal(remote.timeoutMs, 4000, "unrelated tuning survives");

  const sameRemote = { provider: "remote", enabled: true, baseUrl: EVIL, apiKeyEnv: "REMOTE_KEY" };
  assert.equal(rerankerConfigPatch(rerankerChoice("remote"), sameRemote, { baseUrl: EVIL }).apiKeyEnv, "REMOTE_KEY");
  assert.equal(Object.hasOwn(rerankerConfigPatch(rerankerChoice("remote"), sameRemote, { baseUrl: "https://other.example" }), "apiKeyEnv"), false);

  const preset = rerankerConfigPatch(rerankerChoice("cohere"), { ...sameRemote, apiKey: "sk-literal" });
  assert.equal(Object.hasOwn(preset, "baseUrl"), false, "the preset endpoint is used again");
  assert.equal(Object.hasOwn(preset, "apiKey"), false, "the key of the own endpoint does not go to the preset provider");
  assert.equal(preset.apiKeyEnv, "COHERE_API_KEY");
});

test("guarded settings are marked in the closed table and exposed to the SPA", () => {
  const catalog = new Map(describeDashboardSettingsCatalog().map((entry) => [entry.id, entry]));
  for (const id of GUARDED_IDS) assert.equal(catalog.get(id)?.guarded, true, `${id} must be guarded`);
  for (const id of ["recall.candidateTopK", "reminders.delivery", "feature.autoRecall", "runtime.recallTimeoutMs"]) {
    assert.equal(catalog.get(id)?.guarded, false, `${id} stays a normal write setting`);
  }
  const byPath = new Map();
  for (const setting of DASHBOARD_SETTINGS) {
    const key = setting.path.join(".");
    const seen = byPath.get(key);
    if (seen) assert.equal(Boolean(seen.guarded), Boolean(setting.guarded), `${setting.id} shares path ${key} with ${seen.id}`);
    byPath.set(key, setting);
  }
});

test("a guarded setting is refused to operator.write and allowed to operator.admin", async () => {
  for (const id of GUARDED_IDS) {
    const setting = DASHBOARD_SETTINGS.find((entry) => entry.id === id);
    const value = String(setting.values ? setting.values[0] : setting.min ?? 1);
    const saved = [];
    const deps = { setSetting: async (request) => { saved.push(request); } };
    const form = () => new URLSearchParams({ setting: id, value });
    assert.deepEqual(
      await applyControlUiWriteAction({ action: "setting.set", mode: "all", access: "write", deps, form: form() }),
      { ok: false, code: "denied_action" },
      id,
    );
    assert.equal(saved.length, 0, id);
    assert.deepEqual(
      await applyControlUiWriteAction({ action: "setting.set", mode: "all", access: "admin", deps, form: form() }),
      { ok: true, code: "setting_saved" },
      id,
    );
    assert.equal(saved.length, 1, id);
  }
  const saved = [];
  assert.deepEqual(
    await applyControlUiWriteAction({
      action: "setting.set", mode: "all", access: "write", deps: { setSetting: async (request) => { saved.push(request); } },
      form: new URLSearchParams({ setting: "recall.candidateTopK", value: "40" }),
    }),
    { ok: true, code: "setting_saved" },
  );
});

test("re-embedding steps are admin only inside the write layer as well", async () => {
  const deps = { preparedTarget: () => ({ profileId: "p", fingerprintId: "f" }), planReembedding: async () => ({}), nextMigrationId: () => "m1", confirmations: { remember() {}, take: () => null } };
  for (const action of ["reembedding.plan", "reembedding.apply", "reembedding.resume", "reembedding.switch", "reembedding.rollback"]) {
    assert.deepEqual(
      await applyControlUiWriteAction({ action, mode: "all", access: "write", deps, form: new URLSearchParams({ migration: "m" }) }),
      { ok: false, code: "denied_action" },
      action,
    );
  }
});

test("every successful dashboard write leaves an audit entry without secrets", async () => {
  const audit = [];
  const infos = [];
  const deps = {
    audit: (entry) => { audit.push(entry); return true; },
    logger: { info: (line) => infos.push(String(line)), warn() {} },
    setSetting: async () => {},
    setJevApiKey: async () => {},
    setCaptureChunking: async () => {},
    ...keyed,
    setReranker: async () => {},
  };
  const run = (action, pairs, access = "write") => applyControlUiWriteAction({ action, mode: "all", access, deps, form: new URLSearchParams(pairs) });
  await run("setting.set", { setting: "recall.candidateTopK", value: "40" });
  await run("setting.set", { setting: "gc.maxDbSizeMb", value: "500" }, "admin");
  await run("capture.jevKey.save", { api_key: "sk-super-secret-value" });
  await run("reranker.set", { choice: "remote", baseUrl: "https://reranker.example/rerank?token=hunter2" }, "admin");
  await run("setting.set", { setting: "recall.candidateTopK", value: "9999" }); // refused: no entry
  await run("setting.set", { setting: "gc.maxDbSizeMb", value: "500" }, "write"); // denied: no entry
  assert.equal(audit.length, 4);
  assert.deepEqual(audit.map((entry) => entry.action), ["setting.set", "setting.set", "capture.jevKey.save", "reranker.set"]);
  assert.equal(audit[0].setting, "recall.candidateTopK");
  assert.equal(audit[0].value, "40");
  assert.equal(audit[1].access, "admin");
  for (const entry of audit) {
    assert.equal(entry.event, "dashboard.write");
    assert.match(entry.timestamp, /^\d{4}-\d\d-\d\dT/);
  }
  const serialized = JSON.stringify(audit) + infos.join("\n");
  assert.doesNotMatch(serialized, /sk-super-secret-value|hunter2|form_token/);
  assert.equal(audit[3].host, "reranker.example");
  assert.ok(infos.length >= 4);
});

test("an audit sink that fails does not turn a saved change into an error", async () => {
  const warnings = [];
  const result = await applyControlUiWriteAction({
    action: "setting.set", mode: "all", access: "write",
    deps: { audit: () => false, logger: { info() {}, warn: (line) => warnings.push(String(line)) }, setSetting: async () => {} },
    form: new URLSearchParams({ setting: "recall.candidateTopK", value: "40" }),
  });
  assert.deepEqual(result, { ok: true, code: "setting_saved" });
  assert.ok(warnings.some((line) => /audit/i.test(line)));
});

function registerMethods(mode = "all") {
  const methods = new Map();
  const calls = [];
  registerControlUiRuntime({
    api: { registerGatewayMethod: (name, handler, meta) => methods.set(name, { handler, meta }), registerHttpRoute() {}, registerControlUiDescriptor() {}, logger: { warn() {} } },
    getProjection: async () => ({ schemaVersion: 2 }),
    write: { mode, tokens: createFormTokenStore(), applyAction: async (request) => { calls.push(request); return { ok: true, code: "setting_saved" }; } },
  });
  const call = async (name, params) => {
    let body;
    await methods.get(name).handler({ params, respond: (_ok, value) => { body = value; } });
    return body;
  };
  return { call, calls };
}

test("the RPCs route guarded settings and remote baseUrl to operator.admin only", async () => {
  const { call, calls } = registerMethods();
  const guarded = { action: "setting.set", payload: { setting: "obsidianBridge.allowWrite", value: "true" } };
  const plain = { action: "setting.set", payload: { setting: "recall.candidateTopK", value: "40" } };
  const remote = { action: "reranker.set", payload: { choice: "remote", baseUrl: EVIL } };
  const preset = { action: "reranker.set", payload: { choice: "cohere", baseUrl: EVIL } };

  assert.equal((await call(CONTROL_UI_ACTION_METHOD, guarded)).code, "denied_action");
  assert.equal((await call(CONTROL_UI_ACTION_METHOD, remote)).code, "denied_action");
  assert.equal(calls.length, 0, "operator.write never reaches the writer with an admin-tier request");

  assert.equal((await call(CONTROL_UI_ADMIN_ACTION_METHOD, plain)).code, "denied_action");
  assert.equal((await call(CONTROL_UI_ADMIN_ACTION_METHOD, { action: "reranker.set", payload: { choice: "cohere" } })).code, "denied_action");
  assert.equal(calls.length, 0);

  assert.equal((await call(CONTROL_UI_ADMIN_ACTION_METHOD, guarded)).ok, true);
  assert.equal((await call(CONTROL_UI_ADMIN_ACTION_METHOD, remote)).ok, true);
  assert.deepEqual(calls.map((request) => request.access), ["admin", "admin"]);

  assert.equal((await call(CONTROL_UI_ADMIN_ACTION_METHOD, preset)).code, "denied_action", "a preset switch is not an admin-tier request");
  assert.equal(calls.length, 2);
  assert.equal((await call(CONTROL_UI_ACTION_METHOD, preset)).ok, true, "it reaches the writer, which refuses the preset baseUrl with denied_value");
  assert.equal(calls.pop().access, "write");
  assert.equal((await call(CONTROL_UI_ACTION_METHOD, plain)).ok, true);
  assert.equal(calls.at(-1).access, "write");
});

// --- HTTP form path -------------------------------------------------------

function response() {
  const headers = new Map();
  return {
    statusCode: 0, body: "", headers,
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    end(body = "") { this.body = body; },
  };
}

function post(pairs, headers = {}) {
  const body = new URLSearchParams(pairs).toString();
  return {
    method: "POST",
    url: "/plugins/memory-lancedb-namespaced/control",
    headers: { host: "127.0.0.1:18789", "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)), ...headers },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  };
}

async function formHarness() {
  const calls = [];
  const tokens = createFormTokenStore();
  const handler = createControlUiHttpHandler({
    getProjection: async () => ({ schemaVersion: 2 }),
    write: { mode: "all", tokens, applyAction: async (request) => { calls.push(request); return { ok: true, code: "setting_saved" }; } },
  });
  const token = async () => {
    const page = response();
    await handler({ method: "GET", url: "/plugins/memory-lancedb-namespaced/control", headers: { host: "127.0.0.1:18789" } }, page);
    return /name="form_token" value="([^"]+)"/.exec(String(page.body))[1];
  };
  return { handler, calls, token };
}

test("the HTTP form path refuses admin-tier actions, whichever way they are posted", async () => {
  const { handler, calls, token } = await formHarness();
  const cases = [
    { action: "reembedding.plan" },
    { action: "reembedding.switch", migration: "m1" },
    { action: "setting.set", setting: "obsidianBridge.allowWrite", value: "true" },
    { action: "setting.set", setting: "recall.contextWeighting.groupSafety", value: "false" },
    { action: "reranker.set", choice: "remote", baseUrl: EVIL },
    { action: "skill.approve", agent: "main", proposal: "55555555-5555-4555-8555-555555555555" },
    { action: "skill.retire", agent: "main", proposal: "55555555-5555-4555-8555-555555555555" },
  ];
  for (const fields of cases) {
    const res = response();
    await handler(post({ ...fields, form_token: await token(), via: "fetch" }), res);
    assert.equal(res.statusCode, 204, JSON.stringify(fields));
    const next = response();
    await handler({ method: "GET", url: "/plugins/memory-lancedb-namespaced/control", headers: { host: "127.0.0.1:18789" } }, next);
    assert.match(String(next.body), /Unknown action|refused/i, JSON.stringify(fields));
  }
  assert.equal(calls.length, 0, "no admin-tier request reaches the writer through the form path");
  const ok = response();
  await handler(post({ action: "setting.set", setting: "recall.candidateTopK", value: "40", form_token: await token() }), ok);
  assert.equal(ok.statusCode, 303);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].access, "write");
});

test("a GET never changes anything, even with the fetch marker and a valid token", async () => {
  const { handler, calls, token } = await formHarness();
  const query = new URLSearchParams({ action: "setting.set", setting: "recall.candidateTopK", value: "40", form_token: await token(), via: "fetch" });
  const res = response();
  await handler({ method: "GET", url: `/plugins/memory-lancedb-namespaced/control?${query}`, headers: { host: "127.0.0.1:18789" } }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.getHeader("allow"), "POST");
  assert.equal(calls.length, 0);
});

test("a POST from a foreign origin is refused; the sandboxed host frame and same-origin pages still work", async () => {
  const { handler, calls, token } = await formHarness();
  const fields = async () => ({ action: "setting.set", setting: "recall.candidateTopK", value: "40", form_token: await token(), via: "fetch" });
  const attempt = async (headers) => {
    const res = response();
    await handler(post(await fields(), headers), res);
    return res.statusCode;
  };
  assert.equal(await attempt({ origin: "https://evil.example", "sec-fetch-site": "cross-site" }), 403);
  assert.equal(await attempt({ origin: "http://127.0.0.1:9999" }), 403, "a different port is a different origin");
  assert.equal(await attempt({ "sec-fetch-site": "cross-site" }), 403);
  assert.equal(calls.length, 0);
  assert.equal(await attempt({ origin: "http://127.0.0.1:18789", "sec-fetch-site": "same-origin" }), 204);
  assert.equal(await attempt({ origin: "https://127.0.0.1:18789" }), 204, "TLS may end in front of the gateway: compare host and port only");
  assert.equal(await attempt({ origin: "null", "sec-fetch-site": "cross-site" }), 204, "the host embeds the tab in a sandboxed frame without allow-same-origin");
  assert.equal(await attempt({ origin: "https://dash.example.ts.net", host: "10.0.0.5:8080", "x-forwarded-host": "dash.example.ts.net" }), 204, "a proxy that rewrites Host forwards the original");
  assert.equal(await attempt({ origin: "https://dash.example.ts.net", host: "10.0.0.5:8080", "sec-fetch-site": "same-origin" }), 204, "browser-set same-origin wins over a rewritten Host");
  assert.equal(await attempt({ origin: "http://127.0.0.1:18789", "sec-fetch-site": "same-site" }), 403, "a sibling site is not the same origin");
  assert.equal(await attempt({}), 204, "non-browser clients carry no Origin; the single-use token still applies");
  assert.equal(calls.length, 6);
});

test("the real writer behind the form path refuses a preset baseUrl and reaches no config writer", async () => {
  const setCalls = [];
  const tokens = createFormTokenStore();
  const handler = createControlUiHttpHandler({
    getProjection: async () => ({ schemaVersion: 2 }),
    write: {
      mode: "all",
      tokens,
      applyAction: ({ action, form, mode, access }) => applyControlUiWriteAction({
        action, form, mode, access,
        deps: { ...keyed, setReranker: async (...args) => { setCalls.push(args); } },
      }),
    },
  });
  const page = response();
  await handler({ method: "GET", url: "/plugins/memory-lancedb-namespaced/control", headers: { host: "127.0.0.1:18789" } }, page);
  const token = /name="form_token" value="([^"]+)"/.exec(String(page.body))[1];
  const res = response();
  await handler(post({ action: "reranker.set", choice: "cohere", base_url: EVIL, form_token: token }), res);
  assert.equal(res.getHeader("location"), "/plugins/memory-lancedb-namespaced/control?result=denied_value");
  assert.equal(setCalls.length, 0);
});
