// A message that arrives while the agent is still answering carries a time before the end
// of the open episode (N57-D-1).
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractEpisodesWithState } from "../lib/episodes.js";

const T0 = Date.UTC(2027, 0, 18, 9);
const turn = (id, minute, role = "user") => ({ id, role, content: `Beitrag ${id}`, createdAt: new Date(T0 + minute * 60_000).toISOString() });
const sessionKey = "agent:main:telegram:group:-1001";
const run = (turns, openEpisode, extra) => extractEpisodesWithState(turns, { agentId: "main", sessionKey, openEpisode, ...extra });
const first = () => run([turn("a", 0), turn("b", 10, "assistant")], null);
const minutes = episode => [episode.startTime, episode.endTime].map(time => (Date.parse(time) - T0) / 60_000);

test("a message sent during the answer continues the episode in order of time", async () => {
  const { openEpisode } = await first();
  const next = await run([turn("d", 12, "assistant"), turn("c", 5)], openEpisode);
  assert.equal(next.continuedId, openEpisode.id);
  assert.equal(next.episodes.length, 1);
  assert.deepEqual(next.episodes[0].memoryIds, ["a", "c", "b", "d"]);
  assert.deepEqual(minutes(next.episodes[0]), [0, 12]);
  assert.deepEqual(next.openEpisode.turns.map(({ id }) => id), ["a", "c", "b", "d"]);
  assert.equal(next.openEpisode.endTime, turn("d", 12).createdAt);

  const only = await run([turn("c", 5)], openEpisode);
  assert.deepEqual(only.episodes[0].memoryIds, ["a", "c", "b"]);
  assert.deepEqual(minutes(only.episodes[0]), [0, 10], "the end stays the last turn");
  const later = await run([turn("e", 39)], only.openEpisode);
  assert.equal(later.continuedId, openEpisode.id);
});

test("a very old turn neither extends nor closes the open episode", async () => {
  const { openEpisode } = await first();
  const mixed = await run([turn("old", -600), turn("c", 5), turn("d", 12, "assistant")], openEpisode);
  assert.equal(mixed.continuedId, openEpisode.id);
  assert.deepEqual(mixed.episodes.map(({ memoryIds }) => memoryIds), [["old"], ["a", "c", "b", "d"]]);
  assert.deepEqual(minutes(mixed.episodes[1]), [0, 12]);
  assert.equal(mixed.openEpisode.id, openEpisode.id);

  const alone = await run([turn("old", -1)], openEpisode);
  assert.deepEqual(alone.episodes.map(({ memoryIds }) => memoryIds), [["old"]]);
  assert.equal(alone.continuedId, null);
  assert.deepEqual(alone.openEpisode, openEpisode, "the chat goes on in the open episode");
});

test("a late message never pushes known turns out of a full episode", async () => {
  const { openEpisode } = await run([turn("a", 0), turn("b", 1), turn("c", 10)], null, { maxEpisodeTurns: 4 });
  const fits = await run([turn("x", 5), turn("y", 12)], openEpisode, { maxEpisodeTurns: 4 });
  assert.deepEqual(fits.episodes.map(({ memoryIds }) => memoryIds), [["a", "b", "x", "c"], ["y"]]);
  const over = await run([turn("x", 5), turn("y", 6)], openEpisode, { maxEpisodeTurns: 4 });
  assert.deepEqual(over.episodes.map(({ memoryIds }) => memoryIds), [["x", "y"]]);
});

test("another session, a long pause and a later message behave as before", async () => {
  const { openEpisode } = await first();
  assert.equal((await run([turn("c", 5)], openEpisode, { sessionKey: "agent:main:telegram:group:-1002" })).continuedId, null);
  assert.equal((await run([turn("c", 41)], openEpisode)).continuedId, null);
  const later = await run([turn("c", 40), turn("d", 100)], openEpisode);
  assert.deepEqual(later.episodes.map(({ memoryIds }) => memoryIds), [["a", "b", "c"], ["d"]]);
});
