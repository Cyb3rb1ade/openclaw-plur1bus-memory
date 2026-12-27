// ci.yml splits the suite over parallel jobs. A shard list that does not fit its divisor,
// or another file pattern than that of `npm test`, would leave tests out without a word.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const { scripts } = JSON.parse(read("package.json"));
const workflow = read(".github/workflows/ci.yml").replaceAll("\r\n", "\n");

for (const [job, script] of [["test", "test:shard"], ["test-cross", "test:cross"]]) {
  test(`the shards of the job ${job} run every test file`, () => {
    const block = workflow.split(`\n  ${job}:\n`)[1].split(/\n {2}[a-z-]+:\n/)[0];
    const run = block.match(/run: npm run (\S+) \$\{\{ matrix\.shard \}\}\/(\d+) (.+)/);
    assert.ok(run, "the job runs one shard of the suite");
    const [, name, total, patterns] = run;
    assert.equal(name, script);
    const shards = block.match(/^ +shard: \[([\d, ]+)\]$/m)[1].split(",").map(Number);
    assert.deepEqual(shards, Array.from({ length: Number(total) }, (_, i) => i + 1));
    assert.match(block, new RegExp(`name: .*shard \\$\\{\\{ matrix\\.shard \\}\\}/${total}\\)`));
    assert.match(block, /^ +fail-fast: false$/m);
    // One row of `include` would overwrite the other in every shard.
    assert.doesNotMatch(block, /^ +include:/m);
    assert.deepEqual(patterns.match(/[^\s"]+/g), scripts.test.match(/\S+\/\*\.test\.js/g));
    // The shard follows as the argument of the last option.
    assert.match(scripts[script], /--import=\.\/tests\/helpers\/test-home\.js --test .*--test-shard$/);
  });
}
