import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("T-B18: docs carry the skill default", () => {
  it("the sync doc has the default section with both values, the three places, revert and the restart", () => {
    const doc = read("docs/skill-workshop-sync.md");
    assert.match(doc, /## Default: PLUR1BUS leads/);
    for (const needle of ["autonomous.mode", "hostSync.enabled", "/plur1bus setup skills", "revert", "skill.default.apply", "skill-default-notice.json", "afterWrite", "Schema-Default", "false"]) {
      assert.ok(doc.includes(needle), needle);
    }
    assert.match(doc, /Nicht gemessen/);
  });
  it("the selftest doc names both warnings", () => {
    const doc = read("docs/selftest.md");
    assert.match(doc, /skill-curator-auto/);
    assert.match(doc, /skill-sync-off/);
  });
  it("the configuration doc separates display and auto-apply and keeps the default false", () => {
    const doc = read("docs/configuration.md");
    assert.match(doc, /hostSkillWorkshopEffectiveMode/);
    assert.match(doc, /Der Schema-Default bleibt `false`/);
  });
  it("AGENTS.md and the changelog mention it", () => {
    assert.match(read("AGENTS.md"), /## Skill default \(7\.27\.0\)/);
    assert.match(read("CHANGELOG.md"), /PLUR1BUS führt/);
  });
});
