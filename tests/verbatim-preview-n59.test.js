/**
 * N59-G-2: a reviewer sees exactly the text that a confirmation stores.
 * Chat clients render Markdown, so `20*30*40` used to arrive as 203040.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildReminderQuestionPayload } from "../adapter/openclaw/register-reminder-questions.js";
import { sendReminderTelegram } from "../adapter/openclaw/register-reminder-delivery.js";
import { createReviewButtons } from "../engine/commands/review-buttons.js";
import { quoteReviewText, reviewPages } from "../engine/tools/model-review.js";
import { deliverCriticalButtonPush } from "../lib/critical-button-delivery.js";
import { buildCriticalButtonCardText } from "../lib/critical-buttons.js";
import { buildCriticalMessage } from "../lib/critical-review.js";
import { codeBlock } from "../lib/i18n.js";
import { showProposal } from "../lib/telegram-commands/skill-commands.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const TRICKY = "Maß 20*30*40, __init__ in C:\\neu, ~~alt~~ ||1234|| A&B <5 &lt;b&gt;";
// Telegram's HTML mode shows the decoded entities and nothing else changes.
const shown = html => {
  assert.doesNotMatch(html, /[<>]|&(?!#\d+;)/);
  return html.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
};

function adapter() {
  const sent = [];
  return { sent, loadAdapter: async () => ({ sendPayload: async args => { sent.push(args); return { messageId: "1" }; } }) };
}

function assertVerbatim(message, text) {
  assert.deepEqual(message.formatting, { parseMode: "HTML" });
  assert.equal(message.payload.text, message.text);
  assert.ok(shown(message.text).includes(text), message.text);
}

test("critical cards show every character of the memory", async () => {
  const id = "a4563cc9-7611-4528-992a-075f8889a018";
  const card = { id, shortRef: "9a018", type: "person", text: TRICKY };
  const { sent, loadAdapter } = adapter();
  const result = await deliverCriticalButtonPush({
    agentId: "main", config: {}, delivery: { channel: "telegram", to: "42", accountId: "default" }, loadAdapter,
    result: { pushMessages: [{ id, shortRef: "9a018", text: "Text", buttonText: buildCriticalButtonCardText(card) }] },
  });
  assert.equal(result.sent, 1);
  assertVerbatim(sent[0], `„${TRICKY}“`);
  assert.equal(sent[0].payload.channelData.telegram.buttons[0].length, 2);
  // The text variant is Markdown for any channel.
  assert.ok(buildCriticalMessage(card).text.includes(`„\`${TRICKY}\`“`));
  assert.ok(buildCriticalMessage({ ...card, text: "Eva zieht um." }).text.includes("„Eva zieht um.“"));
});

test("reminders and their questions reach Telegram verbatim", async () => {
  const { sent, loadAdapter } = adapter();
  const payload = buildReminderQuestionPayload({
    id: "a4563cc9-7611-4528-992a-075f8889a018", storedBy: "main", text: TRICKY, remindAt: 0,
  }, { lang: "de", timeZone: "UTC" });
  await sendReminderTelegram({ config: {}, target: { to: "42", accountId: "default" }, payload, loadAdapter });
  assertVerbatim(sent[0], `„${TRICKY}“`);
  assert.equal(sent[0].to, "42");
  assert.deepEqual(sent[0].payload.channelData, payload.channelData);
});

for (const channel of ["telegram", "discord"]) test(`review pages stay verbatim on ${channel}`, async () => {
  const sent = [];
  const memoryCtx = {
    agentId: "main", channel, chatKind: "private", accountId: "default", userId: "42", chatId: "42",
    userPrincipal: "u", conversationPrincipal: "c", workspaceIdentity: "w", workspaceDir: "/w", sessionKey: "s",
  };
  const route = { memoryCtx, send: async payload => { sent.push(payload); return { messageId: "1" }; } };
  const page = `forget · 1/1\n${quoteReviewText(TRICKY)}`;
  const buttons = createReviewButtons({
    cfg: { language: "de", security: { allowedUserIds: ["42"] } }, baseDbPath: makeTempDir("verbatim-"),
    host: { logger: { warn: assert.fail }, capabilities: { reviewTransport: { owner: async () => route, active: () => route } } },
    workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    modelReview: { run: async () => ({ text: page, reviewPage: { id: "p", expiresAt: Date.now() + 60_000, next: null, nonce: "n" } }) },
  });
  assert.equal(await buttons.pushModel(memoryCtx, "p"), true);
  assert.equal(sent.length, 1);
  if (channel === "telegram") {
    assert.equal(sent[0].verbatim, true);
    assert.ok(sent[0].text.startsWith(page));
  } else {
    assert.ok(sent[0].text.startsWith("```\n" + page + "\n```\n"), sent[0].text);
  }
});

test("card pages respect the limit after masking and keep their former boundaries", () => {
  const plain = "a😀b".repeat(1000);
  assert.deepEqual(reviewPages(plain), plain.match(/[\s\S]{1,1400}/gu));
  assert.deepEqual(reviewPages(""), []);
  const pages = reviewPages("&".repeat(3000));
  assert.equal(pages.join(""), "&".repeat(3000));
  assert.ok(pages.every(page => page.replaceAll("&", "&#38;").length <= 1400));
});

test("a code block outlasts the backticks inside it", () => {
  assert.equal(codeBlock("20*30"), "```\n20*30\n```");
  assert.equal(codeBlock("a\n```\nb"), "````\na\n```\nb\n````");
});

test("skills show keeps description, instructions and examples verbatim", () => {
  const dir = makeTempDir("verbatim-skill-");
  const ledger = join(dir, ".adaptive-learning");
  mkdirSync(ledger);
  const proposal = { skillTitle: "Demo", status: "pending_review", description: TRICKY, instructions: "1. " + TRICKY + "\n```\nx\n```", examples: [TRICKY] };
  writeFileSync(join(ledger, "skill-proposals.jsonl"), [{ id: "p-1", ...proposal }, { id: "p-2", skillTitle: "Empty", status: "pending_review" }].map(line => JSON.stringify(line) + "\n").join(""));
  const { text } = showProposal(dir, "p-1");
  for (const part of [codeBlock(TRICKY), codeBlock(proposal.instructions), codeBlock("- " + TRICKY)]) assert.ok(text.includes("\n" + part), part);
  assert.doesNotMatch(showProposal(dir, "p-2").text, /```/);
});
