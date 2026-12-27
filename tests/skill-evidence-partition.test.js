// Evidence of a shared skill proposal lives in the shared pool. Reading it and
// raising its trust status go to that table, within the partition's ACL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { internalsOf } from "../engine/internals.js";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { readProposals } from "../lib/jobs/skill-miner/proposal-writer.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { activateSkillProposal } from "../lib/telegram-commands/skill-commands.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { USER_PRINCIPAL, principal, seedAndGetId, setup, userAgent } from "./helpers/shared-workspace-engine.js";

for (const scope of ["workspace", "user"]) {
  test(`${scope} evidence is read and raised in the shared table only`, async t => {
    const { workspaceDir, engine } = setup(`skill-evidence-${scope}-`);
    t.after(() => engine.close({ budgetMs: 5_000 }));
    const { sharedMemoryPool, skillActivationDeps } = internalsOf(engine);
    const anna = principal("anna", scope === "user" ? { user: USER_PRINCIPAL } : {});
    const source = await seedAndGetId(engine, "anna", "The office plants are watered every Tuesday morning.", "office plants");
    const { sharedId } = await engine.memory.share(source, scope, anna, userAgent);
    const contextFor = agentId => ({
      ...resolveMemoryRequestContext({ agentId, workspaceDir }),
      ...(scope === "user" ? { userPrincipal: USER_PRINCIPAL } : {}),
    });
    const memoryCtx = contextFor("anna");
    const lease = (ctx, fn) => (scope === "workspace" ? sharedMemoryPool.withWorkspaceDb(ctx, fn) : sharedMemoryPool.withUserDb(ctx, fn));
    const row = () => lease(memoryCtx, db => db.getById(sharedId));
    await lease(memoryCtx, db => db.update(sharedId, { epistemicStatus: "observed" }));
    const aclBindings = buildRemPartitions(memoryCtx).find(partition => partition.scope === scope);

    // Without the partition, or for a request outside of it, the row stays unread.
    const options = { actor: "tester", actorTier: "human", reason: "test" };
    const deps = skillActivationDeps("anna", { ...options, memoryCtx });
    assert.equal(await deps.loadEvidenceRecord(sharedId), null);
    const stranger = scope === "workspace"
      ? resolveMemoryRequestContext({ agentId: "carol", workspaceDir: join(workspaceDir, "..", "other-ws") })
      : resolveMemoryRequestContext({ agentId: "carol", workspaceDir });
    assert.equal(await skillActivationDeps("carol", { ...options, memoryCtx: stranger }).loadEvidenceRecord(sharedId, aclBindings), null);

    const ledger = makeTempDir();
    mkdirSync(join(ledger, ".adaptive-learning"), { recursive: true });
    writeFileSync(join(ledger, ".adaptive-learning", "skill-proposals.jsonl"), JSON.stringify({
      id: "p1", agentId: "anna", skillName: "office-plants", skillTitle: "Office plants", description: "d", instructions: "i",
      status: "pending_review", aclBindings, evidence: { memoryIds: [sharedId] }, createdAt: new Date().toISOString(),
    }) + "\n");
    const result = await activateSkillProposal(ledger, "p1", { ...deps, skillWorkshop: null });
    assert.equal(result.ok, true, JSON.stringify(readProposals(ledger)[0].activation));
    assert.equal(readProposals(ledger)[0].status, "active", JSON.stringify(readProposals(ledger)[0].activation));
    assert.equal((await row()).epistemicStatus, "corroborated");
  });
}

test("evidence of an older shared proposal is still found in the agent's own table", async t => {
  const { workspaceDir, engine } = setup("skill-evidence-own-");
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const id = await seedAndGetId(engine, "anna", "The office plants are watered every Tuesday morning.", "office plants");
  const memoryCtx = resolveMemoryRequestContext({ agentId: "anna", workspaceDir });
  const deps = internalsOf(engine).skillActivationDeps("anna", { actor: "tester", actorTier: "human", reason: "test", memoryCtx });
  const record = await deps.loadEvidenceRecord(id, { scope: "workspace", agentId: "anna", workspaceIdentity: memoryCtx.workspaceIdentity });
  assert.equal(record?.id, id);
  assert.equal((await deps.applyEpistemicStatus(id, "corroborated", record)).ok, true);
});

test("N64-F-4 evidence that is certainly gone counts as settled, an unreadable one is tried again", async t => {
  const { workspaceDir, engine } = setup("skill-evidence-gone-");
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const id = await seedAndGetId(engine, "anna", "The office plants are watered every Tuesday morning.", "office plants");
  const { pool, skillActivationDeps } = internalsOf(engine);
  const memoryCtx = resolveMemoryRequestContext({ agentId: "anna", workspaceDir });
  const deps = skillActivationDeps("anna", { actor: "tester", actorTier: "human", reason: "test", memoryCtx });
  const ledger = makeTempDir();
  mkdirSync(join(ledger, ".adaptive-learning"), { recursive: true });
  // As an earlier version left it behind: the memory was corrected, the skill never became active.
  writeFileSync(join(ledger, ".adaptive-learning", "skill-proposals.jsonl"), JSON.stringify({
    id: "p1", agentId: "anna", skillName: "office-plants", skillTitle: "Office plants", description: "d", instructions: "i",
    status: "activation_partial", activation: { skillPath: "", evidence: { [id]: { ok: false, reason: "acl_or_missing" } } },
    aclBindings: { scope: "agent-private", agentId: "anna", workspaceIdentity: "", ownerUserId: "" }, evidence: { memoryIds: [id] }, createdAt: new Date().toISOString(),
  }) + "\n");
  const approve = async () => {
    await activateSkillProposal(ledger, "p1", { ...deps, skillWorkshop: null });
    const [{ status, activation }] = readProposals(ledger);
    return { status, evidence: activation.evidence[id] };
  };

  const { withDb } = pool;
  pool.withDb = async () => { throw new Error("store busy"); };
  assert.deepEqual(await approve(), { status: "activation_partial", evidence: { ok: false, reason: "acl_or_missing" } });
  pool.withDb = withDb;

  await pool.withDb("anna", db => db.delete(id));
  assert.deepEqual(await approve(), { status: "active", evidence: { ok: true, reason: "skipped", note: "memory_gone" } });
});

test("N64-F-4 evidence a request may not read is not taken for gone", async t => {
  const { workspaceDir, engine } = setup("skill-evidence-denied-");
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const anna = resolveMemoryRequestContext({ agentId: "anna", workspaceDir });
  const aclBindings = buildRemPartitions(anna).find(partition => partition.scope === "workspace");
  const stranger = resolveMemoryRequestContext({ agentId: "carol", workspaceDir: join(workspaceDir, "..", "other-ws") });
  const deps = internalsOf(engine).skillActivationDeps("carol", { actor: "tester", actorTier: "human", reason: "test", memoryCtx: stranger });
  const id = "d4563cc9-7611-4528-992a-075f8889a001";
  assert.equal(await deps.loadEvidenceRecord(id, aclBindings), null);
  assert.equal(deps.isEvidenceGone(id), false);
});
