/**
 * tests/log-error-messages-callsites.test.js — call-site guards for the log redaction (PR #236 review).
 *
 * Each test fails when one redaction call is reverted at its call site: the helper tests in
 * log-error-messages.test.js and log-no-content-jobs.test.js prove the helpers, these prove the
 * callers still use them.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ChainedRerankerProvider } from "../lib/providers/reranker-chained.js";
import { ContradictionDetector } from "../lib/contradiction-detector.js";
import { normalizeCapturedValidityWindow } from "../lib/valid-time.js";
import { describeText, summarizeJobResultForLog } from "../lib/log-redact.js";
import { describeErrorForLog } from "../lib/safe-logging.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const T = { timeout: 20_000 };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

function captureLogger() {
  const calls = [];
  const rec = (level) => (...args) => {
    calls.push({ level, text: args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") });
  };
  return { calls, logger: { info: rec("info"), warn: rec("warn"), error: rec("error"), debug: rec("debug") } };
}
const dump = (calls) => calls.map((c) => `${c.level}: ${c.text}`).join("\n");

describe("ChainedRerankerProvider logs the primary failure without its message", () => {
  const MARK = "zzchainedrerankzz";
  const failing = { id: "primary", async rerank() { throw new Error(`cohere said ${MARK} sk-live-abcdefgh12345678`); } };

  it("with a fallback", T, async () => {
    const { calls, logger } = captureLogger();
    const fallback = { id: "fb", async rerank() { return [{ index: 0, score: 1 }]; } };
    const out = await new ChainedRerankerProvider(failing, fallback, logger).rerank("q", ["d"], 1, {});
    assert.equal(out.length, 1);
    const all = dump(calls);
    assert.match(all, /reranker primary \(primary\) failed: Error textLen=\d+ sha=[0-9a-f]{12}\. Trying fallback/);
    assert.ok(!all.includes(MARK), all);
  });

  it("without a fallback", T, async () => {
    const { calls, logger } = captureLogger();
    const out = await new ChainedRerankerProvider(failing, null, logger).rerank("q", ["d"], 1, {});
    assert.deepEqual(out, []);
    const all = dump(calls);
    assert.match(all, /reranker primary \(primary\) failed: Error textLen=\d+ sha=[0-9a-f]{12}\. No fallback/);
    assert.ok(!all.includes(MARK), all);
  });
});

describe("job bodies log through the summarizer", () => {
  const src = read("engine/jobs/internal-job-bodies.js");
  const jobs = [
    "consolidate-daily", "classify-recent", "auto-accept-stale", "rem-dream", "skill-miner",
    "episodes-rebuild", "gc-run", "embedding-drain", "feedback-report", "meta-reflect",
  ];
  for (const job of jobs) {
    it(`${job} result log goes through summarizeJobResultForLog`, T, () => {
      const lines = src.split("\n").filter((l) => l.includes(`plur1bus internal ${job}[`) && l.includes("logger.info"));
      assert.ok(lines.length >= 1, `no result log line found for ${job}`);
      for (const line of lines) {
        assert.match(line, /JSON\.stringify\(summarizeJobResultForLog\(/, `${job}: raw result in log line: ${line.trim()}`);
      }
    });
  }
});

describe("fixed reasons stay readable at call sites", () => {
  it("ContradictionDetector missing-fields warning", T, async () => {
    const { calls, logger } = captureLogger();
    const dir = makeTempDir("contradiction-callsite-");
    try {
      const detector = new ContradictionDetector({ logger, workspaceDir: dir });
      await detector.persistContradiction({ targetMemoryId: "m-1" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const all = dump(calls);
    assert.match(all, /persistContradiction\] failed: missing required fields/);
    assert.ok(!/textLen=/.test(all), `fixed reason must not be hashed:\n${all}`);
  });

  it("valid-time inverted window debug line", T, () => {
    const { calls, logger } = captureLogger();
    normalizeCapturedValidityWindow({ validFrom: 2_000_000, validUntil: 1_000_000 }, { logger });
    const all = dump(calls);
    assert.match(all, /inverted or empty validity window/);
    assert.ok(!/textLen=/.test(all), all);
  });

  it("describeErrorForLog keeps a string reason readable", T, () => {
    assert.equal(describeErrorForLog("cold-start host call failed"), "cold-start host call failed");
  });

  // Fixed, content-free messages are passed as strings; `new Error("...")` would be hashed (textLen/sha).
  const sites = [
    ["lib/llm-router.js", /safe(?:Warn|Debug)\([^;]*?new Error\("cold-start/s],
    ["lib/contradiction-detector.js", /safe(?:Warn|Debug)\([^;]*?new Error\("missing required fields/s],
    ["lib/valid-time.js", /safe(?:Warn|Debug)\([^;]*?new Error\("inverted/s],
    ["lib/shared-memory-pool.js", /safe(?:Warn|Debug)\([^;]*?new Error\(/s],
    ["engine/identity/principal.js", /safe(?:Warn|Debug)\([^;]*?new Error\("proved principal/s],
  ];
  for (const [file, re] of sites) {
    it(`${file} passes fixed reasons as strings`, T, () => {
      assert.doesNotMatch(read(file), re);
    });
  }
});

describe("edited log lines no longer carry paths or note content", () => {
  const cases = [
    ["engine/store/memory-db.js", "migration error for column", /\$\{this\.dbPath\}/, /db=\$\{shortHash\(this\.dbPath\)\}/],
    ["lib/neo-arch.js", "verwaistes Write-Lock", /\$\{lockPath\}/, /lock=\$\{shortHash\(lockPath\)\}/],
    ["lib/recall-pipeline.js", "knowledge embed failed", /\$\{sec\.heading\}/, /heading=\$\{shortHash\(sec\.heading\)\}/],
    ["lib/obsidian/memory-note-writer.js", "failed to backfill scope", /\$\{entry\.name\}/, /note=\$\{shortHash\(entry\.name\)\}/],
  ];
  for (const [file, needle, bad, good] of cases) {
    it(`${file}: "${needle}"`, T, () => {
      const lines = read(file).split("\n").filter((l) => l.includes(needle));
      assert.equal(lines.length, 1, `expected one line for ${needle}`);
      assert.doesNotMatch(lines[0], bad);
      assert.match(lines[0], good);
    });
  }
});

describe("summarizeJobResultForLog: session keys and numeric chat ids", () => {
  it("a session key under an id key is described, not kept", T, () => {
    const out = JSON.stringify(summarizeJobResultForLog({
      agentId: "agent:main:telegram:acc1:direct:987654321", id: "agent:main", memoryId: "user:v1:abcdef0123",
    }));
    assert.ok(!out.includes("987654321"), out);
    assert.match(out, /agent=main channel=telegram kind=direct peer=[0-9a-f]{12}/);
    assert.match(out, /"id":"agent:main"/);
    assert.match(out, /"memoryId":"user:v1:abcdef0123"/);
  });

  it("an id value with an all-digit segment is hashed", T, () => {
    const out = JSON.stringify(summarizeJobResultForLog({ agent: "thread:topic:123456789" }));
    assert.ok(!out.includes("123456789"), out);
    assert.ok(out.includes(describeText("thread:topic:123456789")), out);
  });

  it("numbers under chat/peer/user/sender keys are hashed; counts stay", T, () => {
    const out = JSON.stringify(summarizeJobResultForLog({
      chatId: 987654321, targets: [1], senderId: 555666777, peers: [444333222], userCount: 3, processed: 7,
    }));
    for (const m of ["987654321", "555666777", "444333222"]) assert.ok(!out.includes(m), `${m} in ${out}`);
    assert.match(out, /"userCount":3/);
    assert.match(out, /"processed":7/);
    const chat = JSON.stringify(summarizeJobResultForLog({ chatId: 987654321 }));
    assert.ok(chat.includes(describeText("987654321")), chat);
  });
});

describe("N17-1-3: job, plugin and command-helper error logs use describeError", () => {
  const sites = [
    ["engine/commands/plur1bus-command.js", "workspaceDir unresolved:", /describeError\(error\)/],
    ["adapter/openclaw/plugin.js", "group reasoning filter not registered", /describeError\(error\)/],
    ["engine/commands/command-helpers.js", "maintenance-nudge: knowledge pending read failed:", /describeError\(e\)/],
    ["engine/commands/command-helpers.js", "maintenance-nudge: conflict summary read failed:", /describeError\(e\)/],
    ["engine/commands/command-helpers.js", "[conflict-summary] read failed:", /describeError\(e\)/],
    ["lib/jobs/conflict-resolver.js", "[conflict-summary] write failed:", /describeError\(error\)/],
    ["engine/commands/command-helpers.js", "[conflict-log] write failed:", /describeError\(e\)/],
    ["engine/memory-ops/context.js", "memory-ops: host archive dir unavailable:", /describeError\(error\)/],
    ["engine/memory-ops/context.js", "memory-ops: principal rejected:", /describeError\(error\)/],
    ["engine/memory-ops/write.js", "memory-ops.correct: reinforcement failed:", /describeError\(err\)/],
    ["engine/memory-ops/write.js", "memory-ops.forget: media delete failed", /describeError\(err\)/],
    ["engine/memory-ops/write.js", "memory-ops.forget: linked media delete failed", /describeError\(err\)/],
    ["engine/memory-ops/write.js", "memory-ops.forget: getCard failed", /describeError\(err\)/],
    ["engine/memory-ops/write.js", "memory-ops.correct: getCard failed", /describeError\(err\)/],
    ["engine/memory-ops/write.js", "memory-ops.share: getCard failed", /describeError\(err\)/],
    ["engine/memory-ops/shared.js", "memory-ops.shared: shared-pool lookup failed", /describeError\(err\)/],
    ["engine/memory-ops/shared.js", "memory-ops.shared.retract: archive failed", /describeError\(err\)/],
    ["engine/memory-ops/shared.js", "memory-ops.shared.refresh: getCard failed", /describeError\(err\)/],
    ["engine/memory-ops/shared.js", "memory-ops.shared.refresh: re-share failed", /\$\{failure\}/],
    ["engine/memory-ops/shared.js", "memory-ops.shared.refresh: retracting old copy", /describeError\(err\)/],
    ["engine/memory-ops/read.js", "memory-ops.state: agent-private count failed", /describeError\(err\)/],
    ["engine/memory-ops/read.js", "memory-ops.state: ${scope} count failed", /describeError\(err\)/],
    ["engine/memory-ops/read.js", "memory-ops.list: query failed", /describeError\(err\)/],
    ["engine/memory-ops/read.js", "memory-ops.show: lookup failed", /describeError\(err\)/],
    ["engine/memory-ops/read.js", "memory-ops.state: tombstone registry read failed", /describeError\(err\)/],
    ["engine/memory-ops/proposals.js", "memory-ops.propose: getCard failed", /describeError\(err\)/],
    ["engine/memory-ops/proposals.js", "memory-ops.propose: findPending failed", /describeError\(err\)/],
    ["engine/memory-ops/proposals.js", "memory-ops.propose: store.create failed", /describeError\(err\)/],
    ["engine/memory-ops/proposals.js", "memory-ops.proposals.list: listFor failed", /describeError\(err\)/],
    ["engine/memory-ops/proposals.js", "memory-ops.proposals.${opName}: store.get failed", /describeError\(err\)/],
    ["engine/memory-ops/proposals.js", "memory-ops.proposals.${opName}: store.update failed", /describeError\(err\)/],
    ["engine/memory-ops/proposals.js", "memory-ops.proposals.accept: refresh failed", /describeError\(err\)/],
    ["engine/memory-ops/proposals.js", "memory-ops.proposals.accept: proposal '${safeId}' was applied", /describeError\(err\)/],
    ["engine/create-engine.js", "host config unreadable for the Skill Workshop mode:", /describeError\(error\)/],
    ["lib/db-adapter.js", "db-adapter: Volltextindex fuer '${agent}' nicht angelegt:", /describeError\(err\)/],
    ["lib/db-adapter.js", "db-adapter: optimizeTable fehlgeschlagen fuer '${agent}':", /describeError\(err\)/],
    ["engine/memory-ops/proposal-store.js", "memory-ops.proposals.store: create failed for", /describeError\(err\)/],
    ["engine/memory-ops/proposal-store.js", "memory-ops.proposals.store: unreadable proposal file", /shortHash\(path\).*describeError\(err\)/],
    ["engine/memory-ops/proposal-store.js", "memory-ops.proposals.store: update failed for", /describeError\(err\)/],
    ["engine/memory-ops/proposal-store.js", "memory-ops.proposals.store: listing root failed:", /describeError\(err\)/],
    ["engine/memory-ops/proposal-store.js", "memory-ops.proposals.store: listing dir=", /shortHash\(dirPath\).*describeError\(err\)/],
    ["engine/memory-ops/proposal-store.js", "memory-ops.proposals.store: duplicate check dir=", /shortHash\(dir\).*describeError\(err\)/],
    ["engine/memory-ops/proposal-store.js", "memory-ops.proposals.store: corrupt proposal file path=${shortHash(filePath)}:", /describeError\(err\)/],
    ["engine/memory-ops/proposal-store.js", "memory-ops.proposals.store: corrupt proposal file path=${shortHash(join(dir, entry))}:", /describeError\(err\)/],
    ["lib/setup/control-ui-compaction.js", "compaction onFinished failed:", /describeError\(error\)/],
    ["lib/setup/skill-default.js", "skill default audit failed:", /describeError\(error\)/],
    ["lib/fts-index-maintenance.js", "LanceDB not loadable, shared pools skipped:", /describeError\(error\)/],
    ["lib/fts-index-maintenance.js", "timed-out operation settled with error:", /describeError\(settled\.error\)/],
    ["lib/fts-index-maintenance.js", "table close failed:", /describeError\(error\)/],
    ["lib/fts-index-maintenance.js", "connection close failed:", /describeError\(error\)/],
    ["lib/jobs/daily-consolidation.js", "lock held —", /describeError\(lockErr\)/],
    ["lib/sensitivity-queue.js", "plur1bus-sensitivity: classification failed:", /describeError\(error\)/],
    ["engine/capture/capture-turn.js", "replay guard plan failed for", /describeError\(planErr\)/],
    ["engine/capture/capture-turn.js", "late capture store settlement failed:", /describeError\(settlement\.error\)/],
    ["engine/capture/capture-turn.js", "replay guard record failed for", /describeError\(settleErr\)/],
    ["engine/capture/capture-turn.js", "replay guard update failed for", /describeError\(keptErr\)/],
    ["engine/capture/capture-turn.js", "post-turn queue unavailable, running inline:", /describeError\(queueErr\)/],
    ["engine/capture/capture-turn.js", "Watermark-Nachlauf fehlgeschlagen:", /describeError\(aggErr\)/],
    ["engine/capture/capture-turn.js", "constellation report written", /shortHash\(reportPath\)/],
    ["engine/capture/capture-turn.js", "embedding queue drain failed:", /describeError\(drainErr\)/],
    ["engine/jobs/internal-job-bodies.js", "graphPrune = { error:", /describeError\(graphErr\)/],
    ["engine/jobs/internal-job-bodies.js", "hookStorePrune = { error:", /describeError\(pruneErr\)/],
    ["engine/jobs/internal-job-bodies.js", "candidateIndex = { error:", /describeError\(indexErr\)/],
    ["engine/jobs/internal-job-bodies.js", "vectorCompaction = { error:", /describeError\(vectorErr\)/],
    ["engine/jobs/internal-job-bodies.js", "lancedbOptimize = { ok: false, error:", /describeError\(optimizeErr\)/],
    ["engine/jobs/internal-job-bodies.js", "sharedFtsIndex = { error:", /describeError\(ftsErr\)/],
    ["lib/setup/control-ui-write.js", "Reminder decision update failed", /describeError\(error\)/],
    ["lib/setup/experience-levels.js", "experience host read failed:", /describeError\(error\)/],
    ["lib/setup/experience-levels.js", "experience cache refresh failed:", /describeError\(error\)/],
    ["lib/setup/experience-levels.js", "experience audit failed:", /describeError\(error\)/],
    ["lib/setup/skill-workshop-host-actions.js", "skill-workshop-host-actions: audit of", /describeError\(error\)/],
    ["lib/setup/skill-workshop-host-actions.js", "skill-workshop-host-actions: refresh after", /describeError\(error\)/],
    ["lib/setup/skill-workshop-host-actions.js", "skill-workshop-host-actions: approval after restore of", /describeText\(skillName\).*describeError\(error\)/],
    ["lib/setup/skill-workshop-host-actions.js", "skill-workshop-host-actions: reading draft", /describeError\(error\)/],
    ["lib/setup/skill-workshop-host-actions.js", "skill-workshop-host-actions: dashboard refresh failed", /describeError\(error\)/],
    ["lib/setup/skill-workshop-sync.js", "sidecar_reset", /describeError\(error\)/],
    ["lib/setup/skill-workshop-sync.js", "skill-workshop-sync[${agentId}]: ${code}", /describeError\(fetchError\)/],
    ["lib/setup/skill-workshop-sync.js", "draft ${draft.id} unreadable", /describeError\(error\)/],
    ["lib/setup/skill-workshop-sync.js", "skill-workshop-sync[${id}]: refresh failed", /describeError\(error\)/],
    ["lib/setup/skill-workshop-sync.js", "could not remember own change ids of", /describeError\(error\)/],
    ["lib/setup/memory-host-runtime.js", "memory-host-runtime: card count unavailable", /describeError\(error\)/],
    ["lib/setup/memory-host-runtime.js", "memory-host-runtime: manager unavailable", /describeError\(error\)/],
    ["adapter/openclaw/register-prompt-supplements.js", "corpus global search failed:", /describeError\(globalErr\)/],
    ["adapter/openclaw/register-media-worker.js", "local inference config invalid", /describeError\(error\)/],
    ["adapter/openclaw/register-media-worker.js", "plur1bus media worker: activation_failed", /describeError\(error\)/],
    ["adapter/openclaw/register-local-inference.js", "plur1bus local inference: runtime_config_refused", /describeError\(error\)/],
    ["lib/setup/harness-coexistence.js", "harness coexistence check skipped:", /describeError\(error\)/],
    ["lib/setup/harness-coexistence.js", "store path ${shortHash(result.error.storePath)}", /shortHash\(result\.error\.storePath\).*shortHash\(result\.error\.harnessHome\)/],
    ["engine/capture/capture-turn.js", "agent_end hook record skipped:", /describeError\(hookErr\)/],
    ["engine/capture/capture-turn.js", "plur1bus-neo: worker capture failed:", /describeError\(neoErr\)/],
    ["lib/jobs/daily-consolidation.js", "daily-consolidation[${agent}]: compaction ${aclPartition.scope} ${partitionLabel}", /partitionLabel/],
    ["engine/jobs/run-state-migration.js", "is not valid JSON; REM completions not migrated", /shortHash\(path\).*describeError\(error\)/],
    ["engine/jobs/run-state-migration.js", "is not a JSON object; REM completions not migrated", /shortHash\(path\)/],
    ["engine/create-engine.js", "ACL ${kind} for ${operation}:", /workspace=\$\{workspaceLabel\}.*partition=\$\{partition\?\.scope \|\| "\?"\}:\$\{owner\}/],
    ["engine/capture/post-turn-work.js", "light dream run not recorded:", /describeError\(runErr\)/],
    ["engine/capture/post-turn-work.js", "light dream failed:", /describeError\(dreamErr\)/],
    ["engine/capture/post-turn-work.js", "episode card not written:", /describeError\(written\.error\)/],
    ["engine/capture/post-turn-work.js", "episode extraction failed:", /describeError\(epErr\)/],
    ["lib/jobs/skill-miner.js", "lock held —", /describeError\(lockErr\)/],
    ["lib/jobs/skill-miner.js", "OpenClaw Skill Workshop capability unavailable;", /describeText\(proposal\.skillName\)/],
    ["lib/jobs/skill-miner/benefit-backfill.js", "skill-benefit-backfill:", /describeText\(proposal\.skillName\).*describeError\(error\)/],
    ["lib/jobs/reflection-job.js", "reflection-job[", /describeSessionKey\(sessionId\)/],
    ["engine/runtime/semantic-discovery.js", "plur1bus-semantic: lens index build failed:", /describeError\(err\)/],
    ["engine/admin/obsidian.js", "vault filesystem step failed:", /describeError\(err\)/],
    ["lib/obsidian-bridge.js", "obsidian sync metrics failed:", /describeError\(err\)/],
    ["adapter/openclaw/register-gateway.js", "plur1bus-neo: service ready", /shortHash\(neoRoot\)/],
    ["lib/dreaming/dream-diary.js", "diary not updated (fail-open):", /describeError\(error\)/],
    ["lib/dreaming/dream-diary.js", "host event not written (fail-open):", /describeError\(error\)/],
    ["lib/obsidian-bridge.js", "OpenClaw config is malformed (invalid JSON):", /describeError\(err\)/],
  ];
  for (const [file, needle, good] of sites) {
    it(`${file}: "${needle}"`, T, () => {
      const lines = read(file).split("\n").filter((l) => l.includes(needle));
      assert.equal(lines.length, 1, `expected one line for ${needle}`);
      assert.doesNotMatch(lines[0], /error\?\.message|err\?\.message|e\?\.message|fetchError\?\.message|String\(globalErr\)/);
      assert.match(lines[0], good);
    });
  }

  it("episodes-rebuild reports only a fixed vault code or a redacted rebuild error", T, () => {
    const lines = read("engine/jobs/internal-job-bodies.js").split("\n")
      .filter((line) => line.includes("result.errors.push(`${ep.id}:"))
      .map((line) => line.trim());
    assert.deepEqual(lines, [
      "if (written?.error) result.errors.push(`${ep.id}: vault_write_failed`);",
      "result.errors.push(`${ep.id}: ${describeError(rebuildErr)}`);",
    ]);
  });

  it("adapter/openclaw/register-local-inference.js: both config_invalid lines use describeError", T, () => {
    const lines = read("adapter/openclaw/register-local-inference.js").split("\n").filter((l) => l.includes("plur1bus local inference: config_invalid"));
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.doesNotMatch(line, /error\?\.message/);
      assert.match(line, /describeError\(error\)/);
    }
  });

  it("lib/telegram-commands/skill-commands.js: both skill-retire safeWarn calls hash skillPath", T, () => {
    const lines = read("lib/telegram-commands/skill-commands.js").split("\n").filter((l) => l.includes('"skill-retire"'));
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.match(line, /skillPath:\s*shortHash\(skillPath\)/);
    }
  });

  it("lib/setup/control-ui-compaction.js: both compaction failed lines use describeError", T, () => {
    const lines = read("lib/setup/control-ui-compaction.js").split("\n").filter((l) => l.includes("compaction failed for partition"));
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.doesNotMatch(line, /error\?\.message/);
      assert.match(line, /describeError\(/);
    }
  });
});

describe("N22-1-1/N22-1-2: runtime redaction in proposal-store, control-ui-compaction, and skill-default", () => {
  it("proposal-store redacts corrupt proposal content and paths from warnings", T, async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { createProposalStore } = await import("../engine/memory-ops/proposal-store.js");
    const base = makeTempDir("n22-1-1-prop-");
    const baseDbPath = join(base, "lancedb");
    const propDir = join(base, "_proposals", "agent-a");
    mkdirSync(propDir, { recursive: true });
    const badId = "11111111-1111-4111-8111-111111111111";
    const badPath = join(propDir, `${badId}.json`);
    const SECRET = "zz_secret_proposal_payload_998877";
    writeFileSync(badPath, `{ "proposedText": "${SECRET}`, "utf8");

    const { calls, logger } = captureLogger();
    const store = createProposalStore({ baseDbPath, logger });
    assert.throws(() => store.get("agent-a", badId), /proposal unreadable/);
    const listed = store.listFor("agent-a", { limit: 10, poolKeys: [] });
    assert.equal(listed.unreadable, 1);
    store.findPending({ sharerAgentId: "agent-a", sharedId: badId, proposerAgentId: "agent-b" });

    const all = dump(calls);
    assert.ok(!all.includes(SECRET), `secret leaked into log: ${all}`);
    assert.ok(!all.includes(base), `raw filesystem path leaked into log: ${all}`);
    assert.match(all, /path=[0-9a-f]{12}/);
    assert.match(all, /SyntaxError textLen=\d+ sha=[0-9a-f]{12}/);
  });

  it("control-ui-compaction redacts rejected optimize and onFinished errors", T, async () => {
    const { createCompactionRunner } = await import("../lib/setup/control-ui-compaction.js");
    const { calls, logger } = captureLogger();
    const SECRET = "zz_secret_compact_err_554433";
    const runner = createCompactionRunner({
      optimize: async () => { throw new Error(`storage ${SECRET}`); },
      knownPartitions: () => ["main"],
      logger,
      onFinished: () => { throw new Error(`hook ${SECRET}`); },
    });
    const res = await runner.start({ id: "main" });
    assert.equal(res.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    const all = dump(calls);
    assert.ok(!all.includes(SECRET), `secret leaked: ${all}`);
    assert.match(all, /compaction failed for partition main: Error textLen=\d+ sha=[0-9a-f]{12}/);
    assert.match(all, /compaction onFinished failed: Error textLen=\d+ sha=[0-9a-f]{12}/);
  });

  it("skill-default redacts audit sink errors", T, async () => {
    const { createSkillDefaultMutator } = await import("../lib/setup/skill-default.js");
    const { calls, logger } = captureLogger();
    const SECRET = "zz_secret_skill_audit_332211";
    const mutate = createSkillDefaultMutator({
      mutateConfigFile: async ({ mutate: fn }) => {
        const draft = { plugins: { entries: { "memory-lancedb-namespaced": { config: {} } } } };
        fn(draft);
        return { followUp: null };
      },
      audit: () => { throw new Error(`audit ${SECRET}`); },
      logger,
    });
    const res = await mutate({ action: "apply", authorized: true, actor: "owner" });
    assert.equal(res.code, "applied");
    const all = dump(calls);
    assert.ok(!all.includes(SECRET), `secret leaked: ${all}`);
    assert.match(all, /skill default audit failed: Error textLen=\d+ sha=[0-9a-f]{12}/);
  });
});
