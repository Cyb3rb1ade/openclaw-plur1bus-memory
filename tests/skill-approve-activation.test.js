import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeProposal, readProposals, patchProposal } from "../lib/jobs/skill-miner/proposal-writer.js";
import { activateSkillProposal, approveProposal, rejectSkillProposal } from "../lib/telegram-commands/skill-commands.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function workspace() {
  return makeTempDir("skill-activate-");
}

function seedProposal(dir, extra = {}) {
  mkdirSync(join(dir, ".adaptive-learning"), { recursive: true });
  const proposal = {
    id: "11111111-1111-4111-8111-111111111111",
    skillName: "weekly-deploy",
    skillTitle: "Weekly Deploy",
    description: "Deploy on Tuesday",
    instructions: "Backup then deploy",
    examples: ["deploy"],
    status: "pending_review",
    evidence: { memoryIds: ["11111111-2222-4333-8444-555555555501", "11111111-2222-4333-8444-555555555502", "11111111-2222-4333-8444-555555555503"], score: 4, llmConfidence: 0.9, grade: "unreviewed-legacy" },
    aclBindings: { scope: "agent-private", agentId: "agent-1", workspaceIdentity: "", ownerUserId: "" },
    ...extra,
  };
  writeProposal(dir, proposal);
  return proposal;
}

describe("skill approve activation", () => {
  it("writes SKILL.md before transitions and retries partial failures", async () => {
    const dir = workspace();
    seedProposal(dir);
    const records = {
      "11111111-2222-4333-8444-555555555501": { id: "11111111-2222-4333-8444-555555555501", epistemicStatus: "", scope: "agent-private", agentId: "agent-1" },
      "11111111-2222-4333-8444-555555555502": { id: "11111111-2222-4333-8444-555555555502", epistemicStatus: "observed", scope: "agent-private", agentId: "agent-1" },
      "11111111-2222-4333-8444-555555555503": { id: "11111111-2222-4333-8444-555555555503", epistemicStatus: "observed", scope: "agent-private", agentId: "agent-1" },
    };
    let failOnce = true;
    const applied = [];
    const first = await activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", {
      loadEvidenceRecord: async (id) => records[id],
      applyEpistemicStatus: async (id, next) => {
        if (id === "11111111-2222-4333-8444-555555555503" && failOnce) {
          failOnce = false;
          throw new Error("boom");
        }
        applied.push([id, next]);
        records[id].epistemicStatus = next;
        return { ok: true };
      },
    });
    assert.equal(existsSync(join(dir, "skills", "weekly-deploy", "SKILL.md")), true);
    assert.equal(first.partial, true);
    assert.equal(readProposals(dir)[0].status, "activation_partial");
    assert.deepEqual(applied, [["11111111-2222-4333-8444-555555555501", "observed"], ["11111111-2222-4333-8444-555555555502", "corroborated"]]);

    const second = await activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", {
      loadEvidenceRecord: async (id) => records[id],
      applyEpistemicStatus: async (id, next) => {
        applied.push([id, next]);
        records[id].epistemicStatus = next;
        return { ok: true };
      },
    });
    assert.equal(second.partial, false);
    assert.equal(readProposals(dir)[0].status, "active");
    assert.ok(applied.some((pair) => pair[0] === "11111111-2222-4333-8444-555555555503" && pair[1] === "corroborated"));
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not transition when SKILL.md write cannot happen", async () => {
    const dir = workspace();
    seedProposal(dir, { skillName: "blocked" });
    const skillDir = join(dir, "skills");
    writeFileSync(skillDir, "not-a-dir", "utf8");
    let applied = 0;
    await assert.rejects(() => activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", {
      applyEpistemicStatus: async () => {
        applied += 1;
        return { ok: true };
      },
    }));
    assert.equal(applied, 0);
    assert.equal(readProposals(dir)[0].status, "pending_review");
    rmSync(dir, { recursive: true, force: true });
  });

  it("persists the intended transition before apply so retry cannot double-step", async () => {
    const dir = workspace();
    seedProposal(dir);
    const records = {
      "11111111-2222-4333-8444-555555555501": { id: "11111111-2222-4333-8444-555555555501", epistemicStatus: "observed", scope: "agent-private", agentId: "agent-1" },
      "11111111-2222-4333-8444-555555555502": { id: "11111111-2222-4333-8444-555555555502", epistemicStatus: "corroborated", scope: "agent-private", agentId: "agent-1" },
      "11111111-2222-4333-8444-555555555503": { id: "11111111-2222-4333-8444-555555555503", epistemicStatus: "invalidated", scope: "agent-private", agentId: "agent-1" },
    };
    patchProposal(dir, "11111111-1111-4111-8111-111111111111", {
      status: "activation_partial",
      activation: {
        skillPath: join(dir, "skills", "weekly-deploy", "SKILL.md"),
        evidence: {
          "11111111-2222-4333-8444-555555555501": { ok: false, reason: "pending", from: "", to: "observed" },
        },
      },
    });
    mkdirSync(join(dir, "skills", "weekly-deploy"), { recursive: true });
    writeFileSync(join(dir, "skills", "weekly-deploy", "SKILL.md"), "# already written\n");
    let applied = [];
    const again = await activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", {
      loadEvidenceRecord: async (id) => records[id],
      applyEpistemicStatus: async (id, next) => {
        applied.push([id, next]);
        return { ok: true };
      },
    });
    assert.equal(again.partial, false);
    assert.deepEqual(applied, []);
    assert.equal(records["11111111-2222-4333-8444-555555555501"].epistemicStatus, "observed");
    rmSync(dir, { recursive: true, force: true });
  });

  it("skips foreign records and does not change epistemic on reject", async () => {
    const dir = workspace();
    seedProposal(dir);
    const first = await activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", {
      loadEvidenceRecord: async () => null,
      applyEpistemicStatus: async () => ({ ok: true }),
    });
    assert.equal(first.partial, true);
    const rejectDir = workspace();
    seedProposal(rejectDir);
    const rejected = rejectSkillProposal(rejectDir, "11111111-1111-4111-8111-111111111111");
    assert.equal(rejected.ok, true);
    assert.equal(readProposals(rejectDir)[0].status, "rejected");
    rmSync(dir, { recursive: true, force: true });
    rmSync(rejectDir, { recursive: true, force: true });
  });
});

describe("T-U2: approving an extension of an archived Workshop skill", () => {
  for (const lang of ["de", "en"]) {
    it(`tells (${lang}) which skill is archived instead of the generic apply failure`, async () => {
      const dir = workspace();
      // An extension needs its base proposal to pass writeProposal; the ledger line is written directly.
      mkdirSync(join(dir, ".adaptive-learning"), { recursive: true });
      writeFileSync(join(dir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
        id: "11111111-1111-4111-8111-111111111111",
        skillName: "weekly-deploy",
        skillTitle: "Weekly Deploy",
        instructions: "Backup then deploy",
        updateOf: "22222222-2222-4222-8222-222222222222",
        agentId: "main",
        status: "pending_review",
        evidence: { memoryIds: [], score: 4, llmConfidence: 0.9, grade: "unreviewed-legacy" },
        openClawWorkshop: { proposalId: "draft-1", revisionHash: "a".repeat(64), status: "pending", operation: "update", baseContentHash: "b".repeat(64) },
      })}\n`, "utf8");
      let applyCalls = 0;
      const skillWorkshop = {
        async inspectProposal() {
          return { proposalId: "draft-1", skillName: "weekly-deploy", revisionHash: "a".repeat(64), status: "pending", targetArchived: true };
        },
        async applyProposal() { applyCalls++; return { proposalId: "draft-1", status: "applied" }; },
      };
      const result = await approveProposal(dir, "11111111-1111-4111-8111-111111111111", { lang, skillWorkshop, agentId: "main" });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "workshop_target_archived");
      assert.match(result.text, /weekly-deploy/);
      assert.match(result.text, lang === "de" ? /archiviert/ : /archived/);
      assert.doesNotMatch(result.text, /apply failed|abgebrochen: OpenClaw/);
      assert.equal(applyCalls, 0);
      assert.equal(readProposals(dir)[0].status, "pending_review");
    });
  }
});
