import { test } from "node:test";
import assert from "node:assert/strict";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { describeMediaSpace } from "../lib/media/view.js";
import { createControlUiHttpHandler } from "../lib/setup/control-ui-plugin-runtime.js";
import { createFormTokenStore } from "../lib/setup/control-ui-write.js";

async function page(projection, write = null) {
  let html;
  const handler = createControlUiHttpHandler({ getProjection: async () => projection, write });
  await handler({ method: "GET", headers: { host: "localhost" } }, { setHeader() {}, end(body) { html = body; } });
  return html;
}

const RAW = { enabled: true, modalities: { image: true, audio: false }, capture: { mode: "shadow", chatKinds: { direct: true, group: false } }, describe: { enabled: true, maxPerHour: 5 } };
const worker = (extra = {}) => ({
  status: () => ({ running: true, capture: "shadow", counters: { embedded: 7, rejected: 2, deferred: 1, blobMissing: 3, secretPath: "/root/x" }, agents: [{ agentId: "main", queued: 4, describeQueued: 2, path: "/root/secret" }], ...extra }),
});
const instance = {
  configured: true,
  instance: { endpoints: [{ id: "gpu1", host: "gpu.example", media: {
    embedding: { enabled: true, profile: "p", modalities: ["image"], egress: { acknowledged: true }, capabilities: { image: { ok: true, verified: "canary" } } },
    description: { enabled: true, egress: { acknowledged: false }, capabilities: null },
  } }, { id: "plain", host: "t.example" }] },
};

test("without a mediaSpace block: no view, no projection key, unchanged page", async () => {
  for (const raw of [undefined, null]) assert.equal(await describeMediaSpace({ raw }), null);
  const base = buildControlPlaneProjection({ config: {} });
  const withNull = buildControlPlaneProjection({ config: {}, mediaSpace: null });
  assert.ok(!Object.hasOwn(withNull, "mediaSpace"));
  assert.deepEqual(withNull, base);
  const html = await page(withNull);
  assert.equal(html, await page(base));
  assert.doesNotMatch(html, /Medienraum|data-media-card/);
});

test("with a block: states and counters, no contents, no host, no path", async () => {
  const view = await describeMediaSpace({ raw: RAW, worker: worker(), instanceSnapshot: instance });
  assert.equal(view.mode, "shadow");
  assert.deepEqual(view.endpoints.map((e) => e.id), ["gpu1"]);
  const json = JSON.stringify(view);
  for (const leak of ["/root", "secretPath", "gpu.example"]) assert.ok(!json.includes(leak), leak);
  const projection = buildControlPlaneProjection({ config: {}, mediaSpace: view });
  assert.deepEqual(projection.mediaSpace, view);
  for (const write of [null, { mode: "all", applyAction: async () => ({ code: "denied_value" }), tokens: createFormTokenStore() }]) {
    const html = await page(projection, write);
    assert.match(html, /<h2 id="media-space-title">Medienraum<\/h2>/);
    const card = html.slice(html.indexOf('id="media-space"'), html.indexOf("</section>", html.indexOf('id="media-space"')));
    assert.match(card, /Shadow/);
    assert.match(card, /7 \/ 2 \/ 1/);
    assert.match(card, /<th scope="row">main<\/th><td>4<\/td><td>2<\/td>/);
    assert.match(card, /Bild: gespeichert/);
    // Same words as the app card.
    assert.match(card, /<th scope="row">Aufnahme<\/th>/);
    assert.match(card, /<th scope="row">ffmpeg<\/th>/);
    assert.match(card, /Blob fehlt/);
    assert.match(card, /Egress Embedding/);
    assert.match(card, /Medien unbegrenzt; Archiv 30 Tage/);
    assert.match(card, /nicht bestätigt/);
    assert.match(card, /Fehlende Betriebsgrenzen<\/th><td>Dateigröße, /);
    assert.doesNotMatch(card, /maxFileBytes/);
    assert.match(card, /openclaw plur1bus media/);
    assert.doesNotMatch(card, /<form|<button|\/root|gpu\.example/);
    assert.ok(html.indexOf('id="media-space"') > html.indexOf('id="local-instance"') || !html.includes('id="local-instance"'));
  }
});

test("a block without a running worker or with an invalid value renders a quiet card", async () => {
  const off = await describeMediaSpace({ raw: { enabled: false } });
  assert.equal(off.mode, "off");
  assert.equal(off.worker, null);
  assert.match(await page(buildControlPlaneProjection({ config: {}, mediaSpace: off })), /Medienraum/);
  const bad = await describeMediaSpace({ raw: { enabled: "yes" } });
  assert.deepEqual(bad, { invalid: true });
  assert.match(await page(buildControlPlaneProjection({ config: {}, mediaSpace: bad })), /ungültig/);
});

test("rendering escapes hostile values", async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const html = await page({ schemaVersion: 2, mediaSpace: {
    enabled: true, mode: "shadow", modalities: {}, chatKinds: {}, limitsMissing: [evil], shadow: { [evil]: 1 },
    worker: { running: true, counters: {}, agents: [{ agentId: evil, queued: 1 }] },
    endpoints: [{ id: evil, embedding: { egress: true, enabled: true, canary: { image: evil } } }],
  } });
  assert.ok(html.includes('id="media-space"'));
  assert.ok(!html.includes(evil));
});

test("view builder reads nothing for a worker that throws", async () => {
  const view = await describeMediaSpace({ raw: RAW, worker: { status() { throw new Error("/root/boom"); } } });
  assert.equal(view.worker, null);
  assert.ok(!JSON.stringify(view).includes("boom"));
});

test("shadow counters speak German like the app card, spacing and scroll wrappers are in place", async () => {
  const projection = buildControlPlaneProjection({ config: {}, mediaSpace: { enabled: true, mode: "shadow", modalities: {}, chatKinds: {}, limitsMissing: [], shadow: { wouldQueue: 4, brandNew: 1 },
    worker: { running: true, counters: {}, agents: [{ agentId: "main", queued: 1, describeQueued: 0 }] }, endpoints: [{ id: "g", embedding: { egress: true, enabled: true, canary: {} } }] } });
  const html = await page(projection);
  const card = html.slice(html.indexOf('id="media-space"'), html.indexOf("</section>", html.indexOf('id="media-space"')));
  assert.match(card, /<th scope="row">würde einreihen<\/th><td>4<\/td>/);
  assert.match(card, /<th scope="row">brandNew<\/th>/);
  assert.doesNotMatch(card, /wouldQueue/);
  assert.equal((card.match(/<h3 class="media-sub">/g) || []).length, 3);
  assert.equal((card.match(/<div class="table-wrap media-table">/g) || []).length, 4);
  assert.match(html, /\.media-sub \{ margin-top: 18px; \}/);
  assert.match(html, /\.table-wrap \{ overflow-x: auto;/);
  const { MESSAGES } = await import("../dist/control-ui/jev-key/i18n.js").catch(() => ({}));
  void MESSAGES;
  const { createTranslator } = await import("../dist/control-ui/jev-key/i18n.js");
  const de = createTranslator("de").t;
  for (const [name, label] of [["wouldQueue", "würde einreihen"], ["skippedTooLarge", "übersprungen (zu groß)"], ["statOk", "Datei geprüft"]]) assert.equal(de(`mediaShadow_${name}`), label);
});

test("re-embedding row: read-only, states and numbers, restartRequired visible, no form or button", async () => {
  const reembed = { configured: true, register: { epoch: 4, retained: [{ role: "previous", strandedRows: 6 }] }, profile: { activeId: "p-new", configuredId: "p-old", mismatch: true, activeMissing: false }, latest: { state: "completed", plan: { rows: { total: 20, migratable: 14 } }, discardPreview: { stranded: { blob_missing: 2, no_decoder: 4 } } } };
  const view = await describeMediaSpace({ raw: RAW, worker: worker(), reembed, restartRequired: true });
  const html = await page(buildControlPlaneProjection({ config: {}, mediaSpace: view }), { mode: "all", applyAction: async () => ({ code: "denied_value" }), tokens: createFormTokenStore() });
  const card = html.slice(html.indexOf('id="media-space"'), html.indexOf("</section>", html.indexOf('id="media-space"')));
  assert.match(card, /<th scope="row">Re-Embedding<\/th><td>umgeschaltet; Neustart nötig: ja; Zeilen 14 von 20; zurückgeblieben 6<\/td>/);
  assert.doesNotMatch(card, /Stand \d/, "the register epoch moves by several writes per discard and is not shown");
  assert.match(card, /<th scope="row">Profil<\/th><td>aktiv p-new, konfiguriert p-old; weicht von der Einstellung ab<\/td>/);
  assert.doesNotMatch(card, /<form|<button|<input|\/root|media-run/);
  // Without the block the row is absent.
  const plain = await describeMediaSpace({ raw: RAW, worker: worker() });
  const plainHtml = await page(buildControlPlaneProjection({ config: {}, mediaSpace: plain }));
  assert.doesNotMatch(plainHtml.slice(plainHtml.indexOf('id="media-space"')), /<th scope="row">Re-Embedding/);
});

test("the badge of the card speaks German; the column headings do not break inside a word", async () => {
  const badge = async (mediaSpace) => {
    const html = await page(buildControlPlaneProjection({ config: {}, mediaSpace }));
    const card = html.slice(html.indexOf('id="media-space"'), html.indexOf("</section>", html.indexOf('id="media-space"')));
    return { html, head: card.slice(0, card.indexOf("</div>\n")) };
  };
  assert.match((await badge(await describeMediaSpace({ raw: RAW, worker: worker() }))).head, /<span class="badge badge-current">aktiv<\/span>/);
  assert.match((await badge(await describeMediaSpace({ raw: { enabled: false } }))).head, /<span class="badge badge-disabled">aus<\/span>/);
  const invalid = await badge({ invalid: true });
  assert.match(invalid.head, /<span class="badge badge-invalid">ungültig<\/span>/);
  assert.doesNotMatch(invalid.head, />(current|disabled|invalid)</);
  assert.match(invalid.html, /\.table-wrap thead th, \.media-table thead th \{ overflow-wrap: normal; word-break: keep-all;/);
});
