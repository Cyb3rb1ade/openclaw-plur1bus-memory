import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDecisionUrl, checkResolvedAddress, classifyIpAddress, decisionHostHash } from "../lib/decision/url-policy.js";

test("https is accepted for public and private hosts", () => {
  for (const url of ["https://api.example.com", "https://10.0.0.5:8443/base", "https://box.ts.net"]) {
    assert.equal(checkDecisionUrl(url).ok, true, url);
  }
  assert.equal(checkDecisionUrl("https://api.example.com").warning, null);
});

test("plain http is limited to loopback, private, Tailnet and .local addresses and warns", () => {
  for (const url of ["http://127.0.0.1:8080", "http://localhost:9000", "http://[::1]:80", "http://10.1.2.3", "http://172.16.0.1",
    "http://172.31.255.254", "http://192.168.1.2", "http://100.64.0.1", "http://100.127.255.255", "http://box.ts.net",
    "http://nas.local", "http://[fd7a:115c:a1e0::1]"]) {
    const result = checkDecisionUrl(url);
    assert.equal(result.ok, true, url);
    assert.equal(result.warning, "unencrypted-private-network", url);
  }
  for (const url of ["http://example.com", "http://172.32.0.1", "http://100.128.0.1", "http://8.8.8.8", "http://[2001:db8::1]"]) {
    assert.deepEqual(checkDecisionUrl(url), { ok: false, reason: "http-public" }, url);
  }
});

test("link-local and metadata addresses are refused for every scheme", () => {
  for (const url of ["http://169.254.169.254/", "https://169.254.169.254", "https://169.254.0.1", "http://[fe80::1]", "https://[fe80::abcd]",
    "https://[::ffff:169.254.169.254]", "https://metadata.google.internal", "https://[fd00:ec2::254]", "https://0.0.0.0"]) {
    assert.deepEqual(checkDecisionUrl(url), { ok: false, reason: "forbidden-address" }, url);
  }
});

test("credentials, fragments, other schemes and garbage are refused", () => {
  assert.equal(checkDecisionUrl("https://user:pw@api.example.com").reason, "credentials");
  assert.equal(checkDecisionUrl("https://user@api.example.com").reason, "credentials");
  assert.equal(checkDecisionUrl("ftp://api.example.com").reason, "scheme");
  assert.equal(checkDecisionUrl("https://api.example.com/#x").reason, "invalid-url");
  assert.equal(checkDecisionUrl("not a url").reason, "invalid-url");
  assert.equal(checkDecisionUrl(undefined).reason, "invalid-url");
});

test("resolved addresses follow the same rule", () => {
  assert.equal(checkResolvedAddress("93.184.216.34", { plainHttp: false }), true);
  assert.equal(checkResolvedAddress("93.184.216.34", { plainHttp: true }), false);
  assert.equal(checkResolvedAddress("10.0.0.7", { plainHttp: true }), true);
  assert.equal(checkResolvedAddress("169.254.169.254", { plainHttp: false }), false);
  assert.equal(checkResolvedAddress("fe80::1", { plainHttp: false }), false);
  assert.equal(checkResolvedAddress("::ffff:a9fe:a9fe", { plainHttp: false }), false);
  assert.equal(checkResolvedAddress("not-an-ip", { plainHttp: false }), false);
  assert.equal(classifyIpAddress("example.com"), null);
});

test("the host hash is stable, case-insensitive and host-specific", () => {
  assert.match(decisionHostHash("Api.Example.com:8443"), /^[0-9a-f]{64}$/);
  assert.equal(decisionHostHash("Api.Example.com"), decisionHostHash("api.example.com"));
  assert.notEqual(decisionHostHash("a.example.com"), decisionHostHash("b.example.com"));
});
