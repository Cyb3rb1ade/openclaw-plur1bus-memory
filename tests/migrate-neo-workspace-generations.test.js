/**
 * Tests für scripts/migrate-neo-workspace-generations.mjs.
 *
 * Die Migration führt historische Workspace-Generationen zusammen. Sie
 * arbeitet auf unwiederbringlichen Produktionsdaten — deshalb liegt der
 * Schwerpunkt auf: nichts ohne --apply, keine Duplikate bei Wiederholung,
 * und nichts raten, was sich nicht zuordnen lässt.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { utimesSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { neoRootOf, planMigration, migrateWorkspace } from "../scripts/migrate-neo-workspace-generations.mjs";
import { createNeoStore } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const CANONICAL = "workspace-bernhardine--7722278e420517df6437";
const KEY = "workspace-bernhardine";

function writeJsonl(dir, file, records) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function episode(id, agentId = "bernhardine", startTime = "2026-07-01T10:00:00.000Z") {
  return { id, agentId, title: `Episode ${id}`, startTime };
}

/** Baut die drei Generationen in einem temporären _neo-Verzeichnis auf. */
function fixture({ gen1 = [], gen2 = [], gen3 = [] } = {}) {
  const root = makeTempDir("neo-migrate-");
  const workspaces = join(root, "workspaces");
  if (gen3.length) writeJsonl(join(workspaces, CANONICAL), "episodes.jsonl", gen3);
  else mkdirSync(join(workspaces, CANONICAL), { recursive: true });
  if (gen2.length) writeJsonl(join(workspaces, KEY), "episodes.jsonl", gen2);
  if (gen1.length) writeJsonl(join(workspaces, "bernhardine"), "episodes.jsonl", gen1);
  return { root, workspaces };
}

function readEpisodeIds(workspaces) {
  const path = join(workspaces, CANONICAL, "episodes.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id);
}

describe("neoRootOf", () => {
  it("strips a trailing workspaces segment with the platform's separators", () => {
    assert.equal(neoRootOf("C:\\Users\\a\\_neo\\workspaces", { platform: "win32" }), "C:\\Users\\a\\_neo");
    assert.equal(neoRootOf("C:/Users/a/_neo/workspaces", { platform: "win32" }), "C:/Users/a/_neo");
    assert.equal(neoRootOf("/home/a/_neo/workspaces", { platform: "linux" }), "/home/a/_neo");
    // On POSIX a backslash is a name character: nothing to strip.
    assert.equal(neoRootOf("/home/a/odd\\workspaces", { platform: "linux" }), "/home/a/odd\\workspaces");
    assert.equal(neoRootOf("/home/a/_neo/workspaces-old", { platform: "linux" }), "/home/a/_neo/workspaces-old");
  });
});

describe("planMigration", () => {
  it("ordnet Gen1 und Gen2 dem kanonischen Verzeichnis zu", () => {
    const { root, workspaces } = fixture({ gen1: [episode("a")], gen2: [episode("b")], gen3: [episode("c")] });
    try {
      const { plans } = planMigration(workspaces);
      assert.equal(plans.length, 1);
      assert.equal(plans[0].canonicalDir, CANONICAL);
      assert.equal(plans[0].workspaceKey, KEY);
      assert.deepEqual(plans[0].sources.sort(), ["bernhardine", KEY]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("überspringt ein Verzeichnis, dessen agentId nicht zum Workspace passt, statt zu raten", () => {
    const { root, workspaces } = fixture({ gen3: [episode("c")] });
    try {
      // Fremdes Verzeichnis mit abweichender agentId.
      writeJsonl(join(workspaces, "fremd"), "episodes.jsonl", [episode("x", "jemand-anders")]);
      const { plans, skipped } = planMigration(workspaces);
      const claimed = plans.flatMap((p) => p.sources);
      assert.equal(claimed.includes("fremd"), false, "darf nicht zugeordnet werden");
      assert.equal(skipped.some((s) => s.dir === "fremd"), true, "muss gemeldet werden");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("meldet leere Verzeichnisse, ohne sie zu löschen", () => {
    const { root, workspaces } = fixture({ gen3: [episode("c")] });
    try {
      mkdirSync(join(workspaces, "workspace-dir_v1_leer--abc"), { recursive: true });
      mkdirSync(join(workspaces, "leer-alt"), { recursive: true });
      const { empty } = planMigration(workspaces);
      assert.equal(empty.includes("leer-alt"), true);
      assert.equal(existsSync(join(workspaces, "leer-alt")), true, "darf nicht geloescht werden");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("migrateWorkspace", () => {
  it("dry-run schreibt nichts und meldet die korrekte Anzahl", () => {
    const { root, workspaces } = fixture({ gen1: [episode("a"), episode("b")], gen3: [episode("c")] });
    try {
      const [plan] = planMigration(workspaces).plans;
      const report = migrateWorkspace(workspaces, plan, { apply: false });
      assert.equal(report.episodes.existing, 1);
      assert.equal(report.episodes.wouldAdd, 2);
      assert.deepEqual(readEpisodeIds(workspaces), ["c"], "dry-run darf nichts schreiben");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("--apply führt alle Generationen zusammen", () => {
    const { root, workspaces } = fixture({ gen1: [episode("a")], gen2: [episode("b")], gen3: [episode("c")] });
    try {
      const [plan] = planMigration(workspaces).plans;
      migrateWorkspace(workspaces, plan, { apply: true, stamp: "test" });
      assert.deepEqual(readEpisodeIds(workspaces).sort(), ["a", "b", "c"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("dedupliziert über die id — kanonischer Record bleibt erhalten", () => {
    const { root, workspaces } = fixture({
      gen1: [episode("dup", "bernhardine", "2026-01-01T00:00:00.000Z")],
      gen3: [episode("dup")],
    });
    try {
      const [plan] = planMigration(workspaces).plans;
      migrateWorkspace(workspaces, plan, { apply: true, stamp: "test" });
      const ids = readEpisodeIds(workspaces);
      assert.deepEqual(ids, ["dup"], "id darf nur einmal vorkommen");
      const record = JSON.parse(readFileSync(join(workspaces, CANONICAL, "episodes.jsonl"), "utf8").split("\n")[0]);
      assert.equal(record.startTime, "2026-07-01T10:00:00.000Z", "kanonische Fassung gewinnt");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("ist idempotent — zweimal --apply erzeugt keine Duplikate", () => {
    const { root, workspaces } = fixture({ gen1: [episode("a")], gen2: [episode("b")], gen3: [episode("c")] });
    try {
      const [plan] = planMigration(workspaces).plans;
      migrateWorkspace(workspaces, plan, { apply: true, stamp: "t1" });
      migrateWorkspace(workspaces, plan, { apply: true, stamp: "t2" });
      assert.deepEqual(readEpisodeIds(workspaces).sort(), ["a", "b", "c"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("legt vor dem Schreiben ein Backup an", () => {
    const { root, workspaces } = fixture({ gen1: [episode("a")], gen3: [episode("c")] });
    try {
      const [plan] = planMigration(workspaces).plans;
      migrateWorkspace(workspaces, plan, { apply: true, stamp: "backup-test" });
      const backup = join(workspaces, CANONICAL, ".migration-backup-backup-test", "episodes.jsonl");
      assert.equal(existsSync(backup), true, "Backup muss existieren");
      assert.match(readFileSync(backup, "utf8"), /"c"/, "Backup haelt den Stand VOR der Migration");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fasst reaction-ledger und behavior-cards NICHT an — record-index und Vektor-Sidecar führt hier niemand nach", () => {
    const root = makeTempDir("neo-migrate-capped-");
    const workspaces = join(root, "workspaces");
    try {
      writeJsonl(join(workspaces, CANONICAL), "episodes.jsonl", [episode("c")]);
      writeJsonl(join(workspaces, CANONICAL), "reaction-ledger.jsonl", [{ id: "react_aktuell", agentId: "bernhardine" }]);
      writeJsonl(join(workspaces, "bernhardine"), "episodes.jsonl", [episode("a")]);
      writeJsonl(join(workspaces, "bernhardine"), "reaction-ledger.jsonl", [{ id: "react_alt", agentId: "bernhardine" }]);

      const [plan] = planMigration(workspaces).plans;
      const report = migrateWorkspace(workspaces, plan, { apply: true, stamp: "capped" });

      assert.equal(report.reactions, undefined, "reactions darf gar nicht erst im Report auftauchen");
      assert.equal(report.behavior, undefined, "behavior darf gar nicht erst im Report auftauchen");
      assert.deepEqual(readEpisodeIds(workspaces).sort(), ["a", "c"], "Episoden werden sehr wohl migriert");

      const reactions = readFileSync(join(workspaces, CANONICAL, "reaction-ledger.jsonl"), "utf8");
      assert.match(reactions, /react_aktuell/);
      assert.doesNotMatch(reactions, /react_alt/, "Legacy-Reaktionen duerfen nicht uebernommen werden");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

it("N60-A-6 the migrated records are put in by time, current ones stay in the window of the readers", () => {
  const at = (day) => new Date(Date.UTC(2026, 0, day)).toISOString();
  const { root, workspaces } = fixture({
    gen1: Array.from({ length: 120 }, (_, i) => episode(`old-${i}`, "bernhardine", at(i))),
    gen2: [episode("between", "bernhardine", at(205)), { id: "undated", agentId: "bernhardine" }],
    gen3: Array.from({ length: 5 }, (_, i) => episode(`new-${i}`, "bernhardine", at(200 + i * 2))),
  });
  const path = join(workspaces, CANONICAL, "episodes.jsonl");
  const [first, ...rest] = readFileSync(path, "utf8").split("\n");
  // Spelling, an unreadable line and a missing line end are kept.
  const own = [first.replace("{", "{ "), "{ broken \u00e4", ...rest.filter(Boolean)];
  writeFileSync(path, own.join("\n"));
  const [plan] = planMigration(workspaces).plans;
  const reader = createNeoStore(root, KEY, { readOnly: true });
  const requester = { requesterAgentId: "bernhardine", agentId: "bernhardine" };
  assert.equal(migrateWorkspace(workspaces, plan, { apply: true, stamp: "order" }).episodes.added, 122);
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  assert.deepEqual(lines.filter((line) => own.includes(line)), own);
  const ids = readFileSync(path, "utf8").match(/(?<="id":")[^"]+/g);
  assert.deepEqual([ids[0], ids[1], ids[120]], ["undated", "old-0", "old-119"]);
  assert.deepEqual(ids.slice(-6), ["new-0", "new-1", "new-2", "between", "new-3", "new-4"]);
  assert.equal(reader.readEpisodes(100, requester).filter(({ id }) => id.startsWith("new-")).length, 5);
});

it("N60-A-8 graph edges have no ID and are migrated all the same, once", () => {
  const { root, workspaces } = fixture({ gen1: [episode("a")], gen3: [episode("c")] });
  const edge = (source, day) => ({ source, target: "t", type: "semantic", strength: 0.9, agentId: "bernhardine", createdAt: `2026-0${day}-01T00:00:00.000Z` });
  writeJsonl(join(workspaces, "bernhardine"), "memory-graph.jsonl", [edge("m1", 1), edge("m2", 2), edge("shared", 3)]);
  writeJsonl(join(workspaces, KEY), "memory-graph.jsonl", [edge("shared", 3)]);
  writeJsonl(join(workspaces, CANONICAL), "memory-graph.jsonl", [edge("m9", 9)]);
  const [plan] = planMigration(workspaces).plans;
  assert.deepEqual(migrateWorkspace(workspaces, plan).graph, { existing: 1, wouldAdd: 3 });
  assert.deepEqual(migrateWorkspace(workspaces, plan, { apply: true, stamp: "t1" }).graph, { existing: 1, wouldAdd: 3, added: 3 });
  assert.deepEqual(migrateWorkspace(workspaces, plan, { apply: true, stamp: "t2" }).graph, { existing: 4, wouldAdd: 0 });
  const stored = readFileSync(join(workspaces, CANONICAL, "memory-graph.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).source);
  assert.deepEqual(stored, ["m1", "m2", "shared", "m9"]);
  rmSync(root, { recursive: true, force: true });
});

it("N60-A-9 the newest revision of a continued episode is the one that counts after the migration", () => {
  const { root, workspaces } = fixture({
    gen1: [{ ...episode("e"), title: "first" }, { ...episode("e"), title: "continued", revision: 1 }],
    gen3: [episode("c")],
  });
  const [plan] = planMigration(workspaces).plans;
  migrateWorkspace(workspaces, plan, { apply: true, stamp: "t" });
  const episodes = createNeoStore(root, KEY, { readOnly: true }).readEpisodes(100, { requesterAgentId: "bernhardine", agentId: "bernhardine" });
  assert.equal(episodes.find(({ id }) => id === "e").title, "continued");
});

it("N53-8-28 planning and simulation keep stale temporary files", () => {
  const { workspaces } = fixture({ gen1: [episode("a")], gen3: [episode("c")] });
  const path = join(workspaces, CANONICAL, "index.123.456.tmp");
  writeFileSync(path, "old");
  utimesSync(path, 1, 1);
  const { plans } = planMigration(workspaces);
  assert.ok(existsSync(path));
  migrateWorkspace(workspaces, plans[0], { apply: false });
  assert.equal(readFileSync(path, "utf8"), "old");
});
