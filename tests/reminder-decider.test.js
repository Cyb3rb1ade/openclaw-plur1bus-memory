import assert from "node:assert/strict";
import { test } from "node:test";
import { createReminderDecider, DEFAULT_REMINDER_DECIDER } from "../lib/reminder-decider.js";
import { bindHostNetwork, resetHostNetwork } from "../lib/host-network.js";

const zone = "Europe/Berlin";
const timestamp = Date.parse("2026-03-28T15:00:00Z");
const noulAnswers = ({ asks = 0.9, plan = 0.1, time = 0.9 } = {}) =>
  Object.fromEntries(Object.entries({ asks, plan, time }).map(([id, noul]) => [id, { type: "noul", noul }]));

function choiceAnswers(questions, overrides) {
  const defaults = { source: "message", day: "tomorrow", hour: "12", minute: "00" };
  return Object.fromEntries(Object.keys(questions).map(id => {
    const value = overrides[id] ?? defaults[id] ?? "none";
    const [choice, confidence, probabilities = { [choice]: confidence }] = Array.isArray(value) ? value : [value, 1];
    return [id, { type: "choice", choice, confidence, probabilities }];
  }));
}

function fixture({ screen, time = {}, settings = {}, timeZone, fetchImpl } = {}) {
  const calls = [];
  const cfg = { timezone: timeZone ?? zone, reminders: { jev: { apiKey: "fixture-key", ...settings } } };
  const decide = createReminderDecider(cfg, { fetchImpl: fetchImpl ?? (async (url, init) => {
    const request = JSON.parse(init.body);
    calls.push({ url, init, request });
    const answers = request.questions.asks ? noulAnswers(screen) : choiceAnswers(request.questions, time);
    return Response.json({ answers });
  }) });
  return { calls, decide };
}

test("Jev sends the bounded state and only asks for time at a screen boundary", async () => {
  const { calls, decide } = fixture({ screen: { asks: 0.15 }, settings: { model: "fixture-model" } });
  const result = await decide({ text: "c".repeat(1501), timestamp, previousAssistant: "start" + "a".repeat(400),
    previousUser: "u".repeat(300) + "end" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].request.model, "fixture-model");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers.Authorization, "Bearer fixture-key");
  assert.deepEqual(Object.keys(calls[0].request.questions), ["asks", "plan", "time"]);
  assert.deepEqual(Object.keys(calls[1].request.questions), ["source", "day", "week", "hour", "minute", "period"]);
  assert.equal(calls[0].request.state, calls[1].request.state);
  assert.deepEqual(JSON.parse(calls[0].request.state), {
    now: "Samstag 2026-03-28T16:00:00+01:00", previous_assistant_message: "a".repeat(400),
    previous_user_message: "u".repeat(300), user_message: "c".repeat(1500),
  });
  assert.equal(result.verdict, "none");
  for (const [screen, expected] of [[{ asks: 0.149, plan: 0.499 }, 1], [{ asks: 0.149, plan: 0.5 }, 2]]) {
    const run = fixture({ screen });
    await run.decide({ text: "A note for tomorrow.", timestamp });
    assert.equal(run.calls.length, expected);
  }
});

test("Jev applies decision thresholds and requires a time for the plan rule", async () => {
  const cases = [
    [{ asks: 0.7 }, {}, {}, "reminder"],
    [{ asks: 0.7 }, { day: "past" }, {}, "unsure"],
    [{ asks: 0.699 }, {}, {}, "unsure"],
    [{ asks: 0.3 }, {}, {}, "none"],
    [{ asks: 0.301 }, {}, {}, "unsure"],
    [{ asks: 0.1, plan: 0.7, time: 0.7 }, {}, {}, "unsure"],
    [{ asks: 0.1, plan: 0.7, time: 0.699 }, {}, {}, "none"],
    [{ asks: 0.1, plan: 0.7, time: 0.7 }, { day: "past" }, {}, "none"],
    [{ asks: 0.8 }, {}, { yesThreshold: 0.85, noThreshold: 0.6 }, "unsure"],
    [{ asks: 0.5 }, {}, { yesThreshold: 0.6, noThreshold: 0.5 }, "none"],
  ];
  for (const [screen, time, settings, verdict] of cases) {
    const { decide } = fixture({ screen, time, settings });
    assert.equal((await decide({ text: "Check the meter tomorrow.", timestamp })).verdict, verdict);
  }
});

test("Jev combines probabilities for the same date and wall time, respecting week", async () => {
  const time = {
    day: ["tomorrow", 0.55, { tomorrow: 0.55, sunday: 0.32 }],
    hour: ["12", 0.4, { "12": 0.4 }], period: ["noon", 0.3, { noon: 0.3 }],
  };
  const { decide } = fixture({ time });
  assert.deepEqual(await decide({ text: "Check the mail tomorrow at noon.", timestamp }), {
    verdict: "reminder", dueAt: Date.parse("2026-03-29T10:00:00Z"),
  });
  const next = fixture({ time: { ...time, week: "next", minute: "30" } });
  const result = await next.decide({ text: "Check the mail tomorrow at noon.", timestamp });
  assert.equal(result.dueAt, null);
  const nextSunday = fixture({ time: { week: "next", day: "sunday" } });
  assert.equal((await nextSunday.decide({ text: "Check the mail next Sunday.", timestamp })).dueAt,
    Date.parse("2026-04-05T10:00:00Z"));
  const precise = fixture({ time: { hour: ["11", 0.8], minute: "15", period: "morning" } });
  assert.equal((await precise.decide({ text: "Set a reminder for 11:15 tomorrow.", timestamp })).dueAt,
    Date.parse("2026-03-29T09:15:00Z"));
});

test("Jev resolves calendar time in the configured zone and rejects past or skipped wall times", async () => {
  const cases = [
    [zone, timestamp, { hour: "02", minute: "30" }, null],
    [zone, Date.parse("2026-10-25T00:45:00Z"), { day: "today", hour: "02", minute: "30" }, "2026-10-25T01:30:00Z"],
    ["America/New_York", timestamp, { hour: "08" }, "2026-03-29T12:00:00Z"],
    [zone, timestamp, { day: "today", hour: "08" }, null],
    [zone, timestamp, { day: "past", hour: "23" }, null],
    [zone, timestamp, { day: "other", hour: "08", minute: "other", date: "date_1", exact_minute: "42" }, "2026-04-05T06:42:00Z"],
  ];
  for (const [timeZone, now, time, due] of cases) {
    const text = time.date ? "Please remind me on 5 April at 08:42." : "Please check the heater.";
    const { decide } = fixture({ timeZone, time });
    assert.equal((await decide({ text, timestamp: now })).dueAt, due ? Date.parse(due) : null);
  }
});

test("An explicit relative span is taken without time questions, days and weeks at the same time of day over a clock change", async () => {
  const now = Date.parse("2026-03-29T00:55:00.250Z");
  const cases = [
    ["Erinnere mich in fünf Minuten an den Tee.", 5],
    ["Erinnere mich in einer Woche an die Pflanzen.", 10080 - 60],
    ["Erinnere mich in vier Wochen an den Filter.", 40320 - 60],
    ["Remind me in twelve weeks to check the lamp.", 120960 - 60],
  ];
  for (const [text, minutes] of cases) {
    const { decide, calls } = fixture();
    assert.deepEqual(await decide({ text, timestamp: now }), { verdict: "reminder", dueAt: now + minutes * 60_000 });
    assert.equal(calls.length, 1);
  }
  // Another time in the message is for the model to settle.
  const second = fixture({ time: { hour: "19" } });
  assert.deepEqual(await second.decide({ text: "Erinnere mich in fünf Minuten. Morgen um 19 Uhr bin ich weg.", timestamp: now }),
    { verdict: "reminder", dueAt: Date.parse("2026-03-30T17:00:00Z") });
  assert.equal(second.calls.length, 2);
  const offer = fixture({ time: { source: "offer_delay" } });
  assert.equal((await offer.decide({ text: "Yes, please.", previousAssistant: "Shall I remind you in two hours?", timestamp: now })).dueAt,
    now + 120 * 60_000);
});

test("Jev returns fixed fallback codes for HTTP, malformed replies, transport, timeout and cancellation", async () => {
  const cases = [
    [async () => new Response("synthetic response", { status: 503 }), "http"],
    [async () => new Response("?"), "invalid-response"],
    [async () => Response.json({ answers: { asks: { type: "noul", noul: 2 } } }), "invalid-response"],
    [async () => Response.json({ answers: noulAnswers() }), "invalid-response"],
    [async () => { throw new Error("synthetic transport failure"); }, "transport"],
  ];
  for (const [fetchImpl, fallback] of cases) {
    const { decide } = fixture({ fetchImpl });
    assert.deepEqual(await decide({ text: "Check the heater tomorrow.", timestamp }), { fallback });
  }
  let signal;
  const { decide } = fixture({ settings: { timeoutMs: 20 }, fetchImpl: async (_url, init) => {
    signal = init.signal;
    return { ok: true, json: () => new Promise(() => {}) };
  } });
  assert.deepEqual(await decide({ text: "Check the heater tomorrow.", timestamp }), { fallback: "timeout" });
  assert.equal(signal.aborted, true);
  assert.deepEqual(await decide({ text: "Check the heater tomorrow.", timestamp }, AbortSignal.abort()), { fallback: "aborted" });
});

test("Auto and explicit Jev require a resolvable key, while parser suppresses the API", () => {
  assert.equal(DEFAULT_REMINDER_DECIDER, "auto");
  const apiKeyEnv = "PLUR1BUS_TEST_REMINDER_DECIDER_KEY";
  const prior = process.env[apiKeyEnv];
  try {
    delete process.env[apiKeyEnv];
    for (const decider of ["auto", "jev"]) assert.equal(createReminderDecider({ reminders: { decider, jev: { apiKeyEnv } } }), null);
    process.env[apiKeyEnv] = "fixture-key";
    assert.equal(typeof createReminderDecider({ reminders: { jev: { apiKeyEnv } } }), "function");
    assert.equal(createReminderDecider({ reminders: { decider: "parser", jev: { apiKeyEnv } } }), null);
  } finally {
    if (prior === undefined) delete process.env[apiKeyEnv];
    else process.env[apiKeyEnv] = prior;
  }
});

test("System One URLs, routing priority, and credential scope", async (t) => {
  const prior = { TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY, PLUR1BUS_TEST_LOCAL_DECISION: process.env.PLUR1BUS_TEST_LOCAL_DECISION };
  t.after(() => {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init.headers.Authorization, init.redirect]);
    const { questions } = JSON.parse(init.body);
    const answers = questions.asks ? noulAnswers() : choiceAnswers(questions, {});
    if (url.startsWith("http://127.0.0.1")) {
      for (const answer of Object.values(answers)) delete answer.type;
    }
    return Response.json({ answers, usage: { input_tokens: 3, output_tokens: 2 } });
  };
  const host = "http://127.0.0.1:8080";
  const direct = host + "/v1/systemone";
  const run = async (decider, jev, url, key) => {
    calls.length = 0;
    const decide = createReminderDecider({ timezone: zone, reminders: { decider, jev } }, { fetchImpl });
    assert.equal((await decide({ text: "Please remind me to check the meter tomorrow.", timestamp })).verdict, "reminder");
    assert.deepEqual(calls, Array(2).fill([url, key, "error"]));
  };
  delete process.env.TYPESAFE_API_KEY;
  await run("auto", { baseUrl: host }, direct);
  await run("auto", { baseUrl: direct }, direct);
  await run("jev", { baseUrl: host + "/proxy/" }, host + "/proxy/v1/systemone");
  await run("jev", { baseUrl: "https://decision.example.test" }, "https://decision.example.test/v1/systemone");
  process.env.TYPESAFE_API_KEY = "fixture-cloud";
  process.env.PLUR1BUS_TEST_LOCAL_DECISION = "fixture-local-env";
  await run("auto", { baseUrl: host, apiKey: "fixture-local-explicit" }, "https://api.typesafe.ai/v1/systemone", "Bearer fixture-cloud");
  await run("jev", { baseUrl: host }, direct);
  await run("jev", { baseUrl: host, apiKeyEnv: "TYPESAFE_API_KEY" }, direct);
  await run("jev", { baseUrl: host, apiKey: process.env.TYPESAFE_API_KEY }, direct);
  await run("jev", { baseUrl: host, apiKey: "fixture-local-explicit" }, direct, "Bearer fixture-local-explicit");
  await run("jev", { baseUrl: host, apiKeyEnv: "PLUR1BUS_TEST_LOCAL_DECISION" }, direct, "Bearer fixture-local-env");
  await run("jev", {}, "https://api.typesafe.ai/v1/systemone", "Bearer fixture-cloud");
  assert.equal(createReminderDecider({ reminders: { decider: "parser", jev: { baseUrl: host } } }, { fetchImpl }), null);
  for (const baseUrl of ["ftp://host.test", "file:///tmp/fixture", "http:fixture", "http://user:password@fixture.test", "/v1/systemone"]) {
    assert.throws(() => createReminderDecider({ reminders: { decider: "jev", jev: { baseUrl } } }, { fetchImpl }), /Invalid reminder Decision endpoint/);
  }
});

test("System One request deadlines are 3 s, 60 s or the explicit override", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [settings, timeout] of [
    [{ apiKey: "fixture-key" }, 3_000],
    [{ baseUrl: "http://127.0.0.1:8080" }, 60_000],
    [{ baseUrl: "http://127.0.0.1:8080", timeoutMs: 43_000 }, 43_000],
  ]) {
    let signal;
    const decide = createReminderDecider({ reminders: { decider: "jev", jev: settings } }, {
      fetchImpl: (_url, init) => {
        signal = init.signal;
        return new Promise(() => {});
      },
    });
    const running = decide({ text: "Remind me to check the valve.", timestamp });
    t.mock.timers.tick(timeout - 1);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.deepEqual(await running, { fallback: "timeout" });
    assert.equal(signal.aborted, true);
  }
});

test("the lower threshold follows the selected endpoint unless explicitly set", async (t) => {
  const baseUrl = "http://127.0.0.1:8080";
  const prior = process.env.TYPESAFE_API_KEY;
  t.after(() => {
    if (prior === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = prior;
  });
  process.env.TYPESAFE_API_KEY = "fixture-cloud";
  const fetchImpl = async () => Response.json({ answers: noulAnswers({ asks: 0.4 }) });
  for (const [decider, jev, verdict] of [
    ["jev", { baseUrl }, "none"],
    ["jev", { baseUrl, noThreshold: 0.3 }, "unsure"],
    ["jev", { baseUrl, yesThreshold: 0.4 }, "reminder"],
    ["auto", { baseUrl }, "unsure"],
    ["jev", { noThreshold: 0.45 }, "none"],
    ["jev", {}, "unsure"],
  ]) {
    const decide = createReminderDecider({ reminders: { decider, jev } }, { fetchImpl });
    const result = await decide({ text: "Check the meter in five minutes.", timestamp });
    assert.equal(result.verdict, verdict, JSON.stringify({ decider, jev }));
  }
  const decide = createReminderDecider({ reminders: { decider: "jev", jev: { baseUrl, noThreshold: 0.8 } } }, {
    fetchImpl: async () => Response.json({ answers: noulAnswers({ asks: 0.55 }) }),
  });
  assert.equal((await decide({ text: "Check the meter in five minutes.", timestamp })).verdict, "none");
});

test("the local endpoint goes through the host fetch port", async (t) => {
  const calls = [];
  bindHostNetwork({ fetch: async (url, init) => {
    calls.push({ url, authorization: init.headers.Authorization });
    return Response.json({ answers: noulAnswers({ asks: 0.1, plan: 0.1 }) });
  } });
  t.after(resetHostNetwork);
  const decide = createReminderDecider({ reminders: { decider: "jev", jev: { baseUrl: "http://127.0.0.1:8080" } } });
  assert.equal((await decide({ text: "The test lamp is on.", timestamp })).verdict, "none");
  assert.deepEqual(calls, [{ url: "http://127.0.0.1:8080/v1/systemone", authorization: undefined }]);
});

test("only an earlier decision changes the state and the three screen instructions", async () => {
  const { calls, decide } = fixture({ screen: { asks: 0.6 } });
  const input = { text: "The blue kettle is still on.", timestamp };
  await decide(input);
  await decide({ ...input, earlierDecisions: [] });
  const examples = [{ text: "Check the blue kettle after lunch.", decision: "no reminder" }];
  await decide({ ...input, earlierDecisions: examples });
  const [plainScreen, plainTime, emptyScreen, emptyTime, learnedScreen, learnedTime] = calls.map(call => call.request);
  assert.equal(JSON.stringify(plainScreen), JSON.stringify(emptyScreen));
  assert.equal(JSON.stringify(plainTime), JSON.stringify(emptyTime));
  assert.deepEqual(JSON.parse(learnedScreen.state), { ...JSON.parse(plainScreen.state), earlier_decisions: examples });
  assert.equal(learnedScreen.state, learnedTime.state);
  assert.deepEqual(learnedTime.questions, plainTime.questions);
  for (const id of ["asks", "plan", "time"]) {
    assert.equal(learnedScreen.questions[id].instructions,
      plainScreen.questions[id].instructions + " Consider earlier_decisions from the same user for similar messages.");
    assert.deepEqual(learnedScreen.questions[id].criteria, plainScreen.questions[id].criteria);
  }
});

test("decisionModel wins over the legacy block: provider off parses locally, custom asks the new address", async () => {
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push([url, init.headers.Authorization]);
    return Response.json({ answers: noulAnswers({ asks: 0.05, plan: 0.1 }) });
  };
  const legacy = { decider: "typesafe", jev: { apiKey: "legacy-key" } };
  assert.equal(createReminderDecider({ reminders: legacy, decisionModel: { provider: "off" } }, { fetchImpl }), null);
  const custom = createReminderDecider({ reminders: legacy, decisionModel: { provider: "custom", custom: { baseUrl: "http://127.0.0.1:8081" } } }, { fetchImpl });
  assert.deepEqual(await custom({ text: "Hallo", timestamp }), { verdict: "none", dueAt: null });
  assert.deepEqual(asked, [["http://127.0.0.1:8081/v1/systemone", undefined]]);
  const unreachable = createReminderDecider({ decisionModel: { provider: "custom", custom: { baseUrl: "http://169.254.169.254" } } }, { fetchImpl });
  assert.deepEqual(await unreachable({ text: "Hallo", timestamp }), { fallback: "url-policy" });
});
