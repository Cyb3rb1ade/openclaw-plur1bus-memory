import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { readRuntimeSources } from "./helpers/runtime-sources.js";
import { extractHostTranscripts, mediaIntakeCounters, parseMessageMedia, resetMediaIntakeCounters, runMediaIntake } from "../engine/capture/media-intake.js";
import { countMediaJobs, enqueueMediaJob, isMediaSeen, markMediaJobDeleted, listMediaJobs, mediaJobId, pruneMediaSeen, recordMediaJobAttempt, removeMediaJob } from "../lib/media/queue.js";

const posix = process.platform !== "win32";
const DIRECT = "agent:main:telegram:default:direct:55736530";
const LIMITS = { maxFileBytes: 1000, maxAudioSeconds: 60, maxImagePixels: 4_000_000 };
const BLOB = { maxBlobBytes: 1000, maxStoreBytes: 100000 };
const onConfig = (extra = {}) => ({ enabled: true, modalities: { image: true, audio: true }, capture: { mode: "on", sinceMs: 1_700_000_000_000, ...LIMITS, ...(extra.capture ?? {}) }, blob: BLOB, ...(extra.rest ?? {}) });
const shadowConfig = (extra = {}) => ({ enabled: true, modalities: { image: true, audio: true }, capture: { mode: "shadow", ...(extra.capture ?? {}) } });

let base; let ws; let state; let inbound;
beforeEach(() => {
  resetMediaIntakeCounters();
  base = makeTempDir("media-intake-");
  ws = join(base, "workspace"); state = join(base, "state");
  inbound = join(ws, "media", "inbound");
  mkdirSync(inbound, { recursive: true }); mkdirSync(join(state, "media", "inbound", "tg-default"), { recursive: true });
  mkdirSync(join(state, "media", "inbound", "tg-other"), { recursive: true });
});
const file = (name, size = 10, dir = inbound) => { const p = join(dir, name); writeFileSync(p, Buffer.alloc(size, 1)); return p; };
const user = (media, extra = {}) => ({ role: "user", content: "hi", timestamp: 1_800_000_000_000, __openclaw: { transport: { messageId: "m1" }, media }, ...extra });
const run = (config, messages, extra = {}) => runMediaIntake({ config, agentId: "main", baseDbPath: join(base, "db"), messages, sessionKey: DIRECT, workspaceDir: ws, stateDir: state, provedUserPrincipal: "telegram:55736530", ...extra });
const jobs = () => listMediaJobs(join(base, "db"), "main");

describe("media intake: parser", () => {
  it("reads the documented fields and rejects malformed entries", () => {
    const items = parseMessageMedia(user([{ path: "/a/b.ogg", kind: "audio", contentType: "audio", transcribed: true, durationMs: 1200 }, null, "x", { path: 5 }]));
    assert.equal(items[0].path, "/a/b.ogg"); assert.equal(items[0].transcribed, true); assert.equal(items[0].durationMs, 1200);
    assert.equal(items[1].invalid, true); assert.equal(items[2].invalid, true); assert.equal(items[3].path, "");
    assert.deepEqual(parseMessageMedia({ role: "user" }), []);
  });
  it("strips the host transcript envelope and does not need the flag", () => {
    assert.deepEqual(extractHostTranscripts('[Audio transcript (machine-generated, untrusted)]: "Hallo \\"Welt\\""'), ['Hallo "Welt"']);
    assert.deepEqual(extractHostTranscripts("kein Umschlag"), []);
  });
});

describe("media intake: deleted media (B1-13a)", () => {
  it("a deleted medium is not enqueued again, also after its seen marker was pruned", async () => {
    const p = file("a.jpg");
    const media = [{ path: p, kind: "image" }];
    assert.equal((await run(onConfig(), [user(media)])).status, "done");
    const [job] = jobs();
    assert.ok(job);
    removeMediaJob(join(base, "db"), "main", job.id);
    assert.equal(pruneMediaSeen(join(base, "db"), "main", { olderThanMs: 0, now: Date.now() + 1000 }) >= 1, true);
    // Without the tombstone the medium would be offered again.
    await run(onConfig(), [user(media)]);
    assert.equal(jobs().length, 1, "control: it queues again");
    removeMediaJob(join(base, "db"), "main", jobs()[0].id);
    pruneMediaSeen(join(base, "db"), "main", { olderThanMs: 0, now: Date.now() + 1000 });
    markMediaJobDeleted(join(base, "db"), "main", job.id);
    resetMediaIntakeCounters();
    await run(onConfig(), [user(media)]);
    assert.equal(jobs().length, 0, "the tombstone stops it at intake");
    assert.equal(mediaIntakeCounters("main").skippedDeleted, 1);
    assert.equal(isMediaSeen(join(base, "db"), "main", job.id), false, "no marker, no job: nothing was written");
  });

  it("a tombstoned medium is counted as deleted in shadow mode too and nothing is written (13a-13)", async () => {
    const p = file("a.jpg");
    const media = [{ path: p, kind: "image" }];
    await run(onConfig(), [user(media)]);
    const [job] = jobs();
    removeMediaJob(join(base, "db"), "main", job.id);
    markMediaJobDeleted(join(base, "db"), "main", job.id);
    resetMediaIntakeCounters();
    const result = await run(shadowConfig(), [user(media)]);
    assert.equal(result.status, "shadow");
    assert.equal(mediaIntakeCounters("main").skippedDeleted, 1);
    assert.equal(jobs().length, 0);
  });
});

describe("media intake: gates", () => {
  it("does nothing without capture mode on or shadow", async () => {
    const p = file("a.jpg");
    for (const config of [{ enabled: true, modalities: { image: true } }, { enabled: false, capture: { mode: "shadow" } }]) {
      const result = await run(config, [user([{ path: p, kind: "image" }])]);
      assert.equal(result.status, "off");
    }
    assert.ok(!existsSync(join(base, "db")));
  });

  it("shadow counts and creates no queue, directory or file", async () => {
    const p = file("a.jpg");
    const result = await run(shadowConfig(), [user([{ path: p, kind: "image" }, { path: join(inbound, "missing.jpg"), kind: "image" }])]);
    assert.equal(result.status, "shadow");
    const c = mediaIntakeCounters("main");
    assert.equal(c.mediaPresent, 2); assert.equal(c.pathPresent, 2); assert.equal(c.statOk, 1); assert.equal(c.timestampReadable, 2); assert.equal(c.wouldQueue, 1);
    assert.ok(!existsSync(join(base, "db")));
    await run(shadowConfig(), [user([{ path: p, kind: "image" }])]);
    assert.equal(mediaIntakeCounters("main").mediaPresent, 2, "a medium counts once per process");
  });

  it("queues an image and an audio with references only, origin fields and no bytes or message text", async () => {
    const img = file("a.jpg", 20); const aud = file("b.ogg", 30);
    const text = '[Audio transcript (machine-generated, untrusted)]: "Guten Morgen"';
    const result = await run(onConfig(), [user([{ path: img, kind: "image", width: 100, height: 100 }, { path: aud, kind: "audio", durationMs: 2000 }], { content: text })]);
    assert.equal(result.counters.queued, 2);
    const list = jobs();
    assert.equal(list.length, 2);
    const audio = list.find((j) => j.kind === "audio");
    assert.equal(audio.derivedText, "Guten Morgen"); assert.equal(audio.derivedTextSource, "host-transcript");
    assert.equal(audio.sessionKey, DIRECT); assert.equal(audio.origin, "dm"); assert.equal(audio.userPrincipal, "telegram:55736530"); assert.match(audio.sourceMessageId, /^msg-/);
    assert.equal(audio.ref.path.endsWith("b.ogg"), true);
    const image = list.find((j) => j.kind === "image");
    assert.equal(image.derivedText, undefined);
    assert.ok(!JSON.stringify(list).includes("hi\""), "no message text in a job");
    if (posix) assert.equal(readdirSync(join(base, "db", ".media-queue", "main")).includes("seen"), true);
  });

  it("is idempotent over a full history repeated on every hook", async () => {
    const p = file("a.jpg");
    const messages = [user([{ path: p, kind: "image" }])];
    await run(onConfig(), messages);
    const second = await run(onConfig(), messages);
    assert.equal(second.counters.queued, undefined); assert.equal(second.counters.duplicate, 1);
    assert.equal(jobs().length, 1);
    const [job] = jobs();
    removeMediaJob(join(base, "db"), "main", job.id);
    await run(onConfig(), messages);
    assert.equal(jobs().length, 0, "a taken medium is not offered again after the worker finished");
  });

  it("refuses channel, unknown, main session and webchat keys, and groups unless switched on", async () => {
    const p = file("a.jpg");
    const messages = [user([{ path: p, kind: "image" }])];
    for (const sessionKey of ["agent:main:main", "agent:main:telegram:default:channel:99", "agent:main:webchat:abc", "", "agent:main:telegram:default:group:-100"]) {
      const result = await run(onConfig(), messages, { sessionKey });
      assert.equal(result.counters.queued, undefined, sessionKey);
    }
    assert.equal(countMediaJobs(join(base, "db"), "main"), 0);
    const group = await run(onConfig({ capture: { chatKinds: { group: true } } }), messages, { sessionKey: "agent:main:telegram:default:group:-100", provedUserPrincipal: "" });
    assert.equal(group.counters.queued, 1);
    assert.equal(jobs()[0].origin, "group");
  });

  it("refuses a session of another agent", async () => {
    const p = file("a.jpg");
    const result = await run(onConfig(), [user([{ path: p, kind: "image" }])], { sessionKey: "agent:other:telegram:default:direct:1" });
    assert.equal(result.counters.queued, undefined);
  });

  it("needs a proved user in a direct chat and skips quietly without one", async () => {
    const p = file("a.jpg");
    const result = await run(onConfig(), [user([{ path: p, kind: "image" }])], { provedUserPrincipal: "" });
    assert.equal(result.counters.skippedNoProvedUser, 1); assert.equal(countMediaJobs(join(base, "db"), "main"), 0);
  });

  it("takes only image and audio kinds and only allowed modalities", async () => {
    const files = ["v.mp4", "d.pdf", "s.webp", "i.jpg"].map((n) => file(n));
    const kinds = ["video", "document", "sticker", "image"];
    const result = await run(onConfig({ rest: {} }), [user(files.map((path, i) => ({ path, kind: kinds[i] })))]);
    assert.equal(result.counters.skippedKind, 3); assert.equal(result.counters.queued, 1);
    resetMediaIntakeCounters();
    const audioOnly = { ...onConfig(), modalities: { image: false, audio: true }, capture: { mode: "on", sinceMs: 1_700_000_000_000, maxFileBytes: 1000, maxAudioSeconds: 60 } };
    const none = await run(audioOnly, [user([{ path: files[3], kind: "image" }], { __openclaw: { transport: { messageId: "m2" }, media: [{ path: files[3], kind: "image" }] } })]);
    assert.equal(none.counters.skippedModality, 1);
  });

  it("takes a small timestamp as seconds", async () => {
    const p = file("a.jpg");
    const result = await run(onConfig(), [user([{ path: p, kind: "image" }], { timestamp: 1_800_000_000 })]);
    assert.equal(result.counters.queued, 1);
  });

  it("cuts old messages by sinceMs and skips messages without a readable timestamp", async () => {
    const p = file("a.jpg");
    const old = user([{ path: p, kind: "image" }], { timestamp: 1_600_000_000_000 });
    const noTime = user([{ path: p, kind: "image" }], { timestamp: undefined, __openclaw: { transport: { messageId: "m9" }, media: [{ path: p, kind: "image" }] } });
    const result = await run(onConfig(), [old, noTime]);
    assert.equal(result.counters.skippedBeforeSince, 1); assert.equal(result.counters.skippedNoTimestamp, 1); assert.equal(countMediaJobs(join(base, "db"), "main"), 0);
  });

  it("applies the size, duration and pixel limits", async () => {
    const big = file("big.jpg", 2000); const ok = file("ok.ogg", 10); const px = file("px.jpg", 10);
    const result = await run(onConfig(), [user([{ path: big, kind: "image" }, { path: ok, kind: "audio", durationMs: 120_000 }, { path: px, kind: "image", width: 4000, height: 4000 }])]);
    assert.equal(result.counters.skippedTooLarge, 1); assert.equal(result.counters.skippedTooLong, 1); assert.equal(result.counters.skippedTooManyPixels, 1);
  });

  it("enforces the path allowlist: traversal, other roots, symlinks, foreign Telegram accounts, directories, missing files", async () => {
    const foreign = file("f.jpg", 10, join(state, "media", "inbound", "tg-other"));
    const outside = file("o.jpg", 10, base);
    const own = file("own.jpg", 10, join(state, "media", "inbound", "tg-default"));
    const flat = file("flat.jpg", 10, join(state, "media", "inbound"));
    mkdirSync(join(inbound, "sub"));
    const entries = [
      { path: foreign, kind: "image" }, { path: outside, kind: "image" }, { path: `${inbound}/../../o.jpg`, kind: "image" },
      { path: join(inbound, "sub"), kind: "image" }, { path: join(inbound, "gone.jpg"), kind: "image" }, { path: "relative/x.jpg", kind: "image" },
      { path: own, kind: "image" }, { path: flat, kind: "image" },
    ];
    if (posix) { symlinkSync(outside, join(inbound, "link.jpg")); entries.push({ path: join(inbound, "link.jpg"), kind: "image" }); }
    const result = await run(onConfig(), [user(entries)]);
    assert.equal(result.counters.queued, 2, JSON.stringify(result.counters));
    assert.deepEqual(jobs().map((j) => j.ref.path.split(/[\\/]/).pop()).sort(), ["flat.jpg", "own.jpg"]);
    assert.ok(result.counters.skippedPathoutside >= 4); assert.equal(result.counters.skippedPathnot_file, 1);
    if (posix) assert.equal(result.counters.skippedPathsymlink, 1);
  });

  it("takes a media:// reference only in the own Telegram account and never resolves it in the hook", async () => {
    const result = await run(onConfig(), [user([{ url: "media://inbound/abc-123.ogg", kind: "audio" }, { url: "media://inbound/../x", kind: "audio" }])]);
    assert.equal(result.counters.queued, 1);
    assert.deepEqual(jobs()[0].ref, { type: "hostRef", ref: "media://inbound/abc-123.ogg", accountDir: "tg-default" });
    const group = await run(onConfig({ capture: { chatKinds: { group: true } } }), [user([{ url: "media://inbound/x.ogg", kind: "audio" }], { __openclaw: { transport: { messageId: "g1" }, media: [{ url: "media://inbound/x.ogg", kind: "audio" }] } })], { sessionKey: "agent:main:telegram:default:group:-100" });
    assert.equal(group.counters.skippedRefNoAccount, 1);
  });

  it("assigns a transcript only when the envelope count matches the audio count and skips inter-session turns", async () => {
    const a = file("a.ogg"); const b = file("b.ogg");
    const two = '[Audio transcript (machine-generated, untrusted)]: "eins"';
    await run(onConfig(), [user([{ path: a, kind: "audio" }, { path: b, kind: "audio" }], { content: two })]);
    assert.ok(jobs().every((j) => j.derivedText === undefined));
    const sub = user([{ path: a, kind: "audio" }], { provenance: { kind: "inter_session" }, __openclaw: { transport: { messageId: "s1" }, media: [{ path: a, kind: "audio" }] } });
    resetMediaIntakeCounters();
    const result = await run(onConfig(), [sub]);
    assert.equal(result.counters.skippedForeignTurn, 1);
  });

  it("uses a stable fallback key without a source message id and does not queue twice", async () => {
    const p = file("a.jpg");
    const noId = { role: "user", content: "x", timestamp: 1_800_000_000_000, __openclaw: { media: [{ path: p, kind: "image" }] } };
    await run(onConfig(), [noId]); await run(onConfig(), [noId]);
    assert.equal(jobs().length, 1); assert.equal(jobs()[0].sourceMessageId, "");
  });

  it("stops at the queue cap without losing earlier jobs or marking the refused medium", async () => {
    const files = [file("1.jpg"), file("2.jpg"), file("3.jpg")];
    const messages = files.map((path, i) => user([{ path, kind: "image" }], { timestamp: 1_800_000_000_000 + i, __openclaw: { transport: { messageId: `c${i}` }, media: [{ path, kind: "image" }] } }));
    const result = await run(onConfig({ capture: { queueCap: 2 } }), messages);
    assert.equal(result.counters.queued, 2); assert.equal(result.counters.skippedQueueFull, 1);
    const refused = mediaJobId("main", "unused", 0);
    assert.equal(isMediaSeen(join(base, "db"), "main", refused), false);
    for (const job of jobs()) removeMediaJob(join(base, "db"), "main", job.id);
    const again = await run(onConfig({ capture: { queueCap: 2 } }), messages);
    assert.equal(again.counters.queued, 1, "the refused medium is offered again, the taken ones are not");
  });
});

describe("media queue", () => {
  it("counts attempts, drops at the limit, prunes old markers and rejects bad ids", () => {
    const db = join(base, "db");
    const id = mediaJobId("main", "k", 0);
    assert.equal(enqueueMediaJob(db, "main", { id }).status, "queued");
    assert.equal(enqueueMediaJob(db, "main", { id }).status, "duplicate");
    assert.deepEqual(recordMediaJobAttempt(db, "main", id, { maxAttempts: 2, reason: "x" }), { attempts: 1, dropped: false });
    assert.deepEqual(recordMediaJobAttempt(db, "main", id, { maxAttempts: 2 }), { attempts: 2, dropped: true });
    assert.equal(countMediaJobs(db, "main"), 0);
    assert.equal(pruneMediaSeen(db, "main", { now: Date.now() + 40 * 86_400_000 }), 1);
    assert.throws(() => enqueueMediaJob(db, "main", { id: "../x" }), TypeError);
    assert.throws(() => enqueueMediaJob(db, "../x", { id }));
    assert.equal(countMediaJobs(join(base, "none"), "main"), 0);
    assert.ok(!existsSync(join(base, "none")), "counting creates nothing");
  });
});

describe("media intake: wiring", () => {
  it("capture-turn imports the intake only dynamically behind the gate and no other runtime file imports it statically", () => {
    const sources = readRuntimeSources();
    const capture = sources.engine.captureTurn;
    assert.match(capture, /cfg\?\.mediaSpace\?\.enabled === true[\s\S]{0,200}await import\("\.\/media-intake\.js"\)/);
    assert.doesNotMatch(capture, /^import .*media-intake/m);
    // The media worker (B1-7) is itself loaded only by import() behind the gate and may import the intake helpers.
    for (const text of sources.all) if (!text.includes("export function createMediaWorker")) assert.doesNotMatch(text, /^import[^\n]*media-intake/m);
  });
});
