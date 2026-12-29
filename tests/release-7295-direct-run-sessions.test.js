// Release 7.29.5, R-12-1: the host starts Active Memory and isolated heartbeats
// of a direct chat in "<chat>:active-memory:<hash>" and "<chat>:heartbeat".
// Such a run reads by the rules for direct chats, never by those of its owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { directRunParent } from "../lib/chat-route.js";
import { buildContextPolicy, contextAllows, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { SCENARIOS } from "./fixtures/golden-prefix/scenarios.js";
import { runScenario } from "./helpers/golden-prefix-driver.js";

const DM = "agent:golden-agent:telegram:default:direct:4242";
const THREAD = `${DM}:thread:4242:64934`;
const GROUP = "agent:golden-agent:telegram:group:-42";
const PER_PEER = "agent:golden-agent:direct:4242";
const AM = ":active-memory:0123456789ab";
const RUNS = [AM, ":heartbeat", `:heartbeat${AM}`];
const proved = { userPrincipal: "proved", userId: "4242", channel: "telegram", accountId: "default" };
const policyOf = (sessionKey, args = {}) => buildContextPolicy({
  sessionKey, agentId: "golden-agent", owners: { "golden-agent": ["telegram:4242"] },
  contextWeightingCfg: resolveContextWeightingConfig(undefined), ...args,
});
const card = (sessionKey, sensitivity, source = "rules") => ({
  id: "m", text: "Probe.", origin: sessionKey.includes(":group:") ? "group" : "dm", sessionKey, sensitivity, sensitivitySource: sensitivity && source,
});

/** What memory_recall answers in a session for one stored card. */
async function recall(sessionKey, fields) {
  const base = SCENARIOS.find((scenario) => scenario.name === "recall-basic");
  const query = "Wohin geht die Reise?", text = "Probe Eins Lissabon.";
  let answer = "";
  await runScenario({
    ...base, name: "direct-run", startNotice: null, knowledge: null, topics: { [query]: "trip", [text]: "trip" },
    memories: [{ id: "11111111-1111-4111-8111-111111111111", text, summary: "Probe Eins", category: "fact", ageDays: 2, fields }],
    event: { ...base.event, prompt: query, sessionKey }, ctx: { ...base.ctx, sessionKey },
  }, {
    async prepare({ tools, workspaceDir }) {
      const { senderId: _s, requesterSenderId: _r, ...ctx } = base.ctx;
      const tool = tools({ ...ctx, workspaceDir, sessionKey, messageChannel: "telegram" }).find(({ name }) => name === "memory_recall");
      answer = (await tool.execute("t", { query, full_text: true })).content[0].text;
    },
  });
  return answer.includes("Probe Eins");
}

test("R-12-1 memory_recall finds the memories of the direct chat in its Active Memory and heartbeat sessions", async () => {
  const personal = { origin: "dm", sessionKey: DM, sensitivity: "personal", sensitivitySource: "rules" };
  const confidential = { ...personal, sensitivity: "confidential" };
  for (const parent of [DM, THREAD]) for (const run of [AM, ":heartbeat"]) assert.equal(await recall(parent + run, personal), true, parent + run);
  assert.equal(await recall(THREAD + AM, confidential), true);
  assert.equal(await recall(DM + AM, confidential), false);
  assert.equal(await recall(GROUP + AM, personal), false);
});

test("R-12-1 a run of a direct chat reads by the rules for direct chats without its owner's rights", () => {
  for (const run of RUNS) for (const backgroundTurn of [false, true]) {
    const plain = policyOf(DM + run, { backgroundTurn });
    assert.deepEqual([plain.request.kind, plain.request.chatKey, plain.request.ownerDirect], ["direct", "", false], run);
    assert.deepEqual(plain.request.ownerPeerIds, ["4242"]);
    const thread = policyOf(THREAD + run, { backgroundTurn });
    assert.deepEqual([thread.request.kind, thread.request.chatKey, thread.request.ownerDirect], ["direct", "telegram:default:direct:4242", false], run);
    for (const topic of [":topic:7", ":direct-topic:7"]) assert.deepEqual(policyOf(DM + topic + run, { backgroundTurn }).request, thread.request);
    for (const policy of [plain, thread]) {
      for (const level of ["banal", "personal"]) for (const from of [DM, `${DM.slice(0, -4)}99`, `${GROUP}7`]) assert.equal(contextAllows(card(from, level), policy), true);
      assert.equal(contextAllows(card(`${DM.slice(0, -4)}99`, "confidential", "llm"), policy), false);
      assert.equal(contextAllows(card("", ""), policy), false, "a legacy row needs the proved owner");
    }
    assert.equal(contextAllows(card(DM, ""), plain), false);
    assert.equal(contextAllows(card(DM, ""), thread), true);
    // The proof of the sender counts in a thread, where the chat is the same one.
    assert.equal(policyOf(DM + run, { memoryCtx: proved, backgroundTurn }).request.ownerDirect, false);
    assert.equal(policyOf(THREAD + run, { memoryCtx: proved, backgroundTurn }).request.ownerDirect, true);
    assert.equal(policyOf(THREAD + run, { memoryCtx: { ...proved, userId: "99" }, backgroundTurn }).request.ownerDirect, false);
    // A direct chat whose key names no channel has no policy, and neither has its run.
    assert.equal(policyOf(PER_PEER, { backgroundTurn }), null);
    assert.equal(policyOf(PER_PEER + run, { backgroundTurn }), null);
  }
});

test("R-12-1 groups, shared chats and other suffixes keep the rules for groups", () => {
  const groups = [GROUP, `${GROUP}:topic:7`, "agent:golden-agent:telegram:default:direct:-42", "agent:golden-agent:matrix:channel:!raum:server.org"];
  const keys = [...groups.flatMap((key) => RUNS.map((run) => key + run)),
    ...[":guest:12", ":foo", ":active-memory:1", `${AM}:guest:12`, ":topic:7:thread:8:heartbeat"].map((suffix) => DM + suffix)];
  for (const key of keys) {
    assert.equal(directRunParent(key), "", key);
    const policy = policyOf(key, { memoryCtx: proved });
    assert.deepEqual([policy.request.kind, policy.request.chatKey, policy.request.ownerDirect], ["group", "", false], key);
    assert.equal(contextAllows(card(DM, "personal"), policy), false, key);
    assert.equal(contextAllows(card(GROUP, "personal"), policy), false, key);
  }
  assert.equal(policyOf(DM + AM, { sharedChat: true }).request.kind, "group");
  for (const key of ["", null, undefined, "heartbeat", "agent:golden-agent:main:heartbeat"]) assert.equal(directRunParent(key), "");
});
