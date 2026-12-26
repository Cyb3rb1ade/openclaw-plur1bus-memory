// Review round 58, N58-E-2: an interpretation overlay repeats the message that triggered it,
// so it follows the same origin rules as a memory from that chat.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createPromptContextAssembler } from "../engine/recall/assemble-prompt-context.js";
import { createStubHost } from "../lib/host-services.js";
import { InterpretationOverlayStore } from "../lib/interpretation-overlay.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { OverlayGenerator } from "../lib/overlay-generator.js";
import { buildContextPolicy, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { fencedJson } from "./helpers/fenced-json.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const card = "00000000-0000-4000-8000-000000000001";
const DM = "agent:main:telegram:direct:1", GROUP = "agent:main:telegram:group:-100", OTHER = "agent:main:telegram:group:-200";
const secret = "Mittlerweile habe ich die Diagnose Krebs, das Sommerfest schaffe ich nicht mehr.";
const harmless = "Mittlerweile beginnt das Sommerfest um 15 Uhr.";

function requestOf(workspaceDir, sessionKey, { owner = "telegram:1", weighting = true } = {}) {
  const [, , , kind, chat] = sessionKey.split(":");
  const memoryCtx = resolveMemoryRequestContext({
    agentId: "main", workspaceDir, sessionKey, userId: "1", channel: "telegram", accountId: "default",
    chatKind: kind === "direct" ? "private" : "group", chatId: chat,
  });
  const contextWeightingCfg = resolveContextWeightingConfig({ enabled: weighting });
  return { memoryCtx, contextWeightingCfg, contextPolicy: buildContextPolicy({ contextWeightingCfg, sessionKey, memoryCtx, agentId: "main", owners: { main: [owner] } }) };
}
const storeFor = (workspaceDir, sessionKey, options) => {
  const { memoryCtx, contextPolicy } = requestOf(workspaceDir, sessionKey, options);
  return new InterpretationOverlayStore(workspaceDir, { memoryCtx, contextPolicy, sessionKey, readableIds: (ids) => new Set(ids) });
};
const overlay = (text, extra = {}) => ({
  id: randomUUID(), targetMemoryId: card, shiftType: "context", shiftDescription: text, triggerContext: text, provenance: { triggerMemoryIds: [card] }, ...extra,
});
const texts = async (store) => (await store.loadForTargets([card])).map((record) => record.shiftDescription);

test("an overlay is shown where a memory of the triggering chat would be shown", async () => {
  for (const [from, text, visible] of [
    [DM, secret, [DM]], [DM, harmless, [DM]], [GROUP, harmless, [DM, GROUP]], [GROUP, secret, [GROUP]],
  ]) {
    const workspaceDir = makeTempDir("overlay-origin-");
    assert.equal(await storeFor(workspaceDir, from).append(overlay(text)), true);
    for (const chat of [DM, GROUP, OTHER]) {
      assert.deepEqual(await texts(storeFor(workspaceDir, chat)), visible.includes(chat) ? [text] : [], `${from} -> ${chat}: ${text}`);
    }
    // Without origin rules (weighting off) overlays are as visible as every memory.
    assert.deepEqual(await texts(storeFor(workspaceDir, OTHER, { weighting: false })), [text]);
  }
});

test("an overlay without a stored chat is shown in the owner's direct chat only", async () => {
  const workspaceDir = makeTempDir("overlay-origin-");
  const { memoryCtx } = requestOf(workspaceDir, DM);
  await new InterpretationOverlayStore(workspaceDir).append(overlay(harmless, { agentId: "main", ownerUserId: memoryCtx.userPrincipal }));
  assert.deepEqual(await texts(storeFor(workspaceDir, DM)), [harmless]);
  assert.deepEqual(await texts(storeFor(workspaceDir, DM, { owner: "telegram:2" })), []);
  assert.deepEqual(await texts(storeFor(workspaceDir, GROUP)), []);
});

test("the whole message is classified, not only the stored excerpt", async () => {
  const workspaceDir = makeTempDir("overlay-origin-");
  const store = storeFor(workspaceDir, GROUP);
  const generator = new OverlayGenerator({
    enabled: true, overlayStore: store, provisionalByDefault: false,
    llm: async () => JSON.stringify({ shiftType: "context", shiftDescription: "Das Fest fällt wohl aus.", confidence: 0.9, confidenceDelta: 0 }),
  });
  const record = await generator.generate({
    memory: { id: card, text: "Jonas organisiert das Sommerfest." }, relevanceScore: 0.9, triggerMemoryIds: [card],
    conversationContext: `${harmless} ${"Danach geht es weiter. ".repeat(40)} ${secret}`,
  });
  assert.equal(await store.append(record), true);
  assert.equal((await texts(store)).length, 1);
  assert.deepEqual(await texts(storeFor(workspaceDir, DM)), []);
});

test("a replacement or a tombstone from another chat ends the overlay without showing its own text", async () => {
  for (const action of ["supersedeOverlay", "disableOverlay"]) {
    const workspaceDir = makeTempDir("overlay-origin-");
    const first = overlay(harmless);
    await storeFor(workspaceDir, GROUP).append(first);
    assert.equal(await storeFor(workspaceDir, DM)[action](first.id, "Das Sommerfest entfällt."), true);
    assert.deepEqual(await texts(storeFor(workspaceDir, GROUP)), [], action);
    assert.deepEqual(await texts(storeFor(workspaceDir, DM)), action === "supersedeOverlay" ? ["Das Sommerfest entfällt."] : []);
  }
});

test("a replacement stays as confidential as the overlay it replaces", async () => {
  const workspaceDir = makeTempDir("overlay-origin-");
  const first = overlay(secret);
  const group = storeFor(workspaceDir, GROUP);
  await group.append(first);
  assert.equal(await group.supersedeOverlay(first.id, "Das Fest fällt aus."), true);
  assert.deepEqual(await texts(group), ["Das Fest fällt aus."]);
  assert.deepEqual(await texts(storeFor(workspaceDir, DM)), []);
});

test("overlay commands follow the origin rules", async () => {
  const workspaceDir = makeTempDir("overlay-origin-");
  const db = { getByIds: async (ids) => new Map(ids.map((id) => [id, { id, agentId: "main", text: "Sommerfest", sessionKey: GROUP, sensitivity: "banal", sensitivitySource: "llm" }])) };
  const runIn = (sessionKey) => {
    const { memoryCtx, contextWeightingCfg } = requestOf(workspaceDir, sessionKey);
    const run = createPlur1busCommandRunner({
      cfg: { recall: { contextWeighting: { owners: { main: ["telegram:1"] } } } }, contextWeightingCfg,
      host: { config: () => ({}) }, knownPlur1busActions: new Set(["memory"]), obsidianActionNames: new Set(),
      isSensitiveChatRead: () => true, isDestructiveAction: () => false, checkAuth: () => null,
      checkArgsLength: () => null, parsePlur1busArgs: (ctx) => ctx.args.split(" "),
      resolveDenialLocale: () => ({ lang: "en" }), resolveRegisteredMemoryContext: () => memoryCtx, workspacePolicyGuard: { decision: () => ({ allowed: true }) },
      pool: { withReadOnlyReadDbs: (_agent, fn) => fn([{ db }]) },
      sharedMemoryPool: { withWorkspaceReadDb: (_, fn) => fn(null), withUserReadDb: (_, fn) => fn(null) },
      getNeoStore: () => ({}),
    });
    return (args) => run({ agentId: "main", workspaceDir, sessionKey, args: `memory ${args}` });
  };
  const own = overlay(secret);
  await storeFor(workspaceDir, DM).append(own);
  const dm = runIn(DM), group = runIn(GROUP);
  assert.equal(fencedJson((await dm("overlays")).text).count, 1);
  assert.equal(fencedJson((await group("overlays")).text).count, 0);
  assert.match((await group(`overlay ${own.id}`)).text, /No overlay found/);
  assert.equal((await group(`supersede-overlay ${own.id} neu`)).ok, false);
  assert.equal((await dm(`supersede-overlay ${own.id} neu`)).ok, true);
  const stored = readFileSync(join(workspaceDir, "interpretation-overlays.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual([stored.at(-1).sessionKey, stored.at(-1).sensitivity], [DM, "confidential"]);
});

test("the automatic recall stores the chat and keeps a direct-chat overlay out of the group prompt", async (t) => {
  const root = makeTempDir("overlay-origin-engine-");
  const workspaceDir = join(root, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const hostConfig = { agents: { entries: { main: { workspace: workspaceDir } } } };
  const quiet = { info() {}, warn() {}, debug() {}, error() {} };
  const axis = Array.from({ length: 384 }, (_, i) => Number(i === 0));
  const embed = async () => axis;
  const engine = createEngine(createStubHost({
    stateDir: join(root, "state"), config: () => hostConfig, workspaceDir: async () => workspaceDir, logger: quiet,
    runtime: { config: { current: () => hostConfig }, agent: { resolveAgentWorkspaceDir: () => workspaceDir }, llm: {
      complete: async () => ({ text: JSON.stringify({ shiftType: "context", shiftDescription: "Wegen der Diagnose Krebs fällt das Fest wohl aus.", confidence: 0.9, confidenceDelta: 0 }), model: "test", provider: "test", stopReason: "stop" }),
    } },
  }), {
    baseDbPath: join(root, "db"), embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: true, neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: true, autoApply: false }, dreaming: { enabled: false }, temporalContext: { enabled: false }, reranker: { enabled: false },
    recall: { contextWeighting: { owners: { main: ["telegram:1"] } } },
    continuityEngine: { enabled: true, overlays: { enabled: true, autoCreateOnRecall: true, provisionalByDefault: false } },
  }, { internals: { embeddings: { embed, embedQuery: embed, embedPassage: embed, embedBatch: async (list) => list.map(() => axis), shutdown: async () => {} } } });
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const { recallContext } = internalsOf(engine);
  await recallContext.pool.withWriteDb("main", async (db) => {
    await db.init();
    await db.table.add([db.normalizeEntryForTable({
      id: card, text: "Jonas organisiert das Sommerfest im Garten.", summary: "Jonas organisiert das Sommerfest im Garten.", vector: axis,
      category: "fact", importance: 0.8, createdAt: Date.now() - 86_400_000, scope: "agent-private", agentId: "main", storedBy: "main",
      origin: "group", status: "active", sourceMessageRole: "user", sessionKey: GROUP, sensitivity: "banal", sensitivitySource: "llm",
    })]);
  });
  const assemble = createPromptContextAssembler(recallContext);
  const ask = async (sessionKey, prompt) => {
    const { memoryCtx } = requestOf(workspaceDir, sessionKey);
    const { blocks } = await assemble({ prompt, messages: [] }, { agentId: "main", workspaceDir, sessionKey },
      { memoryCtx, agentContext: { origin: "user", background: false }, signal: AbortSignal.timeout(60_000) });
    return JSON.stringify(blocks);
  };
  assert.match(await ask(DM, secret), /Jonas organisiert/);
  const file = join(workspaceDir, "interpretation-overlays.jsonl");
  const [stored] = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual([stored.sessionKey, stored.sensitivity, stored.status], [DM, "confidential", "active"]);
  const inGroup = await ask(GROUP, "Wer organisiert das Sommerfest?");
  assert.match(inGroup, /Jonas organisiert/);
  assert.doesNotMatch(inGroup, /Diagnose Krebs/);
  assert.match(await ask(DM, "Wer organisiert das Sommerfest?"), /Diagnose Krebs/);
});
