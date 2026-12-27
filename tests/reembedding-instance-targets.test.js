/**
 * 7.27.0 (I3): re-embedding targets of the shared inference instance: list, resolve, config round trip, target provider.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { listReembeddingTargets, resolveReembeddingTarget } from "../lib/reembedding/targets.js";
import {
  createOpenClawEmbeddingSelectionMutator, embeddingFingerprintFromNormalizedConfig, instanceProfileIdForFingerprint, mergeEmbeddingSelection,
  redactedEmbeddingSecretRef,
} from "../lib/reembedding/runtime-config.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { normalizeEmbeddingConfig } from "../lib/providers/config-normalize.js";
import { fingerprintForProfile, normalizeProfile, profileFingerprintId } from "../lib/local-inference/profiles.js";
import { current, setCurrent } from "../lib/local-inference/registry.js";
import { createInstanceRuntime } from "../lib/local-inference/runtime.js";
import { PROFILE, SHA } from "./helpers/local-inference-fake.js";

const embeds = { profile: "emb-4", modelSha256: SHA };
const endpoint = { id: "gpu1", baseUrl: "https://gpu1.example.com", backend: "llama-server", model: "m", embedding: embeds, acknowledgeDataEgress: true };
const instanceFor = (uses = "gpu", extra = {}) => createInstanceRuntime({
  config: { uses: { embeddingTarget: uses }, embeddingProfiles: [PROFILE], endpoints: [endpoint], ...extra },
});
const LOCAL_BLOCK = { uses: { embeddingTarget: "gpu" }, embeddingProfiles: [PROFILE], endpoints: [endpoint] };

test("listReembeddingTargets without an instance is what it was; with one the profiles are added", () => {
  const plain = listReembeddingTargets();
  assert.ok(plain.targets.every(entry => entry.kind !== "instance"));
  assert.deepEqual(listReembeddingTargets({ instance: null }), plain);
  assert.deepEqual(listReembeddingTargets({ instance: instanceFor("off") }), plain, "uses.embeddingTarget off offers nothing");
  assert.deepEqual(listReembeddingTargets({ instance: {} }), plain, "something that is no instance offers nothing");
  const listed = listReembeddingTargets({ instance: instanceFor() });
  assert.equal(listed.space, "text");
  assert.equal(listed.targets.length, plain.targets.length + 1);
  const entry = listed.targets.at(-1);
  assert.deepEqual({ ...entry, warnings: undefined, serving: undefined }, {
    id: "instance-emb-4", kind: "instance", provider: "local-inference", model: "emb-model", dimensions: 4, backend: "llama-server",
    serving: undefined, current: false, warnings: undefined,
  });
  assert.deepEqual([...entry.serving], ["gpu1"]);
  assert.match(entry.warnings[0], /Vektorraum bleibt nur gültig/);
  assert.doesNotMatch(JSON.stringify(entry), /gpu1\.example|https?:/, "no address in the entry");
});

test("default catalog and named resolution follow the active runtime at call time", () => {
  const previous = current();
  try {
    setCurrent(instanceFor());
    assert.ok(listReembeddingTargets().targets.some(target => target.id === "instance-emb-4"));
    assert.equal(resolveReembeddingTarget({ profile: "instance-emb-4" }).kind, "instance");
    setCurrent(instanceFor("off"));
    assert.throws(() => resolveReembeddingTarget({ profile: "instance-emb-4" }), { code: "target_unknown" });
  } finally { setCurrent(previous); }
});

test("the active instance profile is flagged as current", () => {
  const profile = normalizeProfile(PROFILE);
  const listed = listReembeddingTargets({ instance: instanceFor(), activeFingerprint: fingerprintForProfile(profile) });
  assert.equal(listed.targets.at(-1).current, true);
  assert.ok(listed.targets.slice(0, -1).every(entry => entry.current === false));
});

test("resolveReembeddingTarget: instance-<profile> needs the instance, otherwise it is target_unknown", () => {
  assert.throws(() => resolveReembeddingTarget({ profile: "instance-emb-4" }), { code: "target_unknown" });
  assert.throws(() => resolveReembeddingTarget({ profile: "instance-emb-4" }, { instance: instanceFor("off") }), { code: "target_unknown" });
  assert.throws(() => resolveReembeddingTarget({ profile: "instance-nope" }, { instance: instanceFor() }), { code: "target_unknown" });
  const resolved = resolveReembeddingTarget({ profile: "instance-emb-4" }, { instance: instanceFor() });
  assert.equal(resolved.kind, "instance");
  assert.equal(resolved.label, "instance-emb-4");
  assert.equal(resolved.fingerprintId, profileFingerprintId(normalizeProfile(PROFILE)));
  assert.equal(resolved.target.fingerprint.provider, "local-inference");
  assert.equal("secretRef" in resolved.target, false);
  assert.match(resolved.warnings[0], /Hash und Dimension werden geprüft/);
  assert.doesNotMatch(JSON.stringify(resolved), /gpu1|https?:/);
  assert.equal(resolveReembeddingTarget({ profile: "instance-emb-4", dimensions: "4" }, { instance: instanceFor() }).kind, "instance");
  assert.throws(() => resolveReembeddingTarget({ profile: "instance-emb-4", dimensions: 8 }, { instance: instanceFor() }), { code: "target_dimensions_invalid" });
  assert.throws(() => resolveReembeddingTarget({ profile: "instance-emb-4", baseUrl: "https://x.example.com" }, { instance: instanceFor() }), { code: "target_ambiguous" });
  const noServer = resolveReembeddingTarget({ profile: "instance-emb-4" }, { instance: instanceFor("gpu", { endpoints: [] }) });
  assert.equal(noServer.warnings.length, 2, "a profile no endpoint serves is selectable but says so");
});

test("round trip: write the selection, read the block, same fingerprint; other options stay, no address is written", () => {
  const profile = normalizeProfile(PROFILE);
  const fingerprint = fingerprintForProfile(profile);
  const current = {
    provider: "openai", model: "text-embedding-3-small", dimensions: 1536, apiKeyEnv: "OPENAI_API_KEY", baseUrl: "https://api.example.com/v1",
    revision: "r1", normalization: "none", dtype: "float16", prefixScheme: "x", instruction: "i",
    requestTimeoutMs: 9000, routes: [{ agentId: "a" }], rrfK: 30, fallback: { model: "m2" }, local: { cacheDir: "/c" },
  };
  const merged = mergeEmbeddingSelection({ fingerprint }, current, { localInference: LOCAL_BLOCK });
  assert.deepEqual(merged, {
    requestTimeoutMs: 9000, routes: [{ agentId: "a" }], rrfK: 30, fallback: { model: "m2" }, local: { cacheDir: "/c" },
    provider: "local-inference", dimensions: 4, instance: { profile: "emb-4" },
  });
  for (const key of ["baseUrl", "model", "apiKey", "apiKeyEnv", "apiKeyRef", "revision", "normalization", "dtype", "prefixScheme", "instruction"]) {
    assert.equal(key in merged, false, key);
  }
  const back = embeddingFingerprintFromNormalizedConfig(normalizeEmbeddingConfig(merged, { localInference: LOCAL_BLOCK }));
  assert.equal(embeddingFingerprintId(back), embeddingFingerprintId(fingerprint));
  assert.equal(redactedEmbeddingSecretRef(normalizeEmbeddingConfig(merged, { localInference: LOCAL_BLOCK })), null);
});

test("round trip with a profile that has a revision of its own: the profile id comes from the profile list, not from the revision", () => {
  const withRevision = { ...PROFILE, id: "emb-rev", revision: "2026-12-gguf" };
  const block = { ...LOCAL_BLOCK, embeddingProfiles: [PROFILE, withRevision] };
  const fingerprint = fingerprintForProfile(normalizeProfile(withRevision));
  assert.equal(fingerprint.revision, "2026-12-gguf");
  const merged = mergeEmbeddingSelection({ fingerprint }, { provider: "openai", dimensions: 1536 }, { localInference: block });
  assert.deepEqual(merged.instance, { profile: "emb-rev" });
  const back = embeddingFingerprintFromNormalizedConfig(normalizeEmbeddingConfig(merged, { localInference: block }));
  assert.equal(embeddingFingerprintId(back), embeddingFingerprintId(fingerprint));
  assert.equal(instanceProfileIdForFingerprint(fingerprint, { localInference: block }), "emb-rev");
  assert.throws(() => instanceProfileIdForFingerprint(fingerprint, { localInference: LOCAL_BLOCK }), /profile of the target fingerprint is unknown/);
});

test("the reverse switch drops the instance reference and the profile's keys", () => {
  const profile = normalizeProfile(PROFILE);
  const local = mergeEmbeddingSelection({ fingerprint: fingerprintForProfile(profile) }, { provider: "openai", dimensions: 1536, requestTimeoutMs: 7000 }, { localInference: LOCAL_BLOCK });
  const remote = resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-small" }).target;
  const back = mergeEmbeddingSelection(remote, local);
  assert.equal("instance" in back, false);
  assert.equal(back.provider, "openai");
  assert.equal(back.model, "text-embedding-3-small");
  assert.equal(back.requestTimeoutMs, 7000);
  const toLocal = mergeEmbeddingSelection(resolveReembeddingTarget({ profile: "embeddinggemma-2-768" }).target, local);
  assert.equal("instance" in toLocal, false);
  assert.equal(toLocal.provider, "local-transformers");
});

test("the config mutator hands the file's localInference block to the merge", async () => {
  const profile = normalizeProfile(PROFILE);
  const draft = { plugins: { entries: { "memory-lancedb-namespaced": { config: { embedding: { provider: "openai", dimensions: 1536, requestTimeoutMs: 5000 }, localInference: LOCAL_BLOCK } } } } };
  const api = { runtime: { config: { mutateConfigFile: async ({ mutate }) => mutate(draft) } } };
  const fingerprint = fingerprintForProfile(profile);
  const selection = { fingerprint, fingerprintId: embeddingFingerprintId(fingerprint), generation: "gen-1" };
  await createOpenClawEmbeddingSelectionMutator({ api })(selection);
  const written = draft.plugins.entries["memory-lancedb-namespaced"].config;
  assert.deepEqual(written.embedding, { requestTimeoutMs: 5000, provider: "local-inference", dimensions: 4, instance: { profile: "emb-4" } });
  assert.deepEqual(written.localInference, LOCAL_BLOCK, "the instance block is not touched");
  assert.equal(written.reembedding.fingerprintId, selection.fingerprintId);
});

import { resolveReembeddingTarget as resolveForbiddenKeyTarget } from "../lib/reembedding/targets.js";
import { it as itForbiddenKey } from "node:test";
import assertForbiddenKey from "node:assert/strict";

itForbiddenKey("an own endpoint never takes a key name that belongs to another address", () => {
  for (const apiKeyEnv of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "COHERE_API_KEY", "TYPESAFE_API_KEY"]) {
    assertForbiddenKey.throws(
      () => resolveForbiddenKeyTarget({ provider: "openai-compatible", model: "m", dimensions: 3, baseUrl: "https://embed.example.org/v1", apiKeyEnv }),
      { code: "target_api_key_env_forbidden" },
      apiKeyEnv,
    );
  }
  const ok = resolveForbiddenKeyTarget({ provider: "openai-compatible", model: "m", dimensions: 3, baseUrl: "https://embed.example.org/v1", apiKeyEnv: "MY_EMBED_KEY" });
  assertForbiddenKey.equal(ok.kind, "endpoint");
});
