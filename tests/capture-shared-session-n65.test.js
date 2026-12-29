/**
 * tests/capture-shared-session-n65.test.js — N65-D-1: a session key without a peer
 * (`agent:<id>:main`, the host default for direct chats) gave a message without an
 * ID no duplicate check at all, so it was stored again in every turn. Such a session
 * can hold several chats: the same statement made in another one still has to be kept.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { createCaptureTranscriptSources } from "../adapter/openclaw/capture-transcript-sources.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "agent-a";
const MAIN = `agent:${AGENT}:main`;
const MAX = 400;
const NOW = Date.now();
const T0 = NOW - 3_600_000;
const TEXT = "Please send the invoice to the harbour office.";
const LINK = "Please keep https://example.com/garden/shed, that is the shed I want.";
const LONG = `${TEXT} `.repeat(15).trim();

const user = (content, timestamp, extra = {}) => ({ role: "user", content, timestamp, ...extra });
const answer = (text, timestamp, ...blocks) => ({ role: "assistant", timestamp, content: [{ type: "text", text }, ...blocks] });
// Too short to be stored, but they are turns of the history.
const smallTalk = (n, at = T0 + 600_000 + n * 60_000) => [user(`short ${n}`, at), answer(`ok ${n}`, at + 1_000)];

async function withEngine({ session = MAIN, summary = null, chunking = false, slots = 1, root = makeTempDir("n65-root-"), transcript = null }, run) {
  const stateDir = makeTempDir("n65-state-");
  let summaries = 0;
  const llm = {
    async complete(params) {
      if (params?.purpose !== "capture-summary") throw new Error("no model for this purpose");
      return { text: `Summary number ${++summaries} of the message about the harbour office.`, provider: "stub", model: "stub", usage: {} };
    },
  };
  const engine = createEngine(createStubHost({
    stateDir,
    workspaceDir: async (agentId) => {
      const dir = join(stateDir, "workspaces", agentId);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    ...(summary ? { runtime: { llm } } : {}),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }), {
    baseDbPath: join(root, "lancedb-namespaced"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: true, autoRecall: true,
    neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: Boolean(summary) }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
    metaCognition: { enabled: false }, emotion: { t3: { enabled: false } },
    captureMaxChars: MAX, captureChunking: chunking,
    runtime: { maxConcurrentCapturePerAgent: slots, recallTimeoutMs: 10_000, llmResultCacheEnabled: false }, duplicateThreshold: 0.95,
  }, { internals: { embeddings: hashEmbedder() } });
  const internals = internalsOf(engine);
  if (transcript) {
    // The adapter's reader on a host transcript that is read in pages.
    const resolveTranscriptSources = createCaptureTranscriptSources({
      api: { runtime: { agent: { session: {
        resolveStorePath: () => "/synthetic/store",
        getSessionEntryAsync: async () => ({ sessionId: "s1", lifecycleRevision: "g1" }),
      } } } },
      timeoutMs: 60_000,
      loadRuntime: async () => ({ readSessionTranscriptVisibleMessageDelta: async ({ cursor, maxMessages }) => {
        const from = Number(cursor?.slice(1) ?? 0);
        const part = transcript.slice(from, from + maxMessages);
        return {
          kind: "page", cursor: `c${from + part.length}`, hasMore: from + part.length < transcript.length,
          entries: part.map((message, i) => ({ entryId: `e${from + i}`, role: message.role, message: structuredClone(message) })),
        };
      } }),
    });
    const captureTurn = internals.getCaptureTurn();
    internals.getCaptureTurn = () => (event, ctx, opts) => captureTurn(event, { ...ctx, sessionId: "s1" }, { ...opts, resolveTranscriptSources });
  }
  const principal = { agentId: AGENT, channel: "webchat", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "proved" };
  let runs = 0;
  try {
    await run({
      memory: engine.memory, principal, internals,
      db: () => internals.pool.getDb(AGENT),
      capture: (messages, runId = `r${runs++}`) => engine.capture({
        agentId: AGENT, principal, agent: { origin: "user", background: false }, runId,
        messages: structuredClone(messages), sessionKey: session, incognito: false, signal: new AbortController().signal,
      }).done,
      async rows() {
        const db = await internals.pool.getDb(AGENT);
        await db.init();
        return db.table.query().toArray();
      },
    });
  } finally {
    await engine.close();
  }
}

const isActive = row => (row.status || "active") === "active";

/** Like the memory_forget tool: hidden, but without a lock on the text. */
const forget = ({ internals }, card) => internals.pool.withDb(AGENT, db => internals.tombstoneMemoryWithAudit({
  db, card, agentId: AGENT, workspaceDir: makeTempDir("n65-ws-"), source: "memory_forget", via: "id",
}));

/** Runs further turns over the same history and returns the number of rows after each. */
async function follow({ capture, rows }, history, turns = 4) {
  const counts = [];
  for (let n = 0; n < turns; n += 1) {
    history.push(...smallTalk(n));
    await capture(history);
    counts.push((await rows()).length);
  }
  return counts;
}

describe("N65-D-1: a message without an ID is stored once in a session without a peer", () => {
  const toolCall = { type: "toolCall", id: "t1", name: "read", arguments: {} };
  const picture = { type: "image", mimeType: "image/jpeg", data: "AAAA" };

  for (const session of [MAIN, `agent:${AGENT}:dashboard:4f1c`, `agent:${AGENT}:direct:55`, `agent:${AGENT}:explicit:desk`, `agent:${AGENT}:subagent:77`]) {
    it(`${session}: text before a tool call, link with a picture`, async () => {
      const history = [
        user([{ type: "text", text: LINK }, picture], T0),
        answer("Let me open the page about the shed first.", T0 + 1_000, toolCall),
      ];
      await withEngine({ session, transcript: history }, async (engine) => {
        await engine.capture(history);
        const first = (await engine.rows()).length;
        assert.equal(first, 3, "link, picture and answer");
        assert.deepEqual(await follow(engine, history), [first, first, first, first]);
      });
    });
  }

  it("the reader has not caught up with a long transcript, also after a restart", async () => {
    const root = makeTempDir("n65-root-");
    const history = Array.from({ length: 150 }, (_, i) => smallTalk(i, T0 - 9_000_000 + i * 10_000)).flat();
    history.push(user(LINK, T0));
    for (const turns of [6, 6]) {
      await withEngine({ root, transcript: history }, async (engine) => {
        assert.deepEqual(new Set(await follow(engine, history, turns)), new Set([1]));
      });
    }
  });

  for (const [name, options, text] of [
    ["cut", {}, LONG],
    ["summarized", { summary: true }, LONG],
    ["whole and parts", { chunking: true }, "The invoice goes to the harbour office in the old town. The bicycle in the cellar is green and has two baskets.\n\nThe contract with vendor A ends on May 3 and costs 49 euros a month."],
  ]) {
    it(`message stored ${name}`, async () => {
      await withEngine(options, async (engine) => {
        const history = [user(text, T0)];
        await engine.capture(history);
        const first = (await engine.rows()).length;
        assert.ok(first >= 1);
        assert.deepEqual(await follow(engine, history), [first, first, first, first]);
      });
    });
  }

  it("without a timestamp", async () => {
    await withEngine({}, async (engine) => {
      const history = [user(LINK), answer("The shed by the garden is noted for you.")];
      await engine.capture(history);
      assert.deepEqual(await follow(engine, history), [2, 2, 2, 2]);
    });
  });

  it("with a timestamp ahead of the clock", async () => {
    await withEngine({}, async (engine) => {
      const history = [user(LINK, NOW + 86_400_000)];
      await engine.capture(history);
      assert.deepEqual(await follow(engine, history), [1, 1, 1, 1]);
    });
  });

  it("two overlapping turns", async () => {
    await withEngine({ slots: 2 }, async ({ capture, db, rows }) => {
      const store = await db();
      await store.init();
      const write = store.store.bind(store);
      const reached = Promise.withResolvers();
      const release = Promise.withResolvers();
      store.store = async (row) => { reached.resolve(); await release.promise; return write(row); };
      const first = capture([user(LINK, T0)]);
      await reached.promise;
      const second = capture([user(LINK, T0), ...smallTalk(0)]);
      // Without the wait the second turn finds no row yet and writes its own.
      await new Promise(resolve => setTimeout(resolve, 300));
      release.resolve();
      await Promise.all([first, second]);
      assert.equal((await rows()).length, 1);
    });
  });

  it("a forgotten and a corrected memory do not come back", async () => {
    await withEngine({}, async (engine) => {
      const history = [user(LINK, T0), user(TEXT, T0 + 1_000)];
      await engine.capture(history);
      const stored = await engine.rows();
      await forget(engine, stored.find(row => row.text === LINK));
      const corrected = "Please send the invoice to the station office.";
      await engine.memory.correct(stored.find(row => row.text === TEXT).id, corrected, engine.principal, { origin: "user", background: false });
      const live = async () => (await engine.rows()).filter(isActive).map(row => row.text);
      assert.deepEqual(await live(), [corrected]);
      await follow(engine, history);
      assert.deepEqual(await live(), [corrected]);
    });
  });
});

/** Lets the rows so far look written right after T0, so a later message is newer. */
const backdate = async ({ db }) => (await db()).table.update({ where: "true", valuesSql: { createdAt: String(T0 + 2_000) } });

describe("V2-10: the same statement from another chat of the shared session is kept", () => {
  for (const [name, options, text] of [["short", {}, LINK], ["cut", {}, `${LINK} ${LONG}`], ["summarized", { summary: true }, `${LINK} ${LONG}`]]) {
    it(`${name}, made later`, async () => {
      await withEngine(options, async (engine) => {
        const history = [user(text, T0)];
        await engine.capture(history);
        assert.equal((await engine.rows()).length, 1);
        await backdate(engine);
        history.push(...smallTalk(0, T0 + 30_000), user(text, T0 + 60_000));
        await engine.capture(history);
        assert.equal((await engine.rows()).length, 2);
        assert.deepEqual(await follow(engine, history), [2, 2, 2, 2]);
      });
    });
  }

  it("made in the same moment", async () => {
    await withEngine({}, async (engine) => {
      const history = [user(TEXT, Date.now() - 1_000)];
      await engine.capture(history);
      // Sent before the first row was written: no time tells the two apart.
      history.push(...smallTalk(0, NOW - 900), user(TEXT, NOW - 800));
      await engine.capture(history);
      assert.equal((await engine.rows()).length, 2);
      assert.deepEqual(await follow(engine, history), [2, 2, 2, 2]);
    });
  });

  it("made in the same moment, with the first one out of the selected messages", async () => {
    await withEngine({}, async (engine) => {
      const history = [user(TEXT, NOW - 2_000)];
      await engine.capture(history);
      history.push(answer("The harbour office gets it today.", NOW - 1_500), user(TEXT, NOW - 800),
        ...["address", "amount", "date", "sender"].map((word, i) => answer(`Now I check the ${word} on the invoice.`, NOW - 700 + i)));
      await engine.capture(history);
      const ofText = async () => (await engine.rows()).filter(row => row.text === TEXT).length;
      assert.equal(await ofText(), 2);
      await follow(engine, history);
      assert.equal(await ofText(), 2);
    });
  });

  it("asks once per role for all messages without an ID", async () => {
    await withEngine({}, async (engine) => {
      const db = await engine.db();
      await db.init();
      const find = db.findCaptureReplayRows.bind(db);
      const calls = [];
      db.findCaptureReplayRows = (session, role, texts, ...rest) => { calls.push([role, texts.length]); return find(session, role, texts, ...rest); };
      await engine.capture([user(TEXT, T0), user(LINK, T0 + 1_000), answer("Both are noted for the harbour office.", T0 + 2_000)]);
      assert.deepEqual(calls.sort(), [["assistant", 1], ["user", 2]]);
    });
  });

  it("without timestamps", async () => {
    await withEngine({}, async (engine) => {
      const history = [user(TEXT)];
      await engine.capture(history);
      history.push(user(TEXT));
      await engine.capture(history);
      assert.equal((await engine.rows()).length, 2);
      assert.deepEqual(await follow(engine, history), [2, 2, 2, 2]);
      // The first chat has left the history after a compaction.
      const later = [user("What about the bicycle in the cellar?"), user(TEXT)];
      await engine.capture(later);
      assert.equal((await engine.rows()).filter(row => row.text === TEXT).length, 3);
    });
  });

  it("after the first one was forgotten", async () => {
    await withEngine({}, async (engine) => {
      const history = [user(TEXT, T0)];
      await engine.capture(history);
      await backdate(engine);
      const [first] = await engine.rows();
      await forget(engine, first);
      history.push(user(TEXT, T0 + 60_000));
      await engine.capture(history);
      const live = (await engine.rows()).filter(isActive);
      assert.equal(live.length, 1);
      assert.notEqual(live[0].id, first.id);
    });
  });
});

it("a message whose row has an ID the reader cannot supply yet is not stored again", async () => {
  const transcript = [user(TEXT, T0), answer("The harbour office gets the invoice today.", T0 + 1_000)];
  const root = makeTempDir("n65-root-");
  await withEngine({ root, transcript }, async (engine) => {
    await engine.capture(transcript);
    assert.ok((await engine.rows()).every(row => row.sourceMessageId));
  });
  await withEngine({ root }, async (engine) => {
    assert.deepEqual(await follow(engine, [...transcript]), [2, 2, 2, 2]);
  });
});
