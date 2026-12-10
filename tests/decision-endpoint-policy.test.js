import test from "node:test";
import assert from "node:assert/strict";
import {
  checkCustomEndpoint, createAddressGuard, egressState, validateCustomSettings,
} from "../lib/decision/endpoint-policy.js";
import { providerForChoice, withCustom, withEgress, withoutCustom, withProvider } from "../lib/decision/settings.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";

const resolver = table => async hostname => {
  if (!Object.hasOwn(table, hostname)) throw new Error("ENOTFOUND");
  return table[hostname];
};

test("checkCustomEndpoint: address rule plus resolved addresses", async () => {
  const resolveHost = resolver({
    "gpu.example.com": ["93.184.216.34"],
    "gpu.internal.example": ["10.0.0.7"],
    "tricky.example.com": ["169.254.169.254"],
    "mixed.example.com": ["93.184.216.34", "169.254.169.254"],
    "pub-plain.example.com": ["93.184.216.34"],
    "lan-name.example.com": ["192.168.1.9"],
    "empty.example.com": [],
  });
  const cases = [
    ["https://gpu.example.com/", { ok: true, private: false }],
    ["https://gpu.example.com:8443/base", { ok: true, private: false }],
    ["http://127.0.0.1:8080", { ok: true, private: true, plainHttp: true }],
    ["http://10.1.2.3", { ok: true, private: true }],
    ["http://100.64.0.5:9000", { ok: true, private: true }],
    ["http://box.tail1234.ts.net:9000", { ok: true, private: true, dns: "dns-unresolved" }],
    ["http://printer.local", { ok: true, private: true, dns: "dns-unresolved" }],
    ["https://tricky.example.com", { ok: false, reason: "resolved-address" }],
    ["https://mixed.example.com", { ok: false, reason: "resolved-address" }],
    ["https://empty.example.com", { ok: false, reason: "resolved-address" }],
    ["http://pub-plain.example.com", { ok: false, reason: "http-public" }],
    ["http://169.254.169.254/latest", { ok: false, reason: "forbidden-address" }],
    ["https://169.254.1.1", { ok: false, reason: "forbidden-address" }],
    ["https://[fe80::1]/", { ok: false, reason: "forbidden-address" }],
    ["https://metadata.google.internal", { ok: false, reason: "forbidden-address" }],
    ["https://user:pw@gpu.example.com", { ok: false, reason: "credentials" }],
    ["ftp://gpu.example.com", { ok: false, reason: "scheme" }],
    ["not a url", { ok: false, reason: "invalid-url" }],
    ["https://gpu.example.com/#x", { ok: false, reason: "invalid-url" }],
    [undefined, { ok: false, reason: "invalid-url" }],
  ];
  for (const [url, want] of cases) {
    const got = await checkCustomEndpoint(url, { resolveHost });
    assert.equal(got.ok, want.ok, String(url));
    if (!want.ok) assert.equal(got.reason, want.reason, String(url));
    else {
      assert.equal(got.private, want.private, String(url));
      if (want.plainHttp !== undefined) assert.equal(got.plainHttp, want.plainHttp);
      assert.equal(got.hostHash, decisionHostHash(got.host));
      assert.equal(got.warnings.includes("dns-unresolved"), want.dns === "dns-unresolved", String(url));
    }
  }
});

test("plain http to a private network carries a visible warning", async () => {
  const got = await checkCustomEndpoint("http://192.168.0.4:8000", { resolveHost: resolver({}) });
  assert.deepEqual(got.warnings, ["unencrypted-private-network"]);
  const https = await checkCustomEndpoint("https://192.168.0.4:8000", { resolveHost: resolver({}) });
  assert.deepEqual(https.warnings, []);
});

test("createAddressGuard applies the rule at connect time and caches per clock", async () => {
  let now = 0;
  const calls = [];
  const answers = { "api.example.com": ["93.184.216.34"] };
  const guard = createAddressGuard({ clock: () => now, ttlMs: 1000, resolveHost: async host => { calls.push(host); return answers[host]; } });
  const target = { hostname: "api.example.com", plainHttp: false, checked: true };
  assert.equal(await guard.allowed(target), true);
  assert.equal(await guard.allowed(target), true);
  assert.equal(calls.length, 1);
  // A rebinding to a metadata address after the cache expired is refused.
  answers["api.example.com"] = ["169.254.169.254"];
  now = 999;
  assert.equal(await guard.allowed(target), true, "still within the cached lifetime");
  now = 1001;
  assert.equal(await guard.allowed(target), false);
  // Plain http: every resolved address must be private.
  answers["lan.example.com"] = ["10.0.0.1", "93.184.216.34"];
  assert.equal(await guard.allowed({ hostname: "lan.example.com", plainHttp: true, checked: true }), false);
  assert.equal(await guard.allowed({ hostname: "lan.example.com", plainHttp: false, checked: true }), true);
  // Literals and legacy addresses are not resolved.
  const before = calls.length;
  assert.equal(await guard.allowed({ hostname: "10.0.0.1", plainHttp: true, checked: true }), true);
  assert.equal(await guard.allowed({ hostname: "legacy.example.com", plainHttp: false, checked: false }), true);
  assert.equal(calls.length, before);
  // A resolver failure rejects: the caller reports it as a dns fallback.
  const failing = createAddressGuard({ resolveHost: async () => { throw new Error("down"); } });
  await assert.rejects(failing.allowed({ hostname: "x.example.com", plainHttp: false, checked: true }));
});

test("egressState binds the acknowledgement to the host hash", () => {
  const host = "gpu.example.com:8443";
  const hash = decisionHostHash(host);
  const table = [
    [{ host, custom: { acknowledgeDataEgress: true, acknowledgedHostHash: hash } }, { required: true, acknowledged: true }],
    [{ host, custom: { acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash("other.example.com") } }, { required: true, acknowledged: false }],
    [{ host, custom: { acknowledgeDataEgress: false, acknowledgedHostHash: hash } }, { required: true, acknowledged: false }],
    [{ host, egress: { acknowledged: true, hostHash: hash } }, { required: true, acknowledged: true }],
    [{ host, egress: { acknowledged: true, hostHash: "" } }, { required: true, acknowledged: false }],
    [{ host, private: true }, { required: false, acknowledged: true }],
    [{ host: null }, { required: false, acknowledged: false }],
    [{ host: host.toUpperCase(), custom: { acknowledgeDataEgress: true, acknowledgedHostHash: hash } }, { required: true, acknowledged: true }],
  ];
  for (const [input, want] of table) {
    const got = egressState(input);
    assert.equal(got.required, want.required, JSON.stringify(input));
    assert.equal(got.acknowledged, want.acknowledged, JSON.stringify(input));
  }
});

test("validateCustomSettings accepts names, never key values", () => {
  const ok = validateCustomSettings({ baseUrl: "https://gpu.example.com/", model: "jev-latest", apiKeyEnv: "MY_DECISION_KEY", timeoutMs: "1500" });
  assert.deepEqual(ok, { ok: true, value: { baseUrl: "https://gpu.example.com", model: "jev-latest", apiKeyEnv: "MY_DECISION_KEY", timeoutMs: 1500 } });
  const withRef = validateCustomSettings({ baseUrl: "https://gpu.example.com", apiKeyRef: "decision/custom" });
  assert.equal(withRef.value.apiKeyRef, "decision/custom");
  const table = [
    [{ baseUrl: "https://gpu.example.com", apiKeyEnv: "sk-live-abc123def456" }, "invalid-key-env"],
    [{ baseUrl: "https://gpu.example.com", apiKeyEnv: "has space" }, "invalid-key-env"],
    [{ baseUrl: "https://gpu.example.com", apiKeyEnv: "typesafe_api_key" }, "typesafe-key"],
    [{ baseUrl: "https://gpu.example.com", apiKeyRef: "bad ref!" }, "invalid-key-ref"],
    [{ baseUrl: "https://gpu.example.com", apiKeyRef: "a", apiKeyEnv: "B" }, "key-conflict"],
    [{ baseUrl: "https://gpu.example.com", model: "bad model" }, "invalid-model"],
    [{ baseUrl: "https://gpu.example.com", timeoutMs: 5 }, "invalid-timeout"],
    [{ baseUrl: "https://gpu.example.com", timeoutMs: "999999" }, "invalid-timeout"],
    [{ baseUrl: "https://gpu.example.com", timeoutMs: 1.5 }, "invalid-timeout"],
    [{ baseUrl: "http://gpu.example.com" }, "http-public"],
    [{ baseUrl: "https://u:p@gpu.example.com" }, "credentials"],
    [{}, "invalid-url"],
  ];
  for (const [input, reason] of table) assert.deepEqual(validateCustomSettings(input), { ok: false, reason }, JSON.stringify(input));
});

test("settings: provider, custom, egress edits are pure and bound to the host", () => {
  const start = Object.freeze({ provider: "auto" });
  assert.deepEqual(withProvider(start, "custom"), { provider: "custom" });
  assert.throws(() => withProvider(start, "typesafe"), RangeError);
  assert.equal(providerForChoice("typesafe", false), "jev");
  assert.equal(providerForChoice("jev", true), "custom");
  assert.equal(providerForChoice("jev", false), "jev");
  assert.equal(providerForChoice("parser", false), "off");
  assert.equal(providerForChoice("x", false), null);

  const first = withCustom(start, { baseUrl: "https://gpu.example.com:8443", apiKeyEnv: "K" }, { acknowledgeEgress: true });
  assert.equal(first.ok, true);
  assert.equal(first.host, "gpu.example.com:8443");
  assert.equal(first.next.custom.acknowledgedHostHash, decisionHostHash("gpu.example.com:8443"));
  assert.equal(first.next.provider, "auto");
  // Same host without the flag keeps the acknowledgement, another host drops it.
  const same = withCustom(first.next, { baseUrl: "https://gpu.example.com:8443/v2" });
  assert.equal(same.next.custom.acknowledgeDataEgress, true);
  const moved = withCustom(first.next, { baseUrl: "https://evil.example.org" });
  assert.equal(moved.next.custom.acknowledgeDataEgress, undefined);
  assert.equal(moved.next.custom.acknowledgedHostHash, undefined);
  assert.equal(withCustom(start, { baseUrl: "http://example.org" }).ok, false);

  const cleared = withoutCustom({ provider: "custom", custom: { baseUrl: "https://x.example" }, acknowledgeDataEgress: true });
  assert.deepEqual(cleared, { provider: "auto", acknowledgeDataEgress: true });

  const ts = withEgress({ provider: "jev" }, "typesafe", "api.typesafe.ai", true);
  assert.equal(ts.acknowledgedHostHash, decisionHostHash("api.typesafe.ai"));
  const revokedTs = withEgress(ts, "typesafe", "api.typesafe.ai", false);
  assert.deepEqual(revokedTs, { provider: "jev", typesafeEgressRevoked: true }, "a revoke is stored explicitly");
  assert.equal(withEgress(revokedTs, "typesafe", "api.typesafe.ai", true).typesafeEgressRevoked, undefined, "acknowledging lifts the revoke");
  assert.throws(() => withEgress({ provider: "auto" }, "custom", "x", true), RangeError);
  const revoked = withEgress(first.next, "custom", first.host, false);
  assert.equal(revoked.custom.acknowledgeDataEgress, undefined);
  assert.equal(start.provider, "auto", "input is never mutated");
});
