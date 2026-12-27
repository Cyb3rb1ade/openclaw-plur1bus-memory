// Critical Push mit Telegram-Knöpfen: je Karte eine Nachricht mit Annehmen/
// Ablehnen, bei mehreren eine Sammelnachricht; Zustand aus dem Text (7.16.10).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCriticalButtonCardText,
  buildCriticalButtonMessages,
  criticalDecisionLine,
  parseCriticalButtonPayload,
} from "../lib/critical-buttons.js";

const cards = [
  { id: "00000000-0000-4000-8000-000000047056", shortRef: "47056", buttonText: "🧠 …\n\n„Eva zieht um“\nReferenz: 47056" },
  { id: "00000000-0000-4000-8000-0000000dd907", shortRef: "dd907", buttonText: "🧠 …\n\n„Erik hat Geburtstag“\nReferenz: dd907" },
];

test("each card is its own message with exactly accept and reject", () => {
  const messages = buildCriticalButtonMessages("bernhardine", cards);
  assert.equal(messages.length, 2, "no extra all message");
  assert.match(messages[0].text, /„Eva zieht um“/);
  assert.match(messages[0].text, /verfällt die Markierung nach etwa einem Tag/);
  assert.deepEqual(messages[0].buttons, [[
    { text: "✅ Annehmen", callback_data: "plurc:A:bernhardine:AAAAAAAAQACAAAAAAARwVg", style: "success" },
    { text: "❌ Ablehnen", callback_data: "plurc:R:bernhardine:AAAAAAAAQACAAAAAAARwVg", style: "danger" },
  ]]);
  assert.equal(messages[1].buttons[0][0].callback_data, "plurc:A:bernhardine:AAAAAAAAQACAAAAAAA3ZBw");
  for (const message of messages) {
    for (const button of message.buttons.flat()) assert.ok(Buffer.byteLength(button.callback_data) <= 64);
  }
});

test("a warning lands on the last message", () => {
  const messages = buildCriticalButtonMessages("main", cards, { warning: "⚠️ 1 Karte konnte nicht verarbeitet werden." });
  assert.doesNotMatch(messages[0].text, /⚠️ 1 Karte/);
  assert.match(messages[1].text, /⚠️ 1 Karte/);
});

test("falls back to text when a card lacks a reference or text, or the agent id is unusable", () => {
  assert.equal(buildCriticalButtonMessages("main", [{ buttonText: "x" }]), null);
  assert.equal(buildCriticalButtonMessages("main", [{ shortRef: "47056" }]), null);
  assert.equal(buildCriticalButtonMessages("main", []), null);
  assert.equal(buildCriticalButtonMessages("a:b", cards), null);
});

test("parses callback payloads and rejects anything else", () => {
  assert.deepEqual(parseCriticalButtonPayload("A:main:AAAAAAAAQACAAAAAAARwVg"), { action: "accept", agentId: "main", ref: "00000000-0000-4000-8000-000000047056" });
  assert.deepEqual(parseCriticalButtonPayload("R:main:AAAAAAAAQACAAAAAAA3ZBw"), { action: "reject", agentId: "main", ref: "00000000-0000-4000-8000-0000000dd907" });
  for (const bad of ["", "x:main:47056", "a:main", "a:main:ZZZ", "A:main", "A:main:47056", "a::47056", "a:main:47056:extra"]) {
    assert.equal(parseCriticalButtonPayload(bad), null, bad);
  }
});

test("decisions render per outcome", () => {
  assert.equal(criticalDecisionLine("47056", "accepted"), "✅ 47056 hervorgehoben");
  assert.equal(criticalDecisionLine("47056", "rejected"), "❌ 47056 normale Erinnerung");
  assert.equal(criticalDecisionLine("47056", "failed"), "⚠️ 47056 nicht mehr offen");
});

test("card text carries headline, preview and reference without command lines", () => {
  const text = buildCriticalButtonCardText({ shortRef: "47056", type: "beziehung", content: "Eva zieht am Samstag um", reason: "beziehung" });
  assert.match(text, /Referenz: 47056/);
  assert.match(text, /Eva zieht am Samstag um/);
  assert.doesNotMatch(text, /\/plur1bus critical/);
});

test("N45-1-1/N45-1-7 only complete card IDs fit up to the Telegram byte boundary", () => {
  const agent = "a".repeat(33);
  const payload = buildCriticalButtonMessages(agent, cards)[0].buttons[0][0].callback_data;
  assert.equal(Buffer.byteLength(payload), 64);
  assert.equal(parseCriticalButtonPayload(payload.slice(6)).ref, cards[0].id);
  assert.equal(buildCriticalButtonMessages(agent + "b", cards), null);
  assert.equal(buildCriticalButtonMessages("main", [{ ...cards[0], id: cards[1].id }]), null);
  assert.equal(parseCriticalButtonPayload("a:main:47056"), null);
  assert.equal(parseCriticalButtonPayload("A:main:" + "x".repeat(22)), null);
});
