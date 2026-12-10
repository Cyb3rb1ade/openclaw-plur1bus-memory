/**
 * The media card of the Control UI (renderMediaCard): describe switch with its hourly limit, slot and canary state,
 * and the LiteRT warning only for a litert-lm embedding endpoint. Everything is injected.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMediaCard } from "../dist/control-ui/jev-key/views.js";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { createFakeDom } from "./helpers/native-spa-harness.js";

const RAW = (over = {}) => ({
  configured: true, enabled: true, restartRequired: false,
  config: { modalities: { image: true, audio: false }, capture: { mode: "shadow", chatKinds: { direct: true, group: false } }, recall: { mode: "off" },
    describe: { enabled: false, maxPerHour: null }, transcode: { ffmpeg: false }, limits: { missing: [] } },
  worker: { counters: {} }, ffmpeg: { enabled: false, available: false }, queued: {},
  instance: {
    uses: { mediaEmbedding: "gpu", imageDescription: "off" },
    endpoints: [
      { id: "gpu1", host: "gpu.example", backend: "litert-lm", state: "healthy", media: { embedding: { egress: { acknowledged: false }, capabilities: { image: { ok: true, verified: "canary" }, audio: { ok: false } } }, description: null } },
      { id: "desc1", host: "desc.example", backend: "llama-server", state: "healthy", media: { embedding: null, description: { egress: { acknowledged: false }, capabilities: { ok: true } } } },
    ],
    slots: [{ slot: "media", state: "healthy", slotState: "running", model: "m" }],
  },
  ...over,
});

function mount(raw) {
  const { doc } = createFakeDom();
  const { t } = createTranslator("de");
  const calls = [];
  const confirms = [];
  const card = renderMediaCard(doc, {
    state: { media: { data: raw } }, t, canAdminAll: true, busyKeys: new Set(),
    runMedia: (key, method, request) => { calls.push({ key, method, request }); },
    confirmAction: (options) => { confirms.push(options); },
  });
  return { card, calls, confirms };
}
const button = (card, label) => [...card.querySelectorAll("button")].find((b) => b.textContent.includes(label));

test("the describe switch sends the hourly limit; without a valid number nothing is sent", () => {
  const { card, calls } = mount(RAW());
  const input = card.querySelector('[data-media-describe-limit="true"]');
  assert.ok(input);
  button(card, "Bildbeschreibung umschalten").click();
  assert.equal(calls.length, 0, "no limit, no request");
  input.value = "12";
  button(card, "Bildbeschreibung umschalten").click();
  assert.deepEqual(calls[0].request, { operation: "describe", on: true, maxPerHour: 12 });
  const on = mount(RAW({ config: { ...RAW().config, describe: { enabled: true, maxPerHour: 5 } } }));
  button(on.card, "Bildbeschreibung umschalten").click();
  assert.deepEqual(on.calls[0].request, { operation: "describe", on: false });
});

test("the card shows purposes, local slots and the canary state of each endpoint", () => {
  const { card } = mount(RAW());
  assert.match(card.querySelector('[data-media-uses="true"]').textContent, /Embedding: gpu/);
  assert.match(card.querySelector('[data-media-slots="true"]').textContent, /media: running/);
  const caps = card.querySelector('[data-media-capabilities="true"]').textContent;
  assert.match(caps, /gpu1: image canary, audio —/);
  assert.match(caps, /desc1: .*Beschreibung ok/);
});

test("the LiteRT warning belongs to the egress dialog of a litert-lm embedding endpoint only", () => {
  const { card, confirms } = mount(RAW());
  const buttons = [...card.querySelectorAll("button")].filter((b) => b.textContent.includes("Egress bestätigen"));
  assert.equal(buttons.length, 2);
  buttons[0].click();
  buttons[1].click();
  assert.match(confirms[0].body, /LiteRT-LM hat keine Authentifizierung/);
  assert.doesNotMatch(confirms[1].body, /LiteRT-LM hat keine Authentifizierung/);
});
