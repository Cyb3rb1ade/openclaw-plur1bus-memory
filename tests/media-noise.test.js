import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const B = (p) => import(pathToFileURL(join(ROOT, "bench", p)).href);
const corpus = await B("lib/media-corpus.mjs");
const noise = await B("lib/media-noise.mjs");
const est = await B("lib/media-estimate.mjs");
const run = await B("lib/media-run.mjs");
const cli = await B("media-bench.mjs");

const para = (n, len = 300) => `Absatz ${n} ${"Die Stadt liegt am Fluss und hat viele Einwohner. ".repeat(20)}`.slice(0, len).replace(/\s+\S*$/, ".");
const article = (i, paras = 6) => ({ id: String(i), url: `https://de.wikipedia.org/wiki/Artikel_${i}`, title: `Artikel ${i}`, text: Array.from({ length: paras }, (_, k) => para(`${i}-${k}`, 250 + 40 * k)).join("\n\n") });
const NUM_ROWS = 5000;

/** Fake fuer datasets-server: /size und /rows; protokolliert Anfragen. */
function fakeServer({ log = [], throttleFirst = 0, status = null } = {}) {
  let throttled = 0;
  const f = async (url, init = {}) => {
    log.push({ url, init });
    const u = new URL(url);
    assert.equal(u.hostname, "datasets-server.huggingface.co", "nur der Zeilen-Dienst");
    if (status) return new Response("x", { status });
    if (u.pathname === "/size") return Response.json({ size: { config: { num_rows: NUM_ROWS } } });
    if (u.pathname === "/rows") {
      if (throttled < throttleFirst) { throttled++; return new Response("slow", { status: 429, headers: { "retry-after": "7" } }); }
      const offset = Number(u.searchParams.get("offset"));
      const length = Number(u.searchParams.get("length"));
      return Response.json({ rows: Array.from({ length }, (_, k) => ({ row_idx: offset + k, row: article(offset + k) })) });
    }
    return new Response("nope", { status: 404 });
  };
  return f;
}
const lines = (path) => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("Rauschkorpus: Manifest", () => {
  const base = (nc) => ({ version: 1, language: "de", noiseCorpus: nc });
  test("count ist optional und liegt zwischen 100 und 20000", () => {
    assert.deepEqual(corpus.validateManifest(base({ path: "noise/corpus.jsonl" })), []);
    assert.deepEqual(corpus.validateManifest(base({ path: "noise/corpus.jsonl", count: 3000 })), []);
    for (const bad of [99, 20001, 1.5, "3000", -1]) assert.ok(corpus.validateManifest(base({ path: "n.jsonl", count: bad })).some((p) => /noiseCorpus.count/.test(p)), String(bad));
  });
  test("das eingecheckte Manifest nennt 3000 Absaetze und die Lizenz der Datensatzkarte", () => {
    const m = corpus.loadManifest(join(ROOT, "bench/data/media/manifest.json"));
    assert.equal(m.noiseCorpus.count, 3000);
    assert.match(m.noiseCorpus.license, /CC-BY-SA-3\.0/);
    assert.deepEqual(corpus.validateManifest(m), []);
  });
});

describe("Rauschkorpus: Absaetze", () => {
  test("nur Fliesstext von 200 bis 800 Zeichen, keine Listen, Tabellenreste oder Einzelzeilen", () => {
    const good = para("a", 400);
    const text = [
      "Einleitung kurz.", good, "* Listenpunkt " + "x".repeat(300) + ".", "{| class=\"wikitable\" " + "y".repeat(300) + ".", "Abschnitt\n" + good,
      "z".repeat(900) + ".", "Ohne Satzende " + "wort ".repeat(60), "1 2 3 4 5 6 7 8 9 0 ".repeat(20) + ".", para("b", 700),
    ].join("\n\n");
    const got = noise.extractParagraphs(text);
    assert.deepEqual(got, [good, para("b", 700)]);
    for (const p of got) assert.ok(p.length >= 200 && p.length <= 800 && !p.includes("\n"));
  });
  test("je Artikel hoechstens zwei Absaetze, deterministisch", () => {
    const a = article(7, 8);
    const one = noise.pickParagraphs(a, { seed: 1, perArticle: 2 });
    assert.ok(one.length >= 1 && one.length <= 2);
    assert.deepEqual(one, noise.pickParagraphs(a, { seed: 1, perArticle: 2 }));
    assert.equal(noise.pickParagraphs(a, { seed: 1, perArticle: 1 }).length, 1);
    assert.equal(noise.pickParagraphs({ ...a, text: "kurz" }, { seed: 1, perArticle: 2 }).length, 0);
  });
});

describe("Rauschkorpus: Aufbau", () => {
  const opts = (dir, extra = {}) => ({ dataDir: dir, manifest: { noiseCorpus: { path: "noise/corpus.jsonl", count: 100, license: "CC-BY-SA-3.0" } }, sleep: async () => {}, pauseMs: 0, ...extra });
  test("baut genau count Zeilen mit Quelle, Lizenz und Sprache; nur Zeilen-Dienst, generischer User-Agent, kein Token", async () => {
    const dir = makeTempDir("noise-build-");
    const log = [];
    const res = await noise.buildNoiseCorpus({ ...opts(dir), fetch: fakeServer({ log }) });
    const rows = lines(join(dir, "noise/corpus.jsonl"));
    assert.equal(rows.length, 100);
    assert.equal(res.written, 100);
    assert.equal(new Set(rows.map((r) => r.id)).size, 100);
    for (const r of rows) {
      assert.equal(r.lang, "de");
      assert.match(r.license, /CC-BY-SA-3\.0/);
      assert.match(r.license, /GFDL/);
      assert.deepEqual(Object.keys(r.source).sort(), ["config", "dataset", "title", "url"]);
      assert.equal(r.source.dataset, "wikimedia/wikipedia");
      assert.equal(r.source.config, "20231101.de");
      assert.ok(r.text.length >= 200 && r.text.length <= 800);
    }
    const perTitle = {};
    for (const r of rows) perTitle[r.source.title] = (perTitle[r.source.title] ?? 0) + 1;
    assert.ok(Math.max(...Object.values(perTitle)) <= 2);
    for (const { init } of log) {
      assert.equal(init.headers["user-agent"], "plur1bus-media-bench-bot/1.0 (https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory; benchmark corpus download)");
      assert.deepEqual(Object.keys(init.headers), ["user-agent"]);
      assert.equal(init.redirect, "manual");
    }
    assert.ok(log.every((l) => !/wiki(pedia|media)\.org/.test(new URL(l.url).hostname)));
    assert.deepEqual(readdirSync(join(dir, "noise")), ["corpus.jsonl"], "atomar: keine Reste");
    const offsets = log.filter((l) => l.url.includes("/rows")).map((l) => Number(new URL(l.url).searchParams.get("offset")));
    assert.ok(Math.max(...offsets) - Math.min(...offsets) > NUM_ROWS / 3, "Offsets sind ueber den Datensatz verteilt");
    assert.ok(offsets.every((o) => o >= 0 && o < NUM_ROWS));
  });
  test("gleiche Eingabe gibt gleiche Datei; anderer Seed gibt andere Auswahl", async () => {
    const a = makeTempDir("noise-det-a-");
    const b = makeTempDir("noise-det-b-");
    const c = makeTempDir("noise-det-c-");
    await noise.buildNoiseCorpus({ ...opts(a), fetch: fakeServer() });
    await noise.buildNoiseCorpus({ ...opts(b), fetch: fakeServer() });
    await noise.buildNoiseCorpus({ ...opts(c, { manifest: { noiseCorpus: { path: "noise/corpus.jsonl", count: 100, seed: 99 } } }), fetch: fakeServer() });
    assert.equal(readFileSync(join(a, "noise/corpus.jsonl"), "utf8"), readFileSync(join(b, "noise/corpus.jsonl"), "utf8"));
    assert.notEqual(readFileSync(join(a, "noise/corpus.jsonl"), "utf8"), readFileSync(join(c, "noise/corpus.jsonl"), "utf8"));
  });
  test("429 wartet laut Retry-After und wiederholt; Pause zwischen den Anfragen", async () => {
    const dir = makeTempDir("noise-429-");
    const waits = [];
    await noise.buildNoiseCorpus({ ...opts(dir), pauseMs: 250, sleep: async (ms) => { waits.push(ms); }, fetch: fakeServer({ throttleFirst: 2 }) });
    assert.ok(waits.filter((w) => w === 250).length >= 2, "Pause je Anfrage");
    assert.ok(waits.some((w) => w >= 7000), "Retry-After wird eingehalten");
    assert.equal(lines(join(dir, "noise/corpus.jsonl")).length, 100);
  });
  test("vorhandene Datei bleibt, es gibt keine Anfrage", async () => {
    const dir = makeTempDir("noise-keep-");
    mkdirSync(join(dir, "noise"));
    writeFileSync(join(dir, "noise/corpus.jsonl"), "alt\n");
    const res = await noise.buildNoiseCorpus({ ...opts(dir), fetch: async () => { throw new Error("kein Netz"); } });
    assert.equal(res.skipped, true);
    assert.equal(readFileSync(join(dir, "noise/corpus.jsonl"), "utf8"), "alt\n");
  });
  test("transiente Fehler (500, 502, 504, fetch failed, kaputtes JSON) werden mit Wartezeit wiederholt", async () => {
    const dir = makeTempDir("noise-transient-");
    const inner = fakeServer();
    const plan = ["502", "throw", "504", "500", "json"];
    let rowsCalls = 0;
    const waits = [];
    const f = async (url, init) => {
      if (new URL(url).pathname === "/rows") {
        const step = plan[rowsCalls++];
        if (step === "throw") throw new TypeError("fetch failed");
        if (step === "json") return new Response("{kaputt", { status: 200 });
        if (step) return new Response("x", { status: Number(step) });
      }
      return inner(url, init);
    };
    await noise.buildNoiseCorpus({ ...opts(dir), sleep: async (ms) => { waits.push(ms); }, fetch: f });
    assert.equal(lines(join(dir, "noise/corpus.jsonl")).length, 100);
    assert.ok(waits.filter((w) => w >= 5000).length >= 5, "je Wiederholung Wartezeit mit Backoff");
  });
  test("dauerhafter Netzfehler endet nach den Wiederholungen mit Fehler und schreibt nichts", async () => {
    const dir = makeTempDir("noise-transient-dead-");
    let calls = 0;
    await assert.rejects(noise.buildNoiseCorpus({ ...opts(dir), fetch: async () => { calls++; throw new TypeError("fetch failed"); } }), /fetch failed/);
    assert.ok(calls > 1 && calls <= 7);
    assert.equal(existsSync(join(dir, "noise/corpus.jsonl")), false);
  });
  test("HTTP 422 nennt den Zeilen-Dienst und schreibt nichts", async () => {
    const dir = makeTempDir("noise-422-");
    await assert.rejects(noise.buildNoiseCorpus({ ...opts(dir), fetch: fakeServer({ status: 422 }) }), /422/);
    assert.equal(existsSync(join(dir, "noise/corpus.jsonl")), false);
  });
  test("zu wenige brauchbare Absaetze: Fehler, keine halbe Datei", async () => {
    const dir = makeTempDir("noise-short-");
    const f = async (url) => {
      const u = new URL(url);
      if (u.pathname === "/size") return Response.json({ size: { config: { num_rows: 50 } } });
      return Response.json({ rows: Array.from({ length: Number(u.searchParams.get("length")) }, (_, k) => ({ row_idx: k, row: { id: String(k), url: "https://de.wikipedia.org/wiki/x", title: `T${k}`, text: "kurz" } })) });
    };
    await assert.rejects(noise.buildNoiseCorpus({ ...opts(dir), fetch: f }), /nur 0 von 100/);
    assert.equal(existsSync(join(dir, "noise/corpus.jsonl")), false);
  });
  test("Redirect auf fremden Host wird abgelehnt", async () => {
    const dir = makeTempDir("noise-redir-");
    const f = async () => new Response(null, { status: 302, headers: { location: "https://de.wikipedia.org/x" } });
    await assert.rejects(noise.buildNoiseCorpus({ ...opts(dir), fetch: f }), /nicht zugelassen/);
  });
});

describe("Rauschkorpus: Leser", () => {
  test("fehlende Datei gibt null, gueltige Datei Texte, kaputte Zeile einen Fehler", () => {
    const dir = makeTempDir("noise-read-");
    const m = { noiseCorpus: { path: "noise/corpus.jsonl" } };
    assert.equal(noise.readNoiseCorpus(dir, m), null);
    assert.equal(noise.readNoiseCorpus(dir, {}), null);
    mkdirSync(join(dir, "noise"));
    const row = (id) => JSON.stringify({ id, text: "Text ".repeat(50), lang: "de", source: { dataset: "d", config: "c", title: "t", url: "u" }, license: "x" });
    writeFileSync(join(dir, "noise/corpus.jsonl"), `${row("n1")}\n${row("n2")}\n`);
    const got = noise.readNoiseCorpus(dir, m);
    assert.deepEqual(got.texts.map((t) => t.id), ["n1", "n2"]);
    writeFileSync(join(dir, "noise/corpus.jsonl"), `${row("n1")}\n{kaputt\n`);
    assert.throws(() => noise.readNoiseCorpus(dir, m), /Zeile 2/);
    writeFileSync(join(dir, "noise/corpus.jsonl"), `${row("n1")}\n${row("n1")}\n`);
    assert.throws(() => noise.readNoiseCorpus(dir, m), /doppelt/);
  });
});

describe("Rauschkorpus: Zeilenzahl", () => {
  test("weicht die Zeilenzahl von noiseCorpus.count ab, meldet der Leser eine Warnung; sonst keine", () => {
    const dir = makeTempDir("noise-count-");
    mkdirSync(join(dir, "noise"));
    const row = (id) => JSON.stringify({ id, text: "Text ".repeat(50), lang: "de" });
    writeFileSync(join(dir, "noise/corpus.jsonl"), `${row("n1")}\n${row("n2")}\n`);
    const short = noise.readNoiseCorpus(dir, { noiseCorpus: { path: "noise/corpus.jsonl", count: 5 } });
    assert.equal(short.texts.length, 2);
    assert.equal(short.warnings.length, 1);
    assert.match(short.warnings[0], /2 .*5/);
    assert.deepEqual(noise.readNoiseCorpus(dir, { noiseCorpus: { path: "noise/corpus.jsonl", count: 2 } }).warnings, []);
  });
  test("run meldet die Abweichung im Protokoll", async () => {
    const dir = makeTempDir("noise-count-cli-");
    mkdirSync(join(dir, "noise"));
    const row = (id) => JSON.stringify({ id, text: "Text ".repeat(50), lang: "de" });
    writeFileSync(join(dir, "noise/corpus.jsonl"), `${row("n1")}\n`);
    const p = join(dir, "m.json");
    writeFileSync(p, JSON.stringify({ version: 1, language: "de", noiseCorpus: { path: "noise/corpus.jsonl", count: 100 } }));
    const out = [];
    await cli.main(["run", "--estimate", "--manifest", p, "--data-dir", dir], { log: (l) => out.push(l) });
    assert.ok(out.some((l) => /Rauschkorpus.*1 .*100/.test(l)), out.join("\n"));
  });
});

describe("Rauschkorpus: fetch-Befehl", () => {
  const manifestFile = (dir, extra = {}) => {
    const p = join(dir, "m.json");
    writeFileSync(p, JSON.stringify({ version: 1, language: "de", noiseCorpus: { path: "noise/corpus.jsonl", count: 100 }, ...extra }));
    return p;
  };
  test("--only noise baut nur das Rauschkorpus; ohne --yes-download nichts", async () => {
    const dir = makeTempDir("noise-cli-");
    const m = manifestFile(dir);
    const out = [];
    assert.equal(await cli.main(["fetch", "--only", "noise", "--manifest", m, "--data-dir", dir], { log: (l) => out.push(l), fetch: async () => { throw new Error("kein Netz"); } }), 0);
    assert.ok(out.some((l) => /Rauschkorpus/.test(l)));
    assert.equal(existsSync(join(dir, "noise/corpus.jsonl")), false);
    assert.equal(await cli.main(["fetch", "--yes-download", "--only", "noise", "--manifest", m, "--data-dir", dir], { log: (l) => out.push(l), fetch: fakeServer(), pauseMs: 0, sleep: async () => {} }), 0);
    assert.equal(lines(join(dir, "noise/corpus.jsonl")).length, 100);
    assert.equal(existsSync(join(dir, "resolved.json")), false, "--only noise loest keine Sammlungen auf");
    assert.ok(out.some((l) => /Rauschkorpus: 100/.test(l)));
  });
  test("--only kennt nur noise", async () => {
    const dir = makeTempDir("noise-cli-bad-");
    await assert.rejects(cli.main(["fetch", "--yes-download", "--only", "audio", "--manifest", manifestFile(dir), "--data-dir", dir], { log: () => {} }), /--only/);
  });
  test("ohne --only folgt das Rauschkorpus am Ende von fetch", async () => {
    const dir = makeTempDir("noise-cli-all-");
    const m = manifestFile(dir);
    const out = [];
    assert.equal(await cli.main(["fetch", "--yes-download", "--manifest", m, "--data-dir", dir], { log: (l) => out.push(l), fetch: fakeServer(), pauseMs: 0, sleep: async () => {} }), 0);
    assert.ok(existsSync(join(dir, "resolved.json")));
    assert.equal(lines(join(dir, "noise/corpus.jsonl")).length, 100);
  });
  test("Manifest ohne noiseCorpus: --only noise meldet das und gibt 1", async () => {
    const dir = makeTempDir("noise-cli-none-");
    const p = join(dir, "m.json");
    writeFileSync(p, JSON.stringify({ version: 1, language: "de" }));
    assert.equal(await cli.main(["fetch", "--yes-download", "--only", "noise", "--manifest", p, "--data-dir", dir], { log: () => {}, fetch: fakeServer() }), 1);
  });
});

describe("Rauschkorpus: text-impact", () => {
  const CONCEPTS = ["wetter", "katze"];
  const unit = (i, n = 6) => Array.from({ length: n }, (_, k) => (k === i ? 1 : 0.01));
  const fakeMedia = () => ({ async embedImage() { return { ok: true, ms: 1, vector: unit(5) }; }, async embedAudio() { return { ok: true, ms: 1, vector: unit(5) }; }, async embedText() { return { ok: true, ms: 1, vector: unit(5) }; } });
  const items = () => [
    { id: "w1", modality: "audio", group: "fleurs", gold: { transcript: "Wetter heute regnerisch", queries: ["Wetter heute"] }, _b: Buffer.from("RIFFxxxxWAVE") },
    { id: "w2", modality: "audio", group: "fleurs", gold: { transcript: "Katze schlaeft lange", queries: ["Katze schlaeft"] }, _b: Buffer.from("RIFFxxxxWAVE") },
  ];
  const textEmbed = async (texts) => texts.map((t) => (t.toLowerCase().includes("wetter") ? unit(0) : t.toLowerCase().includes("katze") ? unit(1) : unit(2 + (t.length % 3))));
  const rerank = async (q, docs, topN) => ({ ok: true, inputTokens: 10, results: docs.map((d, i) => ({ index: i, score: d.toLowerCase().includes(q.split(" ")[0].toLowerCase()) ? 0.9 : 0.1 })).sort((a, b) => b.score - a.score).slice(0, topN) });
  const go = (noiseTexts) => { const list = items(); return run.runMeasurement({ items: list, readBytes: (i) => list.find((x) => x.id === i.id)._b, media: fakeMedia(), textEmbed, rerank, noiseTexts }, { stages: ["text-impact"], topN: 2, candidates: 5, impactQueries: 10 }); };
  test("Rauschtexte kommen in den Text-Store, zaehlen nie als Gold, und die Zahl steht im Ergebnis und Bericht", async () => {
    const noiseTexts = Array.from({ length: 40 }, (_, i) => ({ id: `noise-${i}`, text: `${i % 2 ? "Wetter" : "Katze"} im Rauschen Nummer ${i}` }));
    const base = await go(null);
    const withNoise = await go(noiseTexts);
    assert.equal(base.impact.noiseTexts, 0);
    assert.equal(withNoise.impact.noiseTexts, 40);
    assert.ok(base.notes.some((n) => /ohne Rauschkorpus/.test(n)));
    assert.ok(!withNoise.notes.some((n) => /ohne Rauschkorpus/.test(n)));
    assert.equal(withNoise.impact.withoutArm.recall["@1"] <= base.impact.withoutArm.recall["@1"], true, "Rauschen macht den Text-Recall nicht leichter");
    assert.match(run.renderReport(withNoise, { name: "n" }), /Rauschtexte 40/);
    assert.match(run.renderReport(base, { name: "n" }), /ohne Rauschkorpus/);
  });
  test("gleiche Rauschtexte geben in jeder Wiederholung dieselben Ergebnisse", async () => {
    const noiseTexts = Array.from({ length: 10 }, (_, i) => ({ id: `noise-${i}`, text: `Wetter Nummer ${i}` }));
    assert.deepEqual((await go(noiseTexts)).impact, (await go(noiseTexts)).impact);
  });
});

describe("Kostenschaetzung", () => {
  const items = () => [
    { id: "a1", modality: "audio", group: "fleurs", gold: { transcript: "Wetter heute regnerisch und kalt", queries: ["Wetter heute", "Regen"] } },
    { id: "a2", modality: "audio", group: "fleurs", gold: { transcript: "Katze schlaeft lange am Fenster" } },
    { id: "i1", modality: "image", group: "general", gold: { queries: ["ein Hund"], description: "Ein Hund." } },
    { id: "d1", modality: "image", distractor: true, group: "general" },
  ];
  const noiseTexts = Array.from({ length: 128 }, (_, i) => ({ id: `n${i}`, text: `${String(i).padStart(3, "0")}${"x".repeat(497)}` }));
  const opts = (extra = {}) => ({ stages: ["recall", "text-impact", "fused", "latency", "wer", "describe"], reps: 3, queryPrefixes: [""], variants: [], impactQueries: 100, candidates: 30, rerankDocs: 4, docChars: 300, latencySamples: 10, latencyIdleMs: [30000], cohereCap: 1_000_000, ...extra });
  test("zaehlt Einbettungsaufrufe, Cohere-Aufrufe und Tokens je Stufe", () => {
    const e = est.estimateRun({ items: items(), noiseTexts, opts: opts(), rerankModel: "rerank-v5.0-fast" });
    // text-impact: 3 Anfragen (2 + keine fuer a2? a2 hat Stichwort-Anfrage) -> Aufrufe je Wiederholung = 2 je Anfrage
    const queries = e.stages["text-impact"].queries;
    assert.equal(queries, 3, "a1: 2 kuratierte, a2: 1 Stichwort; i1 ist kein Text");
    assert.equal(e.stages["text-impact"].cohereCalls, queries * 2 * 3);
    assert.equal(e.stages.fused.cohereCalls, e.stages.fused.queries * 3);
    const t = e.stages["text-impact"].cohereTokens;
    assert.ok(t > 70_000 && t < 90_000, `Tokens ${t}`);
    assert.equal(e.total.cohereCalls, e.stages["text-impact"].cohereCalls + e.stages.fused.cohereCalls);
    assert.equal(e.total.cohereTokens, e.stages["text-impact"].cohereTokens + e.stages.fused.cohereTokens);
    assert.equal(e.noiseTexts, 128);
    assert.equal(e.stages.recall.cohereCalls, 0);
    assert.ok(e.stages.latency.mediaCalls > 0 && e.stages.latency.idleSeconds === 10 * 30 * 3);
    assert.equal(e.stages.wer.chatCalls, 2 * 3);
    assert.equal(e.stages.describe.chatCalls, 1 * 3, "Ablenker ohne Transkript werden nicht beschrieben");
    assert.ok(e.embeddings.openai.calls >= Math.ceil((128 + 2 + 4) / 64), "Texte werden einmal je Lauf eingebettet");
  });
  test("fused ohne text-impact zaehlt die Hauptschleife (zwei Rerank-Aufrufe je Text-Anfrage) mit", () => {
    const both = est.estimateRun({ items: items(), noiseTexts, opts: opts({ stages: ["recall", "text-impact", "fused"] }), rerankModel: "m" });
    const onlyFused = est.estimateRun({ items: items(), noiseTexts, opts: opts({ stages: ["recall", "fused"] }), rerankModel: "m" });
    const loop = onlyFused.stages["text-impact"];
    assert.ok(loop, "Kosten der Schleife stehen unter text-impact");
    assert.equal(loop.cohereCalls, both.stages["text-impact"].cohereCalls);
    assert.equal(loop.cohereTokens, both.stages["text-impact"].cohereTokens);
    assert.equal(onlyFused.total.cohereCalls, both.total.cohereCalls);
    assert.equal(onlyFused.total.cohereTokens, both.total.cohereTokens);
    assert.equal(onlyFused.total.mediaCalls, both.total.mediaCalls);
    const capped = est.estimateRun({ items: items(), noiseTexts, opts: opts({ stages: ["fused"], cohereCap: 50_000 }), rerankModel: "m" });
    assert.equal(capped.cap.fits, false);
  });
  test("weniger Wiederholungen: Cohere-Aufrufe skalieren linear, Einbettung des Textstores bleibt gleich", () => {
    const e3 = est.estimateRun({ items: items(), noiseTexts, opts: opts({ reps: 3 }), rerankModel: "m" });
    const e1 = est.estimateRun({ items: items(), noiseTexts, opts: opts({ reps: 1 }), rerankModel: "m" });
    assert.equal(e3.total.cohereCalls, 3 * e1.total.cohereCalls);
    assert.equal(e3.total.cohereTokens, 3 * e1.total.cohereTokens);
    assert.equal(e3.embeddings.openai.calls, e1.embeddings.openai.calls);
  });
  test("Vergleich mit dem Deckel und dem Kostenbuch, das den Deckel nur senken kann", () => {
    const small = est.estimateRun({ items: items(), noiseTexts, opts: opts({ cohereCap: 10_000 }), rerankModel: "m" });
    assert.equal(small.cap.fits, false);
    assert.ok(small.cap.overBy > 0);
    const ledger = { cap: 5000, confirmedTokens: 1000, unconfirmedTokens: 500 };
    const withLedger = est.estimateRun({ items: items(), noiseTexts, opts: opts({ cohereCap: 9_000_000 }), rerankModel: "m", ledger });
    assert.equal(withLedger.cap.effectiveCap, 5000, "das Buch senkt den Deckel");
    assert.equal(withLedger.cap.ledgerUsed, 1500);
    assert.equal(withLedger.cap.remaining, 3500);
    const text = est.renderEstimate(withLedger).join("\n");
    assert.match(text, /Kostenbuch/);
    assert.match(text, /nur senken/);
  });
  test("ohne Rauschkorpus wird das vermerkt; ohne bezahlte Stufen keine Cohere-Aufrufe", () => {
    const e = est.estimateRun({ items: items(), noiseTexts: null, opts: opts({ stages: ["recall"] }), rerankModel: null });
    assert.equal(e.noiseTexts, 0);
    assert.equal(e.total.cohereCalls, 0);
    assert.match(est.renderEstimate(e).join("\n"), /kein Cohere-Aufruf/);
    const paid = est.estimateRun({ items: items(), noiseTexts: null, opts: opts(), rerankModel: "m" });
    assert.match(est.renderEstimate(paid).join("\n"), /ohne Rauschkorpus/);
  });
  test("run --estimate braucht weder Netz noch Schluessel und schreibt nichts", async () => {
    const dir = makeTempDir("noise-est-");
    mkdirSync(join(dir, "noise"));
    writeFileSync(join(dir, "noise/corpus.jsonl"), noiseTexts.map((n) => JSON.stringify({ id: n.id, text: n.text, lang: "de", source: {}, license: "x" })).join("\n") + "\n");
    writeFileSync(join(dir, "resolved.json"), JSON.stringify({ items: items() }));
    writeFileSync(join(dir, "lock.json"), JSON.stringify(Object.fromEntries(items().map((i) => [i.id, { sha256: "0".repeat(64), bytes: 1, file: `files/${i.id}` }]))));
    const m = join(dir, "m.json");
    writeFileSync(m, JSON.stringify({ version: 1, language: "de", noiseCorpus: { path: "noise/corpus.jsonl" } }));
    const saved = { o: process.env.BENCH_OPENAI_API_KEY, c: process.env.BENCH_COHERE_API_KEY };
    delete process.env.BENCH_OPENAI_API_KEY; delete process.env.BENCH_COHERE_API_KEY;
    const out = [];
    try {
      const code = await cli.main(["run", "--estimate", "--manifest", m, "--data-dir", dir, "--results-dir", join(dir, "res"), "--stages", "text-impact,fused", "--reps", "3", "--rerank-model", "rerank-v5.0-fast", "--cohere-cap", "2000000"], { log: (l) => out.push(l), fetch: async () => { throw new Error("kein Netz"); } });
      assert.equal(code, 0);
    } finally { if (saved.o) process.env.BENCH_OPENAI_API_KEY = saved.o; if (saved.c) process.env.BENCH_COHERE_API_KEY = saved.c; }
    const text = out.join("\n");
    assert.match(text, /Rauschtexte: 128/);
    assert.match(text, /Cohere-Aufrufe/);
    assert.match(text, /Deckel 2000000/);
    assert.equal(existsSync(join(dir, "res")), false, "kein Kostenbuch, keine Ergebnisse");
  });
});
