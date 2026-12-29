import { describeText } from "./log-redact.js";

// The same projection runs before formatting and at the RPC boundary.
// A newly added producer field is private until it has an output type here.
const fields = {
  "auto-accept-stale": "scanned pending expired autoAccepted cutoffMs errorDetails",
  "embedding-drain": "processed pending deferred parseErrors stoppedEarly vectorSpaceHold unchanged",
  "post-turn-refine": "processed dropped remaining deadlineHit locked",
  "emotion-refine": "refined finalized poisoned unwritable deferred pending pendingLowerBound scanned deadlineHit ms",
  "supersession-scan": "checked failures invalidReasons salvaged skippedTables classes ms backfill",
  "persona-evolve": "evolved markerLen action replacedIndex outcomes positive negative needed nextEligibleAt",
  "reminder-dispatch": "timestamp agentId dispatched planned details deliveryMode remainingMs",
  "proactive-check": "nudgesGenerated patternsFound",
  "episodes-rebuild": "days candidates rebuilt cardsReplaced cardsAppended skippedNoTurns byWindow",
  "discover-semantic-links": "processed unchanged mirrorErrors blocked deferred deadlineHit lens",
  "gc-run": "processed totalArchived totalSkipped agents reportWritten timeoutMs",
  "meta-reflect": "session classification metrics gapCount",
  "feedback-report": "agentId generatedAt timeRange totalEntries positiveCount negativeCount neutralCount topPositive topNegative queriesWithBadRecall averageScoreComponents",
  "skill-benefit-backfill": "scanned processed updated generated filled unchanged attempted missing items limit",
  "skill-miner": "timestamp agent partialFailure failedPartitions scanned proposalsCreated skippedLowEvidence skippedLowConfidence extractionFailures llmCalls extractionBudgetExhausted skippedKnownCluster autoApplied autoApplyFailed autoApplySkippedReview skippedDuplicate pushMessages aclBindings partitions",
  "rem-dream": "partitions runKeyHash weekOf memoriesProcessed patternsFound clustersFound new stronger weaker disappeared durationMs narrativeWritten narrativeLen dreamMemoryId",
  "consolidate-daily": "partitionResults compacted deleted merged graphPrune hookStorePrune candidateIndex vectorCompaction lancedbOptimize sharedFtsIndex reviewExpiry",
  "classify-recent": "processed classified pushed scanned skippedInactive skippedDreams skippedChunks skippedCap",
  afterthought: "sent topicLen textLen",
};
const mutationGates = new Set(["policy_missing", "mode_not_apply(augment)", "dry_run",
  "allow_write_disabled", "vault_not_confirmed", "action_not_confirmed"]);
const common = "ok skipped failed reason error errors errorCode dryRun";
const arrays = new Set(("errorDetails details agents topPositive topNegative queriesWithBadRecall items failedPartitions " +
  "pushMessages partitions partitionResults").split(" "));
const flags = new Set(("ok dryRun pendingLowerBound partialFailure deadlineHit stoppedEarly vectorSpaceHold locked evolved " +
  "reportWritten extractionBudgetExhausted narrativeWritten sent physicalOverLimit deliveryOk exists rewritten " +
  "unsupported dbAvailable written complete").split(" "));
const compactionCounts = "compacted deleted merged plannedDeleted plannedMerged candidates clusters executed proposals proposalsPersisted errors";
const scores = "semantic lexical recency importance emotional";
const reasons = new Set((
  "workshop_draft_queue_full shared_user_absent shared_workspace_absent all_partitions_failed all_partitions_skipped " +
  "acl_partition_missing acl_sink_missing already_processed before-miner candidate_read_failed confirm_required " +
  "corrupt_state criticalPush_disabled dailyConsolidation_disabled delivery_unavailable disabled discovery_failed " +
  "error experience-level gc_disabled ledger_processing_failed lock_held missing_agent missing_args missing_db_api " +
  "missing_neo_store missing_workspace missing_workspace_dir neo_disabled no_agents no_emotion_status_column " +
  "no_llm_config no_llm_route no_patterns no_policy no_store no_turns no_workspace no_workspace_for_agent " +
  "not_attempted not_configured not_found optimize_unavailable persist_failed rate_limited report_failed timeout " +
  "too_few_memories no_retrieval_measurement already_reflected partition_failed empty_reply llm_failed " +
  "quiet_hours daily_cap no_candidate open_thread_overlap governor_budget no_llm_text governor_locked " +
  "no_persona_file no_llm too_soon too_few_outcomes no_positive_trend llm_no_marker llm_none duplicate_marker " +
  "append_failed shutdown no-table unknown complete initialized retry_pending page_limit run_limit daily_limit " +
  "aborted vector_search_unavailable unavailable delivery_uncertain not_sent stale_session no_new_contribution " +
  "no_session no_messages no_conversation too_recent no_activity disabled_by_config no_data no_entries no_rows " +
  "not_enabled invalid_config workspace_disabled no_workspace_dir not_due already_running dry_run " +
  "circuit_open no_eligible_store error_rate time_budget gc_failed size_unavailable llm_unavailable busy " +
  "bound_confirmation_required mutation_policy_denied symlink_blocked " +
  "missing_dependencies retry_backoff expired no_new_messages empty_conversation"
).split(" "));
const childFields = new Map(Object.entries({
  timeRange: "from to",
  hookStorePrune: "workspace before after removedAge removedHard removedInjected removedDup archived error",
  sharedFtsIndex: "checked present built failed error",
  reviewExpiry: "expired errors error",
  averageScoreComponents: "positive negative neutral",
  positive: scores, negative: scores, neutral: scores,
  failures: "timeout provider invalid",
  invalidReasons: "shape relation duplicate_key not_json not_json_incomplete_fields not_json_malformed_fields not_json_multiple_objects not_json_no_object",
  salvaged: "extracted reason",
  classes: "ERSETZT ERGÄNZT WIDERSPRICHT WIEDERHOLT UNABHÄNGIG",
  backfill: "checked failed failures invalidReasons salvaged skippedTables classes ms reason",
  lens: "written complete reason errors deferred entries communities nodes links processed unchanged blocked",
  result: "timestamp agent dryRun skipped reason remainingMs timeoutMs dbAvailable expiredDeleted dynamicsLedger dynamicsDecay compaction conflictResolution",
  dynamicsLedger: "processed failed watermark reason",
  dynamicsDecay: "decayed errors processed scanned failed skipped reason",
  compaction: compactionCounts + " partitionResults",
  compactionPartitions: "aclPartition result",
  compactionResult: compactionCounts,
  conflictResolution: "resolved uncertain errors skipped failed",
  graphPrune: "before after removedMissing removedWeak skippedForeign error",
  candidateIndex: "exists dryRun before after removedStatus removedInjected removedCap rewritten error",
  vectorCompaction: "before after orphans bytesBefore bytesAfter generation rewritten error",
  lancedbOptimize: "ok skipped reason error ms keepVersionsHours fragmentsRemoved fragmentsAdded filesRemoved oldVersionsRemoved bytesRemoved before after attempts ftsIndex scalarIndexes",
  before: "fragments smallFragments medianRows bytes",
  after: "fragments smallFragments medianRows bytes",
  ftsIndex: "present built failed ms error",
  scalarIndexes: "created present failed unsupported error",
  details: "id textLen remindAt deliveryOk",
  items: "id ok dryRun reason",
  errorDetails: "id error",
  aclPartition: "agentId scope",
  aclBindings: "agentId scope",
  pushMessages: "proposalId category confidence evidenceCount",
  queriesWithBadRecall: "query memoryId timestamp",
  topPositive: "memoryId count",
  topNegative: "memoryId count",
  metrics: "precision recall f1 total positive negative neutral",
  partitions: "scope skipped failed reason count patternsFound runKeyHash",
  partitionResults: "scope failed result",
  agents: "agentId ok failures archived skipped candidates reason error rows sizeBytes bytes dbSizeMb memoryCount physicalOverLimit collectableSizeMb",
}).map(([key, keys]) => [key, new Set(keys.split(" "))]));
const identifiers = new Set(["id", "agent", "agentId", "memoryId", "dreamMemoryId", "proposalId"]);
const codes = {
  reason: reasons,
  scope: new Set(["agent", "workspace", "user", "agent-private", "shared-user", "shared-workspace"]),
  deliveryMode: new Set(["host_callback", "webhook", "pending_only"]),
  action: new Set(["ADD", "REPLACE", "NONE", "add", "replace", "none"]),
  classification: new Set(["balanced", "under_recall", "over_recall", "total_miss"]),
  category: new Set(["workflow", "preference", "procedure", "tool", "system", "knowledge", "other"]),
  errorCode: new Set(["REM_CANDIDATE_READ_FAILED", "timeout", "error", "lock_held", "candidate_read_failed", "persist_failed", "report_failed"]),
};
codes.failedPartitions = codes.scope;
const schemas = new Map(Object.entries(fields).map(([job, names]) => [job, new Set((common + " " + names).split(" "))]));

function project(value, key, depth, parent, element = false) {
  if (depth > 12) return undefined;
  if (parent === "meta-reflect" && key === "gapCount" && value === null) return null;
  if (parent === "dynamicsLedger" && ["processed", "watermark"].includes(key) && value === null) return null;
  if (!element && (arrays.has(key) || (key === "errors" && Array.isArray(value)))) {
    if (!Array.isArray(value)) return undefined;
    return value.map(item => project(item, key, depth + 1, parent, true)).filter(item => item !== undefined);
  }
  if (key === "reason" && parent === "salvaged") return Number.isFinite(value) ? value : undefined;
  if (flags.has(key) || parent === "ftsIndex" && ["present", "built", "failed"].includes(key)) {
    return typeof value === "boolean" ? value : undefined;
  }
  if (key === "skipped" || key === "failed" || key === "unchanged" || key === "blocked") {
    if (typeof value === "boolean") return value;
  }
  if (typeof value === "string") {
    if (identifiers.has(key) && /^[a-z0-9_-]{1,128}$/i.test(value)) return value;
    if (codes[key]?.has(value)) return value;
    if (["workspace", "runKeyHash"].includes(key) && /^[a-f0-9]{12}$/.test(value)) return value;
    if (["timestamp", "weekOf"].includes(key) && /^[0-9T:W.Z+-]{1,32}$/.test(value)) return value;
    if (key === "session" && /^(?:sessionKeyHash=[a-f0-9]{12}|agent=[a-z0-9_-]+ channel=[a-z0-9_-]+ kind=[a-z-]+ peer=[a-f0-9]{12})$/i.test(value)) return value;
    if (["reason", "error", "query", "errors"].includes(key)) {
      if (/^textLen=\d+ sha=[a-f0-9]{12}$/.test(value)) return value;
      if (key !== "query" && /^(?:Error|TimeoutError|TypeError|RangeError|AbortError) (?:code=E[A-Z_]+ )?textLen=\d+ sha=[a-f0-9]{12}$/.test(value)) return value;
      if (key === "reason") return undefined;
      return describeText(value);
    }
    return undefined;
  }
  const object = childFields.has(key) && !(
    (["before", "after"].includes(key) && parent !== "lancedbOptimize")
    || (["positive", "negative", "neutral"].includes(key) && parent !== "averageScoreComponents")
    || (key === "failures" && parent === "agents")
  );
  if (object) {
    if (value === null && !element) return null;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    if (key === "scalarIndexes") {
      value = { ...value };
      for (const field of ["created", "present", "failed"]) {
        if (Array.isArray(value[field])) value[field] = value[field].length;
      }
    }
    const schema = parent === "compaction" && key === "partitionResults" ? "compactionPartitions"
      : parent === "compactionPartitions" && key === "result" ? "compactionResult" : key;
    return select(value, childFields.get(schema), depth + 1, schema);
  }
  if (identifiers.has(key) || codes[key] || ["workspace", "runKeyHash", "session", "query", "error", "weekOf"].includes(key)) return undefined;
  if (typeof value === "bigint") value = Number(value);
  return Number.isFinite(value) ? value : undefined;
}

function select(result, allowed, depth, parent) {
  const status = {};
  for (const key of Object.keys(result ?? {})) {
    if (!allowed.has(key)) continue;
    const value = project(result[key], key, depth, parent);
    if (value !== undefined) status[key] = value;
  }
  return status;
}

/** Return only public status fields for the requested job, ignoring producer-supplied job names. */
export function jobStatus(job, result) {
  const schema = schemas.get(job);
  if (!schema) throw new Error("Unknown internal job");
  return { job, ...select(result, schema, 0, job) };
}

/** Messages for these features are consumed privately by the gateway. */
export function privateCron(job) {
  return ["morning-review", "evening-review", "classify-recent", "afterthought"].includes(job);
}

/** Reduce a command reply to the fields the cron consumer is allowed to see. */
export function cronOutput(job, reply) {
  const output = { text: "NO_REPLY" };
  if (reply.policyDenied) {
    const gates = reply.policyDenied.deniedGates;
    output.policyDenied = { reason: "mutation_policy_denied", deniedGates: Array.isArray(gates)
      ? gates.filter(gate => mutationGates.has(gate)) : [] };
  }
  if (job === "morning-review" || job === "evening-review") {
    if (reply.reviewRun) output.reviewRun = { ok: reply.reviewRun.ok === true,
      ...(typeof reply.reviewRun.code === "string" && /^[a-z_]{1,64}$/.test(reply.reviewRun.code) ? { code: reply.reviewRun.code } : {}) };
  }
  if (privateCron(job) || output.policyDenied || reply.text === "NO_REPLY") return output;
  if (reply.text === "done") return { text: "done" };
  let result;
  try {
    result = JSON.parse(reply.text);
  } catch {
    return output;
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) return output;
  return { text: JSON.stringify(jobStatus(job, result), null, 2) };
}
