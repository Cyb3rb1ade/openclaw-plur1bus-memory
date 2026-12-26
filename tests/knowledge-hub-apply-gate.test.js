import { describe, it } from "node:test";
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyKnowledgeHubGraphLinks,
  planKnowledgeHubGraphLinks,
} from "../lib/obsidian/knowledge-hub-graph.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function makeVault(prefix) {
  return makeTempDir(prefix);
}

function writeMemory(vault, id, title = `Memory ${id}`, type = "memory") {
  const dir = join(vault, "plur1bus", "memories");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.md`), [
    "---",
    `memory_id: ${id}`,
    `plur1bus_type: ${type}`,
    "category: fact",
    "importance: 0.7",
    "scope: agent-private",
    "created_at: 2026-06-01T00:00:00.000Z",
    "content_hash: sha256:test",
    "---",
    "",
    `# ${title}`,
    "",
    "Mirror body",
  ].join("\n"), "utf8");
}

function writeKnowledge(vault, sourceMemories) {
  const dir = join(vault, "memory");
  mkdirSync(dir, { recursive: true });
  const sourceLines = sourceMemories.map((id) => `  - ${id}`).join("\n");
  const content = [
    "---",
    "type: knowledge",
    "agent: main",
    "last_verified: 2026-06-13",
    "source_memories:",
    sourceLines,
    "---",
    "",
    "# Knowledge",
    "",
    "Stable body.",
  ].join("\n");
  const filePath = join(dir, "KNOWLEDGE.md");
  writeFileSync(filePath, content, "utf8");
  return { filePath, content };
}

describe("KNOWLEDGE.md graph hub apply gate", () => {
  it("plans a managed graph block from resolvable source_memories", () => {
    const vault = makeVault("knowledge-hub-plan-");
    writeMemory(vault, "mem-a", "Resolvable A");
    writeMemory(vault, "mem-b", "Resolvable B");
    writeKnowledge(vault, ["mem-a", "mem-b"]);

    const plan = planKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" });

    assert.strictEqual(plan.sourceMemoriesTotal, 2);
    assert.strictEqual(plan.resolvable, 2);
    assert.strictEqual(plan.missing, 0);
    assert.strictEqual(plan.links.length, 2);
    assert.match(plan.preview, /\[\[plur1bus\/memories\/mem-a\|Resolvable A\]\]/);
    assert.match(plan.preview, /plur1bus:managed:start/);
  });

  it("skips missing source_memories instead of writing broken links", () => {
    const vault = makeVault("knowledge-hub-missing-");
    writeMemory(vault, "mem-a", "Resolvable A");
    writeKnowledge(vault, ["mem-a", "missing"]);

    const plan = planKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" });

    assert.strictEqual(plan.sourceMemoriesTotal, 2);
    assert.strictEqual(plan.resolvable, 1);
    assert.strictEqual(plan.missing, 1);
    assert.deepStrictEqual(plan.missingIds, ["missing"]);
    assert.strictEqual(plan.links.length, 1);
    assert.doesNotMatch(plan.links.join("\n"), /missing/);
  });

  it("does not produce an empty managed block when no links resolve", () => {
    const vault = makeVault("knowledge-hub-empty-");
    writeKnowledge(vault, ["missing"]);

    const plan = planKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" });
    const result = applyKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" }, { confirm: true });

    assert.strictEqual(plan.links.length, 0);
    assert.strictEqual(plan.wouldWrite, false);
    assert.strictEqual(result.updated, 0);
    assert.strictEqual(result.skipped, 1);
    assert.doesNotMatch(readFileSync(join(vault, "memory", "KNOWLEDGE.md"), "utf8"), /plur1bus:managed:start/);
  });

  it("preserves content outside the managed block", () => {
    const vault = makeVault("knowledge-hub-body-");
    writeMemory(vault, "mem-a", "Resolvable A");
    const { filePath, content } = writeKnowledge(vault, ["mem-a"]);

    const result = applyKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" }, { confirm: true });
    const after = readFileSync(filePath, "utf8");

    assert.strictEqual(result.updated, 1);
    assert.ok(after.startsWith(content));
    assert.match(after, /plur1bus:managed:start/);
  });

  it("is idempotent on a second confirmed apply", () => {
    const vault = makeVault("knowledge-hub-idem-");
    writeMemory(vault, "mem-a", "Resolvable A");
    const { filePath } = writeKnowledge(vault, ["mem-a"]);

    const first = applyKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" }, { confirm: true });
    const afterFirst = readFileSync(filePath, "utf8");
    const second = applyKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" }, { confirm: true });
    const afterSecond = readFileSync(filePath, "utf8");

    assert.strictEqual(first.updated, 1);
    assert.strictEqual(second.updated, 0);
    assert.strictEqual(second.unchanged, 1);
    assert.strictEqual(afterSecond, afterFirst);
  });

  it("does not link generated memory-shaped records", () => {
    const vault = makeVault("knowledge-hub-generated-");
    writeMemory(vault, "generated", "Generated Provenance", "provenance");
    writeKnowledge(vault, ["generated"]);

    const plan = planKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" });

    assert.strictEqual(plan.resolvable, 0);
    assert.strictEqual(plan.links.length, 0);
    assert.strictEqual(plan.wouldWrite, false);
  });

  it("blocks apply unless confirm is explicit", () => {
    const vault = makeVault("knowledge-hub-confirm-");
    writeMemory(vault, "mem-a", "Resolvable A");
    const { filePath } = writeKnowledge(vault, ["mem-a"]);

    const result = applyKnowledgeHubGraphLinks({ vaultPath: vault, reviewRoot: "plur1bus" });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.blocked, true);
    assert.strictEqual(result.updated, 0);
    assert.doesNotMatch(readFileSync(filePath, "utf8"), /plur1bus:managed:start/);
  });

  it("writes an apply manifest before confirmed changes", () => {
    const vault = makeVault("knowledge-hub-manifest-");
    const manifestDir = join(vault, ".plur1bus", "apply-manifests");
    writeMemory(vault, "mem-a", "Resolvable A");
    writeKnowledge(vault, ["mem-a"]);

    const result = applyKnowledgeHubGraphLinks(
      { vaultPath: vault, reviewRoot: "plur1bus" },
      { confirm: true, manifestDir },
    );

    assert.strictEqual(result.updated, 1);
    assert.ok(result.manifestPath);
    assert.ok(existsSync(result.manifestPath));
    assert.strictEqual(readdirSync(manifestDir).length, 1);
  });
});

for (const mixed of [true, false]) it("N36-4-5 remove stale links only in verified blocks, mixed=" + mixed, () => {
  const vault = makeVault("hub-");
  const cfg = { vaultPath: vault };
  writeMemory(vault, "001");
  if (mixed) writeMemory(vault, "mem-b");
  const { filePath } = writeKnowledge(vault, mixed ? ["001", "mem-b"] : ["001"]);
  const apply = () => applyKnowledgeHubGraphLinks(cfg, { confirm: true });
  assert.equal(apply().updated, 1);
  const old = readFileSync(filePath, "utf8");
  const dir = join(vault, "plur1bus/memories");
  writeFileSync(join(dir, "copy.md"), readFileSync(join(dir, "001.md"), "utf8").replace("memory_id: 001", 'memory_id: "001"'));
  const plan = planKnowledgeHubGraphLinks(cfg);
  assert.deepEqual(plan.missingIds, ["001"]);
  assert.equal(plan.resolvable, Number(mixed));
  assert.equal(readFileSync(filePath, "utf8"), old);
  const edited = old.replace("Memory 001", "My version");
  writeFileSync(filePath, edited);
  assert.equal(apply().ok, false);
  assert.equal(readFileSync(filePath, "utf8"), edited);
  writeFileSync(filePath, old);
  const result = apply();
  assert.equal(result.updated, 1);
  const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
  assert.deepEqual(manifest.missingIds, ["001"]);
  assert.equal(manifest.resolvable, Number(mixed));
  const after = readFileSync(filePath, "utf8");
  assert.doesNotMatch(after, /Memory 001/);
  assert.equal(after.includes("plur1bus:managed:start"), mixed);
  assert.equal(apply().updated, 0);
  writeMemory(vault, "copy");
  assert.equal(apply().updated, 1);
  assert.match(readFileSync(filePath, "utf8"), /Memory 001/);
});

it("N37-4-3 flow lists preserve links and only an empty selection removes the block", () => {
  const vault = makeVault("hub-");
  const cfg = { vaultPath: vault };
  for (const id of ["mem-a", "001"]) writeMemory(vault, id);
  const { filePath } = writeKnowledge(vault, ["mem-a", "001"]);
  const apply = () => applyKnowledgeHubGraphLinks(cfg, { confirm: true });
  assert.equal(apply().updated, 1);
  const old = readFileSync(filePath, "utf8");
  const replace = value => old.replace("source_memories:\n  - mem-a\n  - 001", "source_memories: " + value);
  for (const value of ["[\n  mem-a, # first\n  001\n]", "[mem-a, 001]", "['mem-a', \"001\"]", "[unclosed", "not-a-list"]) {
    writeFileSync(filePath, replace(value));
    const result = apply();
    assert.equal(result.updated, 0);
    assert.equal(result.ok, value.endsWith("]"));
    assert.equal(readFileSync(filePath, "utf8"), replace(value));
  }
  writeFileSync(filePath, replace("[]"));
  assert.equal(apply().updated, 1);
  assert.doesNotMatch(readFileSync(filePath, "utf8"), /plur1bus:managed:start/);
});

it("N38-4-5 comments outside quoted YAML identifiers do not remove graph links", () => {
  const vault = makeVault("hub-");
  const cfg = { vaultPath: vault };
  writeMemory(vault, "mem-a");
  const { filePath } = writeKnowledge(vault, ["mem-a"]);
  const apply = () => applyKnowledgeHubGraphLinks(cfg, { confirm: true });
  assert.equal(apply().updated, 1);
  const old = readFileSync(filePath, "utf8");
  for (const value of ["mem-a # Sitzung", '"mem-a" # Sitzung', "'mem-a' # Sitzung"]) {
    const current = old.replace("  - mem-a", "  - " + value);
    writeFileSync(filePath, current);
    const result = apply();
    assert.equal(result.ok, true);
    assert.equal(result.plan.resolvable, 1);
    assert.equal(result.updated, 0);
    assert.equal(readFileSync(filePath, "utf8"), current);
  }
  writeFileSync(filePath, old.replace("  - mem-a", '  - "mem-a # Sitzung"'));
  assert.deepEqual(apply().plan.missingIds, ["mem-a # Sitzung"]);
});

it("N40-4-4 a separated comment after a flow list keeps the list valid", () => {
  const vault = makeVault("hub-");
  const cfg = { vaultPath: vault };
  writeMemory(vault, "mem-a");
  const { filePath } = writeKnowledge(vault, ["mem-a"]);
  const apply = () => applyKnowledgeHubGraphLinks(cfg, { confirm: true });
  assert.equal(apply().updated, 1);
  const old = readFileSync(filePath, "utf8");
  const withList = value => old.replace("source_memories:\n  - mem-a", "source_memories: " + value);
  for (const value of ["[mem-a]#note", "[mem-a] extra", "[mem-a # missing end", "['a] # not closed"]) {
    writeFileSync(filePath, withList(value));
    assert.equal(apply().ok, false);
    assert.equal(readFileSync(filePath, "utf8"), withList(value));
  }
  writeFileSync(filePath, withList("[mem-a, 'a] # b'] # note ]"));
  assert.deepEqual(apply().plan.missingIds, ["a] # b"]);
  writeFileSync(filePath, withList("[] # clear"));
  assert.equal(apply().updated, 1);
  assert.doesNotMatch(readFileSync(filePath, "utf8"), /plur1bus:managed:start/);
});

it("N44-4-3 N44-4-4 block and indented flow lists use the same literal identifiers", () => {
  const vault = makeVault("hub-");
  const cfg = { vaultPath: vault };
  writeMemory(vault, "Plan A");
  const { filePath } = writeKnowledge(vault, ["Plan A"]);
  const template = readFileSync(filePath, "utf8");
  for (const list of ["  - Plan A", "  # comment\n\n  [Plan A]", "  ['Plan A']", "  []"]) {
    writeFileSync(filePath, template.replace("  - Plan A", list));
    const result = applyKnowledgeHubGraphLinks(cfg, { confirm: true });
    assert.equal(result.ok, true, list);
    assert.equal(result.plan.resolvable, list === "  []" ? 0 : 1, list);
  }
  for (const list of ["  - {a: b}", "  - 'Plan A", "  - [Plan A]", "  [Plan A"]) {
    writeFileSync(filePath, template.replace("  - Plan A", list));
    assert.equal(applyKnowledgeHubGraphLinks(cfg, { confirm: true }).ok, false, list);
  }
});

it("N45-4-2 resolve C++ from both block and flow references", () => {
  const vault = makeVault("hub-");
  writeMemory(vault, "C++");
  const { filePath } = writeKnowledge(vault, ["C++"]);
  const template = readFileSync(filePath, "utf8");
  for (const list of ["  - C++", "  [C++]"]) {
    writeFileSync(filePath, template.replace("  - C++", list));
    const result = applyKnowledgeHubGraphLinks({ vaultPath: vault }, { confirm: true });
    assert.equal(result.ok, true, list);
    assert.equal(result.plan.resolvable, 1, list);
  }
});

it("N46-4-6 resolve an internal at sign from both block and flow references", () => {
  const vault = makeVault("hub-");
  writeMemory(vault, "team@work");
  const { filePath } = writeKnowledge(vault, ["team@work"]);
  const template = readFileSync(filePath, "utf8");
  for (const list of ["  - team@work", "  [team@work]"]) {
    writeFileSync(filePath, template.replace("  - team@work", list));
    const result = applyKnowledgeHubGraphLinks({ vaultPath: vault }, { confirm: true });
    assert.equal(result.ok, true, list);
    assert.equal(result.plan.resolvable, 1, list);
  }
});

it("N50-4-4 N49-4-5 block entries preserve internal brackets and commas", () => {
  const vault = makeVault("hub-");
  for (const id of ["Plan, Teil 2", "Plan", "Teil 2", "Plan [Q2]"]) writeMemory(vault, id);
  const { filePath } = writeKnowledge(vault, ["Plan"]);
  const template = readFileSync(filePath, "utf8");
  for (const [list, count] of [['  - Plan [Q2]', 1], ['  - "Plan [Q2]"', 1], ['  - Plan, Teil 2', 1], ['  ["Plan, Teil 2"]', 1], ['  [Plan, Teil 2]', 2]]) {
    writeFileSync(filePath, template.replace("  - Plan", list));
    const result = applyKnowledgeHubGraphLinks({ vaultPath: vault }, { confirm: true });
    assert.equal(result.ok, true, list);
    assert.equal(result.plan.resolvable, count, list);
  }
});
