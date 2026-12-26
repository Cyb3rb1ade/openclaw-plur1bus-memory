import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildWeeklySynthesis } from "../lib/obsidian/weekly-synthesis.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("weekly synthesis index", () => {
  it("preserves previous week links when generating a later synthesis", () => {
    const vault = makeTempDir("plur1bus-weekly-index-");

    try {
      const config = { vaultPath: vault };
      const mutationPolicy = confirmedObsidianPolicy({
        baseDbPath: vault,
        command: ["weekly", "build"],
      });
      const first = buildWeeklySynthesis(config, { week: "2026-W25", records: [], mutationPolicy });
      const second = buildWeeklySynthesis(config, { week: "2026-W26", records: [], mutationPolicy });
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);

      const index = readFileSync(join(vault, "plur1bus", "weekly", "index.md"), "utf8");
      assert.match(index, /\[\[2026-W25\]\]/);
      assert.match(index, /\[\[2026-W26\]\]/);
    } finally {
      rmSync(vault, { recursive: true, force: true });
    }
  });

  it("O-18 preserves manual notes outside managed blocks and refuses to overwrite unverified weekly files", () => {
    const vault = makeTempDir("plur1bus-weekly-o18-");
    try {
      const config = { vaultPath: vault };
      const mutationPolicy = confirmedObsidianPolicy({
        baseDbPath: vault,
        command: ["weekly", "build"],
      });
      const weekFile = join(vault, "plur1bus", "weekly", "2026-W25.md");
      const indexFile = join(vault, "plur1bus", "weekly", "index.md");
      assert.equal(buildWeeklySynthesis(config, { week: "2026-W25", records: [], mutationPolicy }).ok, true);

      // Manual notes outside the managed block survive subsequent builds.
      writeFileSync(indexFile, `${readFileSync(indexFile, "utf8")}\nMy personal weekly note.\n`);
      assert.equal(buildWeeklySynthesis(config, { week: "2026-W26", records: [], mutationPolicy }).ok, true);
      const updatedIndex = readFileSync(indexFile, "utf8");
      assert.match(updatedIndex, /My personal weekly note\./);
      assert.match(updatedIndex, /\[\[2026-W25\]\]/);
      assert.match(updatedIndex, /\[\[2026-W26\]\]/);

      // Tampering inside the managed block or pre-existing personal files must not be overwritten.
      const manualWeek = "My personal W27 journal";
      mkdirSync(join(vault, "plur1bus", "weekly"), { recursive: true });
      writeFileSync(join(vault, "plur1bus", "weekly", "2026-W27.md"), manualWeek);
      const conflictRes = buildWeeklySynthesis(config, { week: "2026-W27", records: [], mutationPolicy });
      assert.equal(conflictRes.ok, false);
      assert.deepEqual(conflictRes.generated, []);
      assert.equal(readFileSync(indexFile, "utf8"), updatedIndex);
      assert.deepEqual(conflictRes.failedPaths, ["weekly/2026-W27.md"]);
      assert.equal(readFileSync(join(vault, "plur1bus", "weekly", "2026-W27.md"), "utf8"), manualWeek);

      const editedWeek = readFileSync(weekFile, "utf8").replace("Weekly synthesis is not a ReviewBundle", "Owner edited inside block");
      writeFileSync(weekFile, editedWeek);
      const blockConflict = buildWeeklySynthesis(config, { week: "2026-W25", records: [], mutationPolicy });
      assert.equal(blockConflict.ok, false);
      assert.equal(readFileSync(indexFile, "utf8"), updatedIndex);
      assert.deepEqual(blockConflict.failedPaths, ["weekly/2026-W25.md"]);
      assert.equal(readFileSync(weekFile, "utf8"), editedWeek);
    } finally {
      rmSync(vault, { recursive: true, force: true });
    }
  });
});

it("N29-5-6: weekly counts include old candidates and resolved conflicts as inventory", () => {
  const vaultPath = makeTempDir("weekly-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: vaultPath, command: ["weekly", "build"] });
  const result = buildWeeklySynthesis({ vaultPath }, {
    week: "2026-W26", mutationPolicy,
    records: [
      { id: "old", type: "memory_candidate", created_at: "2025-01-01" },
      { id: "closed", type: "conflict", status: "resolved" },
    ],
  });
  assert.equal(result.ok, true);
  const report = readFileSync(join(vaultPath, "plur1bus", "weekly", "2026-W26.md"), "utf8");
  assert.match(report, /Current Record Counts/);
  assert.match(report, /Candidate records: 1/);
  assert.match(report, /Conflict records: 1/);
  assert.doesNotMatch(report, /Delta Since Previous Week|New candidates|Open conflicts/);
});

it("N34-5-6 the risk list uses a secondary ID or physical path for missing IDs", () => {
  const vaultPath = makeTempDir("weekly-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: vaultPath, command: ["weekly", "build"] });
  const dir = join(vaultPath, "plur1bus", "records", "projects");
  mkdirSync(dir, { recursive: true });
  for (const [file, field] of [["migration", ""], ["plan", "plur1bus_id:\n"], ["named", "id: alternate\n"]]) {
    writeFileSync(join(dir, file + ".md"), "---\nplur1bus_type: project\n" + field + "risk: high\n---\nBody");
  }
  assert.equal(buildWeeklySynthesis({ vaultPath }, { week: "2026-W26", mutationPolicy }).ok, true);
  const report = readFileSync(join(vaultPath, "plur1bus", "weekly", "2026-W26.md"), "utf8");
  for (const id of ["alternate", "records/projects/migration.md", "records/projects/plan.md"]) assert.ok(report.includes("- " + id + ": high"));
  assert.doesNotMatch(report, /undefined/);
});
