// N58-C-2: a verdict of a model counts for the whole memory only when the model saw the whole memory.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRefinePatch, classifyEncoding, PROMPT_TEXT_MAX } from "../lib/encoding-llm.js";
import { groupSpeakerPrefix } from "../lib/group-speaker-context.js";
import { sameEvidence, synthesisSensitivity } from "../lib/memory-merge-safety.js";
import { applyContextWeighting, applyContextWeightingToNeoLanes, buildContextPolicy, contextAllows, createOriginGate, effectiveSensitivity, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { classifySensitivityByRules, UNMARKED_VERDICT_TEXT_MAX } from "../lib/sensitivity.js";
import { createSensitivityStore, SENSITIVITY_SEGMENT_MAX } from "../lib/sensitivity-queue.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DM = "agent:main:telegram:direct:42";
const GROUP = "agent:main:telegram:group:-100";
const OTHER_GROUP = "agent:main:telegram:group:-200";
// The rules call both parts harmless; only a reader of the end sees what is private.
const FILLER = "Heute haben wir den Garten geplant, Hochbeete, Rankgitter und Erde bestellt. ";
const SECRET = "Lena hat sich heimlich in ihren Kollegen verliebt.";
const long = (chars, tail = SECRET) => FILLER.repeat(Math.ceil(chars / FILLER.length)) + tail;
const RULES_SECRET = "Das Passwort ist hunter2222.";

function setup(lines = []) {
  const baseDir = makeTempDir();
  const file = join(baseDir, "_sensitivity", "verdicts.jsonl");
  mkdirSync(join(baseDir, "_sensitivity"), { recursive: true });
  if (lines.length) writeFileSync(file, lines.map(row => `${JSON.stringify({ at: 1, ...row })}\n`).join(""));
  const open = () => createSensitivityStore({ baseDir });
  const store = open();
  const policy = sessionKey => buildContextPolicy({
    contextWeightingCfg: resolveContextWeightingConfig({}), sensitivityStore: store, sessionKey, memoryCtx: {}, agentId: "main",
  });
  return { store, open, policy, stored: () => readFileSync(file, "utf8").trim().split("\n").map(row => JSON.parse(row)) };
}

/** A model that judges each segment by what it can read in it. */
function reader({ skip = () => false } = {}) {
  const seen = [];
  return { seen, complete: async messages => {
    const parts = [...messages[1].content.matchAll(/^\[([^\]]+)\] (.*)$/gm)].map(([, id, text]) => ({ id, text }));
    seen.push(...parts);
    return JSON.stringify(Object.fromEntries(parts.filter(part => !skip(part)).map(({ id, text }) => [id, text.includes("Lena") ? "confidential" : "banal"])));
  } };
}
async function drain(store, complete, max = 60) {
  for (let i = 0; i < max && store.pending() > 0; i++) await store.processBatch({ complete });
  assert.equal(store.pending(), 0);
}
const row = (text, extra) => ({ id: "aaaa-1", text, origin: "dm", sessionKey: DM, sensitivity: "banal", sensitivitySource: "rules", ...extra });

describe("the classifier reads the whole memory", () => {
  it("keeps a memory out of groups when only its end is private", async () => {
    const { store, policy } = setup();
    const entry = row(long(700));
    assert.equal(classifySensitivityByRules(entry.text).sensitivity, "banal");
    assert.equal(contextAllows(entry, policy(GROUP)), false);
    const { seen, complete } = reader();
    await drain(store, complete);
    assert.ok(seen.some(part => part.text.includes(SECRET)), "the end was asked too");
    assert.equal(store.lookup(entry.id).sensitivity, "confidential");
    assert.equal(contextAllows(entry, policy(GROUP)), false);
  });

  it("releases a long memory once every segment is harmless, also after a restart", async () => {
    const { store, open, policy, stored } = setup();
    const entry = row(long(4000, "Fertig."));
    contextAllows(entry, policy(GROUP));
    await drain(store, reader().complete);
    assert.equal(contextAllows(entry, policy(GROUP)), true);
    assert.deepEqual(stored().map(({ id, sensitivity, full }) => ({ id, sensitivity, full })), [{ id: "aaaa-1", sensitivity: "banal", full: true }]);
    const verdict = effectiveSensitivity(entry, (...args) => open().lookup(...args));
    assert.deepEqual([verdict.sensitivity, verdict.source, verdict.partial], ["banal", "llm", undefined]);
  });

  it("covers every character, repeats the borders and never cuts a surrogate pair", async () => {
    const { store } = setup();
    const text = Array.from({ length: 700 }, (_, i) => `${i}🌱`).join("");
    store.enqueue(row(text));
    const { seen, complete } = reader();
    await drain(store, complete);
    let covered = "";
    for (const part of seen) {
      assert.ok(part.text.length <= SENSITIVITY_SEGMENT_MAX);
      assert.equal(part.text.isWellFormed(), true);
      const at = text.indexOf(part.text);
      assert.ok(at >= 0 && at <= covered.length);
      if (covered) assert.ok(covered.length - at >= 100, "neighbours overlap");
      covered = text.slice(0, at + part.text.length);
    }
    assert.equal(covered, text);
  });

  it("stores nothing while a segment is unanswered and withholds the memory for good if it stays so", async () => {
    const { store, policy } = setup();
    const entry = row(long(1500, "Fertig."));
    contextAllows(entry, policy(GROUP));
    const { complete } = reader({ skip: ({ id }) => id.endsWith("#2") });
    await store.processBatch({ complete });
    assert.equal(store.lookup(entry.id), null);
    assert.equal(store.pending(), 1);
    await drain(store, complete);
    assert.equal(store.lookup(entry.id), null, "given up without a verdict");
    assert.equal(contextAllows(entry, policy(GROUP)), false);
    // The model answers again: the memory was queued by the last appearance.
    await drain(store, reader().complete);
    assert.equal(contextAllows(entry, policy(GROUP)), true);
  });

  it("asks only the open segments again and lets other memories through", async () => {
    const { store } = setup();
    store.enqueue(row(long(1500, "Fertig.")));
    store.enqueue(row("kurz", { id: "bbbb-1" }));
    let first = true;
    const { seen, complete } = reader({ skip: ({ id }) => first && id === "aaaa-1#1" });
    assert.deepEqual(await store.processBatch({ complete }), { classified: 1, failed: 0, skipped: false });
    assert.equal(store.lookup("bbbb-1").sensitivity, "banal");
    first = false;
    seen.length = 0;
    await store.processBatch({ complete });
    assert.deepEqual(seen.map(({ id }) => id), ["aaaa-1#1"]);
    assert.equal(store.lookup("aaaa-1").sensitivity, "banal");
  });

  it("a memory with more segments than a call takes needs several calls", async () => {
    const { store } = setup();
    store.enqueue(row(long(6000)));
    const { complete } = reader();
    assert.equal((await store.processBatch({ complete, batchSize: 5 })).classified, 0);
    assert.equal(store.lookup("aaaa-1"), null);
    for (let i = 0; i < 10 && store.pending(); i++) await store.processBatch({ complete, batchSize: 5 });
    assert.equal(store.lookup("aaaa-1").sensitivity, "confidential");
  });

  it("a call that fails because of one segment still comes to an end", async () => {
    const { store } = setup();
    store.enqueue(row(long(3000)));
    store.enqueue(row("kurz", { id: "bbbb-1" }));
    const { complete } = reader();
    await drain(store, async messages => (messages[1].content.includes("Lena") ? "Dabei kann ich nicht helfen." : complete(messages)));
    assert.equal(store.lookup("aaaa-1"), null);
    assert.equal(store.lookup("bbbb-1").sensitivity, "banal");
  });

  it("a summary alone is not judged, the verdict would count for the text", () => {
    assert.equal(setup().store.enqueue({ id: "aaaa-1", summary: "Garten geplant" }), false);
  });
});

describe("rules read the full text of a memory without a level of its own", () => {
  it("a milder answer does not lower what the rules find", async () => {
    const { store, policy } = setup();
    const old = row(long(700, RULES_SECRET), { sensitivity: "", sensitivitySource: "" });
    contextAllows(old, policy(GROUP));
    await drain(store, reader().complete);
    assert.equal(store.lookup(old.id).sensitivity, "confidential");
  });
  it("a memory with a level of its own keeps the rule that the model wins", async () => {
    const { store } = setup();
    store.enqueue(row(RULES_SECRET, { sensitivity: "confidential" }));
    await drain(store, reader().complete);
    assert.equal(store.lookup("aaaa-1").sensitivity, "banal");
  });
});

describe("verdicts from before the mark", () => {
  const shown = (entry, lines, chat = GROUP) => {
    const { store, policy } = setup(lines);
    return { allowed: contextAllows(entry, policy(chat)), queued: store.pending(), store, policy };
  };
  it("a milder one does not count for a longer text: withheld and queued again", async () => {
    for (const sensitivity of ["banal", "personal"]) {
      const entry = row(long(700));
      const { allowed, queued, store, policy } = shown(entry, [{ id: entry.id, sensitivity }]);
      assert.deepEqual([allowed, queued], [false, 1]);
      await drain(store, reader().complete);
      assert.equal(contextAllows(entry, policy(GROUP)), false);
    }
  });
  it("is judged again exactly once", async () => {
    const entry = row(long(700, "Fertig."));
    const { store, policy } = shown(entry, [{ id: entry.id, sensitivity: "banal" }]);
    await drain(store, reader().complete);
    assert.equal(contextAllows(entry, policy(GROUP)), true);
    assert.equal(store.enqueue(entry), false);
  });
  it("still counts at the old limit, and the group header does not", () => {
    const text = "x".repeat(UNMARKED_VERDICT_TEXT_MAX);
    const lines = [{ id: "aaaa-1", sensitivity: "banal" }];
    assert.deepEqual([shown(row(text), lines).allowed, shown(row(text), lines).queued], [true, 0]);
    assert.equal(shown(row(`${text}x`), lines).allowed, false);
    const speaker = { origin: "group", sessionKey: OTHER_GROUP, speakerName: "Jonas", groupTitle: "Garten" };
    assert.equal(shown(row(groupSpeakerPrefix(speaker) + text, speaker), lines).allowed, true);
  });
  it("confidential stays confidential and is not asked again", () => {
    const { allowed, queued } = shown(row(long(700)), [{ id: "aaaa-1", sensitivity: "confidential" }]);
    assert.deepEqual([allowed, queued], [false, 0]);
  });
  it("in a direct chat the level of the rules counts again; an unclassified memory waits for its new verdict", () => {
    const group = { origin: "group", sessionKey: OTHER_GROUP };
    const lines = [{ id: "aaaa-1", sensitivity: "banal" }];
    assert.equal(shown(row(long(700), group), lines, DM).allowed, true);
    const old = shown(row(long(700), { ...group, sensitivity: "", sensitivitySource: "" }), lines, DM);
    assert.deepEqual([old.allowed, old.queued], [false, 1]);
  });
  it("an entry without its text is not taken for a short one", () => {
    for (const text of [undefined, ""]) assert.equal(shown(row(text, { summary: "Garten" }), [{ id: "aaaa-1", sensitivity: "banal" }]).allowed, false);
    assert.equal(shown(row(undefined, { sensitivitySource: "llm" }), []).allowed, false);
  });
  it("holds for Neo items and for the gate of the recall arms", () => {
    const { store, policy } = setup([{ id: "aaaa-1", sensitivity: "banal" }]);
    const item = { id: "aaaa-1", statement: long(700), origin: { sessionKey: DM }, sensitivity: "banal", sensitivitySource: "rules" };
    assert.deepEqual(applyContextWeightingToNeoLanes({ facts: [{ item, score: 1 }] }, policy(GROUP)).lanes.facts, []);
    assert.equal(store.pending(), 1);
    const second = setup([{ id: "aaaa-1", sensitivity: "banal" }]);
    const gate = createOriginGate(second.policy(GROUP));
    assert.equal(gate.admits(row(long(700))), false);
    gate.queueClassification(5);
    assert.equal(second.store.pending(), 1);
  });
});

describe("the verdict in the row (emotion refine)", () => {
  const callLlm = sensitivity => async () => JSON.stringify({ importance: 0.5, intensity: 0, dominant: "neutral", emotions: {}, sensitivity });
  const refine = async (text, sensitivity) => {
    // The job cuts the text before the call, as engine/jobs/internal-job-bodies.js does.
    const encoding = await classifyEncoding(text.slice(0, 2000), { callLlm: callLlm(sensitivity) });
    return buildRefinePatch({ text, importance: 0.5, sensitivity: "confidential" }, encoding, 1);
  };
  it("a milder answer about the start of a longer text is not stored", async () => {
    for (const sensitivity of ["banal", "personal"]) {
      const patch = await refine(long(2100), sensitivity);
      assert.equal(Object.hasOwn(patch, "sensitivity"), false);
      assert.equal(Object.hasOwn(patch, "sensitivitySource"), false);
      assert.equal(patch.importance, 0.5, "the rest of the answer is kept");
    }
    assert.equal((await refine(long(2100), "confidential")).sensitivity, "confidential");
    const whole = await refine("x".repeat(PROMPT_TEXT_MAX), "banal");
    assert.deepEqual([whole.sensitivity, whole.sensitivitySource], ["banal", "llm"]);
  });

  it("rows stored that way are withheld in groups, queued, and shown after a full verdict", async () => {
    const { store, policy } = setup();
    const entry = row(long(2100, "Fertig."), { sensitivitySource: "llm" });
    assert.equal(contextAllows(entry, policy(GROUP)), false);
    assert.equal(store.pending(), 1);
    await drain(store, reader().complete);
    assert.equal(contextAllows(entry, policy(GROUP)), true);
    assert.equal(contextAllows(row("x".repeat(2000), { id: "cccc-1", sensitivitySource: "llm" }), policy(GROUP)), true, "the model saw all of it");
  });

  it("outside groups the rules decide again about such a row", () => {
    const { store, policy } = setup();
    const group = { origin: "group", sessionKey: OTHER_GROUP, sensitivitySource: "llm" };
    assert.equal(contextAllows(row(long(2100), group), policy(DM)), true);
    assert.equal(contextAllows(row(long(2100, RULES_SECRET), group), policy(DM)), false);
    assert.equal(store.pending(), 1, "only the withheld one is asked again");
  });
});

describe("merged memories", () => {
  const lookup = store => (...args) => store.lookup(...args);
  it("a synthesis of an unclassified source does not rely on a verdict about its start", () => {
    const { store } = setup([{ id: "aaaa-1", sensitivity: "banal" }]);
    const source = row(long(700), { sensitivity: "", sensitivitySource: "" });
    assert.equal(synthesisSensitivity([source], "Garten geplant", store).sensitivity, "confidential");
    assert.equal(synthesisSensitivity([{ ...source, text: "kurz" }], "Garten geplant", store).sensitivity, "banal");
  });
  it("the merged memory itself is judged again, a confidential parent keeps it withheld", async () => {
    const merged = row(long(700, "Fertig."), { mergedFrom: '["dddd-1","valid-time:0:0"]' });
    const one = setup([{ id: "aaaa-1", sensitivity: "banal" }]);
    assert.equal(contextAllows(merged, one.policy(GROUP)), false);
    await drain(one.store, reader().complete);
    assert.equal(contextAllows(merged, one.policy(GROUP)), true);
    const two = setup([{ id: "dddd-1", sensitivity: "confidential" }, { id: "aaaa-1", sensitivity: "banal", full: true }]);
    assert.equal(contextAllows(merged, two.policy(GROUP)), false);
    assert.equal(two.store.pending(), 0);
  });
  it("a kept duplicate is at least as protected as before", () => {
    const { store } = setup([{ id: "aaaa-1", sensitivity: "banal" }]);
    assert.equal(sameEvidence(row(long(700), { sensitivity: "personal" }), { origin: "dm", sensitivity: "personal" }, lookup(store)), true);
    assert.equal(sameEvidence(row("kurz", { sensitivity: "personal" }), { origin: "dm", sensitivity: "personal" }, lookup(store)), false);
  });
});

it("the weighting of a passed hit is unchanged", () => {
  const { policy } = setup([{ id: "aaaa-1", sensitivity: "banal", full: true }]);
  const { results, counts } = applyContextWeighting([{ entry: row(long(700, "Fertig.")), score: 1 }], policy(GROUP));
  assert.equal(results[0].weightedScore, 0.35);
  assert.equal(counts.queued, 0);
});
