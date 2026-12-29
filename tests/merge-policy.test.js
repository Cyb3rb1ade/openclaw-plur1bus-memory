// Only the same text may disappear without a person. The cases run through
// both store paths with a real table and a model that would merge everything.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it, test } from "node:test";

import { registerMemoryTools } from "../adapter/openclaw/register-tools.js";
import { loadEngineConfigSchema } from "../engine/config/engine-config-schema.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createMemoryTools } from "../engine/tools/memory-tools.js";
import { createStubHost } from "../lib/host-services.js";
import { GUARDED_SETTING_IDS } from "../lib/dashboard-settings.js";
import { runMemoryCompaction } from "../lib/jobs/memory-compaction.js";
import { isAutomaticDuplicate, isSameText, resolveMergePolicy } from "../lib/memory-merge-safety.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "curator";
const owner = {
  agentId,
  sessionKey: "agent:curator:telegram:default:direct:42",
  messageChannel: "telegram",
  agentAccountId: "default",
  requesterSenderId: "42",
  nativeChannelId: "42",
};

// Every pair is similar. No heuristic has to recognize the difference.
const DIFFERENT = [
  ["role", "Mara hilft Jonas.", "Jonas hilft Mara."],
  ["identifier", "Set feature_enabled for tests.", "Set feature-enabled for tests."],
  ["case", "Der Schalter heißt Beta.", "Der Schalter heißt beta."],
  ["punctuation", "Montags ist Training.", "Montags ist Training"],
  ["space", "Montags ist Training.", "Montags ist  Training."],
  ["operator", "Alarm bei x < 5.", "Alarm bei x > 5."],
  ["wording", "Ich fahre mit dem Rad.", "Ich fahre Fahrrad."],
  ["article", "The build uses Redis.", "Build uses Redis."],
];

function fixture(t, merging, score, axis = text => text.replace(/\r\n?/g, "\n")) {
  const stateDir = makeTempDir("merge-policy-state-");
  const workspaceDir = makeTempDir("merge-policy-ws-");
  const llmCalls = [];
  // One axis per text at a fixed angle: the pair always has the same score.
  const seen = [];
  const vector = text => {
    const key = axis(text);
    if (!seen.includes(key)) seen.push(key);
    const out = Array(384).fill(0);
    out[0] = Math.sqrt(score);
    out[1 + seen.indexOf(key)] = Math.sqrt(1 - score);
    return out;
  };
  const embeddings = {
    id: "stub", dimensions: 384, vectorDim: 384,
    embed: async text => vector(text), embedPassage: async text => vector(text), embedQuery: async text => vector(text),
    embedBatch: async texts => texts.map(vector),
  };
  const host = createStubHost({
    stateDir,
    logger: { warn() {}, debug() {}, info() {} },
    runtime: { llm: { async complete(request) {
      llmCalls.push(request);
      return { text: JSON.stringify({ merge: true, mergedText: "The model replaced both statements.", reason: "same" }), model: "test", provider: "test" };
    } } },
  });
  const engine = createEngine(host, {
    baseDbPath: join(stateDir, "db"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false },
    obsidianBridge: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    merging: { enabled: true, ...merging },
  }, { internals: { embeddings } });
  t.after(() => engine.close());
  const internals = internalsOf(engine);
  let factory;
  registerMemoryTools({
    ...internals.toolContext,
    toolFactory: createMemoryTools(internals.toolContext),
    api: { on() {}, registerTool: registered => { factory = registered; } },
  });
  const tool = () => factory({ ...owner, workspaceDir }).find(item => item.name === "memory_store");
  const rows = () => internals.pool.withAuthoritativeReadDb(agentId, async db => {
    await db.init();
    return (await db.table.query().toArray()).filter(row => !row.status || row.status === "active");
  });
  return {
    llmCalls,
    sensitivityStore: internals.sensitivityStore,
    rows,
    texts: async () => (await rows()).map(row => row.text).sort(),
    change: values => internals.pool.withWriteDb(agentId, async db => { await db.init(); await db.table.update({ where: "true", values }); }),
    store: (path, text, extra) => {
      const params = { text, category: "fact", importance: 0.5, scope: "agent-private", ...extra };
      return path === "memory_store" ? tool().execute("store", params)
        : internals.storeMemoryFromToolParams({ ...owner, workspaceDir }, params);
    },
  };
}

test("the comparison only ignores line endings", () => {
  assert.equal(isSameText("a\r\nb\rc", "a\nb\nc"), true);
  for (const [name, a, b] of DIFFERENT) assert.equal(isSameText(a, b), false, name);
  assert.equal(isSameText(undefined, undefined), false);
  assert.equal(isAutomaticDuplicate("Montags ist Training.", "montags ist training", "semantic"), true);
  assert.equal(isAutomaticDuplicate("Montags ist Training.", "montags ist training", "exact"), false);
});

test("exact is the default and an unknown value never restores the former policy", () => {
  assert.equal(loadEngineConfigSchema().properties.merging.properties.policy.default, "exact");
  for (const merging of [undefined, {}, { policy: "exact" }, { policy: "Semantic" }]) assert.equal(resolveMergePolicy(merging), "exact");
  assert.equal(resolveMergePolicy({ policy: "semantic" }), "semantic");
  assert.ok(GUARDED_SETTING_IDS.has("merging.policy"));
});

for (const path of ["memory_store", "storeMemoryFromToolParams"]) describe(path, () => {
  for (const score of [0.99, 0.85]) for (const autoApply of [false, true]) {
    it(`keeps every similar statement, score=${score} autoApply=${autoApply}`, async t => {
      const f = fixture(t, { autoApply }, score);
      for (const [name, a, b] of DIFFERENT) for (const text of [a, b]) {
        const { details } = await f.store(path, text);
        const known = name === "space" && text === a; // Same sentence as in "punctuation".
        assert.equal(details.action, known ? "duplicate" : "stored", name);
      }
      assert.deepEqual(await f.texts(), [...new Set(DIFFERENT.flatMap(([, a, b]) => [a, b]))].sort());
      assert.equal(f.llmCalls.length, 0);
    });
  }

  it("stores the same text once, with either line ending", async t => {
    const f = fixture(t, { autoApply: true }, 0.5);
    const first = await f.store(path, "Einkauf:\r\nBrot\r\nMilch");
    for (const text of ["Einkauf:\r\nBrot\r\nMilch", "Einkauf:\nBrot\nMilch"]) {
      const again = await f.store(path, text);
      assert.equal(again.details.action, "duplicate");
      assert.equal(again.details.id, first.details.id);
    }
    assert.equal((await f.texts()).length, 1);
  });

  it("keeps the same text for separate validity windows", async t => {
    const f = fixture(t, {}, 0.99);
    const text = "Die Anschrift ist Hafenweg 3.";
    await f.store(path, text, { validFrom: "2020-01-01", validUntil: "2021-01-01" });
    assert.equal((await f.store(path, text, { validFrom: "2024-01-01" })).details.action, "stored");
    assert.equal((await f.texts()).length, 2);
  });

  it("keeps the same text from another source", async t => {
    const f = fixture(t, {}, 0.99);
    const text = "Die Anschrift ist Hafenweg 3.";
    const sources = [{}, { sourceUrl: "https://example.org/a" }, { sourceUrl: "https://example.org/b" }, { evidenceQuote: "Hafenweg" }, { origin: "cron" }];
    for (const action of ["stored", "duplicate"]) for (const source of sources) {
      assert.equal((await f.store(path, text, source)).details.action, action, JSON.stringify(source));
    }
    assert.equal((await f.texts()).length, sources.length);
  });

  it("does not keep only the less protected copy, even with a model verdict", async t => {
    const f = fixture(t, {}, 0.99);
    const text = "Mein Passwort lautet hunter2.";
    const first = await f.store(path, text);
    await f.change({ sensitivity: "banal", sensitivitySource: "rules" });
    const second = await f.store(path, text);
    assert.equal(second.details.action, "stored");
    assert.deepEqual((await f.rows()).map(row => row.sensitivity).sort(), ["banal", "confidential"]);
    const third = await f.store(path, text);
    assert.equal(third.details.id, second.details.id);
    assert.notEqual(third.details.id, first.details.id);
    await f.change({ sensitivity: "banal", sensitivitySource: "llm" });
    assert.equal((await f.store(path, text)).details.action, "stored");
  });

  it("does not let a milder verdict replace the protection of the incoming text", async t => {
    const f = fixture(t, {}, 0.99);
    const text = "Neutral. ".repeat(80) + "Mein Passwort lautet hunter2.";
    const { details: { id } } = await f.store(path, text);
    assert.ok(f.sensitivityStore.enqueue({ id, text, sensitivity: "confidential" }, agentId));
    await f.sensitivityStore.processBatch({ complete: async messages => {
      const { content } = messages.at(-1);
      assert.ok(content.includes("hunter2"));
      return JSON.stringify(Object.fromEntries([...content.matchAll(/^\[([^\]]+)\]/gm)].map(([, part]) => [part, "banal"])));
    } });
    assert.equal(f.sensitivityStore.lookup(id).sensitivity, "banal");
    assert.equal((await f.store(path, text)).details.action, "stored");
  });

  it("does not equate possibly truncated provenance", async t => {
    const f = fixture(t, {}, 0.99);
    for (const [field, prefix] of [["sourceUrl", "https://example.org/" + "a".repeat(500)], ["evidenceQuote", "b".repeat(200)]]) {
      for (const suffix of ["a", "b"]) {
        const result = await f.store(path, "Ein konkreter Beleg für den Termin.", { [field]: prefix + suffix });
        assert.equal(result.details.action, "stored");
      }
    }
  });

  it("finds the same lines independent of the vector", async t => {
    const f = fixture(t, {}, 0.1, text => text);
    const first = await f.store(path, "a\\b\rEinkauf\r\nBrot");
    for (const text of ["a\\b\nEinkauf\nBrot", "a\\b\r\nEinkauf\rBrot"]) assert.equal((await f.store(path, text)).details.id, first.details.id);
    assert.equal((await f.store(path, "a\\b Einkauf Brot")).details.action, "stored");
  });

  it("semantic without autoApply drops near copies and never asks the model", async t => {
    const near = fixture(t, { policy: "semantic" }, 0.99);
    await near.store(path, "Montags ist Training.");
    assert.equal((await near.store(path, "montags ist training")).details.action, "duplicate");
    const far = fixture(t, { policy: "semantic" }, 0.85);
    await far.store(path, "The build uses Redis.");
    assert.equal((await far.store(path, "The build uses Redis caching.")).details.action, "stored");
    assert.equal(near.llmCalls.length + far.llmCalls.length, 0);
  });

  it("semantic restores the former decisions", async t => {
    const f = fixture(t, { autoApply: true, policy: "semantic" }, 0.99);
    await f.store(path, "Montags ist Training.");
    assert.equal((await f.store(path, "montags ist training")).details.action, "duplicate");
    const merge = fixture(t, { autoApply: true, policy: "semantic" }, 0.85);
    await merge.store(path, "The build uses Redis.");
    await merge.store(path, "The build uses Redis caching.");
    assert.equal(merge.llmCalls.length, 1);
  });
});

describe("nightly compaction", () => {
  const card = (id, text, age) => ({ id: `8d2f6a10-${id}-4a11-8a11-111111111111`, text, vector: [1, 0, 0], createdAt: Date.now() - age,
    importance: 0.5, category: "fact", sourceMessageRole: "user", origin: "dm" });
  const run = async (rows, mergePolicy, autoApply = true) => {
    const archived = [];
    const table = {
      query: () => {
        let where = "";
        const query = { where(value) { where = value; return query; }, limit: () => query, offset: () => query, select: () => query,
          toArray: async () => rows.filter(row => !where.includes("id = ") || where.includes(row.id)) };
        return query;
      },
      update: async ({ where }) => { archived.push(rows.find(row => where.includes(row.id)).text); },
    };
    const result = await runMemoryCompaction({ table }, {
      similarityThreshold: 0.5, autoApply, mergePolicy, workspaceDir: makeTempDir("merge-policy-compaction-"), logger: { info() {}, warn() {} },
    });
    return { archived, result };
  };

  it("archives only the same text and proposes a spelling variant", async () => {
    for (const mergePolicy of [undefined, "exact"]) {
      const variant = await run([card("1111", "Der Schalter heißt Beta.", 0), card("2222", "der Schalter heißt Beta.", 1000)], mergePolicy);
      assert.deepEqual(variant.archived, []);
      assert.equal(variant.result.proposals, 1);
      const same = await run([card("1111", "Zeile\r\nzwei", 0), card("2222", "Zeile\nzwei", 1000)], mergePolicy);
      assert.deepEqual(same.archived, ["Zeile\nzwei"]);
      const identical = await run([card("1111", "Montags ist Training.", 0), card("2222", "Montags ist Training.", 1000)], mergePolicy);
      assert.deepEqual(identical.archived, ["Montags ist Training."]);
    }
    const source = await run([{ ...card("1111", "Montags ist Training.", 0), sourceUrl: "https://example.org/a" }, card("2222", "Montags ist Training.", 1000)], "exact");
    assert.deepEqual(source.archived, []);
    const former = await run([card("1111", "Der Schalter heißt Beta.", 0), card("2222", "der Schalter heißt Beta.", 1000)], "semantic");
    assert.deepEqual(former.archived, ["der Schalter heißt Beta."]);
  });

  it("only proposes without autoApply, like the daily job", async () => {
    for (const mergePolicy of ["exact", "semantic"]) {
      const { archived, result } = await run([card("1111", "Montags ist Training.", 0), card("2222", "Montags ist Training.", 1000)], mergePolicy, false);
      assert.deepEqual(archived, []);
      assert.equal(result.proposals, 1);
    }
  });
});

test("Neo keeps two long statements which differ after 4,000 characters", () => {
  const store = createNeoStore(makeTempDir("merge-policy-neo-"), "main");
  const long = "Protokoll ".repeat(500);
  const add = (id, statement) => store.appendCandidates([{ id, workspaceKey: "main", agentId, statement, normalizedStatement: statement.trim().slice(0, 4000),
    sourceTurnIds: [id], status: "active", origin: { scope: "agent_private", trustLevel: "user_asserted" } }]);
  add("a", long + "A");
  add("b", long + "B");
  add("c", long + "B");
  assert.deepEqual(store.maintenance.readCandidates(10).map(row => row.id), ["a", "b"]);
});
