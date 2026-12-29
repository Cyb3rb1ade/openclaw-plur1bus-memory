/**
 * 7.27.0: the "Medienraum" card of the native Control UI. Every action sends exactly the fields the server accepts (checked
 * against the server validators), dangerous ones sit behind a dialog, readers get no buttons and nothing but counters is shown.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { mediaFfmpegPath, mediaLimitValue, mediaLimitsPayload, mediaPositiveInt, mediaResultDetails, mediaResultSummary, renderMediaCard } from "../dist/control-ui/jev-key/views.js";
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

function setup({ admin = true, data = status(), busy = [], draft = {}, last = null, ctxLang = "de", answer = null } = {}) {
  const { doc } = createFakeDom();
  const { t } = createTranslator(ctxLang);
  const calls = [];
  const dialogs = [];
  const state = { media: data === null ? null : { data, error: null }, mediaDraft: { ...draft }, mediaLast: last };
  const ctx = {
    state, t, lang: ctxLang, canAdminAll: admin, busyKeys: new Set(busy),
    setState: (patch) => { Object.assign(state, patch); },
    runMedia: async (key, method, request, options) => { calls.push(options === undefined ? { key, method, request } : { key, method, request, options }); return answer?.(key, request, options) ?? { ok: true, code: "enabled" }; },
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
  for (const { method, request, options } of calls) {
    // runMedia adds the token the server needs (tokenFor) before the request leaves; validate it in that final form.
    if (method === "plur1bus.media.admin") validateMediaRequest(options?.tokenFor ? { ...request, token: "tok" } : request);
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
  assert.match(node.textContent, /würde einreihen 9/);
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

test("N58-C-3: a first enable that waits for the restart shows the restart and can be taken back", () => {
  const { node, calls } = setup({ data: { ok: true, configured: false, enabled: false, restartRequired: true } });
  assert.ok(node.querySelector("[data-media-restart]"));
  assert.equal(node.querySelector("[data-media-empty]"), null);
  action(node, "disable").click();
  assert.deepEqual(calls.map((c) => c.request), [{ operation: "disable" }]);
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
  assert.match(s.dialogs[0].body, /würde einreihen 9/);
  assert.match(s.dialogs[0].body, /Bildgröße 50 Megapixel/);
  // Audio is switched off in this space: its stored limit is neither listed nor sent.
  assert.doesNotMatch(s.dialogs[0].body, /Audiolänge/);
  assert.match(s.dialogs[0].body, /Dateigröße 1 kB; Bildgröße/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, {
    operation: "enable", mode: "on", evaluatedShadow: true,
    limits: { maxFileBytes: 1000, maxImagePixels: 50000000, maxBlobBytes: 1048576, maxStoreBytes: 1073741824 },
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
  for (const part of [/gpu1\.example\.ts\.net:8443/, /Bild, Audio/, /Bild- und Audiobytes/, /Klartext/, /Anfrage des Medien-Arms/, /Anfragetexte/, /LiteRT-LM/, /Authentifizierung/, /Dateipfade/]) assert.match(body, part);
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
  assert.match(s.node.querySelector("[data-media-endpoint]").textContent, /Bild: gespeichert, Audio: nicht gespeichert/);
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
  // The dialog names the block, the endpoint and the model, and warns about the vector space for an embedding model.
  assert.match(s.dialogs[0].title, /Modell ändern: gpu1 \(Embedding\)/);
  assert.match(s.dialogs[0].body, /Embedding des Endpunkts gpu1.*Modell gemma-embed/);
  assert.match(s.dialogs[0].body, /anderen Vektorraum.*Re-Embedding.*passen nicht mehr/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, { operation: "set-endpoint-media", id: "gpu1", kind: "mediaEmbedding", value: { profile: "p-media", model: "gemma-embed", modalities: ["image", "audio"] } });
  action(n, "model-gpu1-description").click();
  assert.match(s.dialogs[1].title, /Modell ändern: gpu1 \(Beschreibung\)/);
  assert.doesNotMatch(s.dialogs[1].body, /Vektorraum/);
  await s.dialogs[1].onConfirm();
  assert.deepEqual(s.calls[1].request, { operation: "set-endpoint-media", id: "gpu1", kind: "description", value: { model: "gemma-vision" } });
  action(n, "remove-gpu1-description").click();
  assert.equal(s.dialogs[2].danger, true);
  assert.match(s.dialogs[2].title, /Medien-Block entfernen: gpu1 \(Beschreibung\)/);
  assert.match(s.dialogs[2].body, /wartende Beschreibungsaufträge bleiben liegen|Wartende Beschreibungsaufträge bleiben liegen/);
  assert.match(s.dialogs[2].body, /Gespeicherte Medien und Beschreibungen bleiben/);
  action(n, "remove-gpu1-mediaEmbedding").click();
  assert.match(s.dialogs[3].title, /gpu1 \(Embedding\)/);
  assert.match(s.dialogs[3].body, /nichts mehr eingebettet.*Vektoren bleiben/);
  await s.dialogs[2].onConfirm();
  assert.deepEqual(s.calls[2].request, { operation: "set-endpoint-media", id: "gpu1", kind: "description", value: null });
  everyRequestValid(s.calls);
});

test("purge without a number and unlimited retention does not say 'older than — days'", () => {
  const s = setup({ data: status({ config: { storage: { retentionDays: null, archiveRetentionDays: 30 } } }) });
  action(s.node, "purge").click();
  assert.equal(s.dialogs[0].body.includes("—"), false);
  assert.match(s.dialogs[0].body, /keine Frist eingetragen.*Verfallsdatum/);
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
  assert.match(s.dialogs[1].body, /alle Agenten.*endgültig entfernt.*Archiv-Frist liegen \(30 Tage\).*Snapshots.*halten das Medium weiter/);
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

test("overview table shows no raw values: translated modes, kinds, counters, limits with units, slots", () => {
  const text = setup().node.querySelector("[data-media-state]").textContent;
  for (const raw of ["wouldQueue", "maxFileBytes", "image,", "direct", "mediaEmbedding", "auto;"]) assert.equal(text.includes(raw), false, raw);
  for (const part of [/Shadow \(zählt nur/, /BildChat/, /DirektRecallaus/, /Dateigröße 1 kB/, /Audiolänge 60 s/, /Bildgröße nicht gesetzt/, /Medien-Platz: bereit/, /Medien-Embedding: Automatisch/]) assert.match(text, part);
  const on = setup({ data: status({ config: { recall: { mode: "shadow" }, describe: { enabled: true, maxPerHour: 1200 } } }) }).node.textContent;
  assert.match(on, /Shadow \(nur Protokoll\)/);
  assert.match(on, /an \(1\.200 pro Stunde\)/);
  const unknown = setup({ data: status({ top: { shadow: { main: { brandNew: 2, "bad name": 1 } } } }) }).node.textContent;
  assert.match(unknown, /brandNew 2/);
  assert.equal(unknown.includes("bad name"), false);
});

test("switches are labelled as actions; off is danger, on is normal", () => {
  const { node } = setup();
  assert.equal(action(node, "modality-image").textContent, "Bilder ausschalten");
  assert.equal(action(node, "modality-audio").textContent, "Audio einschalten");
  assert.equal(action(node, "chat-direct").textContent, "Direktchats ausschalten");
  assert.equal(action(node, "chat-group").textContent, "Gruppenchats einschalten");
  assert.match(action(node, "modality-image").className, /pb-btn-danger/);
  assert.doesNotMatch(action(node, "modality-audio").className, /pb-btn-danger/);
  assert.match(setup({ ctxLang: "en" }).node.textContent, /Switch off images/);
});

test("capture on without typed values uses the stored limits of the active modalities; a missing one sends nothing", async () => {
  const full = status({ config: { modalities: { image: true, audio: true }, limits: { maxFileBytes: 1000, maxAudioSeconds: 60, maxImagePixels: 2000000, maxBlobBytes: 5000, maxStoreBytes: 9000000, missing: [] } } });
  const s = setup({ data: full });
  action(s.node, "capture-on").click();
  assert.match(s.dialogs[0].body, /Bildgröße 2 Megapixel/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request.limits, { maxFileBytes: 1000, maxAudioSeconds: 60, maxImagePixels: 2000000, maxBlobBytes: 5000, maxStoreBytes: 9000000 });
  type(s.node, "lim_maxAudioSeconds", "90");
  action(s.node, "capture-on").click();
  await s.dialogs[1].onConfirm();
  assert.equal(s.calls[1].request.limits.maxAudioSeconds, 90);
  assert.match(s.dialogs[1].body, /Audiolänge 90 s/);
  everyRequestValid(s.calls);
  const gap = setup();
  type(gap.node, "lim_maxImagePixels", "5");
  action(gap.node, "capture-on").click();
  assert.equal(gap.calls.length, 0);
  assert.equal(gap.dialogs.length, 0);
  assert.equal(gap.state.mediaDraft.error, "limitsMissing");
  // The banner names the limits that are really missing (translated), not the whole list.
  const banner = gap.rerender().querySelector("[data-media-invalid]").textContent;
  assert.match(banner, /gespeicherte Kopie, Medienspeicher/);
  assert.doesNotMatch(banner, /Audiolänge|Bildgröße|maxBlobBytes/);
});

test("capture on: an audio-only or image-only space needs no limit of the switched-off modality", async () => {
  const limits = { maxFileBytes: 1000, maxBlobBytes: 5000, maxStoreBytes: 9000000, missing: [] };
  const imageOnly = setup({ data: status({ config: { limits: { ...limits, maxImagePixels: 2000000, maxAudioSeconds: 0 } } }) });
  action(imageOnly.node, "capture-on").click();
  await imageOnly.dialogs[0].onConfirm();
  assert.deepEqual(imageOnly.calls[0].request.limits, { maxFileBytes: 1000, maxImagePixels: 2000000, maxBlobBytes: 5000, maxStoreBytes: 9000000 });
  const audioOnly = setup({ data: status({ config: { modalities: { image: false, audio: true }, limits: { ...limits, maxAudioSeconds: 60, maxImagePixels: 0 } } }) });
  action(audioOnly.node, "capture-on").click();
  assert.equal(audioOnly.dialogs.length, 1);
  await audioOnly.dialogs[0].onConfirm();
  assert.deepEqual(audioOnly.calls[0].request.limits, { maxFileBytes: 1000, maxAudioSeconds: 60, maxBlobBytes: 5000, maxStoreBytes: 9000000 });
  // A value typed for the switched-off modality is not sent.
  type(audioOnly.node, "lim_maxImagePixels", "7");
  action(audioOnly.node, "capture-on").click();
  await audioOnly.dialogs[1].onConfirm();
  assert.equal(Object.hasOwn(audioOnly.calls[1].request.limits, "maxImagePixels"), false);
  everyRequestValid([...imageOnly.calls, ...audioOnly.calls]);
});

test("small pixel limits show the pixel count, not zero megapixels", () => {
  const { t } = createTranslator("de");
  assert.equal(mediaLimitValue("maxImagePixels", 40_000, t, "de"), "40.000 Pixel");
  assert.equal(mediaLimitValue("maxImagePixels", 100_000, t, "de"), "0,1 Megapixel");
  assert.equal(mediaLimitValue("maxImagePixels", 2_000_000, t, "de"), "2 Megapixel");
});

test("describe switch has no aria-pressed; the label names the action", () => {
  for (const enabled of [false, true]) {
    const s = setup({ data: status({ config: { describe: { enabled, maxPerHour: 30 } } }) });
    assert.equal(action(s.node, "describe").getAttribute("aria-pressed"), null);
    assert.equal(action(s.node, "describe").textContent, enabled ? "Bildbeschreibung ausschalten" : "Bildbeschreibung einschalten");
  }
});

test("overview shows translated limit names, retention with units and a translated result line", () => {
  const s = setup({ last: { ok: false, code: "limits_required", text: "x" } });
  const text = s.node.textContent;
  assert.match(text, /Dateigröße 1 kB/);
  assert.match(text, /Medien 45 Tage; Archiv 30 Tage/);
  assert.match(text, /Für den Aufnahmemodus on fehlen noch Betriebsgrenzen: Bildgröße, gespeicherte Kopie, Medienspeicher/);
  assert.equal(text.includes("maxBlobBytes"), false);
  const unlimited = setup({ data: status({ config: { storage: { retentionDays: null, archiveRetentionDays: 30 } } }) });
  assert.match(unlimited.node.textContent, /Medien unbegrenzt; Archiv 30 Tage/);
  const { t } = createTranslator("de");
  assert.equal(mediaResultSummary({ affected: 4, missing: ["maxBlobBytes", "bad"] }, t), "betroffen 4; gespeicherte Kopie");
  assert.equal(mediaResultSummary({ results: [{ agentId: "main", selected: 3, deleted: 2 }] }, t), "main: 3 ausgewählt, 2 gelöscht");
  assert.equal(mediaResultSummary({ endpoints: [{ id: "gpu1", ok: true }], ffmpeg: { available: true, state: "ok" } }, t), "gpu1: ok; ffmpeg gefunden");
});

test("image description: hint only without a stored rate, unit and placeholder visible", () => {
  const none = setup();
  assert.ok(none.node.querySelector("[data-media-describe-hint]"));
  assert.equal(none.node.querySelector('[data-media-unit="maxPerHour"]').textContent, "pro Stunde");
  assert.equal(field(none.node, "maxPerHour").getAttribute("placeholder"), "noch nicht gesetzt");
  const stored = setup({ data: status({ config: { describe: { enabled: false, maxPerHour: 30 } } }) });
  assert.equal(stored.node.querySelector("[data-media-describe-hint]"), null);
  assert.equal(field(stored.node, "maxPerHour").getAttribute("placeholder"), "aktuell: 30");
});

test("model fields have a visible label; the placeholder shows a harmless current model, never a path", () => {
  const plain = setup();
  assert.match(plain.node.querySelector("[data-media-endpoint]").textContent, /Modell \(Embedding\) an gpu1/);
  assert.equal(field(plain.node, "model:gpu1:mediaEmbedding").getAttribute("placeholder"), "Standard des Profils");
  const d = status();
  d.instance.endpoints[0].media.embedding.model = "gemma-embed:2b";
  d.instance.endpoints[0].media.description.model = SECRET_PATH;
  const s = setup({ data: d });
  assert.equal(field(s.node, "model:gpu1:mediaEmbedding").getAttribute("placeholder"), "aktuell: gemma-embed:2b");
  d.instance.endpoints[0].media.embedding.model = "embeddinggemma2,cpu";
  assert.equal(field(setup({ data: d }).node, "model:gpu1:mediaEmbedding").getAttribute("placeholder"), "aktuell: embeddinggemma2,cpu");
  assert.equal(field(s.node, "model:gpu1:description").getAttribute("placeholder"), "Standard des Profils");
  assert.equal(s.node.textContent.includes("holiday"), false);
});

test("not configured: the enable button sits in a row, not a full-width block", () => {
  const { node } = setup({ data: { ok: true, configured: false, enabled: false } });
  assert.match(action(node, "enable").parentNode.className, /pb-row/);
});

test("re-embedding report answer is shown as readable lines without ids or paths", () => {
  const res = {
    ok: true, code: "reembed_report",
    report: { schemaVersion: 1, rows: { total: 12, migratable: 9, blob_missing: 3 }, stayBehind: { blob_missing: { count: 3, ids: [SECRET_PATH], truncated: false } },
      embedFailures: { [SECRET_PATH]: "http-502", "t:b": "http-502" }, ffmpeg: { enabled: true, available: false } },
    estimate: { files: { image: 7, audio: 2 }, estimatedMs: { minMs: 30000, maxMs: 600000 }, egressBytes: 2500000, warnings: [SECRET_TEXT] },
  };
  assert.equal(mediaResultSummary(res), "");
  const lines = mediaResultDetails(res, createTranslator("de").t, "de");
  const text = lines.map(([k, v]) => `${k}: ${v}`).join("\n");
  for (const part of [/gesamt 12; wandern 9; Kopie fehlt 3/, /Bleiben zurück: 3 \(Kopie fehlt 3\)/, /http-502 2/, /Bild 7, Audio 2/, /30 s – 10 min/, /2,5 MB/, /ffmpeg: an \(nicht gefunden\)/]) assert.match(text, part);
  for (const leak of [SECRET_PATH, SECRET_TEXT, "holiday"]) assert.equal(text.includes(leak), false);
  assert.deepEqual(mediaResultDetails({ ok: true, code: "enabled" }, createTranslator("de").t, "de"), []);
  const s = setup({ last: { ok: true, code: "reembed_report", text: "Bericht", details: lines } });
  assert.match(s.node.querySelector("[data-media-result-details]").textContent, /Bleiben zurück/);
});

test("egress dialogs: host and kind in the title, one confirmation for bytes and request texts, kind-specific revoke", async () => {
  const d = status();
  d.instance.endpoints[0].media.embedding.egress.acknowledged = false;
  const s = setup({ data: d });
  action(s.node, "egress-gpu1-mediaEmbedding").click();
  assert.match(s.dialogs[0].title, /gpu1\.example\.ts\.net:8443 \(Embedding\)/);
  assert.match(s.dialogs[0].body, /Art: Embedding/);
  assert.match(s.dialogs[0].body, /eine zweite Bestätigung für die Anfragetexte gibt es nicht/);
  action(s.node, "egress-gpu1-description").click();
  assert.match(s.dialogs[1].body, /Bilder \(kein Audio\).*Klartext/);
  assert.doesNotMatch(s.dialogs[1].body, /Anfragetexte/);
  const acked = setup();
  action(acked.node, "egress-gpu1-mediaEmbedding").click();
  assert.match(acked.dialogs[0].title, /widerrufen/);
  assert.match(acked.dialogs[0].body, /Widerruf: Bild- und Audiobytes sowie die Anfragetexte/);
});

/* ---- 7.27.0 B1-13b: re-embedding group of the card ---------------------------------------------------------------------------------- */

const CAN_NONE = { plan: false, run: false, pause: false, catchup: false, cancel: false, switch: false, switchback: false, rollback: false, discardTarget: false, discardPrevious: false, discardHolder: false, discardRolledBack: false };
function reembedStatus({ state = null, can = {}, latest = {}, top = {}, register = {}, targets = ["p-media", "p-new", "bad id/..", "x.y"] } = {}) {
  return {
    configured: true,
    register: { present: true, activeLegacy: true, epoch: 3, builtEpoch: 3, sealed: false, retained: [], code: null, ...register },
    queue: { waiting: 4, cap: 200, full: 1 },
    profile: { activeId: "p-media", configuredId: "p-media", mismatch: false, activeMissing: false },
    targets,
    latest: state === null ? { id: null, state: null, error: null, progress: null, plan: null, validation: null, switchCatchUp: null, embedFailed: { count: 0 }, can: { ...CAN_NONE, ...can }, switchbackPreview: null, discardPreview: null }
      : {
        id: "media-run-1", state, error: null, progress: null,
        plan: { rows: { total: 20, migratable: 14, blob_missing: 2, too_large: 0, no_decoder: 3, blob_changed: 0, rejected: 1, modality_unsupported: 0, embed_failed: 0 } },
        validation: null, switchCatchUp: null, embedFailed: { count: 0 }, can: { ...CAN_NONE, ...can }, switchbackPreview: null,
        discardPreview: { stranded: { blob_missing: 2, no_decoder: 3, rejected: 1 }, bytes: null }, ...latest,
      },
    history: [{ id: "media-run-0", state: "cancelled", at: 1 }, { id: "media-run-1", state: state ?? "completed", at: 2 }],
    ...top,
  };
}
const withReembed = (re, top = {}) => status({ top: { reembed: re, ...top } });
const SECRET_RUN = "media-run-1";

test("re-embedding group: only admins, only with the status block; the report button moves into it", () => {
  const without = setup();
  assert.equal(without.node.querySelector('[data-media-group="reembed"]'), null);
  assert.ok(action(without.node, "reembed"));
  assert.equal(setup({ admin: false, data: withReembed(reembedStatus()) }).node.querySelector('[data-media-group="reembed"]'), null);
  const s = setup({ data: withReembed(reembedStatus()) });
  const group = s.node.querySelector('[data-media-group="reembed"]');
  assert.ok(group);
  assert.equal(s.node.querySelectorAll('[data-media-action="reembed"]').length, 1, "one report button");
  assert.match(s.node.querySelector("[data-media-state]").textContent, /Re-Embedding.*keine Migration/);
  action(s.node, "reembed-status").click();
  action(s.node, "reembed-cleanup").click();
  assert.deepEqual(s.calls.map((c) => c.request), [{ operation: "reembed", action: "status" }, { operation: "reembed", action: "cleanup" }]);
  everyRequestValid(s.calls);
});

test("re-embedding buttons follow the can flags of the status, one state at a time", () => {
  const expectations = {
    idle: [{ plan: true }, ["reembed-plan"]],
    planned: [{ run: true, cancel: true }, ["reembed-run", "reembed-cancel"]],
    running: [{ pause: true, cancel: true }, ["reembed-pause", "reembed-cancel"]],
    ready_to_switch: [{ catchup: true, cancel: true, switch: true }, ["reembed-catchup", "reembed-cancel", "reembed-switch"]],
    completed: [{ switchback: true, rollback: true, discardPrevious: true }, ["reembed-switchback", "reembed-rollback", "reembed-discard-previous"]],
    rolled_back: [{ discardRolledBack: true }, ["reembed-discard-rolledback"]],
    "completed (holder only)": [{ discardHolder: true }, ["reembed-discard-holder"]],
    failed: [{ discardTarget: true }, ["reembed-discard-target"]],
  };
  const all = ["reembed-plan", "reembed-run", "reembed-pause", "reembed-catchup", "reembed-cancel", "reembed-switch", "reembed-switchback", "reembed-rollback", "reembed-discard-target", "reembed-discard-previous", "reembed-discard-holder", "reembed-discard-rolledback"];
  for (const [name, [can, shown]] of Object.entries(expectations)) {
    const s = setup({ data: withReembed(reembedStatus({ state: name === "idle" ? null : name, can })) });
    for (const key of all) assert.equal(Boolean(action(s.node, key)), shown.includes(key), `${name}: ${key}`);
    // The always-there buttons.
    for (const key of ["reembed", "reembed-status", "reembed-cleanup", "reembed-cleanup-apply"]) assert.ok(action(s.node, key), `${name}: ${key}`);
  }
});

test("plan: target from the closed id set, dialog first, request carries profile only", async () => {
  const s = setup({ data: withReembed(reembedStatus({ can: { plan: true } })) });
  const options = [...field(s.node, "re_target").querySelectorAll("option")].map((o) => o.value ?? o.getAttribute("value"));
  assert.deepEqual(options, ["p-media", "p-new", "x.y"], "profile-shaped ids (dots allowed) stay, others are dropped");
  field(s.node, "re_target").dispatchEvent({ type: "change", target: { value: "p-new" } });
  action(s.rerender(), "reembed-plan").click();
  assert.equal(s.calls.length, 0);
  assert.match(s.dialogs[0].body, /p-new/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, { operation: "reembed", action: "plan", profile: "p-new" });
  everyRequestValid(s.calls);
  // A profile id with a dot (PROFILE_ID_RE allows it) is offered and planned.
  const dotted = setup({ data: withReembed(reembedStatus({ can: { plan: true }, targets: ["qwen3-vl-2b.q4"] })) });
  assert.equal(action(dotted.node, "reembed-plan").disabled, false);
  action(dotted.node, "reembed-plan").click();
  await dotted.dialogs[0].onConfirm();
  assert.deepEqual(dotted.calls[0].request, { operation: "reembed", action: "plan", profile: "qwen3-vl-2b.q4" });
  everyRequestValid(dotted.calls);
  // Without any usable target the plan button stays off.
  const none = setup({ data: withReembed(reembedStatus({ can: { plan: true }, targets: ["../x"] })) });
  assert.equal(action(none.node, "reembed-plan").disabled, true);
});

test("run, catch-up and switch use a token that runMedia fetches; the card never holds one", async () => {
  const planned = setup({ data: withReembed(reembedStatus({ state: "planned", can: { run: true, cancel: true } })) });
  action(planned.node, "reembed-run").click();
  assert.match(planned.dialogs[0].body, /200/);
  await planned.dialogs[0].onConfirm();
  assert.deepEqual(planned.calls[0].request, { operation: "reembed", action: "run", id: SECRET_RUN });
  assert.deepEqual(planned.calls[0].options, { tokenFor: "run" });
  action(planned.node, "reembed-cancel").click();
  assert.equal(planned.dialogs[1].danger, true);
  await planned.dialogs[1].onConfirm();
  assert.deepEqual(planned.calls[1].request, { operation: "reembed", action: "cancel", id: SECRET_RUN });
  const ready = setup({ data: withReembed(reembedStatus({ state: "ready_to_switch", can: { catchup: true, switch: true } })) });
  action(ready.node, "reembed-catchup").click();
  await ready.dialogs[0].onConfirm();
  assert.deepEqual([ready.calls[0].request.action, ready.calls[0].options], ["catchup", { tokenFor: "run" }]);
  action(ready.node, "reembed-switch").click();
  // Moving rows, rows that stay behind (2 + 3 + 1), restart note.
  assert.match(ready.dialogs[1].body, /14 Zeilen wandern/);
  assert.match(ready.dialogs[1].body, /6 Zeilen bleiben zurück/);
  assert.match(ready.dialogs[1].body, /Neustart/);
  await ready.dialogs[1].onConfirm();
  assert.deepEqual([ready.calls[1].request, ready.calls[1].options], [{ operation: "reembed", action: "switch", id: SECRET_RUN }, { tokenFor: "run" }]);
  for (const call of [...planned.calls, ...ready.calls]) assert.equal(Object.hasOwn(call.request, "token"), false, "the card sends no token itself");
  everyRequestValid([...planned.calls, ...ready.calls]);
  const pausing = setup({ data: withReembed(reembedStatus({ state: "running", can: { pause: true } })) });
  action(pausing.node, "reembed-pause").click();
  assert.deepEqual(pausing.calls[0].request, { operation: "reembed", action: "pause", id: SECRET_RUN });
});

test("switch dialog: no probed row gets the explanation", () => {
  const s = setup({ data: withReembed(reembedStatus({ state: "ready_to_switch", can: { switch: true }, latest: { validation: { rows: 14, probed: 0, freezeMs: 20, finalDeltaRows: 2 } } })) });
  action(s.node, "reembed-switch").click();
  assert.match(s.dialogs[0].body, /Keine Zeile wurde geprüft/);
  assert.match(s.dialogs[0].body, /Delta am Ende: 2 Zeilen/);
});

test("switch back: needs the tick, previews first, confirms with the numbers, sends acknowledgeLostWrites", async () => {
  const data = withReembed(reembedStatus({ state: "completed", can: { switchback: true } }));
  const answer = (key, request) => (request.action === "switchbackPreview" ? { ok: true, code: "reembed_switchback_preview", lostRows: { image: 4, audio: 2 }, changedRows: 3 } : { ok: true, code: "reembed_rolled_back" });
  const s = setup({ data, answer });
  assert.equal(action(s.node, "reembed-switchback").disabled, true, "disabled until the tick");
  field(s.node, "re_ackLost").dispatchEvent({ type: "change", target: { checked: true } });
  const after = s.rerender();
  assert.equal(action(after, "reembed-switchback").disabled, false);
  await action(after, "reembed-switchback").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(s.calls[0].request, { operation: "reembed", action: "switchbackPreview", id: SECRET_RUN });
  assert.deepEqual(s.calls[0].options, { quiet: true }, "the preview only reads: no done toast");
  assert.equal(s.dialogs[0].danger, true);
  assert.match(s.dialogs[0].body, /6 Zeilen gehen verloren, 3 Zeilen verlieren ihre neuere Fassung/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[1].request, { operation: "reembed", action: "switchback", id: SECRET_RUN, acknowledgeLostWrites: true });
  everyRequestValid(s.calls);
  // A refused preview opens no dialog.
  const refused = setup({ data, draft: { re_ackLost: true }, answer: () => ({ ok: false, code: "rollback_not_allowed" }) });
  await action(refused.node, "reembed-switchback").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refused.dialogs.length, 0);
});

test("counter-migration plans without loss: one request, a dialog, no danger", async () => {
  const s = setup({ data: withReembed(reembedStatus({ state: "completed", can: { rollback: true } })) });
  action(s.node, "reembed-rollback").click();
  assert.equal(s.dialogs[0].danger ?? false, false);
  assert.match(s.dialogs[0].body, /verliert nichts/);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, { operation: "reembed", action: "rollback", id: SECRET_RUN });
  everyRequestValid(s.calls);
});

test("discard: target needs no token; the old generation sends deleteStranded only with the tick, with the stranded numbers in the dialog", async () => {
  const failed = setup({ data: withReembed(reembedStatus({ state: "failed", can: { discardTarget: true } })) });
  action(failed.node, "reembed-discard-target").click();
  assert.equal(failed.dialogs[0].danger, true);
  await failed.dialogs[0].onConfirm();
  assert.deepEqual(failed.calls[0].request, { operation: "reembed", action: "discard", id: SECRET_RUN, scope: "target" });
  assert.equal(failed.calls[0].options, undefined);

  const data = withReembed(reembedStatus({ state: "completed", can: { discardPrevious: true } }));
  // Rows stayed behind and the tick is not set: the server would refuse (B1-13-3), so the button waits for the tick.
  const plain = setup({ data });
  const strandedHint = plain.node.querySelector("[data-media-re-stranded]").textContent;
  assert.match(strandedHint, /6 Zeilen sind in der alten Generation zurückgeblieben/);
  assert.match(strandedHint, /geht das Verwerfen nur mit dem Haken/);
  assert.equal(action(plain.node, "reembed-discard-previous").disabled, true, "disabled until the tick while rows stayed behind");

  // Nothing stayed behind: no tick needed, the field is not sent.
  const empty = withReembed(reembedStatus({ state: "completed", can: { discardPrevious: true }, latest: { discardPreview: { stranded: {}, bytes: null } } }));
  const none = setup({ data: empty });
  assert.equal(action(none.node, "reembed-discard-previous").disabled, false);
  assert.doesNotMatch(none.node.querySelector("[data-media-re-stranded]").textContent, /nur mit dem Haken/);
  action(none.node, "reembed-discard-previous").click();
  assert.match(none.dialogs[0].body, /Rückweg ist danach weg/);
  assert.match(none.dialogs[0].body, /30 Tagen/);
  assert.doesNotMatch(none.dialogs[0].body, /endgültig gelöscht/);
  await none.dialogs[0].onConfirm();
  assert.deepEqual(none.calls[0].request, { operation: "reembed", action: "discard", id: SECRET_RUN, scope: "previous" });
  assert.equal(Object.hasOwn(none.calls[0].request, "deleteStranded"), false, "no tick: the field is not sent");
  assert.deepEqual(none.calls[0].options, { tokenFor: "discard-previous" });

  // With the tick the dialog lists the rows per state and says they are deleted.
  const ticked = setup({ data, draft: { re_deleteStranded: true, re_listSnapshots: true } });
  assert.equal(action(ticked.node, "reembed-discard-previous").disabled, false);
  assert.doesNotMatch(ticked.node.querySelector("[data-media-re-stranded]").textContent, /nur mit dem Haken/);
  action(ticked.node, "reembed-discard-previous").click();
  assert.match(ticked.dialogs[0].body, /6 Zeilen.*Kopie fehlt 2.*kein Decoder 3.*abgelehnt 1/);
  assert.match(ticked.dialogs[0].body, /Diese 6 Zeilen werden dabei endgültig gelöscht \(vorher archiviert\)/);
  await ticked.dialogs[0].onConfirm();
  assert.deepEqual(ticked.calls[0].request, { operation: "reembed", action: "discard", id: SECRET_RUN, scope: "previous", deleteStranded: true, listSnapshots: true });
  everyRequestValid([...failed.calls, ...none.calls, ...ticked.calls]);

  // The older generations a counter-migration leaves behind: the same rules, their own scope and tick.
  const holderData = withReembed(reembedStatus({ state: "completed", can: { discardHolder: true }, latest: { discardPreview: { stranded: {}, bytes: null, holder: { count: 1, stranded: { blob_missing: 2 } } } } }));
  const holderPlain = setup({ data: holderData });
  assert.match(holderPlain.node.querySelector("[data-media-re-holder]").textContent, /1 ältere Generationen.*2 Zeilen.*geht das Verwerfen nur mit dem Haken/);
  assert.equal(action(holderPlain.node, "reembed-discard-holder").disabled, true, "disabled until the tick while rows stayed behind");
  const holderTicked = setup({ data: holderData, draft: { re_deleteStrandedHolder: true } });
  assert.equal(action(holderTicked.node, "reembed-discard-holder").disabled, false);
  action(holderTicked.node, "reembed-discard-holder").click();
  assert.match(holderTicked.dialogs[0].body, /Diese 2 Zeilen werden dabei endgültig gelöscht/);
  await holderTicked.dialogs[0].onConfirm();
  assert.deepEqual(holderTicked.calls[0].request, { operation: "reembed", action: "discard", id: SECRET_RUN, scope: "holder", deleteStranded: true });
  assert.deepEqual(holderTicked.calls[0].options, { tokenFor: "discard-previous" });
  everyRequestValid(holderTicked.calls);
});

test("discard of a replaced generation: confirmUniqueRows only with the tick; the refused answer names the number", async () => {
  const data = withReembed(reembedStatus({ state: "rolled_back", can: { discardRolledBack: true } }));
  const plain = setup({ data });
  action(plain.node, "reembed-discard-rolledback").click();
  assert.equal(plain.dialogs[0].danger, true);
  assert.match(plain.dialogs[0].body, /30 Tagen/);
  await plain.dialogs[0].onConfirm();
  assert.deepEqual(plain.calls[0].request, { operation: "reembed", action: "discard", id: SECRET_RUN, scope: "rolledBack" });
  assert.deepEqual(plain.calls[0].options, { tokenFor: "discard-previous" });
  const ticked = setup({ data, draft: { re_confirmUnique: true } });
  action(ticked.node, "reembed-discard-rolledback").click();
  await ticked.dialogs[0].onConfirm();
  assert.equal(ticked.calls[0].request.confirmUniqueRows, true);
  assert.equal(Object.hasOwn(ticked.calls[0].request, "deleteStranded"), false);
  everyRequestValid([...plain.calls, ...ticked.calls]);
  const { t } = createTranslator("de");
  assert.match(t("mediaCode_discard_blocked_unique_rows", { n: 12 }), /12 Zeilen stehen nur in dieser Generation/);
});

test("discard dialog of a replaced generation names the number of rows that exist only there", () => {
  const data = withReembed(reembedStatus({ state: "rolled_back", can: { discardRolledBack: true }, latest: { discardPreview: { stranded: {}, bytes: null, uniqueRows: 17 } } }));
  const s = setup({ data });
  action(s.node, "reembed-discard-rolledback").click();
  assert.match(s.dialogs[0].body, /17 Zeilen stehen nur dort/);
});

test("clean-up: the check is a dry run, the real one sits behind a danger dialog", async () => {
  const s = setup({ data: withReembed(reembedStatus()) });
  action(s.node, "reembed-cleanup-apply").click();
  assert.equal(s.calls.length, 0);
  assert.equal(s.dialogs[0].danger, true);
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[0].request, { operation: "reembed", action: "cleanup", apply: true });
  everyRequestValid(s.calls);
});

test("every re-embedding request passes validateMediaRequest in its final form", async () => {
  const states = [
    ["planned", { run: true, cancel: true }], ["running", { pause: true }], ["ready_to_switch", { catchup: true, switch: true }],
    ["completed", { rollback: true, discardPrevious: true }], ["failed", { discardTarget: true }], ["rolled_back", { discardRolledBack: true }],
  ];
  const calls = [];
  for (const [state, can] of states) {
    const s = setup({ data: withReembed(reembedStatus({ state, can })), draft: { re_deleteStranded: true, re_confirmUnique: true, re_listSnapshots: true } });
    for (const key of ["reembed", "reembed-status", "reembed-run", "reembed-pause", "reembed-catchup", "reembed-cancel", "reembed-switch", "reembed-rollback", "reembed-discard-target", "reembed-discard-previous", "reembed-discard-rolledback", "reembed-cleanup", "reembed-cleanup-apply"]) {
      const node = action(s.node, key);
      if (!node) continue;
      node.click();
      while (s.dialogs.length) await s.dialogs.shift().onConfirm();
    }
    calls.push(...s.calls);
  }
  assert.ok(calls.length >= 12);
  everyRequestValid(calls);
});

test("the DOM shows numbers and codes only: no run id, no path, no token, no content", () => {
  const re = reembedStatus({ state: "completed", can: { switchback: true, rollback: true, discardPrevious: true }, register: { retained: [{ role: "previous", strandedRows: 6, discardPending: false, discarding: false }] } });
  re.latest.error = { code: "validation_failed" };
  re.latest.plan.rows[SECRET_PATH] = 99;
  const s = setup({ data: withReembed(re), last: { ok: true, code: "reembed_planned", text: "Geplant.", details: mediaResultDetails({ ok: true, code: "reembed_planned", token: "SECRET-TOKEN-VALUE", id: SECRET_RUN, report: { rows: { total: 3, migratable: 3 } }, estimate: { warnings: ["times_cpu_measured", SECRET_TEXT] } }, createTranslator("de").t, "de") } });
  const text = s.node.textContent;
  for (const leak of [SECRET_RUN, SECRET_PATH, SECRET_TEXT, "SECRET-TOKEN-VALUE", "media-run-0", "holiday"]) assert.equal(text.includes(leak), false, leak);
  assert.equal(s.node.querySelectorAll("input[type=password]").length, 0);
  assert.match(text, /umgeschaltet/);
  assert.match(text, /alte Generation: 6 Zeilen zurückgeblieben/);
  assert.doesNotMatch(text, /Stand \d/, "the register epoch is not shown");
  assert.match(text, /4 wartend \(Grenze 200 je Medienart, 1 abgewiesen\)/);
  assert.match(text, /Die Prüfung nach dem Umschalten ist fehlgeschlagen/);
  assert.match(text, /CPU-Messungen/);
});

test("profile row names the active and the configured profile, with a hint on a mismatch; the register epoch is not shown", () => {
  const same = setup({ data: withReembed(reembedStatus({ state: "completed" })) });
  const line = same.node.querySelector('[data-media-re="profile"]').textContent;
  assert.match(line, /aktiv p-media, konfiguriert p-media/);
  assert.doesNotMatch(line, /weicht ab|fehlt/);
  const split = setup({ data: withReembed({ ...reembedStatus({ state: "completed" }), profile: { activeId: "p-new", configuredId: "p-media", mismatch: true, activeMissing: false } }) });
  assert.match(split.node.querySelector('[data-media-re="profile"]').textContent, /aktiv p-new, konfiguriert p-media; weicht von der Einstellung ab/);
  const unsafe = setup({ data: withReembed({ ...reembedStatus({ state: "completed" }), profile: { activeId: "/root/x", configuredId: "p-media", mismatch: false, activeMissing: false } }) });
  const text = unsafe.node.querySelector('[data-media-re="profile"]').textContent;
  assert.equal(text.includes("/root/x"), false);
  assert.match(text, /aktiv —, konfiguriert p-media/);
  assert.doesNotMatch(same.node.querySelector('[data-media-re="register"]').textContent, /Stand/);
});

test("progress of a running copy: percent, rows, eta; paused and active are shown", () => {
  const s = setup({ data: withReembed(reembedStatus({ state: "running", can: { pause: true }, latest: { progress: { phase: "copy", pass: 2, rowsDone: 7, rowsTotal: 14, percent: 50, etaMs: 120000, paused: false, active: true } } })) });
  const line = s.node.querySelector('[data-media-re="progress"]').textContent;
  assert.match(line, /50 %/);
  assert.match(line, /7 von 14 Zeilen/);
  assert.match(line, /Durchgang 2/);
  assert.match(line, /noch etwa 2 min/);
  assert.match(line, /aktiv/);
});

test("N55-B-2: a copy cut off while validating is offered as a resume, not as a start", () => {
  const s = setup({ data: withReembed(reembedStatus({ state: "validating", can: { run: true } })) });
  assert.equal(action(s.node, "reembed-run").textContent, "Fortsetzen");
});

test("restart banner after switching: names the quiet-time restart; readers see the state line", () => {
  const data = withReembed(reembedStatus({ state: "completed", can: { switchback: true } }), { restartRequired: true });
  const admin = setup({ data });
  assert.match(admin.node.querySelector("[data-media-restart]").textContent, /Neustart bei Chat-Ruhe/);
  assert.match(admin.node.querySelector("[data-media-state]").textContent, /Neustart nötig/);
  const reader = setup({ admin: false, data });
  assert.match(reader.node.querySelector("[data-media-restart]").textContent, /Neustart bei Chat-Ruhe/);
  assert.match(reader.node.textContent, /umgeschaltet/);
  assert.equal(reader.node.querySelectorAll("button").length, 0);
  // Without the block nothing changes in the banner.
  assert.doesNotMatch(setup({ data: status({ top: { restartRequired: true } }) }).node.querySelector("[data-media-restart]").textContent, /Chat-Ruhe/);
});

test("answers of the new actions become readable lines without ids: preview, discard, clean-up, snapshots", () => {
  const { t } = createTranslator("de");
  const preview = mediaResultDetails({ ok: true, code: "reembed_switchback_preview", lostRows: { image: 4, audio: 2 }, changedRows: 3 }, t, "de").map(([k, v]) => `${k}: ${v}`).join("\n");
  assert.match(preview, /Verlorene Zeilen: Bild 4, Audio 2/);
  assert.match(preview, /Zeilen mit älterer Fassung: 3/);
  const discarded = mediaResultDetails({ ok: true, code: "reembed_discarded_previous", id: SECRET_RUN, strandedDeleted: 6, snapshots: { count: 3, newestAgeMs: 7_200_000, listed: true } }, t, "de").map(([k, v]) => `${k}: ${v}`).join("\n");
  assert.match(discarded, /Gelöschte Zeilen: 6/);
  assert.match(discarded, /Snapshots: 3 Snapshots, neuester 2 h alt/);
  assert.equal(discarded.includes(SECRET_RUN), false);
  const unique = mediaResultDetails({ ok: true, code: "reembed_discarded", scope: "rolledBack", uniqueRows: 5 }, t, "de");
  assert.deepEqual(unique, [["Zeilen nur in dieser Generation", "5"]]);
  const cleanup = mediaResultDetails({ ok: true, code: "reembed_cleanup", dryRun: true, candidates: { count: 2, bytes: 4000 }, removed: 0, failed: 0 }, t, "de").map(([k, v]) => `${k}: ${v}`).join("\n");
  assert.match(cleanup, /Aufräumen: 2/);
  assert.match(cleanup, /Gelöschte Zeilen 0/);
});

test("report lines: ready rows add up, estimate warnings are codes only", () => {
  const { t } = createTranslator("de");
  const res = {
    ok: true, code: "reembed_report",
    report: { schemaVersion: 1, rows: { total: 12, ready: 4, migratable: 5, blob_missing: 3 }, stayBehind: { blob_missing: { count: 3, ids: [SECRET_PATH] } } },
    estimate: { files: { image: 1, audio: 0 }, estimatedMs: { minMs: 1000, maxMs: 2000 }, egressBytes: 10, warnings: ["times_cpu_measured", "egress_external_host", "made up code", SECRET_TEXT, "unknown_code"] },
  };
  const lines = mediaResultDetails(res, t, "de");
  const text = lines.map(([k, v]) => `${k}: ${v}`).join("\n");
  assert.match(text, /Zeilen: gesamt 12; bereit 4; wandern 5; Kopie fehlt 3/);
  assert.match(text, /Hinweise: Die Zeiten sind CPU-Messungen.*Die Bytes verlassen den Rechner/);
  for (const leak of ["made up", "unknown_code", SECRET_TEXT, SECRET_PATH]) assert.equal(text.includes(leak), false, leak);
  assert.equal(createTranslator("en").t("mediaRe_state_ready"), "ready");
});

test("polling: a copy pass, a switch or a way back keeps the fast cadence; idle media do not", async () => {
  const { isLiveActivityActive, isMediaReembedActive, resolvePollDelayMs } = await import("../dist/control-ui/jev-key/app.js");
  const active = (latest) => ({ reembed: { latest } });
  assert.equal(isMediaReembedActive(null), false);
  assert.equal(isMediaReembedActive(active({ state: "running", progress: { active: true } })), true);
  assert.equal(isMediaReembedActive(active({ state: "running", progress: { active: false } })), false);
  for (const state of ["switching", "rolling_back", "rollback_planned"]) assert.equal(isMediaReembedActive(active({ state })), true, state);
  assert.equal(isMediaReembedActive(active({ state: "completed" })), false);
  assert.equal(isLiveActivityActive({ x: 1 }, {}, active({ state: "switching" })), true);
  assert.equal(isLiveActivityActive({ x: 1 }, {}, active({ state: "completed" })), false);
  assert.equal(resolvePollDelayMs("auto", { x: 1 }, {}, active({ state: "switching" })), 3000);
});

test("runMedia keeps the token inside: fetches it first, sends it once, never writes it to state, DOM or toasts", async () => {
  const { mountPlur1busApp } = await import("../dist/control-ui/jev-key/app.js");
  const { buildRichMockPayload, createMockHost, flushMicrotasks } = await import("./helpers/native-spa-harness.js");
  const TOKEN = "TOKEN-must-stay-hidden-123";
  const payload = buildRichMockPayload({ writeMode: "all", language: "de" });
  const sent = [];
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: payload, locale: "de" });
  const base = mock.host.request.bind(mock.host);
  let mediaStatus = withReembed(reembedStatus({ state: "planned", can: { run: true, cancel: true } }));
  mock.host.request = async (method, params) => {
    if (method === "plur1bus.media.status") return mediaStatus;
    if (method === "plur1bus.media.admin") {
      sent.push(params);
      validateMediaRequest(params);
      if (params.action === "token") return { ok: true, code: "reembed_token_issued", id: params.id, token: TOKEN, expiresAt: 1 };
      if (params.action === "run") { mediaStatus = withReembed(reembedStatus({ state: "running", can: { pause: true }, latest: { progress: { phase: "copy", pass: 1, rowsDone: 1, rowsTotal: 14, percent: 7, etaMs: 1000, paused: false, active: true } } })); return { ok: true, code: "reembed_started", id: params.id, state: "running" }; }
    }
    if (method === "plur1bus.instance.status") return { configured: false };
    return base(method, params);
  };
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
  try {
    await flushMicrotasks();
    const run = container.querySelector('[data-media-action="reembed-run"]');
    assert.ok(run, "the run button is shown for the planned state");
    run.click();
    await flushMicrotasks();
    const confirm = container.querySelectorAll("button").find((button) => button.textContent === createTranslator("de").t("confirm"));
    assert.ok(confirm, "the dialog has a confirm button");
    confirm.click();
    await flushMicrotasks(12);
    assert.deepEqual(sent.map((p) => p.action), ["token", "run"], "token first, then the run, nothing else");
    assert.deepEqual(sent[0], { operation: "reembed", action: "token", id: SECRET_RUN, for: "run" });
    assert.equal(sent[1].token, TOKEN);
    assert.equal(container.textContent.includes(TOKEN), false, "the token is not in the DOM");
    assert.equal(JSON.stringify(mock.rpcCalls.filter((call) => call.method !== "plur1bus.media.admin")).includes(TOKEN), false);
    assert.match(container.querySelector("[data-media-result]").textContent, /Re-Embedding gestartet/);
    // The result is in the card once; the toast is only a short sign.
    assert.match(container.textContent, /Erledigt\./);
    assert.equal((container.textContent.match(/Re-Embedding gestartet/g) || []).length, 1);
    // The status now says: running and active, so the live cadence is on.
    assert.match(container.querySelector('[data-media-re="progress"]').textContent, /7 %/);
  } finally { handle.dispose(); }
});

test("runMedia without a token from the server does not send the main request", async () => {
  const { mountPlur1busApp } = await import("../dist/control-ui/jev-key/app.js");
  const { buildRichMockPayload, createMockHost, flushMicrotasks } = await import("./helpers/native-spa-harness.js");
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: buildRichMockPayload({ writeMode: "all", language: "de" }), locale: "de" });
  const base = mock.host.request.bind(mock.host);
  const sent = [];
  mock.host.request = async (method, params) => {
    if (method === "plur1bus.media.status") return withReembed(reembedStatus({ state: "ready_to_switch", can: { switch: true } }));
    if (method === "plur1bus.media.admin") { sent.push(params.action); return { ok: false, code: "token_expired" }; }
    if (method === "plur1bus.instance.status") return { configured: false };
    return base(method, params);
  };
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
  try {
    await flushMicrotasks();
    container.querySelector('[data-media-action="reembed-switch"]').click();
    await flushMicrotasks();
    container.querySelectorAll("button").find((button) => button.textContent === createTranslator("de").t("confirm")).click();
    await flushMicrotasks(12);
    assert.deepEqual(sent, ["token"]);
    assert.match(container.querySelector("[data-media-result]").textContent, /Die Bestätigung ist abgelaufen/);
  } finally { handle.dispose(); }
});

test("runMedia: the switch-back preview shows no done toast; the confirmed switch back does", async () => {
  const { mountPlur1busApp } = await import("../dist/control-ui/jev-key/app.js");
  const { buildRichMockPayload, createMockHost, flushMicrotasks } = await import("./helpers/native-spa-harness.js");
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: buildRichMockPayload({ writeMode: "all", language: "de" }), locale: "de" });
  const base = mock.host.request.bind(mock.host);
  const sent = [];
  mock.host.request = async (method, params) => {
    if (method === "plur1bus.media.status") return withReembed(reembedStatus({ state: "completed", can: { switchback: true } }));
    if (method === "plur1bus.media.admin") {
      sent.push(params.action);
      return params.action === "switchbackPreview"
        ? { ok: true, code: "reembed_switchback_preview", lostRows: { image: 7, audio: 2 }, changedRows: 15 }
        : { ok: true, code: "reembed_rolled_back" };
    }
    if (method === "plur1bus.instance.status") return { configured: false };
    return base(method, params);
  };
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
  const done = createTranslator("de").t("mediaToastDone");
  try {
    await flushMicrotasks();
    container.querySelector('[data-media-field="re_ackLost"]').click();
    await flushMicrotasks();
    container.querySelector('[data-media-action="reembed-switchback"]').click();
    await flushMicrotasks(12);
    assert.deepEqual(sent, ["switchbackPreview"]);
    assert.match(container.textContent, /9 Zeilen gehen verloren, 15 Zeilen verlieren ihre neuere Fassung/, "the dialog is open");
    assert.equal(container.textContent.includes(done), false, "no done toast behind the dialog");
    container.querySelectorAll("button").find((button) => button.textContent === createTranslator("de").t("confirm")).click();
    await flushMicrotasks(12);
    assert.deepEqual(sent, ["switchbackPreview", "switchback"]);
    assert.equal(container.textContent.includes(done), true, "the confirmed action shows its short toast");
  } finally { handle.dispose(); }
});

test("every refusal code of the media switch has a mediaCode text in English and German", async () => {
  const { PASS_CODES } = await import("../lib/media/reembed-switch.js");
  const { readFileSync } = await import("node:fs");
  const literal = [...readFileSync(new URL("../lib/media/reembed-switch.js", import.meta.url), "utf8").matchAll(/refuse\("([a-z_]+)"/g)].map((m) => m[1]);
  for (const lang of ["en", "de"]) {
    const t = createTranslator(lang).t;
    for (const code of new Set([...PASS_CODES, ...literal, "provider_unavailable", "provider_quota_exhausted", "target_damaged"])) assert.notEqual(t(`mediaCode_${code}`, { code }), `mediaCode_${code}`, `${lang}: ${code}`);
  }
});

test("start and discard-target dialogs name the target, the bytes that leave and the size on disk", () => {
  const planned = setup({ data: withReembed(reembedStatus({ state: "planned", can: { run: true, cancel: true }, latest: { plan: { rows: { total: 4, migratable: 4 }, profile: "qwen3-vl-2b.q4", egressBytes: 2048 } } })) });
  action(planned.node, "reembed-run").click();
  assert.match(planned.dialogs[0].body, /qwen3-vl-2b\.q4/);
  assert.match(planned.dialogs[0].body, /Bytes des Plans: 2 kB/);
  const failed = setup({ data: withReembed(reembedStatus({ state: "failed", can: { discardTarget: true }, latest: { discardPreview: { stranded: {}, bytes: 5 * 1024 * 1024 } } })) });
  action(failed.node, "reembed-discard-target").click();
  assert.match(failed.dialogs[0].body, /\(5,2 MB auf der Platte\)/);
});

test("clean-up: the age of a target (graceDays, 0 to 3650) goes into the check and the real run; a wrong value sends nothing and names the field", async () => {
  const s = setup({ data: withReembed(reembedStatus()) });
  assert.ok(field(s.node, "re_graceDays"), "the card offers the field");
  type(s.node, "re_graceDays", "30");
  action(s.node, "reembed-cleanup").click();
  assert.deepEqual(s.calls[0].request, { operation: "reembed", action: "cleanup", graceDays: 30 });
  action(s.node, "reembed-cleanup-apply").click();
  await s.dialogs[0].onConfirm();
  assert.deepEqual(s.calls[1].request, { operation: "reembed", action: "cleanup", graceDays: 30, apply: true });
  type(s.node, "re_graceDays", "0");
  action(s.node, "reembed-cleanup").click();
  assert.deepEqual(s.calls[2].request, { operation: "reembed", action: "cleanup", graceDays: 0 }, "0 is a valid age");
  everyRequestValid(s.calls);
  for (const bad of ["3651", "-1", "1.5", "abc"]) {
    const n = s.calls.length;
    const dialogs = s.dialogs.length;
    type(s.node, "re_graceDays", bad);
    action(s.node, "reembed-cleanup").click();
    action(s.node, "reembed-cleanup-apply").click();
    assert.equal(s.calls.length, n, `${bad}: nothing sent`);
    assert.equal(s.dialogs.length, dialogs, `${bad}: no dialog`);
    assert.equal(s.state.mediaDraft.error, "graceDays");
  }
  assert.match(s.t("mediaInvalid_graceDays"), /0 bis 3650/);
  assert.match(createTranslator("en").t("mediaInvalid_graceDays"), /0 to 3650/);
});

test("switch dialog: the rows that stay behind are listed per state, not only as a sum", () => {
  const s = setup({ data: withReembed(reembedStatus({ state: "ready_to_switch", can: { switch: true } })) });
  action(s.node, "reembed-switch").click();
  const body = s.dialogs[0].body;
  assert.match(body, /6 Zeilen bleiben zurück \(/);
  for (const [name, count] of [["blob_missing", 2], ["no_decoder", 3], ["rejected", 1]]) assert.ok(body.includes(`${s.t(`mediaRe_state_${name}`)} ${count}`), `${name} ${count} is named`);
});
