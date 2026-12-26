/**
 * N60-G-1 and N60-G-2: review replies show stored text as it was written, and
 * an address on an approval card stays readable while commands stay inert.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { quoteReviewText } from "../engine/tools/model-review.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { eveningReviewSummary, handleObsidianBridgeCommand, reviewBundleSummary } from "../lib/obsidian-control-room.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const item = (id, type, target, text) => ({
  id, type, target, status: "pending", risk: "low", action: "x", reason: "Grund", evidence: [],
  adversarialReview: { status: "ok" }, applyPreview: { payload: { text } },
});
const bundle = { bundleId: "rb-1", status: "pending_user_review", createdAt: "2026-12-23T07:00:00.000Z" };
const locale = { lang: "de", timeZone: "UTC" };

test("N60-G-1 details show targets, tasks and titles verbatim", () => {
  const record = { bundle, hygieneItems: [], items: [
    item("item-1", "task_suggestion", "notes/__Plan__.md", "Platte 20*30*40 cm, Schalter __init__ prüfen"),
    { ...item("item-2", "note_import_candidate", "", "Maß 20*30*40 und ||x||: Text"), target: "" },
  ] };
  const text = reviewBundleSummary({ record, explicitBundle: true }, "PLUR1BUS ReviewBundle", locale);
  assert.ok(text.includes("`notes/__Plan__.md`"), text);
  assert.ok(text.includes("`Platte 20*30*40 cm, Schalter __init__ prüfen`"), text);
  assert.ok(text.includes("`Maß 20*30*40 und ||x||`"), text);
});

test("N60-G-1 card titles keep the characters inside a title", () => {
  const titles = ["Maß 20*30*40: Text", "**Bestellung**: Text", "# Plan: Text", "#Budget und **A** oder **B**: Text", "Raum <3>: Text"];
  const text = titles.map(title => reviewBundleSummary({
    bundle, items: [item("item-1", "note_import_candidate", "notes/a.md", title)], morningReview: true,
  }, "PLUR1BUS Morning Review", locale)).join("\n");
  for (const line of ["• `Maß 20*30*40`", "• Bestellung", "• Plan", "• `#Budget und **A** oder **B**`", "• `Raum <3>`"]) {
    assert.ok(text.split("\n").includes(line), `${line}\n${text}`);
  }
});

test("N60-G-1 a shortened text keeps a closed code span and whole characters", () => {
  const text = reviewBundleSummary({ record: { bundle, hygieneItems: [], items: [
    item("item-1", "task_suggestion", "notes/a.md", "*" + "x".repeat(115) + "😀 und noch viel mehr Text"),
  ] }, explicitBundle: true }, "PLUR1BUS ReviewBundle", locale);
  assert.match(text, /`\*x{115}\.\.\.`/);
  assert.equal(text.isWellFormed(), true);
});

test("N60-G-1 reasons quoted from a note are verbatim, our own texts stay plain", () => {
  const warning = reason => ({ ...item("item-1", "note_import_candidate", "a.md", "Titel: x"), adversarialReview: { status: "warning", reason } });
  const summary = reason => reviewBundleSummary({ bundle, items: [warning(reason)] }, "PLUR1BUS Morning Review", locale);
  assert.ok(summary("Ziel notes/__Plan__.md fehlt").includes("`Ziel notes/__Plan__.md fehlt`"));
  const own = summary("Direct KNOWLEDGE.md overwrite attempt.");
  assert.doesNotMatch(own, /`/);
  const evening = eveningReviewSummary({
    ok: true, createdAt: bundle.createdAt, status: {}, backlog: [],
    blockedOrWarningItems: [{ severity: "warning", kind: "maintenance", message: "Ziel notes/__Plan__.md fehlt" }],
    maintenance: { findings: [{ severity: "warning", message: "Ziel notes/__Plan__.md fehlt" }] },
  }, locale);
  assert.ok(evening.includes("`Ziel notes/__Plan__.md fehlt`"), evening);
});

test("N60-G-1 explain task names the note verbatim", async () => {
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
  await run(["morning-review"], { proposals: [
    { type: "task_suggestion", risk: "low", reason: "Schalter __init__ prüfen", target: "notes/__Plan__.md", text: "Schalter __init__ prüfen" },
  ] });
  const shown = (await run(["review", "show"])).text;
  assert.ok(shown.includes("`notes/__Plan__.md`"), shown);
  const [, bundleId, itemId] = /review approve (rb-\S+) --items (\S+)/.exec(shown);
  const detail = (await run(["review", "explain", bundleId, "task", itemId])).text;
  assert.ok(detail.includes("`notes/__Plan__.md`"), detail);
});

test("N60-G-2 addresses stay readable, commands and hidden characters do not", () => {
  for (const text of ["https://a.de/b?x=1", "1/2 Liter", "und/oder", "24/7", "C/C++"]) {
    assert.equal(quoteReviewText(text), JSON.stringify(text));
  }
  // Telegram links a command after anything but a letter, digit, "_", "/", "<" or ">".
  const linked = /(?<![\p{L}\p{Nd}_/<>])\/[A-Za-z0-9_]/u;
  for (const before of ["", " ", "\n", "\t", "(", ".", ":", "\"", "\\", "😀", "́", "​", "⁠", "­"]) {
    const quoted = quoteReviewText(`${before}/plur1bus x`);
    assert.doesNotMatch(quoted.slice(1, -1), linked, quoted);
    assert.ok(quoted.includes("\\u002fplur1bus"), quoted);
    assert.equal(JSON.parse(quoted), `${before}/plur1bus x`);
  }
  assert.equal(quoteReviewText("[a] <b> `c`"), '"\\u005ba\\u005d \\u003cb\\u003e \\u0060c\\u0060"');
  for (const hidden of ["​", "‮", "⁦", " ", "؜", "⁠", "­", "﻿", "\u{e0041}"]) {
    assert.match(quoteReviewText(`a${hidden}b`), /^"a(?:\\u[0-9a-f]{4})+b"$/);
  }
  assert.equal(quoteReviewText("❤️"), '"❤️"');
});
