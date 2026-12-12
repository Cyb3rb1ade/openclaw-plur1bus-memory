/**
 * 7.27.0: the Workshop sync is documented where operators and agents look: its own page (shipped and not ignored), the
 * configuration table, the changelog and the agent guide, and the statements that matter are on the page.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the page is shipped, not ignored and states the rules that must not drift", () => {
  assert.ok(JSON.parse(read("package.json")).files.includes("docs/skill-workshop-sync.md"));
  assert.match(read(".gitignore"), /^!docs\/skill-workshop-sync\.md$/m);
  const text = read("docs/skill-workshop-sync.md");
  for (const needle of [
    "skillMiner.hostSync.enabled", "skillMiner.hostSync.minRefreshSeconds", "skillMiner.autoApplyMinConfidence",
    "nie `beforeMs`", "skill-workshop-sync.json", "`0600`", "workshop_target_archived", "workshop_restored_not_applied",
    "apply-draft-overwrite", "skills restore <id>", "operator.admin", "skills.workshop.archive", "ohne den Schalter fragt PLUR1BUS den Host nicht öfter",
  ]) {
    assert.ok(text.toLowerCase().includes(needle.toLowerCase()), needle);
  }
});

test("configuration table, changelog and agent guide name the new keys and the sync section", () => {
  const configuration = read("docs/configuration.md");
  for (const key of ["skillMiner.hostSync.enabled", "skillMiner.hostSync.minRefreshSeconds", "skillMiner.autoApplyMinConfidence"]) assert.ok(configuration.includes(`\`${key}\``), key);
  const unreleased = read("CHANGELOG.md").split(/^## \[/m).find((section) => section.startsWith("7.27.0]"));
  assert.match(unreleased, /Skill-Workshop-Abgleich/);
  assert.match(unreleased, /Konfidenz-Schwelle/);
  assert.match(unreleased, /workshop_target_archived/);
  const agents = read("AGENTS.md");
  assert.match(agents, /^## Skill Workshop sync and archived targets \(7\.27\.0\)$/m);
  for (const needle of ["`beforeMs`", "seenChangeIds", "ownAction", "skill.restoreApprove", "skill.draft.apply", "DEPLOY_FILES"]) assert.ok(agents.includes(needle), needle);
});

test("every runtime file of the sync ships", () => {
  for (const file of ["lib/setup/skill-workshop-sync.js", "lib/setup/skill-workshop-host-actions.js"]) assert.ok(DEPLOY_FILES.includes(file), file);
});
