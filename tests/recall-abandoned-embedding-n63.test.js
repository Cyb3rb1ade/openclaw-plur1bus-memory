/**
 * tests/recall-abandoned-embedding-n63.test.js
 *
 * N63-E-5: a failed read of the Neo journal must not leave the query embedding,
 * which was started before it, without a handler.
 * N63-E-7: once a recall is aborted, KNOWLEDGE.md sections are no longer tried one by one.
 */

import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readNeoPrelude } from "../engine/recall/neo-prelude.js";
import { getKnowledgeChunks } from "../lib/recall-pipeline.js";
import { makeTempDir } from "./helpers/temp-dir.js";

it("a failed journal read leaves no unhandled embedding error", async (t) => {
  const unhandled = [];
  const listener = (reason) => unhandled.push(String(reason?.message ?? reason));
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  const debug = [];
  await assert.rejects(readNeoPrelude({
    neoStore: { readCandidates() { throw new Error("journal changed during tail read"); } },
    requester: { requesterAgentId: "main" },
    prompt: "What did we decide?",
    embeddings: { embedQuery: async () => { throw new Error("embedding service unavailable"); } },
    embedTimeoutMs: 1000,
    timeoutSymbol: Symbol("timeout"),
    runNeoGlobalSearch: () => null,
    logger: { debug: (line) => debug.push(line), warn() {} },
    prelude: {},
  }), /journal changed/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  assert.equal(debug.length, 1);
});

it("an aborted recall stops embedding KNOWLEDGE.md section by section", async () => {
  const workspaceDir = makeTempDir("plur1bus-knowledge-abort-");
  mkdirSync(join(workspaceDir, "memory"), { recursive: true });
  writeFileSync(join(workspaceDir, "memory", "KNOWLEDGE.md"),
    [1, 2, 3, 4].map((n) => `## Topic ${n}\nThis section is long enough to be embedded, number ${n}.\n`).join("\n"));
  const controller = new AbortController();
  let single = 0;
  const warnings = [];
  const chunks = await getKnowledgeChunks(workspaceDir, {
    async embedBatch() { controller.abort(); throw new Error("aborted"); },
    async embed() { single++; throw new Error("aborted"); },
  }, { warn: (line) => warnings.push(line) }, { agentId: "main", signal: controller.signal });
  assert.deepEqual(chunks, []);
  assert.equal(single, 0);
  assert.deepEqual(warnings, []);
});
