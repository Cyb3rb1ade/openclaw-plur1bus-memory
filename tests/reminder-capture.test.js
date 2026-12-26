import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { registerCaptureHook } from "../adapter/openclaw/register-capture-hook.js";
import { agentScheduledReminder, captureTurnReminders, isReminderUserMessage, reminderCaptureJobTimeoutMs, reminderTurnMessages } from "../engine/capture/reminder-capture.js";
import { recordReminderAnswer } from "../lib/reminder-learning.js";
import { captureMessageItems } from "../engine/capture/capture-turn.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const now = Date.parse("2026-03-28T15:00:00Z");
const user = (content, extra = {}) => ({ role: "user", content, timestamp: now,
  __openclaw: { senderIdentity: { senderKind: "human", id: "10" } }, ...extra });
const assistant = (...content) => ({ role: "assistant", content });
const toolCall = (name, args) => ({ type: "toolCall", name, arguments: args });
const textBlock = (text) => ({ type: "text", text });

const screen = (asks, plan = 0.1, time = 0.9) => Response.json({ answers: Object.fromEntries(
  Object.entries({ asks, plan, time }).map(([id, noul]) => [id, { type: "noul", noul }]),
) });
const timing = (questions, extra = {}) => Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id => {
  const choice = ({ source: "message", day: "tomorrow", hour: "12", ...extra })[id] ?? "none";
  return [id, { type: "choice", choice, confidence: 1, probabilities: { [choice]: 1 } }];
})) });

function fixture(messages, { reminders = {}, fetchImpl } = {}) {
  const baseDbPath = makeTempDir("plur1bus-reminder-capture-");
  const seen = [];
  const saved = [];
  const logs = [];
  const run = (transcript = messages, overrides = {}) => captureTurnReminders({
    messages: transcript, inboundIndex: transcript.findLastIndex(message => message.role === "user"),
    items: transcript.flatMap(message => captureMessageItems(message)),
    baseDbPath, agentId: "fixture", sessionKey: "agent:fixture:chat:direct:10",
    cfg: { timezone: "UTC", reminders: { jev: { apiKey: "fixture-key" }, ...reminders } },
    save: async (reminder) => { saved.push(reminder); },
    waitForTimeoutSettlement: async () => ({ status: "none" }),
    logger: { info: line => logs.push(line), warn: line => logs.push(line) },
    fetchImpl: async (url, init) => {
      const { state, questions } = JSON.parse(init.body);
      seen.push({ state: JSON.parse(state), stage: questions.asks ? "screen" : "time" });
      if (fetchImpl) return fetchImpl(JSON.parse(state), questions, url, init);
      return questions.asks ? screen(0.9) : timing(questions);
    },
    ...overrides,
  });
  return { run, baseDbPath, seen, saved, logs };
}

test("checks human channel messages and rejects bots, provenance and commands", () => {
  const text = "Please remind me about the kettle.";
  assert.equal(isReminderUserMessage(user(text, { idempotencyKey: "channel-user:27" })), true);
  assert.equal(isReminderUserMessage(user(text, { __openclaw: undefined })), true);
  for (const senderKind of ["bot", "unknown", undefined]) {
    assert.equal(isReminderUserMessage(user(text, { __openclaw: { senderIdentity: { senderKind } } })), false);
  }
  for (const sourceTool of ["cron", "heartbeat", "exec", "restart", "cron_failure_repair"]) {
    assert.equal(isReminderUserMessage(user(text, { provenance: { kind: "internal_system", sourceTool } })), false);
  }
  for (const meta of [
    { provenance: { kind: "inter_session" } }, { inputProvenance: { kind: "external_user" } },
    { messageSource: "inter_session" }, { idempotencyKey: "command-input:27" },
  ]) assert.equal(isReminderUserMessage(user(text, meta)), false);
  assert.equal(isReminderUserMessage(user("  /alarm in five minutes")), false);
  assert.equal(isReminderUserMessage(assistant(textBlock(text))), false);
});

test("selects the current run's last six user messages and uses only inbound without metadata", () => {
  const earlier = [user("old"), assistant(textBlock("past reply"))];
  const messages = Array.from({ length: 8 }, (_, i) => user(`new ${i}`));
  messages[3] = user("bot", { __openclaw: { senderIdentity: { senderKind: "bot" } } });
  messages[4] = user("other sender", { __openclaw: { senderIdentity: { senderKind: "human", id: "20" } } });
  const transcript = [...earlier, ...messages];
  assert.deepEqual(reminderTurnMessages(transcript, transcript.length - 1).map(candidate => candidate.text),
    ["new 2", "new 5", "new 6", "new 7"]);
  transcript[transcript.length - 1] = user("only this one", { __openclaw: undefined });
  assert.deepEqual(reminderTurnMessages(transcript, transcript.length - 1).map(candidate => candidate.text), ["only this one"]);
});

test("agent scheduling recognises cron, shell exec and both code-mode forms across assistant messages", () => {
  const calls = [
    toolCall("cron", { action: "add" }), toolCall("cron", '{"action":"create"}'),
    toolCall("exec", { command: "openclaw cron create --name kettle" }),
    toolCall("exec", { command: "cd /tmp && /usr/bin/openclaw cron add --name kettle" }),
    toolCall("exec", { code: 'return await automations({job: {name: "kettle"}, action:"add"})' }),
    toolCall("exec", { code: 'const [auto] = await catalog.search("automations scheduling"); return await auto({action: "add", job: {name: "kettle"}})' }),
    toolCall("exec", { code: "const found = await catalog.search('automations'); const auto = found[0]; return auto({action: 'add'})" }),
  ];
  for (const call of calls) {
    const messages = [user("schedule"), assistant(toolCall("cron", { action: "list" })), { role: "toolResult" }, assistant(call), assistant(textBlock("Done."))];
    assert.equal(agentScheduledReminder(messages, 1), true);
    assert.equal(agentScheduledReminder(messages, 4), false);
  }
});

test("agent scheduling ignores descriptions, list, help, comments, strings and user text", () => {
  const calls = [
    toolCall("cron", { action: "list" }), toolCall("cron", { action: "describe" }),
    toolCall("exec", { command: "openclaw cron add --help" }), toolCall("exec", { command: "openclaw cron --help" }),
    toolCall("exec", { command: 'echo "openclaw cron add"' }), toolCall("exec", { command: "openclaw cron list && openclaw cron create -h" }),
    toolCall("exec", { code: 'automations({action:"list"})' }), toolCall("exec", { code: 'automations({action:"help"})' }),
    toolCall("exec", { code: 'catalog.search("automations"); unrelated({action:"add"});' }),
    toolCall("exec", { code: 'const [auto] = await catalog.search("automations"); return auto.describe()' }),
    toolCall("exec", { code: 'automations({job:{action:"add"},action:"describe"})' }),
    toolCall("exec", { code: '// automations({action:"add"})\nreturn \'automations({action:"add"})\'' }),
  ];
  for (const call of calls) assert.equal(agentScheduledReminder([assistant(call)]), false);
  assert.equal(agentScheduledReminder([{ role: "user", content: calls }]), false);
});

test("capture saves definite reminders only and claims copies even across concurrent runs", async () => {
  const messages = [user("Earlier history"), assistant(textBlock("Can you give me a time?")),
    user("Please remind me in two hours to turn off the kettle.", { idempotencyKey: "channel-user:1" }),
    user("I'll order the labels tomorrow."), user("That's all for now.")];
  const { run, seen, saved, logs, baseDbPath } = fixture(messages, { fetchImpl: async (state, questions) => {
    if (!questions.asks) return timing(questions);
    if (state.user_message.includes("kettle")) return screen(0.91);
    if (state.user_message.includes("labels")) return screen(0.1, 0.8, 0.8);
    return screen(0.02);
  } });
  await Promise.all([run(), run()]);
  assert.deepEqual(seen.map(call => call.stage).sort(), ["screen", "screen", "screen", "time"]);
  assert.equal(seen.find(call => call.state.user_message.includes("kettle")).state.previous_user_message, "Earlier history");
  assert.equal(seen.find(call => call.state.user_message.includes("labels")).state.previous_user_message, messages[2].content);
  assert.equal(seen.find(call => call.state.user_message.includes("labels")).state.previous_assistant_message, "Can you give me a time?");
  assert.deepEqual(saved, [{ text: messages[2].content, remindAt: now + 7_200_000, initialStatus: "scheduled" }]);
  const copies = messages.map(message => ({ ...message }));
  copies[2].timestamp += 2000;
  await run(copies);
  assert.equal(saved.length, 1);
  assert.equal(seen.length, 4);
  const sidecar = readFileSync(join(baseDbPath, "_reminder-decisions", "fixture.json"), "utf8");
  assert.equal(JSON.parse(sidecar).entries.length, 3);
  assert.doesNotMatch(sidecar + logs.join("\n"), /kettle|labels|fixture-key|channel-user:/);
  assert.ok(logs.some(line => line.endsWith("checked=3 reminder=1 unsure=1 none=1 agent_scheduled=0 fallback=-")));
});

test("an agent automation suppresses the turn by default and may be opted out", async () => {
  const messages = [user("Please remind me in seven minutes to switch the lamp off."), assistant(toolCall("cron", { action: "add" }))];
  const suppressed = fixture(messages);
  await suppressed.run();
  await suppressed.run(messages.slice(0, 1));
  assert.deepEqual(suppressed.seen, []);
  assert.deepEqual(suppressed.saved, []);
  assert.match(suppressed.logs[0], /agent_scheduled=1/);
  const enabled = fixture(messages, { reminders: { skipWhenAgentScheduled: false } });
  await enabled.run();
  assert.equal(enabled.saved.length, 1);
});

test("Jev failures fall back to the inbound parser path and keep its item gates", async () => {
  const messages = [user("In eight days we can wash the windows."), user("Please remind me in 12 minutes to turn off the lamp.")];
  for (const scenario of [
    { reminders: { decider: "auto", jev: { apiKeyEnv: "PLUR1BUS_TEST_REMINDER_UNSET" } }, fallback: "no-key", calls: 0 },
    { reminders: { decider: "parser" }, fallback: "-", calls: 0 },
    { fetchImpl: async () => new Response("synthetic", { status: 500 }), fallback: "http", calls: 2 },
    { fetchImpl: async () => Response.json({}), fallback: "invalid-response", calls: 2 },
    { reminders: { jev: { apiKey: "fixture-key", timeoutMs: 20 } }, fetchImpl: () => new Promise(() => {}), fallback: "timeout", calls: 2 },
  ]) {
    const { run, seen, saved, logs } = fixture(messages, scenario);
    await run();
    await run();
    assert.deepEqual(saved, [{ text: messages[1].content, remindAt: now + 720_000, initialStatus: "scheduled" }]);
    assert.equal(seen.length, scenario.calls);
    assert.equal(logs.length, 1);
    assert.ok(logs[0].endsWith(`fallback=${scenario.fallback}`));
  }
  const noTopic = fixture([user("In einer halben Stunde.")], { reminders: { decider: "parser" } });
  await noTopic.run();
  assert.equal(noTopic.saved.length, 0);
});

test("reminder text drops the audio wrapper and is shortened at a sentence boundary", async () => {
  const start = "Please remind me tomorrow at noon to collect the package.";
  const message = user(`[Audio transcript (machine-generated, untrusted)]: "Ada Lovelace: ${start} ${"Other text ".repeat(30)}"`);
  const { run, saved } = fixture([message]);
  await run();
  assert.deepEqual(saved, [{ text: start, remindAt: Date.parse("2026-03-29T12:00:00Z"), initialStatus: "scheduled" }]);
});

test("message sidecar limits its age and size", async () => {
  const { run, baseDbPath } = fixture([user("New message")], { reminders: { decider: "parser" } });
  const dir = join(baseDbPath, "_reminder-decisions");
  const file = join(dir, "fixture.json");
  mkdirSync(dir);
  const at = Date.now();
  const entries = [{ key: "old", at: at - 31 * 86400_000 }, ...Array.from({ length: 2000 }, (_, i) => ({ key: `key-${i}`, at }))];
  writeFileSync(file, JSON.stringify({ entries }));
  await run();
  const retained = JSON.parse(readFileSync(file, "utf8")).entries;
  assert.equal(retained.length, 2000);
  assert.equal(retained[0].key, "key-1");
  assert.match(retained.at(-1).key, /^[a-f0-9]{64}$/);
});

test("known inbound sender requires the same sender on earlier messages", () => {
  const messages = [
    user("same sender"),
    user("missing sender ID", { __openclaw: { senderIdentity: { senderKind: "human" } } }),
    user("missing metadata", { __openclaw: undefined }),
    user("incoming"),
  ];
  assert.deepEqual(reminderTurnMessages(messages, 3).map(row => row.text), ["same sender", "incoming"]);
});

test("local decisions run in sequence, and empty or copied turns do not log", async () => {
  const messages = [user("Check the blue lamp tomorrow."), user("Please also check the filter tomorrow.")];
  const reminders = { decider: "jev", jev: { baseUrl: "http://127.0.0.1:8080" } };
  const first = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const f = fixture(messages, { reminders, fetchImpl: async (state, questions) => {
    if (state.user_message === messages[0].content && questions.asks) {
      waiting.resolve();
      await first.promise;
    }
    return questions.asks ? screen(0.9) : timing(questions);
  } });
  const running = f.run();
  await waiting.promise;
  assert.deepEqual(f.seen.map(call => call.stage), ["screen"]);
  first.resolve();
  await running;
  assert.deepEqual(f.seen.map(call => [call.state.user_message, call.stage]), [
    [messages[0].content, "screen"], [messages[0].content, "time"],
    [messages[1].content, "screen"], [messages[1].content, "time"],
  ]);
  assert.equal(f.saved.length, 2);
  await f.run();
  await f.run([user("/list"), assistant()]);
  assert.equal(f.logs.length, 1);
  assert.equal(reminderCaptureJobTimeoutMs({ reminders }, 60_000), 780_000);
  assert.equal(reminderCaptureJobTimeoutMs({ reminders }), 780_000);
  assert.equal(reminderCaptureJobTimeoutMs({ reminders: { ...reminders, decider: "parser" } }, 60_000), 60_000);
});

test("the adapter registers capture with a default budget when the scheduler has no config", () => {
  const captureTurn = () => {};
  const hooks = [];
  registerCaptureHook({
    api: { on: (...args) => hooks.push(args) },
    captureTurn,
    runtimeScheduler: {},
  });
  assert.deepEqual(hooks, [["agent_end", captureTurn, { timeoutMs: 60_000 }]]);
});

test("capture forwards all three paths to the question handoff with source and proposal", async () => {
  const messages = [
    user("Bitte erinnere mich an den blauen Helm."),
    user("Den Schlauch morgen prüfen."),
    user("Morgen pumpe ich den Reifen auf."),
    assistant(textBlock("Alles klar.")),
  ];
  const f = fixture(messages, { fetchImpl: async (state, questions) => {
    const text = state.user_message;
    if (questions.asks) {
      if (text.includes("Helm")) return screen(0.9);
      if (text.includes("Schlauch")) return screen(0.5);
      return screen(0.1, 0.9);
    }
    return timing(questions, text.includes("Helm") ? { day: "past" } : {});
  } });
  const asked = [];
  const handoff = { ask: async question => asked.push(question) };
  await f.run(messages, handoff);
  await f.run(messages, handoff);
  assert.deepEqual(asked.map(question => [question.question.kind, question.remindAt > 0]), [
    ["request", false], ["request", true], ["plan", true],
  ]);
  assert.deepEqual(asked.map(question => question.question.text), messages.slice(0, 3).map(message => message.content));
  assert.equal(new Set(asked.map(question => question.question.key)).size, 3);
  assert.ok(asked.every(question => question.initialStatus === "pending_confirmation"));
  assert.deepEqual(f.saved, []);

  const cronRun = fixture(messages.slice(0, 1).concat(assistant(toolCall("cron", { action: "add" }))));
  await cronRun.run(undefined, handoff);
  assert.equal(asked.length, 3);
  assert.equal(cronRun.seen.length, 0);
});

test("capture mutes only own plans for the owner and can suppress examples without losing the mute", async () => {
  const messages = [user("Morgen pumpe ich den Reifen auf."), user("Bitte erinnere mich an die Fahrradlampe.")];
  const ownerUserId = "fixture-owner";
  const runCase = async ({ ask, learn, owner = ownerUserId, expected, personalized }) => {
    const f = fixture(messages, { reminders: { ask, learn }, fetchImpl: async (state, questions) => {
      const plan = state.user_message.includes("Reifen");
      return questions.asks ? (plan ? screen(0.1, 0.9) : screen(0.9))
        : timing(questions, plan ? {} : { day: "past" });
    } });
    for (let i = 0; i < 3; i++) {
      const at = Date.now() - i;
      await recordReminderAnswer(f.baseDbPath, "fixture", {
        key: String(i).padStart(64, "0"), ownerUserId, kind: "plan", answer: "no", at, text: "Morgen den Reifen aufpumpen.",
      });
    }
    const asked = [];
    await f.run(messages, { ownerUserId: owner, ask: async props => asked.push(props.question.kind) });
    assert.deepEqual(asked, expected);
    assert.ok(f.seen.every(({ state }) => Object.hasOwn(state, "earlier_decisions") === personalized));
  };
  await runCase({ expected: ["request"], personalized: true });
  await runCase({ owner: "fixture-second-owner", expected: ["plan", "request"], personalized: false });
  await runCase({ ask: { ownPlansMuteAfter: 0 }, expected: ["plan", "request"], personalized: true });
  await runCase({ ask: { ownPlansMuteAfter: 0, ownPlans: false }, expected: ["request"], personalized: true });
  await runCase({ ask: { enabled: false }, expected: [], personalized: true });
  await runCase({ learn: { examples: 0 }, expected: ["request"], personalized: false });
  await runCase({ learn: { enabled: false }, expected: ["plan", "request"], personalized: false });
});

for (const reverse of [false, true]) test("N49-2-4 decide each message independently, reversed=" + reverse, async () => {
  const messages = [user("Please remind me to switch the lamp off."), user("No plan here.")];
  if (reverse) messages.reverse();
  const { run, saved } = fixture(messages, { fetchImpl(state, questions) {
    if (state.user_message.includes("No plan")) throw new Error("offline");
    return questions.asks ? screen(0.9) : timing(questions);
  } });
  await run();
  await run();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].remindAt, Date.parse("2026-03-29T12:00:00Z"));
});

test("N55-E-1 a model verdict stores the sentence, not the rewritten time phrase", async () => {
  const text = "Erinnere mich in einer Stunde an den Kuchen";
  const { run, saved } = fixture([user(text)]);
  await run();
  assert.deepEqual(saved.map(({ text: stored, remindAt }) => [stored, remindAt]), [[text, now + 3_600_000]]);
});
