import { readdirSync } from "node:fs";
import { posix } from "node:path";
import { resolveInside } from "../sql-safety.js";
import { anonymousSourceId, usableRecordId } from "./property-normalizer.js";
import { visibleSourceLines } from "./frontmatter.js";
import { buildRecordIndex, DEEP_ANALYSIS_RECORD_COLLECTIONS } from "./record-index.js";
import { resolveReviewPath } from "./safe-paths.js";

// Index names only. Obsidian accepts a basename or a suffix of the vault path.
function linkTargets(root) {
  const targets = new Set(), fullPaths = new Set(), unreadable = [];
  function visit(dir) {
    let entries;
    try {
      entries = readdirSync(resolveInside(root, dir), { withFileTypes: true });
    } catch (err) {
      if (dir === ".") throw err;
      unreadable.push(`${dir.toLowerCase()}/`);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = posix.join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      if (!entry.isFile()) continue;
      const parts = path.toLowerCase().split("/");
      for (let i = 0; i < parts.length; i++) {
        const name = parts.slice(i).join("/");
        targets.add(name);
        targets.add(name.replace(/\.md$/, ""));
        if (i === 0) {
          fullPaths.add(name);
          fullPaths.add(name.replace(/\.md$/, ""));
        }
      }
    }
  }
  visit(".");
  // The names below an unreadable folder are unknown. A basename or suffix may
  // name one of them, so only a relative link elsewhere is provably missing.
  const provable = (name, relative) => relative ? !unreadable.some(dir => name.startsWith(dir)) : !unreadable.length;
  return { suffixes: targets, fullPaths, provable };
}

/** Check concrete wiki targets, excluding aliases, headings and local anchors. */
export function findUnresolvedGeneratedLinks(rawConfig, options = {}) {
  const index = options.recordIndex || buildRecordIndex(rawConfig, {
    ...options,
    collections: options.collections || DEEP_ANALYSIS_RECORD_COLLECTIONS,
    deepReviewInput: options.deepReviewInput ?? true,
  });
  const { vaultPath, reviewRoot } = resolveReviewPath(rawConfig, ".", options);
  const findings = [];
  let targets;
  // Relative links depend on the actual directory, even for duplicate IDs.
  // Keep the logical ID of a unique mirror and also check unmerged files.
  const files = new Map(index.identified.filter(r => r.path).map(r => [r.path, r]));
  for (const file of index.physical || []) {
    if (!files.has(file.path)) files.set(file.path, file);
  }
  for (const record of files.values()) {
    const id = [record.plur1bus_id, record.id].find(usableRecordId);
    if (id === undefined && !record.path) continue;
    const missing = new Set();
    const visible = [...visibleSourceLines(record.body, { omitInlineCode: true })].join("\n");
    for (const match of visible.matchAll(/\[\[([^\]\r\n]+)\]\]/g)) {
      let start = match.index;
      while (start && visible[start - 1] === "\\") start--;
      if ((match.index - start) % 2) continue;
      const target = match[1].split(/[|#]/, 1)[0].replace(/\\$/, "").trim();
      if (!target || target.includes("://")) continue;
      targets ??= linkTargets(vaultPath);
      const relative = target.startsWith("./") || target.startsWith("../");
      const name = relative ? posix.join(reviewRoot, posix.dirname(record.path), target) : target;
      const known = relative ? targets.fullPaths : targets.suffixes;
      if (!known.has(name.toLowerCase()) && targets.provable(name.toLowerCase(), relative)) missing.add(target);
    }
    if (!missing.size) continue;
    const key = id === undefined || record.ambiguousMirror || index.sources?.get(id)?.length > 1 ? anonymousSourceId(record.path) : id;
    findings.push({ type: "link_hygiene", id: `link-${key}`, target: record.path,
      status: "pending", risk: "low", reason: `Unresolved link: ${[...missing].join(", ")}` });
  }
  return findings;
}
