// `/plur1bus memory|forget|correct …` hands the text after the action word to the same handlers as
// `/memory`, `/forget` and `/correct`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { readTombstonesFromRegistry } from "../lib/tombstone.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DIM = 384;
const AGENT = "agent-a";
const routing = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix: (value) => ({ baseSessionKey: value, threadId: "" }),
  normalizeOptionalAccountId: (value) => (typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined),
  normalizeMessageChannel: (value) => (typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined),
});

async function harness(t) {
  const embedPassage = LocalTransformersEmbeddingProvider.prototype.embedPassage;
  const embedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
  LocalTransformersEmbeddingProvider.prototype.embedPassage = async () => Array(DIM).fill(0.2);
  LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => Array(DIM).fill(0.2);
  t.after(() => {
    LocalTransformersEmbeddingProvider.prototype.embedPassage = embedPassage;
    LocalTransformersEmbeddingProvider.prototype.embedQuery = embedQuery;
  });
  const baseDbPath = join(makeTempDir("prefix-args-db-"), "lancedb-namespaced");
  const workspaceDir = makeTempDir("prefix-args-ws-");
  const plugin = await import(`../index.js?prefix-args=${randomUUID()}`);
  const id = randomUUID();
  const withDb = async (fn) => {
    const db = new plugin.MemoryDB(join(baseDbPath, AGENT), DIM);
    try { return await fn(db); } finally { await db.shutdown(); }
  };
  await withDb((db) => db.store({
    id, text: "Eva mag Kaffee.", vector: Array(DIM).fill(0.2), category: "fact", type: "preference",
    createdAt: Date.now(), storedBy: AGENT, agentId: AGENT, origin: "dm", trustLevel: "untrusted",
    status: "active", sourceMessageRole: "user",
  }));
  const commands = new Map();
  plugin.default.register({
    pluginConfig: {
      baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: DIM } },
      autoCapture: false, autoRecall: false, neo: { enabled: false }, merging: { enabled: false },
      obsidianBridge: { enabled: false }, featureCronSetup: { auto: false }, gc: { enabled: false }, criticalPush: { enabled: false },
    },
    config: { workspaceDir },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    runtime: { agent: { resolveAgentWorkspaceDir: async () => workspaceDir } },
    resolvePath: (value) => value,
    registerCommand: (command) => commands.set(command.name, command.handler),
    registerTool() {}, registerService() {}, on() {},
  }, { importRouting: async () => routing });
  const run = async (args, extra = {}) => (await commands.get("plur1bus")({
    args, agentId: AGENT, workspaceDir, config: { workspaceDir }, lang: "de",
    senderId: "7", channel: "telegram", accountId: "default", sessionKey: `agent:${AGENT}:main`,
    from: "telegram:7", to: "telegram:7", message: { from: { id: "7" }, chat: { id: "7", type: "private" } }, ...extra,
  })).text;
  return { id, run, baseDbPath, workspaceDir, card: (cardId = id) => withDb((db) => db.getById(cardId)) };
}
const nonceOf = (text) => /confirm ([0-9a-f-]{36})/i.exec(text)?.[1];

test("/plur1bus memory <query> searches, its record lookups stay", async (t) => {
  const { id, run } = await harness(t);
  const found = await run("memory Kaffee");
  assert.match(found, /Eva mag Kaffee\./);
  assert.ok(found.includes(id));
  assert.match(await run("memory explain no-such-record"), /Kein Neo-Eintrag von PLUR1BUS gefunden für no-such-record/);
  assert.match(await run("memory origin"), /Verwendung: \/plur1bus memory origin <id>/);
});

test("/plur1bus correct keeps the text as typed and knows trust and confirm", async (t) => {
  const { id, run, card } = await harness(t);
  assert.match(await run("correct trust observed Kaffee"), /untrusted → observed/);
  const announce = await run("correct Eva mag Kaffee. zu Eva mag Tee.\nUnd  Kakao.");
  assert.match(announce, /ALT:\n```\nEva mag Kaffee\.\n```\nNEU:\n```\nEva mag Tee\.\nUnd {2}Kakao\.\n```/);
  assert.equal((await card()).text, "Eva mag Kaffee.");
  assert.ok(nonceOf(announce));
  assert.doesNotMatch(await run(`correct confirm ${nonceOf(announce)}`), /Trennzeichen|vorbereitet/);
  assert.ok(id);
});

test("N59-G-2 correct previews the new text verbatim and marks a cut", async (t) => {
  const { run } = await harness(t);
  const exact = "20*30*40 A&B <5 __x__ ||1234||";
  assert.ok((await run(`correct Eva mag Kaffee. zu ${exact}`)).includes("```\n" + exact + "\n```"));
  const long = "x".repeat(400);
  assert.ok((await run(`correct Eva mag Kaffee. zu ${long}`)).includes("```\n" + "x".repeat(300) + "…\n```"));
});

test("/plur1bus forget confirm <nonce> forgets", async (t) => {
  const { run, card } = await harness(t);
  const nonce = nonceOf(await run("forget Kaffee"));
  assert.ok(nonce);
  assert.equal((await card()).status, "active");
  await run(`FORGET  confirm ${nonce}`);
  assert.equal((await card()).status, "deleted");
});

test("/plur1bus skills list and review show a workspace ledger without a new proposal", async (t) => {
  const { run, workspaceDir } = await harness(t);
  mkdirSync(join(workspaceDir, ".adaptive-learning"));
  writeFileSync(join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"), ["active", "activation_partial"].map((status, i) => `${JSON.stringify({
    id: randomUUID(), agentId: AGENT, skillName: `skill-${i}`, skillTitle: `Titel ${i}`, status, evidence: { memoryIds: [] },
  })}\n`).join(""));
  assert.match(await run("skills list"), /Titel 0[\s\S]*Titel 1/);
  assert.match(await run("skills review"), /Titel 1/);
});

// What runOperatorCommand and a Gateway client hand over: the named chat's identity, not its person.
const OPERATOR = { origin: "operator", source: "cli", gatewayClientScopes: ["operator.admin"] };
for (const [name, extra, decider] of [["an operator call", OPERATOR, "operator"], ["the chat", {}, "person"]]) {
  test(`N56-F-1 what ${name} decides is recorded as decided by the ${decider}`, async (t) => {
    const { id, run, card, baseDbPath, workspaceDir } = await harness(t);
    const by = (value) => (decider === "operator" ? assert.equal(value, "operator") : assert.match(value, /^(?:user:v1:[0-9a-f]{64}|7)$/));

    // Rights stay with the chat's owner: every step below succeeds either way.
    await run(`correct confirm ${nonceOf(await run("correct trust trusted Kaffee", extra))}`, extra);
    const trusted = await card();
    assert.equal(trusted.epistemicStatus, "trusted");
    by(trusted.epistemicStatusActor);
    assert.equal(trusted.epistemicStatusReason, `${decider === "operator" ? "operator" : "human"} review via /correct trust`);

    await run(`correct confirm ${nonceOf(await run("correct Eva mag Kaffee. zu Eva mag Tee.", extra))}`, extra);
    const next = await card((await card()).supersededBy);
    assert.equal(next.text, "Eva mag Tee.");
    assert.ok(next.updateEvidence.startsWith(`${decider === "operator" ? "Operator" : "User"} corrected "`));
    assert.equal(next.updateSource, "user_correction");

    const skill = randomUUID();
    mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
    writeFileSync(join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
      id: skill, agentId: AGENT, skillName: "tee", skillTitle: "Tee", status: "pending_review", evidence: { memoryIds: [next.id] },
    })}\n`);
    await run(`skills approve ${skill}`, extra);
    const evidence = await card(next.id);
    assert.equal(evidence.epistemicStatus, "corroborated");
    by(evidence.epistemicStatusActor);

    await run(`forget confirm ${nonceOf(await run("forget Tee", extra))}`, extra);
    assert.equal((await card(next.id)).status, "deleted");
    const [tombstone] = readTombstonesFromRegistry(baseDbPath, AGENT).filter((row) => row.memoryId === next.id);
    by(tombstone.actor);
    assert.equal(tombstone.actorType, decider === "operator" ? "operator" : "human");

    by(JSON.parse(await run("workspace disable 0", extra)).policy.actorId);
    const actors = readFileSync(join(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line)).filter((row) => row.actor);
    assert.ok(actors.length >= 2);
    for (const row of actors) by(row.actor);
    assert.ok(id);
  });
}

test("N56-F-5 action and subcommand words work in any case", async (t) => {
  const { run } = await harness(t);
  assert.match(await run("Doctor"), /"runtimeScheduler"/);
  assert.match(await run("Memory Explain no-such-record"), /Kein Neo-Eintrag von PLUR1BUS gefunden für no-such-record/);
  assert.equal(JSON.parse(await run("Neo Workspaces Migrate --dry-run")).dryRun, true);
  assert.match(await run("Behavior Promote no-such-record"), /Keine Verhaltenskarte gefunden für no-such-record/);
  assert.equal(await run("Curation Resolve no-such-record keep"), await run("curation resolve no-such-record keep"));
});

test("N56-F-3 agents sharing a workspace see and decide only their own proposals in the chat", async (t) => {
  const { run, workspaceDir } = await harness(t);
  mkdirSync(join(workspaceDir, ".adaptive-learning"));
  const file = join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl");
  const [own, foreign, legacy, foreignActive] = [["Mein", AGENT], ["Fremd", "agent-b"], ["Alt"], ["FremdAktiv", "agent-b", "active"]]
    .map(([skillTitle, agentId, status = "pending_review"]) => ({
      id: randomUUID(), ...(agentId ? { agentId } : {}), skillName: skillTitle.toLowerCase(), skillTitle, status, evidence: { memoryIds: [] },
    }));
  writeFileSync(file, [own, foreign, legacy, foreignActive].map((row) => `${JSON.stringify(row)}\n`).join(""));
  const review = await run("skills review");
  assert.match(review, /Mein[\s\S]*Alt/, "a row from a version without an agent stays visible");
  assert.doesNotMatch(review, /Fremd/);
  assert.doesNotMatch(await run("skills list"), /FremdAktiv/);
  assert.doesNotMatch(await run(`skills show ${foreign.id}`), /Fremd/);
  assert.match(await run(`skills show ${legacy.id}`), /Alt/);
  await run(`skills approve ${foreign.id}`);
  await run(`skills reject ${foreign.id}`);
  await run(`skills reject ${legacy.id}`);
  assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line).status),
    ["pending_review", "pending_review", "rejected", "active"]);
});
