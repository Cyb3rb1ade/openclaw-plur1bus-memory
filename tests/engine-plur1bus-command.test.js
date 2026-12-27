/**
 * tests/engine-plur1bus-command.test.js — PR-03f.
 *
 * The command runner is the deny-by-classification chokepoint and the home of
 * the 19 internal job runners. This pins the boundary; behaviour is covered by
 * the existing command tests.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { INTERNAL_JOB_NAMES } from "../engine/jobs/job-specs.js";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { readRuntimeSources } from "./helpers/runtime-sources.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const { engine } = readRuntimeSources();
const source = engine.plur1busCommand;
const jobBodiesSource = engine.internalJobBodies;

const INTERNAL_JOBS = [
  "consolidate-daily", "classify-recent", "auto-accept-stale", "rem-dream",
  "skill-miner", "skill-benefit-backfill", "afterthought", "persona-evolve",
  "reminder-dispatch", "discover-semantic-links", "gc-run", "embedding-drain",
  "emotion-refine", "feedback-report", "proactive-check", "meta-reflect",
  "episodes-rebuild", "post-turn-refine", "supersession-scan",
];

describe("engine/commands/plur1bus-command", () => {
  it("exports a factory", () => {
    assert.equal(typeof createPlur1busCommandRunner, "function");
  });

  it("does not mention the OpenClaw api surface", () => {
    assert.doesNotMatch(source, /(?<![.\w$/-])api\s*\./);
  });

  it("still handles all 19 internal job names", () => {
    for (const job of INTERNAL_JOBS) {
      assert.ok(INTERNAL_JOB_NAMES.includes(job), `internal job ${job} must survive the move`);
    }
  });

  it("still has a subKey branch for each internal job in the moved bodies", () => {
    for (const job of INTERNAL_JOBS) {
      assert.match(
        jobBodiesSource,
        new RegExp(`subKey === "${job}"`),
        `internal job ${job} must have a subKey branch in internal-job-bodies.js`,
      );
    }
  });

  it("checks authorization before dispatching an action", async () => {
    const denial = { text: "denied" };
    // The store is the first thing every action behind the check opens.
    const dispatched = new Error("dispatched");
    const run = (allowed) => createPlur1busCommandRunner({
      cfg: {}, host: { configPath: () => "" }, checkArgsLength: () => null, parsePlur1busArgs: (command) => command.args.split(" "),
      knownPlur1busActions: new Set(["internal", "curation", "status"]), obsidianActionNames: new Set(),
      resolveRegisteredMemoryContext: () => ({ agentId: "main", chatKind: "private" }), resolveCronMemoryContext: () => ({}),
      isDestructiveAction: (action) => action === "curation", isSensitiveChatRead: (action) => action === "status",
      workspacePolicyGuard: { decision: () => ({ allowed: true }) }, checkAuth: () => (allowed ? null : denial),
      getNeoStore: () => { throw dispatched; },
    });
    for (const args of [...INTERNAL_JOBS.map((job) => `internal ${job}`), "curation resolve x keep", "status"]) {
      assert.equal(await run(false)({ agentId: "main", args }), denial, args);
      await assert.rejects(run(true)({ agentId: "main", args }), dispatched, args);
    }
  });

  it("rem-dream's abandonment diary honours the narrative config's opt-out and timezone (fix round 1, item 2 & 3)", () => {
    assert.match(jobBodiesSource, /dreamNarrativeCfg\?\.diary === false/, "diary-disabled must be read from dreamNarrativeCfg");
    assert.match(
      jobBodiesSource,
      /setDiaryTarget\(diaryDisabled \? null : \(memoryCtx\?\.workspaceDir \|\| null\), \{/,
      "the diary target must become null when the diary is disabled",
    );
    assert.match(jobBodiesSource, /timezone: dreamNarrativeCfg\?\.timezone \?\? null/, "the configured timezone must reach the job context");
    assert.match(jobBodiesSource, /disabled: diaryDisabled/, "the disabled flag must reach the job context so an abandonment records diary_disabled, not no_workspace");
  });
});

for (const kind of ["morning", "evening"]) it(kind + " passes the true switch value to the level gate and honors explicit false", async () => {
  const calls = [];
  const run = createPlur1busCommandRunner({
    obsidianBridgeCfg: { [kind + "Review"]: { enabled: false } },
    experienceGate: { enabled(...args) { calls.push(args); return true; } },
    checkArgsLength: () => null, parsePlur1busArgs: () => ["obsidian", kind + "-review"],
  });
  const result = await run({ agentId: "reviewer", origin: "cron" });
  assert.deepEqual(calls, [["reviewer", kind + "Review", false]]);
  assert.deepEqual(result.reviewRun, { ok: false, code: "review_disabled" });
  assert.equal(result.text, "NO_REPLY");
});

for (const tokens of [["morning_review"], ["--verbose", "evening-review"], ["--agent", "reviewer", "evening_deep_review"]]) {
  it("T5-18 applies the level gate to obsidian " + tokens.join(" "), async () => {
    const run = createPlur1busCommandRunner({
      experienceGate: { enabled: () => false }, checkArgsLength: () => null,
      parsePlur1busArgs: () => ["obsidian", ...tokens],
    });
    const reply = await run({ agentId: "reviewer", origin: "cron" });
    assert.deepEqual(reply.reviewRun, { ok: false, code: "review_disabled" });
  });
}

it("V1-6 setup crons keeps the gateway responsive while the child awaits a callback", async t => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { makeTempDir } = await import("./helpers/temp-dir.js");
  const root = makeTempDir("setup-crons-");
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/setup-feature-crons.mjs"), `
    import { existsSync } from "node:fs";
    const until = Date.now() + 3000;
    while (!existsSync("answered") && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    console.log(JSON.stringify({ answered: existsSync("answered") }));
  `);
  const run = createPlur1busCommandRunner({
    __pluginDir: root, host: { configPath: () => "" }, cfg: {},
    checkArgsLength: () => null, parsePlur1busArgs: () => ["setup", "crons"], getNeoStore: () => ({}),
    knownPlur1busActions: new Set(["setup"]), obsidianActionNames: new Set(),
    resolveRegisteredMemoryContext: () => ({ agentId: "main", chatKind: "private" }),
    resolveCommandLocale: () => ({ lang: "en" }), checkAuth: () => null, isDestructiveAction: () => true,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) }, commandOption: () => "", formatJsonCommandResult: value => value,
  });
  const timer = setTimeout(() => writeFileSync(join(root, "answered"), ""), 50);
  t.after(() => clearTimeout(timer));
  assert.deepEqual(await run({ agentId: "main" }), { answered: true });
});

it("O-15 curation resolve and drop-injected fail closed on missing audit and recover on retry", async () => {
  const { mkdirSync, rmSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { createNeoStore } = await import("../lib/neo-arch.js");
  const { makeTempDir } = await import("./helpers/temp-dir.js");
  const {
    completePendingConfirmation, rememberPendingConfirmation, resolveConfirmationIdentity,
  } = await import("../engine/commands/command-helpers.js");
  const baseDbPath = makeTempDir("o15-db-");
  const workspaceDir = makeTempDir("o15-ws-");
  const store = createNeoStore(baseDbPath, workspaceDir);
  store.appendBehaviorCards([
    { id: "beh_o15_1", agentId: "main", workspaceKey: workspaceDir, scope: "agent-private", status: "conflict", statement: "Keep this rule" },
    { id: "beh_o15_inj", agentId: "main", workspaceKey: workspaceDir, scope: "agent-private", status: "conflict", statement: "<relevant-memories>injected</relevant-memories>" },
  ]);
  const confirmationStore = new Map();
  const confirmationIndex = new Map();
  let tokens = [];
  const run = createPlur1busCommandRunner({
    baseDbPath, cfg: {}, host: { configPath: () => "" },
    checkArgsLength: () => null, parsePlur1busArgs: () => tokens,
    getNeoStore: () => store, knownPlur1busActions: new Set(["curation"]), obsidianActionNames: new Set(),
    resolveRegisteredMemoryContext: () => ({ agentId: "main", workspaceDir, chatKind: "private", userId: "u1", chatId: "c1", userPrincipal: "telegram:u1" }),
    resolveCommandLocale: () => ({ lang: "en" }), checkAuth: () => null, isDestructiveAction: () => true,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) }, commandOption: () => "",
    formatJsonCommandResult: (value) => value, neoRequester: () => ({ agentId: "main", workspaceKey: workspaceDir }),
    findNeoRecord: (s, id) => s.maintenance.readBehaviorCards(100).find((r) => r.id === id) || null,
    resolveConfirmationIdentity, rememberPendingConfirmation, completePendingConfirmation,
    confirmationStore, confirmationIndex,
  });
  const auditFile = join(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
  mkdirSync(auditFile, { recursive: true });

  // curation resolve: commits state, reports audit_missing, recovers only the audit on retry.
  tokens = ["curation", "resolve", "beh_o15_1", "keep"];
  const resolveFailed = await run({ agentId: "main", workspaceDir });
  assert.deepEqual(resolveFailed, { ok: false, committed: true, reason: "audit_missing" });
  rmSync(auditFile, { recursive: true });
  const resolveRecovered = await run({ agentId: "main", workspaceDir });
  assert.deepEqual(resolveRecovered, { ok: true, recovered: true });
  assert.match(readFileSync(auditFile, "utf8"), /"curation\.resolve"/);

  // curation drop-injected + confirm: blocks audit dir, reports audit_missing, recovers via retry.
  tokens = ["curation", "drop-injected"];
  const preview = await run({ agentId: "main", workspaceDir });
  const nonce = String(preview.text || "").match(/confirm\s+(\S+)/)?.[1];
  assert.ok(nonce, "expected drop-injected confirmation nonce");
  rmSync(auditFile);
  mkdirSync(auditFile, { recursive: true });
  tokens = ["curation", "confirm", nonce];
  const dropFailed = await run({ agentId: "main", workspaceDir });
  assert.deepEqual(dropFailed, { ok: false, committed: true, reason: "audit_missing" });
  rmSync(auditFile, { recursive: true });
  tokens = ["curation", "drop-injected"];
  const dropRecovered = await run({ agentId: "main", workspaceDir });
  assert.deepEqual(dropRecovered, { ok: true, recovered: true });
  assert.match(readFileSync(auditFile, "utf8"), /"curation\.drop_injected"/);
});

it("N19-3-1 plur1bus-command forwards obsidianMemoryCtx.workspaceDir to vault confirmation, handler, and Neo store", async () => {
  const { recordOwnedVaultConfirmation } = await import("../lib/obsidian-vault-authority.js");
  const baseDbPath = makeTempDir("n19-3-1-db-");
  const wsMain = makeTempDir("n19-3-1-main-");
  const wsOther = makeTempDir("n19-3-1-other-");
  const memoryCtx = {
    agentId: "main",
    workspaceDir: wsMain,
    workspaceKey: "main",
    workspaceIdentity: "workspace:v1:main",
    chatKind: "private",
    userId: "owner",
    chatId: "owner",
    conversationPrincipal: "conv:main",
    userPrincipal: "user:v1:owner",
  };
  recordOwnedVaultConfirmation({
    vaultPath: wsMain,
    baseDbPath,
    memoryCtx,
    confirmationValidated: true,
    confirmationNonce: "11111111-1111-4111-8111-111111111111",
  });

  for (const [label, obsidianBridgeCfg] of [
    ["workspace-as-vault without vaultPath", { enabled: true, mode: "apply", allowWrite: true }],
    ["multiple workspaces[] matched by path", {
      enabled: true, mode: "apply", allowWrite: true,
      workspaces: [{ id: "projekt-a", path: wsOther }, { id: "projekt-b", path: wsMain }],
    }],
    ["single foreign workspaces[] entry", {
      enabled: true, mode: "apply", allowWrite: true,
      workspaces: [{ id: "bernhardine", agent_id: "bernhardine", path: wsOther }],
    }],
  ]) {
    let seenHandlerCtx = null;
    let seenStoreArgs = null;
    const run = createPlur1busCommandRunner({
      baseDbPath,
      cfg: {},
      obsidianBridgeCfg,
      host: { configPath: () => "", stateDir: baseDbPath, logger: { info() {}, warn() {}, debug() {} } },
      checkArgsLength: () => null,
      parsePlur1busArgs: () => ["review", "show"],
      getNeoStore: (args) => {
        seenStoreArgs = args;
        return { readCandidates: () => [], readBehaviorCards: () => [] };
      },
      knownPlur1busActions: new Set(["obsidian", "review"]),
      obsidianActionNames: new Set(["review"]),
      resolveRegisteredMemoryContext: async () => memoryCtx,
      resolveCommandLocale: () => ({ lang: "de" }),
      checkAuth: () => null,
      isDestructiveAction: () => false,
      workspacePolicyGuard: { decision: () => ({ allowed: true }) },
      commandOption: () => "",
      formatJsonCommandResult: (value) => value,
      neoRequester: () => ({ agentId: "main", workspaceKey: "main" }),
      confirmationStore: new Map(),
      confirmationIndex: new Map(),
      registeredObsidianCommandHandler: async (_tokens, ctx) => {
        seenHandlerCtx = ctx;
        await ctx.loadRecords();
        return { text: "ok" };
      },
    });
    // Chat commands (Telegram/Discord) omit commandCtx.workspaceDir
    const res = await run({ agentId: "main", channel: "telegram", userId: "owner", chatId: "owner" });
    assert.deepEqual(res, { text: "ok" }, label);
    assert.equal(seenHandlerCtx.workspaceDir, wsMain, label);
    assert.equal(seenHandlerCtx.vaultConfirmed, true, label);
    assert.equal(seenStoreArgs.workspaceDir, wsMain, label);
    assert.equal(seenStoreArgs.agentId, "main", label);
  }
});

it("N33-1-1 missing cron option values stop before invoking setup", async () => {
  const { commandOption } = await import("../engine/runtime/env-config.js");
  const run = createPlur1busCommandRunner({
    host: { configPath: () => "" }, cfg: {},
    checkArgsLength: () => null, parsePlur1busArgs: ctx => ctx.args.split(" "), getNeoStore: () => ({}),
    knownPlur1busActions: new Set(["setup"]), obsidianActionNames: new Set(),
    resolveRegisteredMemoryContext: () => ({ agentId: "main", chatKind: "private" }),
    resolveCommandLocale: () => ({ lang: "en" }), checkAuth: () => null, isDestructiveAction: () => true,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) }, commandOption,
    get __pluginDir() { return "/missing-setup-script"; },
  });
  for (const suffix of ["--agent", "--agent --account primary", "--agent main --account", "--agent main --agent"]) {
    assert.match((await run({ agentId: "main", args: "setup crons " + suffix })).text, /value for each option/);
  }
});

it("N34-1-2 chat forwards the dry run and refuses unrecognized arguments", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { makeTempDir } = await import("./helpers/temp-dir.js");
  const root = makeTempDir("setup-preview-");
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/setup-feature-crons.mjs"), "console.log(JSON.stringify(process.argv.slice(2)))");
  const run = createPlur1busCommandRunner({
    __pluginDir: root, host: { configPath: () => "" }, cfg: {},
    checkArgsLength: () => null, parsePlur1busArgs: ctx => ctx.args.split(" "), getNeoStore: () => ({}),
    knownPlur1busActions: new Set(["setup"]), obsidianActionNames: new Set(),
    resolveRegisteredMemoryContext: () => ({ agentId: "main", chatKind: "private" }),
    resolveCommandLocale: () => ({ lang: "en" }), checkAuth: () => null, isDestructiveAction: () => true,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) }, formatJsonCommandResult: value => value,
  });
  const call = suffix => run({ agentId: "main", args: "setup crons " + suffix });
  assert.deepEqual(await call("--agent main --dry-run --account bot"), ["--json", "--agent", "main", "--dry-run", "--account", "bot"]);
  for (const suffix of ["--agent=main", "--dryrun", "main", "--account a --account b"]) {
    assert.match((await call(suffix)).text, /Cron jobs are unchanged/);
  }
});
