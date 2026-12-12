import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeDecisionConfig } from "../lib/decision/config.js";
import { decisionRouteForConfig, resolveDecisionRoute, systemOneEndpoint } from "../lib/decision/route.js";

const URL_A = "https://decision.example.invalid";

test("an empty configuration reads as auto with no custom address", () => {
  const normalized = normalizeDecisionConfig({});
  assert.equal(normalized.provider, "auto");
  assert.equal(normalized.source, "default");
  assert.equal(normalized.custom, null);
  assert.equal(decisionRouteForConfig({}, false, {}), "off");
  assert.equal(decisionRouteForConfig({}, true, {}), "local");
});

test("legacy reminders settings are read as a decision model without being rewritten", () => {
  const reminders = { decider: "jev", jev: { baseUrl: URL_A, model: "m", apiKeyEnv: "OWN_KEY", timeoutMs: 900 } };
  const cfg = { reminders };
  const before = JSON.stringify(cfg);
  const normalized = normalizeDecisionConfig(cfg);
  assert.equal(JSON.stringify(cfg), before);
  assert.equal(normalized.provider, "custom");
  assert.equal(normalized.source, "reminders");
  assert.equal(normalized.custom.legacy, true);
  assert.equal(normalized.custom.baseUrl, URL_A);
  assert.equal(normalized.custom.timeoutMs, 900);
  assert.deepEqual(normalized.typesafe, {});
  assert.equal(normalizeDecisionConfig({ reminders: { decider: "parser" } }).provider, "off");
  assert.equal(normalizeDecisionConfig({ reminders: { decider: "local" } }).provider, "local");
  assert.equal(normalizeDecisionConfig({ reminders: { decider: "typesafe", jev: { baseUrl: URL_A } } }).provider, "jev");
  assert.equal(normalizeDecisionConfig({ reminders: { decider: "jev" } }).provider, "jev");
});

test("decisionModel wins over reminders, as a whole", () => {
  const cfg = {
    decisionModel: { provider: "off" },
    reminders: { decider: "local", jev: { baseUrl: URL_A, apiKey: "legacy-key" } },
  };
  const normalized = normalizeDecisionConfig(cfg);
  assert.equal(normalized.provider, "off");
  assert.equal(normalized.source, "decisionModel");
  assert.equal(normalized.custom, null, "a legacy address is not mixed into a decisionModel");
  assert.equal(decisionRouteForConfig(cfg, true, { TYPESAFE_API_KEY: "k" }), "off");
});

test("an unset provider keeps the legacy choice, even when decisionModel carries other fields", () => {
  const cfg = { decisionModel: { acknowledgeDataEgress: true }, reminders: { decider: "parser" } };
  assert.equal(normalizeDecisionConfig(cfg).provider, "off");
  const withAddress = { decisionModel: { custom: { baseUrl: URL_A, apiKeyEnv: "OWN_KEY" } },
    reminders: { jev: { baseUrl: "https://legacy.example.invalid", apiKey: "legacy-key" } } };
  const normalized = normalizeDecisionConfig(withAddress);
  assert.equal(normalized.provider, "auto");
  assert.equal(normalized.custom.baseUrl, URL_A);
  assert.equal(normalized.custom.apiKey, "", "a legacy key never travels with a decisionModel address");
  assert.equal(decisionRouteForConfig(withAddress, false, {}), "custom");
});

test("providers map to routes and custom without an address is off", () => {
  const route = (provider, custom, ready = false, env = {}) =>
    resolveDecisionRoute(normalizeDecisionConfig({ decisionModel: { provider, ...(custom ? { custom } : {}) } }), ready, env);
  assert.equal(route("jev"), "typesafe");
  assert.equal(route("local"), "local");
  assert.equal(route("custom", { baseUrl: URL_A }), "custom");
  assert.equal(route("custom"), "off");
  assert.equal(route("off", { baseUrl: URL_A }, true, { TYPESAFE_API_KEY: "k" }), "off");
  assert.equal(route("auto", { baseUrl: URL_A }, true, { TYPESAFE_API_KEY: "k" }), "typesafe");
  assert.equal(route("auto", { baseUrl: URL_A }, true), "local");
  assert.equal(route("auto", { baseUrl: URL_A }), "custom");
  assert.equal(route("typesafe"), "typesafe", "typesafe is read as an alias of jev");
});

test("a plaintext key is not read from decisionModel.custom", () => {
  const normalized = normalizeDecisionConfig({ decisionModel: { provider: "custom", custom: { baseUrl: URL_A, apiKey: "plain", apiKeyRef: "own-key" } } });
  assert.equal(normalized.custom.apiKey, "");
  assert.equal(normalized.custom.apiKeyRef, "own-key");
});

test("systemOneEndpoint appends the path once and refuses credentials", () => {
  assert.equal(systemOneEndpoint("https://h.example/base/"), "https://h.example/base/v1/systemone");
  assert.equal(systemOneEndpoint("https://h.example/v1/systemone"), "https://h.example/v1/systemone");
  assert.throws(() => systemOneEndpoint("https://user:pw@h.example"), TypeError);
  assert.throws(() => systemOneEndpoint("ftp://h.example"), TypeError);
});
