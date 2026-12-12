import { test } from "node:test";
import assert from "node:assert/strict";
import { reminderDecisionRoute } from "../lib/reminder-decider.js";

// Pins reminderDecisionRoute for every combination of reminders.decider, a
// configured jev.baseUrl, the credential source and a ready local model.
// Written against 7.26.0 before the decision client was extracted; it must
// stay green unchanged. env is always passed explicitly.
const BASE_URL = "https://decision.example.invalid";
const CREDENTIALS = [
  ["no key", {}, {}],
  ["TYPESAFE_API_KEY in env", {}, { TYPESAFE_API_KEY: "fixture" }],
  ["jev.apiKey", { apiKey: "fixture" }, {}],
  ["jev.apiKeyEnv=OTHER_KEY", { apiKeyEnv: "OTHER_KEY" }, { OTHER_KEY: "fixture" }],
];
const DECIDERS = [undefined, "auto", "jev", "typesafe", "local", "parser", "unknown-value"];

// Per decider: rows by [baseUrl unset, baseUrl set] x credentials, each with
// [local not ready, local ready].
const EXPECTED = {
  unset: [
    ["parser", "local"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["custom", "local"],
    ["typesafe", "typesafe"],
    ["custom", "local"],
    ["custom", "local"],
  ],
  "auto": [
    ["parser", "local"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["custom", "local"],
    ["typesafe", "typesafe"],
    ["custom", "local"],
    ["custom", "local"],
  ],
  "jev": [
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["custom", "custom"],
    ["custom", "custom"],
    ["custom", "custom"],
    ["custom", "custom"],
  ],
  "typesafe": [
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
  ],
  "local": [
    ["local", "local"],
    ["local", "local"],
    ["local", "local"],
    ["local", "local"],
    ["local", "local"],
    ["local", "local"],
    ["local", "local"],
    ["local", "local"],
  ],
  "parser": [
    ["parser", "parser"],
    ["parser", "parser"],
    ["parser", "parser"],
    ["parser", "parser"],
    ["parser", "parser"],
    ["parser", "parser"],
    ["parser", "parser"],
    ["parser", "parser"],
  ],
  "unknown-value": [
    ["parser", "local"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["typesafe", "typesafe"],
    ["custom", "local"],
    ["typesafe", "typesafe"],
    ["custom", "local"],
    ["custom", "local"],
  ],

};

for (const decider of DECIDERS) {
  const name = decider === undefined ? "unset" : decider;
  test(`reminderDecisionRoute table for decider ${name}`, () => {
    const rows = EXPECTED[name === "unset" ? "unset" : name];
    assert.equal(rows.length, 8);
    let index = 0;
    for (const withBaseUrl of [false, true]) {
      for (const [label, jev, env] of CREDENTIALS) {
        const reminders = {
          ...(decider === undefined ? {} : { decider }),
          jev: { ...jev, ...(withBaseUrl ? { baseUrl: BASE_URL } : {}) },
        };
        const [notReady, ready] = rows[index++];
        assert.equal(reminderDecisionRoute(reminders, false, env), notReady, `${name} baseUrl=${withBaseUrl} ${label} not ready`);
        assert.equal(reminderDecisionRoute(reminders, true, env), ready, `${name} baseUrl=${withBaseUrl} ${label} ready`);
      }
    }
  });
}

test("reminderDecisionRoute without reminders or jev block", () => {
  assert.equal(reminderDecisionRoute(undefined, false, {}), "parser");
  assert.equal(reminderDecisionRoute({}, true, {}), "local");
  assert.equal(reminderDecisionRoute({}, false, { TYPESAFE_API_KEY: "fixture" }), "typesafe");
});

test("a key beside a configured address does not make auto choose Jev", () => {
  const reminders = { jev: { baseUrl: BASE_URL, apiKey: "fixture" } };
  assert.equal(reminderDecisionRoute(reminders, false, {}), "custom");
  assert.equal(reminderDecisionRoute(reminders, false, { TYPESAFE_API_KEY: "fixture" }), "typesafe");
});
