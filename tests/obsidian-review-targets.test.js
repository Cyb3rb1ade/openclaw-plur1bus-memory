// The owner rule belongs to the destination, never to the route that found it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { collectReviewTargets, hasRequiredReviewOwner } from "../lib/obsidian/review-targets.js";
import { createObsidianBridgeService, discoverObsidianWorkspaces } from "../lib/obsidian-bridge.js";
import { expireStaleBundles } from "../lib/obsidian-control-room.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { createOwnedReviewBundle, loadOwnedReviewBundle } from "../lib/obsidian-review-authority.js";
import { isOwnedVaultConfirmed, ownedVaultDigest, recordOwnedVaultConfirmation } from "../lib/obsidian-vault-authority.js";
import { canonicalPath } from "../lib/obsidian/safe-paths.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ID = "workspace:v1:";
const PENDING = randomUUID();

function openBundle(baseDbPath, memoryCtx, vaultPath, { bound = true, createdAt = "2020-01-01T00:00:00Z" } = {}) {
  const { mutationPolicy: policy } = parseObsidianCommandPlan(["review", "apply"], { memoryCtx, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true });
  const bundleId = "rb-" + randomUUID();
  createOwnedReviewBundle({ policy, bundleId, bundle: { ...(bound && { vaultDigest: ownedVaultDigest(vaultPath) }),
    bundle: { bundleId, status: "pending_user_review", createdAt }, items: [{ id: "item", status: "approved", pendingMemoryId: PENDING }] } });
  return { policy, bundleId };
}

function setup() {
  const root = makeTempDir("review-targets-");
  const dir = name => { const path = join(root, name); mkdirSync(path, { recursive: true }); return canonicalPath(path); };
  const baseDbPath = dir("db");
  const confirm = (agentId, workspace, path) => recordOwnedVaultConfirmation({
    baseDbPath, vaultPath: path, confirmationValidated: true, confirmationNonce: randomUUID(),
    memoryCtx: { agentId, workspaceIdentity: ID + workspace, workspaceId: ID + workspace },
  });
  const collect = async ({ vaultPath, workspaces = [], hosts, filter = {} }) => {
    const cfg = { vaultPath, workspaces };
    const { targets, errors } = await collectReviewTargets(cfg, discoverObsidianWorkspaces(cfg, { agentId: filter.agentId }), {
      ...filter, baseDbPath,
      ...(hosts && { reviewAgentIds: () => Object.keys(hosts), reviewWorkspaceIdentity: async ({ agentId }) => {
        const host = hosts[agentId];
        if (host instanceof Error) throw host;
        return host ? { workspaceIdentity: ID + host[0], workspaceDir: host[1] } : null;
      } }),
    });
    return { errors, targets, rows: targets.map(t => [t.agentId, t.workspaceId.slice(ID.length), t.path, t.requiresOwner]
      .concat(hasRequiredReviewOwner(t, baseDbPath))) };
  };
  return { dir, confirm, collect };
}

test("one table covers global vaults, mirrors, host folders and unassigned entries", async () => {
  const { dir, confirm, collect } = setup();
  const a = dir("a"), b = dir("b"), shared = dir("shared"), twice = dir("twice");
  confirm("anna", "w1", shared);
  confirm("anna", "w1", twice);
  confirm("bert", "w1", twice);
  const entry = (agent_id, workspace_id, path) => ({ ...(agent_id && { agent_id }), ...(workspace_id && { workspace_id }), ...(path && { path }) });
  for (const [name, input, rows] of [
    ["declared mirror", { workspaces: [entry("anna", "w1", a)] }, [["anna", "w1", a, false, true]]],
    ["declared mirror and changed host folder", { workspaces: [entry("anna", "w1", a)], hosts: { anna: ["w2", b] } },
      [["anna", "w1", a, false, true], ["anna", "w2", a, false, true]]],
    ["host folder without entry", { hosts: { anna: ["w1", a] } }, [["anna", "w1", a, false, true]]],
    ["review-only entry with a global vault", { vaultPath: a, workspaces: [entry("anna", "w1")] }, [["anna", "w1", a, false, true]]],
    ["unassigned folder with one owner", { workspaces: [entry("", "", shared)] }, [["anna", "w1", shared, true, true]]],
    ["unassigned folder reached through the host", { workspaces: [entry("", "", twice)], hosts: { anna: ["w1", twice] } },
      [["anna", "w1", twice, true, false]]],
    ["declaration beats an unassigned folder", { workspaces: [entry("", "", twice), entry("anna", "w1", twice)] },
      [["anna", "w1", twice, false, true]]],
    ["folder reserved for another workspace", { workspaces: [entry("", "w2", shared)], hosts: { anna: ["w1", shared] } }, []],
    ["global vault with one owner", { vaultPath: shared }, [["anna", "w1", shared, true, true]]],
    ["global vault with several owners", { vaultPath: twice }, []],
    ["global vault, unassigned host folder", { vaultPath: twice, workspaces: [entry("", "", a)], hosts: { anna: ["w1", a] } }, []],
    ["guessed agent", { workspaces: [entry("", "w1", a)] }, []],
    ["agent filter", { workspaces: [entry("anna", "w1", a), entry("bert", "w1", b)], filter: { agentId: "bert" } }, [["bert", "w1", b, false, true]]],
    ["workspace filter follows the host identity", { workspaces: [entry("anna", "w1", a)], hosts: { anna: ["w2", b] }, filter: { workspaceId: "w2" } },
      [["anna", "w2", a, false, true]]],
    ["host identity that names the vault of another agent", { workspaces: [entry("anna", "w1", a), entry("bert", "w2", b)], hosts: { anna: ["w2", shared] } },
      [["anna", "w1", a, false, true], ["bert", "w2", b, false, true]]],
    ["two vaults, none chosen", { workspaces: [entry("anna", "w1", a), entry("anna", "w3", b)], hosts: { anna: ["w2", shared] } },
      [["anna", "w1", a, false, true], ["anna", "w3", b, false, true]]],
  ]) {
    const result = await collect(input);
    assert.deepEqual(result.rows, rows, name);
    assert.equal(result.errors, 0, name);
  }
});

test("a label on a review-only entry reaches the folder of another entry, and only its unique owner", async () => {
  const { dir, confirm, collect } = setup();
  const folder = dir("folder"), db = join(folder, "../db");
  const input = { workspaces: [{ agent_id: "anna", label: "L" }, { path: folder }], hosts: { anna: ["w1", folder] }, filter: { workspaceId: "L" } };
  confirm("anna", "w1", folder);
  const { rows, targets: [target] } = await collect(input);
  assert.deepEqual(rows, [["anna", "w1", folder, true, true]]);
  confirm("bert", "w1", folder);
  assert.equal(hasRequiredReviewOwner(target, db), false);
  assert.deepEqual((await collect(input)).rows, [["anna", "w1", folder, true, false]]);
});

test("the owner is checked again when it changes after resolution", async () => {
  const { dir, confirm, collect } = setup();
  const vaultPath = dir("vault");
  confirm("anna", "w1", vaultPath);
  const { targets: [target], rows } = await collect({ vaultPath });
  assert.deepEqual(rows, [["anna", "w1", vaultPath, true, true]]);
  confirm("bert", "w1", vaultPath);
  assert.equal(hasRequiredReviewOwner(target, join(vaultPath, "../db")), false);
  assert.equal(hasRequiredReviewOwner(target, ""), false);
});

test("one unreadable host identity does not hide other partitions", async () => {
  const { dir, collect } = setup();
  const b = dir("b");
  const { rows, errors } = await collect({ hosts: { anna: new Error("unavailable"), bert: ["w1", b] } });
  assert.equal(errors, 1);
  assert.deepEqual(rows, [["bert", "w1", b, false, true]]);
});

for (const change of ["none", "withdrawn", "other agent"]) test("A2 a declared vault needs its own confirmation until the change, " + change, async () => {
  const { dir, confirm } = setup();
  const vaultPath = dir("vault"), baseDbPath = join(vaultPath, "../db");
  const memoryCtx = { agentId: "anna", workspaceIdentity: ID + "w1", workspaceId: ID + "w1" };
  const policyFor = ctx => parseObsidianCommandPlan(["dashboards", "build"], { memoryCtx: ctx, baseDbPath, mode: "apply", allowWrite: true,
    dashboardService: true, vaultConfirmed: isOwnedVaultConfirmed({ baseDbPath, memoryCtx: ctx, vaultPath }) }).mutationPolicy;
  confirm("anna", "w1", vaultPath);
  const { policy, bundleId } = openBundle(baseDbPath, memoryCtx, vaultPath);
  let inspections = 0;
  const service = createObsidianBridgeService({ enabled: true, dryRun: false, watch: false,
    workspaces: [{ agent_id: "anna", workspace_id: "w1", path: vaultPath }] }, { baseDbPath, loadLanceDbRecords: () => [],
    mutationPolicyForWorkspace: ws => policyFor({ agentId: ws.agentId, workspaceIdentity: ID + "w1", workspaceId: ID + "w1" }),
    async inspectReviewWrite() {
      inspections++;
      if (change === "withdrawn") rmSync(join(baseDbPath, ".plur1bus-authority/obsidian-vaults"), { recursive: true });
      // Two declared partitions may share a vault.
      if (change === "other agent") confirm("bert", "w1", vaultPath);
      return "missing";
    } });
  await service.rebuildDashboards();
  assert.equal(inspections, 1);
  const record = loadOwnedReviewBundle({ policy, bundleId });
  assert.equal(record.bundle.status, change === "withdrawn" ? "pending_user_review" : "expired");
  if (change === "withdrawn") assert.equal(record.items[0].pendingMemoryId, PENDING);
});

for (const bound of [true, false]) test("A2 a second vault confirmed during the receipt check keeps only unbound bundles open, bound=" + bound, async () => {
  const { dir, confirm } = setup();
  const vaultPath = dir("vault"), baseDbPath = join(vaultPath, "../db");
  const memoryCtx = { agentId: "anna", workspaceIdentity: ID + "w1", workspaceId: ID + "w1" };
  confirm("anna", "w1", vaultPath);
  const { policy, bundleId } = openBundle(baseDbPath, memoryCtx, vaultPath, { bound, createdAt: new Date(Date.now() + 1000).toISOString() });
  const result = await expireStaleBundles({ vaultPath }, { mutationPolicy: policy, now: Date.now() + 30 * 86_400_000,
    inspectReviewWrite: async () => { confirm("anna", "w1", dir("second")); return "missing"; } });
  assert.equal(result.expired, bound ? 1 : 0);
  assert.equal(loadOwnedReviewBundle({ policy, bundleId }).bundle.status, bound ? "expired" : "pending_user_review");
});

test("7.29.6 expiry runs on its own without the watch service, only for the given agent, and writes no vault", async () => {
  const { dir, confirm } = setup();
  const vaultPath = dir("vault"), other = dir("other"), baseDbPath = join(vaultPath, "../db");
  const owner = agentId => ({ agentId, workspaceIdentity: ID + "w1", workspaceId: ID + "w1" });
  const policyFor = (memoryCtx, path) => parseObsidianCommandPlan(["dashboards", "build"], { memoryCtx, baseDbPath, mode: "apply", allowWrite: true,
    dashboardService: true, vaultConfirmed: isOwnedVaultConfirmed({ baseDbPath, memoryCtx, vaultPath: path }) }).mutationPolicy;
  confirm("anna", "w1", vaultPath);
  confirm("bert", "w1", other);
  const anna = openBundle(baseDbPath, owner("anna"), vaultPath), bert = openBundle(baseDbPath, owner("bert"), other);
  const statusOf = ({ policy, bundleId }) => loadOwnedReviewBundle({ policy, bundleId }).bundle.status;
  const options = { baseDbPath, loadLanceDbRecords: () => { throw new Error("no mirroring here"); },
    mutationPolicyForWorkspace: ws => policyFor(owner(ws.agentId), ws.path), inspectReviewWrite: async () => "missing" };
  const cfg = { enabled: true, dryRun: false, watch: false,
    workspaces: [{ agent_id: "anna", workspace_id: "w1", path: vaultPath }, { agent_id: "bert", workspace_id: "w1", path: other }] };
  const before = readdirSync(vaultPath, { recursive: true });
  const service = createObsidianBridgeService(cfg, options);
  assert.deepEqual(await service.expireStaleReviews({ agentId: "anna" }), { expired: 1, errors: 0 });
  assert.equal(statusOf(anna), "expired");
  assert.equal(statusOf(bert), "pending_user_review");
  assert.deepEqual(readdirSync(vaultPath, { recursive: true }), before);
  assert.deepEqual(await service.expireStaleReviews({ agentId: "anna" }), { expired: 0, errors: 0 });
  // Without a write policy nothing may change.
  const { mutationPolicyForWorkspace: _policy, ...readOnly } = options;
  assert.deepEqual(await createObsidianBridgeService(cfg, readOnly).expireStaleReviews({ agentId: "bert" }), { expired: 0, errors: 0 });
  assert.equal(statusOf(bert), "pending_user_review");
});
