// N64-E-1: the reminder about unreviewed decision conflicts counts only what
// nobody has judged yet, and ends with the conflict log.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { appendConflictLog, buildMaintenanceNudges } from "../engine/commands/command-helpers.js";
import { appendConflictEvidence } from "../lib/jobs/conflict-evidence.js";
import { runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const quiet = { info() {}, warn() {}, debug() {} };
const workspace = () => {
  const dir = makeTempDir("conflict-nudge-");
  fs.mkdirSync(join(dir, ".adaptive-learning"));
  return dir;
};
const file = (dir, name) => join(dir, ".adaptive-learning", name);
const LOG = "conflict-log.jsonl";
const RESOLVED = "conflict-resolved.jsonl";
const SUMMARY = "conflict-review-summary.json";
const jsonl = (rows) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const summaryOf = (dir) => JSON.parse(fs.readFileSync(file(dir, SUMMARY), "utf8"));
const nudge = (dir) => buildMaintenanceNudges({ workspaceDir: dir, schicht15Enabled: false, lang: "de" }).conflictNudge;

let next = 0;
const conflict = (days, extra = {}) => ({
  schemaVersion: 2, timestamp: ago(days), newMemoryId: null, newAgentId: "b", existingAgentId: "a",
  existingMemoryId: `memory-${++next}`, existingText: `Umzug im Juni ${next}`, newText: `Umzug im Mai ${next}`,
  score: 0.8, ...extra,
});

/** The nightly job; `answer` is the model's reply, without one the job has no model. */
const nightly = (dir, answer, extra = {}) => runConsolidation(null, "a", {
  workspaceDir: dir, workspaceKey: "w", logger: quiet,
  ...(answer ? { conflictLlmCfg: { model: "test" }, callLlm: async () => answer() } : {}), ...extra,
});
const KEEP_B = () => JSON.stringify({ resolution: "keep_b", confidence: 0.95, reason: "newer" });
const nextNight = (dir) => fs.rmSync(join(dir, "run-state.json"), { force: true });

/** State as v7.29.3 leaves it: inline rows, outcomes without input id, a counter that only grows. */
function legacyStore(rows, settled) {
  const dir = workspace();
  fs.writeFileSync(file(dir, LOG), jsonl(rows));
  fs.writeFileSync(file(dir, RESOLVED), jsonl(settled.map((original) => ({ original, resolution: "keep_b", confidence: 0.95 }))));
  const times = rows.map((row) => Date.parse(row.timestamp));
  fs.writeFileSync(file(dir, SUMMARY), JSON.stringify({
    count: rows.length, oldestTimestamp: Math.min(...times), newestTimestamp: Math.max(...times),
    sizeBytes: jsonl(rows).length, pendingCount: 0, lastUpdatedAt: ago(1),
  }));
  return dir;
}

describe("N64-E-1 conflict reminder", () => {
  const { renameSync } = fs;
  afterEach(() => { fs.renameSync = renameSync; syncBuiltinESMExports(); });

  it("ends once the nightly job has settled the conflict", async () => {
    const dir = workspace();
    appendConflictLog(dir, conflict(40));
    assert.match(nudge(dir), /^\n<conflict-review-reminder>\n1 /);
    await nightly(dir, KEEP_B);
    assert.equal(nudge(dir), "");
    assert.equal(summaryOf(dir).count, 0);
  });

  it("corrects a v7.29.3 summary in a run without a model and with nothing to resolve", async () => {
    const rows = [conflict(50, { schemaVersion: 1 }), conflict(40, { schemaVersion: 1 })];
    const dir = legacyStore(rows, rows);
    assert.match(nudge(dir), /\n2 /);
    await nightly(dir);
    assert.equal(nudge(dir), "");
    assert.deepEqual({ ...summaryOf(dir), lastUpdatedAt: 0 },
      { count: 0, oldestTimestamp: null, newestTimestamp: null, sizeBytes: 0, pendingCount: 0, lastUpdatedAt: 0 });
  });

  it("takes count, oldest date and size only from what is still open", async () => {
    const big = conflict(50, { newText: "x".repeat(1_100_000) });
    const recent = conflict(2);
    const dir = legacyStore([big, recent], [big]);
    assert.match(nudge(dir), /\n2 /);
    await nightly(dir);
    assert.equal(nudge(dir), "");
    const summary = summaryOf(dir);
    assert.equal(summary.count, 1);
    assert.equal(summary.oldestTimestamp, Date.parse(recent.timestamp));
    assert.equal(summary.sizeBytes, jsonl([recent]).length);

    const open = legacyStore([conflict(2, { newText: "x".repeat(1_100_000) })], []);
    await nightly(open);
    assert.match(nudge(open), /\n1 /);
  });

  it("ends when the log was rotated or deleted, and starts again with the new log", async () => {
    const dir = workspace();
    appendConflictLog(dir, conflict(40));
    fs.renameSync(file(dir, LOG), file(dir, "conflict-log.old.jsonl"));
    await nightly(dir);
    assert.equal(nudge(dir), "");
    appendConflictLog(dir, conflict(35));
    assert.match(nudge(dir), /\n1 /);
  });

  it("creates no files in a workspace without conflicts and changes none in a dry run", async () => {
    const dir = workspace();
    await nightly(dir);
    assert.deepEqual(fs.readdirSync(join(dir, ".adaptive-learning")), []);
    const row = conflict(40);
    const legacy = legacyStore([row], [row]);
    await nightly(legacy, null, { dryRun: true });
    assert.equal(summaryOf(legacy).count, 1);
  });

  it("keeps a conflict the model never judged, however often it failed", async () => {
    const dir = workspace();
    appendConflictLog(dir, conflict(40));
    let calls = 0;
    for (let night = 0; night < 5; night++) {
      nextNight(dir);
      await nightly(dir, () => { calls++; return "no json"; });
      assert.match(nudge(dir), /\n1 /, `night ${night}`);
    }
    assert.equal(calls, 3);
  });

  it("keeps a conflict another process logs while the summary is being written", async () => {
    const settled = conflict(50);
    const dir = legacyStore([settled], [settled]);
    let interrupted = false;
    fs.renameSync = (from, to) => {
      if (!interrupted && String(to).endsWith(SUMMARY)) {
        interrupted = true;
        // The other process finishes its append and its own summary first.
        appendConflictLog(dir, conflict(40));
        assert.equal(summaryOf(dir).count, 1);
      }
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
    await nightly(dir);
    assert.equal(interrupted, true);
    assert.equal(summaryOf(dir).count, 1);
    assert.match(nudge(dir), /\n1 /);
  });

  it("does not take an unreadable log for an empty one", async () => {
    const dir = workspace();
    appendConflictLog(dir, conflict(40));
    fs.rmSync(file(dir, LOG));
    fs.mkdirSync(file(dir, LOG));
    const warnings = [];
    await nightly(dir, null, { logger: { ...quiet, warn: (line) => warnings.push(line) } });
    assert.equal(summaryOf(dir).count, 1);
    assert.equal(warnings.filter((line) => line.includes("[conflict-summary]")).length, 1);
  });

  it("the fallback without a summary follows the same rule", () => {
    const dir = workspace();
    const [old, recent] = [conflict(50), conflict(2)];
    fs.writeFileSync(file(dir, LOG), jsonl([old, recent]));
    assert.match(nudge(dir), /\n2 /);
    appendConflictEvidence(dir, RESOLVED, { original: old }, {
      original: { newMemoryId: null, existingMemoryId: old.existingMemoryId }, resolution: "keep_b", confidence: 0.95,
    });
    assert.equal(nudge(dir), "");
  });
});
