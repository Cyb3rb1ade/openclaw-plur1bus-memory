import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { parseMemoryMirror, runAtOnce, runInSlices, VAULT_YIELD_EVERY } from "./memory-note-writer.js";
import { usableRecordId } from "./property-normalizer.js";
import { parseFrontmatter } from "./frontmatter.js";
import { originalRecordId, recordAgentId, recordReferences, reviewBundleKey, RECORD_COLLECTIONS, RECORD_TYPES, recordRelativePath, recordTimeMs, writableRecord } from "./record-schema.js";
import { canonicalVaultDir, createVaultTargetCache, reportSlug, resolveReviewPath } from "./safe-paths.js";

export const DEEP_ANALYSIS_RECORD_COLLECTIONS = Object.freeze([
  "sources",
  "memory-candidates",
  "review-items",
  "decisions",
  "projects",
  "agents",
]);

const GENERATED_DEEP_ANALYSIS_TYPES = new Set([
  "duplicate_candidate",
  "impact_analysis",
  "provenance",
]);

const GENERATED_DEEP_ANALYSIS_PATH_PARTS = new Set([
  "duplicate-candidates",
  "impact-analysis",
  "provenance",
]);

// Single prefixes are ordinary project and source names. Only repeated
// analysis prefixes identify legacy recursive outputs outside their folders.
const GENERATED_DEEP_ANALYSIS_NAME_RE = /^(?:dup|impact|prov)-(?:dup|impact|prov)(?:-|$)/;

export function isGeneratedDeepAnalysisRecord(record = {}) {
  const type = record.plur1bus_type || record.type || "";
  if (GENERATED_DEEP_ANALYSIS_TYPES.has(type)) return true;
  if (type === "source" && record.scope === "dashboard_only"
      && (record.origin === "plur1bus" || /(?:^|[/\\])authority-[^/\\]+\.md$/i.test(record.path || ""))) return true;

  const rel = String(record.path || record.filePath || "");
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (parts.some((part) => GENERATED_DEEP_ANALYSIS_PATH_PARTS.has(part))) return true;

  const name = parts.length ? parts[parts.length - 1].replace(/\.md$/i, "") : "";
  return GENERATED_DEEP_ANALYSIS_NAME_RE.test(name);
}

// Old writers allowed a complete section delimiter inside either field.
// Without a unique boundary neither field is safe to use as a claim.
export function recordSections(block, fallback = "") {
  const text = block.replaceAll("\r\n", "\n");
  const header = "\n## Summary\n";
  const start = text.indexOf(header, Math.max(0, text.indexOf("\n> Generated PLUR1BUS dashboard record.")));
  const status = text.lastIndexOf("\n## Proposal Status\n");
  const heading = "\n\n## Evidence\n\n";
  const length = /^<!-- plur1bus:managed:start [^>]* summaryLength="(\d+)"/.exec(text)?.[1];
  const end = length ? start + header.length + 1 + Number(length) : text.indexOf(heading + "- ", start + header.length);
  if (start < 0 || end <= start || status <= end || !text.startsWith(heading + "- ", end)
      || (!length && end !== text.lastIndexOf(heading + "- ", status))) {
    return { summary: "", evidence: "" };
  }
  const summary = text.slice(start + header.length, end).trim();
  const evidence = text.slice(end + heading.length, status).trim();
  return {
    summary: summary === "No summary provided." ? fallback : summary,
    evidence: evidence === "- No evidence attached." ? "" : evidence,
  };
}

// Configurable graph block IDs can share the record- prefix.
export function recordBlock(body) {
  if (typeof body !== "string") return undefined;
  return body.match(/<!-- plur1bus:managed:start id="record-[^"]+"(?![^>]* tiers=")[^>]*-->[\s\S]*?<!-- plur1bus:managed:end -->/)?.[0];
}

function recordSummary(body, fields) {
  const block = recordBlock(body);
  if (!block) return {};
  const { summary } = recordSections(block, usableRecordId(fields.summary) ? fields.summary : "");
  const explicit = /^<!-- [^>]+ explicitTitle="true"/.test(block);
  const title = /^<!-- [^\n]+-->\r?\n# ([^\r\n]+)\r?\n\r?\n> Generated PLUR1BUS dashboard record\./.exec(block)?.[1];
  if (title && (explicit || title !== String(fields.plur1bus_id)) && title !== summary && !usableRecordId(fields.title)) {
    return { title, summary };
  }
  return { summary };
}

// `options.unreadable` collects files and folders ("records/tasks/") whose
// content is unknown. A caller without this set cannot tell them from missing
// ones, so the error stays fatal there.
function readKnown(unreadable, path, read) {
  try {
    return read();
  } catch (err) {
    if (!unreadable) throw err;
    unreadable.add(path);
    return null;
  }
}

/** Whether a path relative to the review root is, or lies below, an unreadable entry. */
export function isUnreadable(unreadable, path) {
  if (!path || !unreadable?.size) return false;
  if (unreadable.has(path)) return true;
  for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
    if (unreadable.has(path.slice(0, end + 1))) return true;
  }
  return false;
}

/** The count for a result object. Results without unreadable files stay as they are. */
export function unreadableCount(unreadable) {
  return unreadable?.size ? { unreadable: unreadable.size } : {};
}

/** The line for a generated report, so that an unread record is not taken for a missing one. */
export function unreadableLine(count) {
  return count ? [`- Unreadable files or folders, not included here: ${count}`] : [];
}

/** Read physical records, retaining raw frontmatter for maintenance. */
export function readRecords(rawConfig, options = {}) {
  if (options.readExistingRecords === false) return [];
  const { unreadable } = options;
  const { vaultPath, reviewPath } = resolveReviewPath(rawConfig, ".", options);
  const folder = (dir, name) => canonicalVaultDir(vaultPath, dir, () => unreadable?.add(name));
  const canonicalRoot = folder(reviewPath, "records/");
  if (!canonicalRoot) return [];
  const root = folder(join(canonicalRoot, "records"), "records/");
  const records = [];
  if (!root) return records;
  const collections = options.collections || RECORD_COLLECTIONS;
  for (const collection of collections) {
    const dir = folder(join(root, collection), `records/${collection}/`);
    if (!dir) continue;
    const entries = readKnown(unreadable, `records/${collection}/`, () => readdirSync(dir, { withFileTypes: true }));
    for (const entry of entries ?? []) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const file = join(dir, entry.name);
      const path = relative(canonicalRoot, file).replace(/\\/g, "/");
      const text = readKnown(unreadable, path, () => readFileSync(file, "utf8"));
      if (text === null) continue;
      const parsed = parseFrontmatter(text);
      records.push({
        ...parsed.frontmatter,
        ...recordSummary(parsed.body, parsed.frontmatter),
        ...(parsed.invalidReferences ? { invalidReferences: true } : {}),
        path,
        body: parsed.body,
      });
    }
  }
  return records;
}

/** Read memory mirrors. `options.unreadable` works as in `readRecords`. */
export function readMemoryNotes(rawConfig, options = {}) {
  return runAtOnce(memoryNoteSlices(rawConfig, options));
}

/**
 * `readMemoryNotes` with a yield to the event loop every `VAULT_YIELD_EVERY` files.
 * @param {Object} rawConfig
 * @param {Object} [options] As for `readMemoryNotes`. `canContinue` is asked after every yield, false ends the run early.
 * @returns {Promise<Object[]>}
 */
export async function readMemoryNotesAsync(rawConfig, options = {}) {
  return runInSlices(memoryNoteSlices(rawConfig, options), options.canContinue);
}

function* memoryNoteSlices(rawConfig, options) {
  const { unreadable } = options;
  const { vaultPath, reviewPath } = resolveReviewPath(rawConfig, ".", options);
  const folder = dir => canonicalVaultDir(vaultPath, dir, () => unreadable?.add("memories/"));
  const canonicalRoot = folder(reviewPath);
  if (!canonicalRoot) return [];
  const memoriesDir = folder(join(canonicalRoot, "memories"));
  if (!memoriesDir) return [];
  const records = [];
  const entries = readKnown(unreadable, "memories/", () => readdirSync(memoriesDir, { withFileTypes: true }));
  const targets = createVaultTargetCache(vaultPath);
  let count = 0;
  let waited = false;
  for (const entry of entries ?? []) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    if (count && count % VAULT_YIELD_EVERY === 0) {
      if ((yield) === false) break;
      targets.reset();
      waited = true;
    }
    count++;
    let file = join(memoriesDir, entry.name);
    // The listing is older than the last yield. The file may be gone or a link by now.
    if (waited) {
      file = targets.resolve(file, () => unreadable?.add(`memories/${entry.name}`));
      if (!file || !existsSync(file)) continue;
    }
    const text = readKnown(unreadable, `memories/${entry.name}`, () => readFileSync(file, "utf8"));
    if (text === null) continue;
    const parsed = parseMemoryMirror(text, entry.name, rawConfig, options.sourceSummaries);
    const fm = parsed.frontmatter;
    if (fm.plur1bus_type !== "memory") continue;
    if (parsed.unverifiedMemoryId) options.unverifiedMemoryIds?.add(parsed.unverifiedMemoryId);
    // Extract title from first # Heading in body
    const titleMatch = parsed.body.match(/^#\s+(.+)$/m);
    const title = titleMatch ? titleMatch[1].trim() : null;
    records.push({
      memory_id: fm.memory_id,
      plur1bus_type: fm.plur1bus_type,
      category: fm.category,
      importance: typeof fm.importance === "number"
        ? fm.importance
        : (fm.importance != null
            ? (isNaN(parseFloat(fm.importance)) ? 0 : parseFloat(fm.importance))
            : 0),
      scope: fm.scope,
      created_at: fm.created_at,
      content_hash: fm.content_hash,
      title,
      filePath: file,
      path: relative(canonicalRoot, file).replace(/\\/g, "/"),
    });
  }
  return records;
}

export { recordAgentId };

/** Never attribute a mixed finding to just one of its sources. */
export function commonRecordAgentId(records, fallback) {
  const owners = new Set(records.map(record => recordAgentId(record, fallback)));
  return owners.size === 1 ? owners.values().next().value : "unknown";
}

export { reviewBundleKey };

/** Combine both supported spellings of a record reference list. */
export { recordReferences };

// What a reply quotes about its own subject. Everything else in an entry can name a record file.
const CLAIM_FIELDS = new Set(["text", "statement", "summary", "title"]);
const RECORD_FILE = new RegExp(`(?:records/(?:${RECORD_COLLECTIONS.join("|")})|memory-explanations)/(?:[^/\\]|#\\r\\n]+?\\.md(?![\\w.-])|[^/\\]|#,\\r\\n]+)`, "g");
const fileKey = path => String(path).trim().replace(/\.md$/, "");
// Up to 7.29.3 the writer put this name where a record gave no agent.
const LEGACY_AGENT = "main";
// The day of 7.28.0, whose reflections name their agent. Older ones do not, and up to 7.0 they were exported.
const REFLECTIONS_NAMED_SINCE = Date.UTC(2026, 11, 13);
const entryRecords = new WeakMap();

// Behavior cards of a reflection have a random id. Those made from a reaction (`behavior_<hash>`) always gave their agent.
const REFLECTION_CARD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Whether this can be a reflection that named no agent. */
function isOldReflection(record) {
  return record.trustLevel === "unknown" && !(recordTimeMs(record.createdAt) >= REFLECTIONS_NAMED_SINCE);
}

/**
 * Whether the agent of a record is only that default. 7.29.3 gave no agent for
 * its findings and for what a user said, whoever the user was talking to. It did
 * for the answers and the reflections of an agent. Its files lack the `target`
 * field, a file without a generated block was named by hand.
 */
function hasDefaultAgent(record, isDerived) {
  return recordAgentId(record) === LEGACY_AGENT && !Object.hasOwn(record, "target")
    && record.body.includes('<!-- plur1bus:managed:start id="record-')
    && (isDerived || (record.plur1bus_type === "memory_candidate"
      && (record.trustLevel === "unknown" ? isOldReflection(record) : record.trustLevel !== "assistant_asserted"))
      || (record.path.startsWith("records/sources/") && REFLECTION_CARD_ID.test(record.plur1bus_id) && isOldReflection(record)));
}

/** Remember the record an entry of a result was made from, for entries that do not name its file. */
export function entryOf(record, entry) {
  entryRecords.set(entry, record);
  return entry;
}

/**
 * The part of a result that a chat with one agent may show. In a vault of
 * several agents the analyses read the records of all of them, and their notes
 * stay complete. A record of another agent is left out of the reply unless the
 * store has just handed it to this agent, as is a record without an owner
 * outside the direct chat with the owner of the agent. Without a record of
 * another agent the result is returned as it is. The file of a record decides,
 * because two agents can use the same id. A file of 7.29.3 that names "main" only
 * by default belongs to the agent whose own vault it is. In any other vault
 * nobody can tell whose it is, so it is left out for "main" as well. The config
 * only tells whose vault it is today: a record that names another agent shows
 * that the vault was shared before.
 *
 * @param {Object} rawConfig
 * @param {Object} result Result of a command. Entries of its lists that name such a file are dropped and counted in `withheld`.
 * @param {{agentId: string, records?: Object[], ownerDirect?: () => boolean, ownVault?: boolean}} options `records` are the live ones the agent may read.
 *   `ownVault`: no other agent has this vault now.
 * @returns {Object}
 */
export function withholdForeignRecords(rawConfig, result, options) {
  const { agentId, records = [], ownerDirect = () => false } = options;
  const live = new Set(records.map(record => recordRelativePath(writableRecord(record, { agentId }))));
  const foreign = new Map(); // file -> true, false or, without a known owner, null
  const derived = [];
  let shared = false;
  // The page that explains a record is named after its id, which may be cut in the file name.
  const put = (record, isForeign) => {
    const file = fileKey(record.path);
    foreign.set(file, isForeign);
    const names = [file.split("/").at(-1), ...(usableRecordId(record.plur1bus_id) ? [reportSlug(record.plur1bus_id, "memory")] : [])];
    for (const page of names.map(name => "memory-explanations/" + name)) if (foreign.get(page) !== false) foreign.set(page, isForeign);
  };
  const isFinding = record => !DEEP_ANALYSIS_RECORD_COLLECTIONS.includes(record.path.split("/")[1]);
  const ownerOf = record => String(recordAgentId(record) ?? "unknown");
  // An unreadable file has no known content, so no result can quote it.
  const files = readRecords(rawConfig, { ...options, unreadable: new Set() });
  const namesOther = record => !["unknown", agentId].includes(ownerOf(record)) && !hasDefaultAgent(record, false);
  const ownVault = options.ownVault === true && !files.some(record => !isFinding(record) && namesOther(record));
  for (const record of files) {
    // Its id only names a report file, which belongs to the whole vault.
    if (record.path.startsWith("records/tasks/archive-")) continue;
    const isDerived = isFinding(record);
    let owner = ownerOf(record);
    // A finding about a file of 7.29.3 can have copied the name from there.
    if (ownVault && isDerived && owner === LEGACY_AGENT) owner = agentId;
    else if (hasDefaultAgent(record, isDerived)) owner = ownVault ? agentId : "";
    const isForeign = live.has(record.path) ? false : owner === "unknown" ? null : owner !== agentId;
    if (isDerived) {
      derived.push([record, isForeign]);
      continue;
    }
    shared ||= owner !== "unknown" && owner !== agentId;
    put(record, isForeign);
  }
  // A finding can be about records of another agent than the one who ran the
  // check, so the files it was made from come before the agent it names.
  for (const [record, isForeign] of derived) {
    const files = recordReferences(record.sourceRefs, record.source_refs);
    // A provenance record names its source only in its id.
    if (record.path.startsWith("records/provenance/prov-")) files.push(record.path.replace("records/provenance/prov-", "memory-explanations/"));
    const sources = files.map(path => foreign.get(fileKey(path))).filter(known => known !== undefined);
    put(record, sources.includes(true) || (sources.includes(null) ? null : sources.length ? false : isForeign));
  }
  if (!shared && ![...foreign.values()].includes(true)) return result;
  const showsUnowned = ownerDirect();
  const isHidden = path => {
    const known = foreign.get(fileKey(path));
    return known === true || (known === null && !showsUnowned);
  };
  const hides = entry => {
    if (typeof entry === "string") return (entry.match(RECORD_FILE) ?? []).some(isHidden);
    // Of a group with files only the files are dropped.
    if (!entry || typeof entry !== "object" || Array.isArray(entry.files)) return false;
    const record = entryRecords.get(entry);
    if (record) return isHidden(record.path);
    return Object.entries(entry).some(([key, value]) => !CLAIM_FIELDS.has(key) && [value].flat().some(hides));
  };
  // A file these entries were to be written to can be missing or still name the agent of 7.29.3.
  for (const entry of result.impacts ?? result.conflicts ?? []) {
    foreign.set(fileKey(recordRelativePath(writableRecord(entry, { agentId }))), hides(entry));
  }
  let withheld = 0;
  const filter = value => {
    if (Array.isArray(value)) {
      const kept = value.filter(entry => !hides(entry));
      withheld += value.length - kept.length;
      return kept.map(filter);
    }
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, part]) => [key, filter(part)])) : value;
  };
  const reply = filter(result);
  return withheld ? { ...reply, withheld } : result;
}

/** Match identifiers and explicit links, never substrings in the serialized note. */
export function referencesRecord(record, id, mirrorPath) {
  const match = value => usableRecordId(value) && String(value) === String(id);
  return [record.id, record.plur1bus_id, record.memory_id, record.memoryId, record.target,
    reviewBundleKey(record)].some(match)
    || [record.sourceRefs, record.source_refs, record.memoryIds, record.memory_ids, record.source_memories]
      .some(refs => Array.isArray(refs) && refs.some(match))
    || Boolean(mirrorPath && [record.sourceRefs, record.source_refs]
      .some(refs => Array.isArray(refs) && refs.includes(mirrorPath)));
}

/** Show both sides even when neither has a mirror to link to. */
export function analysisPairEvidence(a, b) {
  return [a, b].map(record => recordKey(record.plur1bus_id, record.id)).sort();
}

function recordKey(...values) {
  const id = values.find(usableRecordId);
  return id === undefined ? undefined : String(id);
}

/** Index live rows and mirrors while retaining distinct physical sources. */
export function buildRecordIndex(rawConfig, options = {}) {
  const merged = new Map();
  const mirrorPaths = new Map();
  const unreadable = options.unreadable ?? new Set();
  const physical = readRecords(rawConfig, { ...options, unreadable }).filter(r => !options.deepReviewInput || !isGeneratedDeepAnalysisRecord(r));
  const sources = new Map();
  const mirrorOwners = new Map();
  // A memory ID and a record ID can be identical. Copies within the
  // same namespace must still share a key for ambiguity detection.
  const memoryKeys = new Map();
  function memoryKey(record) {
    const id = recordKey(record.memory_id);
    if (id === undefined) return record.path ?? JSON.stringify(record);
    if (!memoryKeys.has(id)) memoryKeys.set(id, Symbol());
    return memoryKeys.get(id);
  }
  for (const raw of options.records || []) {
    const original = originalRecordId(raw);
    const inputType = raw.type || raw.plur1bus_type;
    const type = inputType === "tasks" ? "task" : inputType === "projects" ? "project" : inputType;
    // Fallback IDs hash the unmodified input, including its field order.
    const writable = !raw.path && (original !== undefined || type === "task") && Object.hasOwn(RECORD_TYPES, type)
      ? writableRecord(raw, options) : null;
    // Partial frontmatter can identify a mirror without supplying a creation date.
    const record = writable && (raw.type || type === "task") ? writable : raw;
    const slug = writable ? writable.plur1bus_id : recordKey(raw.plur1bus_id, raw.id);
    // The writer shortens filenames. Keep the logical ID in the index, including
    // when the next analysis pass receives these records as its live inputs.
    const logicalId = writable ? original ?? slug : slug;
    if (record !== raw) record.id = record.plur1bus_id = logicalId;
    const key = logicalId ?? memoryKey(record);
    const live = { ...record, mirrorPath: undefined };
    if (usableRecordId(live.memory_id)) live.memory_id = String(live.memory_id);
    if (logicalId !== undefined) live.plur1bus_id = logicalId;
    const previous = merged.get(key);
    if (previous?.ambiguousMirror || (previous?.path && live.path && previous.path !== live.path)) {
      live.ambiguousMirror = true;
    }
    if (slug !== undefined) {
      const owner = mirrorOwners.get(slug);
      if (owner !== undefined && owner !== key) {
        if (owner !== null) merged.get(owner).ambiguousMirror = true;
        live.ambiguousMirror = true;
        mirrorOwners.set(slug, null);
      } else {
        mirrorOwners.set(slug, key);
      }
    }
    merged.set(key, live);
    if (writable) mirrorPaths.set(key, recordRelativePath(writable));
  }
  for (let record of physical) {
    const id = recordKey(record.plur1bus_id, record.id);
    const key = mirrorOwners.get(id) ?? id ?? memoryKey(record);
    if (id !== undefined) {
      if (!sources.has(id)) sources.set(id, []);
      const paths = sources.get(id);
      paths.push(record.path);
      if (mirrorOwners.get(id) === null) continue;
      if (paths.length > 1) {
        merged.get(key).ambiguousMirror = true;
        continue;
      }
      if (key !== record.plur1bus_id) {
        record = { ...record, id: key, plur1bus_id: key };
      }
    }
    const live = merged.get(key);
    // Neo owns the current state and claim. Keep the actual file for links and
    // maintenance, including the unmodified YAML in physical.
    if (live && !live.path && ["source", "memory_candidate"].includes(live.type)) {
      merged.set(key, { ...live, path: record.path, mirrorPath: record.path, body: record.body });
    } else {
      merged.set(key, { ...live, ...record, mirrorPath: record.path });
    }
  }
  // The mirror of a live row exists even if its content is unknown. Below an
  // unreadable folder not even that can be said.
  if (unreadable.size) for (const [key, path] of mirrorPaths) {
    const live = merged.get(key);
    if (live.path || live.ambiguousMirror || !isUnreadable(unreadable, path)) continue;
    merged.set(key, { ...live, ...(unreadable.has(path) ? { path, mirrorPath: path } : { mirrorUnknown: true }) });
  }
  const records = [...merged.values()].filter((record) => !options.deepReviewInput || !isGeneratedDeepAnalysisRecord(record));
  const byType = Object.create(null);
  const byId = Object.create(null);
  const byMemoryId = Object.create(null);
  for (const record of records) {
    const type = record.plur1bus_type || record.type || "unknown";
    if (!byType[type]) byType[type] = [];
    byType[type].push(record);
    if (usableRecordId(record.plur1bus_id)) byId[record.plur1bus_id] = record;
    if (usableRecordId(record.memory_id)) {
      const prior = byMemoryId[record.memory_id];
      // Only memory references are ambiguous. Explicit record IDs and paths
      // still resolve, and the sentinel prevents fallback to a namesake ID.
      if (prior && (prior.ambiguousMirror || (prior.path && record.path && prior.path !== record.path))) {
        byMemoryId[record.memory_id] = { memory_id: record.memory_id, ambiguousMirror: true };
      } else if (!prior?.path || record.path) {
        byMemoryId[record.memory_id] = record;
      }
    }
  }
  // Path references written by impact and conflict reports must identify
  // a physical file with exactly one named, unambiguous index entry.
  const byPath = Object.create(null);
  for (const row of physical) {
    const id = recordKey(row.plur1bus_id, row.id);
    if (id === undefined) continue;
    const target = byId[mirrorOwners.get(id) ?? id];
    if (!target || target.ambiguousMirror || target.path !== row.path) continue;
    byPath[row.path] = Object.hasOwn(byPath, row.path) ? null : target;
  }
  // Keep anonymous files for property checks, never for named derivatives.
  const identified = records.filter(record => usableRecordId(record.plur1bus_id));
  return { records, identified, byType, byId, byMemoryId, byPath, physical, sources, unreadable };
}
