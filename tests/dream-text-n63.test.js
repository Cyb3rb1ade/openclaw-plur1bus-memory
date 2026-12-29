/**
 * tests/dream-text-n63.test.js — texts of dreams, episodes, overlays and voice.
 * N63-D-3: a length limit could leave half an emoji in a stored or shown text.
 * N63-D-4: the line fallback of the insights removed dates and minus signs.
 * N63-D-5: REM patterns without participants never matched last week's.
 * N63-D-6: a long insight cut off the end of the echo sentence.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { captureMessageItems } from "../engine/capture/capture-turn.js";
import { distillDreamEcho, formatDreamEchoContext } from "../lib/dream-echo.js";
import { extractKeyInsights } from "../lib/dreaming/light-dream.js";
import { analyzeTrends, writeRemDreamToVault } from "../lib/dreaming/rem-dream.js";
import { buildRefinePatch, parseEncodingResponse } from "../lib/encoding-llm.js";
import { applyEnrichment, createEpisode, extractEpisodesWithState, resolveParticipantNames } from "../lib/episodes.js";
import { OverlayGenerator } from "../lib/overlay-generator.js";
import { MARKER_BEGIN, MARKER_END, loadPersonaDirective } from "../lib/persona-voice.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ENRICH_TURN_CHARS = 600;

/** A text whose emoji lies across the limit. */
const across = (limit) => `${"x".repeat(limit - 1)}😀 and more text`;
const cutAt = (text, limit) => {
  assert.ok(text.isWellFormed(), "no half emoji");
  assert.equal(text, "x".repeat(limit - 1));
};

describe("N63-D-3: no half emoji at a length limit", () => {
  const turn = (id, role, content, minute) => ({ id, role, content, createdAt: new Date(Date.UTC(2026, 11, 23, 20, minute)).toISOString() });

  it("episode: turning point, open turns and participant name", async () => {
    const episode = createEpisode([turn("a", "user", "Hello there", 1), turn("b", "assistant", "Hello", 2)]);
    cutAt(applyEnrichment(episode, { turningPoint: across(300) }).turningPoint, 300);

    const turns = [turn("a", "user", across(ENRICH_TURN_CHARS), 1), turn("b", "assistant", across(ENRICH_TURN_CHARS), 2)];
    const { openEpisode } = await extractEpisodesWithState(turns, { sessionKey: "s" });
    assert.equal(openEpisode.turns.length, 2);
    for (const { content } of openEpisode.turns) cutAt(content, ENRICH_TURN_CHARS);

    const dir = makeTempDir("n63-name-");
    writeFileSync(join(dir, "USER.md"), `- **Name:** ${across(60)}\n`);
    cutAt(resolveParticipantNames(dir).user, 60);
  });

  it("evidence in the REM note", () => {
    const part = { key: "k", scope: "workspace", agentId: "a", workspaceIdentity: "w", ownerUserId: "" };
    let content = "";
    writeRemDreamToVault(
      { weekOf: "2026-W51", aclPartition: part, patternsFound: 1, new: 1, stronger: 0, weaker: 0, disappeared: 0 },
      [{ trend: "neu", patternName: "p", description: "d", aclBindings: part, evidenceQuotes: [across(100)] }],
      { aclBindings: part, kind: "workspace", writeFile: (file) => { content = file.content; return { written: true }; } },
    );
    assert.ok(content.isWellFormed());
    assert.ok(content.includes(`- "${"x".repeat(99)}"`));
  });

  it("interpretation overlay", async () => {
    const generator = new OverlayGenerator({
      enabled: true,
      llm: async () => JSON.stringify({ shiftType: "unresolved-thread", shiftDescription: across(400), confidence: 0.9 }),
    });
    const overlay = await generator.generate({
      memory: { id: "m1", text: "The contract is still pending." }, relevanceScore: 0.9,
      conversationContext: `pending ${across(492)}`,
    });
    cutAt(overlay.shiftDescription, 400);
    assert.ok(overlay.triggerContext.isWellFormed());
    assert.equal(overlay.triggerContext.length, 499);
  });

  it("dream echo", async () => {
    const { sentence } = await distillDreamEcho({ narrative: "A dream." }, { llmCfg: {}, callLlm: async () => JSON.stringify({ sentence: across(200) }) });
    cutAt(sentence, 200);
    for (let pad = 0; pad < 4; pad++) {
      assert.ok(formatDreamEchoContext({ sentence: "&".repeat(20 + pad) + "😀".repeat(80) }).isWellFormed());
    }
  });

  it("voice directive", () => {
    for (const pad of ["", "y"]) {
      const dir = makeTempDir("n63-voice-");
      writeFileSync(join(dir, "persona-voice.md"), `${MARKER_BEGIN}\n- ${pad}${"😀".repeat(200)}\n${MARKER_END}\n`);
      assert.ok(loadPersonaDirective(dir, { maxChars: 200 }).isWellFormed());
    }
  });

  it("reason of the encoding verdict and source URL", () => {
    const verdict = parseEncodingResponse(JSON.stringify({ importance: 0.5, reason: across(200) }));
    cutAt(verdict.reason, 200);
    cutAt(buildRefinePatch({}, { ...verdict, reason: across(200) }).coreMemoryReason, 200);
    const [item] = captureMessageItems({ role: "user", content: `https://${"x".repeat(491)}😀tail` });
    assert.ok(item.sourceUrl.isWellFormed());
    assert.equal(item.sourceUrl.length, 499);
  });
});

describe("N63-D-4: list markers in the line fallback", () => {
  const insightsOf = async (answer) => (await extractKeyInsights([{ role: "user", content: "x" }], {}, async () => answer)).insights;

  it("dates, ordinals and negative numbers stay", async () => {
    for (const lines of [
      ["31. Dezember: der Mietvertrag endet.", "3. Mai ist der Hochzeitstag.", "-12 Grad hält die Batterie aus."],
      ["1. Dezember: der Mietvertrag beginnt.", "2. März ist der Abgabetermin."],
      ["3. Stock rechts ist die neue Adresse.", "7. Klasse beginnt im Herbst."],
      ["**Wichtig** ist nur der Termin."],
      ["2. Stock rechts ist die neue Adresse."],
    ]) assert.deepEqual(await insightsOf(lines.join("\n")), lines);
  });

  it("list markers still go", async () => {
    const plain = ["Der Mietvertrag endet bald.", "Junge Familien ziehen ein.", "Der Augenarzt hat Urlaub."];
    for (const mark of [(i) => `${i + 1}. `, (i) => `${i + 1}) `, () => "- ", () => "* ", () => "•", (i) => `- ${i + 1}. `]) {
      assert.deepEqual(await insightsOf(plain.map((line, i) => mark(i) + line).join("\n")), plain);
    }
    assert.deepEqual(await insightsOf(`- ${plain[0]}\n\n2. ${plain[1]}\n3. ${plain[2]}`), plain);
  });
});

describe("N63-D-5: a pattern is recognised by what it has", () => {
  const topics = ["garden", "balcony", "coffee", "water", "soil"];
  const pattern = (id, relatedTopics, participants = []) => ({ id, relatedTopics, participants, memberCount: 5 });
  const trends = (now, before) => analyzeTrends([now], [before]).map((item) => item.trend);

  it("topics alone, participants alone", () => {
    assert.deepEqual(trends(pattern("n", topics.slice(0, 4)), pattern("o", topics)), ["gleich"]);
    assert.deepEqual(trends(pattern("n", [], topics.slice(0, 4)), pattern("o", [], topics)), ["gleich"]);
  });

  it("the threshold and one-sided participants stay as they were", () => {
    assert.deepEqual(trends(pattern("n", topics.slice(0, 3)), pattern("o", topics)).sort(), ["neu", "verschwunden"]);
    assert.deepEqual(trends(pattern("n", topics.slice(0, 4), ["Mara"]), pattern("o", topics)).sort(), ["neu", "verschwunden"]);
    assert.deepEqual(trends(pattern("n", topics.slice(0, 4), ["Mara"]), pattern("o", topics, ["Mara"])), ["gleich"]);
  });
});

it("N63-D-6: the echo sentence keeps its end", async () => {
  const { sentence } = await distillDreamEcho({ insights: [`der Umzug ${"mit allen Kisten ".repeat(20)}`] });
  assert.ok(sentence.length <= 200);
  assert.match(sentence, /^Mir ist über Nacht nochmal der Umzug .*… durch den Kopf gegangen\.$/);
  assert.equal((await distillDreamEcho({ insights: ["der Umzug."] })).sentence, "Mir ist über Nacht nochmal der Umzug durch den Kopf gegangen.");
});
