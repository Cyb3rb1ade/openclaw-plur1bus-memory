import { CLOSED_RECORD_STATUSES } from "./bases-generator.js";
import { formatFrontmatter } from "./frontmatter.js";
import { buildManagedBlock, escapeManagedMarkers, replaceManagedBlock } from "./managed-blocks.js";
import { usableRecordId } from "./property-normalizer.js";
import { buildRecordIndex, recordReferences, recordSections, unreadableCount, unreadableLine } from "./record-index.js";
import { recordTimeMs, normalizeNowMs } from "./record-schema.js";
import { writeGeneratedNote } from "./record-writer.js";
import { resolveReviewPath, reportSlug } from "./safe-paths.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

function section(title, rows) {
  return [`## ${title}`, "", rows.length ? rows.map((row) => `- ${row}`).join("\n") : "- None generated.", ""].join("\n");
}

/** Refresh verified project blocks and report unverified files as conflicts. */
export function buildProjectHub(rawConfig, topic, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, topic, generated: [], applied: false, reason: "mutation_policy_denied" };
  }
  const nowMs = normalizeNowMs(options.now);
  const slug = reportSlug(topic, "project");
  const index = buildRecordIndex(rawConfig, options);
  const query = String(topic).toLowerCase();
  const related = index.records.filter(r => {
    // Generated headings and labels (e.g. "Proposal Status") occur on
    // every record. Use actual record values and the rendered title.
    const body = typeof r.body === "string" ? r.body : "";
    const content = body.replace(/<!-- plur1bus:managed:start [^>]+-->[\s\S]*?<!-- plur1bus:managed:end -->/g,
      block => {
        const title = block.match(/^# (.+)$/m)?.[1] || "";
        if (!block.startsWith('<!-- plur1bus:managed:start id="record-')) return title;
        const { evidence } = recordSections(block);
        return evidence ? title + "\n" + evidence : title;
      });
    return [r.plur1bus_id, r.id, r.path, r.title, r.statement, r.summary, r.text, content,
      r.topic, r.topics, r.tags, r.project, r.projectId, r.target, r.evidence,
      r.sourceRefs, r.source_refs, r.memoryIds, r.memory_ids, r.source_memories]
      .flat().some(value => usableRecordId(value) && String(value).toLowerCase().includes(query));
  });
  const name = r => [r.plur1bus_id, r.id, r.path].find(usableRecordId) ?? "unknown";
  const date = r => [r.updatedAt, r.updated_at, r.createdAt, r.created_at].find(usableRecordId) ?? "undated";
  const openQuestion = record => {
    const status = String(record.status ?? "").trim().toLowerCase();
    return !CLOSED_RECORD_STATUSES.includes(status) && (status === "pending" || status === "question"
      || /(?<![\p{L}\p{N}_])(?:questions?|pending)(?![\p{L}\p{N}_])/iu.test(record.summary ?? ""));
  };
  const files = {
    "index.md": [
      `# Project: ${topic}`,
      "",
      section("Health", [`Related records: ${related.length}`, "Dashboard artifact only; not memory truth."]),
      ...unreadableLine(index.unreadable.size).flatMap(line => [line, ""]),
      section("Current Goal", [options.goal || "Pending user review."]),
    ].join("\n"),
    "decisions.md": section("Decisions", related.filter((r) => r.plur1bus_type === "decision").map((r) => `${name(r)}: ${usableRecordId(r.status) ? r.status : "unknown"}`)),
    "timeline.md": section("Timeline", related.map((r) => `${date(r)}: ${name(r)}`)),
    "open-questions.md": section("Open Questions", related.filter(openQuestion).map(name)),
    "sources.md": section("Sources", related.flatMap(r => recordReferences(r.sourceRefs, r.source_refs))),
    "tasks.md": section("Tasks", related.filter((r) => r.plur1bus_type === "task").map(name)),
    "conflicts.md": section("Conflicts", related.filter((r) => /conflict/.test(r.plur1bus_type || "")).map(name)),
    "stale-assumptions.md": section("Stale Assumptions", related.filter((r) => recordTimeMs(r.staleAfter, r.stale_after) < nowMs).map(name)),
  };
  const generated = [];
  const conflicts = [];
  for (const [file, body] of Object.entries(files)) {
    const rel = `project-hubs/${slug}/${file}`;
    const id = `project-hub-${slug}-${file.replace(/\.md$/, "")}`;
    const block = buildManagedBlock({ id, body: escapeManagedMarkers(body), version: "4.2.18" });
    // The header is a creation default. Only the attested block belongs to a refresh.
    const fresh = formatFrontmatter({ plur1bus_type: "project_hub", project: escapeManagedMarkers(String(topic)), authoritative: false }, block);
    const result = writeGeneratedNote(resolveReviewPath(rawConfig, rel, options), fresh, id, options.mutationPolicy, null, String(topic));
    if (result.ok) generated.push(rel);
    else conflicts.push(rel);
  }
  return { ok: !conflicts.length, topic, slug, generated, conflicts, ...unreadableCount(index.unreadable) };
}

export { replaceManagedBlock };
