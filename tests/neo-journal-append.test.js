import assert from "node:assert/strict";
import fs, { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

import { summarizeNeoStore } from "../engine/commands/command-helpers.js";
import { runProactiveCheck } from "../lib/jobs/proactive-check.js";
import { archiveNeoLines, createNeoStore, transitionRecordStatus } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const now = Date.UTC(2027, 0, 18, 9);
const requester = { requesterAgentId: "main", requesterWorkspaceKey: "main" };
const base = { workspaceKey: "main", agentId: "main", visibility: { scope: "agent_private", agentId: "main" }, createdAt: new Date(now - 3_600_000).toISOString() };
const turn = (id, content) => ({ ...base, id, role: "user", content });
const candidate = (id, statement) => ({ ...base, id, statement, category: "project_fact", status: "candidate" });

test("a line cut off by a failed append does not swallow the next record", () => {
  const store = createNeoStore(makeTempDir(), "main");
  store.appendTurns([turn("t1", "eins")]);
  store.appendCandidates([candidate("c1", "Der erste Punkt steht")]);
  for (const path of [store.paths.turns, store.paths.candidates, store.paths.candidateIndex]) appendFileSync(path, '{"id":"torn","sta');
  store.appendTurns([turn("t2", "zwei")]);
  store.appendCandidates([candidate("c2", "Der zweite Punkt steht")]);
  assert.deepEqual(store.readTurns(10, requester).map(item => item.id), ["t1", "t2"]);
  assert.deepEqual(store.readCandidates(10, requester).map(item => item.id), ["c1", "c2"]);
  assert.deepEqual([...store.readCandidateIndex().entries.keys()], ["c1", "c2"]);
  assert.doesNotMatch(readFileSync(store.paths.turns, "utf8"), /\n\n/);
});

test("an archive write that fails half way leaves the archive readable", (t) => {
  const dir = makeTempDir();
  const journal = join(dir, "turn-journal.jsonl");
  archiveNeoLines(journal, ['{"id":"a"}'], now);
  const append = t.mock.method(fs, "appendFileSync", (file, data) => {
    append.mock.restore();
    syncBuiltinESMExports();
    appendFileSync(file, data.subarray(0, 12));
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  assert.throws(() => archiveNeoLines(journal, ['{"id":"b"}'], now), { code: "ENOSPC" });
  archiveNeoLines(journal, ['{"id":"b"}'], now);
  const [file] = readdirSync(join(dir, "archive"));
  assert.equal(gunzipSync(readFileSync(join(dir, "archive", file))).toString(), '{"id":"a"}\n{"id":"b"}\n');
});

test("an embedded turn counts once for the proactive check", async () => {
  const store = createNeoStore(makeTempDir(), "main");
  store.appendCaptureBatch({ turns: [turn("t1", "Umzugskartons bestellen"), turn("t2", "Umzugskartons packen")] });
  const { processed } = await store.drainEmbeddingQueue({ embedder: async () => [1, 0], dimensions: 2 });
  assert.equal(processed, 2);
  const turns = store.readTurns(10, requester);
  assert.deepEqual(turns.map(item => [item.id, item.embeddingStatus]), [["t1", "fresh"], ["t2", "fresh"]]);
  // Three mentions make a pattern; here are two.
  const result = await runProactiveCheck(store, "main", { workspaceDir: makeTempDir(), workspaceKey: "main", now });
  assert.equal(result.patternsFound, 0);
});

test("N57-D-9 the store status counts entries, not their revisions", () => {
  const store = createNeoStore(makeTempDir(), "main");
  const candidates = [candidate("c1", "Der erste Punkt steht"), candidate("c2", "Der zweite Punkt steht")];
  const card = { ...base, id: "b1", statement: "Antwortet knapp", status: "candidate" };
  store.appendTurns([turn("t1", "eins")]);
  store.appendCandidates(candidates);
  store.appendBehaviorCards([card]);
  store.appendCandidates([transitionRecordStatus(candidates[0], "active", { now: "2027-01-18T09:01:00.000Z" })]);
  store.appendCandidates([transitionRecordStatus(candidates[0], "promoted", { now: "2027-01-18T09:02:00.000Z" })]);
  store.appendBehaviorCards([transitionRecordStatus(card, "active", { now: "2027-01-18T09:03:00.000Z" })]);
  assert.equal(store.readCandidates(10, requester).length, 4);
  assert.equal(store.readBehaviorCards(10, requester).length, 2);
  const { turns, candidates: counted, behaviorCards } = summarizeNeoStore(store, requester);
  assert.deepEqual({ turns, counted, behaviorCards }, { turns: 1, counted: 2, behaviorCards: 1 });
});
