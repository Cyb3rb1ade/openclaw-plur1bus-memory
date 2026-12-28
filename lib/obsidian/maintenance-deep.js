import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";

import { basename, resolve } from "node:path";
import { parseFrontmatter } from "./frontmatter.js";
import { findArchiveCandidates } from "./archive-rotation.js";
import { findUnresolvedGeneratedLinks } from "./link-hygiene.js";
import { anonymousSourceId, usableRecordId, REQUIRED_RECORD_FIELDS, missingRecordField, findMissingRecordProperties } from "./property-normalizer.js";
import { buildRecordIndex, commonRecordAgentId, recordAgentId, unreadableCount, DEEP_ANALYSIS_RECORD_COLLECTIONS } from "./record-index.js";
import { recordTimeMs, normalizeNowMs, normalizeRecord, recordRelativePath, writableRecord } from "./record-schema.js";
import { adoptLegacyTask, analysisResult, generatedReceipt, verifiedRegularTask, writeRecords } from "./record-writer.js";
import { canonicalVaultDir, resolveReviewPath } from "./safe-paths.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

import { sha256Hex } from "./managed-blocks.js";
import { appendDestructiveOpLog, resolveInside } from "../sql-safety.js";

// Bind the exact bytes to the original task path and physical source. A vault
// marker or a filename alone cannot authorize deletion, including legacy files.
function taskProof(policy, vaultPath) {
  const input = (record, content) => JSON.stringify([record.id, record.target, content]);
  return {
    createOnly: true,
    onCreated(path, record, text) {
      generatedReceipt(policy, path).save(input(record, text));
    },
    verifyExisting(path, record, anyAgent = false) {
      let bytes;
      try {
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (!st || !st.isFile()) return false;
        const adopted = adoptLegacyTask(policy, vaultPath, path, record.target);
        if (adopted !== null) generatedReceipt(policy, path).save(input(record, adopted));
        bytes = readFileSync(path);
      } catch {
        return false;
      }
      const text = bytes.toString("utf8");
      const { frontmatter } = parseFrontmatter(text);
      return (anyAgent || (frontmatter.agentId === policy.agentId && (!frontmatter.agent_id || frontmatter.agent_id === policy.agentId)))
        && bytes.equals(Buffer.from(text)) && generatedReceipt(policy, path).matches(input(record, text));
    },
  };
}

/**
 * Every task a source can own for one field. A slug can shorten or normalize
 * several IDs to the same name, so callers must handle collisions.
 * @returns {{name: string, task: object, current: boolean}[]}
 */
export function missingFieldTasks(source, field, options = {}) {
  const sourceId = [source.plur1bus_id, source.id].find(usableRecordId);
  const suffixes = new Set([...(sourceId === undefined ? [] : [String(sourceId)]), anonymousSourceId(source.path)]);
  return [...suffixes].flatMap(suffix => {
    const task = { type: "task", id: `missing-${field}-${suffix}`, target: source.path };
    const current = recordRelativePath(writableRecord(task, options));
    // Old tasks can retain a lossy name.
    return [...new Set([current, recordRelativePath(normalizeRecord(task, options))])]
      .map(path => ({ name: basename(path), task, current: path === current }));
  });
}

function cleanupResolvedFindings(rawConfig, index, policy, proof, missing, options = {}) {
  const { vaultPath, reviewPath } = resolveReviewPath(rawConfig, ".", options);
  const tasksDir = canonicalVaultDir(vaultPath, resolve(reviewPath, "records", "tasks"));
  const cleanup = { removed: 0, retained: 0, errors: 0 };
  if (!tasksDir) return cleanup;
  let entries;
  try {
    entries = readdirSync(tasksDir, { withFileTypes: true });
  } catch {
    index.unreadable?.add("records/tasks/");
    return cleanup;
  }
  const files = entries
    .filter(entry => entry.isFile() && /^missing-[^-]+-.+\.md$/.test(entry.name))
    .filter(entry => {
      try {
        const path = resolveInside(tasksDir, entry.name);
        return !verifiedRegularTask(policy, path, readFileSync(path, "utf8"));
      } catch {
        return true;
      }
    });
  const names = new Set(files.map(entry => entry.name));
  const fields = REQUIRED_RECORD_FIELDS.filter(field => files.some(entry => entry.name.startsWith(`missing-${field}-`)));
  if (!fields.length) return { ...cleanup, retained: files.length };
  const matches = new Map();
  const outstanding = new Map(missing.map(item => [JSON.stringify([item.id, item.target]), item]));
  // Match as the writer does, but verify the receipt with the full logical ID.
  for (const source of index.physical) {
    const sourceId = [source.plur1bus_id, source.id].find(usableRecordId);
    if (sourceId === undefined) continue;
    for (const field of fields) {
      for (const { name, task, current } of missingFieldTasks(source, field, options)) {
        if (!names.has(name)) continue;
        if (!matches.has(name)) matches.set(name, []);
        matches.get(name).push({ field, sourceId, source, task, current });
      }
    }
  }
  for (const entry of files) {
    const path = resolveInside(tasksDir, entry.name);
    const candidates = matches.get(entry.name) || [];
    // Never choose among ambiguous old shortened names. A current name
    // must also pass the full receipt check below.
    const possible = candidates.length > 1 ? candidates.filter(item => item.current) : candidates;
    const match = possible.length === 1 ? possible[0] : null;
    if (!match || index.sources.get(match.sourceId)?.length !== 1) {
      cleanup.retained++;
      continue;
    }
    const { field, source, task } = match;
    try {
      if (!proof.verifyExisting(path, task)) {
        cleanup.retained++;
        continue;
      }
      const pending = outstanding.get(JSON.stringify([`missing-${field}-${match.sourceId}`, source.path]));
      if (pending) {
        // A verified path-based task still covers the same field after
        // the source acquires an ID. Reuse its original receipt and name.
        if (match.current && task.id === `missing-${field}-${anonymousSourceId(source.path)}`) pending.id = task.id;
        cleanup.retained++;
        continue;
      }
      if (missingRecordField(source, field)) {
        cleanup.retained++;
        continue;
      }
      if (!appendDestructiveOpLog(policy.baseDbPath, {
        event: "obsidian.maintenance.cleanup", timestamp: Date.now(), agentId: policy.agentId, taskId: sha256Hex(task.id),
      }) || !proof.verifyExisting(path, task)) {
        cleanup.errors++;
        continue;
      }
      // Consume first. If deletion fails, a later run must keep the file.
      generatedReceipt(policy, path).consume();
      unlinkSync(path);
      cleanup.removed++;
    } catch {
      cleanup.errors++;
    }
  }
  return cleanup;
}

/** Check physical sources separately from normalized live data and report write failures. */
export function runMaintenanceDeep(rawConfig, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, findings: [], count: 0, cleanedUp: 0, applied: false, reason: "mutation_policy_denied" };
  }
  const index = options.recordIndex || buildRecordIndex(rawConfig, {
    ...options,
    collections: options.collections || DEEP_ANALYSIS_RECORD_COLLECTIONS,
    deepReviewInput: options.deepReviewInput ?? true,
  });
  const findings = [];
  const days = Number(options.staleDecisionAfterDays ?? rawConfig.deepMaintenance?.staleDecisionAfterDays ?? 45);
  const byPath = new Map(index.physical.map(record => [record.path, record]));
  for (const [id, paths] of index.sources) {
    if (paths.length > 1) findings.push({
      agentId: commonRecordAgentId(paths.map(path => byPath.get(path)), options.agentId),
      type: "conflict", id: `duplicate-record-${id}`, status: "pending", risk: "medium", target: id, reason: "Duplicate record ID.", sourceRefs: paths });
  }
  const nowMs = normalizeNowMs(options.now);
  for (const record of index.identified) {
    const id = record.plur1bus_id || record.id;
    if (id && record.status === "pending" && nowMs - recordTimeMs(record.createdAt, record.created_at) > days * 86400000) {
      findings.push({ agentId: recordAgentId(record, options.agentId), type: "stale_decision", id: `stale-pending-${id}`, status: "pending", risk: "medium", target: id, reason: `Pending approval is older than ${days} days.`, sourceRefs: [record.path].filter(Boolean) });
    }
  }
  findings.push(...findArchiveCandidates(rawConfig, { ...options, unreadable: index.unreadable }).map((item) => ({ ...item, type: "task", id: `archive-${item.path.replace(/[^\w.-]+/g, "-")}`, status: "pending", risk: "low", summary: `Archive generated file ${item.path}` })));
  findings.push(...findUnresolvedGeneratedLinks(rawConfig, { ...options, recordIndex: index }).map(item => ({ ...item, type: "task", summary: item.reason })));
  const missing = findMissingRecordProperties(index.physical);
  for (const item of [...findings, ...missing]) {
    if (item.type === "task") item.agentId = options.mutationPolicy.agentId;
    item.summary ??= item.reason;
    if (!item.sourceRefs?.length) item.sourceRefs = [item.target || item.path].filter(Boolean);
  }
  const proof = taskProof(options.mutationPolicy, resolveReviewPath(rawConfig, ".", options).vaultPath);
  const cleanup = cleanupResolvedFindings(rawConfig, index, options.mutationPolicy, proof, missing, options);
  const result = analysisResult([
    ...writeRecords(rawConfig, findings, { ...options, taskAgentId: options.mutationPolicy.agentId, vaultTasks: true }),
    // Another agent of the vault may have reported the same gap. Only its own cleanup removes that task.
    ...writeRecords(rawConfig, missing, { ...options, ...proof, verifyExisting: (path, record) => proof.verifyExisting(path, record, true) }),
  ]);
  findings.push(...missing);
  for (const item of findings) item.severity ??= item.risk === "low" ? "info" : "warning";
  return { ...result, ok: result.ok && !cleanup.errors, findings, cleanedUp: cleanup.removed, cleanup, ...unreadableCount(index.unreadable) };
}
