import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { runConversationReactivationRecall } from "../lib/conversation-reactivation-recall.js";
import { getActiveEmbeddingSpace, isEmbeddingSpaceStale, setActiveEmbeddingSpace } from "../lib/embedding-space.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { loadLinkIndex, loadLinkIndexAsync, saveLinkIndex, saveLinkIndexAsync } from "../lib/obsidian/link-index.js";
import { applySemanticLensToRecall, clearSemanticLensIndexCache } from "../lib/semantic-lens-index.js";
import { buildSemanticLensIndex, saveSemanticLensIndex } from "../lib/semantic-lens-writer.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const OLD = "embedding:v1:sha256:" + "a".repeat(64);
const NEW = "embedding:v1:sha256:" + "b".repeat(64);
const POLICY = parseObsidianCommandPlan(["semantic-discovery", "confirm"], {
  memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:main", workspaceId: "workspace:v1:main" },
  baseDbPath: "/store", mode: "apply", dryRun: false, allowWrite: true, vaultConfirmed: true, actionConfirmed: true,
}).mutationPolicy;

const row = (id) => ({ id, category: "fact", scope: "agent-private", agentId: "main", importance: 0.5, createdAt: 1_000 });
const LINKS = { entries: { a1: { similar: ["a2", "a3"] }, a2: { similar: ["a1", "a3"] }, a3: { similar: ["a1", "a2"] } } };
const texts = { a1: "Paris museum trip tickets", a2: "Paris museum trip budget", a3: "Paris museum trip hotel" };
const lensOptions = (vault) => ({
  workspaceDir: vault,
  getMemoryById: async (id) => (texts[id] ? { id, text: texts[id], status: "active" } : null),
  semanticLens: { timeoutMs: 1000 },
});
const recall = (vault) => applySemanticLensToRecall([{ entry: { id: "a2", text: texts.a2 }, score: 0.9 }], lensOptions(vault));

describe("embedding-space stamps on derived indexes (7.27.0)", () => {
  afterEach(() => { setActiveEmbeddingSpace(null); clearSemanticLensIndexCache(); });

  it("stale rule: unstamped is valid until a generation is active", () => {
    assert.equal(isEmbeddingSpaceStale(undefined, null), false);
    assert.equal(isEmbeddingSpaceStale(undefined, { space: OLD, switched: false }), false);
    assert.equal(isEmbeddingSpaceStale(undefined, { space: NEW, switched: true }), true);
    assert.equal(isEmbeddingSpaceStale(OLD, { space: OLD, switched: false }), false);
    assert.equal(isEmbeddingSpaceStale(OLD, { space: NEW, switched: true }), true);
    assert.equal(isEmbeddingSpaceStale(NEW, { space: OLD, switched: false }), true, "switch-back marks the target's index stale");
  });

  it("writes no stamp and checks nothing without a registered space (7.26.1 behavior)", async () => {
    const vault = makeTempDir("space-none-");
    saveSemanticLensIndex(vault, buildSemanticLensIndex({ linkIndex: LINKS, records: ["a1", "a2", "a3"].map(row) }), { mutationPolicy: POLICY });
    saveLinkIndex(vault, { version: "1", entries: LINKS.entries }, { mutationPolicy: POLICY });
    assert.equal(JSON.parse(readFileSync(join(vault, ".plur1bus", "semantic-lens-index.json"), "utf8")).embeddingSpace, undefined);
    assert.equal(JSON.parse(readFileSync(join(vault, ".plur1bus", "link-index.json"), "utf8")).embeddingSpace, undefined);
    assert.ok((await recall(vault)).lensMemories.length > 0);
    assert.equal(Object.keys(loadLinkIndex(vault).entries).length, 3);
  });

  it("an unstamped index from before 7.27 stays valid until the switch, then falls back to base recall", async () => {
    const vault = makeTempDir("space-legacy-");
    saveSemanticLensIndex(vault, buildSemanticLensIndex({ linkIndex: LINKS, records: ["a1", "a2", "a3"].map(row) }), { mutationPolicy: POLICY });
    saveLinkIndex(vault, { version: "1", entries: LINKS.entries }, { mutationPolicy: POLICY });
    setActiveEmbeddingSpace({ space: OLD, switched: false });
    assert.ok((await recall(vault)).lensMemories.length > 0);
    assert.equal(Object.keys(loadLinkIndex(vault).entries).length, 3);
    setActiveEmbeddingSpace({ space: NEW, switched: true });
    const stale = await recall(vault);
    assert.equal(stale.reason, "stale_index");
    assert.deepEqual(stale.lensMemories, []);
    assert.equal(stale.memories.length, 1, "base recall is returned unchanged");
    const link = loadLinkIndex(vault);
    assert.deepEqual(link.entries, {});
    assert.deepEqual((await loadLinkIndexAsync(vault)).entries, {});
  });

  it("stamps new writes; a rebuild in the new space is valid again and the old one comes back on switch-back", async () => {
    const vault = makeTempDir("space-rebuild-");
    setActiveEmbeddingSpace({ space: OLD, switched: false });
    saveSemanticLensIndex(vault, buildSemanticLensIndex({ linkIndex: LINKS, records: ["a1", "a2", "a3"].map(row) }), { mutationPolicy: POLICY });
    assert.equal(JSON.parse(readFileSync(join(vault, ".plur1bus", "semantic-lens-index.json"), "utf8")).embeddingSpace, OLD);
    setActiveEmbeddingSpace({ space: NEW, switched: true });
    assert.equal((await recall(vault)).reason, "stale_index");
    saveSemanticLensIndex(vault, buildSemanticLensIndex({ linkIndex: LINKS, records: ["a1", "a2", "a3"].map(row) }), { mutationPolicy: POLICY });
    await saveLinkIndexAsync(vault, { ...loadLinkIndex(vault), entries: LINKS.entries }, { mutationPolicy: POLICY });
    assert.equal(JSON.parse(readFileSync(join(vault, ".plur1bus", "link-index.json"), "utf8")).embeddingSpace, NEW);
    // The Lens index cache is keyed by mtime and size; the stamps OLD and NEW have the same length, and the file system clock is
    // coarse, so on a loaded machine the rebuild can share the previous mtime. Real rebuilds are far apart; drop the cache here.
    clearSemanticLensIndexCache();
    assert.ok((await recall(vault)).lensMemories.length > 0);
    assert.equal(Object.keys(loadLinkIndex(vault).entries).length, 3);
    // Back to the source space: the index built for the target is stale again.
    setActiveEmbeddingSpace({ space: OLD, switched: false });
    assert.equal((await recall(vault)).reason, "stale_index");
    assert.equal(getActiveEmbeddingSpace().space, OLD);
  });

  it("the Conversation Reactivation Recall does not read a stale Lens index, not even through the raw-file path", async () => {
    const vault = makeTempDir("space-crr-");
    mkdirSync(join(vault, ".plur1bus"), { recursive: true });
    writeFileSync(join(vault, ".plur1bus", "semantic-lens-index.json"), JSON.stringify({
      version: 1,
      embeddingSpace: OLD,
      memoryToCommunity: { a1: "lens-a1" },
      communities: { "lens-a1": { size: 1, representativeMemoryIds: ["a1"], bridgeMemoryIds: [], fadedCandidateMemoryIds: [] } },
    }));
    setActiveEmbeddingSpace({ space: NEW, switched: true });
    const seen = [];
    const result = await runConversationReactivationRecall({
      prompt: "weiter mit Paris", messageText: "weiter mit Paris", baseRecallIds: new Set(["x"]), baseRecallTopScore: 0.5,
      workspaceDir: vault, cfg: { enabled: true }, agentId: "main", sessionKey: "s", now: 1_000_000,
      getMemoryById: async (id) => { seen.push(id); return null; },
    }).catch((error) => ({ error: String(error) }));
    assert.ok(!seen.includes("a1"), `stale Lens members must not be hydrated (${JSON.stringify(result)})`);
  });
});
