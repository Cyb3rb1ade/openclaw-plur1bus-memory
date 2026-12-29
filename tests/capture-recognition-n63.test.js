/**
 * tests/capture-recognition-n63.test.js — which stored row belongs to which message.
 * N63-D-1: a second long message with the same beginning, sent while the first
 * one was still being captured, counted as stored and was lost.
 * N63-D-2: a message stored before its ID could be resolved was stored again
 * as soon as a later turn knew the ID.
 * N64-D-2: a message without an ID came back from the history in the turn after
 * its memory was forgotten or corrected.
 * N64-D-1: of two summarized messages with the same beginning the second one was
 * stored again in every turn. The hash of the whole text now tells them apart.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { captureMessageItems } from "../engine/capture/capture-turn.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createStubHost } from "../lib/host-services.js";
import { projectRecallEntry } from "../lib/recall-pipeline.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "agent-a";
const DIRECT = { session: `agent:${AGENT}:telegram:default:direct:c1`, chat: { id: "c1", kind: "direct" } };
const GROUP = { session: `agent:${AGENT}:telegram:group:g1`, chat: { id: "g1", kind: "group" } };
const MAX = 400;
const T0 = Date.now() - 60_000;
const TEXT = "Please send the invoice to the harbour office.";

const user = (content, at, id, extra = {}) => ({
  role: "user", content, timestamp: at,
  __openclaw: { ...extra, ...(id ? { transport: { channel: "telegram", messageId: id } } : {}) },
});
const reply = (text, at) => ({ role: "assistant", timestamp: at, content: [{ type: "text", text }] });

async function withEngine({ place = DIRECT, summary = null, chunking = false, slots = 1, logs = [] }, run) {
  const stateDir = makeTempDir("n63-state-");
  let summaries = 0;
  const llm = {
    async complete(params) {
      if (params?.purpose !== "capture-summary") throw new Error("no model for this purpose");
      return { text: summary(++summaries, JSON.stringify(params.messages)), provider: "stub", model: "stub", usage: {} };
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
    logger: Object.fromEntries(["info", "warn", "error", "debug"].map(level => [level, (...args) => logs.push(args.join(" "))])),
  }), {
    baseDbPath: join(makeTempDir("n63-root-"), "lancedb-namespaced"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: true, autoRecall: true,
    neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: Boolean(summary) }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
    metaCognition: { enabled: false }, emotion: { t3: { enabled: false } },
    captureMaxChars: MAX, captureChunking: chunking,
    runtime: { maxConcurrentCapturePerAgent: slots, recallTimeoutMs: 10_000, llmResultCacheEnabled: false }, duplicateThreshold: 0.95,
  }, { internals: { embeddings: hashEmbedder() } });
  const principal = { agentId: AGENT, channel: "telegram", accountId: "default", chat: place.chat, trust: "proved" };
  let n = 0;
  try {
    await run({
      memory: engine.memory, principal, internals: internalsOf(engine),
      db: () => internalsOf(engine).pool.getDb(AGENT),
      capture: (...messages) => engine.capture({
        agentId: AGENT, principal, agent: { origin: "user", background: false }, runId: `r${n++}`,
        messages, sessionKey: place.session, incognito: false, signal: new AbortController().signal,
      }).done,
      async rows() {
        const db = await internalsOf(engine).pool.getDb(AGENT);
        await db.init();
        return (await db.table.query().toArray()).filter(row => row.sourceMessageRole === "user");
      },
    });
  } finally {
    await engine.close();
  }
}

describe("N63-D-1: another long message with the same beginning", () => {
  const head = "Here is the contract overview, please read it and remember the facts. ".repeat(4);
  const first = `${head}Version one: notice period three months. ${"Clause of version one. ".repeat(20)}`;
  const second = `${head}Version two: notice period six weeks. ${"Clause of version two. ".repeat(20)}`;
  const versions = (n, prompt) => `${prompt.includes("Version one") ? "First" : "Second"} contract overview, summary number ${n}, with all the facts.`;

  for (const [name, summary] of [["cut", null], ["summarized", versions]]) {
    for (const ids of [["", ""], ["77", "78"]]) {
      it(`${name}, sent while the first was stored, ${ids[0] ? "ID known later" : "without message ID"}`, async () => {
        await withEngine({ summary }, async ({ capture, rows }) => {
          assert.equal((await capture(user(first, T0))).stored, 1);
          await capture(user(first, T0, ids[0]), reply("The first version is read.", Date.now() - 2_000), user(second, Date.now() - 10_000, ids[1]));
          const texts = (await rows()).map(row => row.text);
          assert.ok(texts.some(text => /Version two|Second/.test(text)), "the second version is stored");
          if (!summary) assert.equal(texts.length, 2, "the first version is not stored twice");
        });
      });
    }
  }
});

describe("N63-D-2: a message stored before its ID was known", () => {
  const speaker = { senderId: "u1", senderName: "Mara", senderIsBot: false };
  for (const [name, options, text, extra] of [
    ["direct chat", {}, TEXT, {}],
    ["group", { place: GROUP }, TEXT, speaker],
    ["whole and parts", { chunking: true }, "The invoice goes to the harbour office in the old town. The bicycle in the cellar is green and has two baskets.\n\nThe contract with vendor A ends on May 3 and costs 49 euros a month.", {}],
    ["summarized", { summary: n => `Summary number ${n} of the long message about the harbour office.` }, `${TEXT} `.repeat(15).trim(), {}],
  ]) {
    it(`${name}: is not stored again`, async () => {
      await withEngine(options, async ({ capture, rows }) => {
        assert.ok((await capture(user(text, T0, "", extra))).stored >= 1);
        const before = (await rows()).map(row => row.id).sort();
        await capture(user(text, T0, "77", extra), reply("Noted, the harbour office gets it.", T0 + 1000));
        assert.deepEqual((await rows()).map(row => row.id).sort(), before);
      });
    });
  }

  it("waits for a turn that is still storing the message without its ID", async () => {
    await withEngine({ slots: 2 }, async ({ capture, db, rows }) => {
      const store = await db();
      await store.init();
      const write = store.store.bind(store);
      const reached = Promise.withResolvers();
      const release = Promise.withResolvers();
      store.store = async (row) => {
        if (!row.sourceMessageId) {
          reached.resolve();
          await release.promise;
        }
        return write(row);
      };
      const find = store.findCaptureRowsBySourceMessageId.bind(store);
      const looked = Promise.withResolvers();
      store.findCaptureRowsBySourceMessageId = async (id) => { looked.resolve(); return find(id); };
      const first = capture(user(TEXT, T0));
      await reached.promise;
      const second = capture(user(TEXT, T0, "77"));
      // Without the wait the second turn finishes while the first one is held.
      await Promise.race([looked.promise.then(() => second), new Promise(resolve => setTimeout(resolve, 500))]);
      release.resolve();
      await Promise.all([first, second]);
      assert.equal((await rows()).length, 1);
    });
  });

  it("two equal messages stay two", async () => {
    await withEngine({}, async ({ capture, rows }) => {
      await capture(user(TEXT, T0));
      const history = [user(TEXT, T0, "77"), reply("Noted, the harbour office gets it.", T0 + 1000), user(TEXT, Date.now() + 60_000, "78")];
      await capture(...history);
      await capture(...history, reply("I have noted that once more.", Date.now() + 61_000));
      assert.deepEqual((await rows()).map(row => Boolean(row.sourceMessageId)).sort(), [false, true]);
    });
  });

  it("a row that two equal messages could have written belongs to neither", async () => {
    await withEngine({}, async ({ capture, rows }) => {
      await capture(user(TEXT, T0));
      await capture(user(TEXT, T0, "77"), reply("Noted, the harbour office gets it.", T0 + 1000), user(TEXT, T0 + 2000, "78"));
      assert.equal(new Set((await rows()).map(row => row.sourceMessageId).filter(Boolean)).size, 2);
    });
  });

  it("a message without a time is stored", async () => {
    await withEngine({}, async ({ capture, rows }) => {
      await capture(user(TEXT, T0));
      await capture(user(TEXT, undefined, "77"));
      assert.equal((await rows()).length, 2);
    });
  });

  it("asks once per role for all new messages of a turn", async () => {
    await withEngine({}, async ({ capture, db, rows }) => {
      await capture(user(TEXT, T0));
      const store = await db();
      const find = store.findCaptureReplayRows.bind(store);
      const calls = [];
      store.findCaptureReplayRows = (session, role, texts, ...rest) => { calls.push([role, texts.length]); return find(session, role, texts, ...rest); };
      await capture(...["first", "second", "third", "fourth"].map((word, i) => user(`This is the ${word} new message of the turn.`, T0 + i, `8${i}`)));
      assert.deepEqual(calls, [["user", 4]]);
      assert.equal((await rows()).length, 5);
    });
  });
});

describe("N64-D-2: a removed memory does not come back from the history", () => {
  const speaker = { senderId: "u1", senderName: "Mara", senderIsBot: false };
  const agent = { origin: "user", background: false };
  const corrected = "Please send the invoice to the town hall.";
  const remove = {
    correct: ({ memory, principal }, row) => memory.correct(row.id, corrected, principal, agent),
    "/forget": ({ memory, principal }, row) => memory.forget(row.id, principal, agent),
    // What the memory_forget tool does: hidden, but without a lock on the text.
    memory_forget: ({ internals, principal }, row) => internals.pool.withDb(AGENT, db => internals.tombstoneMemoryWithAudit({
      db, card: row, agentId: principal.agentId, workspaceDir: makeTempDir("n64-ws-"), source: "memory_forget", via: "id",
    })),
    archived: async ({ db }, row) => (await db()).update(row.id, { status: "archived" }),
    expired: async ({ db }, row) => (await db()).update(row.id, { expiresAt: Date.now() - 1 }),
  };
  const liveTexts = async (rows) => (await rows()).filter(row => row.status === "active" && !(Number(row.expiresAt) > 0)).map(row => row.text);
  const later = (id) => user("What is the weather like in the harbour?", Date.now(), id);

  for (const [name, change] of Object.entries(remove)) {
    for (const [ids, first, second] of [["never an ID", "", ""], ["ID known later", "", "77"], ["ID missing later", "77", ""]]) {
      it(`${name}, ${ids}`, async () => {
        await withEngine({}, async (ctx) => {
          await ctx.capture(user(TEXT, T0, first));
          await change(ctx, (await ctx.rows())[0]);
          const before = await liveTexts(ctx.rows);
          assert.deepEqual(before, name === "correct" ? [corrected] : []);
          const history = [user(TEXT, T0, second), reply("Done, that is taken care of.", T0 + 1000)];
          for (let turn = 0; turn < 2; turn++) await ctx.capture(...history, later(second && "78"));
          assert.deepEqual((await liveTexts(ctx.rows)).filter(text => !text.includes("weather")), before);
        });
      });
    }
  }

  const summary = n => `Summary number ${n} of the long message about the harbour office.`;
  it("a summarized long message, forgotten with a lock on the summary only", async () => {
    const long = `${TEXT} `.repeat(15).trim();
    await withEngine({ summary }, async (ctx) => {
      await ctx.capture(user(long, T0));
      await remove["/forget"](ctx, (await ctx.rows())[0]);
      await ctx.capture(user(long, T0), later());
      assert.deepEqual((await liveTexts(ctx.rows)).filter(text => !text.includes("weather")), []);
    });
  });

  it("group: only the speaker whose memory was removed", async () => {
    const other = { ...speaker, senderId: "u2", senderName: "Jonas" };
    await withEngine({ place: GROUP }, async (ctx) => {
      await ctx.capture(user(TEXT, T0, "", speaker));
      await remove.memory_forget(ctx, (await ctx.rows())[0]);
      await ctx.capture(user(TEXT, T0, "", speaker), user(TEXT, T0 + 1000, "", other));
      const live = (await ctx.rows()).filter(row => row.status === "active");
      assert.deepEqual(live.map(row => row.speakerId), ["u2"]);
    });
  });

  for (const [name, options, text, extra] of [
    ["direct chat", {}, TEXT, {}],
    ["group", { place: GROUP }, TEXT, speaker],
    ["summarized", { summary }, `${TEXT} `.repeat(15).trim(), {}],
  ]) {
    it(`the same statement made again later is stored once more (${name})`, async () => {
      await withEngine(options, async (ctx) => {
        await ctx.capture(user(text, T0, "", extra));
        await remove.memory_forget(ctx, (await ctx.rows())[0]);
        const history = [user(text, T0, "", extra), reply("Done, that is taken care of.", T0 + 1000), user(text, Date.now() + 60_000, "", extra)];
        await ctx.capture(...history);
        await ctx.capture(...history, reply("I have noted that once more.", Date.now() + 61_000));
        assert.equal((await liveTexts(ctx.rows)).length, 1);
        assert.equal((await ctx.rows()).length, 2);
      });
    });
  }
});

describe("N64-D-1: a message stored shortened is recognised by its whole text", () => {
  const head = "Here is the contract overview, please read it and remember the facts. ".repeat(4);
  const version = (name, link = "") => `${head}Version ${name}.${link} ${`Clause of version ${name}. `.repeat(20)}`;
  const LINK = " See https://example.com/contract/overview for the details.";
  const summary = (n, prompt) => `Contract overview, summary ${n} of version ${/Version (\w+)/.exec(prompt)[1]} with all the facts.`;
  const active = stored => stored.filter(row => row.status === "active");
  const versionsOf = stored => active(stored).map(row => /version (\w+)/i.exec(row.text)?.[1]).filter(Boolean).sort();
  const answer = (n) => reply(`This is the answer number ${n} of the day.`, Date.now());
  const speaker = (n) => ({ senderId: `u${n}`, senderName: `Person ${n}`, senderIsBot: false });
  /** The rows so far were written a second after T0, so a message sent at `LATER` is newer. */
  const LATER = T0 + 30_000;
  const backdate = async (db) => (await db()).table.update({ where: "true", valuesSql: { createdAt: String(T0 + 1000) } });

  for (const [name, link, ids] of [
    ["without a link", "", ["", ""]], ["with a link", LINK, ["", ""]], ["with a link, IDs known later", LINK, ["77", "78"]],
  ]) {
    it(`two versions stay two over eight turns, ${name}`, async () => {
      await withEngine({ summary }, async ({ capture, db, rows }) => {
        await capture(user(version("one", link), T0));
        await backdate(db);
        await capture(user(version("one", link), T0), user(version("two", link), LATER));
        assert.deepEqual(versionsOf(await rows()), ["one", "two"]);
        const history = [user(version("one", link), T0, ids[0]), user(version("two", link), LATER, ids[1])];
        for (let turn = 0; turn < 8; turn++) {
          history.push(answer(turn));
          await capture(...history);
        }
        assert.deepEqual(versionsOf(await rows()), ["one", "two"]);
      });
    });
  }

  it("the ID is missing in a later turn", async () => {
    await withEngine({ summary }, async ({ capture, rows }) => {
      await capture(user(version("one"), T0, "77"));
      await capture(user(version("one"), T0), answer(1));
      assert.deepEqual(versionsOf(await rows()), ["one"]);
    });
  });

  it("the same long text sent twice stays two with IDs and one without, like a short one", async () => {
    for (const [ids, expected] of [[["77", "78"], 2], [["", ""], 1]]) {
      await withEngine({ summary }, async ({ capture, db, rows }) => {
        await capture(user(version("one"), T0, ids[0]));
        await backdate(db);
        const history = [user(version("one"), T0, ids[0]), user(version("one"), LATER, ids[1])];
        for (let turn = 0; turn < 3; turn++) await capture(...history, answer(turn));
        assert.equal(versionsOf(await rows()).length, expected);
      });
    }
  });

  it("group: the same long text of two people is stored for both, once", async () => {
    await withEngine({ place: GROUP, summary }, async ({ capture, rows }) => {
      const history = [user(version("one"), T0, "", speaker(1)), user(version("one"), T0 + 1000, "", speaker(2))];
      for (let turn = 0; turn < 3; turn++) await capture(...history, answer(turn));
      assert.deepEqual((await rows()).map(row => row.speakerId).sort(), ["u1", "u2"]);
    });
  });

  it("only a shortened message carries the hash, and no output shows it", async () => {
    const logs = [];
    await withEngine({ summary, logs }, async ({ capture, memory, principal, rows }) => {
      const agent = { origin: "user", background: false };
      const history = [user(TEXT, T0), user(version("one"), T0 + 1)];
      await capture(...history);
      const hash = createHash("sha256").update(captureMessageItems(history[1])[0].text).digest("hex");
      const long = (await rows()).find(row => /version one/.test(row.text));
      assert.deepEqual((await rows()).map(row => row.sourceTextHash).sort(), ["", hash]);

      const shown = [
        await memory.show(long.id, principal, agent),
        await memory.list({ topic: long.text }, principal, agent), await memory.list({ since: 1 }, principal, agent),
        // What the memory tools and the prompt block are made from.
        projectRecallEntry(long),
      ];
      const output = shown.map(item => JSON.stringify(item, (_key, value) => (typeof value === "bigint" ? Number(value) : value)));
      assert.ok(output.every(text => text.includes("version one")), output.map(text => text.slice(0, 200)).join("\n"));
      assert.ok(![...output, ...logs].some(text => text.includes(hash) || text.includes("sourceTextHash")));

      await memory.correct(long.id, "The contract runs with vendor B.", principal, agent);
      await capture(...history, answer(1));
      assert.deepEqual(active(await rows()).map(row => [row.text, row.sourceTextHash]).sort(), [
        [TEXT, ""], ["The contract runs with vendor B.", ""],
      ]);
    });
  });

  it("a table without the column: no match when read-only, a nullable column otherwise", async () => {
    await withEngine({ summary }, async ({ capture, db }) => {
      await capture(user(version("one"), T0));
      const store = await db();
      await store.table.dropColumns(["sourceTextHash"]);
      const reader = new MemoryDB(store.dbPath, 384, { readOnly: true });
      try {
        assert.deepEqual(await reader.findCaptureRowsBySourceText(DIRECT.session, "user", "0".repeat(64)), []);
      } finally {
        await reader.shutdown();
      }
      // Opened for writing it gets the column, nullable: 7.29.3 leaves it out when it appends a row.
      const writer = new MemoryDB(store.dbPath, 384);
      try {
        await writer.init();
        assert.equal((await writer.table.schema()).fields.find(field => field.name === "sourceTextHash").nullable, true);
      } finally {
        await writer.shutdown();
      }
    });
  });
});
