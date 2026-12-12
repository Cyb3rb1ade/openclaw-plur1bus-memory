import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test, { describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const corpus = await import(pathToFileURL(join(ROOT, "bench/lib/media-corpus.mjs")).href);
const noise = await import(pathToFileURL(join(ROOT, "bench/lib/media-noise.mjs")).href);
const cli = await import(pathToFileURL(join(ROOT, "bench/media-bench.mjs")).href);

const DEFAULT_UA = "plur1bus-media-bench-bot/1.0 (https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory; benchmark corpus download)";
const CUSTOM_UA = "test-agent/1.0 (contact: placeholder)";
const haveTar = spawnSync("tar", ["--version"], { stdio: "ignore" }).status === 0;
const CDN = "https://us.aws.cdn.hf.co/xet-bridge-us/abc/def?sig=1";

const uaOf = (init) => init?.headers?.["user-agent"] ?? init?.headers?.get?.("user-agent");
const row = (id, file, text) => [id, file, text, text.toLowerCase(), "p h", "100", "MALE"].join("\t");

/** Fake fuer alle Hosts; protokolliert Host und User-Agent jeder Anfrage. */
function recordingFetch(seen, { tar } = {}) {
  return async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ host: u.hostname, ua: uaOf(init) });
    if (u.hostname === "commons.wikimedia.org") return Response.json({ query: { pages: {} } });
    if (u.hostname === "datasets-server.huggingface.co" && u.pathname === "/size") return Response.json({ size: { config: { num_rows: 5000 } } });
    if (u.hostname === "datasets-server.huggingface.co" && u.pathname === "/rows") {
      if (u.searchParams.get("dataset") === "google/fleurs") return Response.json({ rows: [] });
      return new Response("nope", { status: 404 });
    }
    if (u.hostname === "huggingface.co") {
      if (u.pathname.endsWith(".tsv")) return new Response(`${row("10", "1.wav", "Satz eins.")}\n`, { status: 200 });
      return new Response(null, { status: 302, headers: { location: CDN } });
    }
    if (u.hostname === "us.aws.cdn.hf.co") return new Response(tar ?? "x", { status: 200, headers: { "content-length": String((tar ?? "x").length) } });
    return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { "content-type": "image/jpeg" } });
  };
}

describe("--user-agent: Kommandozeile", () => {
  test("gueltiger Wert wird gelesen", () => {
    const { flags } = cli.parseMediaArgs(["fetch", "--yes-download", "--user-agent", CUSTOM_UA]);
    assert.equal(flags["user-agent"], CUSTOM_UA);
  });
  test("ungueltige Werte werden abgelehnt", () => {
    for (const bad of ["", "a".repeat(301), "zeile\nzwei", "tab\there", "bell\x07", "umlaut-ä", "del\x7f"]) {
      assert.throws(() => cli.parseMediaArgs(["fetch", "--user-agent", bad]), /user-agent/, JSON.stringify(bad));
    }
    assert.throws(() => cli.parseMediaArgs(["fetch", "--user-agent"]), /braucht einen Wert/);
  });
  test("Grenzen 1 und 300 Zeichen sind erlaubt", () => {
    assert.equal(cli.parseMediaArgs(["fetch", "--user-agent", "a"]).flags["user-agent"], "a");
    assert.equal(cli.parseMediaArgs(["fetch", "--user-agent", "a".repeat(300)]).flags["user-agent"].length, 300);
  });
});

describe("--user-agent: Netzaufrufe", () => {
  const commons = { id: "bilder", kind: "commons-category", category: "Category:X", modality: "image", goldFrom: "description", count: 2, license: "per-file" };
  const fleursRows = { id: "fleurs-rows", kind: "fleurs", dataset: "google/fleurs", config: "de_de", split: "test", modality: "audio", count: 1, license: "CC-BY-4.0" };
  const fleursArchive = { id: "fleurs-arch", kind: "fleurs", source: "archive", dataset: "google/fleurs", config: "de_de", split: "test", excludeSplits: ["dev"], modality: "audio", count: 1, license: "CC-BY-4.0", archiveSha256: "a".repeat(64) };

  test("resolveCollections: Commons, FLEURS-Zeilendienst und FLEURS-TSV tragen den Wert", async () => {
    const seen = [];
    await corpus.resolveCollections({ collections: [commons, fleursRows, fleursArchive] }, { fetch: recordingFetch(seen), userAgent: CUSTOM_UA, sleep: async () => {} });
    for (const host of ["commons.wikimedia.org", "datasets-server.huggingface.co", "huggingface.co"]) assert.ok(seen.some((s) => s.host === host), host);
    assert.ok(seen.every((s) => s.ua === CUSTOM_UA), JSON.stringify(seen));
  });
  test("resolveCollections ohne Wert: Vorgabe", async () => {
    const seen = [];
    await corpus.resolveCollections({ collections: [commons] }, { fetch: recordingFetch(seen), sleep: async () => {} });
    assert.ok(seen.length > 0 && seen.every((s) => s.ua === DEFAULT_UA));
  });
  test("downloadCorpus: Einzeldatei tragt den Wert, ohne Wert die Vorgabe", async () => {
    const item = { id: "a", modality: "image", group: "g", license: "CC-BY-4.0", sha256: null, source: { kind: "url", url: "https://upload.wikimedia.org/a.jpg" }, gold: {} };
    for (const [extra, want] of [[{ userAgent: CUSTOM_UA }, CUSTOM_UA], [{}, DEFAULT_UA]]) {
      const seen = [];
      await corpus.downloadCorpus([item], { dataDir: makeTempDir("ua-dl-"), fetch: recordingFetch(seen), sleep: async () => {}, ...extra });
      assert.ok(seen.length > 0 && seen.every((s) => s.ua === want), JSON.stringify(seen));
    }
  });
  test("downloadCorpus: Archivweg tragt den Wert", { skip: !haveTar }, async () => {
    const tmp = makeTempDir("ua-arch-");
    const src = join(tmp, "src");
    mkdirSync(join(src, "test"), { recursive: true });
    writeFileSync(join(src, "test", "1.wav"), Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WAVE")]));
    const out = join(tmp, "test.tar.gz");
    assert.equal(spawnSync("tar", ["-czf", out, "-C", src, "test"]).status, 0);
    const tar = readFileSync(out);
    const item = { id: "a", modality: "audio", group: "fleurs", license: "CC-BY-4.0", sha256: null, source: { kind: "archive", url: "https://huggingface.co/datasets/google/fleurs/resolve/main/data/de_de/audio/test.tar.gz", member: "test/1.wav", collection: "fleurs-arch" }, gold: { transcript: "a" } };
    const seen = [];
    await corpus.downloadCorpus([item], { dataDir: join(tmp, "data"), fetch: recordingFetch(seen, { tar }), userAgent: CUSTOM_UA, sleep: async () => {} });
    assert.ok(seen.some((s) => s.host === "us.aws.cdn.hf.co"));
    assert.ok(seen.every((s) => s.ua === CUSTOM_UA), JSON.stringify(seen));
  });
  test("buildNoiseCorpus: Rauschkorpus-Bau tragt den Wert, ohne Wert die Vorgabe", async () => {
    for (const [extra, want] of [[{ userAgent: CUSTOM_UA }, CUSTOM_UA], [{}, DEFAULT_UA]]) {
      const seen = [];
      const manifest = { noiseCorpus: { path: "noise/corpus.jsonl", count: 100, license: "CC-BY-SA-3.0" } };
      await assert.rejects(noise.buildNoiseCorpus({ manifest, dataDir: makeTempDir("ua-noise-"), fetch: recordingFetch(seen), sleep: async () => {}, pauseMs: 0, ...extra }));
      assert.ok(seen.length > 0 && seen.every((s) => s.ua === want), JSON.stringify(seen));
    }
  });
  test("main fetch --user-agent reicht den Wert an Aufloesung, Download und Rauschkorpus weiter", async () => {
    const dir = makeTempDir("ua-main-");
    const manifestPath = join(dir, "m.json");
    writeFileSync(manifestPath, JSON.stringify({ version: 1, language: "de", targets: { distractors: 5 }, items: [], collections: [commons], noiseCorpus: { path: "noise/corpus.jsonl", count: 100, license: "CC-BY-SA-3.0" } }));
    for (const [args, want] of [[["--user-agent", CUSTOM_UA], CUSTOM_UA], [[], DEFAULT_UA]]) {
      const seen = [];
      await cli.main(["fetch", "--yes-download", "--manifest", manifestPath, "--data-dir", makeTempDir("ua-main-d-"), ...args], { log: () => {}, fetch: recordingFetch(seen), pauseMs: 0, sleep: async () => {} });
      assert.ok(seen.some((s) => s.host === "commons.wikimedia.org") && seen.some((s) => s.host === "datasets-server.huggingface.co"));
      assert.ok(seen.every((s) => s.ua === want), JSON.stringify(seen));
    }
  });
  test("main fetch lehnt ungueltigen Wert ab, bevor ein Netzaufruf stattfindet", async () => {
    const seen = [];
    await assert.rejects(cli.main(["fetch", "--yes-download", "--user-agent", "a\nb"], { log: () => {}, fetch: recordingFetch(seen) }), /user-agent/);
    assert.equal(seen.length, 0);
  });
});
