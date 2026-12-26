// One table for every consumer of the shared metadata grammar. A new syntax
// case belongs here first, so no reader can drift from the others again.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { formatFrontmatter, parseFrontmatter, updateFrontmatter, yamlReference } from "../lib/obsidian/frontmatter.js";
import { runMaintenanceDeep } from "../lib/obsidian/maintenance-deep.js";
import { readRecords } from "../lib/obsidian/record-index.js";
import { writeRecords } from "../lib/obsidian/record-writer.js";
import { planKnowledgeHubGraphLinks } from "../lib/obsidian/knowledge-hub-graph.js";
import { confirmVaultPath, scanWorkspace, stableContentHash, syncWorkspace } from "../lib/obsidian-bridge.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { readSourceMemoryIds, withFrontmatter } from "../lib/frontmatter.js";

function vault() {
  const root = makeTempDir("fmc-");
  mkdirSync(join(root, "memory"), { recursive: true });
  mkdirSync(join(root, "plur1bus/records/decisions"), { recursive: true });
  return root;
}

// [source below the key, state, identifiers]
const LISTS = [
  [":\n  - mem-a\n  - 007", "valid", ["mem-a", "007"]],
  [":\n- mem-a\n- true", "valid", ["mem-a", "true"]],
  [":\n  - mem-a # Sitzung\n  # note\n\n  - 'b # c' # d", "valid", ["mem-a", "b # c"]],
  [":\n  - Plan A\n  - Atlas/Plan (alt).md\n  - C++", "valid", ["Plan A", "Atlas/Plan (alt).md", "C++"]],
  [": # note\n  - null\n  - false", "valid", ["null", "false"]],
  [": [mem-a, 007, 'it''s'] # end", "valid", ["mem-a", "007", "it's"]],
  [": [\n  mem-a, # first\n  Plan A\n]", "valid", ["mem-a", "Plan A"]],
  [":\n  [mem-a]", "valid", ["mem-a"]],
  [": # note\n\n  # more\n  ['a] # b']", "valid", ["a] # b"]],
  [": []", "empty", []],
  [": [] # clear", "empty", []],
  [":\n  []", "empty", []],
  [":", "blank", []],
  [": # nothing", "blank", []],
  [": null", "blank", []],
  [": mem-a", "invalid"],
  [": [mem-a", "invalid"],
  [": [mem-a] extra", "invalid"],
  [": [mem-a]\n  - b", "invalid"],
  [": [{a: b}]", "invalid"],
  [":\n  - {a: b}", "invalid"],
  [":\n  - [mem-a]", "invalid"],
  [":\n  - 'mem-a", "invalid"],
  [":\n  - mem-a\n  broken\n  - b", "invalid"],
  [":\n  - Plan\n    - A", "invalid"],
  [":\n    - Plan\n  - A", "invalid"],
];
const LAYOUTS = [
  ["LF", text => text],
  ["CRLF", text => text.replaceAll("\n", "\r\n")],
  ["BOM", text => "﻿" + text],
  ["BOM with CRLF", text => "﻿" + text.replaceAll("\n", "\r\n")],
  ["mixed", text => text.replace(/\n/g, (_, i) => i % 2 ? "\r\n" : "\n")],
];

for (const [name, layout] of LAYOUTS) test("reference lists have one meaning for every reader, " + name, () => {
  const root = vault();
  const cfg = { vaultPath: root };
  const knowledge = join(root, "memory/KNOWLEDGE.md");
  const decision = join(root, "plur1bus/records/decisions/d.md");
  for (const [list, state, ids = []] of LISTS) {
    const text = field => layout("---\nplur1bus_id: d\nplur1bus_type: decision\n" + field + list + "\nstatus: open\n---\n\n# Body\n");
    for (const field of ["sourceRefs", "source_refs", "memoryIds", "memory_ids", "source_memories"]) {
      const parsed = parseFrontmatter(text(field));
      assert.equal(parsed.fields.get(field).state, state, field + list);
      assert.equal(parsed.invalidReferences === true, state === "invalid", field + list);
      assert.equal(parsed.frontmatter.status, "open", "the next key is never swallowed: " + list);
      if (state !== "invalid") assert.deepEqual(parsed.frontmatter[field], ids, field + list);
    }
    // KNOWLEDGE.md: hub and knowledge_update
    writeFileSync(knowledge, text("source_memories"));
    const plan = planKnowledgeHubGraphLinks(cfg);
    assert.equal(plan.ok, state === "valid" || state === "empty", list);
    if (plan.ok) assert.deepEqual(plan.missingIds, ids, list);
    assert.deepEqual(readSourceMemoryIds(text("source_memories")), { ids, invalid: state === "invalid" }, list);
    // Records
    writeFileSync(decision, text("memoryIds"));
    const [record] = readRecords(cfg);
    assert.equal(record.invalidReferences === true, state === "invalid", list);
    if (state !== "invalid") assert.deepEqual(record.memoryIds, ids, list);
  }
});

test("a repeated reference list is never taken as complete", () => {
  const parsed = parseFrontmatter("---\nmemoryIds: [a]\nmemoryIds: [b]\n---\n");
  assert.equal(parsed.invalidReferences, true);
  assert.equal(parsed.fields.get("memoryIds").count, 2);
  assert.deepEqual(readSourceMemoryIds("---\nsource_memories:\n  - a\nsource_memories:\n  - b\n---\n"), { ids: [], invalid: true });
});

test("identifiers stay text while other scalars keep their type and lose only comments", () => {
  for (const [raw, id] of [["007", "007"], ["false", "false"], ["0", "0"], ["null", "null"], ["a # b", "a"],
    ["'a # b' # c", "a # b"], ['"007"', "007"], ["a#b", "a#b"], ["'it''s'", "it's"]]) {
    for (const key of ["id", "memory_id", "target", "agentId", "workspace_id", "bundleId", "reviewBundleId"]) {
      assert.equal(parseFrontmatter(`---\n${key}: ${raw}\n---\n`).frontmatter[key], id, key + ": " + raw);
    }
  }
  const { frontmatter } = parseFrontmatter("---\nimportance: 0.7 # high\nvalidated: true # yes\nstoredBy: Anna # me\nstatus: 'open' # x\nempty:\nquoted: \"7\"\n---\n");
  assert.deepEqual(frontmatter, { importance: 0.7, validated: true, storedBy: "Anna", status: "open", empty: [], quoted: "7" });
});

test("text fields never turn into numbers or booleans", () => {
  for (const key of ["title", "statement", "summary", "agent", "status", "content_hash"]) {
    for (const raw of ["007", "false", "1.0"]) assert.equal(parseFrontmatter(`---\n${key}: ${raw}\n---\n`).frontmatter[key], raw, key);
    assert.equal(parseFrontmatter(`---\n${key}: null\n---\n`).frontmatter[key], null);
  }
  const text = withFrontmatter("# K", { agentId: "007", sourceMemoryIds: [], today: "2026-12-23" });
  assert.match(text, /^agent: "007"\nlast_verified: 2026-12-23$/m);
});

test("any property name ends the field above it", () => {
  for (const key of ["custom.note", "my note", '"quoted: key"', "'it''s'", "größe", "a/b", "-x"]) {
    const { frontmatter, fields } = parseFrontmatter(`---\nmemoryIds:\n  - a\n${key}: private\nstatus: open\n---\n`);
    assert.equal(fields.get("memoryIds").state, "valid", key);
    assert.equal(fields.size, 3, key);
    assert.equal(frontmatter.status, "open");
  }
  assert.equal(parseFrontmatter('---\nmemoryIds: [a]\n"memoryIds": [b]\n---\n').invalidReferences, true);
});

test("updating own fields keeps every other line", () => {
  const eol = "\r\n", bom = "\uFEFF";
  const lines = ["# mine", "note: 1", "status: draft # state", "# below", "custom.note: private", "note: 2", "tags:", "  - a", "status: old", "", '"a b": x'];
  const text = bom + ["---", ...lines, "---", "", "Body"].join(eol);
  const next = updateFrontmatter(text, { status: "synced", id: "007" }, { plain: true });
  assert.equal(next, bom + ["---", "# mine", "note: 1", "status: synced", "# below", "custom.note: private", "note: 2", "tags:", "  - a", "", '"a b": x',
    'id: "007"', "---", "Body"].join(eol));
  assert.equal(updateFrontmatter(next, { status: "synced", id: "007" }, { plain: true }), next);
  assert.equal(updateFrontmatter("Body", { b: 1, a: 2 }), "---\nb: 1\na: 2\n---\nBody");
});

test("a source list in an unclosed header is unreadable, plain files are not", () => {
  for (const content of ["---\nsource_memories: [a]\n--- x\n# Wissen", "---\ntype: knowledge\nsource_memories:\n  - a\n# Wissen", "---\nsource_memories: [a]\n--- x\n# Wissen\n---\nText"]) {
    assert.deepEqual(readSourceMemoryIds(content), { ids: [], invalid: true }, content);
  }
  for (const content of ["", "# Wissen", "---\n# Wissen", "# Wissen\nsource_memories: x"]) assert.equal(readSourceMemoryIds(content).invalid, false, content);
});

test("a record export refuses a list which someone continued", () => {
  const root = vault();
  const cfg = { vaultPath: root }, options = { mutationPolicy: confirmedObsidianPolicy({ baseDbPath: root, agentId: "main" }) };
  const file = join(root, "plur1bus/records/decisions/d.md");
  const write = memoryIds => writeRecords(cfg, [{ type: "decision", id: "d", summary: "S", memoryIds, createdAt: "2026-01-01", updatedAt: "2026-01-01" }], options)[0];
  assert.equal(write([]).ok, true);
  const generated = readFileSync(file, "utf8");
  for (const [extra, ok] of [["  [a]", false], ["  # note\n  - a", false], ["# note", true]]) {
    writeFileSync(file, generated.replace("memoryIds:\n", `memoryIds:\n${extra}\n`));
    const before = readFileSync(file, "utf8");
    assert.equal(write(["b"]).ok, ok, extra);
    const text = readFileSync(file, "utf8");
    if (!ok) assert.equal(text, before);
    else {
      assert.match(text, /memoryIds:\n  - b\n# note\n/);
      assert.deepEqual(parseFrontmatter(text).frontmatter.memoryIds, ["b"]);
    }
  }
});

test("editable cards report missing scalars as empty text", () => {
  const { frontmatter } = parseFrontmatter("---\nmemory_id: null\nagent_id:\ntitle: []\ncontent_hash: # later\nworkspace_id: \"null\"\ntags: [a]\n---\n", { card: true });
  assert.deepEqual(frontmatter, { memory_id: "", agent_id: "", title: "", content_hash: "", workspace_id: "null", tags: ["a"] });
});

test("header boundaries are the same for every layout", () => {
  for (const [, layout] of LAYOUTS) {
    assert.equal(parseFrontmatter(layout("---\na: 1\n---\nBody")).body, "Body");
    assert.equal(parseFrontmatter(layout("---\n---\nBody\n---\n")).body, layout("Body\n---\n").replace("﻿", ""));
    assert.equal(parseFrontmatter(layout("---\na: 1\n---")).body, "");
    const open = layout("---\na: 1\n--- x\n");
    assert.deepEqual([parseFrontmatter(open).frontmatter, parseFrontmatter(open).body], [{}, open]);
  }
  assert.equal(parseFrontmatter("---\na: x ---\nb: y\n---\nBody").frontmatter.b, "y");
});

test("values survive writing, reading and writing again", () => {
  const ids = ["mem-a", "007", "true", "null", "~", "a # b", "a: b", "it's", '"q"', "Plan A", "[x]", "C++", "- x", " x "];
  const fields = { id: "007", memoryIds: ids, title: "1e3", status: "off", text: "two\nlines", count: 7, flag: false };
  for (const profile of [undefined, { sort: false, limit: 1000 }, { plain: true }]) {
    const text = formatFrontmatter(fields, "Body", profile);
    const { frontmatter, body } = parseFrontmatter(text);
    assert.deepEqual({ ...frontmatter }, { ...fields, text: "two lines" });
    assert.equal(formatFrontmatter(frontmatter, body, profile), text);
  }
  const knowledge = withFrontmatter("# K", { agentId: "main", sourceMemoryIds: ids, today: "2026-12-23" });
  assert.deepEqual(readSourceMemoryIds(knowledge).ids, ids);
  const uuid = "0f309b8f-82cd-479b-bcb9-35417555559a";
  assert.equal(yamlReference(uuid), uuid, "existing KNOWLEDGE.md files keep their spelling");
});

test("output profiles keep the order, limit and spelling of existing bundles", () => {
  const fields = { b: "x".repeat(1500), a: "007" };
  assert.equal(formatFrontmatter(fields, "", { sort: false, limit: 1000, keywords: false }), `---\nb: ${"x".repeat(1000)}\na: 007\n---\n`);
  assert.equal(formatFrontmatter(fields), `---\na: "007"\nb: ${"x".repeat(1500)}\n---\n`);
  assert.equal(formatFrontmatter({ a: "mem-bidi-01", b: "007", c: "a: b", d: "", e: "[x]" }, "", { plain: true }),
    '---\na: mem-bidi-01\nb: "007"\nc: "a: b"\nd: ""\ne: "[x]"\n---\n');
  assert.equal(formatFrontmatter({ a: "x".repeat(9) + "😀" }, "", { limit: 10 }), `---\na: ${"x".repeat(9)}\n---\n`);
});

test("the missing-task cleanup uses the shared grammar and required fields", () => {
  const root = vault();
  const tasks = join(root, "records/tasks"), sources = join(root, "records/sources");
  for (const dir of [tasks, sources]) mkdirSync(dir, { recursive: true });
  const header = (id, extra = "") => `---\r\nplur1bus_type: source # kind\r\nplur1bus_id: '${id}' # id\r\nstatus: open\r\nrisk: low\r\nscope: dashboard_only\r\ntrustLevel: unknown\r\norigin: generated\r\nagentId: main\r\ncreatedAt: 2026-01-01\r\n${extra}---\r\n`;
  writeFileSync(join(sources, "a.md"), header("done", "updatedAt: 2026-01-01\r\n"));
  writeFileSync(join(sources, "b.md"), header("open", "updatedAt: # later\r\n"));
  for (const id of ["done", "open"]) writeFileSync(join(tasks, `missing-updatedAt-${id}.md`), "task");
  const run = spawnSync(process.execPath, ["scripts/cleanup-vault-missing-tasks.mjs"], {
    encoding: "utf8", env: { ...process.env, PLUR1BUS_VAULTS: JSON.stringify([{ name: "t", path: root }]) },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /removed=1 stale, kept=1 active/);
  assert.equal(readFileSync(join(tasks, "missing-updatedAt-open.md"), "utf8"), "task");
});

test("the missing-task cleanup keeps every task of the maintenance run which is still open", () => {
  const root = vault();
  const cfg = { vaultPath: root }, options = { mutationPolicy: confirmedObsidianPolicy({ baseDbPath: root, agentId: "main" }) };
  const dir = join(root, "plur1bus/records"), tasks = join(dir, "tasks");
  const complete = { plur1bus_type: "decision", plur1bus_id: "x", status: "open", risk: "low", scope: "dashboard_only", trustLevel: "unknown",
    origin: "generated", agentId: "main", createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const source = (name, fields) => writeFileSync(join(dir, "decisions", name + ".md"), formatFrontmatter({ ...complete, ...fields }, "# D"));
  source("anonymous", { plur1bus_id: "", status: "" });
  source("twice-1", { plur1bus_id: "twice", risk: "" });
  source("twice-2", { plur1bus_id: "twice" });
  source("short", { plur1bus_id: "Plan A", scope: "" });
  source("null", { plur1bus_id: "null-text", trustLevel: "" });
  source("gone", { plur1bus_id: "gone", origin: "" });
  const run = () => {
    const result = spawnSync(process.execPath, ["scripts/cleanup-vault-missing-tasks.mjs"], {
      encoding: "utf8", env: { ...process.env, PLUR1BUS_VAULTS: JSON.stringify([{ name: "t", path: join(root, "plur1bus") }]) },
    });
    assert.equal(result.status, 0, result.stderr);
    return readdirSync(tasks).sort();
  };
  runMaintenanceDeep(cfg, options);
  const open = readdirSync(tasks).sort();
  assert.equal(open.length, 6);
  assert.deepEqual(run(), open);
  source("short", { plur1bus_id: "Plan A" });
  source("null", { plur1bus_id: "null-text", trustLevel: "null" });
  source("anonymous", { plur1bus_id: "" });
  rmSync(join(dir, "decisions/gone.md"));
  const left = run();
  assert.equal(left.length, 2, left.join());
  assert.ok(left.some(name => name.startsWith("missing-plur1bus_id-path-")) && left.some(name => name.startsWith("missing-risk-path-")));
  // A task without any source stays unless it names the missing file itself.
  writeFileSync(join(tasks, "missing-status-other.md"), "task");
  assert.equal(run().length, 3);
});

test("N60-A-2 the missing-task cleanup finds the workspaces of the host config and names the ones it does not", () => {
  const home = vault(), state = join(home, ".openclaw"), own = join(home, "eva");
  mkdirSync(state, { recursive: true });
  const task = (workspace) => {
    const dir = join(workspace, "plur1bus/records/tasks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "missing-status-x.md"), formatFrontmatter({ plur1bus_type: "task", sourceRefs: ["records/decisions/gone.md"] }, "# T"));
    return join(dir, "missing-status-x.md");
  };
  const { OPENCLAW_HOME: _h, OPENCLAW_STATE_DIR: _s, OPENCLAW_CONFIG_PATH: _c, OPENCLAW_WORKSPACE_DIR: _w, OPENCLAW_PROFILE: _p, ...env } = process.env;
  const run = (vaults, config) => {
    writeFileSync(join(state, "openclaw.json"), typeof config === "string" ? config : JSON.stringify(config));
    return spawnSync(process.execPath, ["scripts/cleanup-vault-missing-tasks.mjs"], { encoding: "utf8", env: { ...env, HOME: home, USERPROFILE: home, PLUR1BUS_VAULTS: vaults } });
  };
  const config = { agents: { entries: { main: { default: true }, eva: { workspace: own }, erik: {}, lost: {} } } };
  const files = [task(join(state, "workspace")), task(own), task(join(state, "workspace-erik"))];
  const found = run("main,Eva,erik", config);
  assert.equal(found.status, 0, found.stdout + found.stderr);
  assert.deepEqual(files.map((file) => existsSync(file)), [false, false, false], found.stdout);

  const [file] = [task(own)];
  const missing = run("lost,eva", config);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /\[skip\] lost: path not found \(.*workspace-lost/);
  assert.equal(existsSync(file), false, "the others are still cleaned");
  const broken = run("main", "{ broken");
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /The workspaces are unknown: Cannot parse/);
  assert.equal(run("", config).status, 0);
});

for (const eol of ["\n", "\r\n"]) test("a stored bridge card keeps unknown fields and its line endings, eol=" + JSON.stringify(eol), async () => {
  const root = vault();
  mkdirSync(join(root, "memory/cards"), { recursive: true });
  const file = join(root, "memory/cards/a.md");
  const body = ["# Fakt", "", "Der Drucker steht im Flur.", ""].join(eol);
  const own = ['title: "007"', "tags: [a, b] # mine", "nested:", "  child: 1", "note: '[x]'", "# comment"];
  writeFileSync(file, ["---", "plur1bus_type: memory_card", "workspace_id: 007 # vault", "agent_id: '1e3'", "memory_id: ",
    "category: fact # kind", "importance: 0.7 # high", "scope: workspace", "source_kind: obsidian", "sync_status: draft", "custom.note: privat",
    "content_hash: " + stableContentHash(body), "validated: false", ...own, "---", ""].join(eol) + eol + body);
  const ws = { workspaceId: "007", agentId: "1e3", path: root, enabled: true, mode: "sync", syncStatus: "active" };
  confirmVaultPath(ws);
  const [scanned] = scanWorkspace(ws).files.filter(item => item.relPath === "memory/cards/a.md");
  assert.deepEqual(scanned.validation, { errors: [], warnings: [] });
  const stored = [];
  const result = await syncWorkspace(ws, {
    dryRun: false, applyApproved: true, approvedPaths: "all",
    mutationPolicy: confirmedObsidianPolicy({ baseDbPath: root, agentId: "1e3" }),
    memoryStore: async ({ payload }) => { stored.push(payload); return { details: { action: "stored", id: "true" } }; },
  });
  assert.equal(stored.length, 1, JSON.stringify(result.actions));
  assert.equal(stored[0].importance, 0.7);
  const text = readFileSync(file, "utf8");
  for (const line of [...own, "custom.note: privat"]) assert.ok(text.includes(line + eol), line);
  assert.equal(text.replaceAll("\r\n", "").includes(eol === "\n" ? "\r" : "\n"), false);
  assert.ok(text.endsWith("---" + eol + body));
  const { frontmatter } = parseFrontmatter(text, { card: true });
  assert.deepEqual([frontmatter.workspace_id, frontmatter.agent_id, frontmatter.memory_id, frontmatter.sync_status], ["007", "1e3", "true", "synced"]);
  assert.deepEqual(scanWorkspace(ws).files.find(item => item.relPath === "memory/cards/a.md").validation.errors, []);
});
