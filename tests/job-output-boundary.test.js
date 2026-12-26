import { test } from "node:test";
import assert from "node:assert/strict";
import { createFeatureCronGatewayHandler, executeFeatureCronCli } from "../lib/setup/feature-cron-plugin-runtime.js";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { BREAKER_LIMIT, createJobRegistry } from "../engine/jobs/job-registry.js";
import { createStubHost } from "../lib/host-services.js";
import { formatClassifierCronReply } from "../lib/internal-cron-reply.js";
import { REQUIRED_FEATURE_CRONS } from "../lib/feature-cron-specs.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const secret = "private content /vault/note.md";
const agentId = "main";
const extras = { future: secret, futureCount: 12345, queuePath: secret, runKey: secret, unknown: { text: secret } };
const assertClean = value => assert.doesNotMatch(JSON.stringify(value), /private content|futureCount|queuePath|"runKey"|unknown/);
const jobs = [...REQUIRED_FEATURE_CRONS.map(spec => spec.feature), "reminder-dispatch", "feedback-report", "proactive-check", "meta-reflect"];
for (const feature of jobs) test("A4 N23-2-4 N24-2-2 N25-2-5 N27-2-6 " + feature, async () => {
  const params = { agentId, feature };
  const privateJob = ["afterthought", "classify-recent"].includes(feature);
  const text = privateJob ? secret : JSON.stringify({ job: feature, processed: 1, ...extras, agents: [{ agentId, archived: 3, ...extras }] });
  const reply = { text, ...extras };
  const sent = [], logs = [];
  const handler = createFeatureCronGatewayHandler({
    runFeatureCommand: async () => reply,
    logger: { warn: value => logs.push(value) },
    sendReview: async target => { sent.push(target); return true; },
  });
  const job = { agentId, payload: { kind: "agentTurn", message: "/plur1bus internal " + feature },
    delivery: { mode: "announce", channel: "telegram", accountId: "bot", to: "42" } };
  let frame;
  await handler({ params, context: { cron: { list: () => [job] } }, respond: (...args) => { frame = args; } });
  assert.equal(frame[0], true);
  assertClean([frame, logs]);
  assert.deepEqual(sent.map(entry => entry.text), privateJob ? [secret] : []);
  for (const response of [frame[1], { reply }]) {
    let output = "";
    await executeFeatureCronCli({ ...params, callGateway: async () => response, write: chunk => { output += chunk; } });
    assertClean(output);
    if (privateJob) assert.equal(output, "NO_REPLY\n");
    else if (feature === "gc-run") assert.equal(JSON.parse(output).agents[0].archived, 3);
  }
});

test("A4 embedding-drain drops new fields at the job boundary, including log keys", async () => {
  const host = createStubHost(), logs = [];
  host.logger = { info: msg => logs.push(msg) };
  const run = createInternalJobBodies({ host, cfg: {}, neoEnabled: true, getNeoStore: () => ({
    drainEmbeddingQueue: async () => ({ processed: 2, ...extras }),
  }), formatJsonCommandResult: value => value });
  const result = await run("embedding-drain", { input: { commandCtx: { agentId } } });
  assertClean([result, logs]);
  assert.equal(result.processed, 2);
});

for (const [classified, errors, remaining] of [[2, 0, 0], [1, 1, 1], [1, 2, 0], [0, 2, 0]]) {
  test("A4 N44-1-2 N44-2-1 N44-2-8 " + [classified, errors, remaining], async () => {
    const result = { ...extras, processed: 2, classified, errors, pushMessages: remaining ? [{ text: secret }] : [] };
    if (!classified) return assert.throws(() => formatClassifierCronReply(result));
    const reply = formatClassifierCronReply(result);
    assert.equal(reply.text.includes(secret), !!remaining);
    assert.equal(reply.text.includes("⚠"), !!errors);
    let output = "";
    await executeFeatureCronCli({ agentId, feature: "classify-recent", callGateway: () => ({ reply }), write: s => { output += s; } });
    assert.equal(output, "NO_REPLY\n");
  });
}

for (const [label, target, expected] of [
  ["missing", null, false],
  ["group", { channel: "telegram", accountId: "bot", to: "-42" }, false],
  ["discord channel", { channel: "discord", to: "channel:42" }, false],
  ["discord DM", { channel: "discord", to: "user:42" }, true],
  ["failed delivery", { channel: "telegram", accountId: "bot", to: "42" }, false],
  ["model failure", { channel: "telegram", accountId: "bot", to: "42" }, false],
]) test("A4 legacy afterthought " + label, async () => {
  const calls = [], sent = [], logs = [];
  const handler = createFeatureCronGatewayHandler({
    runFeatureCommand: async () => {
      if (label === "model failure") throw new Error(secret);
      return { text: secret };
    },
    config: { channels: { discord: {} } },
    sendReview: async message => {
      if (label === "failed delivery") throw new Error("ARZTTERMIN");
      sent.push(message);
    },
    logger: { warn: line => logs.push(line) },
  });
  const job = { agentId, payload: { message: "/plur1bus internal afterthought" }, delivery: { mode: "announce", ...target } };
  await handler({ params: { agentId, feature: "afterthought" }, context: { cron: { list: () => [job] } },
    respond: (...args) => calls.push(args) });
  assertClean([calls, logs]);
  assert.doesNotMatch(JSON.stringify(logs), /ARZTTERMIN/);
  assert.equal(calls[0][0], expected);
  assert.deepEqual(sent.map(entry => entry.text), expected ? [secret] : []);
});

test("A4 preserves approved nested counters across repeated projections", async () => {
  const { jobStatus } = await import("../lib/job-output.js");
  for (const [feature, key, expected] of [
    ["gc-run", "agents", [{ agentId, memoryCount: 9, dbSizeMb: 3, physicalOverLimit: true, collectableSizeMb: 1 }]],
    ["meta-reflect", "metrics", { precision: 0.1, recall: 0.5, f1: 0.17, total: 10 }],
    ["consolidate-daily", "sharedFtsIndex", { checked: 1, present: 1, built: 0, failed: 0 }],
    ["auto-accept-stale", "errorDetails", [{ id: "m-1", error: "Error textLen=1 sha=0123456789ab" }]],
  ]) {
    const value = Array.isArray(expected) ? [{ ...expected[0], ...extras }] : { ...expected, ...extras };
    const status = jobStatus(feature, { ...extras, [key]: value });
    assert.deepEqual(status[key], expected);
    assert.deepEqual(jobStatus(feature, status), status);
    assertClean(status);
  }
});

test("A4 preserves only documented mutation gates", async () => {
  const { cronOutput } = await import("../lib/job-output.js");
  const gates = ["mode_not_apply(augment)", "dry_run", "allow_write_disabled", "vault_not_confirmed", "action_not_confirmed", "policy_missing"];
  const reply = { text: secret, policyDenied: { deniedGates: [...gates, "private", secret] } };
  assert.deepEqual(cronOutput("evening-review", reply).policyDenied.deniedGates, gates);
});

test("A4 consolidate-daily keeps graph, index and optimizer counts without new fields", async () => {
  const { jobStatus } = await import("../lib/job-output.js");
  const counters = {
    graphPrune: { before: 12, after: 9, removedMissing: 2, removedWeak: 1, skippedForeign: 1 },
    candidateIndex: { exists: true, rewritten: true, removedCap: 1, removedInjected: 2, removedStatus: 0 },
    vectorCompaction: { rewritten: true, generation: 1, orphans: 3, bytesBefore: 256, bytesAfter: 84 },
    lancedbOptimize: { ok: true, keepVersionsHours: 24, attempts: 2, fragmentsRemoved: 2, fragmentsAdded: 1,
      filesRemoved: 3, oldVersionsRemoved: 2, bytesRemoved: 10, before: { fragments: 7, smallFragments: 4, medianRows: 10, bytes: 42 },
      after: { fragments: 6 }, ftsIndex: { built: true, ms: 73 }, scalarIndexes: { created: 1, present: 1, failed: 0 } },
  };
  const raw = structuredClone(counters);
  raw.lancedbOptimize.scalarIndexes = { created: ["sessionKey"], present: ["createdAt"], failed: [] };
  for (const item of Object.values(raw)) Object.assign(item, extras);
  Object.assign(raw.lancedbOptimize.before, extras);
  const projected = jobStatus("consolidate-daily", raw);
  assert.deepEqual(projected, { job: "consolidate-daily", ...counters });
  assert.deepEqual(jobStatus("consolidate-daily", projected), projected);
});

test("A4 rejects foreign keys, incorrect types and code-like titles", async () => {
  const { jobStatus } = await import("../lib/job-output.js");
  assert.deepEqual(jobStatus("gc-run", { agents: 42, ok: 5, reason: "ARZTTERMIN" }), { job: "gc-run" });
  assert.deepEqual(jobStatus("consolidate-daily", { graphPrune: { reason: "ARZTTERMIN", agentId } }).graphPrune, {});
  assertClean(jobStatus("feedback-report", { queriesWithBadRecall: [{ query: "Termin code=unknown textLen=1 sha=0123456789ab" }] }));
  assert.equal(jobStatus("gc-run", { agents: [{ failures: 2 }] }).agents[0].failures, 2);
  const counters = { skippedInactive: 1, skippedDreams: 2, skippedChunks: 3, skippedCap: 4 };
  assert.deepEqual(jobStatus("classify-recent", counters), { job: "classify-recent", ...counters });
});

// Every code a job puts into a `reason` field. A new one belongs here and in lib/job-output.js;
// without the latter the cron output and the job log show a skip without its reason.
const EVERY_JOB = "experience-level circuit_open";
const REASONS = {
  "auto-accept-stale": "",
  "consolidate-daily": "dailyConsolidation_disabled missing_workspace_dir rate_limited lock_held timeout",
  "rem-dream": "no_llm_config acl_partition_missing acl_sink_missing candidate_read_failed too_few_memories lock_held already_processed unavailable",
  "skill-miner": "not_configured acl_partition_missing workshop_draft_queue_full run_limit shared_workspace_absent shared_user_absent " +
    "all_partitions_failed all_partitions_skipped partition_failed missing_workspace_dir rate_limited lock_held",
  "skill-benefit-backfill": "not_configured llm_unavailable",
  afterthought: "disabled missing_workspace missing_dependencies quiet_hours daily_cap no_candidate not_due expired retry_backoff governor_budget " +
    "governor_locked open_thread_overlap no_llm_text stale_session no_new_messages empty_conversation no_new_contribution delivery_uncertain not_sent error",
  "classify-recent": "criticalPush_disabled",
  "persona-evolve": "not_configured no_persona_file no_llm too_soon too_few_outcomes no_positive_trend llm_no_marker llm_none duplicate_marker append_failed error",
  "reminder-dispatch": "missing_workspace delivery_unavailable rate_limited lock_held",
  "episodes-rebuild": "neo_disabled",
  "gc-run": "gc_disabled missing_args no_policy no_agents discovery_failed report_failed timeout gc_failed",
  "embedding-drain": "neo_disabled",
  "supersession-scan": "disabled no_llm_route no_eligible_store no_store initialized complete retry_pending page_limit run_limit daily_limit " +
    "error_rate time_budget aborted vector_search_unavailable unavailable",
  "post-turn-refine": "neo_disabled",
  "emotion-refine": "no_emotion_status_column no_llm_route",
  "feedback-report": "no_workspace",
  "discover-semantic-links": "no_workspace_for_agent bound_confirmation_required mutation_policy_denied symlink_blocked",
  "proactive-check": "no_workspace missing_agent missing_workspace no_turns no_patterns corrupt_state",
  "meta-reflect": "no_workspace no_store missing_agent no_turns already_reflected no_retrieval_measurement",
};
const NESTED_REASONS = [
  ["consolidate-daily", "disabled optimize_unavailable busy no-table shutdown unknown", reason => ({ lancedbOptimize: { ok: false, reason } })],
  ["consolidate-daily", "ledger_processing_failed missing_db_api missing_neo_store timeout",
    reason => ({ partitionResults: [{ scope: "user", result: { dynamicsLedger: { processed: 0, reason } } }] })],
  ["consolidate-daily", "missing_db_api", reason => ({ partitionResults: [{ scope: "user", result: { dynamicsDecay: { errors: 0, reason } } }] })],
  ["gc-run", "discovery_failed timeout size_unavailable", reason => ({ agents: [{ agentId, ok: false, reason }] })],
  ["skill-benefit-backfill", "empty_reply persist_failed llm_failed not_found", reason => ({ items: [{ id: "p-1", ok: false, reason }] })],
  ["supersession-scan", "complete daily_limit error_rate time_budget", reason => ({ backfill: { checked: 0, reason } })],
  ["discover-semantic-links", "error", reason => ({ lens: { written: false, reason } })],
];
const codesOf = list => list.split(" ").filter(Boolean);

test("every reason code of a job reaches its status output", async () => {
  const { jobStatus } = await import("../lib/job-output.js");
  assert.deepEqual(jobs.filter(job => !(job in REASONS)), [], "every feature job is listed");
  const lost = [];
  for (const [job, codes] of Object.entries(REASONS)) {
    for (const reason of [...codesOf(EVERY_JOB), ...codesOf(codes)]) {
      if (jobStatus(job, { skipped: true, reason }).reason !== reason) lost.push(`${job}: ${reason}`);
    }
  }
  for (const [job, codes, wrap] of NESTED_REASONS) {
    for (const reason of codesOf(codes)) {
      const result = wrap(reason);
      try {
        assert.deepEqual(jobStatus(job, result), { job, ...result });
      } catch {
        lost.push(`${job} (${Object.keys(result)[0]}): ${reason}`);
      }
    }
  }
  assert.deepEqual(lost, []);
  assert.equal("reason" in jobStatus("rem-dream", { skipped: true, reason: secret }), false, "free text stays out");
});

test("the cron output names the breaker as the reason for a skipped run", async () => {
  const { cronOutput } = await import("../lib/job-output.js");
  const registry = createJobRegistry({ host: createStubHost(), jobsRoot: makeTempDir("job-output-breaker-") });
  registry.bind("rem-dream", async () => ({ text: "done" }));
  for (let i = 0; i < BREAKER_LIMIT; i += 1) assert.equal((await registry.run("rem-dream", agentId)).outcome, "completed");
  const { output } = await registry.run("rem-dream", agentId);
  assert.deepEqual(JSON.parse(cronOutput("rem-dream", output).text), { job: "rem-dream", skipped: true, reason: "circuit_open" });
});
