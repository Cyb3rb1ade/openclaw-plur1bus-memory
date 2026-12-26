// A CLI run reports its answer as one text; the transcript, and so the next history, holds
// the texts between the tool calls as messages of their own (N57-D-2).
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";

import { createNeoStore, turnEventsFromMessages, workspaceKeyFromContext } from "../lib/neo-arch.js";
import { POST_TURN_QUEUE_DIR } from "../lib/post-turn-queue.js";
import { entryFiles, startPlugin } from "./helpers/post-turn-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const START = Date.UTC(2027, 0, 18);
const identity = { workspaceKey: "main", agentId: "main", sessionId: "s", sessionKey: "agent:main:telegram:direct:1" };
const makeStore = () => createNeoStore(makeTempDir(), "main", { hookAgentId: "main" });
const user = (content, at) => ({ role: "user", content, timestamp: at });
const assistant = (text, at) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: at });
const textOf = message => (typeof message.content === "string" ? message.content : message.content.map(block => block.text).join("\n"));

/** The host side of one chat: `rows` is the transcript, `reported` what each run handed over as new. */
function cliChat(startAt = START) {
  let clock = startAt;
  const self = {
    rows: [],
    reported: [],
    /** @returns {{event: object[], added: object[], rows: object[]}} history of this run and the rows it leaves */
    run(question, parts, { gaps = [], window = 100 } = {}) {
      const asked = user(question, clock += 60_000);
      const rows = parts.map(part => assistant(part.trim(), clock += 8_000));
      const joined = assistant(parts.reduce((text, part, i) => text + (gaps[i - 1] ?? "\n\n") + part), clock + 200);
      rows.at(-1).timestamp = clock += 400;
      const event = [...self.rows.slice(-window), asked, joined];
      self.rows.push(asked, ...rows);
      self.reported.push(asked, joined);
      return { event, added: [asked, joined], rows: [asked, ...rows] };
    },
  };
  return self;
}

/** Tracks one history; `fresh` are the turns that no earlier run had. */
function tracker(store, options) {
  let done = 0;
  const journal = new Map();
  return {
    journal,
    async see(event) {
      const { messages, turnTags } = await store.trackTurnHistory(identity, event, options);
      assert.equal(turnTags.length, messages.length);
      const turns = turnEventsFromMessages(messages, { ...identity, turnTags });
      for (const turn of turns) journal.set(turn.id, turn.content);
      const fresh = messages.filter((_, i) => turnTags[i]?.[2] > done);
      done = Math.max(done, ...turnTags.map(tag => tag?.[2] || 0));
      return { messages, turnTags, turns, fresh: fresh.map(textOf) };
    },
  };
}

test("an answer in parts is the answer that was reported, with its ID and its text", async () => {
  for (const [name, parts, gaps] of [
    ["one text in between", ["Ich schaue nach.", "Der Umzug ist am Montag."]],
    ["line breaks and spaces inside", ["Erst  die Liste:\n\n- eins\n-  zwei", "Dann\tder Rest.\n\nFertig."]],
    ["line break of a result", ["Teil eins.", "Teil zwei.", "Teil drei."], ["\n\n", "\n"]],
    ["very short part", ["…", "Gefunden."]],
    ["equal parts", ["Moment.", "Moment.", "Erledigt."]],
    ["more than the ID covers", ["Lang. ".repeat(900).trim(), "Und der Schluss."]],
    ["no text after the last tool", ["Ich lege es an.", "Ich trage es ein."]],
  ]) {
    const chat = cliChat();
    const { see, journal } = tracker(makeStore());
    const first = chat.run("Wann ist der Umzug?", parts, { gaps });
    const { turns: [, answer] } = await see(first.event);
    const second = chat.run("Danke, und wo?", ["Moment.", "In Kiel."]);
    const result = await see(second.event);
    assert.deepEqual(result.fresh, second.added.map(textOf), name);
    assert.deepEqual(result.messages.map(textOf), chat.reported.map(textOf), `${name}: exact text`);
    assert.equal(result.turns[1].id, answer.id, name);
    assert.equal(journal.size, 4, name);
  }
});

test("every answer counts once in random windows, with cuts and equal texts", async () => {
  let state = 5;
  const random = limit => (state = (state * 48271) % 2147483647) % limit;
  const chat = cliChat();
  const { see, journal } = tracker(makeStore());
  const texts = run => ["Moment.", "Erledigt.", `Schritt ${run} mit\n\n- Liste`, `Stand ${run}.${random(9)}`, "…"];
  for (let run = 0; run < 160; run += 1) {
    // A cut never falls into the newest answer here; see the next test for that.
    const newest = chat.rows.findLastIndex(row => row.role === "user");
    if (random(12) === 0 && newest > 4) chat.rows.splice(0, newest - random(Math.min(newest, 8)));
    const parts = Array.from({ length: 1 + random(5) }, () => texts(run)[random(5)]);
    const { event, added } = chat.run(random(3) ? `Frage ${run}` : "Weiter", parts, { gaps: parts.map(() => (random(4) ? "\n\n" : "\n")) });
    const { fresh } = await see(event);
    assert.deepEqual(fresh, added.map(textOf).filter(text => text.length > 1), `run ${run}`);
  }
  assert.equal(journal.size, chat.reported.filter(message => textOf(message).length > 1).length);
});

test("a compaction in the middle of the newest answer doubles its rest once and loses nothing", async () => {
  const chat = cliChat();
  const { see, journal } = tracker(makeStore());
  await see(chat.run("Frage eins", ["Teil a.", "Teil b.", "Teil c."]).event);
  chat.rows.splice(0, 2);
  const second = chat.run("Frage zwei", ["Ich sehe nach.", "Ja."]);
  assert.deepEqual((await see(second.event)).fresh, ["Teil b.", "Teil c.", ...second.added.map(textOf)]);
  // The same cut after the parts were seen once is recognised.
  chat.rows.splice(0, chat.rows.findLastIndex(row => row.role === "user"));
  const third = chat.run("Frage drei", ["Nein."]);
  assert.deepEqual((await see(third.event)).fresh, third.added.map(textOf));
  chat.rows.splice(0, chat.rows.length - 2);
  const known = cliChat(START + 86_400_000);
  const other = tracker(makeStore());
  await other.see(known.run("Frage eins", ["Teil a.", "Teil b.", "Teil c."]).event);
  await other.see(known.run("Frage zwei", ["Ja."]).event);
  known.rows.splice(0, 2);
  const last = known.run("Frage drei", ["Nein."]);
  assert.deepEqual((await other.see(last.event)).fresh, last.added.map(textOf));
  assert.equal(other.journal.size, 6);
  assert.equal(journal.size, 8);
});

test("parts that were logged first take the late report of the whole answer apart", async () => {
  const chat = cliChat();
  const { see, journal } = tracker(makeStore());
  await see(chat.run("Frage null", ["Antwort null."]).event);
  const late = chat.run("Frage eins", ["Ich  sehe nach:\n- hier", "Dort.", "Ja."], { gaps: ["\n\n", "\n"] });
  const next = chat.run("Frage zwei", ["Nein."]);
  const { fresh } = await see(next.event);
  assert.deepEqual(fresh, [...late.rows, ...next.added].map(textOf));
  const ids = [...journal.keys()];
  const result = await see(late.event);
  assert.deepEqual(result.fresh, []);
  assert.deepEqual(result.messages.slice(-3).map(textOf), late.rows.slice(1).map(textOf));
  assert.deepEqual([...journal.keys()], ids);
  // The next history shows the parts again, each under its own number.
  const third = chat.run("Frage drei", ["Doch."]);
  assert.deepEqual((await see(third.event)).fresh, third.added.map(textOf));
});

test("different answers are never taken for one", async () => {
  const base = START + 3_600_000;
  const history = [user("Frage", base), assistant("Ja. Gut.", base + 1_000)];
  for (const [name, later] of [
    ["later messages with the same words", [assistant("Ja.", base + 60_000), assistant("Gut.", base + 61_000)]],
    ["without times", [{ role: "assistant", content: "Ja." }, { role: "assistant", content: "Gut." }]],
    ["another word", [assistant("Ja.", base + 500), assistant("Gut!", base + 900)]],
    ["one part missing", [assistant("Gut.", base + 900)]],
    ["a question in between", [assistant("Ja.", base + 500), user("Und?", base + 600), assistant("Gut.", base + 900)]],
  ]) {
    const { see } = tracker(makeStore());
    await see(history);
    const next = user("Weiter?", base + 90_000);
    assert.deepEqual((await see([history[0], ...later, next])).fresh, [...later, next].map(textOf), name);
  }
  // The answer itself is still there: the messages next to it are new.
  const { see } = tracker(makeStore());
  await see(history);
  const beside = [assistant("Ja.", base + 1_500), assistant("Gut.", base + 2_000)];
  assert.deepEqual((await see([...history, ...beside])).fresh, beside.map(textOf));
  // Texts that only share the start their ID covers.
  const long = "Lang. ".repeat(900).trim();
  const other = tracker(makeStore());
  await other.see([user("Frage", base), assistant(`${long}\n\nSchluss.`, base + 1_000)]);
  const changed = [assistant(long, base + 500), assistant("Ganz anders.", base + 900)];
  assert.equal((await other.see([user("Frage", base), ...changed])).fresh.length, 2);
});

test("a log without the hashes of the answers stays readable and keeps its IDs", async () => {
  const store = makeStore();
  const chat = cliChat();
  const { see } = tracker(store);
  const { turns: before } = await see(chat.run("Frage eins", ["Antwort eins."]).event);
  const { turns } = await see(chat.run("Frage zwei", ["Moment.", "Antwort zwei."]).event);
  const saved = JSON.parse(readFileSync(store.paths.turnHistory, "utf8"));
  for (const session of Object.values(saved.sessions)) session.log = session.log.split(" ").map(entry => entry.split(".").slice(0, 4).join(".")).join(" ");
  writeFileSync(store.paths.turnHistory, JSON.stringify(saved));
  const next = chat.run("Frage drei", ["Moment.", "Antwort drei."]);
  const result = await see(next.event);
  assert.deepEqual(result.turns.slice(0, 3).map(turn => turn.id), [...before, turns[2]].map(turn => turn.id));
  assert.deepEqual(result.fresh, ["Moment.", "Antwort zwei.", ...next.added.map(textOf)], "in doubt a double");
  const after = chat.run("Frage vier", ["Moment.", "Antwort vier."]);
  assert.deepEqual((await see(after.event)).fresh, after.added.map(textOf));
});

test("journal, episodes and memories of the plugin hold every answer once", async (t) => {
  const plugin = await startPlugin(t);
  for (const [name, sessionKey, memories] of [
    ["direct chat", `agent:${plugin.agentId}:telegram:direct:5`, true],
    ["session without a chat", `agent:${plugin.agentId}:main`, false],
  ]) {
    const context = { agentId: plugin.agentId, workspaceDir: plugin.baseDbPath, sessionKey, sessionId: sessionKey, messageProvider: "telegram", senderId: "5", chatId: "5" };
    const chat = cliChat();
    for (let run = 1; run <= 4; run += 1) {
      const { event } = chat.run(`Wie steht es um Punkt ${run} der Umzugsliste`, [`Ich sehe in der Umzugsliste nach Punkt ${run}`, `Punkt ${run} der Umzugsliste ist abgehakt`], { gaps: [run % 2 ? "\n\n" : "\n"] });
      await plugin.api._emit("agent_end", { success: true, runId: `${name}-${run}`, sessionKey, sessionId: sessionKey, messages: event }, context);
    }
    const expected = chat.reported.map(textOf);
    const store = createNeoStore(join(plugin.baseDbPath, "_neo"), workspaceKeyFromContext(context), { hookAgentId: plugin.agentId });
    const journal = readFileSync(store.paths.turns, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(turn => turn.sessionId === sessionKey);
    assert.deepEqual(journal.map(turn => turn.content), expected, `${name}: journal`);
    const queue = join(plugin.baseDbPath, POST_TURN_QUEUE_DIR, plugin.agentId);
    const queued = entryFiles(plugin.baseDbPath, plugin.agentId).map(file => JSON.parse(readFileSync(join(queue, file), "utf8"))).filter(entry => entry.sessionKey === sessionKey);
    assert.deepEqual(queued.flatMap(entry => entry.turns).map(turn => turn.content), expected, `${name}: work after the turn`);
    const dir = join(plugin.baseDbPath, plugin.agentId);
    assert.ok(existsSync(dir));
    const db = await connect(dir);
    const rows = (await (await db.openTable("memories")).query().toArray()).filter(row => row.sessionKey === sessionKey && row.sourceMessageRole === "assistant").map(row => row.text);
    // Without a chat no search by text is possible, so equal messages are stored again there (as before).
    assert.ok(rows.every(row => expected.includes(row)), `${name}: no memory of a part`);
    if (memories) assert.deepEqual(rows.sort(), expected.filter((_, i) => i % 2).sort(), `${name}: memories`);
  }
});
