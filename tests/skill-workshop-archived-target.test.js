import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { describe, it } from "node:test";

import { readProposals } from "../lib/jobs/skill-miner/proposal-writer.js";
import { createOpenClawSkillWorkshopClient } from "../lib/setup/skill-workshop-plugin-runtime.js";
import { activateSkillProposal, rejectSkillProposalWithWorkshop } from "../lib/telegram-commands/skill-commands.js";
import { createFakeWorkshopHost, HOST_QUEUE_FULL_TEXT } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "main";
const LIVE_CONTENT = "---\nname: weekly-deploy\ndescription: \"live\"\n---\n\n# Weekly deploy\n\nBackup, then deploy.\n";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const basePlan = (name, extra = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  agentId: AGENT,
  skillName: name,
  skillTitle: "Weekly deploy",
  description: "Deploy on Tuesday",
  instructions: "Also check the migration log.",
  benefit: "Fewer broken deploys",
  evidence: { memoryIds: ["a", "b"], grade: "corroborated", score: 4 },
  ...extra,
});

function newHost(options = {}) {
  return createFakeWorkshopHost({ rootDir: makeTempDir("fake-workshop-"), ...options });
}

/** Stage an update draft while the skill is live, then archive the skill (the curator's move). */
async function stageThenArchive(host, name = "weekly-deploy") {
  const published = await host.client.updateProposal({ agentId: AGENT, proposal: basePlan(name, { updateOf: "base-1" }) });
  await host.client.archiveSkill({ agentId: AGENT, name, reason: "unused for 30 days" });
  host.calls.length = 0;
  return published;
}

function seedLedger(dir, proposal) {
  const ledger = join(dir, ".adaptive-learning");
  mkdirSync(ledger, { recursive: true });
  appendFileSync(join(ledger, "skill-proposals.jsonl"), `${JSON.stringify(proposal)}\n`, "utf8");
}

function ledgerProposal(published, extra = {}) {
  return {
    ...basePlan(published.skillName, { updateOf: "base-1" }),
    status: "pending_review",
    openClawWorkshop: {
      proposalId: published.proposalId,
      revisionHash: published.revisionHash,
      status: "pending",
      operation: "update",
      baseContentHash: published.baseContentHash,
    },
    ...extra,
  };
}

describe("archived Workshop target (fix)", () => {
  it("T-K1 inspectProposal reports targetArchived only for live === false", async () => {
    const host = newHost({ live: { "weekly-deploy": LIVE_CONTENT }, archived: { "weekly-deploy": [{ content: "old" }] } });
    const published = await host.client.updateProposal({ agentId: AGENT, proposal: basePlan("weekly-deploy", { updateOf: "base-1" }) });
    // The skill is live but has versions: the host lists it with live: true.
    const live = await host.client.inspectProposal({ agentId: AGENT, proposalId: published.proposalId });
    assert.equal(live.targetArchived, undefined);
    await host.client.archiveSkill({ agentId: AGENT, name: "weekly-deploy", reason: "x" });
    const archived = await host.client.inspectProposal({ agentId: AGENT, proposalId: published.proposalId });
    assert.equal(archived.targetArchived, true);
  });

  it("T-K2 applyProposal of an update to an archived target throws the typed error before any live read", async () => {
    const host = newHost({ live: { "weekly-deploy": LIVE_CONTENT } });
    const published = await stageThenArchive(host);
    const inspected = await host.client.inspectProposal({ agentId: AGENT, proposalId: published.proposalId });
    host.calls.length = 0;
    await assert.rejects(
      () => host.client.applyProposal({
        agentId: AGENT,
        proposalId: published.proposalId,
        expectedRevisionHash: published.revisionHash,
        expectedOperation: "update",
        expectedBaseContentHash: published.baseContentHash,
        inspectedProposal: inspected,
      }),
      (error) => error.code === "workshop_target_archived",
    );
    assert.deepEqual(host.methods(), [], "with a fresh inspection no host call is made at all");
    // Without a snapshot: list and draft read only, never the live read or the apply.
    await assert.rejects(
      () => host.client.applyProposal({
        agentId: AGENT,
        proposalId: published.proposalId,
        expectedRevisionHash: published.revisionHash,
        expectedOperation: "update",
        expectedBaseContentHash: published.baseContentHash,
      }),
      (error) => error.code === "workshop_target_archived",
    );
    assert.deepEqual(host.methods(), ["list", "read"]);
    assert.equal(host.calls[1].params.draftId, published.proposalId);
    assert.equal(host.count("applyDraft"), 0);
  });

  it("T-K2b a legacy update without a base hash is also reported as archived", async () => {
    const host = newHost({ live: { "weekly-deploy": LIVE_CONTENT } });
    const published = await stageThenArchive(host);
    await assert.rejects(
      () => host.client.applyProposal({
        agentId: AGENT, proposalId: published.proposalId, expectedRevisionHash: published.revisionHash, expectedOperation: "update",
      }),
      (error) => error.code === "workshop_target_archived",
    );
  });

  it("T-K2c an archive race between list and live read becomes the typed error", async () => {
    const host = newHost({ live: { "weekly-deploy": LIVE_CONTENT } });
    const published = await host.client.updateProposal({ agentId: AGENT, proposal: basePlan("weekly-deploy", { updateOf: "base-1" }) });
    const inspected = await host.client.inspectProposal({ agentId: AGENT, proposalId: published.proposalId });
    // The curator archives right after the inspection, so the snapshot still says "live".
    await host.client.archiveSkill({ agentId: AGENT, name: "weekly-deploy", reason: "x" });
    await assert.rejects(
      () => host.client.applyProposal({
        agentId: AGENT,
        proposalId: published.proposalId,
        expectedRevisionHash: published.revisionHash,
        expectedOperation: "update",
        expectedBaseContentHash: published.baseContentHash,
        inspectedProposal: inspected,
      }),
      (error) => error.code === "workshop_target_archived",
    );
    assert.equal(host.count("applyDraft"), 0);
  });

  it("T-K3 a create draft under an archived name stays applicable", async () => {
    const host = newHost();
    const published = await host.client.createProposal({ agentId: AGENT, proposal: basePlan("beta-skill") });
    host.archived.set("beta-skill", [{ id: "v1", action: "archive", createdAtMs: 1, content: "old" }]);
    const applied = await host.client.applyProposal({
      agentId: AGENT, proposalId: published.proposalId, expectedRevisionHash: published.revisionHash, expectedOperation: "create",
    });
    assert.equal(applied.status, "applied");
    assert.equal(host.count("applyDraft"), 1);
    assert.ok(host.live.has("beta-skill"));
  });

  for (const lang of ["de", "en"]) {
    it(`T-K4 activateSkillProposal (${lang}) names the archived skill and leaves the ledger untouched`, async () => {
      const host = newHost({ live: { "weekly-deploy": LIVE_CONTENT } });
      const published = await stageThenArchive(host);
      const dir = makeTempDir("ledger-");
      seedLedger(dir, ledgerProposal(published));
      const before = readFileSync(join(dir, ".adaptive-learning", "skill-proposals.jsonl"), "utf8");
      const result = await activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", {
        lang, skillWorkshop: host.client, agentId: AGENT,
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "workshop_target_archived");
      assert.match(result.text, /weekly-deploy/);
      assert.match(result.text, /openclaw skills workshop restore weekly-deploy/);
      assert.doesNotMatch(result.text, /apply failed|Aktion sicher abgebrochen/);
      assert.equal(host.count("applyDraft"), 0);
      assert.equal(readProposals(dir)[0].status, "pending_review");
      assert.equal(readFileSync(join(dir, ".adaptive-learning", "skill-proposals.jsonl"), "utf8"), before);
    });
  }

  it("T-K5 typed client errors reach activateSkillProposal; untyped ones stay generic", async () => {
    const run = async (error) => {
      const dir = makeTempDir("ledger-");
      const published = { proposalId: "p-1", revisionHash: "a".repeat(64), skillName: "weekly-deploy", baseContentHash: "b".repeat(64) };
      seedLedger(dir, ledgerProposal(published));
      const skillWorkshop = {
        async inspectProposal() { return { proposalId: "p-1", skillName: "weekly-deploy", revisionHash: "a".repeat(64), status: "pending" }; },
        async applyProposal() { throw error; },
      };
      return activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", { lang: "en", skillWorkshop, agentId: AGENT });
    };
    const base = await run(Object.assign(new Error("update base content changed"), { code: "workshop_base_changed" }));
    assert.equal(base.reason, "workshop_base_changed");
    assert.match(base.text, /changed after the draft/);
    const revision = await run(Object.assign(new Error("draft revision changed"), { code: "workshop_revision_changed" }));
    assert.equal(revision.reason, "workshop_revision_changed");
    const queue = await run(Object.assign(new Error("queue"), { code: "workshop_draft_queue_full" }));
    assert.equal(queue.reason, "workshop_draft_queue_full");
    const generic = await run(new Error("boom"));
    assert.equal(generic.reason, "workshop_apply_failed");
    assert.match(generic.text, /apply failed/);
    const unknownCode = await run(Object.assign(new Error("boom"), { code: "ECONNRESET" }));
    assert.equal(unknownCode.reason, "workshop_apply_failed");
  });

  it("T-K5b the real client types a changed base through to the Telegram result", async () => {
    const host = newHost({ live: { "weekly-deploy": LIVE_CONTENT } });
    const published = await host.client.updateProposal({ agentId: AGENT, proposal: basePlan("weekly-deploy", { updateOf: "base-1" }) });
    host.live.set("weekly-deploy", `${LIVE_CONTENT}\nManual edit.\n`);
    const dir = makeTempDir("ledger-");
    seedLedger(dir, ledgerProposal(published));
    const result = await activateSkillProposal(dir, "11111111-1111-4111-8111-111111111111", { lang: "en", skillWorkshop: host.client, agentId: AGENT });
    assert.equal(result.reason, "workshop_base_changed");
    assert.equal(host.count("applyDraft"), 0);
  });

  it("T-K6 (characterisation) declining a draft of an archived skill never reads the live skill", async () => {
    const host = newHost({ live: { "weekly-deploy": LIVE_CONTENT } });
    const published = await stageThenArchive(host);
    const dir = makeTempDir("ledger-");
    seedLedger(dir, ledgerProposal(published));
    const result = await rejectSkillProposalWithWorkshop(dir, "11111111-1111-4111-8111-111111111111", {
      lang: "en", skillWorkshop: host.client, agentId: AGENT,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(host.methods(), ["list", "read", "discardDraft"]);
    assert.ok(host.calls.filter((entry) => entry.method === "skills.workshop.read").every((entry) => entry.params.draftId));
    assert.equal(readProposals(dir)[0].status, "rejected");
  });

  it("T-K7 create and update for an archived target throw typed after exactly one list call", async () => {
    const host = newHost({ archived: { "weekly-deploy": [{ content: "old" }], "gamma-skill": [{ content: "old" }] } });
    // Warm the client: once the retired-API probe is known, the list comes first.
    await host.client.createProposal({ agentId: AGENT, proposal: basePlan("warm-up-skill") });
    host.calls.length = 0;
    await assert.rejects(
      () => host.client.updateProposal({ agentId: AGENT, proposal: basePlan("weekly-deploy", { updateOf: "base-1" }) }),
      (error) => error.code === "workshop_target_archived",
    );
    assert.deepEqual(host.methods(), ["list"]);
    host.calls.length = 0;
    await assert.rejects(
      () => host.client.createProposal({ agentId: AGENT, proposal: basePlan("gamma-skill") }),
      (error) => error.code === "workshop_target_archived",
    );
    assert.deepEqual(host.methods(), ["list"]);
    assert.deepEqual(readdirSync(join(host.rootDir, ".drafts")).map((name) => name.replace(/-[0-9a-f]{8}$/, "")), ["warm-up-skill"], "only the warm-up draft exists");
  });

  it("T-K7b the very first update of a process still reports an archived target typed (one failing read)", async () => {
    const host = newHost({ archived: { "weekly-deploy": [{ content: "old" }] } });
    await assert.rejects(
      () => host.client.updateProposal({ agentId: AGENT, proposal: basePlan("weekly-deploy", { updateOf: "base-1" }) }),
      (error) => error.code === "workshop_target_archived",
    );
    assert.deepEqual(host.methods(), ["read"]);
  });

  it("T-K8 host call budgets", async () => {
    const host = newHost({ live: { "weekly-deploy": LIVE_CONTENT } });
    const created = await host.client.createProposal({ agentId: AGENT, proposal: basePlan("fresh-skill") });
    assert.deepEqual(host.methods(), ["list", "read"], "create");
    host.calls.length = 0;
    const published = await host.client.updateProposal({ agentId: AGENT, proposal: basePlan("weekly-deploy", { updateOf: "base-1" }) });
    assert.deepEqual(host.methods(), ["list", "read", "read", "read"], "update on a live target");
    host.calls.length = 0;
    const inspected = await host.client.inspectProposal({ agentId: AGENT, proposalId: published.proposalId });
    assert.deepEqual(host.methods(), ["list", "read"], "inspect");
    host.calls.length = 0;
    await host.client.applyProposal({
      agentId: AGENT, proposalId: published.proposalId, expectedRevisionHash: published.revisionHash,
      expectedOperation: "update", expectedBaseContentHash: published.baseContentHash, inspectedProposal: inspected,
    });
    assert.deepEqual(host.methods(), ["read", "applyDraft"], "apply with snapshot");
    host.calls.length = 0;
    await host.client.applyProposal({
      agentId: AGENT, proposalId: created.proposalId, expectedRevisionHash: created.revisionHash, expectedOperation: "create",
    });
    assert.deepEqual(host.methods(), ["list", "read", "applyDraft"], "apply of a create without snapshot (no live read)");
    host.calls.length = 0;
    const other = await host.client.createProposal({ agentId: AGENT, proposal: basePlan("other-skill") });
    host.calls.length = 0;
    await host.client.rejectProposal({ agentId: AGENT, proposalId: other.proposalId, expectedRevisionHash: other.revisionHash });
    assert.deepEqual(host.methods(), ["list", "read", "discardDraft"], "reject");
    // An update apply without a snapshot reads list, the draft, the live skill and applies.
    const second = await host.client.updateProposal({ agentId: AGENT, proposal: basePlan("weekly-deploy", { updateOf: "base-1" }) }).catch((error) => error);
    // The first apply changed the live skill, so the new draft is based on the new content.
    assert.ok(second.proposalId, String(second));
    host.calls.length = 0;
    await host.client.applyProposal({
      agentId: AGENT, proposalId: second.proposalId, expectedRevisionHash: second.revisionHash,
      expectedOperation: "update", expectedBaseContentHash: second.baseContentHash,
    });
    assert.deepEqual(host.methods(), ["list", "read", "read", "applyDraft"], "apply without snapshot");
  });

  it("T-K9 the draft .reason is unchanged by default and carries the prefix only on request", async () => {
    const benefit = `Line one\r\nline two ${"x".repeat(400)}`;
    const reasonOf = (host, id) => readFileSync(join(host.rootDir, ".drafts", id, ".reason"), "utf8");
    const plain = newHost();
    const published = await plain.client.createProposal({ agentId: AGENT, proposal: basePlan("plain-skill", { benefit }) });
    assert.equal(reasonOf(plain, published.proposalId), `${benefit.replace(/[\r\n]+/g, " ").trim().slice(0, 240)}\n`);

    const root = makeTempDir("fake-workshop-");
    const prefixed = createFakeWorkshopHost({
      rootDir: root,
      clientOptions: { provenancePrefix: "PLUR1BUS skill miner: " },
    });
    const withPrefix = await prefixed.client.createProposal({ agentId: AGENT, proposal: basePlan("prefixed-skill", { benefit }) });
    const reason = reasonOf(prefixed, withPrefix.proposalId).trimEnd();
    assert.ok(reason.startsWith("PLUR1BUS skill miner: Line one line two"));
    assert.ok(reason.length <= 240, String(reason.length));
    const skillMd = readFileSync(join(root, ".drafts", withPrefix.proposalId, "SKILL.md"), "utf8");
    assert.equal(withPrefix.revisionHash, sha(skillMd), "the prefix does not touch the revision hash");
    assert.equal(published.revisionHash, sha(readFileSync(join(plain.rootDir, ".drafts", published.proposalId, "SKILL.md"), "utf8")));
  });

  it("T-K9b applyProposal returns the change and version ids; a host without them stays valid", async () => {
    const host = newHost();
    const first = await host.client.createProposal({ agentId: AGENT, proposal: basePlan("with-ids") });
    const applied = await host.client.applyProposal({
      agentId: AGENT, proposalId: first.proposalId, expectedRevisionHash: first.revisionHash, expectedOperation: "create",
    });
    assert.match(applied.changeId, /^change-\d+$/);
    assert.match(applied.versionId, /^ver-\d+$/);
    const second = await host.client.createProposal({ agentId: AGENT, proposal: basePlan("without-ids") });
    host.setOnCall((method) => (method === "skills.workshop.applyDraft" ? { changes: [] } : undefined));
    const bare = await host.client.applyProposal({
      agentId: AGENT, proposalId: second.proposalId, expectedRevisionHash: second.revisionHash, expectedOperation: "create",
    });
    assert.equal(bare.status, "applied");
    assert.equal("changeId" in bare, false);
    assert.equal("versionId" in bare, false);
  });

  it("T-K10 the retired-API probe is shared per host runtime and repeats after six hours", async () => {
    const host = newHost();
    const sharedRuntime = { callGatewayFromCli: host.callGateway };
    const clientA = createOpenClawSkillWorkshopClient({ loadGatewayRuntime: async () => sharedRuntime });
    const clientB = createOpenClawSkillWorkshopClient({ loadGatewayRuntime: async () => sharedRuntime });
    await clientA.createProposal({ agentId: AGENT, proposal: basePlan("probe-a") });
    await clientB.createProposal({ agentId: AGENT, proposal: basePlan("probe-b") });
    assert.equal(host.probes(), 1, "two clients of one runtime probe together once");
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 3600_000 + 1000;
    try {
      await clientA.createProposal({ agentId: AGENT, proposal: basePlan("probe-c") });
    } finally {
      Date.now = realNow;
    }
    assert.equal(host.probes(), 2, "the memo expires after six hours");

    // Clients with their own runtime object stay separate (one probe each).
    const own1 = newHost();
    const own2 = newHost();
    await own1.client.createProposal({ agentId: AGENT, proposal: basePlan("own-one") });
    await own1.client.createProposal({ agentId: AGENT, proposal: basePlan("own-two") });
    await own2.client.createProposal({ agentId: AGENT, proposal: basePlan("own-three") });
    assert.equal(own1.probes(), 1);
    assert.equal(own2.probes(), 1);
  });

  it("T-K10b an injected retiredState replaces the runtime memory", async () => {
    const host = newHost();
    let entry;
    const client = createOpenClawSkillWorkshopClient({
      loadGatewayRuntime: async () => host.runtime,
      retiredState: { get: () => entry, set: (value) => { entry = value; } },
    });
    await client.createProposal({ agentId: AGENT, proposal: basePlan("injected") });
    assert.equal(entry.retired, true);
    entry = { retired: true, at: Date.now() - 7 * 3600_000 };
    await client.createProposal({ agentId: AGENT, proposal: basePlan("injected-two") });
    assert.equal(host.probes(), 2);
  });
});

describe("draft queue", () => {
  it("T-K13a(i) 50 drafts in the list stop the staging before any write", async () => {
    const host = newHost({ extraDrafts: 50 });
    await assert.rejects(
      () => host.client.createProposal({ agentId: AGENT, proposal: basePlan("queue-skill") }),
      (error) => error.code === "workshop_draft_queue_full",
    );
    assert.deepEqual(host.methods(), ["list"]);
    assert.equal(existsSync(join(host.rootDir, ".drafts")), false);
  });

  it("T-K13a(ii) the host's literal wording is typed even when the pre-check does not fire", async () => {
    const host = newHost({ extraDrafts: 49 });
    host.setOnCall((method, params) => {
      if (method === "skills.workshop.read" && params.draftId) throw new Error(HOST_QUEUE_FULL_TEXT);
      return undefined;
    });
    await assert.rejects(
      () => host.client.createProposal({ agentId: AGENT, proposal: basePlan("queue-skill") }),
      (error) => error.code === "workshop_draft_queue_full",
    );
    assert.equal(readdirSync(join(host.rootDir, ".drafts")).length, 0, "the half-staged draft is removed");
  });

  it("T-K13a(iii) the installed host still words the limit the way the pattern expects", { skip: !existsSync("/usr/lib/node_modules/openclaw/dist/extensions/skill-workshop/index.js") }, () => {
    const source = readFileSync("/usr/lib/node_modules/openclaw/dist/extensions/skill-workshop/index.js", "utf8");
    assert.match(source, /\$\{MAX_DRAFTS\} drafts are already waiting for review/);
    assert.match(HOST_QUEUE_FULL_TEXT, /\b\d+ drafts are already waiting\b/);
  });
});
