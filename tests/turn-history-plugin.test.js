// Every real message is journaled once and handed to the work after the turn
// once, whatever part of the history the host reports. Runs through the
// registered plugin; the journal is compared with the queue of episodes and
// light dreams.
//
// | history                      | dated | same length | times |
// | grows                        | yes/no| -           | equal |
// | CLI window (100 + current)   | yes   | yes         | moved |
// | compaction: shorter/equal/longer      | yes  | moved |
// | /new: shorter/equal/longer            | yes  |       |
// | tool steps, background run   | mixed |             |       |
// | restart, upgrade of v7.29.3  | yes   |             |       |
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createNeoStore, turnEventsFromMessages, turnIdentityParams, workspaceKeyFromContext } from "../lib/neo-arch.js";
import { POST_TURN_QUEUE_DIR } from "../lib/post-turn-queue.js";
import { entryFiles, startPlugin } from "./helpers/post-turn-plugin.js";

const START = Date.UTC(2027, 0, 18);
const text = message => message.content;

/** One chat on the host side: `all` holds every message that was ever sent. */
function chat(plugin, name, { dated = true, step = 60_000 } = {}) {
  const sessionKey = `agent:${plugin.agentId}:telegram:direct:${name}`;
  const context = { agentId: plugin.agentId, workspaceDir: plugin.baseDbPath, sessionKey, sessionId: `s-${name}`, messageProvider: "telegram", senderId: name, chatId: name };
  let clock = START;
  let count = 0;
  const stamp = message => (dated ? { ...message, timestamp: clock += step } : message);
  const self = {
    all: [],
    /** New messages; the short answers repeat. Short texts keep the run out of the vector store. */
    say(exchanges) {
      const added = [];
      for (let i = 0; i < exchanges; i += 1) {
        count += 1;
        added.push(stamp({ role: "user", content: count % 2 ? `Q${count} ${name}?` : "Yes." }));
        added.push(stamp({ role: "assistant", content: count % 3 ? `A${count} ${name}.` : "Done." }));
      }
      self.all.push(...added);
      return added;
    },
    push(...messages) { self.all.push(...messages); return messages; },
    pause(ms) { clock += ms; },
    context,
    run: (messages, extra = {}) => plugin.api._emit("agent_end", { success: true, runId: `run-${name}-${count}`, sessionKey, sessionId: context.sessionId, messages, ...extra }, { ...context, ...extra }),
    records() {
      const store = createNeoStore(join(plugin.baseDbPath, "_neo"), workspaceKeyFromContext(context), { hookAgentId: plugin.agentId });
      const journal = existsSync(store.paths.turns)
        ? readFileSync(store.paths.turns, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(turn => turn.sessionId === context.sessionId) : [];
      const dir = join(plugin.baseDbPath, POST_TURN_QUEUE_DIR, plugin.agentId);
      const queued = entryFiles(plugin.baseDbPath, plugin.agentId).map(file => JSON.parse(readFileSync(join(dir, file), "utf8")))
        .filter(entry => entry.sessionKey === sessionKey).flatMap(entry => entry.turns);
      return { journal, queued };
    },
    check(label) {
      const { journal, queued } = self.records();
      // Tool results never reach the journal of the worker.
      assert.deepEqual(journal.map(text).sort(), self.all.filter(message => message.role !== "toolResult").map(text).sort(), `${label}: journal`);
      assert.deepEqual(queued.map(text), self.all.map(text), `${label}: work after the turn`);
      assert.equal(new Set(queued.map(turn => turn.id)).size, queued.length, `${label}: IDs are unique`);
      const ids = new Set(journal.map(turn => turn.id));
      assert.ok(queued.every(turn => turn.role === "tool" || ids.has(turn.id)), `${label}: queue and journal share the IDs`);
    },
  };
  return self;
}

// The host stamps a prompt at the end of the run and reads the time of the
// transcript later; answers move by less than a second.
const reread = messages => messages.map(message => ({ ...message, timestamp: message.timestamp + (message.role === "user" ? -40_000 : 700) }));

test("growing histories, dated and undated, with equal times and a repeated report", async (t) => {
  const plugin = await startPlugin(t);
  for (const [name, options] of [["dated", {}], ["undated", { dated: false }], ["burst", { step: 0 }]]) {
    const c = chat(plugin, name, options);
    for (let i = 0; i < 3; i += 1) {
      c.say(2);
      await c.run(c.all);
    }
    await c.run(c.all);
    c.check(name);
  }
});

test("a CLI window of 100 messages slides over 160 exchanges of two chats, with a restart", async (t) => {
  let plugin = await startPlugin(t);
  const chats = ["left", "right"].map(name => chat(plugin, name));
  for (let i = 0; i < 20; i += 1) {
    if (i === 14) {
      await plugin.api._shutdown();
      const next = await startPlugin(t, {}, { baseDbPath: plugin.baseDbPath });
      plugin.api = next.api;
    }
    for (const c of i % 5 ? chats.slice(0, 1) : chats) {
      const before = reread(c.all.slice(-100));
      await c.run([...before, ...c.say(8)]);
    }
  }
  chats[0].check("one chat");
  chats[1].check("the other chat");
});

test("compaction and /new leave a shorter, an equally long or a longer history", async (t) => {
  const plugin = await startPlugin(t);
  for (const [name, kept] of [["compacted", 2], ["reset", 0]]) {
    for (const [length, added] of [["shorter", 3], ["equal", 6 - kept / 2], ["longer", 8]]) {
      const c = chat(plugin, `${name}-${length}`);
      await c.run(c.say(6));
      c.pause(3_600_000);
      let history = c.all.slice(c.all.length - kept);
      history = [...reread(history), ...c.say(added)];
      await c.run(history);
      // A second cut directly after the first one, then normal growth.
      history = [...reread(history.slice(-kept || history.length)), ...c.say(1)];
      await c.run(history);
      history = [...history, ...c.say(2)];
      await c.run(history);
      c.check(`${name}, ${length}`);
    }
  }
});

test("tool steps, background runs and missing times keep their place", async (t) => {
  const plugin = await startPlugin(t);
  const c = chat(plugin, "tools");
  c.say(1);
  const tools = (n) => [
    { role: "assistant", content: [{ type: "toolCall", id: `call-${n}`, name: "web_search" }], timestamp: START + n },
    { role: "toolResult", toolCallId: `call-${n}`, toolName: "web_search", content: "Open at nine.", timestamp: START + n },
    { role: "toolResult", toolCallId: `bulk-${n}`, toolName: "exec", content: "raw shell output", timestamp: START + n },
  ];
  const real = c.all;
  const host = [...real];
  const step = async (messages, extra) => { host.push(...messages); await c.run([...host], extra); };
  await c.run([...host]);
  for (let n = 1; n <= 2; n += 1) {
    const calls = tools(n);
    real.push(calls[1]);
    host.push(...calls);
    await step(c.say(1));
  }
  // A background run in the same chat is journaled; its turns follow with the next chat run.
  await step(c.push({ role: "user", content: "Inbox?" }, { role: "assistant", content: "Empty." }), { trigger: "cron" });
  await step(c.say(1));
  host.splice(0, host.length - 3);
  await step(c.push({ role: "user", content: "Yes." }, { role: "assistant", content: "No time." }));
  c.check("tools");
});

test("an upgrade from v7.29.3 keeps its IDs and loses no repeated answer", async (t) => {
  const plugin = await startPlugin(t);
  // `window`: what v7.29.3 saw of its history; `kept`: what the first run after the upgrade still carries.
  for (const [name, window, kept, options] of [["grown", 12, 12], ["window", 6, 4], ["compacted", 12, 2], ["fresh", 12, 0], ["undated", 12, 12, { dated: false }]]) {
    const c = chat(plugin, `old-${name}`, options);
    c.say(6);
    const workspaceKey = workspaceKeyFromContext(c.context);
    const identity = turnIdentityParams({}, c.context, workspaceKey);
    const open = options => createNeoStore(join(plugin.baseDbPath, "_neo"), workspaceKey, options);
    for (let end = 2; end <= 12; end += 2) open().appendCaptureBatch({ turns: turnEventsFromMessages(c.all.slice(Math.max(0, end - window), end), identity) });
    const old = c.records().journal.map(turn => turn.id);
    const own = open({ hookAgentId: plugin.agentId });
    own.recordHook("agent_end", { lastProcessedMessageCount: 12, episodedTurnIds: [...(own.readHooks().agent_end?.episodedTurnIds || []), ...old] });
    let history = c.all.slice(12 - kept);
    for (let i = 0; i < 2; i += 1) {
      history = [...history, ...c.say(options ? 1 : 2)];
      await c.run(history);
    }
    const { journal, queued } = c.records();
    assert.deepEqual(journal.slice(0, old.length).map(turn => turn.id), old, name);
    // Two answers that v7.29.3 lost in its window are made up for.
    assert.equal(old.length, name === "window" ? 10 : 12, name);
    assert.deepEqual(journal.map(text).sort(), c.all.map(text).sort(), `${name}: journal`);
    assert.deepEqual(queued.map(text), journal.slice(old.length).map(text), `${name}: work after the turn`);
  }
});
