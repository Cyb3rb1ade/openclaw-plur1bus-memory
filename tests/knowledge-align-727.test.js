/**
 * tests/knowledge-align-727.test.js — scripts/knowledge-align.mjs (7.27.0).
 * DB-free: the memory rows come from an injected loader, the workspace is a
 * temp dir.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnTracked } from "./helpers/spawn-tracked.js";
import { makeTempDir } from "./helpers/temp-dir.js";

import { isKnowledgePromoted } from "../lib/jobs/schicht15-tracker.js";
import { readKnowledgePendingSnapshot } from "../engine/knowledge/knowledge-pending.js";
import {
  PENDING_CAP, analyzeAgent, applyAgent, collectPromotions, inspectKnowledgeFile, parseArgs, resolveAgentPaths, runKnowledgeAlign,
} from "../scripts/knowledge-align.mjs";

const T_SINCE = Date.parse("2026-11-15T01:00:00Z");
const T_OLD = Date.parse("2026-09-10T01:00:00Z");
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TEXTS = {
  1: "Quartalsplanung Kubernetes Migration beschlossen am 2026-11-20",
  2: "Rechnungsstellung Steuerberater Kanzlei Hartmann monatlich 2026-11-21",
  3: "Urlaubsvertretung Wochenendbereitschaft Rufbereitschaft verlaengert",
  4: "Gartenbewaesserung Zisterne Pumpensteuerung Frostschutz installiert",
  5: "Fahrradwerkstatt Inspektionstermin Lastenrad Bremsbelaege getauscht",
  6: "Altes Archivwissen Lagerverwaltung Etikettendrucker Konfiguration",
};

function row(n, extra = {}) {
  return { id: uuid(n), text: TEXTS[n], category: "fact", scope: "agent-private", importance: 0.8, status: "active", expiresAt: 0, ...extra };
}

/**
 * Fixture: agent "agent-a" with a workspace, promotions 1..5 since the cut and 6
 * before it, KNOWLEDGE.md showing only memory 1, a cut-off tail.
 */
function fixture(t, { agentId = "agent-a", body, memories, pending = [], promoted } = {}) {
  const root = makeTempDir("plur1bus-kalign-");
  const workspaceDir = join(root, "workspace");
  const base = join(root, "memory", "lancedb-namespaced");
  mkdirSync(join(workspaceDir, "memory"), { recursive: true });
  mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
  mkdirSync(join(base, agentId), { recursive: true });
  const config = join(root, "openclaw.json");
  writeFileSync(config, JSON.stringify({
    agents: { defaults: { workspace: workspaceDir }, entries: { [agentId]: { workspace: workspaceDir } } },
    plugins: { entries: { "memory-lancedb-namespaced": { config: { schicht15: { maxPromotionsPerRun: 2 } } } } },
  }));
  const knowledge = join(workspaceDir, "memory", "KNOWLEDGE.md");
  const content = body ?? `---\ntype: knowledge\nagent: ${agentId}\n---\n## Planung\n- **2026-11-20**: Quartalsplanung Kubernetes Migration beschlossen\n- **2026-`;
  writeFileSync(knowledge, content);
  const key = `schicht15:${workspaceDir}:${agentId}`;
  const stamps = promoted ?? { [uuid(1)]: T_SINCE, [uuid(2)]: T_SINCE, [uuid(3)]: T_SINCE, [uuid(4)]: T_SINCE, [uuid(5)]: T_SINCE, [uuid(6)]: T_OLD };
  const ids = Object.keys(stamps);
  const hashes = [];
  writeFileSync(join(workspaceDir, "run-state.json"), JSON.stringify({
    promotedKnowledge: { [key]: { ids: [...ids, "legacy-no-stamp"], hashes, count: ids.length + 1, lastRunAt: T_SINCE, promotedAt: stamps } },
    other: "keep",
  }));
  if (pending.length > 0) {
    writeFileSync(join(workspaceDir, ".adaptive-learning", "knowledge-pending.json"), JSON.stringify({
      schema: 2, pending: pending.map((id) => ({ key: `${agentId}:${id}`, sourceAgent: agentId, memoryId: id, queuedAt: "2026-12-01T00:00:00Z", importance: 0.8 })),
    }));
  }
  const rows = new Map((memories ?? [row(1), row(2), row(3), row(4), row(5), row(6)]).map((r) => [r.id, r]));
  const loadMemories = async (_agent, wanted) => new Map(wanted.filter((id) => rows.has(id)).map((id) => [id, rows.get(id)]));
  return { root, workspaceDir, base, config, knowledge, loadMemories, key, agentId };
}

const opts = (fx, extra = []) => parseArgs(["--agent", fx.agentId, "--config", fx.config, "--base", fx.base, ...extra]);

describe("knowledge-align: dry run", () => {
  it("counts promotions, found, missing, inactive, pending and re-queue; writes nothing", async (t) => {
    const fx = fixture(t, {
      memories: [row(1), row(2, { status: "archived" }), row(3), row(5)], // 4 is gone, 6 is before --since
      pending: [uuid(3)],
    });
    const before = [fx.knowledge, join(fx.workspaceDir, "run-state.json"), join(fx.workspaceDir, ".adaptive-learning", "knowledge-pending.json")]
      .map((p) => readFileSync(p, "utf8"));
    const report = await runKnowledgeAlign(opts(fx), { loadMemories: fx.loadMemories, now: T_SINCE + 1000 });
    assert.deepEqual(report.errors, []);
    const [a] = report.agents;
    assert.equal(a.promotionsSince, 5);
    assert.equal(a.promotionsWithoutTimestamp, 1);
    assert.equal(a.found, 1);
    assert.equal(a.missing, 4);
    assert.equal(a.missingMemoryGone, 1);
    assert.equal(a.missingNotActive, 2);
    assert.equal(a.missingStillActive, 2);
    assert.equal(a.alreadyPending, 1);
    assert.equal(a.wouldRequeue, 1);
    assert.equal(a.perRunLimit, 2);
    assert.equal(a.nightsNeeded, 1);
    const after = [fx.knowledge, join(fx.workspaceDir, "run-state.json"), join(fx.workspaceDir, ".adaptive-learning", "knowledge-pending.json")]
      .map((p) => readFileSync(p, "utf8"));
    assert.deepEqual(after, before);
    assert.equal(existsSync(join(fx.base, "..", ".adaptive-learning")), false, "no audit entry for a dry run");
  });

  it("uses the agent cap and rendered card lengths for the nightly estimate", async (t) => {
    const fx = fixture(t, { body: "x".repeat(4200), memories: [row(1), row(2)] });
    const config = JSON.parse(readFileSync(fx.config, "utf8"));
    const settings = config.plugins.entries["memory-lancedb-namespaced"].config.schicht15;
    settings.knowledgeMaxTokens = 64000;
    settings.agents = { [fx.agentId]: { knowledgeMaxTokens: 4000 } };
    const report = async () => {
      writeFileSync(fx.config, JSON.stringify(config));
      return (await runKnowledgeAlign(opts(fx), { loadMemories: fx.loadMemories })).agents[0];
    };
    assert.equal((await report()).nightsNeeded, null, "85 % reached, even though a card fits");
    writeFileSync(fx.knowledge, "x".repeat(3500));
    assert.equal((await report()).nightsNeeded, 1);
    writeFileSync(fx.knowledge, "x".repeat(55000));
    const small = await report();
    assert.equal(small.knowledge.budgetTokens, 4000);
    assert.equal(small.knowledge.capacityChars, 4347);
    assert.equal(small.knowledge.fitsBudget, false);
    assert.equal(small.nightsNeeded, null);
    delete settings.agents;
    const large = await report();
    assert.equal(large.knowledgeMaxTokens, 64000);
    assert.equal(large.knowledge.capacityChars, 108695);
    assert.equal(large.knowledge.fitsBudget, true);
    assert.equal(large.nightsNeeded, 1);
  });

  it("leaves nights open below 85 % if only one of two eligible cards fits", async (t) => {
    const memories = [row(1), row(2)].map(m => ({ ...m, text: m.text.padEnd(5_000, "a") }));
    const fx = fixture(t, { body: "x".repeat(44_000), memories });
    const report = await runKnowledgeAlign(opts(fx), { loadMemories: fx.loadMemories });
    assert.equal(report.agents[0].nightsNeeded, null);
    assert.equal(report.agents[0].nightsForRequeuedOnly, null);
  });

  it("uses the same promotion limit as the nightly run, including explicit zero", (t) => {
    const fx = fixture(t);
    const file = JSON.parse(readFileSync(fx.config, "utf8"));
    const plugin = file.plugins.entries["memory-lancedb-namespaced"].config;
    const limit = () => {
      writeFileSync(fx.config, JSON.stringify(file));
      return resolveAgentPaths(opts(fx)).agents[0].perRunLimit;
    };
    delete plugin.schicht15.maxPromotionsPerRun;
    assert.equal(limit(), 0);
    plugin.experience = { level: "active" };
    assert.equal(limit(), 8);
    plugin.schicht15.maxPromotionsPerRun = 0;
    assert.equal(limit(), 0);
  });

  it("prints numbers only: no ids, texts or titles", async (t) => {
    const fx = fixture(t);
    const report = await runKnowledgeAlign(opts(fx, ["--json"]), { loadMemories: fx.loadMemories, now: T_SINCE + 1000 });
    const json = JSON.stringify(report);
    for (const n of [1, 2, 3, 4, 5, 6]) {
      assert.ok(!json.includes(uuid(n)), "no id");
      assert.ok(!json.includes(TEXTS[n].split(" ")[0]), "no text");
    }
    assert.ok(!json.includes("Planung"), "no title");
    assert.equal(report.agents[0].ids, undefined);
  });

  it("detects a truncated tail, the missing newline and the budget", (t) => {
    const fx = fixture(t);
    const cut = inspectKnowledgeFile(fx.workspaceDir).summary;
    assert.equal(cut.truncatedTail, true);
    assert.equal(cut.endsWithNewline, false);
    assert.equal(cut.fitsBudget, true);
    assert.ok(cut.budgetTokens >= 3000);
    writeFileSync(fx.knowledge, "---\ntype: knowledge\n---\n## A\n- **2026-11-20**: Vollstaendiger Eintrag zur Planung.\n");
    const whole = inspectKnowledgeFile(fx.workspaceDir).summary;
    assert.equal(whole.truncatedTail, false);
    assert.equal(whole.endsWithNewline, true);
    writeFileSync(fx.knowledge, "## A\n" + "x".repeat(60000));
    assert.equal(inspectKnowledgeFile(fx.workspaceDir).summary.fitsBudget, false);
    mkdirSync(join(fx.root, "empty-ws"));
    assert.equal(inspectKnowledgeFile(join(fx.root, "empty-ws")).exists, false);
  });

  it("--since limits the promotions; unstamped ids are counted separately", () => {
    const state = { promotedKnowledge: { "schicht15:/ws:agent-a": { ids: ["a", "b", "c"], promotedAt: { a: T_SINCE, b: T_OLD } } } };
    const p = collectPromotions(state, "agent-a", Date.parse("2026-10-30T00:00:00Z"));
    assert.deepEqual([...p.since.keys()], ["a"]);
    assert.equal(p.unstamped, 1);
    assert.equal(p.total, 3);
    assert.equal(collectPromotions(state, "agent-b", 0).total, 0);
  });
});

describe("knowledge-align: arguments", () => {
  it("--show-ids is allowed only with exactly one --agent", async (t) => {
    const refused = /exactly one --agent/;
    assert.throws(() => parseArgs(["--all", "--show-ids"]), refused);
    assert.throws(() => parseArgs(["--agent", "agent-a", "--agent", "agent-b", "--show-ids"]), refused);
    assert.throws(() => parseArgs(["--agent", "agent-a", "--all", "--show-ids"]), refused);
    assert.doesNotThrow(() => parseArgs(["--agent", "agent-b", "--show-ids"]));
    const fx = fixture(t, { agentId: "agent-b" });
    const o = opts(fx);
    o.showIds = true;
    o.all = true;
    await assert.rejects(runKnowledgeAlign(o, { loadMemories: fx.loadMemories }), refused);
  });

  it("--show-ids with one agent prints ids only", async (t) => {
    const fx = fixture(t, { agentId: "agent-b" });
    const report = await runKnowledgeAlign(opts(fx, ["--show-ids"]), { loadMemories: fx.loadMemories, now: T_SINCE + 1000 });
    assert.deepEqual(report.agents[0].ids.sort(), [uuid(2), uuid(3), uuid(4), uuid(5)].sort());
    assert.ok(!JSON.stringify(report).includes("Kubernetes"));
  });

  it("--all selects every config agent, with the workspace the host gives it (N57-A-5); unknown arguments and bad dates fail", (t) => {
    const root = makeTempDir("plur1bus-kalign-all-");
    const config = join(root, "openclaw.json");
    writeFileSync(config, JSON.stringify({
      agents: {
        defaults: { workspace: join(root, "ws-default") },
        entries: { "agent-a": { workspace: join(root, "ws-a") }, "agent-b": { workspace: "ws-b" }, "agent-none": {},
          "agent-c": { workspace: join(root, "ws-c") }, "../bad": { workspace: join(root, "ws-x") } },
        // The host ignores the old list next to `entries`.
        list: [{ id: "agent-d", workspace: join(root, "ws-d") }, { id: "agent-a", workspace: join(root, "ignored") }],
      },
    }));
    const o = parseArgs(["--all", "--config", config, "--base", join(root, "base")]);
    assert.deepEqual(o.agents, []);
    const { agents } = resolveAgentPaths(o);
    assert.deepEqual(agents.map((a) => a.agentId).sort(), ["agent-a", "agent-b", "agent-c", "agent-none", "bad", "main"]);
    assert.equal(agents.find((a) => a.agentId === "agent-none").workspaceDir, join(root, "ws-default", "agent-none"));
    assert.equal(agents.find((a) => a.agentId === "agent-b").workspaceDir, join(root, "ws-b"));
    assert.equal(agents.find((a) => a.agentId === "agent-a").workspaceDir, join(root, "ws-a"));
    const withExplicit = resolveAgentPaths(parseArgs(["--all", "--agent", "agent-c", "--config", config]));
    assert.equal(withExplicit.agents.filter((a) => a.agentId === "agent-c").length, 1);
    assert.equal(resolveAgentPaths(parseArgs(["--agent", "Agent-None", "--config", config])).agents[0].agentId, "agent-none", "N57-A-6");
    assert.throws(() => resolveAgentPaths(parseArgs(["--agent", "agent-d", "--config", config])), /agent-d: no workspace in/);
    assert.throws(() => parseArgs(["--all", "--bogus"]), /unknown argument/);
    assert.throws(() => parseArgs(["--all", "--since", "gestern"]), /YYYY-MM-DD/);
    assert.throws(() => parseArgs([]), /--all is required/);
  });
});

describe("knowledge-align: agents without a workspace of their own (N57-A-5)", () => {
  it("reports an agent whose workspace cannot be resolved and one that never stored anything", async (t) => {
    const fx = fixture(t);
    const config = JSON.parse(readFileSync(fx.config, "utf8"));
    // The host resolves a relative folder against a working directory that is unknown here.
    config.agents.defaults.workspace = "desk";
    config.agents.entries.lost = {};
    config.agents.entries.fresh = { workspace: join(fx.root, "workspace-fresh") };
    writeFileSync(fx.config, JSON.stringify(config));
    mkdirSync(join(fx.base, "agent-a"), { recursive: true });
    const snapshot = join(fx.root, "snap");
    mkdirSync(join(snapshot, "memory", "lancedb-namespaced", "agent-a"), { recursive: true });
    const report = await runKnowledgeAlign(
      parseArgs(["--all", "--config", fx.config, "--base", fx.base, "--apply", "--snapshot", snapshot]),
      { loadMemories: fx.loadMemories, now: T_SINCE + 1000, gatewayRunning: () => ({ running: false, systemd: "inactive", processes: [], unreadable: 0 }) },
    );
    const byAgent = Object.fromEntries(report.agents.map((entry) => [entry.agent, entry]));
    assert.match(byAgent.lost.error, /workspace cannot be resolved/);
    assert.equal(report.errors.length, 1, report.errors.join("\n"));
    assert.match(byAgent.fresh.skipped, /no workspace folder at .*workspace-fresh/);
    assert.ok(byAgent["agent-a"].applied.queued > 0);
  });
});

describe("knowledge-align: --apply", () => {
  function snapshotFor(fx, agentId = "agent-a") {
    const snap = join(fx.root, "snap");
    mkdirSync(join(snap, "memory", "lancedb-namespaced", agentId), { recursive: true });
    return snap;
  }
  const stopped = () => ({ running: false, systemd: "inactive", processes: [], unreadable: 0 });

  it("refuses without a snapshot, with a running gateway and with a snapshot lacking the agent", async (t) => {
    const fx = fixture(t);
    const base = { loadMemories: fx.loadMemories, gatewayRunning: stopped, now: T_SINCE + 1000, home: fx.root };
    await assert.rejects(runKnowledgeAlign(opts(fx, ["--apply"]), base), /needs --snapshot/);
    await assert.rejects(runKnowledgeAlign(opts(fx, ["--apply", "--snapshot", join(fx.root, "missing")]), base), /needs --snapshot/);
    const snap = snapshotFor(fx);
    await assert.rejects(runKnowledgeAlign(opts(fx, ["--apply", "--snapshot", snap]), { ...base, gatewayRunning: () => ({ running: true, systemd: "active", processes: [], unreadable: 0 }) }), /gateway is running/);
    const empty = join(fx.root, "empty-snap");
    mkdirSync(empty);
    await assert.rejects(runKnowledgeAlign(opts(fx, ["--apply", "--snapshot", empty]), base), /holds no store for agent agent-a/);
    assert.equal(existsSync(join(fx.base, "..", ".adaptive-learning")), false, "nothing written");
    assert.equal(readKnowledgePendingSnapshot(fx.workspaceDir, { readOnly: true }).pending.length, 0);
  });

  it("queues the missing active memories, removes their stamps, leaves KNOWLEDGE.md, audits counts only, is idempotent", async (t) => {
    const fx = fixture(t, { memories: [row(1), row(2), row(3), row(4, { status: "archived" }), row(5), row(6)], pending: [uuid(3)] });
    const snap = snapshotFor(fx);
    const knowledgeBefore = readFileSync(fx.knowledge, "utf8");
    const deps = { loadMemories: fx.loadMemories, gatewayRunning: stopped, now: T_SINCE + 1000, home: fx.root, stamp: "20261212T100000" };
    const first = await runKnowledgeAlign(opts(fx, ["--apply", "--snapshot", snap]), deps);
    assert.deepEqual(first.errors, []);
    assert.equal(first.agents[0].wouldRequeue, 2);
    assert.deepEqual([first.agents[0].applied.queued, first.agents[0].applied.unstamped], [3, 3], "2 new + 1 already pending");

    const pending = readKnowledgePendingSnapshot(fx.workspaceDir, { readOnly: true }).pending;
    assert.deepEqual(pending.map((p) => p.memoryId).sort(), [uuid(2), uuid(3), uuid(5)].sort());
    assert.equal(pending.filter((p) => p.memoryId === uuid(3)).length, 1, "no duplicate");
    assert.equal(pending.find((p) => p.memoryId === uuid(2)).reason, "knowledge-align");
    assert.equal(readFileSync(fx.knowledge, "utf8"), knowledgeBefore, "KNOWLEDGE.md untouched");

    // The nightly run skips stamped memories: the requeued ones must be free now.
    for (const n of [2, 3, 5]) assert.equal(isKnowledgePromoted(fx.workspaceDir, fx.workspaceDir, "agent-a", uuid(n), null), false);
    for (const n of [1, 4, 6]) assert.equal(isKnowledgePromoted(fx.workspaceDir, fx.workspaceDir, "agent-a", uuid(n), null), true, "found, inactive and old stay stamped");
    const state = JSON.parse(readFileSync(join(fx.workspaceDir, "run-state.json"), "utf8"));
    assert.equal(state.other, "keep");
    assert.equal(state.promotedKnowledge[fx.key].count, state.promotedKnowledge[fx.key].ids.length);
    assert.ok(!(uuid(2) in state.promotedKnowledge[fx.key].promotedAt));

    const audit = readFileSync(join(fx.base, "..", ".adaptive-learning", "destructive-ops.jsonl"), "utf8");
    assert.match(audit, /"op":"knowledge-align","phase":"started"/);
    assert.match(audit, /"phase":"committed"/);
    for (const n of [1, 2, 3, 4, 5, 6]) assert.ok(!audit.includes(uuid(n)) && !audit.includes(TEXTS[n].split(" ")[0]), "audit holds no ids or texts");
    const backup = join(fx.workspaceDir, ".adaptive-learning", "knowledge-align-20261212T100000");
    assert.ok(existsSync(join(backup, "run-state.json")) && existsSync(join(backup, "knowledge-pending.json")));
    assert.ok(JSON.parse(readFileSync(join(backup, "run-state.json"), "utf8")).promotedKnowledge[fx.key].ids.includes(uuid(2)), "backup holds the old stamps");

    const second = await runKnowledgeAlign(opts(fx, ["--apply", "--snapshot", snap]), { ...deps, stamp: "20261212T100100" });
    assert.deepEqual(second.errors, []);
    assert.equal(second.agents[0].wouldRequeue, 0);
    assert.equal(second.agents[0].alreadyPending, 0);
    assert.equal(second.agents[0].applied.queued, 0);
    assert.equal(readKnowledgePendingSnapshot(fx.workspaceDir, { readOnly: true }).pending.length, 3);
    assert.equal(existsSync(join(fx.workspaceDir, ".adaptive-learning", "knowledge-align-20261212T100100")), false, "nothing to do, no backup");
  });

  it("N61-A-3 with a running gateway it writes only into workspaces that are copies too", async (t) => {
    const fx = fixture(t);
    const home = join(fx.root, "home");
    const state = join(home, ".openclaw");
    mkdirSync(state, { recursive: true });
    const copy = makeTempDir("plur1bus-kalign-copy-");
    const agents = (workspace) => ({ entries: { "agent-a": { workspace } } });
    writeFileSync(join(state, "openclaw.json"), JSON.stringify({ agents: agents(fx.workspaceDir) }));
    const args = ["--apply", "--allow-running-gateway", "--snapshot", snapshotFor(fx)];
    const running = () => ({ running: true, systemd: "active", processes: [], unreadable: 0 });
    const run = (workspace) => {
      writeFileSync(fx.config, JSON.stringify({ agents: agents(workspace) }));
      return runKnowledgeAlign(opts(fx, args), { loadMemories: fx.loadMemories, gatewayRunning: running, now: T_SINCE + 1000, home });
    };
    const statePath = join(fx.workspaceDir, "run-state.json");
    const before = readFileSync(statePath, "utf8");
    // The live workspace itself, a folder around it and one in the state directory.
    for (const workspace of [fx.workspaceDir, fx.root, join(state, "workspace-x")]) {
      await assert.rejects(run(workspace), /workspace of agent agent-a belongs to the live installation/);
    }
    assert.equal(readFileSync(statePath, "utf8"), before);
    assert.equal(existsSync(join(fx.workspaceDir, ".adaptive-learning", "knowledge-pending.json")), false);
    writeFileSync(join(state, "openclaw.json"), JSON.stringify({ agents: agents("relative") }));
    await assert.rejects(run(copy), /workspace of agent agent-a in the live config is unknown/);
    writeFileSync(join(state, "openclaw.json"), JSON.stringify({ agents: agents(join(home, "live")) }));
    const report = await run(fx.workspaceDir);
    assert.deepEqual(report.errors, []);
    assert.ok(report.agents[0].applied.unstamped > 0, "a copy is written");
  });

  it("N61-A-3 the stamps are removed under the lock of run-state.json", (t) => {
    const fx = fixture(t);
    const statePath = join(fx.workspaceDir, "run-state.json");
    // The job that holds the lock writes its own part just before it lets go.
    const holder = `import { withRegistryLock } from ${JSON.stringify(new URL("../lib/registry-lock.js", import.meta.url).href)};
      import { readFileSync, writeFileSync } from "node:fs";
      const [path] = process.argv.slice(-1);
      withRegistryLock(path + ".lock", () => {
        const state = JSON.parse(readFileSync(path, "utf8"));
        process.stdout.write("held\\n");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
        writeFileSync(path, JSON.stringify({ ...state, job: "done" }));
      });`;
    const child = spawnTracked(t, process.execPath, ["--input-type=module", "-e", holder, statePath], { stdio: ["ignore", "pipe", "inherit"] });
    return new Promise((resolve, reject) => {
      child.on("error", reject);
      const closed = new Promise((done) => child.on("close", done));
      child.stdout.once("data", async () => {
        try {
          const analysis = await analyzeAgent({ agentId: fx.agentId, workspaceDir: fx.workspaceDir, perRunLimit: 2, knowledgeMaxTokens: 4000 },
            opts(fx), { loadMemories: fx.loadMemories, now: T_SINCE + 1000 });
          const done = applyAgent({ agentId: fx.agentId, workspaceDir: fx.workspaceDir }, analysis, { base: fx.base, snapshot: "" }, { stamp: "x" });
          await closed;
          const state = JSON.parse(readFileSync(statePath, "utf8"));
          assert.equal(state.job, "done", "the write of the other job stands");
          assert.ok(done.unstamped > 0);
          assert.ok(!state.promotedKnowledge[fx.key].ids.includes(uuid(2)), "and so does the removal");
          resolve();
        } catch (error) { reject(error); }
      });
    });
  });

  it("N59-A-11 the backup of a shared workspace holds the state from before the run", async (t) => {
    const fx = fixture(t);
    const statePath = join(fx.workspaceDir, "run-state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.promotedKnowledge[`schicht15:${fx.workspaceDir}:agent-b`] = state.promotedKnowledge[fx.key];
    writeFileSync(statePath, JSON.stringify(state));
    const config = JSON.parse(readFileSync(fx.config, "utf8"));
    config.agents.entries["agent-b"] = { workspace: fx.workspaceDir };
    writeFileSync(fx.config, JSON.stringify(config));
    mkdirSync(join(fx.base, "agent-b"));
    const snap = snapshotFor(fx);
    mkdirSync(join(snap, "memory", "lancedb-namespaced", "agent-b"), { recursive: true });
    const report = await runKnowledgeAlign(opts(fx, ["--agent", "agent-b", "--apply", "--snapshot", snap]),
      { loadMemories: fx.loadMemories, gatewayRunning: stopped, now: T_SINCE + 1000, home: fx.root, stamp: "20261223T100000" });
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.agents.map((agent) => agent.applied.backup), Array(2).fill(".adaptive-learning/knowledge-align-20261223T100000"));
    const backup = join(fx.workspaceDir, ".adaptive-learning", "knowledge-align-20261223T100000", "run-state.json");
    assert.deepEqual(JSON.parse(readFileSync(backup, "utf8")), state);
  });

  it("fills only the free queue slots and keeps the rest stamped for the next run", async (t) => {
    const fx = fixture(t);
    const filler = Array.from({ length: PENDING_CAP - 1 }, (_, i) => `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`);
    writeFileSync(join(fx.workspaceDir, ".adaptive-learning", "knowledge-pending.json"), JSON.stringify({
      schema: 2, pending: filler.map((id) => ({ key: `other:${id}`, sourceAgent: "other", memoryId: id, queuedAt: "2026-12-01T00:00:00Z", importance: 0.9 })),
    }));
    const analysis = await analyzeAgent({ agentId: "agent-a", workspaceDir: fx.workspaceDir, perRunLimit: 2 }, { since: "2026-10-30" }, { loadMemories: fx.loadMemories, now: T_SINCE + 1000 });
    assert.equal(analysis.counts.wouldRequeue, 1);
    assert.equal(analysis.counts.deferredByQueueCap, 3);
    const snap = snapshotFor(fx);
    const report = await runKnowledgeAlign(opts(fx, ["--apply", "--snapshot", snap]), { loadMemories: fx.loadMemories, gatewayRunning: stopped, now: T_SINCE + 1000, home: fx.root });
    assert.deepEqual(report.errors, []);
    assert.equal(report.agents[0].applied.queued, 1);
    assert.equal(readKnowledgePendingSnapshot(fx.workspaceDir, { readOnly: true }).pending.length, PENDING_CAP);
    const state = JSON.parse(readFileSync(join(fx.workspaceDir, "run-state.json"), "utf8"));
    assert.equal(Object.keys(state.promotedKnowledge[fx.key].promotedAt).length, 5, "1 of 6 stamps removed, the deferred ones stay");
  });
});
