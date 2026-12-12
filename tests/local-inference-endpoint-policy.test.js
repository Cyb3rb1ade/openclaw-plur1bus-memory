import { test } from "node:test";
import assert from "node:assert/strict";
import { admitEndpoint, checkEndpointAtAdd, createEndpointGuard, endpointEgress, isValidEndpointId, stripBaseUrl, validateEndpointSettings } from "../lib/local-inference/endpoint-policy.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";

const tail = "https://gpu1.tailnet.ts.net:8443";
const acked = (baseUrl, host) => ({ baseUrl, acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash(host) });

test("endpoint ids: pattern and the reserved id", () => {
  for (const id of ["gpu1", "a", "a-b-1"]) assert.equal(isValidEndpointId(id), true, id);
  for (const id of ["local", "1a", "A", "a_b", "", "x".repeat(33), undefined, 5]) assert.equal(isValidEndpointId(id), false, String(id));
});

test("validateEndpointSettings reuses the decision rules and strips /v1", () => {
  const ok = validateEndpointSettings({ baseUrl: `${tail}/v1/`, model: "m", apiKeyEnv: "GPU1_KEY", timeoutMs: 5000 });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { baseUrl: tail, model: "m", apiKeyEnv: "GPU1_KEY", timeoutMs: 5000 });
  assert.equal(ok.host, "gpu1.tailnet.ts.net:8443");
  assert.equal(ok.hostHash, decisionHostHash("gpu1.tailnet.ts.net:8443"));
  const reasons = [
    [{ baseUrl: "nonsense" }, "invalid-url"], [{ baseUrl: "ftp://x" }, "scheme"], [{ baseUrl: "https://u:p@x.example" }, "credentials"],
    [{ baseUrl: "http://203.0.113.5" }, "http-public"], [{ baseUrl: "http://169.254.169.254" }, "forbidden-address"],
    [{ baseUrl: "https://metadata.google.internal" }, "forbidden-address"], [{ baseUrl: "https://x.example", model: "bad model" }, "invalid-model"],
    [{ baseUrl: "https://x.example", apiKeyEnv: "9x" }, "invalid-key-env"], [{ baseUrl: "https://x.example", apiKeyEnv: "OPENAI_API_KEY" }, "forbidden-key-env"],
    [{ baseUrl: "https://x.example", apiKeyEnv: "TYPESAFE_API_KEY" }, "forbidden-key-env"], [{ baseUrl: "https://x.example", apiKeyRef: "bad ref" }, "invalid-key-ref"],
    [{ baseUrl: "https://x.example", apiKeyEnv: "A", apiKeyRef: "b" }, "key-conflict"], [{ baseUrl: "https://x.example", timeoutMs: 99 }, "invalid-timeout"],
  ];
  for (const [input, reason] of reasons) assert.deepEqual(validateEndpointSettings(input), { ok: false, reason }, JSON.stringify(input));
});

test("http is accepted only for private networks (loopback, RFC 1918, tailnet, .local)", () => {
  for (const url of ["http://127.0.0.1:1", "http://10.0.0.4:8080", "http://100.100.1.2:1", "http://x.ts.net:1", "http://box.local:1", "http://192.168.1.2:1", "http://172.16.0.1:1"]) {
    assert.equal(validateEndpointSettings({ baseUrl: url }).ok, true, url);
  }
  for (const url of ["http://8.8.8.8", "http://example.com", "http://100.100.100.200", "http://[fe80::1]"]) assert.equal(validateEndpointSettings({ baseUrl: url }).ok, false, url);
});

test("stripBaseUrl", () => {
  assert.equal(stripBaseUrl("https://a.example/v1/"), "https://a.example");
  assert.equal(stripBaseUrl("https://a.example/proxy/v1"), "https://a.example/proxy");
  assert.equal(stripBaseUrl("https://a.example/"), "https://a.example");
});

test("every endpoint needs an acknowledgement bound to its host, also in a tailnet or loopback", () => {
  const plain = { baseUrl: tail };
  assert.deepEqual(admitEndpoint(plain), { ok: false, code: "egress-blocked", host: "gpu1.tailnet.ts.net:8443", hostHash: decisionHostHash("gpu1.tailnet.ts.net:8443") });
  assert.equal(admitEndpoint({ baseUrl: "http://127.0.0.1:9" }).code, "egress-blocked");
  assert.equal(admitEndpoint({ baseUrl: tail, acknowledgeDataEgress: true }).code, "egress-blocked");
  assert.equal(admitEndpoint(acked(tail, "gpu1.tailnet.ts.net:8443")).ok, true);
  // An acknowledgement for another host (the address changed) no longer counts.
  assert.equal(admitEndpoint(acked(tail, "other.tailnet.ts.net:8443")).code, "egress-blocked");
  assert.deepEqual(endpointEgress(acked(tail, "gpu1.tailnet.ts.net:8443")), { host: "gpu1.tailnet.ts.net:8443", hostHash: decisionHostHash("gpu1.tailnet.ts.net:8443"), required: true, acknowledged: true });
  assert.equal(admitEndpoint({ baseUrl: "http://example.com", acknowledgeDataEgress: true }).code, "url-policy");
});

test("the guard resolves the name and refuses forbidden or public answers for plain http", async () => {
  const answers = new Map([["box.local", ["10.0.0.9"]], ["evil.local", ["169.254.169.254"]], ["mixed.local", ["10.0.0.9", "8.8.8.8"]], ["gone.local", null]]);
  let lookups = 0;
  const guard = createEndpointGuard({ resolveHost: async (name) => { lookups += 1; const a = answers.get(name); if (!a) throw new Error("ENOTFOUND secret-host"); return a; } });
  const ep = host => acked(`http://${host}:8080`, `${host}:8080`);
  assert.equal((await guard.authorize(ep("box.local"))).ok, true);
  assert.equal((await guard.authorize(ep("box.local"))).ok, true);
  assert.equal(lookups, 1, "the resolved name is cached briefly");
  assert.deepEqual(await guard.authorize(ep("evil.local")), { ok: false, code: "url-policy" });
  assert.deepEqual(await guard.authorize(ep("mixed.local")), { ok: false, code: "url-policy" });
  const gone = await guard.authorize(ep("gone.local"));
  assert.deepEqual(gone, { ok: false, code: "dns" });
  assert.equal(JSON.stringify(gone).includes("secret-host"), false);
  assert.equal((await guard.authorize({ baseUrl: "http://box.local:8080" })).code, "egress-blocked");
  // A literal address needs no lookup.
  const before = lookups;
  assert.equal((await guard.authorize(acked("http://127.0.0.1:9", "127.0.0.1:9"))).ok, true);
  assert.equal(lookups, before);
  const controller = new AbortController();
  controller.abort();
  const slow = createEndpointGuard({ resolveHost: () => new Promise(() => {}) });
  assert.deepEqual(await slow.authorize(ep("box.local"), controller.signal), { ok: false, code: "aborted" });
});

test("checkEndpointAtAdd resolves the name once: forbidden answers are refused, an unresolvable name only warns", async () => {
  const answers = { "box.local": ["10.0.0.9"], "evil.local": ["169.254.169.254"] };
  const resolveHost = async (name) => { if (!answers[name]) throw new Error("ENOTFOUND"); return answers[name]; };
  const ok = await checkEndpointAtAdd({ baseUrl: "http://box.local:8080/v1", apiKeyEnv: "GPU1_KEY" }, { resolveHost });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.baseUrl, "http://box.local:8080");
  assert.deepEqual(ok.warnings, ["unencrypted-private-network"]);
  assert.equal(ok.hostHash, decisionHostHash("box.local:8080"));
  assert.deepEqual(await checkEndpointAtAdd({ baseUrl: "http://evil.local:8080" }, { resolveHost }), { ok: false, reason: "resolved-address" });
  const offline = await checkEndpointAtAdd({ baseUrl: "https://offline.example" }, { resolveHost });
  assert.equal(offline.ok, true);
  assert.deepEqual(offline.warnings, ["dns-unresolved"]);
  assert.deepEqual(await checkEndpointAtAdd({ baseUrl: "https://x.example", apiKeyEnv: "OPENAI_API_KEY" }, { resolveHost }), { ok: false, reason: "forbidden-key-env" });
});
