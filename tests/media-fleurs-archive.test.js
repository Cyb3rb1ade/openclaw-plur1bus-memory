import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test, { describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const corpus = await import(pathToFileURL(join(ROOT, "bench/lib/media-corpus.mjs")).href);
const cli = await import(pathToFileURL(join(ROOT, "bench/media-bench.mjs")).href);

const CDN = "https://us.aws.cdn.hf.co/xet-bridge-us/abc/def?sig=1";
const wavBytes = (c) => Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WAVE"), Buffer.from([c, 0, 0, 0])]);
const row = (id, file, text, gender = "MALE") => [id, file, text, text.toLowerCase().replace(/[.,]/g, ""), "p h", "100", gender].join("\t");
const tsv = (rows) => `${rows.join("\n")}\n`;
const haveTar = spawnSync("tar", ["--version"], { stdio: "ignore" }).status === 0;

const collection = (extra = {}) => ({ id: "fleurs-de-test", kind: "fleurs", source: "archive", dataset: "google/fleurs", config: "de_de", split: "test", excludeSplits: ["dev"], modality: "audio", group: "fleurs", count: 3, license: "CC-BY-4.0", archiveSha256: "b".repeat(64), ...extra });

function tsvFetch(files, log = []) {
  return async (url, init) => {
    log.push(url);
    const u = new URL(url);
    if (u.hostname === "huggingface.co") {
      const name = u.pathname.split("/").pop();
      if (files[name] === undefined) return new Response("nope", { status: 404 });
      assert.equal(init?.redirect, "manual", "Weiterleitungen werden einzeln geprueft");
      return new Response(null, { status: 302, headers: { location: `${CDN}&f=${name}` } });
    }
    if (u.hostname === "us.aws.cdn.hf.co") return new Response(files[new URL(url).searchParams.get("f")], { status: 200 });
    throw new Error(`unerwarteter Host ${u.hostname}`);
  };
}

describe("FLEURS-Archivweg: Manifest", () => {
  test("Weiterleitungs-Host des Hugging-Face-Downloads ist zugelassen, Wikimedia-Liste unveraendert", () => {
    assert.ok(corpus.HOST_ALLOW.includes("us.aws.cdn.hf.co"));
    assert.equal(corpus.HOST_ALLOW.length, 7);
  });
  test("validate kennt source archive und prueft split, excludeSplits, Hash und Obergrenze", () => {
    const ok = { version: 1, language: "de", collections: [collection({ archiveSha256: "a".repeat(64), archiveMaxBytes: 700000000 })] };
    assert.deepEqual(corpus.validateManifest(ok), []);
    const bad = (extra) => corpus.validateManifest({ ...ok, collections: [collection(extra)] });
    assert.ok(bad({ source: "ftp" }).some((p) => /source/.test(p)));
    assert.ok(bad({ split: "../test" }).some((p) => /split/.test(p)));
    assert.ok(bad({ excludeSplits: ["x"] }).some((p) => /excludeSplits/.test(p)));
    assert.ok(bad({ archiveSha256: undefined }).some((p) => /archiveSha256/.test(p)), "Pin ist Pflicht");
    assert.ok(bad({ archiveSha256: "xyz" }).some((p) => /archiveSha256/.test(p)));
    assert.ok(bad({ archiveMaxBytes: -1 }).some((p) => /archiveMaxBytes/.test(p)));
  });
  test("das eingecheckte Manifest erreicht mit Archivsammlung mindestens 300 Saetze", () => {
    const m = corpus.loadManifest(join(ROOT, "bench/data/media/manifest.json"));
    const rows = m.collections.find((c) => c.id === "fleurs-de");
    const arch = m.collections.find((c) => c.source === "archive");
    assert.ok(arch && arch.split === "test" && arch.excludeSplits.includes("dev"));
    assert.ok(rows.count + arch.count >= 300);
    assert.ok(/^[0-9a-f]{64}$/.test(arch.archiveSha256));
  });
});

describe("FLEURS-Archivweg: Aufloesen", () => {
  test("429 beim Lesen der TSV: die verworfene Antwort wird abgebrochen, dann wiederholt", async () => {
    let cancelled = 0;
    let first = true;
    const inner = tsvFetch({ "test.tsv": tsv([row("10", "1.wav", "Satz eins.")]), "dev.tsv": tsv([]) });
    const f = async (url, init) => {
      if (first) {
        first = false;
        return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); }, cancel() { cancelled++; } }), { status: 429, headers: { "retry-after": "1" } });
      }
      return inner(url, init);
    };
    const { items } = await corpus.resolveCollections({ collections: [collection({ count: 1, archiveSha256: "a".repeat(64) })] }, { fetch: f, sleep: async () => {} });
    assert.equal(items.length, 1);
    assert.equal(cancelled, 1);
  });
  test("fetch nennt Lizenz, Duplikat und dev getrennt von der Lizenzentscheidung", async () => {
    const dir = makeTempDir("fleurs-skip-msg-");
    const p = join(dir, "m.json");
    writeFileSync(p, JSON.stringify({ version: 1, language: "de", collections: [collection({ count: 1, archiveSha256: "a".repeat(64) })] }));
    const out = [];
    const f = tsvFetch({ "test.tsv": tsv([row("10", "1.wav", "Satz eins."), row("10", "2.wav", "Satz eins.", "FEMALE")]), "dev.tsv": tsv([]) });
    await cli.main(["fetch", "--yes-download", "--manifest", p, "--data-dir", dir], { log: (l) => out.push(l), fetch: f, pauseMs: 0, sleep: async () => {} });
    const line = out.find((l) => /uebersprungen/.test(l));
    assert.ok(line, out.join("\n"));
    assert.match(line, /Duplikat/);
    assert.match(line, /dev/);
    assert.doesNotMatch(line, /uebersprungene Dateien \(Lizenz\)/);
  });
  test("TSV je Split: Saetze einmal, ohne den Validierungs-Split, stabile Ids, nur Hugging-Face-Hosts", async () => {
    const log = [];
    const files = {
      "test.tsv": tsv([
        row("10", "1000.wav", "Erster Satz, neu."),
        row("10", "1001.wav", "Erster Satz, neu.", "FEMALE"),
        row("11", "1002.wav", "Schon in dev."),
        row("12", "1003.wav", "Zweiter Satz."),
        row("13", "1004.wav", "Dritter Satz."),
        row("14", "1005.wav", "Vierter Satz."),
      ]),
      "dev.tsv": tsv([row("1", "9.wav", "Schon in dev.")]),
    };
    const { items, skipped } = await corpus.resolveCollections({ collections: [collection({ count: 3 })] }, { fetch: tsvFetch(files, log), pauseMs: 0 });
    assert.deepEqual(items.map((i) => i.id), ["fleurs-de-test-10", "fleurs-de-test-12", "fleurs-de-test-13"]);
    assert.equal(skipped["fleurs-de-test"], 2, "doppelter Sprecher und dev-Satz fallen weg");
    assert.equal(items[0].source.kind, "archive");
    assert.equal(items[0].source.member, "test/1000.wav");
    assert.equal(items[0].source.url, "https://huggingface.co/datasets/google/fleurs/resolve/main/data/de_de/audio/test.tar.gz");
    assert.equal(items[0].gold.transcript, "erster satz neu");
    assert.equal(items[0].gold.rawTranscript, "Erster Satz, neu.");
    assert.equal(items[0].group, "fleurs");
    assert.ok(log.every((u) => /^https:\/\/(huggingface\.co|us\.aws\.cdn\.hf\.co)\//.test(u)));
  });
  test("Satz einer frueheren FLEURS-Sammlung im selben Lauf wird nicht noch einmal Gold", async () => {
    const rowsFetch = async (url) => {
      if (String(url).startsWith("https://datasets-server.huggingface.co/")) {
        return new Response(JSON.stringify({ rows: [{ row: { id: 1, transcription: "erster satz neu", raw_transcription: "Erster Satz, neu.", audio: [{ src: "https://huggingface.co/a.wav" }] } }] }), { status: 200 });
      }
      return tsvFetch({ "test.tsv": tsv([row("20", "2.wav", "Erster Satz, neu."), row("21", "3.wav", "Anderer Satz.")]), "dev.tsv": tsv([]) })(url, { redirect: "manual" });
    };
    const m = { collections: [{ id: "fleurs-de", kind: "fleurs", dataset: "google/fleurs", config: "de_de", split: "validation", modality: "audio", count: 5, license: "CC-BY-4.0" }, collection({ count: 5 })] };
    const { items } = await corpus.resolveCollections(m, { fetch: rowsFetch });
    assert.deepEqual(items.map((i) => i.id), ["fleurs-de-1", "fleurs-de-test-21"]);
  });
  test("Weiterleitung auf einen nicht zugelassenen Host bricht ab, ohne ihn anzufragen", async () => {
    const hosts = [];
    const f = async (url) => {
      hosts.push(new URL(url).hostname);
      return new Response(null, { status: 302, headers: { location: "https://upload.wikimedia.org.evil.example/x" } });
    };
    await assert.rejects(corpus.resolveCollections({ collections: [collection()] }, { fetch: f }), /nicht zugelassen/);
    assert.deepEqual([...new Set(hosts)], ["huggingface.co"]);
  });
  test("TSV mit fremder Spaltenform fuehrt zu klarem Fehler", async () => {
    const f = tsvFetch({ "test.tsv": "nur eine Spalte\n", "dev.tsv": "" });
    await assert.rejects(corpus.resolveCollections({ collections: [collection()] }, { fetch: f }), /TSV/);
  });
});

describe("FLEURS-Archivweg: Laden und Entpacken", { skip: !haveTar }, () => {
  function makeArchive(dir, members, { symlink } = {}) {
    const src = join(dir, "src");
    mkdirSync(join(src, "test"), { recursive: true });
    for (const [name, bytes] of Object.entries(members)) writeFileSync(join(src, "test", name), bytes);
    if (symlink) symlinkSync("/etc/passwd", join(src, "test", symlink));
    const out = join(dir, "test.tar.gz");
    const r = spawnSync("tar", ["-czf", out, "-C", src, "test"]);
    assert.equal(r.status, 0);
    return readFileSync(out);
  }
  const item = (id, member, extra = {}) => ({ id, modality: "audio", group: "fleurs", license: "CC-BY-4.0", sha256: null, source: { kind: "archive", url: "https://huggingface.co/datasets/google/fleurs/resolve/main/data/de_de/audio/test.tar.gz", member, collection: "fleurs-de-test", ...extra }, gold: { transcript: id } });
  const archiveFetch = (tar, calls = []) => async (url, init) => {
    calls.push(url);
    if (new URL(url).hostname === "huggingface.co") return new Response(null, { status: 302, headers: { location: CDN } });
    assert.equal(new URL(url).hostname, "us.aws.cdn.hf.co");
    return new Response(tar, { status: 200, headers: { "content-length": String(tar.length) } });
  };

  test("Archiv einmal laden, nur benoetigte WAV-Dateien entpacken, Hash ins Lock, Archiv wieder loeschen", async () => {
    const tmp = makeTempDir("media-archive-");
    const tar = makeArchive(tmp, { "1.wav": wavBytes(1), "2.wav": wavBytes(2), "3.wav": wavBytes(3) });
    const dataDir = join(tmp, "data");
    const calls = [];
    const sha = createHash("sha256").update(tar).digest("hex");
    const items = [item("a", "test/1.wav", { archiveSha256: sha }), item("b", "test/3.wav", { archiveSha256: sha })];
    const r = await corpus.downloadCorpus(items, { dataDir, fetch: archiveFetch(tar, calls), sleep: async () => {} });
    assert.deepEqual(r.failed, []);
    assert.equal(r.downloaded, 2);
    assert.equal(calls.filter((u) => u.includes("huggingface.co/datasets")).length, 1, "ein Archiv-Download fuer alle Mitglieder");
    assert.deepEqual(readFileSync(join(dataDir, "files/a.wav")), wavBytes(1));
    assert.deepEqual(readFileSync(join(dataDir, "files/b.wav")), wavBytes(3));
    assert.ok(!existsSync(join(dataDir, "files/fleurs-de-test-2.wav")));
    const lock = JSON.parse(readFileSync(join(dataDir, "lock.json"), "utf8"));
    assert.equal(lock.a.sha256, createHash("sha256").update(wavBytes(1)).digest("hex"));
    assert.equal(lock["archive:fleurs-de-test"].sha256, sha);
    assert.equal(lock["archive:fleurs-de-test"].bytes, tar.length);
    assert.ok(!existsSync(join(dataDir, "archives/fleurs-de-test.tar.gz")), "Archiv wird nach dem Entpacken entfernt");
    // zweiter Lauf: alles vorhanden, kein Netz
    const calls2 = [];
    const r2 = await corpus.downloadCorpus(items, { dataDir, fetch: archiveFetch(tar, calls2), sleep: async () => {} });
    assert.equal(r2.reused, 2);
    assert.equal(calls2.length, 0);
  });
  test("falscher Archiv-Hash legt nichts ab", async () => {
    const tmp = makeTempDir("media-archive-sha-");
    const tar = makeArchive(tmp, { "1.wav": wavBytes(1) });
    const r = await corpus.downloadCorpus([item("a", "test/1.wav", { archiveSha256: "0".repeat(64) })], { dataDir: join(tmp, "data"), fetch: archiveFetch(tar), sleep: async () => {} });
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].error, /sha256/);
    assert.ok(!existsSync(join(tmp, "data/files/a.wav")));
  });
  test("Archiv ueber der Obergrenze wird abgebrochen", async () => {
    const tmp = makeTempDir("media-archive-max-");
    const tar = makeArchive(tmp, { "1.wav": wavBytes(1) });
    const r = await corpus.downloadCorpus([item("a", "test/1.wav", { archiveMaxBytes: 50 })], { dataDir: join(tmp, "data"), fetch: archiveFetch(tar), sleep: async () => {} });
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].error, /Groesse|Obergrenze/);
    assert.ok(!existsSync(join(tmp, "data/archives/fleurs-de-test.tar.gz")));
  });
  test("Pfadtricks, Symlinks, fehlende und Nicht-WAV-Mitglieder scheitern einzeln", async () => {
    const tmp = makeTempDir("media-archive-bad-");
    const tar = makeArchive(tmp, { "1.wav": wavBytes(1), "2.wav": Buffer.from("kein wav, nur Text") }, { symlink: "3.wav" });
    const items = [item("ok", "test/1.wav"), item("trav", "test/../../x.wav"), item("abs", "/etc/passwd.wav"), item("txt", "test/2.wav"), item("link", "test/3.wav"), item("gone", "test/9.wav")];
    const r = await corpus.downloadCorpus(items, { dataDir: join(tmp, "data"), fetch: archiveFetch(tar), sleep: async () => {} });
    assert.equal(r.downloaded, 1);
    assert.deepEqual(r.failed.map((f) => f.id).sort(), ["abs", "gone", "link", "trav", "txt"]);
    assert.ok(existsSync(join(tmp, "data/files/ok.wav")));
    assert.ok(!existsSync(join(tmp, "x.wav")));
  });
  test("keepArchive behaelt das Archiv", async () => {
    const tmp = makeTempDir("media-archive-keep-");
    const tar = makeArchive(tmp, { "1.wav": wavBytes(1) });
    await corpus.downloadCorpus([item("a", "test/1.wav")], { dataDir: join(tmp, "data"), fetch: archiveFetch(tar), keepArchive: true, sleep: async () => {} });
    assert.ok(existsSync(join(tmp, "data/archives/fleurs-de-test.tar.gz")));
  });
});
