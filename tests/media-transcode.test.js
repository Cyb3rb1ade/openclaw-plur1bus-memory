import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";
import { sniffMediaType } from "../lib/media/sniff.js";
import {
  detectFfmpeg, OGG_OPUS_PROBE_SAMPLE, prepareAudio, prepareImage, probeFfmpegOggOpus,
} from "../lib/media/transcode.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const realFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

const wavBuf = () => { const b = Buffer.alloc(64); b.write("RIFF", 0); b.write("WAVE", 8); return b; };
const mp3Buf = () => Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0]);
const flacBuf = () => Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(16)]);
const webpBuf = () => { const b = Buffer.alloc(40); b.write("RIFF", 0); b.write("WEBP", 8); b.write("VP8X", 12); b.writeUIntLE(1999, 24, 3); b.writeUIntLE(999, 27, 3); return b; };
function pngBuf(w, h) { const b = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.writeUInt32BE(13, 8); b.write("IHDR", 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; }
function jpegBuf(w, h) { const b = Buffer.alloc(40); Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]).copy(b); b.writeUInt16BE(h, 7); b.writeUInt16BE(w, 9); return b; }

/** Fake ffmpeg: a small node script; the mode is read from mode.json next to it, the arguments are recorded. */
function makeFake(mode = {}) {
  const dir = makeTempDir("plur1bus-fakeffmpeg-");
  const script = join(dir, "ffmpeg");
  writeFileSync(join(dir, "mode.json"), JSON.stringify(mode));
  writeFileSync(script, `#!${process.execPath}
const fs = require("node:fs"); const path = require("node:path");
const mode = JSON.parse(fs.readFileSync(path.join(__dirname, "mode.json"), "utf8"));
const args = process.argv.slice(2);
const inPath = args[args.indexOf("-i") + 1];
fs.writeFileSync(path.join(__dirname, "call.json"), JSON.stringify({ args, inMode: (fs.statSync(path.dirname(inPath)).mode & 0o777), inExists: fs.existsSync(inPath), cwdDir: path.dirname(inPath), env: process.env, cwd: process.cwd() }));
if (mode.stderr) process.stderr.write(mode.stderr);
if (mode.sleep) { setTimeout(() => {}, mode.sleep); return; }
if (mode.exit) process.exit(mode.exit);
fs.writeFileSync(args[args.length - 1], Buffer.alloc(mode.outBytes || 100, 7));
`);
  chmodSync(script, 0o755);
  return { dir, script, call: () => JSON.parse(readFileSync(join(dir, "call.json"), "utf8")) };
}
/** Windows cannot execute the extensionless shebang script the fake ffmpeg is; the real binary there is ffmpeg.exe. */
const NO_FAKE_EXEC = process.platform === "win32" ? "the fake ffmpeg is a shebang script, which Windows cannot execute" : false;
const opts = (fake, extra = {}) => ({ ffmpeg: { enabled: true, path: fake.script }, wrappers: "off", ...extra });

describe("sniffMediaType", () => {
  it("erkennt Typen an den Magic-Bytes, nicht an Namen", () => {
    assert.equal(sniffMediaType(jpegBuf(800, 600)).type, "jpeg");
    assert.deepEqual([sniffMediaType(jpegBuf(800, 600)).width, sniffMediaType(jpegBuf(800, 600)).height], [800, 600]);
    assert.equal(sniffMediaType(pngBuf(10, 20)).height, 20);
    assert.equal(sniffMediaType(webpBuf()).width, 2000);
    assert.equal(sniffMediaType(wavBuf()).type, "wav");
    assert.equal(sniffMediaType(mp3Buf()).type, "mp3");
    assert.equal(sniffMediaType(Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0, 0, 0, 0, 0]), mp3Buf()])).type, "mp3");
    assert.equal(sniffMediaType(flacBuf()).type, "flac");
    assert.equal(sniffMediaType(Buffer.from("GIF89a\x01\x00\x01\x00xxxxxxxx", "latin1")).type, "gif");
    assert.equal(sniffMediaType(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom"), Buffer.alloc(8)])).type, "mp4");
    assert.equal(sniffMediaType(OGG_OPUS_PROBE_SAMPLE).type, "ogg-opus");
    assert.equal(sniffMediaType(OGG_OPUS_PROBE_SAMPLE).ffmpegFormat, "ogg");
  });
  it("unterscheidet Vorbis von Opus und lehnt Unbekanntes ab", () => {
    const vorbis = Buffer.from(OGG_OPUS_PROBE_SAMPLE);
    vorbis.write("\u0001vorbis", 28, "latin1");
    assert.equal(sniffMediaType(vorbis).type, "ogg-vorbis");
    vorbis.write("Speex   ", 28, "latin1");
    assert.equal(sniffMediaType(vorbis), null);
    assert.equal(sniffMediaType(Buffer.from("hello world, no media")), null);
    assert.equal(sniffMediaType(Buffer.alloc(0)), null);
    assert.equal(sniffMediaType(null), null);
  });
});

describe("detectFfmpeg", () => {
  it("nutzt ffmpegPath, sonst PATH, lädt nie etwas", () => {
    const fake = makeFake();
    assert.deepEqual(detectFfmpeg({ ffmpegPath: fake.script }), { available: true, path: fake.script, source: "config" });
    assert.equal(detectFfmpeg({ ffmpegPath: join(fake.dir, "nope") }).available, false);
    assert.equal(detectFfmpeg({ ffmpegPath: "relativ/ffmpeg" }).available, false);
    // On win32 the PATH lookup is off by design (only ffmpegPath counts), see detectFfmpeg.
    assert.deepEqual(detectFfmpeg({ env: { PATH: fake.dir } }), process.platform === "win32"
      ? { available: false, path: "", source: "none" }
      : { available: true, path: fake.script, source: "path" });
    assert.equal(detectFfmpeg({ env: { PATH: "" } }).available, false);
  });
});

describe("Aufbereitung ohne ffmpeg", () => {
  it("Audio: nur MP3 und WAV, FLAC nur bestätigt, OGG/Opus ist no_decoder", async () => {
    assert.equal((await prepareAudio(mp3Buf(), {})).ok, true);
    const wav = await prepareAudio(wavBuf(), { ffmpeg: { enabled: false } });
    assert.equal(wav.ok, true);
    assert.equal(wav.transcoded, false);
    assert.equal((await prepareAudio(flacBuf(), {})).state, "no_decoder");
    assert.equal((await prepareAudio(flacBuf(), { allowFlac: true })).ok, true);
    assert.equal((await prepareAudio(OGG_OPUS_PROBE_SAMPLE, {})).state, "no_decoder");
  });
  it("Schalter aus: ein vorhandenes ffmpeg wird nicht benutzt", async () => {
    const fake = makeFake();
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, { ffmpeg: { enabled: false, path: fake.script } });
    assert.equal(r.state, "no_decoder");
    assert.equal(existsSync(join(fake.dir, "call.json")), false);
  });
  it("Bild: nur JPEG und PNG unverändert, WebP und GIF no_decoder, Größen- und Pixelgrenzen", async () => {
    assert.equal((await prepareImage(jpegBuf(4000, 3000), {})).transcoded, false);
    assert.equal((await prepareImage(pngBuf(10, 10), {})).ok, true);
    assert.equal((await prepareImage(webpBuf(), {})).state, "no_decoder");
    assert.equal((await prepareImage(Buffer.from("GIF89a\x01\x00\x01\x00xxxxxxxx", "latin1"), {})).state, "no_decoder");
    assert.deepEqual(await prepareImage(jpegBuf(10, 10), { limits: { maxFileBytes: 8 } }), { ok: false, state: "rejected", reason: "too_large" });
    assert.equal((await prepareImage(jpegBuf(4000, 3000), { limits: { maxImagePixels: 1000 } })).reason, "too_many_pixels");
    assert.equal((await prepareImage(wavBuf(), {})).reason, "format");
  });
  it("fehlendes Programm trotz Schalter ergibt no_decoder", async () => {
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, { ffmpeg: { enabled: true, path: "/nonexistent/ffmpeg" }, env: { PATH: "" } });
    assert.equal(r.state, "no_decoder");
  });
});

describe("ffmpeg-Aufruf (Fake)", () => {
  it("feste Argumente, -f aus dem Sniff, 0o700-Ordner, Aufräumen", { skip: NO_FAKE_EXEC }, async () => {
    const fake = makeFake({ outBytes: 200 });
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake, { limits: { maxAudioSeconds: 30 } }));
    assert.equal(r.ok, true);
    assert.equal(r.mime, "audio/wav");
    assert.equal(r.buffer.length, 200);
    const call = fake.call();
    const a = call.args;
    assert.deepEqual(a.slice(0, 8), ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-threads", "1"]);
    assert.equal(a[a.indexOf("-f") + 1], "ogg");
    assert.ok(a.indexOf("-f") < a.indexOf("-i"));
    assert.equal(a[a.indexOf("-ar") + 1], "16000");
    assert.equal(a[a.indexOf("-ac") + 1], "1");
    assert.equal(a[a.indexOf("-t") + 1], "31");
    assert.equal(call.inMode, 0o700);
    assert.equal(call.inExists, true);
    assert.equal(existsSync(call.cwdDir), false, "Temp-Ordner aufgeräumt");
  });
  it("das Kind bekommt eine Minimal-Umgebung ohne Gateway-Schlüssel und läuft im Temp-Ordner", { skip: NO_FAKE_EXEC }, async () => {
    const fake = makeFake({ outBytes: 200 });
    const saved = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, COHERE_API_KEY: process.env.COHERE_API_KEY, TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN };
    Object.assign(process.env, { OPENAI_API_KEY: "sk-geheim", COHERE_API_KEY: "co-geheim", TELEGRAM_BOT_TOKEN: "tg-geheim" });
    try {
      const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake, { limits: { maxAudioSeconds: 30 } }));
      assert.equal(r.ok, true);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    const call = fake.call();
    assert.equal(JSON.stringify(call.env).includes("geheim"), false, "kein Schlüssel im Kind");
    // macOS CoreFoundation injects __CF_USER_TEXT_ENCODING into every process; it is not passed by the product.
    const childKeys = Object.keys(call.env).filter(key => !(process.platform === "darwin" && key === "__CF_USER_TEXT_ENCODING"));
    assert.deepEqual(childKeys.sort(), ["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR"]);
    assert.equal(call.env.TMPDIR, call.cwdDir);
    assert.equal(call.cwd.endsWith(call.cwdDir.split("/").pop()) || call.cwd === call.cwdDir || /plur1bus-ffmpeg-/.test(call.cwd), true, "Arbeitsverzeichnis ist der Temp-Ordner");
  });
  it("Bild: WebP wird zu JPEG mit Skalierung auf die Kantengrenze", { skip: NO_FAKE_EXEC }, async () => {
    const fake = makeFake({ outBytes: 50 });
    const r = await prepareImage(webpBuf(), opts(fake, { imageMaxEdgePx: 512 }));
    assert.equal(r.ok, true);
    assert.equal(r.mime, "image/jpeg");
    const a = fake.call().args;
    assert.equal(a[a.indexOf("-f") + 1], "webp_pipe");
    assert.match(a[a.indexOf("-vf") + 1], /min\(512,iw\)/);
  });
  it("kleines JPEG/PNG innerhalb der Kante geht ohne ffmpeg-Lauf durch, großes wird verkleinert", { skip: NO_FAKE_EXEC }, async () => {
    const fake = makeFake({ outBytes: 50 });
    assert.equal((await prepareImage(jpegBuf(800, 600), opts(fake))).transcoded, false);
    assert.equal(existsSync(join(fake.dir, "call.json")), false);
    assert.equal((await prepareImage(jpegBuf(3000, 2000), opts(fake))).transcoded, true);
  });
  it("Zeitgrenze: Klasse timeout, Temp-Ordner weg", { skip: NO_FAKE_EXEC }, async () => {
    const fake = makeFake({ sleep: 60_000 });
    const tempRoot = makeTempDir("plur1bus-ffmpeg-timeout-root-");
    let seenCwd = "";
    let seenTimeout = 0;
    let seenKillSignal = "";
    const injected = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake, {
      tempRoot,
      limits: { timeoutMs: 300 },
      async execFile(_cmd, _argv, execOpts) {
        seenCwd = execOpts.cwd;
        seenTimeout = execOpts.timeout;
        seenKillSignal = execOpts.killSignal;
        assert.equal(existsSync(seenCwd), true);
        throw Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGKILL", code: null });
      },
    }));
    assert.deepEqual([injected.ok, injected.state, injected.reason], [false, "rejected", "timeout"]);
    assert.equal(seenTimeout, 300);
    assert.equal(seenKillSignal, "SIGKILL");
    assert.equal(existsSync(seenCwd), false);
    assert.deepEqual(readdirSync(tempRoot), []);

    // Real child timeout path: verify tempRoot cleanup without racing child startup against timeoutMs.
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake, { tempRoot, limits: { timeoutMs: 300 } }));
    assert.deepEqual([r.ok, r.state, r.reason], [false, "rejected", "timeout"]);
    assert.deepEqual(readdirSync(tempRoot), []);
  });
  it("Ausgabegrenze: Klasse limit", { skip: NO_FAKE_EXEC }, async () => {
    const fake = makeFake({ outBytes: 5000 });
    const r = await prepareImage(webpBuf(), opts(fake, { limits: { maxOutputBytes: 1000 } }));
    assert.equal(r.reason, "limit");
  });
  it("Eingabegrenze wirkt vor dem Start", async () => {
    const fake = makeFake();
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake, { limits: { maxInputBytes: 100 } }));
    assert.equal(r.reason, "limit");
    assert.equal(existsSync(join(fake.dir, "call.json")), false);
  });
  it("stderr erreicht weder Ergebnis noch Log, nur Exit-Code und Zeilenzahl", { skip: NO_FAKE_EXEC }, async () => {
    const secret = "/home/user/geheim/voice-4711.ogg Stream #0";
    const fake = makeFake({ exit: 1, stderr: `${secret}\nzweite Zeile\n` });
    const lines = [];
    const logger = { debug: (...a) => lines.push(a), warn: (...a) => lines.push(a), info: (...a) => lines.push(a) };
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake, { logger }));
    assert.deepEqual([r.state, r.reason, r.exitCode, r.stderrLines], ["rejected", "exit", 1, 2]);
    const dump = JSON.stringify([r, lines]);
    assert.equal(dump.includes("geheim"), false);
    assert.equal(dump.includes("4711"), false);
  });
  it("N59-C-6: ein Fehler des Rechners ist kein Urteil über das Medium", async () => {
    const fake = makeFake();
    const start = (code) => async () => { throw Object.assign(new Error("spawn"), { code, syscall: "spawn" }); };
    for (const code of ["EAGAIN", "ENOMEM", "EMFILE"]) {
      const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake, { ffmpeg: { enabled: true, path: process.execPath }, execFile: start(code) }));
      assert.deepEqual([r.ok, r.state, r.reason], [false, "failed", "host"], code);
    }
    const full = async () => { throw Object.assign(new Error("exit"), { code: 1, stderr: "av_interleaved_write_frame(): No space left on device\n" }); };
    assert.equal((await prepareImage(webpBuf(), opts(fake, { ffmpeg: { enabled: true, path: process.execPath }, execFile: full }))).state, "failed");
    // The temp directory cannot be made: its parent is a file.
    const blocked = join(makeTempDir("plur1bus-ffmpeg-blocked-"), "file");
    writeFileSync(blocked, "x");
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake, { ffmpeg: { enabled: true, path: process.execPath }, tempRoot: join(blocked, "tmp") }));
    assert.deepEqual([r.state, r.reason], ["failed", "host"]);
  });
  it("Formatfehler wird klassifiziert, ohne stderr zu zeigen", { skip: NO_FAKE_EXEC }, async () => {
    const fake = makeFake({ exit: 1, stderr: "x: Invalid data found when processing input\n" });
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, opts(fake));
    assert.equal(r.reason, "format");
    assert.equal(JSON.stringify(r).includes("Invalid data"), false);
  });
  it("Unbekannter Typ wird nie an ffmpeg gegeben", async () => {
    const fake = makeFake();
    assert.equal((await prepareAudio(Buffer.from("not media at all"), opts(fake))).reason, "format");
    assert.equal(existsSync(join(fake.dir, "call.json")), false);
  });
  it("Tiefenprobe: Fake ohne WAV-Kopf ergibt failed, Schalter aus ergibt unavailable", async () => {
    const fake = makeFake({ outBytes: 200 });
    assert.equal((await probeFfmpegOggOpus(opts(fake))).state, "failed");
    assert.equal((await probeFfmpegOggOpus({ ffmpeg: { enabled: false } })).state, "unavailable");
  });
});

describe("echtes ffmpeg auf selbst erzeugten Daten", { skip: !realFfmpeg }, () => {
  const real = { ffmpeg: { enabled: true } };
  const gen = (args, name) => {
    const dir = makeTempDir("plur1bus-gen-");
    const out = join(dir, name);
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args, out]);
    return r.status === 0 ? readFileSync(out) : null;
  };
  it("OGG/Opus wird zu WAV 16 kHz mono, Tiefenprobe besteht", async () => {
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, real);
    assert.equal(r.ok, true);
    assert.equal(r.buffer.readUInt32LE(24), 16000);
    assert.equal(r.buffer.readUInt16LE(22), 1);
    assert.equal((await probeFfmpegOggOpus(real)).state, "ogg-via-ffmpeg-ok");
  });
  it("Dauergrenze weist zu lange Audiodateien ab", async () => {
    const wav = gen(["-f", "lavfi", "-i", "sine=frequency=440:duration=4"], "a.wav");
    assert.equal((await prepareAudio(wav, { ...real, limits: { maxAudioSeconds: 1 } })).reason, "limit");
    assert.equal((await prepareAudio(wav, { ...real, limits: { maxAudioSeconds: 10 } })).ok, true);
  });
  it("großes JPEG wird auf 1024 verkleinert, PNG wird JPEG", async () => {
    const jpg = gen(["-f", "lavfi", "-i", "color=c=red:s=2000x1000", "-frames:v", "1"], "b.jpg");
    const r = await prepareImage(jpg, real);
    assert.equal(r.ok, true);
    const info = sniffMediaType(r.buffer);
    assert.deepEqual([info.type, info.width, info.height], ["jpeg", 1024, 512]);
    const png = gen(["-f", "lavfi", "-i", "color=c=blue:s=1500x1500", "-frames:v", "1"], "c.png");
    const p = await prepareImage(png, { ...real, imageMaxEdgePx: 256 });
    assert.deepEqual([sniffMediaType(p.buffer).type, sniffMediaType(p.buffer).width], ["jpeg", 256]);
  });
  it("WebP wird nach JPEG gewandelt", async () => {
    const webp = gen(["-f", "lavfi", "-i", "color=c=green:s=300x200", "-frames:v", "1"], "d.webp");
    if (!webp) return;
    const r = await prepareImage(webp, real);
    assert.equal(r.ok, true);
    assert.equal(sniffMediaType(r.buffer).type, "jpeg");
  });
  it("mit prlimit, nice und ionice (wo vorhanden)", async () => {
    const r = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, real);
    assert.ok(Array.isArray(r.hardening));
  });
});

describe("Aus-Parität", () => {
  it("kein bestehendes Modul importiert Sniff oder Transcode statisch", () => {
    const hits = spawnSync("grep", ["-rlE", "media/(transcode|sniff)", "lib", "engine", "adapter", "index.js", "--include=*.js", "--include=*.mjs"], { cwd: root, encoding: "utf8" }).stdout
      .split("\n").filter(Boolean).filter(f => !f.startsWith("lib/media/") && f !== "engine/jobs/media-embed.js"); // the media worker (B1-7) loads them behind the gate
    assert.deepEqual(hits, []);
  });
});
