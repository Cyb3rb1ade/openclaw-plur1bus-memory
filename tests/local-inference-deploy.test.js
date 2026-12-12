import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";

const ROOT = new URL("..", import.meta.url);

test("every runtime file of the inference core is in DEPLOY_FILES and exists", () => {
  const files = readdirSync(new URL("lib/local-inference/", ROOT)).filter(name => name.endsWith(".js")).map(name => `lib/local-inference/${name}`);
  assert.ok(files.length >= 10);
  for (const file of [...files, "scripts/localInferenceCanary.mjs"]) {
    assert.ok(DEPLOY_FILES.includes(file), `${file} missing from DEPLOY_FILES`);
    assert.ok(existsSync(new URL(file, ROOT)), file);
  }
});

test("the canary script is allowed by the .gitignore allowlist", () => {
  assert.match(readFileSync(new URL(".gitignore", ROOT), "utf8"), /^!scripts\/localInferenceCanary\.mjs$/m);
  const result = spawnSync("git", ["check-ignore", "-q", "scripts/localInferenceCanary.mjs"], { cwd: ROOT });
  assert.equal(result.status, 1, "git must not ignore the script");
});

test("the CHANGELOG mentions the instance under 7.27.0 and keeps an empty [Unreleased] above it", () => {
  const text = readFileSync(new URL("CHANGELOG.md", ROOT), "utf8");
  const release = text.slice(text.indexOf("## [7.27.0]"), text.indexOf("\n## [7.26.2]"));
  assert.match(release, /Gemeinsame Inferenz-Instanz/);
  assert.doesNotMatch(text.slice(0, text.indexOf("## [Unreleased]")), /## \[7\./);
});
