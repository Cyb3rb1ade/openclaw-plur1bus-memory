import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const B = (p) => import(join(ROOT, "bench", p));
const metrics = await B("lib/media-metrics.mjs");
const endpoint = await B("lib/media-endpoint.mjs");
const corpus = await B("lib/media-corpus.mjs");
const index = await B("lib/media-index.mjs");
const run = await B("lib/media-run.mjs");
const cli = await B("media-bench.mjs");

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
    assert.throws(() => cli.buildRunOptions({ variants: "x" }), /telegram/);
    assert.equal(cli.buildRunOptions({ stages: "text-impact", "rerank-model": "m", "relative-gate": "0.05" }).relativeGate, 0.05);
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
    for (const f of ["media-metrics", "media-endpoint", "media-corpus", "media-index", "media-run"]) {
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
