/**
 * 7.27.0 (Workshop sync option): `/plur1bus skills restore <id>` restores an archived target and approves
 * the pending extension. Two steps like approve and reject: the command only shows what will happen and
 * stores a nonce, `skills confirm <nonce>` runs every check again on the live host state.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { readProposals } from "../lib/jobs/skill-miner/proposal-writer.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "agent-a";
const PID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LIVE = "---\nname: weekly-deploy\ndescription: \"live\"\n---\n\n# Weekly deploy\n\nBackup, then deploy.\n";
const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
  normalizeMessageChannel(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
});

async function harness(t, { hostSync = true, archive = true } = {}) {
  const baseDbPath = makeTempDir("restore-tg-db-");
  const workspaceDir = makeTempDir("restore-tg-ws-");
  t.after(() => {
    rmSync(baseDbPath, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });
  const host = createFakeWorkshopHost({ rootDir: join(workspaceDir, "workshop-skills"), live: { "weekly-deploy": LIVE } });
  const plan = { id: PID, agentId: AGENT, skillName: "weekly-deploy", skillTitle: "Weekly deploy", description: "d", instructions: "Also check the log.", benefit: "b", evidence: { memoryIds: [], grade: "corroborated" } };
  const published = await host.client.updateProposal({ agentId: AGENT, proposal: { ...plan, updateOf: "base-1" } });
  if (archive) await host.client.archiveSkill({ agentId: AGENT, name: "weekly-deploy", reason: "unused for 30 days" });
  mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
  const acl = { scope: "agent-private", agentId: AGENT, workspaceIdentity: "", ownerUserId: "" };
  appendFileSync(join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({ ...plan, id: "base-1", instructions: "Backup.", status: "active", aclBindings: acl })}\n`);
  appendFileSync(join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
    ...plan, aclBindings: acl, updateOf: "base-1", status: "pending_review",
    openClawWorkshop: { proposalId: published.proposalId, revisionHash: published.revisionHash, status: "pending", operation: "update", baseContentHash: published.baseContentHash },
  })}\n`);
  host.calls.length = 0;
  const logs = [];
  const register = async () => {
    const pluginModule = await import(`../index.js?restore-tg=${Math.random().toString(36).slice(2)}`);
    const commands = [];
    const api = {
      pluginConfig: {
        baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
        autoCapture: false, autoRecall: false, neo: { enabled: false }, merging: { enabled: false },
        skillMiner: { enabled: true, ...(hostSync ? { hostSync: { enabled: true, minRefreshSeconds: 30 } } : {}) },
        security: { allowedUserIds: ["12345"] }, obsidianBridge: { enabled: false }, featureCronSetup: { auto: false }, gc: { enabled: false },
      },
      config: { workspaceDir },
      logger: { debug() {}, info() {}, warn(message) { logs.push(String(message)); }, error() {} },
      runtime: { llm: null, agent: { async resolveAgentWorkspaceDir(config) { return config?.workspaceDir || baseDbPath; } } },
      resolvePath: (value) => value,
      registerCommand(command) { commands.push(command); },
      registerGatewayMethod() {}, registerCli() {}, registerTool() {}, registerService() {}, on() {},
    };
    pluginModule.default.register(api, { importRouting: async () => routingCapability, skillWorkshop: host.client });
    return commands.find((command) => command.name === "plur1bus").handler;
  };
  const handler = await register();
  const ctx = (args, extra = {}) => ({
    args, agentId: AGENT, channel: "telegram", accountId: "default", from: "telegram:12345", to: "telegram:12345",
    senderId: "12345", userId: "12345", chatId: "telegram:12345", sessionKey: "agent:agent-a:telegram:direct:12345",
    config: { workspaceDir }, workspaceDir, ...extra,
  });
  return { handler, reload: register, ctx, host, workspaceDir, logs, proposal: () => readProposals(workspaceDir).find((entry) => entry.id === PID) };
}
const nonceOf = (reply) => reply.text.match(/skills confirm ([0-9a-f-]{36})/i)?.[1];

test("restore: the command only announces, the confirmation restores and approves, the nonce works once", async (t) => {
  const h = await harness(t);
  const announce = await h.handler(h.ctx(`skills restore ${PID}`));
  const nonce = nonceOf(announce);
  assert.ok(nonce, announce.text);
  assert.match(announce.text, /weekly-deploy/);
  assert.equal(h.host.count("restore"), 0, "nothing restored before the confirmation");
  assert.equal(h.proposal().status, "pending_review");

  const done = await h.handler(h.ctx(`skills confirm ${nonce}`));
  assert.match(done.text, /restored/i, `${done.text}\n${h.logs.join("\n")}`);
  assert.equal(h.host.count("restore"), 1);
  assert.ok(h.host.live.has("weekly-deploy"));
  assert.equal(h.proposal().status, "active");
  assert.ok(h.proposal().openClawWorkshop.changeId, "with the sync on, the ledger remembers the host change id");

  const again = await h.handler(h.ctx(`skills confirm ${nonce}`));
  assert.doesNotMatch(again.text, /restored and the extension applied/);
  assert.equal(h.host.count("restore"), 1);
});

test("restore: the confirmation repeats the checks, a skill that came back in the meantime is never overwritten", async (t) => {
  const h = await harness(t);
  const nonce = nonceOf(await h.handler(h.ctx(`skills restore ${PID}`)));
  h.host.live.set("weekly-deploy", `${LIVE}\nNewer version.\n`);
  h.host.archived.delete("weekly-deploy");
  const reply = await h.handler(h.ctx(`skills confirm ${nonce}`));
  assert.match(reply.text, /not \(or no longer\) archived/);
  assert.equal(h.host.count("restore"), 0);
  assert.match(h.host.live.get("weekly-deploy"), /Newer version/);
  assert.equal(h.proposal().status, "pending_review");
});

test("restore: a target that is not archived is refused before any nonce exists", async (t) => {
  const h = await harness(t, { archive: false });
  const reply = await h.handler(h.ctx(`skills restore ${PID}`));
  assert.match(reply.text, /not \(or no longer\) archived/);
  assert.equal(nonceOf(reply), undefined);
});

test("restore: without the sync option nothing is read or changed", async (t) => {
  const h = await harness(t, { hostSync: false });
  const reply = await h.handler(h.ctx(`skills restore ${PID}`));
  assert.match(reply.text, /needs the Workshop sync/);
  assert.equal(h.host.calls.length, 0);
  // T-Y1: the read commands add no host call without the option either
  await h.handler(h.ctx("skills review"));
  await h.handler(h.ctx("skills list"));
  await h.handler(h.ctx("skills host"));
  assert.equal(h.host.calls.length, 0);
  const help = await h.handler(h.ctx("skills"));
  assert.match(help.text, /skills restore <id>/);
});

test("restore: a Gateway caller without operator.admin never reaches the host", async (t) => {
  const h = await harness(t);
  for (const scopes of [[], ["operator.write"]]) {
    const reply = await h.handler(h.ctx(`skills restore ${PID}`, { gatewayClientScopes: scopes }));
    assert.match(reply.text, /^🔒/);
  }
  assert.equal(h.host.calls.length, 0);
});

test("restore: review marks an archived target from the sidecar and hints at the command", async (t) => {
  const h = await harness(t);
  // `skills host` refreshes the sidecar (read-only); its ledger directory does not exist yet in this setup.
  const host = await h.handler(h.ctx("skills host"));
  assert.match(host.text, /weekly-deploy/, `${host.text}\n${h.logs.join("\n")}`);
  const review = await h.handler(h.ctx("skills review"));
  assert.match(review.text, /Target archived: \/plur1bus skills restore/);
});

test("restore: after a restart review and list mark archived skills from the stored sidecar, without a host call", async (t) => {
  const h = await harness(t);
  await h.handler(h.ctx("skills host"));
  const reloaded = await h.reload();
  h.host.calls.length = 0;
  const review = await reloaded(h.ctx("skills review"));
  assert.match(review.text, /Target archived: \/plur1bus skills restore/);
  assert.equal(h.host.calls.length, 0, "marking reads the sidecar only");
  appendFileSync(join(h.workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", status: "active", skillName: "weekly-deploy", skillTitle: "Weekly deploy", description: "d", agentId: AGENT })}\n`);
  assert.match((await reloaded(h.ctx("skills list"))).text, /archived in the Workshop/);
});

test("approve: with the sync the archived-target answer names the restore command, without it the CLI", async (t) => {
  const on = await harness(t);
  assert.match((await on.handler(on.ctx(`skills approve ${PID}`))).text, new RegExp(`/plur1bus skills restore ${PID}`));
  const off = await harness(t, { hostSync: false });
  const reply = await off.handler(off.ctx(`skills approve ${PID}`));
  assert.match(reply.text, /openclaw skills workshop restore weekly-deploy/);
  assert.doesNotMatch(reply.text, /plur1bus skills restore/);
});

test("approve and confirm remember the host change id in the ledger only with the sync (ledger stays as before without it)", async (t) => {
  const direct = await harness(t, { archive: false });
  assert.match((await direct.handler(direct.ctx(`skills approve ${PID}`))).text, /approved|bestätigt/i);
  assert.equal(direct.proposal().status, "active");
  assert.ok(direct.proposal().openClawWorkshop.changeId, "approve with the sync records changeId");
  assert.ok(direct.proposal().openClawWorkshop.versionId || direct.proposal().openClawWorkshop.changeId);

  const viaReview = await harness(t, { archive: false });
  const review = await viaReview.handler(viaReview.ctx("skills review"));
  const approveNonce = review.text.match(/Approve .*skills confirm ([0-9a-f-]{36})/)?.[1];
  assert.ok(approveNonce, review.text);
  await viaReview.handler(viaReview.ctx(`skills confirm ${approveNonce}`));
  assert.equal(viaReview.proposal().status, "active");
  assert.ok(viaReview.proposal().openClawWorkshop.changeId, "confirm with the sync records changeId");

  const off = await harness(t, { archive: false, hostSync: false });
  await off.handler(off.ctx(`skills approve ${PID}`));
  assert.equal(off.proposal().status, "active");
  assert.equal(Object.hasOwn(off.proposal().openClawWorkshop, "changeId"), false, "without the sync the ledger row carries no change id");
  assert.equal(Object.hasOwn(off.proposal().openClawWorkshop, "versionId"), false);
});
