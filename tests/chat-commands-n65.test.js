// N65-F: a store that cannot be read, corrections with several separators, foreign shared copies and a switched-off workspace.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createSessionOwnerProof } from "../adapter/openclaw/register-media-worker.js";
import { createReviewQuestions, provedReviewPeer } from "../adapter/openclaw/review-questions.js";
import { completePendingConfirmation, rememberPendingConfirmation, resolveConfirmationIdentity } from "../engine/commands/command-helpers.js";
import { runMediaCommand } from "../engine/commands/media-command.js";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createModelReview } from "../engine/tools/model-review.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { countMediaJobs } from "../lib/media/queue.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { InterpretationOverlayStore } from "../lib/interpretation-overlay.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { isOwnerDirectChat, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { createMemoryHostRuntime, memoryHostPath } from "../lib/setup/memory-host-runtime.js";
import { telegramReviewOwner } from "../lib/setup/feature-cron-plan.js";
import { parseCorrection } from "../lib/telegram-commands/memory-edit.js";
import { parseQuery } from "../lib/telegram-commands/memory-query.js";
import { DIRECT_KEY, startCommandChat } from "./helpers/command-chat.js";
import { fencedJson } from "./helpers/fenced-json.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { prepareWin32SharedBase } from "./helpers/win32-shared-owner.js";

const id = (n) => `d4563cc9-7611-4528-992a-075f8889a${String(n).padStart(3, "0")}`;
const own = { sensitivity: "normal", sensitivitySource: "llm", sessionKey: DIRECT_KEY, sourceSessionKey: DIRECT_KEY };
const tokenOf = (text, command) => new RegExp(`/${command} confirm ([0-9a-f-]{36})`).exec(text)?.[1];

/** Overwrite the data files of one table directory; its manifest stays, so opening still works. */
function breakTable(dir) {
  let broken = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && /[\\/]data[\\/][^\\/]+\.lance$/.test(path)) { writeFileSync(path, "x"); broken += 1; }
  }
  assert.ok(broken > 0, `no data file in ${dir}`);
}

describe("N65-F-1 a store that cannot be read is not an empty one", () => {
  it("every command by ID or text says so, without a path", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t, { cards: [{ id: id(1), text: "Router steht im Keller", ...own }] });
    const forget = tokenOf(await run(`/forget ${id(1)}`), "forget");
    const correct = tokenOf(await run(`/correct ${id(1)} -> Router steht im Dach`), "correct");
    breakTable(join(baseDbPath, "main"));
    for (const [line, expected] of [
      [`/forget ${id(1)}`, /^❌ \/forget fehlgeschlagen/], ["/forget Router steht", /^❌ \/forget fehlgeschlagen/],
      [`/correct ${id(1)} -> neu`, /^❌ \/correct fehlgeschlagen/], [`/correct trust trusted ${id(1)}`, /^❌ \/correct fehlgeschlagen/],
      [`/mf ${id(1)} +`, /^❌ Feedback fehlgeschlagen/], [`/share ${id(1)}`, /^❌ Teilen fehlgeschlagen/],
      [`/forget confirm ${forget}`, /^❌ \/forget fehlgeschlagen: Der Speicher ließ sich nicht lesen oder schreiben/],
      [`/correct confirm ${correct}`, /^❌ \/correct fehlgeschlagen: Der Speicher ließ sich nicht lesen oder schreiben/],
    ]) {
      const reply = await run(line);
      assert.match(reply, expected, line);
      assert.doesNotMatch(reply, /memory write failed|\.lance|command-chat-|Nichts gefunden/, line);
    }
  });

  it("a shared store that cannot be read is no evidence either", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t, { cards: [{ id: id(1), text: "Router steht im Keller", ...own }] });
    prepareWin32SharedBase(baseDbPath);
    const pending = await run(`/share ${id(1)}`);
    if (tokenOf(pending, "share")) await run(`/share confirm ${tokenOf(pending, "share")}`);
    const copy = tokenOf(await run(`/forget ${id(2)}`), "forget");
    assert.equal(copy, undefined);
    breakTable(join(baseDbPath, ".plur1bus-shared"));
    assert.match(await run(`/share ${id(2)}`), /^❌ Teilen fehlgeschlagen/);
    assert.match(await run(`/forget ${id(2)}`), /^❌ \/forget fehlgeschlagen/);
  });

  it("a missing table stays not found, a failed open does not", async (t) => {
    const base = makeTempDir("n65-adapter-");
    const db = createDbAdapter({ basePath: base, logger: { warn() {}, debug() {}, info() {}, error() {} } });
    t.after(() => db.shutdown?.());
    assert.equal(await db.getCard("main", id(1)), null);
    assert.deepEqual(await db.searchByTopic("main", "Router"), []);
    mkdirSync(join(base, "main"));
    mkdirSync(join(base, "main", "memories.lance"));
    writeFileSync(join(base, "main", "memories.lance", "_versions"), "x");
    await assert.rejects(db.getCard("main", id(1)));
    await assert.rejects(db.searchByTopic("main", "Router"));
  });

  it("the host's memory reader hides the store's message", async () => {
    const warnings = [];
    const runtime = createMemoryHostRuntime({
      recall: async () => [], provider: () => ({}), embed: async () => [1], logger: { warn: (line) => warnings.push(line) },
      readCard: async () => { throw new Error("lance error: /root/secret/main/memories.lance"); },
    });
    const { manager } = await runtime.getMemorySearchManager({ agentId: "main" });
    await assert.rejects(manager.readFile({ relPath: memoryHostPath("main", id(1)) }), { message: "memory card could not be read" });
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /secret/);
  });
});

describe("N65-F-3 a correction keeps the whole new text", () => {
  it("splits behind a complete ID at the first separator", () => {
    for (const [line, expected] of [
      [`${id(1)} -> A -> B`, "A -> B"], [`${id(1)} → A → B`, "A → B"], [`${id(1)}->A zu B`, "A zu B"], [`id: ${id(1)} zu Termin zu Mittag`, "Termin zu Mittag"],
      [`${id(1)} zu A -> B`, "A -> B"], [`${id(1)} -> Zeile 1\nZeile -> 2`, "Zeile 1\nZeile -> 2"],
    ]) assert.deepEqual(parseCorrection(line), { old: line.startsWith("id:") ? `id: ${id(1)}` : id(1), new: expected }, line);
    assert.equal(parseCorrection(`${id(1)} ->`), null);
    assert.equal(parseCorrection(`${id(1)} zu`), null);
    assert.equal(parseCorrection(id(1)), null);
  });

  it("shows the whole new text for an ID, and asks when a search text leaves the split open", async (t) => {
    const { run } = await startCommandChat(t, { cards: [{ id: id(1), text: "Zug faehrt Berlin", ...own }] });
    const byId = await run(`/correct ${id(1)} -> Berlin -> Wien -> Rom`);
    assert.match(byId, /Berlin -> Wien -> Rom/);
    for (const line of ["/correct Zug faehrt Berlin -> Wien -> Rom", "/correct Zug faehrt Berlin zu Wien zu Rom"]) {
      const reply = await run(line);
      assert.match(reply, /mehr als ein Trennzeichen.*`\/correct <ID> -> <neuer Text>`/, line);
      assert.equal(tokenOf(reply, "correct"), undefined);
    }
    assert.match(await run("/correct Zug faehrt Berlin zu Wien"), /Zug faehrt Berlin[^]*Wien/);
  });

  it("takes several separators when the search text stands in the memory like that", async (t) => {
    const { run } = await startCommandChat(t, { cards: [{ id: id(1), text: "Zug faehrt Berlin -> Wien", ...own }] });
    assert.ok(tokenOf(await run("/correct Berlin -> Wien -> Rom"), "correct"));
  });
});

describe("N65-F-5 and F-7: /state and /memory --explain", () => {
  it("/state names a switched-off workspace and how to switch it on", async (t) => {
    const { run } = await startCommandChat(t);
    assert.match(await run("/state"), /🟢/);
    await run("/plur1bus workspace disable 0");
    const reply = await run("/state");
    assert.doesNotMatch(reply, /🟢/);
    assert.match(reply, /PLUR1BUS ist für diesen Workspace ausgeschaltet[^]*\/plur1bus workspace enable 1/);
    assert.match(await run("/state", { lang: "en" }), /PLUR1BUS is off for this workspace/);
    assert.match(await run("/plur1bus workspace enable 1"), /"enabled": true/);
    assert.match(await run("/state"), /🟢/);
  });

  it("--explain works in front too", () => {
    const { mode, topic, explain } = parseQuery("--explain Router Keller");
    assert.deepEqual({ mode, topic, explain }, { mode: "topic", topic: "Router Keller", explain: true });
    assert.equal(parseQuery("--explain").mode, "help");
    assert.equal(parseQuery("Router --explain").topic, "Router");
  });
});

describe("N65-F-6 a copy that another agent shared", () => {
  it("is refused at once, in the language of the chat", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t, {
      cards: [{ id: id(1), text: "Router steht im Keller", ...own }],
      hostConfig: {
        agents: { entries: { main: {}, other: {} } },
        bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }, { agentId: "other", match: { channel: "telegram", accountId: "other" } }],
      },
    });
    prepareWin32SharedBase(baseDbPath);
    const other = { agentId: "other", accountId: "other", sessionKey: "agent:other:telegram:other:direct:7" };
    const pending = await run(`/share ${id(1)}`);
    if (tokenOf(pending, "share")) await run(`/share confirm ${tokenOf(pending, "share")}`);
    const copy = /ID: ([0-9a-f-]{36})/.exec(await run("/memory Router", other))?.[1];
    assert.ok(copy, "the other agent sees the shared copy");
    for (const line of [`/forget ${copy}`, `/correct ${copy} -> Router steht im Dach`]) {
      assert.match(await run(line, other), /^❌ Diese geteilte Erinnerung kann nur der Agent ändern/, line);
      assert.match(await run(line, { ...other, lang: "en" }), /^❌ Only the agent that shared this memory/, line);
    }
    assert.equal(await run(`/share ${copy}`, other), "❌ Erinnerung nicht gefunden.");
    assert.equal(await run(`/share ${copy}`), "❌ Erinnerung nicht gefunden.");
    assert.ok(tokenOf(await run(`/forget ${copy}`), "forget"), "the sharing agent may retract it");
  });
});

describe("N65-F-2 the reconcile run proves the owner of a direct chat", () => {
  const principal = (accountId, userId, channel = "telegram") => resolveMemoryRequestContext({ agentId: "main", channel, accountId, userId }).userPrincipal;
  const proof = (hostConfig, owners) => createSessionOwnerProof({ owners: () => owners, hostConfig: () => hostConfig });

  it("only for the owner's own chat", () => {
    const prove = proof({ channels: { telegram: { allowFrom: ["7"] } } });
    assert.equal(prove("agent:main:telegram:default:direct:7"), principal("default", "7"));
    assert.equal(prove("agent:main:telegram:direct:7"), principal("default", "7"));
    for (const key of ["agent:main:telegram:default:direct:8", "agent:main:telegram:group:-100", "agent:main:main", "agent:main:direct:7", "agent:main:cron:x", "", "x"]) {
      assert.equal(prove(key), "", key);
    }
  });

  it("not for a shared main session, an open allowlist or a guessed account", () => {
    assert.equal(proof({ session: { mainKey: "telegram:default:direct:7" }, channels: { telegram: { allowFrom: ["7"] } } })("agent:main:telegram:default:direct:7"), "");
    assert.equal(proof({ channels: { telegram: { allowFrom: ["7", "8"] } } })("agent:main:telegram:default:direct:7"), "");
    const two = { channels: { telegram: { accounts: { default: { allowFrom: ["7"] }, second: { allowFrom: ["7"] } } } } };
    assert.equal(proof(two, { main: ["7"] })("agent:main:telegram:direct:7"), "");
    assert.equal(proof(two)("agent:main:telegram:second:direct:7"), principal("second", "7"));
    assert.equal(proof(null)("agent:main:telegram:default:direct:7"), "");
  });

  it("the reply says how many media were queued and why the others were not", async () => {
    const answer = async (counters, lang = "de") => (await runMediaCommand({
      sub: "reconcile", tokens: ["media", "reconcile", "1700"], locale: { lang }, agentId: "main", formatJsonCommandResult: JSON.stringify,
      worker: { reconcile: async () => ({ status: "done", examined: 9, withMedia: 6, counters }) },
    })).text;
    const counters = { mediaPresent: 6, statOk: 1, queued: 1, duplicate: 1, skippedNoProvedUser: 2, skippedPathmissing: 1, skippedNoPath: 1, outsideWindow: 3 };
    assert.match(await answer(counters), /Eingereiht 1, schon bekannt 1, übersprungen 7\.\n- Direktchat ohne eindeutigen Besitzer 2\n- Datei nicht verfügbar 2\n- außerhalb des Zeitraums 3$/);
    assert.match(await answer({ queued: 2 }, "en"), /Queued 2, already known 0, skipped 0\.$/);
  });
});

describe("N65-F-2, F-4 and F-8: the media commands of the running plugin", () => {
  const now = Date.now();
  const mediaSpace = {
    enabled: true, modalities: { image: true }, reconcile: { enabled: true },
    capture: { mode: "on", sinceMs: now - 1e6, chatKinds: { direct: true, group: true }, maxFileBytes: 10000, maxAudioSeconds: 60, maxImagePixels: 4000000 },
    blob: { maxBlobBytes: 5000, maxStoreBytes: 1000000 },
  };

  it("queue the owner's media, count them on every run, and rest while the workspace is switched off", async (t) => {
    const state = join(homedir(), ".openclaw");
    const inbound = join(state, "media", "inbound");
    const agentDir = join(state, "agents", "main", "agent");
    mkdirSync(inbound, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const image = Buffer.alloc(60, 1);
    Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]).copy(image);
    image.writeUInt16BE(20, 7);
    image.writeUInt16BE(20, 9);
    const db = new DatabaseSync(join(agentDir, "openclaw-agent.sqlite"));
    db.exec("CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER, message_role TEXT, PRIMARY KEY (session_id, seq))");
    ["agent:main:telegram:default:direct:7", "agent:main:telegram:default:direct:8", "agent:main:main"].forEach((sessionKey, seq) => {
      const path = join(inbound, `n65-${seq}.jpg`);
      writeFileSync(path, image);
      const message = { role: "user", timestamp: now - 1000 + seq, content: "Bild", __openclaw: { media: [{ kind: "image", path, contentType: "image/jpeg" }] } };
      db.prepare("INSERT INTO transcript_events VALUES ('s',?,?,?,'user')").run(seq, JSON.stringify({ sessionKey, message }), now - 1000);
    });
    db.close();
    const { run, services, baseDbPath } = await startCommandChat(t, { config: { mediaSpace }, hostConfig: { channels: { telegram: { allowFrom: ["7"] } } } });
    await services.find((service) => service.id === "plur1bus-media-worker").start({});
    for (let i = 0; i < 200 && /läuft nicht/.test(await run("/plur1bus media status")); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    const reconcile = `/plur1bus media reconcile ${now - 100000}`;

    await run("/plur1bus workspace disable 0");
    for (const line of [reconcile, "/plur1bus media run"]) assert.equal(await run(line), "PLUR1BUS ist für diesen Workspace ausgeschaltet.", line);
    assert.match(await run("/plur1bus media status"), /"running": true/);
    assert.equal(countMediaJobs(baseDbPath, "main"), 0);
    await run("/plur1bus workspace enable 1");

    assert.match(await run(reconcile), /Eingereiht 1, schon bekannt 0, übersprungen 2\.\n- Direktchat ohne eindeutigen Besitzer 1\n/);
    assert.match(await run(reconcile), /Eingereiht 0, schon bekannt 1, übersprungen 2\./, "a second run counts again");
    assert.equal(countMediaJobs(baseDbPath, "main"), 1);
  });
});

describe("N65-F-8 and F-9: the /plur1bus router", () => {
  const GROUP_KEY = "agent:main:telegram:group:-100";
  /** The router over one card that was said in a group; `owner` is whom the agent belongs to, if known. */
  function router({ sessionKey = DIRECT_KEY, owner = null, decision = { allowed: true } } = {}) {
    const workspaceDir = makeTempDir("n65-router-");
    const baseDbPath = makeTempDir("n65-router-db-");
    const [, , , kind] = sessionKey.split(":");
    const memoryCtx = resolveMemoryRequestContext({
      agentId: "main", workspaceDir, sessionKey, userId: "7", channel: "telegram", accountId: "default",
      chatKind: kind === "group" ? "group" : "private", chatId: "7", conversationPrincipal: "chat",
    });
    const row = {
      id: id(1), agentId: "main", scope: "agent-private", status: "active", text: "Sommerfest im Juli", vector: [1, 0],
      origin: "group", sessionKey: GROUP_KEY, sourceSessionKey: GROUP_KEY, sensitivity: "confidential", sensitivitySource: "llm",
    };
    const db = { init() {}, getById: () => ({ ...row }), getByIds: async (ids) => new Map(ids.map((key) => [key, { ...row, id: key }])), writeKey: () => row.id };
    const run = createPlur1busCommandRunner({
      cfg: { recall: { contextWeighting: { owners: owner ? { main: [owner] } : null } } }, contextWeightingCfg: resolveContextWeightingConfig({ enabled: true }),
      host: { config: () => ({}), logger: { debug() {}, info() {}, warn() {}, error() {} } }, baseDbPath,
      knownPlur1busActions: new Set(["memory", "curation"]), obsidianActionNames: new Set(["morning-review", "obsidian"]),
      isSensitiveChatRead: () => true, isDestructiveAction: () => false, checkAuth: () => null, checkArgsLength: () => null,
      parsePlur1busArgs: (ctx) => ctx.args.split(" "), resolveDenialLocale: () => ({ lang: "de" }), resolveCommandLocale: () => ({ lang: "de" }),
      formatJsonCommandResult: (value) => value, resolveRegisteredMemoryContext: () => memoryCtx, workspacePolicyGuard: { decision: () => decision },
      confirmationStore: new Map(), confirmationIndex: new Map(), completePendingConfirmation, rememberPendingConfirmation, resolveConfirmationIdentity,
      pool: { withReadOnlyReadDbs: (_agent, fn) => fn([{ db }]), withDb: (_agent, fn) => fn(db) },
      sharedMemoryPool: { withWorkspaceReadDb: (_, fn) => fn(null), withUserReadDb: (_, fn) => fn(null) },
      getNeoStore: () => createNeoStore(join(baseDbPath, "_neo"), workspaceDir),
    });
    const turn = { agentId: "main", workspaceDir, sessionKey, channel: "telegram", isAuthorizedSender: true };
    return { workspaceDir, memoryCtx, run: (args, extra = {}) => run({ ...turn, args, ...extra }, [], {}) };
  }

  it("Obsidian commands name a running switch of the embeddings, not a switched-off workspace", async () => {
    const switching = await router({ decision: { allowed: false, reason: "migration_switching", retryable: true, policy: null } }).run("morning-review");
    assert.doesNotMatch(switching.text, /ausgeschaltet/);
    assert.match(switching.text, /neu berechnet|umgestellt|Embedding/i);
    assert.equal(switching.reviewRun.code, "migration_switching");
    const off = await router({ decision: { allowed: false, policy: { enabled: false } } }).run("morning-review");
    assert.equal(off.text, "PLUR1BUS ist für diesen Workspace ausgeschaltet.");
    assert.equal(off.reviewRun.code, "workspace_disabled");
  });

  it("overlays follow the same rule as every other command", async () => {
    for (const [options, extra, count] of [
      [{ sessionKey: GROUP_KEY + "0", owner: "telegram:7" }, {}, 0],
      [{ sessionKey: GROUP_KEY + "0", owner: "telegram:7" }, { origin: "operator" }, 1],
      [{ owner: "telegram:8" }, {}, 0], [{ owner: "telegram:7" }, {}, 1], [{}, {}, 1],
    ]) {
      const { workspaceDir, memoryCtx, run } = router(options);
      await new InterpretationOverlayStore(workspaceDir, { memoryCtx, contextPolicy: null, sessionKey: GROUP_KEY, readableIds: (ids) => new Set(ids) }).append({
        id: id(9), targetMemoryId: id(1), shiftType: "context", shiftDescription: "Das Fest fällt aus.", triggerContext: "Die Diagnose Krebs ist da.",
        provenance: { triggerMemoryIds: [id(1)] },
      });
      assert.equal(fencedJson((await run("memory overlays", extra)).text).count, count, JSON.stringify([options, extra]));
    }
  });

  it("a conflict proposal is shown in a direct chat without a known owner, as the card itself is", async () => {
    for (const [owner, shown] of [[null, true], ["telegram:7", true], ["telegram:8", false]]) {
      const { workspaceDir, run } = router({ owner });
      mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
      writeFileSync(join(workspaceDir, ".adaptive-learning", "conflict-resolved.jsonl"), `${JSON.stringify({
        original: { existingMemoryId: id(1), existingText: "Sommerfest im Juni", newText: "Sommerfest im August", newAgentId: "main" },
        resolution: "keep_b", recommendation: "apply_via_safe_reconsolidation", fullInput: true,
      })}\n`);
      const reply = await run(`curation apply-conflict ${id(1)}`);
      if (shown) assert.match(reply.text, /Sommerfest im Juli[^]*Sommerfest im August/, String(owner));
      else assert.deepEqual(reply, { ok: false, reason: "not_found" });
    }
  });
});

describe("N65-F-10 review cards know the owner the recall knows", () => {
  const cfgOf = (owners) => ({ recall: { contextWeighting: { owners: { main: owners } } } });
  const hostOf = (channel, peer) => ({
    channels: { [channel]: { botToken: "x", defaultTo: peer, accounts: { default: { defaultTo: peer } } } }, bindings: [{ agentId: "main", match: { channel, accountId: "default" } }],
  });
  const both = (channel, peer, entry) => [
    isOwnerDirectChat({ sessionKey: `agent:main:${channel}:default:direct:${peer}`, accountId: "default", userPrincipal: "proved", agentId: "main", owners: { main: [entry] } }),
    provedReviewPeer(hostOf(channel, peer), cfgOf([entry]), "main", channel, "default", peer),
    ...(channel === "telegram" ? [Boolean(telegramReviewOwner("main", hostOf(channel, peer), cfgOf([entry])))] : []),
  ];

  it("in every spelling of the entry, and nobody besides", () => {
    for (const [channel, peer, yes, no] of [
      ["telegram", "42", ["telegram:42", "42", 42, "tg:42", "Telegram:42"], ["tg:7", "discord:42", "-42", "*", "", null, "@alice"]],
      ["discord", "555", ["discord:555", "555", "user:555", "<@555>", "<@!555>"], ["telegram:555", "tg:555", "discord:666", "alice#0555", "*"]],
      ["slack", "U1", ["slack:U1", "U1", "user:U1", "<@U1>"], ["slack:U2", "team:T1:user:U1", "*"]],
    ]) {
      for (const entry of yes) assert.ok(both(channel, peer, entry).every((known) => known === true), `${channel} ${entry}`);
      for (const entry of no) assert.ok(both(channel, peer, entry).every((known) => known === false), `${channel} ${entry}`);
    }
    for (const owners of ["telegram:42", { 0: "telegram:42" }]) assert.equal(provedReviewPeer(hostOf("telegram", "42"), cfgOf(owners), "main", "telegram", "default", "42"), false);
    // The account still has to exist.
    const discord = hostOf("discord", "555");
    assert.equal(provedReviewPeer(discord, cfgOf(["555"]), "main", "discord", "other", "555"), false);
  });

  it("a model proposal in an app main session needs an entry that names the app", () => {
    const can = (owners) => createModelReview({ cfg: cfgOf(owners), baseDbPath: makeTempDir("n65-model-review-"), review: {} }).canPropose({
      userPrincipal: "webchat:42", userId: "42", chatId: "42", agentId: "main", workspaceDir: "/w", workspaceIdentity: "w", sessionKey: "agent:main:main", channel: "webchat", chatKind: "private",
    });
    assert.deepEqual([["webchat:42"], ["Webchat:42"], ["42"], ["telegram:42"], ["webchat:421"], "webchat:42", null].map(can), [true, true, false, false, false, false, false]);
  });

  it("a Slack card stays in the chat of the turn; a chat that names a workspace gets none", async () => {
    const turn = async (sessionKey, owners, SenderId = "U1") => {
      const sent = [];
      const contexts = [];
      const { dispatch } = createReviewQuestions({
        api: { config: { ...hostOf("slack", "U1"), session: {} } }, host: { logger: { warn() {} } }, cfg: cfgOf(owners),
        reviewButtons: { question: async (route) => { await route.send({ text: "card" }); } },
        resolveRegisteredMemoryContext: async (input) => { contexts.push(input.to); return { chatKind: "private", agentId: "main", userId: SenderId, chatId: SenderId, accountId: "default", channel: "slack" }; },
      });
      await dispatch({ runId: "r", sessionKey, sendPolicy: "allow", ctx: { Provider: "slack", ChatType: "direct", CommandAuthorized: true, AccountId: "default", SenderId, RawBody: "Hallo" } },
        { dispatchKind: "agent", dispatcher: { sendBlockReply: async (payload) => { sent.push(payload.text); return true; }, getQueuedCounts: () => ({}) } });
      return [sent.length, contexts];
    };
    for (const entry of ["slack:U1", "U1", "<@U1>"]) {
      assert.deepEqual(await turn("agent:main:slack:direct:u1", [entry]), [1, ["user:U1"]], entry);
      assert.deepEqual(await turn("agent:main:slack:direct:team:t2:user:u1", [entry]), [0, []], entry);
      assert.deepEqual(await turn("agent:main:slack:direct:u2", [entry], "U2"), [0, []], entry);
    }
    assert.deepEqual(await turn("agent:main:slack:direct:u1", ["team:T1:user:U1"]), [0, []]);
  });

  it("the plugin listens for private questions when a bare entry can mean another channel", async (t) => {
    // With every path of the memory switched off, only the private questions need the hook.
    const config = { neo: { enabled: false }, schicht15: { enabled: false } };
    const listeners = async (owners, channels) => (await startCommandChat(t, { config: { ...config, ...cfgOf(owners) }, hostConfig: { channels } })).hooks.filter(([name]) => name === "reply_dispatch").length;
    const telegram = { allowFrom: ["7"] };
    for (const entry of ["7", "tg:7", "telegram:7"]) assert.equal(await listeners([entry], { telegram }), 0, entry);
    assert.equal(await listeners(["<@555>"], { telegram, discord: {} }), 1);
    assert.equal(await listeners(["discord:555"], { telegram }), 1);
  });
});
