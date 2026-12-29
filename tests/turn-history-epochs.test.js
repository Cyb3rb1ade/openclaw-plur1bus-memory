// Turn IDs and sequence numbers across cut histories (trackTurnHistory) and the repeat of
// an episode commit whose proof could not be written.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPostTurnWorkers, postTurnStore } from "../engine/capture/post-turn-work.js";
import { createEpisode, writeEpisodeToVault } from "../lib/episodes.js";
import { createNeoStore, turnEventsFromMessages } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const sessionKey = "agent:main:telegram:direct:1";
const start = Date.UTC(2027, 0, 18);
const user = (content, minute) => ({ role: "user", content, timestamp: start + minute * 60_000 });
const assistant = (content, minute) => ({ role: "assistant", content, timestamp: start + minute * 60_000 });
const identity = { workspaceKey: "main", agentId: "main", sessionId: "s", sessionKey };
const track = async (store, ...args) => (await store.trackTurnHistory(...args)).turnTags;
const makeStore = () => createNeoStore(makeTempDir(), "main", { hookAgentId: "main" });
const history = [user("Soll das Backup laufen?", 0), assistant("Soll ich es starten?", 1), user("Ja, bitte", 2), assistant("Das Backup läuft.", 3)];
const turnIds = (messages, turnTags) => turnEventsFromMessages(messages, { ...identity, turnTags }).map(turn => turn.id);
const undated = messages => messages.map(({ role, content }) => ({ role, content }));

test("an uncut history keeps the IDs of v7.29.3, a repeated or late report adds nothing", async () => {
  const store = makeStore();
  const longer = [...history, user("Ja, bitte", 5), assistant("Erledigt.", 6)];
  assert.deepEqual(turnIds(history, await track(store, identity, history)), turnIds(history));
  const tags = await track(store, identity, longer);
  assert.deepEqual(turnIds(longer, tags), turnIds(longer));
  assert.ok(tags.every((tag, i) => !i || tag[2] === tags[i - 1][2] + 1), "sequence numbers grow with the history");
  assert.deepEqual(await track(store, identity, longer), tags);
  assert.deepEqual(await track(store, identity, longer.slice(0, 2)), tags.slice(0, 2), "an older run that finishes late");
  const next = [...longer, user("Ja, bitte", 7)];
  assert.deepEqual(turnIds(next, await track(store, identity, next)), turnIds(next));
});

test("a run that could not be noted gets the same IDs in the next one", async () => {
  const store = makeStore();
  await track(store, identity, history);
  const cut = [history[3], user("Ja, bitte", 60), assistant("Erledigt.", 61)];
  const unnoted = await track(store, identity, cut, { record: false });
  const noted = await track(store, identity, [...cut, user("Ja, bitte", 70)]);
  assert.deepEqual(noted.slice(0, 3), unnoted);
  assert.equal(new Set([...turnIds(history), ...turnIds(cut, unnoted), turnIds([user("Ja, bitte", 70)], noted.slice(3))[0]]).size, 7);
});

test("a background run opens no session, but its messages count in a known one", async () => {
  const store = makeStore();
  assert.equal(await track(store, { ...identity, sessionKey: "cron" }, history, { background: true }), null);
  assert.equal(existsSync(store.paths.turnHistory), false);
  const tags = await track(store, identity, history);
  const [beat] = await track(store, identity, [user("Kurzer Rundgang", 30)], { background: true });
  const next = [...history, user("Kurzer Rundgang", 30), user("Ja, bitte", 40)];
  const all = await track(store, identity, next);
  assert.deepEqual(all.slice(0, 5), [...tags, beat], "the short background history was no cut");
  assert.equal(new Set(turnIds(next, all)).size, 6);
});

test("without times a new history is told apart unless it repeats the last messages", async () => {
  const store = makeStore();
  const known = undated(history);
  const tags = await track(store, identity, known);
  // One equal text proves nothing: a reset that starts with the same words.
  const reset = undated([user("Ja, bitte", 0), user("Neues Thema", 1)]);
  const fresh = await track(store, identity, reset);
  assert.ok(turnIds(reset, fresh).every(id => !turnIds(known, tags).includes(id)));
  const kept = [...reset, ...undated([user("Weiter", 2)])];
  assert.deepEqual((await track(store, identity, kept)).slice(0, 2), fresh);
});

test("every message of a long chat is new exactly once in random windows, cuts and resets", async () => {
  const store = makeStore();
  let seed = 7;
  const random = limit => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
  const seen = new Map();
  let done = 0;
  let minute = 0;
  let current = [];
  for (let run = 0; run < 150; run += 1) {
    minute += 1;
    const action = random(10);
    if (action === 0) current = [];
    else if (action < 3) current = current.slice(-random(8));
    else if (action < 7) current = current.slice(-100);
    const added = Array.from({ length: 1 + random(12) }, (_, i) => (i % 2 ? assistant : user)(["Ja", "Gut so", `Punkt ${run}/${i}`][random(3)], minute += random(3)));
    // Times move by up to a second when the host reads its transcript again.
    const messages = [...current, ...added.map(message => ({ ...message }))];
    const tags = await track(store, identity, messages.map(message => ({ ...message, timestamp: message.timestamp + (seen.has(message) ? random(1000) : 0) })));
    const fresh = messages.filter((_, i) => tags[i]?.[2] > done);
    assert.equal(fresh.length, added.length, `run ${run}`);
    turnIds(messages, tags).forEach((id, i) => {
      const message = messages.filter((_, n) => tags[n])[i];
      assert.equal(seen.get(message) ?? id, id, `run ${run} keeps its IDs`);
      seen.set(message, id);
    });
    done = Math.max(done, ...tags.map(tag => tag?.[2] || 0));
    current = messages;
  }
  assert.equal(new Set(seen.values()).size, seen.size, "no two messages share an ID");
});

test("a journal cut by its retention does not bring back the old history of an upgraded session", async () => {
  const store = makeStore();
  store.appendCaptureBatch({ turns: turnEventsFromMessages(history, identity) });
  writeFileSync(store.paths.turns, "");
  const next = [...history.slice(1), user("Ja, bitte", 60)];
  const ids = turnIds(next, await track(store, identity, next));
  assert.deepEqual(ids.slice(0, 3), turnIds(history).slice(1));
  const reset = [user("Ja, bitte", 90)];
  const fresh = createNeoStore(join(store.paths.workspaceDir, "..", ".."), "main", { hookAgentId: "other" });
  assert.notDeepEqual(turnIds(reset, await track(fresh, identity, reset)), turnIds(reset), "the answer of the current run is new");
});

test("the turn history stays bounded and out of the hook state", async (t) => {
  // The clock stands still: the numbers must grow without it.
  t.mock.method(Date, "now", () => start);
  const store = makeStore();
  const long = Array.from({ length: 300 }, (_, i) => user(`Notiz ${i}`, i));
  const tags = await track(store, identity, long);
  for (let i = 0; i < 210; i += 1) await track(store, { ...identity, sessionKey: `other-${i}` }, [user("Hallo zusammen", i + 10)]);
  assert.equal(existsSync(store.paths.hooks), false);
  assert.equal(Object.keys(JSON.parse(readFileSync(store.paths.turnHistory, "utf8")).sessions).length, 200);
  const again = await track(store, identity, long);
  assert.ok(again[0][2] > tags.at(-1)[2], "a forgotten session continues above its old numbers");
  assert.deepEqual(turnIds(long, again), turnIds(long));
  const { sessions } = JSON.parse(readFileSync(store.paths.turnHistory, "utf8"));
  assert.ok(Object.values(sessions).every(session => session.log.split(" ").length <= 128 && JSON.stringify(session).length < 4096));
});

test("a failed proof repeats the same episode, not a second one", async () => {
  const store = makeStore();
  const workspaceDir = makeTempDir();
  const base = postTurnStore(store, sessionKey);
  let titles = 0;
  const { runEpisodePostTurn } = createPostTurnWorkers({
    logger: { info() {}, warn() {}, debug() {} }, mergingEnabled: true, episodeExtractionLlmCfg: { model: "m", apiKey: "k" },
    callLlm: async () => JSON.stringify({ title: `Titel ${titles += 1}`, summary: "Backup besprochen", narrativeArc: "decision" }),
  });
  const run = (neoStore, count) => {
    const normalizedTurns = turnEventsFromMessages([...history, user("Und morgen?", 4), assistant("Auch morgen.", 5)].slice(0, count), identity)
      // User turns are shared with the workspace and never get a card.
      .map(({ visibility: _visibility, origin: _origin, ...turn }) => turn);
    return runEpisodePostTurn({ agentId: "main", ctx: { workspaceKey: "main", workspaceDir }, sessionKey: "agent:main:telegram:group:1", neoStore, normalizedTurns, digestHash: String(count) });
  };
  const refuse = () => { throw new Error("NEO_WRITE_BACKPRESSURE"); };
  assert.equal(await run({ ...base, recordHook: refuse, recordHookAsync: refuse }, 4), false);
  assert.equal(await run(base, 6), true);
  const rows = readFileSync(store.paths.episodes, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, rows[1].id);
  assert.match(rows[0].id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(rows[1].memoryIds.length, 6);
  const cards = readdirSync(workspaceDir, { recursive: true }).filter(name => name.endsWith(".md"));
  assert.equal(cards.length, 1, "the card of the failed attempt is replaced");
  assert.match(readFileSync(join(workspaceDir, cards[0]), "utf8"), /# Titel 2/);
});

test("the proof is written under the session name without blocking", async () => {
  const store = makeStore();
  await postTurnStore(store, sessionKey).recordHookAsync("agent_end", { processedDreams: ["d"] });
  assert.equal(store.readHooks().agent_end, undefined);
  assert.deepEqual(postTurnStore(store, sessionKey).readHooks().agent_end.processedDreams, ["d"]);
});

test("episodes of one title get a file each, a repeated commit no second one", () => {
  const workspaceDir = makeTempDir();
  const make = (id, content) => ({ ...createEpisode([{ id, role: "user", content, createdAt: "2027-01-18T10:00:00.000Z" }], { location: "group" }), id });
  const first = make("a", "Erstes Thema");
  const { path } = writeEpisodeToVault(first, workspaceDir);
  const second = writeEpisodeToVault(make("b", "Zweites Thema"), workspaceDir);
  assert.notEqual(second.path, path);
  assert.equal(writeEpisodeToVault(first, workspaceDir).path, path);
  assert.equal(writeEpisodeToVault({ ...make("b", "Zweites Thema"), summary: "Mehr dazu" }, workspaceDir).path, second.path);
  assert.match(readFileSync(second.path, "utf8"), /Mehr dazu/);
  assert.equal(readdirSync(join(path, "..")).length, 2);
  assert.deepEqual([path, second.path].map(file => readFileSync(file, "utf8").match(/^episode_id: .+$/gm)), [["episode_id: a"], ["episode_id: b"]]);
});
