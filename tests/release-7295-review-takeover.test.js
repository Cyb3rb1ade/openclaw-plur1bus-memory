// Review before 7.29.5: applying many tasks and sharing the bundle's places.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { cpSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { applyApprovedReviewBundle, reviewBundleSummary, runMorningReview, updateReviewBundleItems } from "../lib/obsidian-control-room.js";
import { loadOwnedReviewBundle } from "../lib/obsidian-review-authority.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function fixture(config = {}) {
  const vaultPath = makeTempDir("takeover-vault-"), baseDbPath = makeTempDir("takeover-db-");
  const cfg = { vaultPath, ...config };
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath });
  const options = { mutationPolicy, agentId: mutationPolicy.agentId, memoryStore: async ({ item }) => ({ memoryId: "m-" + item.id }) };
  return {
    cfg, options, vaultPath, baseDbPath,
    note(rel, count, time) {
      writeFileSync(join(vaultPath, rel), `# ${rel}\n\nFact.\n\n` + Array.from({ length: count }, (_, i) => `- [ ] ${rel} step ${i}\n`).join(""));
      utimesSync(join(vaultPath, rel), time, time);
    },
    run: () => runMorningReview(cfg, options),
    record: bundleId => loadOwnedReviewBundle({ policy: mutationPolicy, bundleId }),
    taskFile: () => readFileSync(join(vaultPath, "plur1bus/tasks/task-suggestions.md"), "utf8"),
    async approved(count) {
      this.note("a.md", count, 10);
      const { bundle } = await this.run();
      await updateReviewBundleItems(cfg, bundle.bundleId, "approve", "all", options);
      return bundle.bundleId;
    },
  };
}

const steps = text => [...text.matchAll(/^- \[ \] (\S+ step \d+) /gm)].map(match => match[1]).sort();
const expected = count => Array.from({ length: count }, (_, i) => `a.md step ${i}`).sort();

test("R-01-0 a task saves the bundle once, renders no display of its own and frees the event loop", async t => {
  const f = fixture();
  const count = 20;
  const id = await f.approved(count);
  const saves = [], renders = [];
  const { renameSync, readFileSync: read } = fs;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (String(to).endsWith(join("bundles", id + ".json"))) saves.push(to);
    return renameSync(from, to);
  });
  t.mock.method(fs, "readFileSync", (path, ...args) => {
    // Each plan of the vault display compares the written file first.
    if (String(path).endsWith(id + ".md")) renders.push(path);
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let turns = 0, done = false;
  const tick = () => { turns++; if (!done) setImmediate(tick); };
  setImmediate(tick);
  const result = await applyApprovedReviewBundle(f.cfg, id, f.options);
  done = true;
  assert.equal(result.writes.tasks, count);
  assert.deepEqual(steps(f.taskFile()), expected(count));
  assert.ok(turns >= count, `only ${turns} event loop turns`);
  // One save per task plus those of the note and the closing record.
  assert.ok(saves.length <= count + 5, `${saves.length} saves`);
  assert.ok(renders.length <= 6, `${renders.length} display reads`);
});

for (const at of [1, 2, 5]) test("R-01-0 a crash before task " + at + " loses and repeats nothing", async () => {
  const f = fixture();
  const count = 6;
  const id = await f.approved(count);
  const copy = makeTempDir("takeover-crash-");
  const dirs = [[f.vaultPath, join(copy, "vault")], [f.baseDbPath, join(copy, "db")]];
  let seen = 0;
  await applyApprovedReviewBundle(f.cfg, id, { ...f.options, revalidateItem() {
    // Exactly what a killed process leaves behind, its locks aside.
    if (seen++ === at) for (const [from, to] of dirs) cpSync(from, to, { recursive: true, filter: path => !path.endsWith(".lock") });
  } });
  for (const [from, to] of dirs) {
    rmSync(from, { recursive: true });
    cpSync(to, from, { recursive: true, preserveTimestamps: true });
  }
  assert.equal(steps(f.taskFile()).length, at);
  const result = await applyApprovedReviewBundle(f.cfg, id, f.options);
  assert.deepEqual(result.blocked, []);
  assert.deepEqual(steps(f.taskFile()), expected(count));
  assert.ok(f.record(id).items.every(item => item.status === "applied" && !item.pendingTask));
  assert.equal(result.displayFailed, undefined);
  assert.match(readFileSync(join(f.vaultPath, "plur1bus/review-bundles", id + ".md"), "utf8"), /^- Status: reviewed$/m);
});

test("R-01-0 a failing item keeps every finished task and names only itself", async () => {
  const f = fixture();
  const id = await f.approved(5);
  let seen = 0;
  const result = await applyApprovedReviewBundle(f.cfg, id, { ...f.options, revalidateItem() {
    if (seen++ === 3) throw new Error("source unavailable");
  } });
  const items = f.record(id).items;
  assert.deepEqual(items.map(item => item.status), ["applied", "applied", "applied", "approved", "approved", "approved"]);
  assert.ok(items.every(item => !item.pendingTask));
  assert.deepEqual(result.partial.completed, items.slice(0, 3).map(item => item.id));
  assert.deepEqual(result.partial.failed, [items[3].id]);
  assert.equal(result.writes.tasks, 3);
});

test("R-01-0 a bundle that can no longer be saved reports each task and recovers the written ones", async t => {
  const f = fixture();
  const count = 5;
  const id = await f.approved(count);
  const { renameSync } = fs;
  let saves = 0;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (String(to).endsWith(join("bundles", id + ".json")) && ++saves > 3) throw new Error("disk full");
    return renameSync(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const { partial } = await applyApprovedReviewBundle(f.cfg, id, f.options);
  mock.mock.restore();
  syncBuiltinESMExports();
  const items = f.record(id).items.map(item => item.id);
  // The third task is in the file, but its result never reached the record.
  assert.equal(steps(f.taskFile()).length, 3);
  assert.deepEqual(partial.completed, items.slice(0, 2));
  assert.deepEqual(partial.failed, items.slice(2, 4));
  assert.deepEqual(partial.remaining, items.slice(4));
  const result = await applyApprovedReviewBundle(f.cfg, id, f.options);
  assert.equal(result.counts.recovered, 1);
  assert.deepEqual(steps(f.taskFile()), expected(count));
  assert.ok(f.record(id).items.every(item => item.status === "applied" && !item.pendingTask));
});

test("R-01-1 every note gets a place while a quarter is left, tasks share the rest in turn and the omitted ones are reported", async () => {
  const f = fixture({ maxItems: 10 });
  f.note("long.md", 30, 50);
  f.note("short.md", 1, 40);
  f.note("mid.md", 4, 30);
  for (const [i, rel] of ["x.md", "y.md", "z.md"].entries()) f.note(rel, 0, 20 - i);
  const result = await f.run();
  const targets = type => result.items.filter(item => item.type === type).map(item => item.target);
  assert.equal(result.items.length, 10);
  assert.deepEqual(targets("note_import_candidate"), ["long.md", "short.md", "mid.md", "x.md", "y.md", "z.md"]);
  assert.deepEqual(targets("task_suggestion"), ["long.md", "long.md", "short.md", "mid.md"]);
  assert.equal(result.omittedTasks, 31);
  assert.equal(f.record(result.bundle.bundleId).bundle.omittedTasks, 31);
  assert.match(reviewBundleSummary(result, "Review", { lang: "de" }), /31 weitere Aufgaben passten nicht ins Paket/);
  assert.match(reviewBundleSummary({ record: f.record(result.bundle.bundleId) }, "Review", { lang: "en" }), /31 more tasks did not fit/);
});

for (const maxItems of [1, 8, 10]) test("R-01-1 notes never lock the tasks out for good at maxItems " + maxItems, async () => {
  const f = fixture({ maxItems });
  const count = 10;
  for (let i = 0; i < count; i++) f.note(`n${i}.md`, 1, 100 - i);
  // As many files are read as the bundle has places.
  const reachable = Math.min(count, maxItems);
  const share = Math.ceil(maxItems / 4);
  for (let left = reachable; left >= 0; left -= share) {
    const result = await f.run();
    const tasks = Math.min(share, Math.max(0, left));
    assert.equal(result.items.filter(item => item.type === "task_suggestion").length, tasks);
    assert.equal(result.items.filter(item => item.type === "note_import_candidate").length, Math.min(reachable, maxItems - tasks));
    assert.equal(result.omittedTasks, Math.max(0, left - tasks));
    await updateReviewBundleItems(f.cfg, result.bundle.bundleId, "approve", "all", f.options);
    await applyApprovedReviewBundle(f.cfg, result.bundle.bundleId, f.options);
  }
  assert.equal(steps(f.taskFile()).length, reachable);
});

test("R-01-1 a bundle that holds everything reports nothing omitted", async () => {
  const f = fixture();
  f.note("a.md", 3, 10);
  const result = await f.run();
  assert.equal(result.items.length, 4);
  assert.equal(result.omittedTasks, 0);
  assert.equal("omittedTasks" in result.bundle, false);
  assert.doesNotMatch(reviewBundleSummary(result), /passten? nicht ins Paket/);
});
