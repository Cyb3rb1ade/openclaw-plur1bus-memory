import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { readProposals } from "../lib/jobs/skill-miner/proposal-writer.js";
import { applyControlUiWriteAction, controlActionTier } from "../lib/setup/control-ui-write.js";
import { ADMIN_SKILL_CONTROL_ACTIONS } from "../dist/control-ui/jev-key/app.js";
import { applyForeignDraftAction, discardForeignDraftAction, restoreAndApproveSkillProposal } from "../lib/setup/skill-workshop-host-actions.js";
import { createSkillWorkshopSync } from "../lib/setup/skill-workshop-sync.js";
import { activateSkillProposal } from "../lib/telegram-commands/skill-commands.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "main";
const PID = "11111111-1111-4111-8111-111111111111";
const LIVE = "---\nname: weekly-deploy\ndescription: \"live\"\n---\n\n# Weekly deploy\n\nBackup, then deploy.\n";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function plan(extra = {}) {
  return { id: PID, agentId: AGENT, skillName: "weekly-deploy", skillTitle: "Weekly deploy", description: "d", instructions: "Also check the log.", benefit: "b", evidence: { memoryIds: ["a"], grade: "corroborated" }, ...extra };
}

async function world({ archive = true, syncEnabled = true } = {}) {
  const base = makeTempDir("sync-actions-");
  const host = createFakeWorkshopHost({ rootDir: join(base, "workshop-skills"), live: { "weekly-deploy": LIVE } });
  const ledgerDir = join(base, "ledger");
  mkdirSync(join(ledgerDir, ".adaptive-learning"), { recursive: true });
  const published = await host.client.updateProposal({ agentId: AGENT, proposal: plan({ updateOf: "base-1" }) });
  if (archive) await host.client.archiveSkill({ agentId: AGENT, name: "weekly-deploy", reason: "unused for 30 days" });
  const acl = { scope: "agent-private", agentId: AGENT, workspaceIdentity: "", ownerUserId: "" };
  appendFileSync(join(ledgerDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({ ...plan({ id: "base-1", instructions: "Backup." }), status: "active", aclBindings: acl })}\n`);
  appendFileSync(join(ledgerDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
    ...plan({ updateOf: "base-1" }), status: "pending_review",
    aclBindings: { scope: "agent-private", agentId: AGENT, workspaceIdentity: "", ownerUserId: "" },
    openClawWorkshop: { proposalId: published.proposalId, revisionHash: published.revisionHash, status: "pending", operation: "update", baseContentHash: published.baseContentHash },
  })}\n`);
  const logs = [];
  const sync = createSkillWorkshopSync({ client: host.client, resolveLedgerDir: () => ledgerDir, listAgents: () => [AGENT], enabled: syncEnabled, minRefreshMs: 0, logger: { warn: (m) => logs.push(m), debug() {}, info() {} } });
  const audit = [];
  const deps = {
    agentId: AGENT, skillWorkshop: host.client, sync, logger: { warn: (m) => logs.push(m) }, audit: (entry) => audit.push(entry),
    activate: (dir, id) => activateSkillProposal(dir, id, { agentId: AGENT, skillWorkshop: host.client, hostSyncEnabled: true, loadEvidenceRecord: async () => null, applyEpistemicStatus: async () => ({ ok: true }) }),
  };
  host.calls.length = 0;
  return { host, ledgerDir, published, sync, deps, audit, logs };
}

const methodsOf = (host) => host.methods();

describe("T-Y16: restore and approve", () => {
  it("does nothing while the sync is off", async () => {
    const w = await world({ syncEnabled: false });
    const result = await restoreAndApproveSkillProposal(w.ledgerDir, PID, w.deps);
    assert.deepEqual(result, { ok: false, reason: "sync_off" });
    assert.equal(w.host.calls.length, 0);
  });

  it("restores the newest archive version, checks the hash and the liveness first, then approves", async () => {
    const w = await world();
    const result = await restoreAndApproveSkillProposal(w.ledgerDir, PID, w.deps);
    assert.equal(result.ok, true, JSON.stringify(result));
    const order = methodsOf(w.host);
    const restoreAt = order.indexOf("restore");
    assert.deepEqual(order.slice(0, restoreAt + 1), ["list", "read", "list", "restore"]);
    const readOfVersion = w.host.calls.find((call) => call.method.endsWith("read") && call.params.versionId);
    const restoreCall = w.host.calls.find((call) => call.method.endsWith("restore"));
    assert.equal(restoreCall.params.versionId, readOfVersion.params.versionId, "restore uses the version it checked");
    assert.ok(order.indexOf("applyDraft") > restoreAt);
    assert.equal(readProposals(w.ledgerDir).find((p) => p.id === PID).status, "active");
    assert.ok(w.audit.some((entry) => entry.op === "skill.restore" && entry.skillName === "weekly-deploy"));
    assert.ok(Object.keys(w.sync.read(AGENT).ownChangeIds).length >= 1, "the restore change id is remembered as ours");
  });

  it("refuses when the skill is not archived, and when the archive version differs from the base hash", async () => {
    const live = await world({ archive: false });
    assert.equal((await restoreAndApproveSkillProposal(live.ledgerDir, PID, live.deps)).reason, "target_not_archived");
    assert.equal(live.host.count("restore"), 0);

    const changed = await world();
    changed.host.archived.get("weekly-deploy")[0].content = "# something else\n";
    const result = await restoreAndApproveSkillProposal(changed.ledgerDir, PID, changed.deps);
    assert.equal(result.reason, "workshop_base_changed");
    assert.equal(changed.host.count("restore"), 0);
    assert.equal(changed.host.live.has("weekly-deploy"), false);
  });

  it("never restores over a skill that came back between the checks", async () => {
    const w = await world();
    let lists = 0;
    w.host.setOnCall((method) => {
      if (method === "skills.workshop.list" && ++lists === 2) w.host.live.set("weekly-deploy", `${LIVE}\nNewer version.\n`);
    });
    const result = await restoreAndApproveSkillProposal(w.ledgerDir, PID, w.deps);
    assert.equal(result.reason, "target_not_archived");
    assert.equal(w.host.count("restore"), 0);
    assert.match(w.host.live.get("weekly-deploy"), /Newer version/);
  });

  it("keeps the restored skill and the pending proposal when the approval fails", async () => {
    const w = await world();
    w.host.setOnCall((method) => { if (method === "skills.workshop.applyDraft") throw new Error("host down"); });
    const result = await restoreAndApproveSkillProposal(w.ledgerDir, PID, w.deps);
    assert.equal(result.reason, "workshop_restored_not_applied");
    assert.equal(result.restored, true);
    assert.equal(w.host.live.has("weekly-deploy"), true);
    assert.equal(readProposals(w.ledgerDir).find((p) => p.id === PID).status, "pending_review");
  });
});

function addDraft(host, id, { name = "weekly-deploy", reason = "learned", createdAtMs = 100 } = {}) {
  const dir = join(host.rootDir, ".drafts", id);
  mkdirSync(dir, { recursive: true });
  const content = `---\nname: ${name}\ndescription: "d"\n---\n\n# Draft ${id}\n`;
  writeFileSync(join(dir, "SKILL.md"), content);
  writeFileSync(join(dir, ".reason"), reason);
  host.draftTimes.set(id, createdAtMs);
  return content;
}

describe("T-Y14/Y15: foreign drafts", () => {
  it("applies a fresh draft of an archived-free skill only with the right rev, and remembers the change", async () => {
    const w = await world({ archive: false });
    const content = addDraft(w.host, "foreign-draft-1", { createdAtMs: Date.now() + 60_000 });
    w.host.calls.length = 0;
    const wrong = await applyForeignDraftAction(w.ledgerDir, { draftId: "foreign-draft-1", rev: "0".repeat(64) }, w.deps);
    assert.equal(wrong.reason, "draft_changed");
    assert.equal(w.host.count("applyDraft"), 0);
    const ok = await applyForeignDraftAction(w.ledgerDir, { draftId: "foreign-draft-1", rev: sha(content) }, w.deps);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(w.host.count("applyDraft"), 1);
    assert.ok(w.audit.some((entry) => entry.op === "skill.draft.apply" && entry.draftId === "foreign-draft-1"));
    assert.ok(Object.keys(w.sync.read(AGENT).ownChangeIds).length >= 1);
  });

  it("refuses a ledger-bound draft", async () => {
    const w = await world({ archive: false });
    const result = await applyForeignDraftAction(w.ledgerDir, { draftId: w.published.proposalId, rev: "a".repeat(64) }, w.deps);
    assert.equal(result.reason, "draft_bound");
    assert.equal(w.host.count("applyDraft"), 0);
  });

  it("a draft older than the last change of its live skill needs the overwrite confirmation", async () => {
    const w = await world({ archive: false });
    const content = addDraft(w.host, "foreign-draft-old", { createdAtMs: 100 });
    w.host.skillUpdatedAt.set("weekly-deploy", 5000);
    const refused = await applyForeignDraftAction(w.ledgerDir, { draftId: "foreign-draft-old", rev: sha(content) }, w.deps);
    assert.equal(refused.reason, "draft_stale");
    assert.equal(w.host.count("applyDraft"), 0);
    const forced = await applyForeignDraftAction(w.ledgerDir, { draftId: "foreign-draft-old", rev: sha(content), overwrite: true }, w.deps);
    assert.equal(forced.ok, true);
    assert.equal(w.host.count("applyDraft"), 1);
  });

  it("an unreadable feed counts as stale (fail closed); a draft for a skill that is not live is never stale", async () => {
    const w = await world({ archive: false });
    const content = addDraft(w.host, "foreign-draft-x", { createdAtMs: Date.now() + 60_000 });
    await w.sync.refresh(AGENT, { force: true });
    w.host.setOnCall((method) => { if (method === "skills.workshop.changes") throw new Error("feed down"); });
    const refused = await applyForeignDraftAction(w.ledgerDir, { draftId: "foreign-draft-x", rev: sha(content) }, w.deps);
    assert.equal(refused.reason, "draft_stale");
    w.host.setOnCall(null);
    const fresh = await world({ archive: false });
    const newContent = addDraft(fresh.host, "foreign-draft-new", { name: "brand-new-skill", createdAtMs: 1 });
    const ok = await applyForeignDraftAction(fresh.ledgerDir, { draftId: "foreign-draft-new", rev: sha(newContent) }, fresh.deps);
    assert.equal(ok.ok, true, JSON.stringify(ok));
  });

  it("T-Y15 discards with the same checks and records the audit entry", async () => {
    const w = await world({ archive: false });
    const content = addDraft(w.host, "foreign-draft-d");
    assert.equal((await discardForeignDraftAction(w.ledgerDir, { draftId: "foreign-draft-d", rev: "b".repeat(64) }, w.deps)).reason, "draft_changed");
    assert.equal(w.host.count("discardDraft"), 0);
    const ok = await discardForeignDraftAction(w.ledgerDir, { draftId: "foreign-draft-d", rev: sha(content) }, w.deps);
    assert.equal(ok.ok, true);
    assert.equal(w.host.count("discardDraft"), 1);
    assert.ok(w.audit.some((entry) => entry.op === "skill.draft.discard"));
  });
});

describe("T-Y14b: host errors while reading a foreign draft", () => {
  const withReadError = (w, error) => ({ ...w.deps, skillWorkshop: { ...w.host.client, readDraftContent: async () => { throw error; } } });

  it("reports a real not-found as draft_not_found", async () => {
    const w = await world({ archive: false });
    const content = addDraft(w.host, "foreign-draft-gone", { createdAtMs: 1 });
    const deps = { ...w.deps, skillWorkshop: { ...w.host.client, readDraftContent: async ({ draftId }) => { throw new Error(`No draft "${draftId}".`); } } };
    const result = await discardForeignDraftAction(w.ledgerDir, { draftId: "foreign-draft-gone", rev: sha(content) }, deps);
    assert.equal(result.reason, "draft_not_found");
  });

  it("passes a timeout, a missing scope and an unreachable host on under their own code and logs them", async () => {
    for (const message of ["gateway read timeout", "missing scope: operator.read", "connect ECONNREFUSED"]) {
      const w = await world({ archive: false });
      const content = addDraft(w.host, "foreign-draft-err", { createdAtMs: 1 });
      const deps = withReadError(w, new Error(message));
      for (const act of [applyForeignDraftAction, discardForeignDraftAction]) {
        const result = await act(w.ledgerDir, { draftId: "foreign-draft-err", rev: sha(content) }, deps);
        assert.equal(result.ok, false);
        assert.equal(result.reason, "workshop_draft_unavailable", message);
      }
      assert.ok(
        w.logs.some((line) => line.includes("foreign-draft-err") && /Error textLen=\d+ sha=[0-9a-f]{12}/.test(line) && !line.includes(message)),
        `logged redacted error for: ${message}`,
      );
      assert.equal(w.host.count("applyDraft") + w.host.count("discardDraft"), 0);
    }
  });

  it("the dashboard answer carries its own code and text in both languages", async () => {
    const { writeResultText } = await import("../lib/setup/control-ui-write.js");
    assert.match(writeResultText("skill_draft_unavailable"), /could not be asked/);
    const catalog = readFileSync(new URL("../dist/control-ui/jev-key/catalog-de.js", import.meta.url), "utf8");
    assert.match(catalog, /skill_draft_unavailable: "/);
  });
});

describe("T-Y13: ledger provenance only with the option", () => {
  async function activateWith(hostSyncEnabled) {
    const w = await world({ archive: false });
    const result = await activateSkillProposal(w.ledgerDir, PID, { agentId: AGENT, skillWorkshop: w.host.client, hostSyncEnabled, loadEvidenceRecord: async () => null, applyEpistemicStatus: async () => ({ ok: true }) });
    assert.equal(result.ok, true, JSON.stringify(result));
    return readProposals(w.ledgerDir).find((p) => p.id === PID).openClawWorkshop;
  }
  it("writes changeId and versionId with the option and nothing extra without it", async () => {
    const on = await activateWith(true);
    assert.match(on.changeId, /^change-/);
    assert.match(on.versionId, /^ver-/);
    const off = await activateWith(false);
    assert.equal(Object.hasOwn(off, "changeId"), false);
    assert.equal(Object.hasOwn(off, "versionId"), false);
  });
});

describe("T-Y14/Y17: dashboard actions and tiers", () => {
  const form = (pairs) => new URLSearchParams(pairs);
  const REV = "c".repeat(64);
  it("classifies the three actions as admin and skill.sync as write; the app's admin list matches", () => {
    for (const action of ["skill.restoreApprove", "skill.draft.apply", "skill.draft.discard"]) assert.equal(controlActionTier(action), "admin", action);
    assert.equal(controlActionTier("skill.sync"), "write");
    const adminInApp = [...ADMIN_SKILL_CONTROL_ACTIONS].filter((action) => controlActionTier(action) === "admin");
    assert.deepEqual([...ADMIN_SKILL_CONTROL_ACTIONS].sort(), adminInApp.sort());
    assert.ok(["skill.restoreApprove", "skill.draft.apply", "skill.draft.discard"].every((action) => ADMIN_SKILL_CONTROL_ACTIONS.has(action)));
  });

  it("refuses without admin, without the confirmation field, and maps the host reasons", async () => {
    const calls = [];
    const deps = {
      restoreApproveSkill: async (request) => { calls.push(["restore", request]); return { ok: false, reason: "workshop_restored_not_applied" }; },
      applyForeignDraft: async (request) => { calls.push(["apply", request]); return { ok: true }; },
      discardForeignDraft: async (request) => { calls.push(["discard", request]); return { ok: false, reason: "draft_stale" }; },
      syncSkills: async () => ({ ok: true }),
    };
    const run = (action, pairs, access = "admin") => applyControlUiWriteAction({ action, form: form(pairs), mode: "all", access, deps });
    assert.equal((await run("skill.draft.apply", { agent: AGENT, draft: "foreign-draft-1", rev: REV, ack: "apply-draft" }, "write")).code, "denied_action");
    assert.equal((await run("skill.draft.apply", { agent: AGENT, draft: "foreign-draft-1", rev: REV })).code, "denied_confirm");
    assert.equal((await run("skill.draft.apply", { agent: AGENT, draft: "foreign-draft-1", rev: "short", ack: "apply-draft" })).code, "denied_skill");
    assert.equal((await run("skill.draft.apply", { agent: AGENT, draft: "foreign-draft-1", rev: REV, ack: "apply-draft" })).code, "skill_draft_applied");
    assert.equal(calls.at(-1)[1].overwrite, false);
    await run("skill.draft.apply", { agent: AGENT, draft: "foreign-draft-1", rev: REV, ack: "apply-draft-overwrite" });
    assert.equal(calls.at(-1)[1].overwrite, true);
    assert.equal((await run("skill.draft.discard", { agent: AGENT, draft: "foreign-draft-1", rev: REV, ack: "discard-draft" })).code, "skill_draft_stale");
    assert.equal((await run("skill.restoreApprove", { agent: AGENT, proposal: PID })).code, "denied_confirm");
    assert.equal((await run("skill.restoreApprove", { agent: AGENT, proposal: PID, ack: "restore-approve" })).code, "skill_restored_not_applied");
    assert.equal((await run("skill.sync", { agent: AGENT }, "write")).code, "skill_sync_done");
    const off = { syncSkills: async () => ({ ok: false, reason: "sync_off" }), restoreApproveSkill: async () => ({ ok: false, reason: "sync_off" }) };
    assert.equal((await applyControlUiWriteAction({ action: "skill.sync", form: form({ agent: AGENT }), mode: "all", access: "write", deps: off })).code, "skill_sync_off");
    assert.equal((await applyControlUiWriteAction({ action: "skill.restoreApprove", form: form({ agent: AGENT, proposal: PID, ack: "restore-approve" }), mode: "all", access: "admin", deps: off })).code, "skill_sync_off");
  });
});
