import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertEmbeddingEndpoint, checkEmbeddingEndpoint } from "../lib/reembedding/endpoint-policy.js";

describe("reembedding endpoint policy", () => {
  it("accepts https on any host and normalizes the URL", () => {
    const result = checkEmbeddingEndpoint("https://embed.example.com/v1");
    assert.equal(result.ok, true);
    assert.equal(result.url, "https://embed.example.com/v1");
    assert.equal(result.scheme, "https");
  });

  it("accepts plain http only for loopback, private, tailnet and local names", () => {
    for (const url of [
      "http://127.0.0.1:8080/v1", "http://localhost:11434/v1", "http://[::1]:8080/", "http://10.1.2.3/v1",
      "http://172.16.0.9/v1", "http://172.31.255.1/v1", "http://192.168.1.5/v1", "http://100.64.0.7/v1",
      "http://100.127.1.1/v1", "http://box.tail1234.ts.net/v1", "http://gpu.local/v1", "http://svc.localhost/v1",
      "http://[fd7a:115c:a1e0::1]/v1", "http://[::ffff:127.0.0.1]/v1",
    ]) {
      assert.equal(checkEmbeddingEndpoint(url).ok, true, url);
    }
    for (const url of [
      "http://example.com/v1", "http://8.8.8.8/v1", "http://172.32.0.1/v1", "http://100.128.0.1/v1",
      "http://100.63.255.1/v1", "http://[2001:db8::1]/v1",
    ]) {
      const result = checkEmbeddingEndpoint(url);
      assert.equal(result.ok, false, url);
      assert.equal(result.code, "endpoint_http_public", url);
    }
  });

  it("refuses credentials, query strings, fragments and other schemes", () => {
    assert.equal(checkEmbeddingEndpoint("https://user:pw@embed.example.com/").code, "endpoint_credentials");
    assert.equal(checkEmbeddingEndpoint("https://user@embed.example.com/").code, "endpoint_credentials");
    assert.equal(checkEmbeddingEndpoint("https://embed.example.com/v1?key=abc").code, "endpoint_query");
    assert.equal(checkEmbeddingEndpoint("https://embed.example.com/v1#x").code, "endpoint_query");
    assert.equal(checkEmbeddingEndpoint("ftp://embed.example.com/").code, "endpoint_scheme");
    assert.equal(checkEmbeddingEndpoint("file:///etc/passwd").code, "endpoint_scheme");
  });

  it("refuses link-local, metadata and unspecified addresses even over https", () => {
    for (const url of ["https://169.254.169.254/latest", "http://169.254.1.1/", "https://0.0.0.0/", "https://[fe80::1]/", "https://[::]/", "https://[::ffff:169.254.169.254]/"]) {
      assert.equal(checkEmbeddingEndpoint(url).code, "endpoint_host", url);
    }
  });

  it("rejects non-strings, empty values and garbage; assert throws with a code", () => {
    for (const value of [undefined, null, 5, "", "   ", "not a url", "x".repeat(3000)]) {
      assert.equal(checkEmbeddingEndpoint(value).ok, false);
    }
    assert.throws(() => assertEmbeddingEndpoint("http://example.com"), (error) => error.code === "endpoint_http_public");
    assert.equal(assertEmbeddingEndpoint("http://localhost:1/v1"), "http://localhost:1/v1");
  });
});
