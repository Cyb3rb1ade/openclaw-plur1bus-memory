import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { makeTempDir } from "./helpers/temp-dir.js";
import {
  commandLineNeedsAdminScope,
  gatewayScopesOf,
  isDestructiveAction,
  isHumanTurn,
  isSkillWorkshopAction,
  mayUseSkillWorkshopAdmin,
  parseNeoMigrationCommand,
  requiresHumanTurn,
} from "../lib/command-origin.js";
import {
  executeFeatureCronCli,
  executePluginCommandCli,
  gatewayClientScopesOf,
} from "../lib/setup/feature-cron-plugin-runtime.js";

const VECTOR_DIM = 384;
const PROPOSAL_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const WORKSHOP_ID = "verify-workshop-releases-20261209";
const REVISION = "c".repeat(64);

const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) {
    return { baseSessionKey: value, threadId: "" };
  },
  normalizeOptionalAccountId(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
  normalizeMessageChannel(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
});

test("command-origin helpers: the gated set, the human-turn rule and the scope rule", () => {
  for (const [action, sub, tokens] of [
    ["forget", "", ["forget"]], ["correct", "", ["correct"]], ["enable", "", ["enable"]], ["disable", "", ["disable"]],
    ["setup", "", ["setup"]], ["persona", "accept", ["persona", "accept"]], ["critical", "accept", ["critical", "accept"]],
    ["temperament", "feurig", ["temperament", "feurig"]], ["curation", "resolve", ["curation", "resolve"]],
    ["curation", "apply-conflict", ["curation", "apply-conflict"]], ["curation", "confirm", ["curation", "confirm"]],
    ["reminder", "delete", ["reminder", "delete"]], ["reminders", "cancel", ["reminders", "cancel"]],
    ["skills", "approve", ["skills", "approve"]], ["skills", "reject", ["skills", "reject"]], ["skills", "restore", ["skills", "restore"]], ["skills", "confirm", ["skills", "confirm"]],
  ]) {
    assert.equal(requiresHumanTurn(action, sub, tokens), true, `${action} ${sub}`);
  }
  for (const [action, sub] of [["status", ""], ["skills", "review"], ["skills", "list"], ["skills", "host"], ["persona", ""], ["temperament", ""], ["internal", "consolidate-daily"], ["reminder", "list"]]) {
    assert.equal(requiresHumanTurn(action, sub, [action, sub]), false, `${action} ${sub}`);
  }
  assert.equal(isHumanTurn({ origin: "user", background: false }), true);
  for (const agent of [undefined, null, {}, { origin: "user" }, { origin: "user", background: true }, { origin: "subagent", background: false }, { origin: "system", background: true }, { origin: "cron", background: true }]) {
    assert.equal(isHumanTurn(agent), false, JSON.stringify(agent));
  }
  assert.equal(isSkillWorkshopAction("skills", "approve"), true);
  assert.equal(isSkillWorkshopAction("skills", "restore"), true);
  assert.equal(isSkillWorkshopAction("skills", "review"), false);
  assert.equal(isSkillWorkshopAction("skills", "host"), false);
  // null = not a Gateway caller; an array (even empty) = a Gateway client with exactly those scopes
  assert.equal(gatewayScopesOf({}), null);
  assert.deepEqual(gatewayScopesOf({ gatewayClientScopes: ["operator.write", 3] }), ["operator.write"]);
  assert.equal(mayUseSkillWorkshopAdmin({}), true);
  assert.equal(mayUseSkillWorkshopAdmin({ gatewayClientScopes: [] }), false);
  assert.equal(mayUseSkillWorkshopAdmin({ gatewayClientScopes: ["operator.read", "operator.write"] }), false);
  assert.equal(mayUseSkillWorkshopAdmin({ gatewayClientScopes: ["operator.admin"] }), true);
  assert.deepEqual(gatewayClientScopesOf(undefined), []);
  assert.deepEqual(gatewayClientScopesOf({ connect: { scopes: ["operator.write"] } }), ["operator.write"]);
  for (const line of ["/plur1bus skills approve x", "/plur1bus_skills approve x", "/PLUR1BUS SKILLS Reject x", "/plur1bus skills confirm n", "/plur1bus skills restore x"]) {
    assert.equal(commandLineNeedsAdminScope(line), true, line);
  }
  for (const line of ["/plur1bus skills review", "/plur1bus skills host", "/plur1bus status", "/memory skills approve", "/forget x"]) {
    assert.equal(commandLineNeedsAdminScope(line), false, line);
  }
});

test("command-origin: level writes and setup need a person-typed turn, the level overview does not", () => {
  const line = (...tokens) => [tokens[0], ...tokens.slice(1)];
  for (const args of [["aware"], ["reset"], ["aware", "agent", "main"], ["confirm", "x"], ["cancel", "x"], ["status", "extra"]]) {
    const tokens = line("level", ...args);
    assert.equal(isDestructiveAction("level", args[0], tokens), true, args.join(" "));
    assert.equal(requiresHumanTurn("level", args[0], tokens), true, args.join(" "));
  }
  for (const args of [[], ["status"], ["list"], ["Übersicht"], ["help"], ["?"]]) {
    const tokens = line("level", ...args);
    assert.equal(isDestructiveAction("level", args[0] ?? "", tokens), false, args.join(" ") || "(bare)");
  }
  assert.equal(requiresHumanTurn("setup", "alive", ["setup", "alive"]), true);
});

test("command-origin: the Neo migration is recognised in every spelling, and only a clean dry run reads", () => {
  const parse = (line) => parseNeoMigrationCommand(line.split(" "));
  const needsPerson = (line) => {
    const tokens = line.split(" ");
    return requiresHumanTurn(tokens[0].toLowerCase(), tokens[1].toLowerCase(), tokens);
  };
  for (const line of ["neo workspaces migrate", "neo workspaces Migrate", "NEO Workspaces MIGRATE --verbose", "neo workspaces migrate —dry-run", "neo workspaces migrate --dry-run extra", "neo workspaces migrate --backup-dir --verbose"]) {
    assert.equal(needsPerson(line), true, line);
    assert.equal(parse(line).dryRun, false, line);
  }
  for (const line of ["neo workspaces migrate --dry-run", "Neo workspaces Migrate --Dry-Run --VERBOSE"]) {
    assert.equal(needsPerson(line), false, line);
    assert.equal(parse(line).dryRun, true, line);
  }
  assert.deepEqual(parse("neo workspaces migrate --Backup-Dir /Bak/Neo"), { dryRun: false, verbose: false, backupDir: "/Bak/Neo", unknown: 0 });
  assert.equal(parse("neo workspaces"), null);
  assert.equal(parse("memory workspaces migrate"), null);
});

test("CLI: the scope it asks for follows the command, feature cron asks admin only for skill-miner and falls back", async () => {
  const seen = [];
  const callGateway = async (method, _opts, _params, extra) => {
    seen.push([method, extra.scopes]);
    return { reply: { text: "ok" } };
  };
  await executePluginCommandCli({ agentId: "agent-a", sessionKey: "agent:agent-a:telegram:default:direct:1", command: "/plur1bus skills approve x", callGateway, write() {} });
  await executePluginCommandCli({ agentId: "agent-a", sessionKey: "agent:agent-a:telegram:default:direct:1", command: "/plur1bus status", callGateway, write() {} });
  assert.deepEqual(seen.map(([, scopes]) => scopes), [["operator.admin"], ["operator.write"]]);
  seen.length = 0;
  await executeFeatureCronCli({ agentId: "agent-a", feature: "gc-run", callGateway, write() {} });
  await executeFeatureCronCli({ agentId: "agent-a", feature: "skill-miner", callGateway, write() {} });
  assert.deepEqual(seen.map(([, scopes]) => scopes), [["operator.write"], ["operator.admin"]]);
  seen.length = 0;
  const refusing = async (method, _opts, _params, extra) => {
    seen.push(extra.scopes);
    if (extra.scopes[0] === "operator.admin") throw new Error("missing scope: operator.admin");
    return { reply: { text: "ok" } };
  };
  await executeFeatureCronCli({ agentId: "agent-a", feature: "skill-miner", callGateway: refusing, write() {} });
  assert.deepEqual(seen, [["operator.admin"], ["operator.write"]]);
});

function createApi(baseDbPath, workspaceDir) {
  const commands = [];
  const methods = new Map();
  return {
    config: { workspaceDir },
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
      autoCapture: false,
      autoRecall: false,
      neo: { enabled: false },
      merging: { enabled: false },
      skillMiner: { enabled: true },
      security: { allowedUserIds: ["12345"] },
      obsidianBridge: { enabled: false },
      featureCronSetup: { auto: false },
      gc: { enabled: false },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    runtime: { llm: null, agent: { async resolveAgentWorkspaceDir(config) { return config?.workspaceDir || baseDbPath; } } },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerGatewayMethod(name, handler, options) { methods.set(name, { handler, options }); },
    registerCli() {},
    registerTool() {},
    registerService() {},
    on() {},
    _commands: commands,
    _methods: methods,
  };
}

async function workshopHarness(t, label) {
  const baseDbPath = makeTempDir("origin-726-db-");
  const workspaceDir = makeTempDir("origin-726-ws-");
  t.after(() => {
    rmSync(baseDbPath, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });
  mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
  writeFileSync(join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
    id: PROPOSAL_ID,
    skillName: "verify-workshop-releases",
    skillTitle: "Verify Workshop Releases",
    description: "Use the Workshop checklist",
    instructions: "Run it",
    examples: ["verify"],
    agentId: "agent-a",
    status: "pending_review",
    evidence: { memoryIds: [], score: 4, llmConfidence: 0.9, grade: "corroborated" },
    openClawWorkshop: { proposalId: WORKSHOP_ID, revisionHash: REVISION, status: "pending" },
  })}\n`);
  const calls = [];
  const skillWorkshop = {
    async inspectProposal(input) {
      calls.push("inspect");
      return { proposalId: WORKSHOP_ID, revisionHash: REVISION, status: "pending", skillName: "verify-workshop-releases" };
    },
    async applyProposal() {
      calls.push("apply");
      return { proposalId: WORKSHOP_ID, status: "applied", targetSkillFile: join(workspaceDir, "skills", "verify-workshop-releases", "SKILL.md") };
    },
    async rejectProposal() {
      calls.push("reject");
      return { proposalId: WORKSHOP_ID, status: "rejected" };
    },
  };
  const pluginModule = await import(`../index.js?origin-726=${label}-${Date.now()}`);
  const api = createApi(baseDbPath, workspaceDir);
  pluginModule.default.register(api, { importRouting: async () => routingCapability, skillWorkshop });
  const dmCtx = (args, extra = {}) => ({
    args,
    agentId: "agent-a",
    channel: "telegram",
    accountId: "default",
    from: "telegram:12345",
    to: "telegram:12345",
    senderId: "12345",
    userId: "12345",
    chatId: "telegram:12345",
    sessionKey: "agent:agent-a:telegram:direct:12345",
    config: { workspaceDir },
    workspaceDir,
    ...extra,
  });
  const runRpc = async (command, scopes) => {
    let outcome;
    const client = scopes === undefined ? undefined : { connect: { scopes } };
    await api._methods.get("plur1bus.command.run").handler({
      params: { agentId: "agent-a", sessionKey: "agent:agent-a:telegram:default:direct:12345", command },
      respond: (ok, payload, error) => { outcome = { ok, payload, error }; },
      client,
      context: {},
    });
    return outcome;
  };
  return { api, calls, dmCtx, runRpc, plur1bus: api._commands.find((command) => command.name === "plur1bus").handler };
}

test("plur1bus.command.run: a caller without operator.admin never reaches the Workshop admin client", async (t) => {
  const { calls, runRpc } = await workshopHarness(t, "rpc");
  const lines = [`/plur1bus skills approve ${PROPOSAL_ID}`, `/plur1bus skills reject ${PROPOSAL_ID}`, `/plur1bus_skills approve ${PROPOSAL_ID}`];
  for (const scopes of [undefined, [], ["operator.read"], ["operator.write"], ["operator.read", "operator.write"]]) {
    for (const line of lines) {
      const outcome = await runRpc(line, scopes);
      if (outcome.ok) assert.match(outcome.payload.reply.text, /^🔒/, `${JSON.stringify(scopes)} ${line}`);
    }
  }
  assert.deepEqual(calls, [], "neither inspect, apply nor reject ran for a write-only caller");
  const admin = await runRpc(`/plur1bus skills approve ${PROPOSAL_ID}`, ["operator.admin"]);
  assert.equal(admin.ok, true, JSON.stringify(admin));
  assert.deepEqual(calls, ["inspect", "apply"]);
});

test("plur1bus.command.run: skills review hands a write-only caller no usable path to confirm", async (t) => {
  const { calls, runRpc } = await workshopHarness(t, "nonce");
  const review = await runRpc("/plur1bus skills review", ["operator.write"]);
  const nonce = review.payload?.reply?.text?.match(/skills confirm ([0-9a-f-]{36})/i)?.[1];
  if (nonce) {
    const confirm = await runRpc(`/plur1bus skills confirm ${nonce}`, ["operator.write"]);
    assert.match(confirm.payload.reply.text, /^🔒/);
  }
  assert.deepEqual(calls, []);
});

test("a registered command carrying Gateway client scopes (webchat, control chat) needs operator.admin for skill approval", async (t) => {
  const { calls, dmCtx, plur1bus } = await workshopHarness(t, "gateway-chat");
  for (const scopes of [[], ["operator.write"]]) {
    for (const verb of ["approve", "reject"]) {
      const reply = await plur1bus(dmCtx(`skills ${verb} ${PROPOSAL_ID}`, { gatewayClientScopes: scopes }));
      assert.match(reply.text, /^🔒/, `${verb} ${JSON.stringify(scopes)}`);
    }
  }
  assert.deepEqual(calls, []);
  // a real channel turn (no Gateway scopes on the context) still works for the allowed owner
  const ok = await plur1bus(dmCtx(`skills approve ${PROPOSAL_ID}`));
  assert.match(ok.text, /approved|bestätigt/i);
  assert.deepEqual(calls, ["inspect", "apply"]);
});

test("plur1bus.feature.run: the client scopes reach the command context (the skill-miner job reads them)", async (t) => {
  const { api } = await workshopHarness(t, "feature");
  const handler = api._methods.get("plur1bus.feature.run").handler;
  assert.equal(api._methods.get("plur1bus.feature.run").options.scope, "operator.write");
  // the handler itself only records what the client holds; the job body reads it
  const { createFeatureCronGatewayHandler } = await import("../lib/setup/feature-cron-plugin-runtime.js");
  const seen = [];
  const probe = createFeatureCronGatewayHandler({ runFeatureCommand: async (ctx) => { seen.push(ctx.gatewayClientScopes); return { text: "ok" }; } });
  for (const client of [undefined, { connect: { scopes: ["operator.write"] } }, { connect: { scopes: ["operator.admin"] } }]) {
    await probe({ params: { agentId: "agent-a", feature: "skill-miner" }, respond() {}, client });
  }
  assert.deepEqual(seen, [[], ["operator.write"], ["operator.admin"]]);
  assert.equal(typeof handler, "function");
});

test("Engine-style routing: a subagent or missing AgentContext cannot run any behaviour-changing router action", async (t) => {
  const { createEngine } = await import("../engine/create-engine.js");
  const { createStubHost } = await import("../lib/host-services.js");
  const { internalsOf } = await import("../engine/internals.js");
  const tmpRoot = makeTempDir("origin-726-engine-");
  const workspaceDir = join(tmpRoot, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const host = createStubHost({
    stateDir: join(tmpRoot, "state"),
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    workspaceDir: async () => workspaceDir,
    runtime: { agent: { resolveAgentWorkspaceDir: async () => workspaceDir } },
    routing: async () => routingCapability,
  });
  const engine = createEngine(host, {
    baseDbPath: join(tmpRoot, "lancedb-namespaced"),
    embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
    autoCapture: false, autoRecall: false,
    neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  });
  // close the engine first, then remove the directory it lives in
  t.after(async () => {
    await engine.close({ budgetMs: 5_000 });
    rmSync(tmpRoot, { recursive: true, force: true });
  });
  const { registerChatCommands } = await import("../adapter/openclaw/register-commands.js");
  const { applyEpistemicStatusToLanceDb } = await import("../engine/store/memory-db.js");
  const { CORRECTION_PREVIEW_CHARS } = await import("../engine/runtime/constants.js");
  const { makeQuerySummarizer } = await import("../engine/runtime/env-config.js");
  const confirmations = await import("../engine/commands/command-helpers.js");
  const internals = internalsOf(engine);
  const bodies = registerChatCommands({
    ...internals,
    CORRECTION_PREVIEW_CHARS,
    api: { config: {}, registerCommand() {} },
    applyEpistemicStatusToLanceDb,
    completePendingConfirmation: confirmations.completePendingConfirmation,
    engineMemory: engine.memory,
    host,
    makeQuerySummarizer,
    parseConfirmationCommand: confirmations.parseConfirmationCommand,
    registerPluginCommand: () => {},
    registeredShareCard: null,
    rememberPendingConfirmation: confirmations.rememberPendingConfirmation,
    resolveConfirmationIdentity: confirmations.resolveConfirmationIdentity,
    runOperatorCommand: async () => ({ text: "" }),
    runPlur1busCommand: async () => ({ text: "" }),
  });
  Object.assign(internals.commandBodies, bodies);
  const principal = { agentId: "agent-a", channel: "telegram", accountId: "account-a", chat: { id: "chat-a", kind: "direct" }, trust: "proved" };
  const lines = [
    "persona accept", "persona regenerate", "critical accept 1", "critical reject 1", "temperament feurig",
    "curation resolve x", "curation apply-conflict x", "curation drop-injected x", "curation confirm x",
    "reminder delete x", "reminders cancel x", "forget something", "correct a zu b", "enable x", "disable x", "setup",
    "memory prune", "behavior promote x", "skills approve x", "skills reject x", "skills restore x", "skills confirm x",
    "workspace disable rev1", "workspace enable rev1", "obsidian review apply", "obsidian init workspaces",
  ];
  const agents = [undefined, { origin: "subagent", background: false }, { origin: "user", background: true }, { origin: "system", background: true }];
  for (const agent of agents) {
    for (const line of lines) {
      const reply = await engine.runCommand("plur1bus", line, principal, agent);
      assert.match(reply.text, /^🔒/, `${JSON.stringify(agent)} ${line}: ${reply.text}`);
    }
  }
});

test("the router refuses a mixed-case Neo migration outside a person's turn and never turns a misspelt dry run into a real one", async (t) => {
  const { dmCtx, plur1bus } = await workshopHarness(t, "neo-migrate");
  const missing = join(makeTempDir("origin-726-backup-"), "none");
  const run = async (line, extra) => (await plur1bus(dmCtx(`neo workspaces ${line}`, extra))).text;
  for (const line of [`migrate --backup-dir ${missing}`, `Migrate --backup-dir ${missing}`, `MIGRATE --Backup-Dir ${missing}`]) {
    assert.match(await run(line, { source: "cron" }), /^🔒/, line);
    // The person's own call reaches the migration, which then asks for the backup it was given.
    assert.match(await run(line), /Backup directory is not accessible/, line);
  }
  assert.match(await run("Migrate --Dry-Run"), /"dryRun": true/);
  for (const line of [`migrate —dry-run --backup-dir ${missing}`, `migrate --dryrun --backup-dir ${missing}`]) {
    assert.match(await run(line), /nothing was changed/, line);
  }
});
