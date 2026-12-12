import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalizeLocalInferenceConfig, anyUseActive, USES } from "../lib/local-inference/config.js";
import { normalizeProfile, fingerprintForProfile, profileFingerprintId } from "../lib/local-inference/profiles.js";
import {
  withUse, withSlot, withLitert, withEndpoint, withEndpointMedia, withEndpointMediaEgress, withEndpointEgress, withProfile, withoutProfile,
} from "../lib/local-inference/settings.js";
import { renderInstanceLine } from "../lib/local-inference/view.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";
import { PROFILE, SHA } from "./helpers/local-inference-fake.js";

const norm = (raw, ctx) => normalizeLocalInferenceConfig(raw, ctx);
const MEDIA_PROFILE = { ...PROFILE, id: "media-768", dimensions: 8, media: { modalities: ["image", "audio"], preprocessing: { imageMaxEdgePx: 1024, audioSampleRate: 16000 } } };
const ep = (extra = {}) => ({ id: "gpu1", baseUrl: "https://gpu1.tailnet.ts.net:8443", ...extra });
const HOST_HASH = decisionHostHash("gpu1.tailnet.ts.net:8443");

test("off-parity: configs without the new keys normalise exactly as at 0ffa0d42 (golden from that commit)", () => {
  const golden = JSON.parse(readFileSync(new URL("./fixtures/media-config/local-inference-head-0ffa0d42.json", import.meta.url), "utf8"));
  for (const [name, { raw, ctx }] of Object.entries(golden.__cases)) {
    const result = norm(raw === "__undefined__" ? undefined : raw, ctx);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), golden[name], name);
  }
});

test("off-parity: the new keys are absent from every normalised object until they are configured", () => {
  const cfg = norm({ uses: { decision: "auto" }, embeddingProfiles: [PROFILE], endpoints: [ep()], local: { slots: { chat: { run: true } } } });
  assert.equal(Object.hasOwn(cfg.uses, "imageDescription"), false);
  assert.equal(Object.hasOwn(cfg.endpoints[0], "mediaEmbedding"), false);
  assert.equal(Object.hasOwn(cfg.endpoints[0], "description"), false);
  assert.equal(Object.hasOwn(cfg.local, "litert"), false);
  assert.deepEqual(Object.keys(cfg.local.slots).sort(), ["chat", "embedding"]);
  assert.equal(Object.hasOwn(cfg.embeddingProfiles[0], "media"), false);
});

test("uses: mediaEmbedding and imageDescription take every mode and count as an active purpose", () => {
  assert.ok(USES.includes("imageDescription"));
  for (const mode of ["off", "auto", "gpu", "local"]) {
    assert.equal(norm({ uses: { mediaEmbedding: mode, imageDescription: mode } }).uses.mediaEmbedding, mode);
    assert.equal(norm({ uses: { imageDescription: mode } }).uses.imageDescription, mode);
  }
  assert.equal(anyUseActive(norm({ uses: { imageDescription: "gpu" } })), true);
  assert.equal(anyUseActive(norm({ uses: { mediaEmbedding: "off", imageDescription: "off" } })), false);
  assert.throws(() => norm({ uses: { mediaEmbedding: "yes" } }), /uses\.mediaEmbedding/);
});

test("profile media block: modalities and fixed preprocessing, no effect on the text fingerprint", () => {
  const profile = normalizeProfile(MEDIA_PROFILE);
  assert.deepEqual([...profile.media.modalities], ["image", "audio"]);
  assert.deepEqual({ ...profile.media.preprocessing }, { audioSampleRate: 16000, imageMaxEdgePx: 1024 });
  assert.deepEqual([...normalizeProfile({ ...PROFILE, media: { modalities: ["audio", "image"] } }).media.modalities], ["image", "audio"]);
  const text = normalizeProfile(PROFILE);
  assert.equal(Object.hasOwn(text, "media"), false);
  assert.deepEqual(fingerprintForProfile(text), fingerprintForProfile(normalizeProfile({ ...PROFILE, media: undefined })));
  const bad = [
    [{ modalities: [] }, /modalities/], [{ modalities: ["video"] }, /modalities/], [{ modalities: ["image", "image"] }, /modalities/],
    [{ modalities: ["image"], extra: 1 }, /unknown key extra/], [{ modalities: ["image"], preprocessing: { gamma: 1 } }, /unknown preprocessing key gamma/],
    [{ modalities: ["image"], preprocessing: { imageMaxEdgePx: 10 } }, /imageMaxEdgePx/], [{ modalities: ["audio"], preprocessing: { audioFormat: "mp3" } }, /audioFormat/],
    [{ modalities: ["audio"], preprocessing: { audioChannels: 3 } }, /audioChannels/], "text",
  ];
  for (const media of bad) assert.throws(() => normalizeProfile({ ...PROFILE, media: Array.isArray(media) ? media[0] : media }), Array.isArray(media) ? media[1] : /media/);
  assert.equal(typeof profileFingerprintId(profile), "string");
});

test("endpoints[].mediaEmbedding: needs a media profile, own acknowledgement fields, subset of modalities", () => {
  const cfg = norm({ embeddingProfiles: [MEDIA_PROFILE], endpoints: [ep({ backend: "litert-lm", mediaEmbedding: { profile: "media-768" } })] });
  assert.deepEqual(JSON.parse(JSON.stringify(cfg.endpoints[0].mediaEmbedding)), {
    enabled: true, profile: "media-768", model: "emb-model", modalities: ["image", "audio"], acknowledgeMediaEgress: false, acknowledgedMediaHostHash: "",
  });
  const acked = norm({ embeddingProfiles: [MEDIA_PROFILE], endpoints: [ep({ mediaEmbedding: { profile: "media-768", model: "other-m", modalities: ["audio"], acknowledgeMediaEgress: true, acknowledgedMediaHostHash: HOST_HASH } })] });
  assert.equal(acked.endpoints[0].mediaEmbedding.acknowledgedMediaHostHash, HOST_HASH);
  assert.deepEqual([...acked.endpoints[0].mediaEmbedding.modalities], ["audio"]);
  assert.equal(acked.endpoints[0].mediaEmbedding.model, "other-m");
  assert.equal(acked.endpoints[0].acknowledgeDataEgress, false, "a media acknowledgement is not a text acknowledgement");
  const audioOnly = { ...MEDIA_PROFILE, id: "audio-8", media: { modalities: ["audio"] } };
  const bad = [
    [{ profile: "nope" }, /mediaEmbedding\.profile names no embedding profile/],
    [{ profile: "emb-4" }, /mediaEmbedding\.profile names a profile without a media block/],
    [{}, /mediaEmbedding\.profile/],
    [{ profile: "media-768", surprise: 1 }, /unknown key surprise/],
    [{ profile: "audio-8", modalities: ["image"] }, /subset of the profile's media modalities/],
    [{ profile: "media-768", modalities: [] }, /mediaEmbedding\.modalities/],
    [{ profile: "media-768", acknowledgedMediaHostHash: "abc" }, /acknowledgedMediaHostHash must be 64 hex/],
    [{ profile: "media-768", acknowledgeMediaEgress: "yes" }, /acknowledgeMediaEgress must be a boolean/],
    [{ profile: "media-768", model: "bad model" }, /mediaEmbedding\.model/],
  ];
  for (const [value, pattern] of bad) assert.throws(() => norm({ embeddingProfiles: [PROFILE, MEDIA_PROFILE, audioOnly], endpoints: [ep({ mediaEmbedding: value })] }), pattern, JSON.stringify(value));
  assert.throws(() => norm({ embeddingProfiles: [MEDIA_PROFILE], endpoints: [ep({ mediaEmbedding: "x" })] }), /mediaEmbedding must be an object/);
});

test("endpoints[].description: own acknowledgement per host hash", () => {
  const cfg = norm({ endpoints: [ep({ description: {} })] });
  assert.deepEqual(JSON.parse(JSON.stringify(cfg.endpoints[0].description)), { enabled: true, model: "", acknowledgeDescriptionEgress: false, acknowledgedDescriptionHostHash: "" });
  const acked = norm({ endpoints: [ep({ description: { model: "gemma-4", acknowledgeDescriptionEgress: true, acknowledgedDescriptionHostHash: HOST_HASH } })] });
  assert.equal(acked.endpoints[0].description.acknowledgedDescriptionHostHash, HOST_HASH);
  assert.equal(acked.endpoints[0].description.model, "gemma-4");
  for (const [value, pattern] of [[{ nope: 1 }, /unknown key nope/], [{ acknowledgedDescriptionHostHash: "zz" }, /64 hex/], [{ model: "a b" }, /description\.model/], ["x", /must be an object/]]) {
    assert.throws(() => norm({ endpoints: [ep({ description: value })] }), pattern);
  }
});

test("local: media and vision slots, litert block, litert-lm backend label", () => {
  const cfg = norm({ local: { backend: "litert-lm", slots: { media: { model: "embeddinggemma-2-740m", run: true }, vision: { model: "gemma-4-e2b", mmproj: "gemma-4-e2b-mmproj", run: false } },
    litert: { python: "/usr/bin/python3.12", wheelDir: "/srv/wheels", cpuList: "8-11" } } });
  assert.equal(cfg.local.backend, "litert-lm");
  assert.deepEqual(JSON.parse(JSON.stringify(cfg.local.slots.media)), { model: "embeddinggemma-2-740m", run: true });
  assert.deepEqual(JSON.parse(JSON.stringify(cfg.local.slots.vision)), { model: "gemma-4-e2b", mmproj: "gemma-4-e2b-mmproj", run: false });
  assert.deepEqual({ ...cfg.local.litert }, { python: "/usr/bin/python3.12", wheelDir: "/srv/wheels", cpuList: "8-11" });
  const empty = norm({ local: { slots: { media: {}, vision: {} }, litert: {} } });
  assert.deepEqual({ ...empty.local.slots.media }, { model: null, run: false });
  assert.deepEqual({ ...empty.local.slots.vision }, { model: null, mmproj: null, run: false });
  assert.deepEqual({ ...empty.local.litert }, { python: null, wheelDir: null, cpuList: null }, "cpuList is optional (decision O-8)");
  assert.ok(Object.isFrozen(cfg.local.litert) && Object.isFrozen(cfg.local.slots.media));
  const bad = [
    [{ backend: "vllm" }, /local\.backend/], [{ slots: { speech: {} } }, /local\.slots unknown key speech/],
    [{ slots: { media: { run: true } } }, /local\.slots\.media\.run needs a model/], [{ slots: { vision: { run: true, mmproj: "x" } } }, /local\.slots\.vision\.run needs a model/],
    [{ slots: { media: { extra: 1 } } }, /local\.slots\.media unknown key extra/], [{ slots: { vision: { model: "a b" } } }, /vision\.model/],
    [{ slots: { media: "x" } }, /local\.slots\.media must be an object/],
    [{ litert: { venv: "/x" } }, /local\.litert unknown key venv/], [{ litert: { python: "python3.12" } }, /local\.litert\.python must be an absolute path/],
    [{ litert: { python: "/usr/../bin/python" } }, /local\.litert\.python/], [{ litert: { wheelDir: "relative/dir" } }, /local\.litert\.wheelDir/],
    [{ litert: { cpuList: "11-8" } }, /cpuList must be a CPU list/], [{ litert: { cpuList: "a" } }, /cpuList/], [{ litert: { cpuList: "1,,2" } }, /cpuList/], [{ litert: { cpuList: 3 } }, /cpuList/],
    [{ litert: "x" }, /local\.litert must be an object/],
  ];
  for (const [value, pattern] of bad) assert.throws(() => norm({ local: value }), pattern, JSON.stringify(value));
  for (const ok of ["0", "8-11", "0,2,4-5"]) assert.equal(norm({ local: { litert: { cpuList: ok } } }).local.litert.cpuList, ok);
});

test("schema: every new key is declared, with enums opened and defaults off", () => {
  const schema = JSON.parse(readFileSync(new URL("../engine/config/engine-config.schema.json", import.meta.url), "utf8")).properties.localInference.properties;
  assert.deepEqual(schema.uses.properties.imageDescription.enum, ["off", "auto", "gpu", "local"]);
  assert.equal(Object.hasOwn(schema.uses.properties.imageDescription, "default"), false, "a new default would be materialised into every effective config");
  assert.equal(schema.uses.properties.mediaEmbedding.default, "off");
  const endpoint = schema.endpoints.items.properties;
  assert.deepEqual(Object.keys(endpoint.mediaEmbedding.properties).sort(), ["acknowledgeMediaEgress", "acknowledgedMediaHostHash", "enabled", "modalities", "model", "profile"]);
  assert.deepEqual(Object.keys(endpoint.description.properties).sort(), ["acknowledgeDescriptionEgress", "acknowledgedDescriptionHostHash", "enabled", "model"]);
  assert.deepEqual(Object.keys(schema.embeddingProfiles.items.properties.media.properties).sort(), ["canary", "modalities", "preprocessing"]);
  assert.deepEqual(Object.keys(schema.embeddingProfiles.items.properties.media.properties.preprocessing.properties).sort(),
    ["audioChannels", "audioFormat", "audioSampleRate", "imageFormat", "imageMaxEdgePx"]);
  assert.deepEqual(Object.keys(schema.local.properties.slots.properties).sort(), ["chat", "embedding", "media", "vision"]);
  assert.deepEqual(Object.keys(schema.local.properties.slots.properties.media.properties).sort(), ["model", "run"]);
  assert.deepEqual(Object.keys(schema.local.properties.slots.properties.vision.properties).sort(), ["mmproj", "model", "run"]);
  assert.deepEqual(Object.keys(schema.local.properties.litert.properties).sort(), ["cpuList", "python", "wheelDir"]);
  assert.deepEqual(schema.local.properties.backend.enum, ["llama-server", "litert-lm"]);
  const walk = (node, path, out) => {
    if (node && typeof node === "object") {
      if (Object.hasOwn(node, "default")) out.push(path);
      for (const [key, child] of Object.entries(node)) walk(child, `${path}.${key}`, out);
    }
    return out;
  };
  const found = [
    ...walk(endpoint.mediaEmbedding, "mediaEmbedding", []), ...walk(endpoint.description, "description", []),
    ...walk(schema.embeddingProfiles.items.properties.media, "profile.media", []), ...walk(schema.local.properties.slots.properties.media, "slots.media", []),
    ...walk(schema.local.properties.slots.properties.vision, "slots.vision", []), ...walk(schema.local.properties.litert, "litert", []),
  ];
  assert.deepEqual(found, [], "no default in the new nodes: the config contract materialises defaults into the effective config");
});

test("settings: uses, slots, litert and the media blocks are plain admin edits that pass the full normaliser", () => {
  assert.equal(withUse(undefined, "mediaEmbedding", "gpu").next.uses.mediaEmbedding, "gpu");
  assert.equal(withUse(undefined, "imageDescription", "local").next.uses.imageDescription, "local");
  assert.equal(withUse(undefined, "imageDescription", "yes").reason, "denied_value");

  const media = withSlot(undefined, "media", { model: "embeddinggemma-2-740m", run: true });
  assert.equal(media.ok, true);
  assert.deepEqual(media.next.local.slots.media, { model: "embeddinggemma-2-740m", run: true });
  assert.equal(withSlot(undefined, "media", { run: true }).reason, "denied_value", "a slot cannot run without a model");
  const vision = withSlot(media.next, "vision", { model: "gemma-4-e2b", mmproj: "mm", run: true });
  assert.deepEqual(vision.next.local.slots.vision, { model: "gemma-4-e2b", mmproj: "mm", run: true });
  assert.deepEqual(withSlot(vision.next, "vision", { run: false, mmproj: null }).next.local.slots.vision, { model: "gemma-4-e2b", run: false });
  assert.deepEqual(withSlot(vision.next, "media", { run: false, model: null }).next.local.slots.media, { run: false });
  assert.equal(withSlot(undefined, "speech", { run: true }).reason, "denied_value");
  assert.equal(withSlot({ local: { slots: { chat: { model: "d1-2b" } } } }, "chat", { model: null }).next.local.slots.chat.model, undefined, "null resets chat to its default");

  const litert = withLitert(undefined, { python: "/usr/bin/python3.12", cpuList: "8-11" });
  assert.deepEqual(litert.next.local.litert, { python: "/usr/bin/python3.12", cpuList: "8-11" });
  assert.deepEqual(withLitert(litert.next, { cpuList: null }).next.local.litert, { python: "/usr/bin/python3.12" });
  assert.equal(withLitert(undefined, { python: "python3" }).reason, "denied_value");
  const input = { local: { slots: { media: { model: "m" } } } };
  withSlot(input, "media", { run: false });
  assert.deepEqual(input, { local: { slots: { media: { model: "m" } } } }, "the input is never changed");
});

test("settings: the media acknowledgements are separate from the text acknowledgement and bound to the host hash", () => {
  const profile = withProfile(undefined, MEDIA_PROFILE).next;
  const added = withEndpoint(profile, ep({ baseUrl: "https://gpu1.tailnet.ts.net:8443", id: "gpu1" }), { acknowledgeEgress: true });
  assert.equal(added.ok, true);
  assert.equal(withEndpointMedia(added.next, "nope", "mediaEmbedding", { profile: "media-768" }).reason, "endpoint_unknown");
  assert.equal(withEndpointMedia(added.next, "gpu1", "bogus", {}).reason, "denied_value");
  assert.equal(withEndpointMedia(added.next, "gpu1", "mediaEmbedding", { profile: "emb-4" }).reason, "denied_value");
  const set = withEndpointMedia(added.next, "gpu1", "mediaEmbedding", { profile: "media-768", acknowledgeMediaEgress: true, acknowledgedMediaHostHash: SHA });
  assert.equal(set.ok, true);
  assert.deepEqual(set.next.endpoints[0].mediaEmbedding, { profile: "media-768" }, "a pre-filled acknowledgement of a new value is dropped");
  assert.equal(set.next.endpoints[0].acknowledgeDataEgress, true, "the text acknowledgement stays");

  const ack = withEndpointMediaEgress(set.next, "gpu1", "mediaEmbedding", true);
  assert.equal(ack.ok, true);
  assert.equal(ack.next.endpoints[0].mediaEmbedding.acknowledgeMediaEgress, true);
  assert.equal(ack.next.endpoints[0].mediaEmbedding.acknowledgedMediaHostHash, HOST_HASH);
  assert.equal(ack.hostHash, HOST_HASH);
  const revoked = withEndpointMediaEgress(ack.next, "gpu1", "mediaEmbedding", false);
  assert.deepEqual(revoked.next.endpoints[0].mediaEmbedding, { profile: "media-768" });
  assert.equal(revoked.next.endpoints[0].acknowledgeDataEgress, true, "revoking media never touches the text acknowledgement");

  const textRevoked = withEndpointEgress(ack.next, "gpu1", false);
  assert.equal(textRevoked.next.endpoints[0].mediaEmbedding.acknowledgeMediaEgress, true, "revoking text never touches the media acknowledgement");

  assert.equal(withEndpointMediaEgress(set.next, "gpu1", "description", true).reason, "denied_value", "no description block yet");
  const described = withEndpointMedia(set.next, "gpu1", "description", { model: "gemma-4" });
  const descAck = withEndpointMediaEgress(described.next, "gpu1", "description", true);
  assert.equal(descAck.next.endpoints[0].description.acknowledgedDescriptionHostHash, HOST_HASH);
  assert.equal(descAck.next.endpoints[0].mediaEmbedding.acknowledgeMediaEgress, undefined, "the description acknowledgement is not a media acknowledgement");
  assert.equal(withEndpointMedia(descAck.next, "gpu1", "description", null).next.endpoints[0].description, undefined);
  assert.equal(withEndpointMediaEgress(undefined, "gpu1", "mediaEmbedding", true).reason, "endpoint_unknown");

  // A profile still used by an endpoint's media block cannot be removed.
  assert.equal(withoutProfile(set.next, "media-768").reason, "instance_in_use");
});

test("view: the state line shows the media purposes only once they are on", () => {
  const snapshot = (uses) => ({ configured: true, valid: true, writable: true, slots: {}, instance: { configured: true, uses: { decision: "off", embeddingTarget: "off", mediaEmbedding: "off", ...uses }, endpoints: [], local: [], profiles: [], chosen: {} } });
  const before = renderInstanceLine(snapshot({}), "de");
  assert.equal(before, "Lokale Instanz: Entscheidungen aus, Embedding-Ziel aus. Endpunkte 0/0 gesund.");
  assert.equal(renderInstanceLine(snapshot({ mediaEmbedding: "off", imageDescription: "off" }), "de"), before);
  assert.match(renderInstanceLine(snapshot({ mediaEmbedding: "gpu" }), "de"), /Medien-Embedding GPU-Host/);
  assert.match(renderInstanceLine(snapshot({ imageDescription: "local" }), "en"), /Image description local/);
});
