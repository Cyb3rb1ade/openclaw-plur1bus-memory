// Verdicts that are missing: a damaged line of verdicts.jsonl that names no
// memory withholds unjudged memories, but stops no write path and is stored
// nowhere. What a new row only assumes, a verdict of its own can end.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { createDbAdapter } from "../lib/db-adapter.js";
import { inspectCompactionProposal, runMemoryCompaction } from "../lib/jobs/memory-compaction.js";
import { selectStalePendingKeys } from "../lib/knowledge-pending-prune.js";
import { sameEvidence, synthesisSensitivity } from "../lib/memory-merge-safety.js";
import { applyContextWeighting, effectiveSensitivity, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { buildUpdateEntry } from "../lib/safe-update.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const TEXT = "The appointment with the tax adviser is on Friday at ten.";
const UNNAMED = `${"\0".repeat(40)}\n`;
const verdictLine = (id, sensitivity) => `${JSON.stringify({ id, sensitivity, at: 1, full: true })}\n`;
const uuid = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

function storeWith(text = "") {
  const baseDir = makeTempDir("sensitivity-n60-");
  mkdirSync(join(baseDir, "_sensitivity"));
  writeFileSync(join(baseDir, "_sensitivity", "verdicts.jsonl"), text);
  return createSensitivityStore({ baseDir });
}
const judge = (store, level) => store.processBatch({
  complete: async messages => JSON.stringify(Object.fromEntries([...messages[1].content.matchAll(/\[([^\]]+)\]/g)].map(match => [match[1], level]))),
});
/** Recall a memory in another direct chat; what is withheld for want of a verdict is queued. */
function shownElsewhere(store, row) {
  const { results } = applyContextWeighting([{ entry: { sessionKey: "agent:main:telegram:direct:1", origin: "dm", ...row }, score: 1 }], {
    request: { kind: "direct", chatKey: "telegram:direct:2" }, config: resolveContextWeightingConfig({ enabled: true }),
    sensitivityLookup: (...args) => store.lookup(...args), enqueueClassification: item => store.enqueue(item, "main"),
  });
  return results.length === 1;
}
/** Withheld and queued at first; whether it is shown after a verdict of `level`. */
async function shownAfter(store, row, level) {
  assert.equal(shownElsewhere(store, row), false, "withheld until it is judged");
  assert.equal((await judge(store, level)).classified, 1, "queued");
  return shownElsewhere(store, row);
}

describe("N60-C-1 damage without a memory ID", () => {
  const old = { id: uuid(1), text: TEXT, summary: TEXT, sensitivity: "banal", sensitivitySource: "rules", versionNumber: 1, status: "active" };

  it("does not stop a correction, and stores the level the file would give without the damage", async () => {
    for (const store of [storeWith(), storeWith(UNNAMED)]) {
      const added = [];
      const table = {
        query: () => ({ where: () => ({ limit: () => ({ toArray: async () => [old] }) }) }),
        update: async () => {}, add: async rows => { added.push(...rows); }, delete: async () => {}, close: async () => {},
      };
      const db = createDbAdapter({ basePath: makeTempDir("n60-db-"), getTable: async () => table, embedder: { embed: async () => [1, 0] } });
      await db.updateCard("agent-a", old.id, `${TEXT} Bring the folder.`, { sensitivityStore: store });
      const viaUpdate = buildUpdateEntry(old, { text: `${TEXT} Bring the folder.`, vector: [1, 0] },
        { updateSource: "test", updateEvidence: "test", confidence: 0.9 }, { sensitivityStore: store });
      for (const row of [added[0], viaUpdate]) {
        assert.deepEqual([row.sensitivity, row.sensitivitySource], ["banal", "rules"]);
      }
    }
  });

  it("still withholds and queues the new version until it is judged", async () => {
    const store = storeWith(UNNAMED);
    const next = { id: uuid(2), text: TEXT, ...synthesisSensitivity([old], TEXT, store) };
    assert.equal(await shownAfter(store, next, "banal"), true);
  });

  it("compares two memories as if the file were whole", () => {
    const row = extra => ({ sourceMessageId: "", sourceUrl: "", evidenceQuote: "", validFrom: 0, validUntil: 0, ...extra });
    const target = row({ sensitivity: "confidential" });
    for (const text of ["", UNNAMED]) {
      const lookup = (...args) => storeWith(text).lookup(...args);
      assert.equal(sameEvidence(row({ id: uuid(1), sensitivity: "banal" }), target, lookup), false);
      assert.equal(sameEvidence(row({ id: uuid(1), sensitivity: "confidential" }), target, lookup), true);
    }
  });

  it("does not drop a pending promotion", () => {
    const store = storeWith(verdictLine(uuid(3), "confidential") + UNNAMED);
    const rows = [uuid(1), uuid(3)].map(id => ({ ...old, id, agentId: "main", scope: "agent-private" }));
    const keys = selectStalePendingKeys({
      pending: rows.map(({ id }) => ({ key: id, memoryId: id })), rows, queriedIds: rows.map(({ id }) => id), sensitivityStore: store,
    });
    assert.deepEqual(keys, [uuid(3)]);
  });

  it("is not carried over from a file that cannot be read at all", () => {
    const baseDir = makeTempDir("sensitivity-n60-");
    mkdirSync(join(baseDir, "_sensitivity", "verdicts.jsonl"), { recursive: true });
    assert.throws(() => synthesisSensitivity([old], TEXT, createSensitivityStore({ baseDir })), /unavailable/);
  });
});

describe("N60-C-3 an assumed level of a new row", () => {
  const lost = `{"id":"${uuid(1)}","sensi\n`;
  for (const [name, text, source] of [
    ["the verdict of the source was lost", lost, { id: uuid(1), text: TEXT, sensitivity: "banal", sensitivitySource: "rules" }],
    ["the source was never classified", "", { id: uuid(1), text: TEXT, sensitivity: "", sensitivitySource: "" }],
  ]) {
    it(`ends with a verdict of its own: ${name}`, async () => {
      for (const [level, visible] of [["banal", true], ["confidential", false]]) {
        const store = storeWith(text);
        const next = { id: uuid(2), text: TEXT, ...synthesisSensitivity([source], TEXT, store) };
        assert.deepEqual([next.sensitivity, next.sensitivitySource], ["confidential", ""]);
        assert.equal(await shownAfter(store, next, level), visible);
      }
    });
  }

  it("a second version of it stays open as well", () => {
    const first = { id: uuid(2), text: TEXT, sensitivity: "confidential", sensitivitySource: "" };
    assert.deepEqual(synthesisSensitivity([first], TEXT, storeWith()), { sensitivity: "confidential", sensitivitySource: "" });
  });

  it("does not loosen what the rules or a model found", () => {
    const secret = "The password is hunter2secret.";
    const store = storeWith(lost + verdictLine(uuid(3), "confidential"));
    const missing = { id: uuid(1), text: TEXT, sensitivity: "banal", sensitivitySource: "rules" };
    assert.deepEqual(synthesisSensitivity([missing], secret, store), { sensitivity: "confidential", sensitivitySource: "rules" });
    assert.deepEqual(synthesisSensitivity([missing, { id: uuid(4), text: secret, sensitivity: "confidential", sensitivitySource: "rules" }], TEXT, store),
      { sensitivity: "confidential", sensitivitySource: "rules" });
    assert.deepEqual(synthesisSensitivity([missing, { id: uuid(3), text: TEXT }], TEXT, store), { sensitivity: "confidential", sensitivitySource: "llm" });
    assert.deepEqual(effectiveSensitivity({ id: uuid(5), sensitivity: "confidential", sensitivitySource: "rules" }), { sensitivity: "confidential", source: "rules" });
  });

  it("keeps its pending promotion until it is judged", () => {
    const stale = sensitivitySource => selectStalePendingKeys({
      pending: [{ key: uuid(2), memoryId: uuid(2) }], queriedIds: [uuid(2)], sensitivityStore: storeWith(),
      rows: [{ id: uuid(2), text: TEXT, status: "active", agentId: "main", scope: "agent-private", sensitivity: "confidential", sensitivitySource }],
    }).length;
    assert.deepEqual([stale(""), stale("rules")], [0, 1]);
  });
});

describe("nightly plan for two identical memories", () => {
  const WORKSPACE = "workspace:v1:workspace-a";
  const context = { agentId: "agent-a", workspaceIdentity: WORKSPACE, userPrincipal: `user:v1:${"a".repeat(64)}`, workspaceAliases: { paths: [], aliases: [] } };
  const partition = { scope: "workspace", agentId: "agent-a", workspaceIdentity: WORKSPACE, ownerUserId: "" };
  const ORIGINAL = uuid(99);

  async function plan(verdicts, duplicate = {}) {
    const store = storeWith(verdicts);
    const now = Date.now();
    const rows = [[uuid(1), now - 1000, {}], [uuid(2), now - 2000, duplicate]].map(([id, createdAt, extra]) => ({
      id, text: TEXT, summary: TEXT, vector: [1, 0, 0], createdAt, status: "active", category: "fact", origin: "dm", scope: "workspace",
      agentId: "agent-a", storedBy: "agent-a", workspaceId: WORKSPACE, workspaceKey: WORKSPACE, ownerUserId: "",
      sourceMessageRole: "user", epistemicStatus: "trusted", sensitivity: "personal", sensitivitySource: "rules", ...extra,
    }));
    const table = {
      schema: async () => ({ fields: Object.keys(rows[1]).map(name => ({ name })) }),
      query() {
        const state = { offset: 0, limit: rows.length, ids: [] };
        return {
          where(clause) { state.ids = [...String(clause).matchAll(/id = '([0-9a-f-]{36})'/gi)].map(match => match[1]); return this; },
          offset(value) { state.offset = value; return this; },
          limit(value) { state.limit = value; return this; },
          toArray: async () => rows.filter(row => !state.ids.length || state.ids.includes(row.id)).slice(state.offset, state.offset + state.limit),
        };
      },
      update: async () => { throw new Error("the plan must not write"); },
      add: async () => { throw new Error("the plan must not write"); },
    };
    const workspaceDir = makeTempDir("n60-ws-");
    const shared = { requestContext: context, partition, sensitivityStore: store, logger: { info() {}, debug() {}, warn() {} } };
    await runMemoryCompaction({ table, dbPath: join(workspaceDir, "agent-a"), sensitivityStore: store },
      { ...shared, agentId: "agent-a", dryRun: false, autoApply: false, workspaceDir, neoStore: { paths: { workspaceDir } } });
    const actions = readFileSync(join(workspaceDir, ".adaptive-learning", "merge-proposals.jsonl"), "utf8")
      .trim().split("\n").flatMap(entry => JSON.parse(entry).actions);
    assert.equal(actions.length, 1);
    return { type: actions[0].type, reason: actions[0].reason, applicable: Boolean(await inspectCompactionProposal(table, actions[0], shared)) };
  }
  const merged = { type: "delete", reason: "identical_duplicate", applicable: true };

  test("N60-C-1: damage without a memory ID changes nothing about it", async () => {
    assert.deepEqual(await plan(""), merged);
    assert.deepEqual(await plan(UNNAMED), merged);
    for (const judged of [uuid(1), uuid(2)]) assert.deepEqual(await plan(verdictLine(judged, "personal") + UNNAMED), merged);
    const guarded = await plan(verdictLine(uuid(2), "confidential") + UNNAMED);
    assert.deepEqual([guarded.type, guarded.reason], ["mark_redundant", "protection_mismatch"], "a real verdict still protects");
  });

  test("N60-C-2: the verdict of the original of a shared copy counts in the plan", async () => {
    assert.deepEqual(await plan(verdictLine(ORIGINAL, "banal"), { sourceMemoryId: ORIGINAL }), merged);
    const { type, reason } = await plan(verdictLine(ORIGINAL, "confidential"), { sourceMemoryId: ORIGINAL });
    assert.deepEqual([type, reason], ["mark_redundant", "protection_mismatch"]);
  });
});
