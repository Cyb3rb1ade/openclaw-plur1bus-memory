/**
 * tests/recall-context-7212.test.js — 7.21.2: weighting recall hits by
 * origin, the confidentiality filter, the foreign cap, the background
 * classification queue.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";

import {
  applyContextWeighting,
  applyContextWeightingToNeoLanes,
  buildContextPolicy,
  chatContextFromSessionKey,
  contextAllows,
  isOwnerDirectChat,
  originRelation,
  resolveContextWeightingConfig,
} from "../lib/recall-context.js";
import { classifySensitivityByRules } from "../lib/sensitivity.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";

const DM_CHRISTIAN = "agent:main:telegram:default:direct:55500111:thread:55500111:64934";
const DM_OTHER = "agent:main:telegram:default:direct:99999999";
const GROUP = "agent:main:telegram:group:-1003830000333:topic:5778";
const GROUP_B = "agent:main:telegram:group:-1009999999999";
const config = resolveContextWeightingConfig(undefined);

describe("chatContextFromSessionKey", () => {
  it("whole DM and whole group, without thread or topic", () => {
    assert.deepEqual(chatContextFromSessionKey(DM_CHRISTIAN), { kind: "direct", chatKey: "telegram:default:direct:55500111" });
    assert.deepEqual(chatContextFromSessionKey("agent:main:telegram:default:direct:55500111"), { kind: "direct", chatKey: "telegram:default:direct:55500111" });
    assert.deepEqual(chatContextFromSessionKey(GROUP), { kind: "group", chatKey: "telegram:group:-1003830000333" });
    assert.deepEqual(chatContextFromSessionKey("agent:main:telegram:group:-1003830000333"), { kind: "group", chatKey: "telegram:group:-1003830000333" });
    assert.deepEqual(chatContextFromSessionKey("agent:main:discord:channel:123"), { kind: "channel", chatKey: "discord:channel:123" });
    assert.equal(chatContextFromSessionKey("agent:main:main").kind, "unknown");
    assert.equal(chatContextFromSessionKey("").kind, "unknown");
  });
});

describe("originRelation", () => {
  const dm = { ...chatContextFromSessionKey(DM_CHRISTIAN), ownerDirect: true };
  const group = chatContextFromSessionKey(GROUP);
  it("same chat by session key, foreign DM, other group, group in DM", () => {
    assert.equal(originRelation({ sessionKey: "agent:main:telegram:default:direct:55500111:thread:55500111:1" }, dm), "sameChat");
    assert.equal(originRelation({ sessionKey: DM_OTHER }, dm), "foreignDirect");
    assert.equal(originRelation({ sessionKey: DM_CHRISTIAN }, group), "foreignDirect");
    assert.equal(originRelation({ sessionKey: GROUP_B }, group), "otherGroup");
    assert.equal(originRelation({ sessionKey: GROUP }, dm), "groupInDirect");
  });
  it("N55-D-7 a direct key without a provider still names the person", () => {
    assert.equal(originRelation({ origin: "dm", sessionKey: "agent:main:direct:99999999" }, dm), "foreignDirect");
    assert.equal(originRelation({ origin: "dm", sessionKey: "agent:main:direct:55500111" }, dm), "sameChat");
    assert.equal(originRelation({ origin: "dm", sessionKey: "agent:main:main" }, dm), "sameChat");
  });
  it("legacy rows (no sessionKey): origin dm is the owner DM, a foreign DM in groups; the rest unknown", () => {
    assert.equal(originRelation({ origin: "dm" }, dm), "sameChat");
    assert.equal(originRelation({ origin: "dm" }, { ...dm, ownerDirect: false }), "unknown");
    assert.equal(originRelation({ origin: "dm" }, group), "foreignDirect");
    assert.equal(originRelation({ origin: "group" }, dm), "groupInDirect");
    assert.equal(originRelation({ origin: "dream" }, dm), "unknown");
  });
});

describe("applyContextWeighting", () => {
  const row = (id, score, entry) => ({ entry: { id, ...entry }, score, rerankScore: score });
  const banal = { sensitivity: "banal", sensitivitySource: "rules" };

  it("in the owner DM: own rows full, group knowledge slightly down, confidential foreign out", () => {
    const request = { ...chatContextFromSessionKey(DM_CHRISTIAN), ownerDirect: true };
    const { results, counts } = applyContextWeighting([
      row("own", 0.5, { origin: "dm" }),
      row("group", 0.6, { sessionKey: GROUP, ...banal }),
      row("secret", 0.9, { sessionKey: GROUP, sensitivity: "confidential", sensitivitySource: "rules" }),
      row("unclassified", 0.95, { sessionKey: GROUP }),
    ], { request, config });
    assert.deepEqual(results.map((r) => r.entry.id), ["group", "own"]);
    assert.ok(Math.abs(results[0].weightedScore - 0.6 * 0.85) < 1e-12);
    assert.deepEqual(counts, { same: 1, foreignPassed: 1, downweighted: 1, filteredConfidential: 2, filteredSuspect: 0, queued: 0, capped: 0 });
  });

  it("in a group: DM memories need an LLM verdict; without one they are held back and queued", () => {
    const queued = [];
    const request = chatContextFromSessionKey(GROUP);
    const { results, counts } = applyContextWeighting([
      row("groupOwn", 0.3, { sessionKey: GROUP }),
      row("dmRules", 0.9, { origin: "dm", ...banal }),
      row("dmLlm", 0.95, { origin: "dm", text: "Eva mag Tee", sensitivity: "personal", sensitivitySource: "llm" }),
      row("dmUnclassified", 0.99, { origin: "dm", text: "x" }),
    ], { request, config, enqueueClassification: (e) => queued.push(e.id) });
    assert.deepEqual(results.map((r) => r.entry.id), ["dmLlm", "groupOwn"]);
    assert.ok(Math.abs(results[0].weightedScore - 0.95 * 0.35) < 1e-12, "a strong DM hit still makes it, weighted down");
    assert.deepEqual(queued.sort(), ["dmRules", "dmUnclassified"]);
    assert.equal(counts.queued, 2);
  });

  it("a sidecar LLM verdict wins over the row", () => {
    const request = chatContextFromSessionKey(GROUP);
    const lookup = (id) => (id === "dm" ? { sensitivity: "banal", source: "llm" } : null);
    const { results } = applyContextWeighting([row("dm", 0.9, { origin: "dm", text: "Eva mag Tee" })], { request, config, sensitivityLookup: lookup });
    assert.equal(results.length, 1);
    const confidential = (id) => (id === "dm" ? { sensitivity: "confidential", source: "llm" } : null);
    assert.equal(applyContextWeighting([row("dm", 0.9, { origin: "dm", ...banal })], { request: chatContextFromSessionKey(DM_OTHER), config, sensitivityLookup: confidential }).results.length, 0);
  });

  it("caps foreign memories per block (within the visible places)", () => {
    const request = { ...chatContextFromSessionKey(DM_CHRISTIAN), ownerDirect: true };
    const rows = Array.from({ length: 8 }, (_, i) => row(`g${i}`, 0.9 - i * 0.01, { sessionKey: GROUP, ...banal }));
    rows.push(row("own", 0.1, { origin: "dm" }));
    const { results, counts } = applyContextWeighting(rows, { request, config, limit: 30 });
    assert.equal(results.filter((r) => r.contextRelation !== "sameChat").length, 5);
    assert.equal(counts.capped, 3);
    assert.ok(results.some((r) => r.entry.id === "own"));
  });

  it("weights and cap come from the config; enabled=false changes nothing", () => {
    const custom = resolveContextWeightingConfig({ weights: { groupInDirect: 0.5, bogus: 3 }, maxForeignPerBlock: 1 });
    assert.equal(custom.weights.groupInDirect, 0.5);
    assert.equal(custom.maxForeignPerBlock, 1);
    const list = [row("a", 0.5, { sessionKey: GROUP })];
    assert.equal(applyContextWeighting(list, { request: chatContextFromSessionKey(DM_OTHER), config: resolveContextWeightingConfig(false) }).results, list);
  });
});

describe("Neo lanes and single memories", () => {
  it("N54-C-1 a session without a chat does not turn an owner memory into a foreign one", () => {
    const request = { ...chatContextFromSessionKey(DM_CHRISTIAN), ownerDirect: true };
    for (const sessionKey of ["agent:main:main", "agent:main:cron:job-1", "agent:main:heartbeat"]) {
      assert.equal(contextAllows({ id: "x", origin: "dm", sessionKey }, { request, config }), true, sessionKey);
    }
  });

  it("Neo items without session key are treated like legacy DM rows", () => {
    const lanes = {
      facts: [
        { item: { id: "n1", statement: "Eva mag Tee", origin: {} }, score: 0.8 },
        { item: { id: "n2", statement: "Gruppenthema", origin: { sessionKey: GROUP }, sensitivity: "banal", sensitivitySource: "rules" }, score: 0.5 },
      ],
    };
    const inOwnerDm = applyContextWeightingToNeoLanes(lanes, { request: { ...chatContextFromSessionKey(DM_CHRISTIAN), ownerDirect: true }, config });
    assert.deepEqual(inOwnerDm.lanes.facts.map((r) => r.item.id), ["n1", "n2"]);
    assert.ok(Math.abs(inOwnerDm.lanes.facts[1].score - 0.5 * 0.85) < 1e-12);
    const inGroup = applyContextWeightingToNeoLanes(lanes, { request: chatContextFromSessionKey(GROUP), config });
    assert.deepEqual(inGroup.lanes.facts.map((r) => r.item.id), ["n2"]);
  });

  it("contextAllows gates CRR and lens additions", () => {
    const policy = { request: chatContextFromSessionKey(GROUP), config };
    assert.equal(contextAllows({ id: "x", sessionKey: GROUP }, policy), true);
    assert.equal(contextAllows({ id: "y", origin: "dm", sensitivity: "banal", sensitivitySource: "rules" }, policy), false);
  });
});

describe("owner DM and policy", () => {
  const hostConfig = { channels: { telegram: { accounts: { default: { allowFrom: [55500111] }, bernhardine: { allowFrom: [1210000111, 1] } } } } };
  it("needs a proved sender, a direct chat and the single allowed person (or configured owners)", () => {
    const base = { sessionKey: DM_CHRISTIAN, userPrincipal: "user:v1:abc", agentId: "main", hostConfig };
    assert.equal(isOwnerDirectChat(base), true);
    assert.equal(isOwnerDirectChat({ ...base, userPrincipal: "" }), false, "unproved sender");
    assert.equal(isOwnerDirectChat({ ...base, sessionKey: GROUP }), false);
    assert.equal(isOwnerDirectChat({ ...base, sessionKey: "agent:bernhardine:telegram:bernhardine:direct:1210000111" }), false, "allowlist with two people");
    assert.equal(isOwnerDirectChat({ ...base, sessionKey: "agent:bernhardine:telegram:bernhardine:direct:1210000111", owners: { main: ["x"] }, agentId: "bernhardine" }), false);
    assert.equal(isOwnerDirectChat({ ...base, sessionKey: "agent:bernhardine:telegram:bernhardine:direct:1210000111", owners: { bernhardine: ["telegram:1210000111"] }, agentId: "bernhardine" }), true);
  });

  it("no policy for unknown chats (CLI, webchat) or when disabled", () => {
    assert.equal(buildContextPolicy({ contextWeightingCfg: config, sessionKey: "agent:main:main" }), null);
    assert.equal(buildContextPolicy({ contextWeightingCfg: resolveContextWeightingConfig(false), sessionKey: GROUP }), null);
    assert.equal(buildContextPolicy({ contextWeightingCfg: config, sessionKey: GROUP }).request.kind, "group");
  });
});

describe("sensitivity queue", () => {
  it("queues once, classifies in one LLM call per batch, persists verdicts in the sidecar only", async (t) => {
    const dir = makeTempDir("plur1bus-sens-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = createSensitivityStore({ baseDir: dir });
    assert.equal(store.enqueue({ id: "a", text: "Eva hat Geburtstag" }), true);
    assert.equal(store.enqueue({ id: "a", text: "Eva hat Geburtstag" }), false, "deduplicated");
    store.enqueue({ id: "b", text: "Diagnose beim Arzt" });
    store.enqueue({ id: "c", text: "" });
    let calls = 0;
    const result = await store.processBatch({ complete: async () => { calls++; return '{"a":"personal","b":"confidential"}'; } });
    assert.equal(calls, 1);
    assert.deepEqual(result, { classified: 2, failed: 0, skipped: false });
    assert.equal(store.lookup("a").sensitivity, "personal");
    assert.equal(store.pending(), 0);
    const reread = createSensitivityStore({ baseDir: dir });
    assert.equal(reread.lookup("b").sensitivity, "confidential");
    assert.doesNotMatch(readFileSync(join(dir, "_sensitivity", "verdicts.jsonl"), "utf8"), /Geburtstag|Diagnose/, "no memory text on disk");
  });

  it("one batch holds one agent's items, the call gets that agent", async () => {
    const store = createSensitivityStore({ baseDir: "" });
    store.enqueue({ id: "m1", text: "a b" }, "main");
    store.enqueue({ id: "b1", text: "c d" }, "bernhardine");
    store.enqueue({ id: "m2", text: "e f" }, "main");
    const seen = [];
    await store.processBatch({ complete: async (messages, agentId) => { seen.push([agentId, messages[1].content.match(/\[(\w+)\]/g).join(",")]); return '{"m1":"banal","m2":"banal"}'; } });
    assert.deepEqual(seen, [["main", "[m1],[m2]"]]);
    assert.equal(store.pending(), 1);
  });

  it("a failed call keeps the queue", async () => {
    const store = createSensitivityStore({ baseDir: "" });
    store.enqueue({ id: "a", text: "x y" });
    await store.processBatch({ complete: async () => { throw new Error("down"); } });
    assert.equal(store.pending(), 1);
  });

  /** A model that answers nothing usable as soon as `refuse` matches the request. */
  const model = (refuse, how = () => "Dabei kann ich nicht helfen.") => {
    const calls = [];
    return { calls, complete: async (messages, agentId) => {
      const ids = [...messages[1].content.matchAll(/\[([\w-]+)\]/g)].map((match) => match[1]);
      calls.push([agentId, ids]);
      if (refuse(ids)) return how();
      return JSON.stringify(Object.fromEntries(ids.map((id) => [id, "banal"])));
    } };
  };

  for (const [name, how] of [
    ["a refusal", undefined],
    ["a refusal as JSON", () => '{"error":"content_filter"}'],
    ["an error", () => { throw new Error("400 content_filter"); }],
  ]) {
    it(`N57-C-6: one text that always ends in ${name} holds up no other one, comes to an end and stays without a verdict`, async (t) => {
      const dir = makeTempDir("plur1bus-sens-");
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const store = createSensitivityStore({ baseDir: dir });
      const good = Array.from({ length: 24 }, (_, i) => `m${i}`);
      store.enqueue({ id: "bad", text: "schwierig" }, "main");
      for (const id of good) store.enqueue({ id, text: `Notiz ${id}` }, "main");
      store.enqueue({ id: "b1", text: "Notiz" }, "bernhardine");
      const { complete, calls } = model((ids) => ids.includes("bad"), how);

      await store.processBatch({ complete });
      await store.processBatch({ complete });
      await store.processBatch({ complete });
      assert.equal(store.lookup("b1")?.sensitivity, "banal", "the other agent is not held up");
      let runs = 3;
      for (; store.pending() > 0 && runs < 40; runs++) await store.processBatch({ complete });
      assert.equal(store.pending(), 0, "the queue empties");
      assert.ok(good.every((id) => store.lookup(id)?.sensitivity === "banal"));
      assert.equal(calls.filter(([, ids]) => ids.length === 1 && ids[0] === "bad").length, 3);
      assert.equal(store.lookup("bad"), null, "given up is not harmless");
      assert.doesNotMatch(readFileSync(join(dir, "_sensitivity", "verdicts.jsonl"), "utf8"), /"bad"|"probe"/);

      // Seen again in a group: asked alone, so the others go through at once.
      calls.length = 0;
      assert.equal(store.enqueue({ id: "bad", text: "schwierig" }, "main"), true);
      store.enqueue({ id: "later", text: "Notiz" }, "main");
      await store.processBatch({ complete });
      await store.processBatch({ complete });
      assert.equal(store.lookup("later")?.sensitivity, "banal");
      assert.deepEqual(calls.map(([, ids]) => ids), [["bad"], ["probe"], ["later"]]);
    });
  }

  it("N57-C-6: a model that is down uses up no item, keeps the batches whole and gives every agent its turn", async () => {
    const store = createSensitivityStore({ baseDir: "" });
    for (let i = 0; i < 5; i++) { store.enqueue({ id: `a${i}`, text: "x y" }, "main"); store.enqueue({ id: `b${i}`, text: "x y" }, "bernhardine"); }
    let up = false;
    const { complete, calls } = model(() => !up, () => { throw new Error("timeout"); });
    for (let i = 0; i < 20; i++) await store.processBatch({ complete });
    assert.equal(store.pending(), 10);
    assert.deepEqual(calls.filter(([, ids]) => ids[0] !== "probe").slice(0, 4).map(([agentId]) => agentId), ["main", "bernhardine", "main", "bernhardine"]);
    up = true;
    assert.equal((await store.processBatch({ complete })).classified, 5);
    assert.equal((await store.processBatch({ complete })).classified, 5);
  });

});

describe("rules are deterministic and cheap", () => {
  it("classifies without a model", () => {
    assert.equal(classifySensitivityByRules("Mein Kontostand ist im Minus, die Bank droht mit Inkasso.").sensitivity, "confidential");
  });
});

describe("unaddressed group weighting", () => {
  const hit = (id, sessionKey, addressedToAgent, score = 1) => ({
    entry: { id, text: "Notiz", origin: "group", sessionKey, addressedToAgent, sensitivity: "banal", sensitivitySource: "llm" },
    score,
  });

  it("ranks within the same chat and multiplies foreign factors, leaving legacy and addressed rows whole", () => {
    const rows = [hit("ambient", GROUP, false), hit("addressed", GROUP, true, 0.9), hit("legacy", GROUP, undefined, 0.85),
      hit("other", GROUP_B, false)];
    const { results } = applyContextWeighting(rows, { request: chatContextFromSessionKey(GROUP), config });
    assert.deepEqual(results.map(r => [r.entry.id, r.contextWeight]), [["addressed", 1], ["legacy", 1], ["ambient", 0.8], ["other", 0.4]]);
    const dm = applyContextWeighting(rows.slice(0, 1), { request: chatContextFromSessionKey(DM_CHRISTIAN), config });
    assert.ok(Math.abs(dm.results[0].contextWeight - 0.68) < 1e-12);
  });

  it("uses a neutral factor of 1, accepts 0, and defaults for out-of-range values", () => {
    const rows = [hit("ambient", GROUP, false)];
    const request = chatContextFromSessionKey(GROUP);
    for (const [unaddressedGroup, weight] of [[1, 1], [0, 0], [1.01, 0.8], [-0.01, 0.8], [null, 0.8]]) {
      const result = applyContextWeighting(rows, { request, config: resolveContextWeightingConfig({ unaddressedGroup }) });
      assert.equal(result.results[0].contextWeight, weight);
    }
    const dm = { ...rows[0], entry: { ...rows[0].entry, origin: "dm", sessionKey: DM_CHRISTIAN } };
    assert.equal(applyContextWeighting([dm], { request: chatContextFromSessionKey(DM_CHRISTIAN), config }).results[0].contextWeight, 1);
  });

  it("forwards the tri-state field from Neo candidate origins to lane ranking", () => {
    const lanes = { personal: [
      { item: { id: "ambient", origin: { sessionKey: GROUP, addressedToAgent: false } }, score: 1 },
      { item: { id: "legacy", origin: { sessionKey: GROUP } }, score: 0.9 },
    ] };
    const result = applyContextWeightingToNeoLanes(lanes, { request: chatContextFromSessionKey(GROUP), config });
    assert.deepEqual(result.lanes.personal.map(r => [r.item.id, r.score]), [["legacy", 0.9], ["ambient", 0.8]]);
  });
});

it("keeps the Neo address verdict in the candidate index without changing salience or dream eligibility", async () => {
  const { turnEventsFromMessages, memoryCandidatesFromTurns, candidateIndexEntry } = await import("../lib/neo-arch.js");
  const source = { role: "user", content: "The dashboard project uses an isolated build runner." };
  const ctx = { sessionKey: GROUP, originSessionKey: GROUP };
  const [unaddressed] = turnEventsFromMessages([{ ...source, addressedToAgent: false }], ctx);
  const [legacy] = turnEventsFromMessages([source], ctx);
  const [markedCandidate] = memoryCandidatesFromTurns([unaddressed]);
  const [legacyCandidate] = memoryCandidatesFromTurns([legacy]);
  assert.equal(candidateIndexEntry(markedCandidate).origin.addressedToAgent, false);
  assert.equal(unaddressed.id, legacy.id);
  assert.deepEqual(unaddressed.visibility, legacy.visibility);
  assert.equal(markedCandidate.salience, legacyCandidate.salience);
});

it("V1-12 distinguishes the thread account from a real thread suffix", () => {
  for (const suffix of ["", ":thread:42:11", ":topic:7", ":direct-topic:7"]) {
    const sessionKey = "agent:main:telegram:thread:direct:42" + suffix;
    assert.equal(chatContextFromSessionKey(sessionKey).chatKey, "telegram:thread:direct:42");
    assert.equal(isOwnerDirectChat({ sessionKey, agentId: "main", userPrincipal: "proved",
      hostConfig: { channels: { telegram: { accounts: { Thread: { allowFrom: ["42"] } } } } } }), true);
  }
});

it("N23-1-2 strips :direct-topic: suffixes in chatContextFromSessionKey for groups and account-bound DMs", () => {
  assert.deepEqual(
    chatContextFromSessionKey("agent:main:telegram:group:-1001234567890:direct-topic:7"),
    { kind: "group", chatKey: "telegram:group:-1001234567890" },
  );
  assert.deepEqual(
    chatContextFromSessionKey("agent:main:telegram:group:direct:55500111:direct-topic:7"),
    { kind: "direct", chatKey: "telegram:group:direct:55500111" },
  );
  assert.deepEqual(
    chatContextFromSessionKey("agent:main:telegram:channel:direct:55500111:direct-topic:9"),
    { kind: "direct", chatKey: "telegram:channel:direct:55500111" },
  );
  assert.equal(
    originRelation(
      { sessionKey: "agent:main:telegram:group:-1001234567890:direct-topic:7" },
      chatContextFromSessionKey("agent:main:telegram:group:-1001234567890:direct-topic:8"),
    ),
    "sameChat",
  );
});

it("V2-1: an unreadable file blocks writes, a malformed line protects only its own memory", async () => {
  const fs = await import("node:fs");
  const { synthesisSensitivity } = await import("../lib/memory-merge-safety.js");
  const dir = makeTempDir("bad-verdicts-");
  const path = join(dir, "_sensitivity", "verdicts.jsonl");
  fs.mkdirSync(join(dir, "_sensitivity"));
  const store = createSensitivityStore({ baseDir: dir });
  const merge = () => synthesisSensitivity([{ id: "a", sensitivity: "banal" }], "Test", store);
  fs.mkdirSync(path);
  assert.throws(merge, /unavailable/);
  fs.rmdirSync(path);
  fs.writeFileSync(path, '{"id":"a","sensitivity":"banal"}\n{"id":"b","sensi');
  assert.equal(merge().sensitivity, "banal");
  fs.writeFileSync(path, '{"id":"b","sensitivity":"banal"}\n{"id":"a"');
  assert.equal(merge().sensitivity, "confidential", "a lost verdict must not fall back to the row's level");
  fs.writeFileSync(path, '{"id":"a","sensitivity":"confidential"}');
  assert.equal(merge().sensitivity, "confidential");
});
