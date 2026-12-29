import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildManagedBlock, replaceManagedBlock, writeManagedBlockFile } from "../lib/obsidian-control-room.js";
import { buildManagedBlock as buildOverview, replaceManagedBlock as replaceOverview } from "../lib/obsidian/managed-blocks.js";
import { generateTaskSuggestions } from "../lib/obsidian/tasks-generator.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { realPath } from "../lib/store-location.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const rel = "tasks/task-suggestions.md";
function fixture() {
  const vaultPath = makeTempDir("task-vault-");
  const cfg = { vaultPath, optionalIntegrations: { tasks: true } };
  const baseDbPath = makeTempDir("task-db-");
  const options = { mutationPolicy: confirmedObsidianPolicy({ baseDbPath }) };
  const path = join(vaultPath, "plur1bus", rel);
  const generate = (tasks = []) => generateTaskSuggestions(cfg, tasks, options);
  return { cfg, baseDbPath, options, path, generate };
}

test("R11-W8 tasks build preserves edited checkboxes and human text across repeated builds", () => {
  const { cfg, options, path, generate } = fixture();
  writeManagedBlockFile(cfg, rel, { id: "task-1" }, "- [ ] Call Pat", options);
  const edited = "Private\n" + readFileSync(path, "utf8").replace("[ ]", "[x]");
  writeFileSync(path, edited);
  assert.ok(generate().ok);
  assert.ok(generate([{ id: "r", title: "Later" }]).ok);
  assert.ok(readFileSync(path, "utf8").startsWith(edited));
});

test("T4-17 task build reports a record conflict and the records that succeeded", () => {
  const { cfg, generate } = fixture();
  generate();
  const path = join(cfg.vaultPath, "plur1bus/records/tasks/task-review-dashboard.md");
  const edited = readFileSync(path, "utf8").replace("No summary provided.", "Edited");
  writeFileSync(path, edited);
  const result = generate([{ id: "task-review-dashboard" }, { id: "other" }]);
  assert.equal(result.ok, false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.recordsWritten, 1);
  assert.equal(readFileSync(path, "utf8"), edited);
  assert.ok(existsSync(join(cfg.vaultPath, "plur1bus/records/tasks/other.md")));
});

const descriptor = { id: "task-1", keepIdentical: true };
const block = buildManagedBlock({ ...descriptor, body: "- [ ] Test" });
for (const [kind, text] of [
  ["missing end", block.split("<!-- plur1bus:managed:end")[0]],
  ["nested", buildManagedBlock({ id: "outer", body: block })],
  ["duplicate", block + "\n" + block],
]) test("T4-12 conflicting task markers preserve the entire document, " + kind, () => {
  const result = replaceManagedBlock(text, descriptor, "- [ ] Test");
  assert.ok(result.conflict);
  assert.equal(result.content, text);
  assert.equal(result.changed, false);
});

test("T4-13 a manual edit during a task checkpoint wins", () => {
  const { cfg, path, options } = fixture();
  writeManagedBlockFile(cfg, rel, { id: "task-0" }, "initial", options);
  const result = writeManagedBlockFile(cfg, rel, {
    ...descriptor, beforeWrite() { writeFileSync(path, "Manual"); },
  }, "next", options);
  assert.ok(result.conflict);
  assert.equal(readFileSync(path, "utf8"), "Manual");
});

test("T4-13 two processes adding tasks to one target preserve both blocks", async () => {
  const { cfg, path, options, baseDbPath } = fixture();
  const ready = join(baseDbPath, "ready");
  const code = `
    import { writeFileSync } from "node:fs";
    import { confirmedObsidianPolicy } from "./tests/helpers/obsidian-mutation-policy.js";
    import { writeManagedBlockFile } from "./lib/obsidian-control-room.js";
    const result = writeManagedBlockFile(${JSON.stringify(cfg)}, "${rel}", {
      id: "task-rbi-child", beforeWrite() {
        writeFileSync(${JSON.stringify(ready)}, "ready");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
      }
    }, "Child", { mutationPolicy: confirmedObsidianPolicy({ baseDbPath: ${JSON.stringify(baseDbPath)} }) });
    if (result.conflict) process.exitCode = 1;
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code],
    { cwd: new URL("../", import.meta.url), stdio: "inherit", timeout: 10000 });
  const done = once(child, "exit");
  for (let i = 0; i < 500 && !existsSync(ready); i++) await sleep(10);
  assert.ok(existsSync(ready));
  const result = writeManagedBlockFile(cfg, rel, { id: "task-rbi-parent" }, "Parent", options);
  assert.equal((await done)[0], 0);
  assert.equal(result.conflict, null);
  const text = readFileSync(path, "utf8");
  assert.match(text, /Child/);
  assert.match(text, /Parent/);
});

test("generator preserves a changed JSONL file and an unrelated task record", () => {
  const { cfg, generate } = fixture();
  generate();
  const json = join(cfg.vaultPath, "plur1bus/tasks/task-suggestions.jsonl");
  const record = join(cfg.vaultPath, "plur1bus/records/tasks/other.md");
  writeFileSync(json, "user data");
  writeFileSync(record, "private note");
  assert.equal(generate([{ id: "other" }]).ok, false);
  assert.equal(readFileSync(json, "utf8"), "user data");
  assert.equal(readFileSync(record, "utf8"), "private note");
});

test("U4-8 truncated task identities conflict before appending another checkbox", () => {
  const { cfg, path, options, generate } = fixture();
  const id = "task-" + "a".repeat(64);
  writeManagedBlockFile(cfg, rel, { id }, "- [ ] Call Pat", options);
  const damaged = readFileSync(path, "utf8").replace(id, id.slice(0, -1));
  writeFileSync(path, damaged);
  assert.equal(writeManagedBlockFile(cfg, rel, { id }, "- [ ] Call Pat", options).conflict?.type, "managed_block_structure");
  assert.equal(generate().ok, false);
  assert.equal(readFileSync(path, "utf8"), damaged);
  const old = buildManagedBlock({ id: "task-rbi-legacy-001", body: "old" });
  assert.equal(replaceManagedBlock(old, { id }, "new").conflict, null);
});

for (const edit of ["intact", "checked", "extra", "json"]) test("U4-11 old overview " + edit, () => {
  const { path, generate } = fixture();
  generate();
  const json = path.replace(/\.md$/, ".jsonl");
  const original = readFileSync(path, "utf8").split("\n").slice(1).join("\n").split("<!-- task-jsonl")[0];
  const before = edit === "checked" ? original.replace("[ ]", "[x]") : edit === "extra" ? "My note\n" + original : original;
  if (edit === "json") writeFileSync(json, "Personal data");
  const jsonBefore = readFileSync(json, "utf8");
  writeFileSync(path, before);
  const result = generate();
  const after = readFileSync(path, "utf8");
  assert.equal(readFileSync(json, "utf8"), jsonBefore);
  assert.equal(result.ok, edit === "intact");
  if (edit === "intact") {
    assert.match(after, /id="task-overview"/);
    assert.equal(after.split("Review PLUR1BUS Living Dashboard proposals").length, 2);
    assert.equal(generate().ok, true);
  } else {
    assert.equal(after, before);
    assert.ok(result.conflicts.includes(rel));
  }
});

test("U4-12 CRLF overview keeps its checksum and surrounding user text", () => {
  const { cfg, path, generate } = fixture();
  generate();
  const record = join(cfg.vaultPath, "plur1bus/records/tasks/task-review-dashboard.md");
  const winRecord = readFileSync(record, "utf8").replaceAll("\n", "\r\n");
  writeFileSync(record, winRecord);
  const win = "User\r\n" + readFileSync(path, "utf8").replaceAll("\n", "\r\n") + "Tail\r\n";
  writeFileSync(path, win);
  assert.equal(generate().ok, true);
  assert.equal(readFileSync(path, "utf8"), win);
  assert.equal(readFileSync(record, "utf8"), winRecord);
  assert.equal(generate([{ id: "next", title: "Next" }]).ok, true);
  const updated = readFileSync(path, "utf8");
  assert.ok(updated.startsWith("User\r\n") && updated.endsWith("Tail\r\n"));
  assert.match(updated, /Next/);
});

test("U4-13 task records use the confirmed agent and reject foreign attribution", () => {
  const { cfg, path, generate, options } = fixture();
  assert.ok(generate().ok);
  const dir = join(cfg.vaultPath, "plur1bus/records/tasks");
  const record = join(dir, "task-review-dashboard.md");
  assert.match(readFileSync(record, "utf8"), /agentId: "test-agent"/);
  const before = readFileSync(path, "utf8");
  for (const other of [{ agentId: "main" }, { agent_id: "main" }]) {
    assert.equal(generate([{ id: "foreign", ...other }]).ok, false);
    assert.equal(existsSync(join(dir, "foreign.md")), false);
  }
  assert.equal(generateTaskSuggestions(cfg, [], { ...options, agentId: "other" }).ok, false);
  assert.equal(readFileSync(path, "utf8"), before);
  const foreign = readFileSync(record, "utf8").replace('agentId: "test-agent"', "agentId: other");
  writeFileSync(record, foreign);
  assert.equal(generate([{ id: "task-review-dashboard", title: "New" }]).ok, false);
  assert.equal(readFileSync(record, "utf8"), foreign);
});

test("U4-12 a legacy CRLF body hash survives LF conversion while edits still conflict", () => {
  const overview = { id: "task-overview", attrs: { type: "task" }, body: "Line one\r\nLine two" };
  const old = buildOverview(overview).replaceAll("\r\n", "\n");
  assert.equal(replaceOverview(old, { ...overview, body: "Next" }).conflict, null);
  assert.ok(replaceOverview(old.replace("Line two", "changed"), overview).conflict);
});

test("V4-6 missing task prefix conflicts in both writers without duplicating a checkbox", () => {
  const { cfg, path, options, generate } = fixture();
  const id = "task-" + "f".repeat(64);
  writeManagedBlockFile(cfg, rel, { id }, "- [ ] Call Pat", options);
  const damaged = readFileSync(path, "utf8").replace(id, id.slice(1));
  writeFileSync(path, damaged);
  assert.equal(writeManagedBlockFile(cfg, rel, { id }, "- [ ] Call Pat", options).conflict?.type, "managed_block_structure");
  assert.equal(generate().ok, false);
  assert.equal(readFileSync(path, "utf8"), damaged);
});

for (const agentId of ["123", "007", "true", "false", "null"]) test("V4-13 repeat tasks build preserves agent " + agentId, () => {
  const { cfg, baseDbPath } = fixture();
  const options = { mutationPolicy: confirmedObsidianPolicy({ baseDbPath, agentId }) };
  assert.ok(generateTaskSuggestions(cfg, [], options).ok);
  assert.ok(generateTaskSuggestions(cfg, [], options).ok);
  const path = join(cfg.vaultPath, "plur1bus/records/tasks/task-review-dashboard.md");
  assert.ok(readFileSync(path, "utf8").includes('agentId: "' + agentId + '"'));
});

test("V4-13 the record parser keeps legacy 007 distinct from 7", async () => {
  const { parseFrontmatter } = await import("../lib/obsidian/frontmatter.js");
  const parsed = parseFrontmatter("---\nagentId: 007\nagent_id: 7\npriority: 7\n---\n");
  assert.equal(parsed.frontmatter.agentId, "007");
  assert.equal(parsed.frontmatter.agent_id, "7");
  assert.equal(parsed.frontmatter.priority, 7);
});

for (const identity of ["old", null]) test(identity
  ? "V4-13 a verified task with bare 007 can only be refreshed by 007"
  : "N46-4-3 a legacy task without a receipt for its original ID is preserved even for 007", async () => {
  const { cfg, baseDbPath } = fixture();
  const { writeGeneratedNote } = await import("../lib/obsidian/record-writer.js");
  const { recordFrontmatter } = await import("../lib/obsidian/record-schema.js");
  const { formatFrontmatter } = await import("../lib/obsidian/frontmatter.js");
  const policy = agentId => confirmedObsidianPolicy({ baseDbPath, agentId });
  const targetPath = join(cfg.vaultPath, "plur1bus/records/tasks/old.md");
  const fields = recordFrontmatter({ id: "old", type: "task", agentId: "007" });
  const id = "record-old";
  const legacy = formatFrontmatter(fields, buildOverview({ id, body: "Original" })).replace('agentId: "007"', 'agentId: 007');
  assert.ok(writeGeneratedNote({ vaultPath: cfg.vaultPath, targetPath }, legacy, id, policy("007"), fields, identity).ok);
  const refresh = agentId => generateTaskSuggestions(cfg, [{ id: "old", title: "Updated" }], { mutationPolicy: policy(agentId) });
  assert.equal(refresh("7").ok, false);
  assert.equal(readFileSync(targetPath, "utf8"), legacy);
  if (!identity) {
    assert.equal(refresh("007").ok, false);
    assert.equal(readFileSync(targetPath, "utf8"), legacy);
    return;
  }
  assert.equal(refresh("007").ok, true);
  assert.match(readFileSync(targetPath, "utf8"), /^agentId: "007"$/m);
});

test("N15-4-2 protected Obsidian writers work through a symlinked vaultPath and still block intra-vault symlinks", {
  skip: process.platform === "win32" && "symlinks require elevated privileges on win32",
}, async () => {
  const { symlinkSync, mkdirSync } = await import("node:fs");
  const { generateLinkSuggestions } = await import("../lib/obsidian/link-suggestions.js");
  const { buildWeeklySynthesis } = await import("../lib/obsidian/weekly-synthesis.js");
  const { runMaintenanceDeep } = await import("../lib/obsidian/maintenance-deep.js");

  const realVault = makeTempDir("n15-4-2-real-");
  const aliasParent = makeTempDir("n15-4-2-alias-");
  const aliasVault = join(aliasParent, "vault-link");
  symlinkSync(realVault, aliasVault);

  const baseDbPath = makeTempDir("n15-4-2-db-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath });
  const cfg = { vaultPath: aliasVault, optionalIntegrations: { tasks: true } };
  const opts = { mutationPolicy, agentId: mutationPolicy.agentId };

  // First run: reviewRoot subdirectory does not exist yet.
  assert.equal(generateLinkSuggestions(cfg, { ...opts, records: [{ id: "rec-1", title: "Alpha" }] }).ok, true);
  assert.equal(generateTaskSuggestions(cfg, [{ id: "t-1", title: "Do work" }], opts).ok, true);
  assert.equal(buildWeeklySynthesis(cfg, { ...opts, week: "2026-W50" }).ok, true);
  assert.equal(runMaintenanceDeep(cfg, { ...opts, records: [] }).ok, true);

  // Second run: subdirectories now exist; receipts must still verify both via alias and via realVault.
  assert.equal(generateLinkSuggestions(cfg, { ...opts, records: [{ id: "rec-1", title: "Beta" }] }).ok, true);
  assert.equal(generateTaskSuggestions({ ...cfg, vaultPath: realVault }, [{ id: "t-1", title: "Do work 2" }], opts).ok, true);
  assert.equal(buildWeeklySynthesis({ ...cfg, vaultPath: realVault }, { ...opts, week: "2026-W50" }).ok, true);

  // Intra-vault symlink target must still be rejected.
  const outside = makeTempDir("n15-4-2-outside-");
  mkdirSync(join(realVault, "plur1bus", "records", "tasks"), { recursive: true });
  const badTarget = join(realVault, "plur1bus", "records", "tasks", "symlinked.md");
  symlinkSync(join(outside, "escape.md"), badTarget);
  const badRes = generateTaskSuggestions(cfg, [{ id: "symlinked", title: "Blocked" }], opts);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.conflicts.some(p => p.includes("symlinked.md")), JSON.stringify(badRes));
});

test("N15-4-4 generateTaskSuggestions rejects spaceless managed markers without corrupting task file", () => {
  const { cfg, path, generate } = fixture();
  assert.equal(generate([{ id: "good", title: "Safe task" }]).ok, true);
  const before = readFileSync(path, "utf8");
  const bad = generate([{ id: "bad", title: "Check <!--plur1bus:managed:end --> now" }]);
  assert.equal(bad.ok, false);
  assert.ok(bad.conflicts.includes(rel));
  assert.equal(readFileSync(path, "utf8"), before);
});

test("N15-4-6 multi-workspace config without global vaultPath forwards options through writeRecords and helpers", async () => {
  const { readRecords } = await import("../lib/obsidian/record-index.js");
  const { findArchiveCandidates } = await import("../lib/obsidian/archive-rotation.js");
  const vaultA = makeTempDir("n15-4-6-a-");
  const vaultB = makeTempDir("n15-4-6-b-");
  const baseDbPath = makeTempDir("n15-4-6-db-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath, agentId: "work", workspaceIdentity: "workspace:v1:work" });
  const multiCfg = {
    optionalIntegrations: { tasks: true },
    workspaces: [
      { agent_id: "personal", workspace_id: "personal", path: vaultA },
      { agent_id: "work", workspace_id: "work", path: vaultB },
    ],
  };
  const opts = { agentId: "work", workspaceKey: "work", mutationPolicy };
  const res = generateTaskSuggestions(multiCfg, [{ id: "work-task", title: "Ship patch" }], opts);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(existsSync(join(vaultB, "plur1bus", "records", "tasks", "work-task.md")), true);
  assert.equal(existsSync(join(vaultA, "plur1bus", "records", "tasks", "work-task.md")), false);
  assert.equal(readRecords(multiCfg, opts).length, 1);
  assert.ok(Array.isArray(findArchiveCandidates(multiCfg, opts)));

  // N16-4-4: graph-link-writer and memory-note-writer helpers also forward options without global vaultPath.
  const { writeGraphLinks } = await import("../lib/obsidian/graph-link-writer.js");
  const {
    writeMemoryNotes,
    writeMemoryNotesAsync,
    archiveMemoryNotes,
    backfillMemoryNoteScope,
  } = await import("../lib/obsidian/memory-note-writer.js");
  const graphRes = await writeGraphLinks({ ...multiCfg, graphLinks: { enabled: true } }, [{ id: "work-task", path: "records/tasks/work-task.md", type: "task" }], opts);
  assert.equal(graphRes.ok, true);
  assert.equal(graphRes.conflicts.length, 0);

  const memRec = { id: "mem-work-1", text: "Multi-workspace memory", summary: "Summary", category: "fact", scope: "workspace", agentId: "work", workspaceKey: "work" };
  assert.equal(writeMemoryNotes(multiCfg, [memRec], opts).written, 1);
  assert.equal(existsSync(join(vaultB, "plur1bus", "memories", "mem-work-1.md")), true);
  assert.equal(existsSync(join(vaultA, "plur1bus", "memories", "mem-work-1.md")), false);
  const asyncRec = { ...memRec, id: "mem-work-2" };
  assert.equal((await writeMemoryNotesAsync(multiCfg, [asyncRec], opts)).written, 1);
  assert.equal(backfillMemoryNoteScope(multiCfg, { ...opts, dryRun: true }).errors, 0);
  const archiveDir = makeTempDir("n16-4-4-archive-");
  assert.equal(archiveMemoryNotes(multiCfg, ["mem-work-1"], { ...opts, archiveDir }).archived, 1);
});

test("N17-5-1/N18-4-4 project-hub and evening-deep-review refuse unreceipted personal notes", async () => {
  const { generateProjectHub, runEveningDeepReview } = await import("../lib/obsidian-control-room.js");
  const vault = makeTempDir("n17-5-1-vault-");
  const baseDbPath = makeTempDir("n17-5-1-db-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath, agentId: "main", workspaceIdentity: "workspace:v1:main" });
  const cfg = { vaultPath: vault, reviewRoot: "plur1bus", mode: "apply", allowWrite: true, graphLinks: { enabled: true } };
  const opts = { agentId: "main", workspaceKey: "workspace:v1:main", mutationPolicy };

  mkdirSync(join(vault, "plur1bus", "project-hubs"), { recursive: true });
  const personalHub = join(vault, "plur1bus", "project-hubs", "alpha.md");
  writeFileSync(personalHub, "# Private Alpha Notes\nDo not touch.\n");
  const hubRes = generateProjectHub(cfg, "alpha", opts);
  assert.equal(hubRes.ok, false);
  assert.ok(hubRes.conflict);
  assert.equal(readFileSync(personalHub, "utf8"), "# Private Alpha Notes\nDo not touch.\n");

  const fixedNow = new Date("2026-10-15T20:00:00.000Z");
  const personalEvening = join(vault, "plur1bus", "evening-deep-review-2026-10-15-2000.md");
  writeFileSync(personalEvening, "# My personal evening journal\n");
  const evRes = runEveningDeepReview(cfg, { ...opts, now: fixedNow, records: [] });
  assert.equal(evRes.ok, false);
  assert.ok(evRes.artifact?.conflict);
  assert.equal(readFileSync(personalEvening, "utf8"), "# My personal evening journal\n");
});

test("N17-4-3/N18-4-2/N18-4-3/N18-4-4 symlinked notes, KNOWLEDGE.md, and .plur1bus writers fail closed", {
  skip: process.platform === "win32" && "symlinks require elevated privileges on win32",
}, async () => {
  const { readdirSync } = await import("node:fs");
  const { generateProjectHub } = await import("../lib/obsidian-control-room.js");
  const { writeGraphLinks } = await import("../lib/obsidian/graph-link-writer.js");
  const { writeMemoryNotes, writeMemoryNotesAsync, backfillMemoryNoteScope } = await import("../lib/obsidian/memory-note-writer.js");
  const { applyKnowledgeHubGraphLinks } = await import("../lib/obsidian/knowledge-hub-graph.js");
  const { updateLinkIndex } = await import("../lib/obsidian/link-index.js");
  const { applySemanticLinkIndex, runSemanticLinkIndexBatch } = await import("../lib/obsidian/semantic-link-discoverer.js");
  const vault = makeTempDir("n17-4-3-vault-");
  const outside = makeTempDir("n17-4-3-out-");
  const outsideMeta = makeTempDir("n18-4-3-meta-");
  const baseDbPath = makeTempDir("n17-4-3-db-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath, agentId: "main", workspaceIdentity: "workspace:v1:main" });
  const cfg = { vaultPath: vault, reviewRoot: "plur1bus", mode: "apply", allowWrite: true, graphLinks: { enabled: true } };
  const opts = { agentId: "main", workspaceKey: "workspace:v1:main", mutationPolicy };

  // Symlinked project-hubs/<slug>.md, graph-link record, and memories/ directory are blocked fail-closed (N17-4-3)
  mkdirSync(join(vault, "plur1bus", "project-hubs"), { recursive: true });
  writeFileSync(join(outside, "secret.md"), "TOP_SECRET_EXTERNAL\n");
  symlinkSync(join(outside, "secret.md"), join(vault, "plur1bus", "project-hubs", "linked.md"));
  const linkedHub = generateProjectHub(cfg, "linked", opts);
  assert.equal(linkedHub.ok, false);
  assert.equal(readFileSync(join(outside, "secret.md"), "utf8"), "TOP_SECRET_EXTERNAL\n");

  mkdirSync(join(vault, "plur1bus", "records", "tasks"), { recursive: true });
  symlinkSync(join(outside, "secret.md"), join(vault, "plur1bus", "records", "tasks", "t-link.md"));
  const glRes = await writeGraphLinks(cfg, [{ id: "t-link", path: "records/tasks/t-link.md", type: "task" }], opts);
  assert.ok(glRes.conflicts.includes("t-link"), JSON.stringify(glRes));
  assert.equal(readFileSync(join(outside, "secret.md"), "utf8"), "TOP_SECRET_EXTERNAL\n");

  symlinkSync(outside, join(vault, "plur1bus", "memories"));
  const syncMem = writeMemoryNotes(cfg, [{ id: "m-1", text: "Blocked", summary: "Blocked" }], opts);
  assert.equal(syncMem.written, 0);
  assert.ok(syncMem.errors >= 1);
  assert.equal(existsSync(join(outside, "m-1.md")), false);
  const asyncMem = await writeMemoryNotesAsync(cfg, [{ id: "m-2", text: "Blocked", summary: "Blocked" }], opts);
  assert.equal(asyncMem.written, 0);
  assert.ok(asyncMem.errors >= 1);
  assert.equal(existsSync(join(outside, "m-2.md")), false);
  const bfRes = backfillMemoryNoteScope(cfg, opts);
  assert.equal(bfRes.updated, 0);
  assert.ok(bfRes.errors >= 1);

  // N18-4-2: applyKnowledgeHubGraphLinks returns ok=false on symlinked memory/KNOWLEDGE.md
  mkdirSync(join(vault, "memory"), { recursive: true });
  symlinkSync(join(outside, "secret.md"), join(vault, "memory", "KNOWLEDGE.md"));
  const khSymlink = applyKnowledgeHubGraphLinks(cfg, { ...opts, confirm: true });
  assert.equal(khSymlink.ok, false, JSON.stringify(khSymlink));
  assert.deepEqual(khSymlink.conflicts, ["memory/KNOWLEDGE.md"]);
  assert.equal(readFileSync(join(outside, "secret.md"), "utf8"), "TOP_SECRET_EXTERNAL\n");

  // N18-4-3: symlinked .plur1bus blocks updateLinkIndex, applySemanticLinkIndex, checkpoint, and knowledge-hub manifest
  const semanticPolicy = confirmedObsidianPolicy({ baseDbPath, agentId: "main", workspaceIdentity: "workspace:v1:main", command: ["semantic-discovery", "confirm"] });
  const semOpts = { ...opts, mutationPolicy: semanticPolicy };
  const vaultMeta = makeTempDir("n18-4-3-vault-");
  symlinkSync(outsideMeta, join(vaultMeta, ".plur1bus"));
  const metaCfg = { vaultPath: vaultMeta, reviewRoot: "plur1bus", mode: "apply", allowWrite: true };
  assert.deepEqual(await updateLinkIndex(vaultMeta, () => ({}), { mutationPolicy: semanticPolicy }), { written: false, reason: "symlink_blocked" });

  mkdirSync(join(vaultMeta, "plur1bus", "memories"), { recursive: true });
  writeFileSync(join(vaultMeta, "plur1bus", "memories", "m1.md"), "---\nmemory_id: m1\nplur1bus_type: memory\nagent_id: main\nworkspace_id: workspace:v1:main\n---\n\n# M1\nBody text one.\n");
  writeFileSync(join(vaultMeta, "plur1bus", "memories", "m2.md"), "---\nmemory_id: m2\nplur1bus_type: memory\nagent_id: main\nworkspace_id: workspace:v1:main\n---\n\n# M2\nBody text two.\n");
  const sidecarRecords = [
    { id: "m1", vector: [1, 0], agentId: "main", workspaceId: "workspace:v1:main" },
    { id: "m2", vector: [1, 0], agentId: "main", workspaceId: "workspace:v1:main" },
  ];
  const semApply = await applySemanticLinkIndex(metaCfg, { ...semOpts, confirm: true, sidecarRecords, threshold: 0.5 });
  assert.equal(semApply.ok, false, JSON.stringify(semApply));
  assert.equal(semApply.reason, "symlink_blocked");
  const semBatch = await runSemanticLinkIndexBatch(metaCfg, { ...semOpts, confirm: true, sidecarRecords, threshold: 0.5 });
  assert.equal(semBatch.ok, false, JSON.stringify(semBatch));
  assert.equal(semBatch.reason, "symlink_blocked");

  mkdirSync(join(vaultMeta, "memory"), { recursive: true });
  writeFileSync(join(vaultMeta, "memory", "KNOWLEDGE.md"), "---\nsource_memories:\n  - m1\n---\n\n# Knowledge\n");
  const khManifestBlocked = applyKnowledgeHubGraphLinks(metaCfg, { ...opts, confirm: true });
  assert.equal(khManifestBlocked.ok, false, JSON.stringify(khManifestBlocked));
  assert.equal(khManifestBlocked.reason, "symlink_blocked");
  assert.deepEqual(readdirSync(outsideMeta), [], "nothing written through symlinked .plur1bus");
});

test("N17-4-4/N17-4-5 multi-workspace options propagate to memory-note-writer scope, semantic-link-discoverer, and knowledge-hub-graph", async () => {
  const { writeMemoryNotes, archiveMemoryNotes, backfillMemoryNoteScope } = await import("../lib/obsidian/memory-note-writer.js");
  const { readMemoryMirrorRecords, planSemanticLinkIndexDryRun, discoverSemanticLinks } = await import("../lib/obsidian/semantic-link-discoverer.js");
  const { planKnowledgeHubGraphLinks } = await import("../lib/obsidian/knowledge-hub-graph.js");
  const vaultA = makeTempDir("n17-4-4-a-");
  const vaultB = makeTempDir("n17-4-4-b-");
  const baseDbPath = makeTempDir("n17-4-4-db-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath, agentId: "work", workspaceIdentity: "workspace:v1:work" });
  const multiCfg = {
    workspaces: [
      { agent_id: "personal", workspace_id: "personal", path: vaultA },
      { agent_id: "work", workspace_id: "work", path: vaultB },
    ],
  };
  const opts = { agentId: "work", workspaceKey: "work", mutationPolicy };

  // N17-4-4: renderNote uses options.agentId/workspaceKey when record and rawConfig omit them
  assert.equal(writeMemoryNotes(multiCfg, [{ id: "mem-scope-1", text: "Work item", summary: "Work", category: "fact", scope: "workspace" }], opts).written, 1);
  const rendered = readFileSync(join(vaultB, "plur1bus", "memories", "mem-scope-1.md"), "utf8");
  assert.match(rendered, /^agent_id: work$/m);
  assert.match(rendered, /^workspace_id: work$/m);

  // N17-4-4: backfillMemoryNoteScope populates missing scope from options in multi-workspace config
  writeFileSync(join(vaultB, "plur1bus", "memories", "mem-unscoped.md"), "---\nmemory_id: mem-unscoped\nplur1bus_type: memory\n---\n\n# Unscoped\nBody\n");
  const bf = backfillMemoryNoteScope(multiCfg, opts);
  assert.equal(bf.updated, 1, JSON.stringify(bf));
  const backfilled = readFileSync(join(vaultB, "plur1bus", "memories", "mem-unscoped.md"), "utf8");
  assert.match(backfilled, /^agent_id: work$/m);
  assert.match(backfilled, /^workspace_id: work$/m);

  // N17-4-4: archiveMemoryNotes isolates archive folder by options.workspaceKey instead of "default"
  const archiveDir = makeTempDir("n17-4-4-arch-");
  assert.equal(archiveMemoryNotes(multiCfg, ["mem-unscoped"], { ...opts, archiveDir }).archived, 1);
  assert.equal(existsSync(join(archiveDir, "obsidian-mirrors", "work")), true);
  assert.equal(existsSync(join(archiveDir, "obsidian-mirrors", "default")), false);

  // N17-4-5: semantic-link-discoverer and knowledge-hub-graph resolve multi-workspace vaults via options
  const mirrors = readMemoryMirrorRecords(multiCfg, opts);
  assert.equal(mirrors.records.length, 1);
  assert.equal(mirrors.records[0].id, "mem-scope-1");
  const dryPlan = await planSemanticLinkIndexDryRun(multiCfg, { ...opts, sidecarRecords: [] });
  assert.equal(dryPlan.stats?.mirrorsTotal ?? dryPlan.mirrorsTotal ?? mirrors.records.length, 1);
  const discRes = await discoverSemanticLinks(multiCfg, [], { ...opts, pool: {} });
  assert.equal(discRes.processed, 0);

  mkdirSync(join(vaultB, "memory"), { recursive: true });
  writeFileSync(join(vaultB, "memory", "KNOWLEDGE.md"), "---\nsource_memories:\n  - mem-scope-1\n---\n\n# Knowledge\n");
  const khPlan = planKnowledgeHubGraphLinks(multiCfg, opts);
  assert.equal(khPlan.ok, true, JSON.stringify(khPlan));
  assert.equal(khPlan.resolvable, 1);

  // N18-4-5: explicit options override top-level rawConfig defaults across writers and manifests
  const { applyKnowledgeHubGraphLinks } = await import("../lib/obsidian/knowledge-hub-graph.js");
  const { applySemanticLinkIndex } = await import("../lib/obsidian/semantic-link-discoverer.js");
  const mixedCfg = {
    agentId: "main",
    workspaceKey: "main",
    workspaces: multiCfg.workspaces,
  };
  assert.equal(writeMemoryNotes(mixedCfg, [{ id: "mem-opt-2", text: "Second work item", summary: "Work 2", category: "fact", scope: "workspace" }], opts).written, 1);
  const renderedMixed = readFileSync(join(vaultB, "plur1bus", "memories", "mem-opt-2.md"), "utf8");
  assert.match(renderedMixed, /^agent_id: work$/m);
  assert.match(renderedMixed, /^workspace_id: work$/m);

  writeFileSync(join(vaultB, "plur1bus", "memories", "mem-mixed-unscoped.md"), "---\nmemory_id: mem-mixed-unscoped\nplur1bus_type: memory\n---\n\n# Mixed\nBody\n");
  assert.equal(backfillMemoryNoteScope(mixedCfg, opts).updated, 1);
  const backfilledMixed = readFileSync(join(vaultB, "plur1bus", "memories", "mem-mixed-unscoped.md"), "utf8");
  assert.match(backfilledMixed, /^agent_id: work$/m);
  assert.match(backfilledMixed, /^workspace_id: work$/m);

  const mixedArchiveDir = makeTempDir("n18-4-5-arch-");
  assert.equal(archiveMemoryNotes(mixedCfg, ["mem-mixed-unscoped"], { ...opts, archiveDir: mixedArchiveDir }).archived, 1);
  assert.equal(existsSync(join(mixedArchiveDir, "obsidian-mirrors", "work")), true);
  assert.equal(existsSync(join(mixedArchiveDir, "obsidian-mirrors", "main")), false);

  const khApplied = applyKnowledgeHubGraphLinks(mixedCfg, { ...opts, confirm: true });
  assert.equal(khApplied.ok, true, JSON.stringify(khApplied));
  const khManifest = JSON.parse(readFileSync(khApplied.manifestPath, "utf8"));
  assert.equal(khManifest.agentId, "work");
  assert.equal(khManifest.workspaceId, "work");

  const workSemanticPolicy = confirmedObsidianPolicy({ baseDbPath, agentId: "work", workspaceIdentity: "workspace:v1:work", command: ["semantic-discovery", "confirm"] });
  const semApplied = await applySemanticLinkIndex(mixedCfg, {
    ...opts,
    mutationPolicy: workSemanticPolicy,
    confirm: true,
    threshold: 0.5,
    sidecarRecords: [
      { id: "mem-scope-1", vector: [1, 0], agentId: "work", workspaceId: "work" },
      { id: "mem-opt-2", vector: [1, 0], agentId: "work", workspaceId: "work" },
    ],
  });
  assert.equal(semApplied.ok, true, JSON.stringify(semApplied));
  const semManifest = JSON.parse(readFileSync(semApplied.manifestPath, "utf8"));
  assert.equal(semManifest.agentId, "work");
  assert.equal(semManifest.workspaceId, "work");
});

test("N19-4-3/N19-4-4/N19-4-5/N19-4-6/N19-5-1/N19-5-3 symlinked .plur1bus, reviewRoot, and subdirs fail closed across lens, confirm, rotate, and readers", {
  skip: process.platform === "win32" && "symlinks require elevated privileges on win32",
}, async () => {
  const { saveSemanticLensIndex, saveSemanticLensIndexAsync } = await import("../lib/semantic-lens-writer.js");
  const { prepareSemanticDiscovery, confirmSemanticDiscovery } = await import("../lib/obsidian-semantic-discovery-flow.js");
  const { readRecords, readMemoryNotes } = await import("../lib/obsidian/record-index.js");
  const { readMemoryMirrorRecords } = await import("../lib/obsidian/semantic-link-discoverer.js");
  const { findArchiveCandidates, rotateOldArchives } = await import("../lib/obsidian/archive-rotation.js");
  const { handleObsidianBridgeCommand } = await import("../lib/obsidian-control-room.js");

  const baseDbPath = makeTempDir("n19-sym-db-");
  const vaultPath = makeTempDir("n19-sym-vault-");
  const outside = makeTempDir("n19-sym-outside-");
  const policy = confirmedObsidianPolicy({ baseDbPath, agentId: "main", workspaceIdentity: "workspace:v1:main", command: ["semantic-discovery", "confirm"] });

  // 1) N19-4-3 & N19-4-4: symlinked .plur1bus blocks saveSemanticLensIndex(Async) and confirmSemanticDiscovery
  symlinkSync(outside, join(vaultPath, ".plur1bus"));
  assert.deepEqual(saveSemanticLensIndex(vaultPath, { version: 1 }, { mutationPolicy: policy }), { written: false, reason: "symlink_blocked" });
  assert.deepEqual(await saveSemanticLensIndexAsync(vaultPath, { version: 1 }, { mutationPolicy: policy }), { written: false, reason: "symlink_blocked" });
  assert.equal(existsSync(join(outside, "semantic-lens-index.json")), false);

  const confirmationStore = new Map();
  const memoryCtx = {
    agentId: "main",
    workspaceIdentity: "workspace:v1:main",
    workspaceId: "workspace:v1:main",
    userId: "owner",
    chatId: "owner",
    chatKind: "private",
    conversationPrincipal: "conv:main",
  };
  const rawSemCfg = { enabled: true, mode: "apply", allowWrite: true, vaultPath, reviewRoot: "plur1bus" };
  const scan = async function* () {
    yield [
      { id: "m1", text: "alpha topic", vector: [1, 0], agentId: "main", scope: "agent-private" },
      { id: "m2", text: "alpha topic two", vector: [1, 0], agentId: "main", scope: "agent-private" },
    ];
  };
  const prep = await prepareSemanticDiscovery({
    rawConfig: rawSemCfg,
    scan,
    confirmationStore,
    memoryCtx,
  });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  const conf = await confirmSemanticDiscovery({
    callbackData: prep.callbackData,
    confirmationStore,
    memoryCtx,
    rawConfig: rawSemCfg,
    policy,
    scan,
  });
  assert.equal(conf.ok, false);
  assert.equal(conf.applied, false);
  assert.equal(conf.reason, "symlink_blocked");
  assert.equal(existsSync(join(outside, "link-index.json")), false);

  // 2) N19-4-5/N19-5-1 & N19-4-6/N19-5-3: symlinked reviewRoot blocks rotate and all directory readers
  const outsideRecords = join(outside, "records", "sources");
  const outsideMemories = join(outside, "memories");
  const outsideWeekly = join(outside, "weekly");
  mkdirSync(outsideRecords, { recursive: true });
  mkdirSync(outsideMemories, { recursive: true });
  mkdirSync(outsideWeekly, { recursive: true });
  writeFileSync(join(outside, "old.json"), "{\"secret\":true}");
  writeFileSync(join(outsideRecords, "ext.md"), "---\nplur1bus_id: ext-1\nplur1bus_type: source\n---\n# Ext\n");
  writeFileSync(join(outsideMemories, "ext-mem.md"), "---\nmemory_id: ext-m1\nplur1bus_type: memory\n---\n# Ext Mem\nBody\n");
  writeFileSync(join(outsideWeekly, "old-week.md"), "# Old\n");
  symlinkSync(outside, join(vaultPath, "plur1bus"));

  const cfg = { enabled: true, mode: "apply", allowWrite: true, vaultPath, reviewRoot: "plur1bus" };
  assert.deepEqual(readRecords(cfg), []);
  assert.deepEqual(readMemoryNotes(cfg), []);
  assert.deepEqual(readMemoryMirrorRecords(cfg).records, []);
  assert.deepEqual(findArchiveCandidates(cfg, { archiveAfterDays: 0 }), []);
  assert.throws(
    () => rotateOldArchives(join(vaultPath, "plur1bus"), { vaultPath, dryRun: true, maxAgeDays: 0 }),
    /symlink or traversal outside vault blocked/,
  );

  const rotateCmd = await handleObsidianBridgeCommand(["rotate", "--apply", "--max-age-days", "0"], {
    config: cfg,
    baseDbPath,
    vaultConfirmed: true,
    memoryCtx: { agentId: "main", workspaceIdentity: "ws", workspaceId: "ws", userId: "owner", chatId: "owner", chatKind: "private", conversationPrincipal: "conv:main" },
    commandCtx: { agentId: "main", userId: "owner", senderId: "owner", chatId: "owner", chatType: "private", chatKind: "private" },
    pluginConfig: { baseDbPath, security: { allowedUserIds: ["owner"] } },
  });
  const rotateParsed = JSON.parse(rotateCmd.text);
  assert.equal(rotateParsed.ok, false);
  assert.equal(rotateParsed.error, "review_root_symlink_blocked");
  assert.equal(existsSync(join(outside, "old.json")), true);
  assert.equal(existsSync(join(outside, "stale")), false);
});

test("N19-4-7/N19-5-2/N19-5-3 leading-zero agent/workspace CRLF mirrors, ENOTDIR safety, and NaN rotate validation", async () => {
  const { readRecords, readMemoryNotes } = await import("../lib/obsidian/record-index.js");
  const { readMemoryMirrorRecords } = await import("../lib/obsidian/semantic-link-discoverer.js");
  const { findArchiveCandidates, rotateOldArchives } = await import("../lib/obsidian/archive-rotation.js");
  const { handleObsidianBridgeCommand } = await import("../lib/obsidian-control-room.js");

  const baseDbPath = makeTempDir("n19-4-7-db-");
  const vaultPath = makeTempDir("n19-4-7-vault-");
  const memDir = join(vaultPath, "plur1bus", "memories");
  mkdirSync(memDir, { recursive: true });
  writeFileSync(
    join(memDir, "m-007.md"),
    "---\r\nmemory_id: m-007\r\nplur1bus_type: memory\r\nagent_id: 007\r\nworkspace_id: 001\r\n---\r\n\r\n# Bond Note\r\nBody text\r\n",
  );
  const cfg = { enabled: true, mode: "apply", allowWrite: true, vaultPath, reviewRoot: "plur1bus" };
  const notes = readMemoryNotes(cfg);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].memory_id, "m-007");
  const mirrors = readMemoryMirrorRecords(cfg, { agentId: "007", workspaceId: "001" });
  assert.equal(mirrors.records.length, 1);
  assert.equal(mirrors.skipped.scopeMismatch, 0);
  assert.equal(mirrors.records[0].agent_id, "007");
  assert.equal(mirrors.records[0].workspace_id, "001");

  // ENOTDIR: regular files where records/ or weekly/ directories are expected must not throw
  writeFileSync(join(vaultPath, "plur1bus", "records"), "not a dir");
  writeFileSync(join(vaultPath, "plur1bus", "weekly"), "not a dir");
  assert.deepEqual(readRecords(cfg), []);
  assert.deepEqual(findArchiveCandidates(cfg, { archiveAfterDays: 0 }), []);

  // N19-5-2: non-numeric / negative maxAgeDays and maxSizeMB are rejected instead of matching everything
  writeFileSync(join(vaultPath, "plur1bus", "fresh.json"), "{\"ok\":1}");
  assert.throws(() => rotateOldArchives(join(vaultPath, "plur1bus"), { maxAgeDays: Number.NaN }), /non-negative finite number/);
  assert.throws(() => rotateOldArchives(join(vaultPath, "plur1bus"), { maxSizeMB: -1 }), /non-negative finite number/);
  const badRotate = await handleObsidianBridgeCommand(["rotate", "--apply", "--max-age-days", "30d"], {
    config: cfg,
    baseDbPath,
    vaultConfirmed: true,
    memoryCtx: { agentId: "main", workspaceIdentity: "ws", workspaceId: "ws", userId: "owner", chatId: "owner", chatKind: "private", conversationPrincipal: "conv:main" },
    commandCtx: { agentId: "main", userId: "owner", senderId: "owner", chatId: "owner", chatType: "private", chatKind: "private" },
    pluginConfig: { baseDbPath, security: { allowedUserIds: ["owner"] } },
  });
  const badParsed = JSON.parse(badRotate.text);
  assert.equal(badParsed.ok, false);
  assert.equal(badParsed.error, "invalid_max_age_days");
  assert.equal(existsSync(join(vaultPath, "plur1bus", "fresh.json")), true);
});

test("N20-4-8 guards rotate stale/ symlinks (outside, intra-vault, and dangling)", { skip: process.platform === "win32" && "symlinks require elevated privileges on win32" }, async () => {
  const { rotateOldArchives } = await import("../lib/obsidian/archive-rotation.js");
  const { utimesSync } = await import("node:fs");

  for (const kind of ["outside", "intra-vault", "dangling"]) {
    const vaultPath = makeTempDir(`n20-4-8-${kind}-vault-`);
    const baseDbPath = makeTempDir(`n20-4-8-${kind}-db-`);
    const archiveDir = join(vaultPath, "plur1bus", "review-bundles");
    mkdirSync(archiveDir, { recursive: true });
    const oldFile = join(archiveDir, "old.json");
    writeFileSync(oldFile, "{\"old\":true}");
    const past = new Date(Date.now() - 40 * 86400000);
    utimesSync(oldFile, past, past);

    let target;
    if (kind === "outside") {
      target = makeTempDir("n20-4-8-outside-");
    } else if (kind === "intra-vault") {
      target = join(vaultPath, "other-folder");
      mkdirSync(target, { recursive: true });
    } else {
      target = join(vaultPath, "does-not-exist");
    }
    symlinkSync(target, join(archiveDir, "stale"));

    const rotated = rotateOldArchives(archiveDir, {
      vaultPath,
      dryRun: false,
      action: "move",
      maxAgeDays: 1,
      mutationPolicy: confirmedObsidianPolicy({ baseDbPath, command: ["rotate", "--apply"] }),
    });
    assert.equal(rotated.dryRun, false, `${kind}: real policy must not force dryRun`);
    assert.equal(rotated.action, "report", `${kind}: symlinked stale/ must fail closed to report`);
    assert.equal(rotated.moved, 0, `${kind}: must not move files through symlinked stale/`);
    assert.equal(existsSync(oldFile), true, `${kind}: original file must remain in archiveDir`);
    if (kind !== "dangling") {
      assert.equal(existsSync(join(target, "old.json")), false, `${kind}: must not write into symlink target`);
    }
  }
});

test("N20-4-9 guards backfill memories/ non-dirs and preserves CRLF frontmatter", async () => {
  const { addMemoryNoteScopeFrontmatter, backfillMemoryNoteScope } = await import("../lib/obsidian/memory-note-writer.js");
  const { planKnowledgeHubGraphLinks } = await import("../lib/obsidian/knowledge-hub-graph.js");

  // N20-4-9a: backfillMemoryNoteScope fails closed when memories/ is a regular file (no ENOTDIR throw)
  const fileVault = makeTempDir("n20-4-9-file-");
  mkdirSync(join(fileVault, "plur1bus"), { recursive: true });
  writeFileSync(join(fileVault, "plur1bus", "memories"), "not a dir");
  const bfFile = backfillMemoryNoteScope({ vaultPath: fileVault, reviewRoot: "plur1bus", agentId: "main", workspaceId: "ws" });
  assert.equal(bfFile.errors, 1);
  assert.equal(bfFile.updated, 0);

  // N20-4-9b: addMemoryNoteScopeFrontmatter preserves CRLF frontmatter
  const crlfNote = "---\r\nmemory_id: m-1\r\nplur1bus_type: memory\r\n---\r\n\r\n# Title\r\nBody\r\n";
  const scoped = addMemoryNoteScopeFrontmatter(crlfNote, { agentId: "main", workspaceId: "ws-1" });
  assert.equal(scoped.changed, true);
  assert.equal(scoped.conflict, null);
  assert.deepEqual(scoped.added, ["agent_id", "workspace_id"]);
  assert.match(scoped.content, /^---\r\n[\s\S]*agent_id: main\r\nworkspace_id: ws-1\r\n---\r\n/);

  // N20-4-9c: planKnowledgeHubGraphLinks parses CRLF memory/KNOWLEDGE.md frontmatter
  const khVault = makeTempDir("n20-4-9-kh-");
  mkdirSync(join(khVault, "memory"), { recursive: true });
  mkdirSync(join(khVault, "plur1bus", "memories"), { recursive: true });
  writeFileSync(
    join(khVault, "plur1bus", "memories", "mem-001.md"),
    "---\r\nmemory_id: mem-001\r\nplur1bus_type: memory\r\n---\r\n\r\n# Mirror One\r\nBody\r\n",
  );
  writeFileSync(
    join(khVault, "memory", "KNOWLEDGE.md"),
    "---\r\nsource_memories:\r\n  - mem-001\r\n---\r\n\r\n# Knowledge Hub\r\n",
  );
  const plan = planKnowledgeHubGraphLinks({ vaultPath: khVault, reviewRoot: "plur1bus" });
  assert.equal(plan.ok, true);
  assert.equal(plan.sourceMemoriesTotal, 1);
  assert.equal(plan.resolvable, 1);
  assert.equal(plan.wouldWrite, true);
  assert.equal(plan.links.length, 1);
});

test("N45-4-4 task records and overview merge reference aliases without changing JSONL", async () => {
  const { buildRecordIndex } = await import("../lib/obsidian/record-index.js");
  const { cfg, options, path, generate } = fixture();
  const task = { id: "both", title: "Test", sourceRefs: ["a"], source_refs: ["a", "b"], memoryIds: [], memory_ids: ["c"] };
  assert.equal(generate([task]).ok, true);
  assert.match(readFileSync(path, "utf8"), /Sources: a, b/);
  assert.deepEqual(JSON.parse(readFileSync(path.replace(/\.md$/, ".jsonl"), "utf8")), task);
  const stored = buildRecordIndex(cfg, options).byId.both;
  assert.deepEqual(stored.sourceRefs, ["a", "b"]);
  assert.deepEqual(stored.memoryIds, ["c"]);
});

test("N46-4-4 O-48 accept only an unchanged legacy overview and its matching JSONL before merging sources", () => {
  const { path, generate } = fixture();
  const task = { id: "legacy", title: "Test", sourceRefs: ["a", "a"], source_refs: ["b"] };
  mkdirSync(join(path, ".."), { recursive: true });
  const md = "# PLUR1BUS Task Suggestions\n\nTask checkboxes are UI only. They never approve memory mutation.\n\n"
    + "- [ ] #plur1bus/task Test\n  - Sources: a, a\n  - Checkbox state is not approval; apply requires PLUR1BUS review commands.\n";
  const json = JSON.stringify(task) + "\n";
  const file = path.replace(/\.md$/, ".jsonl");
  for (const [body, lines] of [[md.replace("a, a", "a, b"), json], [md + "!", json], [md, json + " "], [md, json]]) {
    writeFileSync(path, body);
    writeFileSync(file, lines);
    const valid = body === md && lines === json;
    assert.equal(generate([task]).ok, valid);
    if (valid) assert.match(readFileSync(path, "utf8"), /Sources: a, b/);
    else assert.equal(readFileSync(path, "utf8"), body);
    assert.equal(readFileSync(file, "utf8"), lines);
  }
});

test("N46-4-3 distinct task IDs survive separate writes to the same vault", async () => {
  const { reportSlug } = await import("../lib/obsidian/safe-paths.js");
  const { cfg, generate } = fixture();
  const task = { id: "C++", title: "Compiler" };
  const read = id => readFileSync(join(cfg.vaultPath, "plur1bus/records/tasks", reportSlug(id) + ".md"), "utf8");
  assert.equal(generate([task]).ok, true);
  const first = read(task.id);
  assert.equal(generate([{ id: "C", title: "Library" }]).ok, true);
  assert.equal(read(task.id), first);
  assert.ok(read("C").includes("Library"));
  assert.equal(generate([{ ...task, title: "Update" }]).ok, true);
  assert.ok(read(task.id).includes("Update"));
  assert.equal(generate([task, { id: "C", title: "Library" }]).ok, true);
  assert.ok(read(task.id).includes("Compiler"));
  assert.ok(read("C").includes("Library"));
});

test("N46-4-7 merge numeric and string references only for the same literal ID", async () => {
  const { buildRecordIndex } = await import("../lib/obsidian/record-index.js");
  const { cfg, options, path, generate } = fixture();
  const task = { id: "both", sourceRefs: [42], source_refs: ["42", "0042"], memoryIds: [42], memory_ids: ["42", "0042"] };
  assert.equal(generate([task]).ok, true);
  assert.match(readFileSync(path, "utf8"), /Sources: 42, 0042\n/);
  const stored = buildRecordIndex(cfg, options).byId.both;
  assert.deepEqual(stored.sourceRefs, ["42", "0042"]);
  assert.deepEqual(stored.memoryIds, ["42", "0042"]);
  assert.deepEqual(JSON.parse(readFileSync(path.replace(/\.md$/, ".jsonl"), "utf8")), task);
});

test("N47-4-1 tasks use the first usable ID including number zero and retain generated fallback IDs", () => {
  const { cfg, generate } = fixture();
  const tasks = ["A", "B", 0].map(plur1bus_id => ({ id: "", plur1bus_id, title: "Test " + plur1bus_id }));
  tasks.push({ id: " ", title: "No id" }, { id: "", title: "Other fallback" });
  assert.equal(generate(tasks).ok, true);
  assert.equal(generate(tasks).ok, true);
  for (const id of ["A", "B", "0"]) {
    assert.ok(readFileSync(join(cfg.vaultPath, "plur1bus/records/tasks", id + ".md"), "utf8").includes("Test " + id));
  }
});

test("N47-4-2 match live tasks to their own shortened filenames", async () => {
  const { cfg, generate, options } = fixture();
  const { buildRecordIndex } = await import("../lib/obsidian/record-index.js");
  const live = { id: "C++", type: "task", status: "pending" };
  assert.equal(generate([live, { id: "C", status: "closed" }]).ok, true);
  const index = buildRecordIndex(cfg, { ...options, records: [live] });
  assert.equal(index.byId["C++"].status, "pending");
  assert.match(index.byId["C++"].path, /C-ref-/);
  assert.equal(index.byId.C.status, "closed");
  assert.equal(index.records.filter(item => item.plur1bus_type === "task").length, 2);
});

test("N48-4-4 a task without an explicit id and its generated mirror count once", async () => {
  const { cfg, generate, options } = fixture();
  const { buildRecordIndex } = await import("../lib/obsidian/record-index.js");
  const task = { type: "task", agentId: options.mutationPolicy.agentId, title: "Check invoice", status: "pending" };
  assert.ok(generate([task]).ok);
  const index = buildRecordIndex(cfg, { ...options, records: [task] });
  assert.equal(index.byType.task.length, 1);
  assert.match(index.byType.task[0].mirrorPath, /records\/tasks\/task-/);
});

test("N48-4-5 the overview displays zero and fallback IDs when titles are absent", () => {
  const { generate, path } = fixture();
  assert.ok(generate([{ id: 0 }, { id: "", plur1bus_id: "A" }]).ok);
  const md = readFileSync(path, "utf8");
  assert.match(md, /#plur1bus\/task 0\n/);
  assert.match(md, /#plur1bus\/task A\n/);
});

for (const type of ["task", "tasks"]) for (const key of ["type", "plur1bus_type"]) test("N51-4-5 " + type + " N50-4-5 N49-4-3 task and record exports share an anonymous task ID " + key, async () => {
  const { cfg, generate, options } = fixture();
  const { buildRecordIndex } = await import("../lib/obsidian/record-index.js");
  const { writeRecordNote } = await import("../lib/obsidian/record-writer.js");
  const task = { [key]: type, title: "Rechnung prüfen", status: "pending" };
  assert.ok(generate([task]).ok);
  const exported = writeRecordNote(cfg, task, { ...options, agentId: options.mutationPolicy.agentId });
  assert.equal(exported.ok, true);
  assert.equal(exported.changed, false);
  const index = buildRecordIndex(cfg, { ...options, records: [task] });
  assert.equal(index.byType.task.length, 1);
  assert.equal(index.byType.task[0].mirrorPath, exported.path);
  assert.equal(index.byType.task[0].agentId, options.mutationPolicy.agentId);
});

async function interruptRename(t, target, write) {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const rename = fs.renameSync;
  const targets = [target, realPath(target)];
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (targets.includes(to)) throw new Error("interrupted rename");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(write, /interrupted rename/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
}

for (const edited of [false, true]) test("N52-4-1 resume only the recorded task overview pair, edited=" + edited, async t => {
  const { generate, path } = fixture();
  const json = path.replace(/\.md$/, ".jsonl");
  const tasks = title => [{ id: "one", title }];
  assert.ok(generate(tasks("A")).ok);
  const old = readFileSync(json, "utf8");
  await interruptRename(t, json, () => generate(tasks("B")));
  assert.match(readFileSync(path, "utf8"), /#plur1bus\/task B/);
  assert.equal(readFileSync(json, "utf8"), old);
  if (edited) writeFileSync(json, old + "personal");
  const retry = generate(tasks("B"));
  assert.equal(retry.ok, !edited);
  assert.equal(readFileSync(json, "utf8"), edited ? old + "personal" : JSON.stringify(tasks("B")[0]) + "\n");
  if (!edited) assert.ok(generate(tasks("C")).ok);
});

test("N53-4-2 interrupted overview retries retain the last committed pair across repeated failures", async t => {
  const { generate, path } = fixture();
  const json = path.replace(/\.md$/, ".jsonl");
  const tasks = title => [{ id: "one", title }];
  assert.ok(generate(tasks("A")).ok);
  const old = readFileSync(json, "utf8");
  await interruptRename(t, json, () => generate(tasks("B")));
  await interruptRename(t, path, () => generate(tasks("C")));
  assert.match(readFileSync(path, "utf8"), /#plur1bus\/task B/);
  assert.equal(readFileSync(json, "utf8"), old);
  await interruptRename(t, json, () => generate(tasks("D")));
  await interruptRename(t, path, () => generate(tasks("E")));
  assert.match(readFileSync(path, "utf8"), /#plur1bus\/task D/);
  assert.ok(generate(tasks("E")).ok);
  assert.match(readFileSync(path, "utf8"), /#plur1bus\/task E/);
  assert.equal(readFileSync(json, "utf8"), JSON.stringify(tasks("E")[0]) + "\n");
});

for (const edited of [false, true]) test("N53-4-3 task approval preserves an interrupted overview, edited=" + edited, async t => {
  const { cfg, options, generate, path } = fixture();
  const json = path.replace(/\.md$/, ".jsonl");
  const tasks = title => [{ id: "one", title }];
  assert.ok(generate(tasks("A")).ok);
  await interruptRename(t, json, () => generate(tasks("B")));
  assert.ok(writeManagedBlockFile(cfg, rel, descriptor, "- [ ] Call Pat", options).changed);
  if (edited) writeFileSync(path, readFileSync(path, "utf8").replace("task B", "task manual"));
  const before = readFileSync(path, "utf8");
  assert.equal(generate(tasks("B")).ok, !edited);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.match(before, /Call Pat/);
  assert.equal(readFileSync(json, "utf8"), JSON.stringify(tasks(edited ? "A" : "B")[0]) + "\n");
});

for (const kind of ["task", "links"]) for (const edited of [false, true]) {
  test("N52-4-2 recover a failed receipt for " + kind + ", edited=" + edited, async t => {
    const { cfg, baseDbPath, options } = fixture();
    const { sha256Hex } = await import("../lib/obsidian/managed-blocks.js");
    const { writeRecordNote, writeVerifiedGeneratedText } = await import("../lib/obsidian/record-writer.js");
    const { resolveReviewPath, canonicalVaultTarget } = await import("../lib/obsidian/safe-paths.js");
    const paths = resolveReviewPath(cfg, kind === "task" ? "records/tasks/t.md" : "link-suggestions.jsonl", options);
    const file = canonicalVaultTarget(paths.vaultPath, paths.targetPath);
    const receipt = join(baseDbPath, ".plur1bus-authority/generated", sha256Hex(file));
    const write = title => kind === "task"
      ? writeRecordNote(cfg, { type: "task", id: "t", title }, options)
      : writeVerifiedGeneratedText(paths, title, "links", options.mutationPolicy);
    await interruptRename(t, receipt, () => write("A"));
    const text = readFileSync(file, "utf8");
    if (edited) writeFileSync(file, text + "personal");
    assert.equal(write("A").ok, !edited);
    if (edited) assert.equal(readFileSync(file, "utf8"), text + "personal");
    else {
      await interruptRename(t, receipt, () => write("B"));
      assert.ok(write("C").ok);
      assert.match(readFileSync(file, "utf8"), kind === "task" ? /# C/ : /^C$/);
    }
  });
}

test("N52-4-7 task overview preserves a numeric zero", () => {
  const { generate, path } = fixture();
  assert.ok(generate([{ id: "stand", summary: 0 }]).ok);
  assert.match(readFileSync(path, "utf8"), /#plur1bus\/task 0\n/);
});
