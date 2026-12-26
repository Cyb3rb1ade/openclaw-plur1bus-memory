/**
 * N61-G-1: emoji made of several characters stay whole on review cards and
 * across their pages, while every other invisible character stays visible.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { quoteReviewText, reviewPages } from "../engine/tools/model-review.js";
import { handleObsidianBridgeCommand } from "../lib/obsidian-control-room.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { replaceOutsideEmoji, splitTextPages } from "../lib/text-utils.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ZWJ = "\u200d";
const flag = letters => "\u{1f3f4}" + [...letters].map(letter => String.fromCodePoint(0xe0000 + letter.codePointAt(0))).join("") + "\u{e007f}";
const EMOJI = {
  profession: "\u{1f469}\u200d\u{1f4bb}",
  skinTone: "\u{1f469}\u{1f3fd}\u200d\u{1f4bb}",
  shrug: "\u{1f937}\u200d\u2640\ufe0f",
  shrugShort: "\u{1f937}\u200d\u2640",
  burningHeart: "\u2764\ufe0f\u200d\u{1f525}",
  burningHeartShort: "\u2764\u200d\u{1f525}",
  family: "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}",
  kiss: "\u{1f469}\u{1f3fd}\u200d\u2764\ufe0f\u200d\u{1f48b}\u200d\u{1f468}\u{1f3ff}",
  rainbowFlag: "\u{1f3f3}\ufe0f\u200d\u{1f308}",
  pirateFlag: "\u{1f3f4}\u200d\u2620\ufe0f",
  eyeInBubble: "\u{1f441}\ufe0f\u200d\u{1f5e8}\ufe0f",
  england: flag("gbeng"),
  scotland: flag("gbsct"),
  wales: flag("gbwls"),
};

test("listed emoji sequences stay whole in a review quote", () => {
  for (const [name, emoji] of Object.entries(EMOJI)) {
    assert.equal(quoteReviewText(`a ${emoji}${emoji} b`), `"a ${emoji}${emoji} b"`, name);
  }
});

test("joiners and tags outside of listed emoji stay visible", () => {
  const hidden = [
    `a${ZWJ}b`, `${ZWJ}\u{1f4bb}`, `\u{1f469}${ZWJ}`, `\u{1f469}${ZWJ}${ZWJ}\u{1f4bb}`,
    `\u{1f600}${ZWJ}\u{1f600}`, `${EMOJI.family}${ZWJ}\u{1f600}`, `${EMOJI.profession}${ZWJ}`,
    flag("text"), flag("gbsct").slice(0, -2), `${flag("gbsct")}\u{e0041}`, `\u{1f600}${flag("gbsct").slice(2)}`,
    `\u{1f469}\u200b\u{1f4bb}`, `\u{1f469}\u2060${ZWJ}\u{1f4bb}`,
  ];
  for (const text of hidden) {
    const quoted = quoteReviewText(text);
    assert.doesNotMatch(quoted.replaceAll(EMOJI.profession, ""), /(?![\ufe00-\ufe0f])\p{Default_Ignorable_Code_Point}/u, quoted);
    assert.equal(JSON.parse(quoted), text);
  }
  assert.equal(quoteReviewText(`${EMOJI.profession}a${ZWJ}b`), `"${EMOJI.profession}a\\u200db"`);
});

test("marks next to an emoji stay masked", () => {
  const { profession } = EMOJI;
  assert.equal(quoteReviewText(`${profession}/forget <b>[x]\`${profession}`),
    `"${profession}\\u002fforget \\u003cb\\u003e\\u005bx\\u005d\\u0060${profession}"`);
});

test("a replacement outside of emoji sees the text around a match", () => {
  assert.equal(replaceOutsideEmoji(`${EMOJI.family} a${ZWJ}b ${flag("text")}`, /\u200d|[\u{e0020}-\u{e007f}]/gu, () => "."),
    `${EMOJI.family} a.b \u{1f3f4}.....`);
});

test("pages never cut a visible character in two", () => {
  const visible = [...Object.values(EMOJI), "\u{1f1e9}\u{1f1ea}", "1\ufe0f\u20e3", "\u{1f44d}\u{1f3fd}", "\u2764\ufe0f", "e\u0301"];
  for (const char of visible) {
    for (let before = 1400 - [...char].length; before <= 1400; before++) {
      const text = "x".repeat(before) + char + "y";
      const pages = reviewPages(text);
      assert.equal(pages.join(""), text);
      assert.ok(pages.every(page => [...page].length <= 1400));
      assert.equal(pages.filter(page => page.includes(char)).length, 1, `${char} after ${before}`);
    }
  }
  // A single character longer than a page must not make the page too long.
  const long = "e" + "\u0301".repeat(3000);
  const pages = splitTextPages(long, 1400);
  assert.equal(pages.join(""), long);
  assert.ok(pages.length === 3 && pages.every(page => [...page].length <= 1400));
});

test("a long task keeps its emoji whole across the pages", async () => {
  const baseDbPath = makeTempDir("text-db-");
  const memoryCtx = resolveMemoryRequestContext({
    agentId: "reviewer", channel: "telegram", accountId: "default", sessionKey: "agent:reviewer:telegram:default:direct:42",
    userId: "42", chatId: "42", chatKind: "private", workspaceDir: baseDbPath, conversationPrincipal: "proved",
  });
  const config = { vaultPath: makeTempDir("text-vault-"), mode: "apply", allowWrite: true, autoApplyLowRisk: false };
  const run = (tokens, extra) => handleObsidianBridgeCommand(tokens, {
    config, baseDbPath, vaultConfirmed: true, memoryCtx, pluginConfig: { language: "de", obsidianBridge: config },
    workspaceDir: baseDbPath, commandCtx: { lang: "de" }, ...extra,
  });
  const text = "x".repeat(1399) + EMOJI.profession + " Ende";
  await run(["morning-review"], { proposals: [{ type: "task_suggestion", risk: "low", reason: "Aufgabe", target: "notes/a.md", text }] });
  const [, bundleId, itemId] = /review approve (rb-\S+) --items (\S+)/.exec((await run(["review", "show"])).text);
  const page = async number => (await run(["review", "explain", bundleId, "task", itemId, number])).text;
  assert.ok((await page("1")).includes("x\n```"), await page("1"));
  assert.ok((await page("2")).includes("```\n" + EMOJI.profession + " Ende\n```"), await page("2"));
});
