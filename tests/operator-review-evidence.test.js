import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createReviewButtons } from "../engine/commands/review-buttons.js";
import { isOperatorCommand } from "../lib/command-origin.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { handleObsidianBridgeCommand } from "../lib/obsidian-control-room.js";
import { parseObsidianCommandPlan, parseObsidianCommandSyntax } from "../lib/obsidian-mutation-policy.js";
import { latestOwnedReviewBundleId, loadOwnedReviewBundle, updateOwnedReviewBundle } from "../lib/obsidian-review-authority.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "reviewer", accountId = "default", senderId = "42";
const proposal = (risk, text) => ({ type: "memory_promotion", risk, reason: text, text });
// What runOperatorCommand, a native cron and a Gateway client hand over.
const OPERATOR_CONTEXTS = {
  operator: { origin: "operator", source: "cli", gatewayClientScopes: [] },
  cron: { origin: "cron", source: "cron" },
  gateway: { gatewayClientScopes: ["operator.write"] },
};
// A real channel command carries no origin, and the host key is undefined.
const CHAT_CONTEXTS = { chat: {}, "chat with an empty host key": { gatewayClientScopes: undefined } };

function fixture({ autoApplyLowRisk = false } = {}) {
  const baseDbPath = makeTempDir("operator-review-db-"), vaultPath = makeTempDir("operator-review-vault-");
  const memoryCtx = resolveMemoryRequestContext({
    agentId, channel: "telegram", accountId, sessionKey: `agent:${agentId}:telegram:default:direct:42`,
    userId: senderId, chatId: senderId, chatKind: "private", workspaceDir: baseDbPath, conversationPrincipal: "proved",
  });
  const messages = [], writes = [];
  const config = { vaultPath, mode: "apply", allowWrite: true, autoApplyLowRisk };
  const cfg = { language: "de", review: { morningButtons: true, mergePush: false, modelButtons: false }, obsidianBridge: config };
  const host = { logger: { warn() {} }, capabilities: { reviewTransport: { owner: async () => ({ memoryCtx, send: m => { messages.push(m); } }) } } };
  const policy = parseObsidianCommandPlan(["review", "apply"], {
    memoryCtx, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true,
  }).mutationPolicy;
  const context = {
    config, baseDbPath, vaultConfirmed: true, memoryCtx, pluginConfig: cfg, workspaceDir: baseDbPath,
    memoryStore({ payload }) { writes.push(payload); return { memoryId: randomUUID() }; },
  };
  const buttons = createReviewButtons({
    baseDbPath, cfg, host, workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    runMorningAction: (ctx, morningAction) => handleObsidianBridgeCommand(["review", "quickapply", morningAction.bundleId],
      { ...context, commandCtx: { lang: "de" }, memoryCtx: ctx, morningAction }),
  });
  const run = (tokens, commandCtx = {}, extra) => handleObsidianBridgeCommand(tokens,
    { ...context, commandCtx: { lang: "de", ...commandCtx }, ...extra });
  const latest = () => latestOwnedReviewBundleId({ policy });
  return {
    principal: memoryCtx.userPrincipal, policy, messages, writes, run, latest,
    prepare: (proposals, commandCtx) => run(["morning-review"], commandCtx, { proposals, pushMorning: buttons.pushMorning }),
    tap: m => buttons.click({ payload: m.buttons.flat()[0].callback_data.slice(6), senderId, chatId: senderId, accountId }),
    items: () => loadOwnedReviewBundle({ policy, bundleId: latest() }).items,
    audit: () => readFileSync(join(baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line)),
  };
}

async function decideEverything(f, commandCtx) {
  await f.prepare(["low", "medium", "medium", "medium", "medium"].map((risk, i) => proposal(risk, "private " + i)));
  const bundleId = f.latest();
  const [, single, rejected, snoozed, conflicted] = f.items();
  await f.run(["review", "quickapply", bundleId], commandCtx);
  await f.run(["review", "approve", bundleId, single.id], commandCtx);
  await f.run(["review", "apply", bundleId], commandCtx);
  await f.run(["review", "reject", bundleId, rejected.id], commandCtx);
  await f.run(["review", "snooze", bundleId, snoozed.id, "--until", "2099-01-01"], commandCtx);
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    Object.assign(record.items.find(item => item.id === conflicted.id), {
      status: "approved", pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } },
    });
    return record;
  } });
  await f.run(["review", "reject", bundleId, conflicted.id], commandCtx, {
    inspectReviewWrite(_item, _policy, keepBoth) { keepBoth(); return "conflict"; },
  });
}

test("isOperatorCommand separates borrowed identities from channel commands", () => {
  for (const [name, ctx] of Object.entries(OPERATOR_CONTEXTS)) assert.equal(isOperatorCommand(ctx), true, name);
  for (const ctx of [...Object.values(CHAT_CONTEXTS), { origin: "user" }, null, undefined]) assert.equal(isOperatorCommand(ctx), false);
});

for (const [name, commandCtx] of Object.entries(OPERATOR_CONTEXTS)) {
  test("N55-F-1 review decisions through " + name + " never name the chat owner as the decider", async () => {
    const f = fixture();
    await decideEverything(f, commandCtx);
    const [quick, single, rejected, snoozed, conflicted] = f.items();
    // The operator path stays usable, also for a single higher risk.
    assert.deepEqual([quick, single, rejected, snoozed, conflicted].map(i => i.status),
      ["applied", "applied", "rejected", "snoozed", "blocked"]);
    assert.deepEqual(f.writes.map(w => w.text), ["private 0", "private 1"]);
    for (const [item, selection] of [[quick, "bulk"], [single, "individual"]]) {
      const { approvedBy, approvalSource, sessionPrincipal, selection: chosen } = item.approvalMetadata;
      assert.deepEqual({ approvedBy, approvalSource, sessionPrincipal, chosen },
        { approvedBy: "operator", approvalSource: "operator_command", sessionPrincipal: f.principal, chosen: selection });
    }
    const rows = f.audit().filter(row => row.event.startsWith("obsidian.review."));
    assert.deepEqual([...new Set(rows.map(row => row.event.slice(16)))].sort(), ["apply", "approve", "merge_conflict", "reject", "snooze"]);
    for (const row of rows) {
      assert.equal(row.actorId, "operator", row.event);
      assert.equal(row.sessionPrincipal, f.principal, row.event);
    }
    assert.doesNotMatch(JSON.stringify(rows), /private/);
  });
}

for (const [name, commandCtx] of Object.entries(CHAT_CONTEXTS)) {
  test("N55-F-1 review decisions from a " + name + " keep the authenticated person", async () => {
    const f = fixture();
    await decideEverything(f, commandCtx);
    for (const item of f.items().slice(0, 2)) {
      assert.equal(item.approvalMetadata.approvedBy, f.principal);
      assert.equal(item.approvalMetadata.approvalSource, "human_review");
      assert.ok(!("sessionPrincipal" in item.approvalMetadata));
    }
    for (const row of f.audit()) {
      assert.equal(row.actorId, f.principal, row.event);
      assert.ok(!("sessionPrincipal" in row), row.event);
    }
  });
}

test("N55-F-1 a private card prepared by the cron still records the person who tapped it", async () => {
  const f = fixture();
  await f.prepare([proposal("low", "private card")], OPERATOR_CONTEXTS.operator);
  await f.tap(f.messages[0]);
  const [item] = f.items();
  assert.equal(item.status, "applied");
  assert.equal(item.approvalMetadata.approvedBy, f.principal);
  assert.equal(item.approvalMetadata.approvalSource, "human_review");
  assert.ok(f.audit().every(row => row.actorId === f.principal && !("sessionPrincipal" in row)));
});

test("N55-F-1 the automatic path stays automatic when an operator prepares the review", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  await f.prepare([{ ...proposal("low", "private auto"), type: "task_suggestion" }], OPERATOR_CONTEXTS.operator);
  assert.equal(f.items()[0].approvalMetadata.approvalSource, "auto_low_risk");
  for (const row of f.audit()) {
    assert.equal(row.actorId, "auto");
    assert.ok(!("sessionPrincipal" in row) && !("triggeredBy" in row));
  }
});

test("N55-F-1 an operator completes an interrupted human approval without replacing its evidence", async () => {
  const f = fixture();
  await f.prepare([proposal("medium", "private pending")]);
  const bundleId = f.latest();
  await f.run(["review", "approve", bundleId, f.items()[0].id]);
  const evidence = f.items()[0].approvalMetadata;
  const pendingMemoryId = randomUUID();
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    record.items[0].pendingMemoryId = pendingMemoryId;
    return record;
  } });
  await f.run(["review", "apply", bundleId], OPERATOR_CONTEXTS.operator, { inspectReviewWrite: () => "applied" });
  const [item] = f.items();
  assert.equal(item.status, "applied");
  assert.equal(item.appliedMemoryId, pendingMemoryId);
  assert.deepEqual(item.approvalMetadata, evidence);
  assert.deepEqual(f.audit().map(row => [row.event.slice(16), row.actorId]), [["approve", f.principal], ["apply", "operator"]]);
});

test("N55-F-3 German command words work with and without umlauts", async () => {
  const f = fixture();
  await f.prepare([proposal("low", "private word")]);
  for (const [words, command] of [
    [["erklären", "erklaeren", "erklären", "aufdröseln", "aufdroeseln"], "explain"],
    [["ausführen", "ausfuehren"], "apply"],
  ]) for (const word of words) assert.equal(parseObsidianCommandSyntax(["review", word]).subcommand, command, word);
  const expected = (await f.run(["review", "explain"])).text;
  assert.match(expected, /Vorschläge insgesamt: 1/);
  for (const word of ["erklären", "aufdröseln"]) assert.equal((await f.run(["review", word])).text, expected, word);
});
