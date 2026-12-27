// N64-G-2: agents can share a vault, and with it the link index.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { confirmSemanticDiscovery, prepareSemanticDiscovery } from "../lib/obsidian-semantic-discovery-flow.js";
import * as linkIndex from "../lib/obsidian/link-index.js";
import { applySemanticLinkIndex, discoverSemanticLinks, runSemanticLinkIndexBatch } from "../lib/obsidian/semantic-link-discoverer.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const IDENTITY = "workspace:v1:team";
const memoryCtx = { agentId: "agent-a", userId: "42", conversationPrincipal: "telegram:42", workspaceIdentity: IDENTITY, workspaceId: IDENTITY, userPrincipal: "" };
const row = (id, agentId = "agent-a") => ({ id, type: "memory", vector: [1, 0], text: `Satz ${id}`, summary: `Satz ${id}`, agentId, storedBy: agentId, scope: "agent-private", status: "active" });

function sharedVault() {
  const vault = makeTempDir("shared-vault-"), baseDbPath = makeTempDir("shared-vault-db-");
  const memories = join(vault, "plur1bus/memories"), file = join(vault, ".plur1bus/link-index.json");
  mkdirSync(memories, { recursive: true });
  mkdirSync(join(vault, ".plur1bus"));
  const note = (id, agent) => writeFileSync(join(memories, `${id}.md`),
    `---\nmemory_id: ${id}\nplur1bus_type: memory\nagent_id: ${agent}\nworkspace_id: ${IDENTITY}\n---\n\n# Satz ${id}\n\nSatz ${id}`);
  note("a1", "agent-a");
  note("a2", "agent-a");
  note("a-ended", "agent-a");
  note("b1", "agent-b");
  const entry = id => ({ similar: [id + "-near"], contentHash: "sha256:" + id, firstDiscoveredAt: "2026-01-01", lastCheckedAt: "2026-01-02" });
  // `a-ended` is no longer in the store, `gone` has no note any more.
  const stored = Object.fromEntries(["a-ended", "b1", "gone"].map(id => [id, entry(id)]));
  writeFileSync(file, JSON.stringify({ version: "1", entries: stored }));
  return {
    config: { vaultPath: vault, reviewRoot: "plur1bus", agentId: "agent-a", workspaceKey: IDENTITY }, foreign: stored.b1,
    policy: (agentId = "agent-a") => confirmedObsidianPolicy({ baseDbPath, agentId, workspaceIdentity: IDENTITY, command: ["semantic-discovery", "confirm"] }),
    entries: () => JSON.parse(readFileSync(file, "utf8")).entries,
  };
}
const nightly = (f, agentId, records, options = {}) => discoverSemanticLinks({ ...f.config, agentId }, records, {
  pool: {}, db: { search: async () => records.map(entry => ({ entry })) }, confirm: true, mutationPolicy: f.policy(agentId), ...options,
});

test("the confirmed command keeps the entries of other agents, and the nightly run finds nothing to redo", async () => {
  const f = sharedVault(), records = [row("a1"), row("a2")], confirmationStore = new Map();
  const scan = async function* () { yield records; };
  const { callbackData } = await prepareSemanticDiscovery({ rawConfig: f.config, memoryCtx, scan, confirmationStore });
  assert.equal((await confirmSemanticDiscovery({ scan, callbackData, confirmationStore, memoryCtx, rawConfig: f.config, policy: f.policy() })).applied, true);
  const entries = f.entries();
  assert.deepEqual(Object.keys(entries).toSorted(), ["a1", "a2", "b1"]);
  assert.deepEqual([entries.a1.similar, entries.b1], [["a2"], f.foreign]);
  const { processed, unchanged } = await nightly(f, "agent-a", records);
  assert.deepEqual([processed, unchanged], [0, 2]);
});

for (const [name, run] of [["applySemanticLinkIndex", applySemanticLinkIndex], ["runSemanticLinkIndexBatch", runSemanticLinkIndexBatch]]) {
  test(`${name} keeps the entries of other agents and drops its own old ones`, async () => {
    const f = sharedVault();
    const options = { confirm: true, mutationPolicy: f.policy(), searchSimilar: async () => ["a1", "a2"].map(id => ({ id, score: 0.99 })),
      sidecarRecords: ["a1", "a2"].map(id => ({ id, vector: [1, 0], agent_id: "agent-a", workspace_id: IDENTITY })) };
    assert.equal((await run(f.config, options)).updated, 1);
    const entries = f.entries();
    assert.deepEqual(Object.keys(entries).toSorted(), ["a1", "a2", "b1"]);
    assert.deepEqual([entries.a1.similar, entries.b1], [["a2"], f.foreign]);
    const again = await run(f.config, options);
    assert.deepEqual([again.updated, again.unchanged], [0, 1]);
  });
}

test("runs of two agents at the same time keep the entries of both", async () => {
  const f = sharedVault();
  const own = { a: [row("a1"), row("a2")], b: [row("b2", "agent-b"), row("b3", "agent-b")] };
  // Both have read the index before one of them writes, as in a night with several batches.
  const linkIndexes = [await linkIndex.loadLinkIndexAsync(f.config.vaultPath), await linkIndex.loadLinkIndexAsync(f.config.vaultPath)];
  await Promise.all([nightly(f, "agent-a", own.a, { linkIndex: linkIndexes[0] }), nightly(f, "agent-b", own.b, { linkIndex: linkIndexes[1] })]);
  assert.deepEqual(Object.keys(f.entries()).toSorted(), ["a-ended", "a1", "a2", "b1", "b2", "b3", "gone"]);
});

test("an index that cannot be read is not replaced", async () => {
  const f = sharedVault(), vaultPath = makeTempDir("shared-vault-unreadable-");
  mkdirSync(join(vaultPath, ".plur1bus/link-index.json"), { recursive: true });
  assert.deepEqual(await linkIndex.updateLinkIndex(vaultPath, entries => entries, { mutationPolicy: f.policy() }), { written: false, reason: "index_unreadable" });
});
