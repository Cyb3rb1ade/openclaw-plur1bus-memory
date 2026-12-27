import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";

import * as lance from "@lancedb/lancedb";
import { groupSpeakerFields } from "../lib/group-speaker-context.js";
import { buildLexicalFtsIndex } from "../lib/recall-lexical-arm.js";
import { createSnapshot } from "../lib/snapshot/store-snapshot.js";
import { runCli } from "../scripts/group-speaker-backfill.mjs";
import { acquireMemoryBackfillDeployLock } from "../scripts/lib/memory-backfill.mjs";
import { makeTempDir } from "./helpers/temp-dir.js";

const flockAvailable = process.platform !== "win32" && spawnSync("flock", ["--version"], { stdio: "ignore" }).status === 0;
if (!flockAvailable) {
  // Isolated fixtures can exercise the write path using the caller-lock declaration.
  process.env.PLUR1BUS_DEPLOY_LOCK_HELD = "1";
}

const TIME = 1_800_000_000_000;
const GROUP_KEY = "agent:main:telegram:group:-42:topic:7";
const OTHER_GROUP = "agent:main:telegram:group:-43:topic:7";
const STOPPED = () => ({ running: false, systemd: "inactive", unreadable: 0 });
const PLUGIN_ID = "memory-lancedb-namespaced";
const HEADER = "Ada in „Build team“: ";

function row(text, extra = {}) {
  return {
    id: randomUUID(), origin: "group", sourceMessageRole: "user", sourceTurnId: randomUUID(),
    sessionKey: "", createdAt: BigInt(TIME + 25_000), sourceTimestamp: BigInt(TIME + 25_000),
    text, summary: "A synthetic summary", vector: [0, 1], embeddingTextMode: "raw", chunkGroupId: "",
    ...groupSpeakerFields(), status: "active", expiresAt: 0n, validFrom: 1_700_000_000_000n, validUntil: 1_750_000_000_000n,
    sentinel: "retained", sentinelList: [9007199254740993n, null, -9007199254740995n], ...extra,
  };
}

function event(content, opts = {}) {
  const {
    senderId = "42", senderName = "Ada", sessionKey = GROUP_KEY, at = TIME, seq = 1,
    metadata = true, compressed = false, role = "user", chatType = "group",
    replyToId = "123", threadId = 7, session = "synthetic-session", groupTitle = "Build team",
    conversationId = "-42",
  } = opts;
  const message = { role, content };
  if (metadata === "sender-only") {
    message.__openclaw = { senderId, senderName, senderUsername: opts.senderUsername };
  } else if (metadata) {
    message.__openclaw = {
      senderId, senderName, senderIdentity: { senderKind: "human" },
      requesterOrigin: { chatType, sessionKey, conversationId, groupChannel: groupTitle, messageThreadId: threadId },
      transport: { channel: "telegram", replyToId },
    };
  }
  const json = JSON.stringify({ type: "message", id: randomUUID(), parentId: randomUUID(), message });
  return [session, seq, at, compressed ? null : json,
    compressed ? zstdCompressSync(Buffer.from(json)) : null, Buffer.byteLength(json), role];
}

async function setup(rows, events, pluginConfig = {}, { withIndex = false, conversations, agents = { list: [{ id: "main", identity: { name: "Pilot" } }] } } = {}) {
  const home = makeTempDir("group-speaker-backfill-");
  const base = join(home, "memory", "lancedb-namespaced");
  const agentDir = join(base, "main");
  const transcriptDir = join(home, "agents", "main", "agent");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(join(home, "openclaw.json"), JSON.stringify({
    agents,
    plugins: { entries: { [PLUGIN_ID]: { config: pluginConfig } } },
  }));
  const db = await lance.connect(agentDir);
  const table = await db.createTable("memories", rows);
  if (withIndex) await buildLexicalFtsIndex(table, { Index: lance.Index });
  await table.close();
  await db.close();
  const transcriptPath = join(transcriptDir, "openclaw-agent.sqlite");
  const transcript = new DatabaseSync(transcriptPath);
  try {
    transcript.exec(`CREATE TABLE transcript_events (
      session_id TEXT, seq INT, created_at INT, event_json TEXT, event_zstd BLOB, event_utf8_bytes INT, message_role TEXT
    )`);
    const insert = transcript.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const data of events) insert.run(...data);
    if (conversations) {
      transcript.exec(`CREATE TABLE conversations (
        conversation_id TEXT PRIMARY KEY, channel TEXT, kind TEXT, peer_id TEXT, thread_id TEXT, label TEXT
      );
      CREATE TABLE session_conversations (session_id TEXT, conversation_id TEXT, role TEXT);
      CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT);`);
      const addConversation = transcript.prepare("INSERT OR IGNORE INTO conversations VALUES (?, 'telegram', ?, ?, ?, 'telegram:g-technical-slug')");
      const link = transcript.prepare("INSERT INTO session_conversations VALUES (?, ?, ?)");
      const addSession = transcript.prepare("INSERT OR IGNORE INTO session_windows VALUES (?, ?)");
      for (const [session, id, kind, peer, thread, role = "primary", key = ""] of conversations) {
        addConversation.run(id, kind, peer, thread);
        link.run(session, id, role);
        addSession.run(session, key);
      }
    }
  } finally {
    transcript.close();
  }
  return { home, base, agentDir, transcriptPath, audit: join(home, "memory", ".adaptive-learning") };
}

async function cli(fixture, flags = [], runtime = {}) {
  let out = "", error = "";
  const code = await runCli(["--openclaw-home", fixture.home, "--agent", "main", "--json", ...flags], {
    stdout: { write: (line) => { out += line; } },
    stderr: { write: (line) => { error += line; } },
    checkGateway: STOPPED,
    createEmbedder: async () => { assert.fail("unexpected embedder initialization"); },
    ...runtime,
  });
  return { code, out, error, result: out ? JSON.parse(out).agents[0] : null };
}

function fileHashes(root) {
  function walk(dir) {
    return readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? [[relative(root, path)], ...walk(path)]
          : [[relative(root, path), createHash("sha256").update(readFileSync(path)).digest("hex")]];
      });
  }
  return walk(root);
}

async function storedRows(fixture) {
  const db = await lance.connect(fixture.agentDir);
  try {
    const table = await db.openTable("memories");
    try {
      return (await table.query().toArray()).map((entry) => ({
        ...entry, vector: Array.from(entry.vector), sentinelList: Array.from(entry.sentinelList),
      }));
    } finally {
      await table.close();
    }
  } finally {
    await db.close();
  }
}

async function snapshot(fixture) {
  return (await createSnapshot({ stateDir: fixture.home, baseDbPath: fixture.base })).dir;
}

test("dry run classifies exact, zstd block, missing, conflicting, stale and session-mismatched evidence", async () => {
  const unique = row("A unique message: the microscope is in the north cabinet.");
  const compressed = row("The compressed block contains this complete sentence.");
  const ambiguous = row("This sentence appears in two messages from different users.");
  const noSender = row("This old message has no sender metadata at all.");
  const outside = row("An older sentence about the calibration certificate.");
  const future = row("This event happened after the memory was written.");
  const noEvent = row("A sentence absent from any transcript event.");
  const wrongSession = row("This sentence occurs in a different group.", { sessionKey: GROUP_KEY });
  const consistent = row("This sentence occurs twice under the same speaker and topic.");
  const differentTopic = row("This sentence occurs twice in the same group under different topics.");
  const unsupported = row("Unsupported role with a verbatim transcript match.", { sourceMessageRole: "" });
  const direct = row("Direct memory with a verbatim transcript match.", { origin: "dm" });
  const already = row("Ada in „Build team“: Already complete.", { speakerId: "42", speakerName: "Ada", groupTitle: "Build team" });
  const f = await setup([unique, compressed, ambiguous, noSender, outside, future, noEvent, wrongSession,
    consistent, differentTopic, unsupported, direct, already], [
    event(unique.text.replace("north cabinet", "north\n\t cabinet"), { seq: 1 }),
    event([{ type: "text", text: "A separate block that is never selected." },
      { type: "text", text: "<!-- media-output-id: ab-123 -->\n" + compressed.text }], { seq: 2, compressed: true }),
    event(ambiguous.text, { seq: 3 }),
    event(ambiguous.text, { seq: 4, senderId: "99", senderName: "Grace" }),
    event(noSender.text, { seq: 5, metadata: false }),
    event(outside.text, { seq: 6, at: TIME - 20 * 60_000 }),
    event(future.text, { seq: 7, at: TIME + 26_000 }),
    event(wrongSession.text, { seq: 8, sessionKey: OTHER_GROUP }),
    event(consistent.text, { seq: 9, replyToId: "123" }),
    event(consistent.text, { seq: 10, replyToId: "456" }),
    event(differentTopic.text, { seq: 11 }),
    event(differentTopic.text, { seq: 12, sessionKey: GROUP_KEY.replace(":7", ":8"), threadId: 8 }),
    event(unsupported.text, { seq: 13 }),
    event(direct.text, { seq: 14, chatType: "direct" }),
  ]);
  const before = fileHashes(f.home);
  const { code, result, out, error } = await cli(f);
  assert.equal(code, 0, error);
  assert.deepEqual(fileHashes(f.home), before);
  assert.equal(result.rows, 13);
  assert.equal(result.selected, 3);
  assert.deepEqual(result.counts.user, {
    total: 11, eligible: { byEvent: 3, bySession: 0 }, alreadyAttributed: 1, ambiguous: 2, noEvent: 2,
    noSender: 1, noSenderName: 0, noGroupEvidence: 0, outsideWindow: 2, chunkBlocked: 0, invalidId: 0, unsupportedRole: 0,
    ambiguousUnresolved: 0, tooShort: 0, inactive: 0,
  });
  assert.equal(result.counts.missing.unsupportedRole, 1);
  assert.deepEqual(result.transcript, { events: 14, compressed: 1, group: 12, withSender: 12, unreadable: 0,
    missing: false, sessionConversations: "unavailable", readMode: "immutable" });
  assert.deepEqual(result.examples.eligible.find(({ id }) => id === compressed.id),
    { id: compressed.id, event: { session: "synthetic-session", seq: 2 }, header: HEADER });
  assert.ok(!out.includes(compressed.text));
  assert.ok(!out.includes(unique.text));
  const widened = await cli(f, ["--window-minutes", "21"]);
  assert.equal(widened.code, 0, widened.error);
  assert.equal(widened.result.counts.user.outsideWindow, 1);
});

test("an attributed row whose text matches only events without sender data does not end the run", async () => {
  const sourceTurnId = randomUUID();
  const attributed = { sourceTurnId, speakerId: "42", speakerName: "Ada", groupTitle: "Build team", threadId: "7" };
  const already = row(HEADER + "A repeated sentence, now only in an old session.", attributed);
  const reply = row("The reply of that turn.", { sourceTurnId, sourceMessageRole: "assistant" });
  const open = row("Another message with its sender in the transcript.");
  for (const at of [TIME, TIME - 30 * 24 * 60 * 60_000]) {
    const f = await setup([already, reply, open], [
      event("A repeated sentence, now only in an old session.", { seq: 1, metadata: false, at }),
      event(open.text, { seq: 2 }),
    ]);
    const { code, result, error } = await cli(f);
    assert.equal(code, 0, error);
    assert.equal(result.selected, 1);
    assert.equal(result.counts.user.alreadyAttributed, 1);
    assert.equal(result.counts.assistant.noTurnPartner, 1);
  }
});

test("oversized captures need a unique literal anchor of at least 40 characters", async () => {
  const anchor = "Calibrate the meter using the reference voltage";
  const single = row(`${anchor} and record the result.`);
  const ambiguous = row("The detector in the second cabinet has a serial number recorded on the card.");
  const short = row("Short phrase under forty chars");
  const f = await setup([single, ambiguous, short], [
    event("Long source ".repeat(20) + anchor + ", then switch it off.", { seq: 1 }),
    event("Original source ".repeat(20) + ambiguous.text + " continued.", { seq: 2 }),
    event("Another source ".repeat(20) + ambiguous.text + " continued.", { seq: 3 }),
    event(short.text + " Long source".repeat(20), { seq: 4 }),
  ], { captureMaxChars: 100 });
  const { code, error, result } = await cli(f);
  assert.equal(code, 0, error);
  assert.deepEqual(result.examples.eligible.map(({ id }) => id), [single.id]);
  assert.deepEqual(result.examples.ambiguous.map(({ id }) => id), [ambiguous.id]);
  assert.deepEqual(result.examples.tooShort.map(({ id }) => id), [short.id]);
});

test("short text must match the entire message, including across text blocks", async () => {
  const partial = row("Ja genau, das passt so.");
  const block = row("Dieser Abschnitt ist zu kurz.");
  const exact = row("Das ist die ganze Nachricht.");
  const tiny = row("Stimmt.");
  const boundary = row("0123456789012345678901234567890123456789");
  const f = await setup([partial, block, exact, tiny, boundary], [
    event(partial.text + " Danke!", { seq: 1, senderId: "99", senderName: "Grace" }),
    event([{ type: "text", text: block.text }, { type: "text", text: "Noch mehr." }], { seq: 2 }),
    event([{ type: "text", text: "Das ist die" }, { type: "text", text: "ganze\tNachricht." }], { seq: 3 }),
    event(tiny.text, { seq: 4 }),
    event(boundary.text + " More text.", { seq: 5 }),
  ]);
  const { code, error, result } = await cli(f);
  assert.equal(code, 0, error);
  assert.deepEqual(new Set(result.examples.eligible.map(({ id }) => id)), new Set([exact.id, tiny.id, boundary.id]));
  assert.deepEqual(new Set(result.examples.tooShort.map(({ id }) => id)), new Set([partial.id, block.id]));
});

test("matching competitors veto a speaker within the extended bounds", async () => {
  const before = row("This sample was also described by another named speaker.");
  const after = row("This sample was also described just after the memory was written.");
  const senderless = row("Ja genau, das passt so.");
  const nameless = row("A speaker whose name is unavailable also describes this sample.");
  const noRoute = row("This sample is also mentioned without the required group evidence.", { sessionKey: GROUP_KEY });
  const same = row("The very same speaker also mentioned this particular sample before.");
  const outside = row("This older competing message is just beyond the default lookback.");
  const tooLate = row("This future competing message is just beyond the default lookahead.");
  const rows = [before, after, senderless, nameless, noRoute, same, outside, tooLate];
  const f = await setup(rows, [
    ...rows.map(({ text }, i) => event(text, { seq: i + 1 })),
    event(before.text, { seq: 20, at: TIME + 25_000 - 24 * 60 * 60_000, senderId: "99", senderName: "Grace" }),
    event(after.text, { seq: 21, at: TIME + 25_000 + 20 * 60_000, senderId: "99", senderName: "Grace" }),
    event(senderless.text, { seq: 22, senderId: "" }),
    event(nameless.text, { seq: 23, senderName: "" }),
    event(noRoute.text, { seq: 24, metadata: "sender-only" }),
    event(same.text, { seq: 25, at: TIME - 60 * 60_000 }),
    event(outside.text, { seq: 26, at: TIME + 24_999 - 24 * 60 * 60_000, senderId: "99", senderName: "Grace" }),
    event(tooLate.text, { seq: 27, at: TIME + 25_001 + 20 * 60_000, senderId: "99", senderName: "Grace" }),
  ]);
  const result = await cli(f);
  assert.equal(result.code, 0, result.error);
  assert.equal(result.result.counts.user.ambiguousUnresolved, 5);
  assert.deepEqual(new Set(result.result.examples.ambiguousUnresolved.map(({ id }) => id)),
    new Set([before.id, after.id, senderless.id, nameless.id, noRoute.id]));
  assert.deepEqual(new Set(result.result.examples.eligible.map(({ id }) => id)), new Set([same.id, outside.id, tooLate.id]));
  const narrowed = await cli(f, ["--ambiguity-before-minutes", "60", "--ambiguity-after-minutes", "0"]);
  assert.equal(narrowed.code, 0, narrowed.error);
  assert.equal(narrowed.result.counts.user.ambiguousUnresolved, 3);
  assert.equal(narrowed.result.selected, 5);
});

test("inactive group rows do not supply turn evidence or reach the embedder", async () => {
  const active = row("A live memory with an explicit expiry far in the future.", { expiresAt: 8_000_000_000_000n });
  const legacy = row("A live memory with the legacy empty status field.", { status: "" });
  const inactive = [
    row("An archived memory with a uniquely matching transcript.", { status: "archived" }),
    row("A deleted memory with a uniquely matching transcript.", { status: "deleted" }),
    row("A superseded memory with a uniquely matching transcript.", { status: "superseded" }),
    row("An expired memory with a uniquely matching transcript.", { expiresAt: 1n }),
  ];
  const reply = row("A reply whose only turn partner has been archived.", {
    sourceMessageRole: "assistant", sourceTurnId: inactive[0].sourceTurnId,
  });
  const users = [active, legacy, ...inactive];
  const embeddingModel = "fixture-embedding-model";
  const f = await setup([...users, reply], users.map(({ text }, i) => event(text, { seq: i + 1 })),
    { embedding: { model: embeddingModel } });
  const dryRun = await cli(f);
  assert.equal(dryRun.code, 0, dryRun.error);
  assert.equal(dryRun.result.embeddingModel, embeddingModel);
  assert.equal(dryRun.result.embeddingIdentityPresent, false);
  assert.equal(dryRun.result.counts.user.inactive, 4);
  assert.equal(dryRun.result.counts.assistant.noTurnPartner, 1);
  const embedded = [];
  const applied = await cli(f, ["--apply", "--snapshot", await snapshot(f)], {
    createEmbedder: async () => ({
      dimensions: 2,
      embedBatch: async (texts) => {
        embedded.push(...texts);
        return texts.map(() => [1, 0]);
      },
    }),
  });
  assert.equal(applied.code, 0, applied.error);
  assert.equal(applied.result.written, 2);
  assert.deepEqual(new Set(embedded), new Set([HEADER + active.text, HEADER + legacy.text]));
  const audit = readFileSync(applied.result.auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(audit.map((entry) => entry.embeddingModel), [embeddingModel, embeddingModel]);
  const stored = new Map((await storedRows(f)).map((r) => [r.id, r]));
  for (const original of [...inactive, reply]) assert.deepEqual(stored.get(original.id), original);
});

test("event and session routes find titles using the same chat ID casing", async () => {
  const modern = row("The modern route has a mixed-case chat identifier.");
  const legacy = row("The legacy route has the same mixed-case chat identifier.");
  const f = await setup([modern, legacy], [
    event(modern.text, { sessionKey: "agent:main:telegram:group:BuildRoom:topic:7", conversationId: "BUILDRoom" }),
    event(legacy.text, { metadata: "sender-only", session: "proved" }),
  ], {}, { conversations: [["proved", "group-42", "group", "buildROOM:topic:7", "7"]] });
  const result = await cli(f);
  assert.equal(result.code, 0, result.error);
  assert.deepEqual(result.result.counts.user.eligible, { byEvent: 1, bySession: 1 });
  assert.deepEqual(result.result.examples.eligible.map(({ header }) => header), [HEADER, HEADER]);
});

test("session evidence requires a primary group and no competing group or direct chat", async () => {
  const proved = row("The old message was sent to the build team.", { sessionKey: GROUP_KEY });
  const handle = row("An older message uses a handle and has no title.");
  const multi = row("The session is related to a second distinct group.");
  const direct = row("The session also has a related direct conversation.");
  const related = row("The group has only a related conversation link.");
  const nameless = row("This sender has an ID and no name or username.");
  const provedByEvent = row("A modern message was sent before the group changed its title.");
  const outsideSession = row("The row has a different exact session key.", { sessionKey: OTHER_GROUP });
  const reply = row("The assistant replied to the proved group message.", {
    sourceMessageRole: "assistant", sourceTurnId: proved.sourceTurnId, sessionKey: GROUP_KEY,
  });
  const orphan = row("The assistant replied in an unproved conversation.", {
    sourceMessageRole: "assistant", sourceTurnId: multi.sourceTurnId,
  });
  const f = await setup([proved, handle, multi, direct, related, nameless, provedByEvent, outsideSession, reply, orphan], [
    event(proved.text, { metadata: "sender-only", session: "proved" }),
    event(handle.text, { metadata: "sender-only", session: "untitled", senderName: "", senderUsername: "builder" }),
    event(multi.text, { metadata: "sender-only", session: "multi" }),
    event(direct.text, { metadata: "sender-only", session: "direct" }),
    event(related.text, { metadata: "sender-only", session: "related" }),
    event(nameless.text, { metadata: "sender-only", session: "proved", seq: 2, senderName: "" }),
    event(outsideSession.text, { metadata: "sender-only", session: "proved", seq: 3 }),
    event(provedByEvent.text, { session: "modern", groupTitle: "Old build team" }),
    event("The title of this chat after it was renamed.", { session: "another-topic", at: TIME + 40_000,
      conversationId: "-42", groupTitle: "New build team", role: "assistant", compressed: true }),
    event("The old title of this chat before the rename.", { session: "another-topic", at: TIME + 30_000,
      seq: 2, conversationId: "-42", groupTitle: "Old build team" }),
    event("An unrelated chat has a much newer title.", { session: "unrelated", at: TIME + 50_000,
      conversationId: "-99", groupTitle: "Other group" }),
  ], {}, { conversations: [
    ["proved", "group-42", "group", "-42:topic:7", "7", "primary", GROUP_KEY],
    ["proved", "group-42", "group", "-42:topic:7", "7", "related", GROUP_KEY],
    ["untitled", "group-43", "group", "-43:topic:8", null],
    ["multi", "group-42", "group", "-42:topic:7", "7"],
    ["multi", "group-43", "group", "-43:topic:8", null, "related"],
    ["direct", "group-42", "group", "-42:topic:7", "7"],
    ["direct", "direct-50", "direct", "50", null, "participant"],
    ["related", "group-42", "group", "-42:topic:7", "7", "related"],
  // N56-A-16: newer hosts keep the agents in `entries`.
  ], agents: { entries: { main: { identity: { name: "Pilot" } } } } });
  const { code, error, result } = await cli(f);
  assert.equal(code, 0, error);
  assert.equal(result.transcript.sessionConversations, "available");
  assert.deepEqual(result.counts.user.eligible, { byEvent: 1, bySession: 2 });
  assert.equal(result.counts.user.noGroupEvidence, 3);
  assert.equal(result.counts.user.noEvent, 1);
  assert.equal(result.counts.user.noSender, 0);
  assert.equal(result.counts.user.noSenderName, 1);
  assert.deepEqual(result.counts.assistant.eligible, { byEvent: 0, bySession: 1 });
  assert.equal(result.counts.assistant.noTurnPartner, 1);
  const headers = new Map(result.examples.eligible.map(({ id, header }) => [id, header]));
  assert.equal(headers.get(proved.id), "Ada in „New build team“: ");
  assert.equal(headers.get(provedByEvent.id), "Ada in „New build team“: ");
  assert.equal(headers.get(handle.id), "„builder“: ");
  assert.equal(headers.get(reply.id), "Pilot in „New build team“: ");

  const applied = await cli(f, ["--apply", "--snapshot", await snapshot(f)], {
    createEmbedder: async () => ({ dimensions: 2, embedBatch: async (texts) => texts.map(() => [1, 0]) }),
  });
  assert.equal(applied.code, 0, applied.error);
  assert.equal(applied.result.written, 4);
  const stored = new Map((await storedRows(f)).map((r) => [r.id, r]));
  assert.equal(stored.get(proved.id).threadId, "7");
  assert.equal(stored.get(handle.id).threadId, "8");
  assert.equal(stored.get(handle.id).groupTitle, "");
  assert.equal(stored.get(reply.id).threadId, "7");
  assert.equal(stored.get(reply.id).speakerId, "main");
  assert.equal(stored.get(reply.id).speakerName, "Pilot");
  const audit = readFileSync(applied.result.auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(audit.find(({ id }) => id === reply.id).method, "bySession");
  for (const original of [multi, direct, related, nameless, outsideSession, orphan]) {
    assert.deepEqual(stored.get(original.id), original);
  }
});

test("without conversation tables, only event-level group evidence is eligible", async () => {
  const legacy = row("The old event contains an ID and an available name.");
  const modern = row("The new event also contains proof of the group.");
  const f = await setup([legacy, modern], [event(legacy.text, { metadata: "sender-only" }), event(modern.text, { seq: 2 })]);
  const { code, error, result } = await cli(f);
  assert.equal(code, 0, error);
  assert.equal(result.transcript.sessionConversations, "unavailable");
  assert.deepEqual(result.counts.user.eligible, { byEvent: 1, bySession: 0 });
  assert.equal(result.counts.user.noGroupEvidence, 1);
  assert.equal(result.counts.user.noSender, 0);
  assert.equal(result.examples.eligible[0].header, HEADER);
});

test("dry run and apply read committed WAL data through a temporary snapshot", async (t) => {
  const tempKey = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const previous = process.env[tempKey];
  process.env[tempKey] = makeTempDir("group-speaker-wal-");
  t.after(() => {
    if (previous === undefined) delete process.env[tempKey];
    else process.env[tempKey] = previous;
  });
  const memory = row("A synthetic transcript whose most recent change is in WAL.");
  const f = await setup([memory], []);
  const writer = new DatabaseSync(f.transcriptPath);
  try {
    writer.exec("PRAGMA journal_mode = WAL;");
    const insert = writer.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?, ?, ?)");
    insert.run(...event(memory.text, { seq: 2 }));
    writer.exec("BEGIN;");
    insert.run(...event(memory.text, { seq: 3, senderId: "99", senderName: "Uncommitted" }));
    assert.ok(statSync(f.transcriptPath + "-wal").size > 32);
    const transcriptDir = dirname(f.transcriptPath);
    const transcriptState = () => {
      if (process.platform !== "win32") return fileHashes(transcriptDir);
      // SQLite locks parts of the SHM file on Windows. Compare DB/WAL
      // metadata and sidecar presence without reading the open files.
      return readdirSync(transcriptDir).sort().map((name) => {
        const { size, mtimeNs } = statSync(join(transcriptDir, name), { bigint: true });
        return name.endsWith("-shm") ? [name] : [name, size, mtimeNs];
      });
    };
    const before = fileHashes(f.base);
    const transcriptBefore = transcriptState();
    const temps = () => readdirSync(tmpdir()).filter((name) => name.startsWith("group-speaker-transcript-")).sort();
    const beforeTemps = temps();
    const dryRun = await cli(f);
    assert.equal(dryRun.code, 0, dryRun.error);
    assert.equal(dryRun.result.transcript.readMode, "wal-backup");
    assert.equal(dryRun.result.transcript.events, 1);
    assert.deepEqual(dryRun.result.examples.eligible[0].event, { session: "synthetic-session", seq: 2 });
    assert.deepEqual(fileHashes(f.base), before);
    assert.deepEqual(transcriptState(), transcriptBefore);
    assert.deepEqual(temps(), beforeTemps);
    const applied = await cli(f, ["--apply", "--snapshot", await snapshot(f)], {
      createEmbedder: async () => ({ dimensions: 2, embedBatch: async () => [[1, 0]] }),
    });
    assert.equal(applied.code, 0, applied.error);
    assert.equal(applied.result.written, 1);
    assert.equal(applied.result.transcript.readMode, "wal-backup");
    assert.deepEqual(transcriptState(), transcriptBefore);
    assert.deepEqual(temps(), beforeTemps);

    writer.exec("ROLLBACK; DROP TABLE transcript_events;");
    const brokenSource = transcriptState();
    const failed = await cli(f);
    assert.equal(failed.code, 1);
    assert.match(failed.error, /ERR_SQLITE_ERROR/);
    assert.deepEqual(transcriptState(), brokenSource);
    assert.deepEqual(temps(), beforeTemps);
  } finally {
    writer.close();
  }
});

test("a locked WAL transcript reports how to retry and removes the snapshot directory",
  { skip: process.platform !== "win32" ? "exclusive file locks on an open SQLite database exist only on Windows" : false }, async () => {
    const memory = row("A synthetic transcript with an exclusive SQLite lock.");
    const f = await setup([memory], []);
    const writer = new DatabaseSync(f.transcriptPath);
    try {
      writer.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL;");
      writer.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(...event(memory.text));
      assert.ok(statSync(f.transcriptPath + "-wal").size > 32);
      const temps = () => readdirSync(tmpdir()).filter((name) => name.startsWith("group-speaker-transcript-")).sort();
      const beforeTemps = temps();
      const result = await cli(f);
      assert.equal(result.code, 1, result.out);
      assert.match(result.error, /Transkript ist gesperrt.*Gateway stoppen oder Transkript checkpointen/);
      assert.deepEqual(temps(), beforeTemps);
    } finally {
      writer.close();
    }
  });

test("apply is guarded, writes whole chunks and leaves roles, history and audit intact on retry", async () => {
  const turn = randomUUID();
  const chunkGroupId = randomUUID();
  const parts = [
    row("User: The first chunk describes a synthetic device.", { sourceTurnId: turn, chunkGroupId, createdAt: BigInt(TIME + 1000) }),
    row("The second chunk describes the output from that device.", { sourceTurnId: turn, chunkGroupId, createdAt: BigInt(TIME + 1000) }),
  ];
  const reply = row("That device has a documented fixture serial.", { sourceTurnId: turn, sourceMessageRole: "assistant" });
  const unsupported = row("A row without a role, left alone.", { sourceTurnId: turn, sourceMessageRole: "" });
  const orphan = row("An assistant message without a proved turn.", { sourceMessageRole: "assistant" });
  const blocked = [
    row("The first half of a separate chunk group.", { chunkGroupId: "blocked", sourceTurnId: "untouched" }),
    row("The second half cannot be found in the transcript.", { chunkGroupId: "blocked", sourceTurnId: "untouched" }),
  ];
  const f = await setup([...parts, reply, unsupported, orphan, ...blocked], [
    event(parts.map((part) => part.text).join("\n\n"), { seq: 1 }),
    event(blocked[0].text, { seq: 2 }),
    event(reply.text, { seq: 3, role: "assistant" }),
  ], { embedding: { cleanText: { enabled: true, stripSpeaker: true } } }, { withIndex: true });

  const unchanged = fileHashes(f.home);
  const missing = await cli(f, ["--apply"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.error, /--apply requires --snapshot/);
  const running = await cli(f, ["--apply", "--snapshot", join(f.home, "invented-snapshot")], {
    checkGateway: () => ({ ...STOPPED(), running: true }),
  });
  assert.notEqual(running.code, 0);
  assert.match(running.error, /gateway/);
  const unknown = await cli(f, ["--apply", "--snapshot", join(f.home, "invented-snapshot")], {
    checkGateway: () => ({ ...STOPPED(), unreadable: 1 }),
  });
  assert.match(unknown.error, /cannot be proved stopped/);
  assert.deepEqual(fileHashes(f.home), unchanged);

  const firstSnapshot = await snapshot(f);
  const limited = await cli(f, ["--limit", "1"]);
  assert.equal(limited.code, 0, limited.error);
  assert.deepEqual(limited.result.counts.user.eligible, { byEvent: 2, bySession: 0 });
  assert.deepEqual(limited.result.counts.assistant.eligible, { byEvent: 1, bySession: 0 });
  assert.equal(limited.result.counts.assistant.noTurnPartner, 1);
  assert.equal(limited.result.counts.user.chunkBlocked, 1);
  assert.equal(limited.result.selected, 1);
  const embedded = [];
  const createEmbedder = async () => ({
    dimensions: 2,
    embedBatch: async (texts) => {
      embedded.push(...texts);
      return texts.map(() => [1, 0]);
    },
  });
  const fail = await cli(f, ["--apply", "--snapshot", firstSnapshot], {
    createEmbedder: async () => ({ dimensions: 2, embedBatch: async () => [[1, 0]] }),
  });
  assert.notEqual(fail.code, 0);
  assert.match(fail.error, /incomplete batch/);
  assert.deepEqual((await storedRows(f)).find((r) => r.id === parts[0].id), parts[0]);
  const applied = await cli(f, ["--apply", "--snapshot", firstSnapshot], { createEmbedder });
  assert.equal(applied.code, 0, applied.error);
  assert.equal(applied.result.written, 3);
  assert.equal(applied.result.ftsIndex, "text_idx");
  assert.deepEqual(applied.result.queryCheck, { ftsLimits: [30, 100], vector: true });
  assert.ok(embedded.includes("Ada in „Build team“: The first chunk describes a synthetic device."));
  const stored = new Map((await storedRows(f)).map((r) => [r.id, r]));
  for (const part of parts) {
    assert.deepEqual(stored.get(part.id), {
      ...part, text: HEADER + part.text, summary: HEADER + part.summary,
      speakerId: "42", speakerName: "Ada", speakerKind: "human", groupTitle: "Build team", replyToId: "123",
      threadId: "7", embeddingTextMode: "clean-v2-group-nospeaker", vector: [1, 0],
    });
  }
  assert.deepEqual(stored.get(reply.id), {
    ...reply, text: "Pilot in „Build team“: " + reply.text, summary: "Pilot in „Build team“: " + reply.summary,
    speakerId: "main", speakerName: "Pilot", speakerKind: "bot", groupTitle: "Build team",
    threadId: "7", embeddingTextMode: "clean-v2-group-nospeaker", vector: [1, 0],
  });
  for (const original of [unsupported, orphan, ...blocked]) assert.deepEqual(stored.get(original.id), original);
  const log = readFileSync(applied.result.auditPath, "utf8");
  const entries = log.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(entries.length, 3);
  const first = entries.find(({ id }) => id === parts[0].id);
  assert.equal(first.header, HEADER);
  assert.deepEqual(first.event, { session: "synthetic-session", seq: 1 });
  assert.equal(first.speakerIdHash, createHash("sha256").update("42").digest("hex"));
  assert.match(first.textHashBefore, /^[a-f0-9]{64}$/);
  assert.notEqual(first.textHashBefore, first.textHashAfter);
  assert.ok(!log.includes(parts[0].text));
  assert.ok(!log.includes(reply.text));

  const reopened = await lance.connect(f.agentDir);
  try {
    const table = await reopened.openTable("memories");
    try {
      const results = await table.query().fullTextSearch("Pilot").toArray();
      assert.deepEqual(results.map(({ id }) => id), [reply.id]);
    } finally {
      await table.close();
    }
  } finally {
    await reopened.close();
  }
  const stale = await cli(f, ["--apply", "--snapshot", firstSnapshot]);
  assert.notEqual(stale.code, 0);
  assert.match(stale.error, /snapshot differs/);
  const newSnapshot = await snapshot(f);
  const beforeRetry = fileHashes(f.home);
  const idempotent = await cli(f, ["--apply", "--snapshot", newSnapshot]);
  assert.equal(idempotent.code, 0, idempotent.error);
  assert.equal(idempotent.result.written, 0);
  assert.equal(idempotent.result.counts.user.alreadyAttributed, 2);
  assert.equal(idempotent.result.counts.assistant.alreadyAttributed, 1);
  assert.deepEqual(fileHashes(f.home), beforeRetry);
});

test("resumes the pending audit and creates the missing FTS index after an interrupted commit", async () => {
  const memory = row("The instrument on this test bench has a synthetic serial number.");
  const f = await setup([memory], [event(memory.text)], { embedding: { cleanText: { enabled: false } } });
  let checksAfterAudit = 0;
  const interrupted = await cli(f, ["--apply", "--snapshot", await snapshot(f)], {
    createEmbedder: async () => ({ dimensions: 2, embedBatch: async () => [[1, 0]] }),
    checkGateway: () => {
      try {
        if (readdirSync(f.audit).some((name) => name.endsWith(".pending.jsonl"))) checksAfterAudit++;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      return { ...STOPPED(), running: checksAfterAudit >= 2 };
    },
  });
  assert.notEqual(interrupted.code, 0);
  assert.match(interrupted.error, /gateway/);
  const [committed] = await storedRows(f);
  assert.equal(committed.text, HEADER + memory.text);
  assert.equal(committed.embeddingTextMode, "raw-group");
  assert.equal(readdirSync(f.audit).filter((name) => name.endsWith(".pending.jsonl")).length, 1);
  const resumed = await cli(f, ["--apply", "--snapshot", await snapshot(f)]);
  assert.equal(resumed.code, 0, resumed.error);
  assert.equal(resumed.result.written, 0);
  assert.equal(resumed.result.ftsIndex, "text_idx");
  assert.deepEqual(resumed.result.queryCheck, { ftsLimits: [30, 100], vector: true });
  assert.match(resumed.result.recoveredAudit, /\.jsonl$/);
  assert.ok(readdirSync(f.audit).every((name) => !name.endsWith(".pending.jsonl")));
  assert.deepEqual(await storedRows(f), [committed]);
});

test("a failed or terminated query worker rejects apply and leaves the pending audit", async () => {
  const memory = row("The instrument on this test bench has a synthetic serial number.");
  const f = await setup([memory], [event(memory.text)], {}, { withIndex: true });
  const preload = join(f.home, "fail-query-worker.mjs");
  const oldOptions = process.env.NODE_OPTIONS;
  const failWorker = async (command, args, runtime) => {
    writeFileSync(preload, `if (process.argv[2] === "--verify-table-queries") ${command};\n`);
    process.env.NODE_OPTIONS = [oldOptions, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(" ");
    try {
      return await cli(f, args, runtime);
    } finally {
      if (oldOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = oldOptions;
    }
  };
  const runtime = { createEmbedder: async () => ({ dimensions: 2, embedBatch: async () => [[1, 0]] }) };
  const before = await snapshot(f);
  const failed = await failWorker("process.exit(1)", ["--apply", "--snapshot", before], runtime);
  assert.equal(failed.code, 1);
  assert.match(failed.error, /query check for main failed/);
  assert.match(failed.error, /Tabelle vor Gateway-Start aus dem Snapshot wiederherstellen/);
  assert.equal(readdirSync(f.audit).filter((name) => name.endsWith(".pending.jsonl")).length, 1);
  const [committed] = await storedRows(f);
  assert.equal(committed.text, HEADER + memory.text);
  const terminated = await failWorker('process.kill(process.pid, "SIGKILL")', ["--apply", "--snapshot", await snapshot(f)]);
  assert.equal(terminated.code, 1);
  assert.match(terminated.error, /query check for main failed/);
  assert.match(terminated.error, /Tabelle vor Gateway-Start aus dem Snapshot wiederherstellen/);
  assert.equal(readdirSync(f.audit).filter((name) => name.endsWith(".pending.jsonl")).length, 1);
});

test("group-speaker apply uses the deploy flock and reclaims the shared store lock after one minute",
  { skip: !flockAvailable && "flock is unavailable on this host" }, async () => {
    const f = await setup([row("A synthetic group memory without transcript evidence.")], []);
    mkdirSync(join(f.home, ".locks"));
    mkdirSync(f.audit);
    const storeTag = createHash("sha256").update(f.base).digest("hex").slice(0, 12);
    const storeLock = join(f.audit, `group-speaker-backfill.${storeTag}.lock`);
    writeFileSync(storeLock, "{}");
    const stale = new Date(Date.now() - 70_000);
    utimesSync(storeLock, stale, stale);
    const snapshotDir = await snapshot(f);
    const lockPath = join(f.home, ".locks", "plur1bus-deploy.lock");
    const probe = () => spawnSync("flock", ["-xn", lockPath, process.execPath, "-e", ""], { stdio: "ignore" }).status;
    const checks = [];
    const result = await cli(f, ["--apply", "--snapshot", snapshotDir], {
      checkGateway: () => { checks.push(probe()); return STOPPED(); },
    });
    assert.equal(result.code, 0, result.error);
    assert.deepEqual(JSON.parse(result.out).deployLock, { held: true });
    assert.deepEqual(checks.slice(1), Array(checks.length - 1).fill(1));
    assert.equal(probe(), 0);
  });

test("the shared deploy lock waits for a preceding holder to release it",
  { skip: !flockAvailable && "flock is unavailable on this host", timeout: 10_000 }, async (t) => {
    const home = makeTempDir("group-speaker-deploy-lock-");
    mkdirSync(join(home, ".locks"));
    const lockPath = join(home, ".locks", "plur1bus-deploy.lock");
    const ready = join(home, "ready");
    const holder = spawn("flock", ["-x", lockPath, process.execPath, "-e",
      'require("node:fs").writeFileSync(process.argv[1], "locked"); setTimeout(() => {}, 750)', ready], { stdio: "ignore" });
    t.after(() => holder.kill());
    const exited = once(holder, "exit");
    for (let i = 0; i < 250 && !existsSync(ready); i++) {
      const closed = await Promise.race([exited, sleep(20)]);
      assert.equal(closed, undefined, "holder exited before creating the rendezvous file");
    }
    assert.equal(readFileSync(ready, "utf8"), "locked");
    const lock = acquireMemoryBackfillDeployLock(home);
    try {
      assert.deepEqual(lock.report, { held: true });
      assert.equal(spawnSync("flock", ["-xn", lockPath, process.execPath, "-e", ""], { stdio: "ignore" }).status, 1);
    } finally {
      lock.release();
    }
    assert.deepEqual(await exited, [0, null]);
  });

test("apply clears a stored contextual header because the new vector is embedded without it", async () => {
  const memory = row("The instrument on this test bench has a synthetic serial number.",
    { embeddingContextHeader: "Vorher: private Nachricht", embeddingContextVersion: 1n });
  const f = await setup([memory], [event(memory.text, { seq: 1 })]);
  const snap = await snapshot(f);
  const applied = await cli(f, ["--apply", "--snapshot", snap], {
    createEmbedder: async () => ({ dimensions: 2, embedBatch: async (texts) => texts.map(() => [1, 0]) }),
  });
  assert.equal(applied.code, 0, applied.error);
  assert.equal(applied.result.written, 1);
  const stored = (await storedRows(f)).find((r) => r.id === memory.id);
  assert.equal(stored.embeddingContextHeader, "");
  assert.equal(Number(stored.embeddingContextVersion), 0);
});

for (const [name, text] of [["starts with a commit hash", `${"0123abcdef".repeat(4)} is deployed`], ["is Hindi", "की बात"], ["is an emoji", "\u{1F600}\u{1F600}"]]) {
  test(`N65-A-4 the query check passes for a group message that ${name}`, async () => {
    const memory = row(text);
    const f = await setup([memory], [event(memory.text)], {}, { withIndex: true });
    const applied = await cli(f, ["--apply", "--snapshot", await snapshot(f)], {
      createEmbedder: async () => ({ dimensions: 2, embedBatch: async (texts) => texts.map(() => [1, 0]) }),
    });
    assert.equal(applied.code, 0, applied.error);
    assert.deepEqual(applied.result.queryCheck, { ftsLimits: [30, 100], vector: true });
  });
}
