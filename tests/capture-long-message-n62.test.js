/**
 * tests/capture-long-message-n62.test.js — N62-D-1: capture offers the last
 * transcript entries again on every turn. A message above the capture limit is
 * stored cut or summarized, and that text can differ between two turns (model
 * down once, new summary, emoji at the cut). It was then stored a second time.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "agent-a";
const SESSION = `agent:${AGENT}:telegram:default:direct:c1`;
const MAX = 300;
const T0 = Date.now() - 60_000;
const LONG = "The orca contract with vendor A ends on May 3 and costs 49 euros a month. ".repeat(12).trim();
const principal = { agentId: AGENT, channel: "telegram", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "proved" };

const user = (content, at, id) => ({
  role: "user", content, timestamp: at,
  ...(id ? { __openclaw: { transport: { channel: "telegram", messageId: id } } } : {}),
});
const reply = (text, at) => ({ role: "assistant", timestamp: at, content: [{ type: "text", text }] });

/** `summaries`: one entry per capture-summary call; null lets the call fail. */
function setup({ summaries = null, chunking = false } = {}) {
  const stateDir = makeTempDir("n62-long-state-");
  const embeddings = hashEmbedder();
  const summaryCalls = [];
  const llm = {
    async complete(params) {
      if (params?.purpose !== "capture-summary") throw new Error("no model for this purpose");
      const text = summaries[Math.min(summaryCalls.length, summaries.length - 1)];
      summaryCalls.push(text);
      if (text === null) throw new Error("model down");
      return { text, provider: "stub", model: "stub", usage: {} };
    },
  };
  const engine = createEngine(createStubHost({
    stateDir,
    workspaceDir: async (agentId) => {
      const dir = join(stateDir, "workspaces", agentId);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    ...(summaries ? { runtime: { llm } } : {}),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }), {
    baseDbPath: join(makeTempDir("n62-long-root-"), "lancedb-namespaced"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: true, autoRecall: true,
    neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: Boolean(summaries) }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
    metaCognition: { enabled: false }, emotion: { t3: { enabled: false } },
    captureMaxChars: MAX, captureChunking: chunking,
    runtime: { recallTimeoutMs: 10_000, llmResultCacheEnabled: false }, duplicateThreshold: 0.95,
  }, { internals: { embeddings } });
  let n = 0;
  return {
    engine,
    summaryCalls,
    db: () => internalsOf(engine).pool.getDb(AGENT),
    capture: (...messages) => engine.capture({
      agentId: AGENT, principal, agent: { origin: "user", background: false }, runId: `r${n++}`,
      messages, sessionKey: SESSION, incognito: false, signal: new AbortController().signal,
    }).done,
    async rows() {
      const db = await internalsOf(engine).pool.getDb(AGENT);
      await db.init();
      return (await db.table.query().toArray()).filter(row => row.sourceMessageRole === "user");
    },
  };
}

const SUMMARY = "Summary: the orca contract with vendor A ends on May 3 and costs 49 euros a month.";
const OTHER_SUMMARY = "In short: vendor A, orca contract, 49 euros a month until May 3.";

describe("N62-D-1: a long message is recognised by its original", () => {
  for (const id of ["77", ""]) {
    for (const [name, summaries] of [["cut, then summarized", [null, SUMMARY]], ["summarized twice", [SUMMARY, OTHER_SUMMARY]]]) {
      it(`${name}, ${id ? "with" : "without"} message ID`, async () => {
        const s = setup({ summaries });
        try {
          const long = user(LONG, T0, id);
          assert.equal((await s.capture(long)).stored, 1);
          await s.capture(long, reply("Noted, the orca contract is on the list.", T0 + 1000), user("When does the other contract with vendor B end?", T0 + 2000, id && "78"));
          assert.equal(s.summaryCalls.length, 2, "both turns prepared the long message anew");
          const rows = await s.rows();
          assert.equal(rows.filter(row => row.evidenceQuote.startsWith("The orca contract")).length, 1);
          assert.equal(rows.length, 2, "the new question is stored");
        } finally {
          await s.engine.close();
        }
      });
    }
  }

  it("an emoji at the cut", async () => {
    const s = setup();
    try {
      const text = `${"The orca volume. ".repeat(20)}`.slice(0, MAX - 1) + "😀 and it keeps the nightly backups of the cluster.";
      assert.equal((await s.capture(user(text, T0))).stored, 1);
      await s.capture(user(text, T0), reply("Noted, the orca volume is on the list.", T0 + 1000));
      const rows = await s.rows();
      assert.equal(rows.length, 1);
      assert.ok(!rows[0].text.includes("�"), "no half emoji is stored");
    } finally {
      await s.engine.close();
    }
  });

  for (const id of ["77", ""]) it(`a row of 7.29.3 with half an emoji in text and quote, ${id ? "with" : "without"} message ID`, async () => {
    const s = setup();
    try {
      const text = "a".repeat(199) + "😀" + "b".repeat(MAX - 202) + "😀 and the orca volume keeps the nightly backups.";
      assert.equal((await s.capture(user(text, T0, id))).stored, 1);
      const [row] = await s.rows();
      const db = await s.db();
      await db.table.update({
        where: `id = '${row.id}'`,
        values: { text: "a".repeat(199) + "😀" + "b".repeat(MAX - 202) + "�", evidenceQuote: "a".repeat(199) + "�", sourceTextHash: null },
      });
      const history = [user(text, T0, id), reply("Noted, the orca volume is on the list.", T0 + 1000)];
      await s.capture(...history);
      await s.capture(...history, reply("The volume is backed up every night.", T0 + 2000));
      // Without an ID nothing proves a row of 7.29.3 whose text differs: stored once more, then recognised.
      assert.equal((await s.rows()).length, id ? 1 : 2);
    } finally {
      await s.engine.close();
    }
  });

  const PARTS = [
    "The orca contract with vendor A ends on May 3 and costs 49 euros a month.",
    "The backup window of the replay cluster opens at 02:30 UTC on every Sunday.",
    "The staging database host moved to the second rack in the Hamburg data center.",
    "The invoice address changed to the new office at the harbour on the first of June.",
  ].map(part => `- ${part}`).join("\n");

  it("the pieces of a cut message, then a summary", async () => {
    const s = setup({ summaries: [null, SUMMARY], chunking: true });
    try {
      const long = user(`${PARTS}\n${LONG}`, T0);
      const first = await s.capture(long);
      assert.ok(first.stored > 1, JSON.stringify(first));
      await s.capture(long, reply("Noted, the orca contract is on the list.", T0 + 1000));
      assert.equal((await s.rows()).length, first.stored);
    } finally {
      await s.engine.close();
    }
  });

  it("a piece that was not stored is added when the text is the same", async () => {
    const s = setup({ chunking: true });
    try {
      const long = user(`${PARTS}\n${LONG}`, T0);
      const first = await s.capture(long);
      assert.ok(first.stored > 1, JSON.stringify(first));
      const [lost] = await s.rows();
      await (await s.db()).table.delete(`id = '${lost.id}'`);
      await s.capture(long, reply("Noted, the orca contract is on the list.", T0 + 1000));
      const rows = await s.rows();
      assert.equal(rows.length, first.stored);
      assert.ok(rows.some(row => row.text === lost.text));
    } finally {
      await s.engine.close();
    }
  });

  it("a later message with the same beginning is still stored", async () => {
    const s = setup();
    try {
      const at = Date.now();
      assert.equal((await s.capture(user(LONG, T0))).stored, 1);
      const other = LONG.slice(0, 220) + " This time the contract with vendor B is meant, which runs until July 9. ".repeat(6);
      await s.capture(user(LONG, T0), reply("Noted, the orca contract is on the list.", T0 + 1000), user(other, at + 60_000));
      const rows = await s.rows();
      assert.equal(rows.length, 2);
      assert.ok(rows.some(row => row.text.includes("vendor B")));
    } finally {
      await s.engine.close();
    }
  });
});
