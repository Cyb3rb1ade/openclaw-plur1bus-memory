/**
 * memory-note-writer: Write vault mirror notes for LanceDB memory records.
 *
 * Creates/updates human-readable Obsidian notes at {reviewPath}/memories/{id}.md
 * for each LanceDB memory record. Uses content_hash frontmatter for idempotency.
 */

import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { checkAccess } from "../acl-middleware.js";
import { canUseForAutomation } from "../critical-review.js";
import { EMPTY_WORKSPACE_ALIASES, normalizeWorkspaceTarget } from "../memory-request-context.js";
import { safeAgentId } from "../sql-safety.js";
import { parseFrontmatter, splitFrontmatter } from "./frontmatter.js";
import { buildManagedBlock, sha256Hex, validTaskMarkers } from "./managed-blocks.js";
import { computeContentHash } from "./link-index.js";
import { atomicWriteText, canonicalPath, canonicalVaultDir, canonicalVaultTarget, createVaultTargetCache, isReadFailure, resolveReviewPath, safeSlug } from "./safe-paths.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";
import { describeError, shortHash } from "../log-redact.js";
import { AGENT_BAND_MIN } from "../memory-dynamics.js";
import { generateSummary } from "../text-utils.js";

/** A matching filename alone never establishes ownership. */
function mirrorId({ rawFrontmatter, frontmatter, fields }, legacyCandidate = false) {
  if (fields.get("memory_id")?.count !== 1 || fields.get("plur1bus_type")?.count !== 1
      || frontmatter.plur1bus_type !== "memory") return null;
  if (typeof frontmatter.memory_id !== "string") {
    // A leading hash was written literally before IDs were quoted. Only
    // reconstruction may try this value. Never authorize archival with it.
    return legacyCandidate ? /^memory_id: (#[^\r\n]+)$/m.exec(rawFrontmatter)?.[1] : null;
  }
  return frontmatter.memory_id;
}

function conflictingNames(records) {
  const owners = new Map();
  const conflicts = new Set();
  for (const { id } of records) {
    if (!id) continue;
    const slug = safeSlug(id);
    if (owners.has(slug) && owners.get(slug) !== id) conflicts.add(slug);
    owners.set(slug, id);
  }
  return conflicts;
}

function stampMirror(text) {
  return text.replace(/^---\n/, () => "---\nmirror_hash: sha256:" + sha256Hex(text) + "\n");
}

// Evaluate graph offsets only in the exact representation covered by the proof.
function verifiedMirror(text) {
  const matches = value => {
    const plain = value.replace(/^---\nmirror_hash: sha256:[0-9a-f]{64}\n/, "---\n");
    return plain !== value && stampMirror(plain) === value;
  };
  if (matches(text)) return text;
  const normalized = text.replaceAll("\r\n", "\n");
  if (text !== normalized && matches(normalized)) return normalized;
  // Older exports kept CRLF in the memory text but generated the header
  // and graph with LF. Reconstruct only that layout and require its proof.
  if (!normalized.startsWith("---\nmirror_hash: ")) return null;
  const header = normalized.indexOf("\n---\n\n# ");
  if (header < 0) return null;
  const boundary = normalized.indexOf("\n\n", header + 8);
  const end = normalized.length - graphLength(normalized);
  if (boundary < 0 || end <= boundary + 2) return null;
  const body = normalized.slice(boundary + 2, end);
  if (!body.includes("\n")) return null;
  const original = normalized.slice(0, boundary + 2) + body.replaceAll("\n", "\r\n") + normalized.slice(end);
  return matches(original) ? normalized : null;
}

// Record the length of the exact graph suffix we appended. A marker in the
// source text alone never identifies part of a memory as generated links.
function graphLength(text) {
  return Number(/^---\nmirror_hash: [^\n]+\nmirror_graph_length: (\d+)\n/.exec(text)?.[1] ?? 0);
}

function withMirrorGraph(base, graph) {
  base = base.replaceAll("\r\n", "\n");
  graph = graph.replaceAll("\r\n", "\n");
  return stampMirror(graph ? base.replace(/^---\n/, "---\nmirror_graph_length: " + graph.length + "\n") + graph : base);
}

function renderUpdatedMirror(graph, record, hash, config, options) {
  return withMirrorGraph(renderNote(record, hash, config, options), graph);
}

/** Only renew the file proof if the graph writer changed its own suffix. */
export function attestMirrorGraph(current, updated) {
  if (!/^---\r?\nmirror_hash:/.test(current)) return updated;
  const verified = verifiedMirror(current);
  if (!verified) return null;
  if (verified !== current) updated = updated.replaceAll("\r\n", "\n");
  current = verified;
  const prefix = current.slice(0, current.length - graphLength(current));
  if (!updated.startsWith(prefix)) return null;
  const base = prefix.replace(/^---\nmirror_hash: [^\n]+\n(?:mirror_graph_length: \d+\n)?/, "---\n");
  return withMirrorGraph(base, updated.slice(prefix.length));
}

function scopeValue(record, keys) {
  for (const key of keys) {
    const value = String(record?.[key] ?? "").trim();
    if (value) return value;
  }
  return "";
}

export function hasScopeMismatch(record, { agentId, workspaceId } = {}) {
  const recordAgent = scopeValue(record, ["agent_id", "agentId"]);
  const recordWorkspace = scopeValue(record, ["workspace_id", "workspaceId", "workspaceKey"]);
  if (agentId && recordAgent && recordAgent !== agentId) return true;
  if (!workspaceId || !recordWorkspace || recordWorkspace === workspaceId) return false;
  try {
    return normalizeWorkspaceTarget(recordWorkspace) !== normalizeWorkspaceTarget(workspaceId);
  } catch {
    return true;
  }
}

/**
 * Which rows of an agent's table may appear in a vault, as a mirror note or as
 * a link target: only what the agent may use without a user, in this workspace.
 * @param {{agentId: string, workspaceId?: string, workspaceAliases?: object}} workspace
 * @returns {(row: object) => boolean}
 */
export function mirrorFilter({ agentId, workspaceId, workspaceAliases = EMPTY_WORKSPACE_ALIASES }) {
  const workspaceIdentity = workspaceId ? normalizeWorkspaceTarget(workspaceId, "Obsidian workspace") : "";
  const ctx = Object.freeze({ agentId: safeAgentId(agentId), workspaceIdentity, workspaceId: workspaceIdentity, userPrincipal: "", workspaceAliases });
  return row => canUseForAutomation(row) && checkAccess(ctx, row).allowed;
}

/** Use only matching source summaries to reconstruct a legacy mirror in memory. */
export function memoryMirrorSummaries(rows, scope) {
  const summaries = new Map();
  for (const row of rows || []) {
    const id = String(row?.memory_id ?? "").trim() || String(row?.id ?? "").trim();
    if (id && row.summary && !hasScopeMismatch(row, scope)) summaries.set(id, row.summary);
  }
  return summaries;
}

const priorRecord = (fm, summary) => ({
  id: fm.memory_id, summary, category: fm.category, importance: fm.importance, scope: fm.scope,
  createdAt: fm.created_at, agent_id: fm.agent_id, workspace_id: fm.workspace_id,
});

/** Our own export without a change by the user: stamped, or exactly what an earlier version wrote. */
function isUntouchedMirror(text, row, config, options) {
  if (verifiedMirror(text)) return true;
  const { frontmatter, rawFrontmatter } = parseFrontmatter(text);
  if (!frontmatter.content_hash) return false;
  const header = rawFrontmatter.split(/\r?\n/).filter(line => /^(?:category|importance|scope|created_at):/.test(line)).join("\n");
  // The note itself cannot tell whether the user changed one of these values.
  const removed = { header, headerKnown: Boolean(row?.id) && legacyHeaders(row).includes(header), proof: row?.proof };
  return legacyMirrorGraph(text, { ...priorRecord(frontmatter, row?.summary), removed }, frontmatter.content_hash, config, options) !== "conflict";
}

/** Recover literal legacy identifiers only on a verified or exactly reproducible mirror. */
export function parseMemoryMirror(text, filename, config = {}, sourceSummaries) {
  const parsed = parseFrontmatter(text);
  const fm = parsed.frontmatter;
  const candidate = mirrorId(parsed, true);
  if (!candidate) return parsed;
  const literal = {};
  for (const [, key, value] of parsed.rawFrontmatter.matchAll(/^(memory_id|workspace_id|agent_id): (#[^\r\n]*|[^"'\s][^\r\n]*[ \t]#[^\r\n]*)$/gm)) {
    if (parsed.fields.get(key)?.count !== 1) return parsed;
    literal[key] = value;
  }
  if (typeof fm.memory_id !== "string") literal.memory_id = candidate;
  if (!Object.keys(literal).length) return parsed;
  const fields = { ...fm, ...literal };
  if (filename !== safeSlug(fields.memory_id) + ".md") return parsed;
  const prior = priorRecord(fields, sourceSummaries?.get(fields.memory_id));
  if (fm.content_hash && (verifiedMirror(text) || legacyMirrorGraph(text, prior, fm.content_hash, config, {}) !== "conflict")) {
    parsed.frontmatter = fields;
  } else if ((literal.memory_id && literal.memory_id !== fm.memory_id)
      || literal.workspace_id?.startsWith("#") || literal.agent_id?.startsWith("#")) {
    // Neither a truncated ID nor a lost legacy scope may redirect a note.
    parsed.unverifiedMemoryId = fields.memory_id;
    parsed.frontmatter = { ...fm, memory_id: undefined, id: undefined };
  }
  return parsed;
}

function mirrorAction(text, record, hash, config, options) {
  const parsed = parseFrontmatter(text);
  const id = mirrorId(parsed, true);
  if (!id || parsed.fields.get("content_hash")?.count !== 1) return "conflict";
  const literal = /^[^'"\s][^\r\n]*[ \t]#/.test(record.id)
    && parsed.rawFrontmatter.split(/\r?\n/).includes("memory_id: " + record.id);
  if (id !== String(record.id) && !literal) return "conflict";
  const stored = parsed.frontmatter.content_hash;
  if (stored === hash && mirrorId(parsed) === String(record.id)) return "skip";
  const verified = verifiedMirror(text);
  if (verified) {
    if (stored === hash) return "skip";
    const size = graphLength(verified);
    return { graph: size ? verified.slice(-size) : "" };
  }
  const action = legacyMirrorGraph(text, record, stored, config, options);
  return stored === hash && action !== "conflict" ? "skip" : action;
}

function legacyMirrorGraph(text, record, stored, config, options) {
  // Old mirrors attested the record and graph separately. Require an
  // exact prior rendering, including metadata and the append separator.
  if (legacyMirrorMatches(text, record, stored, config, options)) return { graph: "" };
  const normalized = text.replaceAll("\r\n", "\n");
  if (normalized !== text && legacyMirrorMatches(normalized, record, stored, config, options)) return { graph: "" };
  const start = normalized.lastIndexOf("<!-- plur1bus:managed:start ");
  if (start < 2 || !validTaskMarkers(normalized, { taskFile: false })) return "conflict";
  const suffix = normalized.slice(start);
  const marker = /^<!-- plur1bus:managed:start id="([^"]+)" version="4\.2\.18" tiers="([^"]+)" hash="sha256:[0-9a-f]{64}" -->\n(## 🔗 Verwandte Einträge\n[\s\S]*)\n<!-- plur1bus:managed:end -->\n$/.exec(suffix);
  if (!marker || marker[1] !== (config.graphLinks?.blockId ?? "graph-links")
      || buildManagedBlock({ id: marker[1], attrs: { tiers: marker[2] }, body: marker[3] }) + "\n" !== suffix) return "conflict";
  for (const sep of ["\n", "\n\n"]) {
    const base = normalized.slice(0, start - sep.length);
    if ((base.endsWith("\n") ? "\n" : "\n\n") !== sep || !normalized.startsWith(sep, base.length)) continue;
    if (legacyMirrorMatches(base, record, stored, config, options)) return { graph: sep + suffix };
    // A legacy message may itself contain a mix of LF and CRLF.
    const rawBase = text.slice(0, text.lastIndexOf("<!-- plur1bus:managed:start ") - sep.length);
    if (rawBase !== base && rawBase.replaceAll("\r\n", "\n") === base
        && legacyMirrorMatches(rawBase, record, stored, config, options)) return { graph: sep + suffix };
  }
  return "conflict";
}

/** Besides `id` and `text`, the columns that tell what an unstamped mirror of a row contains. */
export const MIRROR_SOURCE_FIELDS = Object.freeze(["summary", "category", "importance", "scope", "createdAt", "coreMemoryReason", "updateEvidence"]);

const headerLines = record => [
  `category: ${sanitizeYaml(record.category)}`,
  `importance: ${record.importance ?? 0.5}`,
  `scope: ${sanitizeYaml(record.scope)}`,
  `created_at: ${sanitizeYaml(record.createdAt)}`,
];

/**
 * The header an unstamped mirror of this row can have. Only the importance is
 * ever changed in the row itself, and that never rewrote its mirror: the hourly
 * rating (which leaves its reason) replaces the neutral value of a capture, the
 * importance backfill keeps the value it replaced.
 */
function legacyHeaders(row) {
  const previous = /^\{"previousImportance":(\d+(?:\.\d+)?)[,}]/.exec(row.updateEvidence ?? "")?.[1];
  const rated = row.coreMemoryReason && !(row.importance >= AGENT_BAND_MIN);
  return [row.importance, ...(rated ? [0.5] : []), ...(previous ? [Number(previous)] : [])]
    .map(importance => headerLines({ ...row, importance, scope: row.scope || "agent-private", createdAt: row.createdAt || "" }).join("\n"));
}

const mirrorProof = (contentHash, text, title, header) => sha256Hex([contentHash, text, title, header].join("\0"));

/**
 * What an unstamped mirror of this row contains, as a hash for each header it
 * can have. With the row its summary and header values are lost, and without
 * them nobody could tell whether the note was edited.
 * @param {{text?: string, summary?: string}} row With `MIRROR_SOURCE_FIELDS`
 * @returns {string} One or more hashes, separated by commas
 */
export function legacyMirrorProof(row) {
  const title = sanitizeYaml(legacyTitle(row));
  return [...new Set(legacyHeaders(row).map(header => mirrorProof(computeContentHash(row), row.text || "", title, header)))].join(",");
}

// Legacy writers split UTF-16 at column 80, then encoded as UTF-8.
const titlePrefix = record => String(record.summary || record.text || "").slice(0, 80);
const legacyTitle = record => Buffer.from(titlePrefix(record)).toString("utf8");

function legacyMirrorMatches(text, record, stored, config, options) {
  const parsed = parseFrontmatter(text);
  const body = /^\n# ([^\n]*)\n\n([\s\S]*)$/.exec(parsed.body);
  if (!body) return false;
  // Legacy content hashes include the original line endings, even when
  // the graph writer normalized the surrounding file before appending.
  const normalized = text.replaceAll("\r\n", "\n");
  const original = body[2].replace(/\r?\n/g, "\r\n");
  for (const previousText of new Set([body[2], original])) {
    // The summary of a deleted row is gone. Capture derived it from the text.
    for (const summary of new Set(["", body[1], record.summary ?? generateSummary(previousText)])) {
      const prior = { ...record, text: previousText, summary };
      const { removed } = record;
      if ((removed && !removed.headerKnown || computeContentHash(prior) !== stored)
          && !removed?.proof?.split(",").includes(mirrorProof(stored, previousText, body[1], removed.header))) continue;
      // Older nightly exports did not have these defaults. Only skip
      // inferred values. The stored row still supplies its own identity.
      const agentDefault = Object.hasOwn(parsed.frontmatter, "agent_id");
      const workspaceDefault = Object.hasOwn(parsed.frontmatter, "workspace_id");
      const rendered = renderNote(prior, stored, {
        agentId: agentDefault ? firstNonEmpty(options.agent_id, options.agentId, config.agent_id, config.agentId) : "",
        workspaceId: workspaceDefault ? firstNonEmpty(options.workspace_id, options.workspaceId, options.workspaceKey,
          config.workspace_id, config.workspaceId, config.workspaceKey) : "",
      }, {}, parsed.rawFrontmatter.split(/\r?\n/));
      const legacy = rendered.replace(/^memory_id: .*$/m, () => "memory_id: " + sanitizeYaml(record.id));
      for (const candidate of [rendered, legacy]) {
        const expected = candidate.replaceAll("\r\n", "\n");
        if (expected === normalized) return true;
        // The old backfill put a missing workspace above an existing agent.
        if (agentDefault && workspaceDefault && expected.replace(
          /^(---\nmemory_id: [^\n]+\nplur1bus_type: memory\n)(agent_id: [^\n]+\n)(workspace_id: [^\n]+\n)/,
          "$1$3$2") === normalized) return true;
      }
    }
  }
  return false;
}

// Files handled between two yields to the event loop.
export const VAULT_YIELD_EVERY = 10;

/**
 * Drive a vault loop written as a generator. It yields after every slice of
 * `VAULT_YIELD_EVERY` files and has to prove its paths again afterwards.
 * Everything between two yields stays one uninterrupted step.
 *
 * @template T
 * @param {Generator<undefined, T, boolean>} slices Ends early when a yield returns false.
 * @param {() => boolean} [canContinue] Asked after every yield.
 * @returns {Promise<T>}
 */
export async function runInSlices(slices, canContinue = () => true) {
  let step = slices.next();
  while (!step.done) {
    await yieldToEventLoop();
    step = slices.next(canContinue());
  }
  return step.value;
}

/** The same loop in one piece. */
export function runAtOnce(slices) {
  let step = slices.next();
  while (!step.done) step = slices.next(true);
  return step.value;
}

const mirrorRuns = new Set();
const vaultTurns = new Map();

/**
 * Reserve a vault for one run that interrupts itself. `enter()` waits for the
 * earlier runs on the same vault. `archived` collects every mirror that
 * `archiveMemoryNotes` moves away while the run is open: its rows are older, so
 * it must not create that mirror again. `close()` belongs into a `finally`.
 *
 * @param {string} vaultPath
 * @returns {{archived: Set<string>, enter: () => Promise<void>, close: () => void}}
 */
export function openVaultRun(vaultPath) {
  const key = canonicalPath(vaultPath);
  const archived = new Set();
  let turn;
  let release;
  mirrorRuns.add(archived);
  return {
    archived,
    async enter() {
      const previous = vaultTurns.get(key);
      turn = new Promise((resolve) => { release = resolve; });
      vaultTurns.set(key, turn);
      await previous;
    },
    close() {
      mirrorRuns.delete(archived);
      if (turn && vaultTurns.get(key) === turn) vaultTurns.delete(key);
      release?.();
    },
  };
}

/**
 * Sanitize a value for use in YAML frontmatter by collapsing newlines.
 *
 * @param {*} v
 * @returns {string}
 */
function sanitizeYaml(v) {
  return String(v ?? "").replace(/[\r\n]+/g, " ").trim();
}

function mirrorYamlId(id) {
  const value = sanitizeYaml(id);
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value) && !/^(?:true|false|null|on|off|yes|no|\d+(?:\.\d+)?|0x[0-9a-f]+|0o[0-7]+)$/i.test(value)
    ? value : JSON.stringify(value);
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const sanitized = sanitizeYaml(value);
    if (sanitized) return sanitized;
  }
  return "";
}

function insertFrontmatterLines(rawFrontmatter, linesToAdd, eol = "\n") {
  const lines = rawFrontmatter.split(/\r?\n/);
  const agent = lines.findIndex(line => /^agent_id:/.test(line));
  const anchor = agent >= 0 ? agent : lines.findIndex((line) => /^plur1bus_type:/.test(line));
  lines.splice(anchor + 1, 0, ...linesToAdd);
  return lines.join(eol);
}

/**
 * Add missing workspace scope fields to an existing memory note frontmatter.
 *
 * @param {string} content - Existing note content
 * @param {Object} scope
 * @param {string} scope.agentId - Expected agent id
 * @param {string} scope.workspaceId - Expected workspace id
 * @returns {{ content: string, changed: boolean, conflict: string|null, added: string[] }}
 */
export function addMemoryNoteScopeFrontmatter(content, { agentId, workspaceId, filename, config, sourceSummaries } = {}) {
  const text = String(content || "");
  const header = splitFrontmatter(text);
  if (!header.found) {
    return { content: text, changed: false, conflict: header.malformed ? "malformed_frontmatter" : "missing_frontmatter", added: [] };
  }
  const { open, eol, raw: rawFrontmatter } = header;
  const end = open.length + rawFrontmatter.length;
  const { frontmatter, fields } = filename ? parseMemoryMirror(text, filename, config, sourceSummaries) : parseFrontmatter(text);
  if (fields.get("plur1bus_type")?.count > 1) {
    return { content: text, changed: false, conflict: "duplicate_type", added: [] };
  }
  if (frontmatter.plur1bus_type !== "memory") {
    return { content: text, changed: false, conflict: "not_memory_note", added: [] };
  }

  const expectedAgentId = sanitizeYaml(agentId);
  const expectedWorkspaceId = sanitizeYaml(workspaceId);
  for (const key of ["agent_id", "workspace_id"]) {
    if (fields.has(key) && (fields.get(key).count > 1 || !Object.hasOwn(frontmatter, key)
      || typeof frontmatter[key] !== "string" || !frontmatter[key].trim())) {
      return { content: text, changed: false, conflict: key + "_mismatch", added: [] };
    }
  }
  const verified = verifiedMirror(text);
  // Only an intact previous export can prove that a literal inline comment
  // was part of the old identifier. Never reinterpret a user-edited header.
  const priorScope = (key, expected) => verified && rawFrontmatter.split(/\r?\n/).includes(`${key}: ${expected}`)
    ? expected : frontmatter[key];
  const existingAgentId = priorScope("agent_id", expectedAgentId);
  const existingWorkspaceId = priorScope("workspace_id", expectedWorkspaceId);
  if (existingAgentId && expectedAgentId && existingAgentId !== expectedAgentId) {
    return { content: text, changed: false, conflict: "agent_id_mismatch", added: [] };
  }
  if (hasScopeMismatch({ workspace_id: existingWorkspaceId }, { workspaceId: expectedWorkspaceId })) {
    return { content: text, changed: false, conflict: "workspace_id_mismatch", added: [] };
  }

  const additions = [];
  const added = [];
  if (!existingAgentId && expectedAgentId) {
    additions.push(`agent_id: ${mirrorYamlId(expectedAgentId)}`);
    added.push("agent_id");
  }
  if (!existingWorkspaceId && expectedWorkspaceId) {
    additions.push(`workspace_id: ${mirrorYamlId(expectedWorkspaceId)}`);
    added.push("workspace_id");
  }
  if (additions.length === 0) return { content: text, changed: false, conflict: null, added: [] };

  const nextFrontmatter = insertFrontmatterLines(rawFrontmatter, additions, eol);
  const scoped = `${open}${nextFrontmatter}${text.slice(end)}`;
  const updated = verified && verified !== text ? scoped.replaceAll("\r\n", "\n") : scoped;
  const stamped = verified ? stampMirror(updated.replace(/^mirror_hash: [^\n]+\n/m, "")) : scoped;
  return {
    content: verified && verified !== text ? stamped.replaceAll("\n", "\r\n") : stamped,
    changed: true,
    conflict: null,
    added,
  };
}

/**
 * Render a memory note's markdown content.
 *
 * @param {Object} record - LanceDB memory record
 * @param {string} contentHash - Pre-computed content hash
 * @param {Object} rawConfig - Bridge config with workspace identity
 * @returns {string} Full markdown content
 */
function renderNote(record, contentHash, rawConfig = {}, options = {}, legacy = null) {
  const title = legacy ? legacyTitle(record) : titlePrefix(record).replace(/[\uD800-\uDBFF]$/, "");
  const agentId = firstNonEmpty(
    record.agent_id,
    record.agentId,
    options.agent_id,
    options.agentId,
    rawConfig.agent_id,
    rawConfig.agentId,
  );
  const workspaceId = firstNonEmpty(
    record.workspace_id,
    record.workspaceId,
    record.workspaceKey,
    options.workspace_id,
    options.workspaceId,
    options.workspaceKey,
    rawConfig.workspace_id,
    rawConfig.workspaceId,
    rawConfig.workspaceKey,
  );

  const lines = [
    "---",
    `memory_id: ${mirrorYamlId(record.id)}`,
    `plur1bus_type: memory`,
  ];
  // Backfills may have quoted just one field on an unstamped legacy note.
  const scopeLine = (key, value) => legacy?.includes(`${key}: ${value}`)
    ? `${key}: ${value}` : `${key}: ${mirrorYamlId(value)}`;
  if (agentId) lines.push(scopeLine("agent_id", agentId));
  if (workspaceId) lines.push(scopeLine("workspace_id", workspaceId));

  return [
    ...lines,
    ...headerLines(record),
    `content_hash: ${contentHash}`,
    "---",
    "",
    `# ${sanitizeYaml(title)}`,
    "",
    record.text || "",
  ].join("\n");
}

/** Create the mirror folder, or return the result of a run that cannot use it. */
function prepareMemoriesDir(vaultPath, memoriesDir, records, logger) {
  const failed = (reason, unreadable = false) => {
    logger?.warn?.(`plur1bus-memory-notes: ${reason}`);
    const valid = records.filter((record) => Boolean(record?.id)).length;
    const errors = Math.max(1, valid);
    return { written: 0, skipped: records.length - valid, errors, ...(unreadable ? { unreadable: errors } : {}) };
  };
  let readFailed = false;
  const canonical = canonicalVaultTarget(vaultPath, memoriesDir, (error) => { readFailed = isReadFailure(error); });
  if (!canonical) return failed(readFailed ? "memories directory is unreadable" : "unsafe or blocked memories directory", readFailed);
  let stat;
  try {
    stat = lstatSync(canonical, { throwIfNoEntry: false });
  } catch (error) {
    return failed(`cannot inspect memories directory: ${describeError(error)}`, isReadFailure(error));
  }
  if (stat && !stat.isDirectory()) return failed("memories path is not a directory");
  if (!stat) mkdirSync(canonical, { recursive: true });
  return null;
}

/**
 * Write vault mirror notes for an array of LanceDB memory records.
 *
 * @param {Object} rawConfig - Bridge config containing obsidianBridge settings
 *   (vaultPath, reviewRoot, etc.)
 * @param {Array<Object>} records - LanceDB records with shape:
 *   { id, vector, text, summary, category, importance, createdAt, scope, status }
 * @param {Object} options
 * @param {number} [options.maxPerRun] - Max records to process per call, by default all
 * @param {Object} [options.logger] - Logger with .warn() method
 * @param {boolean} [options.dryRun=false] - If true, compute everything but write nothing
 * @param {Set<string>} [options.archived] - Mirrors archived since the records were read, see `openVaultRun`
 * @returns {{ written: number, skipped: number, errors: number, unreadable?: number, conflictIds?: string[] }}
 *   `unreadable` counts the errors caused by missing rights or a failed read,
 *   `conflictIds` names the records whose mirror path holds something else;
 *   every other error is a failed write or a blocked path
 */
export function writeMemoryNotes(rawConfig, records, options = {}) {
  return runAtOnce(mirrorSlices(rawConfig, records, options));
}

/**
 * Same semantics and result as `writeMemoryNotes`, but the loop yields to the
 * event loop every `VAULT_YIELD_EVERY` records, so that a large store does not
 * run as one uninterrupted block. Reading, checking and replacing one note
 * always happens in one step.
 *
 * @param {Object} rawConfig
 * @param {Array<Object>} records
 * @param {Object} [options] same as `writeMemoryNotes`
 * @param {() => boolean} [options.canContinue] Asked after every yield. False ends the run with the counts so far.
 * @returns {Promise<{ written: number, skipped: number, errors: number, unreadable?: number, conflictIds?: string[] }>}
 */
export async function writeMemoryNotesAsync(rawConfig, records, options = {}) {
  return runInSlices(mirrorSlices(rawConfig, records, options), options.canContinue);
}

function* mirrorSlices(rawConfig, records, options) {
  const { logger, maxPerRun = Infinity, dryRun = false, archived } = options;
  const effectiveDryRun = dryRun || !mutationAllowed(options.mutationPolicy, "vault_write");

  const { vaultPath, reviewPath } = resolveReviewPath(rawConfig, ".", options);
  const memoriesDir = join(reviewPath, "memories");
  if (!effectiveDryRun) {
    const failed = prepareMemoriesDir(vaultPath, memoriesDir, records.slice(0, maxPerRun), logger);
    if (failed) return failed;
  }

  let written = 0;
  let skipped = 0;
  let errors = 0;
  let unreadable = 0;
  const conflictIds = [];
  let runCount = 0;
  const conflicts = conflictingNames(records);
  const targets = createVaultTargetCache(vaultPath);

  for (const record of records) {
    if (runCount >= maxPerRun) break;

    if (!record.id) {
      skipped++;
      continue;
    }

    if (runCount && runCount % VAULT_YIELD_EVERY === 0) {
      if ((yield) === false) break;
      targets.reset();
    }
    runCount++;

    if (effectiveDryRun) {
      // In dryRun mode: count as skipped (not written), no file I/O
      skipped++;
      continue;
    }

    const contentHash = computeContentHash(record);
    // Slug the id before using it as a filename: a record id is not guaranteed
    // to be a UUID (e.g. shared-memory / import paths accept caller-supplied ids),
    // and a raw id with path segments ("../…") would escape the memories dir,
    // bypassing the safe-paths guard. UUIDs are unchanged by safeSlug.
    const filePath = join(memoriesDir, `${safeSlug(record.id)}.md`);
    let readFailed = false;
    const onReadFailure = (error) => { readFailed = isReadFailure(error); };
    const blocked = () => {
      logger?.warn?.(`plur1bus-memory-notes: ${readFailed ? "unreadable mirror" : "symlink blocked on"} ${shortHash(record.id)}`);
      if (readFailed) unreadable++;
      errors++;
    };
    const canonicalFile = targets.resolve(filePath, onReadFailure);
    if (!canonicalFile) { blocked(); continue; }

    if (conflicts.has(safeSlug(record.id))) {
      conflictIds.push(record.id);
      errors++;
      continue;
    }
    if (archived?.has(canonicalFile)) { skipped++; continue; }
    try {
      let current;
      try {
        current = readFileSync(canonicalFile, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") {
          // A folder at this path is a conflict, not an unreadable mirror.
          if (error?.code === "EISDIR") conflictIds.push(record.id);
          else if (isReadFailure(error)) unreadable++;
          throw error;
        }
      }
      let graph = "";
      if (current !== undefined) {
        const action = mirrorAction(current, record, contentHash, rawConfig, options);
        if (action === "conflict") { conflictIds.push(record.id); errors++; continue; }
        if (action === "skip") { skipped++; continue; }
        graph = action.graph;
      }
      const next = renderUpdatedMirror(graph, record, contentHash, rawConfig, options);
      if (canonicalVaultTarget(vaultPath, filePath, onReadFailure) !== canonicalFile) { blocked(); continue; }
      atomicWriteText(canonicalFile, next);
      written++;
    } catch (err) {
      logger?.warn?.(`plur1bus-memory-notes: failed to write ${record.id}: ${describeError(err)}`);
      errors++;
    }
  }

  return { written, skipped, errors, ...(unreadable ? { unreadable } : {}), ...(conflictIds.length ? { conflictIds } : {}) };
}

/**
 * Move the mirror notes of `ids` out of the vault into `archiveDir` (1.15.0,
 * memory.unimport). Nothing is deleted outright: a note is renamed (or copied
 * and then unlinked across devices) to
 * `{archiveDir}/obsidian-mirrors/{workspace}/{timestamp}-{id}.md`. A note whose
 * `memory_id` frontmatter names another id is left alone, as is anything that
 * is not a regular file. Without vault_write permission nothing moves.
 *
 * With `options.removed` (rows that left the store) a note also needs the
 * matching agent and must be exactly what PLUR1BUS wrote. Its workspace is that
 * of the row, which can differ from the vault's. Any other note stays and is
 * named in `conflictIds`; `failedIds` can be retried.
 *
 * @param {Object} rawConfig Bridge config with vaultPath, reviewRoot, workspaceKey
 * @param {Iterable<string>} ids Memory ids whose mirrors leave the vault
 * @param {{archiveDir: string, mutationPolicy?: object, logger?: object, clock?: () => number, removed?: Map<string, object|null>}} options
 * @returns {{archived: number, absent: number, skipped: number, errors: number, denied?: boolean, conflictIds?: string[], failedIds?: string[]}}
 */
export function archiveMemoryNotes(rawConfig, ids, options = {}) {
  const { archiveDir, logger, clock = Date.now, removed } = options;
  const out = { archived: 0, absent: 0, skipped: 0, errors: 0, ...(removed ? { conflictIds: [], failedIds: [] } : {}) };
  const skip = (id) => { out.skipped++; out.conflictIds?.push(id); };
  const fail = (id) => { out.errors++; out.failedIds?.push(id); };
  const list = [...new Set([...(ids || [])].map(String).filter(Boolean))];
  if (list.length === 0) return out;
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) return { ...out, skipped: list.length, denied: true };
  if (typeof archiveDir !== "string" || !archiveDir) throw new Error("archiveMemoryNotes needs an archiveDir");
  const { vaultPath, reviewPath } = resolveReviewPath(rawConfig, ".", options);
  const memoriesDir = join(reviewPath, "memories");
  const workspaceSlug = safeSlug(
    firstNonEmpty(
      options.workspaceKey,
      options.workspaceId,
      options.workspace_id,
      rawConfig.workspaceKey,
      rawConfig.workspaceId,
      rawConfig.workspace_id,
    ) || "default",
    "default",
  );
  const targetDir = join(archiveDir, "obsidian-mirrors", workspaceSlug);
  const stamp = new Date(clock()).toISOString().replace(/[:.]/g, "-");
  for (const id of list) {
    const slug = safeSlug(id);
    const filePath = join(memoriesDir, `${slug}.md`);
    let readFailed = false;
    const canonicalFile = canonicalVaultTarget(vaultPath, filePath, (error) => { readFailed = isReadFailure(error); });
    if (!canonicalFile) {
      if (removed && readFailed) fail(id);
      else skip(id);
      continue;
    }
    // Also without a mirror: an open run may be about to create it.
    for (const archived of mirrorRuns) archived.add(canonicalFile);
    let st;
    try {
      st = lstatSync(canonicalFile, { throwIfNoEntry: false });
    } catch (err) {
      logger?.warn?.(`plur1bus-memory-notes: cannot stat mirror ${shortHash(id)}: ${describeError(err)}`);
      fail(id);
      continue;
    }
    if (!st) { out.absent++; continue; }
    if (!st.isFile()) { skip(id); continue; }
    let noteId = null;
    try {
      const text = readFileSync(canonicalFile, "utf8");
      const parsed = parseMemoryMirror(text, slug + ".md", rawConfig, options.sourceSummaries);
      noteId = mirrorId(parsed);
      if (removed && (hasScopeMismatch(parsed.frontmatter, { agentId: rawConfig.agentId })
          || !isUntouchedMirror(text, removed.get(id), rawConfig, options))) noteId = null;
    } catch (err) {
      logger?.warn?.(`plur1bus-memory-notes: cannot read mirror ${shortHash(id)}: ${describeError(err)}`);
      fail(id);
      continue;
    }
    if (noteId !== id) { skip(id); continue; }
    try {
      mkdirSync(targetDir, { recursive: true });
      const target = join(targetDir, `${stamp}-${slug}.md`);
      try {
        renameSync(canonicalFile, target);
      } catch (err) {
        if (err?.code !== "EXDEV") throw err;
        copyFileSync(canonicalFile, target);
        unlinkSync(canonicalFile);
      }
      out.archived++;
    } catch (err) {
      logger?.warn?.(`plur1bus-memory-notes: cannot archive mirror ${shortHash(id)}: ${describeError(err)}`);
      fail(id);
    }
  }
  return out;
}

/**
 * Count the mirror notes of this agent that `find` picks by the ID of their memory.
 * @param {object} rawConfig Bridge config with vaultPath and reviewRoot
 * @param {string} agentId
 * @param {(agentId: string, ids: string[]) => Promise<Map<string, object|null>>} find
 * @returns {Promise<number>}
 */
export async function countMirrors(rawConfig, agentId, find) {
  const { vaultPath, reviewPath } = resolveReviewPath(rawConfig, ".");
  const dir = canonicalVaultDir(vaultPath, join(reviewPath, "memories"));
  if (!dir) return 0;
  const ids = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile())
    .map(({ name }) => /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.md$/i.exec(name)?.[1]).filter(Boolean);
  let count = 0;
  let read = 0;
  for (const id of (await find(agentId, ids)).keys()) {
    if (++read % VAULT_YIELD_EVERY === 0) await yieldToEventLoop();
    const { frontmatter } = parseFrontmatter(readFileSync(join(dir, `${id}.md`), "utf8"));
    if (frontmatter.plur1bus_type === "memory" && !hasScopeMismatch(frontmatter, { agentId })) count++;
  }
  return count;
}

/**
 * Backfill agent_id/workspace_id into existing memory mirror notes.
 *
 * @param {Object} rawConfig - Bridge config with vaultPath, reviewRoot, agentId, workspaceKey
 * @param {Object} options
 * @param {boolean} [options.dryRun=false] - If true, report changes without writing
 * @returns {{ updated: number, skipped: number, conflicts: number, errors: number, examples: Array }}
 */
export function backfillMemoryNoteScope(rawConfig, options = {}) {
  const { dryRun = false, maxExamples = 5, logger } = options;
  const { vaultPath, reviewPath } = resolveReviewPath(rawConfig, ".", options);
  const memoriesDir = join(reviewPath, "memories");
  const result = { updated: 0, skipped: 0, conflicts: 0, errors: 0, examples: [] };
  let readFailed = false;
  const onReadFailure = (error) => { readFailed = isReadFailure(error); };
  const canonicalMemoriesTarget = canonicalVaultTarget(vaultPath, memoriesDir, onReadFailure);
  if (!canonicalMemoriesTarget) {
    logger?.warn?.(`plur1bus-memory-notes: ${readFailed ? "unreadable" : "symlink blocked on"} memories directory during scope backfill`);
    result.errors++;
    return result;
  }
  let memoriesStat;
  try {
    memoriesStat = lstatSync(canonicalMemoriesTarget, { throwIfNoEntry: false });
  } catch {
    logger?.warn?.("plur1bus-memory-notes: memories path is not a directory during scope backfill");
    result.errors++;
    return result;
  }
  if (!memoriesStat) return result;
  const canonicalMemoriesDir = canonicalVaultDir(vaultPath, canonicalMemoriesTarget);
  if (!canonicalMemoriesDir) {
    logger?.warn?.("plur1bus-memory-notes: memories path is not a directory during scope backfill");
    result.errors++;
    return result;
  }

  const agentId = firstNonEmpty(options.agent_id, options.agentId, rawConfig.agent_id, rawConfig.agentId);
  const workspaceId = firstNonEmpty(
    options.workspace_id,
    options.workspaceId,
    options.workspaceKey,
    rawConfig.workspace_id,
    rawConfig.workspaceId,
    rawConfig.workspaceKey,
  );

  let entries;
  try {
    entries = readdirSync(canonicalMemoriesDir, { withFileTypes: true });
  } catch (err) {
    logger?.warn?.(`plur1bus-memory-notes: cannot list memories directory during scope backfill: ${describeError(err)}`);
    result.errors++;
    return result;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = join(canonicalMemoriesDir, entry.name);
    readFailed = false;
    const canonicalFile = canonicalVaultTarget(vaultPath, filePath, onReadFailure);
    if (!canonicalFile) {
      logger?.warn?.(`plur1bus-memory-notes: ${readFailed ? "unreadable mirror" : "symlink blocked"} during scope backfill for note=${shortHash(entry.name)}`);
      result.errors++;
      continue;
    }
    try {
      const current = readFileSync(canonicalFile, "utf8");
      const next = addMemoryNoteScopeFrontmatter(current, { agentId, workspaceId, filename: entry.name, config: rawConfig, sourceSummaries: options.sourceSummaries });
      if (next.conflict) {
        if (next.conflict === "not_memory_note") result.skipped++;
        else result.conflicts++;
        continue;
      }
      if (!next.changed) {
        result.skipped++;
        continue;
      }
      result.updated++;
      if (result.examples.length < maxExamples) {
        result.examples.push({ filePath: canonicalFile, added: next.added, before: current, after: next.content });
      }
      if (!dryRun) atomicWriteText(canonicalFile, next.content);
    } catch (err) {
      logger?.warn?.(`plur1bus-memory-notes: failed to backfill scope for note=${shortHash(entry.name)}: ${describeError(err)}`);
      result.errors++;
    }
  }

  return result;
}
