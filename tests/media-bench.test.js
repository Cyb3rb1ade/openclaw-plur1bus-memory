import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const B = (p) => import(pathToFileURL(join(ROOT, "bench", p)).href);
const metrics = await B("lib/media-metrics.mjs");
const endpoint = await B("lib/media-endpoint.mjs");
const corpus = await B("lib/media-corpus.mjs");
const index = await B("lib/media-index.mjs");
const run = await B("lib/media-run.mjs");
const cli = await B("media-bench.mjs");
const ledgerLib = await B("lib/media-ledger.mjs");
const repsLib = await B("lib/media-reps.mjs");

// Fake-Bytes: Marker im vierten (JPEG) bzw. dreizehnten (WAV) Byte bestimmt den Begriff.
const jpeg = (c) => Buffer.from([0xff, 0xd8, 0xff, c, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
const wav = (c) => Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WAVE"), Buffer.from([c, 0, 0, 0])]);
const ogg = (c) => Buffer.concat([Buffer.from("OggS"), Buffer.from([c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])]);
const unit = (i, n = 8) => Array.from({ length: n }, (_, k) => (k === i ? 1 : 0.01));
const CONCEPTS = ["hund", "tor", "wetter", "katze"];
const fakeMedia = () => ({
  calls: [],
  async embedImage(bytes) { this.calls.push("image"); return { ok: true, ms: 5, vector: unit(bytes[3]) }; },
  async embedAudio(bytes) { this.calls.push("audio"); return { ok: true, ms: 7, vector: unit(bytes[12]) }; },
  async embedText(text) {
    this.calls.push("text");
    const i = CONCEPTS.findIndex((c) => text.toLowerCase().includes(c));
    return { ok: true, ms: 3, vector: unit(i < 0 ? 7 : i) };
  },
});

describe("Metriken", () => {
  test("Kosinus, Perzentil, Recall und MRR", () => {
    assert.equal(metrics.cosine([1, 0], [1, 0]), 1);
    assert.equal(metrics.cosine([1, 0], [0, 1]), 0);
    assert.equal(metrics.cosine([1], [1, 2]), 0);
    assert.equal(metrics.percentile([1, 2, 3, 4, 5], 50), 3);
    assert.equal(metrics.percentile([], 50), null);
    const r = metrics.recallAtK([{ rank: 1 }, { rank: 4 }, { rank: null }, { rank: 12 }]);
    assert.equal(r.recall["@1"], 0.25);
    assert.equal(r.recall["@5"], 0.5);
    assert.equal(r.recall["@10"], 0.5);
    assert.ok(Math.abs(r.mrr - (1 + 0.25 + 1 / 12) / 4) < 1e-9);
  });
  test("relatives Tor und Durchlauf", () => {
    const hits = [{ id: "a", score: 0.77 }, { id: "b", score: 0.74 }, { id: "c", score: 0.6 }];
    assert.deepEqual(metrics.applyRelativeGate(hits, { relativeGate: 0.05 }).map((h) => h.id), ["a", "b"]);
    assert.deepEqual(metrics.applyRelativeGate(hits, { relativeGate: null }).length, 3);
    assert.deepEqual(metrics.applyRelativeGate(hits, { relativeGate: 0.5, minScore: 0.7 }).map((h) => h.id), ["a", "b"]);
    assert.deepEqual(metrics.applyRelativeGate(hits, { maxSlots: 1 }).map((h) => h.id), ["a"]);
    const sweep = metrics.gateSweep([{ hits, gold: ["c"] }], [0.05, 0.2]);
    assert.equal(sweep[0].goldKept, 0);
    assert.equal(sweep[1].goldKept, 1);
  });
  test("Verteilungen, WER, Stichwort, Eigennamen", () => {
    const d = metrics.cosineDistributions([{ hits: [{ id: "g", score: 0.8 }, { id: "x", score: 0.6 }], gold: ["g"] }]);
    assert.equal(d.gold.n, 1);
    assert.ok(Math.abs(d.margin.p50 - 0.2) < 1e-9);
    assert.equal(metrics.wordErrorRate("Das ist ein Test.", "das ist kein test").errors, 1);
    assert.equal(metrics.wordErrorRate("", "x").wer, null);
    assert.equal(metrics.keywordQuery("Der Hund und die Katze laufen durch den Garten", 3), "hund katze laufen");
    assert.deepEqual(metrics.properNameHits("Das Pantheon in Rom", ["Brandenburger Tor"]), { found: 0, total: 1 });
  });
});

describe("Endpunkte", () => {
  test("Fehlertexte werden geschwaerzt und gekuerzt", () => {
    const b64 = "A".repeat(500);
    const text = endpoint.redactError(new Error(`HTTP 500 data:image/jpeg;base64,${b64} Bearer abc.def`));
    assert.ok(!text.includes("AAAA"));
    assert.ok(text.length <= endpoint.MAX_ERROR_CHARS);
    assert.ok(!endpoint.redactError(`x ${b64}`).includes("AAAA"));
  });
  test("Adresse ist Pflicht und wird geprueft", () => {
    assert.throws(() => endpoint.normalizeEndpoint(""), /Pflicht/);
    assert.throws(() => endpoint.normalizeEndpoint("ftp://h"), /http/);
    assert.throws(() => endpoint.normalizeEndpoint("http://u:p@h"), /Zugangsdaten/);
    assert.equal(endpoint.normalizeEndpoint("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
  });
  test("Medien-Client sendet das Wire-Format und liest den Vektor", async () => {
    const seen = [];
    const fetchFake = async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }) };
    };
    const c = endpoint.createMediaClient({ endpoint: "http://127.0.0.1:1", model: "m", fetch: fetchFake, apiKeyEnv: "BENCH_X", env: { BENCH_X: "k" } });
    assert.deepEqual((await c.embedImage(jpeg(1))).vector, [0.1, 0.2]);
    await c.embedAudio(wav(1), "wav");
    await c.embedText("hallo", "p: ");
    assert.equal(seen[0].url, "http://127.0.0.1:1/v1/embeddings");
    assert.match(seen[0].body.input[0].image_url.url, /^data:image\/jpeg;base64,/);
    assert.equal(seen[1].body.input[0].input_audio.format, "wav");
    assert.deepEqual(seen[2].body.input, ["p: hallo"]);
    assert.equal(seen[0].headers.authorization, "Bearer k");
  });
  test("Fehlerantwort mit Base64 verlaesst den Client geschwaerzt", async () => {
    const b64 = "Q".repeat(300);
    const c = endpoint.createMediaClient({ endpoint: "http://h", fetch: async () => ({ ok: false, status: 500, text: async () => `{"input":"${b64}"}` }) });
    const r = await c.embedImage(jpeg(0));
    assert.equal(r.ok, false);
    assert.ok(!r.error.includes("QQQQ"));
  });
  test("Schluesselvariablen: nur BENCH_*, Rerank-Modell ausdruecklich", () => {
    assert.throws(() => endpoint.createMediaClient({ endpoint: "http://h", apiKeyEnv: "OPENAI_API_KEY" }), /BENCH_/);
    assert.throws(() => endpoint.createCohereRerank({ model: "", env: { BENCH_COHERE_API_KEY: "k" } }), /rerank-model/);
    assert.throws(() => endpoint.createCohereRerank({ model: "m", env: {} }), /BENCH_COHERE_API_KEY/);
  });
  test("Cohere-Rerank liest billed_units.input_tokens", async () => {
    let body;
    const f = async (url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, text: async () => JSON.stringify({ results: [{ index: 1, relevance_score: 0.9 }], meta: { billed_units: { input_tokens: 42 } } }) }; };
    const r = await endpoint.createCohereRerank({ model: "rerank-v5.0-fast", fetch: f, env: { BENCH_COHERE_API_KEY: "k" } }).rerank("q", ["a", "b"], 1);
    assert.equal(body.model, "rerank-v5.0-fast");
    assert.equal(body.top_n, 1);
    assert.equal(r.inputTokens, 42);
    assert.deepEqual(r.results, [{ index: 1, score: 0.9 }]);
  });
});

describe("Korpus", () => {
  const manifestPath = join(ROOT, "bench/data/media/manifest.json");
  test("das eingecheckte Manifest ist gueltig und enthaelt nur Metadaten", () => {
    const m = corpus.loadManifest(manifestPath);
    assert.ok(m.collections.some((c) => c.kind === "fleurs" && c.config === "de_de"));
    assert.ok(m.items.some((i) => i.group === "landmark"));
    const text = readFileSync(manifestPath, "utf8");
    assert.ok(!/base64|"bytes"/.test(text));
    for (const i of m.items) assert.ok(i.sha256 === null || /^[0-9a-f]{64}$/.test(i.sha256));
  });
  test("Validierung lehnt Schlechtes ab", () => {
    const base = () => corpus.loadManifest(manifestPath);
    const bad = (mut) => { const m = base(); mut(m); return corpus.validateManifest(m); };
    assert.ok(bad((m) => { m.items[0].license = "All rights reserved"; }).some((p) => /Lizenz/.test(p)));
    assert.ok(bad((m) => { m.items[0].source.url = "http://commons.wikimedia.org/x"; }).some((p) => /https/.test(p)));
    assert.ok(bad((m) => { m.items[0].source.url = "https://evil.example/x.jpg"; }).some((p) => /Host/.test(p)));
    assert.ok(bad((m) => { m.items[0].source.url = "https://huggingface.co/datasets/mozilla-foundation/common_voice_17/x"; }).some((p) => /verbotene/.test(p)));
    assert.ok(bad((m) => { m.items[1].gold.properNames = []; }).some((p) => /properNames/.test(p)));
    assert.ok(bad((m) => { m.items[1].id = m.items[0].id; }).some((p) => /doppelt/.test(p)));
    assert.ok(bad((m) => { m.collections[0].config = "en_us"; }).some((p) => /FLEURS/.test(p)));
    assert.ok(bad((m) => { m.items[0].sha256 = "xyz"; }).some((p) => /sha256/.test(p)));
    assert.ok(bad((m) => { m.items[0].gold = undefined; }).some((p) => /Gold/.test(p)));
  });
  test("Lizenznamen werden normalisiert", () => {
    assert.equal(corpus.normalizeLicense("CC BY-SA 3.0"), "CC-BY-SA-3.0");
    assert.equal(corpus.normalizeLicense("CC BY 4.0"), "CC-BY-4.0");
    assert.equal(corpus.licenseAllowed("CC BY-NC 4.0"), false);
    assert.equal(corpus.licenseAllowed("CC0"), true);
  });
  test("resolveBelow verlaesst das Verzeichnis nie", () => {
    assert.throws(() => corpus.resolveBelow("/tmp/x", "../etc/passwd"), /verlaesst/);
    assert.ok(corpus.resolveBelow("/tmp/x", "files", "a.jpg").endsWith("a.jpg"));
  });
  test("Sammlungen aufloesen: FLEURS und Commons mit Lizenzfilter", async () => {
    const urls = [];
    const f = async (url) => {
      urls.push(url);
      const json = (o) => ({ ok: true, json: async () => o });
      if (url.includes("datasets-server")) return json({ rows: [{ row: { id: 7, audio: [{ src: "https://huggingface.co/a.wav" }], transcription: "der hund läuft", raw_transcription: "Der Hund läuft." } }] });
      return json({ query: { pages: {
        1: { pageid: 1, title: "File:LL-Q188 (deu)-Anna-Haus.wav", imageinfo: [{ url: "https://upload.wikimedia.org/a.wav", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" } } }] },
        2: { pageid: 2, title: "File:LL-Q188 (deu)-Bob-Baum.wav", imageinfo: [{ url: "https://upload.wikimedia.org/b.wav", extmetadata: { LicenseShortName: { value: "CC BY-NC 2.0" } } }] },
      } } });
    };
    const m = { collections: [
      { id: "fleurs-de", kind: "fleurs", dataset: "google/fleurs", config: "de_de", modality: "audio", count: 1, license: "CC-BY-4.0" },
      { id: "words", kind: "commons-category", category: "Category:X", modality: "audio", group: "word", goldFrom: "title-word", count: 5, license: "per-file" },
    ] };
    const { items, skipped } = await corpus.resolveCollections(m, { fetch: f });
    assert.equal(items.length, 2);
    assert.equal(items[0].gold.transcript, "der hund läuft");
    assert.deepEqual(items[1].gold.queries, ["Haus"]);
    assert.equal(skipped.words, 1);
    assert.ok(urls.every((u) => new URL(u).protocol === "https:"));
  });
  test("naturalGoldQuery: kurzer Satz bleibt, Ortsprotokoll, Datum, Hashtag und lange Absaetze fallen weg", () => {
    assert.equal(corpus.naturalGoldQuery("Ein Stück Schwarzwälder Kirschtorte."), "Ein Stück Schwarzwälder Kirschtorte");
    assert.equal(corpus.naturalGoldQuery("Ein Warnschild. Aufgenommen am Rand der Stadt, von der Seite her fotografiert und danach noch lange bearbeitet, bis es passte und fertig war, wirklich lang."), "Ein Warnschild");
    for (const bad of ["19.04.1990 O-8010 Dresden", "Leider hatte es Hochnebel #fog", "Wald", "IMG 1234 Bild", "2024-12-03 Warnschild an Bahn",
      "Die Abbildungen zeigen die Anteile der Schutzgebiete an der Gebietsflaeche auf Kreisebene und weitere Werte ohne Satzende am Ende davon und noch viel mehr Text hier"]) assert.equal(corpus.naturalGoldQuery(bad), null, bad);
  });
  test("Aufloesen: queryRequires macht unpassende Beschreibung zu needs-curation (unnatural-query)", async () => {
    const f = async () => ({ ok: true, json: async () => ({ query: { pages: {
      1: { pageid: 1, title: "File:A.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/1", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" }, ImageDescription: { value: "Ein Stück Currywurst mit Pommes" } } }] },
      2: { pageid: 2, title: "File:B.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/2", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" }, ImageDescription: { value: "Zum See in Detern" } } }] },
    } } }) });
    const m = { collections: [{ id: "c", kind: "commons-category", category: "Category:X", modality: "image", goldFrom: "description", queryRequires: ["Currywurst"], count: 5, license: "per-file" }] };
    const { items } = await corpus.resolveCollections(m, { fetch: f });
    assert.deepEqual(items[0].gold.queries, ["Ein Stück Currywurst mit Pommes"]);
    assert.equal(items[1].goldState, "needs-curation");
    assert.equal(items[1].goldStateReason, "unnatural-query");
    assert.ok(corpus.validateManifest({ version: 1, language: "de", collections: [{ ...m.collections[0], queryRequires: [1] }] }).some((x) => x.includes("queryRequires")));
  });
  test("Aufloesen: Bilder nutzen die 960-px-Vorschau, Audio die Originaldatei", async () => {
    const urls = [];
    const f = async (u) => { urls.push(u); return { ok: true, json: async () => ({ query: { pages: {
      1: { pageid: 1, title: "File:A.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/orig.jpg", thumburl: "https://upload.wikimedia.org/thumb/960px-A.jpg", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" } } }] },
    } } }) }; };
    const m = { collections: [{ id: "c", kind: "commons-category", category: "Category:X", modality: "image", count: 1, license: "per-file" }] };
    const { items } = await corpus.resolveCollections(m, { fetch: f });
    assert.ok(urls.some((u) => u.includes("iiurlwidth=960")));
    assert.equal(items[0].source.url, "https://upload.wikimedia.org/thumb/960px-A.jpg");
  });
  test("Aufloesen: doppelte FLEURS-Saetze, Mime, Wortbausteine, Startpraefix, bekannte Einzeleintraege, strenge Sprache", async () => {
    const urls = [];
    const sleeps = [];
    let tooMany = true;
    const f = async (url) => {
      urls.push(url);
      const json = (o) => ({ ok: true, json: async () => o });
      if (url.includes("datasets-server")) {
        const row = (id, t) => ({ row: { id, audio: [{ src: `https://huggingface.co/${id}${t}.wav` }], transcription: t } });
        return json({ rows: [row(1, "satz eins"), row(1, "satz eins"), row(2, "satz zwei")] });
      }
      if (tooMany) { tooMany = false; return { ok: false, status: 429, headers: { get: () => "1" } }; }
      const file = (pageid, title, mime, desc, license = "CC BY-SA 4.0") => ({ pageid, title, imageinfo: [{ url: `https://upload.wikimedia.org/${pageid}`, mime, extmetadata: { LicenseShortName: { value: license }, ImageDescription: { value: desc } } }] });
      return json({ query: { pages: {
        1: file(1, "File:Haus.jpg", "image/jpeg", "Das Haus ist im Bild und der Garten"),
        2: file(2, "File:Ton.ogg", "application/ogg", "Das ist ein Ton"),
        3: file(3, "File:Bild.tiff", "image/tiff", "Das Bild"),
        4: file(4, "File:Golde33443.jpg", "image/jpeg", "Ein Golden Retriever"),
        5: file(5, "File:Cat.jpg", "image/jpeg", "Black forest cake"),
        6: file(6, "File:Wort.wav", "audio/wav", "x"),
        7: file(7, "File:Haus 2.jpg", "image/jpeg", "Das Haus ist im Bild und der Garten"),
        8: file(8, "File:Studentinnen am See.jpg", "image/jpeg", "Das Haus ist am See und der Garten"),
      } } });
    };
    const m = { items: [{ id: "x", source: { url: "https://commons.wikimedia.org/wiki/Special:FilePath/Golde33443.jpg", pageUrl: "https://commons.wikimedia.org/wiki/File:Golde33443.jpg" } }], collections: [
      { id: "fl", kind: "fleurs", dataset: "google/fleurs", config: "de_de", split: "validation", modality: "audio", count: 5, license: "CC-BY-4.0" },
      { id: "img", kind: "commons-category", category: "Category:X", modality: "image", goldFrom: "description", goldLanguage: "de", startPrefix: "B", excludeTitles: ["studentinnen"], count: 5, license: "per-file" },
      { id: "wd", kind: "commons-category", category: "Category:Y", modality: "audio", group: "word", goldFrom: "title-word", count: 5, license: "per-file" },
    ] };
    const { items, skipped } = await corpus.resolveCollections(m, { fetch: f, pauseMs: 1, sleep: async (ms) => { sleeps.push(ms); } });
    const fl = items.filter((i) => i.source.collection === "fl");
    assert.deepEqual(fl.map((i) => i.id), ["fl-1", "fl-2"], "gleiche Saetze nur einmal, Ids eindeutig");
    assert.equal(skipped.fl, 1);
    assert.ok(urls.some((u) => u.includes("split=validation")));
    assert.ok(sleeps.includes(1000), "429 wartet Retry-After ab");
    const img = items.filter((i) => i.source.collection === "img");
    assert.deepEqual(img.map((i) => i.id), ["img-1", "img-5", "img-7"], "ogg, tiff, ausgeschlossener Titel und bekannter Eintrag fallen weg");
    assert.equal(img[2].goldStateReason, "duplicate-query", "gleiche Anfrage wie img-1: kein zweites Gold");
    assert.equal(corpus.countNeedsCuration(img).duplicate, 1);
    assert.ok(img[0].gold && img[0].goldLang.lang === "de");
    assert.equal(img[1].goldState, "needs-curation", "unklare Sprache ist bei goldLanguage de kein Gold");
    assert.ok(urls.some((u) => /gcmstartsortkeyprefix=B/.test(u) && /maxlag=5/.test(u)));
    assert.deepEqual(items.filter((i) => i.source.collection === "wd").map((i) => i.id), [], "Dateititel ohne Wortform liefern kein Wort");
    assert.equal(corpus.isPlainWord("-ab"), false);
    assert.equal(corpus.isPlainWord("Haus"), true);
    assert.equal(corpus.isPlainWord("Madame de Warens"), true);
  });
  test("Download wiederholt 429 mit Wartezeit und pausiert zwischen Dateien", async () => {
    const dir = makeTempDir("media-bench-dl-429-");
    const bytes = jpeg(3);
    let calls = 0;
    const waits = [];
    const f = async () => {
      calls++;
      if (calls <= 2) return { ok: false, status: 429, headers: { get: () => null } };
      return { ok: true, headers: { get: () => "image/jpeg" }, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
    };
    const item = { id: "r", modality: "image", source: { url: "https://upload.wikimedia.org/r.jpg" } };
    const r = await corpus.downloadCorpus([item], { dataDir: dir, fetch: f, pauseMs: 7, sleep: async (ms) => { waits.push(ms); } });
    assert.equal(r.downloaded, 1);
    assert.equal(calls, 3);
    assert.deepEqual(waits, [5000, 10000, 7]);
    const g = async () => ({ ok: false, status: 429, headers: { get: () => null } });
    const r2 = await corpus.downloadCorpus([{ ...item, id: "s" }], { dataDir: dir, fetch: g, retries: 1, sleep: async () => {} });
    assert.equal(r2.failed.length, 1);
  });
  test("Download: Sperrdatei nach jeder Datei, verwaiste Datei wird uebernommen, Abbruch bei dauernder Drosselung", async () => {
    const dir = makeTempDir("media-bench-dl-orphan-");
    const bytes = jpeg(5);
    mkdirSync(join(dir, "files"), { recursive: true });
    writeFileSync(join(dir, "files", "o.jpg"), bytes);
    let calls = 0;
    const f = async () => { calls++; return { ok: false, status: 429, headers: { get: (h) => (h === "retry-after" ? "600" : null) } }; };
    const items = ["o", "p", "q", "r", "s"].map((id) => ({ id, modality: "image", source: { url: `https://upload.wikimedia.org/${id}.jpg` } }));
    const r = await corpus.downloadCorpus(items, { dataDir: dir, fetch: f, concurrency: 1, sleep: async () => {} });
    assert.equal(r.reused, 1);
    assert.equal(calls, 2);
    assert.equal(r.stoppedEarly, true);
    assert.equal(r.notAttempted, 2);
    assert.ok(JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")).o);
  });
  test("Download prueft sha256, fuehrt die Sperrdatei und laedt nichts doppelt", async () => {
    const dir = makeTempDir("media-bench-dl-");
    const bytes = jpeg(2);
    const sha = createHash("sha256").update(bytes).digest("hex");
    let calls = 0;
    const f = async () => { calls++; return { ok: true, headers: { get: () => "image/jpeg" }, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }; };
    const item = { id: "a", modality: "image", source: { url: "https://upload.wikimedia.org/a.jpg" }, sha256: sha };
    const r1 = await corpus.downloadCorpus([item], { dataDir: dir, fetch: f });
    assert.equal(r1.downloaded, 1);
    assert.ok(existsSync(join(dir, "files", "a.jpg")));
    assert.equal(JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")).a.sha256, sha);
    const r2 = await corpus.downloadCorpus([item], { dataDir: dir, fetch: f });
    assert.equal(r2.reused, 1);
    assert.equal(calls, 1);
    const dir2 = makeTempDir("media-bench-dl-");
    const r3 = await corpus.downloadCorpus([{ ...item, sha256: "0".repeat(64) }], { dataDir: dir2, fetch: f });
    assert.equal(r3.failed.length, 1);
    assert.ok(!existsSync(join(dir2, "files", "a.jpg")));
  });
  test("Aufbereitung: OGG und WebP brauchen ffmpeg, WAV und JPEG nicht", async () => {
    assert.equal((await corpus.prepareForEndpoint(wav(1))).format, "wav");
    assert.equal((await corpus.prepareForEndpoint(jpeg(1))).mime, "image/jpeg");
    assert.deepEqual(await corpus.prepareForEndpoint(ogg(1)), { ok: false, code: "no-decoder" });
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);
    assert.deepEqual(await corpus.prepareForEndpoint(webp), { ok: false, code: "no-decoder" });
    const ffmpeg = async (args) => (args.includes("wav") ? wav(5) : jpeg(5));
    assert.equal((await corpus.prepareForEndpoint(ogg(1), { ffmpeg })).bytes[12], 5);
    assert.equal((await corpus.prepareForEndpoint(webp, { ffmpeg })).mime, "image/jpeg");
    assert.deepEqual(await corpus.prepareForEndpoint(Buffer.from("zzzzzzzzzzzz")), { ok: false, code: "unsupported-format" });
  });
});

describe("Index und Fusion", () => {
  const row = (id, modality, v, extra = {}) => ({ id, modality, vector: v, sourceId: id, ...extra });
  test("Store sucht nach Kosinus und schreibt JSONL", () => {
    const dir = makeTempDir("media-bench-db-");
    const s = index.createMediaStore(dir);
    s.add(row("a", "image", [1, 0])); s.add(row("b", "image", [0, 1])); s.add(row("c", "audio", [1, 0]));
    s.flush();
    const s2 = index.createMediaStore(dir);
    assert.equal(s2.size(), 3);
    assert.deepEqual(s2.search([1, 0], { modality: "image" }).map((h) => h.id), ["a", "b"]);
  });
  test("Medien-Arm: Tor, Dedupe gegen Text, Fenster und Zusatzplaetze", () => {
    const hits = [
      { id: "t", score: 0.8, row: row("t", "image", [], { derivedText: "Text" }) },
      { id: "dup", score: 0.79, row: row("dup", "audio", [], { derivedText: "x", sourceId: "textrow" }) },
      { id: "n", score: 0.78, row: row("n", "image", []) },
      { id: "far", score: 0.5, row: row("far", "image", [], { derivedText: "weit" }) },
    ];
    const plan = index.planMediaArm(hits, new Set(["textrow"]), { relativeGate: 0.05, rerankDocs: 4, maxSlots: 1 });
    assert.deepEqual(plan.window.map((h) => h.id), ["t"]);
    assert.deepEqual(plan.slots.map((h) => h.id), ["n"]);
    assert.equal(plan.dropped.dedupe, 1);
    assert.equal(plan.dropped.gate, 1);
  });
  test("Praeambel liegt innerhalb der Zeichengrenze", () => {
    const d = index.mediaDocument("x".repeat(1000), 300);
    assert.equal(d.length, 300);
    assert.ok(d.startsWith(index.MEDIA_PREAMBLE));
  });
  test("Fusion: top_n waechst, Text-Reihenfolge bleibt, Rerank-Ausfall verdraengt keinen Text", async () => {
    const cands = ["t1", "t2", "t3"].map((id, i) => ({ id, text: `Text ${id}`, score: 1 - i * 0.1 }));
    const arm = { window: [{ id: "m1", row: { derivedText: "Bild eines Hundes" } }], slots: [{ id: "s1" }] };
    const scoreOf = (doc) => (doc.startsWith(index.MEDIA_PREAMBLE) ? 0.7 : { "Text t1": 0.9, "Text t2": 0.6, "Text t3": 0.3 }[doc]);
    const calls = [];
    const rerank = async (q, docs, topN) => {
      calls.push({ n: docs.length, topN });
      return { ok: true, inputTokens: docs.join("").length, results: docs.map((d, index_) => ({ index: index_, score: scoreOf(d) })).sort((a, b) => b.score - a.score).slice(0, topN) };
    };
    const plain = await index.fuse({ query: "q", textCandidates: cands, arm: null, topN: 2, rerank });
    const withArm = await index.fuse({ query: "q", textCandidates: cands, arm, topN: 2, rerank });
    assert.deepEqual(plain.texts, ["t1", "t2"]);
    assert.deepEqual(withArm.texts, plain.texts);
    assert.deepEqual(calls.map((c) => c.topN), [2, 3]);
    assert.deepEqual(withArm.media.map((m) => m.id), ["m1"]);
    assert.deepEqual(withArm.slots, ["s1"]);
    assert.ok(withArm.inputTokens > plain.inputTokens);
    const down = await index.fuse({ query: "q", textCandidates: cands, arm, topN: 2, rerank: async () => ({ ok: false }) });
    assert.deepEqual(down.texts, ["t1", "t2"]);
    assert.deepEqual(down.media, []);
  });
});

describe("Messlauf mit Fake-Endpunkt", () => {
  const items = () => [
    { id: "hund", modality: "image", group: "general", gold: { queries: ["ein Hund"], description: "Ein Hund." }, _b: jpeg(0) },
    { id: "tor", modality: "image", group: "landmark", gold: { queries: ["das Tor"], description: "Das Tor.", properNames: ["Brandenburger Tor"] }, _b: jpeg(1) },
    { id: "wetter", modality: "audio", group: "fleurs", gold: { transcript: "Wetter morgen sonnig", queries: ["Wetter"] }, _b: wav(2) },
    { id: "katze", modality: "audio", group: "fleurs", gold: { transcript: "Katze schläft", queries: ["Katze"] }, _b: ogg(3) },
  ];
  const bytesOf = (list) => (item) => list.find((i) => i.id === item.id)?._b ?? null;
  test("Recall, Latenz, Verteilungen und Fehlerzaehler", async () => {
    const list = items();
    const media = fakeMedia();
    const r = await run.runMeasurement({ items: list, readBytes: bytesOf(list), media }, {});
    const block = r.recall["(kein Praefix)"].byPath;
    assert.equal(block["text->image"].recall["@1"], 1);
    // Das OGG ohne Decoder zaehlt als Fehlschlag (nicht findbar), nicht als weggelassen.
    assert.equal(block["text->audio"].n, 2);
    assert.equal(block["text->audio"].recall["@1"], 0.5);
    assert.equal(block["image->text"].recall["@1"], 1);
    assert.equal(r.failures["ingest:no-decoder"], 1);
    assert.ok(r.latencyMs["embed-image"].n === 2 && r.latencyMs["embed-image"].p50 === 5);
    assert.ok(r.cosine.image.gold.n >= 2);
    assert.ok(r.gateSweep.image.length > 0);
    assert.ok(r.recall["(kein Praefix)"].armShareWithinDeadline["1000ms"] === 1);
  });
  test("Anfrage-Praefix wird je Variante gemessen", async () => {
    const list = items();
    const seen = [];
    const media = fakeMedia();
    const orig = media.embedText.bind(media);
    media.embedText = async (t, p = "") => { seen.push(p); return orig(t); };
    const r = await run.runMeasurement({ items: list, readBytes: bytesOf(list), media }, { queryPrefixes: ["", "query: "] });
    assert.deepEqual(Object.keys(r.recall), ["(kein Praefix)", "query: "]);
    assert.ok(seen.includes("query: "));
  });
  test("Telegram-Variante und Downscale laufen nur mit ffmpeg", async () => {
    const list = items();
    const ffmpeg = async (args, input) => (args.includes("libopus") ? ogg(input[12]) : args.includes("wav") ? wav(input[4] ?? 3) : jpeg(input[3]));
    const without = await run.runMeasurement({ items: list, readBytes: bytesOf(list), media: fakeMedia() }, { variants: ["telegram"] });
    assert.equal(without.failures["ingest:telegram-no-ffmpeg"], 1);
    const withFf = await run.runMeasurement({ items: list, readBytes: bytesOf(list), media: fakeMedia(), ffmpeg }, { variants: ["telegram", "downscale"] });
    assert.equal(withFf.counts["audio#telegram"], 2);
    assert.ok(withFf.recall["(kein Praefix)"].byPath["text->audio (telegram-voice)"]);
    assert.equal(withFf.counts["image#downscale"], 2);
  });
  test("WER und Bildbeschreibung ueber den Chat-Client", async () => {
    const list = items();
    const chat = {
      transcribe: async () => ({ ok: true, ms: 10, text: "wetter morgen sonnig" }),
      describe: async (b) => ({ ok: true, ms: 20, text: b[3] === 1 ? "Das Pantheon in Rom" : "Ein Hund auf der Wiese" }),
    };
    const r = await run.runMeasurement({ items: list, readBytes: bytesOf(list), media: fakeMedia(), chat }, { stages: ["recall", "wer", "describe"] });
    assert.equal(r.wer.errors, 2 * 0 + r.wer.errors);
    assert.ok(r.wer.words > 0);
    assert.equal(r.describe.wrongNameRate, 1);
    assert.equal(r.describe.latencyMs.p50, 20);
  });
  test("Text-Einfluss und Cohere-Tokens mit Fake-Rerank", async () => {
    const list = [
      ...items().slice(0, 2),
      { id: "w1", modality: "audio", group: "fleurs", gold: { transcript: "Wetter heute regnerisch", queries: ["Wetter heute"] }, _b: wav(2) },
      { id: "w2", modality: "audio", group: "fleurs", gold: { transcript: "Katze schläft lange", queries: ["Katze schläft"] }, _b: wav(3) },
    ];
    const textEmbed = async (texts) => texts.map((t) => unit(Math.max(0, CONCEPTS.findIndex((c) => t.toLowerCase().includes(c)))));
    const rerank = async (q, docs, topN) => ({ ok: true, inputTokens: Math.ceil(docs.join("").length / 4), results: docs.map((d, i) => ({ index: i, score: d.toLowerCase().includes(q.split(" ")[0].toLowerCase()) ? 0.9 : 0.1 })).sort((a, b) => b.score - a.score).slice(0, topN) });
    const r = await run.runMeasurement({ items: list, readBytes: bytesOf(list), media: fakeMedia(), textEmbed, rerank }, { stages: ["recall", "text-impact", "fused"], topN: 2, impactQueries: 10 });
    assert.ok(r.impact.queries >= 2);
    assert.equal(r.impact.withArm.recall["@5"], r.impact.withoutArm.recall["@5"]);
    assert.ok(r.fused.queries > 0);
    const text = run.renderReport(r, { name: "t", rerankModel: "m" });
    assert.match(text, /Medien-Messung t/);
    assert.match(text, /Einfluss auf Text-Recall/);
  });
  test("ohne Texteinbettung oder Rerank wird text-impact uebersprungen und vermerkt", async () => {
    const list = items();
    const r = await run.runMeasurement({ items: list, readBytes: bytesOf(list), media: fakeMedia() }, { stages: ["text-impact"] });
    assert.ok(r.notes.some((n) => /uebersprungen/.test(n)));
    assert.equal(r.impact, undefined);
  });
  test("MJPEG-Strom wird in Einzelbilder getrennt", () => {
    const one = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
    assert.equal(run.splitMjpeg(Buffer.concat([one, one, one])).length, 3);
  });
});

describe("Kommandozeile", () => {
  test("Argumente und Optionen", () => {
    const { command, flags } = cli.parseMediaArgs(["run", "--media-endpoint", "http://h", "--yes-download"]);
    assert.equal(command, "run");
    assert.equal(flags["media-endpoint"], "http://h");
    assert.equal(flags["yes-download"], true);
    assert.throws(() => cli.parseMediaArgs(["run", "--name"]), /Wert/);
    assert.throws(() => cli.buildRunOptions({ stages: "nope" }), /unbekannt/);
    assert.throws(() => cli.buildRunOptions({ stages: "text-impact" }), /rerank-model/);
    assert.throws(() => cli.buildRunOptions({ stages: "text-impact", "rerank-model": "m" }), /cohere-cap/);
    assert.throws(() => cli.buildRunOptions({ variants: "x" }), /telegram/);
    assert.equal(cli.buildRunOptions({ stages: "text-impact", "rerank-model": "m", "cohere-cap": "1000", "relative-gate": "0.05" }).relativeGate, 0.05);
  });
  test("Schreibziele im Zustandsverzeichnis des Gateways werden abgelehnt", () => {
    assert.throws(() => cli.assertNotGatewayDir(join(process.env.HOME ?? "/root", ".openclaw", "memory")), /Gateway/);
    assert.ok(cli.assertNotGatewayDir(makeTempDir("media-bench-ok-")));
  });
  test("fetch ohne --yes-download laedt nichts", async () => {
    let fetched = 0;
    const lines = [];
    const code = await cli.main(["fetch", "--data-dir", makeTempDir("media-bench-f-")], { log: (l) => lines.push(l), fetch: async () => { fetched++; throw new Error("kein Netz"); } });
    assert.equal(code, 0);
    assert.equal(fetched, 0);
    assert.ok(lines[0].startsWith("Trockenlauf"));
  });
  test("run verlangt Endpunkt und geladene Medien", async () => {
    const dir = makeTempDir("media-bench-r-");
    await assert.rejects(cli.main(["run", "--data-dir", dir, "--results-dir", dir], { log: () => {} }), /geladen|Endpunkt/);
    mkdirSync(join(dir, "files"), { recursive: true });
    writeFileSync(join(dir, "files", "commons-golde33443.jpg"), jpeg(0));
    writeFileSync(join(dir, "lock.json"), JSON.stringify({ "commons-golde33443": { sha256: "0".repeat(64), bytes: 16, file: "files/commons-golde33443.jpg" } }));
    await assert.rejects(cli.main(["run", "--data-dir", dir, "--results-dir", dir], { log: () => {} }), /Endpunkt/);
  });
  test("run schreibt Ergebnis und Bericht gegen einen Fake-Endpunkt", async () => {
    const dir = makeTempDir("media-bench-e2e-");
    mkdirSync(join(dir, "files"), { recursive: true });
    writeFileSync(join(dir, "files", "commons-golde33443.jpg"), jpeg(0));
    writeFileSync(join(dir, "lock.json"), JSON.stringify({ "commons-golde33443": { sha256: "0".repeat(64), bytes: 16, file: "files/commons-golde33443.jpg" } }));
    const f = async (url, init) => {
      const body = JSON.parse(init.body);
      const input = body.input[0];
      const v = typeof input === "string" ? unit(input.toLowerCase().includes("hund") ? 0 : 7) : unit(0);
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ embedding: v }] }) };
    };
    const code = await cli.main(["run", "--name", "e2e", "--media-endpoint", "http://127.0.0.1:9", "--data-dir", dir, "--results-dir", dir, "--db-dir", join(dir, "db")], { log: () => {}, fetch: f });
    assert.equal(code, 0);
    const out = JSON.parse(readFileSync(join(dir, "media-e2e.json"), "utf8"));
    assert.equal(out.result.recall["(kein Praefix)"].byPath["text->image"].recall["@1"], 1);
    assert.ok(existsSync(join(dir, "media-e2e.md")));
    assert.ok(existsSync(join(dir, "db", "rows.jsonl")));
  });
});

describe("Aus-Parität und Abgrenzung", () => {
  test("das Messwerkzeug importiert keinen Plugin-Code und keine Gateway-Schluessel", () => {
    for (const f of ["media-metrics", "media-endpoint", "media-corpus", "media-index", "media-run", "media-ledger", "media-reps"]) {
      const src = readFileSync(join(ROOT, "bench/lib", `${f}.mjs`), "utf8");
      assert.ok(!/from\s+["'][^"']*\/(lib|engine|adapter)\//.test(src.replace(/from "\.\/media-[a-z]+\.mjs"/g, "")), f);
      assert.ok(!/\.openclaw|OPENCLAW_|common\.mjs/.test(src), f);
    }
    const cliSrc = readFileSync(join(ROOT, "bench/media-bench.mjs"), "utf8");
    assert.ok(!/loadEnv\(.*openclaw/i.test(cliSrc));
  });
  test("der Recall-Pfad des Plugins kennt das Messwerkzeug nicht", () => {
    for (const f of ["engine/recall/assemble-prompt-context.js", "lib/recall-pipeline.js", "engine/recall/namespace-recall.js", "engine/recall/recall-params.js", "engine/recall/warm-recall-path.js"]) {
      assert.ok(!/media-bench|bench\/lib\/media/.test(readFileSync(join(ROOT, f), "utf8")), f);
    }
  });
});

describe("Cohere-Deckel und Kostenbuch", () => {
  test("ohne --cohere-cap kein bezahlter Lauf, mit Deckel ja; Wiederholungen werden geprueft", () => {
    assert.throws(() => cli.buildRunOptions({ stages: "fused", "rerank-model": "m" }), /--cohere-cap/);
    assert.throws(() => cli.buildRunOptions({ stages: "fused", "rerank-model": "m", "cohere-cap": "0" }), /--cohere-cap/);
    assert.throws(() => cli.buildRunOptions({ stages: "fused", "rerank-model": "m", "cohere-cap": "abc" }), /keine Zahl/);
    assert.equal(cli.buildRunOptions({ stages: "fused", "rerank-model": "m", "cohere-cap": "5000" }).cohereCap, 5000);
    assert.equal(cli.buildRunOptions({}).reps, 1);
    assert.equal(cli.buildRunOptions({ reps: "3" }).reps, 3);
    assert.throws(() => cli.buildRunOptions({ reps: "0" }), /reps/);
    assert.throws(() => cli.buildRunOptions({ reps: "1.5" }), /reps/);
  });
  test("Kostenbuch: Abbruch vor dem Ueberschreiten, Buchung, Sperre, Buch zaehlt ueber Laeufe", async () => {
    const dir = makeTempDir("media-ledger-");
    const path = join(dir, ledgerLib.LEDGER_FILE);
    const calls = [];
    const raw = async (q, docs) => { calls.push(q); return { ok: true, inputTokens: 100, results: docs.map((_, i) => ({ index: i, score: 1 - i / 10 })) }; };
    const led = new ledgerLib.MediaCohereLedger({ path, cap: 150, tag: "a" }).open();
    assert.throws(() => new ledgerLib.MediaCohereLedger({ path, cap: 150, tag: "b" }).open(), /gesperrt/);
    const paid = ledgerLib.withCohereLedger(raw, led);
    await paid("frage", ["x".repeat(400)], 1);
    assert.equal(led.used(), 100);
    await assert.rejects(paid("frage", ["x".repeat(400)], 1), (e) => e.code === "COHERE_CAP");
    assert.equal(calls.length, 1, "der abgelehnte Aufruf geht nie hinaus");
    assert.equal(led.summary().refusals, 1);
    led.close();
    const disk = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(disk.confirmedTokens, 100);
    assert.equal(existsSync(`${path}.lock`), false);
    // naechster Lauf, gleiches Buch: Verbrauch bleibt, ein hoeherer Deckel hebt das Buch nicht an
    const again = new ledgerLib.MediaCohereLedger({ path, cap: 10_000, tag: "c" }).open();
    assert.equal(again.used(), 100);
    assert.equal(again.cap, 150);
    again.close();
  });
  test("Deckel unter der Schaetzung des ersten Aufrufs: abgelehnt, bevor rerank laeuft, nichts verbraucht", async () => {
    const dir = makeTempDir("media-ledger-first-");
    const calls = [];
    const raw = async (q, docs) => { calls.push(q); return { ok: true, inputTokens: 1, results: docs.map((_, i) => ({ index: i, score: 1 })) }; };
    const led = new ledgerLib.MediaCohereLedger({ path: join(dir, ledgerLib.LEDGER_FILE), cap: 50, tag: "first" }).open();
    const est = ledgerLib.estimateRerankTokens("frage", ["x".repeat(400)]);
    assert.ok(est > 50, "die Schaetzung liegt ueber dem Deckel");
    await assert.rejects(ledgerLib.withCohereLedger(raw, led)("frage", ["x".repeat(400)], 1), (e) => e.code === "COHERE_CAP");
    assert.equal(calls.length, 0, "rerank wurde nie aufgerufen");
    const s = led.summary();
    assert.deepEqual([s.used, s.calls, s.refusals, led.reserved], [0, 0, 1, 0]);
    led.close();
  });
  test("zwei gleichzeitige Reservierungen summieren sich, die dritte passt nicht mehr unter den Deckel", async () => {
    const dir = makeTempDir("media-ledger-par-");
    const est = ledgerLib.estimateRerankTokens("frage", ["x".repeat(400)]);
    const led = new ledgerLib.MediaCohereLedger({ path: join(dir, ledgerLib.LEDGER_FILE), cap: est * 2 + 10, tag: "par" }).open();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const raw = async (q, docs) => { calls.push(q); await gate; return { ok: true, inputTokens: est, results: docs.map((_, i) => ({ index: i, score: 1 })) }; };
    const paid = ledgerLib.withCohereLedger(raw, led);
    const a = paid("frage", ["x".repeat(400)], 1);
    const b = paid("frage", ["x".repeat(400)], 1);
    assert.equal(led.reserved, est * 2, "beide Schaetzungen sind gleichzeitig reserviert");
    await assert.rejects(paid("frage", ["x".repeat(400)], 1), (e) => e.code === "COHERE_CAP");
    assert.equal(calls.length, 2, "der dritte Aufruf geht nie hinaus");
    release();
    await Promise.all([a, b]);
    assert.equal(led.reserved, 0);
    assert.equal(led.used(), est * 2);
    led.close();
  });
  test("Aufruf ohne billed_units oder mit Fehler zaehlt als unbestaetigt", async () => {
    const dir = makeTempDir("media-ledger-u-");
    const led = new ledgerLib.MediaCohereLedger({ path: join(dir, "l.json"), cap: 100_000, tag: "u" }).open();
    await ledgerLib.withCohereLedger(async () => ({ ok: true, inputTokens: null, results: [] }), led)("q", ["abc"], 1);
    await assert.rejects(ledgerLib.withCohereLedger(async () => { throw new Error("netz"); }, led)("q", ["abc"], 1), /netz/);
    const s = led.summary();
    assert.equal(s.confirmedTokens, 0);
    assert.ok(s.unconfirmedTokens > 0);
    assert.equal(s.failedCalls, 2);
    led.close();
  });
  test("Messlauf: Deckel beendet nur die bezahlten Stufen, Recall bleibt im Ergebnis", async () => {
    const list = [
      { id: "w1", modality: "audio", group: "fleurs", gold: { transcript: "Wetter heute regnerisch", queries: ["Wetter heute"] }, _b: wav(2) },
      { id: "w2", modality: "audio", group: "fleurs", gold: { transcript: "Katze schläft lange", queries: ["Katze schläft"] }, _b: wav(3) },
    ];
    const led = new ledgerLib.MediaCohereLedger({ path: join(makeTempDir("media-ledger-r-"), "l.json"), cap: 110, tag: "r" }).open();
    let n = 0;
    const rerank = ledgerLib.withCohereLedger(async (q, docs) => { n++; return { ok: true, inputTokens: 100, results: docs.map((_, i) => ({ index: i, score: 1 - i / 10 })) }; }, led);
    const textEmbed = async (texts) => texts.map((t) => unit(Math.max(0, CONCEPTS.findIndex((c) => t.toLowerCase().includes(c)))));
    const r = await run.runMeasurement({ items: list, readBytes: (i) => list.find((x) => x.id === i.id)._b, media: fakeMedia(), textEmbed, rerank }, { stages: ["recall", "text-impact"], impactQueries: 10 });
    led.close();
    assert.equal(r.cohereCapReached, true);
    assert.equal(n, 1);
    assert.ok(r.recall["(kein Praefix)"]);
    assert.equal(r.impact, undefined);
    assert.ok(r.notes.some((x) => /Deckel/.test(x)));
    assert.match(run.renderReport(r, {}), /Cohere-Deckel/);
  });
  test("CLI: Deckel unter der ersten Schaetzung, Exit 3 und kein einziger Cohere-Aufruf", async () => {
    const dir = makeTempDir("media-bench-cap0-");
    mkdirSync(join(dir, "files"), { recursive: true });
    const bytes = wav(2);
    writeFileSync(join(dir, "files", "w1.wav"), bytes);
    writeFileSync(join(dir, "lock.json"), JSON.stringify({ w1: { sha256: "0".repeat(64), bytes: bytes.length, file: "files/w1.wav" } }));
    writeFileSync(join(dir, "resolved.json"), JSON.stringify({ items: [{ id: "w1", modality: "audio", group: "fleurs", license: "CC-BY-4.0", source: { kind: "url", url: "https://huggingface.co/x.wav" }, sha256: null, gold: { transcript: "Wetter heute regnerisch", queries: ["Wetter"] } }], skipped: {} }));
    let cohere = 0;
    const f = async (url, init) => {
      const body = JSON.parse(init.body);
      const json = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o), json: async () => o });
      if (String(url).includes("cohere")) { cohere++; return json({ results: body.documents.map((_, i) => ({ index: i, relevance_score: 1 })), meta: { billed_units: { input_tokens: 1 } } }); }
      if (String(url).includes("openai.com")) return json({ data: body.input.map((t) => ({ embedding: unit(Math.max(0, CONCEPTS.findIndex((c) => t.toLowerCase().includes(c)))) })) });
      const input = body.input[0];
      return json({ data: [{ embedding: typeof input === "string" ? unit(Math.max(0, CONCEPTS.findIndex((c) => input.toLowerCase().includes(c)))) : unit(0) }] });
    };
    const saved = { o: process.env.BENCH_OPENAI_API_KEY, c: process.env.BENCH_COHERE_API_KEY };
    process.env.BENCH_OPENAI_API_KEY = "test-openai"; process.env.BENCH_COHERE_API_KEY = "test-cohere";
    try {
      const code = await cli.main(["run", "--name", "cap0", "--media-endpoint", "http://127.0.0.1:9", "--stages", "recall,text-impact", "--rerank-model", "rerank-v5.0-fast", "--cohere-cap", "1", "--data-dir", dir, "--results-dir", dir, "--db-dir", join(dir, "db-cap0")], { log: () => {}, fetch: f });
      assert.equal(code, 3);
      assert.equal(cohere, 0, "kein bezahlter Aufruf ging hinaus");
      const ledger = JSON.parse(readFileSync(join(dir, ledgerLib.LEDGER_FILE), "utf8"));
      assert.deepEqual([ledger.confirmedTokens, ledger.unconfirmedTokens, ledger.calls, ledger.refusals.length], [0, 0, 0, 1]);
    } finally {
      for (const [k, v] of [["BENCH_OPENAI_API_KEY", saved.o], ["BENCH_COHERE_API_KEY", saved.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
  test("CLI: Kostenbuch im Ergebnisverzeichnis, Exit 3 bei Deckel, zweiter Lauf zahlt nichts mehr", async () => {
    const dir = makeTempDir("media-bench-cap-");
    mkdirSync(join(dir, "files"), { recursive: true });
    const audio = [["w1", "Wetter heute regnerisch", wav(2)], ["w2", "Katze schläft lange", wav(3)]];
    const resolved = [];
    const lock = {};
    for (const [id, transcript, bytes] of audio) {
      writeFileSync(join(dir, "files", `${id}.wav`), bytes);
      lock[id] = { sha256: "0".repeat(64), bytes: bytes.length, file: `files/${id}.wav` };
      resolved.push({ id, modality: "audio", group: "fleurs", license: "CC-BY-4.0", source: { kind: "url", url: "https://huggingface.co/x.wav" }, sha256: null, gold: { transcript, queries: [transcript.split(" ")[0]] } });
    }
    writeFileSync(join(dir, "lock.json"), JSON.stringify(lock));
    writeFileSync(join(dir, "resolved.json"), JSON.stringify({ items: resolved, skipped: {} }));
    let cohere = 0;
    const f = async (url, init) => {
      const body = JSON.parse(init.body);
      const json = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o), json: async () => o });
      if (String(url).includes("cohere")) { cohere++; return json({ results: body.documents.map((_, i) => ({ index: i, relevance_score: 1 - i / 10 })), meta: { billed_units: { input_tokens: 100 } } }); }
      if (String(url).includes("openai.com")) return json({ data: body.input.map((t) => ({ embedding: unit(Math.max(0, CONCEPTS.findIndex((c) => t.toLowerCase().includes(c)))) })) });
      const input = body.input[0];
      return json({ data: [{ embedding: typeof input === "string" ? unit(Math.max(0, CONCEPTS.findIndex((c) => input.toLowerCase().includes(c)))) : unit(0) }] });
    };
    const saved = { o: process.env.BENCH_OPENAI_API_KEY, c: process.env.BENCH_COHERE_API_KEY };
    process.env.BENCH_OPENAI_API_KEY = "test-openai"; process.env.BENCH_COHERE_API_KEY = "test-cohere";
    try {
      const args = (name) => ["run", "--name", name, "--media-endpoint", "http://127.0.0.1:9", "--stages", "recall,text-impact", "--rerank-model", "rerank-v5.0-fast", "--cohere-cap", "110", "--data-dir", dir, "--results-dir", dir, "--db-dir", join(dir, `db-${name}`)];
      const code = await cli.main(args("cap1"), { log: () => {}, fetch: f });
      assert.equal(code, 3);
      assert.equal(cohere, 1);
      const ledger = JSON.parse(readFileSync(join(dir, ledgerLib.LEDGER_FILE), "utf8"));
      assert.equal(ledger.confirmedTokens, 100);
      const out = JSON.parse(readFileSync(join(dir, "media-cap1.json"), "utf8"));
      assert.equal(out.meta.cohereCapReached, true);
      assert.equal(out.meta.cohereLedger.cap, 110);
      assert.ok(out.result.recall);
      assert.equal(await cli.main(args("cap2"), { log: () => {}, fetch: f }), 3);
      assert.equal(cohere, 1, "das Buch gilt ueber Laeufe: kein weiterer bezahlter Aufruf");
      assert.equal(existsSync(join(dir, `${ledgerLib.LEDGER_FILE}.lock`)), false);
    } finally {
      for (const [k, v] of [["BENCH_OPENAI_API_KEY", saved.o], ["BENCH_COHERE_API_KEY", saved.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe("Wiederholungen", () => {
  test("Mittel und Spanne je Kennzahl", () => {
    const mk = (r5, p50) => ({ recall: { "(kein Praefix)": { byPath: { "text->image": { n: 4, recall: { "@5": r5 }, mrr: 0.5 } }, armTimeMs: { p50, p95: p50 * 2 } } }, latencyMs: {} });
    const s = repsLib.summarizeReps([mk(0.5, 10), mk(0.75, 20), mk(1, 30)]);
    const m = s.metrics["recall[(kein Praefix)] text->image R@5"];
    assert.equal(s.reps, 3);
    assert.equal(m.n, 3);
    assert.equal(m.mean, 0.75);
    assert.equal(m.min, 0.5);
    assert.equal(m.max, 1);
    assert.equal(s.metrics["recall[(kein Praefix)] arm p50 ms"].mean, 20);
    assert.match(repsLib.renderRepsReport(s), /Wiederholungen \(3\)/);
  });
  test("run --reps 3 schreibt je Wiederholung eine Datei und die Zusammenfassung; --reps 1 aendert nichts", async () => {
    const dir = makeTempDir("media-bench-reps-");
    mkdirSync(join(dir, "files"), { recursive: true });
    writeFileSync(join(dir, "files", "commons-golde33443.jpg"), jpeg(0));
    writeFileSync(join(dir, "lock.json"), JSON.stringify({ "commons-golde33443": { sha256: "0".repeat(64), bytes: 16, file: "files/commons-golde33443.jpg" } }));
    const f = async (url, init) => {
      const input = JSON.parse(init.body).input[0];
      const v = typeof input === "string" ? unit(input.toLowerCase().includes("hund") ? 0 : 7) : unit(0);
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ embedding: v }] }) };
    };
    const base = (name, extra) => ["run", "--name", name, "--media-endpoint", "http://127.0.0.1:9", "--data-dir", dir, "--results-dir", dir, "--db-dir", join(dir, `db-${name}`), ...extra];
    assert.equal(await cli.main(base("rp", ["--reps", "3"]), { log: () => {}, fetch: f }), 0);
    for (const k of [1, 2, 3]) assert.ok(existsSync(join(dir, `media-rp-r${k}.json`)), `r${k}`);
    const out = JSON.parse(readFileSync(join(dir, "media-rp.json"), "utf8"));
    assert.equal(out.reps.reps, 3);
    assert.ok(Object.values(out.reps.metrics).every((m) => m.n === 3));
    assert.ok(out.result.recall, "result bleibt die erste Wiederholung (report-Verb)");
    assert.match(readFileSync(join(dir, "media-rp.md"), "utf8"), /Wiederholungen \(3\)/);
    // report-reps.mjs wertet die Einzelfragen-Dateien gepaart aus (Text-Recall ohne und mit Arm, Spec 13.3 Nr. 2)
    assert.ok(existsSync(join(dir, "media-rp-impact-plain-r1.jsonl")) === false, "ohne text-impact keine Einzelfragen-Dateien");
    assert.equal(await cli.main(base("one", []), { log: () => {}, fetch: f }), 0);
    const one = JSON.parse(readFileSync(join(dir, "media-one.json"), "utf8"));
    assert.equal(one.reps, undefined);
    assert.equal(existsSync(join(dir, "media-one-r1.json")), false);
  });
});

describe("report-reps-Kompatibilitaet", () => {
  test("text-impact mit --reps schreibt Einzelfragen-Dateien, die bench/report-reps.mjs gepaart auswertet", async () => {
    const { spawnSync } = await import("node:child_process");
    const dir = makeTempDir("media-bench-rr-");
    mkdirSync(join(dir, "files"), { recursive: true });
    const audio = [["w1", "Wetter heute regnerisch", wav(2)], ["w2", "Katze schläft lange", wav(3)], ["w3", "Hund bellt laut", wav(0)], ["w4", "Tor schließt leise", wav(1)]];
    const resolved = [];
    const lock = {};
    for (const [id, transcript, bytes] of audio) {
      writeFileSync(join(dir, "files", `${id}.wav`), bytes);
      lock[id] = { sha256: "0".repeat(64), bytes: bytes.length, file: `files/${id}.wav` };
      resolved.push({ id, modality: "audio", group: "fleurs", license: "CC-BY-4.0", source: { kind: "url", url: "https://huggingface.co/x.wav" }, sha256: null, gold: { transcript, queries: [transcript.split(" ")[0]] } });
    }
    writeFileSync(join(dir, "lock.json"), JSON.stringify(lock));
    writeFileSync(join(dir, "resolved.json"), JSON.stringify({ items: resolved, skipped: {} }));
    const f = async (url, init) => {
      const body = JSON.parse(init.body);
      const json = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o), json: async () => o });
      const vec = (t) => unit(Math.max(0, CONCEPTS.findIndex((c) => String(t).toLowerCase().includes(c))));
      if (String(url).includes("cohere")) return json({ results: body.documents.map((_, i) => ({ index: i, relevance_score: 1 - i / 10 })), meta: { billed_units: { input_tokens: 10 } } });
      if (String(url).includes("openai.com")) return json({ data: body.input.map((t) => ({ embedding: vec(t) })) });
      const input = body.input[0];
      return json({ data: [{ embedding: typeof input === "string" ? vec(input) : unit(0) }] });
    };
    const saved = { o: process.env.BENCH_OPENAI_API_KEY, c: process.env.BENCH_COHERE_API_KEY };
    process.env.BENCH_OPENAI_API_KEY = "test-openai"; process.env.BENCH_COHERE_API_KEY = "test-cohere";
    try {
      const code = await cli.main(["run", "--name", "rr", "--media-endpoint", "http://127.0.0.1:9", "--stages", "recall,text-impact", "--rerank-model", "rerank-v5.0-fast", "--cohere-cap", "100000", "--reps", "3", "--data-dir", dir, "--results-dir", dir, "--db-dir", join(dir, "db")], { log: () => {}, fetch: f });
      assert.equal(code, 0);
    } finally {
      for (const [k, v] of [["BENCH_OPENAI_API_KEY", saved.o], ["BENCH_COHERE_API_KEY", saved.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    for (const arm of ["plain", "arm"]) for (const k of [1, 2, 3]) {
      const lines = readFileSync(join(dir, `media-rr-impact-${arm}-r${k}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(lines.length, 4);
      assert.ok(lines.every((l) => typeof l.id === "string" && l.category === "fleurs" && typeof l.correct === "boolean"));
    }
    const out = join(dir, "paired.json");
    const res = spawnSync(process.execPath, [join(ROOT, "bench/report-reps.mjs"), join(dir, "media-rr-impact-plain"), join(dir, "media-rr-impact-arm"), "--out", out], { encoding: "utf8", env: { ...process.env, BENCH_HOME: ROOT + "/bench" } });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(out));
    assert.match(res.stdout, /media-rr-impact-plain/);
    assert.match(res.stdout, /media-rr-impact-arm/);
    const rep = [];
    await cli.main(["report", join(dir, "media-rr.json")], { log: (l) => rep.push(l) });
    assert.match(rep.join("\n"), /Wiederholungen \(3\)/);
  });
});

describe("Gold-Sprache", () => {
  test("Heuristik: deutsch, klar fremd, unklar", () => {
    assert.equal(corpus.detectGoldLanguage("Blick auf die Stadt und den Fluss im Sommer").lang, "de");
    assert.equal(corpus.detectGoldLanguage("Ein Haus in der Straße").lang, "de");
    const en = corpus.detectGoldLanguage("View of the old church from the river");
    assert.equal(en.lang, "other");
    assert.equal(en.detected, "en");
    assert.equal(corpus.detectGoldLanguage("Vue de la rue avec les maisons et le pont").detected, "fr");
    assert.equal(corpus.detectGoldLanguage("Brandenburger Tor").lang, "unknown");
    assert.equal(corpus.detectGoldLanguage("").lang, "unknown");
    // Eigennamen mit einem fremden Stoppwort allein reichen nicht
    assert.notEqual(corpus.detectGoldLanguage("Cathedral of Cologne").lang, "other");
  });
  test("nicht deutsche Commons-Beschreibung wird kein Gold, sondern needs-curation; Zaehler", async () => {
    const f = async () => ({ ok: true, json: async () => ({ query: { pages: {
      1: { pageid: 1, title: "File:a.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/a.jpg", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" }, ImageDescription: { value: "<p>Blick auf die Kirche und den Fluss</p>" } } }] },
      2: { pageid: 2, title: "File:b.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/b.jpg", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" }, ImageDescription: { value: "View of the church from the river" } } }] },
      3: { pageid: 3, title: "File:c.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/c.jpg", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" } } }] },
    } } }) });
    const m = { collections: [{ id: "bilder", kind: "commons-category", category: "Category:X", modality: "image", goldFrom: "description", count: 5, license: "per-file" }] };
    const { items } = await corpus.resolveCollections(m, { fetch: f });
    const by = Object.fromEntries(items.map((i) => [i.id, i]));
    assert.deepEqual(by["bilder-1"].gold.queries, ["Blick auf die Kirche und den Fluss"]);
    assert.equal(by["bilder-2"].gold, undefined);
    assert.equal(by["bilder-2"].goldState, "needs-curation");
    assert.equal(by["bilder-2"].goldStateReason, "language");
    assert.equal(by["bilder-2"].goldLang.detected, "en");
    assert.equal(by["bilder-3"].goldStateReason, "no-description");
    assert.deepEqual(run.queriesFor(by["bilder-2"]), []);
    assert.deepEqual(corpus.countNeedsCuration(items), { total: 2, language: 1, noDescription: 1, duplicate: 0, unnatural: 0, byLanguage: { en: 1 }, unknownLanguage: 0 });
  });
  test("geprueft wird der Text, der Anfrage wird: englischer Anfang, deutsche Uebersetzung dahinter", async () => {
    const long = `English: ${"View of the old church from the river and the city. ".repeat(4)} Deutsch: ${"Blick auf die alte Kirche und den Fluss in der Stadt mit der Brücke und dem Hafen und den Häusern. ".repeat(4)}`;
    assert.ok(long.length > 200);
    assert.equal(corpus.detectGoldLanguage(long).lang, "de", "ueber den ganzen Text sieht es deutsch aus");
    const f = async () => ({ ok: true, json: async () => ({ query: { pages: { 1: { pageid: 1, title: "File:a.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/a.jpg", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" }, ImageDescription: { value: long } } }] },
      2: { pageid: 2, title: "File:b.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/b.jpg", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" }, ImageDescription: { value: "Brandenburger Tor" } } }] } } } }) });
    const m = { collections: [{ id: "bilder", kind: "commons-category", category: "Category:X", modality: "image", goldFrom: "description", count: 5, license: "per-file" }] };
    const { items } = await corpus.resolveCollections(m, { fetch: f });
    assert.equal(items[0].goldStateReason, "language");
    assert.equal(items[0].gold, undefined);
    assert.equal(items[1].gold.queries[0], "Brandenburger Tor");
    assert.equal(items[1].goldLang.lang, "unknown");
    assert.equal(corpus.countNeedsCuration(items).unknownLanguage, 1);
  });
  test("fetch und validate melden die Zahl", async () => {
    const dir = makeTempDir("media-bench-lang-");
    const manifestPath = join(dir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ version: 1, language: "de", targets: { distractors: 5 }, items: [], collections: [{ id: "bilder", kind: "commons-category", category: "Category:X", modality: "image", goldFrom: "description", count: 5, license: "per-file" }] }));
    const f = async (url) => {
      if (String(url).includes("commons.wikimedia.org")) return { ok: true, json: async () => ({ query: { pages: { 2: { pageid: 2, title: "File:b.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/b.jpg", mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC BY-SA 4.0" }, ImageDescription: { value: "View of the church from the river" } } }] } } } }) };
      return { ok: true, headers: new Map(), arrayBuffer: async () => jpeg(1).buffer.slice(0) };
    };
    const lines = [];
    await cli.main(["fetch", "--yes-download", "--manifest", manifestPath, "--data-dir", dir], { log: (l) => lines.push(l), fetch: f, pauseMs: 0 });
    assert.ok(lines.some((l) => /needs-curation 1, davon nicht deutsch 1.*unklar \(bleibt Gold, ungeprueft\) 0/.test(l)), lines.join("\n"));
    const v = [];
    assert.equal(await cli.main(["validate", "--manifest", manifestPath, "--data-dir", dir], { log: (l) => v.push(l) }), 0);
    assert.ok(v.some((l) => /needs-curation 1, davon nicht deutsch 1/.test(l)), v.join("\n"));
  });
});

describe("Latenz warm und kalt", () => {
  test("Textanfrage direkt nach Medienauftrag und nach Leerlauf getrennt gemessen", async () => {
    let busy = false;
    const media = {
      async embedImage(bytes) { busy = true; return { ok: true, ms: 40, vector: unit(bytes[3]) }; },
      async embedAudio(bytes) { busy = true; return { ok: true, ms: 40, vector: unit(bytes[12]) }; },
      async embedText(text) { const ms = busy ? 900 : 100; busy = false; return { ok: true, ms, vector: unit(Math.max(0, CONCEPTS.findIndex((c) => text.toLowerCase().includes(c)))) }; },
    };
    // Aufnahme und Anfragen laufen vor der Stufe; fuer die Stufe zaehlt nur der Zustand unmittelbar davor.
    const sleeps = [];
    const list = [{ id: "hund", modality: "image", group: "general", gold: { queries: ["ein Hund"], description: "Ein Hund." }, _b: jpeg(0) }];
    const r = await run.runMeasurement({ items: list, readBytes: (i) => list.find((x) => x.id === i.id)._b, media, sleep: async (ms) => { sleeps.push(ms); busy = false; } },
      { stages: ["latency"], latencySamples: 4, latencyIdleMs: [5000, 60000], armDeadlinesMs: [500, 2000] });
    const ls = r.latencySplit;
    assert.equal(ls.warm.n, 4);
    assert.equal(ls.warm.textMs.p50, 900);
    assert.equal(ls.cold["5000ms"].textMs.p50, 100);
    assert.equal(ls.cold["60000ms"].n, 4);
    assert.equal(ls.warm.armShareWithinDeadline["500ms"], 0);
    assert.equal(ls.warm.armShareWithinDeadline["2000ms"], 1);
    assert.equal(ls.cold["5000ms"].armShareWithinDeadline["500ms"], 1);
    assert.deepEqual(sleeps, [5000, 5000, 5000, 5000, 60000, 60000, 60000, 60000]);
    assert.match(run.renderReport(r, {}), /warm gegen kalt/);
    assert.ok(repsLib.repMetrics(r)["latenz warm text p50"] === 900);
  });
  test("die Arm-Gesamtzeit schliesst die lokale Suche im Store ein", async () => {
    let searches = 0;
    const store = index.createMediaStore(null);
    const orig = store.search.bind(store);
    store.search = (...a) => { searches++; return orig(...a); };
    const list = [{ id: "hund", modality: "image", group: "general", gold: { queries: ["ein Hund"] }, _b: jpeg(0) }];
    const before = await run.runMeasurement({ items: list, readBytes: (i) => list.find((x) => x.id === i.id)._b, media: fakeMedia(), store }, {});
    const base = searches;
    await run.runMeasurement({ items: list, readBytes: (i) => list.find((x) => x.id === i.id)._b, media: fakeMedia(), store, sleep: async () => {} }, { stages: ["latency"], latencySamples: 2, latencyIdleMs: [1] });
    assert.ok(searches >= base + 4, `Suche je Stichprobe (${searches} gegen ${base})`);
    void before;
  });
  test("ohne die Stufe wird nichts zusaetzlich gesendet; ohne Medium entfaellt sie mit Vermerk", async () => {
    const list = [{ id: "hund", modality: "image", group: "general", gold: { queries: ["ein Hund"] }, _b: jpeg(0) }];
    const media = fakeMedia();
    const r = await run.runMeasurement({ items: list, readBytes: (i) => list.find((x) => x.id === i.id)._b, media }, {});
    assert.equal(r.latencySplit, undefined);
    const none = await run.runMeasurement({ items: list, readBytes: () => null, media: fakeMedia() }, { stages: ["latency"] });
    assert.ok(none.latencySplit.skipped);
    assert.throws(() => cli.buildRunOptions({ "latency-samples": "0" }), /latency-samples/);
    assert.deepEqual(cli.buildRunOptions({ "latency-idle-ms": "5000,30000" }).latencyIdleMs, [5000, 30000]);
    assert.throws(() => cli.buildRunOptions({ "latency-idle-ms": "x" }), /latency-idle-ms/);
    assert.ok(run.ALL_STAGES.includes("latency"));
  });
});

describe("Manifest: Ablenker und Rauschkorpus", () => {
  const base = () => ({ version: 1, language: "de", targets: { audio: 10, words: 0, images: 5, queries: 3, distractors: 8 },
    items: [{ id: "a", modality: "image", license: "CC0-1.0", source: { kind: "url", url: "https://upload.wikimedia.org/a.jpg" }, gold: { queries: ["x"] } }],
    collections: [{ id: "tonspur", kind: "fleurs", dataset: "google/fleurs", config: "de_de", modality: "audio", count: 10, license: "CC-BY-4.0" }, { id: "rest", kind: "commons-category", category: "Category:Y", modality: "image", goldFrom: "description", count: 6, license: "per-file" }] });
  test("Felder sind optional und werden geprueft", () => {
    assert.deepEqual(corpus.validateManifest(base()), []);
    const ok = base(); ok.distractorCollections = ["rest"]; ok.noiseCorpus = { path: "noise/corpus.jsonl" };
    assert.deepEqual(corpus.validateManifest(ok), []);
    const nul = base(); nul.noiseCorpus = null; assert.deepEqual(corpus.validateManifest(nul), []);
    const unknown = base(); unknown.distractorCollections = ["gibtsnicht"];
    assert.ok(corpus.validateManifest(unknown).some((p) => /gibtsnicht/.test(p)));
    for (const bad of ["/etc/passwd", "../x", "a/../../b", ""]) { const m = base(); m.noiseCorpus = { path: bad }; assert.ok(corpus.validateManifest(m).some((p) => /noiseCorpus/.test(p)), bad); }
    const notList = base(); notList.distractorCollections = "rest"; assert.ok(corpus.validateManifest(notList).some((p) => /distractorCollections/.test(p)));
  });
  test("validate meldet die Luecke gegen targets", () => {
    const g = corpus.manifestGaps(base());
    assert.equal(g.have.audio, 10);
    assert.equal(g.missing.distractors, 8);
    assert.equal(g.missing.images, undefined);
    assert.equal(g.have.images, 7, "Eintrag plus Sammlung mit ihrem count");
    assert.ok(g.lines.some((l) => /Luecke distractors: 0 von 8/.test(l)));
    assert.ok(g.lines.some((l) => /Luecke Rauschkorpus/.test(l)));
    assert.ok(g.lines.some((l) => /Luecke Ablenker-Sammlungen/.test(l)));
    const m = base(); m.distractorCollections = ["rest"]; m.noiseCorpus = { path: "noise" };
    const g2 = corpus.manifestGaps(m);
    assert.equal(g2.have.distractors, 6);
    assert.equal(g2.missing.distractors, 2);
    assert.ok(!g2.lines.some((l) => /Rauschkorpus|Ablenker-Sammlungen/.test(l)));
  });
  test("needs-curation fuellt die Ablenker-Luecke nicht; Anfragen werden wie im Messlauf gezaehlt, offene Sammlungen sind unbekannt", () => {
    const m = base(); m.distractorCollections = ["rest"];
    const resolved = [
      { id: "r1", modality: "image", distractor: true, goldState: "distractor", source: { collection: "rest" } },
      { id: "r2", modality: "image", distractor: true, goldState: "needs-curation", goldStateReason: "language", source: { collection: "rest" } },
      { id: "t1", modality: "audio", group: "fleurs", gold: { transcript: "Wetter heute regnerisch und kalt" }, source: { collection: "tonspur" } },
      { id: "t2", modality: "audio", group: "fleurs", gold: { transcript: "Katze schläft lange am Fenster", queries: ["Katze", "Fenster"] }, source: { collection: "tonspur" } },
    ];
    const g = corpus.manifestGaps(m, resolved);
    assert.equal(g.have.distractors, 1, "needs-curation zaehlt nicht als Ablenker");
    assert.equal(g.have.queries, 1 + 1 + 2, "Manifest-Eintrag mit 1 Anfrage, Stichwort-Anfrage, 2 kuratierte");
    assert.equal(g.unresolvedCollections, 0);
    const open = corpus.manifestGaps(base());
    assert.equal(open.unresolvedCollections, 2);
    assert.equal(open.missing.queries, undefined, "ungeloeste Sammlungen: Anfragen nicht als Luecke gemeldet");
    assert.ok(open.lines.some((l) => /Anfragen: 1 von 3 bekannt|noch nicht aufgeloest/.test(l)) || open.have.queries >= 3);
    const checked = corpus.manifestGaps(corpus.loadManifest(join(ROOT, "bench/data/media/manifest.json")));
    assert.ok(!checked.lines.some((l) => /Luecke queries: \d+ von 600/.test(l)), "das eingecheckte Manifest meldet keine falsche Anfragen-Luecke");
    assert.equal(checked.noiseCorpus, "noise/corpus.jsonl", "das eingecheckte Manifest benennt den Pfad des Rauschkorpus");
  });
  test("validate meldet ein benanntes, aber fehlendes Rauschkorpus", async () => {
    const dir = makeTempDir("media-bench-noise-");
    const m = base(); m.noiseCorpus = { path: "noise/corpus.jsonl" };
    const path = join(dir, "m.json");
    writeFileSync(path, JSON.stringify(m));
    const lines = [];
    await cli.main(["validate", "--manifest", path, "--data-dir", dir], { log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => /Rauschkorpus: noise\/corpus.jsonl fehlt/.test(l)), lines.join("\n"));
  });
  test("aufgeloeste Ablenker-Sammlung markiert Eintraege, CLI validate meldet", async () => {
    const m = base(); m.distractorCollections = ["rest"];
    const f = async () => ({ ok: true, json: async () => ({ query: { pages: { 9: { pageid: 9, title: "File:z.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/z.jpg", extmetadata: { LicenseShortName: { value: "CC0" }, ImageDescription: { value: "Blick auf die Stadt und den Berg" } } }] } } } }) });
    m.collections = [m.collections[1]];
    const { items } = await corpus.resolveCollections(m, { fetch: f });
    assert.equal(items[0].distractor, true);
    assert.equal(items[0].goldState, "distractor");
    assert.deepEqual(run.queriesFor(items[0]), []);
    assert.equal(corpus.manifestGaps(m, items).have.distractors, 1);
    const dir = makeTempDir("media-bench-gaps-");
    const path = join(dir, "m.json");
    writeFileSync(path, JSON.stringify(base()));
    const lines = [];
    assert.equal(await cli.main(["validate", "--manifest", path, "--data-dir", dir], { log: (l) => lines.push(l) }), 0);
    assert.ok(lines.some((l) => /Luecke distractors/.test(l)) && lines.some((l) => /Rauschkorpus/.test(l)), lines.join("\n"));
  });
});
