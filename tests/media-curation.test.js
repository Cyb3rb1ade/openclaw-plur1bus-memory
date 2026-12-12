import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const corpus = await import(pathToFileURL(join(ROOT, "bench/lib/media-corpus.mjs")).href);
const cli = await import(pathToFileURL(join(ROOT, "bench/media-bench.mjs")).href);

const img = (id, extra = {}) => ({ id, modality: "image", group: "scene", license: "CC0", source: { collection: "bilder", url: `https://upload.wikimedia.org/${id}.jpg` }, distractor: false, goldState: "auto", gold: { description: "Blick auf die Stadt" , queries: ["alte Anfrage"] }, ...extra });
const needs = (id, extra = {}) => img(id, { distractor: true, goldState: "needs-curation", goldStateReason: "language", gold: undefined, ...extra });
const col = { id: "bilder", kind: "commons-category", category: "Category:X", modality: "image", goldFrom: "description", count: 5, license: "per-file" };
const manifest = (curation, items = []) => ({ version: 1, language: "de", items, collections: [col], ...(curation ? { curation } : {}) });

describe("applyCuration", () => {
  test("ohne curation: dieselbe Liste", () => {
    const items = [img("a")];
    const r = corpus.applyCuration(items, undefined);
    assert.equal(r.items, items);
    assert.deepEqual(r.unknownIds, []);
  });
  test("items setzt Anfragen, Eigennamen, Zustand; Beschreibung bleibt; Eingabe unveraendert", () => {
    const items = [needs("a", { gold: { description: "Dom" } })];
    const snap = JSON.stringify(items);
    const r = corpus.applyCuration(items, { version: 1, items: { a: { queries: ["Wo steht der Dom?"], properNames: ["Kölner Dom"], check: "blind-pick" } } });
    const o = r.items[0];
    assert.equal(o.distractor, false);
    assert.equal(o.goldState, "curated");
    assert.equal("goldStateReason" in o, false);
    assert.deepEqual(o.gold, { description: "Dom", queries: ["Wo steht der Dom?"], properNames: ["Kölner Dom"] });
    assert.equal(JSON.stringify(items), snap);
    assert.deepEqual(r.stats, { curated: 1, queries: 1, excluded: {} });
  });
  test("items ersetzt vorhandene Anfragen, properNames bleiben ohne Angabe", () => {
    const r = corpus.applyCuration([img("a", { gold: { queries: ["alt"], properNames: ["X"] } })], { items: { a: { queries: ["neu"] } } });
    assert.deepEqual(r.items[0].gold, { queries: ["neu"], properNames: ["X"] });
  });
  test("exclude entfernt ganz, zaehlt je Grund", () => {
    const r = corpus.applyCuration([img("a"), needs("b"), img("c")], { exclude: { a: "persons", b: "broken" } });
    assert.deepEqual(r.items.map((i) => i.id), ["c"]);
    assert.deepEqual(r.stats.excluded, { persons: 1, broken: 1 });
  });
  test("autoGold drop: nur Kuratierte behalten Gold", () => {
    const items = [img("a"), img("b"), needs("c"), img("d", { source: { collection: "andere", url: "https://upload.wikimedia.org/d.jpg" } })];
    const r = corpus.applyCuration(items, { collections: { bilder: { autoGold: "drop" } }, items: { a: { queries: ["Q a"] } } });
    const by = Object.fromEntries(r.items.map((i) => [i.id, i]));
    assert.equal(by.a.goldState, "curated");
    assert.equal(by.b.distractor, true);
    assert.equal(by.b.goldState, "needs-curation");
    assert.equal(by.b.goldStateReason, "not-curated");
    assert.equal(by.c.goldStateReason, "language");
    assert.equal(by.d.distractor, false);
  });
  test("autoGold keep laesst alles", () => {
    const items = [img("b")];
    assert.deepEqual(corpus.applyCuration(items, { collections: { bilder: { autoGold: "keep" } } }).items, items);
  });
  test("unbekannte Ids werden gemeldet, kein Fehler", () => {
    const r = corpus.applyCuration([img("a")], { items: { x: { queries: ["q"] } }, exclude: { y: "broken" } });
    assert.deepEqual(r.unknownIds.sort(), ["x", "y"]);
    assert.equal(r.items.length, 1);
  });
  test("countNeedsCuration und manifestGaps sehen die Kuratierung", () => {
    const resolved = [needs("a"), needs("b"), img("c")];
    const cur = { items: { a: { queries: ["qa", "qa2"] } }, exclude: { b: "off-topic" } };
    const items = corpus.applyCuration(resolved, cur).items;
    assert.equal(corpus.countNeedsCuration(items).total, 0);
    const m = { ...manifest(cur), targets: { queries: 3, images: 2 } };
    const g = corpus.manifestGaps(m, resolved);
    assert.equal(g.have.images, 2);
    assert.equal(g.have.queries, 3 );
    assert.ok(!g.lines.some((l) => /Luecke queries|Luecke images/.test(l)), g.lines.join("\n"));
  });
  test("Wahrzeichen ohne properNames: Luecke, kein Fehler", () => {
    const resolved = [needs("a", { group: "landmark" }), needs("b", { group: "landmark" })];
    const m = manifest({ version: 1, items: { a: { queries: ["q a"], properNames: ["Tor"] }, b: { queries: ["q b"] } } });
    assert.deepEqual(corpus.validateManifest(m), []);
    const g = corpus.manifestGaps(m, resolved);
    assert.ok(g.lines.some((l) => /1 Wahrzeichen ohne properNames/.test(l)), g.lines.join("\n"));
  });
  test("manifestGaps und corpusItems ohne curation unveraendert", () => {
    const resolved = [img("a"), needs("b")];
    const dir = makeTempDir("media-curation-plain-");
    writeFileSync(join(dir, "resolved.json"), JSON.stringify({ items: resolved }));
    assert.deepEqual(corpus.corpusItems(manifest(null), dir), JSON.parse(JSON.stringify(resolved)));
    const g = corpus.manifestGaps(manifest(null), resolved);
    assert.ok(!g.lines.some((l) => /Eigennamen/.test(l)));
  });
  test("corpusItems wendet an, resolved.json bleibt roh", () => {
    const dir = makeTempDir("media-curation-corpus-");
    const raw = JSON.stringify({ items: [img("a"), needs("b")] });
    writeFileSync(join(dir, "resolved.json"), raw);
    const items = corpus.corpusItems(manifest({ version: 1, items: { b: { queries: ["Frage b"] } }, exclude: { a: "duplicate" } }), dir);
    assert.deepEqual(items.map((i) => [i.id, i.goldState]), [["b", "curated"]]);
    assert.equal(readFileSync(join(dir, "resolved.json"), "utf8"), raw);
  });
});

describe("validateManifest curation", () => {
  const ok = { version: 1, items: { a: { queries: ["Frage eins", "Frage zwei"], properNames: ["X"], check: "blind-pick" } }, exclude: { b: "persons" }, collections: { bilder: { autoGold: "drop" } } };
  test("gueltig", () => assert.deepEqual(corpus.validateManifest(manifest(ok)), []));
  const bad = (curation, re, items) => { const p = corpus.validateManifest(manifest(curation, items)); assert.ok(p.some((x) => re.test(x)), p.join("\n")); };
  test("Befunde", () => {
    bad({ ...ok, version: 2 }, /curation.version/);
    bad({ version: 1, items: { "Bad Id": { queries: ["q"] } } }, /id ungueltig/);
    bad({ version: 1, items: { a: { queries: [] } } }, /queries braucht/);
    bad({ version: 1, items: { a: { queries: ["1", "2", "3", "4"] } } }, /queries braucht/);
    bad({ version: 1, items: { a: { queries: [" "] } } }, /queries braucht/);
    bad({ version: 1, items: { a: { queries: ["x".repeat(201)] } } }, /queries braucht/);
    bad({ version: 1, items: { a: { queries: ["q"], properNames: [1] } } }, /properNames/);
    bad({ version: 1, exclude: { b: "boring" } }, /Grund/);
    bad({ version: 1, collections: { bilder: { autoGold: "all" } } }, /autoGold/);
    bad({ version: 1, collections: { nix: { autoGold: "drop" } } }, /Sammlung gibt es nicht/);
    bad({ version: 1, items: { a: { queries: ["q"] } }, exclude: { a: "broken" } }, /steht auch in curation.items/);
  });
  test("doppelte Anfragen: untereinander, innerhalb, und gegen Manifest-items", () => {
    bad({ version: 1, items: { a: { queries: ["Der  Dom"] }, b: { queries: ["der dom"] } } }, /Anfrage doppelt/);
    bad({ version: 1, items: { a: { queries: ["Dom", " DOM "] } } }, /Anfrage doppelt/);
    const own = { id: "m1", modality: "image", license: "CC0", source: { url: "https://upload.wikimedia.org/m1.jpg" }, gold: { queries: ["Das Tor"] } };
    bad({ version: 1, items: { a: { queries: ["das  tor"] } } }, /Anfrage doppelt/, [own]);
  });
});

describe("CLI mit curation", () => {
  const page = (n, title, desc) => ({ pageid: n, title, imageinfo: [{ url: `https://upload.wikimedia.org/${title}`, mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC0" }, ImageDescription: { value: desc } } }] });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  test("fetch laedt Ausgeschlossene nicht, resolved bleibt roh; validate meldet die Zeile", async () => {
    const dir = makeTempDir("media-curation-cli-");
    const path = join(dir, "m.json");
    const base = { version: 1, language: "de", items: [], collections: [col] };
    writeFileSync(path, JSON.stringify(base));
    const pages = { 1: page(1, "File:a.jpg", "Blick auf die Stadt und den Berg"), 2: page(2, "File:b.jpg", "Blick auf den Hafen und das Meer") };
    const urls = [];
    const f = async (url) => {
      if (String(url).includes("commons.wikimedia.org")) return { ok: true, json: async () => ({ query: { pages } }) };
      urls.push(String(url));
      return { ok: true, headers: new Map(), arrayBuffer: async () => jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.length) };
    };
    const first = [];
    await cli.main(["fetch", "--yes-download", "--manifest", path, "--data-dir", dir], { log: (l) => first.push(l), fetch: f, pauseMs: 0 });
    const raw = readFileSync(join(dir, "resolved.json"), "utf8");
    const ids = JSON.parse(raw).items.map((i) => i.id);
    assert.equal(ids.length, 2, first.join("\n"));
    assert.equal(urls.length, 2);
    // Zweiter Lauf mit Kuratierung in neuem Datenverzeichnis
    const dir2 = makeTempDir("media-curation-cli2-");
    writeFileSync(path, JSON.stringify({ ...base, curation: { version: 1, items: { [ids[0]]: { queries: ["Welches Bild zeigt die Stadt?"] } }, exclude: { [ids[1]]: "persons" }, collections: { bilder: { autoGold: "drop" } } } }));
    urls.length = 0;
    const lines = [];
    await cli.main(["fetch", "--yes-download", "--manifest", path, "--data-dir", dir2], { log: (l) => lines.push(l), fetch: f, pauseMs: 0 });
    assert.equal(urls.length, 1, lines.join("\n"));
    assert.deepEqual(JSON.parse(readFileSync(join(dir2, "resolved.json"), "utf8")).items.map((i) => i.id), ids);
    assert.equal(existsSync(join(dir2, "files")), true);
    const v = [];
    assert.equal(await cli.main(["validate", "--manifest", path, "--data-dir", dir2], { log: (l) => v.push(l) }), 0);
    assert.ok(v.includes('Kuratierung: 1 Eintraege, 1 Anfragen, ausgeschlossen 1 {"persons":1}, unbekannte Ids 0'), v.join("\n"));
    assert.ok(v.some((l) => /needs-curation 0/.test(l)), v.join("\n"));
  });
  test("validate ohne curation gibt keine Kuratierungszeile aus", async () => {
    const dir = makeTempDir("media-curation-none-");
    const path = join(dir, "m.json");
    writeFileSync(path, JSON.stringify(manifest(null)));
    const v = [];
    await cli.main(["validate", "--manifest", path, "--data-dir", dir], { log: (l) => v.push(l) });
    assert.ok(!v.some((l) => /Kuratierung/.test(l)));
  });
});
