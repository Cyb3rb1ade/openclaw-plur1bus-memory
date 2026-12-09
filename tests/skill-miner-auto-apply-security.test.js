import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { describe, it } from "node:test";

import { runSkillMiner } from "../lib/jobs/skill-miner.js";
import {
  assessAutoApplyEvidenceEligibility,
  isAutoApplyAuthorizedProposal,
} from "../lib/jobs/skill-miner/evidence-aggregator.js";
import { readProposals, writeProposal } from "../lib/jobs/skill-miner/proposal-writer.js";
import { activateSkillProposal } from "../lib/telegram-commands/skill-commands.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const REVISION = "d".repeat(64);
const PROPOSAL_ID = "77777777-7777-4777-8777-777777777777";

function mockDbWith(rows) {
  return {
    async init() {},
    table: {
      async schema() {
        return {
          fields: ["id", "text", "status", "category", "createdAt", "epistemicStatus", "sourceMessageRole", "scope", "origin"]
            .map((name) => ({ name })),
        };
      },
      query() {
        let clause = "";
        return {
          where(next) { clause = String(next || ""); return this; },
          limit() { return this; },
          offset() { return this; },
          async toArray() {
            if (!clause.includes("category =") && clause.includes("epistemicStatus = ''") && clause.includes("createdAt >=")) {
              const m = clause.match(/createdAt >= (\d+)/);
              const cutoff = m ? Number(m[1]) : 0;
              return rows.filter((row) => (row.epistemicStatus || "") === "" && Number(row.createdAt || 0) >= cutoff);
            }
            return rows;
          },
        };
      },
    },
  };
}

function workshopStub() {
  return {
    async createProposal() {
      return {
        proposalId: "verify-weekly-releases-20261208",
        revisionHash: REVISION,
        status: "pending",
        skillName: "verify-weekly-releases",
      };
    },
  };
}

function candidateResponse() {
  return JSON.stringify({
    skillName: "verify-weekly-releases",
    skillTitle: "Verify Weekly Releases",
    description: "Use the release checklist.",
    instructions: "Run and inspect the release checklist before deploying.",
    benefit: "Prevents broken deploys.",
    examples: ["Verify the weekly release"],
    confidence: 0.92,
    category: "workflow",
  });
}

function minerOptions(dir, extra = {}) {
  return {
    workspaceDir: dir,
    workspaceKey: "workspace-a",
    cutoffState: { ok: true, since: Date.now() + 60_000, legacyOpen: true },
    callLlm: async () => candidateResponse(),
    llmCfg: { model: "test" },
    requireSkillWorkshop: true,
    skillWorkshop: workshopStub(),
    autoApply: true,
    ...extra,
  };
}

describe("7.23.2: skill-miner auto-apply security boundary (MCP06)", () => {
  it("fails closed to propose when skills.workshop.autonomous.mode is missing or unrecognized", () => {
    const src = readFileSync(new URL("../engine/create-engine.js", import.meta.url), "utf8");
    const match = src.match(/const hostSkillWorkshopMode = \(\) => \{[\s\S]*?\};/u);
    assert.ok(match, "hostSkillWorkshopMode helper must exist in engine/create-engine.js");
    assert.match(
      match[0],
      /mode === "auto" \|\| mode === "off" \|\| mode === "propose" \? mode : "propose"/u,
      "missing or unknown host autonomous mode must default fail-closed to propose",
    );
  });

  it("blocks auto-apply for observed-only, group-derived, and legacy-unreviewed evidence", () => {
    assert.deepEqual(assessAutoApplyEvidenceEligibility([]), {
      eligible: false,
      reason: "missing_evidence",
    });
    assert.deepEqual(
      assessAutoApplyEvidenceEligibility([
        { epistemicStatus: "observed", origin: "dm", sourceMessageRole: "user" },
      ]),
      { eligible: false, reason: "unreviewed_evidence" },
    );
    assert.deepEqual(
      assessAutoApplyEvidenceEligibility([
        { epistemicStatus: "", origin: "dm", sourceMessageRole: "user" },
      ]),
      { eligible: false, reason: "unreviewed_evidence" },
    );
    assert.deepEqual(
      assessAutoApplyEvidenceEligibility([
        { epistemicStatus: "corroborated", origin: "group", sourceMessageRole: "user" },
      ]),
      { eligible: false, reason: "group_evidence" },
    );
    assert.deepEqual(
      assessAutoApplyEvidenceEligibility([
        {
          epistemicStatus: "trusted",
          origin: "dm",
          sourceSessionKey: "agent:main:telegram:group:-100123456",
          sourceMessageRole: "user",
        },
      ]),
      { eligible: false, reason: "group_evidence" },
    );
    assert.deepEqual(
      assessAutoApplyEvidenceEligibility([
        { epistemicStatus: "corroborated", origin: "cron", sourceMessageRole: "user" },
      ]),
      { eligible: false, reason: "non_direct_user_evidence" },
    );
    assert.deepEqual(
      assessAutoApplyEvidenceEligibility([
        { epistemicStatus: "corroborated", origin: "dm", sourceMessageRole: "user" },
        { epistemicStatus: "trusted", origin: "dm", sourceMessageRole: "user" },
      ]),
      { eligible: true, reason: "trusted_direct_evidence" },
    );
  });

  it("skips auto-apply in runSkillMiner when evidence is observed-only", async (t) => {
    const dir = makeTempDir("plur1bus-mcp06-observed-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const now = Date.now();
    const rows = [0, 1].map((index) => ({
      id: `obs-${index}`,
      text: "Always verify weekly releases with the same release checklist",
      category: "workspace_rule",
      origin: "dm",
      epistemicStatus: "observed",
      sourceMessageRole: "user",
      retrievalCount: 3,
      createdAt: now,
      status: "active",
    }));
    let activateCalls = 0;
    const result = await runSkillMiner(mockDbWith(rows), "agent-a", minerOptions(dir, {
      activateProposal: async () => { activateCalls += 1; return { ok: true }; },
    }));
    assert.equal(result.proposalsCreated, 1);
    assert.equal(result.autoApplied, 0);
    assert.equal(result.autoApplySkippedReview, 1);
    assert.equal(activateCalls, 0, "observed-only evidence must wait for owner approval");
    const stored = readProposals(dir)[0];
    assert.equal(stored.status, "pending_review");
    assert.equal(stored.evidence.autoApplyEligible, false);
    assert.equal(stored.evidence.autoApplyEligibilityReason, "unreviewed_evidence");
  });

  it("skips auto-apply in runSkillMiner when evidence originates from a group chat", async (t) => {
    const dir = makeTempDir("plur1bus-mcp06-group-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const now = Date.now();
    const rows = [
      {
        id: "grp-0",
        text: "Always verify weekly releases with the same release checklist",
        category: "workspace_rule",
        origin: "group",
        epistemicStatus: "corroborated",
        sourceMessageRole: "user",
        retrievalCount: 3,
        createdAt: now,
        status: "active",
      },
      {
        id: "grp-1",
        text: "Always verify weekly releases with the same release checklist",
        category: "workspace_rule",
        origin: "dm",
        epistemicStatus: "trusted",
        sourceMessageRole: "user",
        retrievalCount: 3,
        createdAt: now,
        status: "active",
      },
    ];
    let activateCalls = 0;
    const result = await runSkillMiner(mockDbWith(rows), "agent-a", minerOptions(dir, {
      activateProposal: async () => { activateCalls += 1; return { ok: true }; },
    }));
    assert.equal(result.proposalsCreated, 1);
    assert.equal(result.autoApplied, 0);
    assert.equal(result.autoApplySkippedReview, 1);
    assert.equal(activateCalls, 0, "group-derived evidence must never auto-apply");
    const stored = readProposals(dir)[0];
    assert.equal(stored.status, "pending_review");
    assert.equal(stored.evidence.autoApplyEligible, false);
    assert.equal(stored.evidence.autoApplyEligibilityReason, "group_evidence");
  });

  it("skips auto-apply in runSkillMiner for legacy unreviewed evidence", async (t) => {
    const dir = makeTempDir("plur1bus-mcp06-legacy-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const past = Date.now() - 86_400_000;
    const rows = [0, 1, 2].map((index) => ({
      id: `leg-${index}`,
      text: "Always verify weekly releases with the same release checklist",
      category: "workspace_rule",
      origin: "dm",
      epistemicStatus: "",
      sourceMessageRole: "user",
      retrievalCount: 3,
      createdAt: past,
      status: "active",
    }));
    let activateCalls = 0;
    const result = await runSkillMiner(mockDbWith(rows), "agent-a", minerOptions(dir, {
      activateProposal: async () => { activateCalls += 1; return { ok: true }; },
    }));
    assert.equal(result.proposalsCreated, 1);
    assert.equal(result.autoApplied, 0);
    assert.equal(result.autoApplySkippedReview, 1);
    assert.equal(activateCalls, 0, "legacy unreviewed evidence must wait for owner approval");
  });

  it("refuses unattended applyProposal in activateSkillProposal without eligible evidence, while allowing interactive owner approval", async (t) => {
    const dir = makeTempDir("plur1bus-mcp06-activate-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeProposal(dir, {
      id: PROPOSAL_ID,
      skillName: "weekly-deploy",
      skillTitle: "Weekly Deploy",
      status: "pending_review",
      agentId: "agent-a",
      evidence: { memoryIds: ["m1"], grade: "observed", autoApplyEligible: false },
      openClawWorkshop: { proposalId: "weekly-deploy-1", revisionHash: REVISION, status: "pending" },
    });

    let applyCalls = 0;
    const workshop = {
      async inspectProposal() {
        return { proposalId: "weekly-deploy-1", revisionHash: REVISION, status: "pending", skillName: "weekly-deploy" };
      },
      async applyProposal() {
        applyCalls += 1;
        return {
          proposalId: "weekly-deploy-1",
          status: "applied",
          targetSkillFile: `${dir}/agent/workshop-skills/weekly-deploy/SKILL.md`,
        };
      },
    };

    assert.equal(isAutoApplyAuthorizedProposal(readProposals(dir)[0]), false);

    const blockedByFlag = await activateSkillProposal(dir, PROPOSAL_ID, {
      agentId: "agent-a",
      autoApply: true,
      evidenceActorTier: "system:skill-workshop",
      skillWorkshop: workshop,
    });
    assert.equal(blockedByFlag.ok, false);
    assert.equal(blockedByFlag.reason, "auto_apply_requires_owner_review");
    assert.equal(applyCalls, 0, "Workshop applyProposal must not be invoked for ineligible unattended auto-apply");

    const blockedByTier = await activateSkillProposal(dir, PROPOSAL_ID, {
      agentId: "agent-a",
      evidenceActorTier: "system:skill-workshop",
      skillWorkshop: workshop,
    });
    assert.equal(blockedByTier.ok, false);
    assert.equal(blockedByTier.reason, "auto_apply_requires_owner_review");
    assert.equal(applyCalls, 0);

    // Interactive human owner approval succeeds on the exact same pending proposal.
    const approvedByOwner = await activateSkillProposal(dir, PROPOSAL_ID, {
      agentId: "agent-a",
      evidenceActorTier: "human",
      skillWorkshop: workshop,
    });
    assert.equal(approvedByOwner.ok, true);
    assert.equal(approvedByOwner.status, "active");
    assert.equal(applyCalls, 1);
  });
});
