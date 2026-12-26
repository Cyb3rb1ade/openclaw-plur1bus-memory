// N64-F: chat commands of a switched-off workspace, memories shown in a group, and naming one memory by ID.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { criticalCardToken } from "../lib/critical-review.js";
import { channelIdentityUserPrincipal } from "../lib/memory-request-context.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { createCommandOriginGate, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";
import { resolveCandidates } from "../lib/telegram-commands/memory-edit.js";
import { DIRECT_KEY, startCommandChat } from "./helpers/command-chat.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const id = (n) => `d4563cc9-7611-4528-992a-075f8889a${String(n).padStart(3, "0")}`;
const DISABLED = "PLUR1BUS ist für diesen Workspace ausgeschaltet.";
const WITHHELD_ONE = /^🔒 Ein Treffer wird hier nicht gezeigt\. .* Der Besitzer sieht ihn im Direktchat\.$/;
const tokenOf = (text, command) => new RegExp(`\`/${command} confirm ([^\`]+)\``).exec(text)[1];

/** Destructive commands in a group need this list. */
const security = { security: { allowedUserIds: ["7", "99"] } };
/** What the owner told the agent in the direct chat; the group must not read it. */
const PRIVATE = {
  id: id(1), text: "Diagnose Kniegelenk Meniskus", sensitivity: "confidential", sensitivitySource: "llm",
  sessionKey: DIRECT_KEY, sourceSessionKey: DIRECT_KEY,
};

describe("N64-F-1 a switched-off workspace answers every command", () => {
  it("instead of reading or changing memories", async (t) => {
    const { run, card } = await startCommandChat(t, { cards: [{ id: id(1), text: "Router steht im Flur" }, { id: id(2), text: "Hund heisst Rex" }] });
    const forget = tokenOf(await run("/forget Router steht im Flur"), "forget");
    const correct = tokenOf(await run("/correct Hund heisst Rex -> Hund heisst Bello"), "correct");
    await run("/plur1bus workspace disable 0");
    for (const line of [
      "/memory Router", "/wiki Router", "/wiki add Router: Flur", "/forget Router steht im Flur", "/correct Router steht im Flur -> Keller",
      `/correct trust trusted ${id(1)}`, `/forget confirm ${forget}`, `/correct confirm ${correct}`,
      `/mf ${id(1)} +`, `/share ${id(1)}`, "/plur1bus_critical list",
    ]) assert.equal(await run(line), DISABLED, line);
    assert.equal((await card(id(1))).text, "Router steht im Flur");
    assert.equal((await card(id(2))).status, "active");
  });

  it("answers a critical button pressed after the switch, and leaves the card open", async (t) => {
    const { run, handlers, card } = await startCommandChat(t, { config: { criticalPush: { enabled: true } }, cards: [{ id: id(3), type: "person", text: "Person Anna" }] });
    await run("/plur1bus workspace disable 0");
    const replies = [];
    const write = async (message) => { replies.push(message.text); };
    const payload = `A:main:${criticalCardToken(id(3))}`;
    await handlers.find((entry) => entry.namespace === "plurc").handler({
      channel: "telegram", accountId: "default", conversationId: "7", senderId: "7", isGroup: false, auth: { isAuthorizedSender: true },
      callback: { data: `plurc:${payload}`, namespace: "plurc", payload, messageId: 7, chatId: "7", messageText: "Karte" },
      respond: { editMessage: write, reply: write, clearButtons: async () => {} },
    });
    assert.ok(replies.some((text) => text.includes(DISABLED)), JSON.stringify(replies));
    assert.equal((await card(id(3))).type, "person");
  });

  it("still tells its state and can be switched on again", async (t) => {
    const { run } = await startCommandChat(t);
    await run("/plur1bus workspace disable 0");
    for (const report of ["status", "doctor"]) assert.match(await run(`/plur1bus ${report}`), /"workspacePolicy": "disabled"/, report);
    assert.match(await run("/state"), /PLUR1BUS-Status/);
    assert.match(await run("/plur1bus workspace enable 1"), /"enabled": true/);
    assert.doesNotMatch(await run("/memory Router"), /ausgeschaltet/);
  });
});

describe("N64-F-2 a group reads no memories of the owner's direct chat", () => {
  it("whoever asks, and says how many were held back", async (t) => {
    const { run } = await startCommandChat(t, { cards: [PRIVATE], config: security });
    for (const senderId of ["7", "99"]) {
      const ctx = { group: true, senderId };
      assert.match(await run("/memory Diagnose Kniegelenk", ctx), WITHHELD_ONE);
      assert.match(await run("/memory heute", ctx), WITHHELD_ONE);
      const wiki = await run("/wiki Diagnose Kniegelenk", ctx);
      assert.doesNotMatch(wiki, /Meniskus/);
      assert.match(wiki, /🔒 Ein Treffer/);
      assert.match(await run("/forget Diagnose Kniegelenk", ctx), WITHHELD_ONE);
      assert.match(await run("/correct Diagnose Kniegelenk -> x", ctx), WITHHELD_ONE);
      assert.match(await run("/correct trust trusted Diagnose Kniegelenk", ctx), WITHHELD_ONE);
    }
  });

  it("the owner's direct chat, the operator path and disabled context weighting stay as they were", async (t) => {
    const { run } = await startCommandChat(t, { cards: [PRIVATE] });
    assert.match(await run("/memory Diagnose Kniegelenk"), /• Diagnose Kniegelenk Meniskus/);
    assert.match(await run("/forget Diagnose Kniegelenk Meniskus"), /Löschen vorbereitet/);
    assert.match(await run("/memory Diagnose Kniegelenk", { group: true, origin: "operator" }), /• Diagnose Kniegelenk Meniskus/);
    const off = await startCommandChat(t, { cards: [PRIVATE], config: { recall: { contextWeighting: { enabled: false } } } });
    assert.match(await off.run("/memory Diagnose Kniegelenk", { group: true }), /• Diagnose Kniegelenk Meniskus/);
  });

  it("someone else's direct chat reads none either, one without a known owner stays as it was", async (t) => {
    const known = await startCommandChat(t, { cards: [PRIVATE], hostConfig: { channels: { telegram: { allowFrom: ["7"] } } } });
    assert.match(await known.run("/memory Diagnose Kniegelenk", { senderId: "99" }), WITHHELD_ONE);
    const unknown = await startCommandChat(t, { cards: [PRIVATE], hostConfig: { channels: {}, commands: {} } });
    assert.match(await unknown.run("/memory Diagnose Kniegelenk", { senderId: "99" }), /• Diagnose Kniegelenk Meniskus/);
  });

  it("an entry without a verdict waits for one and is shown afterwards", async () => {
    const store = createSensitivityStore({ baseDir: "" });
    const gate = () => createCommandOriginGate({
      memoryCtx: { agentId: "main", chatKind: "group", sessionKey: "agent:main:telegram:group:-100" },
      contextWeightingCfg: resolveContextWeightingConfig(undefined), sensitivityStore: store,
    });
    const entry = { id: id(5), text: "Der Drucker steht im Keller", sensitivity: "personal", sensitivitySource: "rules", sessionKey: DIRECT_KEY };
    const first = gate();
    assert.equal(first.admits(entry), false);
    assert.equal(store.pending(), 0, "a search alone queues nothing");
    assert.equal(first.withheld(), 1);
    assert.equal(store.pending(), 1);
    await store.processBatch({ complete: async () => JSON.stringify({ [id(5)]: "banal" }) });
    assert.equal(gate().admits(entry), true);
  });

  it("a memory of this very group is shown next to the note", async (t) => {
    const groupKey = "agent:main:telegram:group:-100";
    const { run } = await startCommandChat(t, { cards: [PRIVATE, { id: id(2), text: "Diagnose Drucker Toner leer", origin: "group", sessionKey: groupKey, sourceSessionKey: groupKey, sensitivity: "banal", sensitivitySource: "llm" }] });
    const text = await run("/memory Diagnose", { group: true });
    assert.match(text, /• Diagnose Drucker Toner leer/);
    assert.match(text, /🔒 Ein Treffer/);
    assert.doesNotMatch(text, /Meniskus/);
  });

  it("wiki entries carry no level: held back in the group, shown in the direct chat", async (t) => {
    const { run } = await startCommandChat(t);
    assert.match(await run("/wiki add Kniegelenk: Diagnose Meniskus, Operation im Mai"), /Kniegelenk/);
    const inGroup = await run("/wiki Kniegelenk", { group: true });
    assert.doesNotMatch(inGroup, /Meniskus/);
    assert.match(inGroup, /🔒/);
    assert.match(await run("/wiki Kniegelenk"), /Meniskus/);
  });

  it("an open critical card is not printed either", async (t) => {
    const { run } = await startCommandChat(t, { cards: [{ ...PRIVATE, type: "person" }], config: { ...security, criticalPush: { enabled: true } } });
    const ref = /\[(#?\w+)\]/.exec(await run("/plur1bus_critical list"))?.[1];
    assert.ok(ref);
    for (const action of ["show", "edit"]) {
      assert.match(await run(`/plur1bus_critical ${action} ${ref}`), /Meniskus/, action);
      assert.match(await run(`/plur1bus_critical ${action} ${ref}`, { group: true }), WITHHELD_ONE, action);
    }
  });

  it("neither do the neo views print one", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t);
    const record = {
      agentId: "main", workspaceKey: "main", category: "fact", statement: "Diagnose Kniegelenk Meniskus", confidence: 0.9, salience: 0.8, sensitivity: "confidential",
      visibility: { scope: "workspace_shared", workspaceKey: "main", agentId: "main" }, origin: { kind: "user_turn", agentId: "main", workspaceKey: "main", sessionKey: DIRECT_KEY },
    };
    const store = createNeoStore(join(baseDbPath, "_neo"), "main");
    store.appendCandidates([{ ...record, id: "neo-1", status: "candidate" }]);
    store.appendBehaviorCards([{ ...record, id: "card-1", category: "behavior", status: "active" }]);
    for (const line of ["/plur1bus memory origin neo-1", "/plur1bus memory explain neo-1", "/plur1bus behavior show", "/plur1bus behavior explain card-1"]) {
      assert.match(await run(line), /Meniskus/, line);
      const inGroup = await run(line, { group: true });
      assert.doesNotMatch(inGroup, /Meniskus/, line);
      assert.match(inGroup, /🔒 Ein Treffer/, line);
    }
  });
});

describe("N64-F-12 the remaining commands that quote a stored text", () => {
  const record = {
    agentId: "main", workspaceKey: "main", category: "fact", statement: "Diagnose Kniegelenk Meniskus", confidence: 0.9, salience: 0.8, sensitivity: "confidential",
    visibility: { scope: "workspace_shared", workspaceKey: "main", agentId: "main" }, origin: { kind: "user_turn", agentId: "main", workspaceKey: "main", sessionKey: DIRECT_KEY },
  };
  const groupKey = "agent:main:telegram:group:-100";
  const ofGroup = { ...record, sensitivity: "banal", origin: { ...record.origin, kind: "user_turn", sessionKey: groupKey, addressedToAgent: true } };
  const inGroup = { group: true };

  it("the examples of drop-injected: the count covers all, the group reads only its own", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t, { config: security });
    const statement = (text) => `<relevant-memories>${text}</relevant-memories>`;
    createNeoStore(join(baseDbPath, "_neo"), "main").appendBehaviorCards([
      { ...record, id: "inj-1", category: "communication_style", status: "conflict", statement: statement("Diagnose Meniskus") },
      { ...ofGroup, id: "inj-2", category: "communication_style", status: "conflict", statement: statement("Drucker im Keller") },
    ]);
    const direct = await run("/plur1bus curation drop-injected");
    assert.match(direct, /^2 eingeschleuste/);
    assert.match(direct, /Meniskus/);
    assert.doesNotMatch(direct, /🔒/);
    const group = await run("/plur1bus curation drop-injected", inGroup);
    assert.match(group, /^2 eingeschleuste/);
    assert.match(group, /Drucker im Keller/);
    assert.match(group, /🔒 Ein Treffer/);
    assert.doesNotMatch(group, /Meniskus/);
  });

  it("the link suggestions of the vault: the note stays complete", async (t) => {
    const vaultPath = makeTempDir("link-suggest-n64-");
    const { run, baseDbPath } = await startCommandChat(t, {
      config: { ...security, obsidianBridge: { enabled: true, vaultPath, mode: "apply", dryRun: false, allowWrite: true, reviewRoot: "plur1bus" } },
    });
    mkdirSync(join(vaultPath, "plur1bus"), { recursive: true });
    const { nonce } = JSON.parse(await run("/plur1bus obsidian vault-confirm prepare"));
    assert.equal(JSON.parse(await run(`/plur1bus obsidian vault-confirm confirm ${nonce}`)).ok, true);
    createNeoStore(join(baseDbPath, "_neo"), "main").appendCandidates([
      { ...record, id: "neo-1", status: "active" }, { ...ofGroup, id: "neo-2", status: "active", statement: "Drucker steht im Keller" },
    ]);
    const line = "/plur1bus obsidian links suggest";
    const direct = await run(line);
    assert.match(direct, /Meniskus/);
    assert.doesNotMatch(direct, /🔒/);
    const group = await run(line, inGroup);
    assert.match(group, /Drucker steht im Keller/);
    assert.match(group, /🔒 Ein Treffer/);
    assert.doesNotMatch(group, /Meniskus/);
    assert.match(readFileSync(join(vaultPath, "plur1bus", "link-suggestions.md"), "utf8"), /Meniskus/);
  });

  it("overlays, also in a group whose session key names no chat", async (t) => {
    const { run, workspaceDir } = await startCommandChat(t, { cards: [{ ...PRIVATE, sensitivity: "banal" }], config: security });
    writeFileSync(join(workspaceDir, "interpretation-overlays.jsonl"), JSON.stringify({
      id: id(8), targetMemoryId: id(1), agentId: "main", shiftType: "reinterpretation", shiftDescription: "Diagnose Meniskus neu gelesen", status: "active",
      createdAt: Date.now(), timestamp: new Date().toISOString(), sessionKey: DIRECT_KEY, provenance: { triggerMemoryIds: [] },
      ownerUserId: channelIdentityUserPrincipal("telegram", "7"),
    }) + "\n");
    const line = "/plur1bus memory overlays";
    assert.match(await run(line), /Meniskus/);
    for (const ctx of [inGroup, { group: true, sessionKey: "agent:main:main" }]) assert.doesNotMatch(await run(line, ctx), /Meniskus/);
  });
});

describe("N64-F-13 /forget with an ID while the media store cannot be read", () => {
  const config = { mediaSpace: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 100_000_000 } } };

  it("says what was looked up and what was not", async (t) => {
    const { run, baseDbPath } = await startCommandChat(t, { config, cards: [{ id: id(1), text: "Router steht im Flur" }] });
    assert.match(await run(`/forget ${id(9)}`), /^Nichts gefunden/, "without a media store there is nothing to check");
    // A store of an earlier run, while nothing names the embedding model of the media space.
    mkdirSync(join(baseDbPath, "_media", "main"), { recursive: true });
    const text = await run(`/forget ${id(9)}`);
    assert.equal(text, `Keine Erinnerung mit der ID ${id(9)} gefunden. Ob es ein Medium mit dieser ID gibt, konnte ich gerade nicht prüfen.`);
    assert.match(await run(`/forget ${id(1)}`), /Löschen vorbereitet/);
    assert.match(await run(`/correct ${id(9)} -> x`), /^Nichts gefunden/);
  });
});

describe("N64-F-3 one memory can be named by its ID or its whole text", () => {
  const cards = [
    { id: id(1), text: "Der Router steht im Flur" }, { id: id(2), text: "Der Router steht im Flur neben dem Schuhschrank" },
    { id: id(3), text: "Oma mag Kekse gern" }, { id: id(4), text: "Oma mag Kekse gern" },
  ];

  it("the whole text wins over a memory that only contains it", async () => {
    const [short, long] = [{ ...cards[0], score: 0.92 }, { ...cards[1], score: 1 }];
    const resolve = (query) => resolveCandidates({ searchByTopic: async () => [long, short] }, "main", query);
    assert.equal((await resolve("Der Router steht im Flur")).card?.id, id(1));
    assert.equal((await resolve("Router steht im Flur")).unique, false, "a quote from both names neither");
  });

  it("two memories with the same text are told apart by the ID in the list", async (t) => {
    const { run, card } = await startCommandChat(t, { cards });
    const choice = await run("/forget Oma mag Kekse gern");
    assert.ok(choice.includes(`ID: ${id(3)}`) && choice.includes(`ID: ${id(4)}`), choice);
    assert.match(choice, /`\/forget <ID>`/);
    const token = tokenOf(await run(`/forget ID: ${id(3).toUpperCase()}`), "forget");
    assert.match(await run(`/forget confirm ${token}`), /✅/);
    assert.notEqual((await card(id(3)))?.status, "active");
    assert.equal((await card(id(4))).status, "active");
  });

  it("an ID that names nothing finds nothing instead of the nearest memory", async (t) => {
    const { run } = await startCommandChat(t, { cards: [cards[0]] });
    for (const line of [`/forget ${id(9)}`, `/correct ${id(9)} -> x`, `/correct trust trusted ${id(9)}`]) assert.match(await run(line), /^Nichts gefunden/, line);
  });

  it("an ID does not open a memory the group may not see", async (t) => {
    const { run } = await startCommandChat(t, { cards: [PRIVATE], config: security });
    assert.match(await run(`/forget ${id(1)}`, { group: true }), WITHHELD_ONE);
    assert.match(await run(`/forget ${id(1)}`), /Löschen vorbereitet/);
  });
});

describe("N64-F-7 to F-9 answers of /memory and /correct", () => {
  it("a filter in front of the words counts as one behind them", async (t) => {
    const { run } = await startCommandChat(t, { cards: [{ id: id(1), text: "Router steht im Flur" }] });
    assert.match(await run("/memory seit:2099-01-01 Router"), /^Nichts gefunden zu "Router"/);
    assert.match(await run("/memory seit:2020-01-01 Router"), /^🧠 Treffer für "Router"/);
  });

  it("/correct names the ID that is valid afterwards", async (t) => {
    const { run, card } = await startCommandChat(t, { cards: [{ id: id(1), text: "Router steht im Flur" }] });
    const done = await run(`/correct confirm ${tokenOf(await run("/correct Router steht im Flur -> Router steht im Bad"), "correct")}`);
    const named = /ID: (\S+)/.exec(done)[1];
    assert.notEqual(named, id(1));
    assert.equal((await card(named)).text, "Router steht im Bad");
  });

  it("without words it explains itself instead of finding nothing", async (t) => {
    const { run } = await startCommandChat(t);
    for (const line of ["/memory", "/plur1bus memory"]) {
      const text = await run(line);
      assert.doesNotMatch(text, /Nichts gefunden/, line);
      assert.match(text, /\/memory /, line);
    }
  });
});
