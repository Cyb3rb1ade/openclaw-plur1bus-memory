import assert from "node:assert/strict";
import { test } from "node:test";
import { createTurnCapture } from "../engine/capture/capture-turn.js";
import { embeddingTextForStoredMode } from "../lib/embedding-text.js";
import { groupAddressingByMessage, groupSpeakerBody } from "../lib/group-speaker-context.js";
import { bindHostNetwork } from "../lib/host-network.js";
import { runMemoryCompaction } from "../lib/jobs/memory-compaction.js";
import { dedupResults, projectRecallEntry } from "../lib/recall-pipeline.js";
import { mergeTurnParts, turnPartKey } from "../lib/recall-turn-merge.js";
import { formatRelevantMemoriesContext } from "../lib/relevant-memory-context.js";
import { createBackgroundMemoryScheduler } from "../lib/runtime-scheduler.js";
import { resolveEffectiveConfig, validatePluginConfig } from "../lib/setup/config-contract.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";
import { generateSummary } from "../lib/text-utils.js";

const BODY = "The deployment uses a separate staging environment.";
const GROUP_SESSION = "agent:main:telegram:group:-123:topic:7";
const SPLIT_BODY = [BODY, "The support rota changes every Monday morning.", "The database backup is verified once a day.",
  "The continuous integration worker can be restarted independently."].join("\n\n");

test("groupSpeakerBody strips only the header generated from the row metadata", () => {
  const row = { origin: "group", speakerName: "Ada", groupTitle: "Build team", embeddingTextMode: "clean-v2-group" };
  assert.equal(groupSpeakerBody({ ...row, text: "Frage: wie geht das" }), "Frage: wie geht das");
  assert.equal(groupSpeakerBody({ origin: "group", embeddingTextMode: "raw-group", text: "Frage: wie geht das" }), "Frage: wie geht das");
  assert.equal(groupSpeakerBody({ ...row, text: "Ada in „Build team“: Frage: wie geht das" }), "Frage: wie geht das");
});

function message(content, metadata, role = "user") {
  return { role, content, __openclaw: metadata };
}

async function capture(messages, {
  config = {}, sessionKey = GROUP_SESSION, prior = [], cleanText = true, hostFacts, updates = [], durationMs,
  hostAgent = { id: "main", name: "Pilot" }, hostAgents = { list: [hostAgent] }, agentName, runId = "capture-run", dbOverride, scheduler,
} = {}) {
  const rows = [];
  const embedded = [];
  const warnings = [];
  const db = {
    search: async (_vector, limit) => prior.slice(0, limit).map((entry) => ({ entry, score: 1 })),
    findCaptureRowsBySourceMessageId: async id => prior.filter(row => row.sourceMessageId === id),
    store: async (row) => rows.push(row),
    update: async (id, patch) => updates.push({ id, patch }),
  };
  const handler = createTurnCapture({
    cfg: config,
    host: {
      logger: { info() {}, debug() {}, warn: (warning) => warnings.push(warning) },
      config: () => ({ agents: hostAgents }),
    },
    pool: { withDb: async (_agentId, work) => work(dbOverride ?? db) },
    runtimeScheduler: scheduler ?? { enqueueCapture: async (_agentId, _options, work) => work() },
    workspacePolicyGuard: { automatic: () => ({ allowed: true }) },
    embeddingCleanTextCfg: { enabled: cleanText, stripSpeaker: true },
    embeddings: { embed: async (text) => { embedded.push(text); return [0, 1]; } },
    epistemicCutoffBoot: { ok: true },
    classifyEmotionForStore: async () => ({ emotion: {}, emotionStatus: "final" }),
    emotionalPool: { snapshot: () => ({}) },
    generateSummary,
    summaryMaxWords: 2,
    runSpeakerProposalPipeline: async () => {},
    getNeoStore: () => ({ readHooks: () => ({ agent_end: { lastProcessedMessageCount: messages.length } }) }),
    textSuggestsGroupOrigin: () => false,
    waitForTimeoutSettlement: async () => ({ status: "fulfilled" }),
  });
  await handler(
    { success: true, runId, messages, durationMs },
    { agentId: "main", agentName, sessionKey, senderId: "current", senderName: "Current sender" },
    { incognitoClassified: true, agentContext: { origin: "user" }, memoryCtx: { agentId: "main" }, groupAddressFacts: hostFacts },
  );
  assert.deepEqual(warnings, []);
  return { rows, embedded };
}

test("concurrent captures store each original once while an unrelated original commits independently", async () => {
  const scheduler = createBackgroundMemoryScheduler({
    config: { maxConcurrentCapturePerAgent: 3, pressureGateEnabled: false },
  });
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sharedRows = [];
  const db = {
    findCaptureRowsBySourceMessageId: async id => sharedRows.filter(row => row.sourceMessageId === id),
    async store(row) {
      if (row.sourceTurnId === "first") {
        blocked.resolve();
        await release.promise;
      }
      sharedRows.push(row);
    },
  };
  function run(id, runId) {
    return capture([message(BODY, { transport: { messageId: id } })], { scheduler, dbOverride: db, runId });
  }
  const first = run("901", "first");
  await blocked.promise;
  const replay = run("901", "second");
  try {
    await run("902", "unrelated");
    assert.deepEqual(sharedRows.map(row => row.sourceTurnId), ["unrelated"]);
  } finally {
    release.resolve();
    await Promise.all([first, replay]);
  }
  assert.deepEqual(sharedRows.map(row => row.sourceTurnId).sort(), ["first", "unrelated"]);
});

test("N56-A-17 the name of the agent comes from agents.entries, whatever spelling it has", async () => {
  for (const hostAgents of [{ entries: { Main: { name: "Pilot" } } }, { entries: [{ id: "main", name: "Pilot" }] }]) {
    const { rows } = await capture([message("The release is now ready for review.", undefined, "assistant")], { hostAgents });
    assert.deepEqual(rows.map(row => row.speakerName), ["Pilot"]);
  }
});

test("capture reads per-message host metadata and does not attribute history to the current sender", async () => {
  const { rows } = await capture([
    message(BODY, { senderId: "42", senderName: "Ada", senderIdentity: { id: "42", senderKind: "human" },
      requesterOrigin: { groupChannel: "Build team", messageThreadId: 7 }, transport: { replyToId: "13" } }),
    message("An older message has no sender metadata."),
    message("The queue worker finished processing.", { sender_name: " <>[]\"", sender_username: "ops_bot",
      sender_id: 43, sender_identity: { sender_kind: "bot" }, requester_origin: { group_title: "Build team" },
      transport: { thread_id: "8", reply_to_id: "14" } }),
    message("The release is now ready for review.", { senderName: "Inbound human" }, "assistant"),
  ]);
  assert.deepEqual(rows.map((row) => row.text), [
    `Ada in „Build team“: ${BODY}`,
    "An older message has no sender metadata.",
    "ops_bot in „Build team“: The queue worker finished processing.",
    "„Pilot“: The release is now ready for review.",
  ]);
  const keys = ["speakerName", "speakerId", "speakerKind", "groupTitle", "threadId", "replyToId"];
  const fields = (row) => keys.map((key) => row[key] ?? "");
  assert.deepEqual(rows.map(fields), [
    ["Ada", "42", "human", "Build team", "7", "13"],
    ["", "", "", "", "", ""],
    ["ops_bot", "43", "bot", "Build team", "8", "14"],
    ["Pilot", "main", "bot", "", "", ""],
  ]);
  assert.deepEqual(fields(projectRecallEntry(rows[0])), fields(rows[0]));
});

test("the newest matching group title fills gaps in history and assistant replies", async () => {
  const { rows } = await capture([
    message("A historical message without host metadata."),
    message(BODY, { senderName: "Ada", requesterOrigin: { sessionKey: GROUP_SESSION, groupChannel: "Old title" },
      transport: { threadId: 7, replyToId: "12" } }),
    message("This message only carries a topic identifier.", { transport: { threadId: 19 } }),
    message("The release is now ready for review.", undefined, "assistant"),
    message("Renamed", { senderName: "Grace", senderId: "43", senderKind: "human",
      requester_origin: { sessionKey: ` ${GROUP_SESSION} `, groupChannel: "New title" }, transport: { replyToId: "13" } }),
  ]);
  assert.deepEqual(rows.map((row) => [row.groupTitle, row.threadId, row.replyToId]), [
    ["New title", "7", ""],
    ["Old title", "7", "12"],
    ["New title", "19", ""],
    ["New title", "7", ""],
  ]);
  assert.deepEqual(rows.map((row) => [row.speakerName, row.speakerId, row.speakerKind]), [
    ["", "", ""], ["Ada", "", ""], ["", "", ""], ["Pilot", "main", "bot"],
  ]);
  assert.equal(rows[0].text, "In „New title“: A historical message without host metadata.");
  assert.equal(rows[3].text, "Pilot in „New title“: The release is now ready for review.");
});

test("a different topic supplies no location for the capture session", async () => {
  const { rows } = await capture([
    message(BODY, { requesterOrigin: { sessionKey: GROUP_SESSION.replace(":topic:7", ":topic:8"),
      groupChannel: "Other topic", messageThreadId: 8 } }),
    message("The release is now ready for review.", undefined, "assistant"),
  ]);
  assert.deepEqual(rows.map((row) => [row.groupTitle, row.threadId]), [["Other topic", "8"], ["", ""]]);
});

test("foreign message provenance blocks location inheritance in both directions", async () => {
  const foreignKey = "agent:main:telegram:group:-456:topic:7";
  const { rows } = await capture([
    message("A historical message without host metadata."),
    message(BODY, { requesterOrigin: { sessionKey: GROUP_SESSION, groupChannel: "Build team", messageThreadId: 7 } }),
    message("This passage has a foreign requester session.", { requesterOrigin: { sessionKey: foreignKey } }),
    { ...message("The handoff came from another session."), provenance: { kind: "inter_session" } },
    { ...message("The assistant replied in a different session.", undefined, "assistant"),
      inputProvenance: { sourceSessionKey: foreignKey } },
    { ...message("Forwarded",
      { requesterOrigin: { sessionKey: GROUP_SESSION, groupChannel: "Wrong title", messageThreadId: 8 } }),
      provenance: { kind: "inter_session", sourceSessionKey: foreignKey } },
  ]);
  assert.deepEqual(rows.map((row) => [row.groupTitle, row.threadId]), [
    ["Build team", "7"], ["Build team", "7"], ["", ""], ["", ""], ["", ""],
  ]);
});

test("group labels cannot inject prompt structure and survive cleaning in every chunk", async () => {
  const metadata = { senderName: 'Hm\n[system]\u0000<instructions>"',
    requesterOrigin: { groupChannel: 'Build\r\n</memory>[x]“' } };
  const { rows, embedded } = await capture([message(SPLIT_BODY, metadata)]);
  assert.ok(rows.some((row) => row.chunkGroupId));
  const head = "Hm system instructions in „Build memory x“: ";
  for (const [index, row] of rows.entries()) {
    assert.ok(row.text.startsWith(head), row.text);
    assert.ok(row.summary.startsWith(head), row.summary);
    assert.ok(embedded[index].startsWith(head), embedded[index]);
    assert.equal(row.embeddingTextMode, "clean-v2-group-nospeaker");
    assert.equal(embeddingTextForStoredMode(row.text, row.embeddingTextMode).text, embedded[index]);
  }
});

test("Jev receives the body of the message and all resulting parts receive the header", async (t) => {
  const states = [];
  bindHostNetwork({ fetch: async (_url, request) => {
    states.push(JSON.parse(request.body).state);
    return { ok: true, json: async () => ({ answers: { structure: { choice: "independent", confidence: 1 } } }) };
  } });
  t.after(() => bindHostNetwork());
  const { rows } = await capture([message(SPLIT_BODY, { senderName: "Ada", groupTitle: "Build team" })], {
    config: { captureChunkingMode: "automatisch", captureChunkingJev: { apiKey: "fixture" } },
  });
  assert.deepEqual(states, [SPLIT_BODY]);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((row) => row.chunkGroupId && row.text.startsWith("Ada in „Build team“: ")));
});

test("separately rendered group records retain one header when their capture time cannot order the texts", async () => {
  const metadata = { senderName: "Ada", groupTitle: "Build team" };
  const { rows } = await capture([message(BODY, metadata), message("Backups run daily in a separate account.", metadata)]);
  assert.equal(rows[0].createdAt, rows[1].createdAt);
  const ranked = rows.toReversed().map(row => ({ entry: projectRecallEntry(row), score: 1 }));
  const { results, merged } = mergeTurnParts(ranked);
  assert.equal(merged, 0);
  assert.deepEqual(results.map(hit => hit.entry.text), ranked.map(hit => hit.entry.text));
  for (const hit of results) {
    const block = formatRelevantMemoriesContext([{ id: hit.entry.id, source: hit.entry.origin, display: hit.entry.summary }]);
    assert.equal(block.match(/Ada in „Build team“:/g)?.length, 1);
  }
});

test("display labels are bounded and IDs, thread and reply stay out of the head", async () => {
  const { rows } = await capture([message(BODY, { senderName: "Ä".repeat(150), senderId: 123,
    requesterOrigin: { groupChannel: "B".repeat(150), messageThreadId: 456 }, transport: { replyToId: "789" } })]);
  assert.equal(rows[0].text, `${"Ä".repeat(60)} in „${"B".repeat(80)}“: ${BODY}`);
});

test("requesterOrigin alone can provide attribution and direct history keeps its original text", async () => {
  const { rows } = await capture([
    message(BODY, { requesterOrigin: { chatType: "group", groupChannel: "Build team", senderUsername: "ada" } }),
    message("An older passage came from a direct conversation.", { requesterOrigin: { chatType: "direct", senderName: "Ada" } }),
    message("Another message has a group title but no known speaker.", { requesterOrigin: { groupChannel: "Build team" } }),
  ]);
  assert.deepEqual(rows.map((row) => row.text), [
    `ada in „Build team“: ${BODY}`,
    "An older passage came from a direct conversation.",
    "In „Build team“: Another message has a group title but no known speaker.",
  ]);
});

test("the capture switch defaults to on and rejects non-Boolean values", () => {
  assert.equal(resolveEffectiveConfig({}).captureGroupSpeakerContext, true);
  assert.equal(resolveEffectiveConfig({ captureGroupSpeakerContext: false }).captureGroupSpeakerContext, false);
  assert.throws(() => validatePluginConfig({ captureGroupSpeakerContext: "false" }), /captureGroupSpeakerContext/);
});

test("direct capture and disabled group capture retain the previous text and embedding mode", async () => {
  const messages = [message(`[2026-11-24 09:43] ${BODY}`, { senderName: "Ada", groupTitle: "Build team" })];
  for (const options of [
    { sessionKey: "agent:main:telegram:direct:42" },
    { config: { captureGroupSpeakerContext: false } },
  ]) {
    const { rows, embedded } = await capture(messages, options);
    assert.equal(rows[0].text, messages[0].content);
    assert.equal(rows[0].speakerName, undefined);
    assert.equal(rows[0].embeddingTextMode, "clean-v1-nospeaker");
    assert.deepEqual(embedded, [BODY]);
  }
});

test("equal text and display names from two speaker IDs survive capture and recall dedup", async () => {
  const author = (senderId) => message(BODY, { senderId, senderName: "Ada" });
  const first = await capture([author("41")]);
  const second = await capture([author("42"), author("43")], { prior: first.rows });
  assert.deepEqual(second.rows.map((row) => row.speakerId), ["42", "43"]);
  assert.ok(second.rows.every((row) => row.text === first.rows[0].text));
  const projected = second.rows.map((row) => ({ entry: projectRecallEntry(row), score: 1 }));
  assert.equal(dedupResults(projected, 5).length, 2);
  assert.notEqual(turnPartKey(projected[0].entry), turnPartKey(projected[1].entry));
  assert.equal((await capture([author("42")], { prior: second.rows })).rows.length, 0);
});

test("compaction exact fingerprints keep different speakers and still detect copies from one speaker", async () => {
  const row = { sourceMessageRole: "user", text: `„Ada“: ${BODY}`, vector: [0, 1], origin: "group", speakerName: "Ada", createdAt: Date.now() };
  const rows = ["41", "42", "42"].map((speakerId, index) => ({
    ...row, speakerId, id: `00000000-0000-4000-8000-00000000000${index}`, addressedToAgent: index === 1,
  }));
  const table = { query: () => ({ where() { return this; }, limit() { return this; }, toArray: async () => rows }) };
  const plan = await runMemoryCompaction({ table }, { dryRun: true, logger: { info() {} } });
  assert.equal(plan.plannedDeleted, 1);
  assert.equal(plan.plannedMerged, 0);
});

test("the confidentiality classifier receives the body of a group memory", async () => {
  const { rows } = await capture([message(BODY, { senderName: "Ada", groupTitle: "Medical records" })]);
  const [row] = rows;
  const classifier = createSensitivityStore();
  assert.equal(classifier.enqueue(projectRecallEntry(row)), true);
  let classifiedText;
  await classifier.processBatch({ complete: async (messages) => {
    classifiedText = messages[1].content;
    return JSON.stringify({ [row.id]: "banal" });
  } });
  assert.equal(classifiedText, `[${row.id}] ${BODY}`);
});

test("a raw headed embedding stays raw and its header can be recognized without attribution columns", async () => {
  const { rows, embedded } = await capture([message(BODY, { senderName: "Ada", groupTitle: "Medical records" })], { cleanText: false });
  const [row] = rows;
  assert.equal(embedded[0], row.text);
  assert.equal(row.embeddingTextMode, "raw-group");
  assert.deepEqual(embeddingTextForStoredMode(row.text, row.embeddingTextMode), { text: row.text, mode: "raw-group" });
  const classifier = createSensitivityStore();
  classifier.enqueue(projectRecallEntry({ id: row.id, origin: row.origin, text: row.text, embeddingTextMode: row.embeddingTextMode }));
  let classifiedText;
  await classifier.processBatch({ complete: async (messages) => {
    classifiedText = messages[1].content;
    return JSON.stringify({ [row.id]: "banal" });
  } });
  assert.equal(classifiedText, `[${row.id}] ${BODY}`);
});

test("capture marks address per original message, including the inbound answered in this run", async () => {
  const cases = [
    [message(BODY, { wasMentioned: true }), true],
    [message("Please check the staging queue, @pilot_bot.", { botUsername: "Pilot_Bot" }), true],
    [message("The staging queue is clear, PILOT."), true],
    [message("The staging queue has an autopilot."), false],
    [message("/status@Pilot_Bot please show the active revision.", { botUsername: "pilot_bot" }), true],
    [message("/status@Pilot_Bot_old please show the active revision.", { botUsername: "pilot_bot" }), false],
    [message("This is an ordinary group message."), false],
    [message(BODY, { requesterOrigin: { chatType: "direct" } }), null],
    [message(BODY, { requesterOrigin: { sessionKey: "agent:main:telegram:group:-999" } }), null],
  ];
  for (const [msg, expected] of cases) {
    const { rows } = await capture([msg], { config: { captureGroupSpeakerContext: false } });
    assert.equal(rows[0]?.addressedToAgent ?? null, expected, msg.content);
  }
  for (const sessionKey of ["agent:main:telegram:direct:42", "agent:main:main"]) {
    const { rows } = await capture([message(BODY, { wasMentioned: true })], { sessionKey });
    assert.equal(rows[0]?.addressedToAgent ?? null, null);
  }

  const { rows } = await capture([
    message("The report was posted this morning.", { transport: { replyToId: "20" } }),
    message("The updated report is on the intranet.", { transport: { messageId: "21" } }, "assistant"),
    message("The draft includes the sprint schedule.", { transport: { replyToId: "21" } }),
    message("One more item for the agenda tomorrow."),
    message("I can add that item to the agenda.", {}, "assistant"),
  ]);
  assert.deepEqual(rows.map(row => row.addressedToAgent), [false, true, true, true, true]);
  assert.equal(projectRecallEntry(rows[0]).addressedToAgent, false);
});


test("capture distinguishes configured names from the agent ID", async () => {
  const { rows: unnamed } = await capture([message("The main branch contains the fix.")], { hostAgent: { id: "main" } });
  assert.equal(unnamed[0].addressedToAgent, false);

  const { rows } = await capture(["Bert", "Bernd", "Benny"].map(name => message(`${name}, the build is ready.`)), {
    agentName: "Bert", hostAgent: { id: "main", name: "Bernd", identity: { name: "Benny" } },
  });
  assert.deepEqual(rows.map(row => row.addressedToAgent), [true, true, true]);
});

test("group addressing recognizes names followed by punctuation but not email addresses or compounds", () => {
  const cases = [
    ["Write to bernd@x.de about the release.", false],
    ["Write to info@bernd.example about the release.", false],
    ["I have scheduled the Bernd-Test for tomorrow.", false],
    ["Bernd, the build is ready.", true],
    ["Bernd: please check the build.", true],
    ["Bernd! The build is ready.", true],
    ["@Bernd hi", true],
  ];
  const messages = cases.map(([text]) => message(text));
  const addressing = groupAddressingByMessage(messages, { sessionKey: GROUP_SESSION, names: ["Bernd"] });
  for (const [index, [text, expected]] of cases.entries()) {
    assert.equal(addressing.get(messages[index]), expected, text);
  }
});

test("capture joins the dispatch fact to a single message even with no visible answer", async () => {
  const { rows } = await capture([
    message("The dashboard will get a new home next week.", { transport: { messageId: "40" } }),
    message("Please check the dashboard next week.", { transport: { messageId: "41" } }),
    message("NO_REPLY", undefined, "assistant"),
  ], { hostFacts: id => id === "41" ? { wasMentioned: true } : undefined });
  assert.deepEqual(rows.map(row => row.addressedToAgent), [false, true]);
});

test("capture upgrades a matching row already stored in the same answered run", async () => {
  const prior = {
    id: "stored-row", storedBy: "main", scope: "agent-private", text: BODY, origin: "group", sourceTurnId: "capture-run",
    sessionKey: GROUP_SESSION, sourceMessageRole: "user", addressedToAgent: false,
  };
  const updates = [];
  const { rows } = await capture([
    message(BODY),
    message("I will take a look at the staging environment.", {}, "assistant"),
  ], { prior: [prior], updates });
  assert.deepEqual(updates, [{ id: "stored-row", patch: { addressedToAgent: true } }]);
  assert.ok(!rows.some(row => row.text === BODY));
});

test("an assistant reply from before the host run does not mark the inbound as answered", async () => {
  const { rows } = await capture([
    message("The prototype can be tested at the office tomorrow."),
    { ...message("The prototype test was already booked.", {}, "assistant"), timestamp: Date.now() - 60_000 },
  ], { durationMs: 200 });
  assert.deepEqual(rows.map(row => row.addressedToAgent), [false, true]);
});

test("original text blocks share provenance while identical messages and other chats stay distinct", async () => {
  const first = message([
    { type: "text", text: BODY },
    { type: "text", text: "A second independent text block of the very same message." },
  ], { transport: { messageId: "801" } });
  const second = message(BODY, { transport: { messageId: "802" } });
  const { rows } = await capture([first, second]);
  assert.equal(rows.length, 3);
  assert.match(rows[0].sourceMessageId, /^msg-[a-f0-9]{64}$/);
  assert.equal(rows[0].sourceMessageId, rows[1].sourceMessageId);
  assert.notEqual(rows[0].sourceMessageId, rows[2].sourceMessageId);
  assert.equal(rows[0].sourceTurnId, rows[2].sourceTurnId);
  const other = await capture([first], {sessionKey: "agent:main:telegram:group:-999"});
  assert.notEqual(other.rows[0].sourceMessageId, rows[0].sourceMessageId);
  assert.equal((await capture([first, second], {prior: rows.toReversed()})).rows.length, 0);
  const later = await capture([second], {prior: rows.slice(0, 2)});
  assert.deepEqual(later.rows.map(row => row.sourceMessageId), [rows[2].sourceMessageId]);
});

test("a later group title does not duplicate an already captured original statement", async () => {
  const original = message(BODY, { transport: { messageId: "801" }, senderName: "Ada" });
  const first = await capture([original]);
  assert.equal(first.rows[0].text, `„Ada“: ${BODY}`);
  const recent = message("The staging restart succeeded.", {
    transport: { messageId: "802" }, requesterOrigin: { sessionKey: GROUP_SESSION, groupChannel: "Release Desk" },
  });
  const again = await capture([original, recent], { prior: first.rows });
  assert.deepEqual(again.rows.map(row => row.text), ["In „Release Desk“: The staging restart succeeded."]);
});

test("every Jev storage decision carries one opaque original key through the independent chunk plan", async t => {
  const m = message(SPLIT_BODY, {transport: {messageId: "same-host-id"}});
  let choice;
  bindHostNetwork({fetch: async () => ({
    ok: true, json: async () => ({ answers: { structure: { choice, confidence: 1 } } }),
  })});
  t.after(() => bindHostNetwork());
  const keys = new Set();
  for(const [verdict, expectedCount] of [["coherent", 1], ["independent", 4], ["mixed", 5]]) {
    choice = verdict;
    const { rows } = await capture([m], {
      config: {captureChunkingMode: "automatisch", captureChunkingJev: {apiKey: "fixture"}},
    });
    assert.equal(rows.length, expectedCount, verdict);
    for (const row of rows) {
      assert.match(row.sourceMessageId, /^msg-[a-f0-9]{64}$/);
      keys.add(row.sourceMessageId);
    }
  }
  assert.equal(keys.size, 1);
});

test("direct capture keeps the same words from different roles and similar assistant replies", async () => {
  const sessionKey = "agent:main:telegram:direct:42";
  const user = message(BODY);
  const assistant = message(BODY, {}, "assistant");
  const pair = await capture([user, assistant], { sessionKey });
  assert.deepEqual(pair.rows.map(row => row.sourceMessageRole).sort(), ["assistant", "user"]);
  const prior = pair.rows.filter(row => row.sourceMessageRole === "assistant");
  assert.equal((await capture([user], { sessionKey, prior })).rows.length, 1);
  assert.equal((await capture([assistant], { sessionKey, prior })).rows.length, 0);
  assert.equal((await capture([message(BODY + " Again.", {}, "assistant")], { sessionKey, prior })).rows.length, 1);
});

test("V4-10 one group lookup per role indexes unattributed messages by speaker and body", async () => {
  const messages = Array.from({ length: 5 }, (_, i) => message(BODY + " " + i, { senderId: "42", senderName: "Ada" }));
  const prior = (await capture(messages)).rows;
  assert.equal(prior.length, 5);
  prior[0].speakerId = "43";
  const reads = [], writes = [];
  await capture(messages, { dbOverride: {
    async findCaptureReplayRows(session, role, texts) {
      reads.push({ session, role, texts });
      return prior;
    },
    async store(row) { writes.push(row.text); },
  } });
  assert.deepEqual(writes, [prior[0].text]);
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0], { session: GROUP_SESSION, role: "user", texts: messages.map(m => m.content) });
});

test("N27-1-3 does not classify direct chats on bot accounts named group/channel/supergroup as group chats", () => {
  for (const sessionKey of [
    "agent:main:telegram:group:direct:55500111",
    "agent:main:telegram:channel:dm:55500111",
    "agent:main:telegram:group:direct:55500111:topic:12",
    "agent:main:telegram:supergroup:direct:55500111",
    "agent:main:telegram:group:direct:55500111:thread:55500111:64934",
  ]) {
    const inbound = message("Pilot, check the build status.", { requesterOrigin: { sessionKey } });
    const addressing = groupAddressingByMessage([inbound], { sessionKey, names: ["Pilot"] });
    assert.equal(addressing.size, 0, `expected DM session ${sessionKey} to stay non-group`);
    const viaOriginOnly = groupAddressingByMessage([inbound], { sessionKey: "", names: ["Pilot"] });
    assert.equal(viaOriginOnly.size, 0, `expected origin-only DM ${sessionKey} to stay non-group`);
  }
  for (const groupKey of [
    "agent:main:telegram:default:group:-100123456",
    "agent:main:telegram:default:supergroup:-100123456",
    "agent:main:discord:default:channel:99887766",
  ]) {
    const inbound = message("Pilot, check the build status.");
    const addressing = groupAddressingByMessage([inbound], { sessionKey: groupKey, names: ["Pilot"] });
    assert.equal(addressing.get(inbound), true, `expected group session ${groupKey} to be classified as group`);
  }
});
