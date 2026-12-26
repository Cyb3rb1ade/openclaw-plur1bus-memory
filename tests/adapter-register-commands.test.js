/**
 * tests/adapter-register-commands.test.js — PR-03g.
 *
 * The registered command set and its channel list are a published contract
 * (openclaw.plugin.json cliCommands, docs/compatibility-openclaw.md). This
 * pins the 15 plur1bus_* commands and the three top-level ones.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { registerChatCommands } from "../adapter/openclaw/register-commands.js";
import { t } from "../lib/i18n.js";
import { describeError } from "../lib/log-redact.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { readTombstonesFromRegistry } from "../lib/tombstone.js";
import { CORRECTION_PREVIEW_CHARS } from "../engine/runtime/constants.js";
import { makeQuerySummarizer } from "../engine/runtime/env-config.js";
import { MEDIA_VECTOR_DIM, mediaEmbeddingIdentity } from "../engine/store/media-db.js";
import { applyEpistemicStatusToLanceDb } from "../engine/store/memory-db.js";
import { memoryOpError } from "../engine/memory-ops/errors.js";
import {
  completePendingConfirmation, parseConfirmationCommand, rememberPendingConfirmation, resolveConfirmationIdentity,
} from "../engine/commands/command-helpers.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "adapter", "openclaw", "register-commands.js"), "utf8");

const PLUR1BUS_COMMANDS = [
  "plur1bus", "plur1bus_start", "plur1bus_temperament", "plur1bus_persona",
  "plur1bus_status", "plur1bus_doctor", "plur1bus_state", "plur1bus_enable",
  "plur1bus_disable", "plur1bus_memory", "plur1bus_forget", "plur1bus_correct",
  "plur1bus_critical", "plur1bus_dashboards", "plur1bus_conflicts", "plur1bus_level",
];

describe("adapter/openclaw/register-commands", () => {
  it("exports a factory", () => {
    assert.equal(typeof registerChatCommands, "function");
  });

  it("registers every plur1bus_* command name", () => {
    for (const name of PLUR1BUS_COMMANDS) {
      assert.match(source, new RegExp(`name: "${name}"`), `${name} must survive the move`);
    }
  });

  it("keeps /state, /enable and /disable, and never registers /status", () => {
    assert.match(source, /name: "state"/);
    assert.match(source, /name: "enable"/);
    assert.match(source, /name: "disable"/);
    assert.doesNotMatch(source, /name: "status"/, "/status is reserved by OpenClaw");
  });

  it("returns the six command bodies the runner calls back into", () => {
    assert.match(source, /return \{[\s\S]*runMemoryCommand[\s\S]*runForgetCommand[\s\S]*runCorrectCommand[\s\S]*runCriticalCommand[\s\S]*runStatusCommand[\s\S]*runFeatureToggle[\s\S]*\}/);
  });

  it("also returns the four auth/locale helpers the runner thunks", () => {
    // PR-03f left ten thunks in index.js, not six: `checkAuth`,
    // `checkArgsLength`, `resolveDenialLocale` and
    // `resolveRegisteredMemoryContext` are declared inside the moved range
    // too, so index.js has to rebind all ten or the runner's thunks resolve
    // to `undefined` at command time.
    const returned = source.slice(source.lastIndexOf("  return {"));
    for (const name of [
      "runMemoryCommand", "runForgetCommand", "runCorrectCommand", "runCriticalCommand",
      "runStatusCommand", "runFeatureToggle", "checkArgsLength", "checkAuth",
      "resolveDenialLocale", "resolveRegisteredMemoryContext",
    ]) {
      assert.match(returned, new RegExp(`^\\s{4}${name},$`, "m"), `${name} must be rebindable by index.js`);
    }
  });
});

// ─── E1 Task 8: /forget, /correct and /share run their final effect through Engine.memory ───

const E1_AGENT = "agent-a";
const E1_OWNER = "owner-1";

const MEDIA_IDENTITY = mediaEmbeddingIdentity({ provider: "local-inference", model: "embeddinggemma-300m-test", modalities: ["image", "audio"] });

const e1Routing = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) {
    const match = /^(.*):thread:([^:]+)$/.exec(value);
    return match ? { baseSessionKey: match[1], threadId: match[2] } : { baseSessionKey: value, threadId: "" };
  },
  normalizeOptionalAccountId(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
  normalizeMessageChannel(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
});

// A fixed 384-dimension vector: nothing ever loads a real model.
function e1FlatEmbedder() {
  const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  const one = async () => vector();
  return { embed: one, embedQuery: one, embedPassage: one, embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
}

/** A direct Telegram chat, as the host hands it to a registered command handler. */
function e1DirectCommand(args) {
  return {
    args,
    agentId: E1_AGENT,
    accountId: "account-a",
    channel: "telegram",
    config: {},
    from: "telegram:direct:chat-a",
    senderId: E1_OWNER,
    sessionId: "session-a",
    sessionKey: `agent:${E1_AGENT}:telegram:account-a:direct:chat-a`,
    lang: "en",
  };
}

/**
 * A real engine (stub host, real LanceDB store under a fresh temp root, flat
 * embedder) and registerChatCommands wired from its internals — the same
 * objects adapter/openclaw/plugin.js hands over — with `engineMemory`
 * replaced by spies that record each call and then delegate to the real
 * engine.memory member.
 */
async function e1Harness({ shareOverride, criticalDb, peer, buttons, media = false } = {}) {
  const tmpRoot = makeTempDir("e1-t8-root-");
  const stateDir = join(tmpRoot, "state");
  const workspaceDir = join(tmpRoot, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const baseDbPath = join(tmpRoot, "lancedb-namespaced");
  const warnings = [];
  const host = createStubHost({
    stateDir,
    logger: { warn: (message) => warnings.push(String(message)), info() {}, debug() {}, error() {} },
    workspaceDir: async () => workspaceDir,
    runtime: { agent: { resolveAgentWorkspaceDir: async () => workspaceDir } },
    routing: async () => e1Routing,
  });
  const engine = createEngine(host, {
    baseDbPath,
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false,
    neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
    duplicateThreshold: 1.01,
    security: { allowedUserIds: [peer ?? E1_OWNER], allowedChatIds: [peer ?? "chat-a"] },
    ...(media ? { mediaSpace: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 100_000_000 } } } : {}),
  }, { internals: { embeddings: e1FlatEmbedder() }, ...(media ? { mediaIdentityResolver: () => MEDIA_IDENTITY } : {}) });
  prepareEngineSharedBase(engine);
  const internals = internalsOf(engine);
  const calls = { forget: [], correct: [], share: [] };
  const engineMemory = Object.freeze({
    ...engine.memory,
    forget: async (...args) => { calls.forget.push(args); return engine.memory.forget(...args); },
    correct: async (...args) => { calls.correct.push(args); return engine.memory.correct(...args); },
    share: async (...args) => {
      calls.share.push(args);
      if (shareOverride) return shareOverride(...args);
      return engine.memory.share(...args);
    },
  });
  const commands = new Map();
  const hooks = new Map();
  const api = { config: {}, on(name, fn) { hooks.set(name, fn); }, registerCommand(spec) { commands.set(spec.name, spec); } };
  if (buttons) {
    api.config.bindings = [{ agentId: E1_AGENT, match: { channel: "telegram", accountId: "account-a" } }];
    api.registerInteractiveHandler = registration => buttons.set(registration.namespace, registration.handler);
  }
  const bodies = registerChatCommands({
    ...internals,
    ...(criticalDb ? { memoryDbAdapter: criticalDb } : {}),
    mediaSpaceHandle: internals.mediaSpace ?? null,
    criticalButtonState: {},
    CORRECTION_PREVIEW_CHARS,
    api,
    applyEpistemicStatusToLanceDb,
    completePendingConfirmation,
    engineMemory,
    host,
    makeQuerySummarizer,
    parseConfirmationCommand,
    registerPluginCommand: (spec) => api.registerCommand(spec),
    registeredShareCard: null,
    rememberPendingConfirmation,
    resolveConfirmationIdentity,
    runOperatorCommand: async () => ({ text: "" }),
    runPlur1busCommand: async () => ({ text: "" }),
  });
  // As plugin.js does: the router (Engine.runCommand included) calls back into these bodies.
  Object.assign(internals.commandBodies, bodies);
  const run = (name, args) => commands.get(name).handler(e1DirectCommand(args));
  const seed = async (text, topic) => {
    const principal = { agentId: E1_AGENT, channel: "telegram", accountId: "account-a", chat: { id: "chat-a", kind: "direct" }, trust: "proved" };
    const outcome = await engine.capture({
      agentId: E1_AGENT,
      principal,
      agent: { origin: "user", background: false },
      messages: [{ role: "user", content: text }, { role: "assistant", content: "noted." }],
      sessionKey: `agent:${E1_AGENT}:main`,
      incognito: false,
      signal: AbortSignal.timeout(8_000),
    }).done;
    assert.ok(outcome.stored >= 1, `seed stored a card (${outcome.reason ?? "ok"})`);
    const listed = await engine.memory.list({ topic }, principal, { origin: "user", background: false });
    assert.ok(listed.items.length >= 1, `seeded card is listed for topic ${topic}`);
    return listed.items[0].id;
  };
  const rawCard = (id) => internals.pool.withDb(E1_AGENT, (db) => db.getById(id));
  return { engine, internals, calls, run, seed, rawCard, baseDbPath, workspaceDir, stateDir, warnings, hooks };
}

const tokenOf = (text, command) => {
  const match = String(text).match(new RegExp(`/${command} confirm ([0-9a-f-]+)`, "i"));
  assert.ok(match, `expected a /${command} confirmation token, got: ${text}`);
  return match[1];
};

describe("E1 Task 8: slash commands run their final effect through Engine.memory", () => {
  it("N64-F-3 /forget takes the ID of a media item and says that it is final", async () => {
    const { internals, calls, run } = await e1Harness({ media: true });
    const space = await internals.mediaSpace.space();
    const sha = "1".padStart(64, "0");
    const { id } = await space.writeMedium(E1_AGENT, { blob: { bytes: Buffer.from("jpeg"), ext: "jpg" }, row: {
      sourceMessageId: `msg-${sha}`, index: 0, mediaSha256: sha, modality: "image", mime: "image/jpeg", origin: "dm",
      sessionKey: `agent:${E1_AGENT}:main`, text: "Photo of the knee", derivedTextSource: "image-description",
      vector: Array(MEDIA_VECTOR_DIM).fill(0.1),
    } });
    const initiated = await run("forget", id);
    assert.match(initiated.text, /media item "Photo of the knee"[\s\S]*Final/);
    const done = await run("forget", `confirm ${tokenOf(initiated.text, "forget")}`);
    assert.equal(done.text, t("plur1bus.forget_done", { lang: "en", vars: { id } }));
    assert.equal(calls.forget[0][0], id);
    assert.equal(await space.store.getRow(E1_AGENT, id), null);
  });

  it("/forget confirm calls engine.memory.forget once with the command's principal and a user AgentContext", async () => {
    const { calls, run, seed, rawCard, baseDbPath } = await e1Harness();
    const id = await seed("My favourite tea is a smoky lapsang souchong.", "tea");
    const initiated = await run("forget", "favourite tea lapsang");
    const token = tokenOf(initiated.text, "forget");
    assert.equal(calls.forget.length, 0, "initiation must not forget anything");

    const done = await run("forget", `confirm ${token}`);
    assert.equal(done.text, t("plur1bus.forget_done", { lang: "en", vars: { id } }));
    assert.equal(calls.forget.length, 1);
    const [targetId, principal, agentContext] = calls.forget[0];
    assert.equal(targetId, id);
    assert.equal(principal.agentId, E1_AGENT);
    assert.equal(principal.trust, "proved", "a host-resolved command context is the proved identity");
    assert.equal(agentContext.origin, "user");
    assert.equal(agentContext.background, false);
    assert.equal((await rawCard(id)).status, "deleted");
    assert.ok(readTombstonesFromRegistry(baseDbPath, E1_AGENT).some((row) => row.status === "committed"), "a committed tombstone exists");
  });

  it("/state reports the vault bridge as the gateway runs it", async () => {
    const { run } = await e1Harness();
    const { text } = await run("state", "");
    assert.match(text, /Vault-Sync: off/);
    assert.match(text, /last run unknown/);
  });

  it("/mf reports a failed read as a failure, not as an unknown memory", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    let card = async () => { throw new Error("read timed out"); };
    const { run } = await e1Harness({ criticalDb: { getCard: (...args) => card(...args) } });
    assert.equal((await run("mf", `${id} +`)).text, t("plur1bus.mf_failed", { lang: "en", vars: { error: describeError(new Error("read timed out")) } }));
    card = async () => null;
    assert.equal((await run("mf", `${id} +`)).text, t("plur1bus.mf_not_found", { lang: "en", vars: { id } }));
  });

  it("N59-F-5 a failed command names no host path and leaves a log line", async () => {
    const path = "/home/someone/.openclaw/memory/lancedb-namespaced/agent-a/memories.lance/data/0.lance";
    const failing = async () => { throw new Error(`LanceError(IO): Object at location ${path} not found`); };
    const { run, seed, internals, warnings } = await e1Harness();
    const id = await seed("The spare key hangs behind the blue door.", "spare key");
    const trust = tokenOf((await run("correct", "trust trusted spare key blue door")).text, "correct");
    for (const name of ["withDb", "withReadDbs"]) internals.pool[name] = failing;
    for (const name of Object.keys(internals.memoryDbAdapter)) internals.memoryDbAdapter[name] = failing;
    for (const [command, args, key] of [
      ["memory", "spare key", "memory"], ["forget", "spare key", "forget"], ["mf", `${id} +`, "mf"],
      ["correct", "spare key → other key", "correct"], ["correct", `confirm ${trust}`, "correct_trust"],
    ]) {
      warnings.length = 0;
      const { text } = await run(command, args);
      assert.ok(text.startsWith(t(`plur1bus.${key}_failed`, { lang: "en", vars: { error: "" } })), text);
      assert.doesNotMatch(text, /someone|\.openclaw|LanceError/);
      const logged = warnings.filter(line => line.includes(`${key} command failed`));
      assert.equal(logged.length, 1);
      assert.doesNotMatch(logged[0], /someone/);
    }
  });

  it("N58-F-3 the status counts memories, not table rows", async () => {
    const { engine, internals, run, seed } = await e1Harness();
    const id = await seed("The spare key hangs behind the blue door.", "spare key");
    await internals.pool.withDb(E1_AGENT, async (db) => {
      const { vector } = await db.getById(id);
      const row = { ...await db.getById(id), vector: Array.from(vector) };
      for (const patch of [{ status: "deleted" }, { status: "superseded" }, { status: "archived" }, { expiresAt: 1 }]) {
        await db.store({ ...row, id: randomUUID(), sourceMessageId: "", ...patch });
      }
    });
    const { cards } = await engine.memory.state(
      { agentId: E1_AGENT, channel: "telegram", accountId: "account-a", chat: { id: "chat-a", kind: "direct" }, trust: "proved" },
      { origin: "user", background: false },
    );
    assert.equal(cards.agentPrivate, 1);
    const line = (await run("state", "")).text.split("\n").find(text => /Memories/.test(text));
    assert.equal(line, t("status.memory_count", { lang: "en", vars: { count: cards.agentPrivate } }));
    assert.match(line, /: 1 cards/);
  });

  it("N58-F-4 /mf rates a shared copy that /memory lists, and only an absent id is unknown", async () => {
    const { internals, run, seed, workspaceDir } = await e1Harness();
    const id = await seed("The team standup moved to half past nine.", "standup");
    const copyId = (await run("share", id)).text.match(/[0-9a-f-]{36}/)[0];
    const done = () => t("plur1bus.mf_done", { lang: "en", vars: { id: copyId, feedback: "positive" } });
    await internals.pool.withDb(E1_AGENT, db => db.tombstone(id));
    assert.match((await run("plur1bus_memory", "standup")).text, new RegExp(copyId));
    assert.equal((await run("mf", `${copyId} +`)).text, done());
    const log = readFileSync(join(workspaceDir, ".adaptive-learning", "feedback-log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(log.map(entry => [entry.agentId, entry.memoryId, entry.feedback]), [[E1_AGENT, copyId, "positive"]]);

    const unknown = "66666666-6666-4666-8666-666666666666";
    assert.equal((await run("mf", `${unknown} +`)).text, t("plur1bus.mf_not_found", { lang: "en", vars: { id: unknown } }));
    internals.sharedMemoryPool.withWorkspaceReadDb = async () => { throw new Error("read timed out"); };
    assert.equal((await run("mf", `${unknown} +`)).text, t("plur1bus.mf_failed", { lang: "en", vars: { error: describeError(new Error("read timed out")) } }));
  });

  it("/share logs why it failed, without the cause's text", async () => {
    const { run, warnings } = await e1Harness({ shareOverride: async () => { throw new TypeError("secret source text"); } });
    const reply = await run("share", "11111111-1111-4111-8111-111111111111");
    assert.equal(reply.text, t("plur1bus.share_failed", { lang: "en" }));
    const logged = warnings.filter((line) => line.includes("share.command-failed"));
    assert.equal(logged.length, 1);
    assert.doesNotMatch(logged[0], /secret source text/);
  });

  it("/correct trust refuses a confirmation after the reviewed trust status changes", async () => {
    const { run, seed, rawCard, internals } = await e1Harness();
    const id = await seed("The office wifi password rotates every Monday morning.", "wifi");
    const initiated = await run("correct", "trust trusted office wifi rotates");
    const token = tokenOf(initiated.text, "correct");
    await internals.pool.withDb(E1_AGENT, db => db.update(id, { epistemicStatus: "disputed" }));
    const done = await run("correct", `confirm ${token}`);
    assert.match(done.text, /stale/);
    assert.equal((await rawCard(id)).epistemicStatus, "disputed");
  });

  it("/correct confirm runs through engine.memory.correct and keeps the safeUpdate write (summary, evidence, reinforcement)", async () => {
    const { calls, run, seed, rawCard } = await e1Harness();
    const id = await seed("The office wifi password rotates every Monday morning.", "wifi");
    const initiated = await run("correct", "office wifi rotates -> The office wifi password rotates every Friday evening.");
    const token = tokenOf(initiated.text, "correct");

    const done = await run("correct", `confirm ${token}`);
    assert.equal(done.text, t("plur1bus.correct_done", { lang: "en", vars: { id: (await rawCard(id)).supersededBy } }));
    assert.equal(calls.correct.length, 1);
    const [targetId, newText, principal, agentContext] = calls.correct[0];
    assert.equal(targetId, id);
    assert.equal(newText, "The office wifi password rotates every Friday evening.");
    assert.equal(principal.agentId, E1_AGENT);
    assert.equal(agentContext.origin, "user");

    const old = await rawCard(id);
    assert.equal(old.status, "superseded");
    const replacement = await rawCard(old.supersededBy);
    assert.equal(replacement.status, "active");
    assert.equal(replacement.text, "The office wifi password rotates every Friday evening.");
    assert.equal(replacement.summary, "The office wifi password rotates every Friday evening.", "safeUpdate re-derives the summary from the new text");
    assert.match(replacement.updateEvidence, /^User corrected "The office wifi password rotates every Monday morning\.?" to "The office wifi password rotates every Friday evening\."$/);
    assert.ok(Number(replacement.retrievalCount) >= 1, "the corrected card is reinforced");
  });

  it("/forget confirm maps a not-found refusal to the forget_not_found reply", async () => {
    const { run, seed, rawCard, internals } = await e1Harness();
    const id = await seed("Parking is on level minus two, spot forty one.", "parking");
    const token = tokenOf((await run("forget", "parking level spot")).text, "forget");
    // The card becomes non-live between initiation and confirmation.
    await internals.pool.withDb(E1_AGENT, (db) => db.update(id, { status: "superseded" }));
    const reply = await run("forget", `confirm ${token}`);
    assert.equal(reply.text, t("plur1bus.forget_not_found", { lang: "en", vars: { query: id } }));
    assert.equal((await rawCard(id)).status, "superseded", "nothing was forgotten");
  });

  it("/share runs through engine.memory.share with the command's proved principal", async () => {
    const { calls, run, seed } = await e1Harness();
    const id = await seed("The team standup moved to half past nine.", "standup");
    const shared = await run("share", id);
    assert.match(shared.text, /^✅ Shared\. ID: [0-9a-f-]{36}$/);
    assert.equal(calls.share.length, 1);
    const [sourceId, target, principal, agentContext, opts] = calls.share[0];
    assert.equal(sourceId, id);
    assert.equal(target, "workspace");
    assert.equal(principal.trust, "proved");
    assert.equal(agentContext.origin, "user");
    assert.equal(opts?.allowSensitive, false);

    const missing = await run("share", "66666666-6666-4666-8666-666666666666");
    assert.equal(missing.text, t("plur1bus.share_not_found", { lang: "en" }));
  });

  it("/share answers share_unsupported when shared memory is unavailable (E4 Task 6)", async () => {
    const { run, seed } = await e1Harness({
      shareOverride: async () => { throw memoryOpError("unsupported", "shared memory is not supported on this platform", { capability: "shared-memory", reason: "platform" }); },
    });
    const id = await seed("The team standup moved to half past nine.", "standup");
    const reply = await run("share", id);
    assert.equal(reply.text, t("plur1bus.share_unsupported", { lang: "en" }));
  });

  it("/share on a tainted verified-path pool says a safety check failed and a restart is needed (E4.2)", async () => {
    for (const reason of ["unsafe-root", "acl-tool-unavailable", "identity-changed"]) {
      const { run, seed } = await e1Harness({
        shareOverride: async () => { throw memoryOpError("unsupported", "shared memory is not supported on this platform", { capability: "shared-memory", reason }); },
      });
      const id = await seed("The team standup moved to half past nine.", "standup");
      const reply = await run("share", id);
      assert.equal(reply.text, t("plur1bus.share_safety_check_failed", { lang: "en" }), reason);
    }
  });
  it("the /plur1bus router passes its own AgentContext through: a subagent's forget confirm is refused by the origin gate before it reaches Engine.memory (7.26.0)", async () => {
    const { calls, run, seed, rawCard, internals } = await e1Harness();
    const id = await seed("The backup drive is labelled Orion.", "backup");
    const token = tokenOf((await run("forget", "backup drive labelled")).text, "forget");

    // The router takes the action from prefixTokens and hands the body the
    // command context whose args are the body's own ("confirm <token>").
    const reply = await internals.runPlur1busCommand(
      e1DirectCommand(`confirm ${token}`), ["forget"], { agentContext: { origin: "subagent", background: false } },
    );
    assert.equal(calls.forget.length, 0, "the confirmation never reached Engine.memory.forget");
    assert.equal(reply.text, t("plur1bus.security.origin_not_user", { lang: "en" }));
    assert.notEqual(reply.text, t("plur1bus.unauthorized", { lang: "en" }));
    assert.equal((await rawCard(id)).status, "active", "nothing was forgotten");
  });

  it("Engine.runCommand with { origin: \"subagent\" } does not forget", async () => {
    const { engine, run, seed, rawCard } = await e1Harness();
    const id = await seed("The spare bike lock code is taped inside the shed.", "bike");
    const token = tokenOf((await run("forget", "spare bike lock")).text, "forget");
    const principal = { agentId: E1_AGENT, channel: "telegram", accountId: "account-a", chat: { id: "chat-a", kind: "direct" }, trust: "proved" };
    await engine.runCommand("plur1bus", `forget confirm ${token}`, principal, { origin: "subagent", background: false });
    assert.equal((await rawCard(id)).status, "active");
  });
});

it("N29-1-2/4 distinguishes failed reads and unconfirmed writes without exposing host messages", async () => {
  const criticalDb = {
    async findPendingCriticalReviews() { throw new Error("host-private"); },
    async markCriticalAccepted() { throw new Error("host-private"); },
    async markCriticalRejected() { return { ok: false, error: "host-private" }; },
  };
  const { run } = await e1Harness({ criticalDb });
  assert.match((await run("plur1bus_critical", "list")).text, /Could not load pending reviews/);
  const id = "11111111-1111-4111-8111-111111111111";
  criticalDb.findPendingCriticalReviews = async () => [{ id, type: "person" }];
  for (const action of ["accept", "reject"]) {
    const result = await run("plur1bus_critical", action + " " + id);
    assert.match(result.text, /Could not confirm the decision/);
    assert.doesNotMatch(result.text, /host-private/);
  }
});

it("N30-1-1: an authorized quoted decision reports partial and single write failures", async () => {
  const { buildCriticalMessage } = await import("../lib/critical-review.js");
  const peer = "55500111";
  const ids = ["d4563cc9-7611-4528-992a-075f8889a075", "e4563cc9-7611-4528-992a-075f8889a086"];
  const { hooks } = await e1Harness({ peer, criticalDb: {
    async findPendingCriticalReviews() { return ids.map(id => ({ id, type: "gesundheit" })); },
    async markCriticalAccepted(agent, id) { if (id === ids[0]) return { ok: true }; throw new Error("private"); },
  } });
  const ctx = { channelId: "telegram", accountId: "account-a", conversationId: peer, senderId: peer,
    sessionKey: `agent:${E1_AGENT}:telegram:account-a:direct:${peer}` };
  for (const refs of [["9a075", "9a086"], ["9a086"]]) {
    const replyToBody = refs.map(shortRef => buildCriticalMessage({ id: ids.find(id => id.endsWith(shortRef)), shortRef, type: "gesundheit", text: "x" }, { lang: "de" }).text).join("\n\n");
    const reply = await hooks.get("before_agent_reply")({
      body: "bitte alle akzeptieren", replyToBody, replyToIsQuote: true, isGroup: false,
    }, ctx);
    assert.equal(reply?.handled, true, refs.join(","));
    assert.doesNotMatch(reply.text, /private/);
    if (refs.length === 2) {
      assert.match(reply.text, /1 Erinnerung/);
      assert.match(reply.text, /9a086/);
    } else assert.match(reply.text, /nicht bestätigt|nicht bestätigen/);
  }
});

it("N44-1-1 preserve critical buttons after backend failures", async () => {
  const peer = "55500111", buttons = new Map();
  const id = "11111111-1111-4111-8111-111111111111";
  const criticalDb = {
    async findPendingCriticalReviews() { throw new Error("host-private"); },
    async markCriticalAccepted() { throw new Error("host-private"); },
    async markCriticalRejected() { return { ok: false }; },
  };
  await e1Harness({ peer, criticalDb, buttons });
  for (const action of ["a", "a", "r"]) {
    const replies = [], edits = [];
    await buttons.get("plurc")({ accountId: "account-a", senderId: peer, conversationId: peer, isGroup: false,
      auth: { isAuthorizedSender: true }, callback: { payload: action.toUpperCase() + ":" + E1_AGENT + ":ERERERERQRGBEREREREREQ", chatId: peer, messageText: "Card" },
      respond: { editMessage: msg => edits.push(msg), clearButtons: () => edits.push("clear"), reply: msg => replies.push(msg.text) } });
    assert.deepEqual(edits, []);
    assert.equal(replies.length, 1);
    assert.doesNotMatch(replies[0], /host-private|nicht mehr offen/);
    criticalDb.findPendingCriticalReviews = async () => [{ id, type: "person" }];
  }
});

it("N44-1-3 resolve a full UUID beyond the visible list and detect crossing suffixes", async () => {
  const first = "11111111-1111-4111-8111-111111111111";
  const last = "22222222-2222-4222-8222-222222211111";
  const rows = [first, ...Array.from({ length: 499 }, (_, i) => "33333333-3333-4333-8333-" + String(i).padStart(12, "0")), last].map(id => ({ id, type: "person" }));
  const writes = [];
  const { run } = await e1Harness({ criticalDb: {
    async findPendingCriticalReviews(agent, opts) { return opts.forReferences ? rows : rows.slice(0, 500); },
    async markCriticalAccepted(agent, id) { writes.push(id); return { ok: true }; },
  } });
  await run("plur1bus_critical", "accept 11111");
  assert.deepEqual(writes, []);
  await run("plur1bus_critical", "accept " + last);
  assert.deepEqual(writes, [last]);
});

it("N45-1-1 old buttons and quotes never decide a later card with the same suffix", async () => {
  const { buildCriticalButtonMessages, buildCriticalButtonCardText } = await import("../lib/critical-buttons.js");
  const { buildCriticalMessage } = await import("../lib/critical-review.js");
  const peer = "55500111", buttons = new Map(), writes = [];
  const first = { id: "11111111-1111-4111-8111-111111147056", shortRef: "47056", type: "person" };
  const last = { ...first, id: "22222222-2222-4222-8222-222222247056" };
  let pending = [first];
  const { hooks } = await e1Harness({ peer, buttons, criticalDb: {
    async findPendingCriticalReviews() { return pending; },
    async markCriticalAccepted(agent, id) { writes.push(id); return { ok: true }; },
  } });
  const button = buildCriticalButtonMessages(E1_AGENT, [{ ...first, buttonText: buildCriticalButtonCardText(first) }])[0];
  await hooks.get("before_agent_reply")({ body: "accept", replyToBody: buildCriticalMessage(first).text, isGroup: false }, {
    channelId: "telegram", accountId: "account-a", conversationId: peer, senderId: peer,
    sessionKey: `agent:${E1_AGENT}:telegram:account-a:direct:${peer}` });
  assert.deepEqual(writes, [first.id]);
  pending = [last];
  for (const payload of [button.buttons[0][0].callback_data.slice(6), `a:${E1_AGENT}:47056`]) {
    await buttons.get("plurc")({ accountId: "account-a", senderId: peer, conversationId: peer, isGroup: false,
      auth: { isAuthorizedSender: true }, callback: { payload, chatId: peer, messageText: button.text },
      respond: { editMessage() {}, reply() {} } });
  }
  for (const replyToBody of [button.text, buildCriticalMessage(first).text, buildCriticalMessage({ shortRef: "47056" }).text]) {
    await hooks.get("before_agent_reply")({ body: "accept", replyToBody, isGroup: false }, {
      channelId: "telegram", accountId: "account-a", conversationId: peer, senderId: peer,
      sessionKey: `agent:${E1_AGENT}:telegram:account-a:direct:${peer}` });
  }
  assert.deepEqual(writes, [first.id]);
});

it("N46-1-4 preserve the disambiguated reference on a critical button decision", async () => {
  const { buildCriticalButtonMessages, buildCriticalButtonCardText } = await import("../lib/critical-buttons.js");
  const peer = "55500111", buttons = new Map(), edits = [];
  const cards = ["a47056", "b47056"].map(shortRef => ({
    id: "11111111-1111-4111-8111-111111" + shortRef, shortRef, type: "person",
  }));
  await e1Harness({ peer, buttons, criticalDb: {
    async findPendingCriticalReviews() { return cards; },
    async markCriticalAccepted() { return { ok: true }; },
  } });
  for (const card of cards) {
    const button = buildCriticalButtonMessages(E1_AGENT, [{ ...card, buttonText: buildCriticalButtonCardText(card) }])[0];
    const payload = button.buttons[0][0].callback_data.slice(6);
    await buttons.get("plurc")({ accountId: "account-a", senderId: peer, conversationId: peer, isGroup: false,
      auth: { isAuthorizedSender: true }, callback: { payload, chatId: peer, messageText: button.text },
      respond: { editMessage({ text }) { edits.push(text); } } });
    assert.ok(edits.at(-1)?.endsWith("✅ " + card.shortRef + " hervorgehoben"));
    await buttons.get("plurc")({ accountId: "account-a", senderId: peer, conversationId: peer, isGroup: false,
      auth: { isAuthorizedSender: true }, callback: { payload, chatId: peer },
      respond: { clearButtons() {}, reply({ text }) { edits.push(text); } } });
    assert.ok(edits.at(-1)?.includes("47056." + payload.split(":").at(-1)));
    assert.ok(!edits.at(-1).includes(card.id));
  }
});
