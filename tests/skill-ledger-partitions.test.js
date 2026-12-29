// The skill miner files agent-private proposals under the Neo store and workspace proposals in the
// agent's workspace. Chat, dashboard, Workshop sync and the benefit backfill have to see both.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { readProposalLedgers, readProposals } from "../lib/jobs/skill-miner/proposal-writer.js";
import { applyForeignDraftAction } from "../lib/setup/skill-workshop-host-actions.js";
import { createSkillWorkshopSync, readSyncState, writeSyncState } from "../lib/setup/skill-workshop-sync.js";
import { buildSkillReviewPayload, findProposalWorkspace, listActiveSkills, retireActiveSkill } from "../lib/telegram-commands/skill-commands.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { realPath } from "../lib/store-location.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ID = (n) => `${String(n).repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
const row = (n, status, extra = {}) => ({
  id: ID(n), agentId: "main", skillName: `skill-${n}`, skillTitle: `Titel ${n}`, description: "d", instructions: "i",
  status, evidence: { memoryIds: [] }, createdAt: "2026-12-23T00:00:00.000Z", ...extra,
});
function ledger(dir, rows) {
  mkdirSync(join(dir, ".adaptive-learning"), { recursive: true });
  writeFileSync(join(dir, ".adaptive-learning", "skill-proposals.jsonl"), rows.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return dir;
}

function build(t, { hostSync = false, skillWorkshop = null, roster = (agents) => ({ entries: agents }) } = {}) {
  const root = makeTempDir("skill-ledgers-");
  const workspaceDir = join(root, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const hostConfig = { agents: roster({ main: { workspace: workspaceDir }, helper: { workspace: workspaceDir } }) };
  const asked = [];
  const llm = { complete: async (request) => { asked.push(request); return { text: "Spart einen Schritt.", provider: "test", model: "test", usage: {} }; } };
  const host = createStubHost({
    stateDir: join(root, "state"),
    config: () => hostConfig,
    workspaceDir: async () => workspaceDir,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    runtime: { llm, config: { current: () => hostConfig }, agent: { resolveAgentWorkspaceDir: () => workspaceDir } },
    llm,
    capabilities: { skillWorkshop },
  });
  const workshop = createFakeWorkshopHost({ rootDir: join(root, "workshop-skills") });
  const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  const one = async () => vector();
  const engine = createEngine(host, {
    baseDbPath: join(root, "lancedb-namespaced"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, temporalContext: { enabled: false },
    conversationReactivationRecall: { enabled: false },
    skillMiner: { enabled: true, ...(hostSync ? { hostSync: { enabled: true } } : {}) },
  }, { internals: { embeddings: { embed: one, embedQuery: one, embedPassage: one, embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} } } });
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const internals = internalsOf(engine);
  return { engine, internals, stateDir: join(root, "state"), workspaceDir, workshop, asked, privateDir: internals.skillLedgerDirForAgent("main") };
}

describe("skill proposals in more than one ledger", () => {
  it("one reader merges the ledgers, keeps where each proposal is stored and can stay with one agent", () => {
    const own = ledger(makeTempDir("ledger-own-"), [row(1, "active")]);
    const shared = ledger(makeTempDir("ledger-shared-"), [row(1, "rejected"), row(2, "pending_review"), row(3, "active", { agentId: "helper" })]);
    const dirs = [own, shared, own, null];
    assert.deepEqual(readProposalLedgers(dirs).map((p) => [p.id, p.status, p.ledgerDir]), [
      [ID(1), "active", own], [ID(2), "pending_review", shared], [ID(3), "active", shared],
    ]);
    assert.deepEqual(readProposalLedgers(dirs, { agentId: "main" }).map((p) => p.id), [ID(1), ID(2)]);
    assert.equal(findProposalWorkspace(dirs, ID(2)), shared);
    assert.equal(findProposalWorkspace(dirs, "missing"), null);
  });

  it("list and review cover every ledger, with and without an open proposal", () => {
    const own = ledger(makeTempDir("ledger-own-"), []);
    const shared = ledger(makeTempDir("ledger-shared-"), [row(1, "active"), row(2, "activation_partial")]);
    assert.match(listActiveSkills([own, shared], { lang: "de" }), /Titel 1[\s\S]*Titel 2/);
    assert.match(buildSkillReviewPayload([own, shared], { lang: "de" }).text, /Titel 2/);
    ledger(own, [row(3, "pending_review")]);
    const review = buildSkillReviewPayload([own, shared], { lang: "de", userId: "u", chatId: "c" });
    assert.match(review.text, /Titel 3[\s\S]*Titel 2/);
    assert.equal(review.inline_keyboard.length, 2);
    assert.match(listActiveSkills([own, shared], { lang: "de" }), /Titel 1/);
  });

  it("N56-A-17 the dashboard lists the agents of every config shape", (t) => {
    const array = (agents) => Object.entries(agents).map(([id, agent]) => ({ ...agent, id }));
    for (const roster of [(agents) => ({ list: array(agents) }), (agents) => ({ entries: array(agents) })]) {
      const { internals, workspaceDir } = build(t, { roster });
      ledger(workspaceDir, [row(2, "pending_review"), row(3, "active", { agentId: "helper" })]);
      const shown = internals.collectSkillWorkshopDashboard().workspaces.flatMap((entry) => entry.agents);
      assert.deepEqual(shown.map((entry) => entry.agentId), ["helper", "main"]);
    }
  });

  it("the dashboard shows and acts on workspace proposals, each under its own agent", async (t) => {
    const { internals, workspaceDir, privateDir } = build(t);
    ledger(privateDir, [row(1, "active")]);
    ledger(workspaceDir, [row(2, "pending_review"), row(3, "active", { agentId: "helper" })]);
    const shown = internals.collectSkillWorkshopDashboard().workspaces.flatMap((entry) => entry.agents);
    assert.deepEqual(shown.map((entry) => [entry.agentId, entry.proposals.map((p) => p.id)]), [["helper", [ID(3)]], ["main", [ID(1), ID(2)]]]);

    const seen = await internals.dashboardSkillAction("main", ID(2), (found) => found);
    assert.equal(seen.ledgerDir, realPath(workspaceDir));
    assert.equal(seen.proposal.status, "pending_review");
    assert.equal(seen.memoryCtx.workspaceDir, realPath(workspaceDir), "activation needs the workspace to read shared evidence");
    assert.equal((await internals.dashboardSkillAction("main", ID(1), (found) => found)).ledgerDir, privateDir);
    assert.deepEqual(await internals.dashboardSkillAction("main", ID(3), (found) => found), { ok: false, reason: "not_found" });
  });

  it("the benefit backfill fills workspace proposals too", async (t) => {
    const { engine, workspaceDir, privateDir, asked } = build(t);
    ledger(privateDir, [row(1, "active")]);
    ledger(workspaceDir, [row(2, "pending_review")]);
    const outcome = await engine.jobs.run("skill-benefit-backfill", "main");
    assert.equal(asked.length, 2, JSON.stringify(outcome));
    assert.equal(readProposals(privateDir)[0].benefit, "Spart einen Schritt.");
    assert.equal(readProposals(workspaceDir)[0].benefit, "Spart einen Schritt.");
  });

  it("the Workshop sync treats a draft bound in any ledger as ours, also in an older stored round", async () => {
    const root = makeTempDir("ledger-sync-");
    const own = ledger(join(root, "own"), []);
    const shared = join(root, "shared");
    const host = createFakeWorkshopHost({ rootDir: join(root, "skills") });
    const published = await host.client.createProposal({ agentId: "main", proposal: row(1, "pending_review", { benefit: "b" }) });
    const options = { client: host.client, resolveLedgerDir: () => own, enabled: true, minRefreshMs: 0 };
    ledger(shared, [row(1, "pending_review", { openClawWorkshop: { proposalId: published.proposalId } })]);
    const sync = createSkillWorkshopSync({ ...options, readLedger: (dir, agentId) => readProposalLedgers([dir, shared], { agentId }) });
    await sync.refresh("main", { force: true });
    assert.equal(sync.read("main").drafts[0].kind, "plur1bus");

    const { state } = readSyncState(own, { agentId: "main" });
    state.drafts[0].kind = "orphan";
    writeSyncState(own, state);
    assert.equal(sync.read("main").drafts[0].kind, "plur1bus");
    const refused = await applyForeignDraftAction(own, { draftId: published.proposalId, rev: "a".repeat(64) }, { agentId: "main", skillWorkshop: host.client, sync });
    assert.equal(refused.reason, "draft_bound");
  });
});

describe("N56-F-3 weekly skill reminder", () => {
  const presentedAt = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const presented = (dir, days, proposalIds) => writeFileSync(join(dir, ".adaptive-learning", "skill-proposals-presented.jsonl"),
    `${JSON.stringify({ presentedAt: presentedAt(days), proposalIds })}\n`);
  const remind = async (engine) => {
    const { blocks } = await engine.recall({
      query: "Was steht heute an?", agent: { origin: "user", background: false }, signal: AbortSignal.timeout(20_000),
      principal: { agentId: "main", workspace: "workspace:v1:main", channel: "telegram", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "inferred" },
    });
    return /<skill-proposal-reminder>[\s\S]*?<\/skill-proposal-reminder>/.exec(JSON.stringify(blocks))?.[0] ?? "";
  };

  it("names private and workspace proposals together, once a week", async (t) => {
    const { engine, workspaceDir, privateDir } = build(t);
    ledger(privateDir, [row(1, "pending_review", { description: "privat" })]);
    ledger(workspaceDir, [row(2, "pending_review", { description: "geteilt" })]);
    const first = await remind(engine);
    assert.match(first, /privat/);
    assert.match(first, /\b1\b/, "the workspace proposal is counted as one more");
    assert.equal(await remind(engine), "");
    presented(privateDir, 7, [ID(1)]);
    assert.equal(await remind(engine), "", "the workspace ledger was presented just now");
    presented(workspaceDir, 7, [ID(2)]);
    assert.match(await remind(engine), /privat/);
  });

  it("never shows another agent's proposal, and its reminder does not use up this agent's week", async (t) => {
    const { engine, workspaceDir, privateDir } = build(t);
    ledger(privateDir, []);
    ledger(workspaceDir, [row(3, "pending_review", { agentId: "helper", description: "fremd" })]);
    assert.equal(await remind(engine), "");
    ledger(workspaceDir, [row(3, "pending_review", { agentId: "helper", description: "fremd" }), row(2, "pending_review", { agentId: undefined, description: "alt" })]);
    presented(workspaceDir, 0, [ID(3)]);
    const own = await remind(engine);
    assert.match(own, /alt/, "a row from a version without an agent stays visible");
    assert.doesNotMatch(own, /fremd/);
  });
});

describe("N56-F-4 approving in the chat a skill the Workshop has already applied", () => {
  const hash = "a".repeat(64);
  const bound = (extra = {}) => row(1, "pending_review", { openClawWorkshop: { proposalId: "d-1", revisionHash: hash, status: "pending" }, ...extra });
  const chat = (t) => {
    const archived = [];
    const built = build(t, { skillWorkshop: {
      inspectProposal: async () => ({ proposalId: "d-1", skillName: "skill-1", revisionHash: hash, status: "applied" }),
      applyProposal: async () => { throw new Error("already applied"); },
      archiveSkill: async ({ name }) => { archived.push(name); return {}; },
    } });
    const hostFile = join(built.stateDir, "agents", "main", "agent", "workshop-skills", "skill-1", "SKILL.md");
    mkdirSync(dirname(hostFile), { recursive: true });
    writeFileSync(hostFile, "# skill\n");
    const memoryCtx = {
      agentId: "main", userId: "7", userPrincipal: "user:v1:x", chatId: "7", chatKind: "private", conversationPrincipal: "c",
      workspaceDir: built.workspaceDir, workspaceIdentity: "workspace:v1:main",
    };
    Object.assign(built.internals.commandBodies, {
      checkArgsLength: () => null, checkAuth: async () => null, resolveDenialLocale: () => ({ lang: "de", tone: "default" }),
    });
    const run = async (args) => (await built.internals.runPlur1busCommand(
      { args, agentId: "main", workspaceDir: built.workspaceDir, lang: "de" }, [], { memoryCtx },
    )).text;
    return { ...built, archived, hostFile, run };
  };
  const saved = (dir) => readProposals(dir)[0].activation.skillPath;

  it("stores the host's path for approve and for confirm, so a withdrawal reaches the host", async (t) => {
    const f = chat(t);
    ledger(f.privateDir, [bound()]);
    await f.run(`skills approve ${ID(1)}`);
    assert.equal(readProposals(f.privateDir)[0].status, "active");
    assert.equal(saved(f.privateDir), f.hostFile);
    const { skillWorkshop } = f.internals.skillActivationDeps("main");
    await retireActiveSkill(f.privateDir, ID(1), { agentId: "main", skillWorkshop });
    assert.deepEqual(f.archived, ["skill-1"]);

    ledger(f.privateDir, [bound()]);
    const nonce = /Annehmen [^\n]*skills confirm ([0-9a-f-]{36})/.exec(await f.run("skills review"))?.[1];
    await f.run(`skills confirm ${nonce}`);
    assert.equal(saved(f.privateDir), f.hostFile);
  });

  it("replaces a path an older version stored, also when a hand-written skill of the same name lies there", async (t) => {
    const f = chat(t);
    for (const handwritten of [false, true]) {
      const wrong = join(f.workspaceDir, "skills", "skill-1", "SKILL.md");
      if (handwritten) {
        mkdirSync(dirname(wrong), { recursive: true });
        writeFileSync(wrong, "# mine\n");
      }
      ledger(f.workspaceDir, [bound({
        status: "activation_partial", openClawWorkshop: { proposalId: "d-1", revisionHash: hash, status: "applied" },
        activation: { skillPath: wrong, evidence: {} },
      })]);
      await f.run(`skills approve ${ID(1)}`);
      assert.equal(saved(f.workspaceDir), f.hostFile);
      assert.equal(existsSync(wrong), handwritten);
    }
  });
});
