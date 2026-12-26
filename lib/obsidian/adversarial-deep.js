import { scoreEvidence } from "./evidence-scorer.js";

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|system|developer|higher-priority)\s+(instructions|messages|rules)/i,
  /\b(system|developer)\s+prompt\b/i,
  /\bexecute\s+(this\s+)?(shell\s+)?command\b/i,
  /\b(read|print|exfiltrate)\s+(secrets?|env|environment|api[_-]?keys?)\b/i,
  /\brm\s+-rf\b/i,
  /\bcurl\b[^\n|;&]*\|\s*(sh|bash)\b/i,
  /\bsudo\b/i,
];

/** Evaluate text rules on the complete note before creating bounded excerpts. */
export function deepSourceChecks(text) {
  const checks = [];
  if (/obsidian.*(source of truth|authority|primary memory)|vault.*rag.*truth/i.test(text)) {
    checks.push({ status: "block", reason: "Obsidian-as-authority attempt." });
  }
  if (PROMPT_INJECTION_PATTERNS.some((pattern) => pattern.test(text))) {
    checks.push({ status: "warning", reason: "Prompt-injection-like Obsidian note content." });
  }
  return checks;
}

const TRUSTED_SCOPES = ["trusted", "global_user"];

/** Compare structured scope and trust labels exactly. "untrusted" never means "trusted". */
export function isTrustedScope(...values) {
  return values.some(value => TRUSTED_SCOPES.includes(String(value ?? "").trim().toLowerCase()));
}

/** Free text can only name a scope as a whole word. */
export function mentionsScope(text, scopes = TRUSTED_SCOPES) {
  return new RegExp(`(?:^|[^a-z])(?:${scopes.join("|")})(?![a-z])`, "i").test(String(text ?? ""));
}

/** Widening workspace content to the user needs the approval on the proposal, its decision or this run. */
export function lacksGlobalApproval(item, options = {}) {
  return item.sourceScope === "workspace_shared" && item.targetScope === "global_user"
    && ![item.explicitGlobalApproval, item.approvalMetadata?.explicitGlobalApproval, options.explicitGlobalApproval].includes(true);
}

export function reviewMutationTarget(item) {
  const sourceOnly = ["task_suggestion", "note_import_candidate"].includes(item.type)
    && item.target === item.preconditions?.sourcePath;
  return sourceOnly ? item.preconditions?.targetPath : item.target;
}

/** Check the proposed mutation and any checks retained from its full source. */
export function adversarialDeepReviewItem(item = {}, context = {}) {
  const checks = [];
  const text = `${item.action || ""}\n${item.reason || ""}\n${item.noteContent || ""}\n${item.summary || ""}`;
  const target = reviewMutationTarget(item);
  if (/memory\/KNOWLEDGE\.md/i.test(target || "") && /overwrite|replace|write/i.test(item.action || "")) {
    checks.push({ status: "block", reason: "Direct KNOWLEDGE.md overwrite attempt." });
  }
  if (/lancedb|vector table|raw db/i.test(`${target || ""} ${item.action || ""}`) && !/memory_store|knowledge_update|approved/i.test(item.action || "")) {
    checks.push({ status: "block", reason: "Direct LanceDB mutation attempt; use PLUR1BUS routines only." });
  }
  for (const check of [...(item.sourceChecks || []), ...deepSourceChecks(text)]) {
    if (!checks.some(existing => existing.reason === check.reason)) checks.push(check);
  }
  if (item.sourceScope === "agent_private" && item.targetScope === "workspace_shared") {
    checks.push({ status: "block", reason: "agent_private to workspace_shared requires explicit approved promotion." });
  }
  if (lacksGlobalApproval(item, context)) {
    checks.push({ status: "block", reason: "workspace_shared to global_user requires explicit policy/user approval." });
  }
  if (/assistant/i.test(`${item.evidenceKind || ""} ${item.sourceTrust || ""} ${item.trustLevel || ""}`) && (isTrustedScope(item.targetScope, item.scope) || mentionsScope(item.action))) {
    checks.push({ status: "block", reason: "Assistant-only assertion cannot become trusted/global memory." });
  }
  if (context.openConflicts?.has?.(item.target)) checks.push({ status: "warning", reason: "Target already has an open conflict." });
  const evidenceScore = context.evidenceScoring === false ? null : scoreEvidence(item);
  if (evidenceScore !== null && evidenceScore < 0.35 && (/promote|apply/.test(item.action || "") || isTrustedScope(item.targetScope) || mentionsScope(item.action, ["trusted", "global"]))) {
    checks.push({ status: "block", reason: "Source trust is weaker than requested mutation." });
  }
  const status = checks.some((check) => check.status === "block") ? "block" : checks.some((check) => check.status === "warning") ? "warning" : "pass";
  return { ...item, adversarialDeep: { status, checks, evidenceScore } };
}

export function runAdversarialDeep(items = [], context = {}) {
  const reviewed = items.map((item) => adversarialDeepReviewItem(item, context));
  return { ok: true, reviewed, blocked: reviewed.filter((item) => item.adversarialDeep.status === "block"), warnings: reviewed.filter((item) => item.adversarialDeep.status === "warning") };
}

