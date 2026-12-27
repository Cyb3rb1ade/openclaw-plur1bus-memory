/**
 * graph-link-writer: Wikilink injection for record notes
 *
 * Provides helpers for formatting and injecting [[wikilinks]] into
 * PLUR1BUS record notes, creating a knowledge graph within Obsidian.
 */

import { posix } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { buildManagedBlock, escapeManagedMarkers, replaceManagedBlock, sha256Hex } from "./managed-blocks.js";
import { resolveReviewPath, reportSlug, atomicWriteText, canonicalVaultTarget, createVaultTargetCache } from "./safe-paths.js";
import { parseFrontmatter } from "./frontmatter.js";
import { firstRecordText } from "./record-schema.js";
import { verifiedRecordSource, verifiedRegularTask } from "./record-writer.js";
import { REQUIRED_RECORD_FIELDS } from "./property-normalizer.js";
import { attestMirrorGraph, runInSlices, VAULT_YIELD_EVERY } from "./memory-note-writer.js";
import { buildRecordIndex, isUnreadable, recordReferences, reviewBundleKey } from "./record-index.js";
import { safeWarn } from "../safe-logging.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

const GENERATED_LINK_TARGET_TYPES = new Set([
  "duplicate_candidate",
  "impact_analysis",
  "provenance",
]);

function safeConflictId(record) {
  const explicit = String(record?.plur1bus_id || record?.id || "").trim();
  if (explicit && !/[\\/]/.test(explicit)) return explicit;
  const raw = explicit || String(record?.path || "").trim();
  return raw ? `record:${sha256Hex(raw).slice(0, 12)}` : "unknown";
}

function isGeneratedLinkTarget(record) {
  const type = record?.plur1bus_type || record?.type;
  return GENERATED_LINK_TARGET_TYPES.has(type);
}

function normalizeTier1Index(byIdOrIndex, byMemoryIdArg) {
  if (byIdOrIndex && ("byId" in byIdOrIndex || "byMemoryId" in byIdOrIndex)) {
    return {
      byId: byIdOrIndex.byId || {},
      byMemoryId: byIdOrIndex.byMemoryId || {},
      byPath: byIdOrIndex.byPath,
      shortenedSource: byIdOrIndex.shortenedSource,
    };
  }
  return { byId: byIdOrIndex || {}, byMemoryId: byMemoryIdArg || {} };
}

function resolveMemoryTarget(id, byId, byMemoryId) {
  const memoryTarget = byMemoryId[id];
  if (memoryTarget && !isGeneratedLinkTarget(memoryTarget)) return memoryTarget;
  const idTarget = byId[id];
  return idTarget && !isGeneratedLinkTarget(idTarget) ? idTarget : null;
}

function resolveSourceTarget(id, byId, byMemoryId, byPath, shortenedSource) {
  const idTarget = byId[id];
  if (idTarget && !isGeneratedLinkTarget(idTarget)) return idTarget;
  return shortenedSource?.(id) || byMemoryId[id] || byPath?.[id] || null;
}

function shouldWriteLegacyEmptyBlock(record, options, includeSemantic) {
  if (includeSemantic) return false;
  const path = String(record?.path || "");
  if (!path.startsWith("records/")) return false;
  const indexEntries = options?.linkIndex?.entries || {};
  const entry = (record?.memory_id ? indexEntries[record.memory_id] : null)
             ?? (record?.plur1bus_id ? indexEntries[record.plur1bus_id] : null);
  return Array.isArray(entry?.similar) && entry.similar.length > 0;
}

/**
 * Construct a vault-relative wikilink target from a record.
 * Falls back to plur1bus_id + type if path is missing.
 *
 * @param {Object} record - Record object with path, plur1bus_id, plur1bus_type
 * @param {string} reviewRoot - Review root (e.g. "plur1bus")
 * @returns {string} Vault-relative wikilink path (no .md extension)
 */
export function formatLinkTarget(record, reviewRoot) {
  const rel =
    record.path ||
    `records/${record.plur1bus_type || record.type || "unknown"}/${record.plur1bus_id || record.id || "unknown"}.md`;
  return posix.join(reviewRoot, rel.replace(/\.md$/, "")).replaceAll("\\", "/");
}

/** Empty YAML fields can be arrays. Only use actual title or summary text. */
export function linkText(record) {
  return firstRecordText(record.title, record.summary);
}

/**
 * Format a display title for a wikilink label.
 * Prefers: title > summary (truncated to 60 chars) > plur1bus_id > "(unbekannt)"
 *
 * @param {Object} record - Record object
 * @returns {string} Display title
 */
export function formatDisplayTitle(record) {
  const value = linkText(record);
  if (value && value === record.title) return sanitizeWikilinkLabel(value);
  if (value) return sanitizeWikilinkLabel(value.slice(0, 60).replace(/[\uD800-\uDBFF]$/, ""));
  return sanitizeWikilinkLabel(record.plur1bus_id || record.id || "(unbekannt)");
}

function sanitizeWikilinkLabel(value) {
  const sanitized = escapeManagedMarkers(
    String(value ?? "")
      .replace(/<!--\s*plur1bus:managed:(?:start|end)[\s\S]*?-->/gi, " "),
  )
    .replace(/\]\]/g, "] ]")
    .replace(/\|/g, "/")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return sanitized || "(unbekannt)";
}

function linkTarget(record, reviewRoot) {
  return escapeManagedMarkers(formatLinkTarget(record, reviewRoot))
    .replace(/\]\]/g, "] ]")
    .replace(/\|/g, "/")
    .replace(/[\r\n]+/g, " ");
}

/**
 * Build a markdown list item with a wikilink.
 * Format: "- [[target|displayTitle]] _(label)_"
 *
 * @param {Object} record - Record object
 * @param {string} reviewRoot - Review root
 * @param {string} displayTitle - Display title for the link
 * @param {string} label - Memory ID or identifier for the link
 * @returns {string} Markdown link line
 */
export function buildLinkLine(record, reviewRoot, displayTitle, label) {
  const target = linkTarget(record, reviewRoot);
  const safeLabel = escapeManagedMarkers(String(label ?? "")).replace(/[\r\n]+/g, " ");
  return `- [[${target}|${sanitizeWikilinkLabel(displayTitle)}]] _(${safeLabel})_`;
}

/**
 * Resolve graph configuration with defaults.
 * Merges user-provided graphLinks config over defaults.
 *
 * @param {Object} rawConfig - Bridge config object
 * @returns {Object} Resolved config with all properties set
 */
export function resolveGraphConfig(rawConfig) {
  const g = rawConfig.graphLinks || {};
  return {
    maxPerNote: g.maxPerNote ?? 5,
    includeSemantic: g.includeSemantic ?? false,
    semanticThreshold: g.semanticThreshold ?? 0.78,
    blockId: g.blockId ?? "graph-links",
    tiers: Array.isArray(g.tiers) ? g.tiers : ["explicit", "type", "semantic"],
  };
}

/**
 * Collect tier1 explicit reference links for a record.
 * Processes memoryIds and sourceRefs, deduplicating and respecting maxPerNote.
 *
 * @param {Object} record - Record with memoryIds and sourceRefs arrays
 * @param {Object} byIdOrIndex - Index mapping IDs to records, or { byId, byMemoryId }
 * @param {string} reviewRoot - Review root (e.g. "plur1bus")
 * @param {number} maxPerNote - Maximum links to collect
 * @param {Object} [byMemoryIdArg] - Optional memory_id index for legacy callers
 * @returns {Array<string>} Array of markdown link lines
 */
export function collectTier1Links(record, byIdOrIndex, reviewRoot, maxPerNote, byMemoryIdArg = {}, existingIds = new Set()) {
  const { byId, byMemoryId, byPath, shortenedSource } = normalizeTier1Index(byIdOrIndex, byMemoryIdArg);
  const links = [];
  const seen = new Set();
  const addLink = (id, label, resolver) => {
    if (links.length >= maxPerNote) return;
    const target = resolver(id, byId, byMemoryId, byPath, shortenedSource);
    if (!target || target.ambiguousMirror || isGeneratedLinkTarget(target)) return;
    const key = target.path || target;
    if (seen.has(key)) return;
    seen.add(key);
    existingIds.add(key);
    links.push(buildLinkLine(target, reviewRoot, formatDisplayTitle(target), label));
  };
  for (const id of recordReferences(record.memoryIds, record.memory_ids)) {
    addLink(id, "memoryId", resolveMemoryTarget);
  }
  for (const id of Array.isArray(record.source_memories) ? record.source_memories : []) {
    addLink(id, "source_memory", resolveMemoryTarget);
  }
  for (const id of recordReferences(record.sourceRefs, record.source_refs)) {
    addLink(id, "Quelle", resolveSourceTarget);
  }
  return links;
}

/**
 * Collect tier2 type-based links for a record.
 * - memory_candidate: finds decision records whose memoryIds include this record's ID
 * - review_item: finds sibling review_items sharing the same reviewBundleId
 * - other types: returns []
 *
 * @param {Object} record - The current record being processed
 * @param {Object} byId - Index mapping plur1bus_id → record
 * @param {Object} byType - Index mapping plur1bus_type → array of records
 * @param {string} reviewRoot - Review root (e.g. "plur1bus")
 * @param {number} maxPerNote - Maximum links to return
 * @param {Set} existingIds - Resolved targets from Tier 1 or IDs from direct callers
 * @returns {Array<string>} Array of markdown link lines
 */
export function collectTier2Links(record, byId, byType, reviewRoot, maxPerNote, existingIds) {
  const links = [];
  const type = record.plur1bus_type;
  const selfId = record.plur1bus_id;

  if (type === "memory_candidate") {
    for (const dec of (byType.decision || [])) {
      if (links.length >= maxPerNote) break;
      const decId = dec.plur1bus_id;
      if (dec.ambiguousMirror || dec.invalidReferences || decId === selfId) continue;
      if (existingIds.has(decId) || existingIds.has(dec.path || dec)) continue;
      if (!recordReferences(dec.memoryIds, dec.memory_ids).some(id => String(id) === String(selfId))) continue;
      links.push(buildLinkLine(dec, reviewRoot, formatDisplayTitle(dec), "Entscheidung"));
      existingIds.add(dec.path || dec);
    }
  } else if (type === "review_item") {
    const bundleId = reviewBundleKey(record);
    if (!bundleId) return links;
    for (const sibling of (byType["review_item"] || [])) {
      if (links.length >= maxPerNote) break;
      const sibId = sibling.plur1bus_id;
      if (sibling.ambiguousMirror || sibId === selfId) continue;
      if (existingIds.has(sibId) || existingIds.has(sibling.path || sibling)) continue;
      if (reviewBundleKey(sibling) !== bundleId) continue;
      links.push(buildLinkLine(sibling, reviewRoot, formatDisplayTitle(sibling), "Bundle"));
      existingIds.add(sibling.path || sibling);
    }
  }

  return links;
}

/**
 * Write graph links to record note.
 * Injects a managed block with wikilinks into each record's note file. Yields
 * to the event loop every `VAULT_YIELD_EVERY` records. One note is always read,
 * checked and replaced in one step.
 *
 * @param {Object} rawConfig - Bridge config
 * @param {Array} records - Records to link
 * @param {Object} options - Options (logger, pool, etc.)
 * @param {() => boolean} [options.canContinue] Asked after every yield. False ends the run with the counts so far.
 * @returns {Promise<Object>} Result with updated/unchanged/skipped counts
 */
export async function writeGraphLinks(rawConfig, records, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return {
      ok: true,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      conflicts: [],
      tiersUsed: [],
      applied: false,
      reason: "mutation_policy_denied",
    };
  }
  return runInSlices(graphSlices(rawConfig, records, options), options.canContinue);
}

function* graphSlices(rawConfig, records, options) {
  const { logger } = options;
  const cfg = resolveGraphConfig(rawConfig);
  const { blockId, maxPerNote, tiers, includeSemantic } = cfg;
  const reviewRoot = rawConfig.reviewRoot || "plur1bus";

  const { byId, byType, byMemoryId, byPath, physical, unreadable } = buildRecordIndex(rawConfig, { ...options, records });

  // A shortened filename is only a candidate. The original record ID must
  // match the receipt for the current file before it can resolve a source.
  const shortenedSource = id => {
    let match = null;
    for (const type of ["task", "project"]) {
      const source = byId[reportSlug(String(id), type)];
      if (source?.plur1bus_type !== type || !source.path || byPath[source.path] !== source) continue;
      const { vaultPath, targetPath } = resolveReviewPath(rawConfig, source.path, options);
      const canonical = canonicalVaultTarget(vaultPath, targetPath);
      if (!canonical || !verifiedRecordSource(options.mutationPolicy, canonical, readFileSync(canonical, "utf8"), String(id), type)) continue;
      if (match) return { ambiguousMirror: true };
      match = source;
    }
    return match;
  };

  // An unreadable decision may still own a reverse link in a candidate.
  const unresolved = new Set(physical
    .filter(r => r.invalidReferences && (r.plur1bus_type || r.type) === "decision")
    .map(r => linkTarget(r, reviewRoot)));
  // Neither may a link disappear because its target could not be read.
  const unread = new Set([...unreadable].map(path => linkTarget({ path }, reviewRoot)));
  let updated = 0, unchanged = 0, skipped = 0;
  const conflicts = [];
  const tiersUsedAll = new Set();
  let targets;
  let count = 0;

  for (const record of records) {
    if (count && count % VAULT_YIELD_EVERY === 0) {
      if ((yield) === false) break;
      targets?.reset();
    }
    count++;
    try {
      if (!record.path) { skipped++; continue; }
      let vaultPath, targetPath;
      try {
        ({ vaultPath, targetPath } = resolveReviewPath(rawConfig, record.path, options));
      } catch (_) {
        skipped++;
        continue;
      }
      const blocked = () => {
        const id = safeConflictId(record);
        conflicts.push(id);
        logger?.warn?.(`plur1bus-graph-links: symlink blocked on ${id}`);
      };
      targets ??= createVaultTargetCache(vaultPath);
      const canonical = targets.resolve(targetPath);
      if (!canonical) { blocked(); continue; }
      if (!existsSync(canonical)) { skipped++; continue; }
      const existing = readFileSync(canonical, "utf8");
      if (REQUIRED_RECORD_FIELDS.some(field => record.path.startsWith(`records/tasks/missing-${field}-`))
          && !verifiedRegularTask(options.mutationPolicy, canonical, existing, record.plur1bus_id)) {
        skipped++;
        continue;
      }

      const links = [];
      const tiersUsed = new Set();

      const existingIds = new Set();
      // Tier 1: explicit references
      if (tiers.includes("explicit")) {
        const tier1 = collectTier1Links(record, { byId, byMemoryId, byPath, shortenedSource }, reviewRoot, maxPerNote, {}, existingIds);
        links.push(...tier1);
        if (tier1.length > 0) tiersUsed.add("explicit");
      }

      // Tier 2: type rules
      if (tiers.includes("type") && links.length < maxPerNote) {
        const tier2 = collectTier2Links(record, byId, byType, reviewRoot, maxPerNote - links.length, existingIds);
        links.push(...tier2);
        if (tier2.length > 0) tiersUsed.add("type");
      }

      // Tier 3: semantic (read from pre-built link index — no re-embedding)
      if (includeSemantic && tiers.includes("semantic") && links.length < maxPerNote) {
        const indexEntries = options.linkIndex?.entries || {};
        const entry = (record.memory_id ? indexEntries[record.memory_id] : null)
                   ?? (record.plur1bus_id ? indexEntries[record.plur1bus_id] : null);
        if (entry?.similar) {
          for (const similarId of entry.similar) {
            if (links.length >= maxPerNote) break;
            const linked = resolveMemoryTarget(similarId, byId, byMemoryId);
            if (!linked || linked.ambiguousMirror || existingIds.has(linked.path || linked)) continue;
            links.push(buildLinkLine(linked, reviewRoot, formatDisplayTitle(linked), "ähnlich"));
            existingIds.add(linked.path || linked);
            tiersUsed.add("semantic");
          }
        }
      }

      for (const t of tiersUsed) tiersUsedAll.add(t);

      const body = "## 🔗 Verwandte Einträge\n\n" + (
        links.length > 0 ? links.join("\n") : "- _(keine Querverweise)_"
      );

      const uncertain = unresolved.size && record.plur1bus_type === "memory_candidate"
        && [...existing.matchAll(/^- \[\[([^\n|]+)\|.*\]\] _\(Entscheidung\)_\r?$/gm)]
          .some(match => unresolved.has(match[1]))
        || unread.size && [...existing.matchAll(/^- \[\[([^\n|]+)\|.*\]\] _\(.*\)_\r?$/gm)]
          .some(([, target]) => isUnreadable(unread, target) && !links.some(link => link.startsWith(`- [[${target}|`)));
      if (uncertain || parseFrontmatter(existing).invalidReferences) {
        conflicts.push(safeConflictId(record));
        continue;
      }
      if (
        links.length === 0
        && !existing.includes(`id="${blockId}"`)
        && !shouldWriteLegacyEmptyBlock(record, options, includeSemantic)
      ) {
        unchanged++;
        continue;
      }
      // A configurable graph ID may coincide with a managed record ID.
      // An intact checksum alone says nothing about the block's purpose.
      const owner = [...existing.matchAll(/<!-- plur1bus:managed:start id="([^"]+)" ([^>]+)-->(?:\r?\n([^\r\n]*))?/g)]
        .find(match => match[1] === blockId);
      const occupied = owner && (!/(?:^| )tiers="[^"]+"/.test(owner[2]) || owner[3] !== "## 🔗 Verwandte Einträge");
      const result = occupied ? { conflict: true } : replaceManagedBlock(existing, {
        id: blockId,
        version: "4.2.18",
        body,
        attrs: { tiers: tiersUsed.size > 0 ? [...tiersUsed].join(",") : "none" },
      });

      const next = result.changed ? attestMirrorGraph(existing, result.content) : result.content;
      if (result.conflict || next == null) {
        const id = safeConflictId(record);
        conflicts.push(id);
        logger?.warn?.(`plur1bus-graph-links: conflict on ${id} — manual edit protected`);
        continue;
      }
      if (result.changed) {
        if (canonicalVaultTarget(vaultPath, targetPath) !== canonical) { blocked(); continue; }
        atomicWriteText(canonical, next);
        updated++;
      } else {
        unchanged++;
      }
    } catch (err) {
      skipped++;
      safeWarn(logger, "plur1bus-graph-links.record", err, {
        id: safeConflictId(record),
      });
    }
  }

  return { ok: true, updated, unchanged, skipped, conflicts, tiersUsed: [...tiersUsedAll] };
}
