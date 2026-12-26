import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { runSkillMiner } from "../lib/jobs/skill-miner.js";
import { readProposals, writeProposal } from "../lib/jobs/skill-miner/proposal-writer.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "main";
const LIVE = "---\nname: municipal-work\ndescription: \"x\"\n---\n\n# Municipal work\n\nCheck sources.\n";
const base = {
  id: "base", agentId: AGENT, skillName: "municipal-work", skillTitle: "Municipal work",
  description: "Check municipal responsibilities", instructions: "Check sources.", status: "active",
  evidence: { memoryIds: ["old"] },
};

const rowsFor = (prefix, text) => [1, 2].map((i) => ({
  id: `${prefix}-${i}`, text, category: "workspace_rule", scope: "agent-private", agentId: AGENT, storedBy: AGENT,
  epistemicStatus: "trusted", createdAt: Date.now(), status: "active",
}));
const dbWith = (rows) => ({ async init() {}, table: { query() { return { limit() { return this; }, async toArray() { return rows; } }; } } });

function llmAnswer(extra = {}) {
  return JSON.stringify({
    skillName: "brand-new-skill", skillTitle: "Brand new", description: "A brand new workflow.",
    instructions: "Do the new thing.", benefit: "Saves time", examples: ["x"], confidence: 0.9, category: "workflow", ...extra,
  });
}

function setup({ withBase = false, hostOptions = {} } = {}) {
  const dir = makeTempDir("miner-host-fail-");
  if (withBase) writeProposal(dir, base);
  const host = createFakeWorkshopHost({ rootDir: makeTempDir("fake-workshop-"), ...hostOptions });
  const state = { llmCalls: 0 };
  const run = (rows, extra = {}) => runSkillMiner(dbWith(rows), AGENT, {
    workspaceDir: dir,
    cutoffState: { ok: true, since: 0, legacyOpen: true },
    llmCfg: { model: "test" },
    callLlm: async () => { state.llmCalls++; return state.answer(); },
    requireSkillWorkshop: true,
    skillWorkshop: host.client,
    ...extra,
  });
  const resetRateLimit = () => {
    const path = join(dir, "run-state.json");
    const data = JSON.parse(readFileSync(path, "utf8"));
    for (const entry of Object.values(data.jobRateLimits || {})) entry.lastRunAt = 0;
    writeFileSync(path, JSON.stringify(data), "utf8");
  };
  const memoEntries = () => Object.values(Object.values(JSON.parse(readFileSync(join(dir, "run-state.json"), "utf8")).skillMinerClusterMemo || {})[0] || {});
  const ageMemo = (ms) => {
    const path = join(dir, "run-state.json");
    const data = JSON.parse(readFileSync(path, "utf8"));
    for (const stateMemo of Object.values(data.skillMinerClusterMemo || {})) for (const entry of Object.values(stateMemo)) entry.at -= ms;
    writeFileSync(path, JSON.stringify(data), "utf8");
  };
  return { dir, host, state, run, resetRateLimit, memoEntries, ageMemo };
}

const ROWS = rowsFor("m", "Distinguish Gemeinde and Samtgemeinde responsibilities before drafting.");

describe("miner and failed Workshop publishes", () => {
  it("T-K11 an archived extension target is skipped, remembered for three days and not retried nightly", async () => {
    const t = setup({ withBase: true, hostOptions: { archived: { "municipal-work": [{ content: LIVE }] } } });
    t.state.answer = () => llmAnswer({ skillName: "municipal-new-name", targetSkillName: "municipal-work" });
    const first = await t.run(ROWS);
    assert.equal(first.skippedArchivedTarget, 1, JSON.stringify(first));
    assert.equal(first.workshopPublishFailed, 0);
    assert.equal(first.proposalsCreated, 0);
    assert.deepEqual(t.memoEntries().map((e) => e.reason), ["archived_target"]);
    assert.equal(t.state.llmCalls, 1);

    t.resetRateLimit();
    t.host.calls.length = 0;
    const second = await t.run(ROWS);
    assert.equal(t.state.llmCalls, 1, "no model call inside three days");
    assert.equal(t.host.calls.length, 0, "no host call either");
    assert.equal(second.skippedKnownCluster, 1);

    t.ageMemo(3 * 86400000 + 1000);
    t.resetRateLimit();
    await t.run(ROWS);
    assert.equal(t.state.llmCalls, 2, "retried after the memo expired");
  });

  it("T-K12 a new skill whose name is archived is skipped with the same counter", async () => {
    const t = setup({ hostOptions: { archived: { "brand-new-skill": [{ content: "old" }] } } });
    t.state.answer = () => llmAnswer();
    const report = await t.run(ROWS);
    assert.equal(report.skippedArchivedTarget, 1, JSON.stringify(report));
    assert.equal(report.workshopPublishFailed, 0);
    assert.equal(t.host.count("applyDraft"), 0);
  });

  it("T-K13 deterministic refusals are remembered, transient ones are not", async () => {
    const deterministic = async (code) => {
      const t = setup();
      t.state.answer = () => llmAnswer();
      const skillWorkshop = { async createProposal() { throw Object.assign(new Error("refused"), { code }); } };
      const report = await t.run(ROWS, { skillWorkshop });
      assert.equal(report.workshopPublishFailed, 1, code);
      return t.memoEntries().map((e) => e.reason);
    };
    for (const code of ["workshop_invalid_name", "workshop_too_large", "workshop_target_exists"]) {
      assert.deepEqual(await deterministic(code), ["publish_failed"], code);
    }
    const transient = async (error) => {
      const t = setup();
      t.state.answer = () => llmAnswer();
      const report = await t.run(ROWS, { skillWorkshop: { async createProposal() { throw error; } } });
      assert.equal(report.workshopPublishFailed, 1);
      return t.memoEntries();
    };
    assert.deepEqual(await transient(new Error("ECONNRESET")), []);
    assert.deepEqual(await transient(Object.assign(new Error("x"), { code: "ETIMEDOUT" })), []);
    assert.deepEqual(await transient(Object.assign(new Error("x"), { code: "workshop_too_large", workshopOrphaned: true })), []);
    assert.deepEqual(await transient(Object.assign(new Error("x"), { code: "workshop_too_large", workshopPublishRolledBack: true })), []);
    const unavailable = setup();
    unavailable.state.answer = () => llmAnswer();
    const report = await unavailable.run(ROWS, { skillWorkshop: {} });
    assert.equal(report.workshopPublishFailed, 1);
    assert.deepEqual(unavailable.memoEntries(), []);
  });

  it("T-K13a(iv) a full queue is counted once, not remembered, and ends host calls for the run", async () => {
    const t = setup({ hostOptions: { extraDrafts: 50 } });
    let answers = 0;
    t.state.answer = () => llmAnswer({ skillName: `skill-number-${++answers}` });
    const rows = [
      ...rowsFor("a", "Alpha release workflow: tag, build and verify the artefact checksum."),
      ...rowsFor("b", "Beta onboarding routine: create accounts, grant roles and send welcome mail."),
    ];
    const report = await t.run(rows);
    assert.equal(report.workshopPublishFailed, 0, JSON.stringify(report));
    assert.ok(report.workshopQueueFull >= 1);
    assert.deepEqual(t.memoEntries(), []);
    // One list call for the first refusal; later clusters never reach the host.
    assert.equal(t.host.count("list"), 1);
  });

  it("T-K14 report and info line carry the new counters even at zero", async () => {
    const t = setup();
    t.state.answer = () => llmAnswer();
    const lines = [];
    const report = await t.run(ROWS, { logger: { info: (m) => lines.push(m), warn() {} } });
    assert.equal(report.skippedArchivedTarget, 0);
    assert.equal(report.workshopQueueFull, 0);
    assert.ok(lines.some((l) => /0 archived-target skipped, 0 queue-full/.test(l)), lines.join("\n"));
  });

  it("T-K15 hostArchivedNames skips without any host call", async () => {
    const t = setup();
    t.state.answer = () => llmAnswer();
    const report = await t.run(ROWS, { hostArchivedNames: new Set(["brand-new-skill"]) });
    assert.equal(report.skippedArchivedTarget, 1);
    assert.equal(t.host.calls.length, 0);
    assert.deepEqual(t.memoEntries().map((e) => e.reason), ["archived_target"]);
  });
});

describe("miner run scope", () => {
  it("simulates creates and extensions without changing proposals or publishing", async () => {
    for (const withBase of [false, true]) {
      const t = setup({ withBase });
      t.state.answer = () => llmAnswer(withBase ? { skillName: "municipal-new-name", targetSkillName: "municipal-work" } : {});
      const before = readProposals(t.dir);
      const simulated = await t.run(ROWS, { dryRun: true });
      assert.equal(simulated.proposalsPlanned, 1);
      assert.equal(simulated.workshopPublishFailed, 0);
      assert.equal(t.host.calls.length, 0);
      assert.deepEqual(readProposals(t.dir), before);
      if (!withBase) assert.equal((await t.run(ROWS)).proposalsCreated, 1);
    }
  });

  it("uses the configured confidence for the prompt, cache validation and proposal", async () => {
    const t = setup();
    const response = llmAnswer({ confidence: 0.55 });
    let prompt;
    let valid;
    const run = await t.run(ROWS, { minConfidence: 0.5, callLlm: async (messages, cfg) => {
      prompt = messages[0].content;
      valid = cfg.resultCacheContext.validateResult(JSON.stringify({ confidence: 0.55 }));
      return response;
    } });
    assert.match(prompt, /Confidence below 0\.5 means skip/);
    assert.equal(valid, false);
    assert.equal(run.proposalsCreated, 1);
  });

  it("shares the proposal cap and queue-full signal across partitions", async () => {
    for (const full of [false, true]) {
      const runBudget = { remaining: 1, queueFull: false };
      const a = setup({ hostOptions: { extraDrafts: full ? 50 : 0 } });
      const b = setup();
      a.state.answer = b.state.answer = () => llmAnswer();
      const first = await a.run(ROWS, { runBudget });
      assert.equal(first.proposalsCreated, full ? 0 : 1);
      assert.equal(runBudget.queueFull, full);
      const second = await b.run(ROWS, { runBudget });
      assert.equal(second.proposalsCreated, 0);
      assert.equal(b.host.calls.length, 0);
      assert.equal(b.state.llmCalls, 0);
    }
  });
});
