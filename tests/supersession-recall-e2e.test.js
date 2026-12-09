import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { SCENARIOS } from "./fixtures/golden-prefix/scenarios.js";
import { runScenario } from "./helpers/golden-prefix-driver.js";

const agentId = "golden-agent";
const sessionKey = `agent:${agentId}:telegram:default:direct:42`;
const olderId = "11111111-1111-4111-8111-111111111111";
const newerId = "22222222-2222-4222-8222-222222222222";
const oldText = "Das Projekt Aurora ist zur Hälfte ausgefüllt.";
const newText = "Das Projekt Aurora ist jetzt fertig.";
const prompt = "Wie weit ist das Projekt Aurora?";

function scenario(mode, {
  deny = false, cap = 17_000, maxInserted = 2, fullTextMaxChars = 2000,
  replacementText = newText, lens = false, crr = false,
} = {}) {
  const base = SCENARIOS.find(s => s.name === "recall-basic");
  const key = crr ? `${sessionKey}:thread:crr` : sessionKey;
  const fields = { status: "active", origin: "dm", sourceMessageRole: "user", sessionKey: key };
  return {
    ...base,
    name: `supersession-${mode}`,
    config: {
      ...(lens && { semanticLens: { timeoutMs: 2000 } }),
      ...(crr && { semanticLens: { enabled: false }, conversationReactivationRecall: { enabled: true, timeoutMs: 2000 } }),
      recall: {
        canonicalFirst: false, maxPromptMemories: 1, globalInjectMaxChars: cap,
        decisionTrace: { enabled: false }, semanticCompression: { enabled: false },
        chronologicalGrouping: false, relativeFreshness: false, fullTextMaxChars,
        supersession: { mode, timeoutMs: 2000, maxInserted },
      },
    },
    topics: { [oldText]: "old", [replacementText]: "new", [prompt]: "old" },
    memories: [
      { id: olderId, text: oldText, category: "fact", ageDays: 2, fields },
      {
        id: newerId, text: replacementText, summary: "Kurzer Stand für Projekt Aurora", category: "fact", ageDays: 1,
        fields: { ...fields, ...(deny ? { scope: "user", ownerUserId: "user:v1:telegram:999" } : {}) },
      },
    ],
    event: { ...base.event, prompt, messages: [{ role: "user", content: prompt }], sessionKey: key },
    ctx: { ...base.ctx, sessionKey: key },
  };
}

async function run(mode, options) {
  const s = scenario(mode, options);
  const toolOutputs = [];
  const block = await runScenario(s, {
    async prepare({ baseDbPath, db, tools, workspaceDir }) {
      if (options?.lens || options?.crr) {
        const indexDir = join(workspaceDir, ".plur1bus");
        mkdirSync(indexDir, { recursive: true });
        writeFileSync(join(indexDir, "semantic-lens-index.json"), JSON.stringify({
          version: 1, memoryToCommunity: { [olderId]: "aurora", [newerId]: "aurora" },
          communities: { aurora: { id: "aurora", representativeMemoryIds: [newerId] } },
        }));
      }
      const sidecar = openSupersessionStore(baseDbPath, agentId, { write: true });
      try {
        sidecar.record("", await db.getById(olderId), await db.getById(newerId), { relation: "ERSETZT", confidence: 0.95 }, "test-model", Date.now(), options?.source);
      } finally {
        sidecar.close();
      }
      const registered = tools({ ...s.ctx, workspaceDir });
      for (const name of ["memory_recall", "memory_search"]) {
        const tool = registered.find(item => item.name === name);
        const result = await tool.execute("test", { query: prompt, limit: 1, full_text: true });
        toolOutputs.push(result.content[0].text);
      }
    },
  });
  return { block, toolOutputs };
}

test("actual prompt and both registered tools preserve off/shadow bytes, annotate and insert with on", async () => {
  const off = await run("off");
  const shadow = await run("shadow");
  assert.deepEqual(shadow, off);
  assert.match(off.block, /zur Hälfte ausgefüllt/);
  assert.doesNotMatch(off.block, /jetzt fertig/);
  const on = await run("on");
  assert.match(on.block, /supersession="überholt durch Stand vom 14\.01\.2026"/);
  assert.ok(on.block.indexOf(newerId) >= 0);
  assert.ok(on.block.indexOf(newerId) < on.block.indexOf(olderId));
  for (const out of on.toolOutputs) {
    assert.match(out, /überholt durch Stand vom 14\.01\.2026/);
    assert.ok(out.indexOf(newerId) >= 0 && out.indexOf(newerId) < out.indexOf(olderId));
  }
  assert.deepEqual(await run("on", { deny: true }), off);
  assert.deepEqual(await run("on", { maxInserted: 0 }), off);
  const capped = await run("on", { cap: off.block.length });
  assert.equal(capped.block, off.block);
});

test("a rendered Semantic Lens replacement is marked without inserting a second record", async () => {
  const off = await run("off", { lens: true });
  assert.match(off.block, new RegExp(`<memory-record[^>]*source="semantic-lens"[^>]*id="${newerId}"`));
  const on = await run("on", { lens: true });
  assert.equal(on.block.match(new RegExp(`id="${newerId}"`, "g")).length, 1);
  assert.match(on.block, new RegExp(`id="${olderId}"[^>]*supersession="überholt durch Stand`));
});

test("a replacement in the adjacent CRR section also prevents duplicate insertion", async () => {
  const { block } = await run("on", { crr: true });
  assert.match(block, new RegExp(`<memory-record[^>]*source="reactivation"[^>]*id="${newerId}"`));
  assert.equal(block.match(new RegExp(`id="${newerId}"`, "g")).length, 1);
  assert.match(block, new RegExp(`id="${olderId}"[^>]*supersession="überholt durch Stand`));
});

test("an inserted replacement next to a full-text hit uses the normal full-text limit", async () => {
  const replacementText = `${newText} ${"Beleg ".repeat(90)}Dieser Schluss steht jenseits der Kürzung.`;
  const { block } = await run("on", { replacementText, fullTextMaxChars: 400 });
  assert.match(block, new RegExp(`id="${newerId}"[^>]*truncated="true"[^>]*><quoted-evidence>Das Projekt Aurora ist jetzt fertig`));
  assert.doesNotMatch(block, /jenseits der Kürzung|Kurzer Stand für Projekt Aurora/);
});

test("backfill verdicts use the same recall rendering and live ACL as scan verdicts", async () => {
  const on = await run("on", { source: "backfill" });
  assert.match(on.block, /supersession="überholt durch Stand/);
  assert.deepEqual(await run("on", { source: "backfill", deny: true }), await run("off"));
});
