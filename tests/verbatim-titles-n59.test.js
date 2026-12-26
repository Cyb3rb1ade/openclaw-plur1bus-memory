// Titles in Markdown replies must show every character: `20*30*40` is not 203040.

import { it } from "node:test";
import assert from "node:assert/strict";

import { inlineText } from "../lib/i18n.js";
import { renderCandidateChoice, renderCorrectResult, renderForgetResult } from "../lib/telegram-commands/memory-edit.js";
import { formatResults } from "../lib/telegram-commands/memory-query.js";

const TITLE = "Maße 20*30*40 und max_tokens";

it("inlineText leaves plain text alone and fences the rest on one line", () => {
  assert.equal(inlineText("Eva mag Tee."), "Eva mag Tee.");
  assert.equal(inlineText(TITLE), `\`${TITLE}\``);
  assert.equal(inlineText("a `b`\n*c*"), "`a 'b' *c*`");
  assert.equal(inlineText(undefined), "");
});

it("selection, result and memory list show the title verbatim", () => {
  const span = `\`${TITLE}\``;
  const card = { id: "m1", title: TITLE, source: "chat", date: "2026-12-23" };
  assert.ok(renderCandidateChoice([card], "forget", { lang: "de" }).text.includes(span));
  assert.ok(renderForgetResult({ ok: true, id: "m1" }, card, { lang: "de" }).includes(span));
  assert.ok(renderCorrectResult({ ok: true, id: "m1" }, card, { lang: "de" }).includes(span));
  assert.ok(formatResults([card], { mode: "topic", topic: "a_b_c" }, { lang: "de" }).includes(span));
});
