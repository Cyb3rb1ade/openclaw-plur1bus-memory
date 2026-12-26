import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { patchProposal, readProposals, writeProposal } from "../lib/jobs/skill-miner/proposal-writer.js";
import { retireActiveSkill } from "../lib/telegram-commands/skill-commands.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ID = "55555555-5555-4555-8555-555555555555";
const AGENT = "main";
const LIVE = "---\nname: weekly-deploy\ndescription: \"x\"\n---\n\n# Weekly\n";

function fixture({ archived = false } = {}) {
  const ledger = makeTempDir("retire-ledger-");
  const host = createFakeWorkshopHost({
    rootDir: makeTempDir("fake-workshop-"),
    live: archived ? {} : { "weekly-deploy": LIVE },
    archived: archived ? { "weekly-deploy": [{ content: LIVE }] } : {},
  });
  const skillDir = join(makeTempDir("agent-"), "workshop-skills", "weekly-deploy");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), LIVE, "utf8");
  writeProposal(ledger, {
    id: ID, agentId: AGENT, skillName: "weekly-deploy", status: "active",
    openClawWorkshop: { proposalId: "d-1", revisionHash: "a".repeat(64), status: "applied" },
    activation: { skillPath: join(skillDir, "SKILL.md"), evidence: {} },
  });
  return { ledger, host, skillDir };
}

describe("withdraw goes through skills.workshop.archive", () => {
  it("T-K16 archives with the PLUR1BUS reason, never deletes the directory, records the ids", async () => {
    const { ledger, host, skillDir } = fixture();
    const result = await retireActiveSkill(ledger, ID, { agentId: AGENT, skillWorkshop: host.client });
    assert.equal(result.ok, true);
    assert.equal(result.via, "workshop-archive");
    const archiveCall = host.calls.find((c) => c.method === "skills.workshop.archive");
    assert.equal(archiveCall.params.name, "weekly-deploy");
    assert.deepEqual(archiveCall.scopes, ["operator.admin"]);
    assert.match(archiveCall.params.reason, /^PLUR1BUS skill withdrawn from dashboard \(proposal 5555/);
    assert.equal(host.archived.get("weekly-deploy").length, 1, "the host kept a restorable version");
    assert.equal(existsSync(join(skillDir, "SKILL.md")), true, "PLUR1BUS did not remove files behind the host");
    const stored = readProposals(ledger)[0];
    assert.equal(stored.status, "rejected");
    assert.equal(stored.openClawWorkshop.status, "retired");
    assert.equal(stored.openClawWorkshop.retiredVia, "workshop-archive");
    assert.match(stored.openClawWorkshop.retireChangeId, /^change-/);
    assert.match(stored.openClawWorkshop.retireVersionId, /^ver-/);
  });

  it("T-K17 without a Workshop client nothing is deleted and the ledger stays", async () => {
    const { ledger, skillDir } = fixture();
    const before = readFileSync(join(ledger, ".adaptive-learning", "skill-proposals.jsonl"), "utf8");
    for (const skillWorkshop of [undefined, {}]) {
      const result = await retireActiveSkill(ledger, ID, { agentId: AGENT, skillWorkshop });
      assert.deepEqual([result.ok, result.reason], [false, "workshop_unavailable"]);
    }
    assert.equal(existsSync(join(skillDir, "SKILL.md")), true);
    assert.equal(readFileSync(join(ledger, ".adaptive-learning", "skill-proposals.jsonl"), "utf8"), before);
  });

  it("T-K18 already archived and already gone count as done; other failures keep the ledger", async () => {
    const archived = fixture({ archived: true });
    const done = await retireActiveSkill(archived.ledger, ID, { agentId: AGENT, skillWorkshop: archived.host.client });
    assert.equal(done.ok, true);
    assert.equal(done.hostArchived, true);
    assert.equal(readProposals(archived.ledger)[0].status, "rejected");

    const gone = fixture();
    gone.host.live.delete("weekly-deploy");
    const missing = await retireActiveSkill(gone.ledger, ID, { agentId: AGENT, skillWorkshop: gone.host.client });
    assert.equal(missing.ok, true);
    assert.notEqual(missing.hostArchived, true);

    const broken = fixture();
    broken.host.setOnCall((method) => { if (method === "skills.workshop.archive") throw new Error("gateway timeout"); return undefined; });
    const failed = await retireActiveSkill(broken.ledger, ID, { agentId: AGENT, skillWorkshop: broken.host.client });
    assert.deepEqual([failed.ok, failed.reason], [false, "archive_failed"]);
    assert.equal(readProposals(broken.ledger)[0].status, "active");
  });

  it("T-K19 writes an audit entry; a failing audit does not abort", async () => {
    const entries = [];
    const a = fixture();
    await retireActiveSkill(a.ledger, ID, { agentId: AGENT, skillWorkshop: a.host.client, audit: (e) => entries.push(e) });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].op, "skill.retire");
    assert.equal(entries[0].via, "workshop-archive");
    assert.equal(entries[0].proposalId, ID);
    assert.match(entries[0].changeId, /^change-/);
    const b = fixture();
    const result = await retireActiveSkill(b.ledger, ID, {
      agentId: AGENT, skillWorkshop: b.host.client, audit: () => { throw new Error("disk full"); },
    });
    assert.equal(result.ok, true);
    assert.equal(readProposals(b.ledger)[0].status, "rejected");
  });

  it("N56-F-4 a stored ledger path without a file is archived through the Workshop, not taken for an old skill", async () => {
    const { ledger, host } = fixture();
    const saved = join(ledger, "skills", "weekly-deploy", "SKILL.md");
    patchProposal(ledger, ID, { activation: { skillPath: saved, evidence: {} } });
    const refused = await retireActiveSkill(ledger, ID, { agentId: AGENT });
    assert.deepEqual([refused.ok, refused.reason], [false, "workshop_unavailable"]);
    const result = await retireActiveSkill(ledger, ID, { agentId: AGENT, skillWorkshop: host.client });
    assert.deepEqual([result.ok, result.removed, result.via], [true, true, "workshop-archive"]);
    assert.equal(host.live.has("weekly-deploy"), false);
  });

  it("T-K20 the legacy skills/ path keeps rmSync and is audited as fs", async () => {
    const ledger = makeTempDir("retire-legacy-");
    const skillDir = join(ledger, "skills", "weekly-deploy");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "Auto-discovered by PLUR1BUS Skill Miner\n", "utf8");
    writeProposal(ledger, { id: ID, agentId: AGENT, skillName: "weekly-deploy", status: "active", activation: { skillPath: join(skillDir, "SKILL.md"), evidence: {} } });
    const entries = [];
    const result = await retireActiveSkill(ledger, ID, { audit: (e) => entries.push(e) });
    assert.equal(result.ok, true);
    assert.equal(existsSync(skillDir), false);
    assert.equal(entries[0].via, "fs");
  });
});
