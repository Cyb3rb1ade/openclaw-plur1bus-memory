import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { buildProjectHub } from "../lib/obsidian/project-hub-builder.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function hub() {
  const vaultPath = makeTempDir("project-vault-");
  const mutationPolicy = confirmedObsidianPolicy({
    baseDbPath: makeTempDir("project-db-"), command: ["project-hub", "Atlas", "--refresh"],
  });
  const refresh = (goal, policy = mutationPolicy) => buildProjectHub({ vaultPath }, "Atlas", { mutationPolicy: policy, goal });
  assert.equal(refresh("Before").generated.length, 8);
  const relative = "project-hubs/Atlas/index.md";
  return { refresh, relative, path: join(vaultPath, "plur1bus", relative) };
}

for (const eol of ["\n", "\r\n"]) {
  test(`project refresh preserves nested YAML, comments and surrounding notes with ${JSON.stringify(eol)}`, () => {
    const { refresh, path } = hub();
    const before = readFileSync(path, "utf8").replace("project: Atlas", "project: Atlas # keep\nmanual:\n  tags: [one, two]\n# note")
      .replaceAll("\n", eol) + eol + "Personal notes";
    writeFileSync(path, before);
    assert.equal(refresh("After").ok, true);
    const after = readFileSync(path, "utf8");
    assert.ok(after.startsWith(before.slice(0, before.indexOf("<!--"))));
    assert.ok(after.endsWith(eol + "Personal notes"));
    assert.match(after, /- After/);
    assert.doesNotMatch(after, /- Before/);
    assert.equal(refresh("After").ok, true);
    assert.equal(readFileSync(path, "utf8"), after);
  });
}

test("project refresh refuses a file with no verified project block", () => {
  const { refresh, relative, path } = hub();
  const manual = "---\ntitle: Private\n---\n# Notes";
  writeFileSync(path, manual);
  const result = refresh("After");
  assert.equal(readFileSync(path, "utf8"), manual);
  assert.equal(result.ok, false);
  assert.deepEqual(result.conflicts, [relative]);
  assert.ok(!result.generated.includes(relative));
});

test("7.29.7 an unedited hub without a receipt is taken over, with a copy of each file", () => {
  const { refresh, path } = hub();
  const before = readFileSync(path);
  const baseDbPath = makeTempDir("other-db-");
  const other = confirmedObsidianPolicy({ baseDbPath, command: ["project-hub", "Atlas", "--refresh"] });
  const result = refresh("After", other);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.generated.length, 8);
  assert.notDeepEqual(readFileSync(path), before);
  const root = join(baseDbPath, ".plur1bus-authority", "legacy-exports");
  const copies = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  assert.equal(copies.length, 8);
  assert.ok(copies.some(entry => readFileSync(join(entry.parentPath, entry.name)).equals(before)));
});

test("N30-5-5: project totals include closed tasks without calling them open", () => {
  const vaultPath = makeTempDir("project-vault-");
  const mutationPolicy = confirmedObsidianPolicy({
    baseDbPath: makeTempDir("project-db-"), command: ["project-hub", "Atlas", "--refresh"],
  });
  buildProjectHub({ vaultPath }, "Atlas", {
    mutationPolicy, records: [{ type: "task", id: "finished", summary: "Atlas", status: "closed" }],
  });
  assert.match(readFileSync(join(vaultPath, "plur1bus/project-hubs/Atlas/index.md"), "utf8"), /Related records: 1/);
});

test("N35-5-4 incomplete project records retain a readable name and date fallback", () => {
  const vaultPath = makeTempDir("project-vault-");
  const mutationPolicy = confirmedObsidianPolicy({
    baseDbPath: makeTempDir("project-db-"), command: ["project-hub", "Atlas", "--refresh"],
  });
  buildProjectHub({ vaultPath }, "Atlas", { mutationPolicy, records: [
    { id: "atlas-plan", plur1bus_type: "decision", status: "pending" },
    { path: "records/decisions/Atlas.md", plur1bus_type: "decision" },
  ] });
  const read = name => readFileSync(join(vaultPath, "plur1bus/project-hubs/Atlas", name + ".md"), "utf8");
  assert.match(read("decisions"), /atlas-plan: pending/);
  assert.match(read("decisions"), /Atlas.md: unknown/);
  assert.match(read("timeline"), /undated: atlas-plan/);
  assert.match(read("open-questions"), /atlas-plan/);
  assert.doesNotMatch(read("timeline") + read("decisions"), /undefined/);
});

test("N45-5-2 N49-5-6 N45-5-7 keep distinct project names and omit closed questions", async () => {
  const { generateProjectHub } = await import("../lib/obsidian-control-room.js");
  const vaultPath = makeTempDir("project-vault-");
  const cfg = { vaultPath, allowWrite: true };
  const mutationPolicy = confirmedObsidianPolicy({
    baseDbPath: makeTempDir("project-db-"), command: ["project-hub", "Atlas", "--refresh"],
  });
  const projects = ["c++", "c#"];
  const records = projects.flatMap((topic, index) => ["resolved", "pending"].map(status => ({
    type: "decision", id: status + index, status, summary: topic + " All questions answered",
  })));
  records.push({ type: "decision", id: "budget", status: "active", summary: "c++ spending report" });
  const slugs = [];
  for (const topic of projects) {
    const flat = generateProjectHub(cfg, topic, { mutationPolicy, records });
    const nested = buildProjectHub(cfg, topic, { mutationPolicy, records });
    assert.ok(flat.ok && nested.ok);
    assert.equal(flat.path, "plur1bus/project-hubs/" + nested.slug + ".md");
    slugs.push(nested.slug);
  }
  assert.notEqual(slugs[0], slugs[1]);
  for (const [i, slug] of slugs.entries()) {
    const root = join(vaultPath, "plur1bus/project-hubs", slug);
    assert.ok(readFileSync(root + ".md", "utf8").includes("# " + projects[i]));
    assert.ok(readFileSync(join(root, "index.md"), "utf8").includes("# Project: " + projects[i]));
    const questions = readFileSync(join(root, "open-questions.md"), "utf8");
    assert.ok(questions.includes("pending" + i));
    assert.doesNotMatch(questions, /resolved|budget/);
  }
});
