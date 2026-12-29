import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";

import { relative, resolve } from "node:path";
import { formatFrontmatter, headerFields, isGap, parseFrontmatter, updateFrontmatter } from "./frontmatter.js";
import { usableRecordId } from "./property-normalizer.js";
import { resolveInside } from "../sql-safety.js";
import { buildManagedBlock, escapeManagedMarkers, managedBlockChecksum, validTaskMarkers, sha256Hex } from "./managed-blocks.js";
import { firstRecordText, originalRecordId, recordFrontmatter, recordRelativePath, writableRecord } from "./record-schema.js";
import { atomicWriteBytes, atomicWriteText, canonicalVaultTarget, resolveReviewPath } from "./safe-paths.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

/** Store only path and content digests outside the editable vault. */
export function generatedReceipt(policy, path) {
  const base = realpathSync(policy.baseDbPath);
  const file = resolve(base, ".plur1bus-authority", "generated", sha256Hex(path));
  if (resolveInside(base, file) !== file) throw new Error("Invalid generated receipt path");
  return {
    exists: () => existsSync(file),
    fingerprint: () => existsSync(file) ? readFileSync(file, "utf8") : null,
    matches: text => existsSync(file) && readFileSync(file, "utf8") === sha256Hex(text),
    save: text => atomicWriteText(file, sha256Hex(text)),
    consume: () => unlinkSync(file),
  };
}

// Prepare a digest before replacing the vault file. If the final receipt
// cannot be saved, only that exact file, prior receipt and identity can
// complete the interrupted operation on the next export.
function generatedWriteReceipt(policy, path, id) {
  const receipt = generatedReceipt(policy, path);
  const pending = generatedReceipt(policy, JSON.stringify(["generated-write", path]));
  const transition = (text, proof) => JSON.stringify([id, receipt.fingerprint(), sha256Hex(text), sha256Hex(proof)]);
  return {
    exists: () => receipt.exists() || pending.exists(),
    settled: () => receipt.exists(),
    matches(text, proof, settle = true) {
      if (receipt.matches(proof)) return true;
      if (!pending.matches(transition(text, proof))) return false;
      if (!settle) return true;
      receipt.save(proof);
      pending.consume();
      return true;
    },
    write(text, proof, original) {
      pending.save(transition(text, proof));
      const current = safeReadExistingFile(path);
      if (!current.ok || (original ? !current.bytes?.equals(original) : current.exists)) {
        pending.consume();
        return false;
      }
      try {
        atomicWriteText(path, text);
      } catch (error) {
        pending.consume();
        throw error;
      }
      receipt.save(proof);
      pending.consume();
      return true;
    },
  };
}

/** Display receipts are scoped to both the protected partition and the actual file. */
export function reviewDisplayReceipt(policy, vaultDigest, target) {
  return generatedReceipt(policy, JSON.stringify([
    "review-display", policy.agentId, policy.workspaceIdentity, vaultDigest, target,
  ]));
}

export function renderRecordBody(record = {}, attrs) {
  const explicit = firstRecordText(record.title);
  if (attrs && explicit && explicit === String(record.id)) attrs.explicitTitle = "true";
  const title = escapeManagedMarkers(firstRecordText(explicit, record.statement, record.summary, record.id));
  const summary = escapeManagedMarkers(firstRecordText(record.summary, record.statement, record.text, record.reason, "No summary provided."));
  // Mark the boundary when the claim itself contains a complete list
  // heading. Count canonical LF units so CRLF conversion remains harmless.
  const canonical = summary.replaceAll("\r\n", "\n");
  if (attrs && canonical.includes("\n\n## Evidence\n\n- ")) attrs.summaryLength = canonical.length;
  const lines = [
    `# ${title}`,
    "",
    "> Generated PLUR1BUS dashboard record. This mirror is not authoritative memory.",
    "",
    "## Summary",
    "",
    summary,
    "",
    "## Evidence",
    "",
    Array.isArray(record.evidence) && record.evidence.length ? record.evidence.map((item) => `- ${escapeManagedMarkers(item).replace(/\r?\n/g, "\n  ")}`).join("\n") : "- No evidence attached.",
    "",
    "## Proposal Status",
    "",
    `- Status: ${escapeManagedMarkers(record.status || "pending")}`,
    `- Risk: ${escapeManagedMarkers(record.risk || "low")}`,
    `- Scope: ${escapeManagedMarkers(record.scope || "dashboard_only")}`,
    "",
  ];
  return lines.join("\n");
}

export function safeReadExistingFile(filePath) {
  let st;
  try {
    st = lstatSync(filePath, { throwIfNoEntry: false });
  } catch {
    return { ok: false, exists: true, bytes: null };
  }
  if (!st) return { ok: true, exists: false, bytes: null };
  if (!st.isFile()) return { ok: false, exists: true, bytes: null };
  try {
    return { ok: true, exists: true, bytes: readFileSync(filePath) };
  } catch {
    return { ok: false, exists: true, bytes: null };
  }
}

function sanitizeFieldsForManagedMarkers(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") out[key] = escapeManagedMarkers(value);
    else if (Array.isArray(value)) out[key] = value.map((item) => (typeof item === "string" ? escapeManagedMarkers(item) : item));
    else out[key] = value;
  }
  return out;
}

// Bind only the fields emitted by formatFrontmatter. Never serialize the
// rest of an existing YAML document through the limited scalar reader.
const FIELD = /^([\w-]+):[^\r\n]*(?:\r?\n  - [^\r\n]*)*/gm;
function managedFields(header, keys) {
  const fields = new Map();
  for (const { key, lines, rest } of headerFields(header)) {
    if (!keys.has(key)) continue;
    const foreign = rest.findIndex(line => !line.startsWith("  - "));
    const extra = foreign < 0 ? [] : rest.slice(foreign);
    // Replacing a field with a continuation we never wrote would damage it.
    if (fields.has(key) || !lines[0].startsWith(key + ":") || !extra.every(isGap)) return null;
    fields.set(key, lines.slice(0, lines.length - extra.length).join("\n"));
  }
  return fields.size === keys.size ? fields : null;
}

function generatedProof(fields, identity) {
  const keys = new Set(Object.keys(fields || {}));
  const canonical = text => text.replaceAll("\r\n", "\n");
  const contentProof = (block, values) => fields
    ? JSON.stringify([canonical(block), ...Array.from(keys, key => canonical(values.get(key)))])
    : canonical(block);
  // A path receipt alone cannot disambiguate legacy lossy filenames.
  const proof = (block, values) => identity === null ? contentProof(block, values)
    : JSON.stringify([identity, contentProof(block, values)]);
  return { keys, canonical, proof };
}

// A reloaded task only has the exported ID. This secondary proof is
// tied to the current full-identity receipt and never authorizes a rewrite.
function taskDisplayReceipt(policy, path, fingerprint) {
  return generatedReceipt(policy, JSON.stringify(["task-display", path, fingerprint]));
}

/** Maintenance tasks have a separate, whole-file receipt. Only a
 * verified ordinary record with a similar name may gain graph links. */
export function verifiedRegularTask(policy, canonicalTarget, text, identity) {
  return verifiedRecordSource(policy, canonicalTarget, text, identity, "task");
}

/** Match a shortened task or project filename to its original source ID. */
export function verifiedRecordSource(policy, canonicalTarget, text, identity, type) {
  const parsed = parseFrontmatter(text);
  const fm = parsed.frontmatter;
  if (fm.plur1bus_type !== type || !fm.plur1bus_id || !validTaskMarkers(text, { taskFile: false })) return false;
  const { keys, proof } = generatedProof(recordFrontmatter(fm), identity ?? fm.plur1bus_id);
  const values = managedFields(parsed.rawFrontmatter, keys);
  const block = managedBlockOf(parsed.body, `record-${fm.plur1bus_id}`);
  if (!values || !block) return false;
  const receipt = generatedReceipt(policy, canonicalTarget);
  const fingerprint = receipt.fingerprint();
  if (!fingerprint) return false;
  const input = proof(block, values);
  return fingerprint === sha256Hex(input) || (type === "task" && taskDisplayReceipt(policy, canonicalTarget, fingerprint).matches(input));
}

/** The managed block with this ID, markers included. */
export const managedBlockOf = (body, id) => [...body.matchAll(/<!-- plur1bus:managed:start [^>]+-->[\s\S]*?<!-- plur1bus:managed:end -->/g)]
  .find(match => match[0].startsWith(`<!-- plur1bus:managed:start id="${id}" `))?.[0];

const RECORD_FIELDS = new Set(Object.keys(recordFrontmatter({})));
/** Lines below a field that are not items of its generated list. */
const foreignLines = rest => {
  const first = rest.findIndex(line => !line.startsWith("  - "));
  return first < 0 ? [] : rest.slice(first);
};
// The encoder quotes every text with a "#", so a bare one starts a comment.
const hasComment = line => /\s#/.test(line.replace(/"(?:[^"\\]|\\.)*"/g, '""'));

/**
 * Recognize an unedited export of 7.29.3 or older, which kept no receipts.
 * The block must match its own checksum and the header must repeat what the
 * block says. The checksum is no proof of origin, so the caller keeps a copy.
 * Records name a `target` since 7.29.5: one that does was copied here.
 */
function legacyExport(text, id, header) {
  if (!validTaskMarkers(text, { taskFile: false })) return null;
  const parsed = parseFrontmatter(text);
  const { frontmatter, body, fields } = parsed;
  if (frontmatter.plur1bus_type !== header.plur1bus_type || frontmatter.dashboard !== header.dashboard
    || (header.plur1bus_id !== undefined && String(frontmatter.plur1bus_id) !== String(header.plur1bus_id))
    || [...fields.values()].some(field => field.count > 1)) return null;
  // The command list had no block at all, only its own header and title. A second heading is not from us.
  if (header.plur1bus_type === "command_reference") {
    return !body.includes("plur1bus:managed:") && fields.size === 3 && fields.has("generated_at") && fields.has("obsidian_bridge_version")
      && /^\s*# PLUR1BUS Commands\r?\n(?!#{1,6} |[\s\S]*\n#{1,6} )/.test(body) ? { parsed, block: body } : null;
  }
  const block = managedBlockOf(body, id);
  const [, attrs, content] = /^<!-- plur1bus:managed:start ([^>]*?) -->([\s\S]*)<!-- plur1bus:managed:end -->$/.exec(block ?? "") ?? [];
  if (!block || !managedBlockChecksum(attrs, content).matches) return null;
  if (id.startsWith("record-")) {
    if (fields.has("target")) return null;
    const status = content.replaceAll("\r\n", "\n").split("\n## Proposal Status\n").at(-1);
    for (const key of ["status", "risk", "scope"]) {
      const shown = new RegExp(`^- ${key[0].toUpperCase() + key.slice(1)}: (.*)$`, "m").exec(status)?.[1];
      if (shown !== undefined && shown !== String(frontmatter[key] ?? "")) return null;
    }
    for (const { key, lines, rest } of headerFields(parsed.rawFrontmatter)) {
      if (RECORD_FIELDS.has(key) && (!foreignLines(rest).every(isGap)
        || lines.slice(0, lines.length - foreignLines(rest).length).some(hasComment))) return null;
    }
  }
  return { parsed, block };
}

/** Bring the generated fields of an old record up to date. Own fields and comment lines keep their place. */
function renewLegacyHeader(raw, generated, fields, desired) {
  const current = new Map(headerFields(generated).map(({ key, lines }) => [key, lines.join("\n")]));
  const known = headerFields(raw);
  const all = raw.split(/\r?\n/);
  const out = all.slice(0, all.length - known.reduce((sum, field) => sum + field.lines.length, 0));
  for (const { key, lines, rest } of known) {
    if (!current.has(key)) {
      out.push(...lines);
      continue;
    }
    const extra = foreignLines(rest);
    if (["createdAt", "updatedAt"].includes(key) && fields[key] === undefined) {
      desired.set(key, lines.slice(0, lines.length - extra.length).join("\n"));
      current.set(key, desired.get(key));
    }
    out.push(current.get(key), ...extra);
    current.delete(key);
  }
  return [...out, ...current.values()].join("\n");
}

/** Keep the replaced file next to the receipts, outside the vault. Never overwrite an earlier copy. */
function keepLegacyCopy(policy, vaultPath, target, bytes) {
  const base = realpathSync(policy.baseDbPath);
  const vault = realpathSync(vaultPath);
  const root = resolve(base, ".plur1bus-authority", "legacy-exports", sha256Hex(vault).slice(0, 16));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = resolveInside(root, relative(vault, target));
  for (const path of [file, `${file}.${sha256Hex(bytes.toString("base64")).slice(0, 12)}`]) {
    const existing = safeReadExistingFile(path);
    if (existing.bytes?.equals(bytes)) return;
    if (!existing.exists) {
      atomicWriteBytes(path, bytes, 0o600);
      return;
    }
  }
  throw new Error("Legacy export copy blocked");
}

// What every version up to 7.29.3 wrote into a task about a missing field. All other fields stayed empty.
const LEGACY_TASK_VALUES = { origin: "generated", trustLevel: "unknown", authoritative: "false" };
const LEGACY_TASK_VARIABLE = new Set(["plur1bus_id", "plur1bus_type", "agentId", "createdAt", "updatedAt", "status", "risk", "scope"]);

/** Such a task is deleted once it is done, so nothing in it may be the user's. */
function holdsOwnText({ parsed, block }) {
  const known = headerFields(parsed.rawFrontmatter);
  const lines = parsed.rawFrontmatter.split(/\r?\n/);
  const before = lines.slice(0, lines.length - known.reduce((sum, field) => sum + field.lines.length, 0));
  return [parsed.body.replace(block, ""), ...before].some(text => text.trim())
    || known.some(({ key, rest }) => {
      const value = [parsed.frontmatter[key] ?? []].flat().join("\n");
      return !RECORD_FIELDS.has(key) || foreignLines(rest).some(line => line.trim())
        || (!LEGACY_TASK_VARIABLE.has(key) && value !== "" && value !== LEGACY_TASK_VALUES[key]);
    });
}

/**
 * Take over a task of an older version about a missing field: keep a copy,
 * name the agent that now looks after it, and let the caller attest the file.
 * Up to 7.29.3 these tasks named no source, so the full ID must match instead.
 * @returns {string|null} The new text, or null if the file is not ours beyond doubt.
 */
export function adoptLegacyTask(policy, vaultPath, path, record) {
  const { ok, bytes } = safeReadExistingFile(path);
  const text = bytes?.toString("utf8");
  if (!ok || !bytes?.equals(Buffer.from(text)) || generatedReceipt(policy, path).exists()) return null;
  const { plur1bus_id: id } = parseFrontmatter(text).frontmatter;
  if (!usableRecordId(id) || String(id) !== String(record.id)) return null;
  const legacy = legacyExport(text, `record-${id}`, { plur1bus_type: "task" });
  if (!legacy || holdsOwnText(legacy)) return null;
  keepLegacyCopy(policy, vaultPath, path, bytes);
  const next = updateFrontmatter(text, { agentId: policy.agentId });
  atomicWriteText(path, next);
  return next;
}

// Decide whether PLUR1BUS may replace the content of a target. The writers
// and the vault doctor share this check, so a listed file is one they refuse.
// Without `header` the whole file is the generated content.
function loadOwned(path, receipt, id, { header, keys, proof } = {}, settle = true) {
  const read = safeReadExistingFile(path);
  if (!read.ok) return { reason: "unreadable" };
  const { bytes } = read;
  if (!bytes) return { bytes, original: null };
  const original = bytes.toString("utf8");
  const refused = { reason: receipt.exists() ? "content_changed" : "receipt_missing" };
  if (!bytes.equals(Buffer.from(original))) return refused;
  if (!header) return receipt.matches(original, original, settle) ? { bytes, original } : refused;
  // An interrupted write leaves only its preparation behind. The old file is still the old file.
  const legacy = receipt.settled() ? null : legacyExport(original, id, header);
  if (legacy) return { bytes, original, ...legacy, legacy: true };
  if (!validTaskMarkers(original, { taskFile: false })) return refused;
  const parsed = parseFrontmatter(original);
  const block = managedBlockOf(parsed.body, id);
  const previous = managedFields(parsed.rawFrontmatter, keys);
  if (!block || !previous || !receipt.matches(original, proof(block, previous), settle)
      || parsed.frontmatter.plur1bus_type !== header.plur1bus_type
      || (header.dashboard && (parsed.frontmatter.dashboard !== header.dashboard
        || parsed.frontmatter.generatedBy !== header.generatedBy))) return refused;
  return { bytes, original, parsed, block };
}

/**
 * Say why the next export would leave an existing file alone. Never writes.
 *
 * @param {{vaultPath: string, targetPath: string}} paths
 * @param {string} id Block or receipt id the writer uses for this file
 * @param {object} policy Supplies `baseDbPath`; no write permission needed
 * @param {object|null} [header] Generated frontmatter, or null for a whole-file receipt
 * @returns {"path_blocked"|"unreadable"|"receipt_missing"|"content_changed"|null} null when absent or verified
 */
export function inspectGeneratedFile({ vaultPath, targetPath }, id, policy, header = {}) {
  const canonicalTarget = canonicalVaultTarget(vaultPath, targetPath);
  if (!canonicalTarget) return "path_blocked";
  const owned = loadOwned(canonicalTarget, generatedWriteReceipt(policy, canonicalTarget, id), id,
    header ? { header, ...generatedProof(null, null) } : undefined, false);
  // The deep review refuses such a task, see adoptLegacyTask.
  if (owned.legacy && header.plur1bus_type === "task" && id.startsWith("record-missing-") && holdsOwnText(owned)) return "receipt_missing";
  return owned.reason ?? null;
}

/** Whether any export of this file was attested, for files whose full identity only their writer knows. */
export function hasGeneratedReceipt({ vaultPath, targetPath }, id, policy) {
  const canonicalTarget = canonicalVaultTarget(vaultPath, targetPath);
  return Boolean(canonicalTarget) && generatedWriteReceipt(policy, canonicalTarget, id).exists();
}

/** Replace a single externally attested block and, for records, its attested YAML fields. */
export function writeGeneratedNote({ vaultPath, targetPath }, fresh, id, policy, fields = null, identity = null) {
  const conflict = { ok: false, conflict: { type: "unverified_record", id } };
  const canonicalTarget = mutationAllowed(policy, "vault_write")
    ? canonicalVaultTarget(vaultPath, targetPath)
    : null;
  if (!canonicalTarget) return { ...conflict, inaccessible: true };
  const receipt = generatedWriteReceipt(policy, canonicalTarget, id);
  const generated = parseFrontmatter(fresh);
  const { keys, canonical, proof } = generatedProof(fields, identity);
  const desired = managedFields(generated.rawFrontmatter, keys);
  if (!desired || !validTaskMarkers(fresh, { taskFile: false })) return conflict;
  const { reason, bytes, original, parsed, block, legacy } = loadOwned(canonicalTarget, receipt, id, { header: generated.frontmatter, keys, proof });
  if (reason) return reason === "unreadable" ? { ...conflict, inaccessible: true } : conflict;
  let next = fresh;
  if (legacy) {
    // Only records bind their header. Elsewhere it is a creation default and stays.
    const raw = fields ? renewLegacyHeader(parsed.rawFrontmatter, generated.rawFrontmatter, fields, desired) : parsed.rawFrontmatter;
    next = generated.frontmatter.plur1bus_type === "command_reference" ? fresh
      : (fields ? `---\n${raw}\n---\n`.replaceAll("\n", parsed.eol) : original.slice(0, original.length - parsed.body.length))
        + parsed.body.replace(block, () => generated.body);
  } else if (original !== null) {
    const header = original.slice(0, original.length - parsed.body.length);
    const eol = header.includes("\r\n") ? "\r\n" : "\n";
    const updated = header.replace(FIELD, (line, key) => {
      if (!keys.has(key)) return line;
      if ((["createdAt", "updatedAt"].includes(key) && fields[key] === undefined) || canonical(line) === canonical(desired.get(key))) {
        desired.set(key, line);
        return line;
      }
      return canonical(desired.get(key)).replaceAll("\n", eol);
    });
    next = updated + parsed.body.replace(block, () => canonical(block) === canonical(generated.body) ? block : generated.body);
  }
  const verifyRead = safeReadExistingFile(canonicalTarget);
  if (!verifyRead.ok || (bytes ? !verifyRead.bytes?.equals(bytes) : verifyRead.exists)) return conflict;
  if (legacy) keepLegacyCopy(policy, vaultPath, canonicalTarget, bytes);
  if ((legacy || next !== original) && !receipt.write(next, proof(generated.body, desired), bytes)) return conflict;
  if (fields?.plur1bus_type === "task" && identity !== fields.plur1bus_id) {
    const display = taskDisplayReceipt(policy, canonicalTarget, sha256Hex(proof(generated.body, desired)));
    const input = generatedProof(fields, fields.plur1bus_id).proof(generated.body, desired);
    if (!display.matches(input)) display.save(input);
  }
  return { ok: true, changed: next !== original };
}

/**
 * Write a generated non-Markdown artifact only if missing or matching its
 * external provenance receipt under the canonical vault path.
 *
 * @param {{vaultPath: string, targetPath: string}} paths
 * @param {string} content
 * @param {string} id
 * @param {object} policy
 * @returns {{ok: boolean, changed?: boolean, conflict?: object}}
 */
export function writeVerifiedGeneratedText({ vaultPath, targetPath }, content, id, policy) {
  const conflict = { ok: false, conflict: { type: "unverified_record", id } };
  const canonicalTarget = mutationAllowed(policy, "vault_write")
    ? canonicalVaultTarget(vaultPath, targetPath)
    : null;
  if (!canonicalTarget) return conflict;
  const receipt = generatedWriteReceipt(policy, canonicalTarget, id);
  const { reason, bytes, original } = loadOwned(canonicalTarget, receipt, id);
  if (reason) return conflict;
  const verifyRead = safeReadExistingFile(canonicalTarget);
  if (!verifyRead.ok || (bytes ? !verifyRead.bytes?.equals(bytes) : verifyRead.exists)) return conflict;
  if (content !== original && !receipt.write(content, content, bytes)) return conflict;
  return { ok: true, changed: content !== original };
}

/**
 * Write a new record or refresh its verified block and managed metadata.
 * With `options.vaultTasks` an intact task that another agent of the same vault
 * wrote under this id counts as present and stays unchanged.
 */
export function writeRecordNote(rawConfig, record, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, path: "", changed: false, applied: false, reason: "mutation_policy_denied" };
  }
  const normalized = writableRecord(record, options);
  if (normalized.type === "task" && options.taskAgentId) normalized.agentId = options.taskAgentId;
  const path = recordRelativePath(normalized);
  const paths = resolveReviewPath(rawConfig, path, options);
  const { targetPath, vaultPath } = paths;
  const fields = sanitizeFieldsForManagedMarkers(recordFrontmatter(normalized));
  const id = `record-${normalized.plur1bus_id}`;
  const attrs = { type: normalized.plur1bus_type };
  const body = options.body ? escapeManagedMarkers(options.body) : renderRecordBody(normalized, attrs);
  const generated = formatFrontmatter(fields, buildManagedBlock({
    id, version: options.version || "4.2.18",
    body,
    attrs,
  }));
  const canonicalTarget = canonicalVaultTarget(vaultPath, targetPath);
  if (!canonicalTarget) return { ok: false, path, conflict: { type: "unverified_record" }, inaccessible: true };
  if (options.createOnly) {
    let existingSt;
    try {
      existingSt = lstatSync(canonicalTarget, { throwIfNoEntry: false });
      if (existingSt) {
        return existingSt.isFile() && options.verifyExisting(canonicalTarget, record)
          ? { ok: true, path, changed: false }
          : { ok: false, path, conflict: { type: "unverified_record" } };
      }
    } catch {
      return { ok: false, path, conflict: { type: "unverified_record" }, inaccessible: true };
    }
    atomicWriteText(canonicalTarget, generated);
    options.onCreated?.(canonicalTarget, record, generated);
    return { ok: true, path, changed: true };
  }
  if (normalized.type === "task" && options.taskAgentId) {
    const existing = safeReadExistingFile(canonicalTarget);
    if (!existing.ok) return { ok: false, path, conflict: { type: "unverified_record" }, inaccessible: true };
    if (existing.exists) {
      const text = existing.bytes.toString("utf8");
      const { frontmatter } = parseFrontmatter(text);
      const id = originalRecordId(record) ?? normalized.id;
      if (frontmatter.agentId !== options.taskAgentId || (frontmatter.agent_id && frontmatter.agent_id !== options.taskAgentId)) {
        // The id of a finding about the vault names no agent. Whoever wrote it first keeps the task.
        return options.vaultTasks && (verifiedRegularTask(options.mutationPolicy, canonicalTarget, text, id)
          || (!generatedReceipt(options.mutationPolicy, canonicalTarget).exists()
            && legacyExport(text, `record-${normalized.plur1bus_id}`, { plur1bus_type: "task", plur1bus_id: normalized.plur1bus_id })))
          ? { ok: true, path, changed: false }
          : { ok: false, path, conflict: { type: "task_agent_mismatch" } };
      }
    }
  }
  // An absent source timestamp is a creation default, never a reason to rewrite.
  if (!record.createdAt && !record.created_at) fields.createdAt = undefined;
  if (!record.updatedAt && !record.updated_at) fields.updatedAt = undefined;
  // Even record types that retain legacy filenames must prove the original ID.
  const originalId = originalRecordId(record) ?? normalized.id;
  const identity = ["impact_analysis", "stale_decision", "conflict"].includes(normalized.type)
    ? JSON.stringify([originalId, normalized.target]) : originalId;
  return { path, ...writeGeneratedNote(paths, generated, id, options.mutationPolicy, fields, identity) };
}

/** Count completed writes and conflicts separately. `inaccessible` are conflicts because of a path or read failure. */
export function analysisResult(results) {
  const written = results.filter(r => r.ok && r.changed).length;
  const unchanged = results.filter(r => r.ok && !r.changed).length;
  const conflicts = results.length - written - unchanged;
  const inaccessible = results.filter(r => r.inaccessible).length;
  return { ok: conflicts === 0, count: written + unchanged, writes: { written, unchanged, conflicts }, ...(inaccessible ? { inaccessible } : {}) };
}

/** Reject competing replacements before the first record can claim a shared path. */
export function writeRecords(rawConfig, records = [], options = {}) {
  if (options.createOnly || !mutationAllowed(options.mutationPolicy, "vault_write")) {
    return records.map(record => writeRecordNote(rawConfig, record, options));
  }
  const paths = records.map(record => recordRelativePath(writableRecord(record, options)));
  const counts = new Map();
  for (const path of paths) counts.set(path, (counts.get(path) || 0) + 1);
  return records.map((record, i) => counts.get(paths[i]) > 1
    ? { ok: false, path: paths[i], conflict: { type: "duplicate_record_path" } }
    : writeRecordNote(rawConfig, record, options));
}
