// N62-F-11: the Critical Push, its buttons and what follows them use the configured
// language, German without one. Cards sent before a change of language stay usable.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { buildCriticalButtonCardText, buildCriticalButtonMessages } from "../lib/critical-buttons.js";
import { buildCriticalReplyCommand } from "../lib/critical-reply-intent.js";
import { buildCriticalMessage } from "../lib/critical-review.js";
import { formatClassifierCronReply } from "../lib/internal-cron-reply.js";
import { commandErrorText, parseObsidianCommandSyntax } from "../lib/obsidian-mutation-policy.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DIM = 384;
// Fresh per run: the daily push limit is kept per agent below the home directory.
const freshAgent = () => `crit-${randomUUID().slice(0, 8)}`;
const OWNER = "1000000000000000001";
const GERMAN = /Erinnerung|Annehmen|Ablehnen|Quelle|Grund:|Referenz|Karte|hervorgehoben|Löschen|gelöscht|Bestätigen/;
const ENGLISH = /memory|Accept|Reject|Source|Reason|Reference|card could|highlighted|deleted|Confirm/;
const routing = {
  parseAgentSessionKey(value) { const m = /^agent:([^:]+):(.+)$/.exec(value); return m ? { agentId: m[1], rest: m[2] } : null; },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return value?.trim().toLowerCase() || undefined; },
  normalizeMessageChannel(value) { return value?.trim().toLowerCase() || undefined; },
};
const uuid = (n) => `d4563cc9-7611-4528-992a-075f8889a${String(n).padStart(3, "0")}`;

async function plugin(t, language, { cards = [], config = {} } = {}) {
  const baseDbPath = makeTempDir("n62-critical-lang-");
  const AGENT = freshAgent();
  const embed = LocalTransformersEmbeddingProvider.prototype.embedPassage;
  LocalTransformersEmbeddingProvider.prototype.embedPassage = async () => Array(DIM).fill(0.1);
  t.after(() => { LocalTransformersEmbeddingProvider.prototype.embedPassage = embed; });
  const mod = await import(`../index.js?critical-lang=${Date.now()}-${Math.random()}`);
  const db = new mod.MemoryDB(join(baseDbPath, AGENT), DIM);
  for (const card of cards) {
    await db.store({
      vector: Array(DIM).fill(0.1), category: "fact", createdAt: Date.now(), storedBy: AGENT, agentId: AGENT,
      origin: "dm", trustLevel: "untrusted", status: "active", sourceMessageRole: "user", ...card,
    });
    if (!card.type) await db.table.update({ where: `id = "${card.id}"`, values: { type: "" } });
  }
  await db.shutdown();

  const hooks = [], interactive = [], commands = [], sent = [];
  const api = {
    pluginConfig: {
      baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: DIM } },
      autoCapture: false, autoRecall: false, neo: { enabled: false }, obsidianBridge: { enabled: false },
      featureCronSetup: { auto: false }, gc: { enabled: false }, emotion: { t3: { enabled: false } },
      criticalPush: { enabled: true }, ...(language ? { language } : {}), ...config,
    },
    config: {
      workspaceDir: baseDbPath, commands: { ownerAllowFrom: [`discord:${OWNER}`] },
      bindings: [{ agentId: AGENT, match: { channel: "telegram", accountId: "bot-a" } }],
    },
    logger: { debug() {}, error() {}, info() {}, warn() {} },
    runtime: {
      llm: { async complete({ messages }) {
        if (JSON.stringify(messages).includes("UNREADABLE")) throw new Error("model failed");
        return { text: "person", provider: "test", model: "test", usage: {} };
      } },
      agent: { async resolveAgentWorkspaceDir() { return baseDbPath; }, session: { async patchSessionEntry(p) { return p.update({}); } } },
      channel: { outbound: { async loadAdapter() { return { async sendPayload(params) { sent.push(params); return { ok: true }; } }; } } },
    },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); }, registerTool() {}, registerService() {},
    on(name, fn) { hooks.push({ name, fn }); },
    registerInteractiveHandler(entry) { interactive.push(entry); },
  };
  mod.default.register(api, { importRouting: async () => routing });
  t.after(() => Promise.all(hooks.filter((hook) => hook.name === "gateway_stop").map((hook) => hook.fn({}, {}))));

  const command = (args, extra = {}) => commands.find((entry) => entry.name === "plur1bus").handler({
    args, agentId: AGENT, workspaceDir: baseDbPath, config: api.config, ...extra,
  });
  const dispatch = async (event, context) => {
    for (const { fn } of hooks.filter((hook) => hook.name === "before_dispatch")) {
      const out = await fn(event, context);
      if (out?.handled) return out;
    }
    return undefined;
  };
  return {
    agentId: AGENT, baseDbPath, sent, command, dispatch,
    /** Tap a button of a sent card; returns the texts the handler wrote. */
    async tap(data, messageText) {
      const payload = data.slice("plurc:".length);
      const texts = [];
      const write = async ({ text }) => { texts.push(text); };
      await interactive.find((entry) => entry.namespace === "plurc").handler({
        channel: "telegram", accountId: "bot-a", conversationId: "4242", senderId: "4242", isGroup: false,
        auth: { isAuthorizedSender: true },
        callback: { data, namespace: "plurc", payload, messageId: 7, chatId: "4242", messageText },
        respond: { editMessage: write, reply: write, clearButtons: async () => {} },
      });
      return texts;
    },
    /** Answer a quoted push in the private Telegram chat. */
    quote: (body, replyToBody) => dispatch(
      { body, replyToBody, isGroup: false, senderId: "4242", channel: "telegram", sessionKey: `agent:${AGENT}:main` },
      { channelId: "telegram", accountId: "bot-a", conversationId: "4242", senderId: "4242", sessionKey: `agent:${AGENT}:main` },
    ),
  };
}

for (const [language, own, other, decided, warning] of [
  [undefined, GERMAN, ENGLISH, /✅ 9a001 hervorgehoben$/, "⚠️ 1 weitere Karte konnte in diesem Lauf nicht verarbeitet werden."],
  ["de", GERMAN, ENGLISH, /✅ 9a001 hervorgehoben$/, "⚠️ 1 weitere Karte konnte in diesem Lauf nicht verarbeitet werden."],
  ["en", ENGLISH, GERMAN, /✅ 9a001 highlighted$/, "⚠️ 1 more card could not be processed in this run."],
]) {
  const cards = [{ id: uuid(1), text: "Alex Example" }, { id: uuid(2), text: "UNREADABLE" }];

  test(`language ${language ?? "not set"}: button card, buttons, warning and result line`, async (t) => {
    const { sent, command, tap } = await plugin(t, language, { cards });
    await command("internal classify-recent", {
      channel: "cron", resolveCronDelivery: async () => ({ channel: "telegram", to: "4242" }),
    });
    assert.equal(sent.length, 1);
    const { text, channelData } = sent[0].payload;
    const [buttons] = channelData.telegram.buttons;
    const shown = [text, ...buttons.map((button) => button.text)].join("\n");
    assert.match(shown, own);
    assert.doesNotMatch(shown, other);
    assert.ok(text.endsWith(warning), text);
    const [line] = await tap(buttons[0].callback_data, text);
    assert.match(line, decided);
  });

  test(`language ${language ?? "not set"}: text card with typed commands`, async (t) => {
    const { command } = await plugin(t, language, { cards, config: { criticalPush: { enabled: true, buttons: false } } });
    let shown = "";
    await command("internal classify-recent", {
      channel: "cron", deliverPrivate: async (text) => { shown = text; return { sent: true }; },
    });
    assert.match(shown, /\/plur1bus critical accept 9a001\./);
    assert.match(shown, own);
    assert.doesNotMatch(shown, other);
    assert.ok(shown.endsWith(warning), shown);
  });
}

test("a run without a card names the failed cards in both languages", () => {
  const result = { processed: 3, classified: 1, errors: 2, pushMessages: [] };
  assert.equal(formatClassifierCronReply(result).text, "⚠️ 2 Karten konnten in diesem Lauf nicht verarbeitet werden.");
  assert.equal(formatClassifierCronReply(result, { lang: "en" }).text, "⚠️ 2 cards could not be processed in this run.");
});

test("cards sent in the other language stay usable: buttons and quoted replies", async (t) => {
  const review = (n) => ({ id: uuid(n), shortRef: `9a00${n}`, type: "person", text: `Alex ${n}` });
  const buttonCard = (card, lang, agentId = "main") => {
    const [message] = buildCriticalButtonMessages(agentId, [{ ...card, buttonText: buildCriticalButtonCardText(card, { lang }) }], { lang });
    return { text: message.text, accept: message.buttons[0][0].callback_data, reject: message.buttons[0][1].callback_data };
  };
  // Heading and reference line as 7.29.3 sent them; a quoted card is recognized by these two.
  for (const text of [buttonCard(review(1), "de").text, buildCriticalMessage(review(1)).text]) {
    assert.ok(text.startsWith("🧠 PLUR1BUS hat eine Erinnerung als möglicherweise besonders wichtig erkannt.\n"));
    assert.match(text, /^Referenz: 9a001\./m);
  }
  for (const [configured, sentIn, accepted, rejected] of [
    ["en", "de", "✅ 9a001 highlighted", "❌ 9a002 normal memory"],
    ["de", "en", "✅ 9a001 hervorgehoben", "❌ 9a002 normale Erinnerung"],
  ]) {
    const cards = [1, 2, 3, 4, 5].map(review);
    const { tap, quote, agentId } = await plugin(t, configured, { cards: cards.map(({ shortRef, ...card }) => card) });
    const first = buttonCard(cards[0], sentIn, agentId);
    assert.deepEqual(await tap(first.accept, first.text), [`${first.text}\n\n${accepted}`]);
    const second = buttonCard(cards[1], sentIn, agentId);
    assert.deepEqual(await tap(second.reject, second.text), [`${second.text}\n\n${rejected}`]);

    // The answer to a quoted card follows the language of the reply.
    assert.match((await quote("bitte annehmen", buttonCard(cards[2], sentIn).text)).text, /wird nun besonders hervorgehoben/);
    const both = cards.slice(3).map((card) => buildCriticalMessage(card, { lang: sentIn }).text).join("\n\n");
    assert.equal(buildCriticalReplyCommand({ body: "reject all", replyToBody: both })?.refs.length, 2);
    assert.match((await quote("reject all", both)).text, /2 memory\(ies\) will not be especially highlighted/);
  }
});

for (const [language, expected] of [[undefined, /konnten nicht geladen werden/], ["en", /Could not load pending reviews/]]) {
  test(`language ${language ?? "not set"}: a tap that cannot be carried out answers in the language of the card`, async (t) => {
    const card = { id: uuid(1), shortRef: "9a001", type: "person", text: "Alex" };
    const { tap, agentId, baseDbPath } = await plugin(t, language, { cards: [{ id: card.id, type: card.type, text: card.text }] });
    const data = join(baseDbPath, agentId, "memories.lance", "data");
    for (const name of readdirSync(data)) rmSync(join(data, name));
    const [message] = buildCriticalButtonMessages(agentId, [{ ...card, buttonText: "Karte" }]);
    const texts = await tap(message.buttons[0][0].callback_data, "Karte");
    assert.equal(texts.length, 1);
    assert.match(texts[0], expected);
  });
}

for (const [language, light, discordOnly, ownerOnly] of [
  [undefined, /^🎙️ Sprachräume: \*\*Light\*\*/, /gilt nur für Discord/, /Nur der Besitzer/],
  ["en", /^🎙️ Voice rooms: \*\*Light\*\*/, /applies to Discord voice rooms only/, /Only the owner/],
]) {
  test(`language ${language ?? "not set"}: /modus`, async (t) => {
    const { dispatch, sent, agentId } = await plugin(t, language);
    const context = { channelId: "discord", accountId: "default", senderId: OWNER, conversationId: "channel:1", sessionKey: `agent:${agentId}:discord:channel:1` };
    await dispatch({ body: "/modus light" }, context);
    assert.match(sent[0].payload.text, light);
    assert.match((await dispatch({ body: "/modus status" }, { ...context, conversationId: "" })).text, light);
    assert.match((await dispatch({ body: "/modus" }, { ...context, channelId: "telegram" })).text, discordOnly);
    assert.match((await dispatch({ body: "/modus" }, { ...context, senderId: "42" })).text, ownerOnly);
  });
}

test("syntax errors of the Obsidian commands follow the reply language", async (t) => {
  const chat = (agentId) => ({ channel: "telegram", senderId: "4242", accountId: "bot-a", from: "telegram:4242", to: "telegram:4242",
    sessionKey: `agent:${agentId}:main`, getCurrentConversationBinding: () => null, isAuthorizedSender: true,
    message: { from: { id: "4242" }, chat: { id: "4242", type: "private" } } });
  const config = { obsidianBridge: { enabled: true } };
  const german = await plugin(t, "de", { config });
  const unset = await plugin(t, undefined, { config });
  assert.equal((await german.command("obsidian doctor --wat", chat(german.agentId))).text, "Unbekannte Option --wat");
  const english = await plugin(t, "en", { config });
  assert.equal((await english.command("obsidian doctor --wat", chat(english.agentId))).text, "Unknown flag --wat");
  // N63-H-6: without a language the Obsidian commands answer in German, this refusal included.
  assert.equal((await unset.command("obsidian doctor --wat", chat(unset.agentId))).text, "Unbekannte Option --wat");
  assert.match((await unset.command("obsidian help", chat(unset.agentId))).text, /Befehle|Verwendung|Ablauf/);
  // Found later, against the identity of the chat.
  const foreign = "obsidian doctor --agent somebody-else";
  assert.match((await german.command(foreign, chat(german.agentId))).text, /Agent und Workspace im Befehl müssen zu diesem Chat gehören/);

  for (const tokens of [["doctor", "--apply", "--apply"], ["doctor", "--agent"], ["rotate", "--dry-run", "--apply"],
    ["review", "show", "--items", "a"], ["rotate", "--delete"]]) {
    assert.throws(() => parseObsidianCommandSyntax(tokens), (error) => {
      assert.equal(commandErrorText(error, { lang: "en" }), error.message);
      assert.notEqual(commandErrorText(error, { lang: "de" }), error.message);
      return true;
    }, tokens.join(" "));
  }
  assert.equal(commandErrorText(new Error("other"), { lang: "de" }), "other");
});
