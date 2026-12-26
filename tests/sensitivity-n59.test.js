// N59-C-1, C-2, C-4: which of several verdicts counts, and for which text.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRefinePatch } from "../lib/encoding-llm.js";
import { synthesisSensitivity } from "../lib/memory-merge-safety.js";
import { MERGED_RECORDS, applyContextWeighting, buildContextPolicy, contextAllows, effectiveSensitivity, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { fuseIdentityResults } from "../lib/providers/embedding-identity.js";
import { applyAutoRecallPolicy, createAutoRecallPolicy, mergeNamespaceRecallResults } from "../lib/recall-pipeline.js";
import { mergeTurnParts } from "../lib/recall-turn-merge.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DM = "agent:main:telegram:direct:42";
const FOREIGN_DM = "agent:main:telegram:direct:77";
const GROUP = "agent:main:telegram:group:-100";
const MESSAGE = `msg-${"a".repeat(64)}`;
const verdict = (id, sensitivity) => ({ id, sensitivity, source: "llm", full: true });
const row = (id, extra) => ({ id, text: `Notiz ${id}.`, origin: "dm", sessionKey: DM, sensitivity: "personal", sensitivitySource: "rules", ...extra });
const part = (id, createdAt, extra) => ({ score: 0.8, entry: row(id, {
  agentId: "main", sourceMessageRole: "user", sourceTurnId: "turn", sourceMessageId: MESSAGE, createdAt, ...extra,
}) });

function setup(...lines) {
  const baseDir = makeTempDir();
  mkdirSync(join(baseDir, "_sensitivity"), { recursive: true });
  writeFileSync(join(baseDir, "_sensitivity", "verdicts.jsonl"), lines.map((line) => `${JSON.stringify({ at: 1, ...line })}\n`).join(""));
  const store = createSensitivityStore({ baseDir });
  const lookup = (...args) => store.lookup(...args);
  const policy = (sessionKey) => buildContextPolicy({
    contextWeightingCfg: resolveContextWeightingConfig({}), sensitivityStore: store, sessionKey, memoryCtx: {}, agentId: "main",
  });
  return { baseDir, store, lookup, policy };
}

describe("N59-C-1: two models disagree", () => {
  it("keeps a memory confidential, whichever of them said so", () => {
    const { lookup, policy } = setup(verdict("a", "banal"), verdict("b", "confidential"));
    const column = row("a", { sensitivity: "confidential", sensitivitySource: "llm" });
    const side = row("b", { sensitivity: "banal", sensitivitySource: "llm" });
    for (const entry of [column, side]) {
      assert.deepEqual(effectiveSensitivity(entry, lookup), { sensitivity: "confidential", source: "llm" });
      assert.equal(contextAllows(entry, policy(GROUP)), false);
      assert.equal(contextAllows(entry, policy(FOREIGN_DM)), false);
      assert.equal(contextAllows(entry, policy(DM)), true);
    }
  });

  it("lets a model lift what only the rules called confidential", () => {
    const { lookup } = setup(verdict("a", "personal"));
    assert.equal(effectiveSensitivity(row("a", { sensitivity: "confidential" }), lookup).sensitivity, "personal");
  });

  it("stores the verdict of a source so that no later answer about the new text lifts it", () => {
    const { lookup, store } = setup(verdict("old", "confidential"), verdict("new", "banal"), verdict("child", "banal"));
    const stored = synthesisSensitivity([row("old")], "Notiz neu.", store);
    assert.deepEqual(stored, { sensitivity: "confidential", sensitivitySource: "llm" });
    assert.equal(effectiveSensitivity(row("new", stored), lookup).sensitivity, "confidential");
    // A second generation knows the first source only through the replacement.
    const child = row("child", { mergedFrom: JSON.stringify(["old"]) });
    assert.deepEqual(synthesisSensitivity([child], "Notiz neu.", store), stored);
    assert.equal(synthesisSensitivity([row("x")], "Notiz neu.", store).sensitivitySource, "rules", "a harmless verdict is never inherited as one of a model");
  });

  it("is not replaced by a milder answer of the refinement", () => {
    const judged = { id: "a", text: "Notiz.", sensitivity: "confidential", sensitivitySource: "llm" };
    const refined = (entry, sensitivity) => buildRefinePatch(entry, { ok: true, importance: 0.5, reason: "test", emotion: {}, sensitivity });
    assert.equal("sensitivity" in refined(judged, "banal"), false);
    assert.equal(refined({ ...judged, sensitivitySource: "rules" }, "banal").sensitivity, "banal");
    assert.equal(refined({ ...judged, sensitivity: "personal" }, "confidential").sensitivity, "confidential");
  });
});

describe("N59-C-2: parts of one message joined in recall", () => {
  const joined = (...parts) => {
    const { results, merged } = mergeTurnParts(parts);
    assert.equal(merged, parts.length - 1);
    return results;
  };
  const weigh = (results, policy) => {
    const queued = [];
    const out = applyContextWeighting(results, { ...policy, enqueueClassification: (entry) => queued.push([entry.id, entry.text]) });
    return { shown: out.results.length, queued };
  };

  it("is as confidential as its strictest part, not as its first", () => {
    const { lookup, policy } = setup(verdict("a", "banal"), verdict("b", "confidential"));
    const results = joined(part("a", 10), part("b", 20));
    assert.equal(effectiveSensitivity(results[0].entry, lookup).sensitivity, "confidential");
    assert.deepEqual(weigh(results, policy(GROUP)), { shown: 0, queued: [] });
    assert.equal(weigh(results, policy(FOREIGN_DM)).shown, 0);
    assert.equal(weigh(results, policy(DM)).shown, 1, "at home it is shown");
  });

  it("asks only about the part without a verdict, with its own text under its own id", () => {
    const { store, policy } = setup(verdict("a", "banal"));
    const results = joined(part("a", 10), part("b", 20));
    assert.deepEqual(weigh(results, policy(GROUP)), { shown: 0, queued: [["b", "Notiz b."]] });
    assert.equal(weigh(results, policy(FOREIGN_DM)).shown, 1, "the rules are enough outside groups");
    applyContextWeighting(results, policy(GROUP));
    assert.equal(store.pending(), 1);
  });

  it("is shown in a group once every part was judged harmless", () => {
    const { lookup, policy } = setup(verdict("a", "banal"), verdict("b", "personal"));
    const results = joined(part("a", 10), part("b", 20));
    assert.deepEqual(effectiveSensitivity(results[0].entry, lookup), { sensitivity: "personal", source: "llm" });
    assert.deepEqual(weigh(results, policy(GROUP)), { shown: 1, queued: [] });
  });

  it("counts as not classified while one part is not", () => {
    const { lookup, policy } = setup(verdict("a", "banal"));
    const legacy = { sensitivity: "", sensitivitySource: "" };
    const results = joined(part("a", 10, legacy), part("b", 20, legacy));
    assert.equal(effectiveSensitivity(results[0].entry, lookup).sensitivity, "");
    assert.deepEqual(weigh(results, policy(FOREIGN_DM)), { shown: 0, queued: [] });
    assert.deepEqual(weigh(results, policy(GROUP)), { shown: 0, queued: [["b", "Notiz b."]] });
  });

  it("keeps the parts through every step between the join and the weighting", () => {
    const { policy } = setup(verdict("a", "banal"), verdict("b", "confidential"), verdict("c", "banal"));
    const memories = joined(part("a", 10), part("b", 20));
    const hit = { score: 0.5, entry: row("c") };
    const fused = fuseIdentityResults([
      { identityId: "one", namespace: "n1", memories }, { identityId: "two", namespace: "n2", memories: [hit] },
    ]);
    const policyRules = createAutoRecallPolicy({ query: "Frage", qualityWeighting: { enabled: true } });
    const merged = mergeNamespaceRecallResults([{ ...fused[0], memories: applyAutoRecallPolicy(fused[0].memories, policyRules) }], { maxOut: 10, dedupEnabled: true });
    const entry = merged.memories.find((item) => item.entry.id === "a").entry;
    assert.deepEqual(entry[MERGED_RECORDS].map(({ id }) => id), ["a", "b"]);
    assert.deepEqual(applyContextWeighting(merged.memories, policy(GROUP)).results.map((item) => item.entry.id), ["c"]);
  });

  it("takes the parts from the join only, never from a stored row", () => {
    const { lookup } = setup(verdict("a", "confidential"));
    const harmless = [{ id: "z", text: "x", sensitivity: "banal", sensitivitySource: "llm" }];
    const forged = JSON.parse(JSON.stringify(row("a", { mergedRecords: harmless, "Symbol(plur1bus.mergedRecords)": harmless, mergedTurnPartIds: ["z"] })));
    assert.equal(effectiveSensitivity(forged, lookup).sensitivity, "confidential");
  });
});

describe("N59-C-4: a shared copy and its original", () => {
  const copy = (extra) => row("copy", { scope: "workspace", sourceMemoryId: "original", sourceAgentId: "main", ...extra });

  it("inherits a confidential verdict of the background check, also a later one", () => {
    const { lookup, policy } = setup(verdict("original", "confidential"), verdict("copy", "banal"));
    for (const entry of [copy(), copy({ sensitivity: "banal", sensitivitySource: "llm" })]) {
      assert.deepEqual(effectiveSensitivity(entry, lookup), { sensitivity: "confidential", source: "llm" });
      for (const key of [GROUP, FOREIGN_DM]) assert.equal(contextAllows(entry, policy(key)), false);
    }
  });

  it("needs a verdict of its own when the original was judged harmless", () => {
    const { lookup, policy } = setup(verdict("original", "banal"));
    assert.deepEqual(effectiveSensitivity(copy(), lookup), { sensitivity: "personal", source: "rules" });
    assert.equal(contextAllows(copy(), policy(GROUP)), false);
    assert.equal(contextAllows(copy(), policy(FOREIGN_DM)), true);
  });

  it("follows a confidential verdict that the refinement gives the original after the copy was made", () => {
    const { baseDir, store, lookup, policy } = setup();
    assert.equal(contextAllows(copy(), policy(FOREIGN_DM)), true);
    store.recordConfidential("original");
    store.recordConfidential("original");
    for (const read of [lookup, createSensitivityStore({ baseDir }).lookup]) {
      assert.equal(effectiveSensitivity(copy(), read).sensitivity, "confidential");
    }
    assert.equal(contextAllows(copy(), policy(FOREIGN_DM)), false);
  });

  it("keeps that verdict when a milder answer was already on its way", async () => {
    const { store, lookup } = setup();
    store.enqueue(row("original"), "main");
    await store.processBatch({ complete: async () => {
      store.recordConfidential("original");
      return JSON.stringify({ original: "banal" });
    } });
    assert.equal(lookup("original").sensitivity, "confidential");
    assert.equal(store.pending(), 0);
  });
});
