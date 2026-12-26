// Skill proposals whose Workshop draft is gone, withdrawn extensions, half-applied proposals, shown paths.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { findRelatedSkill, selectSkillCatalogue } from "../lib/jobs/skill-miner/candidate-matching.js";
import { isSkillNameBlocked, patchProposal, readProposals, writeProposal } from "../lib/jobs/skill-miner/proposal-writer.js";
import { applyControlUiWriteAction, writeResultText } from "../lib/setup/control-ui-write.js";
import { createOpenClawSkillWorkshopClient } from "../lib/setup/skill-workshop-plugin-runtime.js";
import {
  activateSkillProposal, buildSkillReviewPayload, listActiveSkills, rejectSkillProposalWithWorkshop, retireActiveSkill,
} from "../lib/telegram-commands/skill-commands.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const HASH = "a".repeat(64);
const sha = (text) => createHash("sha256").update(text).digest("hex");
const NAME = "rechnung-pruefen";

function row(over = {}) {
  return {
    id: "p1", agentId: "main", skillName: NAME, skillTitle: "Rechnung prüfen", status: "pending_review",
    description: "Eingehende Rechnungen gegen Bestellung abgleichen",
    instructions: "Rechnung öffnen, Bestellnummer suchen, Betrag vergleichen, Abweichung melden, Freigabe eintragen",
    evidence: { memoryIds: [] },
    openClawWorkshop: { proposalId: `${NAME}-12345678`, revisionHash: HASH, status: "pending" }, ...over,
  };
}

/** A 2026.12 host: skills.proposals.* retired, `list` is the answer of skills.workshop.list. */
function host(list, { content } = {}) {
  const calls = [];
  const client = createOpenClawSkillWorkshopClient({
    loadGatewayRuntime: async () => ({
      async callGatewayFromCli(method) {
        calls.push(method);
        if (method.startsWith("skills.proposals.")) throw new Error("skills proposals are retired");
        if (method === "skills.workshop.list") {
          if (list instanceof Error) throw list;
          return { root: "/host/workshop-skills", ...list };
        }
        if (method === "skills.workshop.read" && content !== undefined) return { content };
        throw new Error(`unexpected ${method}`);
      },
    }),
  });
  return { calls, opts: { lang: "de", agentId: "main", skillWorkshop: client, logger: { warn() {} } } };
}

function ledger(...rows) {
  const dir = makeTempDir("n62-skill-");
  for (const entry of rows) assert.equal(writeProposal(dir, entry).written, true);
  return { dir, state: () => readProposals(dir).map((entry) => [entry.status, entry.openClawWorkshop?.status]) };
}

describe("N62-F-3 the Workshop draft of a proposal is gone", () => {
  it("rejecting clears the proposal, approving says why nothing happened", async () => {
    const { dir, state } = ledger(row());
    const { opts } = host({ drafts: [], skills: [], archived: [] });
    const approved = await activateSkillProposal(dir, "p1", opts);
    assert.equal(approved.ok, false);
    assert.equal(approved.reason, "workshop_draft_missing");
    assert.match(approved.text, /gibt es nicht mehr[\s\S]*skills reject p1/);
    assert.deepEqual(state(), [["pending_review", "pending"]]);

    const rejected = await rejectSkillProposalWithWorkshop(dir, "p1", opts);
    assert.equal(rejected.ok, true, rejected.text);
    assert.deepEqual(state(), [["rejected", "rejected"]]);
    assert.equal(isSkillNameBlocked(dir, NAME), true);
  });

  it("a timeout, a host error and an answer without a draft list still refuse", async () => {
    for (const list of [new Error("gateway timeout after 15000ms"), new Error("draft not found"), { skills: [], archived: [] }]) {
      const { dir, state } = ledger(row());
      const { opts } = host(list);
      assert.equal((await rejectSkillProposalWithWorkshop(dir, "p1", opts)).reason, "workshop_reject_failed");
      assert.equal((await activateSkillProposal(dir, "p1", opts)).reason, "workshop_apply_failed");
      assert.deepEqual(state(), [["pending_review", "pending"]]);
    }
  });

  it("a live skill of that name decides: same content is in use, other content means the draft is gone", async () => {
    const applied = ledger(row({ openClawWorkshop: { proposalId: `${NAME}-12345678`, revisionHash: sha("reviewed"), status: "pending" } }));
    const same = host({ drafts: [], skills: [{ name: NAME }], archived: [] }, { content: "reviewed" });
    const kept = await rejectSkillProposalWithWorkshop(applied.dir, "p1", same.opts);
    assert.equal(kept.reason, "workshop_already_applied");
    assert.match(kept.text, /skills approve p1/);
    assert.deepEqual(applied.state(), [["pending_review", "pending"]]);

    const { dir, state } = ledger(row());
    const other = host({ drafts: [], skills: [{ name: NAME }], archived: [] }, { content: "edited by hand" });
    assert.equal((await activateSkillProposal(dir, "p1", other.opts)).reason, "workshop_draft_missing");
    assert.equal((await rejectSkillProposalWithWorkshop(dir, "p1", other.opts)).ok, true);
    assert.deepEqual(state(), [["rejected", "rejected"]]);
    assert.ok(!other.calls.some((method) => /discard|apply|archive/i.test(method)), "the live skill stays untouched");
  });

  it("the dashboard names both cases", async () => {
    const { RPC_RESULTS_DE } = await import("../dist/control-ui/jev-key/catalog-de.js");
    const form = new Map([["agent", "main"], ["proposal", "11111111-1111-4111-8111-111111111111"]]);
    for (const [action, dep, reason, code] of [
      ["skill.approve", "approveSkill", "workshop_draft_missing", "skill_draft_missing"],
      ["skill.reject", "rejectSkill", "workshop_already_applied", "skill_already_applied"],
    ]) {
      const result = await applyControlUiWriteAction({
        action, form, mode: "all", access: "admin", deps: { logger: { warn() {} }, [dep]: async () => ({ ok: false, reason }) },
      });
      assert.deepEqual(result, { ok: false, code });
      assert.ok(writeResultText(code));
      assert.ok(RPC_RESULTS_DE[code]);
    }
  });
});

describe("N62-F-6 a withdrawn skill does not come back on its own", () => {
  const candidate = {
    ...row(), skillName: "rechnungsabgleich", evidence: { memoryIds: ["m1", "m2", "m3", "m9"] },
  };
  const active = { ...row({ id: "base", status: "active", evidence: { memoryIds: ["m1", "m2", "m3"] } }), activation: { skillPath: `/host/workshop-skills/${NAME}/SKILL.md` } };
  active.openClawWorkshop.status = "applied";
  const extension = {
    ...row({ id: "ext", updateOf: "base", instructions: "Zusätzlich Skonto prüfen", evidence: { memoryIds: ["m1", "m2", "m3"] } }),
    openClawWorkshop: { proposalId: "draft-2", revisionHash: HASH, status: "pending", operation: "update", baseContentHash: HASH },
  };
  const related = (dir) => findRelatedSkill(candidate, selectSkillCatalogue(readProposals(dir), { agentId: "main" }));

  it("also not when the withdrawn version was an extension", async () => {
    const { dir } = ledger(structuredClone(active), structuredClone(extension));
    patchProposal(dir, "ext", { status: "active", activation: active.activation, openClawWorkshop: { ...extension.openClawWorkshop, status: "applied" } });
    const retired = await retireActiveSkill(dir, "ext", { agentId: "main", skillWorkshop: { archiveSkill: async () => ({ changeId: "c" }) } });
    assert.equal(retired.ok, true);
    const match = related(dir);
    assert.equal(match?.proposal.id, "ext");
    assert.equal(match.proposal.status, "rejected");
    // The block outlives the ledger rows, as for a skill that was never extended.
    const { readFileSync } = await import("node:fs");
    assert.match(readFileSync(join(dir, ".adaptive-learning", "skill-rejected.jsonl"), "utf8"), new RegExp(NAME));
  });

  it("a declined extension leaves the skill open for others", async () => {
    const { dir } = ledger(structuredClone(active), structuredClone(extension));
    const rejecting = { inspectProposal: async () => ({ proposalId: "draft-2", skillName: NAME, revisionHash: HASH, status: "pending" }),
      rejectProposal: async () => ({ proposalId: "draft-2", status: "rejected" }) };
    assert.equal((await rejectSkillProposalWithWorkshop(dir, "ext", { agentId: "main", skillWorkshop: rejecting })).ok, true);
    assert.equal(related(dir)?.proposal.id, "base");
  });
});

describe("N62-F-7 the review offers only what works", () => {
  it("a proposal applied in part can be finished, not rejected", () => {
    const { dir } = ledger(row(), row({ id: "p2", skillName: "anderer", status: "activation_partial" }));
    const payload = buildSkillReviewPayload(dir, { lang: "de", userId: "1", chatId: "1", agentId: "main" });
    const commands = (id) => payload.confirmations.filter((entry) => entry.targetId === id).map((entry) => entry.command);
    assert.deepEqual(commands("p1"), ["skills-approve", "skills-reject"]);
    assert.deepEqual(commands("p2"), ["skills-approve"]);
    assert.deepEqual(payload.inline_keyboard.map((buttons) => buttons.length), [2, 1]);
    assert.equal(payload.text.match(/^Ablehnen /gm).length, 1);
  });
});

describe("N62-F-8 the reply names the directory the skill lies in", () => {
  const list = (over) => listActiveSkills(ledger(row({ status: "active", ...over })).dir, { lang: "de", agentId: "main" });
  const binding = { proposalId: "d", revisionHash: HASH, status: "applied" };

  it("Workshop skills lie in workshop-skills/, also with a stored path without a file", () => {
    assert.match(list({ openClawWorkshop: binding, activation: { skillPath: `/host/workshop-skills/${NAME}/SKILL.md` } }), /→ workshop-skills\/rechnung-pruefen\/SKILL\.md/);
    assert.match(list({ openClawWorkshop: binding, activation: { skillPath: `/ledger/skills/${NAME}/SKILL.md` } }), /→ workshop-skills\//);
    assert.match(list({ openClawWorkshop: undefined, activation: { skillPath: `/ws/skills/${NAME}/SKILL.md` } }), /→ skills\/rechnung-pruefen/);
  });

  it("approval says the same", async () => {
    const { dir } = ledger(row());
    const skillWorkshop = {
      inspectProposal: async () => ({ proposalId: `${NAME}-12345678`, skillName: NAME, revisionHash: HASH, status: "pending" }),
      applyProposal: async () => ({ proposalId: `${NAME}-12345678`, status: "applied", targetSkillFile: `/host/workshop-skills/${NAME}/SKILL.md` }),
    };
    const result = await activateSkillProposal(dir, "p1", { lang: "de", agentId: "main", skillWorkshop });
    assert.match(result.text, /Gespeichert unter: workshop-skills\/rechnung-pruefen\/SKILL\.md/);
  });
});
