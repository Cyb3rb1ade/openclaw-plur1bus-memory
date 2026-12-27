// N66-F: corrections with mixed separators, IDs with more text, media and shared copies that a deletion leaves behind, /state on a store that cannot be used.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { mediaEmbeddingIdentity, MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { normalizeProfile } from "../lib/local-inference/profiles.js";
import { createMediaLifecycle, mediaArchiveDir } from "../lib/media/delete.js";
import { countMediaJobs, enqueueMediaJob, mediaJobId } from "../lib/media/queue.js";
import { createMediaSpace } from "../lib/media/space.js";
import { tryAcquireOptimizeLock } from "../lib/optimize-file-lock.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { mutationAudit } from "../lib/sql-safety.js";
import { confirmsSplit, hasWordsInOrder, leadingId, parseCorrection } from "../lib/telegram-commands/memory-edit.js";
import { withTimeout } from "../lib/with-timeout.js";
import { AGENT, DIRECT_KEY, OWNER, startCommandChat } from "./helpers/command-chat.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { prepareWin32SharedBase } from "./helpers/win32-shared-owner.js";

const id = (n) => `d4563cc9-7611-4528-992a-075f8889a${String(n).padStart(3, "0")}`;
const own = { sensitivity: "normal", sensitivitySource: "llm", sessionKey: DIRECT_KEY, sourceSessionKey: DIRECT_KEY };
const tokenOf = (text, command) => new RegExp(`/${command} confirm ([0-9a-f-]{36})`).exec(text)?.[1];
const confirmed = async (run, line) => {
  const command = /^\/(\S+)/.exec(line)[1];
  const token = tokenOf(await run(line), command);
  assert.ok(token, line);
  return run(`/${command} confirm ${token}`);
};
const share = async ({ run, baseDbPath }, memoryId) => {
  prepareWin32SharedBase(baseDbPath);
  const reply = await run(`/share ${memoryId}`);
  const done = tokenOf(reply, "share") ? await run(`/share confirm ${tokenOf(reply, "share")}`) : reply;
  return /ID: ([0-9a-f-]{36})/.exec(done)[1];
};

/** Overwrite the data files of every table below a directory; the manifests stay, so opening still works. */
function breakTables(dir) {
  let broken = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && /[\\/]data[\\/][^\\/]+\.lance$/.test(path)) { writeFileSync(path, "x"); broken += 1; }
  }
  assert.ok(broken > 0, `no data file in ${dir}`);
}

describe("N66-F-1 an arrow in the new text of <old> zu <new>", () => {
  it("asks instead of keeping only the end of the new text", async (t) => {
    const { run, card } = await startCommandChat(t, { cards: [
      { id: id(1), text: "Eva geht am Montag immer mit dem Hund spazieren", ...own }, { id: id(2), text: "Backup laeuft um 3 Uhr", ...own },
    ] });
    for (const line of [
      "/correct Eva geht am Montag immer mit dem Hund spazieren zu Eva geht mit dem Hund: Park -> Wald",
      "/correct Backup laeuft um 3 Uhr zu Backup: 3 -> 4 Uhr", "/correct Backup laeuft um 3 Uhr zu Backup laeuft: 3 → 4 Uhr",
    ]) {
      const reply = await run(line);
      assert.match(reply, /mehr als ein Trennzeichen/, line);
      assert.equal(tokenOf(reply, "correct"), undefined);
    }
    assert.equal((await card(id(2))).status, "active");
  });

  it("takes the arrow when the words left of it stand in the memory", async (t) => {
    const { run } = await startCommandChat(t, { cards: [{ id: id(1), text: "Der Termin mit Erik ist wieder bei ihm zu Hause", ...own }] });
    for (const old of ["Termin mit Erik zu Hause", "bei ihm zu Hause"]) {
      assert.match(await run(`/correct ${old} -> Termin im Buero`), /NEU:\n```\nTermin im Buero/, old);
    }
    assert.match(await run("/correct Termin zu Mittag -> Termin im Buero"), /mehr als ein Trennzeichen/);
  });

  it("asks when the words only happen to stand in the memory", async (t) => {
    const { run } = await startCommandChat(t, { cards: [
      { id: id(1), text: "Oma und Opa kommen im Dezember zu Besuch", ...own }, { id: id(2), text: "Der Termin mit Erik ist am Montag bei Eva zu Hause", ...own },
      { id: id(3), text: "Backup laeuft um 3 Uhr, Dauer 20 Minuten, Kopie geht zu Hetzner", ...own }, { id: id(4), text: "Training geht um 3 Uhr zu Erik, Dauer 20 Minuten", ...own },
    ] });
    for (const line of [
      "/correct Oma zu Opa kommen zu Weihnachten", "/correct Termin mit Erik zu Montag bei Eva zu Mittag", "/correct Backup laeuft um 3 Uhr zu Dauer 20 -> 40 Minuten",
      "/correct Oma und Opa kommen zu Oma zu Weihnachten",
      // The memory has a "zu" of its own between the words on the left.
      "/correct Training geht um 3 Uhr zu Dauer 20 -> 40 Minuten",
    ]) {
      const reply = await run(line);
      assert.match(reply, /mehr als ein Trennzeichen/, line);
      assert.equal(tokenOf(reply, "correct"), undefined);
    }
    // Several "zu" without an arrow: only a quote decides.
    assert.match(await run("/correct Oma und Opa kommen im Dezember zu Besuch zu Oma kommt allein"), /NEU:\n```\nOma kommt allein/);
  });

  it("wants the words in their order and leaves plain corrections alone", () => {
    const card = { text: "Backup zu Hause um 3" };
    assert.equal(hasWordsInOrder(card, "Backup zu Backup"), false);
    assert.equal(hasWordsInOrder(card, "3 zu Hause"), false);
    assert.equal(hasWordsInOrder(card, "backup um 3"), true);
    assert.equal(confirmsSplit(card, parseCorrection("Backup zu Hause -> weg")), true);
    assert.equal(confirmsSplit(card, parseCorrection("um zu Hause -> weg")), false);
    // The "zu" of the memory stands before another word, so the one of the command may be the separator.
    assert.equal(confirmsSplit(card, parseCorrection("Backup zu 3 -> 4")), false);
    const backup = { text: "Backup geht um 3 Uhr zu Hetzner, Dauer 20 Minuten" };
    assert.equal(confirmsSplit(backup, parseCorrection("Backup geht um 3 Uhr zu Dauer 20 -> 40 Minuten")), false);
    assert.equal(confirmsSplit(backup, parseCorrection("Backup um 3 zu Hetzner, Dauer -> 40 Minuten")), true);
    assert.equal(confirmsSplit(card, parseCorrection("Backup zu 3 zu 4")), false);
    assert.equal(confirmsSplit(card, parseCorrection("Backup -> 3 -> 4")), false);
    assert.equal(parseCorrection("Termin zu Hause -> Buero").ambiguous, true);
    assert.equal(parseCorrection("Termin im Zug -> Buero").ambiguous, undefined);
    assert.equal(parseCorrection("zubereiten -> kochen").ambiguous, undefined);
  });
});

describe("N66-F-2 more text behind a full ID", () => {
  it("is answered with the expected form, never with another memory", async (t) => {
    const { run } = await startCommandChat(t, { cards: [
      { id: id(1), text: "Eva geht am Montag immer mit dem Hund spazieren", ...own }, { id: id(3), text: "Erik wohnt in Wien", ...own },
    ] });
    const text = "Eva geht am Montag immer mit dem Hund";
    for (const [line, form] of [
      [`/correct ${id(3)} ${text} zu Oma`, "/correct <ID> -> …"], [`/correct ${id(3)} ${text} -> Oma`, "/correct <ID> -> …"],
      [`/correct id=${id(3)} ${text} -> Oma`, "/correct <ID> -> …"], [`/forget ${id(3)} ${text}`, "/forget <ID>"],
      [`/correct trust trusted ${id(3)} ${text}`, "/correct trust trusted <ID>"],
    ]) {
      const reply = await run(line);
      assert.ok(reply.startsWith("❌ Direkt hinter der ID steht weiterer Text.") && reply.includes(form), `${line}: ${reply}`);
    }
    for (const line of [`/correct id=${id(3)} -> Erik wohnt in Graz`, `/correct ID: ${id(3)} zu Erik wohnt in Graz`]) assert.match(await run(line), /ALT:\n```\nErik wohnt in Wien/, line);
    assert.match(await run(`/forget ID: ${id(3).toUpperCase()}`), /Erik wohnt in Wien/);
    assert.equal(leadingId(`${id(3)}abc`), null);
  });
});

describe("N66-F-3, F-6 and F-8: the medium of a forgotten message", () => {
  const raw = { id: "gemma-media", model: "embeddinggemma", backend: "llama-server", dimensions: 768, artifactSha256: "a".repeat(64), media: { modalities: ["image", "audio"] } };
  const profile = normalizeProfile(raw);
  const identity = mediaEmbeddingIdentity({
    provider: "local-inference", model: profile.model, revision: profile.revision ?? profile.id, backend: profile.backend, artifacts: [{ path: "model", sha256: profile.artifactSha256 }],
    modalities: profile.media.modalities, preprocessing: profile.media.preprocessing, dtype: profile.dtype, pooling: profile.pooling, normalization: profile.normalization,
  });
  const mediaSpace = {
    enabled: true, modalities: { image: true },
    capture: { mode: "on", sinceMs: 1, chatKinds: { direct: true }, maxFileBytes: 10_000, maxAudioSeconds: 60, maxImagePixels: 4_000_000 }, blob: { maxBlobBytes: 5_000, maxStoreBytes: 1_000_000 },
  };
  const sha = (n) => n.toString(16).padStart(64, "0");
  const medium = (n) => ({ blob: { bytes: Buffer.from(`jpeg${n}`), ext: "jpg" }, row: {
    sourceMessageId: `msg-${sha(n)}`, index: 0, mediaSha256: sha(n), modality: "image", sessionKey: DIRECT_KEY, origin: "dm", mime: "image/jpeg",
    vector: Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(n * 7 + i)), text: `Foto ${n} vom Strand`, derivedTextSource: "image-description",
  } });
  const archive = () => join(homedir(), ".openclaw", "memory", "_archive");
  const openRecords = () => readdirSync(mediaArchiveDir(archive(), AGENT)).filter((name) => name.startsWith("pending-linked-"));

  /** A chat with one photo per text; `ready: false` leaves the media space without its identity. */
  async function photoChat(t, { ready = true, config = {}, extra = [], media = [1, 2] } = {}) {
    const gateway = new Map();
    const cards = [1, 2].map((n) => ({ id: id(n), text: `Strandfoto Nummer ${n}`, sourceMessageId: `msg-${sha(n)}`, ...own }));
    const chat = await startCommandChat(t, { cards: [...cards, ...extra], config: { mediaSpace, localInference: { embeddingProfiles: [raw] }, ...config },
      hostApi: { registerGatewayMethod: (name, handler) => gateway.set(name, handler) } });
    const space = createMediaSpace({ config: mediaSpace, baseDbPath: chat.baseDbPath, resolveIdentity: () => identity });
    t.after(() => space.shutdown());
    const rows = [];
    for (const n of media) rows[n - 1] = await space.writeMedium(AGENT, medium(n));
    if (ready) {
      // The service starts the worker in the background; until it runs the media space has no identity.
      await chat.services.find((service) => service.id === "plur1bus-media-worker").start({});
      const running = () => new Promise((resolve, reject) => { gateway.get("plur1bus.media.status")({ params: {}, respond: (_ok, status) => resolve(Boolean(status?.worker)) }).catch(reject); });
      while (!t.signal.aborted && !await running()) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const lifecycle = createMediaLifecycle({ getSpace: async () => space, baseDbPath: chat.baseDbPath });
    // The media administration of the running plugin; `purge` repeats the open deletes as the regular cleanup does.
    const admin = (params) => new Promise((resolve, reject) => { gateway.get("plur1bus.media.admin")({ params: { agent: AGENT, ...params }, respond: (_ok, result) => resolve(result) }).catch(reject); });
    return { ...chat, space, rows, admin, has: async (n) => Boolean(await space.store.getRow(AGENT, rows[n - 1].id)),
      cleanup: () => lifecycle.runCleanup({ agentId: AGENT, archiveDir: archive(), workspaceDir: chat.workspaceDir }) };
  }
  const forgetTool = (chat) => chat.tools.map((tool) => (typeof tool === "function" ? tool({
    agentId: AGENT, sessionKey: DIRECT_KEY, sessionId: "s", workspaceDir: chat.workspaceDir, messageChannel: "telegram", requesterSenderId: OWNER, agentAccountId: "default", nativeChannelId: OWNER,
    deliveryContext: { channel: "telegram", to: `telegram:${OWNER}`, accountId: "default" }, config: chat.api.config,
  }) : tool)).flat().find((tool) => tool?.name === "memory_forget");
  const textOf = (result) => result.content[0].text;
  /** The media follow after the reply. The signal ends the wait with the test, an open loop would keep the process alive after its timeout. */
  const untilGone = async (t, chat) => {
    while (!t.signal.aborted && await chat.has(1)) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await chat.has(1), false);
  };

  it("/forget says when it could not look for a medium, and the next cleanup deletes it", async (t) => {
    const chat = await photoChat(t, { ready: false });
    const preview = await chat.run(`/forget ${id(1)}`);
    assert.match(preview, /Ob zu dieser Nachricht ein Medium gespeichert ist, konnte ich nicht prüfen\. Falls ja/);
    const reply = await chat.run(`/forget confirm ${tokenOf(preview, "forget")}`);
    assert.match(reply, /^✅ Gelöscht[^]*Ob zu dieser Nachricht ein Medium gespeichert ist, konnte ich nicht prüfen\..*nächsten Aufräumen/);
    assert.doesNotMatch(reply, /noch nicht vollständig gelöscht/);
    assert.equal(await chat.has(1), true);
    assert.deepEqual(openRecords(), [`pending-linked-msg-${sha(1)}.json`]);
    const outcome = await chat.cleanup();
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.retry.completed, [chat.rows[0].id]);
    assert.equal(await chat.has(1), false);
    assert.equal(await chat.has(2), true);
    assert.deepEqual(openRecords(), []);
  });

  it("/forget names a medium it found but could not delete", async (t) => {
    const chat = await photoChat(t);
    const lock = tryAcquireOptimizeLock(chat.baseDbPath, `media-${AGENT}`, {});
    t.after(() => lock.release());
    assert.match(await confirmed(chat.run, `/forget ${id(1)}`), /^✅ Gelöscht[^]*⚠️ Das Medium aus derselben Nachricht ist noch nicht vollständig gelöscht\..*nächsten Aufräumen/);
    assert.equal(await chat.has(1), true);
  });

  it("/forget names the medium before and after, leaves no record, and says nothing without a medium", async (t) => {
    const chat = await photoChat(t, { media: [1] });
    const preview = await chat.run(`/forget ${id(1)}`);
    assert.match(preview, /Das Medium aus derselben Nachricht wird mit gelöscht, endgültig\./);
    assert.equal(await chat.has(1), true);
    assert.match(await chat.run(`/forget confirm ${tokenOf(preview, "forget")}`), new RegExp(`^✅ Gelöscht \\(archiviert\\)\\. ID: ${id(1)}\n\nDas Medium aus derselben Nachricht ist mit gelöscht\\.`));
    assert.equal(await chat.has(1), false);
    assert.doesNotMatch(await chat.run(`/forget ${id(2)}`), /Medium/);
    assert.equal(await confirmed(chat.run, `/forget ${id(2)}`), `✅ Gelöscht (archiviert). ID: ${id(2)}`);
    assert.deepEqual(openRecords(), []);
  });

  it("the medium stays with another memory of its message and goes with the last one", async (t) => {
    const message = `msg-${sha(1)}`;
    const chat = await photoChat(t, { extra: [
      { id: id(7), text: "Eva mag Erdbeeren sehr", sourceMessageId: message, ...own }, { id: id(8), text: "[User schickte image (image/jpeg)]", sourceMessageId: message, ...own },
      { id: id(9), text: "Ein abgelaufener Teil", sourceMessageId: message, expiresAt: 5, ...own },
    ] });
    const kept = new RegExp(`Das Medium aus derselben Nachricht bleibt, weil[^]*\`/forget ${chat.rows[0].id}\``);
    // The placeholder, through the model tool with its preview.
    const proposal = /review-op ([0-9a-f-]{36})/.exec(textOf(await forgetTool(chat).execute("c1", { memoryId: id(8) })))[1];
    const preview = await chat.run(`/plur1bus review-op ${proposal}`);
    assert.match(preview, /Das Medium aus derselben Nachricht bleibt, weil/);
    assert.match(await chat.run(`/plur1bus review-op confirm ${/confirm ([0-9a-f-]{36})/.exec(preview)[1]}`), kept);
    assert.equal(await chat.has(1), true);
    // One of two parts.
    assert.match(await chat.run(`/forget ${id(7)}`), kept);
    assert.match(await confirmed(chat.run, `/forget ${id(7)}`), kept);
    assert.equal(await chat.has(1), true);
    // The last one. An expired row does not hold the medium.
    assert.match(await confirmed(chat.run, `/forget ${id(1)}`), /ist mit gelöscht/);
    assert.equal(await chat.has(1), false);
  });

  it("a placeholder alone does not hold the medium of a forgotten caption", async (t) => {
    const chat = await photoChat(t, { extra: [{ id: id(8), text: "[User schickte image (image/jpeg)]", sourceMessageId: `msg-${sha(1)}`, ...own }] });
    assert.match(await confirmed(chat.run, `/forget ${id(1)}`), /ist mit gelöscht/);
    assert.equal(await chat.has(1), false);
  });

  const newId = (reply) => /ID: ([0-9a-f-]{36})/.exec(reply)[1];
  const correct = async (chat, memoryId, text) => newId(await confirmed(chat.run, `/correct ${memoryId} -> ${text}`));
  const kept = (chat) => new RegExp(`Das Medium aus derselben Nachricht bleibt, weil[^]*\`/forget ${chat.rows[0].id}\``);
  const forgetBoth = async (chat, memoryId) => {
    const preview = await chat.run(`/forget ${memoryId}`);
    return [preview, await chat.run(`/forget confirm ${tokenOf(preview, "forget")}`)];
  };

  it("N66-F-N1.1 the medium stays with another part that was corrected, more than once too", async (t) => {
    const chat = await photoChat(t, { extra: [{ id: id(7), text: "Eva mag Erdbeeren sehr", sourceMessageId: `msg-${sha(1)}`, ...own }] });
    const current = await correct(chat, await correct(chat, id(7), "Eva mag Himbeeren sehr"), "Eva mag Kirschen sehr");
    for (const reply of await forgetBoth(chat, id(1))) assert.match(reply, kept(chat));
    assert.equal(await chat.has(1), true);
    // The last one takes it along, although it names no message itself.
    const [preview, reply] = await forgetBoth(chat, current);
    assert.match(preview, /wird mit gelöscht, endgültig/);
    assert.match(reply, /ist mit gelöscht/);
    assert.equal(await chat.has(1), false);
    assert.equal(await chat.has(2), true);
  });

  it("N66-F-N1.1 the medium stays with a memory that another part was merged into", async (t) => {
    const chat = await photoChat(t, { extra: [
      { id: id(7), text: "Eva mag Erdbeeren", sourceMessageId: `msg-${sha(1)}`, status: "archived", ...own }, { id: id(8), text: "Eva mag Erdbeeren sehr", status: "archived", ...own },
      { id: id(9), text: "Eva mag Erdbeeren wirklich sehr", mergedFrom: JSON.stringify([id(8), id(7)]), ...own },
    ] });
    for (const reply of await forgetBoth(chat, id(1))) assert.match(reply, kept(chat));
    assert.match((await forgetBoth(chat, id(9)))[1], /ist mit gelöscht/);
    assert.equal(await chat.has(1), false);
  });

  it("N66-F-N1.2 the only memory of a message takes the medium along after a correction, through memory_forget too", async (t) => {
    const chat = await photoChat(t, { config: { security: { requireModelDestructiveConfirmation: false, allowModelDestructiveMemoryOps: true } } });
    const [preview, reply] = await forgetBoth(chat, await correct(chat, id(1), "Strandfoto Nummer eins"));
    assert.match(preview, /wird mit gelöscht, endgültig/);
    assert.match(reply, /ist mit gelöscht/);
    assert.equal(await chat.has(1), false);
    const second = await correct(chat, id(2), "Strandfoto Nummer zwei");
    assert.match(textOf(await forgetTool(chat).execute("c1", { memoryId: second })), /The media item from the same message is deleted too/);
    assert.equal(await chat.has(2), false);
  });

  it("N66-F-N1.2 deleting a medium with its text finds the corrected text", async (t) => {
    const chat = await photoChat(t);
    const current = await correct(chat, id(1), "Strandfoto Nummer eins");
    const outcome = await chat.admin({ operation: "delete", id: chat.rows[0].id, withText: true });
    assert.deepEqual([outcome.ok, outcome.linkedText, outcome.forgottenText], [true, [current], [{ id: current, ok: true }]]);
    assert.equal((await chat.card(current)).status, "deleted");
  });

  /** Photos 3 and 4, and one memory merged from the messages of both. */
  const mergedChat = (t) => photoChat(t, { extra: [
    { id: id(17), text: "Eva mag Erdbeeren", sourceMessageId: `msg-${sha(3)}`, status: "archived", ...own }, { id: id(18), text: "Eva mag Erdbeeren sehr", sourceMessageId: `msg-${sha(4)}`, status: "archived", ...own },
    { id: id(19), text: "Eva mag Erdbeeren wirklich sehr", mergedFrom: JSON.stringify([id(18), id(17)]), ...own },
  ], media: [3, 4] });

  it("N66-F-N2.1 deleting a medium with its text names the medium of another message that goes along", async (t) => {
    const chat = await mergedChat(t);
    const outcome = await chat.admin({ operation: "delete", id: chat.rows[2].id, withText: true });
    assert.deepEqual([outcome.ok, outcome.results, outcome.forgottenText], [true, [{ id: chat.rows[2].id, state: "deleted" }], [{ id: id(19), ok: true, media: { ok: true, deleted: 1 } }]]);
    assert.deepEqual([await chat.has(3), await chat.has(4)], [false, false]);
  });

  it("N66-F-N2.1 names it as well when the audit lines are missing", async (t) => {
    const chat = await mergedChat(t);
    const log = join(chat.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
    mkdirSync(log, { recursive: true });
    const [text] = (await chat.admin({ operation: "delete", id: chat.rows[2].id, withText: true })).forgottenText;
    // The medium misses its line as well, so it is not reported as done.
    assert.deepEqual(text, { id: id(19), ok: false, committed: true, media: { ok: false, deleted: 1, retry: true } });
    assert.equal((await chat.card(id(19))).status, "deleted");
    assert.deepEqual([await chat.has(3), await chat.has(4)], [false, false]);
    assert.deepEqual(openRecords(), [`pending-linked-msg-${sha(4)}.json`]);
    // N66-F-N3.2: the row is gone, so only the record can still tell which medium misses its line. It stays until the line is written.
    const lines = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter(({ event }) => event === "media.deleted").map(({ memoryId, result }) => [memoryId, result]);
    assert.equal((await chat.admin({ operation: "purge" })).ok, false);
    assert.deepEqual(openRecords(), [`pending-linked-msg-${sha(4)}.json`]);
    rmSync(log, { recursive: true });
    assert.equal((await chat.admin({ operation: "purge" })).ok, true);
    assert.deepEqual(openRecords(), []);
    assert.deepEqual(lines(), [[chat.rows[3].id, "deleted"]]);
    assert.equal((await chat.admin({ operation: "purge" })).ok, true);
    assert.equal(lines().length, 1);
  });

  it("N66-F-N3.1 a medium that goes with the second of two texts is not named as kept by the first", async (t) => {
    const chat = await photoChat(t, { extra: [{ id: id(7), text: "Eva mag Erdbeeren sehr", sourceMessageId: `msg-${sha(1)}`, ...own }] });
    const second = medium(5);
    Object.assign(second.row, { sourceMessageId: `msg-${sha(1)}`, index: 1 });
    const { id: secondId } = await chat.space.writeMedium(AGENT, second);
    const { forgottenText } = await chat.admin({ operation: "delete", id: chat.rows[0].id, withText: true });
    assert.deepEqual(forgottenText.map(({ ok, media }) => [ok, media]), [[true, { ok: true, deleted: 0 }], [true, { ok: true, deleted: 1 }]]);
    assert.equal(await chat.space.store.getRow(AGENT, secondId), null);
  });

  /** Let one read of the text store fail while `fn` runs. */
  async function withBrokenRead(t, name, fn) {
    const original = MemoryDB.prototype[name];
    const restore = () => { MemoryDB.prototype[name] = original; };
    t.after(restore);
    MemoryDB.prototype[name] = async () => { throw new Error("read timeout"); };
    try { return await fn(); } finally { restore(); }
  }

  it("N66-F-N1.3 a check that fails after the deletion is repeated, and the medium goes only when no other memory holds it", async (t) => {
    const chat = await photoChat(t, { extra: [{ id: id(7), text: "Eva mag Erdbeeren sehr", sourceMessageId: `msg-${sha(2)}`, ...own }] });
    for (const n of [1, 2]) {
      const token = tokenOf(await chat.run(`/forget ${id(n)}`), "forget");
      const reply = await withBrokenRead(t, "findCaptureRowsBySourceMessageId", () => chat.run(`/forget confirm ${token}`));
      assert.match(reply, /^✅ Gelöscht[^]*konnte ich nicht prüfen\..*nächsten Aufräumen und löscht es dann mit, sofern es keine andere Erinnerung/);
    }
    assert.deepEqual(openRecords(), [1, 2].map((n) => `pending-linked-msg-${sha(n)}.json`));
    assert.equal((await chat.admin({ operation: "purge" })).ok, true);
    assert.deepEqual([await chat.has(1), await chat.has(2)], [false, true]);
    assert.deepEqual(openRecords(), []);
  });

  it("N66-F-N1.3 a corrected memory whose message cannot be read is kept for the cleanup", async (t) => {
    const chat = await photoChat(t);
    const current = await correct(chat, id(1), "Strandfoto Nummer eins");
    const token = tokenOf(await chat.run(`/forget ${current}`), "forget");
    const reply = await withBrokenRead(t, "getByIds", () => chat.run(`/forget confirm ${token}`));
    assert.match(reply, /^✅ Gelöscht[^]*konnte ich nicht prüfen\..*nächsten Aufräumen/);
    assert.deepEqual(openRecords(), [`pending-linked-${current}.json`]);
    // Still unreadable: the record stays.
    assert.equal((await withBrokenRead(t, "getByIds", () => chat.admin({ operation: "purge" }))).ok, false);
    assert.deepEqual(openRecords(), [`pending-linked-${current}.json`]);
    assert.equal((await chat.admin({ operation: "purge" })).ok, true);
    assert.equal(await chat.has(1), false);
    assert.deepEqual(openRecords(), []);
  });

  it("N66-F-N1.4 retracting a shared copy announces nothing about the medium", async (t) => {
    const chat = await photoChat(t);
    const copy = await share(chat, id(1));
    await correct(chat, id(1), "Strandfoto Nummer eins");
    for (const reply of await forgetBoth(chat, copy)) assert.doesNotMatch(reply, /Medium/);
    assert.equal(await chat.has(1), true);
  });

  it("N66-F-N1.5 a medium that would stay is announced so while the media space cannot be read", async (t) => {
    const chat = await photoChat(t, { ready: false, extra: [{ id: id(7), text: "Eva mag Erdbeeren sehr", sourceMessageId: `msg-${sha(1)}`, ...own }] });
    for (const reply of await forgetBoth(chat, id(1))) {
      assert.match(reply, /konnte ich nicht prüfen\. Falls ja, bleibt es, weil es noch eine andere Erinnerung/);
      assert.doesNotMatch(reply, /mit gelöscht/);
    }
    assert.equal(await chat.has(1), true);
    assert.deepEqual(openRecords(), []);
  });

  it("a medium that still waits in the queue is announced and dropped", async (t) => {
    const chat = await photoChat(t, { media: [] });
    const job = { id: mediaJobId(AGENT, `msg-${sha(1)}`, 0), kind: "image", sourceMessageId: `msg-${sha(1)}` };
    assert.equal(enqueueMediaJob(chat.baseDbPath, AGENT, job).status, "queued");
    const preview = await chat.run(`/forget ${id(1)}`);
    assert.match(preview, /wird mit gelöscht/);
    assert.match(await chat.run(`/forget confirm ${tokenOf(preview, "forget")}`), /ist mit gelöscht/);
    assert.equal(countMediaJobs(chat.baseDbPath, AGENT), 0);
  });

  it("a deletion whose audit line is missing takes the medium along and can be repeated until the line is there", async (t) => {
    const chat = await photoChat(t);
    const log = join(chat.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
    const preview = await chat.run(`/forget ${id(1)}`);
    rmSync(log, { recursive: true, force: true });
    mkdirSync(log, { recursive: true });
    assert.match(await chat.run(`/forget confirm ${tokenOf(preview, "forget")}`), /ist gelöscht, die Löschung aber noch nicht protokolliert\. Bitte \/forget mit derselben ID/);
    assert.equal((await chat.card(id(1))).status, "deleted");
    assert.equal(await chat.has(1), false);
    rmSync(log, { recursive: true });
    const again = await chat.run(`/forget ${id(1)}`);
    assert.match(again, /schon gelöscht, nur der Eintrag im Löschprotokoll fehlt/);
    assert.match(await chat.run(`/forget confirm ${tokenOf(again, "forget")}`), /^✅ Gelöscht/);
    const lines = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.memoryId === id(1));
    assert.deepEqual(lines.map(({ event, source, result }) => [event, source, result]), [["memory.deleted", "telegram_forget", "committed"]]);
    assert.match(await chat.run(`/forget ${id(1)}`), /^Nichts gefunden/);
  });

  it("memory_forget takes the medium along when only its audit line is missing", async (t) => {
    const chat = await photoChat(t, { config: { security: { requireModelDestructiveConfirmation: false, allowModelDestructiveMemoryOps: true } } });
    mkdirSync(join(chat.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl"), { recursive: true });
    assert.match(textOf(await forgetTool(chat).execute("c1", { memoryId: id(1) })), /audit write failed/);
    assert.equal((await chat.card(id(1))).status, "deleted");
    await untilGone(t, chat);
  });

  it("memory_forget deletes the medium too, with a review and without one", async (t) => {
    const chat = await photoChat(t);
    const proposal = /review-op ([0-9a-f-]{36})/.exec(textOf(await forgetTool(chat).execute("c1", { memoryId: id(1) })))[1];
    const preview = await chat.run(`/plur1bus review-op ${proposal}`);
    assert.equal(await chat.has(1), true);
    assert.equal(await chat.run(`/plur1bus review-op confirm ${/confirm ([0-9a-f-]{36})/.exec(preview)[1]}`), "Erinnerung archiviert und ausgeblendet.\nDas Medium aus derselben Nachricht ist mit gelöscht. Eine Kopie bleibt nur bis zum Ablauf der Frist im Medien-Archiv.");
    assert.match(preview, /Das Medium aus derselben Nachricht wird mit gelöscht, endgültig\./);
    assert.equal(await chat.has(1), false);
    assert.equal(await chat.has(2), true);
  });

  it("memory_forget without a review names a medium that is still there", async (t) => {
    const chat = await photoChat(t, { ready: false, config: { security: { requireModelDestructiveConfirmation: false, allowModelDestructiveMemoryOps: true } } });
    assert.match(textOf(await forgetTool(chat).execute("c1", { memoryId: id(2) })), /^Memory \S+ forgotten[^]*Whether a media item is stored for this message could not be checked\./);
    assert.deepEqual(openRecords(), [`pending-linked-msg-${sha(2)}.json`]);
    await chat.cleanup();
    assert.equal(await chat.has(2), false);
  });

  it("a deletion that lands after its timeout takes the medium with it", async (t) => {
    const chat = await photoChat(t, { config: { security: { requireModelDestructiveConfirmation: false, allowModelDestructiveMemoryOps: true } } });
    const original = MemoryDB.prototype.tombstone;
    t.after(() => { MemoryDB.prototype.tombstone = original; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    MemoryDB.prototype.tombstone = function late(...args) {
      return withTimeout(gate.then(() => original.apply(this, args)), 20, `MemoryDB.tombstone:${args[0]}`);
    };
    assert.match(textOf(await forgetTool(chat).execute("c1", { memoryId: id(1) })), /timed out/);
    assert.equal(await chat.has(1), true);
    release();
    await untilGone(t, chat);
    assert.equal(await chat.has(2), true);
  });

  it("a shared copy is retracted while the media space is not ready", async (t) => {
    const chat = await photoChat(t, { ready: false });
    const copy = await share(chat, id(1));
    assert.match(await confirmed(chat.run, `/forget ${copy}`), /^✅ Gelöscht/);
    assert.doesNotMatch(await chat.run("/memory Strandfoto"), new RegExp(copy));
  });

  it("a record that never completes ends with the archive period", async () => {
    const root = makeTempDir("n66-linked-");
    const lifecycle = createMediaLifecycle({ getSpace: async () => { throw new Error("not ready"); }, baseDbPath: join(root, "base"), now: () => Date.now() });
    const where = { agentId: AGENT, sourceMessageId: `msg-${sha(1)}`, archiveDir: join(root, "archive"), workspaceDir: join(root, "ws") };
    const outcome = await lifecycle.deleteBySourceMessage(where);
    assert.deepEqual([outcome.ok, outcome.retry, outcome.unchecked, outcome.results.length], [false, true, true, 0]);
    const later = createMediaLifecycle({ getSpace: async () => ({ config: {} }), baseDbPath: join(root, "base"), now: () => Date.now() + 40 * 86_400_000 });
    const pruned = await later.pruneArchive({ ...where, retentionDays: 30 });
    assert.deepEqual(pruned.pruned, [`pending-linked-msg-${sha(1)}.json`]);
  });
});

describe("N66-F-4 and F-5: the shared copy behind a memory", () => {
  const hostConfig = {
    agents: { entries: { main: {}, other: {} } },
    bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }, { agentId: "other", match: { channel: "telegram", accountId: "other" } }],
  };
  const other = { agentId: "other", accountId: "other", sessionKey: "agent:other:telegram:other:direct:7" };
  const start = (t, extra = {}) => startCommandChat(t, { cards: [{ id: id(1), text: "Router steht im Keller", ...own }, { id: id(2), text: "Eva kauft Brot", ...own }], hostConfig, ...extra });

  it("preview and answer of /correct and /forget name the copy that stays", async (t) => {
    const { run, baseDbPath } = await start(t);
    const copy = await share({ run, baseDbPath }, id(1));
    const preview = await run(`/correct ${id(1)} -> Router steht im Dach`);
    assert.match(preview, new RegExp(`Sie behält den alten Text[^]*\`/correct ${copy} -> …\``));
    const corrected = await run(`/correct confirm ${tokenOf(preview, "correct")}`);
    assert.match(corrected, new RegExp(`^✅ Aktualisiert[^]*Noch mit dem alten Text geteilt[^]*\`/forget ${copy}\``));
    const current = /ID: ([0-9a-f-]{36})/.exec(corrected)[1];
    // The copy was made of the earlier version: it can only be retracted, and the preview offers nothing else.
    const second = await run(`/correct ${current} -> Router steht im Bad`);
    assert.match(second, new RegExp(`Noch mit dem alten Text geteilt[^]*\`/forget ${copy}\``));
    assert.doesNotMatch(second, new RegExp(`/correct ${copy}`));
    const forget = await run(`/forget ${current}`);
    assert.match(forget, new RegExp(`Noch geteilt und weiter abrufbar[^]*\`/forget ${copy}\``));
    assert.match(await run(`/forget confirm ${tokenOf(forget, "forget")}`), new RegExp(`^✅ Gelöscht[^]*\`/forget ${copy}\``));

    for (const line of ["/forget Router", "/correct Router -> weg"]) {
      const found = await run(line);
      assert.match(found, new RegExp(`In den geteilten Erinnerungen gefunden:[^]*Router steht im Keller[^]*${copy}`), line);
      assert.equal(tokenOf(found, /^\/(\w+)/.exec(line)[1]), undefined);
    }
    assert.match(await run("/forget Router", other), /kann nur der Agent ändern/);
    assert.match(await run(`/correct ${copy} -> Router weg`), new RegExp(`kein aktuelles Original mehr[^]*\`/forget ${copy}\``));
    assert.match(await confirmed(run, `/forget ${copy}`), new RegExp(`^✅ Gelöscht \\(archiviert\\)\\. ID: ${copy}$`));
    assert.doesNotMatch(await run("/forget Router"), /geteilt/);
  });

  it("N66-F-N1.7 the search of /correct offers only what the copy allows", async (t) => {
    const { run, baseDbPath } = await start(t);
    const copy = await share({ run, baseDbPath }, id(1));
    await confirmed(run, `/correct ${id(1)} -> Die Garage hat ein neues Tor`);
    const orphan = await run("/correct Router steht im Keller -> Router steht im Dach");
    assert.match(orphan, new RegExp(`In den geteilten Erinnerungen gefunden:[^]*das aktuelle Original fehlt: \`/forget ${copy}\``));
    assert.doesNotMatch(orphan, new RegExp(`/correct ${copy}`));
    assert.doesNotMatch(await run("/forget Router steht im Keller"), /Original fehlt/);
  });

  it("nothing is added without a copy, and a copy can be corrected while its original lives", async (t) => {
    const { run, baseDbPath } = await start(t);
    assert.doesNotMatch(await run(`/forget ${id(2)}`), /geteilt/);
    assert.equal(await confirmed(run, `/forget ${id(2)}`), `✅ Gelöscht (archiviert). ID: ${id(2)}`);
    const copy = await share({ run, baseDbPath }, id(1));
    assert.match(await confirmed(run, `/correct ${copy} -> Router steht im Dach`), /^✅ Aktualisiert/);
    assert.doesNotMatch(await run("/memory Router"), /Keller/);
  });

  it("copies that cannot be read never stop a deletion", async (t) => {
    const { run, baseDbPath, card } = await start(t);
    await share({ run, baseDbPath }, id(1));
    breakTables(join(baseDbPath, ".plur1bus-shared"));
    const reply = await confirmed(run, `/forget ${id(1)}`);
    assert.match(reply, /^✅ Gelöscht[^]*geteilte Kopie besteht, konnte ich gerade nicht prüfen/);
    assert.equal((await card(id(1))).status, "deleted");
    await confirmed(run, `/forget ${id(2)}`);
    assert.match(await run("/forget Router"), /^Nichts gefunden[^]*geteilten Erinnerungen konnte ich gerade nicht durchsuchen/);
  });

  it("a correction whose audit line is missing can still be repeated through the copy", async (t) => {
    const { run, baseDbPath, workspaceDir } = await start(t);
    const copy = await share({ run, baseDbPath }, id(1));
    await confirmed(run, `/correct ${id(1)} -> Router steht im Dach`);
    assert.match(await run(`/correct ${copy} -> Router steht im Dach`), /kein aktuelles Original mehr/);
    const root = join(homedir(), ".openclaw", "memory", "_archive");
    writeFileSync(join(workspaceDir, "blocked"), "x");
    assert.equal(mutationAudit(root, join(workspaceDir, "blocked"), { agentId: AGENT }, "telegram_correct", ["x"]).finish({ event: "memory.updated", memoryId: id(1), newId: id(9) }), false);
    assert.ok(existsSync(root));
    assert.ok(tokenOf(await run(`/correct ${copy} -> Router steht im Dach`), "correct"));
  });
});

describe("N66-F-7 /state on a store that cannot be used", () => {
  it("names a store that cannot be read, not an empty one", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t, { cards: [{ id: id(1), text: "Router steht im Keller", ...own }] });
    assert.match(await run("/state"), /🟢/);
    breakTables(join(baseDbPath, AGENT));
    // Opening and counting read other files than a search: the table itself has to be out of reach.
    for (const entry of readdirSync(join(baseDbPath, AGENT), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /[\\/]_versions[\\/]/.test(join(entry.parentPath, entry.name))) writeFileSync(join(entry.parentPath, entry.name), "x");
    }
    for (const line of ["/state", "/plur1bus state"]) {
      const reply = await run(line);
      assert.match(reply, /^🟡[^]*Der Gedächtnis-Speicher ist nicht lesbar/, line);
      assert.doesNotMatch(reply, /🟢/);
    }
    assert.match(await run("/state", { lang: "en" }), /The memory store cannot be read/);
  });

  it("an empty table is no issue", async (t) => {
    const { run } = await startCommandChat(t);
    assert.match(await run("/state"), /🟢[^]*0/);
  });

  it("names a running switch, also as /plur1bus state", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t, { cards: [{ id: id(1), text: "Router steht im Keller", ...own }] });
    const states = createMigrationStateStore({ stateRoot: baseDbPath });
    let record = await states.create({ id: "m1", state: "planned", planDigest: `sha256:${"a".repeat(64)}`, source: { generation: "g-a", versions: [] }, target: { generation: "g-c", fingerprintId: "f" } });
    for (const next of ["confirmed", "running", "validating", "ready_to_switch", "switching"]) record = await states.transition("m1", record.state, next, { expectedRevision: record.revision });
    for (const line of ["/state", "/plur1bus state"]) {
      const reply = await run(line);
      assert.match(reply, /^🟡[^]*Das Gedächtnis wird gerade umgestellt/, line);
      assert.doesNotMatch(reply, /nicht lesbar/, line);
    }
    assert.match(await run("/plur1bus doctor"), /migration_switching/);
  });
});

describe("N66-F-10 and F-11: answers instead of errors and fixed texts", () => {
  it("/speaker, /enable and /disable answer in the chat when they fail, without a path", async (t) => {
    const { run } = await startCommandChat(t);
    const foreign = { sessionKey: "agent:other:telegram:default:direct:7" };
    for (const [line, text] of [["/speaker list", /^❌ \/speaker fehlgeschlagen/], ["/enable semanticLens", /^❌ Umschalten fehlgeschlagen/], ["/disable semanticLens", /^❌ Umschalten fehlgeschlagen/]]) {
      assert.match(await run(line, foreign), text, line);
    }
    // The folder of the speaker database is a file.
    const cache = join(homedir(), ".openclaw", "cache");
    assert.equal(existsSync(cache), false);
    mkdirSync(join(homedir(), ".openclaw"), { recursive: true });
    writeFileSync(cache, "x");
    t.after(() => rmSync(cache, { force: true }));
    const reply = await run("/speaker list");
    assert.match(reply, /^❌ \/speaker fehlgeschlagen/);
    assert.doesNotMatch(reply, /cache/);
  });

  it("/plur1bus embeddings counts the open entries", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t);
    assert.match(await run("/plur1bus embeddings"), /"pending": 0,\s*"deferred": 0/);
    const { createNeoStore } = await import("../lib/neo-arch.js");
    const store = createNeoStore(join(baseDbPath, "_neo"), AGENT);
    store.appendEmbeddingQueue([{ id: "c1", text: "eins", contentType: "candidate" }, { id: "c2", text: "zwei", contentType: "candidate" }]);
    const reply = await run("/plur1bus embeddings");
    assert.match(reply, /"pending": 2,\s*"deferred": 0/);
    assert.doesNotMatch(reply, /queued/);
  });
});
