import { test } from "node:test";
import assert from "node:assert/strict";
import { createReminderDecider, reminderDecisionRoute } from "../lib/reminder-decider.js";

test("auto orders Jev, ready local model, configured endpoint, parser", () => {
  const baseUrl = "http://127.0.0.1:8080";
  const custom = { jev: { baseUrl } };
  const env = { TYPESAFE_API_KEY: "fixture" };
  assert.equal(reminderDecisionRoute(custom, true, env), "typesafe");
  assert.equal(reminderDecisionRoute(custom, true, {}), "local");
  assert.equal(reminderDecisionRoute(custom, false, {}), "custom");
  assert.equal(reminderDecisionRoute({}, false, {}), "parser");
  assert.equal(reminderDecisionRoute({ ...custom, decider: "jev" }, true, env), "custom");
  assert.equal(reminderDecisionRoute({ ...custom, decider: "typesafe" }, true, env), "typesafe");
  assert.equal(reminderDecisionRoute({ ...custom, decider: "parser" }, true, env), "parser");
});

test("managed requests use the supervisor address, Bearer key and lower threshold .45", async () => {
  const cfg = { reminders: { decider: "local", jev: {
    baseUrl: "https://example.invalid", apiKey: "fixture", noThreshold: 0.1, timeoutMs: 1,
  } } };
  let endpoint = null;
  let requests = 0;
  const decide = createReminderDecider(cfg, { fetchImpl: () => assert.fail("unexpected host fetch"), localDecision: {
    endpoint: async () => endpoint, fetch: async (url, init) => {
      requests++;
      assert.equal(url, "http://127.0.0.1:32123/v1/systemone");
      assert.deepEqual(init.headers, { "Content-Type": "application/json", Authorization: "Bearer managed-fixture" });
      return Response.json({ answers: Object.fromEntries(["asks", "plan", "time"].map(key =>
        [key, { type: "noul", noul: 0.13 }])) });
    },
  } });
  assert.deepEqual(await decide({ text: "Fixture" }), { fallback: "local-unavailable" });
  endpoint = { address: "http://127.0.0.1:32123" };
  assert.deepEqual(await decide({ text: "Fixture" }), { fallback: "local-unavailable" });
  endpoint = { address: "http://127.0.0.1:32123", apiKey: "managed-fixture" };
  assert.deepEqual(await decide({ text: "Fixture" }), { verdict: "none", dueAt: null });
  assert.equal(requests, 1);
});
