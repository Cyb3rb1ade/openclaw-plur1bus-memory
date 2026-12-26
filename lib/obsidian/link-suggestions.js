import { buildManagedBlock, escapeManagedMarkers } from "./managed-blocks.js";
import { writeGeneratedNote, writeVerifiedGeneratedText } from "./record-writer.js";
import { formatLinkTarget, linkText } from "./graph-link-writer.js";
import { resolveReviewPath, resolveReviewRoot } from "./safe-paths.js";
import { entryOf, unreadableCount, unreadableLine } from "./record-index.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

export function generateLinkSuggestions(rawConfig, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, suggestions: [], generated: [], applied: false, reason: "mutation_policy_denied" };
  }
  const records = options.records || [];
  const reviewRoot = resolveReviewRoot(rawConfig);
  const candidates = records
    .filter((record) => linkText(record))
    .slice(0, 100);
  const suggestions = candidates.map((record) => entryOf(record, {
    // P2-Fix (2026-05-28): undefined-Links vermeiden — Fallback "(unbekannt)"
    // wenn weder plur1bus_id noch id gesetzt ist, damit Renderer kein
    // "[[undefined]]" oder "()" produziert.
    id: `link-${record.plur1bus_id || record.id || "unbekannt"}`,
    file: (!record.ambiguousMirror && record.path) || "(unbekannt)",
    text: linkText(record),
    target: record.plur1bus_id || record.id || "(unbekannt)",
    confidence: 0.75,
    risk: "low",
    status: "pending",
  }));
  const md = [
    "# PLUR1BUS Link Suggestions",
    "",
    "Suggestions only. Human-authored notes are not edited automatically.",
    "",
    suggestions.length
      ? suggestions.map((item, index) => {
          if (candidates[index].ambiguousMirror) return `- ${item.status}: ${item.text} -> ${item.target}`;
          const target = item.file === "(unbekannt)" ? item.target : formatLinkTarget({ path: item.file }, reviewRoot);
          return `- ${item.status}: ${item.text} -> [[${target}]] (${item.file})`;
        }).join("\n")
      : "- No suggestions generated.",
    ...unreadableLine(options.unreadable?.size),
    "",
  ].join("\n");
  const jsonl = suggestions.map((item) => JSON.stringify(item)).join("\n") + (suggestions.length ? "\n" : "");
  const mdId = "link-suggestions";
  const mdRes = writeGeneratedNote(
    resolveReviewPath(rawConfig, "link-suggestions.md", options),
    buildManagedBlock({ id: mdId, body: escapeManagedMarkers(md) }),
    mdId,
    options.mutationPolicy,
  );
  const jsonlRes = writeVerifiedGeneratedText(
    resolveReviewPath(rawConfig, "link-suggestions.jsonl", options),
    jsonl,
    "link-suggestions-jsonl",
    options.mutationPolicy,
  );
  const generated = [];
  const failedPaths = [];
  if (mdRes.ok) generated.push("link-suggestions.md"); else failedPaths.push("link-suggestions.md");
  if (jsonlRes.ok) generated.push("link-suggestions.jsonl"); else failedPaths.push("link-suggestions.jsonl");
  return { ok: mdRes.ok && jsonlRes.ok, suggestions, generated, failedPaths, ...unreadableCount(options.unreadable) };
}
