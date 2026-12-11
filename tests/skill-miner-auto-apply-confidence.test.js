import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { runSkillMiner } from "../lib/jobs/skill-miner.js";
import { readProposals } from "../lib/jobs/skill-miner/proposal-writer.js";
import { DASHBOARD_SETTINGS, GUARDED_SETTING_IDS, parseSettingValue, dashboardSetting } from "../lib/dashboard-settings.js";
import { projectSkillWorkshop } from "../lib/control-plane-projection.js";
import { EXPERIENCE_FEATURES, EXPERIENCE_VALUES } from "../lib/setup/experience-levels.js";
import { loadEngineConfigSchema } from "../engine/config/engine-config-schema.js";
import { activateSkillProposal } from "../lib/telegram-commands/skill-commands.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const REVISION = "b".repeat(64);

const candidateResponse = (confidence) => JSON.stringify({
  skillName: "verify-weekly-releases", skillTitle: "Verify Weekly Releases", description: "Use the release checklist.",
  instructions: "Run and inspect the release checklist before deploying.", benefit: "Saves one failed deploy per month.",
  examples: ["Verify the weekly release"], confidence, category: "workflow",
});

function mockDb(statuses = ["corroborated", "trusted"]) {
  const now = Date.now();
  const rows = statuses.map((epistemicStatus, index) => ({
    id: `memory-${index}`, text: "Always verify weekly releases with the same release checklist", category: "workspace_rule",
    origin: "dm", epistemicStatus, retrievalCount: 2, createdAt: now, status: "active",
  }));
  return { async init() {}, table: { query() { return { limit() { return this; }, async toArray() { return rows; } }; } } };
}

function run(dir, { confidence = 0.7, min, statuses, logs = [], extra = {} } = {}) {
  const activated = [];
  const logger = { warn: (m) => logs.push(m), info: () => {}, debug: () => {} };
  return runSkillMiner(mockDb(statuses), "agent-a", {
    workspaceDir: dir, workspaceKey: "workspace-a", cutoffState: { ok: true, since: 0, legacyOpen: true },
    callLlm: async () => candidateResponse(confidence), llmCfg: { model: "test" }, requireSkillWorkshop: true, logger,
    skillWorkshop: { async createProposal() { return { proposalId: "verify-weekly-releases-20260913", revisionHash: REVISION, status: "pending", skillName: "verify-weekly-releases" }; } },
    autoApply: true,
    ...(min === undefined ? {} : { autoApplyMinConfidence: min }),
    activateProposal: async (proposal) => { activated.push(proposal.skillName); return { ok: true, status: "active" }; },
    ...extra,
  }).then((result) => ({ result, activated }));
}

describe("T-C: optional auto-apply confidence floor", () => {
  it("T-C1 without the key a 0.61 confidence with eligible evidence applies as before", async () => {
    const dir = makeTempDir("conf-");
    const { result, activated } = await run(dir, { confidence: 0.61 });
    assert.equal(result.autoApplied, 1);
    assert.equal(result.autoApplySkippedConfidence, 0);
    assert.deepEqual(activated, ["verify-weekly-releases"]);
    assert.equal(readProposals(dir)[0].evidence.autoApplyHold, undefined);
  });

  it("T-C2 below the floor nothing applies, the hold is recorded and the eligibility fields stay untouched", async () => {
    const dir = makeTempDir("conf-");
    const logs = [];
    const { result, activated } = await run(dir, { confidence: 0.7, min: 0.8, logs });
    assert.equal(activated.length, 0);
    assert.equal(result.autoApplySkippedConfidence, 1);
    const [stored] = readProposals(dir);
    assert.equal(stored.status, "pending_review");
    assert.equal(stored.evidence.autoApplyHold, "low_confidence_for_auto_apply");
    assert.equal(stored.evidence.autoApplyMinConfidence, 0.8);
    assert.equal(stored.evidence.autoApplyEligible, true);
    assert.ok(logs.some((line) => /low_confidence_for_auto_apply: 0\.7 < 0\.8/.test(line)));
  });

  it("T-C3 a confidence equal to or above the floor applies", async () => {
    for (const confidence of [0.8, 0.95]) {
      const { result } = await run(makeTempDir("conf-"), { confidence, min: 0.8 });
      assert.equal(result.autoApplied, 1, String(confidence));
    }
  });

  it("T-C4 high confidence never replaces the evidence rule", async () => {
    const dir = makeTempDir("conf-");
    const { result, activated } = await run(dir, { confidence: 0.99, min: 0.8, statuses: ["observed", "observed"] });
    assert.equal(activated.length, 0);
    assert.equal(result.autoApplySkippedReview, 1);
    assert.equal(result.autoApplySkippedConfidence, 0, "the evidence rule wins and is the reported reason");
  });

  it("T-C6 a non-finite floor input means off, and a candidate without a usable confidence never gets past a floor", async () => {
    const { result } = await run(makeTempDir("conf-"), { confidence: 0.7, min: Number.NaN });
    assert.equal(result.autoApplied, 1, "NaN is not a floor");
  });
});

describe("T-C5: second lock in activateSkillProposal", () => {
  const LIVE = "---\nname: weekly-deploy\ndescription: \"live\"\n---\n\n# Weekly deploy\n";
  async function bound(llmConfidence) {
    const dir = makeTempDir("conf-");
    const host = createFakeWorkshopHost({ rootDir: join(makeTempDir("fake-workshop-"), "workshop-skills"), live: {} });
    const published = await host.client.createProposal({
      agentId: "main",
      proposal: { id: "11111111-1111-4111-8111-111111111111", agentId: "main", skillName: "weekly-deploy", skillTitle: "Weekly deploy", description: "d", instructions: "Backup then deploy.", benefit: "b", evidence: {} },
    });
    mkdirSync(join(dir, ".adaptive-learning"), { recursive: true });
    appendFileSync(join(dir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
      id: "11111111-1111-4111-8111-111111111111", agentId: "main", skillName: "weekly-deploy", skillTitle: "Weekly deploy", description: "d",
      instructions: "Backup then deploy.", status: "pending_review",
      evidence: { memoryIds: ["m1"], llmConfidence, grade: "corroborated", autoApplyEligible: true },
      aclBindings: { scope: "agent-private", agentId: "main", workspaceIdentity: "", ownerUserId: "" },
      openClawWorkshop: { proposalId: published.proposalId, revisionHash: published.revisionHash, status: "pending", operation: "create" },
    })}\n`);
    return { dir, host };
  }
  const base = (host, extra) => ({ agentId: "main", skillWorkshop: host.client, loadEvidenceRecord: async () => null, applyEpistemicStatus: async () => ({ ok: true }), ...extra });

  it("T-C5 an unattended activation below the floor is refused with its own reason, a human approval ignores the floor", async () => {
    const { dir, host } = await bound(0.5);
    const refused = await activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", base(host, { autoApply: true, autoApplyEvidence: "reviewed", autoApplyMinConfidence: 0.8 }));
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "low_confidence_for_auto_apply");
    assert.equal(readProposals(dir)[0].status, "pending_review");
    assert.equal(host.count("applyDraft"), 0);
    const human = await activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", base(host, { autoApplyMinConfidence: 0.8 }));
    assert.equal(human.ok, true, `a human approval ignores the floor: ${JSON.stringify(human)}`);
  });

  it("an unattended activation at the floor passes, and a missing confidence fails closed", async () => {
    const atFloor = await bound(0.8);
    const ok = await activateSkillProposal(atFloor.dir, "11111111-1111-4111-8111-111111111111", base(atFloor.host, { autoApply: true, autoApplyEvidence: "reviewed", autoApplyMinConfidence: 0.8 }));
    assert.equal(ok.ok, true);
    const missing = await bound(undefined);
    const refused = await activateSkillProposal(missing.dir, "11111111-1111-4111-8111-111111111111", base(missing.host, { autoApply: true, autoApplyEvidence: "reviewed", autoApplyMinConfidence: 0.8 }));
    assert.equal(refused.reason, "low_confidence_for_auto_apply");
  });
});

describe("T-C7..C9: normalization, schema, settings, projection", () => {
  it("T-C8 schema default is null, the row is guarded and optional, and no experience level mentions the key", () => {
    const node = loadEngineConfigSchema().properties.skillMiner.properties.autoApplyMinConfidence;
    assert.equal(node.default, null);
    assert.equal(node.minimum, 0);
    assert.equal(node.maximum, 1);
    assert.ok(GUARDED_SETTING_IDS.has("skillMiner.autoApplyMinConfidence"));
    const setting = dashboardSetting("skillMiner.autoApplyMinConfidence");
    assert.equal(parseSettingValue(setting, "").value, null, "empty removes the key");
    assert.equal(parseSettingValue(setting, "0.8").value, 0.8);
    assert.equal(parseSettingValue(setting, "1.5").ok, false);
    const blob = JSON.stringify([EXPERIENCE_FEATURES, EXPERIENCE_VALUES]);
    assert.equal(/autoApplyMinConfidence|hostSync/.test(blob), false);
    assert.ok(DASHBOARD_SETTINGS.some((entry) => entry.id === "skillMiner.hostSync.enabled" && entry.defaultValue === false));
  });

  it("T-C9 the projection carries the hold reason and the floor", () => {
    const view = projectSkillWorkshop({ workspaces: [{ id: "w", agents: [{ agentId: "main", proposals: [{
      id: "11111111-1111-4111-8111-111111111111", status: "pending_review", skillName: "x",
      evidence: { llmConfidence: 0.62, autoApplyHold: "low_confidence_for_auto_apply", autoApplyMinConfidence: 0.8 },
    }] }] }] });
    const proposal = view.workspaces[0].agents[0].proposals[0];
    assert.equal(proposal.autoApplyHold, "low_confidence_for_auto_apply");
    assert.equal(proposal.autoApplyMinConfidence, 0.8);
    assert.equal(proposal.confidence, 0.62);
  });
});
