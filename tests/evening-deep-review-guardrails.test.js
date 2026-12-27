import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleObsidianBridgeCommand, runEveningDeepReview } from "../lib/obsidian-control-room.js";
import { buildRecordIndex } from "../lib/obsidian/record-index.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function makeVault() {
  const dir = makeTempDir("plur1bus-evening-guard-");
  mkdirSync(join(dir, "plur1bus"), { recursive: true });
  return dir;
}

function sourceRecord(agentId, workspaceKey) {
  return {
    type: "source",
    id: `authority-${workspaceKey}`,
    status: "current",
    risk: "low",
    scope: "dashboard_only",
    trustLevel: "system_declared",
    origin: "plur1bus",
    agentId,
    summary: "PLUR1BUS/LanceDB remains authoritative memory.",
    createdAt: "2026-06-14T00:00:00.000Z",
    updatedAt: "2026-06-14T00:00:00.000Z",
  };
}

function authorizedCommandContext(vault, agentId) {
  const workspaceIdentity = `workspace:v1:${agentId}`;
  return {
    config: {
      vaultPath: vault,
      reviewRoot: "plur1bus",
      mode: "apply",
      allowWrite: true,
    },
    baseDbPath: vault,
    memoryCtx: {
      agentId,
      workspaceIdentity,
      workspaceId: workspaceIdentity,
      userId: "owner",
      conversationPrincipal: "conversation:v1:private-chat",
      chatId: "private-chat",
      chatKind: "private",
    },
    commandCtx: {
      agentId,
      userId: "owner",
      senderId: "owner",
      chatId: "private-chat",
      chatType: "private",
      chatKind: "private",
    },
    pluginConfig: {
      baseDbPath: vault,
      security: { allowedUserIds: ["owner"] },
    },
    vaultConfirmed: true,
  };
}

function runAllowed(agentId, workspaceKey) {
  const vault = makeVault();
  return runEveningDeepReview(
    { vaultPath: vault, reviewRoot: "plur1bus" },
    {
      agentId,
      workspaceKey,
      records: [sourceRecord(agentId, workspaceKey)],
      items: [],
      now: new Date("2026-06-14T18:00:00.000Z"),
    },
  );
}

describe("evening deep review guardrails", () => {
  it("does not silently default missing context to main", () => {
    const vault = makeVault();
    const result = runEveningDeepReview(
      { vaultPath: vault, reviewRoot: "plur1bus" },
      { records: [sourceRecord("main", "main")], items: [] },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, "missing_evening_review_context");
  });

  it("rejects bernhardine agent with main workspace", () => {
    const result = runEveningDeepReview(
      { vaultPath: makeVault(), reviewRoot: "plur1bus" },
      { agentId: "bernhardine", workspaceKey: "main", records: [sourceRecord("bernhardine", "main")], items: [] },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, "workspace_agent_mismatch");
  });

  it("rejects heisenberg agent with main workspace", () => {
    const result = runEveningDeepReview(
      { vaultPath: makeVault(), reviewRoot: "plur1bus" },
      { agentId: "heisenberg", workspaceKey: "main", records: [sourceRecord("heisenberg", "main")], items: [] },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, "workspace_agent_mismatch");
  });

  it("allows main, bernhardine, and heisenberg with matching workspaces", () => {
    for (const workspace of ["main", "bernhardine", "heisenberg"]) {
      const result = runAllowed(workspace, workspace);
      assert.strictEqual(result.ok, true, workspace);
      assert.strictEqual(result.agentId, workspace);
      assert.strictEqual(result.workspaceKey, workspace);
    }
  });

  it("excludes generated analysis record types from deep-review input", () => {
    const index = buildRecordIndex(
      { vaultPath: makeVault(), reviewRoot: "plur1bus" },
      {
        records: [
          { plur1bus_id: "source-real", plur1bus_type: "source", scope: "external", path: "records/sources/source-real.md" },
          { plur1bus_id: "dup-a", plur1bus_type: "duplicate_candidate", path: "records/duplicate-candidates/dup-a.md" },
          { plur1bus_id: "impact-a", plur1bus_type: "impact_analysis", path: "records/impact-analysis/impact-a.md" },
          { plur1bus_id: "prov-a", plur1bus_type: "provenance", path: "records/provenance/prov-a.md" },
          { plur1bus_id: "source-dashboard", plur1bus_type: "source", scope: "dashboard_only", path: "records/sources/authority-main.md" },
        ],
        deepReviewInput: true,
        readExistingRecords: false,
      },
    );

    assert.deepStrictEqual(index.records.map((record) => record.plur1bus_id), ["source-real"]);
  });

  it("excludes recursive generated names and paths from deep-review input", () => {
    const index = buildRecordIndex(
      { vaultPath: makeVault(), reviewRoot: "plur1bus" },
      {
        records: [
          { plur1bus_id: "decision-real", plur1bus_type: "decision", path: "records/decisions/decision-real.md" },
          { plur1bus_id: "looks-real-dup", plur1bus_type: "decision", path: "records/decisions/dup-impact-a.md" },
          { plur1bus_id: "looks-real-prov", plur1bus_type: "decision", path: "records/provenance/prov-real.md" },
          { plur1bus_id: "impact-name", plur1bus_type: "project", path: "records/projects/impact-prov-a.md" },
        ],
        deepReviewInput: true,
        readExistingRecords: false,
      },
    );

    assert.deepStrictEqual(index.records.map((record) => record.plur1bus_id), ["decision-real"]);
  });

  it("command evening-review authenticates before reading review data", async () => {
    const result = await handleObsidianBridgeCommand(["evening-review"], {
      config: { vaultPath: makeVault(), reviewRoot: "plur1bus" },
      records: [sourceRecord("main", "main")],
      items: [],
    });

    assert.match(result.text, /whitelist not configured|allowedUserIds/i);
  });

  it("command evening-review maps a known cron agent to its workspace", async () => {
    const vault = makeVault();
    const result = await handleObsidianBridgeCommand(["evening-review"], {
      ...authorizedCommandContext(vault, "bernhardine"),
      records: [sourceRecord("bernhardine", "bernhardine")],
      items: [],
    });

    assert.match(result.text, /Abend-Review/);
    assert.doesNotMatch(result.text, /workspace_agent_mismatch|missing_evening_review_context/);
  });
});

it("V5-10 conflicts build returns the rejected record path through the command", async () => {
  const vault = makeVault();
  const path = "records/conflicts/conflict-plan.md";
  mkdirSync(join(vault, "plur1bus/records/conflicts"), { recursive: true });
  const file = join(vault, "plur1bus", path);
  writeFileSync(file, "private note");
  const reply = await handleObsidianBridgeCommand(["conflicts", "build"], {
    ...authorizedCommandContext(vault, "main"),
    records: ["active", "superseded"].map(status => ({ type: "decision", id: status, status, target: "plan" })),
  });
  const report = JSON.parse(reply.text);
  assert.equal(report.ok, false);
  assert.equal(report.count, 1);
  assert.equal(report.writes.conflicts, 1);
  assert.deepEqual(report.failedPaths, [path]);
  assert.equal(readFileSync(file, "utf8"), "private note");
});

for (const conflicts of [true, false]) it("N39-5-1 long write reports preserve every rejected path, conflicts=" + conflicts, async () => {
  const vault = makeVault(), root = join(vault, "plur1bus");
  const records = Array.from({ length: 205 }, (_, i) => ({
    type: "decision", id: "plan-" + String(i).padStart(36, "0"), status: "active",
    staleAfter: "2020-01-01", summary: "Private details",
  }));
  const files = conflicts ? records.map(r => "records/stale-decisions/stale-" + r.id + ".md")
    : ["records/decisions/" + records.at(-1).id + ".md"];
  mkdirSync(join(root, conflicts ? "records/stale-decisions" : "records/decisions"), { recursive: true });
  for (const file of files) writeFileSync(join(root, file), "Personal");
  const command = conflicts ? ["conflicts", "build"] : ["records", "rebuild"];
  const run = () => handleObsidianBridgeCommand(command, { ...authorizedCommandContext(vault, "main"), records });
  const reply = await run();
  assert.ok(reply.text.length < 2000);
  const summary = JSON.parse(reply.text);
  assert.equal(summary.ok, false);
  assert.equal(summary.count, records.length);
  assert.equal(summary.writes.conflicts, files.length);
  assert.equal(summary.writes.written, records.length - files.length);
  if (conflicts) {
    const file = join(root, summary.failedPathsReport);
    const report = readFileSync(file, "utf8");
    assert.doesNotMatch(report, /Private details|Personal/);
    const data = JSON.parse(report.match(/~~~json\n([\s\S]+?)\n~~~/)[1]);
    assert.deepEqual(data.failedPaths.sort(), files.sort());
    writeFileSync(file, "Personal");
    assert.deepEqual(JSON.parse((await run()).text).failedPaths.sort(), files);
    assert.equal(readFileSync(file, "utf8"), "Personal");
  } else assert.deepEqual(summary.failedPaths, files);
  for (const file of files) assert.equal(readFileSync(join(root, file), "utf8"), "Personal");
});

for (const count of [1, 100]) it("N40-5-2 long impact replies retain target, written count and failures=" + count, async () => {
  const vault = makeVault(), root = join(vault, "plur1bus");
  const records = Array.from({ length: 100 }, (_, i) => ({
    type: "decision", id: "plan-" + String(i).padStart(3, "0"), status: "active", summary: "Private details",
  }));
  const files = records.slice(-count).map(r => "records/impact-analysis/impact-" + r.id + ".md");
  mkdirSync(join(root, "records/impact-analysis"), { recursive: true });
  for (const file of files) writeFileSync(join(root, file), "Personal");
  const reply = await handleObsidianBridgeCommand(["impact", "analyze", "all"], { ...authorizedCommandContext(vault, "main"), records });
  assert.ok(reply.text.length < 2000);
  const summary = JSON.parse(reply.text);
  assert.equal(summary.ok, false);
  assert.equal(summary.target, "all");
  assert.equal(summary.count, records.length - count);
  assert.equal(summary.writes.conflicts, count);
  if (count === 1) assert.deepEqual(summary.failedPaths, files);
  else {
    const report = readFileSync(join(root, summary.failedPathsReport), "utf8");
    assert.doesNotMatch(report, /Private details|Personal/);
    const data = JSON.parse(report.match(/~~~json\n([\s\S]+?)\n~~~/)[1]);
    assert.deepEqual(data.failedPaths.sort(), files.sort());
    assert.equal(data.target, "all");
  }
  for (const file of files) assert.equal(readFileSync(join(root, file), "utf8"), "Personal");
});

it("N41-5-2 a long deep explanation reports failed impacts and its own file", async () => {
  const vault = makeVault(), root = join(vault, "plur1bus");
  const records = Array.from({ length: 300 }, (_, i) => ({
    type: "decision", id: "plan-" + String(i).padStart(3, "0"), status: "active", memoryIds: ["mem-42"], summary: "Private details",
  }));
  const files = records.map(r => "records/impact-analysis/impact-" + r.id + ".md");
  files.push("memory-explanations/mem-42.md");
  for (const dir of ["records/impact-analysis", "memory-explanations"]) mkdirSync(join(root, dir), { recursive: true });
  for (const file of files) writeFileSync(join(root, file), "Personal");
  const reply = await handleObsidianBridgeCommand(["memory", "explain", "mem-42", "--deep"], { ...authorizedCommandContext(vault, "main"), records });
  assert.ok(reply.text.length < 2000);
  const summary = JSON.parse(reply.text);
  assert.equal(summary.ok, false);
  assert.equal(summary.id, "mem-42");
  assert.equal(summary.found, false);
  assert.equal(summary.related, 300);
  assert.equal(summary.impactCount, 300);
  assert.equal(summary.failedCount, 301);
  const report = readFileSync(join(root, summary.failedPathsReport), "utf8");
  assert.doesNotMatch(report, /Private details|Personal/);
  const data = JSON.parse(report.match(/~~~json\n([\s\S]+?)\n~~~/)[1]);
  assert.deepEqual(data.failedPaths.sort(), files.sort());
  for (const file of files) assert.equal(readFileSync(join(root, file), "utf8"), "Personal");
});

for (const command of ["memory explain Atlas Nord", "memory explain Atlas Nord --deep", "impact analyze Atlas Nord"]) {
  it("N44-5-1 keep all positional words in " + command, async () => {
    const vault = makeVault(), requested = [];
    const records = ["Atlas", "Atlas Nord"].map(id => ({ type: "decision", id, summary: id, statement: id }));
    const response = await handleObsidianBridgeCommand(command.trim().split(/\s+/), {
      ...authorizedCommandContext(vault, "main"), records,
      findRecord(id) { requested.push(id); return records.find(record => record.id === id); },
    });
    const result = JSON.parse(response.text);
    if (command.startsWith("impact")) {
      assert.equal(result.target, "Atlas Nord");
      assert.deepEqual(result.impacts.map(row => row.target), ["Atlas Nord"]);
    } else {
      assert.equal(result.id, "Atlas Nord");
      assert.deepEqual([...new Set(requested)], ["Atlas Nord"]);
    }
  });
}

it("N44-5-5 long duplicate scans preserve the bounded mode and write counts", async () => {
  const vault = makeVault();
  const records = Array.from({ length: 2001 }, (_, i) => ({
    type: "decision", id: "case-" + i, status: "active", summary: i < 10 ? "same summary" : "summary " + i,
  }));
  const reply = await handleObsidianBridgeCommand(["duplicates", "scan"], {
    ...authorizedCommandContext(vault, "main"), records,
  });
  assert.ok(reply.text.length <= 1900);
  const result = JSON.parse(reply.text);
  assert.equal(result.mode, "bounded");
  assert.equal(result.recordsScanned, 2001);
  assert.equal(result.bucketedRecords, 10);
  assert.equal(result.skippedExhaustive, true);
  assert.equal(result.proposalCount, 45);
  assert.equal(result.writes.written, 45);
});

it("N45-5-1 keep explanations and impacts for separate identifiers with the same slug", async () => {
  const vault = makeVault();
  const names = ["Müller", "Muller"];
  const records = names.map((id, i) => ({ plur1bus_type: "decision", plur1bus_id: id, statement: id, path: "records/decisions/" + i + ".md" }));
  const options = { ...authorizedCommandContext(vault, "main"), records,
    findRecord: id => records.find(record => record.plur1bus_id === id) };
  const explain = async (id, deep) => JSON.parse((await handleObsidianBridgeCommand(
    ["memory", "explain", id, ...(deep ? ["--deep"] : [])], options)).text);
  const paths = [];
  for (const id of names) {
    const simple = await explain(id, false);
    const deep = await explain(id, true);
    assert.ok(deep.ok && simple.ok);
    assert.equal(simple.path, deep.path);
    paths.push(deep.path);
  }
  assert.notEqual(paths[0], paths[1]);
  const { readdirSync } = await import("node:fs");
  const directory = join(vault, "plur1bus/records/impact-analysis");
  assert.equal(readdirSync(directory).length, 2);
  for (const [i, id] of names.entries()) {
    assert.ok(readFileSync(join(vault, "plur1bus", paths[i]), "utf8").includes("# Memory Explanation: " + id));
    assert.ok(readdirSync(directory).some(file => readFileSync(join(directory, file), "utf8").includes("target: " + id)));
  }
});

it("N45-5-5 bounded scan reports a truncated set of pairs in the short reply", async () => {
  const vault = makeVault();
  const records = Array.from({ length: 33 }, (_, i) => ({ type: "decision", id: "pair-" + i, summary: "Besprechung Montag" }));
  const reply = await handleObsidianBridgeCommand(["duplicates", "scan"], {
    ...authorizedCommandContext(vault, "main"), records,
  });
  const result = JSON.parse(reply.text);
  assert.ok(reply.text.length <= 1900);
  assert.equal(result.proposalCount, 500);
  assert.equal(result.mode, "bounded");
  assert.equal(result.skippedExhaustive, true);
  assert.equal(result.proposalLimitReached, true);
});

it("A12 a long doctor report stays valid JSON, counts what it omits and keeps trailing fields", async () => {
  const { buildManagedBlock } = await import("../lib/obsidian/managed-blocks.js");
  const vault = makeVault();
  mkdirSync(join(vault, "plur1bus/dashboards"), { recursive: true });
  const count = 60;
  for (let i = 0; i < count; i++) {
    writeFileSync(join(vault, "plur1bus/dashboards", `note-${i}-${"x".repeat(80)}.md`),
      buildManagedBlock({ id: "dashboard-" + i, version: "1", body: "original" }).replace("original", "edited"));
  }
  const reply = await handleObsidianBridgeCommand(["doctor"], authorizedCommandContext(vault, "main"));
  assert.ok(reply.text.length <= 12_000);
  const result = JSON.parse(reply.text);
  assert.equal(result.ok, false);
  assert.equal(typeof result.readOnly, "boolean", "the last field survives");
  assert.ok(result.criticalFindings.length > 0);
  assert.equal(result.criticalFindings.length + result.omitted.criticalFindings, count);
  assert.equal(result.managedBlockStatus.length + (result.omitted.managedBlockStatus ?? 0), count);
});

it("A12 many small entries are counted as one list and never fail the reply", async () => {
  const vault = makeVault();
  const context = authorizedCommandContext(vault, "main");
  context.config.agents = { defaultProfiles: Object.fromEntries(Array.from({ length: 1500 }, (_, i) => ["agent-" + String(i).padStart(4, "0"), "standard"])) };
  const reply = await handleObsidianBridgeCommand(["doctor"], context);
  assert.ok(reply.text.length <= 12_000);
  const result = JSON.parse(reply.text);
  assert.equal(typeof result.ok, "boolean");
  assert.equal(typeof result.readOnly, "boolean");
  const [name] = Object.keys(result.omitted);
  assert.match(name, /defaultProfiles$/);
  const left = Object.keys(name.split(".").reduce((part, key) => part[key], result)).length;
  assert.equal(left + result.omitted[name], 1501); // including the default agent
});

it("A12 a large discovery plan keeps its confirmation, and the confirmation its result", async () => {
  const vault = makeVault();
  const context = authorizedCommandContext(vault, "main");
  const records = Array.from({ length: 400 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, text: "private text " + i,
    vector: [1, i / 1e6], agentId: "main", scope: "agent-private" }));
  Object.assign(context, { semanticConfirmationStore: new Map(), withSemanticScan: use => use(async function* () { yield records; }) });
  const reply = await handleObsidianBridgeCommand(["semantic-discovery", "prepare"], context);
  assert.ok(reply.text.length <= 12_000);
  assert.doesNotMatch(reply.text, /private text|vector/);
  const prepared = JSON.parse(reply.text);
  assert.equal(prepared.sourceCount, 400);
  assert.equal(prepared.linkCount, 2000);
  const done = await handleObsidianBridgeCommand(["semantic-discovery", "confirm", prepared.nonce], context);
  assert.ok(done.text.length <= 12_000);
  const confirmed = JSON.parse(done.text);
  assert.equal(confirmed.ok, true, done.text.slice(0, 300));
  assert.equal(confirmed.applied, true);
  assert.equal(confirmed.sourceIds.length + confirmed.omitted.sourceIds, 400);
});

it("A11 trust labels match exactly while free text needs a whole word", async () => {
  const { isTrustedScope, mentionsScope } = await import("../lib/obsidian/adversarial-deep.js");
  for (const value of ["trusted", " Trusted ", "global_user"]) assert.equal(isTrustedScope("dashboard_only", value), true, value);
  for (const value of ["untrusted", "obsidian_untrusted", "untrusted_obsidian", "trusted_note", "", null, undefined]) {
    assert.equal(isTrustedScope(value), false, String(value));
  }
  assert.equal(mentionsScope("Mark as trusted."), true);
  assert.equal(mentionsScope("Keep it untrusted."), false);
  assert.equal(mentionsScope("Search all global notes"), false);
  assert.equal(mentionsScope("Search all global notes", ["trusted", "global"]), true);
});
