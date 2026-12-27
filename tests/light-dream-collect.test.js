// A run of a plain chat brings two new turns, a light dream needs three. The
// turns wait in the session state until a dream has enough of them.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, test } from "node:test";

import { createPostTurnWorkers, postTurnStore } from "../engine/capture/post-turn-work.js";
import { channelIdentityUserPrincipal } from "../lib/memory-request-context.js";
import { createNeoStore, workspaceKeyFromContext } from "../lib/neo-arch.js";
import { startPlugin } from "./helpers/post-turn-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const sessionKey = "agent:main:main";
const dreamJournal = path => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
const ctx = { workspaceKey: "main", channel: "telegram", accountId: "default", chatId: "chat-1", senderId: "alice" };
const as = (senderId, extra = {}) => {
  const from = { ...ctx, senderId, ...extra };
  return { ...from, provedUserPrincipal: channelIdentityUserPrincipal(from.channel, senderId, from.accountId) };
};

/** The worker on a real store; every run opens store and worker anew, like after a restart. */
function harness(t) {
  const baseDbPath = makeTempDir("light-dream-collect-");
  t.after(() => rmSync(baseDbPath, { recursive: true, force: true }));
  const dreams = [];
  const gate = { wait: null, answer: "[]" };
  const open = () => postTurnStore(createNeoStore(join(baseDbPath, "_neo"), "main", { hookAgentId: "main" }), sessionKey);
  let batch = 0;
  return {
    dreams,
    gate,
    open,
    journalPath: open().paths.dreams,
    journal: () => dreamJournal(open().paths.dreams),
    waiting: () => (open().readHooks().agent_end?.openDreamTurns || []).map(turn => turn.content),
    turns: (...contents) => contents.map((content, i) => ({
      id: `turn_${content}`, role: i % 2 ? "assistant" : "user", content, agentId: "main", workspaceKey: "main", createdAt: new Date().toISOString(),
    })),
    /** Moves the last failure of every waiting turn into the past. */
    letPass(ms) {
      const { openDreamTurns } = open().readHooks().agent_end;
      open().recordHook("agent_end", { openDreamTurns: openDreamTurns.map(turn => ({ ...turn, failedAt: turn.failedAt - ms })) });
    },
    async run(turns, from = ctx, options = {}) {
      const { runLightDreamPostTurn } = createPostTurnWorkers({
        embeddings: { embed: async () => [0] },
        conversationInsightsLlmCfg: {},
        mergingEnabled: true,
        callLlm: async ([{ content }]) => {
          dreams.push([...content.matchAll(/^\[(?:user|assistant)\] (.*)$/gm)].map(match => match[1]));
          await gate.wait;
          if (gate.answer instanceof Error) throw gate.answer;
          return gate.answer;
        },
        logger: {},
        cfg: { personaVoice: { enabled: false } },
        resolveTemperamentName: () => "",
        baseDbPath,
      });
      const neoStore = open();
      return runLightDreamPostTurn({
        agentId: "main", ctx: from, neoStore, db: { search: async () => [] }, normalizedTurns: turns,
        digestHash: `digest-${batch += 1}`, ...options,
      });
    },
  };
}

describe("collecting turns for a light dream", () => {
  it("dreams once about every turn as soon as three are there", async (t) => {
    const { run, turns, dreams, waiting, journal } = harness(t);
    assert.equal(await run(turns("a1", "a2")), true);
    assert.deepEqual(dreams, []);
    assert.deepEqual(waiting(), ["a1", "a2"]);
    await run(turns("b1", "b2"));
    assert.deepEqual(dreams, [["a1", "a2", "b1", "b2"]]);
    assert.deepEqual(waiting(), []);
    assert.equal(journal()[0].agentId, "main");
    assert.equal(journal()[0].workspaceKey, "main");
    // The same turns again, as after a failed episode extraction, next to a new pair.
    await run(turns("b1", "b2", "c1", "c2"));
    await run(turns("b1", "b2", "c1", "c2", "d1", "d2"));
    assert.deepEqual(dreams.slice(1), [["c1", "c2", "d1", "d2"]]);
  });

  it("never mixes senders, chats or accounts", async (t) => {
    const { run, turns, dreams, waiting, journal } = harness(t);
    await run(turns("alice 1", "answer 1"), as("alice"));
    await run(turns("bob 1", "answer 2"), as("bob"));
    await run(turns("other chat", "answer 3"), as("alice", { chatId: "chat-2" }));
    await run(turns("other account", "answer 4"), as("alice", { accountId: "second" }));
    await run(turns("unproved", "answer 5"), { ...ctx, senderId: "alice" });
    assert.deepEqual(dreams, []);
    await run(turns("bob 2", "answer 6"), as("bob"));
    assert.deepEqual(dreams, [["bob 1", "answer 2", "bob 2", "answer 6"]]);
    await run(turns("alice 2", "answer 7"), as("alice"));
    assert.deepEqual(dreams[1], ["alice 1", "answer 1", "alice 2", "answer 7"]);
    assert.deepEqual(journal().map(dream => dream.visibility.ownerUserId).sort(),
      [as("alice"), as("bob")].map(from => from.provedUserPrincipal).sort());
    assert.deepEqual(waiting(), ["other chat", "answer 3", "other account", "answer 4", "unproved", "answer 5"]);
  });

  it("keeps the turns of a failed dream for their own sender", async (t) => {
    const { run, turns, dreams, waiting, journal, journalPath } = harness(t);
    await run(turns("a1", "a2"), as("alice"));
    rmSync(journalPath, { force: true });
    mkdirSync(journalPath);
    assert.equal(await run(turns("a3", "a4"), as("alice")), false);
    assert.deepEqual(waiting(), ["a1", "a2", "a3", "a4"]);
    rmSync(journalPath, { recursive: true });
    // An inline run hands the turns of the failed one over again, whoever writes next.
    await run(turns("a3", "a4", "b1", "b2"), as("bob"));
    assert.equal(journal().length, 0);
    await run(turns("a5", "a6"), as("alice"));
    assert.deepEqual(dreams.at(-1), ["a1", "a2", "a3", "a4", "a5", "a6"]);
    assert.equal(journal().length, 1);
    assert.deepEqual(waiting(), ["b1", "b2"]);
  });

  for (const [failure, answer] of [["an unreachable model", new Error("429")], ["a refusal", ""]]) {
    it(`keeps the turns after ${failure} and asks again only after a wait`, async (t) => {
      const { run, turns, dreams, waiting, journal, gate, letPass } = harness(t);
      const workspaceDir = makeTempDir("light-dream-diary-");
      const from = { ...ctx, workspaceDir };
      gate.answer = answer;
      assert.equal(await run(turns("a1", "a2", "a3"), from), false);
      assert.deepEqual(waiting(), ["a1", "a2", "a3"]);
      assert.deepEqual(journal(), [], "no dream without insights");
      assert.equal(existsSync(join(workspaceDir, "memory", "dream-diary")), false, "and no diary entry");

      gate.answer = "[]";
      assert.equal(await run(turns("a4", "a5"), from), true);
      assert.equal(await run(turns("a6"), from), true);
      assert.equal(dreams.length, 1, "not after every turn");
      letPass(11 * 60_000);
      assert.equal(await run(turns("a7"), from), true);
      assert.deepEqual(dreams.at(-1), ["a1", "a2", "a3", "a4", "a5", "a6", "a7"]);
      assert.deepEqual(waiting(), []);
      assert.equal(journal().length, 1);
    });
  }

  it("gives turns up after five attempts, not the ones that came later", async (t) => {
    const { run, turns, dreams, waiting, gate, letPass, open } = harness(t);
    gate.answer = new Error("bad request");
    await run(turns("poison 1", "poison 2", "poison 3"));
    for (const [index, minutes] of [10, 60, 6 * 60, 24 * 60].entries()) {
      letPass((minutes - 1) * 60_000);
      assert.equal(await run(turns(`early ${index}`)), true);
      assert.equal(dreams.length, index + 1, `still waiting after ${minutes - 1} minutes`);
      letPass(2 * 60_000);
      assert.equal(await run([]), false);
      assert.equal(dreams.length, index + 2);
    }
    assert.deepEqual(waiting(), ["early 0", "early 1", "early 2", "early 3"]);
    assert.deepEqual(open().readHooks().agent_end.dreamedTurnIds, ["turn_poison 1", "turn_poison 2", "turn_poison 3"]);
    // Handed over again, the given up turns stay out.
    gate.answer = "[]";
    letPass(25 * 60 * 60_000);
    await run(turns("poison 1", "poison 2", "poison 3"));
    assert.deepEqual(dreams.at(-1), ["early 0", "early 1", "early 2", "early 3"]);
  });

  it("does not count an aborted dream as an attempt", async (t) => {
    const { run, turns, dreams, waiting, gate } = harness(t);
    const signal = new AbortController();
    const block = Promise.withResolvers();
    gate.wait = block.promise;
    const first = run(turns("a1", "a2", "a3"), ctx, { signal: signal.signal });
    while (!dreams.length) await new Promise(resolve => setTimeout(resolve, 5));
    signal.abort();
    gate.wait = null;
    block.resolve();
    assert.equal(await first, false);
    assert.equal(await run([]), true);
    assert.equal(dreams.length, 2);
    assert.deepEqual(waiting(), []);
  });

  it("waits for a dream of the session that is still running", async (t) => {
    const { run, turns, dreams, waiting, gate } = harness(t);
    for (const fails of [false, true]) {
      const tag = fails ? "failed" : "done";
      dreams.length = 0;
      const block = Promise.withResolvers();
      gate.wait = block.promise;
      const signal = new AbortController();
      const first = run(turns(`${tag} 1`, `${tag} 2`, `${tag} 3`), ctx, { signal: signal.signal });
      while (!dreams.length) await new Promise(resolve => setTimeout(resolve, 5));
      const second = run(turns(`${tag} 4`, `${tag} 5`));
      const third = run(turns(`${tag} 6`));
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(dreams.length, 1);
      if (fails) signal.abort();
      gate.wait = null;
      block.resolve();
      assert.deepEqual(await Promise.all([first, second, third]), [!fails, true, true]);
      assert.deepEqual(dreams.slice(1), fails ? [["failed 1", "failed 2", "failed 3", "failed 4", "failed 5"]] : [["done 4", "done 5", "done 6"]]);
      assert.deepEqual(waiting(), fails ? ["failed 6"] : []);
    }
  });

  it("does not dream when the turns cannot be stored", async (t) => {
    const { run, turns, dreams, open } = harness(t);
    const neoStore = { ...open(), recordHookAsync: async () => { throw new Error("lock"); } };
    assert.equal(await run(turns("a1", "a2", "a3"), ctx, { neoStore }), false);
    assert.deepEqual(dreams, []);
  });

  it("limits number, size and age of the waiting turns", async (t) => {
    const { run, turns, dreams, waiting, open } = harness(t);
    const many = (prefix, count) => turns(...Array.from({ length: count }, (_, i) => `${prefix}${i}`));
    await run(turns("a1", "x".repeat(5000)));
    assert.equal(waiting()[1].length, 600);
    assert.equal(await run(many("replay", 51)), true, "a run above the limit is done without a dream");
    assert.deepEqual(dreams, []);
    assert.equal(waiting().length, 2, "and leaves the waiting turns alone");
    await run(many("b", 48));
    assert.equal(dreams[0].length, 50);
    assert.deepEqual(waiting(), []);

    await run(turns("old 1", "old 2"));
    const { openDreamTurns } = open().readHooks().agent_end;
    open().recordHook("agent_end", { openDreamTurns: openDreamTurns.map(turn => ({ ...turn, heldAt: turn.heldAt - 8 * 86_400_000 })) });
    await run(turns("new 1", "new 2"));
    assert.equal(dreams.length, 1);
    assert.deepEqual(waiting(), ["new 1", "new 2"]);
    for (let i = 0; i < 30; i += 1) await run(turns(`sender ${i}`, `answer ${i}`), as(`sender-${i}`));
    assert.equal(waiting().length, 50);
    assert.equal(dreams.length, 1);
  });
});

for (const deferPostTurnLlm of [true, false]) {
  test(`plain chat, ${deferPostTurnLlm ? "queue" : "inline"}: a dream for every second exchange across /new and a restart`, async (t) => {
    let { api, baseDbPath, agentId, purposes } = await startPlugin(t, { deferPostTurnLlm });
    const session = `agent:${agentId}:main`;
    const context = { agentId, workspaceDir: baseDbPath, sessionKey: session, sessionId: "one", messageProvider: "telegram", senderId: "owner", chatId: "private-chat" };
    const store = createNeoStore(join(baseDbPath, "_neo"), workspaceKeyFromContext(context), { hookAgentId: agentId });
    const state = () => postTurnStore(store, session).readHooks().agent_end || {};
    const at = Date.now();
    const exchange = (i) => [
      { role: "user", content: `What is still missing for item ${i} of the moving list?`, timestamp: at + i * 60_000 },
      { role: "assistant", content: `Item ${i} of the moving list still needs a signature.`, timestamp: at + i * 60_000 + 5000 },
    ];
    let messages = [];
    const step = async (i) => {
      const before = state().lastProcessedTurn;
      messages = [...messages, ...exchange(i)];
      await api._emit("agent_end", { success: true, runId: `run-${i}`, sessionKey: session, sessionId: context.sessionId, messages }, context);
      if (deferPostTurnLlm) {
        await api._commands.find(command => command.name === "plur1bus").handler({
          args: "internal post-turn-refine", agentId, channel: "cron", origin: "cron", source: "cron",
          sessionKey: `agent:${agentId}:cron:plur1bus-post-turn-refine`, config: {}, workspaceDir: baseDbPath,
        });
      }
      const done = () => state().lastProcessedTurn !== before && (state().openDreamTurns || []).length === (i % 2 ? 2 : 0);
      for (let wait = 0; wait < 500 && !done(); wait += 1) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(done(), `exchange ${i}`);
    };
    const dreamt = () => dreamJournal(store.paths.dreams).map(dream => dream.turnCount);
    await step(1);
    assert.deepEqual(dreamt(), []);
    messages = []; // /new
    context.sessionId = "two";
    await step(2);
    assert.deepEqual(dreamt(), [4]);
    await step(3);
    await api._shutdown();
    ({ api, purposes } = await startPlugin(t, { deferPostTurnLlm }, { baseDbPath }));
    await step(4);
    assert.deepEqual(dreamt(), [4, 4]);
    assert.equal(purposes.filter(purpose => purpose === "conversation-insights").length, 1);
  });
}

test("queue: a failing dream neither holds back the episodes nor loses its turns", async (t) => {
  const { api, baseDbPath, agentId } = await startPlugin(t);
  const session = `agent:${agentId}:main`;
  const context = { agentId, workspaceDir: baseDbPath, sessionKey: session, sessionId: "one", messageProvider: "telegram", senderId: "owner", chatId: "private-chat" };
  const store = createNeoStore(join(baseDbPath, "_neo"), workspaceKeyFromContext(context), { hookAgentId: agentId });
  const state = () => postTurnStore(store, session).readHooks().agent_end;
  const refine = async () => JSON.parse((await api._commands.find(command => command.name === "plur1bus").handler({
    args: "internal post-turn-refine", agentId, channel: "cron", origin: "cron", source: "cron",
    sessionKey: `agent:${agentId}:cron:plur1bus-post-turn-refine`, config: {}, workspaceDir: baseDbPath,
  })).text);
  const messages = ["The meeting moves to Thursday.", "Noted, Thursday.", "And the room changes as well.", "I will book the other room."]
    .map((content, i) => ({ role: i % 2 ? "assistant" : "user", content }));
  mkdirSync(store.paths.dreams, { recursive: true });
  await api._emit("agent_end", { success: true, runId: "run-1", sessionKey: session, sessionId: "one", messages }, context);
  assert.equal((await refine()).failed, 1);
  assert.equal(state().episodedTurnIds.length, 4);
  assert.equal(state().openDreamTurns.length, 4);
  rmSync(store.paths.dreams, { recursive: true });
  assert.equal((await refine()).processed, 1);
  assert.deepEqual(dreamJournal(store.paths.dreams).map(dream => dream.turnCount), [4]);
  assert.deepEqual(state().openDreamTurns, []);
  assert.equal(state().episodedTurnIds.length, 4);
});

test("queue: an unreachable model holds back no episodes of other chats, and the dreams follow", async (t) => {
  const { api, baseDbPath, agentId, purposes } = await startPlugin(t);
  api._gate = async (purpose) => { if (purpose === "conversation-insights") throw new Error("429"); };
  const chats = ["one", "two"].map((chat) => {
    const session = `agent:${agentId}:telegram:direct:${chat}`;
    const context = { agentId, workspaceDir: baseDbPath, sessionKey: session, sessionId: chat, messageProvider: "telegram", senderId: chat, chatId: chat };
    const store = createNeoStore(join(baseDbPath, "_neo"), workspaceKeyFromContext(context), { hookAgentId: agentId });
    return { chat, session, context, store, state: () => postTurnStore(store, session).readHooks().agent_end };
  });
  const refine = async () => JSON.parse((await api._commands.find(command => command.name === "plur1bus").handler({
    args: "internal post-turn-refine", agentId, channel: "cron", origin: "cron", source: "cron",
    sessionKey: `agent:${agentId}:cron:plur1bus-post-turn-refine`, config: {}, workspaceDir: baseDbPath,
  })).text);
  for (const { chat, session, context } of chats) {
    const messages = [`The meeting of group ${chat} moves to Thursday.`, "Noted, Thursday.", "And the room changes as well."]
      .map((content, i) => ({ role: i % 2 ? "assistant" : "user", content }));
    await api._emit("agent_end", { success: true, runId: `run-${chat}`, sessionKey: session, sessionId: chat, messages }, context);
  }
  assert.deepEqual((({ failed, remaining }) => ({ failed, remaining }))(await refine()), { failed: 2, remaining: 2 });
  const [{ store }] = chats;
  for (const { state } of chats) {
    assert.equal(state().episodedTurnIds.length, 3);
    assert.equal(state().openDreamTurns.length, 3);
  }
  assert.deepEqual(dreamJournal(store.paths.dreams), []);

  // Too early for a second attempt: the queue is done, the turns stay in the session.
  assert.equal((await refine()).remaining, 0);
  assert.equal(purposes.filter(purpose => purpose === "conversation-insights").length, 2);
  for (const { state } of chats) assert.equal(state().openDreamTurns.length, 3);
});

test("a group episode names everybody who wrote", async (t) => {
  for (const deferPostTurnLlm of [true, false]) {
    const { api, baseDbPath, agentId } = await startPlugin(t, { deferPostTurnLlm });
    writeFileSync(join(baseDbPath, "USER.md"), "- **Name:** Owner\n");
    const session = `agent:${agentId}:telegram:group:-1001`;
    const context = { agentId, workspaceDir: baseDbPath, sessionKey: session, sessionId: "one", messageProvider: "telegram", senderId: "42", chatId: "-1001" };
    const store = createNeoStore(join(baseDbPath, "_neo"), workspaceKeyFromContext(context), { hookAgentId: agentId });
    const said = (senderId, senderName, content) => ({ role: "user", content, senderId, senderName, chatType: "group" });
    await api._emit("agent_end", {
      success: true, runId: "run-1", sessionKey: session, sessionId: "one", messages: [
        said("42", "Ada", "The meeting moves to Thursday."),
        said("43", "Grace", "And the room changes as well."),
        { role: "assistant", content: "Noted, I will book the other room." },
      ],
    }, context);
    if (deferPostTurnLlm) {
      await api._commands.find(command => command.name === "plur1bus").handler({
        args: "internal post-turn-refine", agentId, channel: "cron", origin: "cron", source: "cron",
        sessionKey: `agent:${agentId}:cron:plur1bus-post-turn-refine`, config: {}, workspaceDir: baseDbPath,
      });
    }
    for (let wait = 0; wait < 500 && !dreamJournal(store.paths.episodes).length; wait += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(dreamJournal(store.paths.episodes).at(-1)?.participants.slice(0, 2), ["Ada", "Grace"]);
  }
});
