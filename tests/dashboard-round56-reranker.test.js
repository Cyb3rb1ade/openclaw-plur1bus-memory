// N56-H-1 and N56-H-3: a stored reranker key never reaches another provider or address, and no switch deletes it unasked.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { normalizeRerankerConfig } from "../lib/providers/config-normalize.js";
import { rerankEndpoint } from "../lib/providers/reranker-remote.js";
import { registerControlUiRuntime } from "../lib/setup/control-ui-plugin-runtime.js";
import { applyControlUiWriteAction, createFormTokenStore, createRerankerMutator, rerankerKeyStatus } from "../lib/setup/control-ui-write.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

const PLUGIN = "memory-lancedb-namespaced";
const ENV = { COHERE_API_KEY: "c", JINA_API_KEY: "j", VOYAGE_API_KEY: "v", OWN_KEY: "own" };
const HOSTED = ["cohere", "jina", "voyage"];
const DEFAULT_ENV = { cohere: "COHERE_API_KEY", jina: "JINA_API_KEY", voyage: "VOYAGE_API_KEY" };
const KEYS = { apiKey: "secret-value", apiKeyRef: "reranker/key", apiKeyEnv: "OWN_KEY" };
const KEY_FIELDS = Object.keys(KEYS);

/** The dashboard over one config: `rpc` and `ssr` send a choice the way the native page and the HTML form do. */
function dashboard(reranker) {
  const draft = { plugins: { entries: { [PLUGIN]: { config: { reranker: structuredClone(reranker) } } } } };
  const config = () => draft.plugins.entries[PLUGIN].config;
  const setReranker = createRerankerMutator({
    api: {
      runtime: {
        config: {
          async mutateConfigFile({ mutate }) {
            const copy = structuredClone(draft);
            const result = await mutate(copy);
            Object.assign(draft, copy);
            return { result };
          },
        },
      },
    },
  });
  const audited = [];
  const deps = { logger: { warn() {} }, audit: (entry) => { audited.push(entry); return true; }, setReranker, rerankerKeyStatus: () => rerankerKeyStatus(config(), ENV) };
  const methods = new Map();
  const tokens = createFormTokenStore();
  let route;
  registerControlUiRuntime({
    api: {
      registerGatewayMethod: (name, handler) => methods.set(name, handler), registerHttpRoute: (value) => { route = value; },
      registerControlUiDescriptor() {}, logger: { warn() {} },
    },
    getProjection: async () => {
      const running = normalizeRerankerConfig(config().reranker);
      return buildControlPlaneProjection({ config: { reranker: running }, env: ENV, providers: { reranker: running.enabled ? { provider: running.provider, model: running.model } : null } });
    },
    write: {
      mode: "all", tokens, rerankerKeyStatus: deps.rerankerKeyStatus,
      applyAction: ({ action, form, mode, access }) => applyControlUiWriteAction({ action, form, mode, access, deps }),
    },
  });
  const rpc = async (choice, extra = {}) => {
    let answer;
    await methods.get(`plur1bus.control.${choice === "remote" ? "adminAction" : "action"}`)({
      params: { action: "reranker.set", payload: { choice, ...extra } }, respond: (_ok, value) => { answer = value; },
    });
    return answer.code;
  };
  const response = () => {
    const headers = new Map();
    return { setHeader: (name, value) => headers.set(name.toLowerCase(), value), getHeader: (name) => headers.get(name), end(body) { this.body = String(body ?? ""); } };
  };
  const page = async () => {
    const res = response();
    await route.handler({ method: "GET", url: "/", headers: {} }, res);
    return res.body;
  };
  const formOf = async (choice) => (await page()).split("<form ").find((part) => part.includes(`name="choice" value="${choice}"`))?.split("</form>")[0];
  const fieldsOf = async (choice) => Object.fromEntries([...(await formOf(choice)).matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((match) => [match[1], match[2]]));
  // The fields of the form with a fresh token: rendering the whole page for every step of the matrix would take a minute.
  const ssr = async (choice, extra = {}) => {
    const fields = { form_token: tokens.issue(), action: "reranker.set", choice };
    const request = Readable.from([Buffer.from(new URLSearchParams({ ...fields, ...extra }).toString())]);
    const res = response();
    await route.handler(Object.assign(request, { method: "POST", url: "/", headers: { "content-type": "application/x-www-form-urlencoded" } }), res);
    return new URL(res.getHeader("location"), "http://host").searchParams.get("result");
  };
  return { rpc, ssr, page, formOf, fieldsOf, audited, stored: () => config().reranker };
}

const WAYS = [["disabled"], ["local-bge"], ["disabled", "local-bge"], ["local-bge", "disabled"], ["local-bge", "local-jina"], ["disabled", "local-jina", "disabled"]];
function variants(provider) {
  const own = provider === "remote" ? { baseUrl: "https://own.example/rerank" } : {};
  return [
    { provider, ...own },
    { provider, ...own, model: "my-own-model" },
    { provider, baseUrl: "https://proxy.example/v1" },
    { provider, baseUrl: "https://proxy.example/v1", protocol: "tei", model: "my-own-model" },
  ];
}
const effective = (reranker) => {
  const { provider, enabled, baseUrl, protocol, model, apiKey, apiKeyRef, apiKeyEnv } = normalizeRerankerConfig(reranker);
  return { provider, enabled, baseUrl, protocol, model, apiKey, apiKeyRef, apiKeyEnv };
};

for (const surface of ["rpc", "ssr"]) {
  test(`off and local lead back to the starting point for every provider (${surface})`, async () => {
    for (const provider of [...HOSTED, "remote"]) {
      const keys = [...Object.entries(KEYS), ...(provider === "remote" ? [[]] : [["apiKeyEnv", DEFAULT_ENV[provider]]])];
      for (const block of variants(provider)) for (const [field, value] of keys) for (const way of WAYS) {
        const start = { ...block, enabled: true, timeoutMs: 4000, ...(field ? { [field]: value } : {}) };
        const label = `${JSON.stringify(start)} via ${way.join(", ")}`;
        const page = dashboard(start);
        for (const step of way) {
          assert.equal(await page[surface](step), "reranker_switched", `${label}: ${step}`);
          if (field) assert.equal(page.stored()[field], value, `${label}: ${step} keeps the key`);
        }
        // Every other provider on the way: refused, nothing changed, or it starts without anything of the old one.
        for (const other of HOSTED.filter((name) => name !== provider)) {
          const before = structuredClone(page.stored());
          const attempt = dashboard(before);
          const code = await attempt[surface](other);
          if (field && value !== DEFAULT_ENV[provider]) {
            assert.equal(code, "denied_key_replace", `${label}: ${other}`);
            assert.deepEqual(attempt.stored(), before, `${label}: ${other}`);
            assert.equal(await attempt[surface](other, { replace_key: "yes" }), "reranker_switched", `${label}: ${other}`);
          } else {
            assert.equal(code, "reranker_switched", `${label}: ${other}`);
          }
          const next = attempt.stored();
          assert.deepEqual(KEY_FIELDS.filter((name) => Object.hasOwn(next, name)), ["apiKeyEnv"], `${label}: ${other}`);
          assert.equal(next.apiKeyEnv, DEFAULT_ENV[other], `${label}: ${other}`);
          for (const name of ["baseUrl", "protocol", "model"]) assert.equal(Object.hasOwn(next, name), false, `${label}: ${other} ${name}`);
        }
        // The form has no operator.admin, so the own endpoint comes back over the admin method only.
        assert.equal(await page[provider === "remote" ? "rpc" : surface](provider), "reranker_switched", `${label}: back`);
        const { local: _local, ...back } = page.stored();
        assert.deepEqual(back, start, label);
        assert.deepEqual(effective(page.stored()), effective(start), label);
      }
    }
  });
}

test("a stored key goes to an own endpoint only when the address stays the same", async () => {
  for (const provider of [...HOSTED, "remote"]) for (const way of [[], ...WAYS]) {
    const baseUrl = "https://proxy.example/v1";
    const page = dashboard({ provider, enabled: true, baseUrl, apiKey: "secret-value" });
    for (const step of way) await page.rpc(step);
    const before = structuredClone(page.stored());
    const label = `${provider} via ${way.join(", ")}`;
    assert.equal(await page.rpc("remote", { base_url: "https://other.example/v1" }), "denied_key_replace", label);
    assert.deepEqual(page.stored(), before, label);
    const same = dashboard(before);
    assert.equal(await same.rpc("remote", { base_url: `${baseUrl}/` }), "reranker_switched", label);
    assert.equal(same.stored().apiKey, "secret-value", label);
    assert.equal(rerankEndpoint(same.stored().baseUrl), rerankEndpoint(baseUrl), label);
    assert.equal(effective(same.stored()).protocol, effective({ provider, baseUrl, apiKey: "x" }).protocol, `${label}: the protocol of the old provider stays`);
    assert.equal(await page.rpc("remote", { base_url: "https://other.example/v1", replace_key: "yes" }), "reranker_switched", label);
    assert.deepEqual(KEY_FIELDS.filter((name) => Object.hasOwn(page.stored(), name)), [], label);
  }
});

test("the address of a hosted preset is no own endpoint, with or without the owner mark", async () => {
  for (const provider of HOSTED) for (const way of [[], ...WAYS]) {
    const page = dashboard({ provider, enabled: true, apiKey: "secret-value" });
    for (const step of way) await page.rpc(step);
    const before = structuredClone(page.stored());
    assert.equal(await page.rpc("remote"), "denied_value", `${provider} via ${way.join(", ")}`);
    assert.deepEqual(page.stored(), before);
  }
});

test("a parked config from 7.29.3 that does not name the owner keeps its key and says what to do", async () => {
  const parked = { provider: "local-transformers", enabled: true, model: "my-own-model", apiKey: "secret-value", local: { model: "Xenova/bge-reranker-base" } };
  for (const surface of ["rpc", "ssr"]) for (const choice of HOSTED) {
    const page = dashboard(parked);
    if (surface === "ssr") {
      const html = await page.page();
      assert.match(html, /Set reranker\.provider in openclaw\.json/, "the page explains the way out");
      assert.doesNotMatch(html, /secret-value/);
    }
    assert.equal(await page[surface](choice), "denied_key_unclear", `${surface} ${choice}`);
    assert.deepEqual(page.stored(), parked);
    // The way the text describes: name the provider once, then the switch knows whose key it is.
    const named = dashboard({ ...parked, provider: choice });
    assert.equal(await named[surface]("local-bge"), "reranker_switched");
    assert.equal(await named[surface](choice), "reranker_switched");
    assert.equal(named.stored().apiKey, "secret-value");
    assert.equal(named.stored().model, "my-own-model");
  }
});

test("without a key for the other provider the unclear key is the reason named", async () => {
  const saved = { ...ENV };
  for (const name of Object.values(DEFAULT_ENV)) delete ENV[name];
  try {
    const parked = { provider: "local-transformers", enabled: true, apiKey: "secret-value", model: "my-own-model" };
    const page = dashboard(parked);
    assert.equal(await page.rpc("jina"), "denied_key_unclear");
    assert.equal(await page.rpc("jina", { replace_key: "yes" }), "denied_key", "a confirmation does not replace the missing key");
    assert.deepEqual(page.stored(), parked);
    assert.match(await page.page(), /Set reranker\.provider in openclaw\.json/);
    assert.equal(await dashboard({ provider: "local-transformers", enabled: true }).rpc("jina"), "denied_key");
  } finally { Object.assign(ENV, saved); }
});

test("the form asks before it deletes a key, and the audit entry records the confirmation without the key", async () => {
  const page = dashboard({ provider: "jina", enabled: true, apiKey: "secret-value" });
  assert.match(await page.formOf("cohere"), /type="checkbox" name="replace_key" value="yes"/);
  assert.match(await page.formOf("cohere"), /stored key of jina/);
  const { form_token: token, ...fields } = await page.fieldsOf("cohere");
  assert.ok(token);
  assert.deepEqual(fields, { action: "reranker.set", choice: "cohere" });
  for (const kept of ["disabled", "local-bge"]) assert.doesNotMatch(await page.formOf(kept), /replace_key/);
  assert.equal(await page.ssr("cohere", { replace_key: "yes" }), "reranker_switched");
  assert.match(JSON.stringify(page.audited), /"replaceKey":true/);
  assert.doesNotMatch(JSON.stringify(page.audited), /secret-value/);
  assert.doesNotMatch(await dashboard({ provider: "jina", enabled: true, apiKeyEnv: "JINA_API_KEY" }).formOf("cohere"), /replace_key/, "a default variable name is no loss");
});

test("the runtime never pairs a provider with the address noted for another one", () => {
  const marked = { enabled: true, apiKey: "secret-value", baseUrl: "https://proxy.example/v1#owner=jina" };
  assert.equal(normalizeRerankerConfig({ ...marked, provider: "cohere" }).baseUrl, "https://api.cohere.com/v2");
  assert.equal(normalizeRerankerConfig({ ...marked, provider: "jina" }).baseUrl, "https://proxy.example/v1");
});

test("the native page asks before it deletes a key and sends the confirmation once", async () => {
  const answers = [{ ok: false, code: "denied_key_replace", message: "The stored key would be deleted." }, { ok: true, code: "reranker_switched", message: "ok" }];
  const payload = buildRichMockPayload({ writeMode: "all", language: "en" });
  payload.controlUi.rerankerKeys = { cohere: true, jina: true, voyage: true, remote: true, storedKey: "cohere" };
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: payload, onAction: async () => answers.shift() });
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "features" } });
  try {
    await flushMicrotasks();
    const sent = () => mock.rpcCalls.filter((entry) => entry.params?.action === "reranker.set").map((entry) => entry.params.payload);
    const row = container.querySelectorAll("li").find((node) => /JinaAI \(Hosted\)|JINA_API_KEY/.test(node.textContent));
    row.querySelectorAll("button")[0].click();
    await flushMicrotasks();
    const dialog = () => container.querySelector('[role="dialog"]');
    assert.match(dialog().textContent, /stored key would be deleted/i);
    assert.equal(sent().length, 1);
    dialog().querySelectorAll("button").find((node) => node.textContent === "Confirm").click();
    await flushMicrotasks();
    assert.equal(sent().length, 2);
    assert.deepEqual(sent()[1], { ...sent()[0], replace_key: "yes" });
    assert.equal(dialog(), null);
  } finally { handle.dispose(); }
});
