// N61-D-4: a job that waits for the Neo lock must build its change on the state
// it finds then, not on the one from before the wait.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createJobRegistry } from "../engine/jobs/job-registry.js";
import { createStubHost } from "../lib/host-services.js";
import { recordDynamicsDecayCursor } from "../lib/jobs/daily-consolidation.js";
import { createEpisode } from "../lib/episodes.js";
import { createNeoStore, createTurnEvent } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function openStore(t) {
  const root = makeTempDir("hook-state-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return createNeoStore(root, "main", { hookAgentId: "main" });
}

/** Another writer holds the lock, changes the hook state and lets go. */
function otherWriter(store, change) {
  const lock = join(store.paths.workspaceDir, ".neo-write.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ nonce: "other", pid: process.pid, thread: 0, host: hostname() }));
  setTimeout(() => {
    const state = JSON.parse(readFileSync(store.paths.hooks, "utf8"));
    change(state);
    writeFileSync(store.paths.hooks, JSON.stringify(state));
    rmSync(lock, { recursive: true, force: true });
  }, 50);
}

test("the decay cursor of another partition survives", async (t) => {
  const store = openStore(t);
  assert.equal(await recordDynamicsDecayCursor(null, "main", "one", "a-1", store), true);
  otherWriter(store, state => { state["daily-consolidation"].dynamicsDecay["main:two"] = { cursorId: "b-1", updatedAt: 1 }; });
  assert.equal(await recordDynamicsDecayCursor(null, "main", "one", "a-2", store), true);
  const cursors = store.readHooks()["daily-consolidation"].dynamicsDecay;
  assert.deepEqual(Object.values(cursors).map(entry => entry.cursorId).sort(), ["a-2", "b-1"]);
});

test("a change without a result writes nothing", (t) => {
  const store = openStore(t);
  store.recordHook("agent_end", { value: 1 });
  const before = readFileSync(store.paths.hooks, "utf8");
  assert.equal(store.recordHook("agent_end", () => null), null);
  assert.equal(store.recordHook("post-turn:gone", () => null), null);
  assert.equal(readFileSync(store.paths.hooks, "utf8"), before);
  assert.equal(store.recordHook("agent_end", ({ value }) => ({ value: value + 1 })).value, 2);
});

const SESSION = "agent:main:telegram:group:-1";
const HOOK = "post-turn:chat";

async function rebuild(t, whileWaiting) {
  const store = openStore(t);
  const workspaceDir = makeTempDir("hook-state-vault-");
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const start = Date.now() - 60_000;
  const turns = ["Der Umzug braucht Kisten.", "Dann bestelle ich welche.", "Am Freitag kommt der Wagen."].map((content, i) => createTurnEvent({
    workspaceKey: "main", agentId: "main", sessionId: "s", sessionKey: SESSION, role: i % 2 ? "assistant" : "user", content, createdAt: new Date(start + i * 1000).toISOString(),
  }));
  store.appendTurns(turns);
  const episode = { ...createEpisode(turns, { workspaceKey: "main", agentId: "main", location: "group" }), revision: 1 };
  store.appendEpisodes([episode]);
  store.recordHook(HOOK, { openEpisode: { id: episode.id, revision: 1, endTime: episode.endTime, vaultPath: null, turns: turns.map(({ id }) => ({ id })) } });
  let held = false;
  const neoStore = { ...store, readHooks: () => {
    const state = store.readHooks();
    if (!held) { held = true; otherWriter(store, hooks => whileWaiting(hooks, episode)); }
    return state;
  } };
  const jobs = createJobRegistry({ host: createStubHost() });
  createPlur1busCommandRunner({
    jobs, neoEnabled: true, mergingEnabled: false, getNeoStore: () => neoStore, neoRequester: () => ({ requesterAgentId: "main", requesterWorkspaceKey: "main" }),
    formatJsonCommandResult: x => x, callLlm: async () => "",
    host: { config: () => ({}), workspaceDir: async () => workspaceDir, logger: { info() {}, warn() {}, error() {}, debug() {} } },
    checkArgsLength: () => null, parsePlur1busArgs: () => [],
    resolveCronMemoryContext: async ctx => ({ agentId: ctx.agentId, workspaceDir: ctx.workspaceDir, workspaceIdentity: "ws" }),
    resolveRegisteredMemoryContext: async () => ({}), workspacePolicyGuard: { decision: () => ({ allowed: true }) },
  });
  const { output } = await jobs.run("episodes-rebuild", "main", { trigger: "harness" });
  assert.deepEqual([output.rebuilt, output.cardsAppended, output.errors], [1, 1, []]);
  assert.equal(held, true);
  return store.readHooks()[HOOK];
}

test("a rebuilt episode keeps the turns a chat adds meanwhile", async (t) => {
  const { openEpisode } = await rebuild(t, (hooks) => { hooks[HOOK].openEpisode.turns.push({ id: "new" }); });
  assert.equal(openEpisode.turns.at(-1).id, "new");
  assert.equal(openEpisode.revision, 2);
  assert.ok(openEpisode.vaultPath);
});

test("a rebuilt episode does not reopen one that the chat has closed", async (t) => {
  const { openEpisode } = await rebuild(t, (hooks) => { hooks[HOOK].openEpisode = { id: "next", revision: 1, turns: [] }; });
  assert.deepEqual(openEpisode, { id: "next", revision: 1, turns: [] });
});
