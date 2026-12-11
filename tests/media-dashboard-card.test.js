/**
 * 7.27.0: the "Medienraum" card of the native Control UI. Every action sends exactly the fields the server accepts (checked
 * against the server validators), dangerous ones sit behind a dialog, readers get no buttons and nothing but counters is shown.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { mediaFfmpegPath, mediaLimitsPayload, mediaPositiveInt, mediaResultSummary, renderMediaCard } from "../dist/control-ui/jev-key/views.js";
import { validateMediaRequest } from "../adapter/openclaw/register-media-api.js";
import { validateInstanceRequest } from "../adapter/openclaw/register-local-inference.js";
import { createFakeDom } from "./helpers/native-spa-harness.js";

const SECRET_PATH = "/home/secret/holiday.png";
const SECRET_TEXT = "transcript secret text";

function status(over = {}) {
  return {
    ok: true, configured: true, enabled: true, restartRequired: false,
    config: {
      modalities: { image: true, audio: false }, capture: { mode: "shadow", chatKinds: { direct: true, group: false }, sinceMs: 0 },
      recall: { mode: "off" }, describe: { enabled: false, maxPerHour: 0 }, transcode: { ffmpeg: false },
      storage: { retentionDays: 45, archiveRetentionDays: 30, snapshot: "keep" },
      limits: { maxFileBytes: 1000, maxAudioSeconds: 60, maxImagePixels: 0, maxBlobBytes: 0, maxStoreBytes: 0, missing: ["maxImagePixels", "maxBlobBytes", "maxStoreBytes"] },
      ...over.config,
    },
    worker: { running: true, capture: "shadow", counters: { embedded: 3, rejected: 2, deferred: 1, blobMissing: 4, failed: 5, dropped: 6, [SECRET_PATH]: 9 }, agents: [] },
    shadow: { main: { wouldQueue: 7, [SECRET_PATH]: 1 }, bernd: { wouldQueue: 2, [SECRET_TEXT]: 3 } },
    ffmpeg: { enabled: false, available: true, source: SECRET_PATH },
    instance: {
      uses: { mediaEmbedding: "auto", imageDescription: "off" },
      endpoints: [{
        id: "gpu1", host: "gpu1.example.ts.net:8443", backend: "litert-lm", state: "healthy", description: SECRET_TEXT,
        media: {
          embedding: { enabled: true, profile: "p-media", modalities: ["image", "audio"], egress: { required: true, acknowledged: true }, capabilities: { image: { ok: true, verified: "canary" }, audio: { ok: true, verified: "declared+probed" } } },
          description: { enabled: true, egress: { required: true, acknowledged: false }, capabilities: null },
        },
      }],
      slots: [{ slot: "media", state: "ready", slotState: "x", model: SECRET_PATH }],
    },
    queued: { main: 5, bernd: 0, [SECRET_PATH]: 1 },
    ...over.top,
  };
}

function setup({ admin = true, data = status(), busy = [], draft = {}, last = null } = {}) {
  const { doc } = createFakeDom();
  const { t } = createTranslator("de");
  const calls = [];
  const dialogs = [];
  const state = { media: data === null ? null : { data, error: null }, mediaDraft: { ...draft }, mediaLast: last };
  const ctx = {
    state, t, canAdminAll: admin, busyKeys: new Set(busy),
    setState: (patch) => { Object.assign(state, patch); },
    runMedia: async (key, method, request) => { calls.push({ key, method, request }); return { ok: true, code: "enabled" }; },
    confirmAction: (dialog) => { dialogs.push(dialog); },
  };
  const node = renderMediaCard(doc, ctx);
  const rerender = () => renderMediaCard(doc, ctx);
  return { node, calls, dialogs, state, ctx, rerender, t };
}
const action = (node, key) => node.querySelector(`[data-media-action="${key}"]`);
const field = (node, key) => node.querySelector(`[data-media-field="${key}"]`);
const type = (node, key, value) => field(node, key).dispatchEvent({ type: "input", target: { value } });
const everyRequestValid = (calls) => {
  for (const { method, request } of calls) {
    if (method === "plur1bus.media.admin") validateMediaRequest(request);
    else validateInstanceRequest(request);
  }
};

test("readers see counters but no buttons or fields; nothing without a configuration", () => {
  assert.equal(setup({ admin: false, data: null }).node, null);
  assert.equal(setup({ admin: false, data: { ok: true, configured: false } }).node, null);
  const { node } = setup({ admin: false });
  assert.ok(node);
  assert.equal(node.querySelectorAll("button").length, 0);
  assert.equal(node.querySelectorAll("input").length, 0);
  assert.match(node.textContent, /wouldQueue 9/);
  assert.match(node.textContent, /3 \/ 2 \/ 1/);
});

test("administrators: loading, error and the unconfigured start", () => {
  assert.match(setup({ data: null }).node.textContent, /geladen/);
  const { node, calls } = setup({ data: { ok: true, configured: false, enabled: false } });
  assert.ok(node.querySelector("[data-media-empty]"));
  action(node, "enable").click();
  assert.deepEqual(calls.map((c) => c.request), [{ operation: "enable", mode: "shadow" }]);
  everyRequestValid(calls);
});

test("no paths, texts or foreign keys appear in the DOM", () => {
  const { node } = setup({ last: { ok: true, code: "enabled", text: "Gespeichert." } });
  for (const secret of [SECRET_PATH, SECRET_TEXT, "holiday", "transcript"]) assert.equal(node.textContent.includes(secret), false, secret);
  assert.match(node.textContent, /main 5/);
  assert.match(node.querySelector("[data-media-result]").textContent, /Gespeichert/);
});

test("modality and chat kind switches send one field each; group and off go through a dialog", async () => {
  const { node, calls, dialogs } = setup();
  action(node, "modality-audio").click();
  assert.deepEqual(calls.at(-1).request, { operation: "enable", modality: "audio" });
  assert.equal(dialogs.length, 0);
  action(node, "modality-image").click();
  assert.equal(calls.length, 1);
  assert.equal(dialogs.at(-1).danger, true);
  await dialogs.at(-1).onConfirm();
  assert.deepEqual(calls.at(-1).request, { operation: "disable", modality: "image" });
  action(node, "chat-group").click();
  assert.equal(calls.length, 2);
  assert.match(dialogs.at(-1).body, /Gruppen/);
  await dialogs.at(-1).onConfirm();
  assert.deepEqual(calls.at(-1).request, { operation: "enable", chatKind: "group" });
  action(node, "chat-direct").click();
  await dialogs.at(-1).onConfirm();
  assert.deepEqual(calls.at(-1).request, { operation: "disable", chatKind: "direct" });
  assert.equal(node.querySelector("[data-media-action='chat-channel']"), null);
  everyRequestValid(calls);
});

test("main switch: shadow enable without dialog, disable behind a dialog", async () => {
  const off = setup({ data: status({ top: { enabled: false } }) });
  action(off.node, "enable").click();
  assert.deepEqual(off.calls[0].request, { operation: "enable", mode: "shadow" });
  const on = setup();
  action(on.node, "disable").click();
  assert.equal(on.calls.length, 0);
  await on.dialogs[0].onConfirm();
  assert.deepEqual(on.calls[0].request, { operation: "disable" });
  everyRequestValid([...off.calls, ...on.calls]);
});

test("capture mode on: needs the missing limits, shows the shadow counters, sends evaluatedShadow only after the dialog", async () => {
  const s = setup();
  action(s.node, "capture-on").click();
  assert.equal(s.dialogs.length, 0);
  assert.equal(s.state.mediaDraft.error, "limitsMissing");
  assert.match(s.rerender().querySelector("[data-media-invalid]").textContent, /Betriebsgrenzen/);
  type(s.node, "lim_maxImagePixels", "50000000");
  type(s.node, "lim_maxBlobBytes", "1048576");
  type(s.node, "lim_maxStoreBytes", "1073741824");
  action(s.node, "capture-on").click();
  assert.equal(s.calls.length, 0);
  assert.equal(s.dialogs.length, 1);
  assert.match(s.dialogs[0].body, /wouldQueue 9/);
  assert.match(s.dialogs[0].body, /maxImagePixels 50000000/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, {
    operation: "enable", mode: "on", limits: { maxImagePixels: 50000000, maxBlobBytes: 1048576, maxStoreBytes: 1073741824 }, evaluatedShadow: true,
  });
  everyRequestValid(s.calls);
});

test("limits: invalid input is refused before any request; save sends only typed limits", () => {
  const s = setup();
  type(s.node, "lim_maxFileBytes", "12abc");
  action(s.node, "limits").click();
  assert.equal(s.calls.length, 0);
  assert.equal(s.state.mediaDraft.error, "limits");
  type(s.node, "lim_maxFileBytes", "2048");
  action(s.node, "limits").click();
  assert.deepEqual(s.calls[0].request, { operation: "enable", limits: { maxFileBytes: 2048 } });
  assert.equal(field(s.node, "lim_maxFileBytes").value, "1000");
  everyRequestValid(s.calls);
  assert.deepEqual(mediaLimitsPayload({ lim_maxStoreBytes: "0" }), { limits: {}, invalid: true });
  assert.equal(mediaPositiveInt("1099511627777"), null);
});

test("capture on is not offered when it is already on or the space is off", () => {
  assert.equal(action(setup({ data: status({ config: { capture: { mode: "on", chatKinds: {} } } }) }).node, "capture-on").disabled, true);
  assert.equal(action(setup({ data: status({ top: { enabled: false } }) }).node, "capture-on").disabled, true);
});

test("image description: on with and without a rate, off, rate only while on", () => {
  const s = setup();
  action(s.node, "describe").click();
  assert.deepEqual(s.calls[0].request, { operation: "describe", on: true });
  type(s.node, "maxPerHour", "abc");
  action(s.node, "describe").click();
  assert.equal(s.calls.length, 1);
  assert.equal(s.state.mediaDraft.error, "maxPerHour");
  type(s.node, "maxPerHour", "120");
  action(s.node, "describe").click();
  assert.deepEqual(s.calls[1].request, { operation: "describe", on: true, maxPerHour: 120 });
  assert.equal(action(s.node, "describe-rate"), null);
  const on = setup({ data: status({ config: { describe: { enabled: true, maxPerHour: 30 } } }) });
  assert.equal(field(on.node, "maxPerHour").value, "30");
  action(on.node, "describe").click();
  assert.deepEqual(on.calls[0].request, { operation: "describe", on: false });
  action(on.node, "describe-rate").click();
  assert.deepEqual(on.calls[1].request, { operation: "describe", on: true, maxPerHour: 30 });
  everyRequestValid([...s.calls, ...on.calls]);
});

test("ffmpeg: detect, on with and without a path, off; a relative path is refused", () => {
  const s = setup();
  action(s.node, "ffmpeg-detect").click();
  action(s.node, "ffmpeg-on").click();
  assert.deepEqual(s.calls.map((c) => c.request), [{ operation: "ffmpeg", action: "detect" }, { operation: "ffmpeg", action: "on" }]);
  type(s.node, "ffmpegPath", "bin/ffmpeg");
  action(s.node, "ffmpeg-on").click();
  assert.equal(s.calls.length, 2);
  assert.equal(s.state.mediaDraft.error, "path");
  type(s.node, "ffmpegPath", "/opt/ffmpeg/bin/ffmpeg");
  action(s.node, "ffmpeg-on").click();
  assert.deepEqual(s.calls[2].request, { operation: "ffmpeg", action: "on", path: "/opt/ffmpeg/bin/ffmpeg" });
  assert.equal(action(s.node, "ffmpeg-off").disabled, true);
  const on = setup({ data: status({ top: { ffmpeg: { enabled: true, available: true } } }) });
  action(on.node, "ffmpeg-off").click();
  assert.deepEqual(on.calls[0].request, { operation: "ffmpeg", action: "off" });
  everyRequestValid([...s.calls, ...on.calls]);
  assert.equal(mediaFfmpegPath("/a/../b"), null);
  assert.equal(mediaFfmpegPath(""), undefined);
});

test("egress dialogs name host, modalities, plain text, request texts and LiteRT; revoke is a danger dialog", async () => {
  const s = setup();
  action(s.node, "egress-gpu1-description").click();
  assert.equal(s.dialogs[0].danger, false);
  assert.match(s.dialogs[0].title, /gpu1\.example\.ts\.net:8443/);
  assert.match(s.dialogs[0].body, /Klartext/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0], { key: "media:egress-gpu1-description", method: "plur1bus.instance.admin", request: { operation: "acknowledge-media-egress", id: "gpu1", kind: "description" } });
  action(s.node, "egress-gpu1-mediaEmbedding").click();
  assert.equal(s.dialogs[1].danger, true);
  const unacked = setup({ data: (() => { const d = status(); d.instance.endpoints[0].media.embedding.egress.acknowledged = false; return d; })() });
  action(unacked.node, "egress-gpu1-mediaEmbedding").click();
  const body = unacked.dialogs[0].body;
  for (const part of [/gpu1\.example\.ts\.net:8443/, /image, audio/, /Bild- und Audiobytes/, /Klartext/, /Anfrage des Medien-Arms/, /Anfragetexte/, /LiteRT-LM/, /Authentifizierung/, /Dateipfade/]) assert.match(body, part);
  const llama = setup({ data: (() => { const d = status(); d.instance.endpoints[0].backend = "llama-server"; d.instance.endpoints[0].media.embedding.egress.acknowledged = false; return d; })() });
  action(llama.node, "egress-gpu1-mediaEmbedding").click();
  assert.doesNotMatch(llama.dialogs[0].body, /LiteRT|Authentifizierung/);
  assert.match(llama.dialogs[0].body, /Klartext/);
  await unacked.dialogs[0].onConfirm();
  assert.equal(unacked.calls[0].request.operation, "acknowledge-media-egress");
  assert.equal(unacked.calls[0].request.kind, "mediaEmbedding");
  everyRequestValid([...s.calls, ...unacked.calls]);
});

test("canary: stored state shown, store needs the egress confirmation and a dialog", async () => {
  const s = setup();
  assert.match(s.node.querySelector("[data-media-endpoint]").textContent, /image: gespeichert, audio: nicht gespeichert/);
  action(s.node, "canary-gpu1-audio").click();
  assert.equal(s.calls.length, 0);
  assert.match(s.dialogs[0].body, /gpu1\.example\.ts\.net:8443/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, { operation: "store-media-canary", id: "gpu1", modality: "audio" });
  const unacked = setup({ data: (() => { const d = status(); d.instance.endpoints[0].media.embedding.egress.acknowledged = false; return d; })() });
  assert.equal(action(unacked.node, "canary-gpu1-image").disabled, true);
  everyRequestValid(s.calls);
});

test("endpoint model and media block: dialogs first, values keep profile and modalities", async () => {
  const s = setup();
  assert.equal(action(s.node, "model-gpu1-mediaEmbedding").disabled, true);
  type(s.node, "model:gpu1:mediaEmbedding", "gemma-embed");
  type(s.node, "model:gpu1:description", "gemma-vision");
  const n = s.rerender();
  action(n, "model-gpu1-mediaEmbedding").click();
  assert.equal(s.calls.length, 0);
  assert.match(s.dialogs[0].body, /Egress-Bestätigung/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, { operation: "set-endpoint-media", id: "gpu1", kind: "mediaEmbedding", value: { profile: "p-media", model: "gemma-embed", modalities: ["image", "audio"] } });
  action(n, "model-gpu1-description").click();
  await s.dialogs[1].onConfirm();
  assert.deepEqual(s.calls[1].request, { operation: "set-endpoint-media", id: "gpu1", kind: "description", value: { model: "gemma-vision" } });
  action(n, "remove-gpu1-description").click();
  assert.equal(s.dialogs[2].danger, true);
  await s.dialogs[2].onConfirm();
  assert.deepEqual(s.calls[2].request, { operation: "set-endpoint-media", id: "gpu1", kind: "description", value: null });
  everyRequestValid(s.calls);
});

test("deep check only on click and behind a dialog naming the hosts", async () => {
  const s = setup();
  assert.equal(s.calls.length, 0);
  action(s.node, "detect").click();
  assert.equal(s.calls.length, 0);
  assert.match(s.dialogs[0].body, /gpu1\.example\.ts\.net:8443/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, { operation: "detect" });
  everyRequestValid(s.calls);
});

test("queue retry runs at once, clear and purge and the report sit behind dialogs", async () => {
  const s = setup();
  action(s.node, "retry").click();
  assert.deepEqual(s.calls[0].request, { operation: "queue", action: "retry" });
  action(s.node, "queue-clear").click();
  assert.match(s.dialogs[0].body, /Warteschlange: 5\./);
  assert.equal(s.dialogs[0].danger, true);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[1].request, { operation: "queue", action: "clear" });
  action(s.node, "purge").click();
  assert.match(s.dialogs[1].body, /45 Tage/);
  assert.equal(field(s.node, "purgeDays").getAttribute("placeholder"), "45");
  await s.dialogs[1].onConfirm();
  assert.deepEqual(s.calls[2].request, { operation: "purge" });
  type(s.node, "purgeDays", "90");
  action(s.node, "purge").click();
  await s.dialogs[2].onConfirm();
  assert.deepEqual(s.calls[3].request, { operation: "purge", olderThanDays: 90 });
  type(s.node, "purgeDays", "0");
  action(s.node, "purge").click();
  assert.equal(s.dialogs.length, 3);
  assert.equal(s.state.mediaDraft.error, "days");
  action(s.node, "reembed").click();
  assert.equal(s.dialogs.length, 4);
  await s.dialogs[3].onConfirm();
  assert.deepEqual(s.calls[4].request, { operation: "reembed" });
  everyRequestValid(s.calls);
  assert.equal(action(setup({ data: status({ top: { queued: { main: 0 } } }) }).node, "queue-clear").disabled, true);
});

test("while one action runs every button is disabled and the running one says so; the CLI hint for deleting is shown", () => {
  const { node } = setup({ busy: ["media:describe"] });
  const buttons = node.querySelectorAll("button");
  assert.ok(buttons.length > 10);
  assert.ok(buttons.every((b) => b.disabled));
  assert.equal(action(node, "describe").getAttribute("aria-busy"), "true");
  assert.equal(action(node, "retry").getAttribute("aria-busy"), null);
  assert.match(node.textContent, /openclaw plur1bus media delete <id> --agent <agent>/);
  assert.equal(node.querySelectorAll('[role="group"]').length, 6);
  assert.ok(node.querySelectorAll("input").every((i) => i.getAttribute("aria-label")));
});

test("result summaries carry numbers and codes only", () => {
  assert.equal(mediaResultSummary({ ok: false, code: "limits_required", missing: ["maxBlobBytes", "evil path"] }), "maxBlobBytes");
  assert.equal(mediaResultSummary({ affected: 4 }), "n=4");
  assert.match(mediaResultSummary({ results: [{ agentId: "main", selected: 3, deleted: 2 }, { agentId: SECRET_PATH, selected: 1 }] }), /^main: 3\/2$/);
  assert.equal(mediaResultSummary({ endpoints: [{ id: "gpu1", ok: true }], ffmpeg: { available: true, state: "ok" } }), "gpu1: ok; ffmpeg: found/ok");
  assert.equal(mediaResultSummary({ report: { moved: 3, note: SECRET_TEXT, [SECRET_PATH]: 1 } }), "moved=3");
});

test("every message key of the card exists in German and English", async () => {
  const { MESSAGES } = await import("../dist/control-ui/jev-key/i18n.js").then((m) => ({ MESSAGES: m.MESSAGES })).catch(() => ({ MESSAGES: null }));
  const en = createTranslator("en").t;
  const de = createTranslator("de").t;
  for (const key of ["mediaCode_limits_required", "mediaCode_shadow_not_evaluated", "mediaGroupCapture", "mediaPurgeBody", "mediaInvalid_days", "mediaCliHint"]) {
    assert.notEqual(en(key), key, key);
    assert.notEqual(de(key), key, key);
    assert.notEqual(en(key), de(key), key);
  }
  void MESSAGES;
});

test("with the space off, parts and limits cannot be switched on; no enable request goes out", async () => {
  const s = setup({ data: status({ top: { enabled: false } }) });
  for (const key of ["modality-audio", "chat-group", "limits"]) assert.equal(action(s.node, key).disabled, true, key);
  assert.ok(s.node.querySelector("[data-media-need-main]"));
  action(s.node, "modality-audio").click();
  action(s.node, "chat-group").click();
  type(s.node, "lim_maxFileBytes", "2048");
  action(s.node, "limits").click();
  assert.equal(s.calls.length, 0);
  assert.equal(s.dialogs.length, 0);
  // Switching a part off stays possible.
  assert.equal(action(s.node, "modality-image").disabled, false);
});

test("with capture mode on, switching a part on names capture and egress in a dialog; toggles carry no aria-pressed", async () => {
  const s = setup({ data: status({ config: { capture: { mode: "on", chatKinds: { direct: false, group: false }, sinceMs: 1 } } }) });
  action(s.node, "modality-audio").click();
  assert.equal(s.calls.length, 0);
  assert.match(s.dialogs[0].body, /Egress/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, { operation: "enable", modality: "audio" });
  assert.equal(action(s.node, "modality-audio").getAttribute("aria-pressed"), null);
});

test("endpoint buttons carry the endpoint id in their accessible name", () => {
  const s = setup();
  for (const key of ["egress-gpu1-description", "egress-gpu1-mediaEmbedding", "canary-gpu1-image", "model-gpu1-mediaEmbedding", "remove-gpu1-description"]) {
    assert.match(action(s.node, key).getAttribute("aria-label"), /gpu1/, key);
  }
});
