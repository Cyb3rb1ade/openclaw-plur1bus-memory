import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withRegistryLock } from "../registry-lock.js";
import { resolveInside } from "../sql-safety.js";
import { replaceManagedBlock, sha256Hex, validTaskMarkers } from "./managed-blocks.js";
import { atomicWriteText, canonicalVaultTarget, resolveReviewPath } from "./safe-paths.js";
import { firstRecordText, originalRecordId, recordReferences, reviewBundleKey } from "./record-schema.js";
import { generatedReceipt, writeRecords } from "./record-writer.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

function taskPriority(priority) {
  if (priority === "high") return "priority: high";
  if (priority === "medium") return "priority: medium";
  if (priority === "low") return "priority: low";
  return "";
}

export function renderTaskSuggestion(task = {}) {
  return renderTask(task, recordReferences(task.sourceRefs, task.source_refs));
}

function renderTask(task, sources, legacy = false) {
  const due = task.due ? ` due:${task.due}` : "";
  const priority = taskPriority(task.priority);
  const value = legacy ? task.title || task.summary || task.id : firstRecordText(task.title, task.summary, originalRecordId(task));
  const title = String(value || "Review PLUR1BUS suggestion").replace(/\r?\n/g, " ");
  const bundle = legacy ? task.reviewBundleId : reviewBundleKey(task);
  return [
    `- [ ] #plur1bus/task ${title}${due}${priority ? ` ${priority}` : ""}`,
    task.project ? `  - Project: ${task.project}` : "",
    bundle ? `  - ReviewBundle: [[${bundle}]]` : "",
    sources.length ? `  - Sources: ${sources.join(", ")}` : "",
    "  - Checkbox state is not approval; apply requires PLUR1BUS review commands.",
  ].filter(Boolean).join("\n");
}

/** Shared destination of approved tasks and the generated overview. */
export const REVIEW_TASK_FILE = "tasks/task-suggestions.md";

function lstatOutcome(path) {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat ? { ok: true, exists: true, stat } : { ok: true, exists: false, stat: null };
  } catch (err) {
    return { ok: false, exists: false, stat: null, code: err?.code, err };
  }
}

function typedTargetError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function snapshot(path) {
  const info = lstatOutcome(path);
  if (!info.ok) {
    if (info.code === "ENOTDIR") throw typedTargetError("TARGET_NOT_FILE", "Task target is not a regular file");
    if (info.code === "ELOOP") throw typedTargetError("SYMLINK_BLOCKED", "Path traversal or unsafe target blocked");
    throw info.err;
  }
  if (!info.exists) return null;
  if (info.stat.isSymbolicLink()) throw typedTargetError("SYMLINK_BLOCKED", "Path traversal or unsafe target blocked");
  if (!info.stat.isFile()) throw typedTargetError("TARGET_NOT_FILE", "Task target is not a regular file");
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.code === "EISDIR" || error.code === "ENOTDIR") {
      throw typedTargetError("TARGET_NOT_FILE", "Task target is not a regular file");
    }
    if (error.code === "ELOOP") {
      throw typedTargetError("SYMLINK_BLOCKED", "Path traversal or unsafe target blocked");
    }
    throw error;
  }
}

/** Serialize the same reviewed task across different output folders. */
export function withReviewTaskLock(policy, id, write) {
  const root = resolveInside(policy.baseDbPath, ".plur1bus-authority", "task-locks");
  mkdirSync(root, { recursive: true });
  return withRegistryLock(resolveInside(root, "review-" + sha256Hex(id) + ".lock"), write);
}

/** Serialize task writers across agents and processes. Recheck after any checkpoint. */
export function withTaskFile(vaultPath, target, policy, edit) {
  const path = canonicalVaultTarget(vaultPath, target);
  if (!path) throw typedTargetError("SYMLINK_BLOCKED", "Path traversal or unsafe target blocked");
  const info = lstatOutcome(path);
  if (!info.ok) {
    if (info.code === "ENOTDIR") throw typedTargetError("TARGET_NOT_FILE", "Task target is not a regular file");
    if (info.code === "ELOOP") throw typedTargetError("SYMLINK_BLOCKED", "Path traversal or unsafe target blocked");
    throw info.err;
  }
  if (info.exists && info.stat.isSymbolicLink()) {
    throw typedTargetError("SYMLINK_BLOCKED", "Path traversal or unsafe target blocked");
  }
  if (info.exists && !info.stat.isFile()) {
    throw typedTargetError("TARGET_NOT_FILE", "Task target is not a regular file");
  }
  mkdirSync(dirname(path), { recursive: true });
  const root = resolveInside(policy.baseDbPath, ".plur1bus-authority", "task-locks");
  mkdirSync(root, { recursive: true });
  return withRegistryLock(resolveInside(root, sha256Hex(path) + ".lock"), () => {
    const original = snapshot(path);
    return edit(
      original ?? "",
      () => {
        if (canonicalVaultTarget(vaultPath, target) !== path) return false;
        try {
          return snapshot(path) === original;
        } catch {
          return false;
        }
      },
      path,
    );
  });
}

/** Update only the overview block and report partial writes and record conflicts. */
export function generateTaskSuggestions(rawConfig, tasks = [], options = {}) {
  const enabled = rawConfig.optionalIntegrations?.tasks === true || rawConfig.dashboardLayer?.tasks === true;
  if (!enabled) return { ok: true, generated: [], skipped: "tasks disabled" };
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, generated: [], count: 0, applied: false, reason: "mutation_policy_denied" };
  }
  const agentId = options.mutationPolicy.agentId;
  if (!agentId || (options.agentId && options.agentId !== agentId)
      || tasks.some(task => [task.agentId, task.agent_id].some(value => value && value !== agentId))) {
    return { ok: false, generated: [], count: 0, recordsWritten: 0, conflicts: [REVIEW_TASK_FILE], reason: "task_agent_mismatch" };
  }
  const normalized = tasks.length ? tasks : [{
    id: "task-review-dashboard",
    type: "task",
    title: "Review PLUR1BUS Living Dashboard proposals",
    status: "pending",
    priority: "medium",
    sourceRefs: [],
  }];
  const overview = render => [
    "# PLUR1BUS Task Suggestions",
    "",
    "Task checkboxes are UI only. They never approve memory mutation.",
    "",
    normalized.map(render).join("\n\n"),
    "",
  ].join("\n");
  const md = overview(renderTaskSuggestion);
  const generated = [], conflicts = [];
  const { vaultPath, targetPath } = resolveReviewPath(rawConfig, REVIEW_TASK_FILE, options);
  const jsonPath = "tasks/task-suggestions.jsonl";
  const json = normalized.map(task => JSON.stringify(task)).join("\n") + "\n";
  const id = "task-overview";
  const safeJsonSnapshot = (target) => {
    if (!target) return { ok: false, text: null };
    try {
      return { ok: true, text: snapshot(target) };
    } catch (err) {
      if (err?.code === "SYMLINK_BLOCKED" || err?.code === "TARGET_NOT_FILE") {
        return { ok: false, text: null };
      }
      throw err;
    }
  };
  try {
    return withTaskFile(vaultPath, targetPath, options.mutationPolicy, (existing, unchanged, canonicalMdPath) => {
      const target = canonicalVaultTarget(vaultPath, resolveReviewPath(rawConfig, jsonPath, options).targetPath);
      const prevJson = safeJsonSnapshot(target);
      const previous = prevJson.text;
      const digest = text => `<!-- task-jsonl sha256:${sha256Hex(text)} -->`;
      // Before 7.29.5 the overview had no marker. Only the exact pair
      // generated for these tasks proves ownership of the entire old file.
      const old = existing.replaceAll("\r\n", "\n");
      // Individual task blocks may contain exactly the same tag as a
      // legacy overview. Only inspect the surrounding text for its signature.
      const exterior = validTaskMarkers(old)
        ? old.replace(/<!-- plur1bus:managed:start [^>]* -->[\s\S]*?<!-- plur1bus:managed:end -->/g, "\n")
        : "";
      const legacy = !old.includes('<!-- plur1bus:managed:start id="task-overview" ')
        && (exterior.includes("# PLUR1BUS Task Suggestions") || exterior.includes("Task checkboxes are UI only.")
          || exterior.includes("#plur1bus/task "));
      // v7.29.3 rendered only the primary array, with duplicates intact.
      const legacyMarkdown = () => overview(task => renderTask(task, Array.isArray(task.sourceRefs) ? task.sourceRefs : [], true));
      if (legacy && (!prevJson.ok || previous !== json || old !== legacyMarkdown())) {
        return {
          ok: false, generated, count: normalized.length, recordsWritten: 0,
          conflicts: [REVIEW_TASK_FILE], reason: "legacy_task_overview_conflict",
        };
      }
      const body = md + digest(json);
      const block = replaceManagedBlock(legacy ? "" : existing, { id, attrs: { type: "task" }, body });
      if (block.conflict || /<!--\s*plur1bus:managed:/.test(md) || !validTaskMarkers(block.content) || !unchanged()) {
        conflicts.push(REVIEW_TASK_FILE);
      } else {
        // Keep the current interrupted pair while preparing its successor.
        // Individual tasks outside the verified overview can change independently.
        const pending = ["task-overview", "task-overview-next"].map(key =>
          generatedReceipt(options.mutationPolicy, JSON.stringify([key, canonicalMdPath, target])));
        const pair = text => JSON.stringify([sha256Hex(text), sha256Hex(previous)]);
        const needsProof = previous !== null && previous !== json;
        // The first slot may still hold an older whole-file receipt.
        const current = needsProof && block.previousBody !== undefined
          ? pending.find(slot => slot.matches(pair(block.previousBody)) || (slot === pending[0] && slot.matches(pair(existing)))) : null;
        const owned = !needsProof || block.previousBody?.endsWith(digest(previous)) || Boolean(current);
        const jsonUnchanged = () => {
          const check = safeJsonSnapshot(target);
          return check.ok && check.text === previous;
        };
        if (owned && block.changed && needsProof) {
          pending.find(slot => slot !== current).save(pair(body.replaceAll("\r\n", "\n")));
        }
        if (!owned || !prevJson.ok || !jsonUnchanged()) {
          conflicts.push(jsonPath);
        } else if (!unchanged()) {
          conflicts.push(REVIEW_TASK_FILE);
        } else {
          if (block.changed) atomicWriteText(canonicalMdPath, block.content);
          generated.push(REVIEW_TASK_FILE);
          if (!jsonUnchanged()) {
            conflicts.push(jsonPath);
          } else {
            if (previous !== json) atomicWriteText(target, json);
            for (const slot of pending) if (slot.exists()) slot.consume();
            generated.push(jsonPath);
          }
        }
      }
      const records = writeRecords(rawConfig, normalized.map(task =>
        ["task", "tasks"].includes(task.type || task.plur1bus_type) ? task : { ...task, type: "task" }), { ...options, agentId, taskAgentId: agentId, vaultTasks: !tasks.length });
      for (const record of records) if (!record.ok) conflicts.push(record.path);
      return {
        ok: !conflicts.length, generated, count: normalized.length, conflicts,
        recordsWritten: records.filter(r => r.ok && r.changed).length,
      };
    });
  } catch (err) {
    if (err?.code === "SYMLINK_BLOCKED" || err?.code === "TARGET_NOT_FILE") {
      conflicts.push(REVIEW_TASK_FILE);
      return { ok: false, generated, count: normalized.length, conflicts, recordsWritten: 0 };
    }
    throw err;
  }
}
