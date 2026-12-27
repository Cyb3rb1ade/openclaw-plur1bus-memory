import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { parseFrontmatter } from "./frontmatter.js";
import { collectTier1Links } from "./graph-link-writer.js";
import { buildManagedBlock, replaceManagedBlock } from "./managed-blocks.js";
import { buildRecordIndex, readMemoryNotes, unreadableCount } from "./record-index.js";
import { atomicWriteText, canonicalVaultArtifactTarget, canonicalVaultTarget, resolveReviewPath } from "./safe-paths.js";

function sha256(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function bodyOf(text) {
  return parseFrontmatter(text).body;
}

function resolveKnowledgePath(rawConfig = {}, options = {}) {
  const { vaultPath } = resolveReviewPath(rawConfig, ".", options);
  return { vaultPath, knowledgePath: resolve(vaultPath, "memory", "KNOWLEDGE.md") };
}

function graphBlock(links, blockId = "graph-links") {
  return {
    id: blockId,
    version: "4.2.18",
    body: `## 🔗 Verwandte Einträge\n\n${links.join("\n")}`,
    attrs: { tiers: "explicit" },
  };
}

// An unreadable or blank field never authorizes removing links.
function sourceMemoriesFrom(content) {
  const { frontmatter, fields } = parseFrontmatter(content);
  const field = fields.get("source_memories");
  if (!field) return { ids: [], absent: true };
  return ["valid", "empty"].includes(field.state) ? { ids: frontmatter.source_memories } : {};
}

/**
 * Plan the managed graph block for memory/KNOWLEDGE.md without writing.
 *
 * @param {Object} rawConfig - Bridge config with vaultPath and reviewRoot
 * @param {Object} options
 * @param {number} [options.maxPerNote=5] - Maximum graph links
 * @returns {Object} Dry-run plan
 */
export function planKnowledgeHubGraphLinks(rawConfig = {}, options = {}) {
  const maxPerNote = options.maxPerNote ?? rawConfig.graphLinks?.maxPerNote ?? 5;
  const blockId = options.blockId || rawConfig.graphLinks?.blockId || "graph-links";
  const reviewRoot = rawConfig.reviewRoot || "plur1bus";
  const { vaultPath, knowledgePath } = resolveKnowledgePath(rawConfig, options);
  const canonicalKnowledge = canonicalVaultTarget(vaultPath, knowledgePath);
  if (!canonicalKnowledge) {
    return { ok: false, vaultPath, path: knowledgePath, rel: relative(vaultPath, knowledgePath).replace(/\\/g, "/"), conflict: { type: "symlink_blocked" }, sourceMemoriesTotal: 0, resolvable: 0, missing: 0, links: [], wouldWrite: false };
  }
  if (!existsSync(canonicalKnowledge)) {
    return { ok: false, missingKnowledge: true, sourceMemoriesTotal: 0, resolvable: 0, missing: 0, links: [], wouldWrite: false };
  }

  const before = readFileSync(canonicalKnowledge, "utf8");
  const { ids, absent } = sourceMemoriesFrom(before);
  if (!ids) return { ok: false, path: canonicalKnowledge, vaultPath, rel: "memory/KNOWLEDGE.md",
    conflict: { type: "invalid_source_memories" }, sourceMemoriesTotal: 0, resolvable: 0, missing: 0, links: [], wouldWrite: false };
  const unverifiedMemoryIds = new Set(), unreadable = new Set();
  const memories = readMemoryNotes(rawConfig, { ...options, unverifiedMemoryIds, unreadable });
  if (ids.some(id => unverifiedMemoryIds.has(id))) {
    return { ok: false, path: canonicalKnowledge, vaultPath, rel: "memory/KNOWLEDGE.md",
      conflict: { type: "unverified_memory_id" }, sourceMemoriesTotal: ids.length,
      unverified: ids.filter(id => unverifiedMemoryIds.has(id)).length, links: [], wouldWrite: false };
  }
  const index = buildRecordIndex(rawConfig, { ...options, records: memories, readExistingRecords: false });
  // An unread mirror may be the one a source names, whatever its filename.
  if (unreadable.size && ids.some(id => !index.byMemoryId[id])) {
    return { ok: false, path: canonicalKnowledge, vaultPath, rel: "memory/KNOWLEDGE.md",
      conflict: { type: "unreadable_memory" }, sourceMemoriesTotal: ids.length,
      ...unreadableCount(unreadable), links: [], wouldWrite: false };
  }
  const links = collectTier1Links({ source_memories: ids }, index, reviewRoot, maxPerNote);
  const missingIds = ids.filter((id) => !index.byMemoryId[id] || index.byMemoryId[id].ambiguousMirror);
  const next = absent ? { content: before, changed: false }
    : replaceManagedBlock(before, graphBlock(links, blockId), { remove: !links.length });
  const wouldWrite = links.length > 0 || next.changed;

  return {
    ok: true,
    vaultPath,
    path: canonicalKnowledge,
    rel: relative(vaultPath, knowledgePath).replace(/\\/g, "/"),
    sourceMemoriesTotal: ids.length,
    resolvable: ids.length - missingIds.length,
    missing: missingIds.length,
    missingIds,
    links,
    wouldWrite,
    changed: next.changed,
    conflict: next.conflict || null,
    preview: next.content,
    beforeHash: sha256(before),
    beforeBodyHash: sha256(bodyOf(before)),
    afterHash: next.changed ? sha256(next.content) : sha256(before),
    afterBodyHash: next.changed ? sha256(bodyOf(next.content)) : sha256(bodyOf(before)),
  };
}

function writeManifest(rawConfig, plan, options = {}) {
  const manifestDir = options.manifestDir || join(plan.vaultPath, ".plur1bus", "apply-manifests");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rawManifestPath = join(manifestDir, `${stamp}-knowledge-hub-graph.json`);
  const manifestPath = canonicalVaultArtifactTarget(plan.vaultPath, rawManifestPath, {
    requireInsideVault: !options.manifestDir,
  });
  if (!manifestPath) {
    throw Object.assign(new Error("Knowledge hub manifest symlink blocked"), { code: "SYMLINK_BLOCKED" });
  }
  mkdirSync(dirname(manifestPath), { recursive: true });
  const manifest = {
    kind: "knowledge-hub-graph",
    path: plan.path,
    rel: plan.rel,
    sourceMemoriesTotal: plan.sourceMemoriesTotal,
    resolvable: plan.resolvable,
    missing: plan.missing,
    missingIds: plan.missingIds,
    links: plan.links,
    beforeHash: plan.beforeHash,
    beforeBodyHash: plan.beforeBodyHash,
    afterHash: plan.afterHash,
    afterBodyHash: plan.afterBodyHash,
    workspaceId: options.workspaceKey || options.workspaceId || options.workspace_id || rawConfig.workspaceKey || rawConfig.workspaceId || rawConfig.workspace_id || null,
    agentId: options.agentId || options.agent_id || rawConfig.agentId || rawConfig.agent_id || null,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifestPath;
}

/**
 * Apply a managed graph block to memory/KNOWLEDGE.md behind an explicit gate.
 *
 * @param {Object} rawConfig - Bridge config with vaultPath and reviewRoot
 * @param {Object} options
 * @param {boolean} [options.confirm=false] - Must be true to write
 * @returns {Object} Apply result
 */
export function applyKnowledgeHubGraphLinks(rawConfig = {}, options = {}) {
  const plan = planKnowledgeHubGraphLinks(rawConfig, options);
  if (!options.confirm) {
    return { ok: false, blocked: true, reason: "confirm_required", updated: 0, unchanged: 0, skipped: 0, plan };
  }
  if (plan.conflict) {
    return { ok: false, updated: 0, unchanged: 0, skipped: 0, conflicts: [plan.rel], plan };
  }
  if (!plan.ok || !plan.wouldWrite) {
    return { ok: true, updated: 0, unchanged: 0, skipped: 1, conflicts: [], plan };
  }
  if (!plan.changed) {
    return { ok: true, updated: 0, unchanged: 1, skipped: 0, conflicts: [], plan };
  }

  let manifestPath;
  try {
    manifestPath = writeManifest(rawConfig, plan, options);
  } catch (err) {
    if (err?.code === "SYMLINK_BLOCKED") {
      return { ok: false, updated: 0, unchanged: 0, skipped: 0, conflicts: [".plur1bus/apply-manifests"], reason: "symlink_blocked", plan };
    }
    throw err;
  }
  mkdirSync(dirname(plan.path), { recursive: true });
  atomicWriteText(plan.path, plan.preview);
  return { ok: true, updated: 1, unchanged: 0, skipped: 0, conflicts: [], manifestPath, plan };
}
