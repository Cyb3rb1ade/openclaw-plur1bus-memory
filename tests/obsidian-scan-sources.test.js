import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, sep } from "node:path";
import { createObsidianBridgeService, discoverObsidianWorkspaces, doctorObsidianBridge, stableContentHash } from "../lib/obsidian-bridge.js";
import { eveningReviewSummary, handleObsidianBridgeCommand, prepareReviewBundle, runEveningDeepReview, runMaintenanceLight, runVaultDoctor, runVaultDoctorAsync, writeCommandsMarkdown } from "../lib/obsidian-control-room.js";
import { generateConflictReport } from "../lib/obsidian/conflict-report.js";
import { generateBases } from "../lib/obsidian/bases-generator.js";
import { generateLinkSuggestions } from "../lib/obsidian/link-suggestions.js";
import { generateDashboards } from "../lib/obsidian/dashboard-generator.js";
import { applyKnowledgeHubGraphLinks } from "../lib/obsidian/knowledge-hub-graph.js";
import { analyzeImpact } from "../lib/obsidian/impact-analysis.js";
import { findUnresolvedGeneratedLinks } from "../lib/obsidian/link-hygiene.js";
import { runMaintenanceDeep } from "../lib/obsidian/maintenance-deep.js";
import { buildManagedBlock } from "../lib/obsidian/managed-blocks.js";
import { RECORD_COLLECTIONS } from "../lib/obsidian/record-schema.js";
import { generatedReceipt } from "../lib/obsidian/record-writer.js";
import { buildMemoryExplanation } from "../lib/obsidian/memory-explain-builder.js";
import { backfillMemoryNoteScope, writeMemoryNotes, writeMemoryNotesAsync } from "../lib/obsidian/memory-note-writer.js";
import { buildProjectHub } from "../lib/obsidian/project-hub-builder.js";
import { applySemanticLinkIndex, runSemanticLinkIndexBatch } from "../lib/obsidian/semantic-link-discoverer.js";
import { buildWeeklySynthesis } from "../lib/obsidian/weekly-synthesis.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { realPath } from "../lib/store-location.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = fs;
const STATE = ".adaptive-learning/obsidian-bridge";
const NOTE = "# Notiz\n\nEin Satz.\n";
const generated = (id, body) => buildManagedBlock({ id, body }) + "\n";
// A repeated field keeps an intact block from passing as an export of an older version.
const unproven = (id, body) => "---\ntarget: a\ntarget: b\n---\n" + generated(id, body);

// chmod does not stop root, so the file system error is injected. The code may
// name the file as given or without the links on the way to it.
let restore = () => {};
afterEach(() => restore());
function fail(target, code, methods = ["readdirSync", "statSync", "lstatSync", "readFileSync"]) {
  const reads = [];
  const targets = [target, realPath(target)];
  const hit = path => typeof path === "string" && targets.some(name => path === name || path.startsWith(name + sep));
  const error = path => Object.assign(new Error(`${code}: ${path}`), { code });
  const originals = [];
  const replace = (object, name, wrapped) => {
    originals.push([object, name, object[name]]);
    object[name] = wrapped(object[name]);
  };
  for (const name of methods) {
    replace(fs, name, original => (path, ...rest) => {
      if (hit(path)) throw error(path);
      reads.push([name, path]);
      return original(path, ...rest);
    });
    const twin = name.replace("Sync", "");
    replace(fs.promises, twin, original => async (path, ...rest) => {
      if (hit(path)) throw error(path);
      return original(path, ...rest);
    });
  }
  syncBuiltinESMExports();
  restore = () => {
    for (const [object, name, original] of originals) object[name] = original;
    syncBuiltinESMExports();
    restore = () => {};
  };
  return reads;
}

function fixture(bridge = {}, entry = {}) {
  const vault = makeTempDir("scan-sources-vault-"), baseDbPath = makeTempDir("scan-sources-db-");
  const write = (rel, text) => {
    mkdirSync(dirname(join(vault, rel)), { recursive: true });
    writeFileSync(join(vault, rel), text);
  };
  const config = {
    enabled: true, mode: "apply", dryRun: false, allowWrite: true, ...bridge,
    workspaces: [{ workspace_id: "team", agent_id: "main", path: vault, ...entry }],
  };
  const mutationPolicy = (command, options) => parseObsidianCommandPlan(command, {
    ...options, memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:team", workspaceId: "workspace:v1:team" },
    baseDbPath, mode: "apply", dryRun: false, allowWrite: true, vaultConfirmed: true,
  }).mutationPolicy;
  const service = cfg => createObsidianBridgeService(cfg, {
    baseDbPath, logger: { info() {}, warn() {}, debug() {} },
    loadLanceDbRecords: async () => [1, 2].map(i => ({
      id: "00000000-0000-4000-8000-00000000000" + i, text: "Erinnerung " + i, category: "fact", scope: "agent-private",
      agentId: "main", storedBy: "main", createdAt: 1700000000000 + i,
    })),
    mutationPolicyForWorkspace: (_workspace, { dashboardService } = {}) => mutationPolicy(["dashboards", "build"], { dashboardService }),
  });
  const queued = [];
  const options = { agentId: "main", workspaceKey: "workspace:v1:team" };
  return {
    vault, config, write, options, mutationPolicy,
    dashboards: (cfg = config) => service(cfg).rebuildDashboards(),
    sync: async (cfg = config) => {
      const [result] = await service(cfg).syncOnce({ queueOnly: true });
      queued.push(...result.actions.filter(a => a.action === "obsidian_candidate_queued").map(a => a.path));
      return result;
    },
    prepare: (cfg = config) => prepareReviewBundle(cfg, { ...options, mutationPolicy: mutationPolicy(["review", "prepare"]) }),
    doctor: async (cfg = config) => (await doctorObsidianBridge(cfg)).reports[0].issues,
    candidates: () => queued.toSorted(),
    state: () => JSON.parse(readFileSync(join(vault, STATE, "state.json"), "utf8")),
  };
}

const deletions = result => result.actions.filter(a => a.action === "approval_required_tombstone").map(a => a.path);
const orphans = issues => issues.filter(i => i.code === "db_orphan").map(i => i.path);

test("N56-G-1 workspace globs win over the bridge-wide lists", async () => {
  const f = fixture({ ignoreGlobs: ["Alt/**"] }, { ignoreGlobs: ["Privat/**"], includeGlobs: ["Notizen/**/*.md", "Privat/**/*.md", "Alt/**/*.md"] });
  for (const rel of ["Notizen/a.md", "Privat/b.md", "Alt/c.md", "sonst.md"]) f.write(rel, NOTE);
  await f.sync();
  assert.deepEqual(f.candidates(), ["Alt/c.md", "Notizen/a.md"]);
});

test("N59-G-3 a glob may start inside a file or folder name", async () => {
  const f = fixture({ includeGlobs: ["memory/daily/2026-*.md", "Projekt*/plan.md"] });
  for (const rel of ["memory/daily/2026-12-23.md", "memory/daily/2025-01-01.md", "Projekt A/plan.md", "sonst.md"]) f.write(rel, NOTE);
  await f.sync();
  assert.deepEqual(f.candidates(), ["Projekt A/plan.md", "memory/daily/2026-12-23.md"]);
});

test("N56-G-1 a workspace without globs or with an empty list keeps the bridge-wide ones", async () => {
  for (const entry of [{}, { ignoreGlobs: [], includeGlobs: [] }]) {
    const f = fixture({ ignoreGlobs: ["Privat/**"] }, entry);
    for (const rel of ["a.md", "Privat/b.md"]) f.write(rel, NOTE);
    await f.sync();
    assert.deepEqual(f.candidates(), ["a.md"], JSON.stringify(entry));
  }
  const [workspace] = discoverObsidianWorkspaces(fixture({}, { ignoreGlobs: [] }).config);
  assert.ok(workspace.ignoreGlobs.includes(".git/**"));
});

test("N56-G-1 own ignore globs do not turn the bridge's state directory into a source", async () => {
  for (const args of [[{}, { ignoreGlobs: ["Privat/**"] }], [{ ignoreGlobs: ["Privat/**"] }]]) {
    const f = fixture(...args);
    f.write("a.md", NOTE);
    f.write(".adaptive-learning/obsidian-bridge/backups/a.md", NOTE);
    await f.sync();
    assert.deepEqual(f.candidates(), ["a.md"]);
  }
});

test("N56-G-1 tombstoneOnDelete applies per workspace, in both directions", async () => {
  for (const [bridge, entry, expected] of [[true, false, []], [false, true, ["a.md"]], [false, undefined, []]]) {
    const f = fixture({ tombstoneOnDelete: bridge }, entry === undefined ? {} : { tombstoneOnDelete: entry });
    f.write("a.md", NOTE);
    f.write("b.md", NOTE);
    await f.sync();
    rmSync(join(f.vault, "a.md"));
    assert.deepEqual(deletions(await f.sync()), expected, `${bridge}/${entry}`);
  }
});

test("N56-G-1 a recorded file that a glob now excludes is not a deletion", async () => {
  for (const level of ["bridge", "workspace"]) {
    const f = fixture();
    for (const rel of ["a.md", "Privat/b.md", "Privat/weg.md"]) f.write(rel, NOTE);
    await f.sync();
    rmSync(join(f.vault, "Privat/weg.md"));
    (level === "bridge" ? f.config : f.config.workspaces[0]).ignoreGlobs = ["Privat/**"];
    assert.deepEqual(deletions(await f.sync()), ["Privat/weg.md"], level);
    assert.deepEqual(orphans(await f.doctor()), ["Privat/weg.md"], level);
  }
});

test("N56-G-1 an ignored approval switch of a workspace is named without blocking the review", () => {
  const codes = entry => {
    const f = fixture({}, entry);
    const report = runMaintenanceLight(f.config, f.options);
    return [report.ok, report.findings.filter(i => i.code === "unsafe_approval_config").map(i => i.severity)];
  };
  assert.deepEqual(codes({ requireUserApproval: false }), [true, ["warning"]]);
  assert.deepEqual(codes({ requireUserApproval: true }), [true, []]);
  assert.deepEqual(codes({}), [true, []]);
});

for (const [from, to] of [["Review", "plur1bus"], ["Review", "Akten"], [".", "Akten"], ["memory", "Akten"], ["decisions", "Akten"]]) {
  test(`N56-G-2 output left in the former root ${from} is no source below ${to}`, async () => {
    const f = fixture({ reviewRoot: from });
    f.write("note.md", NOTE);
    await f.prepare();
    await f.dashboards();
    // The state of an older release can already list one of these files.
    await f.sync();
    const statePath = join(f.vault, STATE, "state.json"), state = f.state();
    const own = join(from, "commands.md");
    assert.ok(existsSync(join(f.vault, own)));
    state.files[own] = { kind: "note", contentHash: "old", mtimeMs: 1, size: 1, syncStatus: "candidate_queued" };
    writeFileSync(statePath, JSON.stringify(state));
    f.config.reviewRoot = to;
    await f.dashboards();
    const result = await f.sync();
    assert.deepEqual(f.candidates(), ["note.md"]);
    assert.deepEqual(deletions(result), []);
    assert.deepEqual(orphans(await f.doctor()), []);
  });
}

test("N56-G-2 rotated reports below a shared root are no sources", async () => {
  for (const reviewRoot of [".", "memory"]) {
    const f = fixture({ reviewRoot });
    f.write("note.md", NOTE);
    const { bundle } = await f.prepare(), name = `review-bundles/${bundle.bundleId}.md`;
    f.write(join(reviewRoot, "stale", name), readFileSync(join(f.vault, reviewRoot, name), "utf8"));
    await f.sync();
    assert.deepEqual(f.candidates(), ["note.md"], reviewRoot);
  }
});

test("N56-G-2 personal notes, cards and decisions stay sources", async () => {
  const f = fixture({ reviewRoot: "Review" });
  await f.prepare();
  await f.dashboards();
  const dashboard = readFileSync(join(f.vault, "Review/dashboards/tasks.md"), "utf8");
  const block = dashboard.slice(dashboard.indexOf("<!-- plur1bus:managed:start"));
  f.config.reviewRoot = "Akten";
  f.write("zitat.md", `# Meine Notiz\n\nSo sieht der Block aus:\n\n${block}\n`);
  f.write("angehaengt.md", `${block}\n\nMein eigener Absatz.\n`);
  f.write("README.md", "# Mein Vault\n\nPersönlicher Text zu PLUR1BUS.\n");
  f.write("decisions/umzug.md", "# Umzug\n\nWir ziehen um.\n");
  f.write("decisions/alt.md", "---\nmemory_id: 00000000-0000-4000-8000-000000000003\nscope: workspace\n---\n\nWir bleiben.\n");
  f.write("memory/cards/a.md", "---\nplur1bus_type: memory_card\nmemory_id: 00000000-0000-4000-8000-000000000001\nscope: workspace\n---\n\nKarte.\n");
  f.write("memory/cards/b.md", "---\nplur1bus_type: memory\nmemory_id: 00000000-0000-4000-8000-000000000002\nscope: workspace\n---\n\nKarte.\n");
  const { scan } = await f.sync();
  assert.deepEqual(scan.files.map(file => file.relPath).sort(),
    ["README.md", "angehaengt.md", "decisions/alt.md", "decisions/umzug.md", "memory/cards/a.md", "memory/cards/b.md", "zitat.md"]);
});

test("N56-G-2 unchanged output is not read again, and an own text in it is noticed", async () => {
  const f = fixture({ reviewRoot: "Review" });
  await f.prepare();
  await f.dashboards();
  f.config.reviewRoot = "Akten";
  await f.sync();
  const rel = "Review/dashboards/tasks.md", file = join(f.vault, rel);
  assert.ok(f.state().generated[rel]);
  assert.equal(f.state().files[rel], undefined);
  const reads = fail(join(f.vault, "none"), "EIO");
  await f.sync();
  restore();
  assert.deepEqual(reads.filter(([name, path]) => name === "readFileSync" && realPath(String(path)).startsWith(realPath(join(f.vault, "Review")))), []);
  const text = readFileSync(file, "utf8");
  writeFileSync(file, `Mein eigener Absatz.\n\n${text.slice(text.indexOf("<!-- plur1bus:managed:start"))}`);
  await f.sync();
  assert.deepEqual(f.candidates(), [rel]);
  assert.equal(f.state().generated[rel], undefined);
});

for (const code of ["EACCES", "ENOENT", "EIO"]) {
  test(`N56-G-3 the bridge skips and counts a folder and a file that fail with ${code}`, async () => {
    for (const target of ["Ordner", "Ordner/tief/b.md"]) {
      const f = fixture();
      for (const rel of ["a.md", "Ordner/tief/b.md", "weg.md"]) f.write(rel, NOTE);
      await f.sync();
      rmSync(join(f.vault, "weg.md"));
      f.write("neu.md", NOTE);
      fail(join(f.vault, target), code);
      const result = await f.sync();
      const issues = await f.doctor();
      restore();
      assert.deepEqual(deletions(result), ["weg.md"], target);
      assert.deepEqual(result.issues.filter(i => i.code === "unreadable_skipped").map(i => i.count), [1], target);
      assert.deepEqual(orphans(issues), ["weg.md"], target);
      assert.ok(f.candidates().includes("neu.md"));
      assert.deepEqual(deletions(await f.sync()), ["weg.md"], "nothing is lost once the folder is readable again");
    }
  });
}

test("N56-G-3 a file that cannot be read is no deletion and keeps its own message", async () => {
  const f = fixture();
  for (const rel of ["a.md", "b.md"]) f.write(rel, NOTE);
  await f.sync();
  f.write("b.md", NOTE + "Mehr.\n");
  fail(join(f.vault, "b.md"), "EACCES", ["readFileSync"]);
  const result = await f.sync();
  assert.deepEqual(deletions(result), []);
  assert.deepEqual(result.issues.filter(i => i.code === "read_failed").map(i => i.path), ["b.md"]);
});

test("N56-G-3 a recorded file that grew beyond the size limit is no deletion", async () => {
  const f = fixture();
  f.write("a.md", NOTE);
  await f.sync();
  f.write("a.md", NOTE + "x".repeat(300_000));
  const result = await f.sync();
  assert.deepEqual(deletions(result), []);
  assert.ok(result.issues.some(i => i.code === "file_too_large"));
});

test("N56-G-3 an unreadable vault root still fails", async () => {
  const f = fixture();
  f.write("a.md", NOTE);
  await f.sync();
  fail(f.vault, "EACCES", ["readdirSync"]);
  await assert.rejects(f.sync(), { code: "EACCES" });
  await assert.rejects(f.prepare(), { code: "EACCES" });
});

test("N56-G-3 the morning review skips and counts unreadable folders and files", async () => {
  for (const [target, methods] of [["Ordner", ["readdirSync"]], ["Ordner/b.md", ["statSync"]], ["Ordner/b.md", ["readFileSync"]]]) {
    const f = fixture();
    for (const rel of ["a.md", "Ordner/b.md"]) f.write(rel, NOTE);
    fail(join(f.vault, target), "EACCES", methods);
    const review = await f.prepare();
    restore();
    assert.equal(review.ok, true);
    assert.deepEqual(review.items.map(item => item.sourceRefs[0]), ["a.md"], target);
    assert.deepEqual(review.maintenance.findings.filter(i => i.code === "unreadable_skipped").map(i => [i.severity, i.skipped]), [["info", 1]], target);
    assert.deepEqual(review.hygieneItems.filter(item => item.evidence.includes("unreadable_skipped")), []);
  }
});

test("N56-G-3 light maintenance and the vault doctor skip and count below the review root", async () => {
  const f = fixture({ reviewRoot: "Review" });
  await f.prepare();
  await f.dashboards();
  const folder = join(f.vault, "Review/dashboards");
  for (const [target, methods] of [[folder, ["readdirSync"]], [join(folder, "tasks.md"), ["statSync"]], [join(folder, "tasks.md"), ["readFileSync"]]]) {
    fail(target, "EACCES", methods);
    const light = runMaintenanceLight(f.config, f.options);
    const doctor = runVaultDoctor(f.config, f.options);
    restore();
    for (const findings of [light.findings, doctor.hygieneSuggestions]) {
      assert.deepEqual(findings.filter(i => i.code === "unreadable_skipped").map(i => [i.skipped, i.path]), [[1, "Review"]]);
    }
  }
});

test("N56-G-3 link hygiene survives an unreadable folder and claims only what it can prove", () => {
  const f = fixture();
  f.write("Ordner/ziel.md", NOTE);
  f.write("plur1bus/records/tasks/a.md", "x\n");
  const config = { ...f.config, vaultPath: f.vault };
  const recordIndex = { identified: [{ id: "a1", path: "records/tasks/a.md",
    body: "[[ziel]] [[fehlt]] [[../../../Ordner/ziel]] [[./fehlt]]\n" }], physical: [], sources: new Map() };
  const reasons = () => findUnresolvedGeneratedLinks(config, { recordIndex }).map(item => item.reason);
  assert.deepEqual(reasons(), ["Unresolved link: fehlt, ./fehlt"]);
  fail(join(f.vault, "Ordner"), "EACCES", ["readdirSync"]);
  assert.deepEqual(reasons(), ["Unresolved link: ./fehlt"]);
});

const mirror = i => `00000000-0000-4000-8000-00000000000${i}`;
const record = (type, id, extra = "") => `---\nplur1bus_id: ${id}\nplur1bus_type: ${type}\nstatus: pending\nscope: dashboard_only\nrisk: low\nagentId: main\n`
  + `createdAt: 2026-12-01T00:00:00.000Z\nupdatedAt: 2026-12-01T00:00:00.000Z\n${extra}---\n\n# ${id}\n\nEin Satz zu ${id}.\n`;
function outputs(options) {
  const f = fixture({}, options);
  const review = join(f.vault, "plur1bus");
  return { ...f, review, config: { ...f.config, vaultPath: f.vault, reviewRoot: "plur1bus" },
    own: (rel, text) => f.write(join("plur1bus", rel), text),
    read: rel => readFileSync(join(review, rel), "utf8"),
    names: rel => readdirSync(join(review, rel)).sort() };
}

test("N56-G-8 the bridge keeps an unreadable mirror and record, the links to them and everything else running", async () => {
  for (const methods of [["readFileSync"], ["readdirSync"]]) {
    const f = outputs();
    await f.dashboards();
    f.own("records/decisions/d1.md", record("decision", "d1", "memoryIds:\n  - k1\n"));
    f.own("records/memory-candidates/k1.md", record("memory_candidate", "k1", `memoryIds:\n  - ${mirror(1)}\n`));
    await f.dashboards();
    const linked = f.read("records/memory-candidates/k1.md"), mirrors = f.names("memories");
    assert.match(linked, new RegExp(`plur1bus/memories/${mirror(1)}\\|`));
    assert.match(linked, /plur1bus\/records\/decisions\/d1\|/);
    for (const [file, folder] of [[`memories/${mirror(1)}.md`, "memories"], ["records/decisions/d1.md", "records/decisions"]]) {
      const target = methods[0] === "readdirSync" ? folder : file, before = f.read(file);
      fail(join(f.review, target), "EACCES", methods);
      const result = await f.dashboards();
      restore();
      assert.equal(result.unreadable, 1, target);
      assert.equal(f.read(file), before, target);
      assert.deepEqual(f.names("memories"), mirrors, target);
      assert.equal(f.read("records/memory-candidates/k1.md"), linked, target);
      const board = f.read("dashboards/memory-candidates.md");
      assert.match(board, /k1/);
      assert.doesNotMatch(board, /Unreadable/, "only the collection with the gap names it");
    }
    const clean = await f.dashboards();
    assert.equal(clean.unreadable, undefined);
    assert.equal(f.read("records/memory-candidates/k1.md"), linked);
  }
});

test("N56-G-8 an unreadable mirror is left alone and counted by both writers", async () => {
  const f = outputs();
  const mutationPolicy = f.mutationPolicy(["dashboards", "build"]);
  const rows = [1, 2].map(i => ({ id: mirror(i), text: "Erinnerung " + i, category: "fact", scope: "agent-private", createdAt: i }));
  writeMemoryNotes(f.config, rows, { mutationPolicy });
  const before = f.read(`memories/${mirror(1)}.md`);
  for (const write of [writeMemoryNotes, writeMemoryNotesAsync]) {
    fail(join(f.review, `memories/${mirror(1)}.md`), "EIO", ["readFileSync"]);
    const result = await write(f.config, rows.map(row => ({ ...row, text: row.text + write.name })), { mutationPolicy });
    restore();
    assert.deepEqual(result, { written: 1, skipped: 0, errors: 1, unreadable: 1 }, write.name);
  }
  assert.equal(f.read(`memories/${mirror(1)}.md`), before);
  fail(join(f.review, "memories"), "EACCES", ["readdirSync"]);
  const backfill = backfillMemoryNoteScope(f.config, { agentId: "main", workspaceKey: "team" });
  assert.deepEqual([backfill.updated, backfill.errors], [0, 1]);
});

test("N57-G-2 a mirror path without rights counts as unreadable, a blocked path stays an error", async () => {
  const f = outputs();
  const mutationPolicy = f.mutationPolicy(["dashboards", "build"]);
  const row = { id: mirror(1), text: "Erinnerung 1", category: "fact", scope: "agent-private", createdAt: 1 };
  writeMemoryNotes(f.config, [row], { mutationPolicy });
  const file = join(f.review, `memories/${mirror(1)}.md`), before = readFileSync(file, "utf8");
  const warnings = [];
  const logger = { warn: message => warnings.push(message) };
  const later = { ...row, text: "Neuer Text" };
  for (const write of [writeMemoryNotes, writeMemoryNotesAsync]) {
    for (const target of [file, join(f.review, "memories")]) {
      for (const [code, unreadable] of [["EACCES", 1], ["EPERM", 1], ["EIO", 1], ["ELOOP", undefined], ["ENAMETOOLONG", undefined]]) {
        const label = `${write.name} ${code} ${target === file ? "file" : "folder"}`;
        warnings.length = 0;
        fail(target, code, ["realpathSync"]);
        const result = await write(f.config, [later], { mutationPolicy, logger });
        restore();
        assert.deepEqual(result, { written: 0, skipped: 0, errors: 1, ...(unreadable ? { unreadable } : {}) }, label);
        assert.equal(warnings.length, 1, label);
        assert.equal(warnings[0].includes("unreadable"), Boolean(unreadable), label);
      }
    }
  }
  assert.equal(readFileSync(file, "utf8"), before);

  // A real symlink is never followed, whether or not its target can be read.
  const outside = join(makeTempDir("scan-sources-outside-"), "fremd.md");
  writeFileSync(outside, "Fremde Datei\n");
  rmSync(file);
  fs.symlinkSync(outside, file);
  for (const write of [writeMemoryNotes, writeMemoryNotesAsync]) {
    warnings.length = 0;
    assert.deepEqual(await write(f.config, [later], { mutationPolicy, logger }), { written: 0, skipped: 0, errors: 1 }, write.name);
    assert.match(warnings[0], /symlink blocked/);
  }
  assert.equal(readFileSync(outside, "utf8"), "Fremde Datei\n");
});

test("N57-G-1 the mirror writers name conflicts apart from failed writes", async () => {
  const f = outputs();
  const mutationPolicy = f.mutationPolicy(["dashboards", "build"]);
  const row = i => ({ id: mirror(i), text: "Erinnerung " + i, category: "fact", scope: "agent-private", createdAt: i });
  f.own(`memories/${mirror(1)}.md`, "# Eigene Notiz\n");
  mkdirSync(join(f.review, `memories/${mirror(2)}.md`));
  for (const write of [writeMemoryNotes, writeMemoryNotesAsync]) {
    assert.deepEqual(await write(f.config, [row(1), row(2)], { mutationPolicy }),
      { written: 0, skipped: 0, errors: 2, conflictIds: [mirror(1), mirror(2)] }, write.name);
  }
});

test("N57-G-1 the vault doctor lists exactly the generated files the next export refuses, and writes nothing", async () => {
  const f = outputs();
  const config = { ...f.config, optionalIntegrations: { bases: true } };
  const now = "2026-12-22T10:00:00.000Z", options = { ...f.options, now, records: [] };
  const mutationPolicy = f.mutationPolicy(["dashboards", "build"]);
  const refused = () => [
    ...(writeCommandsMarkdown(config, { mutationPolicy }).written ? [] : ["commands.md"]),
    ...generateDashboards(config, { ...options, mutationPolicy }).conflicts,
    ...generateBases(config, { mutationPolicy }).failedPaths,
    ...generateLinkSuggestions(config, { ...options, mutationPolicy }).failedPaths,
    ...buildWeeklySynthesis(config, { ...options, mutationPolicy }).failedPaths,
    ...buildProjectHub(config, "Alpha", { ...options, mutationPolicy }).conflicts,
  ].sort();
  const tree = () => [f.vault, mutationPolicy.baseDbPath].flatMap(root => readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort().map(path => [path, readFileSync(path, "utf8")]));
  const doctor = () => {
    const before = tree();
    const report = runVaultDoctor(config, { ...options, mutationPolicy: f.mutationPolicy(["doctor"]) });
    assert.deepEqual(tree(), before, "read-only");
    return { ok: report.ok, groups: report.warnings.filter(entry => entry.code === "unverified_generated_files") };
  };
  const listed = groups => groups.flatMap(group => group.files).sort();

  await f.dashboards();
  assert.deepEqual(refused(), []);
  const clean = doctor();
  assert.deepEqual(clean.groups, []);

  // A block edited by hand conflicts, text around it does not.
  f.own("dashboards/tasks.md", f.read("dashboards/tasks.md").replace("# Tasks", "# Meine Tasks"));
  f.own("dashboards/agents.md", f.read("dashboards/agents.md") + "\nEigene Zeile\n");
  f.own("dashboards/bases/task-suggestions.base", "eigene Base\n");
  f.own("project-hubs/Alpha/tasks.md", f.read("project-hubs/Alpha/tasks.md").replace("## Tasks", "## Meine"));
  const changed = doctor().groups;
  assert.deepEqual(changed.map(({ reason, files, command }) => [reason, files, command]), [
    ["content_changed", ["dashboards/tasks.md"], undefined],
    ["content_changed", ["dashboards/bases/task-suggestions.base"], "/plur1bus obsidian bases build"],
    ["content_changed", ["project-hubs/Alpha/tasks.md"], "/plur1bus obsidian project-hub <topic> --refresh"],
  ]);
  assert.deepEqual(refused(), listed(changed));

  // 7.29.3 kept no receipts.
  rmSync(join(mutationPolicy.baseDbPath, ".plur1bus-authority", "generated"), { recursive: true });
  const { ok, groups } = doctor();
  assert.equal(ok, false, "the edited block is a finding of its own");
  assert.ok(groups.every(({ severity, reason, count, files }) => severity === "warning" && reason === "receipt_missing" && count === files.length));
  // Unedited Markdown exports are taken over. What carries no checksum of its own stays listed.
  assert.deepEqual(listed(groups), refused());
  assert.deepEqual(listed(groups).filter(file => !file.startsWith("dashboards/bases/")),
    ["commands.md", "dashboards/tasks.md", "link-suggestions.jsonl", "project-hubs/Alpha/tasks.md"]);

  fs.renameSync(f.review, join(f.vault, "alt"));
  await f.dashboards();
  assert.deepEqual(refused(), []);
  assert.deepEqual(doctor(), clean);

  // Missing receipts alone do not make the vault unhealthy.
  rmSync(join(mutationPolicy.baseDbPath, ".plur1bus-authority", "generated"), { recursive: true });
  assert.equal(doctor().ok, clean.ok);
  assert.equal(clean.ok, true);
});

// The chat command, for an owner in a private chat.
const chat = (f, command, records = []) => handleObsidianBridgeCommand(command.split(" "), {
  config: f.config, records, baseDbPath: f.mutationPolicy(["doctor"]).baseDbPath, vaultConfirmed: true, workspaceDir: f.vault,
  memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:team", workspaceId: "workspace:v1:team",
    userId: "owner", chatId: "private", chatKind: "private", conversationPrincipal: "conversation:v1:private" },
  commandCtx: { agentId: "main", userId: "owner", senderId: "owner", chatId: "private", chatType: "private", chatKind: "private" },
  pluginConfig: { security: { allowedUserIds: ["owner"], allowedChatIds: ["private"] } },
});
const refusedGroups = report => report.warnings.filter(entry => entry.code === "unverified_generated_files");
const dropReceipts = f => rmSync(join(f.mutationPolicy(["doctor"]).baseDbPath, ".plur1bus-authority", "generated"), { recursive: true, force: true });

test("N58-G-1 many newer mirrors hide no refused file, old bundle or damaged block from the doctor", async () => {
  const f = outputs();
  const records = 260;
  for (let i = 0; i < records; i++) f.own(`records/memory-candidates/c${i}.md`, unproven(`record-c${i}`, "x"));
  f.own("project-hubs/Alpha/index.md", unproven("project-hub-Alpha-index", "x"));
  f.own("project-hubs/Beta.md", unproven("project-hub", "x"));
  // Over the size limit for a note, like the timeline of a large project.
  f.own("project-hubs/Alpha/timeline.md", unproven("project-hub-Alpha-timeline", "y".repeat(300 * 1024)));
  f.own("memory-explanations/m1.md", unproven("memory-explanation", "x"));
  f.own("conflicts/structure-2026-01-01.md", generated("conflict-report-structure", "x").replace("\nx\n", "\nz\n"));
  f.own("review-bundles/rb-2026-01-01-0800.md",
    "---\ntype: plur1bus-review-bundle\nbundleId: rb-2026-01-01-0800\nstatus: pending_user_review\ncreatedAt: 2026-01-01T08:00:00.000Z\n---\n");
  for (const { parentPath, name } of readdirSync(f.review, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())) {
    fs.utimesSync(join(parentPath, name), 1, 1);
  }
  for (let i = 0; i < 210; i++) f.own(`memories/m${i}.md`, generated("graph-links", "x"));

  const policy = f.mutationPolicy(["doctor"]);
  const now = "2026-12-22T10:00:00.000Z";
  const full = runVaultDoctor(f.config, { ...f.options, now, mutationPolicy: policy });
  assert.deepEqual(await runVaultDoctorAsync(f.config, { ...f.options, now, mutationPolicy: policy }), full);
  const summary = groups => groups.map(({ reason, count, command }) => [reason, count, command]);
  const expected = [
    ["receipt_missing", 1, "/plur1bus obsidian project-hub <topic>"],
    ["receipt_missing", 2, "/plur1bus obsidian project-hub <topic> --refresh"],
    ["receipt_missing", 1, "/plur1bus obsidian memory explain <id>"],
    ["receipt_missing", records, "/plur1bus obsidian records rebuild"],
  ];
  const byCommand = list => list.sort((a, b) => a[2].localeCompare(b[2]));
  assert.deepEqual(byCommand(summary(refusedGroups(full))), byCommand(expected));
  assert.ok(refusedGroups(full).every(({ count, files }) => files.length === count));
  assert.deepEqual(full.reviewBundleQueue.map(entry => entry.path), ["review-bundles/rb-2026-01-01-0800.md"]);
  assert.ok(full.warnings.some(entry => entry.code === "stale_pending_bundle"));
  assert.deepEqual(full.criticalFindings.filter(entry => entry.code === "managed_block_hash_mismatch").map(entry => entry.path),
    ["conflicts/structure-2026-01-01.md"]);
  // The mirrors themselves keep the limit.
  assert.equal(full.managedBlockStatus.filter(entry => entry.path.startsWith("memories/")).length, 200);
  assert.equal(full.managedBlockStatus.length, 200 + records + 5);

  const reply = await chat(f, "doctor");
  assert.ok(reply.text.length <= 12_000);
  const shown = JSON.parse(reply.text);
  assert.deepEqual(byCommand(summary(refusedGroups(shown))), byCommand(expected));
  for (const { count, files, filesOmitted = 0 } of refusedGroups(shown)) assert.equal(files.length + filesOmitted, count);
  assert.ok(refusedGroups(shown).some(entry => entry.filesOmitted > 0));
  assert.ok(refusedGroups(shown)[0].message);
  assert.equal(shown.ok, false);
  assert.equal(shown.readOnly, true);
});

test("N58-G-2 the command given for a refused file creates it again, for every folder", async () => {
  const f = outputs();
  const old = { createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const base = { agentId: "main", risk: "low", scope: "agent_private", status: "active", ...old };
  const records = [
    ...["memory_candidate", "source", "decision", "project", "agent", "review_item"].map((type, i) => (
      { ...base, type, id: "n" + i, summary: "Alpha Satz " + (i + 1) * 7919 })),
    { ...base, type: "source", id: "a1", target: "T1", summary: "Der Server steht in Bremen am Hafen" },
    { ...base, type: "source", id: "a2", target: "T1", status: "superseded", summary: "Der Server steht in Bremen am Hafen" },
    { ...base, type: "source", id: "s1", target: "T2", summary: "Kurz privat notiert", scope: "agent_private" },
    { ...base, type: "source", id: "s2", target: "T2", summary: "Weltweit sichtbar gemacht", scope: "global_user" },
    { ...base, type: "source", id: "w1", summary: "Behauptung ohne Beleg", trustLevel: "assistant_claim", scope: "global_user" },
    { ...base, type: "source", id: "u1", summary: "Alte Entscheidung gilt weiter", staleAfter: "2026-02-01T00:00:00.000Z" },
    { ...base, type: "memory_candidate", id: "p1", status: "pending", summary: "Wartet seit langem auf Freigabe" },
  ];
  // Physical records with a missing field, a dead link and a repeated ID.
  f.own("records/decisions/d1.md", record("decision", "d1").replace("risk: low\n", "") + "\n[[fehlt]]\n");
  f.own("records/projects/doppelt.md", record("project", "doppelt"));
  f.own("records/decisions/doppelt.md", record("decision", "doppelt"));
  const runs = ["records rebuild", "conflicts build", "maintenance deep", "duplicates scan", "semantic-conflicts build",
    "provenance build", "impact analyze all", "project-hub Alpha", "project-hub Alpha --refresh", "memory explain n0"];
  for (const command of runs) await chat(f, command, records);
  const report = () => runVaultDoctor(f.config, { ...f.options, mutationPolicy: f.mutationPolicy(["doctor"]) });
  assert.deepEqual(refusedGroups(report()), []);
  dropReceipts(f);
  const groups = refusedGroups(report()).filter(group => group.files.every(file => /^(?:records|project-hubs|memory-explanations)\//.test(file)));
  assert.deepEqual([...new Set(groups.flatMap(group => group.files).filter(file => file.startsWith("records/")).map(file => file.split("/")[1]))].sort(),
    [...RECORD_COLLECTIONS].sort());
  for (const start of ["records/conflicts/duplicate-record-", "records/stale-decisions/stale-pending-"]) {
    const inFolder = groups.flatMap(group => group.files).filter(file => file.startsWith(start.slice(0, start.lastIndexOf("/"))));
    assert.ok(inFolder.some(file => file.startsWith(start)) && inFolder.some(file => !file.startsWith(start)), start);
  }
  // Files that no command wrote stay where they are: they are the user's.
  const ours = groups.map(group => ({ ...group, files: group.files.filter(file => !/\/(?:d1|doppelt)\.md$/.test(file)) }));
  for (const { command, files } of ours) {
    for (const file of files) rmSync(join(f.review, file));
    await chat(f, command.replace("/plur1bus obsidian ", "").replace("<topic>", "Alpha").replace("<id>", "n0"), records);
    assert.deepEqual(files.filter(file => !existsSync(join(f.review, file))), [], command);
  }
});

test("N58-G-1 the doctor's chat reply keeps every group in the worst case", async () => {
  const f = outputs();
  const { mutationPolicy } = f, policy = mutationPolicy(["dashboards", "build"]);
  f.config.optionalIntegrations = { bases: true };
  const folders = [...RECORD_COLLECTIONS.map(name => `records/${name}/`), "project-hubs/Alpha/", "project-hubs/", "memory-explanations/"];
  const id = folder => folder.startsWith("records/") ? "record-x" : folder.startsWith("project") ? "project-hub" : "memory-explanation";
  for (const folder of folders) for (let i = 0; i < 40; i++) {
    const file = folder + `${"n".repeat(100)}-${i}.md`;
    f.own(file, unproven(id(folder), "x").replace("\nx\n", i % 2 ? "\nx\n" : "\nedited\n") + "[[fehlt]] PLUR1BUS\n");
    if (i % 2 === 0) generatedReceipt(policy, join(fs.realpathSync(f.review), file)).save("x");
  }
  await f.dashboards();
  generateLinkSuggestions(f.config, { ...f.options, records: [], mutationPolicy: policy });
  buildWeeklySynthesis(f.config, { ...f.options, records: [], mutationPolicy: policy });
  generateBases(f.config, { mutationPolicy: policy });
  for (const file of ["dashboards/tasks.md", "weekly/index.md", "dashboards/bases/task-suggestions.base", "link-suggestions.md"]) f.own(file, "eigener Text\n");
  const full = runVaultDoctor(f.config, { ...f.options, mutationPolicy: mutationPolicy(["doctor"]) });
  const reply = await chat(f, "doctor");
  assert.ok(reply.text.length <= 12_000, String(reply.text.length));
  const shown = JSON.parse(reply.text);
  const key = ({ reason, command, count }) => [reason, command, count];
  assert.ok(refusedGroups(full).length >= 24, String(refusedGroups(full).length));
  assert.deepEqual(refusedGroups(shown).map(key), refusedGroups(full).map(key));
  assert.ok(refusedGroups(shown).every(({ files, filesOmitted = 0, count }) => files.length + filesOmitted === count));
  assert.ok(shown.omitted.managedBlockStatus > 0);
  assert.equal(shown.readOnly, true);
});

test("N56-G-8 the evening review runs to the end, counts the gap and claims nothing about it", () => {
  for (const [target, methods] of [["records/decisions/d1.md", ["readFileSync"]], ["records/decisions", ["readdirSync"]], ["records/tasks", ["readdirSync"]], ["conflicts", ["readdirSync"]]]) {
    const f = outputs();
    f.own("conflicts/structure-2026-01-01.md", "x\n");
    f.own("records/decisions/d1.md", record("decision", "d1").replace("risk: low\n", ""));
    f.own("records/decisions/d2.md", record("decision", "d2") + "\n[[plur1bus/records/decisions/d1]] [[d1]] [[fehlt]]\n");
    const run = () => runEveningDeepReview(f.config, { ...f.options, mutationPolicy: f.mutationPolicy(["evening-review"]) });
    const first = run();
    assert.equal(first.ok, true);
    const tasks = f.names("records/tasks"), impact = f.names("records/impact-analysis");
    assert.ok(tasks.some(name => name.startsWith("missing-risk-")));
    fail(join(f.review, target), "EACCES", methods);
    const result = run();
    restore();
    assert.equal(result.ok, true, target);
    assert.equal(result.maintenance.cleanedUp, 0);
    assert.deepEqual(f.names("records/tasks"), tasks, target);
    assert.deepEqual(f.names("records/impact-analysis"), impact, target);
    assert.deepEqual(result.blockedOrWarningItems.filter(i => i.code === "unreadable_skipped").map(i => i.skipped), [1], target);
    assert.match(eveningReviewSummary(result, { lang: "de" }), /Dateien und Ordner übersprungen: 1\./);
    const links = result.maintenance.findings.filter(i => /Unresolved link/.test(i.reason || "")).map(i => i.reason);
    assert.ok(links.every(reason => reason === "Unresolved link: fehlt"), JSON.stringify(links));
    if (target === "records/tasks") assert.match(f.read("dashboards/tasks.md"), /not included here: 1/);
  }
});

test("N56-G-8 a live row keeps the path of its unreadable mirror", () => {
  const f = outputs();
  const mutationPolicy = f.mutationPolicy(["dashboards", "build"]);
  const records = [{ type: "source", id: "quelle", status: "current", agentId: "main", summary: "Quelle", createdAt: "2026-12-01T00:00:00.000Z" }];
  f.own("records/sources/quelle.md", record("source", "quelle"));
  const board = () => {
    generateDashboards(f.config, { ...f.options, records, mutationPolicy });
    return f.read("dashboards/sources.md");
  };
  assert.match(board(), /\[\[[^\]]*records\/sources\/quelle/);
  fail(join(f.review, "records/sources/quelle.md"), "EACCES", ["readFileSync"]);
  const single = board();
  const impact = () => {
    assert.equal(analyzeImpact(f.config, "all", { ...f.options, records, mutationPolicy }).ok, true);
    return f.read(`records/impact-analysis/${f.names("records/impact-analysis")[0]}`);
  };
  assert.match(impact(), /records\/sources\/quelle\.md/);
  assert.match(single, /\[\[[^\]]*records\/sources\/quelle/);
  assert.match(single, /not included here: 1/);
  restore();
  fail(join(f.review, "records/sources"), "EACCES", ["readdirSync"]);
  assert.match(board(), /quelle \(mirror unreadable\)/);
  assert.match(impact(), /records\/sources\/quelle\.md/, "an earlier reference to the mirror survives");
  restore();
  rmSync(join(f.review, "records/sources/quelle.md"));
  assert.match(board(), /quelle \(no mirror\)/);
});

test("N56-G-8 every report command finishes and names the gap", () => {
  const f = outputs();
  f.own("records/decisions/d1.md", record("decision", "d1"));
  f.own("records/projects/p1.md", record("project", "p1").replace("risk: low\n", ""));
  const options = { ...f.options, mutationPolicy: f.mutationPolicy(["dashboards", "build"]) };
  runMaintenanceDeep(f.config, options);
  fail(join(f.review, "records/tasks"), "EACCES", ["readdirSync"]);
  assert.equal(runMaintenanceDeep(f.config, options).unreadable, 1);
  restore();
  fail(join(f.review, "records/decisions/d1.md"), "EACCES", ["readFileSync"]);
  for (const [run, rel] of [
    [() => generateConflictReport(f.config, options), r => r.path],
    [() => buildProjectHub(f.config, "p1", options), r => r.generated[0]],
    [() => buildWeeklySynthesis(f.config, options), r => r.generated[0]],
    [() => buildMemoryExplanation(f.config, "d1", { ...options, deep: true }), r => r.path],
    [() => runMaintenanceDeep(f.config, options), null],
  ]) {
    const result = run();
    assert.equal(result.ok, true, run.toString());
    assert.equal(result.unreadable, 1, run.toString());
    if (rel) assert.match(f.read(rel(result)), /^- Unreadable files or folders, not included here: 1$/m);
  }
});

test("N56-G-8 the knowledge hub keeps its links while a source mirror is unreadable", () => {
  const f = outputs();
  const mutationPolicy = f.mutationPolicy(["dashboards", "build"]);
  writeMemoryNotes(f.config, [1, 2].map(i => ({ id: mirror(i), text: "Erinnerung " + i, category: "fact", createdAt: i })), { mutationPolicy });
  f.write("memory/KNOWLEDGE.md", `---\nsource_memories:\n  - ${mirror(1)}\n  - ${mirror(2)}\n---\n\n# Wissen\n`);
  const apply = () => applyKnowledgeHubGraphLinks(f.config, { confirm: true });
  const text = () => readFileSync(join(f.vault, "memory/KNOWLEDGE.md"), "utf8");
  assert.equal(apply().updated, 1);
  const before = text();
  fail(join(f.review, `memories/${mirror(1)}.md`), "EACCES", ["readFileSync"]);
  const blocked = apply();
  assert.deepEqual([blocked.ok, blocked.plan.conflict.type, blocked.plan.unreadable], [false, "unreadable_memory", 1]);
  assert.equal(text(), before);
  restore();
  fail(join(f.review, `memories/fremd.md`), "EACCES", ["readFileSync"]);
  f.own("memories/fremd.md", "x\n");
  assert.equal(apply().ok, true, "an unrelated file does not block a hub whose sources are all known");
});

test("N56-G-8 the semantic index keeps the entries of an unreadable mirror and the links to it", async () => {
  for (const build of [applySemanticLinkIndex, runSemanticLinkIndexBatch]) {
    const f = outputs();
    const mutationPolicy = f.mutationPolicy(["semantic-discovery", "confirm"], { actionConfirmed: true });
    const mirrors = ids => writeMemoryNotes(f.config, ids.map(i => ({ id: mirror(i), text: "Erinnerung " + i, category: "fact", createdAt: i })), { mutationPolicy });
    mirrors([1, 2, 3]);
    const sidecarRecords = [1, 2, 3, 4].map(i => ({ id: mirror(i), vector: i === 3 ? [0, 1] : [1, 0] }));
    const searchSimilar = async query => sidecarRecords.filter(row => row.vector[0] === query.vector[0]).map(row => ({ id: row.id, score: 1 }));
    const run = () => {
      rmSync(join(f.vault, ".plur1bus/tmp"), { recursive: true, force: true });
      return build(f.config, { confirm: true, sidecarRecords, searchSimilar, mutationPolicy });
    };
    const entries = () => JSON.parse(readFileSync(join(f.vault, ".plur1bus/link-index.json"), "utf8")).entries;
    assert.equal((await run()).updated, 1, build.name);
    const before = entries();
    assert.deepEqual(before[mirror(2)].similar, [mirror(1)]);
    // A card that is gone, but linked to the mirror that will be unreadable.
    writeFileSync(join(f.vault, ".plur1bus/link-index.json"), JSON.stringify({ version: "1", entries: { ...before, constructor: before[mirror(2)] } }));
    mirrors([4]);
    fail(join(f.review, `memories/${mirror(1)}.md`), "EACCES", ["readFileSync"]);
    const result = await run();
    restore();
    assert.equal(result.updated, 1, build.name);
    assert.equal(result.plan.mirrorSkipped.unreadable, 1);
    assert.deepEqual(entries()[mirror(1)], before[mirror(1)]);
    assert.deepEqual(entries()[mirror(2)], before[mirror(2)]);
    assert.deepEqual(Object.keys(entries()).sort(), [1, 2, 3, 4].map(mirror).sort(), "an entry named like an inherited property is gone too");
    assert.deepEqual(entries()[mirror(4)].similar, [mirror(2)], "readable mirrors are still indexed");
    rmSync(join(f.review, `memories/${mirror(1)}.md`));
    await run();
    assert.equal(entries()[mirror(1)], undefined, "a mirror that is really gone still leaves the index");
  }
});

test("N58-G-4 a decision edited after its import is reported once per text, not on every interval sync", async () => {
  const f = fixture();
  const card = text => `---\nplur1bus_type: decision\nworkspace_id: team\nagent_id: main\nsync_status: synced\nvalidated: true\n`
    + `content_hash: ${stableContentHash("Alt.")}\n---\n\n${text}\n`;
  const rel = "decisions/d.md", dir = join(f.vault, STATE);
  f.write(rel, card("Neu."));
  f.write(join(STATE, "state.json"), JSON.stringify({ files: { [rel]: { kind: "decision", contentHash: stableContentHash("Alt."), mtimeMs: 1, size: 1, syncStatus: "synced", memoryId: "m" } } }));
  const conflicts = () => readFileSync(join(dir, "conflict-log.jsonl"), "utf8").trim().split("\n").length;
  for (let i = 0; i < 3; i++) await f.sync();
  assert.equal(conflicts(), 1);
  assert.equal(f.state().files[rel].memoryId, "m");
  f.write(rel, card("Noch neuer."));
  for (let i = 0; i < 2; i++) await f.sync();
  assert.equal(conflicts(), 2);
});
