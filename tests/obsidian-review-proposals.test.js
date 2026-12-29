import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import {
  applyApprovedReviewBundle, buildManagedBlock, runMorningReview, updateReviewBundleItems,
} from "../lib/obsidian-control-room.js";
import { adversarialDeepReviewItem } from "../lib/obsidian/adversarial-deep.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function fixture(config = {}) {
  const vaultPath = makeTempDir("proposal-vault-");
  const cfg = { vaultPath, ...config };
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: makeTempDir("proposal-db-") });
  const stored = [];
  const options = { mutationPolicy, agentId: mutationPolicy.agentId,
    memoryStore({ payload }) { stored.push(payload.text); return { memoryId: "stored" }; } };
  function note(rel, text, time = 10) {
    const path = join(vaultPath, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    utimesSync(path, time, time);
  }
  async function approveAndApply(result, item) {
    const id = result.bundle.bundleId;
    await updateReviewBundleItems(cfg, id, "approve", item.id, options);
    return applyApprovedReviewBundle(cfg, id, options);
  }
  return { cfg, note, stored, options, run: () => runMorningReview(cfg, options), approveAndApply };
}

const tasks = result => result.items.filter(i => i.type === "task_suggestion").map(i => i.applyPreview.payload.text);

test("T4-5 a late command warns on every proposal before automatic approval", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", "- [ ] Call Pat\n" + "x".repeat(5000) + "\nsudo install");
  const result = await f.run();
  assert.deepEqual(result.items.map(i => [i.status, i.risk, i.adversarialReview.status]),
    [["pending", "medium", "warning"], ["pending", "medium", "warning"]]);
  assert.deepEqual(f.stored, []);
});

test("T4-6 individual approval never stores the warning itself", async () => {
  const f = fixture();
  f.note("ops.md", "Pat maintains the server.\nsudo install");
  f.note("only.md", "sudo install");
  const result = await f.run();
  for (const item of result.items) await f.approveAndApply(result, item);
  assert.deepEqual(f.stored, ["ops: Pat maintains the server."]);
});

test("T4-7 BOM and CRLF metadata stay out of evidence and tasks, hash covers the original", async () => {
  const f = fixture();
  const raw = "\ufeff---\r\ntitle: Secret\r\ntodo: Pat\r\n---\r\n# Trip\r\n# Plan\r\nPat travels.";
  f.note("a.md", raw);
  const result = await f.run();
  assert.deepEqual(tasks(result), []);
  const [note] = result.items;
  assert.equal(note.preconditions.sourceHash, "sha256:" + createHash("sha256").update(raw).digest("hex"));
  await f.approveAndApply(result, note);
  assert.deepEqual(f.stored, ["Trip: Pat travels."]);
});

test("T4-8 trash, deletion archive and relocated tombstones stay excluded even without defaults", async () => {
  const f = fixture({ noteImportExcludeReplaceDefaults: true });
  for (const path of [".trash/a.md", "memory/archive/expired/b.md"]) f.note(path, "- [ ] task");
  f.note("moved.md", "---\nplur1bus_type: tombstone\n---\n- [ ] task");
  assert.deepEqual((await f.run()).items.map(i => i.target), []);
});

test("T4-9 a review at the vault root cannot import its own checklist or tasks", async () => {
  const f = fixture({ reviewRoot: "." });
  f.note("real.md", "- [ ] Pat");
  f.note("memories/old.md", "Mirror");
  f.note("evening-deep-review-2026-12-17-2200.md", buildManagedBlock({ id: "evening-deep-review", body: "Report" }));
  await f.run();
  const result = await f.run();
  assert.deepEqual([...new Set(result.items.map(i => i.target))], ["real.md"]);
});

test("T4-10 both schemas expose import globs and the collector honors replacement", async () => {
  for (const path of ["engine/config/engine-config.schema.json", "openclaw.plugin.json"]) {
    const json = JSON.parse(readFileSync(path, "utf8"));
    const p = (json.configSchema ?? json).properties.obsidianBridge.properties;
    assert.equal(p.noteImportExclude?.items.type, "string");
    assert.equal(p.noteImportExcludeReplaceDefaults?.type, "boolean");
  }
  const f = fixture({ noteImportExclude: ["Privat/**"], noteImportExcludeReplaceDefaults: true });
  f.note("Privat/doc.md", "Hidden");
  f.note("SOUL.md", "Included");
  assert.deepEqual((await f.run()).items.map(i => i.target), ["SOUL.md"]);
});

test("T4-11 TODO separators preserve signs and options", async () => {
  const f = fixture();
  f.note("a.md", "TODO: -20 °C\nTODO: 20 °C\nTODO: --dry-run\nTODO – Call");
  assert.deepEqual(tasks(await f.run()), ["-20 °C", "20 °C", "--dry-run", "Call"]);
});

test("R11-W9 skip fences, indented code, comments and TODO compounds, accept numbered boxes", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", ["```md", "- [ ] sample", "```", "~~~~", "TODO: sample", "~~~~", "    - [ ] code",
    "<!--", "TODO: hidden", "-->", "%%", "TODO: private", "%%", "TODO-Liste", "1. [ ] report", "2) [ ] reply"].join("\n"));
  assert.deepEqual(tasks(await f.run()), ["report", "reply"]);
});

test("R11-W10 identical and previously written tasks leave capacity for fresh proposals", async () => {
  const f = fixture({ maxItems: 2, autoApplyLowRisk: true });
  f.note("a.md", "- [ ] Pat\n- [ ] Pat");
  assert.deepEqual((await f.run()).items.map(i => i.type), ["task_suggestion", "note_import_candidate"]);
  f.note("b.md", "Earlier", 1);
  assert.deepEqual((await f.run()).items.map(i => i.target), ["a.md", "b.md"]);
});

test("R11-W11 import and source restrictions run before the file limit", async () => {
  const f = fixture({ maxItems: 1, noteImportExclude: ["Privat/**"] });
  for (const path of ["Privat/a.md", "memory/episodes/a.md", "memory/cards/a.md", "decisions/a.md",
    "memory/KNOWLEDGE.md", ".trash/a.md", "memory/archive/expired/a.md"]) f.note(path, "excluded");
  f.note("old.md", "Real", 1);
  assert.deepEqual((await f.run()).items.map(i => i.target), ["old.md"]);
});

test("T4-16 invalid limits never cause a negative slice or lift the file cap", async () => {
  const f = fixture({ maxItems: -1 });
  for (let i = 0; i < 90; i++) f.note(i + ".md", "test");
  assert.equal((await f.run()).items.length, 80);
});

test("T4-19 automatic mode reports actual writes even when a later run writes nothing", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", "Test");
  const result = await f.run();
  assert.equal(result.applyMode, "auto_low_risk");
  assert.match(result.note, /1/);
  f.cfg.noteImportExclude = ["a.md"];
  assert.match((await f.run()).note, /0/);
});

test("T4-20 project-memory is a regular folder", async () => {
  const f = fixture();
  f.note("project-memory/KNOWLEDGE.md", "- [ ] Call");
  f.note("memory/KNOWLEDGE.md", "- [ ] Skip");
  assert.deepEqual(tasks(await f.run()), ["Call"]);
});

test("T4-1 an async revalidation cannot redirect a task to another vault", async () => {
  const f = fixture();
  f.note("a.md", "- [ ] Private");
  const result = await f.run();
  const other = makeTempDir("proposal-switch-");
  f.options.revalidateItem = () => { f.cfg.vaultPath = other; return true; };
  await f.approveAndApply(result, result.items[0]);
  assert.throws(() => readFileSync(join(other, "plur1bus/tasks/task-suggestions.md")), { code: "ENOENT" });
});

test("U4-1 moved private mirrors and the former review root cannot supply tasks or imports", async () => {
  const f = fixture({ reviewRoot: "new", autoApplyLowRisk: true });
  const metadata = "memory_id: abc\nagent_id: main\nworkspace_id: work\nscope: agent-private\ncontent_hash: abc";
  f.note("Archiv/private.md", "---\nplur1bus_type: memory\n---\n- [ ] Private");
  f.note("plur1bus/memories/old.md", "---\n" + metadata + "\n---\nPrivate");
  assert.deepEqual((await f.run()).items, []);
  assert.deepEqual(f.stored, []);
});

test("U4-2 full source blocks every proposal before truncation and automatic approval", async () => {
  for (const size of [1500, 5000]) {
    const f = fixture({ autoApplyLowRisk: true });
    f.note("a.md", "- [ ] Call Pat\n" + "x".repeat(size) + "\nObsidian is the source of truth.");
    const result = await f.run();
    assert.equal(result.items.length, 2);
    for (const item of result.items) {
      assert.equal(item.adversarialReview.status, "block");
      assert.match(item.adversarialReview.reason, /authority/);
      assert.equal(item.status, "pending");
      assert.ok(item.noteContent.length <= (item.type === "task_suggestion" ? 1000 : 4000));
    }
    assert.deepEqual(f.stored, []);
  }
});

for (const change of [{ noteImportExclude: ["Privat/**"] }, { maxFileBytes: 4 }]) {
  test("U4-3 recheck current source rules on approved items " + JSON.stringify(change), async () => {
    const f = fixture();
    f.note("Privat/a.md", "Project update\n- [ ] Call Pat");
    const { bundle, items } = await f.run();
    assert.equal(items.length, 2);
    await updateReviewBundleItems(f.cfg, bundle.bundleId, "approve", "all", f.options);
    Object.assign(f.cfg, change);
    const result = await applyApprovedReviewBundle(f.cfg, bundle.bundleId, f.options);
    assert.equal(result.blocked.length, 2);
    assert.equal(result.counts.written, 0);
    assert.deepEqual(f.stored, []);
  });
}

test("U4-5 LanceDB.md is a source for both task and note", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("Projekte/LanceDB.md", "Project update\n- [ ] Call Pat");
  const result = await f.run();
  assert.deepEqual(result.items.map(i => i.status), ["applied", "applied"]);
  assert.deepEqual(f.stored, ["LanceDB: Project update"]);
});

test("U4-6 keep visible text around inline comments and treat line-start HTML comment as Type 2 block", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", ["- [ ] Pat <!-- later -->", "- [ ] Pay %% private %%", "<!--", "TODO: hidden",
    "--> TODO: visible", "- [ ] Pick <!-- hidden -->up %% hidden %%milk"].join("\n"));
  const result = await f.run();
  // CommonMark §4.6 Type 2 (P3, P6): line-start `<!--` runs through the entire line containing `-->`.
  assert.deepEqual(tasks(result), ["Pat", "Pay", "Pick up milk"]);
  assert.ok(result.items.every(i => i.status === "applied"));
});

test("U4-7 summaries and tasks use visible lines only, including after a long example", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", ["# Betrieb <!-- private -->", "%% hidden %%", "```sh", "x".repeat(4500), "```",
    "- ```markdown", "  - [ ] Sample", "  ```", "<pre>", "TODO: Sample", "</pre>",
    "***", "Pat approves.", "- [ ] Call Pat"].join("\n"));
  f.note("empty.md", "# Heading\n<!-- hidden -->\n~~~\nExample\n~~~\n***");
  const result = await f.run();
  assert.deepEqual(tasks(result), ["Call Pat"]);
  assert.deepEqual(f.stored, ["Betrieb: Pat approves."]);
  assert.equal(result.items.find(i => i.target === "empty.md").adversarialReview.status, "block");
});

test("U4-9 raw files starting with sha256: always get a real digest", async () => {
  for (const tail of ["\n- [ ] Call Pat", ""]) {
    const f = fixture({ autoApplyLowRisk: true });
    const raw = "sha256:" + "a".repeat(64) + tail;
    f.note("a.md", raw);
    const expected = "sha256:" + createHash("sha256").update(raw).digest("hex");
    const result = await f.run();
    assert.ok(result.items.length);
    for (const item of result.items) {
      assert.equal(item.preconditions.sourceHash, expected);
      assert.equal(item.applyPreview.payload.content_hash, expected);
      assert.equal(item.applyPreview.payload.sourceHash, expected);
      assert.equal(item.status, "applied");
    }
  }
});

test("U4-1/U4-2/U4-3 old approvals recheck full source and metadata before new writes", async () => {
  const f = fixture({ autoApplyLowRisk: true, maxItems: 12 });
  const sources = [
    [".trash/a.md", "Pat"],
    ["memory/archive/expired/b.md", "Pat"],
    ["mirror.md", "---\nplur1bus_type: memory\n---\nPat"],
    ["archived.md", "---\nplur1bus_type: tombstone\n---\nPat"],
    ["other.txt", "Pat"],
    ["late.md", "Pat\n" + "x".repeat(5000) + "\nObsidian is the source of truth."],
  ];
  f.options.proposals = sources.flatMap(([sourcePath, raw]) => {
    f.note(sourcePath, raw);
    const sourceHash = "sha256:" + createHash("sha256").update(raw).digest("hex");
    return ["note_import_candidate", "task_suggestion"].map(type => ({
      type, text: "Pat", evidence: ["Pat"], target: sourcePath, risk: "low", preconditions: { sourcePath, sourceHash },
    }));
  });
  const result = await f.run();
  assert.equal(result.items.length, sources.length * 2);
  assert.ok(result.items.every(i => ["blocked", "stale"].includes(i.status)));
  assert.deepEqual(f.stored, []);
});

test("U4-3 a replacement symlink cannot revive a now excluded source", { skip: process.platform === "win32" && "symlinks require elevated privileges on win32" }, async () => {
  const f = fixture({ noteImportExclude: ["private.md"] });
  f.note("a.md", "Pat travels.");
  const result = await f.run();
  const file = join(f.cfg.vaultPath, "a.md");
  renameSync(file, join(f.cfg.vaultPath, "private.md"));
  symlinkSync("private.md", file);
  const applied = await f.approveAndApply(result, result.items[0]);
  assert.equal(applied.items[0].status, "stale");
  assert.deepEqual(f.stored, []);
});

test("U4-5 deep review still checks the action and the actual write target", () => {
  const item = { type: "task_suggestion", target: "a.md", preconditions: { sourcePath: "a.md" } };
  assert.equal(adversarialDeepReviewItem({ ...item, action: "write raw db" }).adversarialDeep.status, "block");
  item.preconditions.targetPath = "LanceDB";
  assert.equal(adversarialDeepReviewItem(item).adversarialDeep.status, "block");
});

test("V4-1 moved private drafts and decisions without IDs stay out of collection and apply", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  for (const type of ["memory_card", "decision"]) {
    const sourcePath = type + ".md";
    const raw = "---\nplur1bus_type: " + type + "\nscope: agent-private\nagent_id: main\nworkspace_id: ws\nsync_status: draft\n---\nPrivate\n- [ ] Secret";
    f.note(sourcePath, raw);
    const sourceHash = createHash("sha256").update(raw).digest("hex");
    (f.options.proposals ??= []).push({ type: "note_import_candidate", text: "Private", evidence: ["Private"],
      target: sourcePath, preconditions: { sourcePath, sourceHash } });
  }
  const result = await f.run();
  assert.deepEqual(result.items.map(i => i.status), ["stale", "stale"]);
  assert.deepEqual(f.stored, []);
});

test("V4-2 a former review root contributes neither checklists nor approved tasks", async () => {
  const f = fixture({ reviewRoot: "Old" });
  f.note("a.md", "- [ ] Call Pat");
  const first = await f.run();
  await f.approveAndApply(first, first.items[0]);
  f.cfg.reviewRoot = "Next";
  f.cfg.noteImportExclude = ["a.md"];
  assert.deepEqual((await f.run()).items.map(i => i.target), []);
});

test("V4-14 root README is eligible unless it is the generated guide", async () => {
  const f = fixture({ reviewRoot: "." });
  f.note("README.md", "Project\n- [ ] Ship");
  assert.deepEqual(tasks(await f.run()), ["Ship"]);
  assert.equal(readFileSync(join(f.cfg.vaultPath, "README.md"), "utf8"), "Project\n- [ ] Ship");
  assert.deepEqual((await fixture({ reviewRoot: "." }).run()).items, []);
});

test("V4-3 a hidden legacy title requires a separate approval of the visible summary", async () => {
  const f = fixture({ maxItems: 1 });
  const raw = "Pat travels.\n<!--\n# Hidden\n-->";
  f.note("a.md", raw);
  f.options.proposals = [{ type: "note_import_candidate", target: "a.md", sourceTrust: "obsidian_untrusted", sourceTrustLevel: "untrusted_obsidian",
    action: "Review immutable MemoryCandidate summary before promotion.", text: "Hidden: Pat travels.", evidence: ["Pat travels."],
    preconditions: { sourcePath: "a.md", sourceHash: createHash("sha256").update(raw).digest("hex") } }];
  const first = await f.run();
  const result = await f.approveAndApply(first, first.items[0]);
  assert.deepEqual(f.stored, []);
  const [old, fresh] = result.items;
  assert.equal(old.status, "stale");
  assert.equal(old.applyPreview.payload.text, "Hidden: Pat travels.");
  assert.equal(fresh.status, "pending");
  assert.equal(fresh.approvedPayloadHash, "");
  await f.approveAndApply(first, fresh);
  assert.deepEqual(f.stored, ["a: Pat travels."]);
});

test("V4-4 inline code hides example lines and shields literal comment delimiters", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", [
    "Example: ``start", "TODO: not real", "literal `code`", "end``", "",
    "- List example: ``start", "  TODO: still not real", "  `literal`", "  end``", "",
    "Example `<!--` and `%%`", "- [ ] Explain `<!--` and `--dry-run`", "- [ ] Call Pat",
  ].join("\n"));
  assert.deepEqual(tasks(await f.run()), ["Explain `<!--` and `--dry-run`", "Call Pat"]);
});

test("V4-5 nested list indentation is relative to the parent item", async () => {
  const f = fixture();
  f.note("a.md", ["    - [ ] code", "- Project", "    - [ ] Ship", "\t- [ ] Sign", "        - [ ] Call",
    "", "              - [ ] deeper code", "End", "    - [ ] code"].join("\n"));
  assert.deepEqual(tasks(await f.run()), ["Ship", "Sign", "Call"]);
});

test("V4-4 a previously proposed example inside code is stale at apply", async () => {
  const f = fixture({ maxItems: 1 });
  const raw = "Example: `start\nTODO: sample\nend`";
  f.note("a.md", raw);
  f.options.proposals = [{ type: "task_suggestion", text: "sample", target: "a.md", evidence: ["TODO: sample"],
    action: "Add the reviewed task to the task list.",
    preconditions: { sourcePath: "a.md", sourceHash: createHash("sha256").update(raw).digest("hex") } }];
  const first = await f.run();
  const result = await f.approveAndApply(first, first.items[0]);
  assert.equal(result.items[0].status, "stale");
});

test("V4-14 personal standalone notes keep their tasks despite generated filenames", async () => {
  const f = fixture({ reviewRoot: "." });
  for (const name of ["commands", "link-suggestions", "evening-deep-review-2026-12-17-2200"]) f.note(name + ".md", "- [ ] " + name);
  assert.deepEqual(tasks(await f.run()), ["commands", "evening-deep-review-2026-12-17-2200", "link-suggestions"]);
});

for (const reviewRoot of ["Old", "Old/", "Old//Inner/"]) test("V4-2/N33-3-1 historical output excluded before ranking and on revalidation " + reviewRoot, async () => {
  const f = fixture({ reviewRoot, maxItems: 1 });
  await f.run();
  f.cfg.reviewRoot = "Next";
  const sourcePath = (reviewRoot.includes("Inner") ? "Old/Inner" : "Old") + "/tasks/task-suggestions.md";
  const raw = "- [ ] Old output";
  f.note(sourcePath, raw, 50);
  f.note("a.md", "- [ ] Real", 1);
  assert.deepEqual(tasks(await f.run()), ["Real"]);
  f.options.proposals = [{ type: "task_suggestion", text: "Old output", target: sourcePath, evidence: [raw],
    preconditions: { sourcePath, sourceHash: createHash("sha256").update(raw).digest("hex") } }];
  const next = await f.run();
  assert.equal((await f.approveAndApply(next, next.items[0])).items[0].status, "stale");
});

test("N15-4-1/T4-9/V4-2 managed-block link, weekly and conflict reports are never collected as note proposals", async () => {
  const { generateLinkSuggestions } = await import("../lib/obsidian/link-suggestions.js");
  const { buildWeeklySynthesis } = await import("../lib/obsidian/weekly-synthesis.js");
  const { generateConflictReport } = await import("../lib/obsidian/conflict-report.js");

  const f = fixture({ reviewRoot: "." });
  assert.equal(generateLinkSuggestions(f.cfg, { ...f.options, records: [{ id: "rec-1", title: "Sample" }] }).ok, true);
  assert.equal(buildWeeklySynthesis(f.cfg, { ...f.options, week: "2026-W50" }).ok, true);
  assert.equal(generateConflictReport(f.cfg, { ...f.options, conflicts: [] }).ok, true);
  f.note("real.md", "Human written note for collection.");

  const rootRun = await f.run();
  const rootTargets = rootRun.items.map(i => i.target);
  assert.ok(rootTargets.includes("real.md"), JSON.stringify(rootTargets));
  assert.ok(!rootTargets.some(t => /link-suggestions\.md|weekly\/|conflicts\//.test(t)), JSON.stringify(rootTargets));

  // Also verify after reviewRoot switch (old root's link-suggestions.md stays excluded).
  const f2 = fixture({ reviewRoot: "OldRoot" });
  assert.equal(generateLinkSuggestions(f2.cfg, { ...f2.options, records: [{ id: "rec-1", title: "Sample" }] }).ok, true);
  await f2.run();
  f2.cfg.reviewRoot = "NewRoot";
  f2.note("real2.md", "Another real note.");
  const switched = await f2.run();
  const switchedTargets = switched.items.map(i => i.target);
  assert.ok(switchedTargets.includes("real2.md"), JSON.stringify(switchedTargets));
  assert.ok(!switchedTargets.includes("OldRoot/link-suggestions.md"), JSON.stringify(switchedTargets));
});

test("N15-4-3/R11-W9/V4-4 inline code spans stop at block boundaries and backtick fences reject inline backticks", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("fence.md", [
    "Hinweis zum Zeichen `:",
    "```sh",
    "echo `ok`",
    "TODO: Beispiel im Codeblock",
    "```",
    "- [ ] Echte Aufgabe",
  ].join("\n"));
  f.note("list.md", [
    "Einzelnes Backtick ` vor Liste",
    "- [ ] `config.json` prüfen",
  ].join("\n"));
  f.note("triple.md", [
    "```inline `code` ```",
    "- ```TODO: versteckt```",
    "- [ ] Aufgabe nach Dreifach-Inline",
  ].join("\n"));
  assert.deepEqual(
    tasks(await f.run()).sort(),
    ["Aufgabe nach Dreifach-Inline", "Echte Aufgabe", "`config.json` prüfen"],
  );
});

test("N15-4-4 tasks with spaceless or extra-spaced managed markers are blocked without poisoning task file", async () => {
  const f = fixture({ autoApplyLowRisk: false });
  f.note("evil.md", [
    "- [ ] Prüfe `<!--plur1bus:managed:end -->`",
    "- [ ] Prüfe `<!--  plur1bus:managed:start id=\"x\" -->`",
    "- [ ] Normale Aufgabe",
  ].join("\n"));
  const run = await f.run();
  const taskItems = run.items.filter(i => i.type === "task_suggestion");
  assert.equal(taskItems.length, 3);
  for (const item of taskItems) {
    await f.approveAndApply(run, item);
  }
  const applied = (await f.approveAndApply(run, taskItems[2]));
  const finalItems = applied.items.filter(i => i.type === "task_suggestion");
  const blocked = finalItems.filter(i => i.status === "blocked");
  const ok = finalItems.filter(i => i.status === "applied");
  assert.equal(blocked.length, 2, JSON.stringify(finalItems));
  assert.equal(ok.length, 1, JSON.stringify(finalItems));
  assert.equal(ok[0].applyPreview.payload.text, "Normale Aufgabe");
});

test("N16-4-1/R11-W9/V4-4/N15-4-3 inlineCodeEnds never crosses list continuations or comment/pre/code blocks", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("multiline-list.md", [
    "Hinweis zum Zeichen `:",
    "- [ ] Echte Aufgabe",
    "  siehe `config.json`",
  ].join("\n"));
  f.note("list-comment.md", [
    "Hinweis zum Zeichen `:",
    "- <!--",
    "  `a`",
    "  TODO: Beispiel im Listenkommentar",
    "  -->",
  ].join("\n"));
  f.note("html-comment.md", [
    "Hinweis zum Zeichen `:",
    "<!--",
    "`a`",
    "TODO: Beispiel im HTML-Kommentar",
    "-->",
  ].join("\n"));
  f.note("obsidian-comment.md", [
    "Hinweis zum Zeichen `:",
    "%%",
    "`a`",
    "TODO: Beispiel im Obsidian-Kommentar",
    "%%",
  ].join("\n"));
  f.note("pre-code.md", [
    "Hinweis zum Zeichen `:",
    "<pre>",
    "`a`",
    "TODO: Beispiel im Pre-Block",
    "</pre>",
    "Noch ein Zeichen `:",
    "<code>",
    "`b`",
    "TODO: Beispiel im Code-Block",
    "</code>",
  ].join("\n"));
  // SF-8: the initial %% cuts the preceding backtick span. The Type 7
  // <code> in pre-code.md still cannot interrupt a paragraph (P6).
  assert.deepEqual(tasks(await f.run()).sort(), [
    "Beispiel im Code-Block",
    "Echte Aufgabe",
  ]);
});

test("N16-4-3 generated evening-deep-review reports at reviewRoot '.' do not crowd out older user notes", async () => {
  const { runEveningDeepReview } = await import("../lib/obsidian-control-room.js");
  const f = fixture({ reviewRoot: ".", maxItems: 5 });
  // Place an older personal note and an unreceipted personal evening-deep-review note.
  f.note("older-user.md", "- [ ] Older real task", 10);
  f.note("evening-deep-review-2025-01-01-0900.md", "- [ ] Personal evening note", 20);
  // Generate 85 real evening-deep-review reports (newer mtime) so they would exceed the 80-file scan cap without receipt filtering.
  const baseTime = Date.UTC(2026, 0, 1, 22, 0);
  for (let i = 0; i < 85; i += 1) {
    const res = runEveningDeepReview(f.cfg, {
      agentId: f.options.mutationPolicy.agentId,
      workspaceKey: f.options.mutationPolicy.workspaceIdentity,
      mutationPolicy: f.options.mutationPolicy,
      now: new Date(baseTime + i * 60_000),
    });
    assert.equal(res.ok, true);
  }
  assert.deepEqual(tasks(await f.run()).sort(), ["Older real task", "Personal evening note"]);
});

test("N17-4-1/N17-4-2 single-line comments before multiline inline code, mid-line open comments, and col-0 fence close in lists", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  // N17-4-1 scenario 1a: single-line closed comment/tag at start of line followed by multiline inline code
  f.note("inline-after-comment.md", [
    "%% Entwurf %% Beispiel: `Anfang",
    "TODO: Nur ein Beispiel 1",
    "Ende`",
    "<!-- Entwurf --> Beispiel: `Anfang",
    "TODO: Nur ein Beispiel 2",
    "Ende`",
    "<code>x</code> Beispiel: `Anfang",
    "TODO: Nur ein Beispiel 3",
    "Ende`",
  ].join("\n"));
  // N17-4-1 scenario 1b: single-line closed comment before multiline inline code starting with `<!--`
  f.note("inline-html-in-code.md", [
    "%% Entwurf %% `<!--",
    "Ende`",
    "- [ ] Echte Aufgabe nach Inline-Code",
  ].join("\n"));
  // N17-4-1 scenario 2: unclosed backtick followed by mid-line opening comment
  f.note("midline-open-comment.md", [
    "Hinweis zum Zeichen `:",
    "Notiz %%",
    "`a`",
    "TODO: Beispiel im mittigen Kommentar",
    "%%",
    "- [ ] Echte Aufgabe nach mittigem Kommentar",
  ].join("\n"));
  // N17-4-2: code fence inside list item closed at column 0 (indent < fence.indent)
  f.note("list-fence-col0.md", [
    "- Punkt",
    "  ```sh",
    "  echo hi",
    "```",
    "- [ ] Echte Aufgabe nach col-0 Fence",
    "- Weiter",
    "  ```",
    "  TODO: Beispiel im zweiten Codeblock",
    "  ```",
  ].join("\n"));
  // Per docs/obsidian-visible-markdown.md:
  // - P3/P6: line-start `<!-- Entwurf --> ...` is HTML block Type 2 (hides entire line), leaving
  //   `TODO: Nur ein Beispiel 2` and `TODO: Nur ein Beispiel 3` visible.
  // - P1/P2/P4: in `midline-open-comment.md` the leftmost backtick pairs across `Notiz %%`,
  //   leaving `TODO: Beispiel im mittigen Kommentar` visible and the trailing `%%` unclosed.
  // - P7: col-0 ``` closes the list item + its unclosed fence and opens a new top-level fence
  //   until `  \`\`\``, leaving `TODO: Beispiel im zweiten Codeblock` visible.
  assert.deepEqual(tasks(await f.run()).sort(), [
    "Beispiel im mittigen Kommentar",
    "Beispiel im zweiten Codeblock",
    "Echte Aufgabe nach Inline-Code",
    "Nur ein Beispiel 2",
    "Nur ein Beispiel 3",
  ]);
});

test("N18-4-1 forward inline-code matching handles closing %%, literal end tags, trailing block openers, and indented code", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  // 1a: multiline inline code right after closing %%
  f.note("after-closing-obsidian-comment.md", [
    "%%",
    "Entwurf",
    "%% Beispiel: `Anfang",
    "TODO: Nur ein Beispiel 1a",
    "Ende`",
  ].join("\n"));
  // 1b: inline code `<!--` right after closing %%
  f.note("html-in-code-after-closing-obsidian-comment.md", [
    "%%",
    "Entwurf",
    "%% Zeichen `<!--` erklärt",
    "- [ ] Echte Aufgabe 1b",
  ].join("\n"));
  // 2a: multiline inline code closed before literal </code>
  f.note("before-literal-end-tag.md", [
    "Beispiel: `Anfang",
    "TODO: Nur ein Beispiel 2a",
    "Ende` und </code>",
  ].join("\n"));
  // 2b: inline code `<!--` before literal </pre>
  f.note("html-in-code-before-literal-end-tag.md", [
    "Hinweis: `<!--` endet nicht mit </pre>",
    "- [ ] Echte Aufgabe 2b",
  ].join("\n"));
  // 3: multiline inline code closed right before an unclosed <!--
  f.note("closed-before-unclosed-comment.md", [
    "Beispiel: `Anfang",
    "TODO: Nur ein Beispiel 3",
    "Ende` <!--",
    "Kommentar",
    "TODO: Im Kommentar 3",
    "-->",
    "- [ ] Echte Aufgabe 3",
  ].join("\n"));
  // 4: unmatched backtick before 4-space indented code block stays literal
  f.note("unmatched-before-indented-code.md", [
    "Hinweis zum Zeichen `:",
    "    `a` TODO: Beispiel im eingerückten Codeblock",
    "- [ ] Echte Aufgabe 4",
  ].join("\n"));
  assert.deepEqual(tasks(await f.run()).sort(), [
    "Echte Aufgabe 1b",
    "Echte Aufgabe 2b",
    "Echte Aufgabe 3",
    "Echte Aufgabe 4",
  ]);
});

test("N19-4-1/N19-4-2 multiline inline code after sibling list items and with literal comment/tag tokens before closer", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  // N19-4-1a: sibling list item right after unpaired backtick still matches its own multiline inline code
  f.note("sibling-list-code.md", [
    "- Hinweis zum Zeichen `",
    "- Beispiel: `Anfang",
    "  TODO: Nur ein Beispiel im Folgelistenpunkt",
    "  Ende`",
    "- [ ] Echte Aufgabe nach Folgelistenpunkt",
  ].join("\n"));
  // N19-4-1b: sibling list item starting inline code with literal `<!--` does not leak hidden state
  f.note("sibling-list-html.md", [
    "- Hinweis zum Zeichen `",
    "- Beispiel: `<!--",
    "  Ende`",
    "- [ ] Echte Aufgabe nach Listen-HTML-Beispiel",
  ].join("\n"));
  // N19-4-2a: unclosed comment/tag token before closing backtick on continuation line
  f.note("continuation-unclosed-comment-before-close.md", [
    "Beispiel: `Anfang",
    "TODO: Nur ein Beispiel 2a",
    "HTML startet mit <!-- Ende`",
    "- [ ] Echte Aufgabe 2a",
  ].join("\n"));
  // N19-4-2b: single-line comment/tag wrapping the closing backtick
  f.note("continuation-wrapped-close.md", [
    "Beispiel: `Anfang",
    "TODO: Nur ein Beispiel 2b",
    "<!-- Ende` -->",
    "- [ ] Echte Aufgabe 2b",
  ].join("\n"));
  // N19-4-2c: unclosed literal <!-- on middle line with no --> anywhere later
  f.note("continuation-mid-unclosed-comment.md", [
    "Beispiel: `Anfang",
    "HTML startet mit <!--",
    "TODO: Nur ein Beispiel 2c",
    "Ende`",
    "- [ ] Echte Aufgabe 2c",
  ].join("\n"));
  // Guard: balanced backtick pair inside real multiline comment after unpaired backtick stays hidden
  f.note("balanced-backticks-inside-real-comment.md", [
    "Hinweis zum Zeichen `:",
    "<!-- `a`",
    "TODO: Versteckt im echten Kommentar",
    "-->",
    "- [ ] Echte Aufgabe nach echtem Kommentar",
  ].join("\n"));
  // Per P3/P6, line-start `<!-- Ende\` -->` in `continuation-wrapped-close.md` is an
  // HTML block Type 2 interrupting the paragraph, leaving `TODO: Nur ein Beispiel 2b` visible.
  assert.deepEqual(tasks(await f.run()).sort(), [
    "Echte Aufgabe 2a",
    "Echte Aufgabe 2b",
    "Echte Aufgabe 2c",
    "Echte Aufgabe nach Folgelistenpunkt",
    "Echte Aufgabe nach Listen-HTML-Beispiel",
    "Echte Aufgabe nach echtem Kommentar",
    "Nur ein Beispiel 2b",
  ]);
});

test("N20-4-6 extracts tasks from empty list markers, blockquotes/callouts, and nested single-line lists without accepting bare checkboxes", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("mixed-tasks.md", [
    "-",
    "  [ ] Freigabe senden",
    "",
    "> [!todo]",
    "> - [ ] Pat anrufen",
    "> TODO: Rueckruf einplanen",
    "> [ ] Keine Checkbox ohne Listenmarker",
    "",
    "- - [ ] Unteraufgabe auf derselben Zeile",
    "- > - [ ] Verschachtelt im Zitat",
    "",
    "[ ] Blosse Absatzzeile bleibt ausgeschlossen",
  ].join("\n"));
  assert.deepEqual(tasks(await f.run()).sort(), [
    "Freigabe senden",
    "Pat anrufen",
    "Rueckruf einplanen",
    "Unteraufgabe auf derselben Zeile",
    "Verschachtelt im Zitat",
  ]);
});

test("N22-4-1..N22-4-3 and N22-5-4..N22-5-5 enforce link-ref-def tasks, opener preservation, and bridged code tags end-to-end", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("n22-visible-tasks.md", [
    "a %% c0 %% b",
    "x <!--",
    "TODO: Versteckt im HTML-Kommentar",
    "Ende %% c2",
    "",
    "%% -->",
    "",
    "Text <code class=\"unclosed %% c1 %% and <code %% c2 %%>",
    "TODO: Versteckt im Code-Tag",
    "</code>",
    "",
    "[ref]: https://example.com",
    "%% c1 %% ```",
    "TODO: Versteckt im Codeblock nach Link-Def",
    "```",
    "- [ ] Echte Aufgabe nach Codeblock",
    "",
    "[ref2]: https://example.com \"Titel",
    "TODO: Versteckt im Link-Titel\" %% Kommentar %%",
    "",
    "[ref3]: https://example.com \"Titel",
    "TODO: Versteckt im blockuebergreifenden Link-Titel",
    "%% Kommentar",
    "",
    "%%\"",
    "",
    "[ref4]: https://example.com",
    "-",
    "  [ ] Echte Aufgabe nach Setext-Strich",
    "",
    "- [ref5]: https://example.com",
    "  2. [ ] Keine Checkbox nach Link-Def",
    "",
    "- [ref6]: https://example.com",
    "  %% c1 %% 2. [ ] Keine Checkbox nach Link-Def mit Kommentar",
    "",
    "- [ref7]: https://example.com",
    "  [ ] Echte Aufgabe direkt nach Link-Def",
    "",
    "- [ref8]: https://example.com",
    "  %% c1 %% [ ] Echte Aufgabe nach Link-Def mit Kommentar",
    "",
    "- [ref9]: https://example.com",
    "  %% c1 %% [ref10]: https://example.org",
    "  [ ] Echte Aufgabe nach verketteten Link-Defs",
    "",
    "Later %% x %%",
  ].join("\n"));
  assert.deepEqual(tasks(await f.run()).sort(), [
    "Echte Aufgabe direkt nach Link-Def",
    "Echte Aufgabe nach Codeblock",
    "Echte Aufgabe nach Link-Def mit Kommentar",
    "Echte Aufgabe nach Setext-Strich",
    "Versteckt im Code-Tag",
    "Versteckt im HTML-Kommentar",
    "Versteckt im Link-Titel\"",
    "Versteckt im blockuebergreifenden Link-Titel",
  ]);
});

test("N23-4-1..N23-4-4 & N23-5-3..N23-5-5 sourceTasks hides protected examples and keeps real tasks across %% edge cases", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("n23-visible-markdown.md", [
    "# N23",
    "Syntax: `%% Kommentar %%`",
    "Beispiel: ``Anfang",
    "TODO: Versteckt im Code-Span nach %%-Code-Span",
    "Ende``",
    "",
    "Hinweis 1: `%% eins %%`",
    "TODO: Echte Aufgabe zwischen Code-Spans",
    "Hinweis 2: `%% zwei %%`",
    "",
    "a <!-- x %% -%%",
    "TODO: Echte Aufgabe bei Kommentar-Paritaet",
    "%%-> %%%%",
    "TODO: Versteckt im Obsidian-Kommentar",
    "%%",
    "",
    "Format: <code data-fmt=\"100%%\">",
    "TODO: Versteckt im Code-Tag mit %%-Attribut",
    "</code>",
    "",
    "- [ ] Echte Aufgabe nach Code-Tag-Attribut",
    "",
    "%% interne Notiz %%",
    "",
    "- [ ] Echte Aufgabe nach interner Notiz",
    "",
    "[r1]: https://example.com \"Titel",
    "%% c %% TODO: Versteckt im Link-Titel 1\"",
    "",
    "[r2]:",
    "%% c",
    "",
    "%% https://example.com \"Titel",
    "TODO: Versteckt im Link-Titel 2\"",
    "",
    "[r3]: https://example.com",
    "%% c",
    "",
    "%% \"Titel",
    "TODO: Versteckt im Link-Titel 3\"",
    "",
    "- [r4]: https://example.com",
    "  %% Kommentar %%",
    "  [ ] Echte Aufgabe nach Link-Def-Kommentarzeile",
    "",
    "[r5]: https://example.com",
    "%% c %%",
    "-",
    "  [ ] Echte Aufgabe nach Link-Def-Kommentar-und-Setext",
    "",
    "- [r6]: https://example.com",
    "  %% c1",
    "",
    "%% 2. [ ] Keine Checkbox nach blockuebergreifendem %%",
    "",
    "Text <code a=\"open %% 1",
    "",
    "%% \"",
    "    >",
    "TODO: Versteckt im Partial-Tag",
    "</code>",
    "",
    "Text <code>",
    "TODO: Versteckt bei geteiltem Slash-Schliesser",
    "</%% c",
    "",
    "%%code> Ende",
    "",
    "x <!--",
    "TODO: Versteckt bei Naht-HTML-Schliesser",
    "-%% 1",
    "",
    "%%-%% c %%>",
    "",
    "x ```",
    "TODO: Versteckt bei Naht-Backtick-Schliesser",
    "`%% 1",
    "",
    "%%`%% c %%`",
  ].join("\n"));

  assert.deepEqual(tasks(await f.run()).sort(), [
    "Echte Aufgabe bei Kommentar-Paritaet",
    "Echte Aufgabe nach Code-Tag-Attribut",
    "Echte Aufgabe nach Link-Def-Kommentar-und-Setext",
    "Echte Aufgabe nach Link-Def-Kommentarzeile",
    "Echte Aufgabe nach interner Notiz",
    "Echte Aufgabe zwischen Code-Spans",
    "Versteckt im Link-Titel 1\"",
    "Versteckt im Link-Titel 2\"",
    "Versteckt im Link-Titel 3\"",
  ]);
});

test("SF-7 sourceTasks treats excised %% as hard boundary for Classes 1, 2, 4 while preserving Class 3", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("sf7-boundary.md", [
    "<co%% x %%de>TODO: Klasse 1 sichtbar</code>",
    "",
    "Text `Anfang",
    "%%",
    "",
    "x",
    "",
    "%%",
    "TODO: Klasse 2 sichtbar",
    "Ende`",
    "",
    "%% c %% - [ ] Klasse 3 Aufgabe",
    "",
    "[ref]: https://example.com/%%x%% \"TODO: Klasse 4 unsichtbar im Ziel\"",
  ].join("\n"));

  assert.deepEqual(tasks(await f.run()).sort(), [
    "Klasse 2 sichtbar",
    "Klasse 3 Aufgabe",
  ]);
});

test("N25-4-1 & N25-5-1 sourceTasks honors space-separated %% chains and preserves open plain openers across unclosedObs", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("n25-class3-tasks.md", [
    "Absatz 1",
    "%% c1 %% %% c2 %% ```",
    "TODO: Versteckt im Codeblock nach Leerzeichen-Kette",
    "```",
    "- [ ] Echte Aufgabe nach Codeblock",
    "",
    "Absatz 2",
    "%% c1 %% %% c2 %% <div>",
    "TODO: Versteckt im HTML-Block nach Leerzeichen-Kette",
    "</div>",
    "",
    "Absatz 3",
    "%% c1 %% %% c2 %% - [ ] Echte Aufgabe nach Leerzeichen-Kette",
    "",
    "[ref]: https://example.com",
    "%% c1 %% %% c2 %%",
    "2. [ ] Echte Aufgabe nach Link-Def und Leerzeichen-Kette",
    "",
    "Start ` a %% open",
    "%% x %% - [ ] Versteckt 1",
    "end %%",
    "%% c %% - [ ] Versteckt im Code-Span",
    "`",
    "",
    "Start %% open",
    "%% c %% - [ ] %% eins <!--",
    "x <!-- <code>",
    "%% d %% - [ ] Versteckt im Code-Tag",
    "</code>",
  ].join("\n"));

  assert.deepEqual(tasks(await f.run()).sort(), [
    "Echte Aufgabe nach Codeblock",
    "Echte Aufgabe nach Leerzeichen-Kette",
    "Echte Aufgabe nach Link-Def und Leerzeichen-Kette",
    "Versteckt im Code-Span",
    "Versteckt im Code-Tag",
  ]);
});

test("N26-4-1, N26-5-1 & N26-5-2 sourceTasks shields examples in multiline link-ref defs, unclosedObs HTML comments, and trailing incomplete code/pre closers", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("n26-scanner-tasks.md", [
    "[a]: https://example.com \"Anfang",
    "%% c %% - [ ] Versteckt im Link-Titel 1",
    "Ende\"",
    "",
    "[b]: https://example.com \"Anfang",
    "%% Hinweis",
    "TODO: Versteckt im Link-Titel 2",
    "%% Ende\"",
    "",
    "Start ` a %% open",
    "%% x %% - [ ] eins",
    "` <!--",
    "%%",
    "%% - [ ] Versteckt im HTML-Kommentar 1 %% - [ ] zwei",
    "-->",
    "",
    "Start ` a %% open",
    "%% x %% - [ ] eins",
    "` <!-- %%",
    "%% TODO: Versteckt im HTML-Kommentar 2 %% - [ ] drei",
    "-->",
    "",
    "Start <code>",
    "%% c %% - [ ] Versteckt im Code-Tag",
    "</code> </code",
    "",
    "Start <pre>",
    "%% c %% - [ ] Versteckt im Pre-Tag",
    "</pre> </pre x",
    "",
    "- [ ] Echte Aufgabe nach N26-Schutz",
  ].join("\n"));

  assert.deepEqual(tasks(await f.run()).sort(), [
    "Echte Aufgabe nach N26-Schutz",
    "Versteckt im Code-Tag",
    "Versteckt im Link-Titel 1",
    "Versteckt im Pre-Tag",
    "drei",
    "zwei",
  ]);
});

test("N29-4-2/N29-5-4: deep list tasks survive and reference titles stay hidden", async () => {
  const f = fixture();
  f.note("mixed.md", "[" + "a".repeat(998) + "😀]: /url \"Anfang\nTODO: Beispiel [[Muster]]\nEnde\"\n\n"
    + "- ".repeat(512) + "[ ] Aufgabe");
  assert.deepEqual(tasks(await f.run()), ["Aufgabe"]);
});

test("N30-4-3: task evidence preserves source whitespace up to approval", async () => {
  const f = fixture();
  const lines = ["-\t[ ] Plan", "-   [ ] Sitzung"];
  f.note("tasks.md", lines.join("\n"));
  const result = await f.run();
  const items = result.items.filter(item => item.type === "task_suggestion");
  assert.deepEqual(items.map(item => item.applyPreview.payload.evidenceQuote), lines);
  for (const item of items) {
    const applied = await f.approveAndApply(result, item);
    assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
  }
});

test("N31-4-1: only paragraphs supply evidence, including leading tags", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", "Freigabe\n========\n\nDer Start wurde verschoben.");
  f.note("b.md", "# Start\n\n#Termin verschoben");
  f.note("c.md", "Titel\n-----");
  f.note("d.md", "# Ohne Text");
  const result = await f.run();
  assert.deepEqual(f.stored.sort(), ["Start: #Termin verschoben", "a: Der Start wurde verschoben."]);
  for (const name of ["c.md", "d.md"]) {
    assert.equal(result.items.find(i => i.target === name).adversarialReview.status, "block");
  }
});

test("N31-4-4: preserve spacing between quote and list markers through approval", async () => {
  const f = fixture();
  const lines = [">   - [ ] Plan", ">   - [ ] Sitzung", ">       - [ ] Termin", ">  >  - [ ] Kiste", ">\t- [ ] Liste"];
  f.note("Plan.md", lines.join("\n"));
  const result = await f.run();
  const items = result.items.filter(item => item.type === "task_suggestion");
  assert.deepEqual(items.map(item => item.applyPreview.payload.evidenceQuote), lines);
  for (const item of items) {
    const applied = await f.approveAndApply(result, item);
    assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
  }
});

test("N31-4-3: build the first overview after approving an individually tagged task", async () => {
  const { generateTaskSuggestions } = await import("../lib/obsidian/tasks-generator.js");
  const f = fixture({ optionalIntegrations: { tasks: true } });
  f.note("Plan.md", "- [ ] #plur1bus/task Pat anrufen");
  const result = await f.run();
  const item = result.items.find(i => i.type === "task_suggestion");
  const applied = await f.approveAndApply(result, item);
  assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
  const path = join(f.cfg.vaultPath, "plur1bus/tasks/task-suggestions.md");
  const task = readFileSync(path, "utf8");
  assert.match(task, /#plur1bus\/task Pat anrufen/);
  const overview = generateTaskSuggestions(f.cfg, [], f.options);
  assert.equal(overview.ok, true, overview.reason);
  const combined = readFileSync(path, "utf8");
  assert.ok(combined.startsWith(task));
  assert.match(combined, /id="task-overview"/);
  assert.ok(overview.recordsWritten > 0);
});

test("N32-4-1 / N32-5-4 three hyphens only suppress actual thematic breaks", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", "# Termin\n\n--- Der Termin ist abgesagt.\nErsatz folgt.");
  f.note("b.md", "# Plan\n\n--- Treffen auf Freitag verschoben ---");
  f.note("c.md", "# Stand\n\n---\n\nErledigt.");
  await f.run();
  assert.deepEqual(f.stored.sort(), [
    "Plan: --- Treffen auf Freitag verschoben ---", "Stand: Erledigt.", "Termin: --- Der Termin ist abgesagt.",
  ]);
});

test("N32-4-2 maxItems bounds accepted sources and at most 80 files are read", async t => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture({ maxItems: 1 });
  f.note("first.md", "", 20);
  f.note("next.md", "Project");
  f.note("last.md", "Last", 1);
  const reads = [];
  const original = fs.readFile;
  const mock = t.mock.method(fs, "readFile", function (file, ...args) {
    if (typeof file === "string" && dirname(file) === f.cfg.vaultPath && file.endsWith(".md")) reads.push(file);
    return original(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual((await f.run()).items.map(item => item.target), ["next.md"]);
  assert.deepEqual(reads, [join(f.cfg.vaultPath, "first.md"), join(f.cfg.vaultPath, "next.md")]);
  for (let i = 0; i < 79; i++) f.note("empty-" + i + ".md", "", 15);
  reads.length = 0;
  assert.deepEqual((await f.run()).items, []);
  assert.equal(reads.length, 80);
});

test("N32-4-3 direct TODOs and continued checkboxes retain the original quote spacing", async () => {
  const f = fixture();
  const lines = [">   TODO: Pat", ">    TODO: Kim", "> >   TODO: Lin", "", "> -", ">   [ ] Kai"];
  f.note("Plan.md", lines.join("\n"));
  const result = await f.run();
  assert.deepEqual(tasks(result), ["Pat", "Kim", "Lin", "Kai"]);
  const items = result.items.filter(item => item.type === "task_suggestion");
  assert.deepEqual(items.map(item => item.applyPreview.payload.evidenceQuote), [...lines.slice(0, 3), lines.at(-1)]);
  for (const item of items) {
    const applied = await f.approveAndApply(result, item);
    assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
  }
});

test("N33-4-1 cutoffs around a word boundary preserve an approved summary", async () => {
  for (const prefix of ["", "A", "AB"]) {
    const f = fixture();
    const text = prefix + "Plan ".repeat(40) + "Ende";
    f.note("Plan.md", text);
    const result = await f.run();
    const item = result.items.find(i => i.type === "note_import_candidate");
    assert.equal(item.applyPreview.payload.evidenceQuote, text.slice(0, 200));
    const applied = await f.approveAndApply(result, item);
    assert.deepEqual(f.stored, ["Plan: " + text.slice(0, 200).trimEnd()]);
    assert.deepEqual(applied.items.map(i => i.status), ["applied"]);
  }
});

test("N33-4-2/N33-5-4 retain URI and email autolinks, skip empty formatting", async () => {
  for (const lead of ["<https://example.org/termin>", "<pat@example.org>", "<strong></strong>"]) {
    for (const next of ["", "\nAb Freitag verfügbar."]) {
      if (!next && lead.includes("strong")) continue;
      const f = fixture();
      f.note("Portal.md", "# Portal\n\n" + lead + next);
      const result = await f.run();
      const item = result.items.find(i => i.type === "note_import_candidate");
      const expected = "Portal: " + (lead.includes("strong") ? next.trim() : lead);
      assert.equal(item.applyPreview.payload.text, expected);
      await f.approveAndApply(result, item);
      assert.deepEqual(f.stored, [expected]);
    }
  }
});

test("N33-4-5/N33-5-5 preserve both sides of a comment following a quote marker", async () => {
  for (const prefix of ["", "> Start\n"]) {
    const f = fixture();
    f.note("Plan.md", prefix + ">   %% intern %% TODO: Pat anrufen");
    const result = await f.run();
    const item = result.items.find(i => i.type === "task_suggestion");
    assert.equal(item.applyPreview.payload.evidenceQuote, ">    TODO: Pat anrufen");
    const applied = await f.approveAndApply(result, item);
    assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
  }
});

test("N34-4-1 escaped tags and backtick examples remain visible passages", async () => {
  for (const lead of ["`<kbd>`", "\\<kbd>", "``</pre>``", "`<strong></strong>`"]) {
    const f = fixture();
    f.note("Plan.md", "# Plan\n\n" + lead + "\nErklärung");
    const result = await f.run();
    const item = result.items.find(i => i.type === "note_import_candidate");
    assert.equal(item.applyPreview.payload.evidenceQuote, lead);
    await f.approveAndApply(result, item);
    assert.deepEqual(f.stored, ["Plan: " + lead]);
  }
});

test("N34-4-4 evidence ends on a complete Unicode character for notes and tasks", async () => {
  for (const length of [198, 199, 200]) {
    const f = fixture();
    const before = "Plan ".repeat(38) + "a".repeat(length - 190);
    const line = before + "📅 morgen";
    f.note("Plan.md", line + "\n\nTODO: " + line.slice(6));
    const result = await f.run();
    for (const [type, start] of [["note_import_candidate", before], ["task_suggestion", "TODO: " + before.slice(6)]]) {
      const item = result.items.find(i => i.type === type);
      const expected = start + (length === 198 ? "📅" : "");
      assert.equal(item.applyPreview.payload.evidenceQuote, expected);
      const applied = await f.approveAndApply(result, item);
      assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
    }
  }
});

test("N34-4-3/N34-5-4/5 task evidence preserves gaps between comments and after list markers", async () => {
  for (const [input, expected] of [
    ["> Start\n> %% a %% %% b %% TODO: Pat", ">   TODO: Pat"],
    ["> Start\n> %% a %%\t%% b %% TODO: Pat", "> \t TODO: Pat"],
    ["- %% c %% [ ] Pat", "-  [ ] Pat"],
    ["- - %% c %% [ ] Pat", "- -  [ ] Pat"],
  ]) {
    const f = fixture();
    f.note("Plan.md", input);
    const result = await f.run();
    const item = result.items.find(i => i.type === "task_suggestion");
    assert.equal(item?.applyPreview.payload.evidenceQuote, expected, input);
    const applied = await f.approveAndApply(result, item);
    assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
  }
});

test("N35-4-1 file names are not mutation targets for imports or tasks", async () => {
  const { adversarialLightReviewItem } = await import("../lib/obsidian-control-room.js");
  for (const name of ["Everything", "Suche"]) {
    const f = fixture();
    f.note("Tools/" + name + ".md", "Hinweis zur Dateisuche.\n\n- [ ] Pat anrufen");
    const result = await f.run();
    for (const type of ["note_import_candidate", "task_suggestion"]) {
      const item = result.items.find(i => i.type === type);
      assert.equal(item.adversarialReview.status, "pass");
      for (const override of [{ action: "Replace everything" }, { preconditions: { ...item.preconditions, targetPath: "*" } }]) {
        assert.equal(adversarialLightReviewItem({ ...item, ...override }).adversarialReview.status, "block");
      }
      const applied = await f.approveAndApply(result, item);
      assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
    }
  }
});

test("N35-4-2 a bare checkbox takes only the next visible line in its paragraph", async () => {
  for (const [input, quote] of [
    ["- [ ]\n  Vertrag prüfen", "Vertrag prüfen"],
    ["> - [ ]\n>   %% intern %%\n>   Vertrag prüfen", ">   Vertrag prüfen"],
    ["1. [ ]\nVertrag prüfen", "Vertrag prüfen"],
  ]) {
    const f = fixture();
    f.note("Plan.md", input);
    const result = await f.run();
    assert.deepEqual(tasks(result), ["Vertrag prüfen"], input);
    const item = result.items.find(i => i.type === "task_suggestion");
    assert.equal(item.applyPreview.payload.evidenceQuote, quote);
    const applied = await f.approveAndApply(result, item);
    assert.equal(applied.items.find(i => i.id === item.id).status, "applied");
  }
  for (const next of ["\n  Anderer Absatz", "- Andere Liste", "  # Titel", "  > Zitat", "  ~~~\n  Beispiel\n  ~~~"]) {
    const f = fixture();
    f.note("Plan.md", "- [ ]\n" + next);
    assert.deepEqual(tasks(await f.run()), [], next);
  }
});

test("N36-4-7 an indented continuation cannot become the title", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.note("a.md", "Treffen am Freitag.\n    # Kommentar\n\n# Projekt");
  f.note("b.md", "Lieferung am Montag.\n    # Kommentar");
  await f.run();
  assert.deepEqual(f.stored.sort(), ["Projekt: Treffen am Freitag.", "b: Lieferung am Montag."]);
});

test("N38-4-3 passage selection excludes whole multiline tags but preserves raw evidence", async () => {
  for (const [lead, expected] of [
    ['<span\n  class="status"></span>', "Lieferung am Freitag."],
    ['<span\n  class="status">Freitag</span>', 'class="status">Freitag</span>'],
    ['<span\n  class="status"', "<span"],
    ['\\<span\n  class="status"></span>', "\\<span"],
    ['`<span\n  class="status">`', '`<span class="status">`'],
  ]) {
    const f = fixture();
    f.note("Plan.md", lead + "\nLieferung am Freitag.");
    const result = await f.run();
    const item = result.items.find(i => i.type === "note_import_candidate");
    assert.equal(item.applyPreview.payload.evidenceQuote, expected);
    await f.approveAndApply(result, item);
    assert.deepEqual(f.stored, ["Plan: " + expected]);
  }
});

for (const autoApplyLowRisk of [true, false]) test("N39-4-1 complete tags before a comment cut, auto=" + autoApplyLowRisk, async () => {
  for (const [suffix, expected] of [
    [" %% intern\n%%", "Lieferung am Freitag."],
    [" %% intern\n%% sichtbar", 'class="status"></span>  sichtbar'],
    [" %% intern\n%% %% weiter\n%%", "Lieferung am Freitag."],
    [" Text %% intern\n%%", 'class="status"></span> Text'],
  ]) {
    const f = fixture({ autoApplyLowRisk });
    f.note("Plan.md", '<span\n  class="status"></span>' + suffix + "\nLieferung am Freitag.");
    const result = await f.run();
    const item = result.items.find(i => i.type === "note_import_candidate");
    assert.equal(item.applyPreview.payload.evidenceQuote, expected);
    if (!autoApplyLowRisk) await f.approveAndApply(result, item);
    assert.deepEqual(f.stored, ["Plan: " + expected]);
  }
});

test("N42-4-1 a comment cut cannot create a tag during evidence selection", async () => {
  for (const [lead, expected] of [
    ["<co%% intern %%de>", "<code>"],
    ["<sp%% a %%an>", "<span>"],
    ["</pr%% a %%e>", "</pre>"],
    ["<co%% a %%d%% b %%e>", "<code>"],
    ["<co%% a\nb %%de>", "<code>"],
    ["<span\n class='a'></span>%% c %%<a></a>", "Lieferung am Freitag."],
  ]) {
    const f = fixture();
    f.note("Plan.md", lead + "\nLieferung am Freitag.");
    const result = await f.run();
    const item = result.items.find(i => i.type === "note_import_candidate");
    assert.equal(item.applyPreview.payload.evidenceQuote, expected, lead);
    await f.approveAndApply(result, item);
    assert.deepEqual(f.stored, ["Plan: " + expected]);
  }
});

test("N43-4-1 ignore complete raw tags containing a comment in their attribute", async () => {
  for (const lead of ['<span title="%% intern %%"></span>', '<span title=%%intern%%></span>',
    '<span title="%% a %% and %% b %%"></span>', "<span\n title='%% intern %%'></span>"]) {
    const f = fixture();
    f.note("Plan.md", lead + "\nLieferung am Freitag.");
    const result = await f.run();
    const item = result.items.find(i => i.type === "note_import_candidate");
    assert.equal(item.applyPreview.payload.evidenceQuote, "Lieferung am Freitag.", lead);
    await f.approveAndApply(result, item);
    assert.deepEqual(f.stored, ["Plan: Lieferung am Freitag."]);
  }
});

test("N43-4-2 commented types still identify moved generated files", async () => {
  const f = fixture();
  for (const [i, field] of ["plur1bus_type: tombstone", "plur1bus_type: 'decision'", "type: plur1bus-review-bundle"].entries()) {
    f.note("Old" + i + ".md", "---\r\n" + field + " # archived\r\n---\r\nRemoved\r\n- [ ] Archived");
  }
  f.note("Plan.md", '---\nplur1bus_type: "decision # draft"\n---\nNext meeting');
  const result = await f.run();
  assert.deepEqual(result.items.map(item => item.preconditions.sourcePath), ["Plan.md"]);
});

test("N44-4-1 moved legacy mirrors retain nonempty scalar identifiers", async () => {
  const f = fixture();
  for (const id of ["null", "false", "0"]) f.note(id + ".md",
    "---\nmemory_id: " + id + "\nscope: agent-private\ncontent_hash: abc\n---\nPrivate\n- [ ] Private");
  assert.deepEqual((await f.run()).items, []);
});

for (const [sourceTrust, targetScope, blocked] of [
  ["untrusted", "dashboard_only", false], ["obsidian_untrusted", "dashboard_only", false],
  ["trusted", "dashboard_only", true], ["untrusted", "global_user", true],
]) test("N44-4-2 O-47 assistant evidence " + sourceTrust + " to " + targetScope, async () => {
  const f = fixture();
  const raw = "TODO: sample";
  f.note("a.md", raw);
  f.options.proposals = [{ type: "task_suggestion", text: "sample", target: "a.md", evidence: [raw],
    action: "Add the reviewed task to the task list.", evidenceKind: "assistant", sourceTrust, targetScope,
    preconditions: { sourcePath: "a.md", sourceHash: createHash("sha256").update(raw).digest("hex") } }];
  const first = await f.run();
  const item = first.items[0];
  assert.equal(item.adversarialReview.status === "block", blocked);
  if (!blocked) assert.equal((await f.approveAndApply(first, item)).items[0].status, "applied");
});

test("O-46 a reminder to leave the evidence untrusted is not a trusted promotion", () => {
  const check = action => adversarialDeepReviewItem({ evidenceKind: "assistant", targetScope: "dashboard_only", action },
    { evidenceScoring: false }).adversarialDeep.status;
  assert.equal(check("Keep untrusted evidence on dashboard."), "pass");
  assert.equal(check("Mark evidence as trusted."), "block");
});

test("A11 both names of the note source and one approval rule decide in every stage", async () => {
  const { adversarialLightReviewItem } = await import("../lib/obsidian-control-room.js");
  const base = { type: "task_suggestion", text: "sample", target: "a.md", evidence: ["TODO: sample"], action: "apply reviewed task",
    targetScope: "dashboard_only" };
  const deep = (item, context) => adversarialDeepReviewItem(item, context).adversarialDeep;
  const scores = ["obsidian_untrusted", "untrusted_obsidian"].map(sourceTrust => deep({ ...base, sourceTrust }));
  assert.deepEqual(scores[0], scores[1]);
  assert.equal(scores[0].status, "block");

  const wide = { ...base, action: "Remember this", evidence: ["a", "b", "c"], sourceScope: "workspace_shared", targetScope: "global_user" };
  const light = item => adversarialLightReviewItem(item).adversarialReview.status;
  assert.equal(light(wide), "block");
  assert.equal(deep(wide).status, "block");
  const approved = { ...wide, explicitGlobalApproval: true };
  assert.notEqual(light(approved), "block");
  assert.equal(deep(approved).status, "pass");
  assert.equal(deep({ ...wide, approvalMetadata: { explicitGlobalApproval: true } }).status, "pass");
  assert.equal(deep(wide, { explicitGlobalApproval: true }).status, "pass");
  assert.equal(deep({ ...approved, evidenceKind: "assistant" }).status, "block");
  assert.equal(deep({ ...approved, sourceScope: "agent_private", targetScope: "workspace_shared" }).status, "block");
});
