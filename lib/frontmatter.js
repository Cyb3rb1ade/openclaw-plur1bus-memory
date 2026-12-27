/**
 * lib/frontmatter.js — YAML-Frontmatter Parser/Builder für KNOWLEDGE.md.
 *
 * LLM bekommt nur den Body, Frontmatter wird programmatisch verwaltet.
 * Schützt strukturierte Metadaten (last_verified, source_memories, agent)
 * vor versehentlicher LLM-Mutation. Die Grammatik steht in obsidian/frontmatter.js.
 */

import { parseFrontmatter, splitFrontmatter, yamlField, yamlReference } from "./obsidian/frontmatter.js";

/**
 * Trennt Frontmatter und Body. Wenn kein Frontmatter vorhanden:
 * frontmatter=null, body=ganzer content.
 */
export function stripFrontmatter(content) {
  const { found, raw, body } = splitFrontmatter(content);
  return { frontmatter: found ? raw : null, body };
}

/**
 * Baut einen Frontmatter-Block aus Metadaten.
 * source_memories werden auf die letzten 50 begrenzt.
 */
export function buildFrontmatter({ agentId, sourceMemoryIds, today }) {
  const lines = ["---"];
  lines.push(`type: knowledge`);
  if (agentId) lines.push(yamlField("agent", agentId, { plain: true }));
  lines.push(yamlField("last_verified", today, { plain: true }));
  if (sourceMemoryIds && sourceMemoryIds.length > 0) {
    lines.push(`source_memories:`);
    for (const id of sourceMemoryIds.slice(-50)) lines.push(`  - ${yamlReference(id)}`);
  }
  lines.push("---");
  return lines.join("\n") + "\n";
}

/**
 * Hängt einen frischen Frontmatter-Block an einen Body — ersetzt einen
 * etwaigen vorhandenen Frontmatter komplett.
 */
export function withFrontmatter(content, fmMeta) {
  const { body } = stripFrontmatter(content);
  return buildFrontmatter(fmMeta) + body.replace(/^[\r\n]+/, "");
}

/**
 * Liest die source_memories-IDs einer KNOWLEDGE.md. `invalid` heißt: Die Liste
 * ist vorhanden, aber nicht vollständig lesbar und darf nicht ersetzt werden.
 * Das gilt auch für eine Liste in einem Kopf ohne gültigen Abschluss.
 *
 * @param {string} content
 * @returns {{ ids: string[], invalid: boolean }}
 */
export function readSourceMemoryIds(content) {
  const { frontmatter, fields } = parseFrontmatter(content);
  const invalid = fields.get("source_memories")?.state === "invalid"
    || (splitFrontmatter(content).malformed && /^["']?source_memories["']?[ \t]*:/m.test(content));
  return { ids: invalid ? [] : frontmatter.source_memories ?? [], invalid };
}
