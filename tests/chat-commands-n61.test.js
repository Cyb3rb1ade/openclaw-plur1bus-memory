import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { AgentDbPool } from "../engine/store/agent-db-pool.js";
import { computeCutoff } from "../lib/db-adapter.js";
import { EMOTION_DIMENSIONS } from "../lib/emotion.js";
import { parseFilters } from "../lib/filter-parser.js";
import { t as translate } from "../lib/i18n.js";
import { dictionary } from "../lib/i18n-dictionary.js";
import { buildMemoryWorkspaceAliases, resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { runOverlayAuditCommand } from "../lib/overlay-commands.js";
import { parseCorrection } from "../lib/telegram-commands/memory-edit.js";
import { parseQuery } from "../lib/telegram-commands/memory-query.js";
import { listPendingProposals } from "../lib/telegram-commands/skill-commands.js";
import { runWikiCommand } from "../lib/wiki-command.js";
import { startPlugin } from "./helpers/post-turn-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const AGENT = "main";

/** Real store. `vector` decides what is close to what. */
async function openWiki(t, rows, vector) {
  const root = realpathSync(makeTempDir("wiki-n61-"));
  const dirs = { own: join(root, "ws"), other: join(root, "other") };
  for (const dir of [...Object.values(dirs), join(root, "mem", "store")]) mkdirSync(dir, { recursive: true });
  const workspaceAliases = buildMemoryWorkspaceAliases({ neo: { workspaces: [
    { workspaceKey: "own", agentId: AGENT, path: dirs.own }, { workspaceKey: "other", agentId: "other", path: dirs.other }] } });
  const pool = new AgentDbPool(join(root, "mem", "store"), 4, logger);
  t.after(async () => {
    await pool.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  const ctx = resolveMemoryRequestContext({ agentId: AGENT, workspaceDir: dirs.own, channel: "telegram",
    accountId: "default", userId: "1", chatId: "1", chatKind: "private" }, { workspaceAliases });
  await pool.withDb(AGENT, async (db) => {
    await db.init();
    const row = ({ term, text, workspace = "own" }, index) => ({ id: randomUUID(), text: `${term}: ${text}`, summary: `[Wiki] ${term}`,
      vector: vector(term), agentId: AGENT, storedBy: AGENT, scope: "workspace", workspaceId: `workspace:v1:${workspace}`, workspaceKey: `workspace:v1:${workspace}`,
      category: "knowledge", createdAt: 1000 + index, status: "active", memoryKind: "wiki", importance: 0.9 });
    // The first row brings all columns, the others follow in one write.
    await db.store(row(rows[0], 0));
    const [stored] = await db.table.query().toArray();
    await db.table.add(rows.slice(1).map((entry, index) => ({ ...stored, ...row(entry, index + 1) })));
  });
  const calls = { embed: 0, aliasReads: 0 };
  const embedQuery = async (text) => { calls.embed++; return vector(text); };
  const counted = { ...ctx, get workspaceAliases() { calls.aliasReads++; return ctx.workspaceAliases; } };
  const run = async (args, extra = {}) => (await runWikiCommand({ args, lang: "de" }, { pool, cfg: {}, api: { logger },
    embeddings: { embed: embedQuery, embedQuery }, archiveDir: join(root, "archive"), ctx: counted, workspaceDir: dirs.own, ...extra })).text;
  const terms = () => pool.withDb(AGENT, async (db) => (await db.table.query().toArray()).map((entry) => entry.summary).toSorted());
  return { run, calls, terms };
}

describe("N61-F-1 /wiki shows the closest entries, not the oldest ones", () => {
  const rooms = Array.from({ length: 12 }, (_, i) => ({ term: `Raum ${i}`, text: "Fenster, Steckdosen, Heizung vorhanden" }));
  const heating = [{ term: "Heizung Wartung", text: "im Oktober, Firma Meier" }, { term: "Heizung Notdienst", text: "0800 123" }];
  const near = (value) => /^heizung/i.test(value) ? [1, 0, 0, 0] : /^Raum 7/.test(value) ? [0.6, 0.8, 0, 0] : [0, 0, 1, 0];

  it("names in front, then by similarity, with one embedding and a hint about the rest", async (t) => {
    const wiki = await openWiki(t, [...rooms, ...heating], near);
    const lines = (await wiki.run("Heizung")).split("\n");
    assert.deepEqual(lines.filter((line) => line.startsWith("• ")).map((line) => line.split(":")[0]).slice(0, 2).toSorted(),
      ["• Heizung Notdienst", "• Heizung Wartung"]);
    assert.match(lines.find((line) => /^• Raum/.test(line)), /^• Raum 7:/);
    assert.equal(lines.at(-1), "Es passen noch weitere Einträge. Genauer geht es mit dem Namen des Eintrags.");
    assert.equal(wiki.calls.embed, 1);
    let prompt = "";
    await wiki.run("Heizung", { llmCfg: { model: "x" }, callLlm: async (messages) => { prompt = JSON.stringify(messages); return "ok"; } });
    assert.match(prompt, /Heizung Wartung/);
    assert.match(prompt, /Heizung Notdienst/);
    // An exact name wins against a closer vector, and a single hit needs no hint.
    assert.match(await wiki.run("Raum 3"), /\n\n• Raum 3: /);
    assert.doesNotMatch(await wiki.run("Heizung Notdienst"), /weitere Einträge/);
  });

  it("orders the entries whose term is part of a question", async (t) => {
    const wiki = await openWiki(t, ["Firma", "Nummer", "Oktober", "Meier", "Heizung"].map((term) => ({ term, text: "x" })), near);
    assert.match(await wiki.run("Heizung Firma Nummer Oktober Meier?"), /\n\n• Heizung: x\n/);
  });
});

describe("N61-F-3 /wiki checks access only for entries it may show", () => {
  it("does not check every entry, and never shows or counts a hidden one", async (t) => {
    const hidden = Array.from({ length: 5 }, (_, i) => ({ term: `Tresor ${i}`, text: "geheim", workspace: "other" }));
    const rows = Array.from({ length: 300 }, (_, i) => ({ term: `Raum ${i}`, text: "leer" }));
    const wiki = await openWiki(t, [...rows, { term: "Tresor", text: "Keller" }, ...hidden, { term: "Tresor", text: "fremd", workspace: "other" }],
      () => [1, 0, 0, 0]);
    const answer = await wiki.run("Tresor");
    assert.ok(wiki.calls.aliasReads < 60, `${wiki.calls.aliasReads} reads of the alias snapshot`);
    assert.match(answer, /• Tresor: Keller$/);
    assert.doesNotMatch(answer, /geheim|fremd|weitere Einträge/);
    // The hidden namesake neither blocks the deletion nor appears in the question.
    assert.match(await wiki.run("delete Tresor"), /gelöscht \(archiviert\): Tresor$/);
    assert.equal((await wiki.terms()).filter((term) => term === "[Wiki] Tresor").length, 1);
    assert.doesNotMatch(await wiki.run("delete Tresor 3"), /geheim|Tresor \d:/);
  });
});

describe("N61-F-4 a chat command without its workspace directory", () => {
  it("answers without the path, a cron run still fails, and capture says once that it pauses", async (t) => {
    const root = realpathSync(makeTempDir("ws-gone-"));
    const present = join(root, "present");
    const gone = join(root, "gone");
    mkdirSync(present);
    mkdirSync(gone);
    const { api, agentId } = await startPlugin(t, {}, { config: { neo: { enabled: true, workspaces: [{ workspaceKey: "shed", path: gone }] } } });
    renameSync(gone, `${gone}.away`);
    const memory = api._commands.find((command) => command.name === "memory").handler;
    const ctx = { args: "heute", agentId, workspaceDir: present, config: { workspaceDir: present }, lang: "de", senderId: "7", channel: "telegram",
      accountId: "default", sessionKey: `agent:${agentId}:telegram:default:direct:7`, from: "telegram:7", to: "telegram:7" };
    const { text } = await memory(ctx);
    assert.equal(text, translate("plur1bus.workspace_unavailable", { lang: "de" }));
    assert.doesNotMatch(text, /gone|present/);
    const plur1bus = api._commands.find((command) => command.name === "plur1bus").handler;
    assert.equal((await plur1bus({ ...ctx, args: "memory explain x" })).text, text);
    await assert.rejects(plur1bus({ args: "internal post-turn-refine", agentId, channel: "cron", origin: "cron", source: "cron",
      sessionKey: `agent:${agentId}:cron:plur1bus-post-turn-refine`, config: {}, workspaceDir: present }),
      (error) => error.code === "workspace_unavailable" && !error.message.includes(root));

    const pauses = () => JSON.stringify(api._logs).split("turns are neither captured nor recalled").length - 1;
    const turn = () => api._emit("agent_end", { success: true, messages: [{ role: "user", content: "Ich trinke Kaffee." }, { role: "assistant", content: "Gut." }] },
      { ...ctx, sessionId: "s1" });
    await turn();
    await turn();
    assert.equal(pauses(), 1);
    renameSync(`${gone}.away`, gone);
    await turn();
    assert.equal(pauses(), 1);
    assert.doesNotMatch((await memory(ctx)).text, /Workspace-Ordner/);
  });
});

describe("N61-F-5 every example of the help is understood", () => {
  const now = Date.UTC(2026, 11, 24, 12);
  const examples = (lang) => dictionary["memory.help_examples"][lang].default.split("\n")
    .filter((line) => line.startsWith("• /memory ")).map((line) => line.slice("• /memory ".length));
  const expected = {
    de: ["today", "this_week", "month:Mai", "Eva", "Riva", ["Eva", { category: "person" }], ["Bug", { source: "github" }], ["Projekt", { minimportance: 0.7 }],
      ["Meeting", { from: "2026-01-01", to: "2026-03-31" }], ["Erfolg", { emotion: "joy" }]],
    en: ["today", "this_week", "month:May", "Eva", "Riva", ["Eva", { category: "person" }], ["Bug", { source: "github" }], ["Project", { minimportance: 0.7 }],
      ["Meeting", { from: "2026-01-01", to: "2026-03-31" }], ["Success", { emotion: "joy" }]],
  };

  for (const lang of ["de", "en"]) {
    it(`in ${lang}`, () => {
      const list = examples(lang);
      assert.equal(list.length, expected[lang].length);
      list.forEach((example, index) => {
        const want = expected[lang][index];
        const query = parseQuery(example, lang);
        if (index < 3) {
          assert.equal(query.mode, "time", example);
          assert.equal(query.range, want, example);
          const { from, to } = computeCutoff(query.range, now, "UTC");
          assert.ok(from > 0 && from < to && to <= now, `${example}: ${from}–${to}`);
          return;
        }
        const [name, filters] = Array.isArray(want) ? want : [want];
        assert.equal(query.mode, "topic", example);
        assert.equal(query.topic, name, example);
        for (const [key, value] of Object.entries(filters ?? {})) assert.equal(query.filters[key], value, example);
      });
    });
  }

  it("all month names in both languages, but not as a word of a sentence", () => {
    const names = { de: "de-DE", en: "en-GB" };
    for (const [lang, locale] of Object.entries(names)) {
      for (let month = 0; month < 12; month++) {
        const name = new Date(Date.UTC(2026, month, 15)).toLocaleString(locale, { month: "long", timeZone: "UTC" });
        const query = parseQuery(name, lang);
        assert.equal(query.mode, "time", name);
        assert.equal(new Date(computeCutoff(query.range, now, "UTC").from).toISOString().slice(0, 7), `2026-${String(month + 1).padStart(2, "0")}`);
      }
    }
    for (const sentence of ["may I park here", "march through the mud", "what may help"]) {
      const query = parseQuery(sentence, "en");
      assert.equal(query.mode, "topic");
      assert.equal(query.topic, sentence);
    }
    assert.equal(parseQuery("this month", "en").range, "this_month");
    assert.equal(parseQuery("do you remember Eva", "en").topic, "Eva");
  });

  it("the German name of every stored emotion", () => {
    const german = ["Freude", "Vertrauen", "Erwartung", "Traurigkeit", "Ekel", "Ärger", "Angst", "Überraschung"];
    const found = german.map((name) => parseFilters(`Erfolg gefühl:${name}`).filters.emotion);
    assert.deepEqual(found.toSorted(), [...EMOTION_DIMENSIONS].toSorted());
    assert.equal(parseFilters("Erfolg gefühl:constructor").filters.emotion, "constructor");
  });
});

describe("N61-F-2/F-6 the shown correction syntax works", () => {
  it("in the usage, the error and the command overview of both languages", () => {
    for (const lang of ["de", "en"]) {
      for (const key of ["plur1bus.correct_usage", "plur1bus.correct_no_separator", "plur1bus.help_quick"]) {
        const text = translate(key, { lang });
        const syntax = /\/correct (<[^>]+> \S+ <[^>]+>)/.exec(text);
        assert.ok(syntax, `${lang} ${key}`);
        const filled = syntax[1].replace(/<[^>]+>/, "Eva mag Kaffee").replace(/<[^>]+>/, "Eva mag Tee");
        assert.deepEqual(parseCorrection(filled), { old: "Eva mag Kaffee", new: "Eva mag Tee" }, `${lang} ${key}: ${syntax[1]}`);
      }
    }
  });
});

describe("N61-F-7 the proposal list counts sources", () => {
  it("shows independent sources, and memories for proposals without that number", (t) => {
    const dir = makeTempDir("proposals-n61-");
    mkdirSync(join(dir, ".adaptive-learning"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const proposal = (id, evidence) => JSON.stringify({ id, skillName: id, skillTitle: id, description: "x", status: "pending_review", createdAt: 1,
      evidence: { llmConfidence: 0.9, score: 0.4321, ...evidence } });
    writeFileSync(join(dir, ".adaptive-learning", "skill-proposals.jsonl"), `${[
      proposal("a", { independentOriginCount: 3, memoryIds: ["1", "2", "3", "4", "5"] }), proposal("b", { memoryIds: ["1", "2"] }), proposal("c", {})].join("\n")}\n`);
    const de = listPendingProposals(dir, { lang: "de" });
    const en = listPendingProposals(dir, { lang: "en" });
    assert.doesNotMatch(de + en, /0\.4321/);
    assert.match(de, /Unabhängige Belege: 3\b/);
    assert.match(en, /Independent sources: 3\b/);
    assert.match(de, /: 2\b/);
    assert.match(en, /: \?/);
  });
});

describe("N61-H-5 record and overlay commands answer in the language of the chat", () => {
  it("overlay commands", async () => {
    const run = async (subCommand, locale, rest = {}) => (await runOverlayAuditCommand({ subCommand, workspaceDir: makeTempDir("ovl-n61-"), access: {}, locale, ...rest })).text;
    const de = { lang: "de" };
    assert.equal(await run("overlay", de), "Verwendung: /plur1bus memory overlay <id>");
    assert.equal(await run("overlay", undefined), "Usage: /plur1bus memory overlay <id>");
    assert.equal(await run("overlay", de, { id: "a*b*c" }), "Ungültige Overlay-ID: `a*b*c`");
    assert.match(await run("overlay", de, { id: randomUUID() }), /^Kein Overlay gefunden/);
    assert.match(await run("contradictions", de), /^Es ist kein Modell/);
    assert.match(await run("doctor", de), /^Der Memory-Doctor ist ausgeschaltet/);
  });

  it("record, behavior and migration commands", async (t) => {
    const { api, agentId, baseDbPath } = await startPlugin(t);
    const handler = api._commands.find((command) => command.name === "plur1bus").handler;
    const run = async (args, lang) => (await handler({ args, agentId, workspaceDir: baseDbPath, config: {}, lang, senderId: "7", channel: "telegram",
      accountId: "default", sessionKey: `agent:${agentId}:main`, from: "telegram:7", to: "telegram:7", message: { from: { id: "7" }, chat: { id: "7", type: "private" } } })).text;
    for (const [args, de, en] of [
      ["memory explain", "Verwendung: /plur1bus memory explain <id>", "Usage: /plur1bus memory explain <id>"],
      ["memory explain x1", "Kein Neo-Eintrag von PLUR1BUS gefunden für x1", "No PLUR1BUS neo record found for x1"],
      ["recall why x1", "Kein Neo-Eintrag von PLUR1BUS gefunden für x1", "No PLUR1BUS neo record found for x1"],
      ["recall why", "Verwendung: /plur1bus recall why <id>", "Usage: /plur1bus recall why <id>"],
      ["origin trace", "Verwendung: /plur1bus origin trace <id>", "Usage: /plur1bus origin trace <id>"],
      ["behavior explain", "Verwendung: /plur1bus behavior explain <id>", "Usage: /plur1bus behavior explain <id>"],
      ["behavior promote x1", "Keine Verhaltenskarte gefunden für x1", "No BehaviorCard found for x1"],
      ["neo workspaces migrate -dry", dictionary["neo.migration_unknown_option"].de.default,
        "Unknown migration option; nothing was changed. Usage: /plur1bus neo workspaces migrate [--dry-run] [--verbose] [--backup-dir <dir>]"],
    ]) {
      assert.equal(await run(args, "de"), de);
      assert.equal(await run(args, "en"), en);
    }
  });
});
