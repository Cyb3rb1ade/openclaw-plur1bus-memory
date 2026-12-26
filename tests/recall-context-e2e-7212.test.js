/**
 * tests/recall-context-e2e-7212.test.js — 7.21.2 through the real
 * before_prompt_build path: in a group, a legacy DM memory (origin dm, no
 * session key, no LLM verdict) stays out; the group's own memory is shown.
 * The same store in a direct chat (unknown owner) shows the group memory.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SCENARIOS } from "./fixtures/golden-prefix/scenarios.js";
import { runScenario } from "./helpers/golden-prefix-driver.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { semanticLensStorage } from "../lib/semantic-lens-index.js";

const base = () => SCENARIOS.find((s) => s.name === "recall-basic");
const GROUP = "agent:golden-agent:telegram:group:-100123";
const DM = "agent:golden-agent:telegram:default:direct:4242";

function scenario(sessionKey) {
  const s = base();
  return {
    ...s,
    name: "recall-context-e2e",
    startNotice: null,
    knowledge: null,
    topics: { "Wohin geht die Reise?": "trip", "Die Gruppe plant eine Reise nach Lissabon.": "trip", "Eva fliegt im Dezember allein nach Lissabon.": "trip" },
    memories: [
      { id: "11111111-1111-4111-8111-111111111111", text: "Die Gruppe plant eine Reise nach Lissabon.", summary: "Gruppenreise Lissabon", category: "fact", ageDays: 2, fields: { origin: "group", sessionKey: GROUP, sensitivity: "banal", sensitivitySource: "rules" } },
      { id: "22222222-2222-4222-8222-222222222222", text: "Eva fliegt im Dezember allein nach Lissabon.", summary: "Eva Lissabon Dezember", category: "fact", ageDays: 3, fields: { origin: "dm" } },
    ],
    event: { ...s.event, prompt: "Wohin geht die Reise?", sessionKey },
    ctx: { ...s.ctx, sessionKey },
  };
}

describe("context weighting end to end", () => {
  it("in the group: the group's memory yes, the unclassified legacy DM memory no", async () => {
    const out = await runScenario(scenario(GROUP));
    assert.match(out, /Gruppenreise Lissabon|Die Gruppe plant/);
    assert.doesNotMatch(out, /Eva fliegt|Eva Lissabon/);
  });

  it("recall.contextWeighting.enabled=false shows both again", async () => {
    const s = scenario(GROUP);
    s.config = { ...s.config, recall: { ...(s.config?.recall || {}), contextWeighting: { enabled: false } } };
    const out = await runScenario(s);
    assert.match(out, /Eva fliegt|Eva Lissabon/);
  });

  it("in a direct chat with someone who is not the proved owner: the group memory comes, slightly weighted", async () => {
    const out = await runScenario(scenario(DM));
    assert.match(out, /Gruppenreise Lissabon|Die Gruppe plant/);
  });
});

it("the registered memory_recall tool weights group memories before applying limit", async () => {
  const s = scenario(GROUP);
  const fields = { origin: "group", sessionKey: GROUP, sensitivity: "banal", sensitivitySource: "rules" };
  s.memories[0].fields = { ...fields, addressedToAgent: false };
  s.memories[1].fields = { ...fields, addressedToAgent: true };
  await runScenario(s, {
    async prepare({ tools, workspaceDir }) {
      const tool = tools({ ...s.ctx, workspaceDir }).find(item => item.name === "memory_recall");
      const result = await tool.execute("test", { query: s.event.prompt, limit: 1, full_text: true });
      const output = result.content[0].text;
      assert.match(output, /Eva fliegt/);
      assert.doesNotMatch(output, /Die Gruppe plant/);
    },
  });
});

it("N55-D-2 reactivation does not repeat a part of an original that is already shown", async () => {
  const s = scenario(DM);
  const prompt = "Woran arbeiten wir beim Server Frankfurt gerade weiter?";
  const parts = ["Der Server Frankfurt bekommt am Montag eine neue Firewall mit zwei Netzteilen.", "Die Backups vom Server Frankfurt liegen verschlüsselt am zweiten Standort."];
  const fields = { origin: "dm", sessionKey: DM, sourceMessageRole: "user", sourceTurnId: "turn-1", createdAt: Date.UTC(2026, 0, 1) };
  const memory = (n, text, summary, extra) => ({
    id: `${String(n).repeat(8)}-1111-4111-8111-111111111111`, text, summary, category: "fact", fields: { ...fields, ...extra },
  });
  s.memories = [
    memory(1, parts.join(" "), "Server Frankfurt: Umbau"),
    memory(2, parts[1], "Server Frankfurt: Teilstück", { chunkGroupId: "group-1" }),
    memory(3, "Der Vertrag für den Server Frankfurt läuft bis März.", "Server Frankfurt: Vertrag", { sourceTurnId: "turn-2" }),
  ];
  s.topics = { [prompt]: "server", [s.memories[0].text]: "server", [parts[1]]: "part", [s.memories[2].text]: "contract" };
  s.event = { ...s.event, prompt, messages: [{ role: "user", content: prompt }] };
  s.config = { ...s.config, recall: { maxPromptMemories: 1 }, semanticLens: { enabled: false }, conversationReactivationRecall: { enabled: true, timeoutMs: 5000 } };
  const ids = s.memories.map(entry => entry.id);
  const out = await runScenario(s, {
    async prepare({ baseDbPath, workspaceDir }) {
      const { dir, path, binding } = semanticLensStorage(baseDbPath, resolveMemoryRequestContext({ agentId: s.agentId, workspaceDir }));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, JSON.stringify({
        version: 1, binding, memoryToCommunity: Object.fromEntries(ids.map(id => [id, "c1"])),
        communities: { c1: { id: "c1", representativeMemoryIds: ids.slice(1) } },
      }));
    },
  });
  const reactivated = out.slice(out.indexOf("<memory-reactivation"));
  assert.match(out, /<memory-reactivation/);
  assert.match(reactivated, /Vertrag/);
  assert.doesNotMatch(reactivated, /Teilstück|Backups/);
});

it("N56-E-2 reactivation does not repeat a part of an original the lens already shows", async () => {
  const chat = DM + "1"; // the reactivation cools down per session
  const s = scenario(chat);
  const prompt = "Woran arbeiten wir beim Server Frankfurt gerade weiter?";
  const parts = ["Der Server Frankfurt bekommt am Montag eine neue Firewall mit zwei Netzteilen.", "Die Backups vom Server Frankfurt liegen verschlüsselt am zweiten Standort."];
  const memory = (n, text, summary, extra) => ({
    id: `${String(n).repeat(8)}-1111-4111-8111-111111111111`, text, summary, category: "fact",
    fields: { origin: "dm", sessionKey: chat, sourceMessageRole: "user", sourceTurnId: "turn-" + n, createdAt: Date.UTC(2026, 0, 1), ...extra },
  });
  s.memories = [
    memory(1, "Der Server Frankfurt kostet 40 Euro im Monat.", "Server Frankfurt: Kosten"),
    memory(2, parts.join(" "), "Server Frankfurt: Umbau", { sourceTurnId: "split" }),
    memory(3, parts[1], "Server Frankfurt: Teilstück", { sourceTurnId: "split", chunkGroupId: "group-1" }),
    memory(4, "Der Vertrag für den Server Frankfurt läuft bis März.", "Server Frankfurt: Vertrag"),
  ];
  s.topics = { [prompt]: "server", [s.memories[0].text]: "server" };
  s.event = { ...s.event, prompt, messages: [{ role: "user", content: prompt }] };
  s.config = {
    ...s.config, recall: { maxPromptMemories: 1 }, semanticLens: { enabled: true, maxLensMemories: 1, timeoutMs: 5000 },
    conversationReactivationRecall: { enabled: true, timeoutMs: 5000 },
  };
  const ids = s.memories.map(entry => entry.id);
  const out = await runScenario(s, {
    async prepare({ baseDbPath, workspaceDir }) {
      const { dir, path, binding } = semanticLensStorage(baseDbPath, resolveMemoryRequestContext({ agentId: s.agentId, workspaceDir }));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, JSON.stringify({
        version: 1, binding, memoryToCommunity: Object.fromEntries(ids.map(id => [id, "c1"])),
        communities: { c1: { id: "c1", representativeMemoryIds: ids.slice(1) } },
      }));
    },
  });
  const [shown, reactivated] = out.split("<memory-reactivation");
  assert.match(shown.slice(shown.indexOf("<memory-semantic-lens>")), /Umbau|Firewall/);
  assert.match(reactivated, /Vertrag/);
  assert.doesNotMatch(reactivated, /Teilstück|Backups/);
});

it("N59-C-2 a message shown in a group keeps the verdicts of its parts when recall joins them", async () => {
  const s = scenario(GROUP);
  const prompt = s.event.prompt;
  const texts = ["Lissabon im Frühling", "Porto im Sommer"].map(topic => `${topic}: ${"Die Reise geht mit dem Zug und dauert zwei Tage. ".repeat(8)}`.trim());
  s.memories = texts.map((text, index) => ({
    id: `${String(index + 1).repeat(8)}-1111-4111-8111-111111111111`, text, summary: text.slice(0, 20), category: "fact",
    fields: {
      origin: "dm", sessionKey: DM, sensitivity: "personal", sensitivitySource: "rules", createdAt: Date.UTC(2026, 0, 1) + index,
      sourceMessageRole: "user", sourceTurnId: "turn-1", sourceMessageId: `msg-${"a".repeat(64)}`,
    },
  }));
  s.topics = { [prompt]: "trip", [texts[0]]: "trip", [texts[1]]: "trip" };
  const out = await runScenario(s, {
    async prepare({ baseDbPath }) {
      mkdirSync(join(baseDbPath, "_sensitivity"), { recursive: true });
      // As 7.29.3 wrote them: valid for up to 600 characters, which each part keeps to.
      writeFileSync(join(baseDbPath, "_sensitivity", "verdicts.jsonl"), s.memories.map(({ id }) => `${JSON.stringify({ id, sensitivity: "banal", at: 1 })}\n`).join(""));
    },
  });
  assert.match(out, /Lissabon im Frühling/);
  assert.match(out, /Porto im Sommer/);
});
