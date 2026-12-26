import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requestCanary } from "../scripts/localInferenceCanary.mjs";
import { CANARY_TEXT } from "../lib/local-inference/probe-adapters.js";
import { normalizeProfile } from "../lib/local-inference/profiles.js";
import { PROFILE, startFake, unitVector } from "./helpers/local-inference-fake.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const profile = normalizeProfile(PROFILE);
const script = fileURLToPath(new URL("../scripts/localInferenceCanary.mjs", import.meta.url));

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", c => { out += c; });
    child.stderr.on("data", c => { err += c; });
    child.on("close", code => resolve({ code, out, err }));
  });
}

test("requestCanary sends the profile prefix plus the fixed text and returns the conformed vector", async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const result = await requestCanary({ baseUrl: `${fake.url}/v1`, profile, apiKey: "k" });
  assert.equal(result.profile, "emb-4");
  assert.equal(result.dimensions, 4);
  assert.deepEqual(result.vector, unitVector(4));
  assert.equal(result.text, `p: ${CANARY_TEXT}`);
  assert.deepEqual(fake.requests.map(r => [r.path, r.auth, r.body.input]), [["/v1/embeddings", "Bearer k", [`p: ${CANARY_TEXT}`]]]);
  assert.equal(fake.requests[0].body.model, "emb-model");
});

test("requestCanary refuses forbidden addresses, bad vectors and HTTP errors", async (t) => {
  await assert.rejects(requestCanary({ baseUrl: "http://169.254.169.254", profile }), /address refused \(forbidden-address\)/);
  await assert.rejects(requestCanary({ baseUrl: "http://example.com", profile }), /http-public/);
  const wrong = await startFake({ "POST /v1/embeddings": () => ({ json: { data: [{ index: 0, embedding: [1, 2] }] } }) });
  const down = await startFake({ "POST /v1/embeddings": () => ({ status: 500, json: {} }) });
  t.after(async () => { await wrong.close(); await down.close(); });
  await assert.rejects(requestCanary({ baseUrl: wrong.url, profile }), /dimension-mismatch/);
  await assert.rejects(requestCanary({ baseUrl: down.url, profile }), /HTTP 500/);
});

test("CLI: prints one JSON line to stdout, reads the key only from the named variable, exits 1 on bad use", async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const dir = makeTempDir("canary-");
  const file = join(dir, "profile.json");
  writeFileSync(file, JSON.stringify(PROFILE));
  const ok = await run(["--base-url", fake.url, "--profile-file", file, "--api-key-env", "CANARY_KEY"], { CANARY_KEY: "the-key" });
  assert.equal(ok.code, 0, ok.err);
  const parsed = JSON.parse(ok.out);
  assert.equal(parsed.vector.length, 4);
  assert.equal(fake.requests[0].auth, "Bearer the-key");
  assert.doesNotMatch(ok.out + ok.err, /the-key/);
  const forbidden = await run(["--base-url", fake.url, "--profile-file", file, "--api-key-env", "OPENAI_API_KEY"], { OPENAI_API_KEY: "sk-x" });
  assert.equal(forbidden.code, 1);
  assert.match(forbidden.err, /not allowed/);
  assert.equal(fake.requests.length, 1, "a gateway key is never sent");
  const empty = await run(["--base-url", fake.url, "--profile-file", file, "--api-key-env", "NOPE"]);
  assert.equal(empty.code, 1);
  const usage = await run(["--bogus"]);
  assert.equal(usage.code, 1);
  assert.match(usage.err, /usage:/);
});

test("N56-A-19 a name every object has is no option", async () => {
  const { code, err } = await run(["constructor", "x", "--base-url", "http://127.0.0.1:1", "--profile-file", "/missing"]);
  assert.equal(code, 1);
  assert.match(err, /unknown or incomplete argument: constructor/);
});
