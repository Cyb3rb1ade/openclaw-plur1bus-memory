import { test } from "node:test";
import assert from "node:assert/strict";
import {
  updateEndpoint, withEndpoint, withEndpointEgress, withLocal, withProfile, withSlot, withUse, withoutEndpoint, withoutProfile,
} from "../lib/local-inference/settings.js";
import { normalizeLocalInferenceConfig } from "../lib/local-inference/config.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";
import { PROFILE, SHA } from "./helpers/local-inference-fake.js";

const HOST = "gpu1.tailnet.ts.net:8443";
const add = (current, extra = {}, options) => withEndpoint(current, { id: "gpu1", baseUrl: `https://${HOST}/v1`, ...extra }, options);

test("add binds the acknowledgement to the new host and validates the whole block", () => {
  const frozen = Object.freeze({ endpoints: Object.freeze([]) });
  const result = add(frozen, { apiKeyEnv: "GPU1_KEY", model: "gemma" }, { acknowledgeEgress: true });
  assert.equal(result.ok, true);
  assert.equal(result.host, HOST);
  assert.equal(result.hostHash, decisionHostHash(HOST));
  assert.deepEqual(result.next.endpoints[0], { id: "gpu1", baseUrl: `https://${HOST}`, model: "gemma", apiKeyEnv: "GPU1_KEY", acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash(HOST) });
  assert.equal(normalizeLocalInferenceConfig(result.next).endpoints[0].id, "gpu1");
  assert.equal(add(undefined).next.endpoints[0].acknowledgeDataEgress, undefined, "no acknowledgement unless requested");
});

test("add refuses duplicates, reserved ids, bad addresses and keys", () => {
  const first = add(undefined).next;
  assert.deepEqual(add(first), { ok: false, reason: "endpoint_exists" });
  assert.deepEqual(add(undefined, { id: "local" }), { ok: false, reason: "reserved" });
  assert.equal(add(undefined, { id: "Bad" }).reason, "denied_value");
  assert.equal(withEndpoint(undefined, { id: "x", baseUrl: "http://example.com" }).reason, "http-public");
  assert.equal(add(undefined, { apiKeyEnv: "OPENAI_API_KEY" }).reason, "forbidden-key-env");
  assert.equal(add(undefined, { embeddingProfile: "missing", modelSha256: SHA }).reason, "denied_value");
  let block;
  for (let i = 0; i < 8; i += 1) block = withEndpoint(block, { id: `e${i}`, baseUrl: `https://h${i}.example` }).next;
  assert.equal(withEndpoint(block, { id: "e9", baseUrl: "https://h9.example" }).reason, "denied_value");
});

test("add with an embedding profile needs the profile and its hash", () => {
  const withProfileBlock = withProfile(undefined, PROFILE).next;
  const ok = add(withProfileBlock, { embeddingProfile: "emb-4", modelSha256: SHA });
  assert.equal(ok.ok, true);
  assert.equal(ok.next.endpoints[0].embedding.profile, "emb-4");
  assert.equal(add(withProfileBlock, { embeddingProfile: "emb-4", modelSha256: "b".repeat(64) }).reason, "denied_value");
});

test("update changes fields but never the address and drops the old key source", () => {
  const base = add(undefined, { apiKeyEnv: "OLD_KEY" }, { acknowledgeEgress: true }).next;
  const next = updateEndpoint(base, "gpu1", { label: "GPU", priority: 5, enabled: false, timeoutMs: 1000, maxConcurrent: 3, key: { apiKeyRef: "plur1bus/gpu1" } });
  assert.equal(next.ok, true);
  const e = next.next.endpoints[0];
  assert.deepEqual({ label: e.label, priority: e.priority, enabled: e.enabled, timeoutMs: e.timeoutMs, maxConcurrent: e.maxConcurrent, apiKeyRef: e.apiKeyRef, apiKeyEnv: e.apiKeyEnv },
    { label: "GPU", priority: 5, enabled: false, timeoutMs: 1000, maxConcurrent: 3, apiKeyRef: "plur1bus/gpu1", apiKeyEnv: undefined });
  assert.equal(e.baseUrl, `https://${HOST}`);
  assert.equal(e.acknowledgedHostHash, decisionHostHash(HOST), "the acknowledgement stays bound to the same host");
  assert.equal(updateEndpoint(base, "gpu1", { key: null }).next.endpoints[0].apiKeyEnv, undefined);
  assert.equal(updateEndpoint(base, "gpu1", { key: { apiKeyEnv: "TYPESAFE_API_KEY" } }).reason, "forbidden-key-env");
  assert.equal(updateEndpoint(base, "gpu1", { key: {} }).reason, "denied_value");
  assert.equal(updateEndpoint(base, "gpu1", { priority: 5000 }).reason, "denied_value");
  assert.equal(updateEndpoint(base, "nope", {}).reason, "endpoint_unknown");
});

test("egress acknowledge and revoke; remove", () => {
  const base = add(undefined).next;
  const on = withEndpointEgress(base, "gpu1", true);
  assert.equal(on.next.endpoints[0].acknowledgedHostHash, decisionHostHash(HOST));
  const off = withEndpointEgress(on.next, "gpu1", false);
  assert.equal(off.next.endpoints[0].acknowledgeDataEgress, undefined);
  assert.equal(withEndpointEgress(base, "x", true).reason, "endpoint_unknown");
  assert.equal(withoutEndpoint(on.next, "gpu1").next.endpoints.length, 0);
  assert.equal(withoutEndpoint(on.next, "x").reason, "endpoint_unknown");
});

test("profiles: add, duplicate, remove while in use", () => {
  const one = withProfile(undefined, PROFILE);
  assert.equal(one.ok, true);
  assert.equal(withProfile(one.next, PROFILE).reason, "profile_exists");
  assert.equal(withProfile(undefined, { ...PROFILE, artifactSha256: "nope" }).reason, "denied_value");
  assert.equal(withoutProfile(one.next, "x").reason, "profile_unknown");
  assert.equal(withoutProfile(one.next, "emb-4").ok, true);
  assert.equal(withoutProfile(one.next, "emb-4", { embeddingInstanceProfile: "emb-4" }).reason, "instance_in_use");
  const served = add(one.next, { embeddingProfile: "emb-4", modelSha256: SHA }).next;
  assert.equal(withoutProfile(served, "emb-4").reason, "instance_in_use");
  const slot = withSlot(one.next, "embedding", { profile: "emb-4" }).next;
  assert.equal(withoutProfile(slot, "emb-4").reason, "instance_in_use");
});

test("uses: the media purposes are open, embeddingTarget cannot go off for the instance provider", () => {
  assert.equal(withUse(undefined, "decision", "auto").next.uses.decision, "auto");
  assert.equal(withUse(undefined, "mediaEmbedding", "auto").next.uses.mediaEmbedding, "auto");
  assert.equal(withUse(undefined, "imageDescription", "gpu").next.uses.imageDescription, "gpu");
  assert.equal(withUse(undefined, "mediaEmbedding", "off").ok, true);
  assert.equal(withUse(undefined, "decision", "host").reason, "denied_value");
  assert.equal(withUse(undefined, "bogus", "off").reason, "denied_value");
  assert.equal(withUse({ uses: { embeddingTarget: "gpu" } }, "embeddingTarget", "off", { embeddingProvider: "local-inference" }).reason, "instance_in_use");
  assert.equal(withUse({ uses: { embeddingTarget: "gpu" } }, "embeddingTarget", "off", { embeddingProvider: "openai" }).ok, true);
});

test("local settings and slot state are edited without touching the rest", () => {
  const base = { uses: { decision: "gpu" }, local: { threads: 3, slots: { chat: { model: "d1-2b", run: false } } } };
  assert.equal(withLocal(base, { threads: 6 }).next.local.threads, 6);
  assert.equal(withLocal(base, { threads: null }).next.local.threads, undefined);
  assert.equal(withLocal(base, { wire: "chat" }).next.decision.wire, "chat");
  assert.equal(withLocal(base, { wire: "x" }).reason, "denied_value");
  assert.equal(withLocal(base, { threads: 0 }).reason, "denied_value");
  const started = withSlot(base, "chat", { run: true });
  assert.equal(started.next.local.slots.chat.run, true);
  assert.equal(started.next.local.slots.chat.model, "d1-2b");
  assert.equal(started.next.uses.decision, "gpu");
  assert.equal(withSlot(base, "gpu", { run: true }).reason, "denied_value");
  assert.equal(withSlot(base, "embedding", { run: true }).reason, "denied_value", "no profile");
  assert.equal(base.local.slots.chat.run, false, "the input is never mutated");
});
